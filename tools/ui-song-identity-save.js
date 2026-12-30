// Song identity PR 2 UI verification:
// - Bookmarking a service song page (/item/song/tidal-101) promotes to ADR 0001 recording URL,
//   keeps the page heart active across GET /v1/favourites, and un-bookmarks the promoted URL cleanly.
// - Opening /item/song/mb-... (MBID page) plays via Qobuz/TIDAL; missing MBID shows honest reason ("Not on TIDAL").
// - Shared TIDAL-pinned collection item saved under recording/... falls back to Qobuz when TIDAL is unavailable.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-song-identity-save.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/song-identity-save-shots');
fs.mkdirSync(shots, { recursive: true });

const REC_OK = '11111111-1111-4111-8111-111111111101';
const REC_MISS = '11111111-1111-4111-8111-111111111199';
const REC_2 = '11111111-1111-4111-8111-111111111102';
const U_REC = `https://musicbrainz.org/recording/${REC_OK}`;
const U_REC_2 = `https://musicbrainz.org/recording/${REC_2}`;
const U_TIDAL = 'https://tidal.com/track/101';
const U_TIDAL_2 = 'https://tidal.com/track/102';
const U_QOBUZ = 'https://open.qobuz.com/track/201';
const SH_USER = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';

async function runAt(browser, width, opts = {}) {
  const favSet = new Set();
  const favDeleted = [];

  const fixtures = {
    '/play-order': { body: { order: ['qobuz', 'tidal', 'library'], services: [{ id: 'qobuz', name: 'Qobuz', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] } },
    '/playlists': { body: [] },
  };

  const { page, context } = await fx.create(browser, width, { ...opts, fixtures });

  await page.route('**/*', async (route, req) => {
    const u = new URL(req.url());
    if (u.origin !== fx.ORIGIN || !u.pathname.startsWith('/v1/')) return route.fallback();
    const p = u.pathname.slice(3);

    if ((p === '/favourites' || p === '/bookmarks') && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        uris: [...favSet],
        tracks: [], albums: [], artists: [], posts: [], other: [],
      }) });
    }
    if ((p === '/favourites' || p === '/bookmarks') && req.method() === 'PUT') {
      const body = JSON.parse(req.postData() || '{}');
      const promoted = body.uri === U_TIDAL ? U_REC : body.uri === U_TIDAL_2 ? U_REC_2 : body.uri;
      favSet.add(promoted);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        uri: promoted, bookmarked: true, favourite: true,
      }) });
    }
    if ((p === '/favourites' || p === '/bookmarks') && req.method() === 'DELETE') {
      const target = u.searchParams.get('uri');
      favDeleted.push(target);
      favSet.delete(target);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        uri: target, bookmarked: false, favourite: false,
      }) });
    }
    if (p === '/item/song/tidal-101' && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        kind: 'song',
        id: 'tidal-101',
        uri: U_TIDAL,
        song_uri: U_REC,
        target: { uri: U_TIDAL },
        title: 'Dawn Song',
        artist: { name: 'Same Artist' },
        album: { id: 'tidal-5101', title: 'Dawn Single' },
        source: 'TIDAL',
        source_id: 'tidal',
        plays_from: { service: 'tidal', kind: 'track', id: 'track:101', label: 'TIDAL', url: U_TIDAL, mode: 'full' },
        songs: [{ no: 1, title: 'Dawn Song', artist: 'Same Artist', duration_ms: 200000, uri: 'tidal:track:101', page: U_TIDAL, id: 'tidal-101', album: 'Dawn Single' }],
        also_on: [{ source: 'qobuz', id: 'qobuz:track:201', label: 'Qobuz', url: U_QOBUZ, available: true }],
        open_on: [{ source: 'tidal', id: 'track:101', label: 'TIDAL', url: U_TIDAL }],
        connect: [],
        reading: false,
        pending: false,
        albums: [],
        versions: [],
        related: [],
        concerts: [],
        about: [],
        section: 'tracks',
        suggested_tags: [],
      }) });
    }
    if (p === '/item/song/tidal-102' && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        kind: 'song',
        id: 'tidal-102',
        uri: U_TIDAL_2,
        song_uri: null,
        target: { uri: U_TIDAL_2 },
        title: 'Unmatched Song Page',
        artist: { name: 'Same Artist' },
        album: { id: 'tidal-5102', title: 'Other Single' },
        source: 'TIDAL',
        source_id: 'tidal',
        plays_from: { service: 'tidal', kind: 'track', id: 'track:102', label: 'TIDAL', url: U_TIDAL_2, mode: 'full' },
        songs: [{ no: 1, title: 'Unmatched Song Page', artist: 'Same Artist', duration_ms: 195000, uri: 'tidal:track:102', page: U_TIDAL_2, id: 'tidal-102', album: 'Other Single' }],
        also_on: [],
        open_on: [{ source: 'tidal', id: 'track:102', label: 'TIDAL', url: U_TIDAL_2 }],
        connect: [],
        reading: false,
        pending: false,
        albums: [],
        versions: [],
        related: [],
        concerts: [],
        about: [],
        section: 'tracks',
        suggested_tags: [],
      }) });
    }
    if (p === `/item/song/mb-${REC_OK}` && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        kind: 'song',
        id: `mb-${REC_OK}`,
        uri: U_REC,
        song_uri: U_REC,
        target: { uri: U_REC },
        title: 'Dawn Song',
        artist: { name: 'Same Artist' },
        album: 'Complete Album',
        source: 'All sources',
        source_id: 'global',
        plays_from: { service: 'qobuz', id: 'qobuz:track:201', label: 'Qobuz', url: U_QOBUZ, mode: 'full' },
        songs: [{ no: 1, title: 'Dawn Song', artist: 'Same Artist', duration_ms: 200000, uri: 'qobuz:track:201', page: U_REC, id: `mb-${REC_OK}`, album: 'Complete Album' }],
        also_on: [
          { source: 'qobuz', id: 'qobuz:track:201', label: 'Qobuz', url: U_QOBUZ, available: true },
          { source: 'tidal', id: 'tidal:track:101', label: 'TIDAL', url: U_TIDAL, available: true },
        ],
        open_on: [
          { source: 'qobuz', id: 'qobuz:track:201', label: 'Qobuz', url: U_QOBUZ },
          { source: 'tidal', id: 'tidal:track:101', label: 'TIDAL', url: U_TIDAL },
        ],
        connect: [],
        reading: false,
        pending: false,
        albums: [],
        versions: [],
        related: [],
        concerts: [],
        about: [],
        section: 'tracks',
        suggested_tags: [],
      }) });
    }
    if (p === `/item/song/mb-${REC_MISS}` && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        kind: 'song',
        id: `mb-${REC_MISS}`,
        uri: `https://musicbrainz.org/recording/${REC_MISS}`,
        song_uri: `https://musicbrainz.org/recording/${REC_MISS}`,
        target: { uri: `https://musicbrainz.org/recording/${REC_MISS}` },
        title: 'Missing Track',
        artist: { name: 'Same Artist' },
        source: 'All sources',
        source_id: 'global',
        plays_from: null,
        songs: [],
        also_on: [],
        open_on: [],
        connect: [],
        reading: false,
        pending: false,
        albums: [],
        versions: [],
        related: [],
        concerts: [],
        about: [],
        section: 'tracks',
        unavailable: 'Not on TIDAL',
        suggested_tags: [],
      }) });
    }
    if (p === `/shared/${SH_USER}/playlists/0035WKVKQDHSM` && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        summary: { user: SH_USER, id: '0035WKVKQDHSM', link: `pubky://${SH_USER}/pub/social/v1/posts/0035WKVKQDHSM`, name: 'Shared TIDAL Mix', items: 1, updated_at: 100 },
        entries: [{ kind: 'track', uri: U_REC, track: { title: 'Dawn Song', artist: 'Same Artist', duration_ms: 200000 } }],
        play_from: {
          order: { order: ['qobuz', 'library'], services: [{ id: 'qobuz', name: 'Qobuz', connected: true }] },
          own_order: false,
          items: [{
            index: 0,
            uri: U_REC,
            title: 'Dawn Song',
            artist: 'Same Artist',
            album: 'Complete Album',
            duration_ms: 200000,
            stream_uri: 'qobuz:track:201',
            plays_from: { service: 'qobuz', label: 'Qobuz', url: U_QOBUZ, mode: 'full' },
            pin: { service: 'tidal', uri: U_TIDAL },
            pin_unavailable: true,
            sources: [{ service: 'qobuz', name: 'Qobuz', url: U_QOBUZ, stream_uri: 'qobuz:track:201', label: 'Qobuz', mode: 'full', available: true, chosen: true }],
          }],
        },
      }) });
    }
    if (p === `/shared/${SH_USER}/playlists/0035WKVKQDHSM/play-from` && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        order: { order: ['qobuz', 'library'], services: [{ id: 'qobuz', name: 'Qobuz', connected: true }] },
        own_order: false,
        items: [{
          index: 0,
          uri: U_REC,
          title: 'Dawn Song',
          artist: 'Same Artist',
          album: 'Complete Album',
          duration_ms: 200000,
          stream_uri: 'qobuz:track:201',
          plays_from: { service: 'qobuz', label: 'Qobuz', url: U_QOBUZ, mode: 'full' },
          pin: { service: 'tidal', uri: U_TIDAL },
          pin_unavailable: true,
          sources: [{ service: 'qobuz', name: 'Qobuz', url: U_QOBUZ, stream_uri: 'qobuz:track:201', label: 'Qobuz', mode: 'full', available: true, chosen: true }],
        }],
      }) });
    }
    if (p === '/tags' && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: u.searchParams.get('uri'), tags: [] }) });
    }
    if (p === '/tags/suggested' || p === '/tags/suggestions' || p === '/item/song/tidal-101/extras' || p === '/item/song/tidal-102/extras' || p.startsWith('/item/song/mb-')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [], related: [], concerts: [], similar: [], collections: [] }) });
    }
    return route.fallback();
  });

  try {
    // 1. Service song page bookmark saves under ADR 0001 recording URL, stays pressed, and un-bookmarks promoted URL!
    await fx.go(page, '/song/tidal-101');
    await page.waitForSelector('#ifav');
    await page.click('#ifav');
    await page.waitForFunction(() => {
      const b = document.querySelector('#ifav');
      return !!b && b.getAttribute('aria-pressed') === 'true';
    }, null, { timeout: 2500 });
    assert.equal(favSet.has(U_REC), true, 'bookmark stored under ADR 0001 recording URL');

    // Second click must delete U_REC (not raw tidal URL) and unset the heart!
    await page.click('#ifav');
    await page.waitForFunction(() => {
      const b = document.querySelector('#ifav');
      return !!b && b.getAttribute('aria-pressed') === 'false';
    }, null, { timeout: 2500 });
    assert.ok(favDeleted.includes(U_REC), `un-bookmark deleted promoted ADR 0001 URL: ${JSON.stringify(favDeleted)}`);

    // 1b. Even when pg.song_uri is absent (e.g. phone mode), savedCanonOf updates #ifav dynamically and un-bookmarks U_REC_2.
    await fx.go(page, '/song/tidal-102');
    await page.waitForSelector('#ifav');
    await page.click('#ifav');
    await page.waitForFunction(() => {
      const b = document.querySelector('#ifav');
      return !!b && b.getAttribute('aria-pressed') === 'true';
    }, null, { timeout: 2500 });
    assert.equal(favSet.has(U_REC_2), true, 'phone-like song page without song_uri stored under ADR 0001 URL');
    await page.click('#ifav');
    await page.waitForFunction(() => {
      const b = document.querySelector('#ifav');
      return !!b && b.getAttribute('aria-pressed') === 'false';
    }, null, { timeout: 2500 });
    assert.ok(favDeleted.includes(U_REC_2), `un-bookmark deleted promoted URL without song_uri: ${JSON.stringify(favDeleted)}`);

    // 2. Global MBID song page plays on Qobuz; missing MBID shows honest unavailability message.
    await fx.go(page, `/song/mb-${REC_OK}`);
    await page.waitForSelector('#iplay');
    assert.equal(await page.locator('#iplay').isDisabled(), false, 'global MBID song page Play enabled');
    await page.screenshot({ path: path.join(shots, `mbid-song-${width}.png`) });

    await fx.go(page, `/song/mb-${REC_MISS}`);
    await page.waitForSelector('#iplay');
    assert.equal(await page.locator('#iplay').isDisabled(), true, 'missing MBID song page Play disabled');
    const missTitle = await page.locator('#iplay').getAttribute('title');
    assert.equal(missTitle, 'Not on TIDAL', `honest unavailable title: ${missTitle}`);

    // 3. Shared TIDAL-pinned collection played by Qobuz-only person renders & falls back to Qobuz.
    await fx.go(page, `/shared/${SH_USER}/0035WKVKQDHSM`);
    await page.waitForSelector('#shsongs .srow');
    await page.waitForFunction(() => /Qobuz/i.test((document.querySelector('#shsongs .srow .srcchip') || {}).getAttribute?.('title') || ''), null, { timeout: 4000 });
    await page.screenshot({ path: path.join(shots, `shared-qobuz-fallback-${width}.png`) });
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await runAt(browser, 412, { mobile: true, touch: true });
    await runAt(browser, 1280, {});
    console.log('PASS ui-song-identity-save');
  } finally {
    await browser.close();
  }
})();
