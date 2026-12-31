// Item page private notes editor & library filter IME/Escape resilience:
//   * While Add/Edit notes (#notesedit) is open on a reading/pending item page (or when
//     about_pending discovers new sources), background redraws pause instead of wiping the notes
//     editor and dropping unsaved text/focus — even when the user cleared the text or moved focus
//     to Save;
//   * Pressing Escape anywhere inside #notesedit (not during IME composition) cancels editing,
//     resets unsaved draft changes back to the saved note, and returns focus to #notesbtn;
//   * Pressing Escape in the #filter boxes (Bookmarks, Albums, Collections, Your tags) and hero tag input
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
const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };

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
const EXTRA_COLLECTIONS = Array.from({ length: 13 }, (_, i) => ({ ...fx.summary, id: `c${i + 1}`, name: `Collection ${i + 1} ${i === 0 ? 'Rare' : 'Usual'}`, covers: [] }));
const EXTRA_TAGS = Array.from({ length: 13 }, (_, i) => ({ id: `t${i}`, uri: fx.SONG, label: i === 0 ? 'rare' : `usual-${i}`, created_at: i, synced_at: i }));
const OTHER_ID = `mb-${fx.SONG.split('/').pop()}`; // (the same song under its match's id)

async function runCase(browser, label, width, { mobile = false, android = false } = {}) {
  const stateSim = {
    pending: true,
    aboutPending: false,
    alsoOn: [],
    itemReads: 0,
    review: { kind: 'song', target: 1, rating: 8, text: 'Saved liner note' },
    puts: [],
    tagsPending: 0,
    tagsErr: false,
    tagsGate: null,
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
    if (v === '/item/song/lib-1' || v === `/item/song/${OTHER_ID}`) {
      stateSim.itemReads++; if (stateSim.gate) await stateSim.gate;
      return json({
        kind: 'song', id: v.split('/').pop(), source: 'Your library', source_id: 'library',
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
      stateSim.puts.push(b); if (stateSim.putGate) await stateSim.putGate;
      stateSim.review = { kind: 'song', target: 1, rating: b.rating, text: b.text };
      return json({});
    }
    if (v === '/tags' && u.searchParams.get('include_pending')) {
      if (stateSim.tagsGate) await stateSim.tagsGate;
      if (stateSim.tagsErr) return json({ error: 'Pubky down' }, 502);
      return json({ homeserver: { connected: true, lost: false, stale: false, pending: stateSim.tagsPending }, tags: EXTRA_TAGS });
    }
    if (v === '/tags') return json({ uri: fx.SONG, tags: [] });
    if (v === '/playlists' && req.method() === 'GET') return json(EXTRA_COLLECTIONS);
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

    // Closed again, the page that waited is drawn
    await page.click('#notescancel');
    check(await until(() => stateSim.itemReads > readsBeforeEdit, 8000), `${label}: once the notes box is closed, the page is read again (${readsBeforeEdit} -> ${stateSim.itemReads})`);
    stateSim.pending = false; await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#notesbtn'); await page.click('#notesbtn');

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
    const readsAbout = stateSim.itemReads; const polled = await until(() => stateSim.itemReads > readsAbout, 15000);
    await sleep(300); // (the answer has come: a redraw would start now)
    const heldAbout = await page.evaluate(() => ({
      open: !document.getElementById('notesedit').hidden,
      val: document.getElementById('notestext').value,
      hasTidal: !!document.querySelector('#main [data-also]'),
    }));
    check(polled && heldAbout.open && heldAbout.val === 'Note during about_pending' && !heldAbout.hasTidal,
      `${label}: about_pending source-change redraw waits while editing notes (${JSON.stringify(heldAbout)})`);

    await page.click('#notescancel');
    check(await page.waitForFunction(() => !!document.querySelector('#main [data-also]'), null, { timeout: 8000 }).then(() => true, () => false), `${label}: once the notes box is closed, the new source shows`);

    // A redraw that was on its way when the box was opened, and one by a star: the box, the words, the cursor and the focus stay
    const box = () => page.evaluate(() => { const t = document.getElementById('notestext'); return { open: !document.getElementById('notesedit').hidden, val: t.value, at: t.selectionStart, on: document.activeElement === t, before: !!t.dataset.before }; });
    const redrawnBox = () => page.waitForFunction(() => { const t = document.getElementById('notestext'); return !!t && !t.dataset.before; }, null, { timeout: 8000 }).then(() => true, () => false);
    stateSim.pending = true; await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#notesbtn');
    let letGo; const readsHeld = stateSim.itemReads; stateSim.gate = new Promise((r) => { letGo = r; });
    check(await until(() => stateSim.itemReads > readsHeld, 10000), `${label}: the loading page is read again`);
    await page.click('#notesbtn'); await page.fill('#notestext', 'Typed while it loads');
    await page.evaluate(() => { const t = document.getElementById('notestext'); t.setSelectionRange(5, 5); t.dataset.before = '1'; });
    stateSim.pending = false; stateSim.gate = null; letGo();
    const cameDrawn = await redrawnBox(); const kept = await box();
    check(cameDrawn && kept.open && kept.val === 'Typed while it loads' && kept.at === 5 && kept.on, `${label}: a redraw on its way keeps the open notes box (${JSON.stringify(kept)})`);
    await page.evaluate(() => { document.getElementById('notestext').dataset.before = '1'; });
    await page.click('#stars [data-rate="6"]');
    const starDrawn = await redrawnBox(); const kept2 = await box();
    check(starDrawn && kept2.open && kept2.val === 'Typed while it loads' && stateSim.puts.at(-1).rating === 6 && stateSim.puts.at(-1).text === 'Saved liner note', `${label}: a star saved keeps the open notes box, and doesn't send its words (${JSON.stringify(kept2)})`);
    // Left with words in it and opened again: they are there; cancelled, they are gone for good
    await page.evaluate(() => { history.pushState(null, '', '/albums'); dispatchEvent(new PopStateEvent('popstate')); });
    await page.waitForSelector('#albumgrid'); await page.goBack(); await page.waitForSelector('#notestext');
    const kept3 = await box();
    check(kept3.open && kept3.val === 'Typed while it loads', `${label}: left and opened again, the unsaved words are there (${JSON.stringify(kept3)})`);
    const awayAndBack = async () => {
      await page.evaluate(() => { document.getElementById('notestext').dataset.before = '1'; history.pushState(null, '', '/albums'); dispatchEvent(new PopStateEvent('popstate')); });
      await page.waitForSelector('#albumgrid'); await page.goBack(); return redrawnBox();
    };
    await page.click('#notescancel'); const backAgain = await awayAndBack(); const gone = await box();
    check(backAgain && !gone.open && gone.val === 'Saved liner note', `${label}: cancelled words are gone, also when the page is opened again (${JSON.stringify(gone)})`);

    // Typed on after Save, while the page is read again with the saved note: the box stays with the new words and the focus
    const saveWith = async (words) => { await page.click('#notesbtn'); await page.fill('#notestext', words); await page.evaluate(() => { document.getElementById('notestext').dataset.before = '1'; }); await page.click('#notessave'); };
    let letRead; const readsSave = stateSim.itemReads; stateSim.gate = new Promise((r) => { letRead = r; });
    await saveWith('First words');
    const reading = await until(() => stateSim.itemReads > readsSave, 8000);
    await page.focus('#notestext'); await page.keyboard.press('End'); await page.keyboard.type(' and more');
    stateSim.gate = null; letRead();
    const onDrawn = await redrawnBox(); const on = await box();
    check(reading && onDrawn && on.open && on.val === 'First words and more' && on.on && stateSim.review.text === 'First words', `${label}: words typed after Save stay when the saved note is drawn (${JSON.stringify(on)})`);
    await page.click('#notescancel');

    // Cancel and Edit while a save is on its way: the box shows the saved note after it, not the older one as if typed
    let letPut; const putsBefore = stateSim.puts.length; stateSim.putGate = new Promise((r) => { letPut = r; });
    await saveWith('Second words');
    const putting = await until(() => stateSim.puts.length > putsBefore, 8000);
    await page.click('#notescancel'); await page.click('#notesbtn');
    stateSim.putGate = null; letPut();
    const newDrawn = await redrawnBox(); const fresh = await box();
    check(putting && newDrawn && fresh.open && fresh.val === 'Second words', `${label}: the notes box opened during a save gets the saved note (${JSON.stringify(fresh)})`);
    await page.click('#notescancel');

    // Put back to what it held when opened, while the save of other words is on its way: that is a change too
    let letPut2; const putsBefore2 = stateSim.puts.length; stateSim.putGate = new Promise((r) => { letPut2 = r; });
    await saveWith('Third words');
    const putting2 = await until(() => stateSim.puts.length > putsBefore2, 8000);
    await page.fill('#notestext', 'Second words');
    stateSim.putGate = null; letPut2();
    const undoDrawn = await redrawnBox(); const undone = await box();
    check(putting2 && undoDrawn && undone.open && undone.val === 'Second words', `${label}: words put back during a save stay (${JSON.stringify(undone)})`);
    await page.reload(); await page.waitForSelector('#notesbtn:not([hidden])');

    // A star saved while you go to the same song under its other id: that page shows it
    let letStar; const putsStar = stateSim.puts.length; stateSim.putGate = new Promise((r) => { letStar = r; });
    await page.click('#stars [data-rate="4"]');
    const starring = await until(() => stateSim.puts.length > putsStar, 8000);
    const heldReview = { ...stateSim.review }; stateSim.review = { ...heldReview, rating: 6 }; // (not saved yet)
    await page.evaluate((id) => { document.querySelector('#stars').dataset.before = '1'; history.pushState(null, '', `/song/${id}`); dispatchEvent(new PopStateEvent('popstate')); }, OTHER_ID);
    const oldStar = await page.waitForFunction(() => { const s = document.querySelector('#stars'); return !!s && !s.dataset.before && document.querySelector('#stars [data-rate="6"]').getAttribute('aria-pressed') === 'true'; }, null, { timeout: 8000 }).then(() => true, () => false);
    stateSim.review = heldReview; stateSim.putGate = null; letStar();
    const newStar = await page.waitForFunction(() => document.querySelector('#stars [data-rate="4"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 8000 }).then(() => true, () => false);
    check(starring && oldStar && newStar, `${label}: a star saved after going to the song's other page shows there (${JSON.stringify({ starring, oldStar, newStar })})`);
    await fx.go(page, '/song/lib-1'); await page.waitForSelector('#notesbtn:not([hidden])');

    await page.click('#notesbtn');
    await page.fill('#notestext', 'Updated note');
    if (width === 360) await page.screenshot({ path: path.join(SHOTS, `after-notes-edit-${label}.png`) });
    await page.click('#notessave');
    await page.waitForFunction(() => document.getElementById('notes')?.textContent === 'Updated note', null, { timeout: 8000 });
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

    // 4. The #filter of Bookmarks, Albums, Collections and Your tags ignores IME Escape while normal Escape clears
    for (const [route, rowSel, term] of [['/favourites', '#favsongs .track:not(.filtered)', 'Special'], ['/albums', '#albumgrid .tile', 'Unique'],
      ['/playlists', '#pllist [data-pl]:not([hidden])', 'Rare'], ['/tags', '#yourtags [data-ytrow]', 'rare']]) {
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
      if (route === '/tags') {
        await page.fill('#filter', '#ra');
        const hashMatch = await page.evaluate(() => ({
          rows: document.querySelectorAll('#yourtags [data-ytrow]').length,
          count: document.querySelector('.page-head .count')?.dataset.filtered || '',
        }));
        check(hashMatch.rows === 1 && hashMatch.count === '1 shown', `${label} /tags: #filter strips leading # (${JSON.stringify(hashMatch)})`);
        await page.fill('#filter', '#');
        const allHash = await page.evaluate(() => document.querySelectorAll('#yourtags [data-ytrow]').length);
        check(allHash === 13, `${label} /tags: # alone in #filter shows all tags (${allHash})`);
        await page.fill('#filter', '');

        // Submitting # only in Rename or Merge warns and keeps the dialog open & focused
        await page.click('[data-ytrename="rare"]');
        await page.waitForSelector('dialog[open] [data-field]');
        await page.fill('dialog[open] [data-field]', '');
        check(await page.locator('dialog[open] .choice.primary').isDisabled(), `${label} /tags: Rename is off while its box is empty`);
        await page.fill('dialog[open] [data-field]', '###');
        await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
        await page.click('dialog[open] .choice.primary');
        const renInvalid = await page.evaluate(() => {
          const d = document.querySelector('dialog[open]');
          const p = d?.querySelector('p.muted[role="alert"]');
          const r = p ? p.getBoundingClientRect() : null;
          const cs = p ? getComputedStyle(p) : null;
          return {
            open: !!d,
            msg: p?.textContent?.trim() || '',
            visible: !!(r && r.width > 0 && r.height > 0 && cs && cs.visibility !== 'hidden' && cs.display !== 'none'),
            described: !!(p?.id && (d.getAttribute('aria-describedby') || '').split(/\s+/).includes(p.id)),
            toast: document.querySelector('#toast')?.textContent?.trim() || '',
            onField: document.activeElement === d?.querySelector('[data-field]'),
          };
        });
        check(renInvalid.open && renInvalid.visible && renInvalid.described && /Enter a tag\./.test(renInvalid.msg) && /All items with this tag get the new tag before the old tag is removed\./.test(renInvalid.msg) && !renInvalid.toast && renInvalid.onField,
          `${label} /tags: Rename rejects #-only tag without closing and keeps explanation (${JSON.stringify(renInvalid)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        await page.check('[data-ytpick="rare"]');
        await page.check('[data-ytpick="usual-1"]');
        await page.click('#ytmerge');
        await page.waitForSelector('dialog[open] [data-field]');
        await page.fill('dialog[open] [data-field]', '  #  ');
        await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
        await page.click('dialog[open] .choice.primary');
        const mergeInvalid = await page.evaluate(() => {
          const d = document.querySelector('dialog[open]');
          const p = d?.querySelector('p.muted[role="alert"]');
          const r = p ? p.getBoundingClientRect() : null;
          const cs = p ? getComputedStyle(p) : null;
          return {
            open: !!d,
            msg: p?.textContent?.trim() || '',
            visible: !!(r && r.width > 0 && r.height > 0 && cs && cs.visibility !== 'hidden' && cs.display !== 'none'),
            described: !!(p?.id && (d.getAttribute('aria-describedby') || '').split(/\s+/).includes(p.id)),
            toast: document.querySelector('#toast')?.textContent?.trim() || '',
            onField: document.activeElement === d?.querySelector('[data-field]'),
          };
        });
        check(mergeInvalid.open && mergeInvalid.visible && mergeInvalid.described && /Enter a tag\./.test(mergeInvalid.msg) && /This can’t be undone\./.test(mergeInvalid.msg) && !mergeInvalid.toast && mergeInvalid.onField,
          `${label} /tags: Merge rejects #-only tag without closing and keeps warning (${JSON.stringify(mergeInvalid)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // Keyboard Look again (#ytagain) failure moves focus to Try again unless user acted elsewhere
        stateSim.tagsPending = 1;
        await fx.go(page, '/tags');
        await page.waitForSelector('#ytagain');
        stateSim.tagsErr = true;
        await page.focus('#ytagain');
        await page.keyboard.press('Enter');
        await page.waitForSelector('[data-failed] [data-retry]');
        const retryFocus = await page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]'));
        check(retryFocus, `${label} /tags: keyboard Look again failure focuses Try again (${retryFocus})`);

        stateSim.tagsErr = false;
        await page.click('[data-failed] [data-retry]');
        await page.waitForSelector('#ytagain');
        let relTags; stateSim.tagsGate = new Promise((r) => { relTags = r; });
        stateSim.tagsErr = true;
        await page.focus('#ytagain');
        await page.keyboard.press('Enter');
        await page.click('#filter'); // (a control that goes with the page: on the heading the focus is on #main, which stays, and nothing could take it)
        const inFilter = await page.evaluate(() => document.activeElement?.id === 'filter');
        stateSim.tagsGate = null; relTags();
        await page.waitForSelector('[data-failed] [data-retry]');
        const nowOn = await page.evaluate(() => { const a = document.activeElement; return !a || a === document.body ? 'body' : a.matches('[data-failed] [data-retry]') ? 'Try again' : a.id || a.tagName; });
        check(inFilter && nowOn === 'body', `${label} /tags: Look again failure does not steal focus when user acted elsewhere (in the filter ${inFilter}, then on ${nowOn})`);
        stateSim.tagsErr = false; stateSim.tagsPending = 0;
      }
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
