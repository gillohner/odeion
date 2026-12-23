// Every Play shows the same "starting" spinner while its music starts (desktop and tablet, 1280,
// 1024 and 768 px, on This browser). Before, only an album's Play and Shuffle, a row's or a tile's
// Play and the bar's did: a collection's Play and Shuffle, the Collections list's Play, a page's
// sticky Play (the bar that shows when the page's top is scrolled away), Songs' Play all, the
// Top result's Play in search and a radio station's Play gave no sign that the press was taken.
// The album's Play and Shuffle are checked too (they spun before as well). Only the Play pressed
// spins, and a Play with an icon keeps its width: the spinner takes the icon's place and is as big
// (it was 2 px smaller, so the button and the ones beside it moved). Songs' Play all has its play
// icon, as every page-wide Play (below 380 px in the phone layout only its words: a spinner after them).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-play-starting.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'play-starting-shots'));
fs.mkdirSync(shots, { recursive: true });

let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };

// An album of 30 songs (the album page is taller than the window, so its sticky bar can show)
const tracks = Array.from({ length: 30 }, (_, k) => ({ ...fx.track, id: k + 1, title: k ? `Song ${k + 1}` : fx.track.title, track_no: k + 1 }));
const station = { id: 'st1', name: 'Fixture FM', url: 'https://radio.example/stream', country: 'CH', tags: ['jazz'] };
const searchHits = [{ kind: 'song', id: 'lib-1', track_id: 1, title: fx.track.title, subtitle: 'Sefa, Dr. Peacock', album: 'Journey', sources: ['library'], exact: true }];
const FIXTURES = { '/radio/stations': { body: { stations: [station] } }, ...Object.fromEntries(tracks.map((t) => [`/library/tracks/${t.id}`, { body: t }])), '/playlists/c1': fx.twoSongs['/playlists/c1'], '/playlists/c1/play-from': fx.twoSongs['/playlists/c1/play-from'] }; // (a collection of two songs: Shuffle shows from two)

// [what, route, selector, and 'sticky': the page scrolled down first, so its sticky bar shows]
const CASES = [
  ['the album\'s Play', '/album/lib-7', '#iplay'],
  ['the album\'s Shuffle', '/album/lib-7', '#ishuffle'],
  ['the album\'s sticky Play', '/album/lib-7', '.stickyhead:not([hidden]) [data-sticky-play]', 'sticky'],
  ['the collection\'s Play', '/playlist/c1', '#plplay'],
  ['the collection\'s Shuffle', '/playlist/c1', '#plshuffle'],
  ['the Collections list\'s Play', '/playlists', '[data-plplay]'],
  ['Songs\' Play all', '/tracks', '#shuffle'],
  ['the Top result\'s Play', '/search?q=Journey%20Through%20Time', '[data-splaytop]'],
  ['a radio station\'s Play', '/radio', '[data-st-play]'],
];

async function run(browser, width) {
  for (const [what, route, sel, before] of CASES) {
    const { context, page, state } = await fx.create(browser, width, { tracks, searchHits, collections: [fx.summary], fixtures: FIXTURES });
    try {
      await fx.go(page, route);
      if (before === 'sticky') {
        await page.locator('#iplay').waitFor();
        await page.evaluate(() => { const m = document.querySelector('.main') || document.scrollingElement; m.scrollTop = m.scrollHeight; });
      }
      const b = page.locator(sel).first();
      const found = await b.waitFor({ timeout: 5000 }).then(() => true, () => false);
      check(found, `${width} ${what}: on screen (${route})`);
      if (!found) continue;
      await page.waitForTimeout(300);
      check(!(await b.evaluate((el) => el.classList.contains('starting'))), `${width} ${what}: no spinner before the press`);
      const w0 = (await b.boundingBox()).width; const hasIcon = await b.evaluate((el) => !!el.querySelector('.ic'));
      await b.click();
      // (This browser never starts here: the fixture's audio does not play, so the wait stays)
      const spun = await page.waitForFunction((s) => { const el = document.querySelector(s); return el && el.classList.contains('starting'); }, sel, { timeout: 2000 }).then(() => true, () => false);
      check(spun, `${width} ${what}: spins while the music starts`);
      if (spun) {
        const w1 = (await b.boundingBox()).width;
        if (hasIcon) check(Math.abs(w1 - w0) < 1, `${width} ${what}: keeps its width while it spins (${w0.toFixed(1)} → ${w1.toFixed(1)} px)`);
        check(await page.evaluate(() => document.querySelectorAll('.starting').length) === 1, `${width} ${what}: only the Play pressed spins`);
      }
      if (spun) await page.screenshot({ path: path.join(shots, `${what.replace(/\W+/g, '-')}-${width}.png`) });
      check(!state.errors.length, `${width} ${what}: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
}

const slowCases = [
  ['Library album tile', '/albums', '.tile[data-album="7"] [data-tileplay]', '/library/albums/7/tracks', { '/library/albums': { body: [{ ...fx.track.album, id: 7, title: 'Journey', album_artist: 'Sefa', artists: fx.artists, year: 2020, tracks: 1 }] }, '/library/albums/7/tracks': { body: { tracks: [fx.track] } } }],
  ['Item page album tile', '/artist/lib-11', '#ialbums [data-tileplay]', '/item/album/lib-7', {}],
  ['Search album Top result', '/search?q=Journey', '#stop [data-splaytop]', '/item/album/lib-7', { searchHits: [{ kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', sources: ['library'], exact: true }] }],
  ['Tag page album tile', '/tag/ambient', '[data-hgrid] [data-tileplay]', '/discover/play', { '/home/tag': { body: { items: [{ kind: 'album', title: 'Tag Album', artist: 'Sefa', uri: 'https://musicbrainz.org/release-group/a1', page: 'https://musicbrainz.org/release-group/a1' }], tags: [] } }, '/discover/play': { body: { uri: 'https://musicbrainz.org/release-group/a1', plays_from: { service: 'library', label: 'Your library' }, items: [], track_ids: [1], connect: [] } } }],
];

async function runSlowFetches(browser, width) {
  for (const [what, route, sel, slowPath, extra] of slowCases) {
    const fixtures = { ...FIXTURES, ...extra };
    const { context, page, state } = await fx.create(browser, width, {
      tracks,
      searchHits: extra.searchHits || searchHits,
      collections: [fx.summary],
      fixtures,
      delay: (v) => (v === slowPath ? 1700 : 0),
    });
    try {
      await fx.go(page, route);
      const b = page.locator(sel).first();
      await b.waitFor({ state: 'attached', timeout: 5000 });
      await page.waitForTimeout(200);
      if (sel.includes('[data-tileplay]')) await b.locator('..').locator('..').hover().catch(() => {});
      await b.click({ force: true });
      const spunEarly = await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        const w = document.querySelector('#np .np-wait');
        return !!el && el.classList.contains('starting') && !!w && /Starting/.test(w.textContent || '');
      }, sel, { timeout: 500 }).then(() => true, () => false);
      check(spunEarly, `${width} ${what}: spins and shows "Starting…" while ${slowPath} is in flight`);
      const playedAfter = await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return !!el && el.classList.contains('starting') && /\/library\/tracks\/1\//.test(src);
      }, sel, { timeout: 3500 }).then(() => true, () => false);
      check(playedAfter, `${width} ${what}: keeps spinning past 1.5 s fetch until playback starts`);
      check(!state.errors.length, `${width} ${what} (slow fetch): no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Failed pre-play fetch clears the wait cleanly
  const { context, page, state } = await fx.create(browser, width, {
    fixtures: { '/library/albums': { body: [{ ...fx.track.album, id: 7, title: 'Journey', album_artist: 'Sefa', artists: fx.artists, year: 2020, tracks: 1 }] }, '/library/albums/7/tracks': { status: 500, body: { error: 'Node error' } } },
    delay: (v) => (v === '/library/albums/7/tracks' ? 300 : 0),
  });
  try {
    await fx.go(page, '/albums');
    const b = page.locator('.tile[data-album="7"] [data-tileplay]').first();
    await b.waitFor({ state: 'attached', timeout: 5000 });
    await b.click({ force: true });
    const spun = await page.waitForFunction(() => !!document.querySelector('.tile[data-album="7"] [data-tileplay].starting'), null, { timeout: 400 }).then(() => true, () => false);
    const cleared = await page.waitForFunction(() => !document.querySelector('.starting') && !document.querySelector('#np .np-wait'), null, { timeout: 2500 }).then(() => true, () => false);
    check(spun && cleared, `${width} Library album tile: failed fetch drops "Starting…" cleanly`);
    check(!state.errors.length, `${width} Library album tile (error): no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

async function runPhoneTagSlow(browser) {
  const albumId = 'mb-11111111-1111-4111-8111-111111111111';
  const albumUri = 'https://musicbrainz.org/release-group/11111111-1111-4111-8111-111111111111';
  // 1) Browser phone viewport (390 px) -> discoverPlay
  {
    const { context, page, state } = await fx.create(browser, 390, {
      mobile: true,
      fixtures: {
        '/home/tag': { body: { items: [{ kind: 'album', title: 'Phone Tag Album', artist: 'Sefa', uri: albumUri, page: albumUri }], tags: [] } },
        '/discover/play': { body: { uri: albumUri, plays_from: { service: 'library', label: 'Your library' }, items: [], track_ids: [1], connect: [] } },
      },
      delay: (v) => (v === '/discover/play' ? 1700 : 0),
    });
    try {
      await fx.go(page, '/tag/ambient');
      const b = page.locator('[data-hgrid] [data-tileplay]').first();
      await b.waitFor({ state: 'attached', timeout: 5000 });
      await page.waitForTimeout(200);
      await b.click({ force: true });
      const spunEarly = await page.waitForFunction(() => !!document.querySelector('[data-hgrid] [data-tileplay].starting'), null, { timeout: 500 }).then(() => true, () => false);
      const playedAfter = await page.waitForFunction(() => {
        const el = document.querySelector('[data-hgrid] [data-tileplay]');
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return !!el && el.classList.contains('starting') && /\/library\/tracks\/1\//.test(src);
      }, null, { timeout: 3500 }).then(() => true, () => false);
      check(spunEarly && playedAfter, `390 Browser phone Tag page album tile: spins during 1.7 s fetch and until playback starts (early=${spunEarly}, after=${playedAfter})`);
      check(!state.errors.length, `390 Browser phone Tag page album tile: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // 2) Phone mode (/v1/info mode: 'phone') -> Home album tile uses playItemPage
  {
    const { context, page, state } = await fx.create(browser, 390, {
      mobile: true,
      fixtures: {
        '/info': { body: { name: 'Fixture phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'home', 'tags'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } },
        '/home/trending-albums': { body: { section: 'trending-albums', items: [{ kind: 'album', title: 'Phone Home Album', artist: 'Sefa', uri: albumUri, page: albumUri }], tags: [] } },
        [`/item/album/${albumId}`]: { body: { kind: 'album', id: albumId, title: 'Phone Home Album', artist: { name: 'Sefa' }, plays_from: { service: 'library', label: 'Your library' }, songs: [{ no: 1, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000 }] } },
      },
      delay: (v) => (v === `/item/album/${albumId}` ? 1700 : 0),
    });
    try {
      await fx.go(page, '/');
      const b = page.locator('#h-trending-albums [data-hgrid] [data-tileplay]').first();
      await b.waitFor({ state: 'attached', timeout: 5000 });
      await page.waitForTimeout(200);
      await b.click({ force: true });
      const spunEarly = await page.waitForFunction(() => !!document.querySelector('#h-trending-albums [data-hgrid] [data-tileplay].starting'), null, { timeout: 500 }).then(() => true, () => false);
      const playedAfter = await page.waitForFunction(() => {
        const el = document.querySelector('#h-trending-albums [data-hgrid] [data-tileplay]');
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return !!el && el.classList.contains('starting') && /\/library\/tracks\/1\//.test(src);
      }, null, { timeout: 3500 }).then(() => true, () => false);
      check(spunEarly && playedAfter, `390 Phone-mode Home album tile: spins during 1.7 s fetch and until playback starts (early=${spunEarly}, after=${playedAfter})`);
      check(!state.errors.length, `390 Phone-mode Home album tile: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
}

async function runNodeZoneStaleAndSwitch(browser) {
  // Two slow tiles on a node zone: the slower first tile must not replace the newer second tile
  const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
  const kitchenEvents = (context) => context.routeWebSocket(/\/v1\/events/, (ws) => {
    ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
  });
  const s1 = { ...fx.track, id: 1, title: 'First album song' };
  const s2 = { ...fx.track, id: 2, title: 'Second album song' };
  const albums = [{ ...fx.track.album, id: 7, title: 'Album 7', album_artist: 'Sefa', artists: fx.artists, year: 2020, tracks: 1 }, { ...fx.track.album, id: 8, title: 'Album 8', album_artist: 'Sefa', artists: fx.artists, year: 2021, tracks: 1 }];
  {
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1, s2],
      zone: 'kitchen',
      fixtures: {
        '/zones': { body: [kitchen] },
        '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/kitchen/queue': { body: [] },
        '/library/albums': { body: albums },
        '/library/albums/7/tracks': { body: { tracks: [s1] } },
        '/library/albums/8/tracks': { body: { tracks: [s2] } },
      },
      delay: (v) => (v === '/library/albums/7/tracks' ? 1200 : v === '/library/albums/8/tracks' ? 200 : 0),
    });
    await kitchenEvents(context);
    try {
      await fx.go(page, '/albums');
      await page.locator('.tile[data-album="8"] [data-tileplay]').waitFor({ state: 'attached', timeout: 5000 });
      await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 });
      await page.click('.tile[data-album="7"] [data-tileplay]', { force: true });
      await page.click('.tile[data-album="8"] [data-tileplay]', { force: true });
      await page.waitForTimeout(1600);
      const sentIds = state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/queue').map((h) => JSON.parse(h.body).track_ids);
      check(JSON.stringify(sentIds) === '[[2]]', `1280 Kitchen stale album tile: slower first tile does not overwrite newer tile (${JSON.stringify(sentIds)})`);
      check(!state.errors.length, `1280 Kitchen stale album tile: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Pressed on This browser, then switched to Kitchen mid-fetch: still plays on This browser
  {
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1],
      zone: 'browser',
      fixtures: {
        '/zones': { body: [kitchen] },
        '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/library/albums': { body: [albums[0]] },
        '/library/albums/7/tracks': { body: { tracks: [s1] } },
      },
      delay: (v) => (v === '/library/albums/7/tracks' ? 900 : 0),
    });
    await kitchenEvents(context);
    try {
      await fx.go(page, '/albums');
      await page.locator('.tile[data-album="7"] [data-tileplay]').waitFor({ state: 'attached', timeout: 5000 });
      await page.click('.tile[data-album="7"] [data-tileplay]', { force: true });
      await page.click('#zonebtn');
      await page.click('#zonepop [data-zone="kitchen"]');
      await page.waitForTimeout(1200);
      const sentKitchen = state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/queue').length;
      const src = await page.evaluate(() => (document.querySelector('audio') || {}).getAttribute?.('src') || '');
      check(sentKitchen === 0 && /\/library\/tracks\/1\//.test(src), `1280 Browser -> Kitchen mid-fetch: stays on This browser (kitchen=${sentKitchen}, src=${src})`);
      check(!state.errors.length, `1280 Browser -> Kitchen mid-fetch: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Spotify Connect item via readAndPlay clears "Starting…" before /sources/spotify/devices settles
  {
    const { context, page, state } = await fx.create(browser, 1280, {
      searchHits: [{ kind: 'album', id: 'sp-1', title: 'Connect Album', subtitle: 'Sefa', sources: ['spotify'], exact: true }],
      fixtures: {
        '/item/album/sp-1': { body: { kind: 'album', id: 'sp-1', title: 'Connect Album', artist: { name: 'Sefa' }, plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' }, songs: [{ no: 1, title: 'Track 1', artist: 'Sefa', uri: 'spotify:track:1' }] } },
        '/sources/spotify/devices': { body: [{ id: 'sp1', name: 'Speaker', type: 'Speaker', is_active: true }] },
        '/sources/spotify/play': { body: {} },
      },
      delay: (v) => (v === '/sources/spotify/devices' ? 1200 : 0),
    });
    try {
      await fx.go(page, '/search?q=Connect');
      const b = page.locator('#stop [data-splaytop]').first();
      await b.waitFor({ timeout: 5000 });
      await b.click();
      const clearedEarly = await page.waitForFunction(() => !document.querySelector('#np .np-wait') && !document.querySelector('#stop [data-splaytop].starting'), null, { timeout: 600 }).then(() => true, () => false);
      check(clearedEarly, `1280 Search Top result (Spotify Connect): clears "Starting…" while Spotify devices load`);
      await page.waitForTimeout(1300);
      check(!state.errors.length, `1280 Search Top result (Spotify Connect): no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 1024, 768]) {
      await run(browser, w);
      await runSlowFetches(browser, w);
    }
    await runPhoneTagSlow(browser);
    await runNodeZoneStaleAndSwitch(browser);
  } finally { await browser.close(); }
  console.log(`\n${ok} ok, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
