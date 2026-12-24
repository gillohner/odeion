// Item page private notes editor & library filter IME/Escape resilience:
//   * While Add/Edit notes (#notesedit) is open on a reading/pending item page (or when
//     about_pending discovers new sources), background redraws pause instead of wiping the notes
//     editor and dropping unsaved text/focus — even when the user cleared the text or moved focus
//     to Save;
//   * Pressing Escape anywhere inside #notesedit (not during IME composition) cancels editing,
//     resets unsaved draft changes back to the saved note, and returns focus to #notesbtn;
//   * Pressing Escape in library #filter boxes (Bookmarks, Albums, etc.) and hero tag input
//     ignores IME composition events while normal Escape clears/closes cleanly.
// Real candidate assets, isolated responses: node tools/ui-phone-notes-edit-and-bookmarks-filter.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-notes-edit-and-bookmarks-filter-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EXTRA_TRACKS = Array.from({ length: 13 }, (_, i) => ({
  ...fx.track,
  id: 100 + i,
  title: `Track ${i + 1} ${i === 0 ? 'Special' : 'Common'}`,
  mbid: `00000000-0000-0000-0000-${String(100 + i).padStart(12, '0')}`,
  canonical_uri: `https://musicbrainz.org/recording/00000000-0000-0000-0000-${String(100 + i).padStart(12, '0')}`,
}));
const EXTRA_ALBUMS = Array.from({ length: 13 }, (_, i) => ({
  id: 200 + i,
  title: `Album ${i + 1} ${i === 0 ? 'Unique' : 'Standard'}`,
  artists: fx.artists,
  year: 2024,
  track_count: 1,
}));

async function runCase(browser, label, width, { mobile = false, android = false } = {}) {
  const stateSim = {
    pending: true,
    aboutPending: false,
    alsoOn: [],
    itemReads: 0,
    review: { kind: 'song', target: 1, rating: 8, text: 'Saved liner note' },
    puts: [],
  };
  const { context, page, state } = await fx.create(browser, width, {
    mobile,
    touch: mobile,
    tracks: [fx.track, ...EXTRA_TRACKS],
  });
  if (android) {
    await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  }
  await context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const v = decodeURIComponent(u.pathname.slice(3));
    const json = (b, s = 200) => route.fulfill({ status: s, contentType: 'application/json', body: JSON.stringify(b) });
    if (v === '/item/song/lib-1') {
      stateSim.itemReads++;
      return json({
        kind: 'song', id: 'lib-1', source: 'Your library', source_id: 'library',
        target: { track_id: 1 }, uri: fx.SONG, song_uri: fx.SONG,
        title: fx.track.title, artist: { name: 'Sefa, Dr. Peacock', id: 'lib-11' },
        album: { name: 'Journey', id: 'lib-7' }, year: 2024,
        plays_from: { service: 'library', label: 'Your library', mode: 'full' },
        pending: stateSim.pending, reading: false, about_pending: stateSim.aboutPending,
        songs: [{ id: 'lib-1', track_id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: 240000 }],
        albums: [], versions: [], also_on: stateSim.alsoOn, open_on: [], connect: [], about: [],
      });
    }
    if (v === '/item/song/lib-1/extras') return json({ similar: [], related: [], concerts: [] });
    if (v === '/reviews' && req.method() === 'GET') return json({ reviews: stateSim.review ? [stateSim.review] : [] });
    if (v === '/reviews' && req.method() === 'PUT') {
      const b = req.postDataJSON();
      stateSim.puts.push(b);
      stateSim.review = { kind: 'song', target: 1, rating: b.rating, text: b.text };
      return json({});
    }
    if (v === '/tags') return json({ uri: fx.SONG, tags: [] });
    if (v === '/discover/uri') return json({ tags: [], faces: {} });
    if (v === '/comments') return json({ parent: fx.SONG, indexed: true, comments: [] });
    if (v === '/favourites') {
      return json({
        uris: EXTRA_TRACKS.map((t) => t.canonical_uri),
        tracks: EXTRA_TRACKS, albums: [], artists: [], other: [],
      });
    }
    if (v === '/library/albums') return json(EXTRA_ALBUMS);
    if (v === '/library/albums/formats') return json([]);
    return route.fallback();
  });

  try {
    // 1. Item page notes editor: pauses background pending redraws (even when cleared/blurred), IME Escape ignored, Escape from Save cancels + resets draft
    await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#notesbtn');
    const readsBeforeEdit = stateSim.itemReads;
    await page.click('#notesbtn');
    await page.waitForSelector('#notesedit:not([hidden])');
    await page.fill('#notestext', '');
    await page.focus('#notessave');

    if (width < 600) {
      const targets = await page.evaluate(() => ['notessave', 'notescancel'].map((id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        return { id, h: Math.round(r.height), w: Math.round(r.width) };
      }));
      check(targets.every((t) => t.h >= 44 && t.w >= 44), `${label}: Save and Cancel are >= 44 px (${JSON.stringify(targets)})`);
    }

    // Wait past the 3 s pending redraw timer while text is cleared and focus is on #notessave
    await sleep(3400);
    const heldCleared = await page.evaluate(() => ({
      open: !document.getElementById('notesedit').hidden,
      val: document.getElementById('notestext').value,
      active: document.activeElement?.id,
      ov: document.documentElement.scrollWidth - innerWidth,
    }));
    check(heldCleared.open && heldCleared.val === '' && heldCleared.active === 'notessave' && stateSim.itemReads === readsBeforeEdit,
      `${label}: pending item redraw waits even when note cleared and focus on Save (${JSON.stringify(heldCleared)}, reads ${readsBeforeEdit} -> ${stateSim.itemReads})`);
    check(heldCleared.ov <= 0, `${label}: no horizontal overflow with notes editor open (${heldCleared.ov})`);

    // Type draft, verify IME Escape keeps editor open, then Escape from #notessave cancels + resets draft + focuses #notesbtn
    await page.fill('#notestext', 'Unsaved draft note');
    await page.evaluate(() => {
      const t = document.getElementById('notestext');
      t.focus();
      t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    });
    check(await page.evaluate(() => !document.getElementById('notesedit').hidden && document.getElementById('notestext').value === 'Unsaved draft note'),
      `${label}: IME Escape keeps notes editor open`);

    await page.focus('#notessave');
    await page.keyboard.press('Escape');
    const afterEsc = await page.evaluate(() => ({
      hidden: document.getElementById('notesedit').hidden,
      btnVisible: !document.getElementById('notesbtn').hidden,
      active: document.activeElement?.id,
      val: document.getElementById('notestext').value,
    }));
    check(afterEsc.hidden && afterEsc.btnVisible && afterEsc.active === 'notesbtn' && afterEsc.val === 'Saved liner note',
      `${label}: Escape from Save cancels notes editor, resets draft, and focuses #notesbtn (${JSON.stringify(afterEsc)})`);

    // Direct Cancel click also resets unsaved draft
    await page.click('#notesbtn');
    await page.fill('#notestext', 'Cancelled via button');
    await page.click('#notescancel');
    check(await page.evaluate(() => document.getElementById('notesedit').hidden && document.getElementById('notestext').value === 'Saved liner note'),
      `${label}: direct Cancel resets draft to saved note`);

    // 2. about_pending source discovery waits while notes editor is open, then applies after Save
    stateSim.pending = false;
    stateSim.aboutPending = true;
    await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#notesbtn');
    await page.click('#notesbtn');
    await page.fill('#notestext', 'Note during about_pending');
    stateSim.aboutPending = false;
    stateSim.alsoOn = [{ source: 'tidal', label: 'TIDAL', url: 'https://tidal.com/track/42', page: 'tidal-track-42' }];
    await sleep(3400);
    const heldAbout = await page.evaluate(() => ({
      open: !document.getElementById('notesedit').hidden,
      val: document.getElementById('notestext').value,
      hasTidal: document.body.innerText.includes('TIDAL'),
    }));
    check(heldAbout.open && heldAbout.val === 'Note during about_pending' && !heldAbout.hasTidal,
      `${label}: about_pending source-change redraw waits while editing notes (${JSON.stringify(heldAbout)})`);

    await page.fill('#notestext', 'Updated note');
    if (width === 360) await page.screenshot({ path: path.join(SHOTS, `after-notes-edit-${label}.png`) });
    await page.click('#notessave');
    await page.waitForFunction(() => document.getElementById('notes')?.textContent === 'Updated note', null, { timeout: 4000 });
    check(stateSim.puts.some((p) => p.text === 'Updated note'), `${label}: Save persists updated note`);

    // 3. Hero tag input ignores IME Escape while normal Escape closes
    await page.click('[data-htag-plus]');
    await page.waitForSelector('#htags input[data-htag-add]');
    await page.evaluate(() => {
      const inp = document.querySelector('#htags input[data-htag-add]');
      inp.focus();
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    });
    check(await page.evaluate(() => !!document.querySelector('#htags input[data-htag-add]')), `${label}: hero tag input ignores IME Escape`);
    await page.keyboard.press('Escape');
    check(await page.evaluate(() => !document.querySelector('#htags input[data-htag-add]')), `${label}: hero tag input normal Escape closes`);

    // 4. Bookmarks #filter and Albums #filter ignore IME Escape while normal Escape clears
    for (const [route, rowSel, term] of [['/favourites', '#favsongs .track:not(.filtered)', 'Special'], ['/albums', '#albumgrid .tile', 'Unique']]) {
      await fx.go(page, route);
      await page.waitForSelector('#filter');
      await page.fill('#filter', term);
      await page.waitForFunction((s) => document.querySelectorAll(s).length === 1, rowSel);
      await page.evaluate(() => {
        const f = document.getElementById('filter');
        f.focus();
        f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
      });
      const afterIme = await page.evaluate((s) => ({
        val: document.getElementById('filter').value,
        shown: document.querySelectorAll(s).length,
        active: document.activeElement?.id,
      }), rowSel);
      check(afterIme.val === term && afterIme.shown === 1 && afterIme.active === 'filter',
        `${label} ${route}: #filter ignores IME Escape (${JSON.stringify(afterIme)})`);

      await page.keyboard.press('Escape');
      const afterClear = await page.evaluate((s) => ({
        val: document.getElementById('filter').value,
        shown: document.querySelectorAll(s).length,
      }), rowSel);
      check(afterClear.val === '' && afterClear.shown === 13, `${label} ${route}: #filter normal Escape clears (${JSON.stringify(afterClear)})`);
      if (route === '/favourites') {
        // Select mode active + #filter IME Escape must neither clear filter nor exit Select mode
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.fill('#filter', 'Special');
        await page.waitForFunction((s) => document.querySelectorAll(s).length === 1, rowSel);
        await page.evaluate(() => {
          const f = document.getElementById('filter');
          f.focus();
          f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
        });
        const selAfterIme = await page.evaluate((s) => ({
          val: document.getElementById('filter').value,
          shown: document.querySelectorAll(s).length,
          selOpen: !!document.querySelector('.selbar'),
        }), rowSel);
        check(selAfterIme.val === 'Special' && selAfterIme.shown === 1 && selAfterIme.selOpen,
          `${label} /favourites: IME Escape in #filter keeps Select mode active (${JSON.stringify(selAfterIme)})`);
        await page.keyboard.press('Escape');
        check(await page.evaluate(() => document.getElementById('filter').value === '' && !!document.querySelector('.selbar')),
          `${label} /favourites: first normal Escape clears #filter while keeping Select mode`);
        await page.keyboard.press('Escape');
        check(await page.evaluate(() => !document.querySelector('.selbar')), `${label} /favourites: second normal Escape exits Select mode`);
      }
      if (width === 360 && route === '/favourites') await page.screenshot({ path: path.join(SHOTS, `after-bookmarks-filter-${label}.png`) });
    }
    check(state.errors.length === 0, `${label}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await runCase(browser, '360-phone', 360, { mobile: true });
    await runCase(browser, '412-android', 412, { mobile: true, android: true });
    await runCase(browser, '1280-desktop', 1280, { mobile: false });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
