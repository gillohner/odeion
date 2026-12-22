// The Collections page's filter. Songs, Albums, Artists and Genres have a filter in their head
// once the list is longer than a dozen; Collections had none, so a library with dozens of
// collections meant scrolling the list for one. Now past 12 collections the head has "Filter
// collections" (on a phone, "Filter"): typing shows only the collections whose name or description
// has the text (any case, spaces around it ignored), the head's count says how many show, a line
// says when none does, Escape empties it, and a row found that way opens its collection; smart
// collections below stay as they are. With 12 collections or fewer there is no filter.
// At 1280, 1024, 768, 412 and 360 px.
//   node tools/ui-collections-filter.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'collections-filter-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const ITEMS = [
  { id: 'c1', name: 'Ambient Mornings', description: 'Soft synths and piano', items: 8 },
  { id: 'c2', name: 'Deep Techno', description: 'Late night warehouse', items: 14 },
  { id: 'c3', name: 'Jazz Classics', description: '', items: 22 },
  { id: 'c4', name: 'Morning Run', description: 'Upbeat ambient electronics', items: 19 },
  { id: 'c5', name: 'Sunday Folk', description: 'Acoustic picks', items: 11 },
  { id: 'c6', name: 'Dub Essentials', description: '', items: 16 },
  { id: 'c7', name: 'Classical Piano', description: 'Nocturnes', items: 9 },
  { id: 'c8', name: 'Road Trip', description: 'Long drive favourites', items: 31 },
  { id: 'c9', name: 'Vinyl Rips', description: '', items: 7 },
  { id: 'c10', name: 'Hip Hop 90s', description: 'Golden era beats', items: 25 },
  { id: 'c11', name: 'Bossa Nova', description: 'Rio afternoons', items: 12 },
  { id: 'c12', name: 'Synthwave', description: 'Neon drive', items: 15 },
  { id: 'c13', name: 'Indie Picks', description: 'New releases', items: 6 },
];
const pls = (n) => ITEMS.slice(0, n).map((p) => ({ ...p, covers: [], visibility: 'private', synced: false, layout: 'list' }));
const shown = (page) => page.$$eval('#pllist [data-pl]', (els) => els.filter((e) => e.offsetParent).map((e) => e.querySelector('.name').textContent));
const head = (page) => page.evaluate(() => { const c = document.querySelector('.page-head .count'); return { count: c && c.textContent, filtered: c && (c.dataset.filtered || '') }; });
const smart = (page) => page.$$eval('.main [data-smart]', (els) => els.filter((e) => e.offsetParent).length);
const noneLine = (page) => page.evaluate(() => document.querySelector('.main .filter-none')?.textContent || '');

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360]) {
      const phone = width < 600;
      // 12 collections: no filter
      {
        const list = pls(12);
        const { page, context, state } = await fx.create(browser, width, { collections: list, fixtures: { '/playlists': { body: list } }, ...(phone ? { mobile: true } : {}) });
        try {
          await fx.go(page, '/playlists');
          await page.waitForSelector('.main [data-pl]', { timeout: 8000 });
          check(await page.locator('#filter').count() === 0, `${width}: with 12 collections there is no filter`);
          check(!state.errors.length, `${width} 12: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      // 13 collections: filter present and functional
      const list = pls(13);
      const { page, context, state } = await fx.create(browser, width, { collections: list, fixtures: { '/playlists/c3': { body: fx.detail }, '/playlists/c3/play-from': { body: { order: { order: ['library'], services: [] }, own_order: false, items: [] } }, '/smart': { body: [{ id: 's1', name: 'Loud songs', rules: [] }] } }, ...(phone ? { mobile: true } : {}) });
      await page.route('**/v1/playlists', (r) => {
        if (r.request().method() === 'POST') {
          const b = JSON.parse(r.request().postData() || '{}');
          const made = { id: 'c14', name: b.name || 'New', description: '', items: 0, covers: [], visibility: 'private', synced: false, layout: 'list' };
          list.push(made);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: made, playlist: { ...made, items: [] }, tracks: [], entries: [], local_tracks: [] }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
      });
      try {
        await fx.go(page, '/playlists');
        await page.waitForSelector('.main [data-pl]', { timeout: 8000 });
        const f = page.locator('.page-head #filter');
        check(await f.count() === 1, `${width}: with 13 collections the head has a filter`);
        if (!await f.count()) continue;
        const named = await page.getByRole('searchbox', { name: 'Filter collections', exact: true }).count();
        const ph = await f.getAttribute('placeholder');
        check(named === 1 && ph === (phone ? 'Filter' : 'Filter collections'), `${width}: it is named "Filter collections" (${named}), placeholder "${ph}"`);
        check((await shown(page)).length === 13, `${width}: all 13 collections show before typing`);
        // Match across name and description, case-insensitive and trimmed
        await f.click(); await page.keyboard.type('  AMBIENT ');
        let s = await shown(page); let h = await head(page);
        check(JSON.stringify(s) === JSON.stringify(['Ambient Mornings', 'Morning Run']), `${width}: "  AMBIENT " shows the two ambient collections (${s.join(', ')})`);
        check(h.filtered === '2 shown' && h.count === '13', `${width}: the head says 2 shown of 13 (${h.count}, "${h.filtered}")`);
        check(await smart(page) === 1, `${width}: the smart collection below stays, and is not counted (${await smart(page)})`);
        // In-place redraw (creating a collection while filtering) keeps filter text and applies it to the updated list
        await page.fill('#plname', 'Ambient Rain');
        await page.click('#plcreate');
        await page.waitForFunction(() => document.querySelectorAll('#pllist [data-pl]').length === 14);
        check((await f.inputValue()).trim() === 'AMBIENT' && JSON.stringify(await shown(page)) === JSON.stringify(['Ambient Mornings', 'Morning Run', 'Ambient Rain']), `${width}: in-place redraw keeps filter and includes matching new collection`);
        check((await head(page)).filtered === '3 shown', `${width}: filtered count updates to 3 shown after redraw`);
        await fx.cleanCopy(page).then(() => check(true, `${width}: clean copy and no overflow while filtering`), (e) => check(false, `${width}: ${e.message}`));
        await page.screenshot({ path: path.join(SHOTS, `ambient-${width}.png`) });
        // Nothing matches: list hidden, line says so
        await f.fill('zydeco');
        await page.waitForTimeout(400);
        s = await shown(page); h = await head(page); const line = await noneLine(page);
        const listHidden = await page.evaluate(() => document.getElementById('pllist')?.hidden === true);
        check(s.length === 0 && listHidden && h.filtered === '0 shown' && line === 'No collection matches “zydeco”.', `${width}: "zydeco" hides list and says so (${s.length}, hidden=${listHidden}, "${h.filtered}", "${line}")`);
        check(await smart(page) === 1, `${width}: …the smart collection below still stays (${await smart(page)})`);
        await page.screenshot({ path: path.join(SHOTS, `none-${width}.png`) });
        // Escape empties it: every collection back, no count, no line
        await f.focus(); await page.keyboard.press('Escape');
        s = await shown(page); h = await head(page);
        check(s.length === 14 && h.filtered === '' && await noneLine(page) === '' && await f.inputValue() === '', `${width}: Escape empties the filter and every collection shows (${s.length}, "${h.filtered}")`);
        // A row found by the filter opens its collection
        await f.fill('jazz');
        s = await shown(page);
        check(JSON.stringify(s) === '["Jazz Classics"]', `${width}: "jazz" shows Jazz Classics (${s.join(', ')})`);
        await page.locator('#pllist [data-pl]:visible').first().click();
        await page.waitForURL((u) => u.pathname === '/playlist/c3', { timeout: 5000 }).catch(() => {});
        check(new URL(page.url()).pathname === '/playlist/c3', `${width}: the row found opens its collection (${new URL(page.url()).pathname})`);
        check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAILED` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
