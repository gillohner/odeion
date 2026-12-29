// An album, artist or collection page's ⋯ is that album's, artist's or collection's menu, also when it has
// only one song. Before, a page with one song got the song's own items too (Add to Bookmarks, Start radio,
// Go to song page, Edit song info…, Remove from library; in the Android app also Download) under the album's or artist's name: "Add to Bookmarks"
// there bookmarked the song while the heart beside it, also "Add to Bookmarks", bookmarked the album or
// artist, and "Remove from library" in Sefa's ⋯ took out the song. With two songs those items were never
// there. Now the page's ⋯ is the same with one song as with two; a song's page and a song row's ⋯ keep them,
// except Bookmarks on a song's page: its heart beside the ⋯ does that, as on an album or artist page.
// Phone (360, touch) and computer (1280). Real candidate assets, isolated responses:
// node tools/ui-item-menu-kind.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'item-menu-kind-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// The song-only items (itemMenu in 18-items-select.js)
const SONG_ONLY = ['Download', 'Remove download', 'Add to Bookmarks', 'Remove from Bookmarks', 'Start radio', 'Go to song page', 'Edit song info…', 'Remove from library'];
// A second library song on the same album, by Sefa only (Dr. Peacock keeps one song)
const second = { ...fx.track, id: 2, title: 'Second Song', artists: [fx.artists[0]], mbid: null, canonical_uri: null };
// A collection with one library song and nothing else
const oneDetail = { ...fx.detail, summary: { ...fx.summary, items: 1 }, playlist: { ...fx.detail.playlist, items: [{ uri: fx.SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }] };
const onePf = { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] };
// A zone on the network (Start radio is offered there, not for this browser)
const linn = { id: 'linn', name: 'Linn', output: 'upnp:linn', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: null };
const fixtures = (one) => ({
  '/zones': { body: [linn] }, '/zones/linn/queue': { body: [] },
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
  ...(one ? { '/playlists/c1': { body: oneDetail }, '/playlists/c1/play-from': { body: onePf } } : {}),
});

// The open menu's title and items
const menuOf = (page) => page.evaluate(() => {
  const m = [...document.querySelectorAll('.popover.menu')].find((x) => x.getClientRects().length);
  return m ? [...m.querySelectorAll('.pop-title, .pop-head, button')].filter((b) => b.getClientRects().length).map((b) => b.textContent.trim().replace(/\s+/g, ' ')) : null;
});
const press = (page, loc, phone) => (phone ? loc.tap() : loc.click());
const openMenu = async (page, sel, phone) => {
  await page.waitForSelector(sel, { timeout: 8000 });
  await press(page, page.locator(sel).first(), phone);
  return until(() => menuOf(page));
};
const closeMenu = async (page) => { await page.keyboard.press('Escape'); await until(async () => !(await menuOf(page))); };

(async () => {
  const browser = await chromium.launch();
  const seen = {};
  for (const w of [360, 1280]) {
    const phone = w < 600;
    for (const one of [true, false]) {
      const tracks = one ? [fx.track] : [fx.track, second];
      const { context, page, state } = await fx.create(browser, w, { ...(phone ? { mobile: true, touch: true } : {}), tracks, collections: [fx.summary], fixtures: fixtures(one), zone: 'linn' });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [linn] })); });
      const n = one ? 'one song' : 'two songs';
      for (const [p, sel, what] of [['/album/lib-7', '#imore', 'album Journey'], ['/artist/lib-11', '#imore', 'artist Sefa'], ['/artist/lib-22', '#imore', 'artist Dr. Peacock (one song in both)'], ['/playlist/c1', '#plmore', 'collection'], ['/song/lib-1', '#imore', 'song page']]) {
        await fx.go(page, p);
        const items = await openMenu(page, sel, phone);
        await page.screenshot({ path: path.join(SHOTS, `${what.replace(/\W+/g, '-')}-${one ? 'one' : 'two'}-${w}.png`) });
        if (!items) { check(false, `${w}: ${what} (${n}): its ⋯ opens`); continue; }
        seen[`${w} ${what} ${n}`] = items;
        const own = items.filter((t) => SONG_ONLY.includes(t));
        if (what === 'song page') {
          check(['Start radio', 'Edit song info…', 'Remove from library'].every((t) => items.includes(t)), `${w}: the song page's ⋯ (${n}) keeps the song's items: ${own.join(', ')}`);
          // its heart beside the ⋯ is the one way to bookmark the song, as on an album or artist page
          const heart = await page.evaluate(() => { const b = document.querySelector('#ifav'); return !!b && !b.disabled && b.getClientRects().length > 0; });
          check(heart && !items.some((t) => /Bookmarks$/.test(t)), `${w}: the song page (${n}) has its heart and no Bookmarks item in its ⋯${items.some((t) => /Bookmarks$/.test(t)) ? ' (has one)' : ''}`);
        } else {
          check(own.length === 0, `${w}: the ${what} page's ⋯ (${n}) has no song-only item${own.length ? ' (has ' + own.join(', ') + ')' : ''}`);
          if (what === 'album Journey') check(items.includes('Rename album…') && items.includes('Play next') && items.includes('Add to collection…'), `${w}: the album's ⋯ (${n}) still has Play next, Add to collection… and Rename album…`);
          if (what === 'collection') check(items.includes('Rename…') && items.includes('Add to queue'), `${w}: the collection's ⋯ (${n}) still has Add to queue and Rename…`);
          // the page's own heart is still the one way to bookmark it
          if (what !== 'collection') check(await page.evaluate(() => { const b = document.querySelector('#ifav'); return !!b && b.getClientRects().length > 0; }), `${w}: the ${what} page (${n}) has its own heart`);
        }
        await closeMenu(page);
      }
      // A song row's ⋯ on the album page is still the song's menu (Bookmarks, its page, Remove from library)
      await fx.go(page, '/album/lib-7');
      const row = await openMenu(page, '#isongs [data-smore]', phone);
      check(!!row && ['Add to Bookmarks', 'Edit song info…', 'Remove from library'].every((t) => row.includes(t)), `${w}: a song row's ⋯ on the album page (${n}) keeps the song's items`);
      await closeMenu(page);
      // The song page's heart bookmarks that song (its ⋯ has no Bookmarks item any more), and the row's ⋯ then says so
      if (one) {
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#ifav', { timeout: 8000 });
        const from = state.hits.length;
        await press(page, page.locator('#ifav'), phone);
        const put = await until(() => state.hits.slice(from).find((h) => h.m === 'PUT' && /^\/(bookmarks|favourites)/.test(h.v)));
        check(!!put && /"track_id":1/.test(put.body || ''), `${w}: the song page's heart bookmarks the song: ${put ? put.body : 'no PUT'}`);
        const on = await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'true'));
        const sp = on && await openMenu(page, '#imore', phone);
        check(!!on && !!sp && !sp.some((t) => /Bookmarks$/.test(t)), `${w}: the bookmarked song page's ⋯ has no Remove from Bookmarks either (heart pressed: ${!!on})`);
        await closeMenu(page);
      }
      // The page's heart is the one way to bookmark the album there: it sends the album, not its song
      if (one) {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#ifav', { timeout: 8000 });
        const from = state.hits.length;
        await press(page, page.locator('#ifav'), phone);
        const put = await until(() => state.hits.slice(from).find((h) => h.m === 'PUT' && /^\/(bookmarks|favourites)/.test(h.v)));
        check(!!put && /"album_id":7/.test(put.body || '') && !/track_id/.test(put.body || ''), `${w}: the album page's heart (one song) bookmarks the album: ${put ? put.body : 'no PUT'}`);
        // Blank Rename album… explains why nothing was saved instead of closing silently
        await openMenu(page, '#imore', phone);
        await press(page, page.locator('.menu').getByText('Rename album…'), phone);
        await page.waitForSelector('dialog.dialog[open] [data-field]');
        await page.locator('dialog.dialog[open] [data-field]').fill('   ');
        await press(page, page.locator('dialog.dialog[open]').getByRole('button', { name: 'Save' }), phone);
        const msg = await until(async () => { const t = await page.evaluate(() => (document.querySelector('#toast.show') || {}).textContent || ''); return /Give the album a name/.test(t) ? t : null; });
        const editPut = state.hits.slice(from).find((h) => h.m === 'PUT' && /\/library\/albums\/7\/edit/.test(h.v));
        check(!!msg && !editPut, `${w}: blank Rename album warns ("${msg}") and sends no PUT`);
      }
      await context.close();
    }
    // In the Android app (downloads on): an artist page with one song has no Download of that song in its
    // ⋯ (with two it has none either); the song's page and its row keep Download
    {
      const { context, page } = await fx.create(browser, w, { ...(phone ? { mobile: true, touch: true } : {}), tracks: [fx.track], collections: [fx.summary], fixtures: fixtures(true), zone: 'linn' });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [linn] })); });
      await context.addInitScript(() => {
        window.pmDesktop = { version: '0.2.2', platform: 'android', nativePlayer: true };
        const st = { items: [], songs: 0, bytes: 0, favourites: false, track_ids: [], album_ids: [], playlist_ids: [], limit: 10e9, free: 40e9, keep_free: 1e9, progress: { running: false, wanted: 0, bytes_wanted: 0, done: 0, bytes_done: 0, failed: 0 } };
        window.__TAURI_INTERNALS__ = { invoke: async (cmd) => { if (cmd === 'downloads_state') return JSON.parse(JSON.stringify(st)); if (cmd.startsWith('native_')) return null; throw `no command ${cmd}`; } };
      });
      await fx.go(page, '/song/lib-1');
      const sp = await openMenu(page, '#imore', phone);
      check(!!sp && sp.includes('Download'), `${w} app: the song page's ⋯ has Download (the app's downloads are on here)`);
      await closeMenu(page);
      await fx.go(page, '/artist/lib-11');
      const ar = await openMenu(page, '#imore', phone);
      check(!!ar && !ar.includes('Download'), `${w} app: the artist Sefa page's ⋯ (one song) has no Download of that song${ar && ar.includes('Download') ? ' (has it)' : ''}`);
      await closeMenu(page);
      const row = await openMenu(page, '#isongs [data-smore]', phone);
      check(!!row && row.includes('Download'), `${w} app: the song's row ⋯ on the artist page keeps Download`);
      await context.close();
    }
    for (const what of ['album Journey', 'artist Sefa', 'collection']) {
      const a = seen[`${w} ${what} one song`]; const b = seen[`${w} ${what} two songs`];
      check(!!a && !!b && a.slice(1).join('|') === b.slice(1).join('|'), `${w}: the ${what} page's ⋯ is the same with one song as with two (${a ? a.length : '-'} / ${b ? b.length : '-'} lines)`);
    }
  }
  await browser.close();
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
