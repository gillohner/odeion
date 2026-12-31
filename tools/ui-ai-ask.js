// AI assistant (PR 1): Settings > AI (admin-only on node, local on phone), off by default,
// Ask queue builder, "Play now" vs "Add to end", per-zone Undo restoring song & position,
// follow-up steering, Stop, error handling, "Save as collection", and "Keep it fresh".
//   node tools/ui-ai-ask.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', {
  paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'],
}));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'ai-ask-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function makeSilentWav(seconds = 198) {
  const rate = 8000;
  const n = Math.max(1, Math.round(rate * seconds));
  const b = Buffer.alloc(44 + n, 128);
  b.write('RIFF');
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write('data', 36);
  b.writeUInt32LE(n, 40);
  return b;
}
const WAV_198 = makeSilentWav(198);
const WAV_306 = makeSilentWav(306);

const makeCoverSvg = (bg1, bg2, label) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="120" height="120" rx="12" fill="url(#g)"/><circle cx="60" cy="60" r="34" fill="rgba(255,255,255,0.14)"/><circle cx="60" cy="60" r="10" fill="rgba(0,0,0,0.35)"/><text x="12" y="106" font-family="sans-serif" font-size="14" font-weight="700" fill="rgba(255,255,255,0.9)">${label}</text></svg>`;
const COVERS = {
  '1': makeCoverSvg('#243b55', '#141e30', 'KT'),
  '2': makeCoverSvg('#1e3c72', '#2a5298', 'KI'),
  '3': makeCoverSvg('#3a1c71', '#d76d77', 'RS'),
  '4': makeCoverSvg('#0f2027', '#2c5364', 'BT'),
  '5': makeCoverSvg('#2c3e50', '#4ca1af', 'DR'),
  '6': makeCoverSvg('#42275a', '#734b6d', 'MO'),
  '7': makeCoverSvg('#1f4037', '#99f2c8', 'HJ'),
  '8': makeCoverSvg('#232526', '#414345', 'SK'),
};

const SEED_TRACK_A = {
  ...fx.track,
  id: 1,
  title: 'King Tubby Meets Rockers Uptown',
  artists: [{ id: 1, name: 'Augustus Pablo' }],
  album: { id: 1, title: 'King Tubby Meets Rockers Uptown', year: 1976 },
  duration_ms: 198000,
  canonical_uri: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69',
};
const SEED_TRACK_B = {
  ...fx.track,
  id: 2,
  title: 'Blurred',
  artists: [{ id: 2, name: 'Kiasmos' }],
  album: { id: 2, title: 'Blurred EP', year: 2017 },
  duration_ms: 306000,
  canonical_uri: 'https://musicbrainz.org/recording/c2b0d1f0-e098-4053-bf02-89e7b4378e70',
};
const SEED_TRACK_C = {
  ...fx.track,
  id: 3,
  title: 'King in My Empire',
  artists: [{ id: 3, name: 'Rhythm & Sound' }],
  album: { id: 3, title: 'Rhythm & Sound w/ the Artists', year: 2003 },
  duration_ms: 356000,
  canonical_uri: 'https://musicbrainz.org/recording/d4e5f6a7-b8c9-4012-9abc-def012345678',
};

const PICKS_DUB = [
  {
    uri: SEED_TRACK_A.canonical_uri,
    track_id: 1,
    title: SEED_TRACK_A.title,
    artist: 'Augustus Pablo',
    album: SEED_TRACK_A.album.title,
    duration_ms: 198000,
    image: '/v1/art/1.svg',
    service: 'library',
    reason: 'tagged #dub by you · 1976',
  },
  {
    uri: SEED_TRACK_C.canonical_uri,
    track_id: 3,
    title: SEED_TRACK_C.title,
    artist: 'Rhythm & Sound',
    album: SEED_TRACK_C.album.title,
    duration_ms: 356000,
    image: '/v1/art/3.svg',
    service: 'library',
    reason: 'tagged #dub by Alice · in your library',
  },
  {
    uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111',
    title: 'Fisherman',
    artist: 'The Congos',
    album: 'Heart of the Congos',
    duration_ms: 366000,
    image: '/v1/art/4.svg',
    service: 'library',
    reason: 'tagged #roots-dub by Alice',
  },
  {
    uri: 'https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222',
    title: 'Dance of the Vampires',
    artist: 'Scientist',
    album: 'Scientist Rids the World of the Evil Curse of the Vampires',
    duration_ms: 229000,
    image: '/v1/art/5.svg',
    service: 'library',
    reason: 'tagged #dub by you · 1981',
  },
  {
    uri: 'https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333',
    title: 'Pattern 1',
    artist: 'Moritz von Oswald Trio',
    album: 'Vertical Ascent',
    duration_ms: 312000,
    image: '/v1/art/6.svg',
    service: 'library',
    reason: 'tagged #dub-techno by Alice',
  },
  {
    uri: 'https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444',
    title: 'Do You Love My Music',
    artist: 'Horace Andy',
    album: 'In the Light',
    duration_ms: 215000,
    image: '/v1/art/7.svg',
    service: 'library',
    reason: 'tagged #dub by you · in your library',
  },
  {
    uri: 'https://musicbrainz.org/recording/55555555-5555-4555-8555-555555555555',
    title: 'Curly Dub',
    artist: 'The Upsetters',
    album: 'Super Ape',
    duration_ms: 255000,
    image: '/v1/art/8.svg',
    service: 'library',
    reason: 'tagged #dub by Alice · 1976',
  },
  {
    uri: 'https://musicbrainz.org/recording/66666666-6666-4666-8666-666666666666',
    title: 'Babylon Correction',
    artist: 'Deadbeat',
    album: 'Roots and Wire',
    duration_ms: 296000,
    image: '/v1/art/2.svg',
    service: 'library',
    reason: 'tagged #dub-techno · in your library',
  },
];

const PICKS_UPBEAT = [
  {
    uri: SEED_TRACK_B.canonical_uri,
    track_id: 2,
    title: SEED_TRACK_B.title,
    artist: 'Kiasmos',
    album: SEED_TRACK_B.album.title,
    duration_ms: 306000,
    image: '/v1/art/2.svg',
    service: 'library',
    reason: 'tagged #ambient-techno · in your library',
  },
  {
    uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777771',
    title: 'Open Eye Signal',
    artist: 'Jon Hopkins',
    album: 'Immunity',
    duration_ms: 469000,
    image: '/v1/art/6.svg',
    service: 'library',
    reason: 'tagged #electronic · 2013',
  },
  {
    uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777772',
    title: 'Glue',
    artist: 'Bicep',
    album: 'Bicep',
    duration_ms: 269000,
    image: '/v1/art/3.svg',
    service: 'library',
    reason: 'tagged #breakbeat by Alice',
  },
  {
    uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777773',
    title: 'Two Thousand and Seventeen',
    artist: 'Four Tet',
    album: 'New Energy',
    duration_ms: 252000,
    image: '/v1/art/7.svg',
    service: 'library',
    reason: 'tagged #electronic by you · 2017',
  },
  {
    uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777774',
    title: 'Says',
    artist: 'Nils Frahm',
    album: 'Spaces',
    duration_ms: 514000,
    image: '/v1/art/1.svg',
    service: 'library',
    reason: 'tagged #ambient · 2013',
  },
  {
    uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777775',
    title: 'Dayvan Cowboy',
    artist: 'Boards of Canada',
    album: 'The Campfire Headphase',
    duration_ms: 300000,
    image: '/v1/art/5.svg',
    service: 'library',
    reason: 'tagged #idm by Alice · 2005',
  },
  {
    uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777776',
    title: 'LesAlpx',
    artist: 'Floating Points',
    album: 'Crush',
    duration_ms: 281000,
    image: '/v1/art/4.svg',
    service: 'library',
    reason: 'tagged #electronic · 2019',
  },
  {
    uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777777',
    title: 'Emerald Rush',
    artist: 'Jon Hopkins',
    album: 'Singularity',
    duration_ms: 336000,
    image: '/v1/art/8.svg',
    service: 'library',
    reason: 'tagged #ambient-techno · 2018',
  },
];

const PICKS_CROSSOVER = [
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888881',
    title: 'Roots and Wire',
    artist: 'Deadbeat',
    album: 'Roots and Wire',
    duration_ms: 274000,
    image: '/v1/art/2.svg',
    service: 'library',
    reason: 'tagged #dub-techno by you · 2008',
  },
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888882',
    title: 'See Mi Yah',
    artist: 'Rhythm & Sound',
    album: 'See Mi Yah',
    duration_ms: 318000,
    image: '/v1/art/3.svg',
    service: 'library',
    reason: 'tagged #dub by Alice · 2005',
  },
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888883',
    title: 'Pattern 2',
    artist: 'Moritz von Oswald Trio',
    album: 'Vertical Ascent',
    duration_ms: 392000,
    image: '/v1/art/6.svg',
    service: 'library',
    reason: 'tagged #dub-techno by Alice',
  },
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888884',
    title: 'Thrown',
    artist: 'Kiasmos',
    album: 'Thrown EP',
    duration_ms: 480000,
    image: '/v1/art/2.svg',
    service: 'library',
    reason: 'tagged #ambient-techno · 2012',
  },
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888885',
    title: 'Looped',
    artist: 'Kiasmos',
    album: 'Kiasmos',
    duration_ms: 360000,
    image: '/v1/art/1.svg',
    service: 'library',
    reason: 'tagged #minimal · in your library',
  },
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888886',
    title: 'Skylarking',
    artist: 'Horace Andy',
    album: 'Skylarking',
    duration_ms: 210000,
    image: '/v1/art/7.svg',
    service: 'library',
    reason: 'tagged #roots by you · 1972',
  },
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888887',
    title: 'Three in One',
    artist: 'The Upsetters',
    album: 'Super Ape',
    duration_ms: 221000,
    image: '/v1/art/8.svg',
    service: 'library',
    reason: 'tagged #dub by Alice · 1976',
  },
  {
    uri: 'https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888888',
    title: 'Pattern 3',
    artist: 'Moritz von Oswald Trio',
    album: 'Vertical Ascent',
    duration_ms: 298000,
    image: '/v1/art/6.svg',
    service: 'library',
    reason: 'tagged #dub-techno · 2009',
  },
];

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. Off by default + Listener cannot see Settings > AI
    {
      const run = await fx.create(browser, 1280, {
        tracks: [SEED_TRACK_A],
        fixtures: {
          '/me': { body: { role: 'listener', key: 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy' } },
          '/ai/status': { body: { available: true, enabled: false, configured: false, model: '', running: false, disclosure: '' } },
        },
      });
      const { page: p } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      await fx.go(p, '/queue');
      const hidden = await p.evaluate(() => ['#askopen', '#h-ask', '#qask', '#qundo'].every((s) => !document.querySelector(s) || document.querySelector(s).hidden));
      check(hidden, '[off] Ask buttons and Undo are hidden when AI is not configured');
      await fx.go(p, '/settings');
      check(!(await p.$('#set-ai')), '[listener] Settings > AI is hidden from non-admin listeners');
      check(errors.length === 0, `[off/listener] no page errors (${errors.join('; ')})`);
      await run.context.close();
    }

    // 2. Phone mode Settings > AI sits inside "This device", stays local to phone
    {
      const run = await fx.create(browser, 412, {
        mobile: true,
        tracks: [SEED_TRACK_A],
        fixtures: {
          '/info': {
            body: {
              name: 'Phone', version: '0', mode: 'phone',
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
            },
          },
          '/ai/status': { body: { available: true, enabled: false, configured: false, model: '', running: false, disclosure: '' } },
          '/ai/settings': { body: { enabled: false, provider: 'openai_compatible', base_url: '', model: '', has_key: false, disclosure: 'Local key on this phone only.' } },
        },
      });
      const { page: p } = run;
      await fx.go(p, '/settings/ai');
      await p.waitForSelector('#set-ai #aiform', { timeout: 5000 });
      const phoneSet = await p.evaluate(() => {
        const el = document.querySelector('#set-ai');
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent,
          activeTab: document.querySelector('.set-tab.on, [data-tab].on, [aria-selected="true"]')?.textContent?.trim() || '',
          inView: r.top >= -4 && r.top < window.innerHeight,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      check(/stays on this phone/i.test(phoneSet.text) && phoneSet.inView && !phoneSet.overflow, `[412 phone] /settings/ai opens This device and scrolls Settings > AI into view (${JSON.stringify({ inView: phoneSet.inView, tab: phoneSet.activeTab })})`);
      await run.context.close();
    }

    // 3. Full owner workflow at 1280 and 412: Settings > AI + Test + address change warning,
    //    empty-queue Ask, non-empty Play now vs Add to end, Undo restoring position,
    //    follow-up, Stop, cut-off error, Save as collection, Keep it fresh.
    for (const [w, mobile] of [[1280, false], [412, true], [375, true]]) {
      const tag = `[${w}]`;
      let aiCfg = {
        enabled: false,
        provider: 'openai_compatible',
        base_url: 'http://127.0.0.1:11434/v1',
        model: 'llama3.2',
        has_key: true,
        disclosure: 'Sends your request, current queue, library summary, and matching song details (titles, artists, albums, years, lengths, and tags) to this AI server; never sends listening history, Pubky names, or Pubky keys.',
      };
      let savedColCalls = 0;
      let savedColBodies = [];
      let savedSmartCalls = 0;
      let savedSmartBodies = [];
      let askCalls = 0;
      let askMode = 'normal';
      let stopPosts = 0;
      let clearKeyPosts = 0;
      const zoneQueuePosts = [];
      let releaseSlowAsk = null;

      const run = await fx.create(browser, w, {
        mobile,
        realAudio: true,
        tracks: [SEED_TRACK_A, SEED_TRACK_B, SEED_TRACK_C],
        fixtures: {
          '/ai/status': { body: { available: true, enabled: false, configured: false, model: '', running: false, disclosure: aiCfg.disclosure } },
          '/ai/settings': { body: aiCfg },
        },
      });
      const { page: p } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));

      await p.route(/\/v1\/library\/tracks\/(\d+)\/file/, async (route) => {
        const m = new URL(route.request().url()).pathname.match(/tracks\/(\d+)\/file/);
        const buf = m && m[1] === '2' ? WAV_306 : WAV_198;
        const range = route.request().headers().range || '';
        const rm = /bytes=(\d+)-(\d*)/.exec(range);
        const start = rm ? Number(rm[1]) : 0;
        const end = rm && rm[2] ? Math.min(Number(rm[2]), buf.length - 1) : buf.length - 1;
        return route.fulfill({
          status: rm ? 206 : 200,
          contentType: 'audio/wav',
          headers: {
            'accept-ranges': 'bytes',
            'content-length': String(end - start + 1),
            ...(rm ? { 'content-range': `bytes ${start}-${end}/${buf.length}` } : {}),
          },
          body: buf.subarray(start, end + 1),
        });
      });

      await p.route('**/v1/art/**', async (route) => {
        const m = new URL(route.request().url()).pathname.match(/\/(\d+)\.svg$/);
        const svg = COVERS[(m && m[1]) || '1'] || COVERS['1'];
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg });
      });

      await p.route('**/v1/ai/**', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const m = req.method();
        if (url.pathname === '/v1/ai/status') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              available: true,
              enabled: aiCfg.enabled,
              configured: aiCfg.enabled && !!aiCfg.base_url && !!aiCfg.model,
              provider: aiCfg.enabled ? aiCfg.provider : null,
              model: aiCfg.enabled ? aiCfg.model : '',
              running: false,
              disclosure: aiCfg.disclosure,
            }),
          });
        }
        if (url.pathname === '/v1/ai/settings' && m === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(aiCfg) });
        }
        if (url.pathname === '/v1/ai/settings' && m === 'PUT') {
          const b = JSON.parse(req.postData() || '{}');
          if (b.clear_key) clearKeyPosts++;
          aiCfg = {
            ...aiCfg,
            enabled: b.enabled ?? aiCfg.enabled,
            provider: b.provider ?? aiCfg.provider,
            base_url: b.base_url ?? aiCfg.base_url,
            model: b.model ?? aiCfg.model,
            has_key: b.clear_key ? false : (b.api_key ? true : aiCfg.has_key),
          };
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(aiCfg) });
        }
        if (url.pathname === '/v1/ai/test') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, message: 'Connected (24 ms).', latency_ms: 24 }),
          });
        }
        if (url.pathname === '/v1/ai/stop') {
          stopPosts++;
          if (releaseSlowAsk) releaseSlowAsk();
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stopped: true }) });
        }
        if (url.pathname === '/v1/ai/ask') {
          askCalls++;
          const body = JSON.parse(req.postData() || '{}');
          if (askMode === 'cutoff') {
            return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'The AI answer was cut off before it finished.' }) });
          }
          if (askMode === 'wait_stop') {
            await new Promise((res) => { releaseSlowAsk = res; setTimeout(res, 3000); });
            return route.fulfill({ status: 408, contentType: 'application/json', body: JSON.stringify({ error: 'Stopped.' }) });
          }
          const isFollowup = /upbeat|faster/i.test(body.prompt || '');
          const isCrossover = /crossover/i.test(body.prompt || '');
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: isCrossover
                ? 'Warm dub basslines alongside atmospheric electronics.'
                : isFollowup
                  ? 'Shifted toward melodic electronics.'
                  : 'Deep late-night dub from your library.',
              title_suggestion: isCrossover ? 'Dub Crossovers' : isFollowup ? 'Midnight Electronic' : 'Midnight Dub',
              picks: isCrossover ? PICKS_CROSSOVER : isFollowup ? PICKS_UPBEAT : PICKS_DUB,
              dropped_count: isFollowup || isCrossover ? 0 : 1,
              suggested_rules: { tags: ['dub'], reach: body.reach || 'me', match: 'any', limit: 25 },
            }),
          });
        }
        return route.fallback();
      });

      await p.route('**/v1/zones/browser/queue', async (route) => {
        if (route.request().method() === 'POST') {
          zoneQueuePosts.push(JSON.parse(route.request().postData() || '{}'));
        }
        return route.fallback();
      });
      await p.route('**/v1/playlists/from-queue', async (route) => {
        savedColCalls++;
        savedColBodies.push(JSON.parse(route.request().postData() || '{}'));
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            playlist: {
              summary: { id: 'p-ai-1', name: 'Midnight Dub', visibility: 'private', count: 2 },
              items: [],
            },
            skipped: [],
          }),
        });
      });
      await p.route('**/v1/smart', async (route) => {
        if (route.request().method() === 'POST') {
          savedSmartCalls++;
          savedSmartBodies.push(JSON.parse(route.request().postData() || '{}'));
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ id: 's-ai-1', name: 'Midnight Dub' }),
          });
        }
        return route.fallback();
      });

      // Settings > This node > AI setup + address change key note + Test + Save + Remove key + Switch
      await fx.go(p, '/settings/node');
      await p.waitForSelector('#set-ai', { timeout: 5000 });
      await p.fill('#aiurl', 'https://example.invalid/v1');
      const noteShown = await p.evaluate(() => {
        const n = document.querySelector('#aikeynote');
        return n && !n.hidden && /enter the API key again/i.test(n.textContent || '');
      });
      check(noteShown, `${tag} changing server address reminds admin to re-enter saved key`);
      await p.fill('#aiurl', 'http://127.0.0.1:11434/v1');
      await p.click('#aitest');
      await p.waitForFunction(() => /Connected/.test(document.querySelector('#aitestout')?.textContent || ''), null, { timeout: 3000 });
      check(true, `${tag} Test button verifies server and displays connection status`);
      await p.click('#aiclear');
      await p.waitForFunction(() => !document.querySelector('#aiclear'), null, { timeout: 3000 });
      check(clearKeyPosts === 1, `${tag} Remove key button clears stored key (${clearKeyPosts})`);
      await p.click('#aisave');
      await sleep(100);
      await p.click('#aiswitch');
      await p.waitForFunction(() => !document.querySelector('#h-ask')?.hidden || !document.querySelector('#askopen')?.hidden, null, { timeout: 4000 });
      check(true, `${tag} Enabling AI reveals Ask buttons`);
      if (w === 1280) {
        await p.evaluate(() => {
          document.querySelectorAll('.toast').forEach((t) => t.remove());
          document.querySelector('#set-ai')?.scrollIntoView({ block: 'center' });
        });
        await sleep(80);
        await p.screenshot({ path: path.join(SHOTS, `pr1-settings-${w}.png`) });
      }

      // Open Ask from Home via SPA navigation -> empty queue auto-fills
      await p.click(mobile ? '[data-bnav="home"]' : '[data-view="home"]');
      await p.waitForSelector('#h-ask:not([hidden])', { timeout: 5000 });
      await p.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await p.click('#h-ask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      const initPhFit = await p.evaluate(() => {
        const el = document.querySelector('#aiinput');
        if (!el) return { fits: false, ph: '', textW: 0, boxW: 0 };
        const cs = getComputedStyle(el);
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const textW = Math.ceil(ctx.measureText(el.placeholder || '').width);
        const boxW = Math.floor(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
        return { fits: textW <= boxW, ph: el.placeholder, textW, boxW };
      });
      check(initPhFit.fits, `${tag} initial Ask hint fits input width (${initPhFit.textW} <= ${initPhFit.boxW} for "${initPhFit.ph}")`);
      await p.click('[data-aireach="following"]');
      await p.fill('#aiinput', 'rainy midnight dub');
      await p.click('#aisubmit');
      await p.waitForSelector('.ai-pick-row', { timeout: 5000 });
      await p.waitForFunction(() => [...document.querySelectorAll('.ai-dialog .ai-pick-row img.thumb')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 4000 }).catch(() => {});
      if (mobile) {
        const hitSave = await p.evaluate(() => ['#aisavecol', '#aisavesmart'].every((sel) => {
          const btn = document.querySelector(sel);
          if (!btn) return false;
          btn.scrollIntoView({ block: 'center', inline: 'center' });
          const r = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !!hit && (hit === btn || btn.contains(hit));
        }));
        check(hitSave, `${tag} #aisavecol and #aisavesmart are uncovered at elementFromPoint`);
      }
      const askUi = await p.evaluate(() => ({
        count: document.querySelectorAll('.ai-pick-row').length,
        covers: document.querySelectorAll('.ai-pick-row .thumbwrap img.thumb').length,
        coversLoaded: [...document.querySelectorAll('.ai-pick-row .thumbwrap img.thumb')].filter((i) => i.complete && i.naturalWidth > 0).length,
        queueToastCount: [...document.querySelectorAll('.toast')].filter((t) => /Queued|Added|Undo/i.test(t.textContent || '')).length,
        headVisible: (() => {
          const r = document.querySelector('.ai-dialog .ai-head')?.getBoundingClientRect();
          return !!r && r.top >= 0 && r.bottom <= window.innerHeight;
        })(),
        undoInSaveRow: !!document.querySelector('.ai-save-row #aiundo'),
        undoAfterFill: (document.querySelector('#aiundo')?.textContent || '').trim(),
        followPhFit: (() => {
          const el = document.querySelector('#aiinput');
          if (!el) return { fits: false, ph: '', textW: 0, boxW: 0 };
          const cs = getComputedStyle(el);
          const ctx = document.createElement('canvas').getContext('2d');
          ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          const textW = Math.ceil(ctx.measureText(el.placeholder || '').width);
          const boxW = Math.floor(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
          return { fits: textW <= boxW, ph: el.placeholder, textW, boxW };
        })(),
        askedShown: /rainy midnight dub/i.test(document.querySelector('.ai-dialog')?.textContent || ''),
        playNowBtn: !!document.querySelector('#aiplaynow'),
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        text: document.querySelector('#airesult')?.textContent || '',
      }));
      check(askUi.count === 8 && !askUi.playNowBtn, `${tag} Empty queue auto-fills directly without asking Play now vs Add (${askUi.count} rows)`);
      check(askUi.covers === 8 && askUi.coversLoaded === 8, `${tag} Ask rows show loaded covers (${askUi.coversLoaded}/${askUi.covers})`);
      check(askUi.queueToastCount === 0, `${tag} No queue toast over open Ask dialog (${askUi.queueToastCount})`);
      check(!/left out|not shown/i.test(askUi.text), `${tag} No unplayable/dropped count clutter in Ask reply`);
      check(askUi.headVisible, `${tag} Ask header and close button stay visible`);
      check(!askUi.undoInSaveRow, `${tag} Undo is separated from Save row`);
      check(askUi.undoAfterFill === 'Undo', `${tag} Filled queue shows plain Undo (${askUi.undoAfterFill})`);
      check(askUi.followPhFit.fits, `${tag} follow-up Ask hint fits input width (${askUi.followPhFit.textW} <= ${askUi.followPhFit.boxW} for "${askUi.followPhFit.ph}")`);
      check(askUi.askedShown, `${tag} Asked prompt stays visible in Ask dialog`);
      check(askUi.text.includes('Augustus Pablo') && !askUi.overflow, `${tag} Ask shows artist/reason and fits without horizontal overflow`);
      await p.screenshot({ path: path.join(SHOTS, `pr1-ask-${w}.png`) });

      // Save as collection & Keep it fresh stay inside dialog status line (no toasts over open dialog)
      await p.click('#aisavecol');
      await p.waitForFunction(() => /Saved private collection/.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      const undoAfterSave = await p.evaluate(() => (document.querySelector('#aiundo')?.textContent || '').trim());
      const openColAfterSave = await p.evaluate(() => (document.querySelector('#aiopencol')?.textContent || '').trim());
      check(undoAfterSave === 'Undo last queue change', `${tag} After Save as collection, button says Undo last queue change (${undoAfterSave})`);
      check(openColAfterSave === 'Open collection', `${tag} After Save as collection, Open collection button shows (${openColAfterSave})`);
      await p.click('#aisavesmart');
      await p.waitForFunction(() => /Saved “Midnight Dub”\. It stays up to date\./.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      const undoAfterSmart = await p.evaluate(() => (document.querySelector('#aiundo')?.textContent || '').trim());
      const openSmartAfterSave = await p.evaluate(() => (document.querySelector('#aiopensmart')?.textContent || '').trim());
      check(undoAfterSmart === 'Undo last queue change', `${tag} After Keep it fresh, button says Undo last queue change (${undoAfterSmart})`);
      check(openSmartAfterSave === 'Open collection', `${tag} After Keep it fresh, Open collection button shows (${openSmartAfterSave})`);
      const toastDuringSaves = await p.evaluate(() => document.querySelectorAll('.toast').length);
      check(savedColCalls === 1 && savedSmartCalls === 1 && toastDuringSaves === 0, `${tag} Save as collection (${savedColCalls}) and Keep it fresh (${savedSmartCalls}) show in-dialog status with no toast (${toastDuringSaves})`);

      // Follow-up tweak on non-empty queue shows Play now / Add to end and clears saved Open button
      await p.fill('#aiinput', 'more upbeat melodic');
      await p.click('#aisubmit');
      await p.waitForFunction(() => /Kiasmos/.test(document.querySelector('#airesult')?.textContent || ''), null, { timeout: 4000 });
      check(!(await p.$('#aiopencol')) && !(await p.$('#aiopensmart')), `${tag} Follow-up clears previous Open collection button`);
      await p.waitForSelector('#aiplaynow', { timeout: 4000 });
      await p.click('#aiplaynow');
      await p.waitForFunction(() => /Queued 8 songs/.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      check(askCalls >= 2, `${tag} Follow-up updates picks (${askCalls} asks)`);

      // Close Ask, navigate to Queue inside the SPA (keeps per-zone Undo), verify steady playback & zero toast
      await p.click('.ai-dialog [data-close]');
      if (!mobile) {
        await p.click('#np .np-art, #np .np-text', { position: { x: 12, y: 12 } });
        await p.waitForSelector('#npq, #npqfull', { timeout: 4000 });
        await p.click('#npq, #npqfull');
      } else {
        await p.evaluate(() => {
          window.history.pushState({ v: 'queue' }, '', '/queue');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'queue' } }));
        });
      }
      await p.waitForSelector('#qundo', { timeout: 4000 });
      check(!(await p.locator('#qundo').isHidden()), `${tag} Queue page shows Undo after AI queue change`);
      if (w === 1280 || w === 412) {
        await p.waitForFunction(() => {
          const pl = document.querySelector('.player')?.textContent || '';
          return /Blurred/i.test(pl) && /5:06/.test(pl) && !/Starting on/i.test(pl);
        }, null, { timeout: 4000 }).catch(() => {});
        await sleep(120);
        await p.screenshot({ path: path.join(SHOTS, w === 1280 ? `pr1-queue-undo-${w}.png` : `pr1-queue-${w}.png`) });
      }

      // Now queue is non-empty (Blurred 8-track queue): second prompt with own list & explicit "Undo last queue change"
      await p.click('#qask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.fill('#aiinput', 'more dub and electronic crossovers');
      await p.click('#aisubmit');
      await p.waitForSelector('#aiplaynow', { timeout: 4000 });
      const existingUndoText = await p.locator('#aiundo').textContent();
      check(existingUndoText?.trim() === 'Undo last queue change' && !!(await p.$('#aiaddend')), `${tag} Non-empty queue labels Undo clearly (${existingUndoText}) and offers Play now / Add to end`);
      if (w === 412) {
        await p.screenshot({ path: path.join(SHOTS, 'pr1-ask-existing-412.png') });
      }
      await p.click('#aiaddend');
      await sleep(100);
      await p.click('#aisavecol');
      await sleep(100);
      const lastColBody = savedColBodies[savedColBodies.length - 1] || {};
      check(Array.isArray(lastColBody.uris) && !lastColBody.zone, `${tag} Save as collection after Add to end sends picked URIs only, never whole zone queue`);

      // Cut-off error leaves queue untouched
      askMode = 'cutoff';
      await p.fill('#aiinput', 'broken request');
      await p.click('#aisubmit');
      await p.waitForFunction(() => /cut off/i.test(document.querySelector('#aierr')?.textContent || ''), null, { timeout: 4000 });
      check(true, `${tag} Cut-off AI error shows clear message without breaking dialog`);

      // Stop in-flight Ask
      askMode = 'wait_stop';
      await p.fill('#aiinput', 'very slow ask');
      await p.click('#aisubmit');
      await p.waitForSelector('#aistop:not([hidden])', { timeout: 3000 });
      await p.click('#aistop');
      await p.waitForFunction(() => /Stopped/i.test(document.querySelector('#aierr')?.textContent || ''), null, { timeout: 3000 });
      check(stopPosts >= 1, `${tag} Stop button aborts request and notifies /v1/ai/stop`);
      await p.click('.ai-dialog [data-close]');

      // Undo restores previous queue & clears itself
      await p.waitForSelector('#qundo:not([hidden])', { timeout: 4000 });
      const rowsBeforeUndo = await p.locator('[data-qrow]').count();
      await p.click('#qundo');
      await sleep(150);
      const rowsAfterUndo = await p.locator('[data-qrow]').count();
      const undoHidden = await p.locator('#qundo').isHidden();
      check(rowsAfterUndo < rowsBeforeUndo && undoHidden, `${tag} Undo restores previous queue (${rowsBeforeUndo} -> ${rowsAfterUndo}) and clears itself`);

      // Re-opening Ask after Undo elsewhere must not keep stale queueNote
      await p.click('#qask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      const staleNoteAfterExternalUndo = await p.evaluate(() => document.querySelector('.ai-queue-status')?.textContent?.trim() || '');
      check(!staleNoteAfterExternalUndo, `${tag} External Undo clears Ask dialog queueNote (${staleNoteAfterExternalUndo})`);
      await p.click('.ai-dialog [data-close]');

      check(errors.length === 0, `${tag} no uncaught page errors (${errors.join('; ')})`);
      await run.context.close();
    }

    // 4. Narrow phone, 200% text zoom, landscape, Undo touch target, keyboard focus preservation,
    //    and touch Stop focus (never popping the soft keyboard on finger tap).
    const mountSimpleAsk = async (p, onAsk) => {
      let releaseStop = null;
      await p.route(/\/v1\/library\/tracks\/(\d+)\/file/, (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV_198 }));
      await p.route('**/v1/art/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: COVERS['1'] }));
      await p.route('**/v1/ai/**', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === '/v1/ai/stop') {
          if (releaseStop) releaseStop();
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stopped: true }) });
        }
        if (url.pathname === '/v1/ai/ask') {
          const body = JSON.parse(req.postData() || '{}');
          if (onAsk) {
            const held = await onAsk(body, (fn) => { releaseStop = fn; });
            if (held) return route.fulfill(held);
          }
          const follow = /upbeat/i.test(body.prompt || '');
          const picks = follow
            ? PICKS_UPBEAT.map((it, i) => (i === 1 ? { ...it, reason: 'tagged #progressivedubtechno · in your library' } : it))
            : PICKS_DUB;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: follow ? 'Shifted toward melodic electronics.' : 'Deep late-night dub from your library.',
              title_suggestion: follow ? 'Midnight Electronic' : 'Midnight Dub',
              picks,
              dropped_count: 0,
              suggested_rules: { tags: ['dub'], reach: body.reach || 'me', match: 'any', limit: 25 },
            }),
          });
        }
        return route.fallback();
      });
      await p.route('**/v1/playlists/from-queue', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ playlist: { summary: { id: 'p-ai-4', name: 'Midnight Dub', visibility: 'private', count: 2 }, items: [] }, skipped: [] }),
      }));
      await p.route('**/v1/smart', (route) => route.request().method() === 'POST'
        ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 's-ai-4', name: 'Midnight Dub' }) })
        : route.fallback());
    };

    const AI_READY = {
      available: true, enabled: true, configured: true, provider: 'openai_compatible', model: 'llama3.2', running: false,
      disclosure: 'Local key on this phone only.',
    };

    for (const [vw, vh, zoom] of [[320, 568, 1], [320, 568, 2], [360, 740, 2], [568, 320, 1]]) {
      const ztag = `[phone ${vw}x${vh} zoom=${zoom}]`;
      const run = await fx.create(browser, vw, {
        mobile: true,
        realAudio: true,
        tracks: [SEED_TRACK_A, SEED_TRACK_B, SEED_TRACK_C],
        fixtures: { '/ai/status': { body: AI_READY } },
      });
      const { page: p } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      await p.setViewportSize({ width: vw, height: vh });
      await mountSimpleAsk(p);
      await fx.go(p, '/home');
      await p.waitForSelector('#h-ask:not([hidden])', { timeout: 5000 });
      if (zoom !== 1) await textZoom(p, zoom);
      await p.click('#h-ask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.fill('#aiinput', 'rainy midnight dub');
      await p.click('#aisubmit');
      await p.waitForSelector('.ai-pick-row', { timeout: 4000 });
      // Second ask while queue is non-empty shows Play now / Add to end + Picks + Undo + Save row together
      await p.fill('#aiinput', 'more upbeat melodic');
      await p.click('#aisubmit');
      await p.waitForSelector('#aiplaynow', { timeout: 4000 });

      const metrics = await p.evaluate(() => {
        const dlg = document.querySelector('dialog[open].ai-dialog');
        if (!dlg) return { ok: false, why: 'dialog missing' };
        const cs = getComputedStyle(dlg);
        const ids = ['aiinput', 'aisubmit', 'aiplaynow', 'aiaddend', 'aiundo', 'aisavename', 'aisavecol', 'aisavesmart'];
        const rects = {};
        const hitErrors = [];
        for (const id of ids) {
          const el = document.getElementById(id);
          if (!el) { hitErrors.push(`${id}:missing`); continue; }
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          rects[id] = { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) };
          if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
            hitErrors.push(`${id}:clipped(${Math.round(r.top)}..${Math.round(r.bottom)} in 0..${window.innerHeight}, ${Math.round(r.left)}..${Math.round(r.right)} in 0..${window.innerWidth})`);
            continue;
          }
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!hit || (hit !== el && !el.contains(hit))) {
            hitErrors.push(`${id}:covered-by(${hit ? hit.tagName + '#' + hit.id + '.' + hit.className : 'null'})`);
          }
        }
        dlg.scrollTop = dlg.scrollHeight;
        const pickRows = [...document.querySelectorAll('.ai-pick-row')];
        const reasonClear = pickRows.length > 0 && pickRows.every((row) => {
          const reasonEl = row.querySelector('.ai-pick-reason');
          const durEl = row.querySelector(':scope > .muted.small');
          return !reasonEl || (reasonEl.scrollWidth <= reasonEl.clientWidth + 0.5 && (!durEl || reasonEl.getBoundingClientRect().right <= durEl.getBoundingClientRect().left + 0.5));
        });
        const noReachOverlap = ['aiundo', 'aisavecol', 'aisavesmart'].every((id) => {
          const el = document.getElementById(id);
          return !el || getComputedStyle(el, '::before').content === 'none';
        });
        return {
          ok: hitErrors.length === 0,
          overflowY: cs.overflowY,
          dlgScrollW: dlg.scrollWidth,
          dlgClientW: dlg.clientWidth,
          docScrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          reasonClear,
          noReachOverlap,
          rects,
          hitErrors,
        };
      });
      check(metrics.overflowY === 'auto' || metrics.overflowY === 'scroll', `${ztag} Ask dialog scrolls vertically (${metrics.overflowY})`);
      check(metrics.dlgScrollW <= metrics.dlgClientW && metrics.docScrollW <= metrics.innerW, `${ztag} Ask dialog fits width without horizontal overflow (${metrics.dlgScrollW}/${metrics.dlgClientW}, doc ${metrics.docScrollW}/${metrics.innerW})`);
      check(metrics.reasonClear, `${ztag} all Ask pick reasons wrap clear of duration column`);
      check(metrics.noReachOverlap, `${ztag} Ask action buttons drop overlapping ::before touch reach`);
      check(metrics.ok, `${ztag} all Ask controls scroll cleanly into view (${metrics.hitErrors.join('; ')})`);
      for (const id of ['aisubmit', 'aiplaynow', 'aiaddend', 'aiundo', 'aisavecol', 'aisavesmart']) {
        const h = metrics.rects[id]?.h || 0;
        check(h >= 44, `${ztag} #${id} touch height >= 44px (${h}px)`);
      }
      await p.click('#aisavesmart');
      await p.waitForFunction(() => /It stays up to date/.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      const savedSmartBtnMetrics = await p.evaluate(() => {
        const b = document.getElementById('aiopensmart');
        const dlg = document.querySelector('dialog[open].ai-dialog');
        if (!b || !dlg) return null;
        b.scrollIntoView({ block: 'center', inline: 'center' });
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          h: Math.round(r.height),
          uncovered: !!hit && (hit === b || b.contains(hit)),
          overflow: dlg.scrollWidth > dlg.clientWidth || document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      check(!!savedSmartBtnMetrics && savedSmartBtnMetrics.h >= 44 && savedSmartBtnMetrics.uncovered && !savedSmartBtnMetrics.overflow, `${ztag} #aiopensmart is >= 44px, uncovered, and fits width (${JSON.stringify(savedSmartBtnMetrics)})`);
      await p.screenshot({ path: path.join(SHOTS, `after-${vw}x${vh}-z${zoom}-ai-ask.png`) });
      check(errors.length === 0, `${ztag} no page errors (${errors.join('; ')})`);
      await run.context.close();
    }

    // 5. Keyboard focus preservation across Ask -> Stop -> Play now -> Save -> Undo, plus touch Stop
    {
      const ktag = '[focus 360x740]';
      let askDelayMode = 'hold';
      let releaseAsk = null;
      const run = await fx.create(browser, 360, {
        mobile: true,
        realAudio: true,
        tracks: [SEED_TRACK_A, SEED_TRACK_B, SEED_TRACK_C],
        fixtures: { '/ai/status': { body: AI_READY } },
      });
      const { page: p } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      await p.setViewportSize({ width: 360, height: 740 });
      await mountSimpleAsk(p, async (_body, setStopRelease) => {
        if (askDelayMode === 'hold') {
          await new Promise((r) => { releaseAsk = r; setTimeout(r, 4000); });
        } else if (askDelayMode === 'wait_stop') {
          await new Promise((r) => { setStopRelease(r); setTimeout(r, 4000); });
          return { status: 408, contentType: 'application/json', body: JSON.stringify({ error: 'Stopped.' }) };
        }
        return null;
      });
      await fx.go(p, '/home');
      await p.waitForSelector('#h-ask:not([hidden])', { timeout: 5000 });
      await p.click('#h-ask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });

      // Keyboard submit on #aisubmit moves focus to #aistop while running, then back to #aisubmit
      await p.fill('#aiinput', 'rainy midnight dub');
      await p.focus('#aisubmit');
      await p.keyboard.press('Enter');
      await p.waitForSelector('#aistop:not([hidden])', { timeout: 3000 });
      const activeWhileAsk = await p.evaluate(() => document.activeElement?.id || '');
      check(activeWhileAsk === 'aistop', `${ktag} hiding Ask button moves keyboard focus to Stop (${activeWhileAsk})`);
      if (releaseAsk) releaseAsk();
      await p.waitForSelector('#aisubmit:not([hidden])', { timeout: 4000 });
      const activeAfterAsk = await p.evaluate(() => document.activeElement?.id || '');
      check(activeAfterAsk === 'aisubmit', `${ktag} finishing Ask moves focus back to Ask instead of body (${activeAfterAsk})`);

      // Second ask when queue is filled -> #aiplaynow -> #aiundo -> #aisavecol -> #aisavesmart -> #aiundo
      askDelayMode = 'instant';
      await p.fill('#aiinput', 'more upbeat melodic');
      await p.focus('#aisubmit');
      await p.keyboard.press('Enter');
      await p.waitForSelector('#aiplaynow', { timeout: 4000 });

      await p.focus('#aiplaynow');
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => /Queued 8 songs/.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      const activeAfterPlay = await p.evaluate(() => document.activeElement?.id || '');
      check(activeAfterPlay === 'aiundo', `${ktag} Play now moves focus to Undo after redraw (${activeAfterPlay})`);

      await p.focus('#aisavecol');
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => /Saved private collection/.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      const activeAfterSaveCol = await p.evaluate(() => document.activeElement?.id || '');
      check(activeAfterSaveCol === 'aisavecol', `${ktag} Save as collection keeps focus on button after redraw (${activeAfterSaveCol})`);

      await p.focus('#aisavesmart');
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => /It stays up to date/.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      const activeAfterSaveSmart = await p.evaluate(() => document.activeElement?.id || '');
      check(activeAfterSaveSmart === 'aisavesmart', `${ktag} Keep it fresh keeps focus on button after redraw (${activeAfterSaveSmart})`);

      await p.focus('#aiundo');
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => /Restored/.test(document.querySelector('.ai-queue-status')?.textContent || ''), null, { timeout: 3000 });
      const activeAfterUndo = await p.evaluate(() => {
        const a = document.activeElement;
        return a ? { id: a.id, inDlg: !!document.querySelector('dialog[open].ai-dialog')?.contains(a) } : { id: '', inDlg: false };
      });
      check(activeAfterUndo.inDlg && activeAfterUndo.id !== '', `${ktag} Undo keeps focus inside dialog (${activeAfterUndo.id})`);

      // On 360x740 phone after scrolling to bottom action, a failed Save as collection scrolls #aierr into view
      const failSaveRoute = (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'phone save failed' }) });
      await p.route('**/v1/playlists/from-queue', failSaveRoute);
      await p.locator('#aisavecol').scrollIntoViewIfNeeded();
      await p.click('#aisavecol');
      await p.waitForSelector('#aierr:not([hidden])', { timeout: 2000 }).catch(() => {});
      const phoneErrView = await p.evaluate(() => {
        const err = document.querySelector('#aierr');
        const dlg = document.querySelector('dialog[open].ai-dialog');
        const er = err ? err.getBoundingClientRect() : null;
        const dr = dlg ? dlg.getBoundingClientRect() : null;
        return {
          hidden: !err || !!err.hidden,
          text: err?.textContent?.trim() || '',
          inView: !!(er && dr && er.top >= Math.max(0, dr.top - 1) && er.bottom <= Math.min(innerHeight, dr.bottom) + 1),
        };
      });
      check(!phoneErrView.hidden && /phone save failed/.test(phoneErrView.text) && phoneErrView.inView, `${ktag} failed Save as collection scrolls #aierr into view (${JSON.stringify(phoneErrView)})`);
      await p.unroute('**/v1/playlists/from-queue', failSaveRoute);

      // Phone touch tap on Stop must NOT focus #aiinput (would raise soft keyboard)
      askDelayMode = 'wait_stop';
      await p.fill('#aiinput', 'slow ask');
      await p.click('#aisubmit');
      await p.waitForSelector('#aistop:not([hidden])', { timeout: 3000 });
      await p.tap('#aistop');
      await p.waitForFunction(() => /Stopped/.test(document.querySelector('#aierr')?.textContent || ''), null, { timeout: 3000 });
      const activeAfterTouchStop = await p.evaluate(() => document.activeElement?.id || '');
      check(activeAfterTouchStop === 'aisubmit', `${ktag} phone touch tap on Stop keeps focus off text input (${activeAfterTouchStop})`);

      // Keyboard Stop (phone with hardware keyboard / desktop) DOES focus #aiinput to edit prompt
      await p.fill('#aiinput', 'slow ask 2');
      await p.focus('#aisubmit');
      await p.keyboard.press('Enter');
      await p.waitForSelector('#aistop:not([hidden])', { timeout: 3000 });
      await p.focus('#aistop');
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => /Stopped/.test(document.querySelector('#aierr')?.textContent || ''), null, { timeout: 3000 });
      const activeAfterKeyStop = await p.evaluate(() => document.activeElement?.id || '');
      check(activeAfterKeyStop === 'aiinput', `${ktag} keyboard press on Stop focuses prompt input (${activeAfterKeyStop})`);

      check(errors.length === 0, `${ktag} no page errors (${errors.join('; ')})`);
      await run.context.close();
    }

    // 6. Clicking Open collection from Ask navigates directly to the new collection / smart collection,
    //    Keep it fresh refreshes /collections behind the dialog, and closing while saving shows a toast action.
    {
      const otag = '[open-saved 1280]';
      let smartList = [];
      let playlistsList = [{ ...fx.summary, items: 4 }];
      let releaseHoldSave = null;
      let failSaveSmart = false;
      let failSaveCol = false;
      const run = await fx.create(browser, 1280, {
        realAudio: true,
        tracks: [SEED_TRACK_A, SEED_TRACK_B, SEED_TRACK_C],
        fixtures: {
          '/ai/status': { body: AI_READY },
          '/playlists/p-ai-6': {
            body: {
              summary: { id: 'p-ai-6', name: 'Midnight Dub', items: 1, tracks_only: true, visibility: 'private', synced: true },
              entries: [{ kind: 'track', uri: SEED_TRACK_A.canonical_uri }],
              local_tracks: [],
            },
          },
          '/playlists/p-ai-6/play-from': {
            body: { order: { order: ['library'], services: [] }, items: [{ index: 0, uri: SEED_TRACK_A.canonical_uri, title: SEED_TRACK_A.title, artist: 'Augustus Pablo', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
          },
          '/smart/s-ai-6': { body: { id: 's-ai-6', name: 'Midnight Dub', tags: ['dub'], reach: 'me', match: 'any', items: 1 } },
          '/smart/s-ai-6/tracks': {
            body: {
              playlist: { id: 's-ai-6', name: 'Midnight Dub', tags: ['dub'], reach: 'me', match: 'any', items: 1 },
              items: [{ uri: SEED_TRACK_A.canonical_uri, title: SEED_TRACK_A.title, artist: 'Augustus Pablo', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }],
              matched: 1,
              partial: false,
            },
          },
        },
      });
      const { page: p } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      await p.route(/\/v1\/library\/tracks\/(\d+)\/file/, (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV_198 }));
      await p.route('**/v1/art/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: COVERS['1'] }));
      await p.route('**/v1/ai/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/v1/ai/ask') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: 'Deep late-night dub.',
              title_suggestion: 'Midnight Dub',
              picks: PICKS_DUB.slice(0, 2),
              dropped_count: 0,
              suggested_rules: { tags: ['dub'], reach: 'me', match: 'any', limit: 25 },
            }),
          });
        }
        return route.fallback();
      });
      await p.route('**/v1/smart', async (route) => {
        if (route.request().method() === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(smartList) });
        }
        if (route.request().method() === 'POST') {
          if (failSaveSmart) {
            return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'smart save failed' }) });
          }
          smartList = [{ id: 's-ai-6', name: 'Midnight Dub', tags: ['dub'], reach: 'me', items: 1, covers: [] }];
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 's-ai-6', name: 'Midnight Dub' }) });
        }
        return route.fallback();
      });
      await p.route('**/v1/playlists', async (route) => {
        if (route.request().method() === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(playlistsList) });
        }
        return route.fallback();
      });
      await p.route('**/v1/playlists/from-queue', async (route) => {
        if (releaseHoldSave) await new Promise((res) => { const old = releaseHoldSave; releaseHoldSave = () => { old(); res(); }; });
        if (failSaveCol) {
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'collection save failed' }) });
        }
        const summary = { id: 'p-ai-6', name: 'Midnight Dub', visibility: 'private', items: 2, count: 2 };
        playlistsList = [summary, ...playlistsList.filter((x) => x.id !== summary.id)];
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ playlist: { summary, items: [] }, skipped: [] }),
        });
      });

      await fx.go(p, '/collections');
      await p.waitForSelector('#plnew', { timeout: 4000 });
      await p.click('#askopen');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.fill('#aiinput', 'rainy midnight dub');
      await p.click('#aisubmit');
      await p.waitForSelector('#aisavecol', { timeout: 4000 });
      await p.click('#aisavecol');
      await p.waitForSelector('#aiopencol', { timeout: 3000 });
      await p.waitForFunction(() => /Midnight Dub/.test(document.querySelector('#pllist')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
      const refreshedColCollections = await p.evaluate(() => /Midnight Dub/.test(document.querySelector('#pllist')?.textContent || ''));
      check(refreshedColCollections, `${otag} Save as collection refreshes Collections behind the open Ask dialog`);
      await p.click('#aisavesmart');
      await p.waitForSelector('#aiopensmart', { timeout: 3000 });
      await p.waitForFunction(() => /Midnight Dub/.test(document.querySelector('#plsmart')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
      const refreshedCollections = await p.evaluate(() => /Midnight Dub/.test(document.querySelector('#plsmart')?.textContent || ''));
      check(refreshedCollections, `${otag} Keep it fresh refreshes Collections behind the open Ask dialog`);
      await p.click('#aiopensmart');
      await p.waitForFunction(() => location.pathname === '/smart/s-ai-6' && !document.querySelector('dialog[open].ai-dialog'), null, { timeout: 3000 }).catch(() => {});
      check(await p.evaluate(() => location.pathname === '/smart/s-ai-6' && !document.querySelector('dialog[open].ai-dialog')), `${otag} Open collection from Keep it fresh closes dialog and opens /smart/s-ai-6`);

      await p.click('#askopen');
      await p.waitForSelector('#aisavecol', { timeout: 4000 });
      failSaveCol = true;
      await p.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await p.click('#aisavecol');
      await p.waitForSelector('#aierr:not([hidden])', { timeout: 2000 }).catch(() => {});
      const saveColErr = await p.evaluate(() => ({
        errHidden: !!document.querySelector('#aierr')?.hidden,
        errText: document.querySelector('#aierr')?.textContent?.trim() || '',
        toast: document.querySelector('#toast')?.textContent?.trim() || '',
      }));
      check(!saveColErr.errHidden && /collection save failed/.test(saveColErr.errText) && !saveColErr.toast, `${otag} failed Save as collection shows error inline in #aierr (${JSON.stringify(saveColErr)})`);
      failSaveCol = false;

      failSaveSmart = true;
      await p.click('#aisavesmart');
      await p.waitForSelector('#aierr:not([hidden])', { timeout: 2000 }).catch(() => {});
      const saveSmartErr = await p.evaluate(() => ({
        errHidden: !!document.querySelector('#aierr')?.hidden,
        errText: document.querySelector('#aierr')?.textContent?.trim() || '',
        toast: document.querySelector('#toast')?.textContent?.trim() || '',
      }));
      check(!saveSmartErr.errHidden && /smart save failed/.test(saveSmartErr.errText) && !saveSmartErr.toast, `${otag} failed Keep it fresh shows error inline in #aierr (${JSON.stringify(saveSmartErr)})`);
      failSaveSmart = false;

      releaseHoldSave = () => {};
      await p.click('#aisavecol');
      await p.click('.ai-dialog [data-close]');
      await p.locator('dialog[open].ai-dialog').waitFor({ state: 'detached' });
      releaseHoldSave();
      await p.waitForSelector('.toast .toast-act', { timeout: 3000 });
      const toastActText = await p.locator('.toast .toast-act').textContent();
      check(toastActText?.trim() === 'Open collection', `${otag} closing Ask while Save as collection is in flight shows Open collection toast (${toastActText})`);
      await p.locator('.toast .toast-act').click();
      await p.waitForFunction(() => location.pathname === '/playlist/p-ai-6', null, { timeout: 3000 }).catch(() => {});
      check(await p.evaluate(() => location.pathname === '/playlist/p-ai-6'), `${otag} toast Open collection navigates to /playlist/p-ai-6`);

      check(errors.length === 0, `${otag} no page errors (${errors.join('; ')})`);
      await run.context.close();
    }

    // Section 7: Empty picks hide dead Play/Add/Save-collection controls, custom #aisavename & stale #aierr stay clean,
    // and closing Ask from #qask after /queue redraws restores focus to the new #qask button.
    {
      let askVariant = 'empty-with-rules';
      let askDelay = false;
      const run = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [SEED_TRACK_A, SEED_TRACK_B],
        collections: [{ id: 'c1', name: 'Existing', items: 1 }],
        fixtures: {
          '/info': { body: { name: 'Ask Empty Test', capabilities: ['search', 'items', 'collections', 'tags', 'ai'], library: { tracks: 2, albums: 2, artists: 2 } } },
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'collections'] } },
          '/pubky': { body: { user: 'pka'.repeat(17) + 'a', sync: { running: false } } },
          '/ai/status': { body: { enabled: true, configured: true, provider: 'openai_compatible', model: 'llama3.2' } },
          '/ai/stop': { body: { ok: true } },
          '/zones': { body: [] },
        },
      });
      const { page: p } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      await p.route(/\/v1\/library\/tracks\/(\d+)\/file/, (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV_198 }));
      await p.route('**/v1/art/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: COVERS['1'] }));
      await p.route('**/v1/ai/ask', async (route) => {
        if (askDelay) await sleep(600);
        if (askVariant === 'empty-with-rules') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: 'No library songs matched right now, but a smart rule can watch for #ambient.',
              title_suggestion: 'Ambient Watch',
              picks: [],
              dropped_count: 0,
              suggested_rules: { tags: ['ambient'], reach: 'me', match: 'any', limit: 25 },
            }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            reply: 'Two dub tracks.',
            title_suggestion: 'Midnight Dub',
            picks: PICKS_DUB.slice(0, 2),
            dropped_count: 0,
            suggested_rules: { tags: ['dub'], reach: 'me', match: 'any', limit: 25 },
          }),
        });
      });

      // Seed browser queue with 1 song by playing a track, then open /queue
      await fx.go(p, '/tracks');
      await p.waitForSelector('.track [data-act="play"]', { timeout: 4000 });
      await p.click('.track [data-act="play"]');
      await fx.go(p, '/queue');
      await p.waitForSelector('#qask:not([hidden])', { timeout: 4000 });

      // Open Ask from #qask via keyboard
      await p.focus('#qask');
      await p.keyboard.press('Enter');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.fill('#aiinput', 'ambient watch');
      await p.click('#aisubmit');
      await p.waitForSelector('#aisavesmart', { timeout: 4000 });
      const emptyUi = await p.evaluate(() => ({
        playNow: !!document.querySelector('#aiplaynow'),
        addEnd: !!document.querySelector('#aiaddend'),
        saveCol: !!document.querySelector('#aisavecol'),
        saveSmart: !!document.querySelector('#aisavesmart'),
        saveName: document.querySelector('#aisavename')?.value || '',
      }));
      check(!emptyUi.playNow && !emptyUi.addEnd && !emptyUi.saveCol && emptyUi.saveSmart && emptyUi.saveName === 'Ambient Watch',
        `empty picks hide dead Play/Add/Save-collection while keeping Keep it fresh (${JSON.stringify(emptyUi)})`);

      // Ask again with real picks, type a custom collection name, trigger Stop on a follow-up to show #aierr,
      // then click Play now: custom #aisavename is preserved and stale #aierr clears, and /queue redraws behind.
      askVariant = 'with-picks';
      await p.fill('#aiinput', 'midnight dub');
      await p.click('#aisubmit');
      await p.waitForSelector('#aisavecol', { timeout: 4000 });
      await p.fill('#aisavename', 'Custom Late Set');
      askDelay = true;
      await p.fill('#aiinput', 'stop me');
      await p.click('#aisubmit');
      await p.waitForSelector('#aistop:not([hidden])', { timeout: 3000 });
      await p.click('#aistop');
      await p.waitForSelector('#aierr:not([hidden])', { timeout: 3000 });
      askDelay = false;

      await p.click('#aiplaynow');
      await p.waitForSelector('#aiundo', { timeout: 4000 });
      const afterApply = await p.evaluate(() => ({
        draft: document.querySelector('#aisavename')?.value || '',
        errHidden: !!document.querySelector('#aierr')?.hidden,
      }));
      check(afterApply.draft === 'Custom Late Set', `custom collection name preserved across Play now redraw (${afterApply.draft})`);
      check(afterApply.errHidden, 'acting on results clears stale #aierr message');

      // Press Escape to close Ask after /queue redrew #qask behind the dialog -> focus returns to live #qask
      await p.keyboard.press('Escape');
      await p.locator('dialog[open].ai-dialog').waitFor({ state: 'detached' });
      const restoredId = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
      check(restoredId === 'qask', `closing Ask after /queue redraws restores focus to #qask (got ${restoredId})`);

      check(errors.length === 0, `section 7 no page errors (${errors.join('; ')})`);
      await run.context.close();
    }

    // Section 8: Closing Ask on phone while Play now, Add to end, or empty-queue auto-apply is in
    // flight before a node zone error emits only a single error toast (never startFail/else + caller).
    {
      const ztag = '[close-zone-error 412]';
      let releaseZoneWrite = null;
      let onZoneWriteHit = null;
      let zoneQueue = [{ id: 1, uri: 'track:1', track_id: 1, title: SEED_TRACK_A.title, artist: 'Augustus Pablo' }];
      let zoneState = {
        id: 'linn',
        name: 'Living Room',
        output: 'upnp:linn',
        transport: 'playing',
        volume: { percent: 40 },
        mute: false,
        repeat: 'off',
        shuffle: false,
        radio: false,
        queue: zoneQueue,
        queue_index: 0,
        queue_version: 1,
        now_playing: { item: zoneQueue[0], position_ms: 0, duration_ms: 240000 },
      };
      const run = await fx.create(browser, 412, {
        mobile: true,
        zone: 'linn',
        tracks: [SEED_TRACK_A, SEED_TRACK_B],
        fixtures: {
          '/info': { body: { name: 'Ask Zone Error', capabilities: ['search', 'items', 'collections', 'tags', 'ai'], library: { tracks: 2, albums: 2, artists: 2 } } },
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'collections'] } },
          '/pubky': { body: { user: 'pka'.repeat(17) + 'a', sync: { running: false } } },
          '/ai/status': { body: { enabled: true, configured: true, provider: 'openai_compatible', model: 'llama3.2' } },
          '/ai/stop': { body: { ok: true } },
        },
      });
      const { page: p, context: ctx } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      await ctx.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => {
          let j;
          try { j = JSON.parse(m); } catch { return; }
          if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
        });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zoneState] }));
      });
      await p.route(/\/v1\/library\/tracks\/(\d+)\/file/, (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV_198 }));
      await p.route('**/v1/art/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: COVERS['1'] }));
      await p.route('**/v1/outputs', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'upnp:linn', name: 'Living Room', kind: 'upnp', caps: {} }]) }));
      await p.route('**/v1/zones', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([zoneState]) }));
      await p.route('**/v1/zones/linn', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zoneState) }));
      await p.route('**/v1/zones/linn/queue', async (route) => {
        if (route.request().method() === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zoneQueue) });
        }
        if (onZoneWriteHit) { const fn = onZoneWriteHit; onZoneWriteHit = null; fn(); }
        if (releaseZoneWrite) await new Promise((res) => { const old = releaseZoneWrite; releaseZoneWrite = () => { old(); res(); }; });
        return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Zone queue error' }) });
      });
      await p.route('**/v1/zones/linn/load', async (route) => {
        if (onZoneWriteHit) { const fn = onZoneWriteHit; onZoneWriteHit = null; fn(); }
        if (releaseZoneWrite) await new Promise((res) => { const old = releaseZoneWrite; releaseZoneWrite = () => { old(); res(); }; });
        return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Zone offline' }) });
      });
      await p.route('**/v1/ai/ask', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          reply: 'Two dub tracks.',
          title_suggestion: 'Midnight Dub',
          picks: PICKS_DUB.slice(0, 2),
          dropped_count: 0,
          suggested_rules: { tags: ['dub'], reach: 'me', match: 'any', limit: 25 },
        }),
      }));

      const installToastSpy = () => p.evaluate(() => {
        window.__toastLog = [];
        const host = document.querySelector('#toast');
        if (host) {
          new MutationObserver((muts) => {
            for (const m of muts) {
              if (m.type === 'attributes' && host.classList.contains('show')) {
                const msg = (host.textContent || '').trim();
                if (msg) window.__toastLog.push(msg);
              }
            }
          }).observe(host, { attributes: true, attributeFilter: ['class'] });
        }
      });

      await fx.go(p, '/queue');
      await p.waitForSelector('#qask:not([hidden])', { timeout: 4000 });
      await installToastSpy();

      const waitWrite = () => Promise.race([
        new Promise((res) => { onZoneWriteHit = res; }),
        sleep(5000).then(() => { throw new Error('timed out waiting for zone write'); }),
      ]);

      // 8a. Close Ask while Play now is awaiting /zones/linn/load -> exactly 1 error toast
      await p.click('#qask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.fill('#aiinput', 'dub');
      await p.click('#aisubmit');
      await p.waitForSelector('#aiplaynow', { timeout: 4000 });
      await p.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; window.__toastLog.length = 0; });
      releaseZoneWrite = () => {};
      const hitPlay = waitWrite();
      await p.click('#aiplaynow');
      await hitPlay;
      await p.click('.ai-dialog [data-close]');
      await p.locator('dialog[open].ai-dialog').waitFor({ state: 'detached' });
      releaseZoneWrite();
      releaseZoneWrite = null;
      await p.waitForFunction(() => window.__toastLog.length >= 1, null, { timeout: 3000 });
      await sleep(150);
      const playLog = await p.evaluate(() => window.__toastLog.slice());
      check(playLog.length === 1 && /Zone offline/.test(playLog[0]),
        `${ztag} closing Ask while Play now fails emits 1 error toast (${JSON.stringify(playLog)})`);

      // 8b. Close Ask while Add to end is awaiting /zones/linn/queue -> exactly 1 error toast
      await p.click('#qask');
      await p.waitForSelector('#aiaddend', { timeout: 4000 });
      await p.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; window.__toastLog.length = 0; });
      releaseZoneWrite = () => {};
      const hitAdd = waitWrite();
      await p.click('#aiaddend');
      await hitAdd;
      await p.click('.ai-dialog [data-close]');
      await p.locator('dialog[open].ai-dialog').waitFor({ state: 'detached' });
      releaseZoneWrite();
      releaseZoneWrite = null;
      await p.waitForFunction(() => window.__toastLog.length >= 1, null, { timeout: 3000 });
      await sleep(150);
      const addLog = await p.evaluate(() => window.__toastLog.slice());
      check(addLog.length === 1 && /Zone queue error/.test(addLog[0]),
        `${ztag} closing Ask while Add to end fails emits 1 error toast (${JSON.stringify(addLog)})`);

      // 8c. Close Ask while empty-queue Ask auto-apply is awaiting /zones/linn/load -> exactly 1 error toast
      zoneQueue = [];
      zoneState = { ...zoneState, transport: 'stopped', queue: [], queue_index: null, now_playing: null };
      await fx.go(p, '/collections');
      await p.waitForSelector('#askopen:not([hidden])', { timeout: 4000 });
      await installToastSpy();
      await p.click('#askopen');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; window.__toastLog.length = 0; });
      releaseZoneWrite = () => {};
      const hitAuto = waitWrite();
      await p.fill('#aiinput', 'fresh dub');
      await p.click('#aisubmit');
      await hitAuto;
      await p.click('.ai-dialog [data-close]');
      await p.locator('dialog[open].ai-dialog').waitFor({ state: 'detached' });
      releaseZoneWrite();
      releaseZoneWrite = null;
      await p.waitForFunction(() => window.__toastLog.length >= 1, null, { timeout: 3000 });
      await sleep(150);
      const autoLog = await p.evaluate(() => window.__toastLog.slice());
      check(autoLog.length === 1 && /Zone offline/.test(autoLog[0]),
        `${ztag} closing Ask while empty-queue auto-apply fails emits 1 error toast (${JSON.stringify(autoLog)})`);

      check(errors.length === 0, `${ztag} no page errors (${errors.join('; ')})`);
      await run.context.close();
    }
  } finally {
    await browser.close();
  }
  process.exit(failed ? 1 : 0);
})();
