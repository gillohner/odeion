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
  const heads = [...nav.querySelectorAll(':scope > .set-group-h')].map((h) => {
    const t = h.querySelector('.set-group-t').getBoundingClientRect();
    const prev = h.previousElementSibling;
    // the line above: the card's top edge (inside its border) or the bottom of the row above
    const above = prev ? prev.getBoundingClientRect().bottom : nb.top + parseFloat(ncs.borderTopWidth);
    return { name: h.querySelector('.set-group-t').textContent, gap: t.top - above, pad: getComputedStyle(h).paddingTop };
  });
  return { heads, edge: parseFloat(ncs.borderTopWidth), over: document.documentElement.scrollWidth - innerWidth };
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
        await page.waitForSelector('.set-nav .set-group-h');
        await page.waitForTimeout(300);
        const r = await read(page);
        check(r && r.heads.length >= 2, `${at}: Settings lists its tabs under group headings (${r && r.heads.map((h) => h.name).join(', ')})`);
        if (!r || r.heads.length < 2) continue;
        const [first, ...rest] = r.heads;
        if (w <= 720) {
          check(r.edge >= 1, `${at}: the tabs are one bordered card (border ${r.edge} px)`);
          check(first.gap >= 12, `${at}: "${first.name}" starts ${first.gap.toFixed(1)} px under the card's edge (at least 12)`);
          for (const h of rest) check(Math.abs(first.gap - h.gap) <= 1, `${at}: "${first.name}" has the room "${h.name}" has above it (${first.gap.toFixed(1)} vs ${h.gap.toFixed(1)} px)`);
        } else {
          check(first.pad === '2px', `${at}: the sidebar's first heading keeps its 2 px (${first.pad})`);
        }
        check(r.over <= 0, `${at}: no sideways scroll (${r.over})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
        await page.screenshot({ path: path.join(SHOTS, `settings-${w}${android ? '-android' : ''}.png`), clip: { x: 0, y: 0, width: w, height: 480 } });
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
