// Phone mode (412 px) Option B YouTube & YouTube Music audio:
// - Off by default behind warning in Settings › Music services › YouTube (single switch, no
//   duplicate #yzon toggle, Update yt-dlp / Remove update).
// - Everyday unified search never queries YouTube while off or on; scoped `in=youtube` search and
//   pasted YouTube/YT Music links work once switched on.
// - Playing streams through `/v1/sources/youtube/stream/<id>`, and HTTP 502 `"YouTube refused..."`
//   surfaces the refusal toast and automatically moves on to the next song in the queue.
// - `.aab` builds without `youtube-stream` capability and `/v1/sources` entry show zero YouTube UI.
//   NODE_PATH=/tmp/pw/node_modules node tools/ui-phone-youtube.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-youtube-shots'));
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

// Tiny valid 0.3s 8 kHz mono PCM WAV so Chromium's <audio> plays cleanly in fixtures.
const WAV_AUDIO = (() => {
  const samples = 2400;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
})();

const YT_ID_1 = 'ytFixTrack1';
const YT_ID_REFUSE = 'ytFixRefuse';
const YT_ID_2 = 'ytFixFolw22';
const YT_URL_1 = `https://music.youtube.com/watch?v=${YT_ID_1}`;
const YT_PAGE_ID_1 = 'u-' + Buffer.from(YT_URL_1).toString('base64url');
const YT_WARNING = 'Plays audio from YouTube through yt-dlp outside YouTube’s own player. This is unofficial, against YouTube’s terms of service, and can stop working at any time. Nothing signs in and no cookies or account data leave your device.';

const BASE_CAPS = [
  'search', 'items', 'sources', 'bookmarks', 'collections', 'tags',
  'home', 'songs', 'lyrics', 'offline', 'play', 'youtube-stream',
];

const mkInfo = (caps) => ({
  id: null,
  name: 'This phone',
  version: '0.2.4',
  api: 'v1',
  mode: 'phone',
  offline: false,
  capabilities: caps,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 },
  zones: 0,
  outputs: 0,
});

const PHONE_ME = {
  role: 'owner',
  key: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo',
  can: { browse: true, play: true, control: true, own_playlists: true, playlists: true, bookmarks: true, tags: true },
};

const YT_ITEM_1 = {
  kind: 'song',
  id: `youtube-${YT_ID_1}`,
  uri: YT_URL_1,
  target: { uri: YT_URL_1 },
  title: 'Night Drive (YT)',
  artist: { name: 'Synth Artist', id: null },
  year: 2025,
  image: null,
  source: 'YouTube',
  source_id: 'youtube',
  plays_from: { service: 'youtube', kind: 'track', id: `video:${YT_ID_1}`, label: 'YouTube', url: YT_URL_1, mode: 'full' },
  songs: [{
    no: 1,
    title: 'Night Drive (YT)',
    artist: 'Synth Artist',
    duration_ms: 192000,
    uri: `youtube:video:${YT_ID_1}`,
    page: YT_URL_1,
    image: null,
    id: `youtube-${YT_ID_1}`,
  }],
  total_ms: 192000,
  albums: [],
  versions: [],
  also_on: [],
  open_on: [{ source: 'youtube', id: `video:${YT_ID_1}`, label: 'YouTube', url: YT_URL_1 }],
  link: YT_URL_1,
  unavailable: null,
  section: 'home',
  suggested_tags: [],
};

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    let infoCaps = [...BASE_CAPS];
    let ytEnabled = false;
    let ytOverride = false;
    let ytHealth = null;
    const searchCalls = [];
    const streamCalls = [];
    const iframeCalls = [];
    const pageErrors = [];

    const currentSources = () => {
      const list = [{
        id: 'tidal', name: 'TIDAL', description: 'TIDAL', status: 'off',
        enabled: false, features: ['search', 'play'], stage: 'stable', downloadable: false, healthy: false,
      }];
      if (infoCaps.includes('youtube-stream')) {
        list.push({
          id: 'youtube',
          name: 'YouTube',
          description: 'YouTube and YouTube Music audio without an account (unofficial); off until you switch it on',
          status: !ytEnabled ? 'off' : ytHealth && !ytHealth.ok ? `error: ${ytHealth.detail}` : 'ready',
          enabled: ytEnabled,
          features: ['search', 'play'],
          stage: 'unofficial',
          downloadable: false,
          healthy: ytEnabled && !(ytHealth && !ytHealth.ok),
        });
      }
      return list;
    };

    const ytUnofficialBody = () => ({
      enabled: ytEnabled,
      ytdlp: {
        path: ytOverride ? '/data/youtube/yt-dlp' : 'bundled APK runtime',
        from: ytOverride ? 'downloaded' : 'bundled',
        version: ytOverride ? '2026.12.99' : '2026.12.12',
      },
      can_download: true,
      health: ytHealth,
      warning: YT_WARNING,
    });

    const fixtures = {
      '/me': { body: PHONE_ME },
      '/play-order': { body: { order: ['tidal', 'youtube'], services: [] } },
      '/playlists': { body: [] },
      '/offline': { body: { tracks: [], bytes: 0 } },
      '/home': { body: { sections: [] } },
      '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [] } },
      '/discover/explore/trending-albums': { body: { section: 'trending-albums', items: [] } },
      '/discover/explore/trending-artists': { body: { section: 'trending-artists', items: [] } },
      '/discover/explore/new': { body: { section: 'new', items: [] } },
      '/discover/explore/tag': { body: { section: 'tag', items: [], tags: [] } },
      [`/item/song/youtube-${YT_ID_1}`]: { body: YT_ITEM_1 },
      [`/item/song/${YT_PAGE_ID_1}`]: { body: YT_ITEM_1 },
    };

    const { page, context } = await fx.create(browser, 412, { touch: true, mobile: true, realAudio: true, fixtures });
    page.on('pageerror', (e) => { console.error('PAGEERROR:', e.message); pageErrors.push(e.message); });
    await context.addInitScript(() => { localStorage.setItem('pm.theme', 'dark'); localStorage.setItem('pm.zone', 'browser'); });

    await context.route(/\/v1\/info$/, (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify(mkInfo(infoCaps)) }));

    await context.route(/\/v1\/sources$/, (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify(currentSources()) }));

    await context.route(/\/v1\/sources\/youtube\/enabled$/, (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      const b = JSON.parse(route.request().postData() || '{}');
      ytEnabled = !!b.enabled;
      if (ytEnabled) ytHealth = null;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(currentSources().find((x) => x.id === 'youtube') || {}) });
    });

    await context.route(/\/v1\/sources\/youtube\/unofficial$/, (route) => {
      if (route.request().method() === 'PUT') {
        const b = JSON.parse(route.request().postData() || '{}');
        ytEnabled = !!b.enabled;
        if (ytEnabled) ytHealth = null;
      }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(ytUnofficialBody()) });
    });

    await context.route(/\/v1\/sources\/youtube\/unofficial\/ytdlp$/, (route) => {
      if (route.request().method() === 'POST') ytOverride = true;
      else if (route.request().method() === 'DELETE') ytOverride = false;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(ytUnofficialBody()) });
    });

    await context.route(/\/v1\/search(\?|$)/, (route) => {
      const u = new URL(route.request().url());
      const scope = u.searchParams.get('in') || 'everywhere';
      const q = u.searchParams.get('q') || '';
      searchCalls.push({ scope, q });
      const lines = [];
      if (scope === 'youtube' && ytEnabled) {
        lines.push(JSON.stringify({
          source: 'youtube',
          status: 'ok',
          ms: 12,
          hits: [{
            id: `video:${YT_ID_1}`,
            kind: 'song',
            title: 'Night Drive (YT)',
            subtitle: 'Synth Artist · Night Drive EP',
            page: YT_URL_1,
            page_id: `youtube-${YT_ID_1}`,
            uri: `youtube:video:${YT_ID_1}`,
            source: 'youtube',
            duration_ms: 192000,
            keys: [],
          }],
        }));
      }
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'application/x-ndjson',
          'x-pm-sources': scope === 'youtube' && ytEnabled ? 'youtube' : '',
        },
        body: lines.map((l) => l + '\n').join(''),
      });
    });

    await context.route(/^https:\/\/www\.youtube\.com\/(iframe_api|embed\/)/, (route) => {
      iframeCalls.push(route.request().url());
      return route.fulfill({ status: 204, body: '' });
    });

    await context.route(/\/v1\/sources\/youtube\/stream\/([^/?]+)/, (route) => {
      const m = route.request().url().match(/\/v1\/sources\/youtube\/stream\/([^/?]+)/);
      const id = m ? m[1] : '';
      streamCalls.push(id);
      if (id === YT_ID_REFUSE) {
        ytHealth = { ok: false, detail: 'YouTube refused this request', at: 1700000000 };
        return route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'YouTube refused this request' }),
        });
      }
      ytHealth = { ok: true, detail: 'YouTube audio is playing', at: 1700000001 };
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': String(WAV_AUDIO.length) },
        body: WAV_AUDIO,
      });
    });

    // 1. Off by default in Settings: single toggle, clear warning, no duplicate #yzon switch, no Update button while off.
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-youtube', { timeout: 10000 });
    await page.click('#src-youtube summary');
    await until(() => page.evaluate(() => document.querySelector('#ytzones')?.textContent?.includes('Before you enable')));
    const ytTextOff = await page.textContent('#src-youtube');
    const yzonCount = await page.locator('#yzon').count();
    const yzUpdateOffCount = await page.locator('#yzupdate').count();
    const topSwitch = page.locator('#src-youtube [data-src-on="youtube"]');
    check(!(await topSwitch.isChecked()) && /Turned off/.test(ytTextOff) && /unofficial/i.test(ytTextOff) && yzonCount === 0 && yzUpdateOffCount === 0,
      `YouTube is off by default behind warning with one unambiguous toggle (yzon=${yzonCount}, yzupdateOff=${yzUpdateOffCount})`);

    // Everyday search when off must not show YouTube chip or hit YouTube search.
    await fx.go(page, '/search');
    await page.fill('#search', 'ambient');
    await page.press('#search', 'Enter');
    await sleep(300);
    check((await page.locator('[data-scope-in="youtube"]').count()) === 0,
      'YouTube chip is hidden while switched off');

    // 2. Enable YouTube in Settings, capture 412px screenshot, test Update / Remove yt-dlp.
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-youtube', { timeout: 8000 });
    await page.click('#src-youtube summary');
    await until(() => page.locator('#src-youtube [data-src-on="youtube"]').isVisible());
    await page.click('#src-youtube [data-src-on="youtube"]');
    await until(() => page.evaluate(() => document.querySelector('#ssearchall')?.textContent?.includes('YouTube')));
    await page.screenshot({ path: path.join(SHOTS, 'pr4-settings-youtube-412.png') });
    check(ytEnabled && await page.isVisible('#ssearchall') && await page.isVisible('#yzupdate'),
      'Enabling YouTube reveals Search YouTube and Update yt-dlp');

    await page.click('#yzupdate');
    await until(() => page.evaluate(() => document.querySelector('#ytzones')?.textContent?.includes('2026.12.99')));
    check(ytOverride && await page.isVisible('#yzremove'), 'Update yt-dlp switches version to updated bundle');
    await page.click('#yzremove');
    await until(() => page.evaluate(() => document.querySelector('#ytzones')?.textContent?.includes('2026.12.12')));
    check(!ytOverride && (await page.locator('#yzremove').count()) === 0, 'Remove update reverts to bundled yt-dlp');

    // 3. Scoped search -> 412px screenshot -> Play -> Now playing 412px screenshot.
    await page.click('#ssearchall');
    await page.fill('#search', 'synthwave');
    await page.press('#search', 'Enter');
    await until(() => page.evaluate(() => document.querySelector('#scontent')?.textContent?.includes('Night Drive (YT)')));
    await page.screenshot({ path: path.join(SHOTS, 'pr4-youtube-search-412.png') });
    const ytHitRow = page.locator('#scontent .srow').filter({ hasText: 'Night Drive (YT)' }).first();
    check(await ytHitRow.isVisible(), 'Scoped YouTube search renders Night Drive (YT)');

    const rowPlay = ytHitRow.locator('[data-splay]').first();
    if (await rowPlay.isVisible().catch(() => false)) await rowPlay.click();
    else await ytHitRow.click();
    const src1 = await until(() => page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || ''), 5000);
    check(/^\/v1\/sources\/youtube\/stream\/ytFixTrack1\b/.test(src1 || ''), `Play routes audio via local YouTube stream (${src1})`);
    await until(() => page.evaluate(() => !document.querySelector('#np')?.disabled), 4000);
    await page.click('#np');
    await until(() => page.isVisible('#nowplaying:not([hidden])'));
    await page.screenshot({ path: path.join(SHOTS, 'pr4-now-playing-youtube-412.png') });
    check(await page.evaluate(() => (document.querySelector('#nowplaying')?.textContent || '').includes('Night Drive (YT)')),
      'Now playing shows YouTube track details');
    await page.keyboard.press('Escape');

    // Pasting a YouTube Music URL opens its in-app song page.
    await page.fill('#search', YT_URL_1);
    await page.press('#search', 'Enter');
    await until(() => page.evaluate(() => /^\/song\/(?:youtube-|u-)/.test(location.pathname) && /Night Drive \(YT\)/.test(document.querySelector('#main')?.textContent || '')));
    const pastedPath = decodeURIComponent(await page.evaluate(() => location.pathname));
    const pastedTitle = await page.textContent('#main');
    check(pastedPath.startsWith('/song/') && /Night Drive \(YT\)/.test(pastedTitle || ''),
      `Pasting music.youtube.com link opens in-app song page (${pastedPath})`);

    // 4. Bot check / 403 refusal ("YouTube refused") says so and skips forward to next queue song.
    await page.evaluate(([refId, nextId]) => {
      window.pmPlayer.play([
        { uri: `youtube:video:${refId}`, title: 'Blocked Song' },
        { uri: `youtube:video:${nextId}`, title: 'Next Good Song' },
      ]);
    }, [YT_ID_REFUSE, YT_ID_2]);
    const toastSeen = await until(() => page.evaluate(() =>
      [...document.querySelectorAll('#toast, .toast')].map((el) => el.textContent).find((t) => /YouTube refused/i.test(t || '')) || ''), 8000);
    const advanced = await until(() => page.evaluate((nextId) => {
      const n = window.pmPlayer.now();
      return n.index === 1 && String(n.src || '').includes(`/v1/sources/youtube/stream/${nextId}`);
    }, YT_ID_2), 8000);
    await page.screenshot({ path: path.join(SHOTS, 'pr4-youtube-refused-412.png') });
    check(!!toastSeen && !!advanced, `Bot-check refusal surfaces "YouTube refused" and continues queue (toast=${JSON.stringify(toastSeen)}, advanced=${!!advanced})`);

    // Refusal sets YouTube's Settings badge to Problem (red), never grey Not set up.
    await page.evaluate((refId) => {
      window.pmPlayer.play([{ uri: `youtube:video:${refId}`, title: 'Blocked Solo' }]);
    }, YT_ID_REFUSE);
    await until(() => ytHealth && ytHealth.ok === false, 6000);
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-youtube', { timeout: 8000 });
    await page.click('#src-youtube summary');
    await until(() => page.evaluate(() => document.querySelector('#src-youtube .pill')?.textContent));
    const badgeCls = await page.getAttribute('#src-youtube .pill', 'class');
    const badgeTxt = await page.textContent('#src-youtube .pill');
    check(!!badgeCls && /\bbad\b/.test(badgeCls) && /Problem/.test(badgeTxt || ''),
      `Refused YouTube row renders red Problem badge (cls=${badgeCls}, txt=${badgeTxt})`);

    // 4b. Disabling YouTube with a queued or restored item never requests /v1/sources/youtube/stream or falls back to YT player.
    await page.evaluate((id) => {
      window.pmPlayer.play([{ uri: `youtube:video:${id}`, title: 'Retained YT Track' }]);
    }, YT_ID_1);
    await until(() => page.evaluate(() => /\/v1\/sources\/youtube\/stream\/ytFixTrack1\b/.test(document.querySelector('audio')?.getAttribute('src') || '')), 5000);
    await page.evaluate(() => {
      const a = document.querySelector('audio');
      if (a && !a.paused) a.pause();
    });
    const swOff = page.locator('#src-youtube [data-src-on="youtube"]');
    await Promise.all([
      page.waitForResponse((res) => /\/v1\/sources\/youtube\/enabled$/.test(new URL(res.url()).pathname) && res.request().method() === 'PUT'),
      swOff.click(),
    ]);
    await until(async () => !ytEnabled && !(await swOff.isChecked()) && (await page.evaluate(() => /YouTube is off/i.test(document.querySelector('#toast')?.textContent || ''))), 4000);
    const streamCallsBeforeOff = streamCalls.length;
    await page.evaluate((id) => {
      window.pmPlayer.play([{ uri: `youtube:video:${id}`, title: 'Retained While Off' }]);
    }, YT_ID_1);
    await sleep(500);
    const offSrc = await page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || '');
    const offYtPanelOpen = await page.locator('#ytpanel').isVisible().catch(() => false);
    check(
      streamCalls.length === streamCallsBeforeOff && iframeCalls.length === 0 && !offYtPanelOpen && !/\/v1\/sources\/youtube\/stream\//.test(offSrc),
      `Retained queue play while YouTube is off makes zero stream/player requests (calls=${streamCalls.length - streamCallsBeforeOff}, iframe=${iframeCalls.length}, src=${offSrc})`,
    );

    // Reloading with a restored localStorage YouTube queue while YouTube is off also makes zero requests.
    await page.evaluate((id) => {
      localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 901, uri: `youtube:video:${id}`, title: 'Restored Offline YT' }]));
      localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 901, pos: 0 }));
    }, YT_ID_1);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#src-youtube, #search, #toggle', { timeout: 8000 });
    await sleep(300);
    await page.click('#toggle');
    await sleep(500);
    const restoredSrc = await page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || '');
    const restoredYtPanel = await page.locator('#ytpanel').isVisible().catch(() => false);
    check(
      streamCalls.length === streamCallsBeforeOff && iframeCalls.length === 0 && !restoredYtPanel && !/\/v1\/sources\/youtube\/stream\//.test(restoredSrc),
      `Restored YouTube queue while off makes zero stream/player requests (calls=${streamCalls.length - streamCallsBeforeOff}, iframe=${iframeCalls.length}, src=${restoredSrc})`,
    );

    // 5. `.aab` build without `youtube-stream` capability omits all YouTube UI.
    infoCaps = infoCaps.filter((c) => c !== 'youtube-stream');
    await fx.go(page, '/settings/services');
    await page.waitForSelector('#src-tidal', { timeout: 8000 });
    check((await page.locator('#src-youtube').count()) === 0, '.aab build omits YouTube row from Settings');
    await fx.go(page, '/search');
    await page.fill('#search', 'ambient');
    await page.press('#search', 'Enter');
    await sleep(300);
    check((await page.locator('[data-scope-in="youtube"]').count()) === 0, '.aab build omits YouTube chip from Search');

    check(pageErrors.length === 0, `no page errors (${JSON.stringify(pageErrors)})`);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
