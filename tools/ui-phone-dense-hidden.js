// Settings › Display's Dense lists changes only the tablet/desktop layout (the dense rules skip the
// phone shell), so in the phone layout its switch did nothing. A phone's Display settings now leave
// it out; it shows again as soon as the layout is not the phone's (Arrangement › Desktop, a wider
// window), and goes again when the phone layout comes back, without a redraw.
//   * 360 and 412 px phone viewport, in a browser and in the Android app (pmDesktop stub): no Dense
//     lists row; Arrangement and both Colour switches are there; no sideways overflow;
//   * a listener's Settings page at 360 px (the same Layout group): no Dense lists row;
//   * 540 px (the phone layout by width), Arrangement › Desktop: Dense lists shows (and works:
//     html[data-dense]); Automatic: gone again;
//   * 1024 px desktop: shown; Arrangement › Phone hides it, Automatic shows it again;
//   * 1024 px with the keyboard on Dense lists, the window narrowed to 390 px: the focus goes to the
//     chosen layout (Automatic), not to the page.
// Real candidate assets on the fixture origin (ui-fixture.js).
//   node tools/ui-phone-dense-hidden.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-dense-hidden-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// What Display shows: each row's name with whether it is drawn, the shell and html[data-dense]
const look = (page) => page.evaluate(() => ({
  shell: document.documentElement.dataset.shell,
  dense: document.documentElement.dataset.dense || null,
  rows: [...document.querySelectorAll('.set-row')].filter((r) => r.querySelector('.set-name')).map((r) => ({ name: r.querySelector('.set-name').textContent.trim(), shown: r.getClientRects().length > 0 && getComputedStyle(r).display !== 'none' })),
  overflow: document.documentElement.scrollWidth - innerWidth,
}));
const shown = (l, name) => { const r = l.rows.find((x) => x.name === name); return r ? r.shown : null; };
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 3000 }).then(() => true, () => false);
const pick = async (page, v) => { await page.locator(`[data-layout-pick="${v}"]`).click(); await page.waitForTimeout(150); };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/settings/appearance');
        await page.waitForSelector('[data-layout-pick]');
        const l = await look(page);
        check(l.shell === 'phone', `${at}: the phone layout (${l.shell})`);
        check(shown(l, 'Dense lists') === false, `${at}: Display has no Dense lists row (${shown(l, 'Dense lists')})`);
        for (const n of ['Light or dark', 'Arrangement', 'Colour from where it plays', 'Colour from the cover']) check(shown(l, n) === true, `${at}: ${n} is there`);
        check(l.overflow <= 0, `${at}: no sideways overflow (${l.overflow})`);
        await page.screenshot({ path: path.join(SHOTS, `after-display-${at}.png`) });
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    {
      // A listener's Settings page has the same Layout group (27-pages-settings): left out there too
      const { page, context, state } = await fx.create(browser, 360, { mobile: true, role: 'listener' });
      try {
        await fx.go(page, '/settings/device');
        await page.waitForSelector('[data-layout-pick]', { state: 'attached' });
        const l = await look(page);
        check(shown(l, 'Arrangement') === true && shown(l, 'Dense lists') === false, `360 px listener's Settings: Arrangement, no Dense lists (${shown(l, 'Arrangement')}, ${shown(l, 'Dense lists')})`);
        await page.locator('[data-layout-pick]').first().evaluate((n) => n.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.screenshot({ path: path.join(SHOTS, 'after-listener-settings-360.png') });
        check(!state.errors.length, `listener: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    {
      // 540 px: the phone layout by width; Desktop (from 480 px) brings the switch back, and it works
      const { page, context, state } = await fx.create(browser, 540);
      try {
        await fx.go(page, '/settings/appearance');
        await page.waitForSelector('[data-layout-pick]');
        let l = await look(page);
        check(l.shell === 'phone' && shown(l, 'Dense lists') === false, `540 px, Automatic: the phone layout, no Dense lists (${l.shell}, ${shown(l, 'Dense lists')})`);
        await pick(page, 'desktop');
        l = await look(page);
        check(l.shell === 'desktop' && shown(l, 'Dense lists') === true, `540 px, Arrangement › Desktop shows Dense lists (${l.shell}, ${shown(l, 'Dense lists')})`);
        await page.locator('#densepick').click();
        check(await until(page, () => document.documentElement.dataset.dense === '1'), '540 px desktop layout: Dense lists turns dense lists on');
        await page.screenshot({ path: path.join(SHOTS, 'after-display-desktop-540.png') });
        await pick(page, 'auto');
        l = await look(page);
        check(l.shell === 'phone' && shown(l, 'Dense lists') === false, `540 px, Automatic again: left out again (${l.shell}, ${shown(l, 'Dense lists')})`);
        check(!state.errors.length, `540: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    const { page, context, state } = await fx.create(browser, 1024);
    try {
      await fx.go(page, '/settings/appearance');
      await page.waitForSelector('#densepick');
      let l = await look(page);
      check(l.shell === 'desktop' && shown(l, 'Dense lists') === true, `1024 px desktop shows Dense lists (${l.shell}, ${shown(l, 'Dense lists')})`);
      await page.screenshot({ path: path.join(SHOTS, 'after-display-1024.png') });
      await pick(page, 'phone');
      l = await look(page);
      check(l.shell === 'phone' && shown(l, 'Dense lists') === false, `1024 px, Arrangement › Phone: no Dense lists (${l.shell}, ${shown(l, 'Dense lists')})`);
      await pick(page, 'auto');
      l = await look(page);
      check(l.shell === 'desktop' && shown(l, 'Dense lists') === true, `1024 px, Automatic again: Dense lists is back (${l.shell}, ${shown(l, 'Dense lists')})`);
      await page.locator('#densepick').focus();
      await page.setViewportSize({ width: 390, height: 900 });
      check(await until(page, () => document.documentElement.dataset.shell === 'phone'), '1024 → 390 px: the phone layout');
      const f = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName.toLowerCase()}${a.id ? '#' + a.id : ''}${a.dataset && a.dataset.layoutPick ? `[${a.dataset.layoutPick}]` : ''}` : 'none'; });
      check(f === 'button[auto]', `1024 → 390 px with the keyboard on Dense lists: the focus goes to Automatic (${f})`);
      check(!state.errors.length, `1024: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
