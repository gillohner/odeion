// Who made a shared collection is named by their Pubky name, not their key, wherever the page says "by …":
//   1. a followed collection's tile on Collections ("2 songs · by Alice", and its accessible name too),
//   2. a shared collection's page (the author link above its title) and the list of someone's collections
//      ("Shared by Alice"),
//   3. a song page's "In collections" rows,
//   4. Discover ("New collections"), Home ("See all"), and Tag pages' collection tiles without a reason.
// The names come in one GET /v1/profiles?ids= for the whole page; a person Nexus and their homeserver don't
// know (known: false), or a profile read that fails, keeps the short key, and the page works the same.
// Real candidate assets, isolated responses: node tools/ui-collection-author-names.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-author-names-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const PK2 = 'pb' + 'o'.repeat(50);
const short = (k) => `${k.slice(0, 6)}…${k.slice(-10)}`;
const SH1 = '0035WKVKQDHSP';
const SH2 = '0035WKVKQDHSQ';
const SH3 = '0035WKVKQDHSR';
const link = (k, id) => `pubky://${k}/pub/social/v1/posts/${id}`;
const card = (id, name, known) => ({ id, name, avatar: null, you: false, following: false, known, follow_known: true });

const base = {
  '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks'] } },
  '/playlists': { body: [fx.summary] },
  '/shared/following': { body: [
    { user: PK1, id: SH1, link: link(PK1, SH1), name: 'Dawn Drone', items: 2, covers: [] },
    { user: PK2, id: SH2, link: link(PK2, SH2), name: 'Night Bus', items: 3, covers: [] },
  ] },
  '/bookmarks': { body: { uris: [], posts: [link(PK1, SH1), link(PK2, SH2)], tracks: [], albums: [], artists: [], other: [] } },
  [`/shared/${PK1}/playlists`]: { body: [{ id: SH1, name: 'Dawn Drone', items: 2, visibility: 'public', synced: true, link: link(PK1, SH1) }] },
  [`/shared/${PK1}/playlists/${SH1}`]: { body: {
    summary: { id: SH1, name: 'Dawn Drone', items: 1, tracks_only: true, visibility: 'public', synced: true, link: link(PK1, SH1) },
    entries: [{ kind: 'track', uri: fx.SONG }],
    play_from: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
  } },
  '/item/song/lib-1/extras': { body: { related: [], concerts: [], similar: [], collections: { count: 3, items: [
    { id: SH1, author: PK1, name: 'Dawn Drone', mine: false },
    { id: SH2, author: PK2, name: 'Night Bus', mine: false },
    { id: SH3, author: PK1, mine: false }, // its author's homeserver didn't answer: no name of its own
  ] } } },
  '/discover/explore/new-collections': { body: { items: [], tags: [], collections: [
    { user: PK1, id: SH1, name: 'Dawn Drone', items: 2, covers: [] },
    { user: PK2, id: SH2, name: 'Night Bus', items: 3, covers: [] },
  ] } },
  '/home/tag': { body: { items: [], tags: [['ambient', 4]], collections: [
    { user: PK1, id: SH1, name: 'Dawn Drone', items: 4, covers: [] },
    { user: PK2, id: SH2, name: 'Night Bus', items: 1, covers: [] },
  ] } },
};
// Alice is known; PK2 is a key nobody knows (the node answers its short key as the name, known: false)
const named = { '/profiles': { body: [card(PK1, 'Alice', true), card(PK2, short(PK2), false)] } };

const waitText = async (page, sel, text, ms = 10000) => page.waitForFunction(([s, t]) => { const e = document.querySelector(s); return !!e && e.textContent.includes(t); }, [sel, text], { timeout: ms }).then(() => true, () => false);
const profileReads = (state) => state.hits.filter((h) => h.v === '/profiles' && h.m === 'GET');

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 360]) {
      const at = `${width}px`;
      const mobile = width < 600;
      {
        const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { ...base, ...named }, tracks: [fx.track] });
        // 1. Collections: followed tiles
        await fx.go(page, '/collections');
        const tileOk = await waitText(page, '[data-followed="0"] .a', 'by Alice');
        check(tileOk, `${at}: a followed collection's tile says who made it by name ("${await page.locator('[data-followed="0"] .a').textContent().catch(() => '')}")`);
        const label0 = await page.locator('[data-followed="0"]').getAttribute('aria-label');
        check(/by Alice/.test(label0 || '') && !(label0 || '').includes(short(PK1)), `${at}: the tile's accessible name says the name, not the key (${label0})`);
        const t2 = await page.locator('[data-followed="1"] .a').textContent();
        check(t2.includes(`by ${short(PK2)}`), `${at}: a person nobody knows keeps the short key (${t2})`);
        const reads = profileReads(state);
        check(reads.length === 1 && reads[0].q.includes(PK1) && reads[0].q.includes(PK2), `${at}: one profile read for every tile (${reads.map((r) => r.q).join(' | ')})`);
        if (width === 1280) await page.screenshot({ path: path.join(SHOTS, `collections-${width}.png`) });

        // 2. The shared collection's page: the author link
        await fx.go(page, `/shared/${PK1}/${SH1}`);
        const heroOk = await waitText(page, '#shauthor', 'Alice');
        check(heroOk, `${at}: the shared collection's page names its author ("${await page.locator('#shauthor').textContent().catch(() => '')}")`);
        check(await page.locator('#shauthor').getAttribute('href') === `/person/${PK1}`, `${at}: the name still opens their page`);
        // A person's name reads as a name: plain type, as written, whole; not a key's monospace code box
        const look = await page.evaluate(() => { const a = document.querySelector('#shauthor'); const n = a.querySelector('[data-pkey]') || a; const cs = getComputedStyle(n); return { code: !!a.querySelector('code'), mono: /mono/i.test(cs.fontFamily), bg: cs.backgroundColor, tt: cs.textTransform, cut: n.scrollWidth > n.clientWidth + 1, line: cs.textDecorationLine }; });
        check(!look.code && !look.mono && /rgba\(0, 0, 0, 0\)|transparent/.test(look.bg), `${at}: the author's name is in plain type, not a code box (${JSON.stringify(look)})`);
        check(look.tt === 'none' && !look.cut, `${at}: the author's name is shown as written and whole, not in capitals (${JSON.stringify(look)})`);
        if (mobile) check(/underline/.test(look.line), `${at}: on a phone the name is underlined as a link (${look.line})`);
        await page.screenshot({ path: path.join(SHOTS, `shared-${width}.png`) });
        await page.click('#shauthor');
        check(await page.waitForURL(`**/person/${PK1}`, { timeout: 10000 }).then(() => true, () => false), `${at}: clicking the name opens their page`);

        // ... and the list of their collections
        await fx.go(page, `/shared/${PK1}`);
        check(await waitText(page, '.page-head h2', 'Shared by Alice'), `${at}: the list of someone's collections is "Shared by <name>" ("${await page.locator('.page-head h2').textContent().catch(() => '')}")`);
        const tabOk = await page.waitForFunction(() => document.title.startsWith('Shared by Alice'), null, { timeout: 10000 }).then(() => true, () => false);
        check(tabOk, `${at}: the browser tab says the name too ("${await page.title()}")`);
        await page.click(`[data-shpl="${SH1}"]`);
        await page.waitForSelector('#shauthor', { timeout: 15000 });
        const backTxt = (await page.locator('[data-back]').first().textContent()).trim();
        check(backTxt.includes('Shared by Alice'), `${at}: a collection opened from that list goes back to "Shared by <name>" ("${backTxt}")`);

        // 3. A song page's In collections
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#icollections', { timeout: 15000 });
        check(await waitText(page, '[data-icoll="0"] .sub', 'by Alice'), `${at}: "In collections" names who made each one ("${await page.locator('[data-icoll="0"] .sub').textContent().catch(() => '')}")`);
        const sub2 = await page.locator('[data-icoll="1"] .sub').textContent();
        check(sub2.includes(short(PK2)), `${at}: "In collections" keeps the key of a person nobody knows (${sub2})`);
        const name3 = (await page.locator('[data-icoll="2"] .name').textContent()).trim();
        check(name3 === 'Collection by Alice', `${at}: a collection with no name of its own is named by its author's name ("${name3}")`);

        // 4. Discover and Tag page collection tiles without a reason
        await fx.go(page, '/discover');
        const discOk = await waitText(page, '#ex-new-collections [data-hcol="0"] .a', '2 songs · Alice');
        check(discOk, `${at}: Discover new-collections tile names its author ("${await page.locator('#ex-new-collections [data-hcol="0"] .a').textContent().catch(() => '')}")`);
        const discLabel0 = await page.locator('#ex-new-collections [data-hcol="0"]').getAttribute('aria-label');
        check(/2 songs · Alice/.test(discLabel0 || '') && !(discLabel0 || '').includes(short(PK1)), `${at}: Discover tile accessible name says the name, not the key (${discLabel0})`);
        const disc2 = await page.locator('#ex-new-collections [data-hcol="1"] .a').textContent();
        check(disc2.includes(short(PK2)), `${at}: Discover keeps the key of a person nobody knows (${disc2})`);
        await page.screenshot({ path: path.join(SHOTS, `discover-${width}.png`) });

        await fx.go(page, '/tag/ambient');
        const tagOk = await waitText(page, '#tagbody [data-hcol="0"] .a', '4 songs · Alice');
        check(tagOk, `${at}: Tag page collection tile names its author ("${await page.locator('#tagbody [data-hcol="0"] .a').textContent().catch(() => '')}")`);
        const tagLabel0 = await page.locator('#tagbody [data-hcol="0"]').getAttribute('aria-label');
        check(/4 songs · Alice/.test(tagLabel0 || '') && !(tagLabel0 || '').includes(short(PK1)), `${at}: Tag page tile accessible name says the name, not the key (${tagLabel0})`);
        const tag2 = await page.locator('#tagbody [data-hcol="1"] .a').textContent();
        check(tag2.includes(short(PK2)), `${at}: Tag page keeps the key of a person nobody knows (${tag2})`);
        await page.screenshot({ path: path.join(SHOTS, `tag-${width}.png`) });

        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        await fx.cleanCopy(page);
        await context.close();
      }
      {
        // The profile read fails: the keys stay and nothing else changes
        const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { ...base, '/profiles': { status: 502, body: { error: 'Nexus is down' } } }, tracks: [fx.track] });
        await fx.go(page, '/collections');
        await page.waitForSelector('[data-followed="0"]', { timeout: 15000 });
        await page.waitForTimeout(500);
        const t = await page.locator('[data-followed="0"] .a').textContent();
        check(t.includes(`by ${short(PK1)}`), `${at}: without profiles the tile keeps the key (${t})`);
        await fx.go(page, `/shared/${PK1}/${SH1}`);
        await page.waitForSelector('#shauthor', { timeout: 15000 });
        await page.waitForTimeout(500);
        const h = await page.locator('#shauthor').textContent();
        check(h.includes(short(PK1)), `${at}: without profiles the author link keeps the key (${h})`);
        check(await page.locator('#shauthor code').count() === 0, `${at}: the key in its place is in the same plain type`);
        await fx.go(page, '/discover');
        await page.waitForSelector('#ex-new-collections [data-hcol="0"]', { timeout: 15000 });
        await page.waitForTimeout(400);
        const dt = await page.locator('#ex-new-collections [data-hcol="0"] .a').textContent();
        check(dt.includes(short(PK1)), `${at}: without profiles Discover keeps the key (${dt})`);
        await fx.go(page, '/tag/ambient');
        await page.waitForSelector('#tagbody [data-hcol="0"]', { timeout: 15000 });
        await page.waitForTimeout(400);
        const tt = await page.locator('#tagbody [data-hcol="0"] .a').textContent();
        check(tt.includes(short(PK1)), `${at}: without profiles Tag page keeps the key (${tt})`);
        check(!state.errors.length, `${at}: no page errors when profiles fail (${state.errors.join(' | ')})`);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
