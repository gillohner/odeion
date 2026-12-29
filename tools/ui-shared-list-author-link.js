// "Shared by <name>" (/shared/<key>, the list of someone's shared collections, opened from an old link or
// Collections › New › Open shared link… with a person's key): the name in the heading opens that person's
// page, as the shared collection's author link (#shauthor) does. It reads as a link (underlined), opens with a
// click or Enter, Back returns to the list, and on a phone it takes a press on at least 44 x 44 px, also for a
// two-letter name and on every line of a long name that wraps. A person nobody knows keeps their short key,
// and that links too.
// Real candidate assets, isolated responses: node tools/ui-shared-list-author-link.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'shared-list-author-link-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const PK2 = 'pb' + 'o'.repeat(50);
const short = (k) => `${k.slice(0, 6)}…${k.slice(-10)}`;
const PK3 = 'pc' + 'q'.repeat(50);
const PK4 = 'pd' + 'r'.repeat(50);
const LONG = 'Alexandria Montgomery-Featherstonehaugh of the Northern Shore';
const SH1 = '0035WKVKQDHSP';
const link = (k, id) => `pubky://${k}/pub/social/v1/posts/${id}`;
const card = (id, name, known) => ({ id, name, avatar: null, you: false, following: false, known, follow_known: true });
const person = (id, name, known) => ({ ...card(id, name, known), followers: 3, following_count: 5, bio: '', profile_url: `https://pubky.app/profile/${id}`, links: [], tags: [], tagged: [] });

const fixtures = {
  '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks'] } },
  '/playlists': { body: [fx.summary] },
  '/profiles': { body: [card(PK1, 'Alice', true), card(PK2, short(PK2), false), card(PK3, 'Al', true), card(PK4, LONG, true)] },
  [`/profiles/${PK1}`]: { body: person(PK1, 'Alice', true) },
  [`/profiles/${PK2}`]: { body: person(PK2, short(PK2), false) },
  [`/shared/${PK1}/playlists`]: { body: [{ id: SH1, name: 'Dawn Drone', items: 2, tracks_only: true, visibility: 'public', synced: true, link: link(PK1, SH1) }] },
  [`/shared/${PK2}/playlists`]: { body: [] },
  [`/shared/${PK3}/playlists`]: { body: [] },
  [`/shared/${PK4}/playlists`]: { body: [] },
};
const until = (page, fn, arg, ms = 12000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);
// Where a press lands on the name: 44 px around its middle both ways, at least as big as its own box
const hitBox = (page) => page.evaluate(() => {
  const a = document.querySelector('#shlistauthor'); const r = a.getBoundingClientRect(); const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
  const on = (x, y) => !!document.elementFromPoint(x, y)?.closest('#shlistauthor');
  const pts = { up: on(cx, cy - 21), down: on(cx, cy + 21), left: on(cx - 21, cy), right: on(cx + 21, cy) };
  return { ...pts, ok: Object.values(pts).every(Boolean), w: Math.round(r.width), h: Math.round(r.height) };
});
const headText = (page) => page.locator('.page-head h2').textContent().catch(() => '');

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 412, 360]) {
      const at = `${width}px`;
      const mobile = width < 600;
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures, tracks: [fx.track] });

      // The heading's name is a link to their page
      await fx.go(page, `/shared/${PK1}`);
      check(await until(page, () => /Alice/.test(document.querySelector('#shlistauthor')?.textContent || '')), `${at}: "Shared by <name>" has the name as a link ("${await headText(page)}")`);
      check(await page.locator('#shlistauthor').getAttribute('href') === `/person/${PK1}`, `${at}: the name points at /person/<key>`);
      check(await page.locator('.page-head h2 #shlistauthor [data-pkey]').count() === 1, `${at}: the link holds the name filled in from the profile read`);
      const deco = await page.locator('#shlistauthor').evaluate((a) => getComputedStyle(a).textDecorationLine);
      check(/underline/.test(deco), `${at}: the name reads as a link (text-decoration ${deco})`);
      const ov = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(ov <= 0, `${at}: no sideways scroll (${ov})`);
      if (mobile) check((await hitBox(page)).ok, `${at}: the name takes a press on 44 x 44 px (${JSON.stringify(await hitBox(page))})`);
      await page.screenshot({ path: path.join(SHOTS, `shared-list-${width}.png`) });

      // A click opens their page; Back returns to the list
      await page.evaluate(() => { window.__samePage = 1; });
      await page.click('#shlistauthor');
      check(await page.waitForURL(`**/person/${PK1}`, { timeout: 12000 }).then(() => true, () => false), `${at}: clicking the name opens their page`);
      check(await page.evaluate(() => window.__samePage === 1), `${at}: ... inside the app, without loading the page again`);
      check(await until(page, () => /Alice/.test(document.querySelector('#main h1')?.textContent || '')), `${at}: their page shows their name`);
      await page.goBack();
      check(await until(page, (u) => location.pathname === `/shared/${u}` && !!document.querySelector('#shlistauthor'), PK1), `${at}: Back returns to "Shared by <name>"`);

      // Enter on the focused name opens their page too
      await page.locator('#shlistauthor').focus();
      await page.keyboard.press('Enter');
      check(await page.waitForURL(`**/person/${PK1}`, { timeout: 12000 }).then(() => true, () => false), `${at}: Enter on the name opens their page`);

      // A person nobody knows: the short key, still a link
      await fx.go(page, `/shared/${PK2}`);
      check(await until(page, (k) => (document.querySelector('#shlistauthor')?.textContent || '').includes(k), short(PK2)), `${at}: a person nobody knows keeps the short key ("${await headText(page)}")`);
      check(await page.locator('#shlistauthor').getAttribute('href') === `/person/${PK2}`, `${at}: their short key opens their page too`);

      if (mobile) {
        // A two-letter name: still 44 px wide
        await fx.go(page, `/shared/${PK3}`);
        await until(page, () => (document.querySelector('#shlistauthor')?.textContent || '').trim() === 'Al');
        const shortHit = await hitBox(page);
        check(shortHit.ok, `${at}: a two-letter name takes a press on 44 x 44 px (${JSON.stringify(shortHit)})`);
        // A long name wraps: every line of it takes a press, and nothing sticks out sideways
        await fx.go(page, `/shared/${PK4}`);
        await until(page, (n) => (document.querySelector('#shlistauthor')?.textContent || '').includes(n), LONG);
        const lines = await page.evaluate(() => {
          const a = document.querySelector('#shlistauthor'); const range = document.createRange(); range.selectNodeContents(a);
          const rects = [...range.getClientRects()].filter((r) => r.width > 4);
          return { n: new Set(rects.map((r) => Math.round(r.top / 4))).size, all: rects.every((r) => [0.1, 0.5, 0.9].every((f) => !!document.elementFromPoint(r.left + r.width * f, r.top + r.height / 2)?.closest('#shlistauthor'))), ov: document.documentElement.scrollWidth - innerWidth };
        });
        check(lines.n >= 2 && lines.all && lines.ov <= 0, `${at}: a long name wraps (${lines.n} lines), takes a press on every line (${lines.all}), no sideways scroll (${lines.ov})`);
        await page.screenshot({ path: path.join(SHOTS, `shared-list-long-${width}.png`) });
      }

      check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      await fx.cleanCopy(page);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
