// Phone Albums and Artists: the A–Z row scrolls sideways and fades at an end with more letters. A letter
// reached by Tab or Shift+Tab was left where the browser put it, under a fade or cut at the row's
// edge (at 360 px 11 of 26 letters, at 412 px 8). Now each one is whole and clear of the fades,
// and the row moves only just enough (it doesn't snap, so a letter is not centred). A letter tapped
// with a finger leaves the row where it is. At 360 and 412 px, in a browser and with the Android
// app's stub. Real app assets, isolated API fixtures; no node or network.
//   node tools/ui-phone-azbar-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-azbar-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 52 names, two for each letter: the A–Z row shows from 41
const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const names = L.flatMap((l) => [`${l}lpha ${l}`, `${l}eta ${l}`]);
const artists = names.map((n, i) => ({ id: i + 1, name: n, albums: 1, tracks: 1 }));
const albums = names.map((t, i) => ({ id: i + 1, title: t, album_artist: `Band ${i + 1}`, year: 2000, tracks: 1 }));
const fixtures = { '/library/albums': { body: albums }, '/library/albums/formats': { body: [] }, '/library/artists': { body: artists },
  '/library/stats': { body: { tracks: 52, albums: 52, artists: 52, files: 52, missing_files: 0, total_duration_ms: 0 } } };

// The focused letter against the row's fades (by where the row is now; its fade classes follow a frame later)
const focused = () => {
  const a = document.activeElement, row = document.querySelector('.azbar');
  if (!a || !row || a.parentElement !== row) return null;
  const r = row.getBoundingClientRect(), c = a.getBoundingClientRect();
  const ml = row.scrollLeft > 1, mr = row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
  const lo = r.left + (ml ? 28 : 0), hi = r.right - (mr ? 28 : 0);
  return { l: a.dataset.az, clear: c.left >= lo - 1 && c.right <= hi + 1, w: c.width, left: row.scrollLeft, at: `${Math.round(c.left - r.left)}..${Math.round(c.right - r.left)} of ${Math.round(r.width)}` };
};

(async () => {
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
  try {
    for (const width of [360, 412]) for (const android of [false, true]) for (const view of ['artists', 'albums']) {
      const at = `${width} ${android ? 'Android' : 'browser'} ${view}`;
      const { context, page, state } = await fx.create(browser, width, { mobile: true, fixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, `/${view}`);
        const drawn = await page.waitForSelector('.azbar .az', { timeout: 8000 }).then(() => true, () => false);
        check(drawn, `${at}: the A–Z row is drawn`);
        if (!drawn) continue;
        await sleep(300);
        const row = await page.evaluate(() => { const r = document.querySelector('.azbar'); return { phone: document.documentElement.dataset.shell === 'phone', n: r.children.length, scrolls: r.scrollWidth > r.clientWidth + 1 }; });
        check(row.phone && row.n === 26 && row.scrolls, `${at}: the phone shell, 26 letters in a row that scrolls (${JSON.stringify(row)})`);

        // Tab from the page's top to A, then Tab to Z and Shift+Tab back to A
        for (let i = 0; i < 80; i++) { await page.keyboard.press('Tab'); if (await page.evaluate(() => document.activeElement?.matches('.azbar .az'))) break; }
        const bad = []; const seen = { Tab: 0, 'Shift+Tab': 0 }; let bigMove = 0; let shot = false;
        let f = await page.evaluate(focused);
        check(f?.l === 'A', `${at}: Tab reaches the row's first letter (${f?.l})`);
        for (const key of ['Tab', 'Shift+Tab']) {
          for (let i = 0; i < 25; i++) {
            const was = f;
            await page.keyboard.press(key); await sleep(60);
            f = await page.evaluate(focused);
            if (!f) break;
            seen[key]++;
            if (!f.clear) { bad.push(`${key} ${f.l} ${f.at}`); if (!shot) { shot = true; await page.screenshot({ path: path.join(SHOTS, `under-${width}-${android ? 'android' : 'browser'}-${view}.png`) }); } }
            // (calm: the row moves at most a letter and a fade's width for one key)
            if (was && Math.abs(f.left - was.left) > f.w + 28 + 1) bigMove++;
          }
        }
        check(seen.Tab === 25 && seen['Shift+Tab'] === 25, `${at}: Tab walks to Z and Shift+Tab back to A (${seen.Tab}, ${seen['Shift+Tab']})`);
        check(bad.length === 0, `${at}: every letter Tab or Shift+Tab reaches is whole and clear of the fades${bad.length ? ` (${bad.length}: ${bad.slice(0, 4).join('; ')})` : ''}`);
        check(bigMove === 0, `${at}: the row moves only just enough for each letter (${bigMove} larger moves)`);
        await page.screenshot({ path: path.join(SHOTS, `after-${width}-${android ? 'android' : 'browser'}-${view}.png`) });

        // A finger on a letter half under the right fade: the row stays where it is
        const tgt = await page.evaluate(() => { const r = document.querySelector('.azbar'); r.scrollLeft = 0; const b = r.getBoundingClientRect();
          const k = [...r.children].find((c) => { const x = c.getBoundingClientRect(); return x.right > b.right - 28 && x.left < b.right - 14; });
          if (!k) return null; const x = k.getBoundingClientRect(); return { l: k.dataset.az, x: x.left + 6, y: x.top + x.height / 2 }; });
        await sleep(100);
        if (tgt) {
          await page.touchscreen.tap(tgt.x, tgt.y); await sleep(200);
          const after = await page.evaluate(() => ({ left: document.querySelector('.azbar').scrollLeft, on: document.activeElement?.dataset.az }));
          check(after.on === tgt.l && after.left === 0, `${at}: tapping ${tgt.l} under the fade leaves the row where it is (scrollLeft ${after.left}, focus ${after.on})`);
        } else check(false, `${at}: a letter under the right fade to tap`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
    // Landscape phone (740x360) and Layout > Phone (800x900): keep all 26 letters on one scrolling row
    // so row 1's downward ::before reach never overlaps a wrapped second row.
    for (const [label, w, h, mobile, layoutPhone] of [['740-landscape', 740, 360, true, false], ['800-layout-phone', 800, 900, false, true]]) {
      const { context, page, state } = await fx.create(browser, w, { mobile, fixtures });
      try {
        if (layoutPhone) await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
        await page.setViewportSize({ width: w, height: h });
        await fx.go(page, '/artists');
        await page.waitForSelector('.azbar .az');
        await sleep(200);
        const m = await page.evaluate(() => {
          const az = [...document.querySelectorAll('.azbar .az')];
          const bar = document.querySelector('.azbar');
          const rows = new Set(az.map((b) => Math.round(b.getBoundingClientRect().top))).size;
          return { shell: document.documentElement.dataset.shell, rows, clips: getComputedStyle(bar).overflowX !== 'visible' };
        });
        check(m.shell === 'phone' && m.rows === 1 && m.clips, `${label}: phone A–Z bar stays one scrolling row (${JSON.stringify(m)})`);
        check(!state.errors.length, `${label}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
