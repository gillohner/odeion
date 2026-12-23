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
  '/sources/tidal/signin': { body: { chosen: 'device', ways: [{ id: 'device', label: 'Code sign-in', note: 'Enter a code', available: true }, { id: 'paste', label: 'Paste token', note: 'Paste a token', available: true, advanced: true }], details: { unofficial: {} } } },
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
          check(libChips.includes('My music') && libChips.includes('Albums') && !libChips.includes('Sources') && !libChips.includes('Collections'), `${at} library bar visible with My music and without Sources or Collections (${libChips.join(', ')})`);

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
            ['/settings/apps', 'services', true, null],
            ['/settings/playfrom', 'playback', false, null],
            ['/settings/appearance', 'device', false, null],
            ['/settings/backup', 'node', true, null],
            ['/sources', 'services', false, null],
            ['/sources/tidal', 'services', false, 'tidal'],
            ['/source/qobuz', 'services', false, 'qobuz'],
          ]) {
            await fx.go(page, oldUrl);
            await page.waitForSelector(`#set-${wantTab}:not([hidden])`, { timeout: 5000 });
            if (wantAdv) {
              const advOpen = await page.$eval(`#set-${wantTab} details.set-adv`, (d) => d.open);
              check(advOpen, `${at} old route ${oldUrl} opens ${wantTab} with Advanced open`);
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

      // 2. Node owner WITH music + pending Get started steps -> only NEXT undone step shown (1 row)
      {
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          fixtures: {
            '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'music', done: true, optional: false }, { id: 'speakers', done: false, optional: true }, { id: 'pubky', done: false, optional: true }] } },
          },
        });
        try {
          await fx.go(page, '/');
          await page.waitForSelector('#h-setup .setup-step', { timeout: 6000 });
          const rows = await page.$$eval('#h-setup .setup-step', (rs) => rs.map((r) => r.textContent.trim()));
          check(rows.length === 1 && /Play on your speakers/.test(rows[0]) && !/Pubky/.test(rows[0]), `${at} Get started shows only the next step (${rows.length}: ${rows[0].slice(0, 60)})`);
          check(!state.errors.length, `${at} setup next-step no page errors`);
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
          await fx.go(page, '/settings/node');
          await page.waitForSelector('#set-accounts:not([hidden])', { timeout: 5000 });
          check(true, `${at} listener visiting /settings/node falls back safely to Account`);
          check(!state.errors.length, `${at} listener no page errors`);
        } finally { await context.close(); }
      }

      // 4. Phone mode -> Home, Discover, Library/My songs (no Zones; Collections hidden until phone offers collections;
      //    no duplicate Library + My songs on >= 600 px), Connect your music without Add a folder, 4 Settings tabs,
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
          const expectedPhoneNav = width >= 600 ? ['Home', 'Discover', 'My songs'] : ['Home', 'Discover', 'Library'];
          check(JSON.stringify(pnav) === JSON.stringify(expectedPhoneNav), `${at} phone nav exact order (single songs entry, no Zones/Collections): ${pnav.join(', ')}`);
          if (width >= 600) {
            const offA11y = await page.evaluate(() => { const b = document.querySelector('.nav-item.nav-offline'); return b ? [b.title, b.getAttribute('aria-label')] : []; });
            check(offA11y[0] === 'My songs' && offA11y[1] === 'My songs', `${at} phone .nav-offline announces "My songs" (${JSON.stringify(offA11y)})`);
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
            await sleep(300);
            if (url === '/library') {
              const pPath = await page.evaluate(() => location.pathname);
              check(pPath === '/downloads', `${at} phone /library redirects to /downloads (${pPath})`);
            }
            const hits = await page.evaluate(() => {
              const txt = (document.querySelector('#main')?.innerText || '');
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
          const expectedColNav = width >= 600 ? ['Home', 'Discover', 'Collections', 'My songs'] : ['Home', 'Discover', 'Collections', 'Library'];
          check(JSON.stringify(cnav) === JSON.stringify(expectedColNav), `${at} phone with collections capability shows exact order: ${cnav.join(', ')}`);
          check(!state.errors.length, `${at} phone+collections no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
