// Settings › Music services & Playback links: verifying consolidated Settings navigation links
// (Open This node, Open Library › Node library, /settings/playfrom -> Playback).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-sources-settings-links.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/sources-settings-links-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

const SIZES = [[1280, {}, '1280'], [1024, {}, '1024'], [768, {}, '768'], [412, { mobile: true }, '412 phone']];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, opts, name] of SIZES) {
      const { page, context, state } = await fx.create(browser, w, opts);
      try {
        const open = async () => {
          await fx.go(page, '/settings/services');
          await page.waitForSelector('#servicesbox details.set-adv', { state: 'attached' });
          await page.$eval('#servicesbox details.set-adv', (d) => { d.open = true; });
        };
        await open();
        const links = await page.$$eval('#servicesbox [data-settab]', (bs) => bs.map((b) => ({ tab: b.dataset.settab, text: b.textContent.trim(), row: (b.closest('.set-row')?.querySelector('.set-name') || {}).textContent || '' })));
        check(links.some((l) => l.tab === 'node'), `${name}: Music services › Advanced links to This node (${JSON.stringify(links)})`);
        for (const l of links) {
          await open();
          await page.click(`#servicesbox [data-settab="${l.tab}"]`);
          await page.waitForFunction((t) => !!document.querySelector(`#main .set-panel[data-panel="${t}"]:not([hidden])`), l.tab);
          const got = await page.evaluate(() => {
            const pnl = [...document.querySelectorAll('#main .set-panel')].find((p) => !p.hidden);
            return { title: (pnl.querySelector('.set-title') || {}).textContent || '' };
          });
          check(got.title === 'This node', `${name}: opens This node ("${got.title}")`);
        }
        await open();
        await page.click('#servicesbox [data-view-go="library"]');
        await page.waitForFunction(() => location.pathname === '/library/node');
        check(true, `${name}: Open Node library navigates to /library/node`);
        await fx.go(page, '/settings/playfrom');
        const pf = await page.waitForSelector('#main #gorder .porder-row', { state: 'visible', timeout: 5000 }).then(() => true, () => false);
        check(pf && (await page.evaluate(() => location.pathname)) === '/settings/playback', `${name}: /settings/playfrom opens Playback with Play from order`);
        await page.screenshot({ path: path.join(shots, `play-from-${w}.png`) });
        await fx.cleanCopy(page);
        check(!state.errors.length, `${name}: no page errors ${state.errors.join('; ')}`);
      } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
