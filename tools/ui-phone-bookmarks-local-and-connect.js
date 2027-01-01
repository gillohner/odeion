// Phone Bookmarks: local-alias rows (with canonical MB page or track:<id> page) show `in library`,
// open the local song page instead of the external service URL, play from This phone via ▶,
// offer Play from library / Open album in ⋯, and disconnected MusicBrainz/ISRC bookmarks with
// known service links show and navigate to Connect <service>.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-bookmarks-local-and-connect.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-bookmarks-local-connect-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, name, timeout = 12000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${name}`);
    await sleep(50);
  }
};

const TIDAL_LOCAL = 'https://tidal.com/track/701';
const TIDAL_NOCANON = 'https://tidal.com/track/703';
const SPOTIFY_SVC_PAGE = 'https://open.spotify.com/track/704';
const ISRC_REMOTE = 'https://musicbrainz.org/isrc/USREM0000002';
const MB_LOCAL_ID = fx.SONG.split('/').pop();
const LOCAL_TRACK_2 = { ...fx.track2, id: 2, canonical_uri: null, mbid: null };

const PHONE_CAPS = [
  'search', 'items', 'sources', 'radio', 'podcasts', 'bookmarks', 'collections',
  'tags', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home',
];

const DESCR = {
  [TIDAL_LOCAL]: {
    uri: TIDAL_LOCAL,
    page: fx.SONG,
    title: fx.track.title,
    artist: 'Sefa, Dr. Peacock',
    album: 'Journey',
    album_id: '7',
    in_library: fx.track,
    kind: 'track',
    playable: 'track:1',
    plays_from: { service: 'library', kind: 'track', id: 'track:1', label: 'This phone', mode: 'full' },
  },
  [TIDAL_NOCANON]: {
    uri: TIDAL_NOCANON,
    page: 'track:2',
    title: LOCAL_TRACK_2.title,
    artist: 'Sefa, Dr. Peacock',
    album: 'Journey',
    album_id: '7',
    in_library: LOCAL_TRACK_2,
    kind: 'track',
    playable: 'track:2',
    plays_from: { service: 'library', kind: 'track', id: 'track:2', label: 'This phone', mode: 'full' },
  },
  [SPOTIFY_SVC_PAGE]: {
    uri: SPOTIFY_SVC_PAGE,
    page: SPOTIFY_SVC_PAGE,
    title: LOCAL_TRACK_2.title,
    artist: 'Sefa, Dr. Peacock',
    album: 'Journey',
    album_id: '7',
    in_library: LOCAL_TRACK_2,
    kind: 'track',
    playable: 'track:2',
    plays_from: { service: 'library', kind: 'track', id: 'track:2', label: 'This phone', mode: 'full' },
  },
  [ISRC_REMOTE]: {
    uri: ISRC_REMOTE,
    page: ISRC_REMOTE,
    title: 'Remote Song',
    artist: 'Remote Artist',
    site: 'MusicBrainz',
    kind: 'track',
    connect: ['tidal'],
    reason: 'Connect TIDAL or Qobuz in Settings',
  },
};

// TIDAL's sign-in as phone mode answers it (pm-offline phone/tidal.rs): its page reads the ways and the details
const TIDAL_SIGNIN = {
  source: 'tidal',
  ways: [{ id: 'browser', label: 'Sign in with TIDAL', note: 'Full tracks, lossless and hi-res.', action: 'browser', recommended: true, available: true }],
  in_use: null,
  line: 'Not signed in',
  details: { unofficial: { enabled: true, signed_in: false } },
};

(async () => {
  const browser = await chromium.launch();
  try {
    const itemGets = [];
    const favDelUris = [];
    const favPutUris = [];
    const favPutBodies = [];
    let favUris = [TIDAL_LOCAL, TIDAL_NOCANON, ISRC_REMOTE, SPOTIFY_SVC_PAGE, 'track:1', 'track:2'];
    let favGroups = {
      'track:1': [TIDAL_LOCAL],
      'track:2': [TIDAL_NOCANON, SPOTIFY_SVC_PAGE],
    };
    const { page, context, state } = await fx.create(browser, 360, {
      mobile: true,
      touch: true,
      tracks: [fx.track, LOCAL_TRACK_2],
      fixtures: {
        '/info': { body: { name: 'This phone', version: '0', mode: 'phone', capabilities: PHONE_CAPS } },
        '/sources': {
          body: [{ id: 'tidal', name: 'TIDAL', enabled: true, status: 'needs sign-in' }],
        },
        '/sources/tidal/signin': { body: TIDAL_SIGNIN },
        '/sources/tidal/library/tracks': { body: { items: [], total: 0 } },
        '/sources/tidal/library/albums': { body: { items: [], total: 0 } },
        '/sources/tidal/library/artists': { body: { items: [], total: 0 } },
        '/sources/tidal/library/playlists': { body: { items: [], total: 0 } },
        '/sources/qobuz/library/tracks': { body: { items: [], total: 0 } },
        '/sources/qobuz/library/albums': { body: { items: [], total: 0 } },
        '/sources/qobuz/library/artists': { body: { items: [], total: 0 } },
        '/sources/qobuz/library/playlists': { body: { items: [], total: 0 } },
        '/tags': { body: { tags: [] } },
        '/discover/uri': { body: { tags: [], faces: {} } },
        '/library/tracks/1': { body: fx.track },
        '/library/tracks/2': { body: LOCAL_TRACK_2 },
        '/offline': {
          body: {
            tracks: [fx.track, LOCAL_TRACK_2],
            albums: [],
            playlists: [],
            favourites: { track_ids: [] },
            bytes: 1000,
          },
        },
        '/sources/downloads': { body: [] },
        '/library/history': { body: {} },
        '/phone/storage': { body: { songs: 2, bytes: 1000 } },
      },
    });
    await context.addInitScript(() => {
      window.pmDesktop = { platform: 'android', version: '0.2.4', hasLocalOutput: true, hasUsbDac: false };
    });
    await page.route('**/v1/**', async (route, req) => {
      const u = new URL(req.url());
      if (u.pathname === '/v1/favourites' || u.pathname === '/v1/bookmarks') {
        if (req.method() === 'GET') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              tracks: [],
              albums: [],
              artists: [],
              posts: [],
              other: [TIDAL_LOCAL, TIDAL_NOCANON, ISRC_REMOTE, SPOTIFY_SVC_PAGE].filter((x) => favUris.includes(x)),
              uris: [...favUris],
              groups: favGroups,
            }),
          });
        }
        if (req.method() === 'DELETE') {
          const uri = u.searchParams.get('uri');
          const tid = u.searchParams.get('track_id');
          favDelUris.push(uri || (tid != null ? `track:${tid}` : ''));
          if (uri) {
            favUris = favUris.filter((x) => x !== uri);
            if (uri === TIDAL_LOCAL || uri === fx.SONG) {
              const next = (favGroups['track:1'] || []).filter((x) => x !== uri);
              if (next.length) favGroups['track:1'] = next;
              else {
                delete favGroups['track:1'];
                favUris = favUris.filter((x) => x !== 'track:1');
              }
            }
            if (uri === TIDAL_NOCANON || uri === SPOTIFY_SVC_PAGE) {
              favGroups['track:2'] = (favGroups['track:2'] || []).filter((x) => x !== uri);
              if (!favGroups['track:2'].length) {
                delete favGroups['track:2'];
                favUris = favUris.filter((x) => x !== 'track:2');
              }
            }
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ bookmarked: false }) });
        }
        if (req.method() === 'PUT') {
          const body = JSON.parse(req.postData() || '{}');
          const rawUri = body.uri || '';
          // Simulate warm identity cache canonicalization unless verbatim: true is sent (Undo).
          const storedUri = rawUri === TIDAL_LOCAL && !body.verbatim ? fx.SONG : rawUri;
          favPutBodies.push(body);
          favPutUris.push(storedUri || (body.track_id != null ? `track:${body.track_id}` : ''));
          if (storedUri && !favUris.includes(storedUri)) favUris.push(storedUri);
          if (storedUri === TIDAL_LOCAL || storedUri === fx.SONG) {
            favGroups['track:1'] = [...new Set([...(favGroups['track:1'] || []), storedUri])];
            if (!favUris.includes('track:1')) favUris.push('track:1');
          }
          if (storedUri === TIDAL_NOCANON || storedUri === SPOTIFY_SVC_PAGE) {
            favGroups['track:2'] = [...new Set([...(favGroups['track:2'] || []), storedUri])];
            if (!favUris.includes('track:2')) favUris.push('track:2');
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: storedUri, bookmarked: true }) });
        }
      }
      if (req.method() === 'GET' && u.pathname === '/v1/library/tracks/1/file') {
        return route.fulfill({ status: 200, contentType: 'audio/flac', body: '' });
      }
      if (req.method() === 'POST' && u.pathname === '/v1/discover/describe') {
        const body = JSON.parse(req.postData() || '{}');
        const list = (body.uris || []).map((uri) => DESCR[uri] || { uri, page: uri, kind: 'other' });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
      }
      if (req.method() === 'GET' && u.pathname.startsWith('/v1/item/')) {
        itemGets.push(u.pathname);
        if (u.pathname === `/v1/item/song/mb-${MB_LOCAL_ID}`) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              kind: 'song',
              id: `mb-${MB_LOCAL_ID}`,
              uri: fx.SONG,
              song_uri: fx.SONG,
              target: { track_id: 1 },
              title: fx.track.title,
              artist: { name: 'Sefa, Dr. Peacock' },
              artists: [{ name: 'Sefa' }, { name: 'Dr. Peacock' }],
              album: { name: 'Journey', id: 'lib-7' },
              source: 'This phone',
              plays_from: { service: 'library', kind: 'track', id: 'track:1', label: 'This phone', mode: 'full' },
              songs: [{ no: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', artists: [{ name: 'Sefa' }, { name: 'Dr. Peacock' }], track_id: 1, id: 'lib-1', page: fx.SONG }],
              versions: [], also_on: [], open_on: [], related: [], concerts: [], albums: [], about: [],
            }),
          });
        }
        if (u.pathname === '/v1/item/song/lib-2') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              kind: 'song',
              id: 'lib-2',
              uri: null,
              song_uri: null,
              target: { track_id: 2 },
              title: LOCAL_TRACK_2.title,
              artist: { name: 'Sefa, Dr. Peacock' },
              artists: [{ name: 'Sefa' }, { name: 'Dr. Peacock' }],
              album: { name: 'Journey', id: 'lib-7' },
              source: 'This phone',
              songs: [{ no: 2, title: LOCAL_TRACK_2.title, artist: 'Sefa, Dr. Peacock', artists: [{ name: 'Sefa' }, { name: 'Dr. Peacock' }], track_id: 2, id: 'lib-2', page: null }],
              versions: [], also_on: [], open_on: [], related: [], concerts: [], albums: [], about: [],
            }),
          });
        }
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `unexpected ${u.pathname}` }) });
      }
      return route.fallback();
    });

    await fx.go(page, '/favourites');
    await until(() => page.evaluate(() => document.querySelectorAll('#favother [data-ditem]').length === 4), 'Bookmarks described rows');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOTS, 'phone-bookmarks-local-connect.png') });

    const rowState = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#favother [data-ditem]')];
      return {
        wide: document.documentElement.scrollWidth > window.innerWidth ? 1 : 0,
        badges: rows.slice(0, 2).map((r) => !!r.querySelector('.pill.ok')),
        connectHref: rows[2]?.querySelector('[data-view="sources"]')?.getAttribute('href') || '',
        connectText: (rows[2]?.querySelector('[data-view="sources"]')?.textContent || '').trim(),
      };
    });
    check(rowState.wide === 0, `no horizontal overflow on 360px phone Bookmarks (wide=${rowState.wide})`);
    check(rowState.badges[0] && rowState.badges[1], `local alias bookmarks show 'in library' pill (${JSON.stringify(rowState.badges)})`);
    check(rowState.connectText === 'Connect TIDAL' && rowState.connectHref.includes('/sources/tidal'), `ISRC bookmark shows Connect TIDAL link (${JSON.stringify(rowState)})`);

    // Tapping row 0 (tidal_local -> page: fx.SONG) opens /song/mb-... (not /song/tidal-701),
    // keeps #ifav pressed, and unbookmarking deletes the original TIDAL URI (and Undo restores it).
    await page.click('#favother [data-ditem="0"]');
    await until(() => page.evaluate(() => location.pathname.startsWith('/song/')), 'open local MB song page');
    const path0 = await page.evaluate(() => location.pathname);
    check(path0 === `/song/mb-${MB_LOCAL_ID}`, `tapping local-alias row opens /song/mb-${MB_LOCAL_ID} (got ${path0})`);
    await page.waitForSelector('#ifav');
    const fav0 = await page.locator('#ifav').getAttribute('aria-pressed');
    check(fav0 === 'true', `service-only bookmark local MB song page has #ifav pressed (got ${fav0})`);
    favDelUris.length = 0;
    favPutUris.length = 0;
    favPutBodies.length = 0;
    await page.locator('#ifav').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'false' && !!document.querySelector('#toast .toast-act')), 'unbookmark service-only local MB song');
    check(
      favDelUris.length === 1 && favDelUris[0] === TIDAL_LOCAL,
      `unbookmarking service-only local MB song deletes original TIDAL URI (${JSON.stringify(favDelUris)})`,
    );
    await page.locator('#toast .toast-act').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'true'), 'Undo restores original TIDAL URI');
    check(
      favPutUris.length === 1 && favPutUris[0] === TIDAL_LOCAL && favPutBodies.every((b) => b.verbatim === true),
      `Undo restores original TIDAL URI verbatim (${JSON.stringify(favPutBodies)})`,
    );

    // Back to Bookmarks, tap row 1 (track:2, no canonical URI) -> opens /song/lib-2 (not u-dHJhY2s6Mg),
    // keeps #ifav enabled & pressed, and unbookmarking clears both matched service URIs.
    await fx.go(page, '/favourites');
    await until(() => page.evaluate(() => document.querySelectorAll('#favother [data-ditem]').length === 4), 'Bookmarks rows after back');
    await page.click('#favother [data-ditem="1"]');
    await until(() => page.evaluate(() => location.pathname.startsWith('/song/')), 'open local lib-2 song page');
    const path1 = await page.evaluate(() => location.pathname);
    check(path1 === '/song/lib-2', `tapping track:2 local-alias row opens /song/lib-2 (got ${path1})`);
    await page.waitForSelector('#ifav');
    const fav1Disabled = await page.locator('#ifav').isDisabled();
    const fav1 = await page.locator('#ifav').getAttribute('aria-pressed');
    check(!fav1Disabled && fav1 === 'true', `non-canonical local song matched from service bookmark has enabled pressed #ifav (disabled=${fav1Disabled}, pressed=${fav1})`);
    favDelUris.length = 0;
    await page.locator('#ifav').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'false'), 'unbookmark non-canonical local song');
    check(
      favDelUris.includes(TIDAL_NOCANON) && favDelUris.includes(SPOTIFY_SVC_PAGE),
      `unbookmarking non-canonical local song deletes original service URIs (${JSON.stringify(favDelUris)})`,
    );
    await page.locator('#toast .toast-act').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'true'), 'Undo restores non-canonical service URIs');

    // Back to Bookmarks, tap ▶ on row 1 -> fetches /v1/item/song/lib-2 (not u-dHJhY2s6Mg) and queues track 2.
    await fx.go(page, '/favourites');
    await until(() => page.evaluate(() => document.querySelectorAll('#favother [data-ditem]').length === 4), 'Bookmarks rows for play');
    itemGets.length = 0;
    await page.click('#favother [data-ditem="1"] [data-dplay]');
    await until(() => itemGets.length > 0, 'playItemPage item fetch');
    check(itemGets.includes('/v1/item/song/lib-2'), `▶ on track:2 bookmark requests /v1/item/song/lib-2 (got ${JSON.stringify(itemGets)})`);

    // Tapping ▶ on row 3 (Spotify service page URL backed by library) requests /v1/item/song/lib-2 (not spotify-704).
    itemGets.length = 0;
    await page.click('#favother [data-ditem="3"] [data-dplay]');
    await until(() => itemGets.length > 0, 'playItemPage service-page library fallback fetch');
    check(
      itemGets.includes('/v1/item/song/lib-2') && !itemGets.includes('/v1/item/song/spotify-704'),
      `▶ on library-backed service-page bookmark requests /v1/item/song/lib-2 (got ${JSON.stringify(itemGets)})`,
    );

    // Tapping row 3 itself opens /song/lib-2 rather than treating Spotify as external web-only.
    await page.click('#favother [data-ditem="3"]');
    await until(() => page.evaluate(() => location.pathname === '/song/lib-2'), 'open local lib-2 from Spotify service-page bookmark');
    const path3 = await page.evaluate(() => location.pathname);
    check(path3 === '/song/lib-2', `tapping library-backed Spotify-page row opens /song/lib-2 (got ${path3})`);
    await fx.go(page, '/favourites');
    await until(() => page.evaluate(() => document.querySelectorAll('#favother [data-ditem]').length === 4), 'Bookmarks rows after row 3 back');

    // ⋯ menu on row 0 shows Play from library and Open album without a duplicate Play item.
    await page.click('#favother [data-ditem="0"] [data-dmore]');
    await until(() => page.evaluate(() => !!document.querySelector('.menu:not([hidden])')), '⋯ menu opens');
    const menuItems = await page.evaluate(() => [...document.querySelectorAll('.menu:not([hidden]) .pop-item')].map((el) => (el.textContent || '').trim()));
    check(
      menuItems.includes('Play from library') && menuItems.includes('Open album') && !menuItems.includes('Play'),
      `⋯ menu includes Play from library and Open album without duplicate Play (${JSON.stringify(menuItems)})`,
    );
    await page.keyboard.press('Escape');
    await until(() => page.evaluate(() => !document.querySelector('.menu:not([hidden])')), 'menu closes');

    // Tapping Connect TIDAL navigates to Sources › TIDAL.
    await page.click('#favother [data-ditem="2"] [data-view="sources"]');
    await until(() => page.evaluate(() => location.pathname.includes('/sources') || location.pathname.includes('/settings/services')), 'navigate to Sources TIDAL');
    const srcPath = await page.evaluate(() => location.pathname + location.search);
    check(srcPath.includes('tidal'), `Connect TIDAL opens TIDAL setup (${srcPath})`);
    // (waited for: an error in drawing it would otherwise show only when the answer comes before the next step)
    const signIn = await page.waitForSelector('#tidalsignin [data-sg="action"] button', { timeout: 12000 }).then((b) => b.innerText()).catch(() => '');
    check(signIn.trim() === 'Sign in with TIDAL', `TIDAL's page offers its sign-in ("${signIn.trim()}")`);

    // My songs (/downloads): ⋯ › Remove from Bookmarks (at 360px) and row heart (at 1280px)
    // use cached service aliases and Undo restores those exact service URIs (never track_id).
    await fx.go(page, '/downloads');
    await until(() => page.evaluate(() => document.querySelectorAll('.track[data-tid]').length >= 2), 'My songs rows');
    favDelUris.length = 0;
    favPutUris.length = 0;
    await page.click('.track[data-tid="2"] [data-act="more"]');
    await until(() => page.evaluate(() => !!document.querySelector('.menu:not([hidden])')), 'My songs track 2 ⋯ menu opens');
    await page.locator('.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
    await until(() => page.evaluate(() => document.querySelector('.track[data-tid="2"] [data-act="fav"]')?.getAttribute('aria-pressed') === 'false' && !!document.querySelector('#toast .toast-act')), 'My songs ⋯ unbookmarks non-canonical track 2');
    check(
      favDelUris.includes(TIDAL_NOCANON) && favDelUris.includes(SPOTIFY_SVC_PAGE) && !favDelUris.includes('track:2'),
      `My songs ⋯ deletes original service URIs for track 2 (${JSON.stringify(favDelUris)})`,
    );
    await page.locator('#toast .toast-act').click();
    await until(() => page.evaluate(() => document.querySelector('.track[data-tid="2"] [data-act="fav"]')?.getAttribute('aria-pressed') === 'true'), 'Undo restores My songs track 2 service URIs');
    check(
      favPutUris.includes(TIDAL_NOCANON) && favPutUris.includes(SPOTIFY_SVC_PAGE) && !favPutUris.includes('track:2'),
      `My songs ⋯ Undo restores original service URIs (${JSON.stringify(favPutUris)})`,
    );

    await page.setViewportSize({ width: 1280, height: 800 });
    await fx.go(page, '/downloads');
    await until(() => page.evaluate(() => document.querySelectorAll('.track[data-tid]').length >= 2), 'My songs desktop rows');
    const track1Heart = page.locator('.track[data-tid="1"] [data-act="fav"]');
    const track2Heart = page.locator('.track[data-tid="2"] [data-act="fav"]');
    check(
      (await track1Heart.getAttribute('aria-pressed')) === 'true' && (await track2Heart.getAttribute('aria-pressed')) === 'true',
      'My songs rows show pressed hearts for service-alias bookmarks',
    );
    favDelUris.length = 0;
    favPutUris.length = 0;
    favPutBodies.length = 0;
    await track1Heart.click();
    await until(async () => (await track1Heart.getAttribute('aria-pressed')) === 'false' && (await page.locator('#toast .toast-act').count()) > 0, 'My songs row heart unbookmarks track 1');
    check(
      favDelUris.length === 1 && favDelUris[0] === TIDAL_LOCAL,
      `My songs row heart deletes original TIDAL URI (${JSON.stringify(favDelUris)})`,
    );
    await page.locator('#toast .toast-act').click();
    await until(async () => (await track1Heart.getAttribute('aria-pressed')) === 'true', 'Undo restores My songs track 1 TIDAL URI');
    check(
      favPutUris.length === 1 && favPutUris[0] === TIDAL_LOCAL && favPutBodies.every((b) => b.verbatim === true),
      `My songs row heart Undo restores original TIDAL URI with verbatim: true (${JSON.stringify(favPutBodies)})`,
    );

    // Queue menu (removeFavRefsOf): mixed canonical MB + TIDAL bookmark on track 1 removes both
    // aliases (not track:1 alone) and Undo restores both verbatim.
    {
      const qFavUris = [fx.SONG, TIDAL_LOCAL, 'track:1'];
      let qCurUris = [...qFavUris];
      const qDelUris = [];
      const qPutUris = [];
      const qPutBodies = [];
      const q = await fx.create(browser, 360, {
        mobile: true,
        touch: true,
        tracks: [fx.track],
        fixtures: {
          '/info': { body: { name: 'This phone', version: '0', mode: 'phone', capabilities: PHONE_CAPS } },
          '/library/tracks/1': { status: 404, body: { error: 'no track 1' } },
          '/offline': {
            body: { tracks: [fx.track], albums: [], playlists: [], favourites: { track_ids: [] }, bytes: 1000 },
          },
          '/phone/storage': { body: { songs: 1, bytes: 1000 } },
        },
      });
      await q.context.addInitScript(([songUri, title]) => {
        window.pmDesktop = { platform: 'android', version: '0.2.4', hasLocalOutput: true, hasUsbDac: false };
        localStorage.setItem('pm.browserQueue', JSON.stringify([{
          id: 1,
          uri: songUri,
          track_id: 1,
          title,
          artist: 'Sefa, Dr. Peacock',
          album: 'Journey',
          duration_ms: 240000,
        }]));
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 1, pos: 0 }));
      }, [fx.SONG, fx.track.title]);
      await q.page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        if (u.pathname === '/v1/favourites' || u.pathname === '/v1/bookmarks') {
          if (req.method() === 'GET') {
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                tracks: [],
                albums: [],
                artists: [],
                posts: [],
                other: qCurUris.includes(fx.SONG) ? [fx.SONG] : (qCurUris.includes(TIDAL_LOCAL) ? [TIDAL_LOCAL] : []),
                uris: [...qCurUris],
                groups: qCurUris.length ? { 'track:1': qCurUris.filter((x) => x !== 'track:1') } : {},
              }),
            });
          }
          if (req.method() === 'DELETE') {
            const uri = u.searchParams.get('uri');
            const tid = u.searchParams.get('track_id');
            qDelUris.push(uri || (tid != null ? `track:${tid}` : ''));
            if (uri) qCurUris = qCurUris.filter((x) => x !== uri && x !== 'track:1');
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ bookmarked: false }) });
          }
          if (req.method() === 'PUT') {
            const body = JSON.parse(req.postData() || '{}');
            const rawUri = body.uri || '';
            const storedUri = rawUri === TIDAL_LOCAL && !body.verbatim ? fx.SONG : rawUri;
            qPutBodies.push(body);
            qPutUris.push(storedUri || (body.track_id != null ? `track:${body.track_id}` : ''));
            if (storedUri && !qCurUris.includes(storedUri)) qCurUris.push(storedUri);
            if (!qCurUris.includes('track:1')) qCurUris.push('track:1');
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: storedUri, bookmarked: true }) });
          }
        }
        return route.fallback();
      });
      await fx.go(q.page, '/queue');
      await until(() => q.page.evaluate(() => !!document.querySelector('[data-qmore="0"]')), 'queue row 0 menu button');
      await q.page.click('[data-qmore="0"]');
      await until(() => q.page.evaluate(() => !!document.querySelector('.menu:not([hidden])')), 'queue row 0 ⋯ menu opens');
      await q.page.locator('.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
      await until(() => q.page.evaluate(() => !!document.querySelector('#toast .toast-act')), 'queue menu removes mixed bookmarks');
      check(
        qDelUris.includes(fx.SONG) && qDelUris.includes(TIDAL_LOCAL) && !qDelUris.includes('track:1'),
        `queue menu Remove from Bookmarks deletes both MB and TIDAL aliases (${JSON.stringify(qDelUris)})`,
      );
      await q.page.locator('#toast .toast-act').click();
      await until(() => qPutUris.includes(fx.SONG) && qPutUris.includes(TIDAL_LOCAL), 'queue menu Undo restores mixed bookmarks');
      check(
        qPutUris.includes(fx.SONG) && qPutUris.includes(TIDAL_LOCAL) && qPutBodies.length === 2 && qPutBodies.every((b) => b.verbatim === true),
        `queue menu Undo restores both MB and TIDAL aliases verbatim (${JSON.stringify(qPutBodies)})`,
      );
      check(q.state.errors.length === 0, `no queue pageerrors (${JSON.stringify(q.state.errors)})`);
      check(q.state.unhandled.length === 0, `no queue unhandled endpoints (${JSON.stringify(q.state.unhandled)})`);
      await q.context.close();
    }

    // Now Playing (#npfav): partial multi-alias DELETE failure keeps #npfav pressed (fav = favNow())
    // both when refreshFavouritesQuiet() succeeds and when it fails.
    for (const refreshOk of [true, false]) {
      let npCurUris = [fx.SONG, TIDAL_LOCAL, 'track:1'];
      let failFavGet = false;
      const np = await fx.create(browser, 360, {
        mobile: true,
        touch: true,
        tracks: [fx.track],
        fixtures: {
          '/info': { body: { name: 'This phone', version: '0', mode: 'phone', capabilities: PHONE_CAPS } },
          '/tags': { body: { tags: [] } },
          '/discover/uri': { body: { tags: [], faces: {} } },
          '/library/history': { body: {} },
          '/library/tracks/1': { body: fx.track },
          '/offline': {
            body: { tracks: [fx.track], albums: [], playlists: [], favourites: { track_ids: [] }, bytes: 1000 },
          },
          '/phone/storage': { body: { songs: 1, bytes: 1000 } },
        },
      });
      await np.context.addInitScript(() => {
        window.pmDesktop = { platform: 'android', version: '0.2.4', hasLocalOutput: true, hasUsbDac: false };
      });
      await np.page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        if (req.method() === 'GET' && u.pathname === '/v1/library/tracks/1/file') {
          return route.fulfill({ status: 200, contentType: 'audio/flac', body: '' });
        }
        if (u.pathname === '/v1/favourites' || u.pathname === '/v1/bookmarks') {
          if (req.method() === 'GET') {
            if (failFavGet) {
              return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'refresh down' }) });
            }
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                tracks: [],
                albums: [],
                artists: [],
                posts: [],
                other: npCurUris.includes(fx.SONG) ? [fx.SONG] : (npCurUris.includes(TIDAL_LOCAL) ? [TIDAL_LOCAL] : []),
                uris: [...npCurUris],
                groups: npCurUris.length ? { 'track:1': npCurUris.filter((x) => x !== 'track:1') } : {},
              }),
            });
          }
          if (req.method() === 'DELETE') {
            const uri = u.searchParams.get('uri');
            if (uri === TIDAL_LOCAL) {
              return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'tidal delete failed' }) });
            }
            npCurUris = npCurUris.filter((x) => x !== uri);
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ bookmarked: false }) });
          }
        }
        return route.fallback();
      });
      await fx.go(np.page, '/song/lib-1');
      await np.page.waitForSelector('#iplay');
      await np.page.click('#iplay');
      await until(() => np.page.evaluate(() => (document.querySelector('#np')?.textContent || '').includes('Journey Through Time')), `np mini player shows track 1 (refreshOk=${refreshOk})`);
      await np.page.click('#np');
      await until(() => np.page.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npfav')), `npfav visible (refreshOk=${refreshOk})`);
      check((await np.page.locator('#npfav').getAttribute('aria-pressed')) === 'true', `npfav initially pressed (refreshOk=${refreshOk})`);
      if (!refreshOk) failFavGet = true;
      await np.page.click('#npfav');
      await until(() => np.page.evaluate(() => !!document.querySelector('#toast .toast-act')), `partial removal toast shown (refreshOk=${refreshOk})`);
      const pressedAfter = await np.page.locator('#npfav').getAttribute('aria-pressed');
      check(pressedAfter === 'true', `#npfav stays pressed after partial alias delete failure (refreshOk=${refreshOk}, got ${pressedAfter})`);
      check(np.state.errors.length === 0, `no np pageerrors (refreshOk=${refreshOk}, ${JSON.stringify(np.state.errors)})`);
      check(np.state.unhandled.length === 0, `no np unhandled endpoints (refreshOk=${refreshOk}, ${JSON.stringify(np.state.unhandled)})`);
      await np.context.close();
    }

    // Node-mode single canonical MB bookmark on #npfav: removing when refresh fails still clears
    // the heart (fav = refs ? favNow() : want).
    {
      let failFavGet = false;
      const nodeDel = [];
      const nodeTrack = { ...fx.track, canonical: { kind: 'recording', mbid: MB_LOCAL_ID } };
      const nnp = await fx.create(browser, 1280, {
        tracks: [nodeTrack],
        fixtures: {
          '/library/tracks/1': { body: nodeTrack },
          '/library/tracks/1/file': { body: '' },
          '/library/albums/formats': { body: [] },
          '/library/stats': { body: {} },
          '/usage/me': { body: {} },
          '/health': { body: [] },
          '/pubky/files/jobs': { body: [] },
          '/me/presence': { body: {} },
          '/tags': { body: { tags: [] } },
          '/discover/uri': { body: { tags: [], faces: {} } },
          '/library/history': { body: {} },
        },
      });
      await nnp.context.addInitScript((saved) => {
        localStorage.setItem('pm.zone', 'browser');
        localStorage.setItem('pm.browserQueue', saved);
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 1, pos: 12 }));
      }, JSON.stringify([{ id: 1, uri: 'track:1', track_id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 }]));
      await nnp.page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        if (u.pathname === '/v1/favourites' || u.pathname === '/v1/bookmarks') {
          if (req.method() === 'GET') {
            if (failFavGet) {
              return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'refresh down' }) });
            }
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ tracks: [nodeTrack], albums: [], artists: [], posts: [], other: [], uris: [fx.SONG] }),
            });
          }
          if (req.method() === 'DELETE') {
            nodeDel.push(u.searchParams.get('track_id'));
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, bookmarked: false }) });
          }
        }
        return route.fallback();
      });
      await fx.go(nnp.page, '/playlists');
      await nnp.page.waitForSelector('#npart');
      await nnp.page.click('#npart');
      await until(() => nnp.page.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npfav')), 'node npfav visible');
      await until(() => nnp.page.evaluate(() => document.querySelector('#npfav')?.getAttribute('aria-pressed') === 'true'), 'node npfav pressed');
      failFavGet = true;
      await nnp.page.click('#npfav');
      await until(() => nodeDel.length === 1 && nnp.page.evaluate(() => document.querySelector('#npfav')?.getAttribute('aria-pressed') === 'false'), 'node npfav turns off despite failed refresh');
      check(nodeDel[0] === '1', `node single-bookmark delete sends track_id=1 (${JSON.stringify(nodeDel)})`);
      check(nnp.state.errors.length === 0, `no node np pageerrors (${JSON.stringify(nnp.state.errors)})`);
      check(nnp.state.unhandled.length === 0, `no node np unhandled endpoints (${JSON.stringify(nnp.state.unhandled)})`);
      await nnp.context.close();
    }

    check(state.errors.length === 0, `no pageerrors (${JSON.stringify(state.errors)})`);
    check(state.unhandled.length === 0, `no unhandled API endpoints (${JSON.stringify(state.unhandled)})`);
    await context.close();
  } finally {
    await browser.close();
  }
  console.log(`\n${failed === 0 ? 'PASSED' : `FAILED (${failed})`}`);
  process.exit(failed ? 1 : 0);
})();
