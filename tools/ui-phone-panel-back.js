// On a phone, a Settings or Sources panel's "‹ Settings" / "‹ Sources" is the same Back as on every
// other page (a collection, a tag, Home's sections): the muted label, the 20 px arrow at the page's
// edge. It was a ghost button instead: darker text, an 18 px arrow 13 px further in and 10 px taller,
// so the one way back looked and sat differently on these pages.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-panel-back.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/phone-panel-back-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

// How a Back is drawn: its look, its box and where its arrow and label start
const look = (page, sel) => page.locator(sel).first().evaluate((b) => {
  const cs = getComputedStyle(b); const r = b.getBoundingClientRect();
  const ic = b.querySelector('svg'); const ir = ic ? ic.getBoundingClientRect() : null;
  const l = b.querySelector('.back-l'); const lr = l ? l.getBoundingClientRect() : null;
  return {
    cls: b.className, label: l ? l.textContent.trim() : null,
    style: [cs.color, cs.fontSize, cs.fontWeight, cs.backgroundColor, cs.borderTopWidth, cs.paddingTop, cs.paddingLeft, cs.borderRadius].join(' '),
    left: +r.left.toFixed(1), height: +r.height.toFixed(1),
    icon: ir ? `${ir.width}x${ir.height}@${(ir.left - r.left).toFixed(1)}` : null,
    labelAt: lr ? +(lr.left - r.left).toFixed(1) : null,
  };
});

const SIZES = [[360, false], [412, false], [360, true], [412, true]];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of SIZES) {
      const at = `${android ? 'android' : 'browser'}-${w}`;
      const { page, context, state } = await fx.create(browser, w, { mobile: true });
      state.collections = [fx.summary];
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      try {
        // The Back every other page has: a collection's (#main > .back) and a tag page's
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#main > .back');
        const ref = await look(page, '#main > .back');
        await fx.go(page, '/tag/jazz');
        await page.waitForSelector('#main .back');
        const tag = await look(page, '#main .back');
        check(ref.style === tag.style && ref.icon === tag.icon && ref.left === tag.left, `${at}: a collection's and a tag page's Back look the same (${JSON.stringify([ref, tag])})`);

        for (const [route, sel, label] of [['/settings/appearance', '#set-appearance [data-tabs-back]', 'Settings'], ['/sources/library', '[data-src-back]', 'Sources']]) {
          const what = `${at} ${route}`;
          await fx.go(page, route);
          await page.waitForSelector(sel, { state: 'visible' });
          const got = await look(page, sel);
          check(/\bback\b/.test(got.cls) && !/\bbtn\b/.test(got.cls), `${what}: Back is the pages' Back, not a button (${got.cls})`);
          check(got.label === label, `${what}: its name is in the label that is cut with … when long ("${got.label}")`);
          check(got.style === ref.style, `${what}: Back has the collection Back's colour, size and padding (${got.style} | ${ref.style})`);
          check(got.icon === ref.icon && got.labelAt === ref.labelAt, `${what}: its arrow and name sit where the collection Back's do (${got.icon}, ${got.labelAt} | ${ref.icon}, ${ref.labelAt})`);
          check(got.left === ref.left && got.height === ref.height, `${what}: same place on the page and height (${got.left}, ${got.height} | ${ref.left}, ${ref.height})`);
          check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${what}: no sideways overflow`);
          if (!android) await page.screenshot({ path: path.join(shots, `${route.replace(/\W+/g, '_')}-${at}.png`), clip: { x: 0, y: 0, width: w, height: 260 } });
          // Still the way back, from a tap and from the keyboard
          await page.locator(sel).focus();
          await page.keyboard.press('Enter');
          await page.waitForFunction((r) => location.pathname !== r, route, { timeout: 4000 }).catch(() => {});
          const now = await page.evaluate(() => location.pathname);
          check(now === (label === 'Settings' ? '/settings' : '/sources'), `${what}: Enter on Back opens ${label} (${now})`);
          await fx.go(page, route);
          await page.waitForSelector(sel, { state: 'visible' });
          await page.locator(sel).tap();
          await page.waitForFunction((r) => location.pathname !== r, route, { timeout: 4000 }).catch(() => {});
          check(await page.evaluate(() => location.pathname) === (label === 'Settings' ? '/settings' : '/sources'), `${what}: a tap on Back opens ${label}`);
        }
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // A computer shows the tabs beside the panel, so there is no panel Back there
    {
      const { page, context } = await fx.create(browser, 1280);
      try {
        await fx.go(page, '/settings/appearance');
        await page.waitForSelector('#set-appearance .set-title');
        check(await page.evaluate(() => !document.querySelector('#main [data-tabs-back]') || !document.querySelector('#main [data-tabs-back]').getClientRects().length), '1280: Settings has no panel Back');
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
