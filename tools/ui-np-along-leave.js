// Listening along with someone, Now playing's ⋯ has "Leave Anna's music" wherever the player bar
// (with its "Along with Anna · Leave" chip) is out of reach under Now playing: a desktop window
// under 900 px (the bar steps aside while Now playing shows a song) and a phone (the mini player is
// under it). Before, Leave was reached only by closing Now playing first. Real candidate assets on
// the fixture origin (tools/ui-fixture.js): no node, no network.
//   * 768, 899, 360 and 412 px (browser and Android app): the line is in the ⋯ menu; pressing it asks the
//     node to leave (DELETE /v1/presence/along), says "You left Anna's music", hides the chip,
//     closes the menu, Now playing stays open with the keyboard focus inside it; by keyboard too;
//   * leaving moves you back to your own zone (Kitchen): Now playing redraws for it, the focus
//     stays inside;
//   * 900 and 1280 px (the bar and its Leave chip show beside Now playing): no line, one Leave on screen;
//   * not listening along (768 px): no line.
//   node tools/ui-np-along-leave.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'np-along-leave-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const queue = [{ id: 1, uri: 'track:1', title: 'Wonderful Tonight', artist: 'Eric Clapton', duration_ms: 219000 }];
const np = { item: { ...queue[0], album: 'Eric Clapton Story' }, index: 0, position_ms: 61000, duration_ms: 219000, source_format: fmt, output_format: fmt, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const zone = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
// presence.rs's GET /v1/presence: listening along with this person. `home`: your own zone is
// another one (Kitchen, playing its own song), so leaving moves you back there and Now playing
// redraws for it (a new ⋯ button)
const kq = [{ id: 2, uri: 'track:2', title: 'Layla', artist: 'Derek and the Dominos', duration_ms: 423000 }];
const kitchen = { ...zone, id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', queue: kq, now_playing: { ...np, item: { ...kq[0], album: 'Layla' }, duration_ms: 423000 } };
const along = (home) => ({ key: 'k-anna', name: 'Anna', mine: true, you: false, hosting: false, zone: { id: 'linn', name: 'Linn Klimax DS3' }, your_zone: home ? 'kitchen' : 'linn' });
const zonesOf = (home) => (home ? [zone, kitchen] : [zone]);
const fixtures = (on, home) => ({
  '/zones': { body: zonesOf(home) }, '/zones/linn/queue': { body: queue }, '/zones/kitchen/queue': { body: kq },
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }, { id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
  '/pubky/files/jobs': { body: { current: null, queued: [], last: null } },
  '/presence': { body: on ? [along(home)] : [] }, '/me/presence': { body: { visible: 'hidden' } }, '/presence/along': { body: home ? kitchen : zone },
});
const LINE = "Leave Anna's music";
const open = async (browser, width, on, android, home) => {
  const mobile = width < 600;
  const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: fixtures(on, home) });
  // (as the node: a leave it answers ends your listening along, so the presence read leaving asks
  // for once left says so. Run as the fixture's per-request hook, before it answers)
  state.delay = (v, m) => {
    const ok = !((state.fixtures['/presence/along'] || {}).status >= 400); const pr = state.fixtures['/presence'];
    if (v === '/presence/along' && m === 'DELETE' && ok && pr && Array.isArray(pr.body)) state.fixtures['/presence'] = { ...pr, body: pr.body.map((l) => (l.mine ? { ...l, mine: false } : l)) };
    return 0;
  };
  await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: zonesOf(home) })); });
  await context.addInitScript((a) => { localStorage.setItem('pm.zone', 'linn'); if (a) window.pmDesktop = { platform: 'android', version: '0.0.0' }; }, android);
  await fx.go(page, '/');
  await page.waitForFunction(() => /Wonderful Tonight/.test(document.querySelector('#np .np-title')?.textContent || ''));
  if (on) await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
  // Now playing, opened from the bar's song (the mini player on a phone)
  await page.locator('#np .np-art').click();
  await until(() => page.isVisible('#npmore'));
  await sleep(400);
  return { context, page, state };
};
const menuLines = (page) => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()));
const menuOpen = (page) => page.evaluate(() => !!document.querySelector('.popover.menu:not([hidden])'));
const leaves = (state) => state.hits.filter((h) => h.v === '/presence/along' && h.m === 'DELETE').length;

(async () => {
  const browser = await chromium.launch();
  for (const [width, android, how, home] of [[768, false, 'click'], [768, false, 'keys'], [768, false, 'keys', true], [899, false, 'click'], [360, false, 'click'], [360, true, 'keys'], [360, false, 'keys', true], [412, false, 'click']]) {
    const where = `${width} px${android ? ', Android app' : ''}, ${how === 'keys' ? 'by keyboard' : 'by click'}${home ? ', back to your own zone' : ''}`;
    const { context, page, state } = await open(browser, width, true, android, home);
    const barAway = await page.evaluate(() => !document.querySelector('.player').getClientRects().length || document.documentElement.dataset.shell === 'phone');
    check(barAway, `${where}: the bar with its Leave chip is out of reach under Now playing`);
    if (how === 'keys') { await page.locator('#npmore').focus(); await page.keyboard.press('Enter'); } else await page.locator('#npmore').click();
    await until(() => menuOpen(page));
    const lines = await menuLines(page);
    check(lines.some((l) => l.startsWith(LINE)), `${where}: Now playing's ⋯ has "${LINE}" (${lines.join(' | ')})`);
    check(lines.some((l) => l.startsWith(LINE) && /Stop listening along/.test(l)), `${where}: the line says what it does ("Stop listening along")`);
    await page.screenshot({ path: path.join(SHOTS, `np-menu-${width}${android ? '-android' : ''}-${how}.png`) });
    const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: LINE }).first();
    if (await item.count()) {
      if (how === 'keys') { await item.focus(); await page.keyboard.press('Enter'); } else await item.click();
      check(await until(() => leaves(state) === 1), `${where}: pressing it asks the node to leave once (DELETE /presence/along: ${leaves(state)})`);
      check(await until(() => page.evaluate(() => /You left Anna's music/.test(document.querySelector('.toast')?.textContent || ''))), `${where}: the toast says "You left Anna's music"`);
      check(await until(() => page.evaluate(() => document.querySelector('#along').hidden)), `${where}: the along chip is gone`);
      check(!await menuOpen(page), `${where}: the menu closed`);
      check(await page.isVisible('#nowplaying'), `${where}: Now playing stays open`);
      if (home) check(await until(() => page.evaluate(() => /Layla/.test(document.querySelector('#nowplaying')?.textContent || ''))), `${where}: Now playing shows your own zone's song (Layla)`);
      await sleep(300);
      const f = await page.evaluate(() => { const a = document.activeElement; return { inNp: !!a && !!a.closest('#nowplaying'), id: a ? a.id || a.className : '' }; });
      if (how === 'keys') check(f.inNp, `${where}: the keyboard focus stays in Now playing (${f.id})`);
      await page.locator('#npmore').click(); await until(() => menuOpen(page));
      const after = await menuLines(page);
      check(!after.some((l) => l.startsWith('Leave')), `${where}: once left, the ⋯ has no Leave line`);
      await page.keyboard.press('Escape');
    }
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // The bar and its chip beside Now playing: one Leave on screen, no line
  for (const width of [900, 1280]) {
    const { context, page, state } = await open(browser, width, true, false);
    check(await page.isVisible('#alongleave'), `${width} px: the bar's Leave shows beside Now playing`);
    await page.locator('#npmore').click(); await until(() => menuOpen(page));
    const lines = await menuLines(page);
    check(lines.length > 0 && !lines.some((l) => l.startsWith('Leave')), `${width} px: no Leave line in the ⋯ (${lines.join(' | ')})`);
    await page.screenshot({ path: path.join(SHOTS, `np-menu-${width}.png`) });
    check(state.errors.length === 0, `${width} px: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // Not listening along: no line
  for (const width of [768, 360]) {
    const { context, page, state } = await open(browser, width, false, false);
    await page.locator('#npmore').click(); await until(() => menuOpen(page));
    const lines = await menuLines(page);
    check(lines.length > 0 && !lines.some((l) => l.startsWith('Leave')), `${width} px, not listening along: no Leave line (${lines.join(' | ')})`);
    check(state.errors.length === 0, `${width} px, not listening along: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
