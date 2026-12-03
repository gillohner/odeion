// Phone Library: the section chips (Your library, Albums, ... Sources) are a row that scrolls sideways,
// and its scroll box cut the keyboard focus ring drawn 2 px outside a chip: the first chip's ring lost
// its left side, the last chip's its right side. The row now keeps that much room inside its ends (and
// reaches as far into the page's margin, so the chips stay where they were). For each chip reached by
// Tab: the ring is drawn and lies wholly inside the row's box (sideways only when the chip itself is
// whole there); at the row's first chip the row is at its start with no left fade, at its last at its
// end with no right fade; the first chip starts where the page's content does; nothing is wider than
// the screen; Shift+Tab back to the first chip brings the row to its start again. At 360 and 412 px,
// in a browser and with the Android app's stub. (Where the fades are drawn: tools/ui-phone-chip-fade.js.)
// Real app assets, isolated API fixtures; no node or network.
//   node tools/ui-phone-libnav-ring.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-libnav-ring-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const albums = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, title: `Album ${i + 1}`, album_artist: `Band ${i + 1}`, year: 2000, tracks: 1 }));
const fixtures = { '/library/albums': { body: albums }, '/library/albums/formats': { body: [] },
  '/library/stats': { body: { tracks: 12, albums: 12, artists: 12, files: 12, missing_files: 0, total_duration_ms: 0 } } };

// The focused chip's ring against the row's box (a scroll box clips at its padding box; the row has no border)
const ring = () => {
  const a = document.activeElement, row = document.querySelector('.main > .libnav');
  if (!a || !row || a.parentElement !== row) return null;
  const cs = getComputedStyle(a);
  const w = parseFloat(cs.outlineWidth) || 0, out = w + (parseFloat(cs.outlineOffset) || 0);
  const c = a.getBoundingClientRect(), b = row.getBoundingClientRect();
  const whole = c.left >= b.left - 0.5 && c.right <= b.right + 0.5;
  const cut = [c.top - out < b.top - 0.5 && 'top', c.bottom + out > b.bottom + 0.5 && 'bottom',
    whole && c.left - out < b.left - 0.5 && 'left', whole && c.right + out > b.right + 0.5 && 'right'].filter(Boolean);
  return { k: a.dataset.libnav, drawn: cs.outlineStyle !== 'none' && w >= 2, cut,
    first: a === row.firstElementChild, last: a === row.lastElementChild,
    start: row.scrollLeft <= 1, end: row.scrollLeft + row.clientWidth >= row.scrollWidth - 1,
    fadeL: row.classList.contains('more-left'), fadeR: row.classList.contains('more-right') };
};

// After a Tab: wait until the row has stopped scrolling and its fades follow (they change on the scroll
// event, a frame after the scroll), here as the row's scroll place and classes unchanged over 3 frames;
// then `want` (the fades expected there), if given, up to 3 s. A slow machine only waits longer.
const settle = (page, want) => page.evaluate(() => { window.__libnavSettle = null; }).then(() => page.waitForFunction((want) => {
  const r = document.querySelector('.main > .libnav'); if (!r) return false;
  const k = `${r.scrollLeft}|${r.className}`; const w = window.__libnavSettle;
  if (!w || w.k !== k) { window.__libnavSettle = { k, n: 0 }; return false; }
  if (++w.n < 3) return false;
  return !want || ((want.left === undefined || r.classList.contains('more-left') === want.left)
    && (want.right === undefined || r.classList.contains('more-right') === want.right));
}, want || null, { polling: 'raf', timeout: 3000 })).catch(() => {});

(async () => {
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${width} ${android ? 'Android' : 'browser'}`;
      const { context, page } = await fx.create(browser, width, { mobile: true, fixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/albums');
        const drawn = await page.waitForSelector('.main > .libnav [aria-current="page"]', { timeout: 8000 }).then(() => true, () => false);
        check(drawn, `${at}: the Library chips are drawn`);
        if (!drawn) continue;
        await sleep(300);
        const row = await page.evaluate(() => {
          const r = document.querySelector('.main > .libnav'), m = document.querySelector('.main'), ms = getComputedStyle(m);
          const content = m.getBoundingClientRect().left + parseFloat(ms.paddingLeft) + m.clientLeft;
          const below = r.nextElementSibling?.getBoundingClientRect().left;
          return { shell: document.documentElement.dataset.shell, n: r.children.length, scrolls: r.scrollWidth > r.clientWidth,
            first: Math.round(r.firstElementChild.getBoundingClientRect().left - content), below: Math.round((below ?? content) - content),
            wide: document.documentElement.scrollWidth - innerWidth, mainWide: m.scrollWidth - m.clientWidth };
        });
        // (the case is real: the row is wider than the screen, so it is a scroll box that cuts what is outside it)
        check(row.shell === 'phone' && row.n >= 8 && row.scrolls, `${at}: a phone's Library chips scroll sideways (${JSON.stringify(row)})`);
        check(row.first === 0 && row.below === 0, `${at}: the first chip starts where the page's content does (${row.first} px, the next part ${row.below} px)`);
        check(row.wide <= 0 && row.mainWide <= 0, `${at}: nothing is wider than the screen (page +${row.wide}, main +${row.mainWide})`);

        for (let i = 0; i < 60; i++) { await page.keyboard.press('Tab'); if (await page.evaluate(() => document.activeElement?.matches('.main > .libnav .chip'))) break; }
        await settle(page, { left: false });
        let r = await page.evaluate(ring);
        check(r?.first, `${at}: Tab reaches the row's first chip (${r?.k})`);
        check(r?.first && r.start && !r.fadeL, `${at}: on the first chip the row is at its start, no left fade (${JSON.stringify(r)})`);
        if (!android) await page.screenshot({ path: path.join(SHOTS, `ring-first-${width}.png`), clip: { x: 0, y: 0, width, height: 140 } });
        const bad = []; const plain = []; const seen = []; let lastR = null;
        for (let i = 0; i < 12 && r; i++) {
          seen.push(r.k); lastR = r;
          if (!r.drawn) plain.push(r.k);
          if (r.cut.length) {
            bad.push(`${r.k} ${r.cut.join('/')}`);
            await page.screenshot({ path: path.join(SHOTS, `cut-${width}-${android ? 'android' : 'browser'}-${r.k}.png`), clip: { x: 0, y: 0, width, height: 140 } });
          }
          if (r.last) break;
          await page.keyboard.press('Tab'); await settle(page);
          r = await page.evaluate(ring);
          if (r?.last) { await settle(page, { right: false }); r = await page.evaluate(ring); }
        }
        check(seen.length === row.n && lastR?.last, `${at}: Tab goes through every chip to the last (${seen.join(' ')})`);
        check(!plain.length, `${at}: every chip reached shows a focus ring${plain.length ? ` (none on ${plain.join(' ')})` : ''}`);
        check(!bad.length, `${at}: no chip's focus ring is cut by the row${bad.length ? ` (${bad.join(', ')})` : ''}`);
        check(lastR?.last && lastR.end && !lastR.fadeR, `${at}: on the last chip the row is at its end, no right fade (${JSON.stringify(lastR)})`);
        if (!android) await page.screenshot({ path: path.join(SHOTS, `ring-last-${width}.png`), clip: { x: 0, y: 0, width, height: 140 } });
        // and back with Shift+Tab: the row returns to its start, the first chip's ring whole again
        for (let i = 1; i < seen.length; i++) { await page.keyboard.press('Shift+Tab'); await settle(page); }
        await settle(page, { left: false });
        const back = await page.evaluate(ring);
        check(back?.first && back.start && !back.fadeL && !back.cut.length, `${at}: Shift+Tab back to the first chip: the row at its start, its ring whole (${JSON.stringify(back)})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
