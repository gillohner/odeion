// Phone mode (412 px) with Internet radio and Podcasts:
// - Settings › Music services lists Internet radio & Podcasts (on by default), RSS subscription,
//   newest episodes, resume badge, mark played, and Open Radio link.
// - Search keeps Everyday Everywhere fast (no radio/podcasts hits), while scoped Radio and
//   Podcasts chips return results cleanly; clicking a podcast show opens it inside Odeion.
// - Podcasts item page (/sources/podcasts/items/<id>) supports Subscribe toggle, episode resume,
//   and Download to this phone (both episode and show).
// - Radio page (/radio) displays Featured channels (Radio Paradise & SomaFM), Saved stations,
//   search results, and streams via `/v1/sources/radio/stream/u-...` on origin with NO Download.
//   NODE_PATH=/tmp/pw/node_modules node tools/ui-phone-radio-sources.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-radio-sources-shots'));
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

const CAPABILITIES = ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'home', 'service-downloads', 'songs', 'lyrics', 'offline', 'play', 'radio', 'podcasts'];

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

const SHOW_ID = 'feed:aHR0cHM6Ly9wb2RjYXN0LmV4YW1wbGUvc3ludGgueG1s';
const EP1_ID = 'ep-synth-1';
const EP2_ID = 'ep-synth-2';
const SHOW_B_ID = 'feed:aHR0cHM6Ly9wb2RjYXN0LmV4YW1wbGUvZHJ1bXMueG1s';
const EP_B1 = 'ep-drums-1';
const EP_B2 = 'ep-drums-2';
const STATION_URL = 'https://stream.radio.example/jazz.mp3';

const baseSources = () => [
  { id: 'tidal', name: 'TIDAL', description: 'Your TIDAL plan', status: 'needs sign-in', enabled: true, features: ['search', 'play', 'artists'], healthy: false },
  { id: 'qobuz', name: 'Qobuz', description: 'Your Qobuz plan', status: 'needs sign-in', enabled: true, features: ['search', 'play', 'artists'], healthy: false },
  { id: 'jamendo', name: 'Jamendo', description: 'Creative Commons lossless music; no account needed', status: 'ready', enabled: true, features: ['search', 'play'], downloadable: false, healthy: true },
  { id: 'audius', name: 'Audius', description: 'Independent artists on Audius; no account needed', status: 'ready', enabled: true, features: ['search', 'play'], downloadable: false, healthy: true },
  { id: 'archive', name: 'Internet Archive', description: 'Live Music Archive and public-domain audio', status: 'ready', enabled: true, features: ['search', 'play', 'downloads'], downloadable: true, healthy: true },
  { id: 'podcasts', name: 'Podcasts', description: 'Shows and newest episodes; resume where you left off', status: 'ready', enabled: true, features: ['search', 'play', 'downloads'], downloadable: true, healthy: true },
  { id: 'radio', name: 'Internet radio', description: 'Stations worldwide, SomaFM and Radio Paradise', status: 'ready', enabled: true, features: ['search', 'play'], downloadable: false, healthy: true },
];

(async () => {
  const browser = await chromium.launch();
  try {
    let sources = baseSources();
    let subscribed = false;
    let ep2Played = false;
    let ep2PosMs = 95000;
    let savedStations = [];
    const searchScopes = [];
    const downloadsStarted = [];
    const progressCalls = [];
    const podItemRequests = [];
    const pageErrors = [];

    const fixtures = {
      '/info': { body: PHONE_INFO },
      '/me': { body: PHONE_ME },
      '/play-order': {
        body: {
          order: ['tidal', 'qobuz', 'jamendo', 'audius', 'archive', 'podcasts', 'radio'],
          services: sources.map((s) => ({ id: s.id, name: s.name, connected: s.enabled && s.healthy })),
        },
      },
      '/playlists': { body: [] },
      '/offline': { body: { tracks: [], bytes: 0 } },
      '/home': { body: { sections: [{ id: 'podcasts', title: 'Podcasts' }] } },
      '/home/trending-songs': { body: { section: 'trending-songs', items: [] } },
      '/home/trending-albums': { body: { section: 'trending-albums', items: [] } },
      '/home/trending-artists': { body: { section: 'trending-artists', items: [] } },
      '/home/new': { body: { section: 'new', items: [] } },
      '/home/tag': { body: { section: 'tag', items: [], tags: [] } },
      '/discover/explore/following': { body: { section: 'following', items: [], collections: [] } },
      '/discover/explore/new-collections': { body: { section: 'new-collections', items: [], collections: [] } },
      '/discover/explore/tags': { body: { section: 'tags', items: [], tags: [] } },
      '/discover/explore/similar-people': { body: { section: 'similar-people', items: [], people: [] } },
      '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [] } },
      '/discover/explore/trending-albums': { body: { section: 'trending-albums', items: [] } },
      '/discover/explore/trending-artists': { body: { section: 'trending-artists', items: [] } },
      '/discover/explore/new': { body: { section: 'new', items: [] } },
      '/sources/downloads': { body: [] },
      '/radio/curated': {
        body: {
          stations: [
            { id: 'rp-main', name: 'Radio Paradise Main Mix', url: 'https://rp.example/flac', country: 'US', codec: 'FLAC', bitrate: 900, tags: ['eclectic'], homepage: 'https://radioparadise.com' },
            { id: 'somafm-groovesalad', name: 'SomaFM Groove Salad', url: 'https://somafm.example/groovesalad.pls', country: 'US', codec: 'MP3', bitrate: 256, tags: ['ambient'] },
          ],
        },
      },
    };

    const { page, context } = await fx.create(browser, 412, { touch: true, mobile: true, fixtures });
    page.on('pageerror', (e) => { console.error('PAGEERROR:', e.message); pageErrors.push(e.message); });
    await context.addInitScript(() => { localStorage.setItem('pm.theme', 'dark'); localStorage.setItem('pm.zone', 'browser'); });

    await context.route(/\/v1\/sources$/, async (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(sources) }));
    await context.route(/\/v1\/sources\/([^/]+)\/enabled$/, async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      const id = decodeURIComponent(route.request().url().match(/\/v1\/sources\/([^/]+)\/enabled$/)[1]);
      const body = JSON.parse(route.request().postData() || '{}');
      sources = sources.map((s) => (s.id === id ? { ...s, enabled: !!body.enabled, healthy: !!body.enabled } : s));
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(sources.find((s) => s.id === id)) });
    });

    await context.route(/\/v1\/podcasts\/subscriptions$/, async (route) => {
      if (route.request().method() === 'POST') {
        subscribed = true;
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ id: 'feed1', url: 'https://podcast.example/synth.xml', title: 'Synth Stories', author: 'Ada Pod', episodes: 2, unplayed: 2, refreshed: 1792000000 }),
        });
      }
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          subscriptions: subscribed
            ? [{ id: 'feed1', url: 'https://podcast.example/synth.xml', title: 'Synth Stories', author: 'Ada Pod', episodes: 2, unplayed: ep2Played ? 1 : 2, refreshed: 1792000000 }]
            : [],
        }),
      });
    });

    await context.route(/\/v1\/podcasts\/subscriptions\/[^/]+$/, async (route) => {
      if (route.request().method() === 'DELETE') {
        subscribed = false;
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ subscriptions: [] }) });
      }
      return route.fallback();
    });

    await context.route(/\/v1\/podcasts\/new(\?|$)/, async (route) => {
      const eps = subscribed
        ? [
            { id: EP2_ID, title: 'Episode 2: Filter Sweeps', url: 'https://podcast.example/ep2.mp3', duration_ms: 600000, published: 1792000000, feed_id: 'feed1', feed_title: 'Synth Stories', position_ms: ep2PosMs, played: ep2Played },
            { id: EP1_ID, title: 'Episode 1: Oscillators', url: 'https://podcast.example/ep1.mp3', duration_ms: 420000, published: 1791900000, feed_id: 'feed1', feed_title: 'Synth Stories', position_ms: 0, played: false },
          ].filter((e) => !e.played)
        : [];
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ episodes: eps }),
      });
    });

    await context.route(/\/v1\/podcasts\/progress\/[^/]+$/, async (route) => {
      const id = decodeURIComponent(route.request().url().split('/').pop());
      const body = JSON.parse(route.request().postData() || '{}');
      progressCalls.push({ id, ...body });
      if (id === EP2_ID) {
        if (body.played !== undefined) ep2Played = !!body.played;
        if (body.position_ms !== undefined) ep2PosMs = body.position_ms;
      }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ position_ms: ep2PosMs, played: ep2Played, updated: 1792000001 }) });
    });

    await context.route(/\/v1\/(?:podcasts\/shows|sources\/podcasts\/items)\/([^/]+)$/, async (route) => {
      const m = route.request().url().match(/\/v1\/(?:podcasts\/shows|sources\/podcasts\/items)\/([^/]+)$/);
      const reqId = decodeURIComponent(m ? m[1] : '');
      podItemRequests.push(reqId);
      if (reqId === SHOW_B_ID) {
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            source: 'Podcasts',
            id: SHOW_B_ID,
            title: 'Drum Machines',
            creator: 'Beat Host',
            url: 'https://podcast.example/drums.xml',
            feed_id: null,
            feed_url: 'https://podcast.example/drums.xml',
            subscribed: false,
            description: 'Classic drum boxes',
            tracks: [
              { track_no: 1, title: 'Drums Ep 1', artist: 'Beat Host', url: `podcasts:track:${EP_B1}`, duration_ms: 600000, format: 'MP3', ep_id: EP_B1, position_ms: 0, played: false },
              { track_no: 2, title: 'Drums Ep 2', artist: 'Beat Host', url: `podcasts:track:${EP_B2}`, duration_ms: 600000, format: 'MP3', ep_id: EP_B2, position_ms: 0, played: false },
            ],
          }),
        });
      }
      if (!subscribed && !reqId.startsWith('feed:')) {
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `no podcast ${reqId}` }) });
      }
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'Podcasts',
          id: subscribed ? 'feed1' : SHOW_ID,
          title: 'Synth Stories',
          creator: 'Ada Pod',
          url: 'https://podcast.example/synth.xml',
          feed_id: subscribed ? 'feed1' : null,
          feed_url: 'https://podcast.example/synth.xml',
          subscribed,
          description: 'Analogue hardware talks',
          tracks: [
            { track_no: 1, title: 'Episode 2: Filter Sweeps', artist: 'Ada Pod', url: `podcasts:track:${EP2_ID}`, duration_ms: 600000, format: 'MP3', ep_id: EP2_ID, position_ms: ep2PosMs, played: ep2Played },
            { track_no: 2, title: 'Episode 1: Oscillators', artist: 'Ada Pod', url: `podcasts:track:${EP1_ID}`, duration_ms: 420000, format: 'MP3', ep_id: EP1_ID, position_ms: 0, played: false },
          ],
        }),
      });
    });

    await context.route(/\/v1\/sources\/podcasts\/downloads$/, async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      downloadsStarted.push({ svc: 'podcasts', ...body });
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ id: 'jobp1', source: 'podcasts', item: body.id, title: 'Episode 2: Filter Sweeps', total: 1, done: 0, failed: 0, state: 'queued' }) });
    });

    await context.route(/\/v1\/(?:home|discover\/explore)\/podcasts(\?|$)/, async (route) => {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          section: 'podcasts',
          items: subscribed
            ? [{ title: 'Episode 2: Filter Sweeps', artist: 'Synth Stories', kind: 'track', uri: `podcasts:track:${EP2_ID}`, playable: `podcasts:track:${EP2_ID}`, page: 'https://podcast.example/ep2.mp3', duration_ms: 600000, ep_id: EP2_ID, position_ms: ep2PosMs, reason: 'Synth Stories' }]
            : [],
          note: subscribed ? null : 'Subscribe to a podcast in Settings › Music services › Podcasts.',
        }),
      });
    });

    await context.route(/\/v1\/radio\/stations(\/[^/]+)?$/, async (route) => {
      const m = route.request().method();
      if (m === 'PUT') {
        const st = JSON.parse(route.request().postData() || '{}');
        savedStations = [st, ...savedStations.filter((x) => x.id !== st.id)];
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ stations: savedStations }) });
      }
      if (m === 'DELETE') {
        const id = decodeURIComponent(route.request().url().split('/').pop());
        savedStations = savedStations.filter((x) => x.id !== id);
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ stations: savedStations }) });
      }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ stations: savedStations }) });
    });

    await context.route(/\/v1\/radio\/search(\?|$)/, async (route) => {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          stations: [{ id: 'rb-jazz-1', name: 'Fixture Jazz FM', url: STATION_URL, country: 'FR', codec: 'MP3', bitrate: 192, tags: ['jazz', 'live'], homepage: 'https://jazz.example' }],
        }),
      });
    });

    await context.route(/\/v1\/search(\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      const scope = url.searchParams.get('in') || 'everywhere';
      searchScopes.push(scope);
      const rows = [];
      if (scope === 'everywhere') {
        rows.push(JSON.stringify({ source: 'jamendo', status: 'ok', ms: 10, hits: [{ id: 'track:1369762', kind: 'track', title: 'Everyday Hit', subtitle: 'Vladimir', page: 'https://www.jamendo.com/track/1369762', uri: 'jamendo:track:1369762', source: 'jamendo', keys: [] }] }));
      }
      if (scope === 'podcasts') {
        rows.push(JSON.stringify({ source: 'podcasts', status: 'ok', ms: 20, hits: [
          { id: SHOW_ID, kind: 'podcast', title: 'Synth Stories', subtitle: 'Ada Pod', page: 'https://podcast.example/synth.xml', uri: `podcasts:show:${SHOW_ID}`, source: 'podcasts', keys: [] },
          { id: SHOW_B_ID, kind: 'podcast', title: 'Drum Machines', subtitle: 'Beat Host', page: 'https://podcast.example/drums.xml', uri: `podcasts:show:${SHOW_B_ID}`, source: 'podcasts', keys: [] },
        ] }));
      }
      if (scope === 'radio') {
        rows.push(JSON.stringify({ source: 'radio', status: 'ok', ms: 20, hits: [{ id: 'rb-jazz-1', kind: 'song', title: 'Fixture Jazz FM', subtitle: 'FR · MP3 192 kbps', page: 'https://jazz.example', uri: 'radio:track:u-' + Buffer.from(STATION_URL).toString('base64url'), source: 'radio', keys: [] }] }));
      }
      return route.fulfill({ contentType: 'application/x-ndjson', body: rows.join('\n') + (rows.length ? '\n' : '') });
    });

    // 1. Settings › Music services: Podcasts RSS subscribe + newest episodes + Resume pill + Radio link
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-podcasts', { timeout: 10000 });
    await page.click('#src-podcasts > summary');
    await page.waitForSelector('#podurl', { timeout: 6000 });
    await page.fill('#podurl', 'https://podcast.example/synth.xml');
    await page.click('#podaddbtn');
    await until(() => page.evaluate(() => /Synth Stories/.test(document.querySelector('#srcpodcasts')?.textContent || '')));
    await until(() => page.evaluate(() => /1:35 of 10:00/.test(document.querySelector('#srcpodcasts')?.textContent || '')));
    await page.screenshot({ path: path.join(SHOTS, 'pr2-settings-podcasts-412.png') });
    const podSettingsOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(podSettingsOverflow <= 0, `Settings › Podcasts fits 412 px (overflow=${podSettingsOverflow})`);

    // Resume / play from Podcasts list sets stream on origin & seeks
    await page.locator('[data-pod-play]').first().click();
    const podAudioSrc = await until(() => page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || ''), 4000);
    check(/^\/v1\/sources\/podcasts\/stream\/ep-synth-2/.test(podAudioSrc || ''), `Podcast plays on local origin (${podAudioSrc})`);

    // Mark played updates progress
    await page.locator('[data-pod-mark]').first().click();
    await until(() => progressCalls.some((c) => c.id === EP2_ID && c.played === true));
    check(progressCalls.some((c) => c.id === EP2_ID && c.played === true), 'Mark played updates podcast progress');

    // Search Podcasts chip -> shows Synth Stories hit, and opening a feed from Subscriptions opens source-item
    await fx.go(page, '/search');
    await page.fill('#search', 'synth');
    await page.press('#search', 'Enter');
    await until(() => page.evaluate(() => /Everyday Hit/.test(document.querySelector('#searchlist, main')?.textContent || '')));
    check(!/Synth Stories/.test(await page.evaluate(() => document.querySelector('#main')?.textContent || '')), 'Everywhere search keeps Podcasts out');

    await page.locator('[data-scope-in="podcasts"]').click();
    await until(() => page.evaluate(() => /Synth Stories/.test(document.querySelector('#searchlist, main')?.textContent || '')));

    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-podcasts', { timeout: 8000 });
    await page.click('#src-podcasts > summary');
    await page.waitForSelector('[data-pod-feed]', { timeout: 6000 });
    await page.locator('[data-pod-feed]').first().click();
    await until(() => !!document.querySelector('#podsub'));
    await page.screenshot({ path: path.join(SHOTS, 'pr2-podcast-show-412.png') });
    const showOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(!!(await page.locator('#podsub').count()) && showOverflow <= 0, `Podcast show page opens in-app with Subscribe & fits 412 px (overflow=${showOverflow})`);

    // Episode More menu offers Download to this phone
    await page.locator('[data-amore1]').first().click();
    await page.waitForSelector('.menu [role="menuitem"]', { timeout: 5000 });
    await page.locator('.menu [role="menuitem"]').filter({ hasText: /Download to this phone/ }).first().click();
    await until(() => downloadsStarted.some((d) => d.svc === 'podcasts'));
    check(downloadsStarted.some((d) => d.svc === 'podcasts' && d.id === `track:${EP2_ID}`), `Podcast episode downloads to phone (${JSON.stringify(downloadsStarted)})`);
    const dlSettled = await until(() => page.evaluate(() => !(history.state && history.state.transient) && !document.querySelector('[data-amore1].is-busy')), 12000);
    if (!dlSettled) throw new Error('timed out waiting for Download menu transient history entry to pop');

    // 3b. Phone Discover shows Podcasts section with newest unplayed episodes once subscribed.
    await fx.go(page, '/search');
    await until(() => page.evaluate(() => /Episode 2: Filter Sweeps/.test(document.querySelector('#ex-podcasts')?.textContent || '')));
    check(/Episode 2: Filter Sweeps/.test(await page.textContent('#ex-podcasts')), 'Phone Discover renders /v1/discover/explore/podcasts section');

    // 4. Radio page (/radio): Featured channels, station search, stream on origin, NO downloads
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-radio', { timeout: 8000 });
    await page.click('#src-radio > summary');
    await page.waitForSelector('#sbroweradio', { timeout: 5000 });
    await page.click('#sbroweradio');
    await page.waitForSelector('#rcurated', { timeout: 6000 });
    await page.fill('#rq', 'jazz');
    await page.click('#rsearch');
    await until(() => page.evaluate(() => /Fixture Jazz FM/.test(document.querySelector('#rresults')?.textContent || '')));
    await page.screenshot({ path: path.join(SHOTS, 'pr2-radio-412.png') });
    const radioOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(/Radio Paradise/.test(await page.textContent('#rcurated')) && radioOverflow <= 0, `Radio page shows featured channels & search fits 412 px (overflow=${radioOverflow})`);

    // Playing a searched station routes through /v1/sources/radio/stream/u-... on origin
    await page.locator('#rresults [data-st-play]').first().click();
    const radAudioSrc = await until(() => page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || ''), 4000);
    check(/^\/v1\/sources\/radio\/stream\/u-/.test(radAudioSrc || ''), `Radio station plays through local origin proxy (${radAudioSrc})`);

    // Scoped search for podcasts opens the show page cleanly; scoped radio renders under Songs.
    await fx.go(page, '/search');
    await page.fill('#search', 'synth');
    await page.press('#search', 'Enter');
    await page.waitForSelector('[data-scope-in="podcasts"]', { timeout: 6000 });
    await page.click('[data-scope-in="podcasts"]');
    const podReqBefore = podItemRequests.length;
    await page.waitForSelector('[data-sother="podcast:0"]', { timeout: 6000 });
    await page.click('[data-sother="podcast:0"]');
    await until(() => page.evaluate(() => /Synth Stories/.test(document.querySelector('#main h1')?.textContent || '') && !!document.querySelector('#podsub')));
    const openedFromSearch = podItemRequests.slice(podReqBefore).includes(SHOW_ID) && !!(await page.locator('#podsub').count());
    check(openedFromSearch, `Podcast search hit opens source-item (${JSON.stringify(podItemRequests.slice(podReqBefore))})`);

    // Switching from a playing track to a paused podcast episode never zeroes resume_ms before loadedmetadata.
    progressCalls.length = 0;
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-podcasts', { timeout: 8000 });
    await page.click('#src-podcasts > summary');
    await page.waitForSelector('[data-pod-play]', { timeout: 6000 });
    await page.evaluate(() => {
      const a = document.querySelector('audio');
      if (a) {
        a.dispatchEvent(new Event('pause'));
      }
    });
    await sleep(80);
    await page.locator('[data-pod-play]').first().click();
    await sleep(100);
    check(!progressCalls.some((c) => c.id === EP2_ID && c.position_ms === 0), `Switching to resumed podcast does not zero position_ms (${JSON.stringify(progressCalls)})`);

    // Unsubscribing from feed1 switches view ID to feed:... cleanly without 404.
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-podcasts', { timeout: 8000 });
    await page.click('#src-podcasts > summary');
    await page.waitForSelector('[data-pod-feed]', { timeout: 6000 });
    await page.locator('[data-pod-feed]').first().click();
    await until(() => !!document.querySelector('#podsub'));
    const unsubReqBefore = podItemRequests.length;
    await page.click('#podsub');
    await until(() => page.evaluate(() => /Subscribe$/.test((document.querySelector('#podsub')?.textContent || '').trim()) && !document.querySelector('.notice.warn')));
    const unsubReqs = podItemRequests.slice(unsubReqBefore);
    const hasWarn = !!(await page.locator('.notice.warn').count());
    check(/Subscribe$/.test((await page.textContent('#podsub')).trim()) && !hasWarn && unsubReqs.some((id) => id.startsWith('feed:')), `Unsubscribe keeps show page open on feed: id without 404 (${JSON.stringify(unsubReqs)})`);

    // Native Android/desktop player (state.natOn === true): timeupdate, pause, and track switch report podcast progress.
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-podcasts', { timeout: 8000 });
    await page.click('#src-podcasts > summary');
    await page.waitForSelector('#podurl', { timeout: 6000 });
    await page.fill('#podurl', 'https://podcast.example/synth.xml');
    await page.click('#podaddbtn');
    await until(() => page.evaluate(() => !!document.querySelector('[data-pod-play]')));
    progressCalls.length = 0;
    await page.evaluate(() => {
      window.__TAURI__ = {
        core: {
          invoke: async (cmd, args) => {
            if (cmd === 'native_load') {
              window.__natUrl = args.url;
              window.__natPos = args.atMs || 0;
              window.dispatchEvent(new CustomEvent('pmdesktop:native', {
                detail: { url: args.url, transport: 'playing', position_ms: args.atMs || 0, duration_ms: 600000, ended: 0, advanced: 0, missed_seeks: 0 },
              }));
            } else if (cmd === 'native_pause') {
              window.dispatchEvent(new CustomEvent('pmdesktop:native', {
                detail: { url: window.__natUrl, transport: 'paused', position_ms: window.__natPos || 0, duration_ms: 600000, ended: 0, advanced: 0, missed_seeks: 0 },
              }));
            }
            return null;
          },
        },
      };
      window.pmDesktop = { nativePlayer: true, platform: 'android' };
    });
    await page.locator('[data-pod-play]').first().click();
    await until(() => page.evaluate(() => !!window.__natUrl));
    await page.evaluate(() => {
      window.__natPos = 145000;
      window.dispatchEvent(new CustomEvent('pmdesktop:native', {
        detail: { url: window.__natUrl, transport: 'paused', position_ms: 145000, duration_ms: 600000, ended: 0, advanced: 0, missed_seeks: 0 },
      }));
    });
    const natReported = await until(() => progressCalls.some((c) => c.id === EP1_ID && c.position_ms >= 145000), 2500);
    check(!!natReported, `Native player (natOn) reports podcast pause progress (${JSON.stringify(progressCalls)})`);

    // Play Show A (2 episodes), advance to episode 2 (index 1) at 8 min, then Play Show B (2 episodes):
    // old episode (EP1_ID) must be reported once and neither episode of Show B may receive a progress write.
    await page.fill('#search', 'synth');
    await page.press('#search', 'Enter');
    await page.waitForSelector('[data-scope-in="podcasts"]', { timeout: 6000 });
    await page.click('[data-scope-in="podcasts"]');
    await page.waitForSelector('[data-sother="podcast:0"]', { timeout: 6000 });
    await page.click('[data-sother="podcast:0"]');
    await page.waitForSelector('#aplay', { timeout: 6000 });
    await page.click('#aplay');
    await until(() => page.evaluate(() => /ep-synth-2/.test(window.__natUrl || '')));
    await page.click('#np');
    await page.waitForSelector('.np-transport [data-npt="next"]', { timeout: 6000 });
    await page.click('.np-transport [data-npt="next"]');
    await until(() => page.evaluate(() => /ep-synth-1/.test(window.__natUrl || '') && window.pmPlayer.now().index === 1));
    await page.click('#npclose');
    await until(() => page.evaluate(() => !!document.getElementById('nowplaying')?.hidden));
    await page.evaluate(() => {
      window.__natPos = 480000;
      window.dispatchEvent(new CustomEvent('pmdesktop:native', {
        detail: { url: window.__natUrl, transport: 'playing', position_ms: 480000, duration_ms: 600000, ended: 0, advanced: 0, missed_seeks: 0 },
      }));
    });
    progressCalls.length = 0;

    await page.fill('#search', 'synth');
    await page.press('#search', 'Enter');
    await page.waitForSelector('[data-scope-in="podcasts"]', { timeout: 6000 });
    await page.click('[data-scope-in="podcasts"]');
    await page.waitForSelector('[data-sother="podcast:1"]', { timeout: 6000 });
    await page.click('[data-sother="podcast:1"]');
    await page.waitForSelector('#aplay', { timeout: 6000 });
    await page.click('#aplay');
    await until(() => page.evaluate(() => /ep-drums-1/.test(window.__natUrl || '')));
    await sleep(120);
    const leakedB = progressCalls.filter((c) => c.id === EP_B1 || c.id === EP_B2);
    const savedA2 = progressCalls.some((c) => c.id === EP1_ID && c.position_ms >= 480000);
    check(savedA2 && leakedB.length === 0, `Replacing show from nonzero index reports old episode only without writing Show B (savedA2=${savedA2}, leaked=${JSON.stringify(leakedB)})`);

    // Switching from playing podcast directly to a radio station reports active podcast episode before queue replacement.
    await page.evaluate(() => {
      window.__natPos = 210000;
      window.dispatchEvent(new CustomEvent('pmdesktop:native', {
        detail: { url: window.__natUrl, transport: 'playing', position_ms: 210000, duration_ms: 600000, ended: 0, advanced: 0, missed_seeks: 0 },
      }));
    });
    progressCalls.length = 0;
    await page.click('#me');
    await page.waitForSelector('[data-stab="services"]', { timeout: 6000 });
    await page.click('[data-stab="services"]');
    await page.waitForSelector('#src-radio', { timeout: 6000 });
    await page.click('#src-radio > summary');
    await page.waitForSelector('#sbroweradio', { timeout: 6000 });
    await page.click('#sbroweradio');
    await page.waitForSelector('#rcurated [data-st-play]', { timeout: 6000 });
    await page.locator('#rcurated [data-st-play]').first().click();
    await until(() => page.evaluate(() => /\/v1\/sources\/radio\/stream\//.test(window.__natUrl || '')));
    await sleep(120);
    check(progressCalls.some((c) => c.id === EP_B1 && c.position_ms >= 210000), `Playing radio reports active podcast progress before replacing queue (${JSON.stringify(progressCalls)})`);

    await page.evaluate(() => { delete window.pmDesktop; delete window.__TAURI__; delete window.__natUrl; delete window.__natPos; });

    // Verify radio station in Songs search with duration_ms null does not preload /sources/radio/stream.
    let radioStreamHits = 0;
    await context.route(/\/v1\/sources\/radio\/stream\//, async (route) => {
      radioStreamHits++;
      return route.abort();
    });
    await fx.go(page, '/search');
    await page.fill('#search', 'jazz');
    await page.press('#search', 'Enter');
    await page.waitForSelector('[data-scope-in="radio"]', { timeout: 6000 });
    await page.click('[data-scope-in="radio"]');
    await page.waitForSelector('[data-skind="song"] .srow', { timeout: 6000 });
    check(await page.isVisible('[data-skind="song"] .srow'), 'Scoped radio hit renders in Songs row');

    // Save station on /radio and confirm no background radio stream preload ran.
    await fx.go(page, '/radio');
    await page.waitForSelector('#rcurated', { timeout: 6000 });
    await page.fill('#rq', 'jazz');
    await page.click('#rsearch');
    await until(() => page.evaluate(() => /Fixture Jazz FM/.test(document.querySelector('#rresults')?.textContent || '')));
    await page.locator('#rresults [data-st-save]').first().click();
    await until(() => savedStations.length === 1);
    check(savedStations.length === 1 && radioStreamHits === 0, `Save station stores it and never preloads radio stream (hits=${radioStreamHits})`);

    check(pageErrors.length === 0, `no page errors (${JSON.stringify(pageErrors)})`);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
