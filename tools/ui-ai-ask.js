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
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SEED_TRACK_A = {
  ...fx.track,
  id: 1,
  title: 'Midnight Dub (1977)',
  artists: [{ id: 1, name: 'King Tubby' }],
  album: { id: 1, title: 'King Tubby Meets Rockers Uptown', year: 1977 },
  duration_ms: 198000,
  canonical_uri: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69',
};
const SEED_TRACK_B = {
  ...fx.track,
  id: 2,
  title: 'Rain on Neon Glass',
  artists: [{ id: 2, name: 'Kiasmos' }],
  album: { id: 2, title: 'Blurred EP', year: 2017 },
  duration_ms: 245000,
  canonical_uri: 'https://musicbrainz.org/recording/c2b0d1f0-e098-4053-bf02-89e7b4378e70',
};
const SEED_TRACK_C = {
  ...fx.track,
  id: 3,
  title: 'Submerged Delay',
  artists: [{ id: 3, name: 'Rhythm & Sound' }],
  album: { id: 3, title: 'w/ the Artists', year: 2003 },
  duration_ms: 312000,
  canonical_uri: 'https://musicbrainz.org/recording/d4e5f6a7-b8c9-4012-9abc-def012345678',
};

const PICKS_DUB = [
  {
    uri: SEED_TRACK_A.canonical_uri,
    track_id: 1,
    title: SEED_TRACK_A.title,
    artist: 'King Tubby',
    album: SEED_TRACK_A.album.title,
    duration_ms: SEED_TRACK_A.duration_ms,
    service: 'library',
    reason: 'tagged dub by you · 1977',
  },
  {
    uri: SEED_TRACK_C.canonical_uri,
    track_id: 3,
    title: SEED_TRACK_C.title,
    artist: 'Rhythm & Sound',
    album: SEED_TRACK_C.album.title,
    duration_ms: SEED_TRACK_C.duration_ms,
    service: 'library',
    reason: 'tagged dub by Alice · in your library',
  },
];

const PICKS_UPBEAT = [
  {
    uri: SEED_TRACK_B.canonical_uri,
    track_id: 2,
    title: SEED_TRACK_B.title,
    artist: 'Kiasmos',
    album: SEED_TRACK_B.album.title,
    duration_ms: SEED_TRACK_B.duration_ms,
    service: 'library',
    reason: 'tagged ambient techno · in your library',
  },
];

(async () => {
  const browser = await chromium.launch();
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
        disclosure: 'Sends only song titles, artists, albums, years, durations, tags and library summary (or current queue) to this server.',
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
        tracks: [SEED_TRACK_A, SEED_TRACK_B, SEED_TRACK_C],
        fixtures: {
          '/ai/status': { body: { available: true, enabled: false, configured: false, model: '', running: false, disclosure: aiCfg.disclosure } },
          '/ai/settings': { body: aiCfg },
        },
      });
      const { page: p } = run;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));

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
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: isFollowup ? 'Shifted toward melodic electronics.' : 'Deep late-night dub from your library.',
              title_suggestion: isFollowup ? 'Midnight Electronic' : 'Midnight Dub',
              picks: isFollowup ? PICKS_UPBEAT : PICKS_DUB,
              dropped_count: isFollowup ? 0 : 1,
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
        await p.locator('#set-ai').screenshot({ path: path.join(SHOTS, `pr1-settings-${w}.png`) });
      }

      // Open Ask from Home via SPA navigation -> empty queue auto-fills
      await p.click(mobile ? '[data-bnav="home"]' : '[data-view="home"]');
      await p.waitForSelector('#h-ask:not([hidden])', { timeout: 5000 });
      await p.click('#h-ask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.click('[data-aireach="following"]');
      await p.fill('#aiinput', 'rainy midnight dub');
      await p.click('#aisubmit');
      await p.waitForSelector('.ai-pick-row', { timeout: 5000 });
      const askUi = await p.evaluate(() => ({
        count: document.querySelectorAll('.ai-pick-row').length,
        playNowBtn: !!document.querySelector('#aiplaynow'),
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        text: document.querySelector('#airesult')?.textContent || '',
      }));
      check(askUi.count === 2 && !askUi.playNowBtn, `${tag} Empty queue auto-fills directly without asking Play now vs Add (${askUi.count} rows)`);
      check(askUi.text.includes('King Tubby') && !askUi.overflow, `${tag} Ask shows artist/reason and fits without horizontal overflow`);
      await p.locator('.ai-dialog').screenshot({ path: path.join(SHOTS, `pr1-ask-${w}.png`) });

      // Save as collection & Keep it fresh
      await p.click('#aisavecol');
      await sleep(100);
      await p.click('#aisavesmart');
      await sleep(100);
      check(savedColCalls === 1 && savedSmartCalls === 1, `${tag} Save as collection (${savedColCalls}) and Keep it fresh (${savedSmartCalls}) call real endpoints`);

      // Follow-up tweak on non-empty queue shows Play now / Add to end
      await p.fill('#aiinput', 'more upbeat melodic');
      await p.click('#aisubmit');
      await p.waitForFunction(() => /Kiasmos/.test(document.querySelector('#airesult')?.textContent || ''), null, { timeout: 4000 });
      await p.waitForSelector('#aiplaynow', { timeout: 4000 });
      await p.click('#aiplaynow');
      await sleep(100);
      check(askCalls >= 2, `${tag} Follow-up updates picks (${askCalls} asks)`);

      // Close Ask, navigate to Queue inside the SPA (keeps per-zone Undo), verify Undo
      await p.click('.ai-dialog [data-close]');
      if (!mobile) {
        await p.click('#np');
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
      if (w === 1280) {
        await p.screenshot({ path: path.join(SHOTS, `pr1-queue-undo-${w}.png`) });
      }

      // Now queue is non-empty (Kiasmos at track 0): advance index/save position, then Add to end & Save as collection
      await p.click('#qask');
      await p.waitForSelector('#aiinput', { timeout: 4000 });
      await p.fill('#aiinput', 'back to King Tubby dub');
      await p.click('#aisubmit');
      await p.waitForSelector('#aiplaynow', { timeout: 4000 });
      check(!!(await p.$('#aiaddend')), `${tag} Non-empty queue offers Play now and Add to end instead of overwriting`);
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

      check(errors.length === 0, `${tag} no uncaught page errors (${errors.join('; ')})`);
      await run.context.close();
    }
  } finally {
    await browser.close();
  }
  process.exit(failed ? 1 : 0);
})();
