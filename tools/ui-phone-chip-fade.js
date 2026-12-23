// Phone Library: the sticky chip row's right-hand fade ends in the page colour. The page scrolled under
// the row must not show through the fade (it did with a mask, which also made the row's own background
// see-through there), the fade still dims a chip cut by the row's edge, and it goes once the row is at its end.
// Its left end fades the same way once the row is scrolled from its first chip: Bookmarks opens with
// the row drawn around its chip, and the chip before it was cut off flat at the left edge. At the row's
// start there is no left fade. Other chip rows (Search's sources, Albums' Quality and A–Z) are masked
// at whichever ends have more chips.
// Real app assets, isolated API fixtures; no live accounts or devices touched.
// NODE_PATH=/path/to/node_modules node tools/ui-phone-chip-fade.js [repo root] [shots dir]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = process.argv[3];
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, label) => { console.log(`${ok ? 'ok' : 'FAIL'} ${label}`); if (!ok) failed++; };
const frames = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

// The row's last 28 px (the fade), whole height, as RGBA pixels read from a screenshot (CSS px clip);
// left: its first 28 px.
const strip = async (page, left = false) => {
  const box = await page.evaluate((left) => { const r = document.querySelector('.main > .libnav').getBoundingClientRect(); return { x: left ? r.left : r.right - 28, y: r.top, width: 28, height: r.height }; }, left);
  const png = await page.screenshot({ clip: box, scale: 'css' });
  return page.evaluate(async (b64) => {
    const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    return { w: img.width, h: img.height, px: [...g.getImageData(0, 0, img.width, img.height).data] };
  }, png.toString('base64'));
};
const red = (s) => { let n = 0; for (let i = 0; i < s.px.length; i += 4) if (s.px[i] > 180 && s.px[i + 1] < 90 && s.px[i + 2] < 90) n++; return n; };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const label = `${width} ${android ? 'Android dark' : 'browser light'}`;
      const { context, page, state } = await fx.create(browser, width, { mobile: true, collections: [fx.summary], favs: [fx.SONG] });
      await context.addInitScript((android) => {
        if (android) window.pmDesktop = { platform: 'android', version: 'fixture' };
        localStorage.setItem('pm.theme', android ? 'dark' : 'light');
      }, android);
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('.main > .libnav [aria-current="page"]');
        await frames(page);
        const row = await page.evaluate(() => { const n = document.querySelector('.main > .libnav'); return { more: n.classList.contains('more-right'), sticky: getComputedStyle(n).position === 'sticky', bg: getComputedStyle(n).backgroundColor }; });
        check(row.more && row.sticky, `${label}: the Library chip row is sticky and has more chips to the right (${JSON.stringify(row)})`);

        // A cut chip under the fade: its far end is dimmed to the row's colour, not drawn at full strength.
        const cut = await page.evaluate(() => {
          const n = document.querySelector('.main > .libnav'), r = n.getBoundingClientRect();
          const c = [...n.children].find((e) => { const b = e.getBoundingClientRect(); return b.left < r.right - 6 && b.right > r.right; });
          return c ? c.dataset.libnav : null;
        });
        const bgRGB = row.bg.match(/\d+/g).slice(0, 3).map(Number);
        let s = await strip(page);
        // The last 2 px column: every pixel within a few levels of the row's background.
        let edgeOff = 0;
        for (let y = 0; y < s.h; y++) for (let x = s.w - 2; x < s.w; x++) { const i = (y * s.w + x) * 4; if (Math.max(...[0, 1, 2].map((k) => Math.abs(s.px[i + k] - bgRGB[k]))) > 12) edgeOff++; }
        check(cut != null, `${label}: a chip (${cut}) is cut by the row's right edge`);
        check(edgeOff === 0, `${label}: the cut chip fades out into the row's colour at the edge (${edgeOff} pixels off)`);

        // Something bright under the row: scroll the page so a red block sits behind the sticky row.
        await page.evaluate(() => {
          const main = document.querySelector('.main'), nav = main.querySelector(':scope > .libnav');
          const block = document.createElement('div'); block.id = 'fade-probe';
          block.style.cssText = 'height:1600px;background:rgb(230,20,20);';
          nav.after(block);
          main.scrollTop = 600;
        });
        await frames(page);
        const stuck = await page.evaluate(() => { const n = document.querySelector('.main > .libnav').getBoundingClientRect(), b = document.getElementById('fade-probe').getBoundingClientRect(); return b.top < n.top && b.bottom > n.bottom; });
        check(stuck, `${label}: the page has scrolled under the sticky row`);
        s = await strip(page);
        const through = red(s);
        check(through === 0, `${label}: nothing of the page shows through the row's fade (${through} red pixels)`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `fade-${width}-${android ? 'android' : 'browser'}.png`), clip: { x: 0, y: 0, width, height: 160 } });

        // Part way along the row (the overlay sticks to the edge, it is not left at the row's start).
        const mid = await page.evaluate(() => {
          const n = document.querySelector('.main > .libnav'), c = n.children[5];
          n.style.scrollSnapType = 'none'; // a set position, not the nearest snap point
          n.scrollLeft = c.offsetLeft - n.offsetLeft + c.offsetWidth / 2 - n.clientWidth;
          return n.scrollLeft;
        });
        await frames(page);
        s = await strip(page);
        const cutMid = await page.evaluate(() => { const n = document.querySelector('.main > .libnav'), r = n.getBoundingClientRect(); return [...n.children].some((e) => { const b = e.getBoundingClientRect(); return b.left < r.right - 6 && b.right > r.right; }) && n.classList.contains('more-right'); });
        let midOff = 0;
        for (let y = 0; y < s.h; y++) for (let x = s.w - 2; x < s.w; x++) { const i = (y * s.w + x) * 4; if (Math.max(...[0, 1, 2].map((k) => Math.abs(s.px[i + k] - bgRGB[k]))) > 12) midOff++; }
        check(mid > 0 && cutMid && midOff === 0 && red(s) === 0, `${label}: scrolled ${Math.round(mid)} px along, a cut chip still fades into the row's colour with nothing showing through (${midOff} off, ${red(s)} red)`);
        await page.evaluate(() => { document.querySelector('.main > .libnav').style.scrollSnapType = ''; });

        // At the row's end the fade goes, so the last chip is drawn whole.
        await page.evaluate(() => { const n = document.querySelector('.main > .libnav'); n.scrollLeft = n.scrollWidth; });
        await page.waitForFunction(() => !document.querySelector('.main > .libnav').classList.contains('more-right'));
        await frames(page);
        const end = await page.evaluate(() => {
          const n = document.querySelector('.main > .libnav'), last = n.lastElementChild;
          const r = n.getBoundingClientRect(), b = last.getBoundingClientRect();
          return { whole: b.right <= r.right + 1, at: n.scrollLeft + n.clientWidth >= n.scrollWidth - 1, x: b.right - 4, y: b.top + b.height / 2, border: getComputedStyle(last).borderRightColor };
        });
        check(end.whole && end.at, `${label}: scrolled to its end, the row shows its last chip whole`);
        const endStrip = await strip(page);
        // The last chip's right border, 2 px in from its edge, mid-height: drawn, not faded to the background.
        const ex = Math.round(end.x - (await page.evaluate(() => document.querySelector('.main > .libnav').getBoundingClientRect().right - 28)) + 2);
        const ey = Math.round(end.y - (await page.evaluate(() => document.querySelector('.main > .libnav').getBoundingClientRect().top)));
        const shown = (() => { let best = 0; for (let x = Math.max(0, ex - 3); x <= Math.min(endStrip.w - 1, ex + 3); x++) { const i = (ey * endStrip.w + x) * 4; best = Math.max(best, ...[0, 1, 2].map((k) => Math.abs(endStrip.px[i + k] - bgRGB[k]))); } return best; })();
        check(shown > 20, `${label}: no fade over the last chip's end (border ${shown} levels from the background)`);

        // The left end. At the row's start: no left fade, the first chip's left border drawn.
        await page.evaluate(() => { const n = document.querySelector('.main > .libnav'); n.style.scrollSnapType = 'none'; n.scrollLeft = 0; });
        await page.waitForFunction(() => !document.querySelector('.main > .libnav').classList.contains('more-left'));
        await frames(page);
        const first = await page.evaluate(() => { const n = document.querySelector('.main > .libnav'), r = n.getBoundingClientRect(), b = n.firstElementChild.getBoundingClientRect(); return { x: Math.round(b.left - r.left + 1), y: Math.round(b.top - r.top + b.height / 2), at: b.left >= r.left - 1 }; });
        s = await strip(page, true);
        const startShown = (() => { let best = 0; for (let x = Math.max(0, first.x - 2); x <= Math.min(s.w - 1, first.x + 2); x++) { const i = (first.y * s.w + x) * 4; best = Math.max(best, ...[0, 1, 2].map((k) => Math.abs(s.px[i + k] - bgRGB[k]))); } return best; })();
        check(first.at && startShown > 20, `${label}: at the row's start there is no left fade (first chip's border ${startShown} levels from the background)`);

        // Scrolled part way: a chip cut by the left edge fades into the row's colour there, with
        // nothing of the page (the red block still under the row) showing through.
        const leftCut = await page.evaluate(() => {
          const n = document.querySelector('.main > .libnav');
          const c = [...n.children].slice(1).reverse().find((el) => { const m = el.offsetLeft - n.offsetLeft + el.offsetWidth / 2; return m > 0 && m < n.scrollWidth - n.clientWidth; }) || n.children[1];
          n.scrollLeft = c.offsetLeft - n.offsetLeft + c.offsetWidth / 2;
          const r = n.getBoundingClientRect();
          return { sl: n.scrollLeft, cut: [...n.children].some((e) => { const b = e.getBoundingClientRect(); return b.left < r.left && b.right > r.left + 6; }) };
        });
        const leftOn = await page.waitForFunction(() => document.querySelector('.main > .libnav').classList.contains('more-left'), null, { timeout: 2000 }).then(() => true, () => false);
        await frames(page);
        s = await strip(page, true);
        let leftOff = 0;
        for (let y = 0; y < s.h; y++) for (let x = 0; x < 2; x++) { const i = (y * s.w + x) * 4; if (Math.max(...[0, 1, 2].map((k) => Math.abs(s.px[i + k] - bgRGB[k]))) > 12) leftOff++; }
        check(leftOn && leftCut.sl > 0 && leftCut.cut && leftOff === 0 && red(s) === 0, `${label}: scrolled ${Math.round(leftCut.sl)} px along, the chip cut by the left edge fades into the row's colour (more-left ${leftOn}, ${leftOff} off, ${red(s)} red)`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `fade-left-${width}-${android ? 'android' : 'browser'}.png`), clip: { x: 0, y: 0, width, height: 160 } });
        await page.evaluate(() => { document.querySelector('.main > .libnav').style.scrollSnapType = ''; });

        // Opened on Bookmarks, the row is drawn around its chip, so it starts with the left fade on.
        await page.evaluate(() => document.getElementById('fade-probe')?.remove());
        await fx.go(page, '/favourites');
        await page.waitForSelector('.main > .libnav [aria-current="page"]');
        await frames(page);
        const opened = await page.evaluate(() => { const n = document.querySelector('.main > .libnav'); return { sl: Math.round(n.scrollLeft), left: n.classList.contains('more-left'), fade: getComputedStyle(n, '::before').content !== 'none' && getComputedStyle(n, '::before').opacity === '1' }; });
        check(opened.sl > 0 && opened.left && opened.fade, `${label}: Bookmarks opens with its row scrolled to its chip and the left fade shown (${JSON.stringify(opened)})`);

        // Another chip row (masked, not sticky): its mask covers the ends that have more chips.
        const masks = await page.evaluate(async () => {
          const row = document.createElement('div'); row.className = 'scopechips'; row.style.cssText = 'display:flex;overflow-x:auto;gap:8px;';
          for (let i = 0; i < 12; i++) { const c = document.createElement('button'); c.className = 'chip'; c.textContent = `Source ${i}`; c.style.flex = 'none'; row.append(c); }
          document.querySelector('.main').append(row);
          const read = async (x) => { row.scrollLeft = x; row.dispatchEvent(new Event('scroll')); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); const m = getComputedStyle(row).maskImage || getComputedStyle(row).webkitMaskImage; return (m.match(/transparent|rgba\(0, 0, 0, 0\)/g) || []).length + ':' + row.className; };
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const out = { start: await read(0), mid: await read(200), end: await read(row.scrollWidth) };
          row.remove(); return out;
        });
        check(/^1:.*more-right/.test(masks.start) && !/more-left/.test(masks.start) && /^2:.*more-left.*more-right|^2:.*more-right.*more-left/.test(masks.mid) && /^1:.*more-left/.test(masks.end) && !/more-right/.test(masks.end), `${label}: a masked chip row fades its right end at the start, both ends part way, its left end at the end (${JSON.stringify(masks)})`);

        check(state.errors.length === 0, `${label}: no page errors ${state.errors.join(' | ')}`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
