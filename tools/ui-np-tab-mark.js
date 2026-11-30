// Now playing's tabs (Queue, Lyrics, Details, Sources, Tags) on a computer or tablet mark the open
// one with a sliding line under it. Under 1100 px the tabs may wrap onto two rows (on a 768 px
// window they do), and the line was drawn at the bottom of the whole tab row at the open tab's
// left: with Queue open on a 768 px window it sat under Tags, so the wrong tab looked open. Now the line sits under the open tab, on
// its own row, at every width and for every tab, and follows the tabs when the window is resized,
// and when a tab changes size with no resize (a text size or font change). Opening Now playing
// draws it in place (it slid in from the tab row's top left, or from where it was last time).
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

  // A tab that changes size with no redraw and no window resize (a text size or font change): the
  // tabs after it move, and the line follows its tab. Here Queue, the first tab, grows wider, with
  // Lyrics open (the line moved only on a redraw or a window resize)
  {
    const { context, page } = await open(1280);
    await page.click('#nowplaying .np-sheet-tabs [data-npsheet="lyrics"]');
    const before = await until(async () => { const v = await mark(page); return v && v.key === 'lyrics' && under(v) ? v : null; }, 1500) || await mark(page);
    check(under(before), `1280: the line is under Lyrics before Queue grows ${say(before)}`);
    await page.addStyleTag({ content: '#nowplaying .np-sheet-tabs .chip:first-child { padding-inline: 40px !important }' });
    const moved = await until(async () => { const v = await mark(page); return v && v.tab.left > before.tab.left + 20 && under(v) ? v : null; }, 1500) || await mark(page);
    check(!!moved && moved.tab.left > before.tab.left + 20, `1280: Queue grew, so Lyrics moved right (${before.tab.left} -> ${moved && moved.tab.left})`);
    check(under(moved), `1280: the line follows Lyrics with no redraw and no resize ${say(moved)}`);
    await page.screenshot({ path: path.join(shots, 'np-tabs-queue-grew-1280.png') });
    await context.close();
  }

  // The first open draws the line in place under the open tab: it doesn't slide in from the top
  // left of the tab row (it did: the line's place was set a frame after the tabs were drawn, with
  // motion on). Motion on here (the fixture turns it off for every other case)
  for (const w of [1280, 900]) {
    const { context, page } = await fx.create(browser, w);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
    await page.click('#main .hero .btn.primary');
    await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)));
    await page.evaluate(() => {
      window.__tabRuns = [];
      document.addEventListener('transitionrun', (e) => { if (e.pseudoElement === '::after' && e.target.matches('#nowplaying .np-sheet-tabs')) window.__tabRuns.push(e.propertyName); }, true);
    });
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-sheet-tabs .chip.on');
    await sleep(500);
    const first = await page.evaluate(() => window.__tabRuns.slice());
    const s = await mark(page);
    check(first.length === 0, `${w}, motion on: the first open draws the line in place, no slide (${first.length} transition${first.length === 1 ? '' : 's'} of the line: ${first.join(', ')})`);
    check(under(s), `${w}, motion on: the line is under the open tab after the first open ${say(s)}`);
    // (and picking another tab still slides the line there)
    await page.evaluate(() => { window.__tabRuns = []; });
    await page.click('#nowplaying .np-sheet-tabs [data-npsheet="lyrics"]');
    const slid = await until(() => page.evaluate(() => window.__tabRuns.length > 0), 1500);
    await sleep(400);
    const t = await mark(page);
    check(!!slid, `${w}, motion on: picking Lyrics slides the line to it`);
    check(!!t && t.key === 'lyrics' && under(t), `${w}, motion on: the line ends under Lyrics ${say(t)}`);
    // The last tab open, closed, the window resized (the tabs rewrap at 768 and that tab goes to the
    // second row), opened again: drawn in place too, not slid from where it was before it closed
    await page.click('#nowplaying .np-sheet-tabs .chip:last-child'); await sleep(400);
    await page.keyboard.press('Escape'); await page.waitForSelector('#nowplaying[hidden]', { state: 'attached' });
    await page.setViewportSize({ width: 768, height: 900 });
    await page.evaluate(() => { window.__tabRuns = []; });
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-sheet-tabs .chip.on');
    await sleep(500);
    const again = await page.evaluate(() => window.__tabRuns.slice()); const r = await mark(page);
    check(again.length === 0, `${w} -> 768, motion on: opened again after a resize, the line is drawn in place (${again.length} transition${again.length === 1 ? '' : 's'}: ${again.join(', ')})`);
    check(under(r), `${w} -> 768, motion on: the line is under the open tab after opening again ${say(r)}`);
    await context.close();
  }
  await browser.close();
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
