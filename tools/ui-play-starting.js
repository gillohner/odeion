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
      if (sel.includes('[data-tileplay]')) {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.activeElement && document.activeElement.blur());
        await page.waitForTimeout(250);
        const vis = await page.evaluate((s) => {
          const el = document.querySelector(s); if (!el) return null;
          const cs = getComputedStyle(el); const aft = getComputedStyle(el, '::after');
          return { op: cs.opacity, bg: cs.backgroundColor, fg: cs.color, top: aft.borderTopColor };
        }, sel);
        check(!!vis && vis.op === '1' && vis.top !== vis.bg && vis.top === vis.fg, `${width} ${what}: tile spinner stays visible off-hover with contrasting arc (${JSON.stringify(vis)})`);
      }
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
    let relDiscover; const discoverHeld = new Promise((r) => { relDiscover = r; });
    const { context, page, state } = await fx.create(browser, 390, {
      mobile: true,
      fixtures: {
        '/home/tag': { body: { items: [{ kind: 'album', title: 'Phone Tag Album', artist: 'Sefa', uri: albumUri, page: albumUri }], tags: [] } },
        '/discover/play': { body: { uri: albumUri, plays_from: { service: 'library', label: 'Your library' }, items: [], track_ids: [1], connect: [] } },
      },
    });
    try {
      let answered = false;
      await page.route('**/v1/discover/play*', async (r) => { await discoverHeld; answered = true; return r.fallback(); });
      await fx.go(page, '/tag/ambient');
      const b = page.locator('[data-hgrid] [data-tileplay]').first();
      await b.waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForTimeout(200);
      await b.click({ force: true }); const pressed = Date.now();
      const spunEarly = await page.waitForFunction(() => !!document.querySelector('[data-hgrid] [data-tileplay].starting'), null, { timeout: 4000 }).then(() => true, () => false);
      // (answered 1.7 s after the press at the earliest: a start looks for its button for 1.5 s, so a slower read has to keep it)
      await page.waitForTimeout(Math.max(0, 1700 - (Date.now() - pressed)));
      const beforeRelease = !answered && await page.evaluate(() => !!document.querySelector('[data-hgrid] [data-tileplay].starting'));
      const vis = spunEarly ? await page.evaluate(() => {
        const el = document.querySelector('[data-hgrid] [data-tileplay]'); if (!el) return null;
        const cs = getComputedStyle(el); const aft = getComputedStyle(el, '::after');
        return { op: cs.opacity, bg: cs.backgroundColor, fg: cs.color, top: aft.borderTopColor };
      }) : null;
      check(!!vis && vis.op === '1' && vis.top !== vis.bg && vis.top === vis.fg, `390 Browser phone Tag page album tile: spinner visible with contrasting arc (${JSON.stringify(vis)})`);
      relDiscover();
      const playedAfter = await page.waitForFunction(() => {
        const el = document.querySelector('[data-hgrid] [data-tileplay]');
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return !!el && el.classList.contains('starting') && /\/library\/tracks\/1\//.test(src);
      }, null, { timeout: 8000 }).then(() => true, () => false);
      check(spunEarly && beforeRelease && playedAfter, `390 Browser phone Tag page album tile: spins during held fetch and until playback starts (early=${spunEarly}, before=${beforeRelease}, after=${playedAfter})`);
      check(!state.errors.length, `390 Browser phone Tag page album tile: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // 2) Phone mode (/v1/info mode: 'phone') -> Discover album tile uses playItemPage (a TIDAL/Qobuz album, as phone home returns)
  const phoneAlbumId = 'tidal-11111';
  const phoneAlbumUri = 'https://tidal.com/browse/album/11111';
  {
    let relItem; const itemHeld = new Promise((r) => { relItem = r; });
    const { context, page, state } = await fx.create(browser, 390, {
      mobile: true,
      fixtures: {
        '/info': { body: { name: 'Fixture phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'home', 'tags'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } },
        '/discover/explore/trending-albums': { body: { section: 'trending-albums', items: [{ kind: 'album', title: 'Phone Home Album', artist: 'Sefa', uri: phoneAlbumUri, page: phoneAlbumUri }], tags: [] } },
        [`/item/album/${phoneAlbumId}`]: { body: { kind: 'album', id: phoneAlbumId, title: 'Phone Home Album', artist: { name: 'Sefa' }, plays_from: { service: 'library', label: 'Your library' }, songs: [{ no: 1, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000 }] } },
      },
    });
    try {
      let answered = false;
      await page.route(`**/v1/item/album/${phoneAlbumId}*`, async (r) => { await itemHeld; answered = true; return r.fallback(); });
      await fx.go(page, '/search');
      const b = page.locator('#ex-trending-albums [data-hgrid] [data-tileplay]').first();
      await b.waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForTimeout(200);
      await b.click({ force: true }); const pressed = Date.now();
      const spunEarly = await page.waitForFunction(() => !!document.querySelector('#ex-trending-albums [data-hgrid] [data-tileplay].starting'), null, { timeout: 4000 }).then(() => true, () => false);
      // (answered 1.7 s after the press at the earliest: a start looks for its button for 1.5 s, so a slower read has to keep it)
      await page.waitForTimeout(Math.max(0, 1700 - (Date.now() - pressed)));
      const beforeRelease = !answered && await page.evaluate(() => !!document.querySelector('#ex-trending-albums [data-hgrid] [data-tileplay].starting'));
      relItem();
      const playedAfter = await page.waitForFunction(() => {
        const el = document.querySelector('#ex-trending-albums [data-hgrid] [data-tileplay]');
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return !!el && el.classList.contains('starting') && /\/library\/tracks\/1\//.test(src);
      }, null, { timeout: 8000 }).then(() => true, () => false);
      check(spunEarly && beforeRelease && playedAfter, `390 Phone-mode Discover album tile: spins during held fetch and until playback starts (early=${spunEarly}, before=${beforeRelease}, after=${playedAfter})`);
      check(!state.errors.length, `390 Phone-mode Discover album tile: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // 3) Phone mode: an older /item/... that answers empty after a newer Play on This browser must not
  // overwrite the newer playback's status/toast with "Nothing in … plays here"
  {
    let releaseEmpty = () => {};
    let onAsked = () => {};
    const emptyGate = new Promise((res) => { releaseEmpty = res; });
    const asked = new Promise((res) => { onAsked = res; });
    const emptyUri = 'https://tidal.com/browse/album/99999';
    const emptyId = 'tidal-99999';
    const { context, page, state } = await fx.create(browser, 390, {
      mobile: true,
      fixtures: {
        '/info': { body: { name: 'Fixture phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'home', 'tags'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } },
        '/discover/explore/trending-albums': {
          body: {
            section: 'trending-albums',
            items: [
              { kind: 'album', title: 'Slow Empty Album', artist: 'Sefa', uri: emptyUri, page: emptyUri },
              { kind: 'album', title: 'Good Album', artist: 'Sefa', uri: phoneAlbumUri, page: phoneAlbumUri },
            ],
            tags: [],
          },
        },
        [`/item/album/${phoneAlbumId}`]: { body: { kind: 'album', id: phoneAlbumId, title: 'Good Album', artist: { name: 'Sefa' }, plays_from: { service: 'library', label: 'Your library' }, songs: [{ no: 1, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000 }] } },
      },
    });
    await page.route(`**/v1/item/album/${emptyId}`, async (r) => {
      onAsked();
      await emptyGate;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ kind: 'album', id: emptyId, title: 'Slow Empty Album', songs: [] }) });
    });
    try {
      await fx.go(page, '/search');
      const tiles = page.locator('#ex-trending-albums [data-hgrid] [data-tileplay]');
      await tiles.nth(1).waitFor({ state: 'attached', timeout: 15000 });
      await tiles.nth(0).click({ force: true });
      await Promise.race([asked, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for /item/album/tidal-99999')), 10000))]);
      await tiles.nth(1).click({ force: true });
      await page.waitForFunction(() => /\/library\/tracks\/1\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 5000 });
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await fx.landed(page, new RegExp(`/item/album/${emptyId}$`), releaseEmpty);
      const toastMsg = await page.evaluate(() => document.querySelector('#toast')?.textContent?.trim() || '');
      check(!/Nothing in/.test(toastMsg), `390 Phone-mode stale empty item: does not toast "Nothing in …" over newer Play (toast=${JSON.stringify(toastMsg)})`);
      check(!state.errors.length, `390 Phone-mode stale empty item: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
}

async function runNodeZoneStaleAndSwitch(browser) {
  const openLib = async (page, view) => {
    const chip = page.locator(`#main .libnav [data-libnav="${view}"]`);
    if (!(await chip.isVisible().catch(() => false))) {
      await page.locator('.nav-item[data-view="library"]').first().click();
      await chip.waitFor({ state: 'visible', timeout: 15000 });
    }
    await chip.click();
  };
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
      await openLib(page, 'albums');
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
        await openLib(page, 'albums');
        await page.locator('.tile[data-album="8"] [data-tileplay]').waitFor({ state: 'attached', timeout: 15000 });
        await page.click('.tile[data-album="8"] [data-tileplay]', { force: true });
        await answer1(); await page.waitForTimeout(300); album.go();
        const sent = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/bedroom/queue').length;
        for (let k = 0; k < 80 && !sent(); k++) await page.waitForTimeout(50);
        await page.waitForTimeout(300);
        check(sent() === 1 && sp() === 0, `${at}: the album plays there, Spotify starts nothing (${sent()} sent to Bedroom, ${sp()} to Spotify)`);
      } else {
        await openLib(page, 'tracks');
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
  // Track row .rowplay stays visible off-hover with contrasting arc while starting
  {
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1], zone: 'kitchen',
      fixtures: {
        '/zones': { body: [kitchen] },
        '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } },
      },
    });
    let letGo; const held = new Promise((r) => { letGo = r; }); // (answered once the look is read)
    await context.route('**/v1/zones/kitchen/queue', async (r) => { if (r.request().method() !== 'GET') await held; return r.fallback(); });
    await kitchenEvents(context);
    try {
      await fx.go(page, '/tracks');
      const rp = page.locator('#tracklist .track .rowplay').first();
      await rp.waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
      await page.locator('#tracklist .track').first().hover();
      await rp.click({ force: true });
      await page.waitForFunction(() => !!document.querySelector('#tracklist .track .rowplay.starting'), null, { timeout: 5000 });
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.waitForTimeout(250);
      const vis = await page.evaluate(() => {
        const el = document.querySelector('#tracklist .track .rowplay'); if (!el) return null;
        const cs = getComputedStyle(el); const aft = getComputedStyle(el, '::after');
        return { op: cs.opacity, bg: cs.backgroundColor, fg: cs.color, top: aft.borderTopColor };
      });
      check(!!vis && vis.op === '1' && vis.top !== vis.bg && vis.top === vis.fg, `1280 Songs track rowplay: stays visible off-hover with contrasting arc (${JSON.stringify(vis)})`);
      const numOp = await page.evaluate(() => getComputedStyle(document.querySelector('#tracklist .track .num')).opacity);
      letGo();
      check(numOp === '0', `1280 Songs track rowplay: track number stays hidden while starting (opacity=${numOp})`);
      check(!state.errors.length, `1280 Songs track rowplay: no page errors ${state.errors.join(' | ')}`);
    } finally { letGo(); await context.close(); }
  }
  // Local-library and source-coloured bar & Now playing Play buttons keep contrasting spinner arc (1280, 768, 390)
  for (const [kind, itemUri] of [['Local-library', 'track:1'], ['Source-coloured', 'tidal:track:1']]) {
    const song = { id: 9, uri: itemUri, title: `${kind} Song`, artist: 'Sefa', duration_ms: 240000 };
    const kSong = { ...kitchen, transport: 'stopped', queue: [song], now_playing: { item: song, index: 0, position_ms: 0, duration_ms: 240000 } };
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: 'kitchen', tracks: [s1],
      fixtures: {
        '/zones': { body: [kSong] },
        '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/kitchen/queue': { body: [song] },
        '/zones/kitchen/transport': { body: kSong },
      },
    });
    let letGo = () => {}; let held = null; // (each press is answered once its look is read)
    const hold = () => { held = new Promise((res) => { letGo = res; }); };
    await context.route('**/v1/zones/kitchen/transport', async (r) => { await held; return r.fallback().catch(() => {}); });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kSong] }));
    });
    const waitReady = () => (kind === 'Source-coloured'
      ? page.waitForFunction(() => document.documentElement.dataset.src === 'tidal', null, { timeout: 15000 })
      : page.waitForFunction(() => !document.documentElement.dataset.src && /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 }));
    try {
      await fx.go(page, '/');
      await waitReady();
      hold(); await page.click('#toggle');
      await page.waitForFunction(() => document.querySelector('#toggle')?.classList.contains('starting'), null, { timeout: 5000 });
      const barVis = await page.evaluate(() => {
        const el = document.querySelector('#toggle'); if (!el) return null;
        const cs = getComputedStyle(el); const aft = getComputedStyle(el, '::after');
        return { bg: cs.backgroundColor, fg: cs.color, top: aft.borderTopColor };
      });
      check(!!barVis && barVis.top !== barVis.bg && barVis.top === barVis.fg, `1280 ${kind} bar Play: spinner arc contrasts with button (${JSON.stringify(barVis)})`);
      letGo();
      await page.setViewportSize({ width: 768, height: 800 });
      await fx.go(page, '/');
      await waitReady();
      await page.click('#npart');
      const npBtn = page.locator('#nowplaying .np-transport [data-npt="toggle"]').first();
      await npBtn.waitFor({ state: 'visible', timeout: 5000 });
      hold(); await npBtn.click();
      await page.waitForFunction(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.classList.contains('starting'), null, { timeout: 5000 });
      const npVis = await page.evaluate(() => {
        const el = document.querySelector('#nowplaying .np-transport [data-npt="toggle"]'); if (!el) return null;
        const cs = getComputedStyle(el); const aft = getComputedStyle(el, '::after');
        return { bg: cs.backgroundColor, fg: cs.color, top: aft.borderTopColor };
      });
      check(!!npVis && npVis.top !== npVis.bg && npVis.top === npVis.fg, `768 ${kind} Now playing Play: spinner arc contrasts with button (${JSON.stringify(npVis)})`);
      letGo();
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await waitReady();
      hold(); await page.click('#toggle');
      await page.waitForFunction(() => document.querySelector('#toggle')?.classList.contains('starting'), null, { timeout: 5000 });
      const phoneVis = await page.evaluate(() => {
        const el = document.querySelector('#toggle'); if (!el) return null;
        const cs = getComputedStyle(el); const aft = getComputedStyle(el, '::after');
        const plBg = getComputedStyle(document.querySelector('.player')).backgroundColor;
        return { bg: cs.backgroundColor, plBg, fg: cs.color, top: aft.borderTopColor };
      });
      check(!!phoneVis && phoneVis.top !== phoneVis.plBg && phoneVis.top !== phoneVis.bg && phoneVis.top === phoneVis.fg, `390 ${kind} phone mini-player Play: spinner arc contrasts with bar (${JSON.stringify(phoneVis)})`);
      check(!state.errors.length, `${kind} Play spinners: no page errors ${state.errors.join(' | ')}`);
    } finally { letGo(); await context.close(); }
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
      const spun = await page.waitForFunction(() => !!document.querySelector('[data-plplay="c1"].starting'), null, { timeout: 10000 }).then(() => true, () => false);
      check(spun, `1280 Stale collection Play (${mode}): [data-plplay="c1"] spins while /play-from waits`);
      await page.click('[data-plplay="c2"]');
      const songSrc = await page.waitForFunction(() => {
        const src = (document.querySelector('audio') || {}).getAttribute?.('src') || '';
        return /\/library\/tracks\/2\//.test(src) ? src : '';
      }, null, { timeout: 10000 }).then((h) => h.jsonValue(), () => '');
      check(!!songSrc, `1280 Stale collection Play (${mode}): newer collection Play loads track 2 (${songSrc})`);
      // Wait past 800 ms so the old slow timer would have fired if unguarded, then release the stale response
      await page.waitForTimeout(950);
      const toastBefore = await page.locator('#toast').innerText();
      await fx.landed(page, /\/playlists\/c1\/play-from$/, goPf);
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
      await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'kitchen', null, { timeout: 10000 });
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
      const finding = () => page.waitForFunction(() => /Finding where these songs play/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 10000 });
      await page.click('[data-plplay="c1"]');
      await finding();
      await page.click('[data-plplay="c2"]');
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); // (the first one's words: the second says them anew)
      await finding();
      await fx.landed(page, /\/playlists\/c1\/play-from$/, goPf1);
      const keptToast = await page.evaluate(() => /Finding where these songs play/.test(document.querySelector('#toast')?.textContent || '') && document.querySelector('#toast').classList.contains('show'));
      check(keptToast, '1280 Two slow collection Plays: stale first collection settling keeps second\'s "Finding where these songs play…" visible');
      goPf2();
      await page.waitForFunction(() => /\/library\/tracks\/1\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 10000 });
      check(!state.errors.length, `1280 Two slow collection Plays: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
  // Slow collection Play overtaken by silent Bookmarks Play clears "Finding where these songs play…" when it settles
  {
    let goPf1;
    const held1 = new Promise((r) => { goPf1 = r; });
    const { context, page, state } = await fx.create(browser, 1280, {
      tracks: [s1, s2],
      favs: [fx.SONG2],
      collections: [fx.summary],
      fixtures: {
        ...FIXTURES,
        '/favourites': { body: { uris: [fx.SONG2], tracks: [s2], albums: [], artists: [], other: [] } },
        '/playlists/c1': fx.twoSongs['/playlists/c1'],
        '/playlists/c1/play-from': fx.twoSongs['/playlists/c1/play-from'],
      },
    });
    await page.route('**/v1/playlists/c1/play-from', async (r) => { await held1; return r.fallback().catch(() => {}); });
    // (a plain notice goes by itself after 3.8 s: here it stays, so only the end of that read can take it away)
    await page.addInitScript(() => { const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => (ms === 3800 ? 0 : st(f, ms, ...a)); });
    try {
      await fx.go(page, '/playlists');
      await page.locator('[data-plplay="c1"]').waitFor({ timeout: 15000 });
      await page.click('[data-plplay="c1"]');
      await page.waitForFunction(() => /Finding where these songs play/.test(document.querySelector('#toast')?.textContent || '') && document.querySelector('#toast').classList.contains('show'), null, { timeout: 10000 });
      await page.click('.sidebar .nav-item[data-view="library"]');
      await page.locator('#main .libnav [data-libnav="favourites"]').click();
      await page.locator('#favplay').click();
      await page.waitForFunction(() => /\/library\/tracks\/2\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 10000 });
      check(await page.evaluate(() => document.querySelector('#toast').classList.contains('show') && /Finding where these songs play/.test(document.querySelector('#toast').textContent)), '1280 Overtaken slow collection Play: its notice is still there while its read is held');
      await fx.landed(page, /\/playlists\/c1\/play-from$/, goPf1);
      const staleToast = await page.evaluate(() => document.querySelector('#toast').classList.contains('show') && /Finding where these songs play/.test(document.querySelector('#toast')?.textContent || ''));
      check(!staleToast, '1280 Overtaken slow collection Play: silent Bookmarks Play takeover clears "Finding where these songs play…" when collection settles');
      check(!state.errors.length, `1280 Overtaken slow collection Play: no page errors ${state.errors.join(' | ')}`);
    } finally { goPf1(); await context.close(); }
  }
  // A big collection: the node looks its songs up in one read, which can take longer than the 20 s a start has
  {
    let goPf; const heldPf = new Promise((r) => { goPf = r; });
    const { context, page, state } = await fx.create(browser, 1280, { tracks: [s1], collections: [fx.summary], fixtures: FIXTURES });
    let asked; const onAsked = new Promise((r) => { asked = r; });
    await page.route('**/v1/playlists/c1/play-from', async (r) => { asked(); await heldPf; return r.fallback().catch(() => {}); });
    try {
      await page.clock.install();
      await fx.go(page, '/playlists');
      await page.locator('[data-plplay="c1"]').waitFor({ timeout: 15000 });
      await page.click('[data-plplay="c1"]');
      await onAsked;
      await page.clock.fastForward(25000);
      const spins = await page.evaluate(() => !!document.querySelector('[data-plplay="c1"].starting'));
      goPf();
      const src = await page.waitForFunction(() => { const x = (document.querySelector('audio') || {}).getAttribute?.('src') || ''; return /\/library\/tracks\/1\//.test(x) && x; }, null, { timeout: 10000 }).then((h) => h.jsonValue(), () => '');
      const said = await page.locator('#toast').innerText();
      check(spins && !!src && !/did not load/.test(said), `1280 Collections list Play (songs found after 25 s): still waits, then plays (spins=${spins}, src=${src}, ${said.trim()})`);
      check(!state.errors.length, `1280 Collections list Play (songs found after 25 s): no page errors ${state.errors.join(' | ')}`);
    } finally { goPf(); await context.close(); }
  }
}

async function runStartupTransportBeforeZones(browser) {
  // (a slow machine's page has its buttons before it has asked for /zones: an answer is let go only once it was asked
  // for, or it is held for good and the press ends in "Still connecting to the node")
  const until = async (page, cond) => { for (let k = 0; k < 400 && !cond(); k++) await page.waitForTimeout(25); };
  const living = { id: 'living', name: 'Living Room', output: 'upnp:living', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };

  // 1. App (pmDesktop) and desktop web (without pmDesktop) with no room ever picked: pressing Play/Next/Prev
  // right after startup (before /zones lands) starts the local player on the first press instead of claiming the zone changed.
  for (const [label, isApp, btnSel, wantTrack] of [
    ['App startup (#toggle)', true, '#toggle', 1],
    ['App startup (#prev)', true, '#prev', 1],
    ['Desktop web startup (#next)', false, '#next', 2],
  ]) {
    let releaseZ = null;
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: '',
      tracks: [fx.track, fx.track2],
      fixtures: {
        '/zones': { body: [living] },
        '/zones/living/queue': { body: [] },
        '/outputs': { body: [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
      },
    });
    await context.addInitScript(({ app, want }) => {
      if (app) window.pmDesktop = { platform: 'desktop', version: 'fixture' };
      if (!sessionStorage.getItem('__startup_init')) {
        sessionStorage.setItem('__startup_init', '1');
        localStorage.removeItem('pm.zone');
        localStorage.removeItem('pm.zonePicked');
        localStorage.removeItem('pm.bar');
        localStorage.setItem('pm.browserQueue', JSON.stringify([
          { id: 1, uri: 'track:1', title: 'Song 1', artist: 'Sefa', duration_ms: 240000 },
          { id: 2, uri: 'track:2', title: 'Song 2', artist: 'Sefa', duration_ms: 240000 },
        ]));
        if (want === 2) localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 1, pos: 0 }));
        else localStorage.removeItem('pm.browserAt');
      }
    }, { app: isApp, want: wantTrack });
    let holdZ = true;
    await context.route(/\/v1\/zones$/, async (r) => {
      if (holdZ) { holdZ = false; await new Promise((res) => { releaseZ = res; }); }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([living]) });
    });
    let wsSock = null;
    await context.routeWebSocket(/\/v1\/events/, (ws) => { wsSock = ws; });
    try {
      const navP = fx.go(page, '/').catch(() => {});
      await page.waitForSelector(btnSel, { state: 'visible' });
      await page.waitForFunction((s) => typeof document.querySelector(s)?.onclick === 'function', btnSel);
      await until(page, () => releaseZ);
      await page.click(btnSel);
      await page.waitForTimeout(50);
      if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'app-startup', library_rev: 0, zones: [living] }));
      releaseZ();
      await navP;
      const re = new RegExp(`/library/tracks/${wantTrack}/`);
      await page.waitForFunction((pat) => new RegExp(pat).test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), re.source, { timeout: 5000 }).catch(() => {});
      const src = await page.evaluate(() => (document.querySelector('audio') || {}).getAttribute?.('src') || '');
      const toastText = await page.locator('#toast').innerText();
      check(re.test(src) && !/zone changed while reconnecting/i.test(toastText),
        `1280 ${label} with no picked zone: first press starts local player without false zone-changed toast (src=${src}, toast="${toastText.trim()}")`);
      check(!state.errors.length, `1280 ${label} with no picked zone: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }

  // 2. Stored unavailable zone or missing group (including delayed /presence, both before and after /zones lands):
  // unavailable/ended opens #zonepop directly on the first press; replaced group switches and asks to press again.
  for (const [kind, storedZone, storedGroup, pressAfterZones, presenceBody, expectPop, expectToast] of [
    ['unavailable zone', 'missing-room', '', false, null, true, /isn’t available right now/i],
    ['ended group (delayed presence)', 'group:party', 'group:party', false, [], true, /Pick a zone to play|Party Room ended/i],
    ['replaced group (delayed presence)', 'group:party', 'group:party', false, [{ key: 'host-1', you: false, mine: true, zone: { id: 'living', name: 'Living Room' }, your_zone: 'living' }], false, /That zone changed while reconnecting — press again/i],
    ['replaced group (pressed after /zones while presence waits)', 'group:party', 'group:party', true, [{ key: 'host-1', you: false, mine: true, zone: { id: 'living', name: 'Living Room' }, your_zone: 'living' }], false, /That zone changed while reconnecting — press again/i],
  ]) {
    let releaseZ = null;
    let releaseP = null;
    const { context, page, state } = await fx.create(browser, 390, {
      mobile: true,
      zone: storedZone,
      tracks: [fx.track],
      fixtures: {
        '/zones': { body: [living] },
        '/zones/living/queue': { body: [] },
        '/outputs': { body: [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
      },
    });
    await context.addInitScript(({ z, g }) => {
      if (!sessionStorage.getItem('__startup_missing_init_' + z)) {
        sessionStorage.setItem('__startup_missing_init_' + z, '1');
        localStorage.setItem('pm.zone', z);
        localStorage.setItem('pm.zoneName', 'Party Room');
        if (g) localStorage.setItem('pm.zoneGroup', g); else localStorage.removeItem('pm.zoneGroup');
        localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Party Room', title: 'Old Song', sub: 'Old Artist', transport: 'paused' }));
      }
    }, { z: storedZone, g: storedGroup });
    let holdZ = true;
    await context.route(/\/v1\/zones$/, async (r) => {
      if (holdZ) { holdZ = false; await new Promise((res) => { releaseZ = res; }); }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([living]) });
    });
    let pAsked = false;
    if (presenceBody) {
      let pReleased = false;
      let resolveP = null;
      const pGate = new Promise((res) => { resolveP = res; });
      releaseP = () => { pReleased = true; resolveP(); };
      await context.route(/\/v1\/presence$/, async (r) => {
        pAsked = true;
        if (!pReleased) await pGate;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presenceBody) });
      });
    }
    let wsSock = null;
    await context.routeWebSocket(/\/v1\/events/, (ws) => { wsSock = ws; });
    try {
      const navP = fx.go(page, '/').catch(() => {});
      await page.waitForSelector('#toggle', { state: 'visible' });
      await page.waitForFunction(() => typeof document.querySelector('#toggle')?.onclick === 'function');
      await until(page, () => releaseZ);
      if (pressAfterZones) {
        if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'missing-startup', library_rev: 0, zones: [living] }));
        releaseZ();
        await until(page, () => pAsked);
        await page.click('#toggle');
      } else {
        await page.click('#toggle');
        await page.waitForTimeout(50);
        if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'missing-startup', library_rev: 0, zones: [living] }));
        releaseZ();
      }
      if (presenceBody) {
        await until(page, () => pAsked);
        await page.waitForTimeout(80);
        const beforeRelease = await page.evaluate(() => ({
          popOpen: !!(document.querySelector('#zonepop') && !document.querySelector('#zonepop').hidden),
          toast: document.querySelector('#toast')?.textContent?.trim() || '',
        }));
        check(pAsked && !beforeRelease.popOpen && !beforeRelease.toast,
          `390 Stored ${kind}: waits for delayed /presence before acting (${JSON.stringify(beforeRelease)})`);
        if (releaseP) releaseP();
      }
      await navP;
      if (expectPop) {
        const popOpen = await page.waitForFunction(() => {
          const zp = document.querySelector('#zonepop');
          return !!zp && !zp.hidden;
        }, null, { timeout: 4000 }).then(() => true, () => false);
        const toastText = await page.locator('#toast').innerText();
        check(popOpen && expectToast.test(toastText),
          `390 Stored ${kind} before /zones: first press opens zone picker directly (open=${popOpen}, toast="${toastText.trim()}")`);
      } else {
        await page.waitForFunction(() => /That zone changed while reconnecting/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 4000 }).catch(() => {});
        const popOpen = await page.evaluate(() => { const zp = document.querySelector('#zonepop'); return !!zp && !zp.hidden; });
        const zoneName = await page.evaluate(() => document.querySelector('#zonename')?.textContent || '');
        const toastText = await page.locator('#toast').innerText();
        check(!popOpen && zoneName === 'Living Room' && expectToast.test(toastText),
          `390 Stored ${kind} before /zones: switches to replacement zone and asks to press again (open=${popOpen}, zone="${zoneName}", toast="${toastText.trim()}")`);
      }
      check(!state.errors.length, `390 Stored ${kind} before /zones: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }

  // Reloaded on a computer while This browser played (no speaker ever picked): nothing plays now, so the kept
  // bar says Play, and Space pressed twice before /zones lands starts the song, not starts and pauses it.
  {
    let release; const gate = new Promise((res) => { release = res; });
    const { context, page, state } = await fx.create(browser, 1280, { zone: '', tracks: [fx.track], fixtures: { '/zones': { body: [living] }, '/zones/living/queue': { body: [] }, '/outputs': { body: [] } } });
    await context.addInitScript(() => {
      localStorage.removeItem('pm.zone'); localStorage.removeItem('pm.zonePicked');
      localStorage.setItem('pm.bar', JSON.stringify({ zone: 'This browser', title: 'Song 1', sub: 'Sefa', transport: 'playing' }));
      localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 1, uri: 'track:1', title: 'Song 1', artist: 'Sefa', duration_ms: 240000 }]));
      window.__calls = [];
      let on = false;
      Object.defineProperty(HTMLMediaElement.prototype, 'paused', { configurable: true, get: () => !on });
      HTMLMediaElement.prototype.play = function () { on = true; window.__calls.push('play'); this.dispatchEvent(new Event('play')); return Promise.resolve(); };
      HTMLMediaElement.prototype.pause = function () { if (on) window.__calls.push('pause'); on = false; this.dispatchEvent(new Event('pause')); };
    });
    await context.route(/\/v1\/zones$/, async (r) => { await gate; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([living]) }).catch(() => {}); });
    try {
      const navP = fx.go(page, '/').catch(() => {});
      await page.waitForFunction(() => typeof document.querySelector('#toggle')?.onclick === 'function' && document.querySelector('.player')?.dataset.stale === '1');
      const label = await page.getAttribute('#toggle', 'aria-label');
      check(label === 'Play', `1280 reloaded while This browser played: the kept bar's button says Play (${label})`);
      await page.evaluate(() => { document.activeElement && document.activeElement.blur(); });
      await page.keyboard.press('Space'); await page.keyboard.press('Space');
      release(); await navP;
      await page.waitForFunction(() => window.__calls.length > 0, null, { timeout: 5000 }).catch(() => {});
      // (the bar drawn with the song on: both presses are through)
      await page.waitForFunction(() => document.querySelector('.player')?.dataset.stale !== '1', null, { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => new Promise((res) => setTimeout(res, 100)));
      const calls = await page.evaluate(() => window.__calls.join());
      check(calls === 'play', `1280 Space twice before /zones: the song plays (${calls || 'nothing'})`);
      check(!state.errors.length, `1280 Space twice: no page errors ${state.errors.join(' | ')}`);
    } finally { release(); await context.close(); }
  }

  // 3. This browser's own card on Zones doesn't wait for what became of a missing group: it plays at once.
  for (const width of [390, 1280]) {
    const { context, page, state } = await fx.create(browser, width, {
      mobile: width < 600, zone: 'group:party', tracks: [fx.track],
      fixtures: { '/zones': { body: [living] }, '/zones/living/queue': { body: [] }, '/outputs': { body: [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }] } },
    });
    await context.addInitScript(() => {
      localStorage.setItem('pm.zone', 'group:party'); localStorage.setItem('pm.zoneName', 'Party Room'); localStorage.setItem('pm.zoneGroup', 'group:party');
      localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 1, uri: 'track:1', title: 'Song 1', artist: 'Sefa', duration_ms: 240000 }]));
    });
    let asked = false; let release; const gate = new Promise((res) => { release = res; });
    await context.route(/\/v1\/presence$/, async (r) => { asked = true; await gate; return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }).catch(() => {}); });
    await context.routeWebSocket(/\/v1\/events/, (ws) => ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'card', library_rev: 0, zones: [living] })));
    try {
      await fx.go(page, '/zones');
      const card = '[data-zcard="browser"] [data-zt="toggle"]';
      await page.waitForSelector(card, { timeout: 5000 });
      for (let k = 0; k < 80 && !asked; k++) await page.waitForTimeout(25);
      await page.click(card);
      const src = await page.waitForFunction(() => { const s = document.querySelector('audio')?.getAttribute('src') || ''; return /tracks\/1\//.test(s) && s; }, null, { timeout: 2000 }).then((h) => h.jsonValue(), () => '');
      const toast = await page.locator('#toast').innerText();
      check(asked && !!src && !/zone changed/i.test(toast), `${width} missing group, /presence on its way: This browser's card on Zones plays with the first press (asked=${asked}, src=${src}, toast="${toast.trim()}")`);
      check(!state.errors.length, `${width} This browser's card: no page errors ${state.errors.join(' | ')}`);
    } finally { release(); await context.close(); }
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
    await runStartupTransportBeforeZones(browser);
  } finally { await browser.close(); }
  console.log(`\n${ok} ok, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
