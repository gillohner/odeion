// Full-screen Now playing (/now-playing) with nothing playing, on a phone: the screen has no bars, so its
// only way out was the small "‹ Odeion" (Home), and from there the Search tab (2 presses to find music).
// A phone now gets one "Search music" button under "Start something on this zone": it opens Search with the
// box focused (in the Android app the box is not focused, so no keyboard opens, as the Search tab does), or with
// the results for a word still in the box (as the Search tab).
// A TV or tablet (wider than a phone) keeps the calm screen without it, and a playing screen never has it.
// Real candidate assets, isolated responses: node tools/ui-dash-empty-find.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'dash-empty-find-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// (a press on the button; with none there, a FAIL instead of a 30 s wait)
const press = async (page, at) => { if (await page.locator('#dashfind').count()) { await page.locator('#dashfind').tap(); return true; } check(false, `${at}: there is a Search music button to press`); return false; };
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// A Kitchen zone playing a library song, so the dashboard draws its playing layout
const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const Q = [{ id: 1, uri: 'track:1', title: 'Journey Through Time', artist: 'Sefa', album: 'Journey', duration_ms: 240000 }];
const np = { item: Q[0], index: 0, position_ms: 1000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library' } };
const zone = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: Q, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: np };
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];

const open = async (browser, width, { playing = false, android = false } = {}) => {
  const opts = width < 600 ? { mobile: true, touch: true } : {};
  if (playing) Object.assign(opts, { zone: 'kitchen', fixtures: { '/zones': { body: [zone] }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: Q } } });
  const { context, page, state } = await fx.create(browser, width, opts);
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
  if (playing) {
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
  }
  await fx.go(page, playing ? '/now-playing?zone=kitchen' : '/now-playing');
  await page.waitForSelector('#dashhome');
  const drew = await until(() => page.evaluate((p) => !!document.querySelector('#dash h1') && !document.querySelector('#dash .dash-inner.empty') === p, playing));
  check(!!drew, `${width}${android ? ' android' : ''}: the dashboard draws its ${playing ? 'playing song' : 'empty look'}`);
  await page.waitForTimeout(200);
  return { context, page, state };
};

// The button as drawn: shown or not, its box, words, and whether it sits on the page (no overflow)
const look = (page) => page.evaluate(() => {
  const b = document.querySelector('#dashfind');
  const shown = !!b && b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden';
  const r = b ? b.getBoundingClientRect() : null;
  const p = document.querySelector('#dash .dash-text p');
  return { exists: !!b, shown, text: b ? b.textContent.trim() : '', primary: !!b && b.classList.contains('primary'), w: r ? r.width : 0, h: r ? r.height : 0,
    inside: !!r && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, under: !!r && !!p && r.top >= p.getBoundingClientRect().bottom,
    sw: document.documentElement.scrollWidth, iw: innerWidth };
});

(async () => {
  const browser = await chromium.launch();
  try {
    // A phone with nothing playing: one press to Search, the box focused for typing
    for (const width of [360, 412]) {
      const at = `phone ${width}, nothing playing`;
      const { context, page, state } = await open(browser, width);
      try {
        const l = await look(page);
        check(l.shown && l.text === 'Search music' && l.primary, `${at}: "Search music" shows (${JSON.stringify({ shown: l.shown, text: l.text, primary: l.primary })})`);
        check(l.h >= 44 && l.w >= 44, `${at}: it is at least 44 × 44 px (${l.w.toFixed(0)} × ${l.h.toFixed(1)})`);
        check(l.inside && l.under, `${at}: it sits on the screen under the words (inside ${l.inside}, under ${l.under})`);
        check(l.sw <= l.iw, `${at}: nothing wider than the screen (${l.sw} <= ${l.iw})`);
        await page.screenshot({ path: path.join(SHOTS, `dash-empty-find-${width}.png`) });
        if (!(await press(page, at))) continue;
        const there = await until(() => page.evaluate(() => location.pathname === '/search' && !document.body.classList.contains('kiosk') && document.activeElement === document.querySelector('#search')), 3000);
        const where = await page.evaluate(() => ({ path: location.pathname, kiosk: document.body.classList.contains('kiosk'), focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName), tab: (document.querySelector('.bnav[aria-current=page]') || {}).dataset }));
        check(!!there, `${at}: a press opens Search with the box focused (${JSON.stringify(where)})`);
        check(!!where.tab && where.tab.bnav === 'search', `${at}: the Search tab is the current one (${JSON.stringify(where.tab)})`);
        await page.screenshot({ path: path.join(SHOTS, `dash-empty-find-${width}-search.png`) });
        // Back returns to the full screen as it was
        await page.goBack();
        const back = await until(() => page.evaluate(() => location.pathname === '/now-playing' && document.body.classList.contains('kiosk') && !!document.querySelector('#dashfind')), 3000);
        check(!!back, `${at}: Back returns to the full screen with its button`);
        // A word still in the search box (typed, then Back): the button shows its results, as the Search tab
        // does, not the empty Search page under a box that says it
        if (width === 360 && back) {
          await page.evaluate(() => { document.querySelector('#search').value = 'Journey'; });
          if (await press(page, `${at}, a word in the box`)) {
            const res = await until(() => page.evaluate(() => location.pathname === '/search' && /Results for “Journey”/.test((document.querySelector('#main h2') || {}).textContent || '')), 4000);
            const h = await page.evaluate(() => ({ path: location.pathname + location.search, h2: (document.querySelector('#main h2, #main h3') || {}).textContent }));
            check(!!res, `${at}: with "Journey" still in the box, a press shows its results (${JSON.stringify(h)})`);
          }
        }
        check(state.errors.length === 0, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      } finally { await context.close(); }
    }
    // The Android app: Search opens without focusing the box (no keyboard popping up), as its Search tab
    {
      const at = 'android 412, nothing playing';
      const { context, page, state } = await open(browser, 412, { android: true });
      try {
        const pressed = await press(page, at);
        const there = pressed && await until(() => page.evaluate(() => location.pathname === '/search' && !document.body.classList.contains('kiosk')), 3000);
        const focus = await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
        check(!!there && focus !== 'search', `${at}: a press opens Search without focusing the box (focus ${focus})`);
        check(state.errors.length === 0, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      } finally { await context.close(); }
    }
    // A keyboard on a phone-width window: Tab from "‹ Odeion" reaches it, Enter opens Search
    {
      const at = 'keyboard 360';
      const { context, page } = await open(browser, 360);
      try {
        await page.focus('#dashhome'); await page.keyboard.press('Tab');
        const on = await page.evaluate(() => document.activeElement && document.activeElement.id);
        check(on === 'dashfind', `${at}: Tab from "‹ Odeion" lands on it (${on})`);
        await page.keyboard.press('Enter');
        const there = await until(() => page.evaluate(() => location.pathname === '/search' && document.activeElement === document.querySelector('#search')), 3000);
        check(!!there, `${at}: Enter opens Search with the box focused`);
      } finally { await context.close(); }
    }
    // A TV or tablet: the calm screen, no button
    for (const width of [768, 1280]) {
      const { context, page } = await open(browser, width);
      try {
        const l = await look(page);
        check(!l.shown, `${width}, nothing playing: no Search music button (exists ${l.exists}, shown ${l.shown})`);
        await page.screenshot({ path: path.join(SHOTS, `dash-empty-find-${width}.png`) });
      } finally { await context.close(); }
    }
    // A playing screen never has it
    for (const width of [360, 1280]) {
      const { context, page } = await open(browser, width, { playing: true });
      try {
        const l = await look(page);
        check(!l.exists, `${width}, playing: no Search music button`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
