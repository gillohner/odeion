// Phase 2 navigation, first-start, 5-page Settings & phone-mode isolation checks
// across 360, 412, and 1280 px viewports:
//   * Nav places & order: Home, Discover, Collections, Library (+ Zones only with a node) in both modes
//     (and in phone mode Collections shows once phone mode offers collections);
//   * Phone mode: zero mentions of nodes across pages/Settings except the single "Connect to a node" row on This device;
//   * First start (0 music): single "Connect your music" card (TIDAL, Qobuz, plus "Add a folder" with a node);
//   * Incomplete Get started: only the next undone step shows (1 row), not all steps at once;
//   * Settings <= 5 pages (Account, Music services, Playback, This device, This node owner-only),
//     listener sees 4 pages, <details class="set-adv"> is closed by default, and old routes redirect.
//   node tools/ui-simple-ux-places.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'simple-ux-places-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PHONE_CAPABILITIES = [
  'search', 'items', 'sources', 'bookmarks', 'listens', 'songs',
  'add-songs', 'homeserver-files', 'service-library', 'home', 'service-downloads',
];
const PHONE_SOURCES = [
  { id: 'tidal', name: 'TIDAL', description: 'Your TIDAL plan: search, albums and full tracks', status: 'not signed in', enabled: true, features: ['search', 'play'], stage: 'stable', downloadable: false, healthy: false },
  { id: 'qobuz', name: 'Qobuz', description: 'Your Qobuz plan: lossless streaming', status: 'not signed in', enabled: true, features: ['search', 'play'], stage: 'stable', downloadable: false, healthy: false },
];
const PHONE_FIXTURES = {
  '/info': {
    body: {
      mode: 'phone', capabilities: PHONE_CAPABILITIES, name: 'This phone', api: 'v1', version: '0.2.4', offline: false,
      library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false,
    },
  },
  '/me': { body: { role: 'owner', zones: [], pubky: { key: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } } },
  '/zones': { body: [] },
  '/sources': { body: PHONE_SOURCES },
  '/sources/tidal/signin': { body: { chosen: 'device', ways: [{ id: 'device', label: 'Code sign-in', note: 'Enter a code', available: true }, { id: 'paste', label: 'Paste token', note: 'Paste a token', action: 'import', available: true, advanced: true }], details: { unofficial: {} }, imports: [], places: ['tidal.json: not found'] } },
  '/sources/qobuz/unofficial': { body: { signed_in: false, enabled: false, quality: 'max', hires: true } },
  '/play-order': { body: { order: ['tidal', 'qobuz'], services: [{ id: 'tidal', name: 'TIDAL', connected: false }, { id: 'qobuz', name: 'Qobuz', connected: false }] } },
  '/home': { body: { empty_why: null, sections: [] } },
  '/library/artists': { body: [] },
  '/library/albums': { body: [] },
  '/library/tracks': { body: [] },
  '/playlists': { body: [] },
  '/favourites': { body: [] },
  '/phone/storage': { body: { on: false, bundled: false, total: 0, uploaded: 0, cant: 0 } },
};

const NODE_EMPTY_FIXTURES = {
  '/info': {
    body: {
      name: 'Living Room Node', api: 'v1', version: '0.2.4', offline: false,
      library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 1, outputs: 1, scanning: false,
    },
  },
  '/sources': { body: PHONE_SOURCES },
  '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'music', done: false, optional: false }, { id: 'speakers', done: false, optional: true }, { id: 'pubky', done: false, optional: true }] } },
  '/home': { body: { empty_why: null, sections: [] } },
};

const visibleNav = (page, width) => page.evaluate((w) => {
  const sel = w >= 600 ? '.sidebar .nav-item:not([data-view="settings"])' : '#bottomnav .bnav';
  return [...document.querySelectorAll(sel)]
    .filter((e) => e.getClientRects().length > 0 && getComputedStyle(e).display !== 'none')
    .map((e) => e.textContent.trim());
}, width);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const mobile = width < 600;
      const at = `${width}px`;

      // 1. Node owner with 0 music -> Home / Connect your music + Nav order + 5-page Settings + old routes
      {
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [], albums: [], fixtures: NODE_EMPTY_FIXTURES });
        try {
          await fx.go(page, '/');
          await page.waitForSelector('.connect-music-card', { timeout: 6000 });
          const nav = await visibleNav(page, width);
          check(JSON.stringify(nav) === JSON.stringify(['Home', 'Discover', 'Collections', 'Library', 'Zones']), `${at} node nav exact order: ${nav.join(', ')}`);
          const cardText = await page.locator('.connect-music-card').innerText();
          check(/Connect your music/.test(cardText) && /TIDAL/.test(cardText) && /Qobuz/.test(cardText) && /Add a folder/.test(cardText), `${at} node 0-music Home shows single Connect your music card (TIDAL, Qobuz, Add a folder)`);
          check((await page.locator('#main section .card').count()) <= 2 && !(await page.locator('#h-setup .setup-steps').count()), `${at} node 0-music Home does not show full Get started list alongside Connect your music`);
          if (mobile) {
            const cTargets = await page.evaluate(() => [...document.querySelectorAll('.connect-music-btns .btn, #setupadd')].map((e) => Math.round(e.getBoundingClientRect().height)));
            const hideOk = await page.evaluate(() => {
              const h = document.querySelector('#setuphide'); if (!h) return false;
              const r = h.getBoundingClientRect(); const cs = getComputedStyle(h, '::after');
              const reachH = parseFloat(cs.height) || r.height;
              const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
              const hitBot = document.elementFromPoint(cx, cy + 19);
              return reachH >= 44 && (hitBot === h || h.contains(hitBot));
            });
            check(cTargets.length >= 3 && cTargets.every((h) => h >= 44) && hideOk, `${at} node 0-music Home controls reach >= 44 px (${cTargets.join(',')}, hide ${hideOk})`);
          }

          // /discover and /collections routes work directly
          await fx.go(page, '/discover');
          await page.waitForFunction(() => document.title === 'Discover · Odeion' && /Discover/.test(document.querySelector('#main')?.textContent || ''));
          check(true, `${at} /discover opens Discover`);
          await fx.go(page, '/collections');
          await page.waitForFunction(() => /Collections/.test(document.querySelector('#main')?.textContent || '') && !document.querySelector('#main .libnav'));
          check(true, `${at} /collections opens Collections as its own entry without .libnav`);

          // Desktop Library still has subnav without Sources or Collections
          await fx.go(page, '/library');
          await page.waitForSelector('.libnav');
          const libChips = await page.$$eval('#main .libnav button', (bs) => bs.filter((b) => b.getClientRects().length > 0).map((b) => b.textContent.trim()));
          check(libChips.includes('Your library') && !libChips.includes('My music') && libChips.includes('Albums') && !libChips.includes('Sources') && !libChips.includes('Collections'), `${at} library bar visible with Your library (not My music, its tab) and without Sources or Collections (${libChips.join(', ')})`);

          // Settings 5 tabs + closed Advanced
          await fx.go(page, '/settings/accounts');
          await page.waitForSelector('.set-nav', { state: 'attached' });
          const tabs = await page.$$eval('#main [data-stab]', (ts) => ts.map((t) => [t.dataset.stab, t.textContent.trim()]));
          check(JSON.stringify(tabs) === JSON.stringify([['accounts', 'Account'], ['services', 'Music services'], ['playback', 'Playback'], ['device', 'This device'], ['node', 'This node']]), `${at} owner Settings has exact 5 tabs (${JSON.stringify(tabs)})`);
          for (const t of ['accounts', 'services', 'playback', 'node']) {
            await fx.go(page, `/settings/${t}`);
            await page.waitForSelector(`#set-${t} details.set-adv`, { state: 'attached' });
            const isOpen = await page.$eval(`#set-${t} details.set-adv`, (d) => d.open);
            check(!isOpen, `${at} owner /settings/${t} starts with Advanced closed`);
            if (mobile) {
              const advH = await page.$eval(`#set-${t} details.set-adv > summary`, (s) => Math.round(s.getBoundingClientRect().height));
              check(advH >= 44, `${at} owner /settings/${t} Advanced toggle >= 44 px (${advH})`);
            }
          }

          // Old routes open consolidated pages & targeted Advanced / service
          for (const [oldUrl, wantTab, wantAdv, wantSvc] of [
            ['/settings/privacy', 'accounts', true, null],
            ['/settings/home', 'accounts', true, null],
            ['/settings/apps', 'services', true, null],
            ['/settings/playfrom', 'playback', false, null],
            ['/settings/appearance', 'device', false, null],
            ['/settings/backup', 'node', true, null],
            ['/settings/usage', 'node', true, null],
            ['/settings/nodehome', 'node', true, null],
            ['/sources', 'services', false, null],
            ['/sources/tidal', 'services', false, 'tidal'],
            ['/source/qobuz', 'services', false, 'qobuz'],
          ]) {
            await fx.go(page, oldUrl);
            await page.waitForSelector(`#set-${wantTab}:not([hidden])`, { timeout: 5000 });
            if (wantAdv) {
              check(new URL(page.url()).pathname === oldUrl, `${at} old route ${oldUrl} keeps its path across navigation (${new URL(page.url()).pathname})`);
              await page.waitForSelector(`#set-${wantTab} details.set-adv`, { state: 'attached', timeout: 5000 });
              const advOpen = await page.$eval(`#set-${wantTab} details.set-adv`, (d) => d.open);
              check(advOpen, `${at} old route ${oldUrl} opens ${wantTab} with Advanced open`);
              await page.reload();
              await page.waitForSelector(`#set-${wantTab}:not([hidden])`, { timeout: 5000 });
              await page.waitForSelector(`#set-${wantTab} details.set-adv`, { state: 'attached', timeout: 5000 });
              const advAfterReload = await page.$eval(`#set-${wantTab} details.set-adv`, (d) => d.open);
              check(advAfterReload && new URL(page.url()).pathname === oldUrl, `${at} old route ${oldUrl} keeps its address and Advanced open after reload (${new URL(page.url()).pathname})`);
              if (!mobile) {
                // (Settings stays the marked entry; a tab pressed there takes the address with it, in the same history entry)
                const cur = await page.$$eval('.sidebar .nav-item[aria-current="page"]', (ns) => ns.map((n) => n.dataset.view).join());
                const n0 = await page.evaluate(() => history.length);
                await page.click(`#settab-${wantTab === 'node' ? 'accounts' : 'node'}`); await page.click(`#settab-${wantTab}`);
                const now = await page.evaluate(() => ({ p: location.pathname, n: history.length, arg: history.state && history.state.arg }));
                check(cur === 'settings' && now.p === `/settings/${wantTab}` && now.n === n0 && now.arg === wantTab, `${at} old route ${oldUrl}: Settings is marked, a tab pressed there gives its own address, no new entry (${cur}, ${JSON.stringify(now)}, ${n0})`);
              }
            }
            if (wantSvc) {
              await page.waitForSelector(`#servicesbox details[data-svc="${wantSvc}"]`, { timeout: 5000 });
              const svcOpen = await page.$eval(`#servicesbox details[data-svc="${wantSvc}"]`, (d) => d.open);
              check(svcOpen, `${at} old route ${oldUrl} opens ${wantSvc} inside Music services`);
            }
          }
          check(!state.errors.length, `${at} owner no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 2. Node owner WITH music + pending Get started steps -> only the next step (1 row); the last one that is
      //    needed brings the optional ones along, since the node ends the card with it
      {
        const steps = (contact, play) => ({ body: { show: true, hidden: false, steps: [{ id: 'play', done: play, optional: false }, { id: 'contact', done: contact, optional: false }, { id: 'speakers', done: false, optional: true }, { id: 'pubky', done: false, optional: true }] } });
        const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/me/first-steps': steps(false, false) } });
        const rows = () => page.$$eval('#h-setup .setup-step', (rs) => rs.map((r) => r.dataset.step).join());
        try {
          await fx.go(page, '/');
          await page.waitForSelector('#h-setup .setup-step', { timeout: 6000 });
          check(await rows() === 'play', `${at} Get started shows only the next step (${await rows()})`);
          state.fixtures['/me/first-steps'] = steps(false, true);
          await fx.go(page, '/');
          await page.waitForSelector('#h-setup [data-step="contact"]', { timeout: 6000 });
          check(await rows() === 'contact,speakers,pubky', `${at} the last needed step brings the optional ones (${await rows()})`);
          // The files being read: the card counts them, what is typed in it and the focus stay
          const scan = (tracks) => ({ body: { name: 'Fixture node', offline: false, scanning: true, library: { tracks, albums: 1, artists: 1, files: tracks, missing_files: 0 } } });
          state.fixtures['/info'] = scan(3);
          await fx.go(page, '/'); await page.waitForSelector('#setupcontact');
          await page.fill('#setupcontact', 'me@exam');
          const asks = () => state.hits.filter((h) => h.v === '/me/first-steps').length; const a0 = asks();
          await page.waitForTimeout(100); for (let i = 0; i < 60 && asks() < a0 + 2; i++) await sleep(100);
          await sleep(200);
          const said = () => page.evaluate(() => document.querySelector('#h-setup [role="status"]')?.textContent || '');
          const first = await said(); state.fixtures['/info'] = scan(8);
          const on = await page.waitForFunction(() => /8 songs/.test(document.querySelector('#h-setup [role="status"]')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false);
          check(/3 songs/.test(first) && on, `${at} the card counts the files while they are read (${first} → ${await said()})`);
          const typed = await page.evaluate(() => [document.querySelector('#setupcontact')?.value, document.activeElement?.id].join());
          check(asks() >= a0 + 2 && typed === 'me@exam,setupcontact', `${at} the contact typed while the files are read stays, with the focus (${typed})`);
          check(!state.errors.length, `${at} setup next-step no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 2b. Connect your music, then a sign-in on the same page: Home goes on with the next step
      {
        const fresh = JSON.parse(JSON.stringify(NODE_EMPTY_FIXTURES));
        fresh['/sources/qobuz/unofficial'] = { body: { signed_in: false, enabled: false, quality: 'max', hires: true } };
        fresh['/me/first-steps'].body.steps = [{ id: 'music', done: false, optional: false }, { id: 'play', done: false, optional: false }, { id: 'contact', done: false, optional: false }];
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [], albums: [], fixtures: fresh });
        try {
          await fx.go(page, '/');
          await page.click('.connect-music-card [data-connect-svc="qobuz"]');
          await page.evaluate(() => { window.open = () => ({ opener: null, location: { set href(_) {} }, close() {} }); });
          await page.route('**/v1/sources/qobuz/unofficial/browser', (r) => {
            state.fixtures['/sources/qobuz/unofficial'] = { body: { signed_in: false, enabled: false, quality: 'max', hires: true, browser_pending: true } };
            return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: 'https://www.qobuz.com/signin/oauth?ext_app_id=100000000&redirect_url=mock', expires_at: Math.floor(Date.now() / 1000) + 600 }) });
          });
          // (the node now plays from an account: it no longer lists the music step)
          await page.route('**/v1/sources/qobuz/unofficial/browser/finish', (r) => {
            state.fixtures['/sources'] = { body: PHONE_SOURCES.map((x) => (x.id === 'qobuz' ? { ...x, status: 'signed in', healthy: true } : x)) };
            state.fixtures['/sources/qobuz/unofficial'] = { body: { signed_in: true, user: 'me', enabled: true, quality: 'max', hires: true, health: { ok: true, detail: 'ok' } } };
            state.fixtures['/me/first-steps'].body.steps.shift();
            return r.fulfill({ contentType: 'application/json', body: '{"signed_in":true}' });
          });
          await page.locator('#qbin').click();
          await page.locator('#qbpastedet > summary').click();
          await page.locator('#qbfinish [name="text"]').fill('http://127.0.0.1:7788/qobuz/callback/n?code_autorisation=ok');
          await page.locator('#qbfinish button[type="submit"]').click();
          await page.waitForSelector('#qbout', { timeout: 6000 });
          await page.click(mobile ? '#bottomnav [data-bnav="home"]' : '.sidebar [data-view="home"]');
          const next = await page.waitForFunction(() => { const x = [...document.querySelectorAll('#h-setup .setup-step')].map((e) => e.dataset.step); return x.length && x.join(); }, null, { timeout: 6000 }).then((h) => h.jsonValue(), () => 'none');
          check(next === 'play' && await page.locator('.connect-music-card').count() === 0, `${at} after a sign-in Home goes on with Play something (${next})`);
          check(!state.errors.length, `${at} sign-in no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 2c. A folder added elsewhere, no song read yet: the password for apps to be made anew still comes first
      //     (`token`: made here; `token_config`: changed in the node's config)
      for (const tok of ['token', 'token_config']) {
        const fresh = JSON.parse(JSON.stringify(NODE_EMPTY_FIXTURES)); const undone = (id) => ({ id, done: false, optional: false });
        fresh['/me/first-steps'].body.steps = ['music', 'play', 'contact'].map(undone);
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [], albums: [], fixtures: fresh });
        try {
          await fx.go(page, '/'); await page.waitForSelector('.connect-music-card');
          state.fixtures['/me/first-steps'].body.steps = [tok, 'play', 'contact'].map(undone);
          state.fixtures['/info'] = { body: { name: 'Fixture node', offline: false, scanning: true, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } };
          // (the same page all along: it remembers that it showed the music step)
          await page.evaluate(() => document.querySelector('[data-view="playlists"]').click()); await page.waitForFunction(() => location.pathname === '/playlists' && !document.querySelector('#h-setup')); // (drawn, not only the address)
          await page.click(mobile ? '#bottomnav [data-bnav="home"]' : '.sidebar [data-view="home"]');
          const first = await page.waitForFunction(() => { const c = document.querySelector('#h-setup .setup-card'); return c && [...c.querySelectorAll('.setup-step')].map((e) => e.dataset.step).join() + (c.classList.contains('connect-music-card') ? 'connect' : ''); }, null, { timeout: 6000 }).then((h) => h.jsonValue(), () => 'none');
          check(first === tok, `${at} ${tok}: a new password for apps comes before the music step while files are read (${first})`);
          check(!state.errors.length, `${at} ${tok} first: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 3. Listener -> 4 Settings pages (no This node)
      {
        const { context, page, state } = await fx.create(browser, width, { mobile, role: 'listener', token: 'pml_fixture-listener' });
        try {
          await fx.go(page, '/settings');
          await page.waitForSelector('.set-nav');
          const ltabs = await page.$$eval('#main [data-stab]', (ts) => ts.map((t) => t.dataset.stab));
          check(JSON.stringify(ltabs) === JSON.stringify(['accounts', 'services', 'playback', 'device']), `${at} listener sees exact 4 Settings tabs (${ltabs.join(', ')})`);
          await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
          await fx.go(page, '/settings/accounts');
          await page.waitForSelector('#set-accounts:not([hidden])', { timeout: 5000 });
          await sleep(150);
          const ownAccToast = await page.evaluate(() => (document.querySelector('#toast')?.textContent || '').trim());
          check(!/node’s owner/.test(ownAccToast), `${at} listener visiting /settings/accounts shows no owner-only notice (${JSON.stringify(ownAccToast)})`);
          for (const addr of ['/settings/node', '/settings/backup', '/settings/usage', '/settings/nodehome']) {
            await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
            await fx.go(page, addr);
            await page.waitForSelector('#set-accounts:not([hidden])', { timeout: 5000 });
            const msg = await page.waitForFunction(() => { const t = document.querySelector('#toast'); return t && t.classList.contains('show') && /node’s owner/.test(t.textContent || '') ? t.textContent.trim() : null; }, null, { timeout: 3000 }).then((h) => h.jsonValue(), () => '');
            const landed = new URL(page.url()).pathname;
            check(landed === '/settings/accounts' && /Those settings belong to the node’s owner/.test(msg), `${at} listener visiting ${addr} lands on ${landed} and says "${msg}"`);
          }
          check(!state.errors.length, `${at} listener no page errors`);
        } finally { await context.close(); }
      }

      // 4. Phone mode -> Home, Discover, Library (no Zones; Collections hidden until phone offers collections; on
      //    >= 600 px My songs too, at the foot of the menu: both open the phone's songs, one is marked), Connect your music without Add a folder, 4 Settings tabs,
      //    PUT /v1/play-order persists, >= 44 px phone touch targets, no overflow/bnav clip, zero node mentions outside "Connect to a node"
      {
        const putOrders = [];
        let playOrderNow = ['tidal', 'qobuz'];
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [], albums: [], fixtures: PHONE_FIXTURES });
        await page.route('**/v1/play-order', (r) => {
          const req = r.request();
          if (req.method() === 'PUT') {
            const b = JSON.parse(req.postData() || '{}');
            putOrders.push(b);
            if (Array.isArray(b.order)) playOrderNow = b.order;
          }
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              order: playOrderNow,
              services: playOrderNow.map((id) => ({ id, name: id === 'tidal' ? 'TIDAL' : 'Qobuz', connected: false })),
            }),
          });
        });
        try {
          await fx.go(page, '/');
          await page.waitForSelector('.connect-music-card', { timeout: 6000 });
          if (mobile) {
            const cBtns = await page.evaluate(() => [...document.querySelectorAll('.connect-music-btns .btn')].map((b) => Math.round(b.getBoundingClientRect().height)));
            check(cBtns.length === 2 && cBtns.every((h) => h >= 44), `${at} phone 0-music Home buttons >= 44 px (${cBtns.join(',')})`);
          }
          const pnav = await visibleNav(page, width);
          const expectedPhoneNav = width >= 600 ? ['Home', 'Discover', 'Library', 'My songs'] : ['Home', 'Discover', 'Library'];
          check(JSON.stringify(pnav) === JSON.stringify(expectedPhoneNav), `${at} phone nav exact order (no Zones/Collections): ${pnav.join(', ')}`);
          if (width >= 600) {
            const offA11y = await page.evaluate(() => { const b = document.querySelector('.nav-item.nav-offline'); return b ? [b.title, b.getAttribute('aria-label')] : []; });
            check(offA11y[0] === 'My songs' && offA11y[1] === 'My songs', `${at} phone .nav-offline announces "My songs" (${JSON.stringify(offA11y)})`);
            // Library and My songs open the same page, which marks My songs; Bookmarks and a song's page are Library's
            const marked = () => page.evaluate(() => [...document.querySelectorAll('.sidebar .nav-item')].filter((b) => b.classList.contains('on') || b.hasAttribute('aria-current')).map((b) => `${b.textContent.trim()}${b.classList.contains('on') && b.getAttribute('aria-current') === 'page' ? '' : ' (half)'}`).join());
            for (const entry of ['library', 'downloads']) {
              await page.locator('.sidebar .nav-item[data-view="home"]').click();
              await page.waitForFunction(() => location.pathname === '/' && document.querySelector('.connect-music-card'), null, { timeout: 6000 });
              check(await marked() === 'Home', `${at} phone menu: Home is marked on Home (${await marked()})`);
              const there = await page.locator(`.sidebar .nav-item[data-view="${entry}"]`).click({ timeout: 4000 })
                .then(() => page.waitForFunction(() => location.pathname === '/downloads' && /^My songs/.test(document.querySelector('#main h2')?.textContent || ''), null, { timeout: 6000 })).then(() => true, () => false);
              check(there && await marked() === 'My songs', `${at} phone menu: ${entry === 'library' ? 'Library' : 'My songs'} opens the phone's songs, only My songs is marked (${there}, ${await marked()})`);
            }
            await page.evaluate(() => document.querySelector('#main .libnav [data-libnav="favourites"]').click());
            await page.waitForFunction(() => location.pathname === '/favourites' && /^Bookmarks/.test(document.querySelector('#main h2')?.textContent || ''), null, { timeout: 6000 });
            check(await marked() === 'Library', `${at} phone menu: Library is marked on Bookmarks (${await marked()})`);
            state.fixtures['/item/song/lib-1'] = { body: { ...fx.itemPage('song', 'lib-1', [fx.track]), section: 'home' } }; // (the phone's answer names no page of the library)
            await fx.go(page, '/song/lib-1');
            await page.waitForFunction((t) => (document.querySelector('#main .hero')?.textContent || '').includes(t), fx.track.title, { timeout: 6000 });
            check(await marked() === 'Library', `${at} phone menu: Library is marked on a song's page (${await marked()})`);
            await page.locator('.sidebar .nav-item[data-view="home"]').click();
            await page.waitForFunction(() => location.pathname === '/' && document.querySelector('.connect-music-card'), null, { timeout: 6000 });
          }
          const cardText = await page.locator('.connect-music-card').innerText();
          check(/Connect your music/.test(cardText) && /TIDAL/.test(cardText) && /Qobuz/.test(cardText) && !/Add a folder/i.test(cardText), `${at} phone 0-music Home shows Connect your music (TIDAL, Qobuz, no Add a folder)`);
          if (mobile) {
            const mMetrics = await page.evaluate(() => {
              const btns = [...document.querySelectorAll('.connect-music-btns .btn')].map((b) => Math.round(b.getBoundingClientRect().height));
              const bnav = [...document.querySelectorAll('#bottomnav .bnav')]
                .filter((b) => b.getClientRects().length > 0 && getComputedStyle(b).display !== 'none')
                .map((b) => { const r = b.getBoundingClientRect(); const s = b.querySelector('span')?.getBoundingClientRect(); return { ok: r.top >= 0 && r.bottom <= innerHeight + 1 && (!s || s.width > 8) }; });
              return { overflow: document.documentElement.scrollWidth - innerWidth, btns, bnavOk: bnav.length > 0 && bnav.every((x) => x.ok) };
            });
            check(mMetrics.overflow <= 0 && mMetrics.bnavOk && mMetrics.btns.every((h) => h >= 44), `${at} phone Home layout: no overflow (${mMetrics.overflow}), bnav fits (${mMetrics.bnavOk}), buttons >= 44 px (${mMetrics.btns.join(',')})`);
          }

          const nodeWordMatches = [];
          for (const url of ['/', '/search', '/library', '/downloads', '/settings/accounts', '/settings/services', '/settings/services?source=tidal', '/settings/services?source=qobuz', '/settings/playback']) {
            await fx.go(page, url);
            // (the page itself, not its skeleton; every way to sign in is read too)
            const want = { '/': '#h-none:not([hidden])', '/search': '#sexplore', '/library': '#main h2', '/downloads': '#main h2', '/settings/accounts': '#set-accounts .set-row', '/settings/services': '#servicesbox details[data-svc]', '/settings/services?source=tidal': '#servicesbox [data-sg="other"]', '/settings/services?source=qobuz': '#qbin', '/settings/playback': '#gorder .porder-row' }[url];
            await page.waitForSelector(want, { timeout: 6000 });
            await sleep(100);
            await page.evaluate(() => document.querySelectorAll('#main details:not([data-svc])').forEach((d) => { d.open = true; }));
            if (/source=tidal/.test(url)) {
              await page.click('#servicesbox [data-sg-way="paste"]'); await page.waitForSelector('#servicesbox [data-sg="file"]');
              await page.evaluate(() => document.querySelectorAll('#main details:not([data-svc])').forEach((d) => { d.open = true; }));
              check(/this phone looked/.test(await page.locator('#servicesbox').innerText()), `${at} phone: the other way to sign in is read too`);
            }
            if (url === '/library') {
              const pPath = await page.evaluate(() => location.pathname);
              check(pPath === '/downloads', `${at} phone /library redirects to /downloads (${pPath})`);
            }
            const hits = await page.evaluate(() => {
              const m = document.querySelector('#main'); const txt = [m?.innerText || '', ...[...(m ? m.querySelectorAll('[title], [aria-label], [placeholder]') : [])].flatMap((e) => ['title', 'aria-label', 'placeholder'].map((a) => e.getAttribute(a) || ''))].join('\n');
              return txt.match(/\bnodes?\b/gi) || [];
            });
            if (hits.length) nodeWordMatches.push(`${url}: ${hits.join(',')}`);
          }
          check(nodeWordMatches.length === 0, `${at} phone mode has zero node mentions outside This device (${nodeWordMatches.join('; ')})`);

          // Reorder Play from in phone Settings › Playback sends PUT /v1/play-order and updates order
          await page.waitForSelector('#gorder [data-odown="0"]', { timeout: 4000 });
          await page.click('#gorder [data-odown="0"]');
          await page.waitForFunction(() => document.querySelector('#gorder .porder-row:first-child')?.textContent.includes('Qobuz'), null, { timeout: 4000 });
          check(putOrders.length === 1 && JSON.stringify(putOrders[0].order) === JSON.stringify(['qobuz', 'tidal']), `${at} phone Playback sends PUT /v1/play-order on reorder (${JSON.stringify(putOrders[0])})`);

          await fx.go(page, '/settings/device');
          await page.waitForSelector('#phoneleave');
          if (mobile) {
            const devOverflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            check(devOverflow <= 0, `${at} phone Settings This device no horizontal overflow (${devOverflow})`);
          }
          const devNodeHits = await page.evaluate(() => {
            const p = document.querySelector('#set-device');
            const matches = [];
            for (const row of p ? p.querySelectorAll('.set-row') : []) {
              if (/\bnode\b/i.test(row.innerText)) matches.push(row.innerText.trim().replace(/\s+/g, ' '));
            }
            return matches;
          });
          check(devNodeHits.length === 1 && /Connect to a node/.test(devNodeHits[0]), `${at} phone This device has exactly one Connect to a node row (${JSON.stringify(devNodeHits)})`);
          check(!state.errors.length, `${at} phone no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 4b. Phone mode: a Home row shows as soon as it answers, however slow another one is; and a song both services
      //     have plays from the one that is first in Settings › Playback
      {
        const signed = PHONE_SOURCES.map((x) => ({ ...x, status: 'signed in', healthy: true }));
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [], albums: [], fixtures: { ...PHONE_FIXTURES, '/sources': { body: signed },
          '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [{ uri: 'https://tidal.com/track/42', page: 'https://tidal.com/track/42', title: 'Says', artist: 'Nils', kind: 'track', playable: 'tidal:track:42', also_on: [] }], tags: [] } } } });
        let free; const slow = new Promise((r) => { free = r; });
        await page.route('**/v1/discover/explore/new?**', async (r) => { await slow; await r.fulfill({ contentType: 'application/json', body: '{"section":"new","items":[],"tags":[]}' }).catch(() => {}); });
        let order = ['qobuz', 'tidal'];
        await page.route('**/v1/play-order', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ order, services: order.map((id) => ({ id, name: id, connected: true })) }) }));
        const hit = (id, uri) => ({ source: id, status: 'ok', ms: 1, hits: [{ kind: 'song', title: 'Says', subtitle: 'Nils', id: uri, page: uri, uri, keys: ['isrc:DEH742201234'] }], counts: [] });
        await page.route('**/v1/search?**', (r) => r.fulfill({ contentType: 'application/x-ndjson', body: `${JSON.stringify(hit('tidal', 'https://tidal.com/track/42'))}\n${JSON.stringify(hit('qobuz', 'https://open.qobuz.com/track/7'))}\n` }));
        try {
          await fx.go(page, '/search');
          const shown = await page.waitForFunction(() => { const e = document.querySelector('#ex-trending-songs'); return e && !e.hidden && /Says/.test(e.textContent); }, null, { timeout: 5000 }).then(() => true, () => false);
          free();
          check(shown, `${at} phone Discover shows a row that answered while another is still read`);
          for (const [first, id] of [['qobuz', '7'], ['tidal', '42']]) {
            order = first === 'qobuz' ? ['qobuz', 'tidal'] : ['tidal', 'qobuz'];
            await fx.go(page, '/search?q=says');
            const html = await page.waitForFunction((f) => { const e = document.querySelector('#sresults'); return e && /Says/.test(e.textContent) && new RegExp(f).test(e.innerHTML) ? e.innerHTML : null; }, id === '7' ? 'qobuz.com/track/7|qobuz-7' : 'tidal.com/track/42|tidal-42', { timeout: 5000 }).then((h) => h.jsonValue(), () => page.evaluate(() => document.querySelector('#sresults')?.innerHTML || ''));
            const mine = first === 'qobuz' ? /qobuz\.com\/track\/7|qobuz-7/ : /tidal\.com\/track\/42|tidal-42/;
            const other = first === 'qobuz' ? /tidal\.com\/track\/42|tidal-42/ : /qobuz\.com\/track\/7|qobuz-7/;
            check(mine.test(html) && !other.test(html), `${at} phone Search: a song on both plays from ${first} when it is first (${html.match(/(data-[a-z]+|href)="[^"]*(track|tidal-|qobuz-|u-)[^"]*"/g)?.slice(0, 3).join(' ')})`);
          }
          check(!state.errors.length, `${at} phone order no page errors (${state.errors.join('; ')})`);
        } finally { free(); await context.close(); }
      }

      // 5. Phone mode once phone offers collections -> Home, Discover, Collections, Library (no Zones)
      {
        const colFixtures = {
          ...PHONE_FIXTURES,
          '/info': { body: { ...PHONE_FIXTURES['/info'].body, capabilities: [...PHONE_CAPABILITIES, 'collections'] } },
        };
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [], albums: [], fixtures: colFixtures });
        try {
          await fx.go(page, '/');
          await page.waitForSelector('.connect-music-card', { timeout: 6000 });
          const cnav = await visibleNav(page, width);
          const expectedColNav = width >= 600 ? ['Home', 'Discover', 'Collections', 'Library', 'My songs'] : ['Home', 'Discover', 'Collections', 'Library'];
          check(JSON.stringify(cnav) === JSON.stringify(expectedColNav), `${at} phone with collections capability shows exact order: ${cnav.join(', ')}`);
          check(!state.errors.length, `${at} phone+collections no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 6. The Android app's playback log is on This device for everyone who has the app: the owner, a person the owner
      //    added, the app without a node, and the app whose node is out of reach
      for (const [who, opts] of [
        ['owner', {}],
        ['listener', { role: 'listener', token: 'pml_fixture-listener' }],
        ['app without a node', { tracks: [], albums: [], fixtures: PHONE_FIXTURES }],
        ['node out of reach', { offline: true }],
      ]) {
        const { context, page, state } = await fx.create(browser, width, { mobile, ...opts });
        await context.addInitScript(() => {
          window.__copied = [];
          window.pmDesktop = { version: '0.2.4', platform: 'android', playbackLog: true };
          window.__TAURI_INTERNALS__ = { invoke: async (c) => (c === 'playback_log' ? 'Odeion playback log' : null) };
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied.push(t); } } });
        });
        try {
          // (the app opens on Downloads while its node is out of reach, whatever the address: Settings is a press from there)
          if (opts.offline) { await fx.go(page, '/'); await page.waitForFunction(() => location.pathname === '/downloads'); await page.$eval('.nav-item[data-view="settings"]', (b) => b.click()); }
          else await fx.go(page, '/settings/device');
          await page.waitForSelector('#main .themeswitch', { timeout: 8000 });
          const log = await page.$$eval('#pmdlogcopy', (bs) => bs.map((b) => { const p = b.closest('[id^="set-"]'); return { page: p ? p.id : 'only page', shown: b.getClientRects().length > 0, share: !!b.parentElement.querySelector('#pmdlogshare') }; }));
          check(log.length === 1 && log[0].shown && log[0].share && log[0].page === (who === 'node out of reach' ? 'only page' : 'set-device'), `${at} ${who}: the playback log is on This device (${JSON.stringify(log)})`);
          if (log.length === 1) {
            await page.focus('#pmdlogcopy'); await page.keyboard.press('Enter');
            const got = await page.waitForFunction(() => window.__copied[0] === 'Odeion playback log' && document.activeElement && document.activeElement.id === 'pmdlogcopy', null, { timeout: 5000 }).then(() => true, () => false);
            check(got, `${at} ${who}: Copy takes the log and keeps the focus`);
            await page.evaluate(() => {
              window.__origClip = navigator.clipboard;
              window.__origExec = document.execCommand;
              window.__execCopied = [];
              const t = document.querySelector('#toast'); if (t) { t.classList.remove('show'); t.textContent = ''; }
              Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
              document.execCommand = (cmd) => { if (cmd === 'copy') { window.__execCopied.push(document.activeElement?.value || ''); return true; } return false; };
            });
            await page.click('#pmdlogcopy');
            await page.waitForFunction(() => document.querySelector('#toast')?.classList.contains('show'), null, { timeout: 3000 });
            const logFallbackOk = await page.evaluate(() => ({ toast: document.querySelector('#toast')?.textContent?.trim() || '', copied: window.__execCopied.slice() }));
            check(logFallbackOk.toast === 'Playback log copied' && logFallbackOk.copied[0] === 'Odeion playback log', `${at} ${who}: Copy playback log falls back to execCommand (${JSON.stringify(logFallbackOk)})`);
            await page.evaluate(() => {
              const t = document.querySelector('#toast'); if (t) { t.classList.remove('show'); t.textContent = ''; }
              document.execCommand = () => false;
            });
            await page.click('#pmdlogcopy');
            await page.waitForFunction(() => document.querySelector('#toast')?.classList.contains('show'), null, { timeout: 3000 });
            const logFallbackFail = await page.evaluate(() => ({ toast: document.querySelector('#toast')?.textContent?.trim() || '', err: document.querySelector('#toast')?.classList.contains('error') || false }));
            check(logFallbackFail.err && logFallbackFail.toast === 'Couldn’t copy to clipboard', `${at} ${who}: refused clipboard shows error toast (${JSON.stringify(logFallbackFail)})`);
            await page.evaluate(() => {
              const t = document.querySelector('#toast'); if (t) { t.classList.remove('show'); t.textContent = ''; }
              Object.defineProperty(navigator, 'clipboard', { configurable: true, value: window.__origClip });
              document.execCommand = window.__origExec;
            });
            const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            check(over <= 0, `${at} ${who}: This device fits the screen (${over})`);
          }
          check(!state.errors.length, `${at} ${who}: playback log no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
