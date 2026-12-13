// Full-screen Now playing (/now-playing: a TV or tablet opens it from Now playing's ⋯ → Dashboard, a phone only by that address):
// on a touch screen its "‹ Odeion" link back to the app was 35 px tall (small text, 8 px padding), under
// the 44 px every other small control reaches. It now reaches 6 px up and down and 4 px to the sides
// (47 px tall) without changing what is drawn, and that reach covers no other control. A mouse keeps
// the drawn box only. A press in the new reach opens Home.
// Real candidate assets, isolated responses: node tools/ui-dash-home-reach.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'dash-home-reach-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// A Kitchen zone playing a library song, so the dashboard draws its playing layout
const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const Q = [{ id: 1, uri: 'track:1', title: 'Journey Through Time', artist: 'Sefa', album: 'Journey', duration_ms: 240000 }];
const np = { item: Q[0], index: 0, position_ms: 1000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library' } };
const zone = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: Q, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: np };
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];

const open = async (browser, width, touch, playing) => {
  const opts = touch ? { mobile: width < 600, touch: true } : {};
  if (playing) Object.assign(opts, { zone: 'kitchen', fixtures: { '/zones': { body: [zone] }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: Q } } });
  const { context, page, state } = await fx.create(browser, width, opts);
  if (playing) {
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
  }
  await fx.go(page, playing ? '/now-playing?zone=kitchen' : '/now-playing');
  await page.waitForSelector('#dashhome');
  if (playing) {
    const drew = await until(() => page.evaluate(() => !!document.querySelector('#dash h1') && !document.querySelector('#dash .dash-inner.empty')));
    check(!!drew, `${width}: the dashboard draws the playing song (not its empty look)`);
  }
  await page.waitForTimeout(200);
  return { context, page, state };
};

// The link's drawn box, and how far round it a tap still lands on it (each way, in px, up to 12)
const measure = (page) => page.evaluate(() => {
  const a = document.querySelector('#dashhome'); const b = a.getBoundingClientRect();
  const mine = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === a || a.contains(h)); };
  const cx = b.left + b.width / 2; const cy = b.top + b.height / 2;
  const reach = (dx, dy, from) => { let n = 0; for (let d = 1; d <= 12; d++) { if (!mine(from[0] + dx * d, from[1] + dy * d)) break; n = d; } return n; };
  const up = reach(0, -1, [cx, b.top + 0.5]); const down = reach(0, 1, [cx, b.bottom - 0.5]);
  const left = reach(-1, 0, [b.left + 0.5, cy]); const right = reach(1, 0, [b.right - 0.5, cy]);
  // other controls whose boxes meet the reach (they would lose taps to it)
  const R = { l: b.left - left, r: b.right + right, t: b.top - up, b: b.bottom + down };
  const others = [...document.querySelectorAll('button, a[href], input, select, [role=button], [role=slider], [tabindex="0"]')]
    .filter((e) => e !== a && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')
    .filter((e) => { const o = e.getBoundingClientRect(); return o.width && o.height && o.left < R.r && o.right > R.l && o.top < R.b && o.bottom > R.t; })
    .map((e) => e.id || e.className || e.tagName);
  const before = getComputedStyle(a, '::before');
  return { w: b.width, h: b.height, up, down, left, right, tall: b.height + up + down, wide: b.width + left + right, others,
    paint: before.content === 'none' ? 'none' : `${before.backgroundColor} ${before.borderStyle} ${before.boxShadow}` };
});

(async () => {
  const browser = await chromium.launch();
  let drawn = null; // the link's box with a mouse: what a touch screen must draw too
  try {
    // A mouse: only the drawn box (1 px for the box's fractional edges)
    {
      const { context, page } = await open(browser, 1280, false, true);
      try {
        const m = await measure(page); drawn = m;
        check(m.paint === 'none' && Math.max(m.up, m.down, m.left, m.right) <= 1, `mouse 1280: the link takes clicks on its drawn box only (${m.w.toFixed(0)} × ${m.h.toFixed(1)}; reach ${m.up}/${m.down}/${m.left}/${m.right})`);
      } finally { await context.close(); }
    }
    for (const [width, playing] of [[360, false], [412, true], [768, true]]) {
      const at = `touch ${width}${playing ? ', playing' : ', nothing playing'}`;
      const { context, page, state } = await open(browser, width, true, playing);
      try {
        const m = await measure(page);
        check(!!drawn && Math.abs(m.w - drawn.w) < 0.5 && Math.abs(m.h - drawn.h) < 0.5 && m.h < 40, `${at}: the drawn link is as with a mouse, ${m.w.toFixed(1)} × ${m.h.toFixed(1)} px (mouse ${drawn ? `${drawn.w.toFixed(1)} × ${drawn.h.toFixed(1)}` : '-'})`);
        check(m.tall >= 44 && m.wide >= 44, `${at}: a tap reaches it over ${m.wide.toFixed(0)} × ${m.tall.toFixed(1)} px (up ${m.up}, down ${m.down}, left ${m.left}, right ${m.right}; at least 44 × 44)`);
        check(m.paint === 'none' || /rgba\(0, 0, 0, 0\) none none/.test(m.paint), `${at}: the reach draws nothing (${m.paint})`);
        check(m.others.length === 0, `${at}: the reach covers no other control (${JSON.stringify(m.others)})`);
        await page.screenshot({ path: path.join(SHOTS, `dash-home-${width}${playing ? '-playing' : ''}.png`) });
        // a press 4 px under the drawn box (inside the new reach only) goes back to Home. A pointer press
        // at that exact point: Chromium's touch adjustment would move a touchscreen tap onto the link anyway
        const b = await page.locator('#dashhome').boundingBox();
        await page.mouse.click(b.x + b.width / 2, b.y + b.height + 4);
        const home = await until(() => page.evaluate(() => location.pathname === '/' && !document.querySelector('#dashhome') && !document.body.classList.contains('kiosk')), 3000);
        check(!!home, `${at}: a press 4 px under "‹ Odeion" opens Home (${await page.evaluate(() => location.pathname)})`);
        check(state.errors.length === 0, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
