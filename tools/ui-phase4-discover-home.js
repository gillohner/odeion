// Phase 4 Discover and Home with people:
//   * Home puts following, new collections, tags to explore, and people with similar taste right after your own music
//   * Items and collections carry their attribution reason ("tagged #dub by Ana", "shared by Ana", "Tagged #dub too")
//   * Empty people rows give one honest line (D3), never fake rows or genres as people's tags
//   * Empty Search (Discover before typing) shows tags, collections, following, and similar people (for owners & listeners)
//   * Person page shows collections first, then tags they use, then recently tagged
// Verified at 360, 412, and 1280 px against fixtures.
//   node tools/ui-phase4-discover-home.js [repo] [shotsDir]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ANA = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const BEN = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
const SONG_URI = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const ALBUMS = [{ id: 1, title: 'Midnight Echoes', album_artist: 'Kiasmos', year: 2020, tracks: 8 }];

const FULL_HOME = {
  '/library/home': { body: { recently_played: ALBUMS, recently_added: ALBUMS, forgotten: [] } },
  '/library/stats': { body: { tracks: 10, albums: 2, artists: 2, files: 10 } },
  '/listenbrainz': { body: { connected: false } },
  '/me/first-steps': { body: { show: false, hidden: true, steps: [] } },
  '/library/folders/suggest': { body: [] },
  '/home/following': {
    body: {
      section: 'following',
      items: [{
        kind: 'track', uri: SONG_URI, title: 'King Tubby Meets Rockers Uptown', artist: 'Augustus Pablo',
        reason: 'tagged #dub by Ana', actor: { id: ANA, name: 'Ana', avatar: null, you: false, following: true, known: true },
      }],
      collections: [{
        user: ANA, id: 'p1', link: `pubky://${ANA}/pub/social/v1/posts/p1`,
        name: 'Late Night Dub', description: 'Heavy basslines', items: 14, covers: [], updated_at: 1700000000,
        reason: 'shared by Ana',
      }],
      tags: [], people: [],
    },
  },
  '/home/new-collections': {
    body: {
      section: 'new-collections',
      items: [], tags: [], people: [],
      collections: [{
        user: BEN, id: 'p2', link: `pubky://${BEN}/pub/social/v1/posts/p2`,
        name: 'Night Drives', description: 'Synth & dub', items: 9, covers: [], updated_at: 1700000100,
        reason: 'shared by Ben',
      }],
    },
  },
  '/home/tags': { body: { section: 'tags', items: [], collections: [], people: [], tags: [['dub', 14], ['ambient', 9], ['techno', 7]] } },
  '/home/similar-people': {
    body: {
      section: 'similar-people',
      items: [], tags: [], collections: [],
      people: [{
        id: BEN, name: 'Ben', avatar: null, you: false, following: false, known: true,
        tags: ['dub', 'ambient'], reason: 'Tagged #dub and #ambient too',
      }],
    },
  },
  '/home/trending-songs': { body: { section: 'trending-songs', items: [{ kind: 'track', uri: 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000001', title: 'Saturated', artist: 'Rival Consoles' }], tags: [] } },
  '/home/trending-albums': { body: { section: 'trending-albums', items: [], tags: [] } },
  '/home/trending-artists': { body: { section: 'trending-artists', items: [], tags: [] } },
  '/home/concerts': { body: { section: 'concerts', items: [], tags: [], note: 'No concerts near you in the next 30 days.' } },
  '/home/podcasts': { body: { section: 'podcasts', items: [], tags: [] } },
  '/home/yours': { body: { section: 'yours', items: [], tags: [] } },
  '/home/new': { body: { section: 'new', items: [], tags: [] } },
  [`/profiles/${ANA}`]: {
    body: {
      id: ANA, name: 'Ana', avatar: null, you: false, following: true, followed_by: false, known: true,
      followers: 12, following_count: 8, bio: 'Digging dub plates and late-night electronics.',
      profile_url: `https://pubky.app/profile/${ANA}`, links: [],
      tags: [['dub', 9], ['ambient', 4]],
      tagged: [{ kind: 'song', id: 'mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69', title: 'King Tubby Meets Rockers Uptown', subtitle: 'Augustus Pablo' }],
    },
  },
  [`/shared/${ANA}/playlists`]: { body: [{ id: 'p1', user: ANA, name: 'Late Night Dub', description: 'Heavy basslines', items: 14, updated_at: 1700000000, tracks_only: true }] },
  [`/profiles/${BEN}/follow`]: { body: { id: BEN, following: true } },
};
FULL_HOME['/discover/explore'] = {
  body: {
    tags: FULL_HOME['/home/tags'].body,
    collections: FULL_HOME['/home/new-collections'].body,
    following: FULL_HOME['/home/following'].body,
    people: FULL_HOME['/home/similar-people'].body,
  },
};

const THIN_HOME = {
  ...FULL_HOME,
  '/home/following': { body: { section: 'following', items: [], collections: [], people: [], tags: [], note: 'Follow people on Pubky or tag something so their picks and collections appear here.' } },
  '/home/new-collections': { body: { section: 'new-collections', items: [], collections: [], people: [], tags: [], note: 'No public collections on Pubky yet. Share a collection or follow people on Pubky.' } },
  '/home/tags': { body: { section: 'tags', items: [], collections: [], people: [], tags: [], note: 'Nobody on Pubky has tagged music yet. Tag something to start exploring.' } },
  '/home/similar-people': { body: { section: 'similar-people', items: [], collections: [], people: [], tags: [], note: 'Tag a few songs or follow people on Pubky so people with similar taste appear here.' } },
  '/discover/explore': {
    body: {
      following: { section: 'following', items: [], collections: [], people: [], tags: [], note: 'Follow people on Pubky or tag something so their picks and collections appear here.' },
      collections: { section: 'new-collections', items: [], collections: [], people: [], tags: [], note: 'No public collections on Pubky yet. Share a collection or follow people on Pubky.' },
      tags: { section: 'tags', items: [], collections: [], people: [], tags: [], note: 'Nobody on Pubky has tagged music yet. Tag something to start exploring.' },
      people: { section: 'similar-people', items: [], collections: [], people: [], tags: [], note: 'Tag a few songs or follow people on Pubky so people with similar taste appear here.' },
    },
  },
};

(async () => {
  const b = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const at = `${width}`;
      const { context, page, state } = await fx.create(b, width, { mobile: width < 600, fixtures: FULL_HOME });
      try {
        // 1. Home ordering & reasons
        await fx.go(page, '/');
        await page.locator('#h-similar-people .hperson-row').waitFor();
        await page.locator('#h-trending-songs .srow').waitFor();
        const order = await page.evaluate(() => [...document.querySelectorAll('#main > section[id^="h-"]')].map((s) => s.id));
        const idxAdded = order.indexOf('h-added');
        const idxFol = order.indexOf('h-following');
        const idxNewCol = order.indexOf('h-new-collections');
        const idxTags = order.indexOf('h-tags');
        const idxSim = order.indexOf('h-similar-people');
        const idxTrend = order.indexOf('h-trending-songs');
        check(idxAdded >= 0 && idxFol > idxAdded && idxNewCol > idxFol && idxTags > idxNewCol && idxSim > idxTags && idxTrend > idxSim,
          `${at}: Home places people rows right after your own music (${order.join(',')})`);
        check(await page.locator('#h-following').innerText().then((t) => /tagged #dub by Ana/.test(t) && /Late Night Dub/.test(t) && /shared by Ana/.test(t)),
          `${at}: Home following shows reason ("tagged #dub by Ana") and shared collection ("Late Night Dub")`);
        check(await page.locator('#h-new-collections').innerText().then((t) => /Night Drives/.test(t) && /shared by Ben/.test(t)),
          `${at}: Home new collections shows collection & owner reason`);
        check(await page.locator('#h-similar-people').innerText().then((t) => /Ben/.test(t) && /Tagged #dub and #ambient too/.test(t)),
          `${at}: Home similar people shows person & reason`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-home.png`), fullPage: true });
        await fx.cleanCopy(page);

        // Clicking Follow on similar-people toggles state cleanly
        await page.locator('#h-similar-people [data-hfollow]').click();
        await page.locator('#h-similar-people [data-hfollow][aria-pressed="true"]').waitFor();
        check(state.hits.some((h) => h.m === 'PUT' && h.v === `/profiles/${BEN}/follow`), `${at}: Follow on Home similar-people calls PUT /profiles/{id}/follow`);

        // 2. Discover (Search before typing)
        await fx.go(page, '/search');
        await page.locator('#ex-similar-people .hperson-row').waitFor();
        check(await page.locator('#sexplore').innerText().then((t) => /Tags to explore/.test(t) && /New collections/.test(t) && /From people you follow/.test(t) && /People with similar taste/.test(t)),
          `${at}: empty Search renders all four Discover sections`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-search-empty.png`), fullPage: true });
        await fx.cleanCopy(page);

        // 3. Person page: collections first, then tags, then recently tagged
        await fx.go(page, `/person/${ANA}`);
        await page.locator('#main .hero.person').waitFor();
        const headings = await page.locator('#main > section > .section-head h3').allInnerTexts();
        check(JSON.stringify(headings) === JSON.stringify(['Collections they share', 'Tags they use', 'Recently tagged']),
          `${at}: Person page puts Collections first, then Tags, then Recently tagged (${JSON.stringify(headings)})`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-person.png`), fullPage: true });
        await fx.cleanCopy(page);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }

      // 4. D3 thin data + listener on empty Search
      const { context: c2, page: p2, state: s2 } = await fx.create(b, width, { mobile: width < 600, role: 'listener', fixtures: THIN_HOME });
      try {
        await fx.go(p2, '/search');
        await p2.locator('#ex-following').getByText(/Follow people on Pubky or tag something/).waitFor();
        check(await p2.locator('#sexplore').innerText().then((t) => /Nobody on Pubky has tagged music yet/.test(t) && !/Krautrock/.test(t)),
          `${at} listener D3: empty Discover shows plain lines and never file genres`);
        await fx.cleanCopy(p2);
        check(s2.errors.length === 0, `${at} listener: no page errors (${s2.errors.join('; ')})`);
      } finally { await c2.close(); }
    }
  } finally { await b.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
