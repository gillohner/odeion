// Phone mode: the Android app serves this web UI from its own backend on the phone, with no node.
// Its /v1/info says mode "phone" and lists what it can do (capabilities); the page shows only
// those features and asks the phone for nothing else. Real candidate assets on the fixture origin
// (tools/ui-fixture.js); the phone's backend stood in for here, answering 503 for anything it
// doesn't serve, as the app's does. At 360 and 1280 px:
//   * phone: body.phone; Home, Your library and Zones are not offered; the search box is; a search
//     shows the TIDAL hit, with Everywhere and the phone's sources as its scopes only; Settings has
//     "This phone" with its streaming accounts and "Connect to a node" (busy at once, sent once);
//     no request went to zones (but the boot's own first read, once a load), events, Home, tags,
//     reviews, Pubky, playlists or favourites; a network change or a tap on the status opens no
//     events socket and shows no "Node offline" (it stays connected);
//   * a service's album page (however it is reached) has no Add to collection… in its ⋯ on the phone;
//   * a node (its /v1/info without mode): nothing of that is hidden, it reads its zones, and the
//     album page's ⋯ has it.
//   node tools/ui-phone-mode.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-mode-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PHONE_INFO = { mode: 'phone', capabilities: ['search', 'items', 'sources'], name: 'This phone', api: 'v1', version: '0.2.4', offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false };
const SOURCES = [
  { id: 'tidal', name: 'TIDAL', description: 'TIDAL', status: 'signed in', enabled: true, features: ['search', 'stream'], stage: 'stable', downloadable: false, healthy: true },
  { id: 'qobuz', name: 'Qobuz', description: 'Qobuz', status: 'not signed in', enabled: true, features: ['search', 'stream'], stage: 'stable', downloadable: false, healthy: false },
];
const HIT = { kind: 'song', id: 'tidal-4242', title: 'Harbour Lights', subtitle: 'Phone Fixture Band', keys: ['isrc:XX0000000001'], uri: 'tidal:track:4242', sources: ['tidal'] };
// What the phone's backend serves (everything else: 503, as pm-offline's server does)
const SERVED = (v) => ['/info', '/me', '/zones', '/sources', '/play-order', '/search'].includes(v) || /^\/item\//.test(v) || /^\/sources\/[^/]+\//.test(v);
// Never asked of a phone that lists none of these capabilities
const FORBIDDEN = [/^\/zones/, /^\/events/, /^\/home/, /^\/tags/, /^\/reviews/, /^\/pubky/, /^\/playlists/, /^\/favourites/, /^\/search\/tags/, /^\/presence/, /^\/outputs/];

const record = async (run) => {
  run.reqs = [];
  run.page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/v1/')) run.reqs.push(`${r.method()} ${u.pathname.slice(3)}`); });
  // A WebSocket (the node's /v1/events) recorded as the page opens it
  await run.context.addInitScript(() => {
    window.__ws = []; window.__inv = [];
    const WS = window.WebSocket;
    window.WebSocket = function (url, p) { window.__ws.push(String(url)); return new WS(url, p); };
    window.WebSocket.prototype = WS.prototype; Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    // The app's Tauri bridge: the phone's commands are recorded and never settle (the app leaves the page)
    window.__TAURI__ = { core: { invoke: (cmd) => { window.__inv.push(cmd); return new Promise(() => {}); } } };
  });
};
// A service's own album page (the source-item page: a Qobuz album here), opened from the page's
// history as Back would open it (phone mode links to none today; its ⋯ offers no Add to collection…
// however it is reached)
const ALBUM = { title: 'Harbour', creator: 'Phone Fixture Band', year: 2024, url: 'https://www.qobuz.com/album/7', image: null,
  tracks: [{ url: 'https://www.qobuz.com/track/71', title: 'Harbour Lights', track_no: 1, duration_ms: 200000 }] };
const ALBUM_FIXTURES = { '/sources': { body: SOURCES }, '/sources/qobuz/items/7': { body: ALBUM } };
// The labels of a service album's ⋯ (Play next, Add to queue, and Add to collection… where collections are kept)
const albumMenu = async (p) => {
  const b = await p.$('#main #amenu'); if (!b) return null;
  await b.click();
  await p.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 2000 }).catch(() => {});
  const items = await p.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((e) => e.textContent.trim()));
  await p.keyboard.press('Escape');
  return items;
};
const openAlbum = async (p) => {
  await fx.go(p, '/search'); await sleep(600);
  await p.evaluate(() => {
    history.pushState({ v: 'source-item', arg: { source: 'qobuz', id: '7' }, depth: 1 }, '', '/search');
    history.pushState({ v: 'search', depth: 2 }, '', '/search');
  });
  await sleep(300); await p.goBack().catch(() => {});
  return p.waitForSelector('#main #aplay', { timeout: 5000 }).then(() => true).catch(() => false);
};
const phoneRun = async (browser, w, extra = {}) => {
  const run = await fx.create(browser, w, { mobile: w < 600 });
  run.served503 = [];
  await run.context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
    const req = route.request(); const u = new URL(req.url()); const v = u.pathname.slice(3);
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (extra[v]) return json(extra[v].body, extra[v].status || 200);
    if (!SERVED(v)) { run.served503.push(`${req.method()} ${v}`); return json({ error: 'Not available on this phone' }, 503); }
    if (v === '/info') return json(PHONE_INFO);
    if (v === '/me') return json({ role: 'owner', zones: [] });
    if (v === '/zones') return json([]);
    if (v === '/sources') return json(SOURCES);
    if (v === '/play-order') return json({ order: ['tidal', 'qobuz'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }, { id: 'qobuz', name: 'Qobuz', connected: false }] });
    if (v === '/search') {
      const q = u.searchParams.get('q'); run.searched = (run.searched || []).concat(`${q}|${u.searchParams.get('in')}`);
      return route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'tidal,qobuz' },
        body: [{ source: 'tidal', status: 'ok', hits: [HIT], counts: [], ms: 3 }, { source: 'qobuz', status: 'ok', hits: [], counts: [], ms: 4 }].map((a) => JSON.stringify(a)).join('\n') + '\n' });
    }
    return json({ error: 'not in this fixture' }, 404);
  });
  await record(run);
  return run;
};
const hidden = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return !el || getComputedStyle(el).display === 'none' || !!el.closest('[hidden]'); }, sel);
const shown = async (page, sel) => !(await hidden(page, sel));
const forbidden = (reqs) => reqs.filter((r) => FORBIDDEN.some((re) => re.test(r.split(' ')[1])));

(async () => {
  const browser = await chromium.launch();
  for (const w of [360, 1280]) {
    const at = `${w}px`;
    // ---- The phone's own backend ----
    const run = await phoneRun(browser, w); const p = run.page;
    await fx.go(p, '/');
    await p.waitForFunction(() => document.body.classList.contains('phone'), null, { timeout: 5000 }).catch(() => {});
    await sleep(600);
    check(await p.evaluate(() => document.body.classList.contains('phone')), `${at}: phone: body has the phone class`);
    for (const v of ['home', 'library', 'zones']) check(await hidden(p, `.nav-item[data-view="${v}"]`), `${at}: phone: the ${v} nav item is hidden`);
    for (const v of ['home', 'library', 'zones']) check(await hidden(p, `[data-bnav="${v}"]`), `${at}: phone: the ${v} tab is hidden`);
    check(await hidden(p, '#zonebtn'), `${at}: phone: no zone button`);
    check(await shown(p, '#search') && (await p.locator('#search').boundingBox()) !== null, `${at}: phone: the search box is there`);
    check(await p.evaluate(() => location.pathname === '/search' || location.pathname === '/'), `${at}: phone: lands on Search (${await p.evaluate(() => location.pathname)})`);
    await p.fill('#search', 'harbour'); await p.press('#search', 'Enter');
    const hit = await p.waitForSelector('#sresults [data-skind="song"] .srow', { timeout: 5000 }).then(() => true).catch(() => false);
    const text = hit ? await p.locator('#sresults').innerText() : '';
    check(hit && /Harbour Lights/.test(text), `${at}: phone: a search shows the TIDAL hit`);
    const scopes = await p.$$eval('#scopechips [data-scope-in]', (bs) => bs.map((b) => b.dataset.scopeIn));
    check(JSON.stringify(scopes) === JSON.stringify(['everywhere', 'tidal', 'qobuz']), `${at}: phone: the search scopes are Everywhere and the phone's sources (${scopes.join(', ')})`);
    check(!(await p.$('#stags')), `${at}: phone: no tags section in the results`);
    await p.screenshot({ path: path.join(SHOTS, `phone-search-${w}.png`) });
    // A network change (offline, then online) and a tap on the status: the phone's own backend has no
    // events socket and is never a node gone down, so it stays connected with no "Node offline" bar
    const linkNow = () => p.evaluate(() => { const c = document.querySelector('#conn'); const b = document.querySelector('#connbar'); return { state: c && c.dataset.state, bar: !b || b.hidden, ws: window.__ws.length }; });
    await p.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); }); await sleep(1500);
    const afterNet = await linkNow();
    check(afterNet.state === 'connected' && afterNet.bar && !afterNet.ws, `${at}: phone: a network change keeps it connected, no events socket, no "Node offline" bar (${JSON.stringify(afterNet)})`);
    await p.evaluate(() => document.querySelector('#conn').click()); await sleep(1500);
    const afterTap = await linkNow();
    check(afterTap.state === 'connected' && afterTap.bar && !afterTap.ws, `${at}: phone: a tap on the status keeps it connected, no events socket, no "Node offline" bar (${JSON.stringify(afterTap)})`);
    // Settings: 4 tabs (Account, Music services, Playback, This device) with zero node mentions except Connect to a node
    await fx.go(p, '/settings/services');
    await p.waitForSelector('#servicesbox details[data-svc]', { timeout: 5000 }).catch(() => {});
    const svcText = await p.locator('#main').innerText();
    check(/TIDAL/.test(svcText) && /Qobuz/.test(svcText), `${at}: phone: Settings › Music services lists the streaming accounts`);
    await fx.go(p, '/settings/device');
    await p.waitForSelector('#phoneleave', { timeout: 5000 }).catch(() => {});
    const set = await p.locator('#main').innerText();
    const tabs = await p.$$eval('#main [data-stab]', (ts) => ts.map((t) => t.dataset.stab));
    check(JSON.stringify(tabs) === JSON.stringify(['accounts', 'services', 'playback', 'device']), `${at}: phone: Settings has the 4 non-node tabs (${tabs.join(', ')})`);
    check(!/Favourites|Playlists/.test(set + svcText), `${at}: phone: Settings says Bookmarks and Collections, never Favourites or Playlists`);
    const leave = p.locator('#main button', { hasText: 'Connect to a node' });
    check((await leave.count()) === 1, `${at}: phone: Settings has "Connect to a node"`);
    await p.screenshot({ path: path.join(SHOTS, `phone-settings-${w}.png`) });
    if (await leave.count()) {
      await leave.click();
      const busyNow = await leave.evaluate((b) => b.disabled || b.getAttribute('aria-busy') === 'true');
      await leave.click({ force: true }).catch(() => {}); await sleep(200);
      const inv = await p.evaluate(() => window.__inv);
      check(busyNow, `${at}: phone: "Connect to a node" shows it is busy at once`);
      check(JSON.stringify(inv) === JSON.stringify(['phone_leave']), `${at}: phone: "Connect to a node" asks the app once (${JSON.stringify(inv)})`);
    }
    // The page's boot asks /me, /zones and /info together, before it knows which backend this is
    // (c45144ee: one round trip on a slow link): one GET /zones per page load (two here, / and
    // /settings), which the phone answers with []. Nothing else of zones, and nothing more.
    const boots = 3; const zoneBoots = run.reqs.filter((r) => r === 'GET /zones').length;
    const bad = forbidden(run.reqs.filter((r) => r !== 'GET /zones')); const ws = await p.evaluate(() => window.__ws);
    check(!bad.length, `${at}: phone: nothing asked of zones, Home, tags, reviews, Pubky, playlists or favourites (${bad.join(', ')})`);
    check(zoneBoots <= boots, `${at}: phone: /zones only in the boot's first reads, once a page load (${zoneBoots} for ${boots} loads)`);
    check(!ws.length, `${at}: phone: no events socket (${ws.join(', ')})`);
    check(!run.served503.length, `${at}: phone: nothing asked that the phone doesn't serve (${[...new Set(run.served503)].join(', ')})`);
    check(!run.state.errors.length, `${at}: phone: no page errors (${run.state.errors.join(' | ')})`);
    await run.context.close();

    // ---- A service's album page on the phone: no Add to collection… in its ⋯ (the phone keeps none) ----
    const arun = await phoneRun(browser, w, ALBUM_FIXTURES);
    const opened = await openAlbum(arun.page);
    check(opened, `${at}: phone: a service's album page opens`);
    const pmenu = opened ? await albumMenu(arun.page) : null;
    check(!!pmenu && pmenu.join('|') === 'Play next|Add to queue', `${at}: phone: the album's ⋯ offers no Add to collection… (${JSON.stringify(pmenu)})`);
    check(!arun.reqs.some((r) => / \/playlists/.test(r)), `${at}: phone: the album page asks nothing of playlists`);
    check(!arun.state.errors.length, `${at}: phone: album page: no page errors (${arun.state.errors.join(' | ')})`);
    await arun.context.close();

    // ---- A node: nothing hidden ----
    const node = await fx.create(browser, w, { mobile: w < 600 }); await record(node);
    await fx.go(node.page, '/'); await sleep(900);
    const n = node.page;
    check(!(await n.evaluate(() => document.body.classList.contains('phone'))), `${at}: node: no phone class`);
    for (const v of ['home', 'library', 'zones']) check(await shown(n, `.nav-item[data-view="${v}"]`), `${at}: node: the ${v} nav item is offered`);
    if (w < 600) for (const v of ['home', 'search', 'playlists', 'library', 'zones']) check(await shown(n, `[data-bnav="${v}"]`), `${at}: node: the ${v} tab is offered`);
    if (w >= 600) check(await shown(n, '#zonebtn'), `${at}: node: the zone button is there`);
    check(node.reqs.some((r) => r === 'GET /zones'), `${at}: node: it reads its zones`);
    check((await n.evaluate(() => window.__ws)).some((u) => /\/v1\/events/.test(u)), `${at}: node: it opens its events socket`);
    await fx.go(n, '/settings'); await sleep(900);
    check(!(await n.locator('#main button', { hasText: 'Connect to a node' }).count()), `${at}: node: no "Connect to a node" in its Settings`);
    check(!node.state.errors.length, `${at}: node: no page errors (${node.state.errors.join(' | ')})`);
    await node.context.close();
    // A node's album page keeps Add to collection… in its ⋯
    const nalb = await fx.create(browser, w, { mobile: w < 600, fixtures: ALBUM_FIXTURES });
    const nopened = await openAlbum(nalb.page);
    const nmenu = nopened ? await albumMenu(nalb.page) : null;
    check(!!nmenu && nmenu.includes('Add to collection…'), `${at}: node: the album's ⋯ has Add to collection… (${JSON.stringify(nmenu)})`);
    await nalb.context.close();
  }
  await browser.close();
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('phone mode shows what the phone can do, and asks it for nothing else');
})();
