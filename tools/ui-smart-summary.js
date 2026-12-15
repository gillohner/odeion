// A Smart collection says what picks its songs, after its song count: "2 songs · year 1990–1999".
// One with no rules and no seeds (only tags from people, set by an app) has nothing to say there:
// its page says "2 songs" with no " · " left hanging, and its row on Collections has no empty
// second line; with only a length it says "2 songs · 30 min". Real candidate assets on the fixture
// origin (tools/ui-fixture.js).
//   node tools/ui-smart-summary.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'smart-summary-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const BARE = { id: 's1', name: 'Chill from friends', rules: [], matches: 'all', reach: 'following', tags: ['chill'] };
const TIMED = { id: 's3', name: 'Half an hour', rules: [], matches: 'all', reach: 'following', tags: ['chill'], minutes: 30 };
const RULED = { id: 's2', name: 'Nineties', rules: [{ field: 'year', op: 'between', value: 1990, to: 1999 }], matches: 'all' };
const result = (p) => ({ body: { playlist: p, tracks: [fx.track, fx.track2], matched: 2 } });
const FIXTURES = { '/smart': { body: [BARE, TIMED, RULED] }, '/smart/s1/tracks': result(BARE), '/smart/s3/tracks': result(TIMED), '/smart/s2/tracks': result(RULED), '/library/tracks/2': { body: fx.track2 } };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, phone] of [[1280, false], [1024, false], [768, false], [360, true]]) {
      const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, tracks: [fx.track, fx.track2], fixtures: FIXTURES });
      // ---- The pages ---------------------------------------------------------------------------
      for (const [p, want] of [[BARE, /^2 songs$/], [TIMED, /^2 songs · 30 min$/], [RULED, /^2 songs · year 1990–1999$/]]) {
        await fx.go(page, `/smart/${p.id}`);
        await page.waitForSelector('#smplay', { timeout: 8000 }).catch(() => {});
        const sub = await page.evaluate(() => { const n = document.querySelector('#main .hero .sub'); return n ? n.textContent.trim() : null; });
        check(sub !== null && want.test(sub), `${at} ${p.name}: the page says “${sub}”`);
        await page.screenshot({ path: path.join(SHOTS, `smart-${p.id}-${width}.png`) });
      }
      // ---- Their rows on Collections -------------------------------------------------------------
      await fx.go(page, '/playlists');
      await page.waitForSelector('[data-smart="s2"]', { timeout: 8000 }).catch(() => {});
      const rows = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-smart]')].map((r) => { const s = r.querySelector('.sub'); return [r.dataset.smart, s ? s.textContent.trim() : null]; })));
      check(rows.s1 === null, `${at} Collections: ${BARE.name} has no empty second line (${JSON.stringify(rows.s1)})`);
      check(rows.s3 === '30 min', `${at} Collections: ${TIMED.name} says only its length (${JSON.stringify(rows.s3)})`);
      check(rows.s2 === 'year 1990–1999', `${at} Collections: Nineties says its rule (${JSON.stringify(rows.s2)})`);
      await page.locator('[data-smart="s1"]').scrollIntoViewIfNeeded().catch(() => {});
      await page.screenshot({ path: path.join(SHOTS, `collections-${width}.png`) });
      check(!state.errors.length, `${at} no page error (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
