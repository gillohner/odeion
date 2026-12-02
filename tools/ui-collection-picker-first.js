// A song's ⋯ › Add to collection… with no collection yet: the picker's field said "Find a
// collection" over an empty list, and New collection didn't say what it would be called (the
// song's title, when nothing is typed). Now, with none yet, the field is "Name the new collection"
// and the row says the name it makes; with a collection to pick, the field is "Find a collection"
// and New collection still says the name it makes (before, a plain New collection there made one
// named after the song without saying so).
//   * no collection: the field's placeholder and name are "Name the new collection", the row says
//     New collection: “<song title>”, and a tap on it makes one with that name;
//   * typing a name: the row says that name, and New collection makes it with that name;
//   * one collection: "Find a collection", New collection: “<song title>”, the collection listed,
//     and a tap on New collection makes one with that name;
//   * the selection bar's Add to collection… (no one title to take): a plain New collection;
// at 360 and 412 px (phone shell, in the Android app) and 1280 px. Real candidate assets on the
// fixture origin (ui-fixture.js).
//   node tools/ui-collection-picker-first.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-picker-first-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

async function openPicker(page, phone) {
  await fx.go(page, '/tracks');
  await page.waitForSelector('#main .track');
  const more = page.locator('#main .track [data-act="more"]').first();
  if (phone) await more.tap(); else await more.click();
  const item = page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first();
  await item.waitFor();
  if (phone) await item.tap(); else await item.click();
  await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
  return page.evaluate(() => {
    const d = document.querySelector('dialog[open]'); const q = d.querySelector('#ppq');
    return { placeholder: q.placeholder, label: q.getAttribute('aria-label'), row: d.querySelector('[data-ppnew]').textContent.trim(), listed: d.querySelectorAll('[data-ppi]').length };
  });
}
const posts = (state, n0) => state.hits.slice(n0).filter((h) => h.m === 'POST' && h.v === '/playlists').map((h) => { try { return JSON.parse(h.body).name; } catch { return null; } });

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      // (the album page has two songs: a list of one has no Select)
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures: { '/item/album/lib-7': { body: fx.itemPage('album', 'lib-7', [fx.track, { ...fx.track, id: 2, title: 'Journey Home', mbid: null, canonical_uri: null }]) } } });
      if (phone) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      const tap = (sel) => (phone ? page.locator(sel).tap() : page.locator(sel).click());
      try {
        // 1. no collection yet: the field names the new one; the row says the name it gets
        state.collections = [];
        let p = await openPicker(page, phone);
        check(p.placeholder === 'Name the new collection' && p.label === 'Name the new collection', `${at} no collection yet: the field is "Name the new collection" (placeholder "${p.placeholder}", name "${p.label}")`);
        check(p.row === `New collection: “${fx.track.title}”` && p.listed === 0, `${at} no collection yet: the row says the name it makes ("${p.row}", ${p.listed} listed)`);
        await page.screenshot({ path: path.join(SHOTS, `picker-none-${width}.png`) });
        let n0 = state.hits.length;
        await tap('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForTimeout(400);
        check(JSON.stringify(posts(state, n0)) === JSON.stringify([fx.track.title]), `${at} no collection yet: New collection makes one named after the song (${JSON.stringify(posts(state, n0))})`);

        // 2. no collection yet, a name typed: the row and the new collection take it
        state.collections = [];
        await openPicker(page, phone);
        await page.locator('dialog[open] #ppq').fill('Road trip');
        const typed = await page.evaluate(() => document.querySelector('dialog[open] [data-ppnew]').textContent.trim());
        check(typed === 'New collection: “Road trip”', `${at} a name typed: the row says it ("${typed}")`);
        const still = await page.evaluate(() => document.querySelector('dialog[open] #ppq').getAttribute('aria-label'));
        check(still === 'Name the new collection', `${at} a name typed: the field is still "Name the new collection" ("${still}")`);
        n0 = state.hits.length;
        await tap('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForTimeout(400);
        check(JSON.stringify(posts(state, n0)) === '["Road trip"]', `${at} a name typed: New collection makes "Road trip" (${JSON.stringify(posts(state, n0))})`);

        // 3. a collection to pick: the field finds one, New collection still says the name it makes
        state.collections = [fx.summary];
        p = await openPicker(page, phone);
        check(p.placeholder === 'Find a collection' && p.label === 'Find a collection', `${at} one collection: the field is "Find a collection" ("${p.placeholder}", "${p.label}")`);
        check(p.row === `New collection: “${fx.track.title}”` && p.listed === 1, `${at} one collection: New collection says the name it makes, the collection listed ("${p.row}", ${p.listed} listed)`);
        await page.screenshot({ path: path.join(SHOTS, `picker-one-${width}.png`) });
        n0 = state.hits.length;
        await tap('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForTimeout(400);
        check(JSON.stringify(posts(state, n0)) === JSON.stringify([fx.track.title]), `${at} one collection: New collection makes the one it said (${JSON.stringify(posts(state, n0))})`);

        // 4. the selection bar (songs picked on an album page): its default is the generic name, the
        // row stays a plain New collection (not New collection: “New collection”)
        state.collections = [fx.summary];
        await fx.go(page, '/album/lib-7'); await page.waitForSelector('#isongs [data-selstart]');
        await tap('#isongs [data-selstart]');
        await page.locator('#isongs .selbox input').first().check();
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
        const bar = await page.evaluate(() => document.querySelector('dialog[open] [data-ppnew]').textContent.trim());
        check(bar === 'New collection', `${at} selection bar: a plain New collection ("${bar}")`);
        await page.keyboard.press('Escape');
        await fx.cleanCopy(page);
        check(!state.errors.length, `${at} no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `${at}: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
