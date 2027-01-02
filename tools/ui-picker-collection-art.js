// Add to collection: every collection in the picker was the same playlist icon, while Home, Collections
// and the collection's own page show its art (its covers, or its initials on its colour). Now each
// picker row shows that art at 44 px, the same as Collections draws it, so the one you mean is found
// by sight. New collection keeps its plus.
//   * a collection with one cover: that cover; with four or more: the 2×2 mosaic; with none: its
//     initials on the same colour as its tile on Collections;
//   * New collection: the plus icon, no art, its name in line with the collections' names;
//   * the art is 44×44 px, beside the name (a long name still wraps whole), the row at least 44 px tall
//     on a phone, nothing scrolls sideways;
//   * a pick still adds to the collection picked (one POST to its items).
// at 1280 and 768 px, and 412 px in the phone shell (Android app stub). Real candidate assets on the
// fixture origin (ui-fixture.js); the covers are served there.
//   node tools/ui-picker-collection-art.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'picker-collection-art-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// a 2×2 px PNG, served for every cover below
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGM44OAARAwQCgAlDgUBrqS64gAAAABJRU5ErkJggg==', 'base64');
const cover = (n) => `/v1/library/albums/${n}/cover`;
const LONG = 'Songs for the long drive home through the mountains in winter';
const COLS = [
  { ...fx.summary, id: 'c1', name: 'Music and notes', items: 3, covers: [cover(31)], updated_at: 9 },
  { ...fx.summary, id: 'c2', name: 'Late night', items: 0, covers: [], updated_at: 8 },
  { ...fx.summary, id: 'c3', name: 'Four albums', items: 4, covers: [cover(41), cover(42), cover(43), cover(44)], updated_at: 7 },
  { ...fx.summary, id: 'c4', name: LONG, items: 1, covers: [], updated_at: 6 },
];

async function openPicker(page, phone) {
  await fx.go(page, '/tracks');
  await page.waitForSelector('#main .track');
  const more = page.locator('#main .track [data-act="more"]').first();
  if (phone) await more.tap(); else { await page.locator('#main .track').first().hover(); await more.click({ force: true }); }
  const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).first();
  await item.waitFor();
  if (phone) await item.tap(); else await item.click();
  await page.waitForSelector('dialog[open] #pplist [data-ppi]');
  // (the covers are in once each <img> has loaded or gone)
  await page.waitForFunction(() => [...document.querySelectorAll('dialog[open] #pplist img')].every((i) => i.complete), null, { timeout: 10000 });
}
const pickerRows = (page) => page.evaluate(() => [...document.querySelectorAll('dialog[open] #pplist .list-row')].map((r) => {
  const art = r.querySelector(':scope > .art'); const n = r.querySelector('.name'); const nb = n.getBoundingClientRect(); const rb = r.getBoundingClientRect();
  const ab = art ? art.getBoundingClientRect() : null;
  return {
    name: n.textContent.trim(), isNew: r.hasAttribute('data-ppnew'), svg: !!r.querySelector(':scope > svg'), nameLeft: Math.round(nb.left - rb.left),
    art: art ? { cls: art.className, w: Math.round(ab.width), h: Math.round(ab.height), imgs: [...art.querySelectorAll('img')].filter((i) => i.naturalWidth > 0).map((i) => new URL(i.src).pathname), initials: (art.querySelector(':scope > span') || {}).textContent || '', bg: art.style.background, beside: ab.right <= nb.left + 0.5 } : null,
    whole: n.scrollWidth <= n.clientWidth + 1 && nb.right <= rb.right + 0.5, h: Math.round(rb.height),
  };
}));
// the Collections page's tile art for each collection, by name: what the picker's art must match
const tileArt = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#main .tile')].map((t) => {
  const art = t.querySelector('.art'); const name = (t.querySelector('.t') || {}).textContent || '';
  return [name.trim(), art ? { initials: (art.querySelector(':scope > span:not([class])') || {}).textContent || '', bg: art.style.background, mosaic: art.classList.contains('mosaic') } : null];
})));

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 412]) {
      const phone = width < 600; const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, touch: phone, collections: COLS, tracks: [fx.track, fx.track2] });
      if (phone) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      await context.route(/\/v1\/library\/albums\/\d+\/cover/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
      try {
        // what Collections draws for each
        await fx.go(page, '/collections');
        await page.waitForFunction((n) => document.querySelectorAll('#main .tile .art').length >= n, COLS.length, { timeout: 10000 });
        const tiles = await tileArt(page);

        await openPicker(page, phone);
        const rows = await pickerRows(page);
        await page.screenshot({ path: path.join(SHOTS, `picker-art-${width}.png`) });
        const by = (name) => rows.find((r) => r.name === name);

        const nw = rows.find((r) => r.isNew);
        check(nw && nw.svg && !nw.art, `${at} New collection keeps its plus icon and has no art (${JSON.stringify(nw && { svg: nw.svg, art: !!nw.art })})`);
        const cols = rows.filter((r) => !r.isNew);
        check(cols.length === COLS.length && cols.every((r) => r.art && !r.svg), `${at} every collection row has art, none the generic icon (${cols.map((r) => `${r.name.slice(0, 12)}:${r.art ? 'art' : r.svg ? 'icon' : '-'}`).join(', ')})`);
        check(cols.every((r) => r.art && /\bpl-thumb\b/.test(r.art.cls) && r.art.w === 44 && r.art.h === 44 && r.art.beside), `${at} each art is 44×44 px, left of the name (${cols.map((r) => r.art && `${r.art.w}×${r.art.h}${r.art.beside ? '' : ' over'}`).join(', ')})`);

        check(cols.length && nw && cols.every((r) => r.nameLeft === nw.nameLeft), `${at} New collection's name lines up with the collections' names (${nw && nw.nameLeft} vs ${cols.map((r) => r.nameLeft).join(', ')})`);
        const one = by('Music and notes');
        check(one && one.art && one.art.imgs.length === 1 && one.art.imgs[0] === cover(31), `${at} a collection with one cover shows that cover (${JSON.stringify(one && one.art && one.art.imgs)})`);
        const four = by('Four albums');
        check(four && four.art && /\bmosaic\b/.test(four.art.cls) && four.art.imgs.length === 4 && tiles['Four albums'] && tiles['Four albums'].mosaic, `${at} a collection with four covers shows the 2×2 mosaic, as its tile does (${JSON.stringify(four && four.art && { cls: four.art.cls, imgs: four.art.imgs.length })})`);
        const none = by('Late night');
        const tl = tiles['Late night'];
        check(none && none.art && none.art.imgs.length === 0 && none.art.initials === 'LN' && tl && tl.initials === 'LN' && none.art.bg && none.art.bg === tl.bg, `${at} a collection without covers shows its initials on the colour of its Collections tile ("${none && none.art && none.art.initials}" ${none && none.art && none.art.bg} vs tile ${tl && tl.bg})`);

        const long = by(LONG);
        check(long && long.whole, `${at} a long name still shows whole beside the art`);
        if (phone) check(rows.every((r) => r.h >= 44), `${at} every row at least 44 px tall (${rows.map((r) => r.h).join(', ')})`);
        const side = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return [d.scrollWidth - d.clientWidth, document.querySelector('#pplist').scrollWidth - document.querySelector('#pplist').clientWidth, document.documentElement.scrollWidth - innerWidth]; });
        check(side.every((x) => x <= 0), `${at} nothing scrolls sideways (dialog, list, page: ${side.join(', ')})`);

        // a pick still adds to the one picked
        const n0 = state.hits.length;
        const target = page.locator('dialog[open] #pplist [data-ppi]', { hasText: 'Late night' });
        if (phone) await target.tap(); else await target.click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 });
        const deadline = Date.now() + 10000;
        while (!state.hits.slice(n0).some((h) => h.m === 'POST') && Date.now() < deadline) await page.waitForTimeout(50);
        const posts = state.hits.slice(n0).filter((h) => h.m === 'POST');
        check(posts.length === 1 && posts[0].v === '/playlists/c2/items', `${at} picking Late night adds to it once (${posts.map((h) => `${h.m} ${h.v}`).join('; ') || 'no POST'})`);
        check(!state.errors.length, `${at} no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
