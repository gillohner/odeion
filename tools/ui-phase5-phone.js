// Phase 5 phone mode: tags, collections, and collections from tags on the same screens
// at 360, 412, and 1280 px against phone-mode fixtures.
//   node tools/ui-phase5-phone.js [repo] [shotsDir] [beforeShotsDir]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
const BEFORE_SHOTS = process.argv[4] ? path.resolve(process.argv[4]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
if (BEFORE_SHOTS) fs.mkdirSync(BEFORE_SHOTS, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const KEY = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const PHONE_CAPS_FULL = [
  'search', 'items', 'sources', 'bookmarks', 'collections', 'tags',
  'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library',
  'home', 'service-downloads',
];
const PHONE_CAPS_BEFORE = [
  'search', 'items', 'sources', 'bookmarks',
  'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library',
  'home', 'service-downloads',
];

const COL = {
  id: '0035WKVKQDHSM',
  name: 'Phone Dubs',
  items: 1,
  covers: ['/v1/library/albums/7/cover'],
  visibility: 'private',
  synced: false,
  layout: 'list',
  tracks_only: true,
};
const COL_DETAIL = {
  summary: COL,
  playlist: { ...COL, items: [{ uri: fx.SONG }] },
  tracks: [fx.track],
  entries: [{ kind: 'track', uri: fx.SONG, track: fx.track }],
  local_tracks: [],
};

(async () => {
  const b = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const mobile = width < 600;
      const at = `${width}`;

      if (BEFORE_SHOTS) {
        const bCtx = await fx.create(b, width, {
          mobile,
          fixtures: {
            '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPS_BEFORE, offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
            '/me': { body: { role: 'owner', zones: [], pubky: KEY } },
            '/home/trending-songs': { body: { section: 'trending-songs', items: [], tags: [], note: 'Nothing trending.' } },
          },
        });
        try {
          await fx.go(bCtx.page, '/');
          await bCtx.page.locator('#h-trending-songs').waitFor();
          await bCtx.page.screenshot({ path: path.join(BEFORE_SHOTS, `${width}-phone-before.png`), fullPage: true });
        } finally { await bCtx.context.close(); }
      }

      let pub = false;
      const { context, page, state } = await fx.create(b, width, {
        mobile,
        collections: [COL],
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPS_FULL, offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/me': { body: { role: 'owner', zones: [], pubky: KEY } },
          '/playlists': { body: [COL] },
          [`/playlists/${COL.id}/play-from`]: { body: { order: { order: ['library'], services: [] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'This phone' }, sources: [] }] } },
          '/smart': { body: [{ id: 's1', name: '#dub', reach: 'me', tags: ['dub'], rules: [], matches: 'any', sort: 'random', limit: 100, covers: [] }] },
          '/smart/s1/tracks': { body: { playlist: { id: 's1', name: '#dub' }, matched: 1, items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'This phone' }, sites: ['This phone'], tags: ['dub'] }], tracks: [] } },
          '/smart/preview': { body: { matched: 1, items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', plays_from: { service: 'tidal', label: 'TIDAL' }, sites: ['TIDAL'], tags: ['dub'] }], tracks: [] } },
          '/tags': { body: { tags: [
            { uri: fx.SONG, label: 'dub', created_at: 10, synced: false, pending: false },
            { uri: 'https://tidal.com/track/123', label: 'dub', created_at: 11, synced: false, pending: false },
            { uri: fx.SONG, label: 'ambient', created_at: 12, synced: false, pending: false },
          ], pending: 0 } },
          '/tags/suggestions': { body: { mine: [{ label: 'dub', count: 2 }], following: [], genres: [] } },
          '/search/tags': { body: { mine: [{ label: 'dub', count: 2 }], others: ['ambient'] } },
          '/home/tag': { body: { section: 'tag', items: [{ uri: fx.SONG, page: fx.SONG, title: fx.track.title, artist: 'Sefa', kind: 'track', playable: 'tidal:track:1', also_on: [] }], tags: [['ambient', 2]], note: null } },
          '/shared/following': { body: [] },
        },
      });
      let mergeReq = null;
      await context.route('**/v1/tags/merge', (r) => {
        mergeReq = JSON.parse(r.request().postData());
        return r.fulfill({ json: { to: mergeReq.to, updated: 1, added: 0, removed: 1 } });
      });
      await context.route(`**/v1/playlists/${COL.id}`, (r) => r.fulfill({ json: { ...COL_DETAIL, summary: { ...COL, visibility: pub ? 'public' : 'private' } } }));
      await context.route(`**/v1/playlists/${COL.id}/visibility`, (r) => {
        pub = !!JSON.parse(r.request().postData()).public;
        return r.fulfill({ json: { ...COL_DETAIL, summary: { ...COL, visibility: pub ? 'public' : 'private' } } });
      });

      try {
        // 1. Collections screen shows in phone mode (with Smart collections & From tags)
        await fx.go(page, '/playlists');
        await page.locator('#pllist [data-pl]').waitFor();
        await page.locator('#plsmart [data-smart]').waitFor();
        check(await page.locator('#plnew').isVisible(), `${at}: Collections New button shows in phone mode`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-collections.png`), fullPage: true });
        await fx.cleanCopy(page);

        // 2. Smart collections editor + tag autocomplete work in phone mode
        await page.locator('#smartnew').click();
        await page.locator('#smname').waitFor();
        check(await page.locator('#smtagq').isVisible(), `${at}: Collections from tags editor opens in phone mode`);
        await page.locator('#smtagq').fill('amb');
        await page.locator('#smtaghits [data-smtagpick="ambient"]').waitFor();
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-smart-edit.png`), fullPage: true });
        await fx.cleanCopy(page);

        // 3. Collection detail page supports Share / Public on homeserver
        await fx.go(page, `/playlist/${COL.id}`);
        await page.locator('#plshare').waitFor();
        await page.locator('#plshare').click();
        await page.getByRole('button', { name: 'Share', exact: true }).click();
        await page.locator('#plshare[aria-pressed="true"]').waitFor();
        check(pub === true, `${at}: Collection can be published from phone mode`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-collection.png`), fullPage: true });
        await fx.cleanCopy(page);

        // 4. Tags management page (/tags) renders real counts & merge payload
        await fx.go(page, '/tags');
        await page.locator('#main h2', { hasText: 'Your tags' }).waitFor();
        const tagsText = await page.locator('#main').innerText();
        check(/#dub[\s\S]*2 items/.test(tagsText), `${at}: Your tags aggregates TagEntry count (2 items)`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-tags.png`), fullPage: true });
        await fx.cleanCopy(page);
        await page.locator('[data-ytpick="dub"]').check();
        await page.locator('[data-ytpick="ambient"]').check();
        await page.locator('#ytmerge').click();
        await page.getByRole('button', { name: 'Merge tags', exact: true }).click();
        await page.waitForFunction(() => !!document.querySelector('#toast'));
        check(!!mergeReq && Array.isArray(mergeReq.sources) && mergeReq.sources.length === 2, `${at}: Merge sends { sources, to }`);

        // 5. Tag discover page (/tag/dub) loads /home/tag
        await fx.go(page, '/tag/dub');
        await page.locator('#tagbody .list-row, #tagbody .tile').first().waitFor();
        check(await page.locator('#tagcotags [data-tag-add="ambient"]').isVisible(), `${at}: Tag page shows co-tags from /home/tag`);
        await fx.cleanCopy(page);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await b.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
