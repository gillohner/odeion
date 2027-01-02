// Phone mode (412 px) with OpenSubsonic, Jellyfin, and Plex personal servers:
// - Settings › Music services shows all three in phone mode (with local-only plain http:// hint).
// - Remote http:// URLs are rejected in plain words; local servers connect (and Plex PIN works).
// - Scoped & unified search returns albums/tracks, clicking an album opens `/source-item`,
//   images carry `?token=...`, playback hits `/v1/sources/<svc>/stream/...`, Downloads to this phone
//   sends `POST /v1/sources/<svc>/downloads`, and OpenSubsonic playlist import saves a Collection.
//   NODE_PATH=/tmp/pw/node_modules node tools/ui-phone-server-sources.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-server-sources-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (ok) passed++; else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(40);
  }
};

const CAPABILITIES = ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'home', 'service-downloads', 'songs', 'lyrics', 'offline', 'play'];

const PHONE_INFO = {
  id: null,
  name: 'This phone',
  version: '0.2.4',
  api: 'v1',
  mode: 'phone',
  offline: false,
  capabilities: CAPABILITIES,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 },
  zones: 0,
  outputs: 0,
  scanning: false,
};

const PHONE_ME = {
  id: 'owner',
  pubky: 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy',
  name: 'Phone User',
  role: 'owner',
  zones: [],
  can: CAPABILITIES,
};

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC',
  'base64',
);

(async () => {
  const browser = await chromium.launch();
  try {
    let subServer = { connected: false, url: null, user: null, name: null, version: null };
    let jfServer = { connected: false, url: null, user: null, server_name: null, version: null };
    let plexServer = { connected: false, url: null, server_name: null, version: null, user: null };
    const off = new Set();
    const downloadsStarted = [];
    const importedPlaylists = [];
    const pageErrors = [];

    const buildSources = () => [
      { id: 'tidal', name: 'TIDAL', description: 'Your TIDAL plan', status: 'needs sign-in', enabled: !off.has('tidal'), features: ['search', 'play', 'artists'], healthy: false },
      { id: 'qobuz', name: 'Qobuz', description: 'Your Qobuz plan', status: 'needs sign-in', enabled: !off.has('qobuz'), features: ['search', 'play', 'artists'], healthy: false },
      { id: 'subsonic', name: subServer.connected ? 'Navidrome' : 'Your server', description: subServer.connected ? `Your Subsonic server at ${subServer.url}` : 'Navidrome, Airsonic, Gonic, Ampache or any OpenSubsonic server', status: subServer.connected ? 'ready' : 'needs_config', enabled: !off.has('subsonic'), features: ['search', 'play', 'playlists', 'downloads'], downloadable: true, healthy: subServer.connected && !off.has('subsonic') },
      { id: 'jellyfin', name: 'Jellyfin', description: jfServer.connected ? `Your Jellyfin at ${jfServer.url}` : 'Your Jellyfin or Emby server’s music', status: jfServer.connected ? 'ready' : 'needs_config', enabled: !off.has('jellyfin'), features: ['search', 'play', 'playlists', 'downloads'], downloadable: true, healthy: jfServer.connected && !off.has('jellyfin') },
      { id: 'plex', name: 'Plex', description: plexServer.connected ? `Your Plex at ${plexServer.url}` : 'Your Plex Media Server’s music', status: plexServer.connected ? 'ready' : 'needs_config', stage: 'beta', enabled: !off.has('plex'), features: ['search', 'play', 'downloads'], downloadable: true, healthy: plexServer.connected && !off.has('plex') },
    ];

    const fixtures = {
      '/info': { body: PHONE_INFO },
      '/me': { body: PHONE_ME },
      '/play-order': () => ({
        body: {
          order: ['tidal', 'qobuz', 'subsonic', 'jellyfin', 'plex'],
          services: buildSources().map((s) => ({ id: s.id, name: s.name, connected: s.healthy })),
        },
      }),
      '/playlists': { body: [] },
      '/offline': { body: { tracks: [], bytes: 0 } },
      '/home': { body: { sections: [] } },
      '/sources/downloads': { body: [] },
    };

    const { page, context } = await fx.create(browser, 412, { touch: true, mobile: true, fixtures });
    page.on('pageerror', (e) => { console.error('PAGEERROR:', e.message); pageErrors.push(e.message); });
    await context.addInitScript(() => { localStorage.setItem('pm.theme', 'dark'); localStorage.setItem('pm.zone', 'browser'); });

    await context.route(/\/v1\/sources$/, async (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(buildSources()) }));
    await context.route(/\/v1\/sources\/([^/]+)\/enabled$/, async (route) => {
      const m = route.request().url().match(/\/v1\/sources\/([^/]+)\/enabled$/);
      const id = decodeURIComponent(m[1]);
      const body = JSON.parse(route.request().postData() || '{}');
      if (body.enabled) off.delete(id); else off.add(id);
      const row = buildSources().find((s) => s.id === id);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(row) });
    });

    await context.route(/\/v1\/sources\/subsonic\/server$/, async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(subServer) });
      if (route.request().method() === 'DELETE') {
        subServer = { connected: false, url: null, user: null, name: null, version: null };
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(subServer) });
      }
      const b = JSON.parse(route.request().postData() || '{}');
      if (/^http:\/\/music\.example\.com/i.test(b.url || '')) {
        return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Use https:// for remote servers so your address and sign-in stay encrypted; plain http:// is only allowed for local addresses (localhost, .local, or a private network address).' }) });
      }
      subServer = { connected: true, url: b.url, user: b.user, name: 'Navidrome', version: '0.52.5' };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(subServer) });
    });
    await context.route(/\/v1\/sources\/subsonic\/playlists$/, async (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: 'pl-1', name: 'NAS Favorites', songs: 2 }, { id: 'pl-trunc', name: 'Large Vault List', songs: 1001 }]) }));
    await context.route(/\/v1\/sources\/subsonic\/playlists\/pl-1\/import$/, async (route) => {
      importedPlaylists.push('pl-1');
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ imported: 2, skipped: 0, playlist: { summary: { id: 'c-1', name: 'NAS Favorites' } } }) });
    });
    await context.route(/\/v1\/sources\/subsonic\/playlists\/pl-trunc\/import$/, async (route) => {
      importedPlaylists.push('pl-trunc');
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ imported: 1000, skipped: 0, omitted: 1, truncated: true, playlist: { summary: { id: 'c-3', name: 'Large Vault List' } } }) });
    });

    await context.route(/\/v1\/sources\/jellyfin\/server$/, async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(jfServer) });
      if (route.request().method() === 'DELETE') {
        jfServer = { connected: false, url: null, user: null, server_name: null, version: null };
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(jfServer) });
      }
      const b = JSON.parse(route.request().postData() || '{}');
      jfServer = { connected: true, url: b.url, user: b.user, server_name: 'Living Room Jellyfin', version: '10.9.6' };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(jfServer) });
    });
    await context.route(/\/v1\/sources\/jellyfin\/playlists$/, async (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: 'jfpl-1', name: 'JF Night', songs: 1 }]) }));
    await context.route(/\/v1\/sources\/jellyfin\/playlists\/jfpl-1\/import$/, async (route) => {
      importedPlaylists.push('jfpl-1');
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ imported: 1, skipped: 0, playlist: { summary: { id: 'c-2', name: 'JF Night' } } }) });
    });
    let pinPolls = 0;
    await context.route(/\/v1\/sources\/plex\/pin$/, async (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: 777, code: 'WXYZ', auth_url: 'https://app.plex.tv/auth#?code=WXYZ' }) }));
    await context.route(/\/v1\/sources\/plex\/pin\/777$/, async (route) => {
      pinPolls++;
      if (pinPolls < 2) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'waiting', server: { connected: false } }) });
      plexServer = { connected: true, url: 'http://192.168.1.30:32400', server_name: 'Studio Plex', version: '1.40.2', user: 'plexuser' };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'connected', server: plexServer }) });
    });

    await context.route(/\/v1\/sources\/plex\/server$/, async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(plexServer) });
      if (route.request().method() === 'DELETE') {
        plexServer = { connected: false, url: null, server_name: null, version: null, user: null };
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(plexServer) });
      }
      const b = JSON.parse(route.request().postData() || '{}');
      plexServer = { connected: true, url: b.url, server_name: 'Studio Plex', version: '1.40.2', user: null };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(plexServer) });
    });

    await context.route(/\/v1\/sources\/plex\/cover\/500\/12/, async (route) => {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    });

    await context.route(/\/v1\/sources\/plex\/items\/album(?::|%3A)500$/i, async (route) => {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'plex',
          id: 'album:500',
          title: 'Plex Record',
          creator: 'Plex Band',
          year: 2022,
          image: '/v1/sources/plex/cover/500/12',
          url: '',
          tracks: [{ title: 'Plex Tune', track_no: 1, duration_ms: 5000, format: 'FLAC 1000 kbps (Plex)', url: 'plex:track:501', artist: 'Plex Band' }],
        }),
      });
    });

    await context.route(/\/v1\/sources\/plex\/items\/album(?::|%3A)503$/i, async (route) => {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'plex',
          id: 'album:503',
          title: 'Plex Anthology',
          creator: 'Plex Band',
          year: 2023,
          url: '',
          truncated: true,
          total_tracks: 501,
          tracks: [{ title: 'Disc Track 1', track_no: 1, duration_ms: 5000, format: 'FLAC 1000 kbps (Plex)', url: 'plex:track:501', artist: 'Plex Band' }],
        }),
      });
    });

    await context.route(/\/v1\/sources\/plex\/items\/track(?::|%3A)501$/i, async (route) => {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'plex',
          id: 'track:501',
          title: 'Plex Tune',
          creator: 'Plex Band',
          year: 2022,
          image: '/v1/sources/plex/cover/500/12',
          url: '',
          tracks: [{ title: 'Plex Tune', track_no: 1, duration_ms: 5000, format: 'FLAC 1000 kbps (Plex)', url: 'plex:track:501', artist: 'Plex Band' }],
        }),
      });
    });

    await context.route(/\/v1\/sources\/([^/]+)\/downloads$/, async (route) => {
      const m = route.request().url().match(/\/v1\/sources\/([^/]+)\/downloads$/);
      const body = JSON.parse(route.request().postData() || '{}');
      downloadsStarted.push({ svc: decodeURIComponent(m[1]), id: body.id });
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'dl1', source: decodeURIComponent(m[1]), item: body.id, title: 'Plex Record', total: 1, done: 0, failed: 0, state: 'queued' }),
      });
    });

    await context.route(/\/v1\/search(\?|$)/, async (route) => {
      if (!plexServer.connected || off.has('plex')) {
        return route.fulfill({ contentType: 'application/x-ndjson', body: '' });
      }
      return route.fulfill({
        contentType: 'application/x-ndjson',
        body: JSON.stringify({
          source: 'plex',
          status: 'ok',
          ms: 15,
          hits: [
            {
              id: 'u-',
              source_item: 'album:500',
              kind: 'album',
              title: 'Plex Record',
              subtitle: 'Plex Band',
              image: '/v1/sources/plex/cover/500/12',
              page: '',
              year: 2022,
              keys: [],
            },
            {
              id: 'u-',
              source_item: 'album:503',
              kind: 'album',
              title: 'Plex Anthology',
              subtitle: 'Plex Band',
              image: null,
              page: '',
              year: 2023,
              keys: [],
            },
            {
              id: 'u-',
              source_item: 'album:502',
              kind: 'album',
              title: 'Plex Other',
              subtitle: 'Plex Band',
              image: null,
              page: '',
              year: 2021,
              keys: [],
            },
            {
              id: 'u-',
              source_item: 'track:501',
              kind: 'song',
              title: 'Plex Tune',
              subtitle: 'Plex Band',
              uri: 'plex:track:501',
              image: '/v1/sources/plex/cover/500/12',
              page: '',
              duration_ms: 5000,
              keys: [],
            },
          ],
        }) + '\n',
      });
    });

    // 1. Settings › Music services lists OpenSubsonic, Jellyfin, and Plex in phone mode.
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-plex', { timeout: 10000 });
    await page.click('#src-subsonic > summary');
    await page.waitForSelector('#subform', { timeout: 6000 });
    const subHint = await page.textContent('#subform');
    check(/plain http:\/\/ is allowed only for local addresses/i.test(subHint), 'Subsonic form warns in plain words about local-only http://');

    // Remote plain http:// shows plain warning toast.
    await page.fill('#subform [name="url"]', 'http://music.example.com:4533');
    await page.fill('#subform [name="user"]', 'alice');
    await page.fill('#subform [name="password"]', 'pw');
    await page.click('#subconnect');
    await until(() => page.evaluate(() => /local addresses/i.test(document.querySelector('.toast')?.textContent || '')));
    check(await page.evaluate(() => /local addresses/i.test(document.querySelector('.toast')?.textContent || '')), 'remote plain http:// shows plain error notice');

    // Local http:// connects and renders playlists import.
    await page.fill('#subform [name="url"]', 'http://192.168.1.20:4533');
    await page.click('#subconnect');
    await page.waitForSelector('[data-subpl="pl-1"]', { timeout: 6000 });
    check(await page.isVisible('[data-subpl="pl-1"]'), 'connected Subsonic server lists playlists to import in phone mode');
    await page.click('[data-subpl="pl-1"]');
    await until(() => importedPlaylists.includes('pl-1'));
    check(importedPlaylists.includes('pl-1'), 'clicking Import imports Subsonic playlist into phone Collections');
    await page.click('#subforget');
    await page.waitForSelector('#subform', { timeout: 6000 });
    check(await page.isVisible('#subform'), 'Forget this server signs out Subsonic back to form');

    // Open Jellyfin, sign in, import playlist, and sign out.
    await page.click('#src-jellyfin > summary');
    await page.waitForSelector('#jfform', { timeout: 6000 });
    await page.fill('#jfform [name="url"]', 'http://192.168.1.21:8096');
    await page.fill('#jfform [name="user"]', 'bob');
    await page.fill('#jfform [name="password"]', 'pw');
    await page.click('#jfin');
    await page.waitForSelector('[data-jfpl="jfpl-1"]', { timeout: 6000 });
    await page.click('[data-jfpl="jfpl-1"]');
    await until(() => importedPlaylists.includes('jfpl-1'));
    check(importedPlaylists.includes('jfpl-1'), 'Jellyfin sign-in and playlist import work in phone mode');
    await page.click('#jfout');
    await page.waitForSelector('#jfform', { timeout: 6000 });
    check(await page.isVisible('#jfform'), 'Jellyfin Sign out returns to sign-in form');

    // Open Plex section, test PIN fallback link + Cancel + poll + disconnect, then direct connect.
    await page.click('#src-plex > summary');
    await page.waitForSelector('#plexform', { timeout: 6000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr3-settings-servers-412.png') });
    const setOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(setOverflow <= 0 && await page.isVisible('#plexpin'), `Settings Plex panel fits 412 px and offers Sign in with Plex (overflow=${setOverflow})`);
    await page.click('#plexpin');
    await page.waitForSelector('#plexpinopen', { timeout: 6000 });
    const pinHref = await page.getAttribute('#plexpinopen', 'href');
    check(/app\.plex\.tv\/auth/.test(pinHref || ''), 'Plex PIN renders clickable Open Plex fallback link');
    await page.click('#plexpinstop');
    const pinRestored = await page.evaluate(() => document.activeElement?.id === 'plexpin' && document.getElementById('plexpinstatus')?.innerHTML === '');
    check(pinRestored, 'Plex PIN Cancel clears status and restores focus to Sign in with Plex');
    await page.click('#plexpin');
    await page.waitForSelector('#plexout', { timeout: 8000 });
    check(await page.isVisible('#plexout'), 'Plex PIN polling transitions to connected card');
    await page.click('#plexout');
    await page.waitForSelector('#plexform', { timeout: 6000 });
    check(await page.isVisible('#plexform'), 'Forget this server disconnects Plex');

    await page.fill('#plexform [name="url"]', 'http://192.168.1.30:32400');
    await page.fill('#plexform [name="token"]', 'plex-tok-fixture');
    await page.click('#plexconnect');
    await page.waitForSelector('#plexout', { timeout: 6000 });
    check(await page.isVisible('#plexout'), 'Plex direct connection transitions cleanly to connected card');

    // The app draws Settings again after each switch: a press that falls into that redraw is lost, Plex
    // stays off, and the search below finds nothing. So wait for the newly drawn switch, and press it in one step.
    await page.evaluate(() => { document.querySelector('[data-src-on="plex"]').dataset.before = '1'; });
    await page.click('[data-src-on="plex"]');
    await until(() => off.has('plex'));
    check(off.has('plex'), 'Source toggle turns Plex off');
    await page.waitForSelector('[data-src-on="plex"]:not([data-before]):not(:checked)', { timeout: 6000 });
    await page.evaluate(() => document.querySelector('[data-src-on="plex"]').click());
    await until(() => !off.has('plex'));
    check(!off.has('plex'), 'Source toggle turns Plex on again');

    // 2. Search returns Plex album & track (`id: 'u-'`, `source_item`): check bookmark notice, Go to song page, and album view.
    await fx.go(page, '/search');
    await page.fill('#search', 'plex');
    await page.press('#search', 'Enter');
    await until(() => page.evaluate(() => /Plex Record/.test(document.querySelector('#searchlist, main')?.textContent || '')));

    // Row bookmark buttons are hidden in touch phone CSS; dispatch click directly on the control to verify
    // untagged Plex search songs warn cleanly without sending {"uri": ""}.
    const sfavCount = await page.locator('[data-skind="song"] [data-sfav]').count();
    let emptyBookmarkReq = false;
    await context.route(/\/v1\/bookmarks$/, async (route) => { emptyBookmarkReq = true; return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'bad uri' }) }); });
    await page.locator('[data-skind="song"] [data-sfav]').first().dispatchEvent('click');
    const bmToast = await until(() => page.evaluate(() => /no address to save/i.test(document.querySelector('.toast')?.textContent || '')), 3000);
    check(sfavCount > 0 && !!bmToast && !emptyBookmarkReq, 'Bookmarking untagged Plex song warns without sending empty uri');

    await page.locator('[data-skind="song"] [data-smore]').first().click();
    await page.waitForSelector('.menu [role="menuitem"]', { timeout: 5000 });
    await page.locator('.menu [role="menuitem"]').filter({ hasText: 'Go to song page' }).first().click();
    await page.waitForSelector('#aplay', { timeout: 6000 });
    check(await page.evaluate(() => !location.pathname.includes('/song/u-')), 'Search Go to song page on untagged Plex song opens source-item, not /song/u-');

    await page.goBack();
    await page.waitForSelector('[data-skind="album"] [data-tile]', { timeout: 6000 });
    await page.locator('[data-skind="album"] [data-tile]').filter({ hasText: 'Plex Record' }).first().click();
    await page.waitForSelector('#aplay', { timeout: 8000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr3-plex-album-412.png') });
    const albOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const imgSrcAttr = await page.getAttribute('.artist-hero .portrait img', 'src');
    check(albOverflow <= 0 && /\/v1\/sources\/plex\/cover\/500\/12\?token=/.test(imgSrcAttr || ''), `Plex album page fits 412 px and cover URL keeps ?token= (${imgSrcAttr}, overflow=${albOverflow})`);

    await page.click('[data-amore1="0"]');
    await page.waitForSelector('.menu [role="menuitem"]', { timeout: 5000 });
    const hasAddCol = await page.locator('.menu [role="menuitem"]').filter({ hasText: /Add to collection/ }).count();
    check(hasAddCol === 0, 'Plex source-item track menu omits Add to collection… when track has no canonical URI');
    await page.keyboard.press('Escape');

    await page.click('#aplay');
    const audioSrc = await until(() => page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || ''), 4000);
    check(/^\/v1\/sources\/plex\/stream\/501\?.*pmp=/.test(audioSrc || ''), `Plex playback routes through local /v1/sources/plex/stream/501 (${audioSrc})`);

    await page.click('#amenu');
    await page.waitForSelector('.menu [role="menuitem"]', { timeout: 5000 });
    await page.locator('.menu [role="menuitem"]').filter({ hasText: /Download to this phone/ }).first().click();
    await until(() => downloadsStarted.some((d) => d.svc === 'plex' && d.id === 'album:500'));
    check(downloadsStarted.some((d) => d.svc === 'plex' && d.id === 'album:500'), 'Plex album menu triggers POST /sources/plex/downloads');
    // Wait for the menu's popTransient() history.go(-1) to finish before calling page.goto().
    await until(() => page.evaluate(() => !(history.state && history.state.transient) && !document.querySelector('#amenu[aria-busy="true"]')), 5000);
    await sleep(50);

    // 3. Untrusted plain http:// server state after roaming shows warning + one-tap "Yes, trust this network" button.
    let subTrusted = false;
    await context.route(/\/v1\/sources$/, async (route) => {
      const list = buildSources().map((s) => (s.id === 'subsonic'
        ? {
            ...s,
            name: 'Navidrome',
            description: 'Your Subsonic server at http://192.168.1.20:4533',
            status: subTrusted ? 'ready' : 'network_untrusted',
            network_untrusted: !subTrusted,
            healthy: subTrusted && !off.has('subsonic'),
          }
        : s));
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(list) });
    });
    await context.route(/\/v1\/sources\/subsonic\/server$/, async (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ connected: true, url: 'http://192.168.1.20:4533', user: 'alice', name: 'Navidrome', version: '0.52.5', network_untrusted: !subTrusted }),
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    let trustPosts = 0;
    await context.route(/\/v1\/sources\/subsonic\/trust-network$/, async (route) => {
      trustPosts++;
      subTrusted = true;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ trusted: true, persistent: true }) });
    });

    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-subsonic', { timeout: 6000 });
    await page.click('#src-subsonic > summary');
    await page.waitForSelector('#subtrustnet', { timeout: 6000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr3-untrusted-net-412.png') });
    const untrustedOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check((await page.isVisible('#subtrustnet')) && untrustedOverflow <= 0, `Untrusted plain http:// server shows Yes, trust this network button (overflow=${untrustedOverflow})`);
    await page.click('#subtrustnet');
    await until(() => trustPosts === 1 && subTrusted);
    await page.waitForSelector('[data-subpl="pl-1"]', { timeout: 6000 });
    check(trustPosts === 1 && await page.isVisible('[data-subpl="pl-1"]'), 'Tapping Yes, trust this network sends POST /sources/subsonic/trust-network and resumes playlists');

    // 4. Truncated playlist import (1,001 items) warns explicitly instead of claiming clean success.
    await page.click('[data-subpl="pl-trunc"]');
    await until(() => importedPlaylists.includes('pl-trunc'));
    await page.waitForSelector('#plimportwarn', { timeout: 6000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr3-import-trunc-412.png') });
    const truncToast = await page.evaluate(() => ({
      cls: document.querySelector('.toast')?.className || '',
      text: document.querySelector('.toast')?.textContent || '',
    }));
    const truncInline = await page.evaluate(() => document.querySelector('#plimportwarn')?.textContent || '');
    check(/\bwarn\b/.test(truncToast.cls) && /1\s+song\b|not imported|omitted/i.test(truncToast.text) && /1,000|omitted|not imported/i.test(truncInline),
      `Truncated 1,001-entry import surfaces warn toast and notice (${JSON.stringify(truncToast)}, inline=${JSON.stringify(truncInline)})`);

    // 5. Truncated 501-track album shows explicit warning banner on album page.
    await fx.go(page, '/search');
    await page.fill('#search', 'plex');
    await page.press('#search', 'Enter');
    await page.waitForSelector('[data-skind="album"] [data-tile]', { timeout: 6000 });
    await page.locator('[data-skind="album"] [data-tile]').filter({ hasText: 'Plex Anthology' }).first().click();
    await page.waitForSelector('#aplay', { timeout: 6000 });
    await page.waitForSelector('#srctruncwarn', { timeout: 6000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr3-album-trunc-412.png') });
    const albWarn = await page.evaluate(() => document.querySelector('#srctruncwarn')?.textContent || '');
    check(/501/.test(albWarn) && /omitted|first/i.test(albWarn), `Truncated 501-track album warns explicitly (${JSON.stringify(albWarn)})`);

    check(pageErrors.length === 0, `no page errors (${JSON.stringify(pageErrors)})`);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
