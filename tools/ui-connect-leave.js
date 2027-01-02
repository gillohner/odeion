// Connect screen, "whose node is this" line, leaving (reachable, unreachable, offline, old node),
// and PR 3 listener parity gaps (Discover dedup, shared Duplicate, Now Playing Tag these, and
// Keyboard in Settings › This device) at 412 px and 1280 px.
// Fixture only: NODE_PATH=/scratch/tmp/pw/node_modules node tools/ui-connect-leave.js [repo] [shots]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const { create, go, cleanCopy } = require('./ui-fixture');

const REPO = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'connect-leave-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
const CONNECT_PAGE = 'file://' + path.join(REPO, 'crates/pm-desktop/ui/index.html');

const ANN = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const OLGA = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const LISTENER_CAN = [
  'artwork', 'session', 'library', 'zone_list', 'zone_use', 'collections',
  'own', 'own_play', 'own_sign_in_state', 'own_sign_in',
];

const CONNECT_STUB = (answers) => {
  window.__calls = [];
  window.__args = [];
  const listeners = {};
  window.__emit = (name, payload) => (listeners[name] || []).forEach((f) => f({ payload }));
  window.__TAURI__ = {
    core: {
      invoke: (cmd, args) => {
        window.__calls.push(cmd);
        window.__args.push(args || null);
        if (cmd === 'discover_nodes') return Promise.resolve([]);
        if (cmd === 'connect_with_kept' && answers.kept_outcome) return Promise.resolve(answers.kept_outcome);
        if (cmd === 'sign_in' && answers.sign_in_outcome) return Promise.resolve(answers.sign_in_outcome);
        if (cmd === 'use_phone_for_now') return Promise.resolve({ outcome: 'connected' });
        if (cmd === 'resume_phone') return Promise.resolve(null);
        if (cmd === 'dismiss_leave_notice' && answers.dismiss_err) return Promise.reject(new Error(answers.dismiss_err));
        return Promise.resolve(cmd in answers ? answers[cmd] : null);
      },
    },
    event: { listen: (name, f) => { (listeners[name] = listeners[name] || []).push(f); return Promise.resolve(() => {}); } },
  };
};

async function openConnect(browser, width, answers) {
  const mobile = width < 600;
  const ctx = await browser.newContext({ viewport: { width, height: mobile ? 892 : 800 }, hasTouch: mobile, isMobile: mobile });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(CONNECT_STUB, answers);
  await page.goto(CONNECT_PAGE);
  await page.waitForSelector('#connect-lead', { timeout: 5000 });
  return { ctx, page, errors };
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [412, 1280]) {
      const mobile = width < 600;

      // 1. Clean connect screen copy + no #kept card when no phone session
      {
        const { ctx, page, errors } = await openConnect(browser, width, {});
        await page.waitForSelector('#connect:not([hidden])', { timeout: 5000 });
        const lead = (await page.locator('#connect-lead').textContent()).trim();
        assert.ok(/library and speakers/i.test(lead) && /stay yours/i.test(lead) && /leave any time/i.test(lead), `${width}: connect lead copy`);
        assert.equal(await page.locator('#kept:not([hidden])').count(), 0, `${width}: #kept hidden cleanly without phone_account`);
        assert.ok(await page.evaluate(() => document.getElementById('ring').classList.contains('primary')), `${width}: #ring stays primary`);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(over <= 0, `${width}: connect screen no overflow (${over})`);
        await page.screenshot({ path: path.join(SHOTS, `connect-${width}.png`) });
        assert.deepEqual(errors, []);
        await ctx.close();
      }

      // 2. Kept phone session -> reuse without a second Ring start, and node unreachable -> Use on this phone
      {
        const { ctx, page, errors } = await openConnect(browser, width, {
          phone_account: { pubky: ANN, short_key: 'o3ft…wbmy', has_phone_session: true },
          kept_outcome: {
            outcome: 'node_unreachable',
            node_name: 'Living room',
            node_url: 'http://192.168.1.20:7788',
            message: "Can't reach http://192.168.1.20:7788",
            phone_available: true,
          },
        });
        await page.waitForSelector('#kept:not([hidden])', { timeout: 5000 });
        assert.ok(await page.evaluate(() => document.getElementById('use-kept').classList.contains('primary') && document.getElementById('ring').classList.contains('secondary')), `${width}: #use-kept is sole primary button when kept session present`);
        await page.screenshot({ path: path.join(SHOTS, `kept-${width}.png`) });
        await page.locator('#use-kept').click({ timeout: 5000 });
        await page.waitForSelector('#node-down:not([hidden])', { timeout: 5000 });
        await page.screenshot({ path: path.join(SHOTS, `node-down-${width}.png`) });
        const callsAfterKept = await page.evaluate(() => window.__calls);
        assert.ok(callsAfterKept.includes('connect_with_kept') && !callsAfterKept.includes('sign_in'), `${width}: #use-kept reuses kept session without sign_in`);
        await page.locator('#node-down-phone').click({ timeout: 5000 });
        await page.waitForFunction(() => window.__calls.includes('use_phone_for_now'), null, { timeout: 5000 });
        assert.deepEqual(errors, []);
        await ctx.close();
      }
      {
        const { ctx, page, errors } = await openConnect(browser, width, {
          phone_account: { pubky: ANN, short_key: 'o3ft…wbmy', has_phone_session: true },
        });
        await page.waitForSelector('#back-phone:not([hidden])', { timeout: 5000 });
        await page.locator('#back-phone').click({ timeout: 5000 });
        await page.waitForFunction(() => window.__calls.includes('resume_phone'), null, { timeout: 5000 });
        assert.deepEqual(errors, []);
        await ctx.close();
      }

      // 3. #others says your collections/bookmarks/tags stay yours
      {
        const { ctx, page, errors } = await openConnect(browser, width, {
          sign_in_outcome: {
            outcome: 'others_node',
            node_name: 'Living room',
            node_url: 'http://192.168.1.20:7788',
            owner: OLGA,
            owner_name: 'Olga Marchetti',
            owner_key: 'o1gg…1ngo',
            account: 'Anna',
          },
        });
        await page.waitForSelector('#connect:not([hidden])', { timeout: 5000 });
        await page.locator('#ring').click();
        await page.waitForSelector('#others:not([hidden])', { timeout: 5000 });
        const help = await page.locator('#others-help').textContent();
        assert.ok(/music access/.test(help) && /stay yours/.test(help), `${width}: #others says music stays yours (${help})`);
        await page.screenshot({ path: path.join(SHOTS, `others-${width}.png`) });
        assert.deepEqual(errors, []);
        await ctx.close();
      }

      // 4. Listener on new node: #lwhose, #me menu, Settings › This device (DAC, Keyboard, Leave + Use on this phone),
      //    old-node fallback without me.owner, Discover warmDedup, Shared Duplicate, Now Playing Tag these,
      //    unreachable Log out -> Leave this node, and Offline Settings › Leave this node.
      {
        let includeOwnerInMe = true;
        let dupCalls = 0;
        const zone = {
          id: 'z1',
          name: 'Pixel 8',
          output: 'net:192.168.1.20:7790/cpal:USB',
          transport: 'playing',
          queue: [{ id: 1, track_id: 1, uri: 'track:1', title: 'Dawn Dub', artist: 'Sefa', album: 'Dawn', duration_ms: 200000 }],
          queue_index: 0,
          queue_version: 1,
          repeat: 'off',
          radio: false,
          volume: { percent: 50, muted: false },
          now_playing: {
            item: { id: 1, track_id: 1, uri: 'track:1', title: 'Dawn Dub', artist: 'Sefa', album: 'Dawn', duration_ms: 200000 },
            index: 0,
            position_ms: 10000,
            duration_ms: 200000,
          },
        };
        const out = {
          id: 'net:192.168.1.20:7790/cpal:USB',
          name: 'Pixel 8 · FiiO KA17',
          protocol: 'net',
          caps: { pcm_rates: [44100, 48000, 96000], max_pcm_bits: 24, pcm_bits: [16, 24] },
          device: { name: 'FiiO KA17', kind: 'usb_dac', rates: [44100, 48000, 96000], bits: [16, 24], hardware_volume: false, mode: 'shared', modes: ['shared'], confirmed: true },
        };
        const SHARED_ID = '0035WKVKQDHSM';
        const SHARED_LINK = `pubky://${OLGA}/pub/social/v1/posts/${SHARED_ID}`;
        const SAVED_URI = 'https://tidal.com/album/777';

        const run = await create(browser, width, {
          mobile,
          touch: mobile,
          zone: 'z1',
          token: 'pml_test_listener_token',
          fixtures: {
            '/info': { body: { name: 'Living room', api: 'v1', version: '0.2.4', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 1, outputs: 1, scanning: false } },
            '/zones': { body: [zone] },
            '/zones/z1': { body: zone },
            '/zones/z1/queue': { body: zone.queue },
            '/outputs': { body: [out] },
            '/ai/status': { body: { available: true, enabled: true, configured: true, model: 'test-llm', running: false, disclosure: 'Local' } },
            '/profiles': { body: [{ id: OLGA, name: 'Olga Marchetti' }] },
            '/me/homeserver': { body: { connected: true, owner: ANN, older_grant: false, counts: { bookmarks: 1, collections: 1, tags: 1 } } },
            '/me/sources': { body: { policy: 'choice', using: 'own', can_choose: true, owner_has: ['tidal'], sources: [] } },
            '/sources': {
              body: [
                { id: 'tidal', name: 'TIDAL', description: 'TIDAL', status: 'ready', enabled: true, features: ['search', 'play', 'artists', 'library', 'playlists'], stage: 'stable', downloadable: false, healthy: true },
              ],
            },
            '/sources/tidal/library/tracks': { body: { items: [] } },
            '/sources/tidal/library/albums': { body: { items: [{ id: 'album:777', title: 'Saved Release', creator: 'Keep Artist', kind: 'album', source: 'tidal', uri: SAVED_URI }] } },
            '/sources/tidal/discover': {
              body: {
                items: [
                  { id: 'album:777', title: 'Saved Release', creator: 'Keep Artist', kind: 'album', source: 'tidal', uri: SAVED_URI },
                  { id: 'album:888', title: 'Fresh Discovery', creator: 'New Artist', kind: 'album', source: 'tidal', uri: 'https://tidal.com/album/888' },
                ],
                reasons: ['Saved artist', 'New pick'],
              },
            },
            '/sources/tidal/library/new': {
              body: {
                items: [
                  { id: 'album:777', title: 'Saved Release', creator: 'Keep Artist', kind: 'album', source: 'tidal', uri: SAVED_URI },
                  { id: 'album:888', title: 'Fresh Discovery', creator: 'New Artist', kind: 'album', source: 'tidal', uri: 'https://tidal.com/album/888' },
                ],
              },
            },
            '/library/new-releases': { body: { releases: [] } },
            '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [], partial: false } },
            '/bookmarks': { body: { tracks: [], albums: [], artists: [], other: [], posts: [SHARED_LINK], uris: [], total: 1 } },
            '/favourites': { body: { tracks: [], albums: [], artists: [], other: [], posts: [SHARED_LINK], uris: [], total: 1 } },
            '/playlists': { body: [{ id: 'mine-1', name: 'Anna List', count: 1, updated_at: 1 }] },
            '/tags': { body: { tags: [] } },
            '/tracks/1': { body: { track: { id: 1, title: 'Dawn Dub', artists: [{ id: 1, name: 'Sefa' }], album: { id: 10, title: 'Dawn' }, duration_ms: 200000 } } },
            [`/shared/${OLGA}/playlists/${SHARED_ID}`]: {
              body: {
                summary: { id: SHARED_ID, name: 'Olga Mix', author: OLGA, items: 1, visibility: 'public', synced: true, covers: [], link: SHARED_LINK, updated_at: 1 },
                entries: [{ index: 0, kind: 'track', uri: 'https://tidal.com/track/42' }],
                play_from: {
                  items: [{ index: 0, uri: 'https://tidal.com/track/42', title: 'Shared Cut', artist: 'Artist', duration_ms: 180000, plays_from: { service: 'tidal', label: 'TIDAL' } }],
                },
              },
            },
            [`/shared/${OLGA}/playlists/${SHARED_ID}/play-from`]: {
              body: {
                items: [{ index: 0, title: 'Shared Cut', artist: 'Artist', plays: { service: 'tidal', label: 'TIDAL' } }],
                identity_pending: false,
              },
            },
            [`/shared/${OLGA}/collections/${SHARED_ID}/duplicate`]: {
              status: 200,
              body: { summary: { id: 'copy-1', name: 'Olga Mix', count: 1, updated_at: 2 }, items: [] },
            },
          },
        });

        await run.context.route('**/v1/me', async (r) => {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              role: 'listener',
              key: ANN,
              can: LISTENER_CAN,
              zones: ['z1'],
              ...(includeOwnerInMe ? { owner: OLGA, owner_name: 'Olga Marchetti' } : {}),
            }),
          });
        });
        await run.context.route(`**/v1/shared/${OLGA}/collections/${SHARED_ID}/duplicate`, async (r) => {
          dupCalls += 1;
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ summary: { id: 'copy-1', name: 'Olga Mix', count: 1, updated_at: 2 }, items: [] }),
          });
        });
        await run.context.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.onMessage((m) => {
            try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {}
          });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] }));
        });
        await run.context.route('**/v1/me/token', async (r) => r.abort('failed'));

        await run.context.addInitScript(() => {
          window.__inv = [];
          window.pmDesktop = { version: '0.2.4', channel: 'stable', platform: 'android', nativePlayer: true, phoneAvailable: true, nodeLeave: true, outputs: ['net:192.168.1.20:7790/cpal:USB'], output: 'net:192.168.1.20:7790/cpal:USB' };
          window.__TAURI__ = {
            core: {
              invoke: (cmd, args) => {
                window.__inv.push({ cmd, args: args || {} });
                return Promise.resolve(null);
              },
            },
          };
        });

        // 4a. Settings › Account -> #lwhose
        await go(run.page, '/settings/accounts');
        await run.page.waitForSelector('#lwhose', { timeout: 5000 });
        const whose = (await run.page.locator('#lwhose').textContent()).trim();
        assert.ok(whose.includes('Living room belongs to Olga Marchetti') && whose.includes('stay yours'), `${width}: listener #lwhose (${whose})`);
        assert.ok((await run.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${width}: Settings Account no overflow`);
        await run.page.screenshot({ path: path.join(SHOTS, `listener-account-${width}.png`) });

        // 4b. Old node without me.owner still shows plain fallback #lwhose without error
        includeOwnerInMe = false;
        await go(run.page, '/settings/accounts');
        await run.page.waitForSelector('#lwhose', { timeout: 5000 });
        const oldWhose = (await run.page.locator('#lwhose').textContent()).trim();
        assert.ok(oldWhose.includes('This node belongs to someone else') && oldWhose.includes('stay yours'), `${width}: old-node fallback #lwhose (${oldWhose})`);
        includeOwnerInMe = true;
        await go(run.page, '/');
        await run.page.waitForSelector('#me', { timeout: 5000 });

        // 4c. #me popover keeps caller's role/name distinct when Ann's profile is missing and offers Leave this node
        await run.page.locator('#me').click();
        await run.page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 });
        const meItems = await run.page.locator('.popover.menu:not([hidden])').textContent();
        assert.ok(meItems.includes('Listener · listening here') && meItems.includes('Olga Marchetti’s node') && meItems.includes('your music stays yours') && meItems.includes('Leave this node'), `${width}: #me menu copy (${meItems})`);
        await run.page.screenshot({ path: path.join(SHOTS, `me-menu-${width}.png`) });
        await run.page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Leave this node' }).click();
        await run.page.waitForFunction(() => window.__inv.some((c) => c.cmd === 'node_leave' && c.args.usePhone === false), null, { timeout: 5000 });

        // 4d. Settings › This device (via in-app navigation once /me loaded) -> zero /outputs calls for listeners, Keyboard, Use on this phone, Leave this node
        const outHitsBeforeDev = run.state.hits.filter((h) => h.v === '/outputs').length;
        await run.page.locator('#me').click();
        await run.page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 });
        await run.page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Settings' }).click();
        await run.page.waitForSelector('[data-stab="device"]', { timeout: 5000 });
        await run.page.locator('[data-stab="device"]').click();
        await run.page.waitForSelector('#nodedevleave', { timeout: 5000 });
        const devText = await run.page.locator('#main').textContent();
        assert.equal(run.state.hits.filter((h) => h.v === '/outputs').length, outHitsBeforeDev, `${width}: listener Settings makes zero /outputs requests`);
        assert.ok(devText.includes('Keyboard'), `${width}: listener This device renders Keyboard`);
        assert.ok(await run.page.locator('#nodeusephone').isVisible(), `${width}: Use on this phone button visible`);
        assert.ok(await run.page.locator('#nodeleave').isVisible(), `${width}: Leave this node button visible`);
        await run.page.screenshot({ path: path.join(SHOTS, `listener-device-${width}.png`) });
        await run.page.locator('#nodeleave').scrollIntoViewIfNeeded();
        await run.page.screenshot({ path: path.join(SHOTS, `listener-device-leave-${width}.png`) });
        await run.page.locator('#nodeusephone').click();
        await run.page.waitForFunction(() => window.__inv.some((c) => c.cmd === 'node_leave' && c.args.usePhone === true), null, { timeout: 5000 });

        // 4e. Discover warmDedup filters saved TIDAL album for listener without owner_music
        await go(run.page, '/search');
        await run.page.locator('#ex-svc-new [data-tile], #ex-svc-discover [data-tile], #ex-svc-discover .srow').first().waitFor({ timeout: 5000 });
        const svcNewText = await run.page.locator('#ex-svc-new').textContent();
        assert.ok(!svcNewText.includes('Saved Release') && svcNewText.includes('Fresh Discovery'), `${width}: listener Discover warmDedup keeps only unsaved album (${svcNewText})`);

        // 4f. Shared collection #shcopy visible & works for listener without owner_music
        await go(run.page, `/shared/${OLGA}/${SHARED_ID}`);
        await run.page.waitForSelector('#shcopy', { timeout: 5000 });
        await run.page.screenshot({ path: path.join(SHOTS, `shared-collection-${width}.png`) });
        await run.page.locator('#shcopy').click();
        await run.page.locator('.toast', { hasText: 'Duplicated' }).waitFor({ timeout: 5000 });
        assert.equal(dupCalls, 1, `${width}: listener Duplicate calls POST /shared/.../duplicate`);

        // 4g. Now Playing ⋯ keeps Tag these for listener
        await go(run.page, '/');
        await run.page.locator('.player #np').getByText('Dawn Dub').waitFor({ timeout: 5000 });
        await run.page.locator('.player #np .np-art').click({ timeout: 5000 });
        await run.page.waitForSelector('#nowplaying:not([hidden]) #npmore', { timeout: 5000 });
        await run.page.locator('#npmore').click({ timeout: 5000 });
        await run.page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 });
        const npMenu = await run.page.locator('.popover.menu:not([hidden])').textContent();
        assert.ok(npMenu.includes('Tag these'), `${width}: listener Now Playing ⋯ shows Tag these (${npMenu})`);
        await run.page.keyboard.press('Escape');
        await run.page.keyboard.press('Escape');

        // 4h. Unreachable Log out offers Leave this node
        await go(run.page, '/settings/accounts');
        await run.page.waitForSelector('#lsignout', { timeout: 5000 });
        const invBeforeLogout = await run.page.evaluate(() => window.__inv.length);
        await run.page.locator('#lsignout').click();
        await run.page.waitForSelector('dialog[open]', { timeout: 8000 });
        const dlgBtn = run.page.locator('dialog[open] button', { hasText: 'Leave this node' });
        assert.equal(await dlgBtn.count(), 1, `${width}: unreachable Log out dialog offers Leave this node`);
        await dlgBtn.click();
        await run.page.waitForFunction((n) => window.__inv.length > n && window.__inv.slice(n).some((c) => c.cmd === 'node_leave'), invBeforeLogout, { timeout: 5000 });

        assert.deepEqual(run.state.errors, [], `${width}: no page errors`);
        await cleanCopy(run.page);
        await run.context.close();
      }

      // 5. Offline mode in app still offers Leave this node
      {
        const run = await create(browser, width, {
          mobile,
          touch: mobile,
          zone: 'z1',
          token: 'pml_test_listener_token',
          fixtures: {
            '/info': { body: { name: 'Living room', api: 'v1', version: '0.2.4', offline: true, capabilities: [], library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false } },
            '/offline': { body: { tracks: [], bytes: 0, queued: 0, synced_at: null } },
          },
        });
        await run.context.addInitScript(() => {
          window.__inv = [];
          window.pmDesktop = { version: '0.2.4', channel: 'stable', platform: 'android', phoneAvailable: true, nodeLeave: true };
          window.__TAURI__ = { core: { invoke: (cmd, args) => { window.__inv.push({ cmd, args }); return Promise.resolve(null); } } };
        });
        await go(run.page, '/');
        await run.page.waitForFunction(() => location.pathname === '/downloads', null, { timeout: 5000 });
        await run.page.$eval('.nav-item[data-view="settings"]', (b) => b.click());
        await run.page.waitForSelector('#nodeleave', { timeout: 5000 });
        await run.page.locator('#nodeleave').click();
        await run.page.waitForFunction(() => window.__inv.some((c) => c.cmd === 'node_leave'), null, { timeout: 5000 });
        assert.deepEqual(run.state.errors, []);
        await run.context.close();
      }
    }

    // 6. Owner (1280) has Leave this node and no #lwhose; Phone (412) has #phoneleave and no #nodeleave
    {
      const ownerRun = await create(browser, 1280, {
        fixtures: {
          '/me': { body: { role: 'owner', key: OLGA, zones: [] } },
          '/info': { body: { name: 'Living room', version: '0.2.4', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/outputs': { body: [] },
        },
      });
      await ownerRun.context.addInitScript(() => {
        window.pmDesktop = { version: '0.2.4', channel: 'stable', platform: 'linux', nodeLeave: true };
        window.__TAURI__ = { core: { invoke: () => Promise.resolve(null) } };
      });
      await go(ownerRun.page, '/settings/device');
      await ownerRun.page.waitForSelector('#nodeleave', { timeout: 5000 });
      assert.equal(await ownerRun.page.locator('#lwhose').count(), 0, 'owner has no #lwhose');
      assert.equal(await ownerRun.page.locator('#nodeusephone').count(), 0, 'desktop owner has no Use on this phone');
      await ownerRun.page.locator('#nodeleave').scrollIntoViewIfNeeded();
      await ownerRun.page.screenshot({ path: path.join(SHOTS, 'owner-device-1280.png') });
      await ownerRun.context.close();

      const phoneRun = await create(browser, 412, {
        mobile: true,
        touch: true,
        fixtures: {
          '/info': { body: { mode: 'phone', name: 'This phone', api: 'v1', version: '0.2.4', capabilities: ['search', 'items', 'sources'], offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false } },
          '/me': { body: { role: 'owner', zones: [] } },
          '/sources': { body: [] },
          '/outputs': { body: [] },
        },
      });
      await phoneRun.context.addInitScript(() => {
        window.pmDesktop = { version: '0.2.4', channel: 'stable', platform: 'android', phoneAvailable: true, nodeLeave: true };
        window.__TAURI__ = { core: { invoke: () => Promise.resolve(null) } };
      });
      await go(phoneRun.page, '/settings/device');
      await phoneRun.page.waitForSelector('#phoneleave', { timeout: 5000 });
      assert.equal(await phoneRun.page.locator('#nodeleave').count(), 0, 'phone has no #nodeleave');
      await phoneRun.page.locator('#phoneleave').scrollIntoViewIfNeeded();
      await phoneRun.page.screenshot({ path: path.join(SHOTS, 'phone-device-412.png') });
      await phoneRun.context.close();
    }

    // 7. Old app without window.pmDesktop.nodeLeave hides all three "Leave this node" controls
    {
      const oldRun = await create(browser, 412, {
        mobile: true,
        touch: true,
        token: 'pml_test_old_app_token',
        fixtures: {
          '/me': { body: { role: 'listener', key: ANN, can: LISTENER_CAN, zones: [], owner: OLGA, owner_name: 'Olga Marchetti' } },
          '/info': { body: { name: 'Living room', version: '0.2.4', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/profiles': { body: [{ id: OLGA, name: 'Olga Marchetti' }] },
          '/me/homeserver': { body: { connected: false } },
          '/me/sources': { body: { policy: 'own', using: 'own', can_choose: false, sources: [] } },
          '/outputs': { body: [] },
        },
      });
      await oldRun.context.route('**/v1/me/token', async (r) => r.abort('failed'));
      await oldRun.context.addInitScript(() => {
        window.pmDesktop = { version: '0.2.3', channel: 'stable', platform: 'android', phoneAvailable: true };
        window.__TAURI__ = { core: { invoke: () => Promise.reject(new Error('node_leave not found')) } };
      });

      await go(oldRun.page, '/');
      await oldRun.page.waitForSelector('#me', { timeout: 5000 });
      await oldRun.page.locator('#me').click();
      await oldRun.page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 });
      const oldMeItems = await oldRun.page.locator('.popover.menu:not([hidden])').textContent();
      assert.ok(!oldMeItems.includes('Leave this node'), `old app #me menu must hide Leave this node (${oldMeItems})`);
      await oldRun.page.keyboard.press('Escape');

      await go(oldRun.page, '/settings/device');
      await oldRun.page.waitForSelector('.themeswitch', { timeout: 5000 });
      assert.equal(await oldRun.page.locator('#nodedevleave, #nodeleave, #nodeusephone').count(), 0, 'old app Settings › This device must hide Leave this node and Use on this phone');

      await go(oldRun.page, '/settings/accounts');
      await oldRun.page.waitForSelector('#lsignout', { timeout: 5000 });
      await oldRun.page.locator('#lsignout').click();
      await oldRun.page.waitForSelector('dialog[open]', { timeout: 8000 });
      assert.equal(await oldRun.page.locator('dialog[open] button', { hasText: 'Leave this node' }).count(), 0, 'old app unreachable Log out dialog must hide Leave this node');
      await oldRun.context.close();
    }

    // 8. Connect screen shows leave notice when device sign-out failed, allows retry and dismiss (412 & 1280 px)
    for (const width of [412, 1280]) {
      const { ctx, page, errors } = await openConnect(browser, width, {
        leave_notice: { node: 'Living room' },
        retry_leave_sign_out: { ok: true },
      });
      await page.waitForSelector('#leave-note:not([hidden])', { timeout: 5000 });
      const noteText = (await page.locator('#leave-note-msg').textContent()).trim();
      assert.ok(
        noteText.includes('This device may still be signed in on Living room') && noteText.includes('Settings › People'),
        `${width}: leave notice wording (${noteText})`
      );
      assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${width}: leave notice no overflow`);
      await page.screenshot({ path: path.join(SHOTS, `leave-note-${width}.png`) });
      await page.locator('#leave-retry').click({ timeout: 5000 });
      await page.waitForFunction(() => window.__calls.includes('retry_leave_sign_out') && document.getElementById('leave-note').hidden, null, { timeout: 5000 });
      assert.deepEqual(errors, []);
      await ctx.close();

      const d = await openConnect(browser, width, {
        leave_notice: { node: 'Living room' },
      });
      await d.page.waitForSelector('#leave-note:not([hidden])', { timeout: 5000 });
      await d.page.locator('#leave-dismiss').click({ timeout: 5000 });
      await d.page.waitForFunction(() => window.__calls.includes('dismiss_leave_notice') && document.getElementById('leave-note').hidden, null, { timeout: 5000 });
      assert.deepEqual(d.errors, []);
      await d.ctx.close();

      // 9. API token leave note (ended:false) hides Retry, explains API token must be replaced on node,
      //    and unconfirmed leave with kept phone account shows both note + "Use on this phone" (#back-phone).
      const apiNote = await openConnect(browser, width, {
        leave_notice: { node: 'Living room', api_token: true },
      });
      await apiNote.page.waitForSelector('#leave-note:not([hidden])', { timeout: 5000 });
      const apiMsg = (await apiNote.page.locator('#leave-note-msg').textContent()).trim();
      assert.ok(
        apiMsg.includes('API token') && apiMsg.includes('replaced on the node') && !apiMsg.includes('Settings › People'),
        `${width}: API token leave note wording (${apiMsg})`
      );
      assert.equal(await apiNote.page.locator('#leave-retry:not([hidden])').count(), 0, `${width}: API token leave note hides retry`);
      assert.ok((await apiNote.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${width}: API token note no overflow`);
      await apiNote.page.screenshot({ path: path.join(SHOTS, `leave-note-api-token-${width}.png`) });
      assert.deepEqual(apiNote.errors, []);
      await apiNote.ctx.close();

      const keptNote = await openConnect(browser, width, {
        leave_notice: { node: 'Living room', api_token: false },
        phone_account: { pubky: ANN, short_key: 'o3ft…wbmy', has_phone_session: true },
      });
      await keptNote.page.waitForSelector('#leave-note:not([hidden])', { timeout: 5000 });
      await keptNote.page.waitForSelector('#kept:not([hidden]) #back-phone', { timeout: 5000 });
      assert.ok(await keptNote.page.locator('#leave-retry').isVisible(), `${width}: retry visible alongside kept account`);
      assert.ok(await keptNote.page.locator('#back-phone').isVisible(), `${width}: Use on this phone visible alongside leave note`);
      await keptNote.page.screenshot({ path: path.join(SHOTS, `leave-note-kept-${width}.png`) });
      assert.deepEqual(keptNote.errors, []);
      await keptNote.ctx.close();

      // Unreadable pending sign-out blocks auto-opening phone mode, hides Retry, keeps Dismiss,
      // and keeps the note visible if dismiss fails.
      const unreadableNote = await openConnect(browser, width, {
        leave_notice: { node: '', api_token: false, unreadable: true },
        phone_saved: { pubky: ANN },
        dismiss_err: 'disk read-only',
      });
      await unreadableNote.page.waitForSelector('#leave-note:not([hidden])', { timeout: 5000 });
      const unreadMsg = (await unreadableNote.page.locator('#leave-note-msg').textContent()).trim();
      assert.ok(/sign-out could not be read/i.test(unreadMsg), `${width}: unreadable note wording (${unreadMsg})`);
      assert.equal(await unreadableNote.page.locator('#leave-retry:not([hidden])').count(), 0, `${width}: unreadable note hides retry`);
      assert.ok(!(await unreadableNote.page.evaluate(() => window.__calls.includes('open_phone'))), `${width}: unreadable note blocks phone auto-open`);
      assert.ok((await unreadableNote.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${width}: unreadable note no overflow`);
      await unreadableNote.page.screenshot({ path: path.join(SHOTS, `leave-note-unreadable-${width}.png`) });
      await unreadableNote.page.locator('#leave-dismiss').click({ timeout: 5000 });
      await unreadableNote.page.waitForSelector('#err:not([hidden])', { timeout: 5000 });
      assert.ok(await unreadableNote.page.locator('#leave-note').isVisible(), `${width}: failed dismiss keeps note`);
      assert.deepEqual(unreadableNote.errors, []);
      await unreadableNote.ctx.close();
    }

    // 10. Profile menu & Log out dialog leave controls stay busy while leaving and fire once
    {
      const run = await create(browser, 412, {
        mobile: true,
        touch: true,
        token: 'pml_test_busy_leave',
        fixtures: {
          '/me': { body: { role: 'listener', key: ANN, can: LISTENER_CAN, zones: [], owner: OLGA, owner_name: 'Olga Marchetti' } },
          '/info': { body: { name: 'Living room', version: '0.2.4', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/profiles': { body: [{ id: OLGA, name: 'Olga Marchetti' }] },
          '/me/homeserver': { body: { connected: false } },
          '/me/sources': { body: { policy: 'own', using: 'own', can_choose: false, sources: [] } },
          '/outputs': { body: [] },
        },
      });
      await run.context.route('**/v1/me/token', async (r) => r.abort('failed'));
      await run.context.addInitScript(() => {
        window.__leaveCount = 0;
        window.__resolveLeave = null;
        window.pmDesktop = { version: '0.2.4', channel: 'stable', platform: 'android', phoneAvailable: true, nodeLeave: true };
        window.__TAURI__ = {
          core: {
            invoke: (cmd) => {
              if (cmd === 'node_leave') {
                window.__leaveCount += 1;
                return new Promise((res) => { window.__resolveLeave = res; });
              }
              return Promise.resolve(null);
            },
          },
        };
      });

      await go(run.page, '/');
      await run.page.waitForSelector('#me', { timeout: 5000 });
      await run.page.locator('#me').click();
      await run.page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 });
      await run.page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Leave this node' }).click();
      await run.page.waitForFunction(() => window.__leaveCount === 1 && document.getElementById('me').getAttribute('aria-busy') === 'true', null, { timeout: 5000 });
      await run.page.locator('#me').click({ force: true });
      assert.equal(await run.page.locator('.popover.menu:not([hidden])').count(), 0, 'profile menu does not reopen while leaving');
      assert.equal(await run.page.evaluate(() => window.__leaveCount), 1, 'profile menu fires node_leave once');
      await run.page.evaluate(() => window.__resolveLeave && window.__resolveLeave(null));
      await run.page.waitForFunction(() => document.getElementById('me').getAttribute('aria-busy') !== 'true', null, { timeout: 5000 });

      await go(run.page, '/settings/accounts');
      await run.page.waitForSelector('#lsignout', { timeout: 5000 });
      await run.page.locator('#lsignout').click();
      await run.page.waitForSelector('dialog[open]', { timeout: 8000 });
      const dlgLeave = run.page.locator('dialog[open] button', { hasText: 'Leave this node' });
      await dlgLeave.click();
      await run.page.waitForFunction(() => window.__leaveCount === 1, null, { timeout: 5000 });
      assert.equal(await dlgLeave.getAttribute('aria-busy'), 'true', 'Log out dialog Leave this node shows busy state');
      await dlgLeave.click({ force: true });
      assert.equal(await run.page.evaluate(() => window.__leaveCount), 1, 'Log out dialog fires node_leave once');
      await run.page.evaluate(() => window.__resolveLeave && window.__resolveLeave(null));
      await run.page.waitForSelector('dialog[open]', { state: 'detached', timeout: 5000 });
      assert.deepEqual(run.state.errors, []);
      await run.context.close();
    }

    console.log('ui-connect-leave: all passed');
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
