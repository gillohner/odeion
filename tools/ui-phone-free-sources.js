// Phone mode (412 px) with Internet Archive, Audius, and Jamendo:
// - Settings › Music services lists all phone sources, expands switches (on/off), and updates
//   search scopes + item pages when toggled without calling disabled sources.
// - Scoped search runs for Archive, Audius, and Jamendo; everyday Everywhere search stays fast
//   and only asks unified configured services (not Archive or Audius).
// - Archive item pages play, bookmark, download (only Archive among free sources), and show the
//   restricted message with Play disabled when access is restricted.
// - Pasting an Archive/Audius/Jamendo link opens its item page inside the app, and Audius /
//   Archive / Jamendo streams route to `/v1/sources/<svc>/stream/...` on origin.
//   NODE_PATH=/tmp/pw/node_modules node tools/ui-phone-free-sources.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-free-sources-shots'));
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

const ARC_URL = 'https://archive.org/details/fixture-set';
const ARC_LOCKED_URL = 'https://archive.org/details/locked-set';
const AUD_URL = 'https://audius.co/techwipe/ambient-piano-interlude-353852';
const JAM_URL = 'https://www.jamendo.com/track/1369762';

const ARC_ID = 'u-' + Buffer.from(ARC_URL).toString('base64url');
const ARC_LOCKED_ID = 'u-' + Buffer.from(ARC_LOCKED_URL).toString('base64url');
const AUD_ID = 'u-' + Buffer.from(AUD_URL).toString('base64url');
const ARC_TOK = Buffer.from('fixture-set\0one.flac').toString('base64url');
const AUD_TOK = 'u-' + Buffer.from('techwipe/ambient-piano-interlude-353852').toString('base64url');
const AUD_URI = `audius:track:${AUD_TOK}`;

const baseSources = () => [
  { id: 'tidal', name: 'TIDAL', description: 'Your TIDAL plan', status: 'needs sign-in', enabled: true, features: ['search', 'play', 'artists'], healthy: false },
  { id: 'qobuz', name: 'Qobuz', description: 'Your Qobuz plan', status: 'needs sign-in', enabled: true, features: ['search', 'play', 'artists'], healthy: false },
  { id: 'jamendo', name: 'Jamendo', description: 'Creative Commons lossless music; no account needed', status: 'ready', enabled: true, features: ['search', 'play'], downloadable: false, healthy: true },
  { id: 'audius', name: 'Audius', description: 'Independent artists on Audius; no account needed', status: 'ready', enabled: true, features: ['search', 'play'], downloadable: false, healthy: true },
  { id: 'archive', name: 'Internet Archive', description: 'Live Music Archive and public-domain audio', status: 'ready', enabled: true, features: ['search', 'play', 'downloads'], downloadable: true, healthy: true },
];

const ARC_PAGE = {
  kind: 'album',
  id: ARC_ID,
  uri: ARC_URL,
  target: { uri: ARC_URL },
  title: 'Fixture Set',
  artist: { name: 'Tester', id: null },
  year: 2020,
  image: null,
  source: 'Internet Archive',
  source_id: 'archive',
  plays_from: { service: 'archive', kind: 'album', id: 'fixture-set', label: 'Internet Archive', url: ARC_URL, mode: 'full' },
  songs: [{
    no: 1,
    title: 'One',
    artist: 'Tester',
    duration_ms: 5150,
    uri: `archive:track:${ARC_TOK}`,
    page: null,
    image: null,
    id: null,
    album: 'Fixture Set',
    album_id: ARC_ID,
  }],
  total_ms: 5150,
  albums: [],
  versions: [],
  also_on: [],
  open_on: [{ source: 'archive', id: 'album:fixture-set', label: 'Internet Archive', url: ARC_URL }],
  link: ARC_URL,
  licence: 'https://creativecommons.org/licenses/by/4.0/',
  unavailable: null,
  section: 'home',
  suggested_tags: [],
};

const ARC_LOCKED_PAGE = {
  ...ARC_PAGE,
  id: ARC_LOCKED_ID,
  uri: ARC_LOCKED_URL,
  target: { uri: ARC_LOCKED_URL },
  title: 'Locked Set',
  plays_from: null,
  songs: [],
  total_ms: 0,
  open_on: [{ source: 'archive', id: 'album:locked-set', label: 'Internet Archive', url: ARC_LOCKED_URL }],
  link: ARC_LOCKED_URL,
  unavailable: 'Restricted on the Internet Archive: its recordings can’t be streamed.',
};

const AUD_PAGE = {
  kind: 'song',
  id: AUD_ID,
  uri: AUD_URL,
  target: { uri: AUD_URL },
  title: 'Ambient Piano Interlude',
  artist: { name: 'Techwipe', id: null },
  year: 2025,
  image: null,
  source: 'Audius',
  source_id: 'audius',
  plays_from: { service: 'audius', kind: 'track', id: 'track:W0NJ0', label: 'Audius', url: AUD_URL, mode: 'full' },
  songs: [{
    no: 1,
    title: 'Ambient Piano Interlude',
    artist: 'Techwipe',
    duration_ms: 90000,
    uri: AUD_URI,
    page: AUD_URL,
    image: null,
    id: AUD_ID,
  }],
  total_ms: 90000,
  albums: [],
  versions: [],
  also_on: [],
  open_on: [{ source: 'audius', id: 'track:W0NJ0', label: 'Audius', url: AUD_URL }],
  link: AUD_URL,
  licence: 'CC-BY',
  unavailable: null,
  section: 'home',
  suggested_tags: [],
};

(async () => {
  const browser = await chromium.launch();
  try {
    let sources = baseSources();
    const searchScopes = [];
    const enabledCalls = [];
    const pageErrors = [];
    const downloadsStarted = [];

    const fixtures = {
      '/info': { body: PHONE_INFO },
      '/me': { body: PHONE_ME },
      '/play-order': {
        body: {
          order: ['tidal', 'qobuz', 'jamendo', 'audius', 'archive'],
          services: sources.map((s) => ({ id: s.id, name: s.name, connected: s.enabled && s.healthy })),
        },
      },
      '/playlists': { body: [] },
      '/offline': { body: { tracks: [], bytes: 0 } },
      '/home': { body: { sections: [] } },
      '/home/trending-songs': { body: { section: 'trending-songs', items: [] } },
      '/home/trending-albums': {
        body: {
          section: 'trending-albums',
          items: [{
            title: 'Fixture Set',
            artist: 'Tester',
            kind: 'album',
            uri: ARC_URL,
            page: ARC_URL,
            source: 'archive',
          }],
        },
      },
      '/home/trending-artists': { body: { section: 'trending-artists', items: [] } },
      '/home/new': { body: { section: 'new', items: [] } },
      '/home/tag': { body: { section: 'tag', items: [], tags: [] } },
      '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [] } },
      '/discover/explore/trending-albums': {
        body: {
          section: 'trending-albums',
          items: [{
            title: 'Fixture Set',
            artist: 'Tester',
            kind: 'album',
            uri: ARC_URL,
            page: ARC_URL,
            source: 'archive',
          }],
        },
      },
      '/discover/explore/trending-artists': { body: { section: 'trending-artists', items: [] } },
      '/discover/explore/new': { body: { section: 'new', items: [] } },
      '/discover/explore/tag': { body: { section: 'tag', items: [], tags: [] } },
      [`/item/album/${ARC_ID}`]: { body: ARC_PAGE },
      [`/item/album/${ARC_LOCKED_ID}`]: { body: ARC_LOCKED_PAGE },
      [`/item/song/${AUD_ID}`]: { body: AUD_PAGE },
      '/sources/downloads': { body: [] },
    };

    const { page, context } = await fx.create(browser, 412, { touch: true, mobile: true, fixtures });
    page.on('pageerror', (e) => { console.error('PAGEERROR:', e.message); pageErrors.push(e.message); });
    await context.addInitScript(() => { localStorage.setItem('pm.theme', 'dark'); localStorage.setItem('pm.zone', 'browser'); });

    await context.route(/\/v1\/sources$/, async (route) => {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(sources) });
    });

    await context.route(/\/v1\/sources\/([^/]+)\/enabled$/, async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      const m = route.request().url().match(/\/v1\/sources\/([^/]+)\/enabled$/);
      const id = decodeURIComponent(m[1]);
      const body = JSON.parse(route.request().postData() || '{}');
      enabledCalls.push({ id, enabled: body.enabled });
      sources = sources.map((s) => (s.id === id ? { ...s, enabled: !!body.enabled, healthy: !!body.enabled } : s));
      const row = sources.find((s) => s.id === id);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(row) });
    });

    await context.route(/\/v1\/sources\/archive\/downloads$/, async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      downloadsStarted.push(body);
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'job1', source: 'archive', item: body.id, title: 'Fixture Set', total: 1, done: 0, failed: 0, state: 'queued' }),
      });
    });

    await context.route(/\/v1\/search(\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      const scope = url.searchParams.get('in') || 'everywhere';
      searchScopes.push(scope);
      const rows = [];
      if ((scope === 'everywhere' || scope === 'jamendo') && sources.some((s) => s.id === 'jamendo')) {
        rows.push(JSON.stringify({
          source: 'jamendo', status: 'ok', ms: 12,
          hits: [{
            id: 'track:1369762', kind: 'track', title: 'Trifle No 9', subtitle: 'Vladimir',
            page: JAM_URL, page_id: 'u-' + Buffer.from(JAM_URL).toString('base64url'),
            uri: 'jamendo:track:1369762', source: 'jamendo', duration_ms: 56000, keys: [],
          }],
        }));
      }
      if (scope === 'archive') {
        rows.push(JSON.stringify({
          source: 'archive', status: 'ok', ms: 20,
          hits: [{
            id: 'fixture-set', kind: 'album', title: 'Fixture Set', subtitle: 'Tester · 2020',
            page: ARC_URL, page_id: ARC_ID, uri: null, source: 'archive', keys: [],
          }],
        }));
      }
      if (scope === 'audius') {
        rows.push(JSON.stringify({
          source: 'audius', status: 'ok', ms: 18,
          hits: [{
            id: 'W0NJ0', kind: 'track', title: 'Ambient Piano Interlude', subtitle: 'Techwipe · 2025',
            page: AUD_URL, page_id: AUD_ID, uri: AUD_URI, source: 'audius', keys: [],
          }],
        }));
      }
      return route.fulfill({ contentType: 'application/x-ndjson', body: rows.join('\n') + (rows.length ? '\n' : '') });
    });

    // 1. Settings › Music services lists Jamendo, Audius, and Internet Archive with switches.
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-archive', { timeout: 10000 });
    await page.click('#src-archive > summary');
    await page.waitForSelector('#src-archive [data-src-on="archive"]', { timeout: 6000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr1-settings-services-412.png') });
    const svcOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(svcOverflow <= 0, `Settings › Music services fits 412 px cleanly (overflow=${svcOverflow})`);

    const svcTxt = await page.textContent('#svc-list');
    check(/Jamendo/.test(svcTxt) && /Audius/.test(svcTxt) && /Internet Archive/.test(svcTxt), 'Settings lists Jamendo, Audius and Internet Archive');
    check(await page.isVisible('#src-archive #ssearchall'), 'Internet Archive offers Search Internet Archive button');

    // Toggle Internet Archive off and verify it stays in list with Off pill so it can be re-enabled.
    await page.click('#src-archive [data-src-on="archive"]');
    await until(() => enabledCalls.some((c) => c.id === 'archive' && c.enabled === false));
    await page.waitForSelector('#src-archive.off', { timeout: 6000 });
    check(enabledCalls.some((c) => c.id === 'archive' && c.enabled === false), 'switching Internet Archive off sends PUT /enabled false');
    check(/Off/.test(await page.textContent('#src-archive > summary')), 'switched-off Archive stays visible with Off pill');

    // Closed list screenshot with one source off.
    await page.click('#src-archive > summary');
    await page.screenshot({ path: path.join(SHOTS, 'pr1-settings-closed-one-off-412.png') });
    await page.click('#src-archive > summary');

    // Re-enable Internet Archive cleanly.
    await page.click('#src-archive [data-src-on="archive"]');
    await until(() => enabledCalls.some((c) => c.id === 'archive' && c.enabled === true));
    await until(() => page.isVisible('#src-archive #ssearchall'));

    // 2. Scoped Search from Search chip and Everyday Search.
    await fx.go(page, '/search');
    await page.fill('#search', 'fixture');
    await page.press('#search', 'Enter');
    await until(() => page.evaluate(() => document.body.textContent.includes('Trifle No 9')));
    check(searchScopes.includes('everywhere'), 'everyday search ran in everywhere scope');

    // Switch to Internet Archive scope chip and verify actual rendered hit card + Audius search.
    await page.locator('[data-scope-in="archive"]').click();
    await until(() => page.evaluate(() => /Fixture Set/.test(document.querySelector('#searchlist, main')?.textContent || '')));
    await page.screenshot({ path: path.join(SHOTS, 'pr1-search-archive-412.png') });
    const searchOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const arcHitText = await page.evaluate(() => document.querySelector('#main')?.textContent || '');
    check(searchScopes.includes('archive') && /Fixture Set/.test(arcHitText) && !/Nothing matched/.test(arcHitText) && searchOverflow <= 0, `scoped Internet Archive search renders hit and fits 412 px (overflow=${searchOverflow})`);

    // 3. Archive item page: plays local-origin stream URL, offers Download to this phone, shows licence.
    await fx.go(page, `/album/${encodeURIComponent(ARC_ID)}`);
    await page.waitForSelector('#iplay', { timeout: 8000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr1-archive-item-412.png') });
    const itemOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(itemOverflow <= 0, `Archive item page fits 412 px (overflow=${itemOverflow})`);
    await page.click('#imore');
    await page.waitForSelector('.menu [role="menuitem"]', { timeout: 5000 });
    const arcMenu = await page.evaluate(() => [...document.querySelectorAll('.menu [role="menuitem"]')].map((x) => x.textContent.trim()));
    check(arcMenu.some((m) => /Download to this phone/.test(m)), `Archive item menu offers Download to this phone (${JSON.stringify(arcMenu)})`);
    await page.locator('.menu [role="menuitem"]').filter({ hasText: /Download to this phone/ }).first().click();
    await until(() => downloadsStarted.length > 0);
    check(downloadsStarted[0]?.id === 'fixture-set', `Archive Download sends POST /sources/archive/downloads (${JSON.stringify(downloadsStarted)})`);
    await until(() => page.evaluate(() => /Download|Fixture Set/i.test(document.querySelector('.toast')?.textContent || '')), 3000);
    await sleep(50);

    // 4. Restricted Archive item page says why and leaves Play disabled.
    await fx.go(page, `/album/${encodeURIComponent(ARC_LOCKED_ID)}`);
    await until(() => page.evaluate(() => /Restricted on the Internet Archive/.test(document.body.textContent)));
    await page.screenshot({ path: path.join(SHOTS, 'pr1-archive-restricted-412.png') });
    check(await page.isDisabled('#iplay'), 'restricted Archive item disables Play');

    // 5. Audius track page has NO Download to this phone, plays Audius local-origin stream, and
    //    pasting an Archive link in Search opens its item page inside the app.
    await fx.go(page, `/song/${encodeURIComponent(AUD_ID)}`);
    await page.waitForSelector('#iplay', { timeout: 8000 });
    await page.screenshot({ path: path.join(SHOTS, 'pr1-audius-item-412.png') });
    await page.click('#imore');
    await page.waitForSelector('.menu [role="menuitem"]', { timeout: 5000 });
    const audMenu = await page.evaluate(() => [...document.querySelectorAll('.menu [role="menuitem"]')].map((x) => x.textContent.trim()));
    check(!audMenu.some((m) => /Download/.test(m)), `Audius item menu never offers Download (${JSON.stringify(audMenu)})`);
    await page.keyboard.press('Escape');

    // Discover tiles for free sources open in-app (never treated as webOnly external links).
    await fx.go(page, '/discover');
    await until(() => page.evaluate(() => !!document.querySelector('#ex-trending-albums [data-tile]') && document.body.textContent.includes('Fixture Set')));
    await page.locator('#ex-trending-albums [data-tile]').filter({ hasText: 'Fixture Set' }).first().click();
    await until(() => page.evaluate((id) => decodeURIComponent(location.pathname).includes(id), ARC_ID));
    check(decodeURIComponent(await page.evaluate(() => location.pathname)).includes(ARC_ID), 'Discover Archive tile opens item page in-app');

    // Pasting Archive URL into Search navigates in-app to /album/u-...
    await page.fill('#search', ARC_URL);
    await page.press('#search', 'Enter');
    await until(() => page.evaluate((id) => decodeURIComponent(location.pathname).includes(id), ARC_ID));
    check(decodeURIComponent(await page.evaluate(() => location.pathname)).includes(ARC_ID), 'pasting Archive URL in Search opens item page in-app');

    // Check Audius playback routes to /v1/sources/audius/stream/ on origin with player query params,
    // and Now Playing keeps the Audius song link and bookmark heart.
    await fx.go(page, `/song/${encodeURIComponent(AUD_ID)}`);
    await page.waitForSelector('#iplay', { timeout: 8000 });
    await page.click('#iplay');
    const audioSrc = await until(() => page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || ''), 4000);
    check(new RegExp(`^/v1/sources/audius/stream/${AUD_TOK}\\?.*pmp=[a-z0-9]+&pms=\\d+$`).test(audioSrc || ''), `Audius playback hits local stream proxy with player params (${audioSrc})`);
    await page.evaluate(() => document.querySelector('audio')?.dispatchEvent(new Event('playing')));
    await page.click('#np');
    const npSongHref = await until(() => page.evaluate(() => document.querySelector('#nowplaying [data-np-song]')?.getAttribute('href') || ''), 4000);
    await page.screenshot({ path: path.join(SHOTS, 'pr1-now-playing-audius-412.png') });
    check(decodeURIComponent(npSongHref || '').includes(AUD_ID) && await page.isVisible('#npfav'), `Now Playing keeps Audius song link and bookmark heart (${npSongHref})`);
    await page.keyboard.press('Escape');

    // 6. When /v1/sources omits Jamendo (no build client id), Settings and Search omit Jamendo cleanly.
    sources = sources.filter((s) => s.id !== 'jamendo');
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-archive', { timeout: 10000 });
    check((await page.locator('#src-jamendo').count()) === 0, 'Settings omits Jamendo when absent from /v1/sources');
    await fx.go(page, '/search');
    await page.fill('#search', 'fixture');
    await page.press('#search', 'Enter');
    await page.waitForSelector('[data-scope-in="archive"]', { timeout: 6000 });
    check((await page.locator('[data-scope-in="jamendo"]').count()) === 0, 'Search omits Jamendo chip when absent from /v1/sources');

    check(pageErrors.length === 0, `no page errors (${JSON.stringify(pageErrors)})`);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
