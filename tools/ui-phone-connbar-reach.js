// The connection bar's Retry now on a phone. Real candidate assets on the fixture origin
// (tools/ui-fixture.js): no node, no network. The node's event socket opens once, then drops and
// every later one is refused, so the bar shows "Reconnecting…" with Retry now. At 360 and 412 px,
// in a browser and in the Android app, on a touch screen:
//   * Retry now takes taps over the bar's whole height (44 px or more; drawn 27 px tall, its reach
//     was its own box) and 6 px to each side of what is drawn, not past the bar's edges (within the
//     1 px the hit test rounds);
//   * real taps 6 px above and below what is drawn, and 4 px before it, retry at once (a GET /info
//     before the retry that was due);
//   * nothing drawn moves: Retry now is the same size, the bar 10 px under the top (no status bar
//     inset here) and inside the screen, no sideways scroll;
//   * the bar's place counts the status bar's inset (env(safe-area-inset-top)), as the top bar does:
//     an installed app drawn under the status bar (viewport-fit=cover) put the bar behind the clock.
// Before the bar shows (its first 2 s, a fade-in the fixture's reduced motion skips, so played here
// at 360) it is hidden, not only see-through: taps where it will be reach the top bar's search field.
// With a mouse (1280 px) Retry now has no reach: a point just above it is the bar's.
//   node tools/ui-phone-connbar-reach.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-connbar-reach-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };

// A page whose node drops: the first event socket gets the snapshot and closes after 800 ms, every
// later one is closed at once (the node is gone), so the app keeps retrying with GET /info
// (the retry waits have no jitter here, each is its longest: 0.5, 1, then 1.5 s while the drop is new,
// so the taps' checks below find a retry due far enough off without waiting long)
// opts.motion: the bar's fade-in plays (the fixture's browser asks for reduced motion, which skips it)
async function dropped(browser, width, opts) {
  const { page, context, state } = await fx.create(browser, width, opts);
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  await context.addInitScript(() => { Math.random = () => 0.999; });
  if (opts.motion) await page.emulateMedia({ reducedMotion: 'no-preference' });
  let n = 0;
  await context.routeWebSocket(/\/v1\/events/, (ws) => { n++; if (n > 1) { ws.close(); return; } ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); setTimeout(() => ws.close(), 800); });
  await fx.go(page, '/album/lib-7');
  if (opts.motion) return { page, context, state };
  const shown = await until(() => page.evaluate(() => { const b = document.querySelector('#connbar'); return !!b && !b.hidden && getComputedStyle(b).opacity === '1'; }), 15000);
  return { page, context, state, shown };
}
// What a point hits: Retry now, the bar, or something else
const hitAt = (page, x, y) => page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return !e ? 'none' : e.closest('#connretry') ? 'retry' : e.closest('#connbar') ? 'bar' : 'other'; }, [x, y]);
const boxes = (page) => page.evaluate(() => {
  const r = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
  return { bar: r('#connbar'), btn: r('#connretry'), text: document.querySelector('#connretry').textContent.trim(), over: document.documentElement.scrollWidth - innerWidth, vw: innerWidth };
});
// The height and width Retry now takes taps over, along the lines through its middle
async function reach(page, k) {
  const cx = (k.btn.l + k.btn.r) / 2, cy = (k.btn.t + k.btn.b) / 2;
  let top = null, bottom = null, left = null, right = null;
  for (let y = Math.floor(k.bar.t) - 4; y <= Math.ceil(k.bar.b) + 4; y++) if (await hitAt(page, cx, y + 0.5) === 'retry') { if (top == null) top = y; bottom = y + 1; }
  for (let x = Math.floor(k.btn.l) - 14; x <= Math.ceil(k.btn.r) + 14; x++) if (await hitAt(page, x + 0.5, cy) === 'retry') { if (left == null) left = x; right = x + 1; }
  return { top, bottom, left, right, h: bottom - top, w: right - left };
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const tag = `${width}${android ? '-android' : ''}`;
      const { page, context, state, shown } = await dropped(browser, width, { mobile: true, android });
      check(shown, `${tag}: the node dropped and the connection bar shows`);
      if (!shown) { await context.close(); continue; }
      const k = await boxes(page);
      check(k.text === 'Retry now', `${tag}: the bar's button says Retry now (${k.text})`);
      check(Math.round(k.btn.h) === 27 && Math.round(k.btn.w) === 76, `${tag}: Retry now is drawn as before, 76×27 px (${Math.round(k.btn.w)}×${Math.round(k.btn.h)})`);
      check(Math.abs(k.bar.t - 10) < 0.5, `${tag}: the bar is 10 px under the top with no status bar inset (${k.bar.t})`);
      check(k.bar.l >= 16 - 0.5 && k.bar.r <= k.vw - 16 + 0.5 && k.over <= 0, `${tag}: the bar is inside the screen, no sideways scroll (${Math.round(k.bar.l)}–${Math.round(k.bar.r)} of ${k.vw}, overflow ${k.over})`);
      const r = await reach(page, k);
      check(r.h >= 44, `${tag}: Retry now takes taps over 44 px or more of height (${r.h} px, ${r.top}–${r.bottom})`);
      // (to the bar's edges; a pixel past one is the hit test's rounding of the bar's 45.4 px)
      check(r.top >= Math.floor(k.bar.t) - 1 && r.bottom <= Math.ceil(k.bar.b) + 1, `${tag}: its reach ends at the bar's top and bottom edges, within 1 px (${r.top}–${r.bottom} in ${k.bar.t}–${k.bar.b})`);
      check(r.left <= Math.floor(k.btn.l) - 5 && r.right >= Math.ceil(k.btn.r) + 5 && r.left >= Math.floor(k.btn.l) - 7 && r.right <= Math.ceil(k.btn.r) + 7, `${tag}: it reaches 6 px to each side of what is drawn (${r.left}–${r.right} around ${k.btn.l.toFixed(1)}–${k.btn.r.toFixed(1)})`);
      check(r.right <= k.bar.r, `${tag}: not past the bar's right edge (${r.right} ≤ ${k.bar.r})`);
      await page.screenshot({ path: path.join(SHOTS, `connbar-${tag}.png`) });
      // Real taps in the reach outside what is drawn: each asks the node at once
      const cx = (k.btn.l + k.btn.r) / 2, cy = (k.btn.t + k.btn.b) / 2;
      for (const [x, y, where] of [[cx, k.btn.t - 6, '6 px above'], [cx, k.btn.b + 6, '6 px below'], [k.btn.l - 4, cy, '4 px before']]) {
        // Wait for a quiet moment: the last retry's reads done 300 ms ago (a retry reads /info more than
        // once), the next one due in more than 0.6 s and not moved meanwhile. Then the tap's own retry
        // is a GET /info within 250 ms that also replaces the retry that was due (#conn data-retry-at)
        const retryAt = () => page.evaluate(() => Number(document.querySelector('#conn').dataset.retryAt || 0));
        const infos = () => state.hits.filter((h) => h.v === '/info');
        let due = 0;
        const ready = await until(async () => {
          const at = await retryAt(), last = infos().slice(-1)[0];
          if (!(at - Date.now() > 900) || (last && Date.now() - last.at < 300)) return false;
          await sleep(300);
          const still = await retryAt(), last2 = infos().slice(-1)[0];
          if (still !== at || last2 !== last) return false;
          due = at; return true;
        }, 8000);
        const before = infos().length;
        await page.touchscreen.tap(x, y);
        await sleep(250);
        const after = infos().length, now = await retryAt();
        check(ready && after > before && now !== due, `${tag}: a tap ${where} Retry now's drawn box retries at once (GET /info ${before} → ${after}, the retry due ${due ? `${due - Date.now() + 250} ms later` : '(none waited)'} ${now !== due ? 'replaced' : 'kept'})`);
      }
      await context.close();
    }
    // The bar's place counts the status bar's inset (the browser here has none to emulate)
    {
      const { page, context, shown } = await dropped(browser, 360, { mobile: true });
      const rule = await page.evaluate(() => { for (const sh of document.styleSheets) { let rules; try { rules = sh.cssRules; } catch { continue; } for (const r of rules) if (r.selectorText === '.connbar' && r.style.top) return r.style.top; } return null; });
      check(shown && /safe-area-inset-top/.test(rule || ''), `the bar's top counts the status bar's inset, as the top bar does (${rule})`);
      await context.close();
    }
    // The 2 s before the bar shows (a short drop doesn't flash it): see-through, it took the taps on
    // the top bar's search field and help under it. Hidden now: they reach the top bar
    {
      const { page, context } = await dropped(browser, 360, { mobile: true, motion: true });
      const early = await until(() => page.evaluate(() => { const b = document.querySelector('#connbar'); return !!b && !b.hidden; }), 15000);
      const during = early && await page.evaluate(() => {
        const bar = document.querySelector('#connbar'), r = bar.getBoundingClientRect(), b = document.querySelector('#connretry').getBoundingClientRect();
        const at = (x, y) => { const e = document.elementFromPoint(x, y); return !e ? 'none' : e.closest('#connbar') ? 'bar' : e.closest('.topbar') ? 'topbar' : 'other'; };
        return { opacity: getComputedStyle(bar).opacity, vis: getComputedStyle(bar).visibility, mid: at((r.left + r.right) / 2, (r.top + r.bottom) / 2), retry: at((b.left + b.right) / 2, (b.top + b.bottom) / 2) };
      });
      check(early && during.opacity === '0', `360 with motion: the bar waits unseen before it shows (opacity ${during && during.opacity})`);
      check(early && during.vis === 'hidden' && during.mid === 'topbar' && during.retry === 'topbar', `360 with motion: meanwhile taps where it will be reach the top bar under it, not the unseen bar (${JSON.stringify(during)})`);
      const shown = await until(() => page.evaluate(() => getComputedStyle(document.querySelector('#connbar')).opacity === '1'), 6000);
      const k = shown && await boxes(page);
      check(shown && await hitAt(page, (k.btn.l + k.btn.r) / 2, (k.btn.t + k.btn.b) / 2) === 'retry', '360 with motion: once shown, Retry now takes the tap');
      await context.close();
    }
    // A mouse: no reach past what is drawn
    {
      const { page, context, shown } = await dropped(browser, 1280, {});
      check(shown, '1280 mouse: the connection bar shows');
      if (shown) {
        const k = await boxes(page);
        const cx = (k.btn.l + k.btn.r) / 2;
        check(await hitAt(page, cx, k.btn.t - 3) === 'bar' && await hitAt(page, cx, k.btn.b + 3) === 'bar', '1280 mouse: 3 px above and below Retry now is the bar, not the button');
        check(await hitAt(page, cx, (k.btn.t + k.btn.b) / 2) === 'retry', '1280 mouse: Retry now itself still takes the click');
      }
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
