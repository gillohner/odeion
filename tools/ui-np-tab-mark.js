// Now playing's tabs (Queue, Lyrics, Details, Sources, Tags) on a computer or tablet mark the open
// one with a sliding line under it. Under 1100 px the tabs may wrap onto two rows (on a 768 px
// window they do), and the line was drawn at the bottom of the whole tab row at the open tab's
// left: with Queue open on a 768 px window it sat under Tags, so the wrong tab looked open. Now the line sits under the open tab, on
// its own row, at every width and for every tab, and follows the tabs when the window is resized.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-np-tab-mark.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/np-tab-mark-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

// The open tab, the line under the tabs (the row's ::after: its place from its computed top, left
// and transform, as drawn), and whether the tabs take more than one row
const mark = (page) => page.evaluate(() => {
  const tabs = document.querySelector('#nowplaying .np-sheet-tabs'); if (!tabs) return null;
  const on = tabs.querySelector('.chip.on'); const r = tabs.getBoundingClientRect();
  const cs = getComputedStyle(tabs, '::after'); const m = new DOMMatrixReadOnly(cs.transform === 'none' ? undefined : cs.transform);
  const left = r.left + tabs.clientLeft + parseFloat(cs.left) + m.e; const top = r.top + tabs.clientTop + parseFloat(cs.top) + m.f;
  const chips = [...tabs.querySelectorAll('.chip')].map((c) => c.getBoundingClientRect());
  const o = on && on.getBoundingClientRect();
  return {
    key: on && on.dataset.npsheet, rows: new Set(chips.map((c) => Math.round(c.top))).size,
    bar: { left: Math.round(left), width: Math.round(parseFloat(cs.width) * m.a), top: Math.round(top), height: Math.round(parseFloat(cs.height)) },
    tab: o && { left: Math.round(o.left), width: Math.round(o.width), top: Math.round(o.top), bottom: Math.round(o.bottom) },
  };
});
// Under its own tab: as wide as it, from its left, just below it (above the next row's tabs)
const under = (s) => !!(s && s.tab && Math.abs(s.bar.left - s.tab.left) <= 1 && Math.abs(s.bar.width - s.tab.width) <= 1 && s.bar.top >= s.tab.bottom - 1 && s.bar.top + s.bar.height <= s.tab.bottom + 6);
const say = (s) => JSON.stringify(s && { open: s.key, tab: s.tab, bar: s.bar, rows: s.rows });

(async () => {
  const browser = await chromium.launch();
  const open = async (w) => {
    const { context, page, state } = await fx.create(browser, w);
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
    await page.click('#main .hero .btn.primary');
    await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)));
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-sheet-tabs .chip.on');
    await sleep(300);
    return { context, page, state };
  };
  let wrapped = false;
  for (const w of [1280, 1024, 900, 768, 730]) {
    const { context, page, state } = await open(w);
    const names = await page.$$eval('#nowplaying .np-sheet-tabs .chip', (cs) => cs.map((c) => c.dataset.npsheet));
    check(names.length >= 4, `${w}: Now playing has its tabs (${names.join(', ')})`);
    for (const k of names) {
      await page.click(`#nowplaying .np-sheet-tabs [data-npsheet="${k}"]`);
      const s = await until(async () => { const v = await mark(page); return v && v.key === k && under(v) ? v : null; }, 1500) || await mark(page);
      if (s && s.rows > 1) wrapped = true;
      check(!!s && s.key === k && under(s), `${w}: the line is under the open tab ${k} (${s && s.rows} row${s && s.rows > 1 ? 's' : ''}) ${say(s)}`);
      if (k === names[0]) await page.screenshot({ path: path.join(shots, `np-tabs-${k}-${w}.png`) });
    }
    check(!state.errors.length, `${w}: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }
  check(wrapped, 'some width wraps the tabs onto two rows (the case that put the line under another tab)');

  // A window resized with Now playing open: the tabs rewrap and the line follows its tab. Tags, the
  // last tab, moves to the second row at 768 px and back to the first at 1280 (Queue, the first,
  // stays where it was, so it would pass with a line that never moved)
  {
    const { context, page } = await open(1280);
    const last = await page.$eval('#nowplaying .np-sheet-tabs .chip:last-child', (c) => c.dataset.npsheet);
    await page.click(`#nowplaying .np-sheet-tabs [data-npsheet="${last}"]`);
    const at = async (rows) => await until(async () => { const v = await mark(page); return v && v.rows === rows && under(v) ? v : null; }, 2000) || await mark(page);
    const wide = await at(1);
    check(under(wide) && wide.rows === 1, `1280: ${last}'s line is under ${last} on one row ${say(wide)}`);
    await page.setViewportSize({ width: 768, height: 900 });
    const narrow = await at(2);
    check(narrow && narrow.rows > 1 && narrow.tab.top > wide.tab.top, `resized to 768: the tabs wrap and ${last} goes to the second row ${say(narrow)}`);
    check(under(narrow), `resized to 768: the line follows ${last} to its row ${say(narrow)}`);
    await page.screenshot({ path: path.join(shots, 'np-tabs-resized-768.png') });
    await page.setViewportSize({ width: 1280, height: 900 });
    const back = await at(1);
    check(under(back) && back.rows === 1, `resized back to 1280: the line follows ${last} back to the one row ${say(back)}`);
    await context.close();
  }
  await browser.close();
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
