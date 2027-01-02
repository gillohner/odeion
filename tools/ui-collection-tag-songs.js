// A collection page has two ways to tag: the hero's "+" button (.ptag-add) tags the collection itself (it
// asks to share it first), and the ⋯ menu tags the songs in it. The ⋯ item and its dialog name the
// songs ("Tag 2 songs…", "Tag 2 songs in Music and notes"), so the page avoids ambiguous "Tag…" labels.
//   node tools/ui-collection-tag-songs.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-tag-songs-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const owner = { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks'] } };
const pubky = { body: { user: 'pb' + 'o'.repeat(50) } };
const menuItems = (page) => page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
const openMenu = async (page) => {
  await page.click('#plmore');
  await page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 10000 });
  return menuItems(page);
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[1280, false], [768, false], [412, true]]) {
      const at = `${w}px`;
      const { context, page, state } = await fx.create(browser, w, { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { '/me': owner, '/pubky': pubky, ...fx.twoSongs } });
      const puts = [];
      await page.route(/\/v1\/tags(\?|$)/, (r) => {
        if (r.request().method() !== 'PUT') return r.fulfill({ json: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } });
        const b = r.request().postDataJSON(); puts.push(b);
        return r.fulfill({ json: { ...b, tagged: true } });
      });
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#pltag', { timeout: 15000 });
      const heroBtn = await page.$eval('#pltag', (el) => ({
        visible: el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden',
        ptagAdd: el.classList.contains('ptag-add'),
        svg: !!el.querySelector('svg'),
        text: (el.textContent || '').trim(),
        aria: el.getAttribute('aria-label'),
      }));
      check(
        heroBtn.visible && heroBtn.ptagAdd && heroBtn.svg && heroBtn.text === '' && heroBtn.aria === 'Add a tag',
        `${at}: hero #pltag is the icon-only + button for the collection itself (${JSON.stringify(heroBtn)})`,
      );

      // The ⋯ names the songs, not "Tag…" a second time
      const items = await openMenu(page);
      check(items.includes('Tag 2 songs…'), `${at}: the collection's ⋯ says "Tag 2 songs…" (${JSON.stringify(items)})`);
      check(!items.includes('Tag…'), `${at}: the collection's ⋯ has no second "Tag…" beside the hero's (${JSON.stringify(items)})`);
      await page.screenshot({ path: path.join(SHOTS, `menu-${w}.png`) });

      // Its dialog names the songs and the collection they are in, and tags each song, never the collection
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: /^Tag 2 songs…$/ }).click();
      await page.waitForSelector('.tagdialog #tdinput', { timeout: 10000 });
      const words = await page.evaluate(() => ({ h2: document.querySelector('.tagdialog h2')?.textContent.trim(), btn: document.querySelector('.tagdialog #tdadd')?.textContent.trim() }));
      check(words.h2 === 'Tag 2 songs in Music and notes' && words.btn === 'Tag songs', `${at}: the dialog says what it tags (${JSON.stringify(words)})`);
      await page.screenshot({ path: path.join(SHOTS, `dialog-${w}.png`) });
      await page.fill('#tdinput', 'calm'); await page.click('#tdadd');
      const closed = await page.waitForFunction(() => !document.querySelector('.tagdialog'), null, { timeout: 10000 }).then(() => true, () => false);
      const ids = puts.map((p) => p.track_id).sort();
      check(closed && puts.length === 2 && ids[0] === 1 && ids[1] === 2 && puts.every((p) => p.label === 'calm' && !p.uri), `${at}: both songs get the tag, the collection and its link don't (${closed}, ${JSON.stringify(puts)})`);

      // One song in it: one song, said so
      const one = { ...fx.summary, id: 'c3', name: 'Just one', items: 1 };
      await page.route('**/v1/playlists/c3', (r) => r.fulfill({ json: { summary: one, playlist: { ...one, items: [{ uri: fx.SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] } }));
      await page.route('**/v1/playlists/c3/play-from', (r) => r.fulfill({ json: { ...fx.pf2, items: [fx.pf2.items[0]] } }));
      await fx.go(page, '/playlist/c3');
      await page.waitForSelector('#plmore', { timeout: 15000 });
      const oneItems = await openMenu(page);
      check(oneItems.includes('Tag 1 song…') && !oneItems.includes('Tag…'), `${at}: a collection of one song says "Tag 1 song…" (${JSON.stringify(oneItems)})`);
      await page.keyboard.press('Escape');

      check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      await fx.cleanCopy(page).then(() => check(true, `${at}: clean copy, no overflow`), (e) => check(false, `${at}: ${e.message}`));
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : 'All collection tag-songs checks passed');
  process.exit(failed ? 1 : 0);
})();
