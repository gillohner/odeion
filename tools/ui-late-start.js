// Music started while a big list is still loading stays on: the list's songs, once in, start nothing.
// Before, they replaced whatever was played (or added) while they loaded.
//   * This browser, someone's shared collection: Play reads its songs from the library first (held by a
//     gate here); Bookmarks' Play pressed during the reads plays Bookmarks' songs at once, and they are
//     still the queue once the collection's songs are read;
//   * Songs' Play all on a library bigger than the list on screen loads every song first; Bookmarks'
//     Play pressed during the load, on This browser and on a node zone (Kitchen): Bookmarks' songs go
//     at once, and once the library is in they are still the queue, nothing more sent to the zone, and
//     Play all works again;
//   * on a phone (412 px), a song added from Bookmarks' row menu while Songs' Play all (or Shuffle) loads
//     the library, on This browser and on Kitchen: the song goes in at once (an add), and once the library is in
//     the added song is still the queue (on Kitchen nothing more is sent), and Play all works again;
//   * the other way round, on This browser: a collection's Play from the Collections list (where its
//     songs play from is held by a gate here) and then Songs' Play all: the collection's songs, in
//     before the library, start nothing (nothing is queued while the library loads), and the library
//     plays once it is in (the last press is the last word, whichever list comes first).
//   * on Kitchen, a collection's Play from the Collections list (the node's answer held here) and then
//     Bookmarks' Play: the collection's "Queued 3 songs; 1 not playable here", or its failure, is not said
//     over Bookmarks' Play, and Bookmarks' songs are sent; with nothing pressed since, it is said.
//     With an album's Play pressed since whose songs are gone from the library, that Play says so: a
//     collection that failed meanwhile never leaves the press with no message at all.
//   * Search's Top result played on Kitchen, then the zone switched to This browser while the album's
//     page is read: with Bookmarks played there after the switch, Bookmarks' songs stay the queue once
//     the album comes; with nothing pressed there since, the album plays on This browser, as before;
//     two albums' Play pressed on Kitchen before the switch: the second press's songs are the queue,
//     whichever answers first (run both ways round).
// At 1280 px (the presses are the same on every layout), the add case at 412 px. Isolated API fixtures; no node needed.
//   node tools/ui-late-start.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'late-start-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const song = (id, title) => ({ ...fx.track, id, title, mbid: null, canonical_uri: null, canonical: `https://example.com/song/${id}` });
const tracks = Array.from({ length: 6 }, (_, i) => song(i + 1, `Song ${i + 1}`));
const KEY = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o'; const ID = '0035WKVKQDHSM';
const shared = (ts) => ({
  [`/shared/${KEY}/playlists/${ID}`]: { body: {
    summary: { id: ID, name: 'Night drives', items: ts.length, link: 'https://example.com/night-drives', description: '' },
    entries: ts.map((t) => ({ kind: 'track', uri: t.canonical })),
    play_from: { order: { order: ['library'], services: [] }, own_order: false, items: ts.map((t, i) => ({ index: i, uri: t.canonical, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) },
  } },
  // (its library songs are read one by one before they play)
  ...Object.fromEntries(ts.map((t) => [`/library/tracks/${t.id}`, { body: t }])),
});
const favs = (ts) => ({ '/favourites': { body: { uris: ts.map((t) => `track:${t.id}`), tracks: ts, albums: [], artists: [], other: [] } } });
const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
const kitchenFixtures = { '/zones': { body: [kitchen] }, '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }] }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } }, '/zones/kitchen/load': { body: kitchen } };
// (the node's events name the zone too, or the app falls back to This browser)
const kitchenEvents = (context) => context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] })); });
const queue = (page) => page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id); } catch { return []; } });
const queuedIs = (page, n, timeout = 5000) => page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, n, { timeout }).then(() => true, () => false);
// (from another page, click Library then Bookmarks in .libnav, or #main .libnav [data-libnav="favourites"] when in Library)
const toLibView = async (page, lv) => {
  const chip = `#main .libnav [data-libnav="${lv}"]`;
  if (!(await page.locator(chip).count())) {
    await page.click('.sidebar .nav-item[data-view="library"], [data-bnav="library"]');
    await page.locator(chip).waitFor({ timeout: 3000 });
  }
  await page.evaluate((s) => document.querySelector(s).click(), chip);
};
const toBookmarks = async (page) => { await toLibView(page, 'favourites'); await page.locator('#favplay').waitFor({ timeout: 3000 }); };

(async () => {
  const browser = await chromium.launch();
  try {
    const width = 1280;
    // ---- This browser: Bookmarks played while a shared collection's songs are read -----------------
    {
      const at = `${width} This browser, Bookmarks played while a shared collection's songs are read`;
      const saved = [21, 22].map((id) => song(id, `Saved ${id}`));
      let relRead; const readHeld = new Promise((r) => { relRead = r; });
      const { page, context, state } = await fx.create(browser, width, { tracks, zone: 'browser', fixtures: { ...shared(tracks), ...favs(saved) } });
      try {
        await page.route(/\/v1\/library\/tracks\/\d+$/, async (r) => { await readHeld; return r.fallback(); });
        await fx.go(page, `/shared/${KEY}/${ID}`);
        const there = await page.locator('#shplay').waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: Play is there`);
        if (there) {
          let trackReqs = 0; let started = false;
          page.on('request', (req) => { if (started && /\/v1\/library\/tracks\/\d+$/.test(new URL(req.url()).pathname)) trackReqs++; });
          let answered = 0; page.on('requestfinished', (r) => { if (/\/v1\/library\/tracks\/\d+$/.test(new URL(r.url()).pathname)) answered++; });
          started = true;
          await page.click('#shplay');
          await toBookmarks(page);
          await page.click('#favplay');
          const first = await queuedIs(page, 2);
          check(first && answered === 0 && JSON.stringify(await queue(page)) === '[21,22]', `${at}: Bookmarks' Play, pressed while the collection's songs are read (${answered} answered), plays Bookmarks' songs`);
          relRead();
          for (let k = 0; k < 100 && answered < tracks.length; k++) await page.waitForTimeout(50);
          await page.waitForTimeout(2500); // (and what they would start, saved: This browser saves its queue every 2 s)
          const q = await queue(page);
          await page.screenshot({ path: path.join(SHOTS, `shared-${width}.png`) });
          check(answered === tracks.length && trackReqs === tracks.length && JSON.stringify(q) === '[21,22]', `${at}: once the collection's ${tracks.length} songs are read, Bookmarks' songs are still the queue (${JSON.stringify(q)}, ${answered} answered, ${trackReqs} asked)`);
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- Songs' Play all on a big library, Bookmarks played while it loads ----------------------------
    for (const zone of ['browser', 'kitchen']) {
      const at = `${width} ${zone === 'browser' ? 'This browser' : 'Kitchen'}, Bookmarks played while Songs' Play all loads the library`;
      const TOTAL = 1500; const all = Array.from({ length: TOTAL }, (_, i) => song(i + 1, `Song ${i + 1}`));
      let hold = null; const held = new Promise((r) => { hold = r; });
      const saved = [2001, 2002].map((id) => song(id, `Saved ${id}`));
      const fixtures = { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } }, ...favs(saved), ...(zone === 'kitchen' ? kitchenFixtures : {}) };
      const { page, context, state } = await fx.create(browser, width, { tracks: all.slice(0, 100), zone, fixtures });
      try {
        if (zone === 'kitchen') await kitchenEvents(context);
        // (the page's own first read is a screenful; Play all reads the rest a thousand at a time, the
        // second thousand held until Bookmarks' Play went)
        let served = 0; // (the held second thousand, answered)
        await context.route('**/v1/library/tracks?*', async (r) => {
          const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100); const after = Number(u.searchParams.get('after') || 0);
          if (limit !== 1000) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
          if (after) await held;
          try { await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(after, after + 1000), next: null }) }); if (after) served++; } catch { /* gone */ }
        });
        await fx.go(page, '/tracks');
        const there = await page.locator('#shuffle').waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: Play all is there`);
        if (there) {
          if (zone === 'kitchen') await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          const t0 = Date.now();
          // (each queue sent to Kitchen since the press, by its number of songs)
          const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).map((h) => { try { const b = JSON.parse(h.body); return (b.items || b.track_ids || []).length; } catch { return -1; } });
          await page.click('#shuffle');
          const loading = await page.waitForFunction(() => document.querySelector('#shuffle')?.disabled, null, { timeout: 3000 }).then(() => true, () => false);
          check(loading, `${at}: Play all waits while the library loads`);
          await toBookmarks(page);
          await page.click('#favplay');
          const first = zone === 'browser'
            ? await queuedIs(page, 2)
            : await (async () => { for (let k = 0; k < 100 && !sent().length; k++) await page.waitForTimeout(50); return JSON.stringify(sent()) === '[2]'; })();
          check(first, `${at}: Bookmarks' two songs go at once, while the library loads (${zone === 'browser' ? JSON.stringify(await queue(page)) : JSON.stringify(sent())})`);
          hold();
          for (let k = 0; k < 100 && !served; k++) await page.waitForTimeout(50);
          check(served === 1, `${at}: the library's second thousand was answered (${served})`);
          // (Songs again, in the app: Play all can be pressed again once its load has played or been
          // turned down, so what it did is in by then)
          await page.evaluate(() => document.querySelector('#main .libnav [data-libnav="tracks"]').click());
          const again = await page.waitForFunction(() => { const b = document.querySelector('#shuffle'); return b && !b.disabled; }, null, { timeout: 5000 }).then(() => true, () => false);
          check(again && !(await page.locator('.toast.show', { hasText: 'Loading' }).count()), `${at}: Play all works again, no "Loading" left`);
          await page.waitForTimeout(2500); // (This browser saves its queue every 2 s)
          if (zone === 'browser') {
            const q = await queue(page);
            check(JSON.stringify(q) === '[2001,2002]', `${at}: once the library is in, Bookmarks' songs are still the queue (${q.length} queued: ${JSON.stringify(q.slice(0, 4))})`);
          } else {
            check(JSON.stringify(sent()) === '[2]', `${at}: once the library is in, nothing more is sent to Kitchen (${JSON.stringify(sent())})`);
          }
          await page.screenshot({ path: path.join(SHOTS, `songs-${zone}-${width}.png`) });
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- Songs' Play all or Shuffle on a big library, a song added to the queue while it loads ---------
    // (on a phone, from Bookmarks' row menu: the add is the last word, the library's songs start nothing
    // once in and the added song is not lost; on Kitchen nothing more is sent after the add)
    for (const [press, zone] of [['#shuffle', 'browser'], ['#allshuffle', 'browser'], ['#shuffle', 'kitchen'], ['#allshuffle', 'kitchen']]) {
      const pw = 412; const name = press === '#shuffle' ? 'Play all' : 'Shuffle';
      const at = `${pw} ${zone === 'browser' ? 'This browser' : 'Kitchen'}, a song added to the queue while Songs' ${name} loads the library`;
      const TOTAL = 1500; const all = Array.from({ length: TOTAL }, (_, i) => song(i + 1, `Song ${i + 1}`));
      let hold = null; const held = new Promise((r) => { hold = r; });
      const saved = [2001].map((id) => song(id, `Saved ${id}`));
      const fixtures = { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } }, ...favs(saved), ...(zone === 'kitchen' ? kitchenFixtures : {}) };
      const { page, context, state } = await fx.create(browser, pw, { mobile: true, tracks: all.slice(0, 100), zone, fixtures });
      try {
        if (zone === 'kitchen') await kitchenEvents(context);
        let served = 0; // (the held second thousand, answered)
        await context.route('**/v1/library/tracks?*', async (r) => {
          const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100); const after = Number(u.searchParams.get('after') || 0);
          if (limit !== 1000) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
          if (after) await held;
          try { await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(after, after + 1000), next: null }) }); if (after) served++; } catch { /* gone */ }
        });
        await fx.go(page, '/tracks');
        const there = await page.locator(press).waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: ${name} is there`);
        if (there) {
          if (zone === 'kitchen') await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          const t0 = Date.now();
          // (each queue change sent to Kitchen since the press: its number of songs and whether it replaces)
          const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).map((h) => { try { const b = JSON.parse(h.body); return `${(b.items || b.track_ids || []).length}${h.v.endsWith('/load') || b.replace ? ' replace' : ''}`; } catch { return '?'; } });
          await page.tap(press);
          const loading = await page.waitForFunction((sel) => document.querySelector(sel)?.disabled, press, { timeout: 3000 }).then(() => true, () => false);
          check(loading, `${at}: ${name} waits while the library loads`);
          await toBookmarks(page);
          const more = page.locator('#main button[aria-label^="More for Saved 2001"]').first();
          const menu = await more.waitFor({ timeout: 3000 }).then(() => true, () => false);
          check(menu, `${at}: the Bookmarks song's More is there`);
          const added = menu && await more.tap().then(() => page.getByRole('menuitem', { name: 'Add to queue' }).tap()).then(() => true, () => false);
          check(added, `${at}: its menu's Add to queue was tapped`);
          const first = zone === 'browser'
            ? await queuedIs(page, 1)
            : await (async () => { for (let k = 0; k < 100 && !sent().length; k++) await page.waitForTimeout(50); return JSON.stringify(sent()) === '["1"]'; })();
          check(first, `${at}: the song is added at once${zone === 'kitchen' ? ' (an add, not a new queue)' : ''}, while the library loads (${zone === 'browser' ? JSON.stringify(await queue(page)) : JSON.stringify(sent())})`);
          hold();
          for (let k = 0; k < 100 && !served; k++) await page.waitForTimeout(50);
          check(served === 1, `${at}: the library's second thousand was answered (${served})`);
          await page.evaluate(() => document.querySelector('#main .libnav [data-libnav="tracks"]').click());
          const again = await page.waitForFunction((sel) => { const b = document.querySelector(sel); return b && !b.disabled; }, press, { timeout: 5000 }).then(() => true, () => false);
          check(again && !(await page.locator('.toast.show', { hasText: 'Loading' }).count()), `${at}: ${name} works again, no "Loading" left`);
          await page.waitForTimeout(2500); // (This browser saves its queue every 2 s)
          if (zone === 'browser') {
            const q = await queue(page);
            check(JSON.stringify(q) === '[2001]', `${at}: once the library is in, the added song is still the queue (${q.length} queued: ${JSON.stringify(q.slice(0, 4))})`);
          } else {
            check(JSON.stringify(sent()) === '["1"]', `${at}: once the library is in, nothing more is sent to Kitchen (${JSON.stringify(sent())})`);
          }
          await page.screenshot({ path: path.join(SHOTS, `songs-add-${zone}-${press.slice(1)}-${pw}.png`) });
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- This browser: a collection's Play from the list, then Songs' Play all: the library plays ------
    {
      const at = `${width} This browser, a collection played from the list, then Songs' Play all`;
      const TOTAL = 1500; const all = Array.from({ length: TOTAL }, (_, i) => song(i + 1, `Song ${i + 1}`));
      let hold = null; const held = new Promise((r) => { hold = r; });
      let relPf = null; const pfHeld = new Promise((r) => { relPf = r; });
      const fixtures = { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } } };
      const { page, context, state } = await fx.create(browser, width, { tracks: all.slice(0, 100), zone: 'browser', fixtures, collections: [fx.summary] });
      try {
        await page.route('**/v1/playlists/c1/play-from', async (r) => { await pfHeld; return r.fallback(); });
        await context.route('**/v1/library/tracks?*', async (r) => {
          const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100); const after = Number(u.searchParams.get('after') || 0);
          if (limit !== 1000) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
          if (after) await held;
          try { await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(after, after + 1000), next: null }) }); } catch { /* gone */ }
        });
        await fx.go(page, '/playlists');
        const there = await page.locator('[data-plplay]').first().waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: the collection's Play is there`);
        if (there) {
          const t0 = Date.now();
          let pfIn = false; page.on('requestfinished', (r) => { if (new URL(r.url()).pathname === '/v1/playlists/c1/play-from') pfIn = true; });
          await page.locator('[data-plplay]').first().click();
          await toLibView(page, 'tracks');
          await page.locator('#shuffle').waitFor({ timeout: 5000 });
          await page.click('#shuffle');
          const beforeRelease = !pfIn;
          relPf();
          for (let k = 0; k < 100 && !pfIn; k++) await page.waitForTimeout(50);
          const pf = state.hits.filter((h) => h.v === '/playlists/c1/play-from' && h.at >= t0).length;
          check(beforeRelease && pf === 1 && pfIn, `${at}: Play all pressed while the collection's songs are still found (${pf} read)`);
          await page.waitForTimeout(2500); // (what they would start, saved: This browser saves its queue every 2 s)
          const before = await queue(page);
          check(!before.length, `${at}: while the library loads, the collection's songs start nothing (${JSON.stringify(before)} queued)`);
          hold();
          const went = await queuedIs(page, TOTAL, 5000);
          const q = await queue(page);
          check(went && q.length === TOTAL, `${at}: once the library is in, it is the queue (${q.length} queued: ${JSON.stringify(q.slice(0, 4))})`);
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- Kitchen: a collection's Play from the list, then Bookmarks' Play while it is sent --------------
    // (the collection's answer is held until Bookmarks' Play went: its "Queued 3 songs; 1 not playable here",
    // or its failure, is not said over the later press; with nothing pressed since, it is said, as before)
    for (const [answer, later] of [['ok', true], ['fail', true], ['ok', false]]) {
      const at = `${width} Kitchen, a collection played from the list${later ? ', then Bookmarks played while it is sent' : ', nothing pressed since'} (${answer === 'ok' ? 'queued' : 'failed'})`;
      const saved = [2001, 2002].map((id) => song(id, `Saved ${id}`));
      let relPlay = null; const playHeld = new Promise((r) => { relPlay = r; });
      let playSeen = false; let playDone = false;
      const fixtures = { ...favs(saved), ...kitchenFixtures, '/zones/kitchen/shuffle': { body: kitchen } };
      const { page, context, state } = await fx.create(browser, width, { tracks, zone: 'kitchen', fixtures, collections: [fx.summary] });
      try {
        await kitchenEvents(context);
        await page.route('**/v1/playlists/c1/play', async (r) => {
          if (r.request().method() !== 'POST') return r.fallback();
          playSeen = true; await playHeld;
          try {
            await (answer === 'ok'
              ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ queued: 3, missing: ['https://example.com/song/gone'] }) })
              : r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Kitchen is not answering' }) }));
          } catch { /* gone */ }
          playDone = true;
        });
        await fx.go(page, '/playlists');
        const there = await page.locator('[data-plplay]').first().waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: the collection's Play is there`);
        if (there) {
          await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          const t0 = Date.now();
          const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).map((h) => { try { const b = JSON.parse(h.body); return (b.items || b.track_ids || []).length; } catch { return -1; } });
          await page.locator('[data-plplay]').first().click();
          for (let k = 0; k < 100 && !playSeen; k++) await page.waitForTimeout(50);
          check(playSeen, `${at}: the collection's Play is sent to the node (POST /v1/playlists/c1/play)`);
          if (later) {
            await toBookmarks(page);
            await page.click('#favplay');
            await page.waitForTimeout(300);
          }
          relPlay();
          for (let k = 0; k < 100 && !playDone; k++) await page.waitForTimeout(50);
          check(playDone, `${at}: the collection's answer came (POST /v1/playlists/c1/play)`);
          await page.waitForTimeout(800);
          const said = await page.locator('.toast', { hasText: answer === 'ok' ? 'Queued 3 songs; 1 not playable here' : 'Kitchen is not answering' }).count();
          if (later) {
            check(said === 0, `${at}: the collection's ${answer === 'ok' ? '"Queued 3 songs"' : 'failure'} is not said over Bookmarks' Play (${said} toasts)`);
            for (let k = 0; k < 100 && !sent().includes(2); k++) await page.waitForTimeout(50);
            check(sent().includes(2), `${at}: Bookmarks' 2 songs are sent to Kitchen (${JSON.stringify(sent())})`);
          } else {
            check(said === 1, `${at}: the collection's "Queued 3 songs; 1 not playable here" is said (${said} toasts)`);
          }
          await page.screenshot({ path: path.join(SHOTS, `collection-kitchen-${answer}-${later ? 'later' : 'alone'}-${width}.png`) });
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { relPlay(); await context.close(); }
    }
    // ---- Kitchen: a collection's Play that fails, an album's Play pressed since whose songs are gone ------
    // (the album was removed after its tile was drawn: the node answers with no songs, so nothing plays at all)
    {
      const at = `${width} Kitchen, a collection's Play fails after an album's whose songs are gone`;
      let relPlay = null; const playHeld = new Promise((r) => { relPlay = r; });
      let playSeen = false; let playDone = false; let albumDone = false;
      const gone = { ...fx.track.album, id: 8, title: 'Gone album', album_artist: 'Sefa', artists: fx.artists, year: 2020, tracks: 2 };
      const fixtures = { ...kitchenFixtures, '/zones/kitchen/shuffle': { body: kitchen }, '/library/albums': { body: [gone] } };
      const { page, context, state } = await fx.create(browser, width, { tracks, zone: 'kitchen', fixtures, collections: [fx.summary] });
      try {
        await kitchenEvents(context);
        await page.route('**/v1/playlists/c1/play', async (r) => {
          if (r.request().method() !== 'POST') return r.fallback();
          playSeen = true; await playHeld;
          await r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Kitchen is not answering' }) }).then(() => { playDone = true; }, () => {});
        });
        await page.route('**/v1/library/albums/8/tracks', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: [] }) }).then(() => { albumDone = true; }, () => {}));
        await fx.go(page, '/playlists');
        const there = await page.locator('[data-plplay]').first().waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: the collection's Play is there`);
        if (there) {
          await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          await page.evaluate(() => {
            window.__toasts = [];
            const t = document.querySelector('#toast');
            if (t) new MutationObserver(() => { const s = t.textContent.trim(); if (s && t.classList.contains('show')) window.__toasts.push(s); }).observe(t, { childList: true, subtree: true, characterData: true, attributes: true });
          });
          await page.locator('[data-plplay]').first().click();
          for (let k = 0; k < 100 && !playSeen; k++) await page.waitForTimeout(50);
          await toLibView(page, 'albums');
          const tile = page.locator('.tile[data-album="8"] [data-tileplay]');
          await tile.waitFor({ state: 'attached', timeout: 5000 });
          await tile.click({ force: true, timeout: 5000 });
          for (let k = 0; k < 100 && !albumDone; k++) await page.waitForTimeout(50);
          relPlay();
          for (let k = 0; k < 100 && !playDone; k++) await page.waitForTimeout(50);
          check(playSeen && albumDone && playDone, `${at}: both Plays went to the node and were answered (${playSeen}, ${albumDone}, ${playDone})`);
          await page.waitForTimeout(800);
          const said = await page.evaluate(() => window.__toasts);
          check(said.some((s) => /None of these songs is in the library any more/.test(s)), `${at}: the album's Play says its songs are gone (${JSON.stringify(said)})`);
          check(!said.some((s) => /Kitchen is not answering/.test(s)), `${at}: the collection's failure is not said over it`);
          const hangs = await page.evaluate(() => !!document.querySelector('.starting') || /Starting on/.test(document.querySelector('.player')?.textContent || ''));
          check(!hangs, `${at}: nothing keeps saying it is starting`);
          await page.screenshot({ path: path.join(SHOTS, `collection-kitchen-fail-gone-album-${width}.png`) });
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { relPlay(); await context.close(); }
    }
    // ---- Search's Top result played on Kitchen, the zone switched to This browser while it is fetched --
    // (the album's page is held until the switch is done). With Bookmarks played on This browser after the
    // switch, Bookmarks' songs stay the queue once the album comes (before, it took a number of This
    // browser's on arrival and replaced them); with nothing pressed there since, the album plays on This
    // browser, the zone in use, as before
    for (const later of [true, false]) {
      const at = `${width} Kitchen, Search's Top result played, then This browser${later ? ' and Bookmarks played there' : ', nothing pressed there'}`;
      const album = [31, 32, 33].map((id) => song(id, `Album song ${id}`));
      const saved = [41, 42].map((id) => song(id, `Saved ${id}`));
      const hit = { kind: 'album', id: `lib-${fx.track.album.id}`, title: fx.track.album.title, subtitle: 'Sefa', keys: [`album:${fx.track.album.id}`], exact: true, sources: ['library'] };
      const itemPath = `/item/album/lib-${fx.track.album.id}`;
      let relItem; const itemHeld = new Promise((r) => { relItem = r; });
      const { page, context, state } = await fx.create(browser, width, { tracks: album, zone: 'kitchen', searchHits: [hit], fixtures: { ...favs(saved), ...kitchenFixtures, ...Object.fromEntries(album.map((s) => [`/library/tracks/${s.id}`, { body: s }])) } });
      try {
        await kitchenEvents(context);
        await page.route(`**/v1${itemPath}`, async (r) => { await itemHeld; return r.fallback(); });
        let answered = 0; page.on('requestfinished', (r) => { if (new URL(r.url()).pathname === `/v1${itemPath}`) answered++; });
        await fx.go(page, `/search?q=${encodeURIComponent(fx.track.album.title)}`);
        const there = await page.locator('#stop [data-splaytop]').waitFor({ timeout: 6000 }).then(() => true, () => false);
        check(there, `${at}: the Top result's Play is there`);
        if (there) {
          await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          const t0 = Date.now();
          const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).length;
          await page.click('#stop [data-splaytop]');
          await page.click('#zonebtn');
          await page.click('#zonepop [data-zone="browser"]');
          const switched = await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'browser', null, { timeout: 5000 }).then(() => true, () => false);
          if (later) {
            await toBookmarks(page);
            await page.click('#favplay');
            const first = await queuedIs(page, 2, 5000);
            check(first && JSON.stringify(await queue(page)) === '[41,42]', `${at}: Bookmarks' Play on This browser plays Bookmarks' songs (${JSON.stringify(await queue(page))})`);
          }
          const beforeRelease = answered === 0;
          relItem();
          for (let k = 0; k < 100 && !answered; k++) await page.waitForTimeout(50);
          await page.waitForTimeout(2500); // (its songs read and what they start saved: This browser saves its queue every 2 s)
          const q = await queue(page);
          await page.screenshot({ path: path.join(SHOTS, `crosszone-${later ? 'later' : 'none'}-${width}.png`) });
          check(switched && beforeRelease && answered === 1, `${at}: the zone was switched${later ? ' and Bookmarks played' : ''} while the album's page was held (${answered} answered)`);
          if (later) check(JSON.stringify(q) === '[41,42]', `${at}: once the album's page is in, Bookmarks' songs are still the queue (${JSON.stringify(q)})`);
          else check(JSON.stringify(q) === '[31,32,33]', `${at}: the album plays on This browser, the zone in use (${JSON.stringify(q)})`);
          check(sent() === 0, `${at}: nothing is sent to Kitchen (${sent()})`);
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- Two album tiles' Play on Kitchen, both held until the zone is switched to This browser:
    // the second press, the last, is the queue, whichever answers first. Run both ways: the first
    // press's songs answered first (the second's start after the first had played), then the other
    // way round (the first's, coming last, start nothing against the second's number).
    for (const firstAnswers of [true, false]) {
      const at = `${width} Kitchen, two albums' Play pressed, then This browser (the ${firstAnswers ? 'first' : 'second'} press answers first)`;
      const firstSongs = [31, 32, 33].map((id) => song(id, `Album song ${id}`));
      const secondSongs = [36, 37].map((id) => song(id, `Later song ${id}`));
      const albums = [{ ...fx.track.album, id: 7, title: 'Album Seven', album_artist: 'Sefa', year: 2020, tracks: 3 }, { ...fx.track.album, id: 8, title: 'Album Eight', album_artist: 'Sefa', year: 2021, tracks: 2 }];
      const { page, context, state } = await fx.create(browser, width, { tracks: firstSongs, zone: 'kitchen', fixtures: { ...kitchenFixtures, '/library/albums': { body: albums } } });
      try {
        await kitchenEvents(context);
        let asked = 0; let answered = 0; const order = []; // (the albums, as they answered)
        const held = { 7: null, 8: null };
        const gates = { 7: new Promise((r) => { held[7] = r; }), 8: new Promise((r) => { held[8] = r; }) };
        await page.route(/\/v1\/library\/albums\/[78]\/tracks/, async (r) => {
          const id = /\/albums\/8\//.test(r.request().url()) ? 8 : 7; asked++;
          await gates[id];
          try { await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: id === 8 ? secondSongs : firstSongs }) }); answered++; order.push(id); } catch { /* gone */ }
        });
        await fx.go(page, '/albums');
        const there = await page.locator('.tile[data-album="8"] [data-tileplay]').waitFor({ state: 'attached', timeout: 6000 }).then(() => true, () => false);
        check(there, `${at}: both albums' Play are there`);
        if (there) {
          await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          const t0 = Date.now();
          const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).length;
          await page.click('.tile[data-album="7"] [data-tileplay]');
          await page.click('.tile[data-album="8"] [data-tileplay]');
          for (let k = 0; k < 100 && asked < 2; k++) await page.waitForTimeout(50);
          await page.click('#zonebtn');
          await page.click('#zonepop [data-zone="browser"]');
          const switched = await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'browser', null, { timeout: 5000 }).then(() => true, () => false);
          const beforeRelease = answered === 0;
          const seq = firstAnswers ? [7, 8] : [8, 7];
          held[seq[0]]();
          for (let k = 0; k < 100 && answered < 1; k++) await page.waitForTimeout(50);
          held[seq[1]]();
          for (let k = 0; k < 100 && answered < 2; k++) await page.waitForTimeout(50);
          await page.waitForTimeout(2500); // (what they start saved: This browser saves its queue every 2 s)
          const q = await queue(page);
          await page.screenshot({ path: path.join(SHOTS, `crosszone-twice-${firstAnswers ? 'first' : 'second'}-${width}.png`) });
          const want = JSON.stringify(seq);
          check(switched && beforeRelease && asked === 2 && answered === 2 && JSON.stringify(order) === want, `${at}: both presses asked for their songs and the zone was switched before either answered (${asked} asked, ${answered} answered, albums in ${JSON.stringify(order)})`);
          check(JSON.stringify(q) === '[36,37]', `${at}: once both are in, the second press's songs are the queue (${JSON.stringify(q)})`);
          check(sent() === 0, `${at}: nothing is sent to Kitchen (${sent()})`);
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- Kitchen: overtaken playSharedCollection from Following suppresses stale error/left-out toast ----
    {
      const at = `${width} Kitchen, overtaken Following Play drops stale shared-collection error`;
      const saved = [51, 52].map((id) => song(id, `Saved ${id}`));
      let relShared; const sharedHeld = new Promise((r) => { relShared = r; });
      const { page, context, state } = await fx.create(browser, width, {
        tracks: saved, zone: 'kitchen',
        fixtures: {
          ...kitchenFixtures,
          ...favs(saved),
          '/shared/following': { body: [{ link: `pubky://${KEY}/pub/social/v1/posts/${ID}`, user: KEY, id: ID, name: 'Night drives', by: 'Rhea', items: 1, covers: [] }] },
        },
      });
      try {
        await kitchenEvents(context);
        let sharedAsked = false; let sharedDone = false;
        await page.route(new RegExp(`/v1/shared/${KEY}/playlists/${ID}$`), async (r) => {
          sharedAsked = true;
          await sharedHeld;
          sharedDone = true;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
            summary: { id: ID, name: 'Night drives', items: 0, link: `pubky://${KEY}/pub/social/v1/posts/${ID}`, description: '' },
            entries: [],
            play_from: { items: [] },
          }) });
        });
        await fx.go(page, '/playlists');
        const fp = page.locator('#plfollowed [data-fplay="0"]');
        const there = await fp.waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: Following Play button is there`);
        if (there) {
          await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          await page.evaluate(() => {
            window.__toasts = [];
            const t = document.querySelector('#toast');
            if (t) new MutationObserver(() => { const s = t.textContent.trim(); if (s && t.classList.contains('show')) window.__toasts.push(s); }).observe(t, { childList: true, subtree: true, characterData: true, attributes: true });
          });
          await fp.click();
          for (let k = 0; k < 100 && !sharedAsked; k++) await page.waitForTimeout(50);
          await toBookmarks(page);
          await page.click('#favplay');
          await page.waitForTimeout(100);
          relShared();
          for (let k = 0; k < 100 && !sharedDone; k++) await page.waitForTimeout(50);
          const loaded5152 = () => state.hits.some((h) => {
            if (h.m !== 'POST' || h.v !== '/zones/kitchen/load') return false;
            try { return JSON.stringify((JSON.parse(h.body).items || []).map((x) => x.uri)) === '["track:51","track:52"]'; } catch { return false; }
          });
          for (let k = 0; k < 100 && !loaded5152(); k++) await page.waitForTimeout(50);
          check(loaded5152(), `${at}: Bookmarks' Play loads [track:51, track:52] onto Kitchen`);
          await page.waitForTimeout(200);
          const seenToasts = await page.evaluate(() => window.__toasts);
          check(!seenToasts.some((s) => /Night drives|Nothing in/.test(s)), `${at}: overtaken shared play stays quiet (${JSON.stringify(seenToasts)})`);
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { relShared(); await context.close(); }
    }
    // ---- This browser readAndPlay album whose item falls through to discoverPlay after switching
    // to Kitchen must not overwrite Kitchen's "Starting on Kitchen…" spinner with readWait(BROWSER).
    {
      const at = `${width} This browser readAndPlay -> switch to Kitchen before discoverPlay`;
      const album8Songs = [song(36, 'Later song 36')];
      const hit = { kind: 'album', id: 'lib-7', title: 'Discover Album', subtitle: 'Sefa', keys: ['album:7'], exact: true, sources: ['library'] };
      const album7Fallback = {
        kind: 'album', id: 'lib-7', title: 'Discover Album', artist: { name: 'Sefa', id: 'lib-11' },
        uri: 'https://tidal.com/album/7', open_on: [{ url: 'https://tidal.com/album/7' }],
        songs: [{ no: 1, title: 'Lookup song', artist: 'Sefa', id: 'tidal-7', page: 'https://tidal.com/track/7', uri: null }],
        albums: [], versions: [], also_on: [], about: [], connect: [],
      };
      const albums = [{ ...fx.track.album, id: 8, title: 'Album Eight', album_artist: 'Sefa', year: 2021, tracks: 1 }];
      let rel7; const held7 = new Promise((r) => { rel7 = r; });
      let rel8; const held8 = new Promise((r) => { rel8 = r; });
      let relDisc; const heldDisc = new Promise((r) => { relDisc = r; });
      let discAsked = false;
      const { page, context, state } = await fx.create(browser, width, {
        tracks: album8Songs, zone: 'browser', searchHits: [hit],
        fixtures: { ...kitchenFixtures, '/library/albums': { body: albums } },
      });
      try {
        await kitchenEvents(context);
        await page.route('**/v1/item/album/lib-7', async (r) => { await held7; return r.fulfill({ contentType: 'application/json', body: JSON.stringify(album7Fallback) }); });
        await page.route('**/v1/library/albums/8/tracks', async (r) => { await held8; return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: album8Songs }) }); });
        await page.route('**/v1/discover/play*', async (r) => {
          discAsked = true; await heldDisc;
          return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ plays_from: { service: 'tidal', label: 'TIDAL' }, items: [{ uri: 'tidal:track:7', title: 'Tidal 7', artist: 'Sefa' }] }) });
        });
        await fx.go(page, '/search?q=Discover');
        await page.waitForSelector('#stop [data-splaytop]');
        await page.click('#stop [data-splaytop]');
        await page.click('#zonebtn');
        await page.click('#zonepop [data-zone="kitchen"]');
        await page.waitForFunction(() => /Kitchen/.test((document.querySelector('#zonename, #zonebtn') || {}).textContent || ''), null, { timeout: 5000 });
        await toLibView(page, 'albums');
        await page.waitForSelector('.tile[data-album="8"] [data-tileplay]');
        await page.click('.tile[data-album="8"] [data-tileplay]');
        await page.waitForFunction(() => /Starting on Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 });
        const zoneBeforeDisc = await page.evaluate(() => document.querySelector('.player')?.textContent?.trim() || '');
        rel7();
        for (let k = 0; k < 100 && !discAsked; k++) await page.waitForTimeout(40);
        await page.waitForTimeout(80);
        const zoneAfterDisc = await page.evaluate(() => document.querySelector('.player')?.textContent?.trim() || '');
        check(discAsked && /Starting on Kitchen/.test(zoneBeforeDisc) && /Starting on Kitchen/.test(zoneAfterDisc), `${at}: discoverPlay does not overwrite Kitchen spinner (${zoneBeforeDisc} -> ${zoneAfterDisc})`);
        relDisc(); rel8();
        await page.waitForTimeout(200);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- Missing speaker: a shared collection's Play refuses before taking askQueue / fetching; Spotify Connect plays without one ----
    {
      const pw = 412;
      const at = `${pw} Kitchen gone: Play on a shared collection refuses before taking a turn or calling off a loading Spotify Connect play`;
      const albumBody = {
        kind: 'album', id: 'lib-7', title: 'Journey', source: 'Your library', source_id: 'library',
        target: { album_id: 7 }, artist: { name: 'Sefa', id: 'lib-11' }, section: 'albums',
        plays_from: { service: 'spotify', kind: 'album', id: 'sp-7', label: 'Spotify', url: 'https://open.spotify.com/album/7', mode: 'connect' },
        spotify_uris: ['spotify:album:7'],
        songs: [{ no: 1, title: 'Track 1', artist: 'Sefa', duration_ms: 200000, uri: 'spotify:track:7', id: 'spotify-7', page: 'https://open.spotify.com/track/7', versions: [] }], versions: [], also_on: [], open_on: [], related: [], concerts: [], albums: [], about: [],
      };
      let relSpItem; const spItemHeld = new Promise((r) => { relSpItem = r; });
      let spItemAsked = false; let spPlayCalls = 0; let sharedCalls = 0;
      const PK_GONE = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
      const hit = { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'], exact: true, sources: ['library'] };
      const { page, context, state } = await fx.create(browser, pw, {
        mobile: true, tracks, zone: 'kitchen', searchHits: [hit],
        fixtures: {
          ...kitchenFixtures,
          '/sources': { body: [{ id: 'spotify', name: 'Spotify', connected: true }] },
          '/sources/spotify/devices': { body: [{ id: 'sp-dev-1', name: 'Speaker', type: 'Speaker', is_active: true }] },
          '/shared/following': { body: [{ link: `pubky://${PK_GONE}/pub/social/v1/posts/${ID}`, user: PK_GONE, id: ID, name: 'Night drives', by: 'Rhea', items: 1, covers: [] }] },
          '/discover/explore/trending-albums': {
            body: {
              items: [
                { kind: 'album', title: 'Discover Album', artist: 'Sefa', uri: 'https://musicbrainz.org/release-group/11111111-1111-4111-8111-111111111111', page: 'https://musicbrainz.org/release-group/11111111-1111-4111-8111-111111111111' },
                { kind: 'playlist', title: 'Discover Shared', uri: `pubky://${PK_GONE}/pub/social/v1/posts/${ID}`, page: `pubky://${PK_GONE}/pub/social/v1/posts/${ID}` },
              ],
            },
          },
        },
      });
      try {
        let sockGone = null;
        await context.routeWebSocket(/\/v1\/events/, (ws) => {
          sockGone = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
        });
        await page.route('**/v1/item/album/lib-7', async (r) => { spItemAsked = true; await spItemHeld; return r.fulfill({ contentType: 'application/json', body: JSON.stringify(albumBody) }); });
        await page.route('**/v1/sources/spotify/play', async (r) => { spPlayCalls++; return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
        await page.route('**/v1/discover/play*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ plays_from: { service: 'spotify', kind: 'album', id: 'sp-8', label: 'Spotify', url: 'https://open.spotify.com/album/8', mode: 'connect' }, spotify_uris: ['spotify:album:8'], track_ids: [], items: [], connect: [] }) }));
        await page.route(new RegExp(`/v1/shared/${PK_GONE}/playlists/${ID}$`), async (r) => { sharedCalls++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: { id: ID, name: 'Night drives', items: 0 }, entries: [], play_from: { items: [] } }) }); });

        // 1. Start loading a Spotify Connect album play via Search's Top result while Kitchen is still there
        await fx.go(page, '/search?q=Journey');
        await page.waitForSelector('#stop [data-splaytop]');
        await page.waitForFunction(() => /Kitchen/.test(document.body.textContent || ''), null, { timeout: 5000 }).catch(() => {});
        await page.click('#stop [data-splaytop]');
        for (let k = 0; k < 100 && !spItemAsked; k++) await page.waitForTimeout(30);

        // 2. Kitchen goes away (phone keeps Kitchen as unavailable stored zone)
        sockGone.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        await page.waitForTimeout(150);

        // 3. Following Play on /playlists: refuses, sends no GET /shared, opens #zonepop
        await page.click('#bottomnav [data-bnav="playlists"]');
        const fp = page.locator('#plfollowed [data-fplay="0"]');
        await fp.waitFor({ timeout: 5000 });
        await fp.click();
        const popOpen1 = await page.waitForFunction(() => { const p = document.querySelector('#zonepop'); return p && !p.hidden; }, null, { timeout: 3000 }).then(() => true, () => false);
        check(popOpen1 && sharedCalls === 0, `${at}: Following Play with speaker gone sends no GET /shared (${sharedCalls}) and opens #zonepop (${popOpen1})`);
        if (popOpen1) await page.keyboard.press('Escape');

        // 4. Discover, Play on a shared collection's tile: refuses, sends no GET /shared, opens #zonepop
        await page.click('#bottomnav [data-bnav="search"]');
        await page.waitForSelector('#ex-trending-albums [data-tileplay="1"]');
        await page.click('#ex-trending-albums [data-tileplay="1"]');
        const popOpen3 = await page.waitForFunction(() => { const p = document.querySelector('#zonepop'); return p && !p.hidden; }, null, { timeout: 3000 }).then(() => true, () => false);
        check(popOpen3 && sharedCalls === 0, `${at}: Discover's Play with speaker gone sends no GET /shared (${sharedCalls}) and opens #zonepop (${popOpen3})`);
        if (popOpen3) await page.keyboard.press('Escape');

        // 5. Release the earlier Spotify Connect read: the refused Play must NOT have called it off
        relSpItem();
        for (let k = 0; k < 100 && !spPlayCalls; k++) await page.waitForTimeout(50);
        check(spPlayCalls === 1, `${at}: loading Spotify Connect play still starts after a refused Play (${spPlayCalls} plays)`);

        // 6. An album that Spotify Connect plays needs no speaker of the node: it starts, no zone is asked for
        await page.waitForFunction(() => document.querySelector('#zonepop').hidden, null, { timeout: 3000 });
        await page.click('#ex-trending-albums [data-tileplay="0"]');
        for (let k = 0; k < 100 && spPlayCalls < 2; k++) await page.waitForTimeout(50);
        const popConnect = await page.evaluate(() => !document.querySelector('#zonepop').hidden);
        check(spPlayCalls === 2 && !popConnect, `${at}: an album Spotify Connect plays starts without a speaker (${spPlayCalls} plays, zone menu ${popConnect})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { relSpItem(); await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
