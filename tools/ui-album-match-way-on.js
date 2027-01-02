// A library album none of whose songs has a MusicBrainz match, and nothing waits for it in Confirm
// matches. Its three ways to match it lead to one page: its songs' Match songs page, with a MusicBrainz
// search for each.
//  1. The page's "Not matched to MusicBrainz · Match" opens it in place of the empty Confirm matches
//     (before: "Nothing to confirm" and a note to open Identify). Back returns to the album at once.
//  2. Its ⋯ says "Match this album…" (before: "Wrong match?…", for an album with no match at all).
//  3. Its ⋯ › Tag… dialog ("This needs a MusicBrainz match before it can be tagged.") has a Match this
//     album button, 44 px on a phone (before: no way on in the dialog); so does the dialog from its tile's
//     menu on Library › Albums (right click, or a long press).
// With one of its songs matched (the album still not): ⋯ keeps Wrong match?…, Tag…'s dialog still has the button.
// At 360 px its folder is further down Confirm matches' list (more to come): the same page, no note to
// look further down.
// The page is named Match songs (not Wrong match?) and Save there says "matched". An album with a
// matched song keeps "Wrong match?…" (tools/ui-wrong-match.js).
// At 360 px (phone shell, touch), 412 px (Android app stub, touch) and 1280 px.
// Isolated API fixtures; no node or external network required.
//   node tools/ui-album-match-way-on.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'album-match-way-on-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Every wait ends: a condition not met in time is a FAIL at that line, never a hang
const until = async (fn, what, ms = 10000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) { check(false, `timed out waiting for ${what}`); return false; } await sleep(50); } };

const album = { id: 50, title: 'Unmatched Album', year: 2023 };
const tracks = [1, 2].map((n) => ({ ...fx.track, id: 49 + n, title: `Song ${n}`, track_no: n, album, mbid: null, canonical_uri: null, canonical: [] }));
const fixTrack = (t) => ({ id: t.id, title: t.title, artists: t.artists, track_no: t.track_no, disc_no: null, duration_ms: t.duration_ms, file: { path: `/music/Band/Unmatched Album/0${t.track_no} ${t.title}.flac` } });
const REC = '00000000-0000-4000-8000-000000000777';
const fixPage = {
  albums: [{ key: '/music/Band/Unmatched Album', album: 'Unmatched Album', artist: 'Band', release: null, ready: 0, conflicts: 0,
    songs: tracks.map((t) => ({ track: fixTrack(t), options: [], status: 'none', pick: null, current: null })) }],
  next_after: null, songs: 2, total_albums: 1, offset: 0, next: null,
};
const otherAlbum = { key: '/music/Other/Album', album: 'Other Album', artist: 'Other', ready: 0, conflicts: 0, songs: [{ track: { id: 99, title: 'Other Song', artists: [{ id: 9, name: 'Other' }], duration_ms: 180000, file: { path: '/music/Other/Album/01.flac' } }, status: 'single', pick: null, options: [{ id: 901, recording_mbid: '00000000-0000-0000-0000-000000000901', title: 'Other Song', artist: 'Other', source: 'fingerprint', score: 0.9 }] }] };
const fixtures = {
  '/tags': { body: { tags: [], needs_match: true } },
  '/library/suggestions/albums': { body: { albums: [otherAlbum], songs: 1, total_albums: 1, offset: 0, next: null } },
  '/library/identify/fix': { body: fixPage },
  '/library/identify': { body: { phase: 'ready', write_ids: false, auto_match: false, progress: { running: false }, counts: { total: 3, identified: 1, suggested: 1, unknown: 2 } } },
  '/library/tracks/50/candidates': { body: { track: fixTrack(tracks[0]), suggestions: [], needs_contact: false, found: [{ recording: REC, release: null, title: 'Song 1', artist: 'Band', release_title: 'Unmatched Album', score: 0.96, source: 'search' }] } },
  '/library/tracks/50/match': { body: { track: fixTrack(tracks[0]), replaced: null } },
  '/library/albums': { body: [{ id: 50, title: 'Unmatched Album', album_artist: 'Band', year: 2023, tracks: 2 }] },
  '/library/albums/50/tracks': { body: { tracks } },
};
// Song 1 after its Save: it has a match now (the page keeps its name all the same)
const fixPageSaved = { ...fixPage, albums: [{ ...fixPage.albums[0], songs: fixPage.albums[0].songs.map((g, k) => (k ? g : { ...g, status: 'current', current: { recording_mbid: REC, release_mbid: null, source: 'you', score: 1, auto: false, from_tags: false } })) }] };
// More folders to come in Confirm matches, this album not among the first
const further = { albums: [otherAlbum], songs: 1, total_albums: 60, offset: 0, next_after: '/music/Other/Album', next: 1 };
const menuLabels = (page) => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.textContent.trim()));
const heading = (page) => page.evaluate(() => { const h = document.querySelector('#main .page-head h2'); return h ? h.textContent.trim() : ''; });
const onMatchSongs = async (page, at, what) => {
  const ok = await until(async () => /^Match songs/.test(await heading(page)) && !!(await page.$('#main form[data-find]')), `${at}: ${what} opens Match songs`);
  const got = await page.evaluate(() => ({ path: location.pathname, h: document.querySelector('#main .page-head h2')?.textContent.trim(), empty: !!document.querySelector('#main .empty'), confirm: /Confirm matches|Nothing to confirm/.test(document.querySelector('#main').textContent) }));
  const all = ok && got.path === '/identify' && !got.empty && !got.confirm;
  check(all, `${at}: ${what} opens its songs' Match songs page, with a search for each (${JSON.stringify(got)})`);
  return all;
};
const backToAlbum = async (page, at, what) => {
  await page.goBack();
  const ok = await until(async () => page.evaluate(() => location.pathname === '/album/lib-50' && !!document.querySelector('#imore')), `${at}: Back after ${what}`);
  check(ok, `${at}: one Back after ${what} returns to the album`);
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, true], [1280, false]]) {
      const at = `${android ? 'android' : 'browser'}-${w}`;
      const { page, context, state } = await fx.create(browser, w, { touch: w < 600, tracks, fixtures: w === 360 ? { ...fixtures, '/library/suggestions/albums': { body: further } } : fixtures });
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      try {
        // 1. The page's Match
        await fx.go(page, '/album/lib-50');
        await page.waitForSelector('#hmatch [data-htag-match]', { timeout: 15000 });
        const shell = await page.evaluate(() => document.documentElement.dataset.shell || '');
        check(w >= 600 || shell === 'phone', `${at}: phone shell below 600 px (${shell})`);
        await page.screenshot({ path: path.join(SHOTS, `${at}-1-album.png`) });
        state.hits.length = 0;
        await page.click('#hmatch [data-htag-match]');
        const opened = await onMatchSongs(page, at, 'the page\'s Match');
        const asked = state.hits.filter((h) => h.v === '/library/identify/fix').map((h) => decodeURIComponent(h.q));
        check(asked.length >= 1 && asked.every((q) => q === '?tracks=50,51'), `${at}: it asks for this album's songs (${asked.join(' | ')})`);
        const how = await page.evaluate(() => { const s = document.querySelector('#main .idintro'); const sum = document.querySelector('#main details.idhow > summary'); return { intro: s ? s.textContent : '', sum: sum ? sum.textContent.trim() : '' }; });
        check(!/never picked again|old match/.test(how.intro) && (w >= 600 || how.sum === 'How matching works'), `${at}: its words are about matching, not replacing a match (${JSON.stringify(how)})`);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(wide <= 0, `${at}: Match songs is no wider than the screen (${wide})`);
        await page.screenshot({ path: path.join(SHOTS, `${at}-2-match-songs.png`) });
        // Save there: "matched", and the page keeps its name with the songs' new matches
        if (opened) {
          await page.fill('#main form[data-find="50"] input', 'Song 1 Band');
          await page.click('#main form[data-find="50"] button');
          await until(async () => !!(await page.$(`#main input[name="fx-50"][value="${REC}"]`)), `${at}: the search's result`);
          await page.check(`#main input[name="fx-50"][value="${REC}"]`, { force: true });
          await page.route(/\/v1\/library\/identify\/fix(\?.*)?$/, (r) => r.fulfill({ json: fixPageSaved }));
          await page.click('#main [data-fixsave="0"]');
          const toastOk = await until(async () => /1 song matched/.test(await page.evaluate(() => document.querySelector('#toast')?.textContent || '')), `${at}: the Save toast`);
          check(toastOk, `${at}: Save says the song was matched, not corrected`);
          const kept = await until(async () => !!(await page.$('#main input[name="fx-50"][value="keep"]')), `${at}: the page drawn again with Song 1's match`);
          check(kept && /^Match songs/.test(await heading(page)), `${at}: the page is still named Match songs after Save, with Song 1's match now (${await heading(page)})`);
          await page.unroute(/\/v1\/library\/identify\/fix(\?.*)?$/);
        } else check(false, `${at}: no Match songs page to Save on`);
        await backToAlbum(page, at, 'the page\'s Match');

        // 2. The album's ⋯
        await page.click('#imore');
        await until(async () => (await menuLabels(page)).length > 0, `${at}: the album's ⋯`);
        const labels = await menuLabels(page);
        await page.screenshot({ path: path.join(SHOTS, `${at}-3-menu.png`) });
        check(labels.includes('Match this album…') && !labels.includes('Wrong match?…'), `${at}: the unmatched album's ⋯ says Match this album…, not Wrong match?… (${labels.join(' · ')})`);
        const mi = await page.$('.popover.menu:not([hidden]) .pop-item:has-text("Match this album…")');
        if (mi) { await mi.click(); await onMatchSongs(page, at, '⋯ › Match this album…'); await backToAlbum(page, at, '⋯ › Match this album…'); } else { await page.keyboard.press('Escape'); await until(async () => !(await menuLabels(page)).length, `${at}: the ⋯ to close`); }

        // 3. ⋯ › Tag…: the dialog's way on
        await page.click('#imore');
        await until(async () => (await menuLabels(page)).includes('Tag…'), `${at}: Tag… in the album's ⋯`);
        await page.click('.popover.menu:not([hidden]) .pop-item:has-text("Tag…")');
        const has = await until(async () => !!(await page.$('dialog.tagdialog [data-tdmatch]')), `${at}: the Tag dialog's Match this album`);
        if (has) {
          const b = await page.evaluate(() => { const e = document.querySelector('dialog.tagdialog [data-tdmatch]'); const r = e.getBoundingClientRect(); return { text: e.textContent.trim(), h: r.height, body: document.querySelector('dialog.tagdialog #tdbody').textContent }; });
          check(b.text === 'Match this album' && /needs a MusicBrainz match/.test(b.body), `${at}: the Tag dialog says it needs a match and has Match this album (${JSON.stringify(b)})`);
          check(w >= 600 || b.h >= 44, `${at}: Match this album is at least 44 px tall on a phone (${b.h})`);
          if (w < 600) {
            await page.setViewportSize({ width: w, height: 190 });
            const shortGeo = await page.evaluate(() => {
              const body = document.querySelector('dialog.tagdialog #tdbody');
              const btn = document.querySelector('dialog.tagdialog [data-tdmatch]');
              const br = body.getBoundingClientRect();
              const btr = btn.getBoundingClientRect();
              return { minH: getComputedStyle(body).minHeight, bodyH: Math.round(br.height), btnH: Math.round(btr.height), clipped: Math.round(btr.bottom - br.bottom) };
            });
            check(parseFloat(shortGeo.minH) >= 96 && shortGeo.bodyH >= 96 && shortGeo.clipped <= 0, `${at}: short phone keeps #tdbody >= 96 px around Match this album (${JSON.stringify(shortGeo)})`);
            await page.setViewportSize({ width: w, height: 900 });
          }
          await page.screenshot({ path: path.join(SHOTS, `${at}-4-tag-dialog.png`) });
          await page.click('dialog.tagdialog [data-tdmatch]');
          await onMatchSongs(page, at, 'the Tag dialog\'s Match this album');
          check(!(await page.$('dialog.tagdialog')), `${at}: the Tag dialog is closed`);
          await backToAlbum(page, at, 'the Tag dialog\'s Match this album');
        }
        // 4. Library › Albums: the tile's menu › Tag…, the same way on
        await fx.go(page, '/albums');
        await page.waitForSelector('.tile[data-album="50"]', { timeout: 15000 });
        await page.locator('.tile[data-album="50"]').dispatchEvent('contextmenu');
        await until(async () => (await menuLabels(page)).includes('Tag…'), `${at}: Tag… in the tile's menu`);
        await page.click('.popover.menu:not([hidden]) .pop-item:has-text("Tag…")');
        if (await until(async () => !!(await page.$('dialog.tagdialog [data-tdmatch]')), `${at}: the tile's Tag dialog's Match this album`)) {
          await page.screenshot({ path: path.join(SHOTS, `${at}-5-tile-tag-dialog.png`) });
          // Its songs are read on the press: the button is busy meanwhile, and a dialog closed then goes nowhere
          let release; const held = new Promise((r) => { release = r; });
          await page.route(/\/v1\/library\/albums\/50\/tracks(\?.*)?$/, async (r) => { await Promise.race([held, sleep(15000)]); return r.fallback(); });
          await page.click('dialog.tagdialog [data-tdmatch]');
          const isBusy = await until(async () => page.evaluate(() => document.querySelector('dialog.tagdialog [data-tdmatch]')?.getAttribute('aria-busy') === 'true'), `${at}: Match this album busy`, 3000);
          check(isBusy, `${at}: Match this album is busy while the album's songs are read`);
          if (await page.$('dialog.tagdialog #tdclose')) await page.click('dialog.tagdialog #tdclose');
          release(); await sleep(800);
          check(await page.evaluate(() => location.pathname === '/albums'), `${at}: a dialog closed while its songs are read goes nowhere (${await page.evaluate(() => location.pathname)})`);
          await page.unroute(/\/v1\/library\/albums\/50\/tracks(\?.*)?$/);
          if (await page.evaluate(() => location.pathname !== '/albums')) { await fx.go(page, '/albums'); await page.waitForSelector('.tile[data-album="50"]', { timeout: 15000 }); }
          await page.locator('.tile[data-album="50"]').dispatchEvent('contextmenu');
          await until(async () => (await menuLabels(page)).includes('Tag…'), `${at}: Tag… in the tile's menu again`);
          await page.click('.popover.menu:not([hidden]) .pop-item:has-text("Tag…")');
          await until(async () => !!(await page.$('dialog.tagdialog [data-tdmatch]')), `${at}: the tile's Tag dialog again`);
          await page.click('dialog.tagdialog [data-tdmatch]');
          await onMatchSongs(page, at, 'the tile\'s Tag dialog\'s Match this album');
          await page.goBack();
          check(await until(async () => page.evaluate(() => location.pathname === '/albums'), `${at}: Back to Albums`), `${at}: one Back after the tile's Match this album returns to Albums`);
        }
        // 5. One of its songs matched (its id is the MusicBrainz one), the album still not: ⋯ says Wrong match?…,
        // and ⋯ › Tag…'s dialog still leads to matching it
        const partly = await page.evaluate(async (rec) => { const j = await (await fetch('/v1/item/album/lib-50', { headers: { authorization: 'Bearer fixture-owner' } })).json(); j.songs = j.songs.map((t, k) => (k ? t : { ...t, id: `mb-${rec}` })); return j; }, REC);
        await page.route(/\/v1\/item\/album\/lib-50(\?.*)?$/, (r) => r.fulfill({ json: partly }));
        await fx.go(page, '/album/lib-50');
        await page.waitForSelector('#imore', { timeout: 15000 });
        await page.click('#imore');
        await until(async () => (await menuLabels(page)).includes('Tag…'), `${at}: the partly matched album's ⋯`);
        const pl = await menuLabels(page);
        check(pl.includes('Wrong match?…') && !pl.includes('Match this album…'), `${at}: an album with a matched song keeps Wrong match?… (${pl.join(' · ')})`);
        await page.click('.popover.menu:not([hidden]) .pop-item:has-text("Tag…")');
        check(await until(async () => !!(await page.$('dialog.tagdialog [data-tdmatch]')), `${at}: the partly matched album's Tag dialog's Match this album`), `${at}: its Tag dialog still has Match this album`);
        await page.keyboard.press('Escape');
        await page.unroute(/\/v1\/item\/album\/lib-50(\?.*)?$/);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
