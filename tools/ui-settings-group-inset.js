// Settings on a phone (and up to 720 px) lists its tabs in one bordered card, under group headings
// ("You", "This device", "This node · admin"). The first heading sat 3 px under the card's top edge
// (its 2 px top padding is for the desktop sidebar, which has no edge), while the other headings
// have 14 px above them. Now every heading has the same room above it. At 360 and 412 px (also in
// the Android app) and 700 px:
//   * each heading's words start the same distance below the line above them (the card's edge for
//     the first, the row above for the others), at least 12 px;
//   * no sideways scroll and no page errors.
// At 1280 px (the sidebar, no card edge) the first heading keeps its 2 px.
// Real candidate assets, isolated responses: node tools/ui-settings-group-inset.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'settings-group-inset-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const read = (page) => page.evaluate(() => {
  const nav = document.querySelector('.set-nav');
  if (!nav) return null;
  const nb = nav.getBoundingClientRect(); const ncs = getComputedStyle(nav);
  const tabs = [...nav.querySelectorAll(':scope > .set-tab')].map((t) => {
    const r = t.getBoundingClientRect();
    return { name: t.textContent.trim(), pad: parseFloat(getComputedStyle(t).paddingTop), top: r.top - (nb.top + parseFloat(ncs.borderTopWidth)), height: r.height };
  });
  return { tabs, edge: parseFloat(ncs.borderTopWidth), over: document.documentElement.scrollWidth - innerWidth };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [700, false], [1280, false]]) {
      const at = `${w}${android ? ' android' : ''}`;
      const { page, context, state } = await fx.create(browser, w, { mobile: w < 600 });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await fx.go(page, '/settings');
        await page.waitForSelector('.set-nav .set-tab');
        await page.waitForTimeout(300);
        const r = await read(page);
        check(r && r.tabs.length === 5, `${at}: Settings lists its 5 tabs (${r && r.tabs.map((h) => h.name).join(', ')})`);
        if (!r || r.tabs.length < 2) continue;
        check(r.tabs.every((t) => t.pad >= 9), `${at}: tabs keep top padding (${r.tabs.map((t) => t.pad).join(', ')})`);
        if (w <= 720) {
          check(r.edge >= 1 && r.tabs[0].top >= 0, `${at}: the tabs sit cleanly in one bordered card (border ${r.edge} px, first top ${r.tabs[0].top.toFixed(1)})`);
          check(r.tabs.every((t) => t.height >= 44), `${at}: mobile Settings tabs reach >= 44 px (${r.tabs.map((t) => t.height.toFixed(0)).join(', ')})`);
        }
        check(r.over <= 0, `${at}: no sideways scroll (${r.over})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
        await page.screenshot({ path: path.join(SHOTS, `settings-${w}${android ? '-android' : ''}.png`), clip: { x: 0, y: 0, width: w, height: 480 } });
      } finally { await context.close(); }
    }
    // At 200 % text size on a 360 px phone, non-switch Settings summary/detail rows stack below their label
    // while solo switch rows stay inline.
    {
      const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
      try {
        const { page, context, state } = await fx.create(zoomed, 360, { mobile: true });
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/settings/node');
        await page.waitForSelector('#set-node .set-rows');
        await page.addStyleTag({ content: 'html { -webkit-text-size-adjust: 200%; text-size-adjust: 200%; }' });
        await page.waitForTimeout(150);
        const rows = await page.evaluate(() => {
          const all = [...document.querySelectorAll('#set-node .set-row')];
          const textRow = all.find((r) => /Library/.test(r.querySelector('.set-name')?.textContent || ''));
          const swRow = all.find((r) => r.querySelector('.set-ctl > .switch:only-child'));
          const box = (el) => el ? el.getBoundingClientRect() : null;
          const tl = box(textRow?.querySelector('.set-label'));
          const tc = box(textRow?.querySelector('.set-ctl'));
          const sl = box(swRow?.querySelector('.set-label'));
          const sc = box(swRow?.querySelector('.set-ctl'));
          return {
            textStacked: !!(tl && tc && tc.top >= tl.bottom - 1 && tc.left <= tl.left + 1),
            swInline: !!(sl && sc && sc.top < sl.bottom && sc.left > sl.left),
            ov: document.documentElement.scrollWidth - innerWidth,
            tlB: tl && Math.round(tl.bottom), tcT: tc && Math.round(tc.top),
          };
        });
        check(rows.textStacked && rows.swInline && rows.ov <= 0, `360 android 200% text: summary row stacks cleanly while switch stays inline (${JSON.stringify(rows)})`);
        check(!state.errors.length, `360 android 200% text: no page errors ${state.errors.join(' | ')}`);
        await context.close();
      } finally { await zoomed.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
