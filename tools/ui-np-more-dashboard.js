// Now playing's ⋯ has Dashboard (the full-screen /now-playing, for a TV or tablet) only off a phone.
// A phone's Now playing already fills its screen, so Dashboard there opened a copy of the same view
// (in a phone's browser, a second tab of it). Real candidate assets on the fixture origin (tools/ui-fixture.js): no node, no network.
//   * 360 and 412 px (a phone browser, the Android app) and the phone layout chosen at 768 px: no
//     Dashboard line, and the ⋯'s name doesn't say "dashboard"; Sleep timer and the rest stay;
//   * 768 and 1280 px: Dashboard is there and named, and pressing it opens
//     /now-playing?zone=<the zone> in a new tab, which draws the dashboard;
//   * with Now playing open, the window made phone-narrow (768 → 360): the ⋯'s name drops
//     "dashboard" and its menu has no Dashboard; widened again (→ 768) both come back (the resize
//     that changes the shell draws Now playing again, 13-now-playing.js).
//   node tools/ui-np-more-dashboard.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'np-more-dashboard-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const queue = [{ id: 1, uri: 'track:1', title: 'Wonderful Tonight', artist: 'Eric Clapton', duration_ms: 219000 }];
const np = { item: { ...queue[0], album: 'Eric Clapton Story' }, index: 0, position_ms: 61000, duration_ms: 219000, source_format: fmt, output_format: fmt, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const zone = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
const fixtures = {
  '/zones': { body: [zone] }, '/zones/linn/queue': { body: queue },
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
  '/pubky/files/jobs': { body: { current: null, queued: [], last: null } },
  '/presence': { body: [] }, '/me/presence': { body: { visible: 'hidden' } },
};
const open = async (browser, width, { android = false, layout = null } = {}) => {
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, fixtures });
  await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
  await context.addInitScript(([a, l]) => { localStorage.setItem('pm.zone', 'linn'); if (l) localStorage.setItem('pm.layout', l); if (a) window.pmDesktop = { platform: 'android', version: '0.0.0' }; }, [android, layout]);
  await fx.go(page, '/');
  await page.waitForFunction(() => /Wonderful Tonight/.test(document.querySelector('#np .np-title')?.textContent || ''));
  // Now playing, opened from the bar (the mini player on a phone)
  await page.locator('#np .np-art').click();
  await until(() => page.evaluate(() => !document.querySelector('#nowplaying').hidden && !!document.querySelector('#npmore')));
  await sleep(400);
  return { context, page, state };
};
const menuOpen = (page) => page.evaluate(() => !!document.querySelector('.popover.menu:not([hidden])'));
const nameOf = (page) => page.evaluate(() => document.querySelector('#npmore')?.getAttribute('aria-label') || '');
// The ⋯'s menu lines (its title text only), the menu left open
const menu = async (page) => {
  await page.locator('#npmore').click(); await until(() => menuOpen(page));
  await sleep(200);
  return page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()));
};
const shut = async (page) => { await page.keyboard.press('Escape'); await until(async () => !await menuOpen(page)); };
const expect = async (page, where, dash) => {
  const name = await nameOf(page);
  const lines = await menu(page);
  const has = lines.some((l) => l.startsWith('Dashboard'));
  check(lines.length > 0 && has === dash, `${where}: the ⋯ has ${dash ? 'a' : 'no'} Dashboard line (${lines.join(' | ')})`);
  check(/\bdashboard\b/.test(name) === dash, `${where}: the ⋯'s name ${dash ? 'says' : 'doesn\'t say'} "dashboard" ("${name}")`);
  check(lines.some((l) => l.startsWith('Sleep timer')) && lines.some((l) => l.startsWith('Go to song page')), `${where}: Sleep timer and Go to song page stay`);
  return lines;
};

(async () => {
  const browser = await chromium.launch();
  // 1. Phones and the phone layout: no Dashboard
  for (const [width, android, layout] of [[360, false, null], [412, false, null], [360, true, null], [412, true, null], [768, false, 'phone']]) {
    const where = `${width} px${android ? ', Android app' : ''}${layout ? ', phone layout chosen' : ''}`;
    const { context, page, state } = await open(browser, width, { android, layout });
    check(await page.evaluate(() => document.documentElement.dataset.shell) === 'phone', `${where}: the phone shell`);
    await expect(page, where, false);
    if (!layout) await page.screenshot({ path: path.join(SHOTS, `np-more-${width}${android ? '-android' : ''}.png`) });
    await shut(page);
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 2. A tablet or computer: Dashboard is there and opens the full-screen Now playing in a new tab
  for (const width of [768, 1280]) {
    const where = `${width} px`;
    const { context, page, state } = await open(browser, width);
    await expect(page, where, true);
    if (width === 768) await page.screenshot({ path: path.join(SHOTS, `np-more-${width}.png`) });
    const popup = context.waitForEvent('page', { timeout: 8000 }).catch(() => null);
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Dashboard' }).click();
    const tab = await popup;
    check(!!tab, `${where}: Dashboard opens a new tab`);
    if (tab) {
      await tab.waitForLoadState('domcontentloaded').catch(() => {});
      const u = new URL(tab.url());
      check(u.pathname === '/now-playing' && u.searchParams.get('zone') === 'linn', `${where}: the new tab is /now-playing?zone=linn (${tab.url()})`);
      check(await until(() => tab.evaluate(() => document.body.classList.contains('kiosk') && !!document.querySelector('#dash')).catch(() => false), 8000), `${where}: the new tab draws the full-screen dashboard`);
    }
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 3. The shell changing with Now playing open: the ⋯'s name and menu follow
  {
    const { context, page, state } = await open(browser, 768);
    check(/\bdashboard\b/.test(await nameOf(page)), '768 px: the ⋯\'s name says "dashboard" at first');
    await page.setViewportSize({ width: 360, height: 800 });
    check(await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'phone')), '768 → 360 px: the phone shell');
    check(await until(async () => !/\bdashboard\b/.test(await nameOf(page)), 2000), `768 → 360 px, Now playing open: the ⋯'s name drops "dashboard" ("${await nameOf(page)}")`);
    await expect(page, '768 → 360 px, Now playing open', false); await shut(page);
    await page.setViewportSize({ width: 768, height: 1024 });
    check(await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'desktop')), '→ 768 px again: the wide shell');
    check(await until(async () => /\bdashboard\b/.test(await nameOf(page)), 2000), `→ 768 px again: the ⋯'s name says "dashboard" again ("${await nameOf(page)}")`);
    await expect(page, '→ 768 px again, Now playing open', true); await shut(page);
    check(state.errors.length === 0, `resize: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
