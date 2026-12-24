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
      const found = await b.waitFor({ timeout: 15000 }).then(() => true, () => false);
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
  ['Collections list Play', '/playlists', '[data-plplay]', '/playlists/c1/play-from', {}],
  ['Listener collections list Play', '/playlists', '[data-plplay]', '/library/albums/7/tracks', {
    '/me': { body: { role: 'listener', key: null, zones: null } },
    '/playlists': { body: [fx.summary] },
    '/playlists/c1': { body: { summary: fx.summary, playlist: { ...fx.summary, items: [{ uri: 'https://musicbrainz.org/release-group/a1' }] }, tracks: [null], entries: [{ kind: 'album', album: { id: 7, title: 'Journey' } }], local_tracks: [] } },
    '/library/albums/7/tracks': { body: { tracks: [fx.track] } },
  }],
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
      await b.waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForTimeout(200);
      if (sel.includes('[data-tileplay]')) await b.locator('..').locator('..').hover().catch(() => {});
      await b.click({ force: true });
      const spunEarly = await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        const w = document.querySelector('#np .np-wait');
        return !!el && el.classList.contains('starting') && !!w && /Starting/.test(w.textContent || '');
      }, sel, { timeout: 1500 }).then(() => true, () => false);
      check(spunEarly, `${width} ${what}: spins and shows "Starting…" while ${slowPath} is in flight`);
      const playedAfter = await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return !!el && el.classList.contains('starting') && /\/library\/tracks\/1\//.test(src);
      }, sel, { timeout: 8000 }).then(() => true, () => false);
      check(playedAfter, `${width} ${what}: keeps spinning past 1.5 s fetch until playback starts`);
      check(!state.errors.length, `${width} ${what} (slow fetch): no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Failed pre-play fetch clears the wait cleanly
  const { context, page, state } = await fx.create(browser, width, {
    fixtures: { '/library/albums': { body: [{ ...fx.track.album, id: 7, title: 'Journey', album_artist: 'Sefa', artists: fx.artists, year: 2020, tracks: 1 }] }, '/library/albums/7/tracks': { status: 500, body: { error: 'Node error' } } },
    delay: (v) => (v === '/library/albums/7/tracks' ? 4000 : 0),
  });
  try {
    await fx.go(page, '/albums');
    const b = page.locator('.tile[data-album="7"] [data-tileplay]').first();
    await b.waitFor({ state: 'attached', timeout: 15000 });
    await b.click({ force: true });
    const spun = await page.waitForFunction(() => !!document.querySelector('.tile[data-album="7"] [data-tileplay].starting'), null, { timeout: 3500 }).then(() => true, () => false);
    const cleared = await page.waitForFunction(() => !document.querySelector('.starting') && !document.querySelector('#np .np-wait'), null, { timeout: 8000 }).then(() => true, () => false);
    const said = await page.waitForFunction(() => /Node error/.test(document.querySelector('#toast').textContent), null, { timeout: 2500 }).then(() => true, () => false);
    check(spun && cleared && said, `${width} Library album tile: a failed read ends "Starting…" and says why (${spun}, ${cleared}, ${said})`);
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
      await b.waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForTimeout(200);
      await b.click({ force: true });
      const spunEarly = await page.waitForFunction(() => !!document.querySelector('[data-hgrid] [data-tileplay].starting'), null, { timeout: 1500 }).then(() => true, () => false);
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
      await b.waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForTimeout(200);
      await b.click({ force: true });
      const spunEarly = await page.waitForFunction(() => !!document.querySelector('#h-trending-albums [data-hgrid] [data-tileplay].starting'), null, { timeout: 1500 }).then(() => true, () => false);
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
    });
    await kitchenEvents(context);
    let go; const held7 = new Promise((r) => { go = r; }); await page.route('**/v1/library/albums/7/tracks', async (r) => { await held7; return r.fallback(); });
    try {
      await fx.go(page, '/albums');
      await page.locator('.tile[data-album="8"] [data-tileplay]').waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
      await page.click('.tile[data-album="7"] [data-tileplay]', { force: true });
      await page.click('.tile[data-album="8"] [data-tileplay]', { force: true });
      const sent = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/queue').map((h) => JSON.parse(h.body).track_ids);
      for (let k = 0; k < 80 && !sent().length; k++) await page.waitForTimeout(50);
      const read = page.waitForResponse((r) => /albums\/7\/tracks/.test(r.url())); go(); await (await read).finished(); await page.waitForTimeout(400);
      const sentIds = sent();
      check(JSON.stringify(sentIds) === '[[2]]', `1280 Kitchen stale album tile: slower first tile does not overwrite newer tile (${JSON.stringify(sentIds)})`);
      check(!state.errors.length, `1280 Kitchen stale album tile: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Pressed on Kitchen, then Bedroom taken and another album played there: the first one, read late, replaces nothing.
  // `two`: both albums pressed on Kitchen, then Bedroom taken: the later press's plays there, whichever is read first
  for (const two of [false, true]) {
    const at = `1280 Kitchen, ${two ? 'two albums pressed, ' : ''}then Bedroom`;
    const held = {}; for (const id of [7, 8]) held[id] = (() => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; })();
    const bedroom = { ...kitchen, id: 'bedroom', name: 'Bedroom', output: 'upnp:bedroom' };
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1, s2],
      zone: 'kitchen',
      fixtures: {
        '/zones': { body: [kitchen, bedroom] },
        '/outputs': { body: [kitchen, bedroom].map((z) => ({ id: z.output, name: z.name, kind: 'upnp', caps: { hw_volume: 'percent' } })) },
        '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } }, '/zones/bedroom/queue': { body: { items: [], index: 0, version: 1 } },
        '/library/albums': { body: albums },
        '/library/albums/7/tracks': { body: { tracks: [s1] } },
        '/library/albums/8/tracks': { body: { tracks: [s2] } },
      },
    });
    await page.route(/\/v1\/library\/albums\/(7|8)\/tracks/, async (r) => { await held[/albums\/(\d)/.exec(r.request().url())[1]].p; return r.fallback(); });
    if (!two) held[8].go();
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen, bedroom] })); });
    let late = 0; page.on('requestfinished', (r) => { if (new URL(r.url()).pathname === '/v1/library/albums/7/tracks') late++; });
    try {
      await fx.go(page, '/albums');
      await page.locator('.tile[data-album="8"] [data-tileplay]').waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
      await page.click('.tile[data-album="7"] [data-tileplay]', { force: true });
      if (two) await page.click('.tile[data-album="8"] [data-tileplay]', { force: true });
      await page.click('#zonebtn');
      await page.click('#zonepop [data-zone="bedroom"]');
      await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'bedroom', null, { timeout: 2000 });
      if (!two) await page.click('.tile[data-album="8"] [data-tileplay]', { force: true });
      const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/(kitchen|bedroom)\/queue$/.test(h.v)).map((h) => `${h.v.split('/')[2]}:${JSON.parse(h.body).track_ids}`).join();
      const waitSent = async () => { for (let k = 0; k < 80 && !sent(); k++) await page.waitForTimeout(50); };
      if (!two) { await waitSent(); check(sent() === 'bedroom:2' && !late, `${at}: the album played there is its queue before the first is read (${sent()})`); }
      held[7].go();
      for (let k = 0; k < 80 && !late; k++) await page.waitForTimeout(50);
      await page.waitForTimeout(400);
      check(late === 1 && sent() === (two ? '' : 'bedroom:2'), `${at}: the first album, read too late, plays nothing (${sent() || 'nothing sent'})`);
      if (two) { held[8].go(); await waitSent(); check(sent() === 'bedroom:2', `${at}: the later press's album plays there (${sent()})`); }
      check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // A Spotify Connect song played with Kitchen in use, Spotify's device list held: Kitchen's next Play goes at once, and is the last word
  {
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: 'kitchen', tracks: [s1],
      searchHits: [{ kind: 'album', id: 'sp-1', title: 'Connect Album', subtitle: 'Sefa', sources: ['spotify'], exact: true }],
      fixtures: {
        '/zones': { body: [kitchen] },
        '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } },
        '/library/albums': { body: [albums[0]] }, '/library/albums/7/tracks': { body: { tracks: [s1] } },
        '/item/album/sp-1': { body: { kind: 'album', id: 'sp-1', title: 'Connect Album', artist: { name: 'Sefa' }, plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' }, songs: [{ no: 1, title: 'Track 1', artist: 'Sefa', uri: 'spotify:track:1' }] } },
      },
    });
    await kitchenEvents(context);
    let devices = 0; let answer; const answered = new Promise((r) => { answer = r; });
    await page.route('**/v1/sources/spotify/devices', async (r) => { devices++; await answered; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'sp1', name: 'Speaker', type: 'Speaker', is_active: true }]) }); }); // (held)
    try {
      await fx.go(page, '/search?q=Connect');
      const b = page.locator('#stop [data-splaytop]').first(); await b.waitFor({ timeout: 15000 });
      await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
      await b.click();
      for (let k = 0; k < 60 && !devices; k++) await page.waitForTimeout(50);
      check(devices === 1, '1280 Kitchen, Spotify Connect: its devices are asked for');
      await page.locator('.nav-item[data-view="albums"]').first().click();
      await page.locator('.tile[data-album="7"] [data-tileplay]').waitFor({ state: 'attached', timeout: 15000 });
      await page.click('.tile[data-album="7"] [data-tileplay]', { force: true });
      const sent = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/queue').length;
      for (let k = 0; k < 60 && !sent(); k++) await page.waitForTimeout(50);
      check(sent() === 1, `1280 Kitchen, Spotify Connect: an album played after it goes to Kitchen while Spotify still doesn't answer (${sent()})`);
      const read = page.waitForResponse((r) => /spotify\/devices/.test(r.url())); answer(); await (await read).finished(); await page.waitForTimeout(400);
      const sp = state.hits.filter((h) => h.v === '/sources/spotify/play').length;
      check(sp === 0, `1280 Kitchen, Spotify Connect: once it answers, Spotify doesn't start over the newer album (${sp})`);
      check(!state.errors.length, `1280 Kitchen, Spotify Connect: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // A Spotify Connect album pressed on Kitchen, its page held, then another zone taken. 'play': an album played on
  // Bedroom, itself still read, is the last word: Spotify starts nothing and the album plays. 'add': a song added
  // on This browser calls nothing off: Spotify starts. 'bar': that song then played with the bar's Play does,
  // 'card': so does Play on Kitchen's card on the Zones page. 'next': the bar's Next is no Play,
  // Spotify starts
  for (const how of ['play', 'add', 'bar', 'card', 'next']) {
    const at = `1280 Kitchen, Spotify Connect, then ${{ play: 'an album played on Bedroom', add: 'a song added on This browser', bar: "a song added on This browser and the bar's Play", card: "Play on Kitchen's card", next: "a song added on This browser and the bar's Next" }[how]}`;
    const bedroom = { ...kitchen, id: 'bedroom', name: 'Bedroom', output: 'upnp:bedroom' }; const song9 = { id: 9, uri: 'track:9', title: 'On Kitchen', artist: 'Sefa', duration_ms: 240000 };
    const k1 = how === 'card' ? { ...kitchen, transport: 'paused', queue: [song9], now_playing: { item: song9, index: 0, position_ms: 0, duration_ms: 240000 } } : kitchen; const zones = [k1, bedroom];
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: 'kitchen', tracks: [s1, s2],
      searchHits: [{ kind: 'album', id: 'sp-1', title: 'Connect Album', subtitle: 'Sefa', sources: ['spotify'], exact: true }],
      fixtures: {
        '/zones': { body: zones }, '/outputs': { body: zones.map((z) => ({ id: z.output, name: z.name, kind: 'upnp', caps: { hw_volume: 'percent' } })) },
        '/zones/kitchen/queue': { body: { items: k1.queue, index: 0, version: 1 } }, '/zones/kitchen/transport': { body: k1 }, '/zones/bedroom/queue': { body: { items: [], index: 0, version: 1 } },
        '/library/albums': { body: albums }, '/library/albums/8/tracks': { body: { tracks: [s2] } },
        '/item/album/sp-1': { body: { kind: 'album', id: 'sp-1', title: 'Connect Album', artist: { name: 'Sefa' }, plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' }, songs: [{ no: 1, title: 'Track 1', artist: 'Sefa', uri: 'spotify:track:1' }] } },
        '/sources/spotify/devices': { body: [{ id: 'sp1', name: 'Speaker', type: 'Speaker', is_active: true }] }, '/sources/spotify/play': { body: {} },
      },
    });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
    const gate = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; }; const page1 = gate(); const album = gate();
    await page.route('**/v1/item/album/sp-1', async (r) => { await page1.p; return r.fallback(); });
    await page.route('**/v1/library/albums/8/tracks', async (r) => { await album.p; return r.fallback(); });
    try {
      await fx.go(page, '/search?q=Connect');
      const b = page.locator('#stop [data-splaytop]').first(); await b.waitFor({ timeout: 15000 });
      await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
      await b.click();
      const to = how === 'play' ? 'bedroom' : 'browser';
      await page.click('#zonebtn'); await page.click(`#zonepop [data-zone="${to}"]`);
      await page.waitForFunction((z) => localStorage.getItem('pm.zone') === z, to, { timeout: 2000 });
      const sp = () => state.hits.filter((h) => h.v === '/sources/spotify/play').length;
      const answer1 = async () => { const read = page.waitForResponse((r) => /\/item\/album\/sp-1/.test(r.url())); page1.go(); await (await read).finished(); };
      if (how === 'play') {
        await page.locator('.nav-item[data-view="albums"]').first().click();
        await page.locator('.tile[data-album="8"] [data-tileplay]').waitFor({ state: 'attached', timeout: 15000 });
        await page.click('.tile[data-album="8"] [data-tileplay]', { force: true });
        await answer1(); await page.waitForTimeout(300); album.go();
        const sent = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/bedroom/queue').length;
        for (let k = 0; k < 80 && !sent(); k++) await page.waitForTimeout(50);
        await page.waitForTimeout(300);
        check(sent() === 1 && sp() === 0, `${at}: the album plays there, Spotify starts nothing (${sent()} sent to Bedroom, ${sp()} to Spotify)`);
      } else {
        await page.locator('.nav-item[data-view="tracks"]').first().click();
        const row = page.locator('#tracklist .track').first(); await row.waitFor({ timeout: 15000 }); await row.hover();
        await row.locator('[data-act="more"]').click();
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
        await page.waitForFunction(() => /Added to queue/.test(document.querySelector('#toast').textContent), null, { timeout: 3000 });
        check(sp() === 0, `${at}: the song is in before the album's page is read`);
        if (how === 'bar') await page.click('#toggle');
        if (how === 'next') await page.click('#next');
        if (how === 'card') { await page.locator('.nav-item[data-view="zones"]').first().click(); await page.click('[data-zcard="kitchen"] [data-zt="toggle"]'); for (let k = 0; k < 40 && !state.hits.some((h) => h.v === '/zones/kitchen/transport'); k++) await page.waitForTimeout(50); }
        await answer1();
        const starts = how === 'add' || how === 'next';
        for (let k = 0; k < (starts ? 80 : 20) && !sp(); k++) await page.waitForTimeout(50);
        check(sp() === (starts ? 1 : 0), `${at}: Spotify ${starts ? 'still starts' : 'starts nothing over it'} (${sp()})`);
      }
      check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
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
      delay: (v) => (v === '/library/albums/7/tracks' ? 6000 : 0),
    });
    await kitchenEvents(context);
    try {
      await fx.go(page, '/albums');
      await page.locator('.tile[data-album="7"] [data-tileplay]').waitFor({ state: 'attached', timeout: 15000 });
      await page.click('.tile[data-album="7"] [data-tileplay]', { force: true });
      await page.click('#zonebtn');
      await page.click('#zonepop [data-zone="kitchen"]');
      const inTime = await page.evaluate(() => localStorage.getItem('pm.zone') === 'kitchen' && !(document.querySelector('audio') || { getAttribute() {} }).getAttribute('src'));
      check(inTime, '1280 Browser -> Kitchen mid-fetch: Kitchen is in use before the album is read');
      await page.waitForFunction(() => /\/library\/tracks\//.test((document.querySelector('audio') || { getAttribute() {} }).getAttribute('src') || ''), null, { timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(400);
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
      delay: (v) => (v === '/item/album/sp-1' ? 4000 : v === '/sources/spotify/devices' ? 5000 : 0),
    });
    try {
      await fx.go(page, '/search?q=Connect');
      const b = page.locator('#stop [data-splaytop]').first();
      await b.waitFor({ timeout: 15000 });
      await b.click();
      const spun = await page.waitForFunction(() => !!document.querySelector('#np .np-wait') && !!document.querySelector('#stop [data-splaytop].starting'), null, { timeout: 3500 }).then(() => true, () => false);
      check(spun, '1280 Search Top result (Spotify Connect): says "Starting…" while the album is read');
      const cleared = await page.waitForFunction(() => !document.querySelector('#np .np-wait') && !document.querySelector('#stop [data-splaytop].starting'), null, { timeout: 7000 }).then(() => true, () => false);
      const asked = () => state.hits.filter((h) => h.v === '/sources/spotify/play').length;
      check(cleared && asked() === 0, `1280 Search Top result (Spotify Connect): "Starting…" ends while Spotify's devices are read (${asked()} sent to Spotify yet)`);
      for (let k = 0; k < 200 && !asked(); k++) await page.waitForTimeout(50);
      check(asked() === 1, `1280 Search Top result (Spotify Connect): then Spotify plays it (${asked()})`);
      check(!state.errors.length, `1280 Search Top result (Spotify Connect): no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Stale collection Play on This browser: a newer Play supersedes slow /play-from without
  // showing "Finding where these songs play…", empty/error toast, or overwriting the queue
  for (const mode of ['empty', 'fail']) {
    const emptyPf = { order: { order: ['library'], services: [] }, own_order: false, items: [{ index: 0, uri: fx.LINK, plays_from: null, sources: [] }] };
    let goPf; const heldPf = new Promise((r) => { goPf = r; });
    const c2 = { ...fx.summary, id: 'c2', name: 'Second mix' };
    const pfC2 = { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', track_id: 2, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] };
    const detC2 = { summary: c2, playlist: { ...c2, items: [{ uri: fx.SONG2 }] }, tracks: [fx.track2], entries: [{ kind: 'track', uri: fx.SONG2 }], local_tracks: [] };
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1, s2],
      collections: [fx.summary, c2],
      fixtures: {
        ...FIXTURES,
        '/playlists/c1': fx.twoSongs['/playlists/c1'],
        '/playlists/c1/play-from': fx.twoSongs['/playlists/c1/play-from'],
        '/playlists/c2': { body: detC2 },
        '/playlists/c2/play-from': { body: pfC2 },
      },
    });
    let pfCalls = 0;
    await page.route('**/v1/playlists/c1/play-from', async (r) => {
      pfCalls++;
      if (pfCalls === 1) {
        await Promise.race([heldPf, new Promise((res) => setTimeout(res, 10000))]);
        if (mode === 'fail') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'stale collection failure' }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(emptyPf) });
      }
      return r.fallback();
    });
    try {
      await fx.go(page, '/playlists');
      await page.locator('[data-plplay="c1"]').waitFor({ timeout: 15000 });
      await page.click('[data-plplay="c1"]');
      const spun = await page.waitForFunction(() => !!document.querySelector('[data-plplay="c1"].starting'), null, { timeout: 2000 }).then(() => true, () => false);
      check(spun, `1280 Stale collection Play (${mode}): [data-plplay="c1"] spins while /play-from waits`);
      await page.click('[data-plplay="c2"]');
      const songSrc = await page.waitForFunction(() => {
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return /\/library\/tracks\/2\//.test(src) ? src : '';
      }, null, { timeout: 3000 }).then((h) => h.jsonValue(), () => '');
      check(!!songSrc, `1280 Stale collection Play (${mode}): newer collection Play loads track 2 (${songSrc})`);
      // Wait past 800 ms so the old slow timer would have fired if unguarded, then release the stale response
      await page.waitForTimeout(950);
      const toastBefore = await page.locator('#toast').innerText();
      goPf();
      await page.waitForTimeout(300);
      const toastAfter = await page.locator('#toast').innerText();
      const srcAfter = await page.evaluate(() => (document.querySelector('audio') || {}).getAttribute?.('src') || '');
      check(!/Finding where|Nothing here plays|stale collection failure/.test(toastBefore + ' ' + toastAfter), `1280 Stale collection Play (${mode}): no stale finding/error toast shown (${toastAfter.trim()})`);
      check(/\/library\/tracks\/2\//.test(srcAfter), `1280 Stale collection Play (${mode}): newer queue kept (${srcAfter})`);
      check(!state.errors.length, `1280 Stale collection Play (${mode}): no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Collections list Play pressed on This browser, then switched to Kitchen mid-fetch: still plays on This browser
  {
    let goPf; const heldPf = new Promise((r) => { goPf = r; });
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1],
      zone: 'browser',
      collections: [fx.summary],
      fixtures: {
        ...FIXTURES,
        '/zones': { body: [kitchen] },
        '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
      },
    });
    await kitchenEvents(context);
    await page.route('**/v1/playlists/c1/play-from', async (r) => { await Promise.race([heldPf, new Promise((res) => setTimeout(res, 10000))]); return r.fallback(); });
    try {
      await fx.go(page, '/playlists');
      await page.locator('[data-plplay="c1"]').waitFor({ timeout: 15000 });
      await page.click('[data-plplay="c1"]');
      await page.click('#zonebtn');
      await page.click('#zonepop [data-zone="kitchen"]');
      await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'kitchen', null, { timeout: 2000 });
      goPf();
      await page.waitForFunction(() => /\/library\/tracks\/1\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      const sentKitchen = state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v)).length;
      const src = await page.evaluate(() => (document.querySelector('audio') || {}).getAttribute?.('src') || '');
      check(sentKitchen === 0 && /\/library\/tracks\/1\//.test(src), `1280 Collections list Play (Browser -> Kitchen mid-fetch): stays on This browser (kitchen=${sentKitchen}, src=${src})`);
      check(!state.errors.length, `1280 Collections list Play (Browser -> Kitchen mid-fetch): no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Two slow collection Plays on This browser: first finishing does not clear second's "Finding where these songs play…"
  {
    let goPf1, goPf2;
    const held1 = new Promise((r) => { goPf1 = r; });
    const held2 = new Promise((r) => { goPf2 = r; });
    const c2 = { ...fx.summary, id: 'c2', name: 'Second mix' };
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1, s2],
      collections: [fx.summary, c2],
      fixtures: {
        ...FIXTURES,
        '/playlists/c1': fx.twoSongs['/playlists/c1'],
        '/playlists/c1/play-from': fx.twoSongs['/playlists/c1/play-from'],
        '/playlists/c2': fx.twoSongs['/playlists/c1'],
        '/playlists/c2/play-from': fx.twoSongs['/playlists/c1/play-from'],
      },
    });
    await page.route('**/v1/playlists/c1/play-from', async (r) => { await Promise.race([held1, new Promise((res) => setTimeout(res, 10000))]); return r.fallback(); });
    await page.route('**/v1/playlists/c2/play-from', async (r) => { await Promise.race([held2, new Promise((res) => setTimeout(res, 10000))]); return r.fallback(); });
    try {
      await fx.go(page, '/playlists');
      await page.locator('[data-plplay="c1"]').waitFor({ timeout: 15000 });
      await page.click('[data-plplay="c1"]');
      await page.waitForTimeout(900);
      await page.click('[data-plplay="c2"]');
      await page.waitForFunction(() => /Finding where these songs play/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 2500 });
      goPf1();
      await page.waitForTimeout(250);
      const keptToast = await page.evaluate(() => /Finding where these songs play/.test(document.querySelector('#toast')?.textContent || '') && document.querySelector('#toast').classList.contains('show'));
      check(keptToast, '1280 Two slow collection Plays: stale first collection settling keeps second\'s "Finding where these songs play…" visible');
      goPf2();
      await page.waitForFunction(() => /\/library\/tracks\/1\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 3000 });
      check(!state.errors.length, `1280 Two slow collection Plays: no page errors ${state.errors.join(' | ')}`);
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
