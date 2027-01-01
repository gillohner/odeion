// The Tag dialog's first-time note says tags are public, and says "Nothing is added until you tap one" only
// while there are suggestions to tap. With none (a new account, no genre, suggestions that couldn't be read, or
// a song that needs a match first), that sentence pointed at nothing.
//   node tools/ui-tag-notice-picks.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tag-notice-picks-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const owner = { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks'] } };
const pubky = { body: { user: 'pb' + 'o'.repeat(50) } };
const PUBLIC = 'Tags are public on Pubky so others can find your picks.';
const TAP = 'Nothing is added until you tap one.';
const note = (page) => page.evaluate(() => document.querySelector('.tagdialog .tag-d1')?.textContent.trim() ?? null);
// (every wait has an end: an answer that never comes reads as false, and the check says which)
const suggAnswer = (page) => page.waitForResponse((r) => new URL(r.url()).pathname === '/v1/tags/suggestions', { timeout: 15000 }).then(() => true, () => false);
const settle = (page) => page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 100)), 50); }));
const chips = (page) => page.$$eval('.tagdialog #tdsugg [data-tsugg]', (els) => els.length);

// sugg: the /v1/tags/suggestions answer, or a status to fail with
const CASES = [
  ['picks', { status: 200, body: { ranked: [{ label: 'calm' }, { label: 'road trip' }] } }, 2, true],
  ['none', { status: 200, body: { ranked: [] } }, 0, false],
  ['failed', { status: 503, body: { error: 'Pinakes did not answer' } }, 0, false],
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[360, true], [1280, false]]) {
      for (const [name, sugg, want, tap] of CASES) {
        const at = `${w}px ${name}`;
        const { context, page, state } = await fx.create(browser, w, { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { '/me': owner, '/pubky': pubky, ...fx.twoSongs } });
        if (mobile) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await page.route(/\/v1\/tags\/suggestions(\?|$)/, (r) => r.fulfill({ status: sugg.status, json: sugg.body }));
        await page.route(/\/v1\/tags(\?|$)/, (r) => r.fulfill({ json: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } }));
        try {
          // One song: a Songs row's ⋯ › Tag…
          await fx.go(page, '/tracks');
          await page.locator('#main [aria-label^="More for"]').first().click();
          const sugOne = suggAnswer(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: /^Tag…$/ }).click();
          await page.waitForSelector('.tagdialog #tdinput', { timeout: 10000 });
          const read = await page.waitForFunction(() => !document.querySelector('.tagdialog #tdbody .spin'), null, { timeout: 10000 }).then(() => true, () => false);
          const askedOne = await sugOne;
          await settle(page);
          const one = await note(page); const n1 = await chips(page);
          check(read && askedOne, `${at}: the dialog read the song's tags and its suggestions' answer came (${read}, ${askedOne})`);
          check(n1 === want, `${at}: ${want} suggestions on screen (${n1})`);
          check(one !== null && one.startsWith(PUBLIC), `${at}: the note still says tags are public (${one})`);
          check(one !== null && one.includes(TAP) === tap, `${at}: "${TAP}" ${tap ? 'is there beside the suggestions' : 'is left out with nothing to tap'} (${one})`);
          await page.screenshot({ path: path.join(SHOTS, `song-${w}-${name}.png`) });
          await page.click('#tdclose');
          await page.waitForFunction(() => !document.querySelector('.tagdialog'), null, { timeout: 10000 });

          // Several songs: a collection's ⋯ › Tag 2 songs…
          await fx.go(page, '/playlist/c1');
          await page.click('#plmore');
          const sugMany = suggAnswer(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: /^Tag 2 songs…$/ }).click();
          await page.waitForSelector('.tagdialog #tdinput', { timeout: 10000 });
          const askedMany = await sugMany;
          await settle(page);
          const many = await note(page); const n2 = await chips(page);
          check(askedMany && n2 === want, `${at}: Tag 2 songs' suggestions' answer came and ${want} are on screen (${askedMany}, ${n2})`);
          check(many !== null && many.startsWith(PUBLIC) && many.includes(TAP) === tap, `${at}: Tag 2 songs' note ${tap ? 'says' : 'leaves out'} "${TAP}" (${many})`);
          await page.screenshot({ path: path.join(SHOTS, `songs-${w}-${name}.png`) });
          check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
          await fx.cleanCopy(page).then(() => check(true, `${at}: clean copy, no overflow`), (e) => check(false, `${at}: ${e.message}`));
        } finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : 'All tag notice checks passed');
  process.exit(failed ? 1 : 0);
})();
