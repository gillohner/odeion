// "⋯ menu" in a hint never splits over two lines: the ⋯ ending one line and "menu" starting the
// next read as a stray mark (the empty Queue on a 360 px phone: "…add a song from its ⋯" / "menu.").
//   * every hint in the app's script that says "⋯ menu" joins the two with a no-break space;
//   * at 320, 360 and 412 px (360 also as the Android app), and 1280 px, the empty Queue and a
//     listener's empty Collections page draw ⋯ and "menu" on the same line; nothing is wider than the
//     screen.
// Real candidate assets, isolated responses: node tools/ui-menu-word-wrap.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const ui = require('./ui-src');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'menu-word-wrap-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// The script's words (comments left out): "⋯ menu" with a plain space is a line break waiting to happen
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const script = ui.read(path.join(ROOT, 'crates/pm-web/static'), 'app.js').toString();
const loose = script.split('\n').filter((l) => !/^\s*\/\//.test(l) && /⋯ menu/.test(l.replace(/\/\/ .*$/, '')));
check(loose.length === 0, `no hint says "⋯ menu" with a plain space (${loose.length}${loose.length ? `: ${loose.map((l) => l.trim().slice(0, 60)).join(' | ')}` : ''})`);
const joined = (script.match(/⋯(\\u00a0|\u00a0|&nbsp;)menu/g) || []).length; // written as an escape, the character or an entity
check(joined >= 7, `the hints join "⋯" and "menu" with a no-break space (${joined})`);

// Where ⋯ and the "m" of "menu" after it are drawn: the same line when their bottoms are less than half a line apart
const lineOf = (page, sel) => page.evaluate((sel) => {
  const p = document.querySelector(sel); if (!p) return null;
  const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT); let n;
  while ((n = walk.nextNode())) {
    const i = n.data.indexOf('⋯'); if (i < 0) continue;
    const at = (k) => { const r = document.createRange(); r.setStart(n, k); r.setEnd(n, k + 1); return r.getBoundingClientRect(); };
    return { text: p.textContent, dots: at(i).bottom, menu: at(i + 2).bottom, half: parseFloat(getComputedStyle(p).lineHeight) / 2 || 8, over: document.documentElement.scrollWidth - innerWidth };
  }
  return { text: p.textContent, dots: null, menu: null, over: 0 };
}, sel);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[320, false], [360, false], [412, false], [360, true], [1280, false]]) {
      const at = `${w}${android ? ' Android' : ''}`;
      for (const [route, name, role] of [['/queue', 'the empty Queue', 'owner'], ['/playlists', "a listener's empty Collections", 'listener']]) {
        const { page, context, state } = await fx.create(browser, w, { role, ...(w < 600 ? { mobile: true } : {}) });
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        try {
          await fx.go(page, route);
          await page.waitForSelector('main .empty p', { timeout: 6000 }).catch(() => {});
          const r = await lineOf(page, 'main .empty p');
          if (!r || r.dots == null) check(false, `${at}: ${name} says where to add from (${r && r.text})`);
          else {
            check(/⋯\u00a0menu/.test(r.text), `${at}: ${name}'s hint joins "⋯ menu" (${JSON.stringify(r.text)})`);
            check(Math.abs(r.dots - r.menu) < r.half, `${at}: ${name}'s ⋯ and "menu" are on one line (bottoms ${r.dots.toFixed(1)}, ${r.menu.toFixed(1)}; a ⋯ from another font may sit a pixel off, a new line is a whole line down)`);
            check(r.over <= 0, `${at}: ${name} is no wider than the screen (${r.over})`);
            if (w === 360 && !android) await page.screenshot({ path: path.join(SHOTS, `${route.slice(1)}-${w}.png`) });
          }
          check(state.errors.length === 0, `${at} ${route}: no page errors (${state.errors.join('; ')})`);
        } catch (e) { check(false, `${at} ${route}: ${String(e.message || e).split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
