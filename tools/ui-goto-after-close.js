// fx.go opens the next page only once a closed layer's step back in the history has landed, and doesn't wait
// for a layer a test leaves open. The app's history.go is held here and let go by the test, so nothing
// depends on how fast the machine is.
//   NODE_PATH=/tmp/pw/node_modules node tools/ui-goto-after-close.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'goto-after-close-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await fn()) return true; return false; };
const pathOf = (page) => new URL(page.url()).pathname;
// How often fx.go asked the page whether a step back is due: once when there is nothing to wait for
const countAsks = (page) => {
  const real = page.evaluate; let n = 0;
  page.evaluate = (...a) => { n++; return real.apply(page, a); };
  return () => { page.evaluate = real; return n; };
};

// What a layer is opened and closed with, and what shows that it is open
const MENU = '.popover.menu:not([hidden])';
const LAYERS = [
  { name: 'a menu', open: async (page) => { await page.click('#main .track [data-act="more"]'); }, top: MENU },
  { name: 'a menu, the page\'s clock stopped', clock: true, open: async (page) => { await page.click('#main .track [data-act="more"]'); }, top: MENU },
  { name: 'Now playing', open: async (page) => { await page.keyboard.press('n'); }, top: '#nowplaying:not([hidden])' },
  { name: 'the shortcuts over Now playing, which stays open', open: async (page) => { await page.keyboard.press('n'); await until(() => page.locator('#nowplaying:not([hidden])').count()); await page.keyboard.press('?'); }, top: 'dialog[open]', under: '#nowplaying:not([hidden])' },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const { name, clock, open, top, under } of LAYERS) {
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
      try {
        await context.addInitScript(() => {
          const real = history.go.bind(history); const held = [];
          history.go = (d) => { if (window.__hold) held.push(d); else real(d); };
          window.__held = () => held.length;
          window.__letGo = () => { window.__hold = false; for (const d of held.splice(0)) real(d); };
        });
        if (clock) await page.clock.install();
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="more"]');
        await open(page);
        check(await until(() => page.locator(top).count()), `${name}: open`);
        await page.evaluate(() => { window.__hold = true; });
        await page.keyboard.press('Escape');
        const closed = await until(async () => !(await page.locator(top).count()) && await page.evaluate(() => window.__held() === 1));
        check(closed && (!under || await page.locator(under).count() === 1), `${name}: closed, its step back is on its way`);

        // The step back is let go 300 ms later, or as soon as the next page is asked for: that request is held
        // until the step has landed, so a page.goto that didn't wait is ended by it every time
        const seen = [];
        let letGo; const gone = new Promise((r) => { letGo = async (who) => { if (seen.includes('back')) return; seen.push(who, 'back'); await page.evaluate(() => window.__letGo()).catch(() => {}); r(); }; });
        await page.route((u) => u.origin === fx.ORIGIN && u.pathname === '/playlists', async (r) => {
          if (r.request().resourceType() !== 'document') return r.fallback();
          seen.push('asked'); await letGo('early'); await gone; await sleep(300);
          return r.fallback().catch(() => {});
        });
        const timer = setTimeout(() => letGo('waited'), 300);
        const err = await fx.go(page, '/playlists').then(() => '', (e) => e.message.split('\n')[0]);
        clearTimeout(timer);
        check(!err && seen.join(' ') === 'waited back asked' && pathOf(page) === '/playlists', `${name}: the next page is asked for once the step back has landed (${seen.join(', ')}; ${err || pathOf(page)})`);
        check(state.errors.length === 0, `${name}: no page errors (${JSON.stringify(state.errors)})`);
      } finally {
        await context.close();
      }
    }

    const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
    try {
      for (const { name, clock, open, top } of LAYERS) {
        if (clock) continue;
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="more"]');
        await open(page); await until(() => page.locator(top).count());
        const entry = await page.evaluate(() => !!(history.state && history.state.transient));
        const asks = countAsks(page); await fx.go(page, '/playlists'); const n = asks();
        check(entry && n === 1 && pathOf(page) === '/playlists', `${name} left open: no wait (asked ${n} time)`);
      }

      // A step back that never lands, and a page that doesn't answer at all: page.goto is called all the same, once,
      // after the limit (a stand-in page: the app would tidy up an entry put there by hand)
      for (const [what, evaluate] of [['a step back that never lands', async () => true], ["a page that doesn't answer", () => new Promise(() => {})]]) {
        let went = 0; const t0 = Date.now();
        await Promise.race([fx.go({ isClosed: () => false, evaluate, goto: async () => { went++; } }, '/tracks'), sleep(20000)]);
        check(went === 1 && Date.now() - t0 >= 1900, `${what}: page.goto is called after the limit (${went} time)`);
      }

      const blank = await context.newPage();
      await fx.go(blank, '/playlists');
      check(pathOf(blank) === '/playlists', 'from about:blank');
      await blank.close();
      check(await fx.go(blank, '/tracks').then(() => false, () => true), 'a closed page still ends the test');

      let asked = 0;
      await page.route((u) => u.origin === fx.ORIGIN && u.pathname === '/broken-nav', (r) => { asked++; return r.abort('failed'); });
      check(await fx.go(page, '/broken-nav').then(() => false, () => true) && asked === 1, `a page that fails to open still ends the test, asked for once (${asked})`);
      check(state.errors.length === 0, `no page errors (${JSON.stringify(state.errors)})`);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
