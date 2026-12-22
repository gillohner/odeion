// The Genres page's filter. Songs, Albums and Artists have a filter in their head once the list is
// longer than a dozen; Genres had none, so a library with hundreds of genres in its files' tags meant
// scrolling the cards for one. Now past 12 genres the head has "Filter genres" (on a phone,
// "Filter"): typing shows only the cards whose name has the text (any case, spaces around it
// ignored), the head's count says how many show, a line says when none does, Escape empties it,
// and a card found that way opens its genre; your own Pubky tags above stay as they are. With 12
// genres or fewer there is no filter.
// At 1280, 1024, 768, 412, 360 and 320 px.
//   node tools/ui-genres-filter.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'genres-filter-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const NAMES = ['Ambient', 'Blues', 'Classical', 'Country', 'Disco', 'Electronic', 'Folk', 'Hip Hop', 'Jazz', 'Metal', 'Pop', 'Progressive Rock', 'Punk Rock', 'Reggae', 'Rock', 'Soul'];
const list = (n) => ({ body: NAMES.slice(0, n).map((name, i) => ({ id: i + 1, name, albums: 2, tracks: 10 })) });
// (two of your own Pubky tags: the filter is for the genres from your files, the chips stay)
const TAGS = { body: { tags: [{ label: 'rock', uri: 'pubky://fixture/pub/pubky.app/tags/1' }, { label: 'late night', uri: 'pubky://fixture/pub/pubky.app/tags/2' }] } };
const chips = (page) => page.$$eval('#mytags [data-mytag]', (els) => els.filter((e) => e.offsetParent).length);
const shown = (page) => page.$$eval('.main [data-genre]', (els) => els.filter((e) => e.offsetParent).map((e) => e.querySelector('h3').textContent));
const head = (page) => page.evaluate(() => { const c = document.querySelector('.page-head .count'); return { count: c && c.textContent, filtered: c && (c.dataset.filtered || '') }; });
const noneLine = (page) => page.evaluate(() => document.querySelector('.main .filter-none')?.textContent || '');

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360, 320]) {
      const phone = width < 600;
      // 12 genres: no filter, as on Albums and Artists
      {
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': list(12) }, ...(phone ? { mobile: true } : {}) });
        try {
          await fx.go(page, '/genres');
          await page.waitForSelector('.main [data-genre]', { timeout: 8000 });
          check(await page.locator('#filter').count() === 0, `${width}: with 12 genres there is no filter`);
          check(!state.errors.length, `${width} 12: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': list(13), '/tags': TAGS }, ...(phone ? { mobile: true } : {}) });
      try {
        await fx.go(page, '/genres');
        await page.waitForSelector('.main [data-genre]', { timeout: 8000 });
        const f = page.locator('.page-head #filter');
        check(await f.count() === 1, `${width}: with 13 genres the head has a filter`);
        if (!await f.count()) continue;
        const named = await page.getByRole('searchbox', { name: 'Filter genres', exact: true }).count();
        const ph = await f.getAttribute('placeholder');
        check(named === 1 && ph === (phone ? 'Filter' : 'Filter genres'), `${width}: it is named "Filter genres" (${named}), placeholder "${ph}"`);
        check((await shown(page)).length === 13, `${width}: all 13 cards show before typing`);
        check(await chips(page) === 2, `${width}: your two Pubky tags show`);
        // Typed with the keyboard, in another case and with spaces around it
        await f.click(); await page.keyboard.type('  ROCK ');
        let s = await shown(page); let h = await head(page);
        check(JSON.stringify(s) === JSON.stringify(['Progressive Rock', 'Punk Rock']), `${width}: "  ROCK " shows the two rock genres (${s.join(', ')})`);
        check(h.filtered === '2 shown' && h.count === '13', `${width}: the head says 2 shown of 13 (${h.count}, "${h.filtered}")`);
        if (phone && width >= 360) {
          const row = await page.evaluate(() => { const h2 = document.querySelector('#main .page-head h2').getBoundingClientRect(); const fb = document.querySelector('#filter').getBoundingClientRect(); return { beside: fb.top < h2.bottom, w: Math.round(fb.width) }; });
          check(row.beside, `${width}: while filtering, #filter stays beside the heading (${row.w} px)`);
        }
        check(await chips(page) === 2, `${width}: the filter leaves your Pubky tags as they are (${await chips(page)})`);
        const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(o <= 0, `${width}: nothing wider than the screen while filtering (${o})`);
        await page.screenshot({ path: path.join(SHOTS, `rock-${width}.png`) });
        // Nothing matches: no card, and a line says so
        await f.fill('zydeco');
        await page.waitForTimeout(400);
        s = await shown(page); h = await head(page); const line = await noneLine(page);
        check(s.length === 0 && h.filtered === '0 shown' && line === 'No genre matches “zydeco”.', `${width}: "zydeco" shows no card and says so (${s.length}, "${h.filtered}", "${line}")`);
        await page.screenshot({ path: path.join(SHOTS, `none-${width}.png`) });
        // Escape empties it: every card back, no count, no line
        await f.focus(); await page.keyboard.press('Escape');
        s = await shown(page); h = await head(page);
        check(s.length === 13 && h.filtered === '' && await noneLine(page) === '' && await f.inputValue() === '', `${width}: Escape empties the filter and every card shows (${s.length}, "${h.filtered}")`);
        // A card found by the filter keeps card width (does not stretch across the page) and opens its genre
        await f.fill('jazz');
        s = await shown(page);
        check(JSON.stringify(s) === '["Jazz"]', `${width}: "jazz" shows Jazz (${s.join(', ')})`);
        if (width >= 1024) {
          const fit = await page.evaluate(() => { const g = document.querySelector('.cards').getBoundingClientRect(); const c = document.querySelector('.cards [data-genre]:not([hidden])').getBoundingClientRect(); return { gridW: Math.round(g.width), cardW: Math.round(c.width) }; });
          check(fit.cardW < fit.gridW * 0.5, `${width}: a single matched genre keeps card width (${fit.cardW} of ${fit.gridW} px)`);
        }
        await page.locator('.main [data-genre]:visible').first().click();
        await page.waitForURL((u) => u.pathname === '/genre/9', { timeout: 5000 }).catch(() => {});
        check(new URL(page.url()).pathname === '/genre/9', `${width}: the card found opens its genre (${new URL(page.url()).pathname})`);
        check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAILED` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
