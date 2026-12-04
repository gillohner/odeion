// Where a ⋯ menu opens on a desktop or tablet (1280, 1024, 768 px): below its ⋯ when it fits
// there; with no room below, above the ⋯, so the menu no longer covers the ⋯ and the row it was
// opened for (it used to be pushed up over them, and only its heading said which song it was for);
// with room on neither side, inside the window. On a phone (360 px) it stays a sheet at the bottom.
// For each width, on an album page of 8 songs:
//   * a tall window: the first song's menu opens just below its ⋯ (as before);
//   * the last song's ⋯ near the window's foot: the menu ends just above its ⋯ and covers no part
//     of its row;
//   * a short window with the ⋯ in the middle: the menu is wholly inside the window;
//   * every menu is inside the window, at its 280 px width;
//   * opened as a sheet at 360 px, then the window widened to 1024 px: placed as a 280 px menu.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-menu-place.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/menu-place-shots');
fs.mkdirSync(shots, { recursive: true });

let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };

const titles = ['Journey Through Time', 'Night Drive', 'Low Tide', 'Glass Rooms', 'Paper Moon', 'Long Way Home', 'Static', 'Blue Hour'];
const tracks = titles.map((title, i) => ({ ...fx.track, id: i + 1, title, track_no: i + 1, mbid: null, canonical_uri: null, artists: [fx.artists[i % 2]] }));

// The ⋯ of a song's row and the menu it opens, in window pixels
const openFor = async (page, title) => {
  const btn = page.locator(`#main button[aria-label="More for ${title}"]`);
  await btn.scrollIntoViewIfNeeded();
  return btn;
};
const rects = (page, title) => page.evaluate((t) => {
  const b = document.querySelector(`#main button[aria-label="More for ${CSS.escape(t)}"]`);
  const row = b && b.closest('.list-row');
  const m = document.querySelector('.popover.menu');
  const box = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
  return { btn: b && box(b), row: row && box(row), menu: m && !m.hidden ? box(m) : null, sheet: !!(m && m.classList.contains('sheet')), head: m && m.querySelector('.pop-title') ? m.querySelector('.pop-title').textContent : '', h: innerHeight, w: innerWidth };
}, title);
const inside = (r) => r.menu && r.menu.top >= 8 - 0.5 && r.menu.bottom <= r.h - 8 + 0.5 && r.menu.left >= 8 - 0.5 && r.menu.right <= r.w - 8 + 0.5;
const close = async (page) => { await page.keyboard.press('Escape'); await page.waitForFunction(() => document.querySelector('.popover.menu').hidden); };

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  for (const w of [1280, 1024, 768]) {
    const { context, page, state } = await fx.create(browser, w, { tracks });
    await page.setViewportSize({ width: w, height: 1400 });
    await fx.go(page, '/album/lib-7');
    await page.locator(`#main button[aria-label="More for ${titles[7]}"]`).waitFor();

    // 1. A tall window: below the first song's ⋯
    {
      const t = titles[0];
      await page.evaluate(() => document.querySelector('#main').scrollTo(0, 0));
      await (await openFor(page, t)).click();
      await page.waitForFunction(() => !document.querySelector('.popover.menu').hidden);
      const r = await rects(page, t);
      check(r.menu && !r.sheet, `${w}: the first song's menu is a menu, not a sheet`);
      check(r.menu && Math.abs(r.menu.top - (r.btn.bottom + 6)) <= 1, `${w}: with room below, the menu opens just below its ⋯ (menu top ${r.menu && Math.round(r.menu.top)}, ⋯ bottom ${Math.round(r.btn.bottom)})`);
      check(r.menu && Math.abs(r.menu.width - 280) <= 1 && inside(r), `${w}: that menu is 280 px wide and inside the window`);
      check(/journey through time/i.test(r.head), `${w}: that menu is headed by its song (${r.head})`);
      await page.screenshot({ path: path.join(shots, `below-${w}.png`) });
      await close(page);
    }

    // 2. The last song's ⋯ near the window's foot: the menu ends above its ⋯ and leaves its row clear
    {
      await page.setViewportSize({ width: w, height: 900 });
      const t = titles[7];
      const btn = await openFor(page, t);
      // put the row near the window's foot, with more room above it than the menu needs
      await page.evaluate((title) => {
        const b = document.querySelector(`#main button[aria-label="More for ${CSS.escape(title)}"]`);
        const main = document.querySelector('#main'); const want = innerHeight - 150;
        main.scrollBy(0, b.getBoundingClientRect().bottom - want);
      }, t);
      const before = await rects(page, t);
      await btn.click();
      await page.waitForFunction(() => !document.querySelector('.popover.menu').hidden);
      const r = await rects(page, t);
      const roomBelow = r.h - 8 - (r.btn.bottom + 6);
      check(r.menu && r.menu.height > roomBelow, `${w}: the last song's menu (${r.menu && Math.round(r.menu.height)} px) has no room below its ⋯ (${Math.round(roomBelow)} px)`);
      check(Math.abs(before.btn.top - r.btn.top) <= 1, `${w}: opening the menu moves nothing (⋯ at ${Math.round(r.btn.top)})`);
      check(r.menu && Math.abs(r.menu.bottom - (r.btn.top - 6)) <= 1, `${w}: so it ends just above its ⋯ (menu bottom ${r.menu && Math.round(r.menu.bottom)}, ⋯ top ${Math.round(r.btn.top)})`);
      check(inside(r), `${w}: that menu is inside the window`);
      check(/blue hour/i.test(r.head), `${w}: that menu is headed by its song (${r.head})`);
      // what is on top at the ⋯'s middle is the ⋯ itself, not the menu
      const top = await page.evaluate((title) => { const b = document.querySelector(`#main button[aria-label="More for ${CSS.escape(title)}"]`); const q = b.getBoundingClientRect(); const e = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2); return e === b || b.contains(e); }, t);
      check(top, `${w}: the ⋯ stays visible with its menu open`);
      await page.screenshot({ path: path.join(shots, `above-${w}.png`) });
      await close(page);
    }

    // 3. A short window, the ⋯ in the middle: room on neither side, the menu stays inside the window
    {
      await page.setViewportSize({ width: w, height: 420 });
      const t = titles[3];
      const btn = await openFor(page, t);
      await page.evaluate((title) => {
        const b = document.querySelector(`#main button[aria-label="More for ${CSS.escape(title)}"]`);
        const main = document.querySelector('#main');
        main.scrollBy(0, b.getBoundingClientRect().top + b.getBoundingClientRect().height / 2 - innerHeight / 2);
      }, t);
      await btn.click();
      await page.waitForFunction(() => !document.querySelector('.popover.menu').hidden);
      const r = await rects(page, t);
      const fitsBelow = r.menu && r.btn.bottom + 6 + r.menu.height <= r.h - 8; const fitsAbove = r.menu && r.btn.top - 6 - r.menu.height >= 8;
      check(r.menu && !fitsBelow && !fitsAbove, `${w}: in a ${r.h} px window the menu (${r.menu && Math.round(r.menu.height)} px) fits on neither side of its ⋯ (at ${Math.round(r.btn.top)})`);
      check(inside(r), `${w}: so it is inside the window (top ${r.menu && Math.round(r.menu.top)}, bottom ${r.menu && Math.round(r.menu.bottom)})`);
      await page.screenshot({ path: path.join(shots, `short-${w}.png`) });
      await close(page);
    }
    errors.push(...state.errors.map((e) => `${w}: ${e}`));
    await context.close();
  }

  // 4. A phone: still a sheet from the bottom
  {
    const { context, page, state } = await fx.create(browser, 360, { tracks, mobile: true });
    await fx.go(page, '/album/lib-7');
    const t = titles[7];
    const btn = page.locator(`#main button[aria-label="More for ${t}"]`);
    await btn.waitFor(); await btn.scrollIntoViewIfNeeded(); await btn.click();
    await page.waitForFunction(() => !document.querySelector('.popover.menu').hidden);
    const r = await rects(page, t);
    check(r.sheet && r.menu && Math.abs(r.menu.bottom - r.h) <= 1 && r.menu.left <= 0.5 && Math.abs(r.menu.right - r.w) <= 0.5, `360: the menu is a sheet across the foot of the screen (top ${r.menu && Math.round(r.menu.top)}, bottom ${r.menu && Math.round(r.menu.bottom)} of ${r.h})`);
    await page.screenshot({ path: path.join(shots, 'sheet-360.png') });
    await close(page);
    errors.push(...state.errors.map((e) => `360: ${e}`));
    await context.close();
  }
  // 5. Opened as a sheet on a narrow window, then the window is widened: the next menu is measured
  //    and placed as a menu (280 px), not at the sheet's width, so it still ends above its ⋯
  {
    const { context, page, state } = await fx.create(browser, 360, { tracks });
    await fx.go(page, '/album/lib-7');
    const t = titles[7];
    const btn = page.locator(`#main button[aria-label="More for ${t}"]`);
    await btn.waitFor(); await btn.scrollIntoViewIfNeeded(); await btn.click();
    await page.waitForFunction(() => !document.querySelector('.popover.menu').hidden);
    const s1 = await rects(page, t);
    check(s1.sheet, '360 then 1024: at 360 px the menu is a sheet');
    await close(page);
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell !== 'phone');
    await btn.scrollIntoViewIfNeeded();
    await page.evaluate((title) => {
      const b = document.querySelector(`#main button[aria-label="More for ${CSS.escape(title)}"]`);
      document.querySelector('#main').scrollBy(0, b.getBoundingClientRect().bottom - (innerHeight - 150));
    }, t);
    await btn.click();
    await page.waitForFunction(() => !document.querySelector('.popover.menu').hidden);
    const r = await rects(page, t);
    check(r.menu && !r.sheet && Math.abs(r.menu.width - 280) <= 1, `360 then 1024: the menu is a 280 px menu again (${r.menu && Math.round(r.menu.width)} px)`);
    check(r.menu && Math.abs(r.menu.bottom - (r.btn.top - 6)) <= 1 && inside(r), `360 then 1024: it ends just above its ⋯, inside the window (menu ${r.menu && Math.round(r.menu.top)}-${r.menu && Math.round(r.menu.bottom)}, ⋯ top ${Math.round(r.btn.top)})`);
    await page.screenshot({ path: path.join(shots, 'widened-1024.png') });
    await close(page);
    errors.push(...state.errors.map((e) => `360 then 1024: ${e}`));
    await context.close();
  }
  check(!errors.length, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  await browser.close();
  console.log(`\n${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
