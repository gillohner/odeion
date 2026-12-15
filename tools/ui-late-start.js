// Music started while a big list is still loading stays on: the list's songs, once in, start nothing.
// Before, they replaced whatever was played (or added) while they loaded.
//   * This browser, someone's shared collection: Play reads its songs from the library first (900 ms
//     each here); Bookmarks' Play pressed during the reads plays Bookmarks' songs at once, and they are
//     still the queue once the collection's songs are read;
//   * Songs' Play all on a library bigger than the list on screen loads every song first; Bookmarks'
//     Play pressed during the load, on This browser and on a node zone (Kitchen): Bookmarks' songs go
//     at once, and once the library is in they are still the queue, nothing more sent to the zone, and
//     Play all works again;
//   * the other way round, on This browser: a collection's Play from the Collections list (where its
//     songs play from is read first, 1.5 s here) and then Songs' Play all: the collection's songs, in
//     before the library, start nothing, and the library plays once it is in (the last press is the
//     last word, whichever list comes first).
// At 1280 px (the presses are the same on every layout). Isolated API fixtures; no node needed.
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
const queuedIs = (page, n, timeout = 3000) => page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, n, { timeout }).then(() => true, () => false);
// (in the app: the page's own Bookmarks in the side bar, so what was pressed before goes on)
const toBookmarks = async (page) => { await page.evaluate(() => document.querySelector('.nav-item[data-view="favourites"]').click()); await page.locator('#favplay').waitFor({ timeout: 3000 }); };

(async () => {
  const browser = await chromium.launch();
  try {
    const width = 1280;
    // ---- This browser: Bookmarks played while a shared collection's songs are read -----------------
    {
      const at = `${width} This browser, Bookmarks played while a shared collection's songs are read`;
      const saved = [21, 22].map((id) => song(id, `Saved ${id}`));
      const { page, context, state } = await fx.create(browser, width, { tracks, zone: 'browser', fixtures: { ...shared(tracks), ...favs(saved) }, delay: (v) => (/^\/library\/tracks\/\d+$/.test(v) ? 900 : 0) });
      try {
        await fx.go(page, `/shared/${KEY}/${ID}`);
        const there = await page.locator('#shplay').waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: Play is there`);
        if (there) {
          const t0 = Date.now(); const reads = () => state.hits.filter((h) => /^\/library\/tracks\/\d+$/.test(h.v) && h.at >= t0).length;
          let answered = 0; page.on('requestfinished', (r) => { if (/\/v1\/library\/tracks\/\d+$/.test(new URL(r.url()).pathname)) answered++; });
          await page.click('#shplay');
          await toBookmarks(page);
          const ms = Date.now() - t0; // (the reads take about 1.8 s)
          await page.click('#favplay');
          const first = await queuedIs(page, 2);
          check(first && ms < 1500 && JSON.stringify(await queue(page)) === '[21,22]', `${at}: Bookmarks' Play, pressed while the collection's songs are read (${ms} ms), plays Bookmarks' songs`);
          for (let k = 0; k < 100 && answered < tracks.length; k++) await page.waitForTimeout(50); // (every read answered: about 1.8 s)
          await page.waitForTimeout(2500); // (and what they would start, saved: This browser saves its queue every 2 s)
          const q = await queue(page);
          await page.screenshot({ path: path.join(SHOTS, `shared-${width}.png`) });
          check(answered === tracks.length && reads() === tracks.length && JSON.stringify(q) === '[21,22]', `${at}: once the collection's ${tracks.length} songs are read, Bookmarks' songs are still the queue (${JSON.stringify(q)}, ${answered} read)`);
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
            : await (async () => { for (let k = 0; k < 60 && !sent().length; k++) await page.waitForTimeout(50); return JSON.stringify(sent()) === '[2]'; })();
          check(first, `${at}: Bookmarks' two songs go at once, while the library loads (${zone === 'browser' ? JSON.stringify(await queue(page)) : JSON.stringify(sent())})`);
          hold();
          for (let k = 0; k < 100 && !served; k++) await page.waitForTimeout(50);
          check(served === 1, `${at}: the library's second thousand was answered (${served})`);
          // (Songs again, in the app: Play all can be pressed again once its load has played or been
          // turned down, so what it did is in by then)
          await page.evaluate(() => document.querySelector('.nav-item[data-view="tracks"]').click());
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
    // ---- This browser: a collection's Play from the list, then Songs' Play all: the library plays ------
    {
      const at = `${width} This browser, a collection played from the list, then Songs' Play all`;
      const TOTAL = 1500; const all = Array.from({ length: TOTAL }, (_, i) => song(i + 1, `Song ${i + 1}`));
      let hold = null; const held = new Promise((r) => { hold = r; });
      const fixtures = { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } } };
      const { page, context, state } = await fx.create(browser, width, { tracks: all.slice(0, 100), zone: 'browser', fixtures, collections: [fx.summary], delay: (v) => (v === '/playlists/c1/play-from' ? 1500 : 0) });
      try {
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
          await page.locator('[data-plplay]').first().click();
          await page.evaluate(() => document.querySelector('.nav-item[data-view="tracks"]').click());
          await page.locator('#shuffle').waitFor({ timeout: 3000 });
          const ms = Date.now() - t0;
          await page.click('#shuffle');
          await page.waitForTimeout(Math.max(0, 2500 - (Date.now() - t0))); // (the collection's songs are in by now)
          const pf = state.hits.filter((h) => h.v === '/playlists/c1/play-from' && h.at >= t0).length;
          check(ms < 1400 && pf === 1, `${at}: Play all pressed while the collection's songs are still found (${ms} ms, ${pf} read)`);
          hold();
          const went = await queuedIs(page, TOTAL, 5000);
          const q = await queue(page);
          check(went && q.length === TOTAL, `${at}: once the library is in, it is the queue (${q.length} queued: ${JSON.stringify(q.slice(0, 4))})`);
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
