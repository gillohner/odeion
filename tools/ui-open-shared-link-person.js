// Collections › New › Open shared link… with a person's key or profile link opens that person's page, as the
// same text in Search does (their page lists the collections they share, too). A link to one shared collection
// still opens that collection. Back returns to Collections, and the page is not loaded again.
// Real candidate assets, isolated responses: node tools/ui-open-shared-link-person.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'open-shared-link-person-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const SH = '0035WKVKQDHSP';
const link = (k, id) => `pubky://${k}/pub/social/v1/posts/${id}`;
const person = { id: PK, name: 'Alice', avatar: null, you: false, following: false, known: true, follow_known: true, followers: 3, following_count: 5, bio: '', profile_url: `https://pubky.app/profile/${PK}`, links: [], tags: [], tagged: [] };
const shared = { summary: { id: SH, name: 'Dawn Drone', items: 1, covers: [], link: link(PK, SH) }, playlist: { id: SH, name: 'Dawn Drone', items: [{ uri: fx.SONG }] }, entries: [{ kind: 'track', uri: fx.SONG }], tracks: [fx.track], play_from: { order: { order: ['library'], services: [] }, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] } };
const fixtures = {
  '/playlists': { body: [fx.summary] },
  [`/profiles/${PK}`]: { body: person },
  [`/shared/${PK}/playlists`]: { body: [{ id: SH, name: 'Dawn Drone', items: 1, tracks_only: true, visibility: 'public', synced: true, link: link(PK, SH) }] },
  [`/shared/${PK}/playlists/${SH}`]: { body: shared },
};
const until = (page, fn, arg, ms = 12000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 412]) {
      const at = `${width}px`;
      const mobile = width < 600;
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures, tracks: [fx.track] });
      await page.route(/\/v1\/shared\/resolve(\?|$)/, (r) => {
        const q = new URL(r.request().url()).searchParams.get('link') || '';
        const body = /\/posts\/|\/post\//.test(q) ? { user: PK, id: SH } : { user: PK };
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      const open = async (text) => {
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        await page.evaluate(() => { window.__samePage = 1; });
        await page.click('#plnew');
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
        await page.locator('dialog.dialog[open] input').fill(text);
        await page.locator('dialog.dialog[open] button.primary').click();
      };
      try {
        for (const [what, text] of [['a pubky.app profile link', `https://pubky.app/profile/${PK}`], ['a bare key', PK], ['a pk: key', `pk:${PK}`]]) {
          await open(text);
          check(await until(page, (k) => location.pathname === `/person/${k}`, PK), `${at}: ${what} opens the person's page (${await page.evaluate(() => location.pathname)})`);
          check(await until(page, () => /Alice/.test(document.querySelector('#main h1')?.textContent || '')), `${at}: ${what}: the page shows their name`);
          check(await until(page, (id) => !!document.querySelector(`[data-pshared="${id}"]`), SH), `${at}: ${what}: the page lists the collection they share`);
          check(await page.evaluate(() => window.__samePage === 1), `${at}: ${what}: inside the app, without loading the page again`);
        }
        const ov = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(ov <= 0, `${at}: no sideways scroll on the person's page (${ov})`);
        await page.screenshot({ path: path.join(SHOTS, `person-${width}.png`) });
        await page.goBack();
        check(await until(page, () => location.pathname === '/playlists' && !!document.querySelector('#plnew')), `${at}: Back returns to Collections`);

        // A link to one shared collection (pubky:// or pubky.app/post) opens that collection
        for (const [what, colText] of [['a pubky:// collection link', link(PK, SH)], ['a pubky.app/post collection link', `https://pubky.app/post/${PK}/${SH}`]]) {
          await open(colText);
          check(await until(page, ([k, id]) => location.pathname === `/shared/${k}/${id}`, [PK, SH]), `${at}: ${what} opens the shared collection (${await page.evaluate(() => location.pathname)})`);
          check(await until(page, () => !!document.querySelector('#shplay')), `${at}: ${what}: the shared collection's page is drawn`);
        }

        // An old /shared/<key> address still opens "Shared by <name>"
        await fx.go(page, `/shared/${PK}`);
        check(await until(page, (id) => !!document.querySelector(`[data-shpl="${id}"]`), SH), `${at}: /shared/<key> still lists what they share`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
