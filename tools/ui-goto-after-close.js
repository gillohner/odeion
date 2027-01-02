// fx.go waits for a closed layer's pending history.go(-1) before calling page.goto,
// without waiting when a layer is left open on purpose, and polls from Node (safe with page.clock).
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

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Closing a menu with late history.go(-1) does not abort fx.go (normal timers + frozen page.clock)
    for (const useClock of [false, true]) {
      const tag = useClock ? 'page.clock' : 'normal';
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
      await context.addInitScript(() => {
        const origGo = history.go.bind(history);
        const realSetTimeout = window.setTimeout.bind(window);
        history.go = (d) => (window.__lateGoMs ? realSetTimeout(() => origGo(d), window.__lateGoMs) : origGo(d));
      });
      await page.route((u) => u.origin === fx.ORIGIN && u.pathname === '/playlists', async (r) => {
        await new Promise((res) => setTimeout(res, 250));
        return r.fallback();
      });
      if (useClock) await page.clock.install();
      try {
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="more"]');
        await page.click('#main .track [data-act="more"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.evaluate(() => { window.__lateGoMs = 100; });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.popover.menu:not([hidden])'));
        await fx.go(page, '/playlists');
        await page.waitForSelector('#main h1, #main h2');
        const pathname = new URL(page.url()).pathname;
        check(pathname === '/playlists' && state.errors.length === 0, `${tag}: fx.go after closing menu with late history.go lands on /playlists (${pathname})`);
        if (!useClock) await page.screenshot({ path: path.join(SHOTS, 'after-close.png') });
      } catch (e) {
        check(false, `${tag}: fx.go after closing menu threw: ${e.message.split('\n')[0]}`);
      } finally {
        await context.close();
      }
    }

    // 2. Layer left open on purpose does not wait; stuck transient is bounded (~2 s); about:blank, closed page, failing goto
    {
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
      try {
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="more"]');
        await page.click('#main .track [data-act="more"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        const openBefore = await page.evaluate(() => !!(history.state && history.state.transient) && !!document.querySelector('.popover.menu:not([hidden])'));
        const tOpen = Date.now();
        await fx.go(page, '/playlists');
        const openMs = Date.now() - tOpen;
        check(openBefore && new URL(page.url()).pathname === '/playlists' && openMs < 1000, `open menu left on purpose does not wait (${openMs} ms)`);

        await page.evaluate(() => { history.pushState({ transient: true }, '', location.pathname); });
        const tBound = Date.now();
        await fx.go(page, '/tracks');
        const boundMs = Date.now() - tBound;
        check(new URL(page.url()).pathname === '/tracks' && boundMs >= 1800 && boundMs < 4000, `stuck transient is bounded (~2 s) and continues (${boundMs} ms)`);

        const blank = await context.newPage();
        await fx.go(blank, '/playlists');
        check(new URL(blank.url()).pathname === '/playlists', 'fx.go from about:blank succeeds without throwing');

        await blank.close();
        let closedThrew = false;
        try { await fx.go(blank, '/tracks'); } catch { closedThrew = true; }
        check(closedThrew, 'fx.go on a closed page still throws from page.goto');

        let navReqs = 0;
        await page.route((u) => u.origin === fx.ORIGIN && u.pathname === '/broken-nav', (r) => { navReqs++; return r.abort('failed'); });
        let navThrew = false;
        try { await fx.go(page, '/broken-nav'); } catch { navThrew = true; }
        check(navThrew && navReqs === 1 && state.errors.length === 0, `failing goto still fails once without retry (reqs=${navReqs})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
