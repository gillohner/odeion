// Phase 5 phone mode: tags, collections, smart collections, Person/Follow, Shared collections
// at 360, 412, and 1280 px against real-shape phone fixtures.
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
const BEN = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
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

const PHONE_ROUTES = [
  /^\/info$/, /^\/me$/, /^\/zones$/, /^\/play-order$/, /^\/sources$/, /^\/search$/,
  /^\/pubky\/sync$/,
  /^\/favourites$/, /^\/bookmarks$/,
  /^\/playlists$/, /^\/collections$/,
  /^\/playlists\/from-queue$/, /^\/collections\/from-queue$/,
  /^\/playlists\/[^/]+$/, /^\/collections\/[^/]+$/,
  /^\/playlists\/[^/]+\/visibility$/, /^\/collections\/[^/]+\/visibility$/,
  /^\/playlists\/[^/]+\/items$/, /^\/collections\/[^/]+\/items$/,
  /^\/playlists\/[^/]+\/items\/\d+$/, /^\/collections\/[^/]+\/items\/\d+$/,
  /^\/playlists\/[^/]+\/play-from$/, /^\/collections\/[^/]+\/play-from$/,
  /^\/playlists\/[^/]+\/suggestions(?:\/dismiss)?$/, /^\/collections\/[^/]+\/suggestions(?:\/dismiss)?$/,
  /^\/shared\/following$/, /^\/shared\/resolve$/,
  /^\/shared\/[^/]+\/(?:playlists|collections)(?:\/[^/]+(?:\/duplicate|\/play-from)?)?$/,
  /^\/profiles$/, /^\/profiles\/[^/]+(?:\/follow)?$/,
  /^\/smart$/, /^\/smart\/preview$/, /^\/smart\/[^/]+(?:\/tracks)?$/,
  /^\/smart\/[^/]+\/suggestions(?:\/dismiss)?$/, /^\/smart\/[^/]+\/pin$/,
  /^\/tags$/, /^\/tags\/(?:tracks|bulk|rename|merge|suggestions)$/, /^\/search\/tags$/,
  /^\/discover\/uri$/, /^\/discover\/tag\/[^/]+$/, /^\/discover\/co-tags$/, /^\/discover\/explore\/[^/]+$/,
  /^\/me\/prefs$/, /^\/library\/home$/, /^\/library\/history$/, /^\/offline$/, /^\/phone\/storage$/,
  /^\/library\/uploads(?:\/[^/]+)?$/,
  /^\/library\/tracks\/\d+(?:\/file)?$/, /^\/library\/albums\/\d+\/cover$/,
  /^\/item\/[^/]+\/[^/]+(?:\/extras)?$/,
  /^\/sources\/[^/]+\/items\/[^/]+$/,
  /^\/sources\/[^/]+\/library\/[^/]+$/,
  /^\/sources\/[^/]+\/discover$/,
  /^\/home\/[^/]+$/,
  /^\/sources\/[^/]+\/downloads$/, /^\/sources\/downloads(?:\/[^/]+)?$/,
];
const isPhoneRoute = (v) => PHONE_ROUTES.some((re) => re.test(v));

const TIDAL_TRACK = 'https://tidal.com/track/123';
const COL = {
  id: '0035WKVKQDHSM',
  name: 'Phone Dubs',
  items: 2,
  covers: ['/v1/library/albums/7/cover'],
  visibility: 'private',
  synced: true,
  layout: 'list',
  tracks_only: true,
};
const COL_DETAIL = {
  summary: COL,
  playlist: { ...COL, items: [{ uri: fx.SONG }, { uri: TIDAL_TRACK }] },
  tracks: [fx.track, { title: 'Midnight Echo', artist: 'Rhythm & Sound', image: null, duration_ms: 210000 }],
  entries: [
    { index: 0, uri: fx.SONG, kind: 'track', track: fx.track },
    { index: 1, uri: TIDAL_TRACK, kind: 'track', track: { title: 'Midnight Echo', artist: 'Rhythm & Sound', duration_ms: 210000 } },
  ],
  local_tracks: [],
};
const SHARED_ID = '0035WKVKQDH99';
const SHARED_LINK = `pubky://${BEN}/pub/social/v1/posts/${SHARED_ID}`;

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
      let synced = true;
      let syncError = null;
      let syncRetryHits = 0;
      let pubKeptOnDel = false;
      let taggedError = null;
      let releaseBigPf = null;
      let missingCaps = [];
      let followBlocked412 = false;
      let benFollowing = false;
      let followedPost = false;
      const BIG_COL_ID = '0035WKVKQDH200';
      const BIG_COUNT = 200;
      const BIG_ITEMS = Array.from({ length: BIG_COUNT }, (_, i) => ({ uri: `https://tidal.com/track/${1000 + i}` }));
      const BIG_COL = { id: BIG_COL_ID, name: 'Big 200', items: BIG_COUNT, covers: [], visibility: 'private', synced: true, layout: 'list', tracks_only: true };
      const BIG_DETAIL = {
        summary: BIG_COL,
        playlist: { ...BIG_COL, items: BIG_ITEMS },
        tracks: Array(BIG_COUNT).fill(null),
        entries: BIG_ITEMS.map((it, index) => ({ index, uri: it.uri, kind: 'track' })),
        local_tracks: [],
      };
      const allTagRows = [
        { uri: fx.SONG, label: 'dub', created_at: 10, synced: false, pending: false },
        { uri: TIDAL_TRACK, label: 'dub', created_at: 11, synced: false, pending: false },
        { uri: fx.SONG, label: 'ambient', created_at: 12, synced: false, pending: false },
        { uri: `pubky://${KEY}/pub/social/v1/posts/${COL.id}`, label: 'dub', created_at: 13, synced: false, pending: false },
        { uri: 'https://tidal.com/track/999', label: 'oldfmt', created_at: 9, synced: true, pending: false, read_only: true },
      ];
      const { context, page, state } = await fx.create(b, width, {
        mobile,
        collections: [COL],
        fixtures: {
          '/me': { body: { role: 'owner', zones: [], pubky: KEY } },
          '/playlists': { body: [COL] },
          [`/playlists/${COL.id}/play-from`]: {
            body: {
              order: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'This phone', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
              own_order: false,
              items: [
                { index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', duration_ms: 240000, track_id: 1, plays_from: { service: 'library', label: 'This phone' }, sources: [] },
                { index: 1, uri: TIDAL_TRACK, title: 'Midnight Echo', artist: 'Rhythm & Sound', duration_ms: 210000, stream_uri: 'tidal:track:123', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
              ],
            },
          },
          '/item/song/tidal-123': {
            body: {
              kind: 'song',
              id: 'tidal-123',
              source_id: 'tidal',
              source: 'TIDAL',
              section: 'search',
              title: 'Midnight Echo',
              artist: { name: 'Rhythm & Sound' },
              target: { uri: TIDAL_TRACK },
              link: TIDAL_TRACK,
              songs: [],
            },
          },
          '/item/song/tidal-123/extras': { body: { related: [], concerts: [], similar: [] } },
          '/discover/uri': { body: { uri: TIDAL_TRACK, indexed: true, taggers: 1, tags: [['dub', 1]], faces: { dub: [BEN] } } },
          '/profiles': { body: [{ id: BEN, name: 'Ben', avatar: null, you: false, following: false, known: true, follow_known: true }] },
          '/smart': { body: [{ id: 's1', name: '#dub', reach: 'me', tags: ['dub'], rules: [], matches: 'any', sort: 'random', limit: 100, covers: [] }] },
          '/smart/s1/tracks': {
            body: {
              playlist: { id: 's1', name: '#dub', reach: 'me', tags: ['dub'], match: 'any', rules: [] },
              matched: 1,
              unchecked: 0,
              items: [{ uri: TIDAL_TRACK, title: 'Midnight Echo', artist: 'Rhythm & Sound', duration_ms: 210000, image: 'https://resources.tidal.com/images/ab12/cd31/640x640.jpg', stream_uri: 'tidal:track:123', plays_from: { service: 'tidal', label: 'TIDAL' }, sites: ['TIDAL'], tags: ['dub'] }],
              tracks: [],
            },
          },
          '/smart/preview': { body: { matched: 1, unchecked: 1, items: [{ uri: TIDAL_TRACK, title: 'Midnight Echo', artist: 'Rhythm & Sound', stream_uri: 'tidal:track:123', plays_from: { service: 'tidal', label: 'TIDAL' }, sites: ['TIDAL'], tags: ['dub'] }], tracks: [] } },
          '/library/history': { body: { plays: [] } },
          '/phone/storage': { body: { on: false, bundled: false, cant: 0, total: 0, uploaded: 0, unreadable: false } },
          '/tags/suggestions': { body: { mine: [{ label: 'dub', count: 2 }], following: [], genres: [] } },
          '/search/tags': { body: { mine: [{ label: 'dub', count: 2 }], others: ['ambient'] } },
          '/me/prefs': { body: {} },
          '/sources/tidal/discover': { body: { groups: [] } },
          '/home/tag': { body: { section: 'tag', items: [{ uri: fx.SONG, page: fx.SONG, title: fx.track.title, artist: 'Sefa', kind: 'track', playable: 'tidal:track:1', also_on: [] }], tags: [['ambient', 2]], note: null } },
          '/shared/following': { body: [] },
          [`/shared/${BEN}/playlists`]: { body: [] },
          [`/shared/${BEN}/playlists/${SHARED_ID}`]: {
            body: {
              summary: { user: BEN, id: SHARED_ID, link: SHARED_LINK, name: 'Ben Crate', items: 1, updated_at: 10, layout: 'list', tracks_only: true },
              entries: [{ kind: 'track', uri: TIDAL_TRACK }],
              play_from: { order: { order: ['tidal'], services: [] }, own_order: false, items: [{ index: 0, uri: TIDAL_TRACK, title: 'Midnight Echo', artist: 'Rhythm & Sound', stream_uri: 'tidal:track:123', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] }] },
            },
          },
          [`/shared/${BEN}/playlists/${SHARED_ID}/play-from`]: {
            body: { order: { order: ['tidal'], services: [] }, own_order: false, items: [{ index: 0, uri: TIDAL_TRACK, title: 'Midnight Echo', artist: 'Rhythm & Sound', stream_uri: 'tidal:track:123', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] }] },
          },
        },
      });
      await context.route('**/v1/discover/explore/*', (r) => r.fulfill({ json: { items: [], tags: [], note: 'Nothing yet.' } }));
      await context.route('**/v1/sources/*/library/*', (r) => r.fulfill({ json: { items: [] } }));
      await context.route('**/v1/info', (r) => r.fulfill({
        json: {
          name: 'This phone', mode: 'phone', capabilities: PHONE_CAPS_FULL, offline: false,
          sync_error: syncError,
          missing_capabilities: missingCaps,
          library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 },
        },
      }));
      await context.route('**/v1/tags?*', (r) => {
        const u = new URL(r.request().url());
        const target = u.searchParams.get('uri');
        if (target) return r.fulfill({ json: { uri: target, tags: allTagRows.filter((t) => t.uri === target) } });
        return r.fulfill({ json: { tags: allTagRows, pending: 0 } });
      });
      await context.route('**/v1/tags', (r) => r.fulfill({ json: { tags: allTagRows, pending: 0 } }));
      let mergeReq = null;
      await context.route('**/v1/tags/merge', (r) => {
        mergeReq = JSON.parse(r.request().postData());
        return r.fulfill({ json: { to: mergeReq.to, updated: 1, added: 0, removed: 1 } });
      });
      await context.route('**/v1/pubky/sync', (r) => {
        syncRetryHits += 1;
        syncError = null;
        synced = true;
        return r.fulfill({ status: 204, body: '' });
      });
      const makeBig = (id, name, prefix) => {
        const items = Array.from({ length: BIG_COUNT }, (_, i) => ({ uri: `https://tidal.com/track/${1000 + i}` }));
        const col = { id, name, items: BIG_COUNT, covers: [], visibility: 'private', synced: true, layout: 'list', tracks_only: true };
        return {
          col,
          detail: { summary: col, playlist: { ...col, items }, tracks: Array(BIG_COUNT).fill(null), entries: items.map((it, index) => ({ index, uri: it.uri, kind: 'track' })), local_tracks: [] },
          pf: { order: { order: ['tidal'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }] }, own_order: false, items: items.map((it, index) => ({ index, uri: it.uri, title: `${prefix} ${index}`, artist: 'Artist', duration_ms: 180000, stream_uri: `tidal:track:${1000 + index}`, plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] })) },
        };
      };
      const BIG2 = makeBig('0035WKVKQD202', 'Leave After Play', 'AfterLeave Title');
      const BIG3 = makeBig('0035WKVKQD203', 'Newer Wins Play', 'NewerWins Title');
      let relBig2 = null;
      let relBig3 = null;
      for (const [bObj, setRel] of [[BIG2, (fn) => { relBig2 = fn; }], [BIG3, (fn) => { relBig3 = fn; }]]) {
        await context.route(`**/v1/playlists/${bObj.col.id}`, (r) => r.fulfill({ json: bObj.detail }));
        await context.route(`**/v1/playlists/${bObj.col.id}/play-from`, async (r) => {
          await new Promise((res) => setRel(res));
          return r.fulfill({ json: bObj.pf });
        });
      }
      await context.route(`**/v1/playlists/${BIG_COL_ID}`, (r) => r.fulfill({ json: BIG_DETAIL }));
      await context.route(`**/v1/playlists/${BIG_COL_ID}/play-from`, async (r) => {
        await new Promise((res) => { releaseBigPf = res; });
        return r.fulfill({
          json: {
            order: { order: ['tidal'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }] },
            own_order: false,
            items: BIG_ITEMS.map((it, index) => ({
              index,
              uri: it.uri,
              title: `Loaded Title ${index}`,
              artist: 'Artist',
              duration_ms: 180000,
              stream_uri: `tidal:track:${1000 + index}`,
              plays_from: { service: 'tidal', label: 'TIDAL' },
              sources: [],
            })),
          },
        });
      });
      await context.route(`**/v1/playlists/${COL.id}`, (r) => {
        if (r.request().method() === 'DELETE') {
          return r.fulfill({
            status: 204,
            headers: pubKeptOnDel ? { 'x-public-kept': '1' } : {},
            body: '',
          });
        }
        return r.fulfill({
          json: {
            ...COL_DETAIL,
            summary: { ...COL, visibility: pub ? 'public' : 'private', synced, public_kept: !pub && pubKeptOnDel },
          },
        });
      });
      await context.route(`**/v1/playlists/${COL.id}/visibility`, (r) => {
        pub = !!JSON.parse(r.request().postData()).public;
        synced = false;
        return r.fulfill({
          json: {
            ...COL_DETAIL,
            summary: { ...COL, visibility: pub ? 'public' : 'private', synced, public_kept: !pub && pubKeptOnDel },
          },
        });
      });
      await context.route(`**/v1/profiles/${BEN}`, (r) => r.fulfill({
        json: {
          id: BEN,
          name: 'Ben',
          following: benFollowing,
          followed_by: false,
          followers: 1,
          following_count: 1,
          known: true,
          tags: taggedError ? [] : [['dub', 2]],
          tagged: [],
          tagged_error: taggedError,
          profile_url: `https://pubky.app/profile/${BEN}`,
        },
      }));
      await context.route(`**/v1/profiles/${BEN}/follow`, (r) => {
        if (followBlocked412 && r.request().method() === 'PUT') {
          return r.fulfill({ status: 412, json: { error: 'Sign in with Pubky again to allow updating follows from this phone' } });
        }
        benFollowing = r.request().method() === 'PUT';
        return r.fulfill({ json: { id: BEN, following: benFollowing } });
      });
      await context.route('**/v1/bookmarks*', (r) => {
        const m = r.request().method();
        if (m === 'PUT') followedPost = true;
        else if (m === 'DELETE') followedPost = false;
        return r.fulfill({ json: { tracks: [], albums: [], artists: [], posts: followedPost ? [SHARED_LINK] : [], other: [], uris: followedPost ? [SHARED_LINK] : [] } });
      });
      const observedApiHits = [];
      page.on('request', (req) => {
        try {
          const u = new URL(req.url());
          if (u.pathname.startsWith('/v1/')) observedApiHits.push({ m: req.method(), v: u.pathname.slice(3), q: u.search });
        } catch {}
      });

      try {
        // 1. Collections screen shows in phone mode (with Smart collections, Your tags button & From tags)
        await fx.go(page, '/playlists');
        await page.locator('#pllist [data-pl]').waitFor();
        await page.locator('#plsmart [data-smart]').waitFor();
        check(await page.locator('#plnew').isVisible(), `${at}: Collections New button shows in phone mode`);
        check(await page.locator('#pltagsview').isVisible(), `${at}: Collections links to Your tags in phone mode (c7)`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-collections.png`), fullPage: true });
        await fx.cleanCopy(page);

        // 2. Smart collections editor: unsupported fields hidden, tag autocomplete alignment
        await page.locator('#smartnew').click();
        await page.locator('#smname').waitFor();
        await page.locator('.smmore > summary').click();
        check((await page.locator('#smseedq').count()) === 0, `${at}: Seeds hidden in phone mode (c4)`);
        check((await page.locator('#smexgen').count()) === 0, `${at}: Excluded genres hidden in phone mode (c4)`);
        check((await page.locator('#smsort option[value="most_played"]').count()) === 0, `${at}: Most played sort hidden in phone mode (c4)`);
        await page.locator('#smtagq').fill('amb');
        await page.locator('#smtaghits [data-smtagpick="ambient"]').waitFor();
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-smart-edit.png`), fullPage: true });
        await fx.cleanCopy(page);

        // 2b. Smart collection page opens and Play updates #np + records /library/history cleanly
        await fx.go(page, '/smart/s1');
        await page.waitForSelector('#smsongs [data-srow]');
        const from = await page.evaluate(() => { const r = document.querySelector('#smsongs [data-srow]'); const b = r.querySelector('.thumbwrap .src-badge'); return { badge: b && b.title, words: [...r.querySelectorAll('.sub')].map((x) => x.textContent.trim()) }; });
        check(from.badge === 'From TIDAL' && !from.words.some((x) => /TIDAL/.test(x)), `${at}: a smart collection's song has TIDAL on its cover, not in a line under it (${JSON.stringify(from)})`);
        await page.locator('#smplay').waitFor();
        await fx.cleanCopy(page);
        await page.locator('#smplay').click();
        await page.waitForFunction(() => /Midnight Echo/.test(document.querySelector('#np')?.textContent || ''));
        check(/Midnight Echo/.test(await page.locator('#np').innerText()) && state.hits.some((h) => h.m === 'POST' && h.v === '/library/history'), `${at}: Smart collection Play sets Now Playing and posts /library/history`);

        // 3. Collection detail page: real TIDAL song title (c1), Cancel keeps private, Share -> Sharing... -> Sync error (c11)
        await fx.go(page, `/playlist/${COL.id}`);
        await page.locator('#plshare').waitFor();
        const colText = await page.locator('#plsongs').innerText();
        check(colText.includes('Midnight Echo'), `${at}: Collection shows TIDAL song name instead of Untitled (c1)`);
        await page.locator('#plshare').click();
        await page.getByRole('button', { name: 'Cancel' }).click();
        check(pub === false, `${at}: Cancel in Share dialog keeps collection private`);
        await page.locator('#plshare').click();
        await page.getByRole('button', { name: 'Share', exact: true }).click();
        await page.locator('#plshare[aria-pressed="true"]').waitFor();
        check(pub === true, `${at}: Collection can be published from phone mode`);
        check((await page.locator('#plshare').getAttribute('aria-label')) === 'Sharing on Pubky', `${at}: Sharing collection uses Sharing on Pubky aria-label`);
        // Exactly one "#dub" chip on collection page (no duplicate from ?uri= ignore, a14)
        await page.waitForTimeout(100);
        check((await page.locator('[data-pltag-open="dub"]').count()) === 1, `${at}: Collection shows single #dub chip (a14)`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-collection.png`), fullPage: true });
        await fx.cleanCopy(page);

        // Verify sync_error appears on collection page and pollSync clears #plsyncnote when sync_error clears while synced === false
        syncError = '507 storage full';
        await fx.go(page, `/playlist/${COL.id}`);
        const noteText = await page.locator('#plsyncnote').innerText();
        check(noteText.includes('507 storage full'), `${at}: Sync error surfaced honestly on collection page (c11)`);
        syncError = null;
        await page.waitForFunction(() => !/Sync paused/i.test(document.querySelector('#plsyncnote')?.textContent || ''), { timeout: 6000 });
        check(/Sharing/.test(await page.locator('#plsyncnote').innerText()), `${at}: pollSync clears #plsyncnote when sync_error clears while synced=false`);

        // Verify in-app nav to /tags refreshes /info (without fx.go reload), plus read_only tag row hides actions
        await fx.go(page, '/playlists');
        syncError = '507 storage full';
        await page.locator('#pltagsview').click();
        await page.locator('#main h2', { hasText: 'Your tags' }).waitFor();
        check((await page.locator('#hsnote').innerText()).includes('507 storage full'), `${at}: in-app nav to /tags refreshes /info into #hsnote`);
        syncError = null;
        synced = true;
        check((await page.locator('[data-ytrow="oldfmt"] .yourtag-acts').count()) === 0, `${at}: read_only tag row omits Rename/Remove container`);
        const backText = await page.locator('[data-back]').innerText();
        check(/Collections/.test(backText), `${at}: Your tags Back leads to Collections in phone mode (c7)`);
        await fx.go(page, '/search'); // (the same address again is a reload: the entry would keep the name of the page before it)
        await fx.go(page, '/tags');
        await page.locator('#main h2', { hasText: 'Your tags' }).waitFor();
        await page.locator('[data-ytrow="oldfmt"]').waitFor();
        const backOpened = await page.locator('[data-back]').innerText();
        check(/Collections/.test(backOpened), `${at}: Your tags opened by its address: Back leads to Collections, a phone has no Genres page (${backOpened.trim()})`);
        const tagsText = await page.locator('#main').innerText();
        check(/#dub[\s\S]*3 items/.test(tagsText), `${at}: Your tags aggregates TagEntry count (3 items)`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${width}-phone-tags.png`), fullPage: true });
        await fx.cleanCopy(page);
        await page.locator('[data-ytpick="dub"]').check();
        await page.locator('[data-ytpick="ambient"]').check();
        await page.locator('#ytmerge').click();
        await page.getByRole('button', { name: 'Merge tags', exact: true }).click();
        await page.waitForFunction(() => !!document.querySelector('#toast'));
        check(!!mergeReq && Array.isArray(mergeReq.sources) && mergeReq.sources.length === 2, `${at}: Merge sends { sources, to }`);

        // 5. Person page reachable via pasted Pubky key + 412 error toast + in-app nav to Settings warning + Follow + Unfollow (c7, c13)
        followBlocked412 = true;
        await page.locator('#search').fill(BEN);
        await page.locator('#search').press('Enter');
        await page.locator('#pfollow').waitFor();
        await fx.cleanCopy(page);
        await page.locator('#pfollow').click();
        await page.waitForFunction(() => /allow updating follows/i.test(document.querySelector('#toast')?.textContent || ''));
        check(benFollowing === false, `${at}: 412 refused follow keeps button unpressed`);
        missingCaps = ['/pub/pubky.app/follows/:rw'];
        await page.locator('#me').click();
        if (width <= 720) await page.locator('#settab-accounts').click();
        await page.locator('#phonemissingcaps').waitFor();
        check((await page.locator('#phonemissingcaps').innerText()).includes('Sign in with Pubky again'), `${at}: in-app Settings refreshes /info and warns on missing_capabilities`);
        await fx.cleanCopy(page);
        missingCaps = [];
        followBlocked412 = false;
        await fx.go(page, `/person/${BEN}`);
        await page.locator('#pfollow').waitFor();
        await page.locator('#pfollow').click();
        await page.locator('#pfollow[aria-pressed="true"]').waitFor();
        check(benFollowing === true, `${at}: Person Follow toggles to Following`);
        await page.locator('#pfollow').click();
        await page.locator('#pfollow[aria-pressed="false"]').waitFor();
        check(benFollowing === false, `${at}: Person Unfollow toggles back`);

        // 6. Shared collection Follow & Unfollow persist + phone wording + cleanCopy (c6, c7)
        await fx.go(page, `/shared/${BEN}/${SHARED_ID}`);
        await page.locator('#shfollow').waitFor();
        check((await page.locator('a#shauthor').count()) === 1, `${at}: Shared author links to Person page (c7)`);
        check(!/where each plays from/i.test(await page.locator('#shsongs').innerText()), `${at}: Shared collection omits redundant explanation note in #shsongs`);
        await fx.cleanCopy(page);
        await page.locator('#shfollow').click();
        await page.locator('#shfollow[aria-pressed="true"]').waitFor();
        await fx.go(page, `/shared/${BEN}/${SHARED_ID}`);
        await page.locator('#shfollow[aria-pressed="true"]').waitFor();
        check(followedPost === true, `${at}: Shared collection stays Following on reopen (c6)`);
        await page.locator('#shfollow').click();
        await page.locator('#shfollow[aria-pressed="false"]').waitFor();
        check(followedPost === false, `${at}: Shared collection Unfollow works`);

        // 6a. Several songs of a shared collection can be picked once their names are there, not while they say Loading…
        {
          const TWO = '0035WKVKQDTWO'; const uris = ['https://tidal.com/track/701', 'https://tidal.com/track/702'];
          let relTwo = null;
          const rows = (named) => uris.map((uri, index) => ({ index, uri, title: named ? `Picked ${index}` : null, artist: named ? 'Artist' : null, stream_uri: named ? `tidal:track:70${index + 1}` : null, plays_from: named ? { service: 'tidal', label: 'TIDAL' } : null, sources: [] }));
          await context.route(`**/v1/shared/${BEN}/playlists/${TWO}`, (r) => r.fulfill({ json: { summary: { user: BEN, id: TWO, link: `pubky://${BEN}/pub/social/v1/posts/${TWO}`, name: 'Two Songs', items: 2, updated_at: 10, layout: 'list', tracks_only: true }, entries: uris.map((uri) => ({ kind: 'track', uri })), play_from: { order: { order: ['tidal'], services: [] }, own_order: false, items: rows(false) } } }));
          await context.route(`**/v1/shared/${BEN}/playlists/${TWO}/play-from`, async (r) => { await new Promise((res) => { relTwo = res; }); return r.fulfill({ json: { order: { order: ['tidal'], services: [] }, own_order: false, items: rows(true) } }); });
          await fx.go(page, `/shared/${BEN}/${TWO}`);
          await page.locator('#shsongs [data-srow="1"]').waitFor();
          const selEarly = await page.locator('#shsongs [data-selstart]').count();
          for (let i = 0; i < 500 && !relTwo; i++) await page.waitForTimeout(20);
          await fx.landed(page, new RegExp(`/${TWO}/play-from$`), relTwo);
          await page.locator('#shsongs', { hasText: 'Picked 1' }).waitFor();
          const selAfter = await page.locator('#shsongs [data-selstart]').count();
          check(selEarly === 0 && selAfter === 1, `${at}: Select on a shared collection comes with the song names (${selEarly}, then ${selAfter})`);
          if (selAfter) {
            await page.locator('#shsongs [data-selstart]').click();
            await page.locator('#shsongs .srow[data-srow="1"] .grow').click();
            await page.locator('.selbar [data-sel="play"]').click();
            const played = await page.waitForFunction(() => /Picked 1/.test(document.querySelector('#np')?.textContent || ''), null, { timeout: 8000 }).then(() => true, () => false);
            check(played, `${at}: the picked song of a shared collection plays on the phone`);
          }
        }

        // 6a1. A song of a service this phone has no pages for (Spotify, YouTube), or one known only by MusicBrainz: its title (wide screen) opens its site, its menu has no page to go to; a TIDAL song's and one on the phone still do
        {
          const MIX = '0035WKVKQDM1X'; const SPOT = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'; const TUBE = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
          const MB = 'https://musicbrainz.org/recording/11111111-2222-4333-8444-555555555555'; const OWN = 'https://musicbrainz.org/recording/11111111-2222-4333-8444-666666666666';
          const uris = [SPOT, TUBE, 'https://tidal.com/track/703', MB, OWN];
          const items = uris.map((uri, index) => ({ index, uri, title: `Mixed ${index}`, artist: 'Artist', stream_uri: index === 2 ? 'tidal:track:703' : null, track_id: index === 4 ? 9 : undefined, plays_from: index === 2 ? { service: 'tidal', label: 'TIDAL' } : index === 4 ? { service: 'library', label: 'This phone' } : null, reason: index === 2 || index === 4 ? undefined : 'Not on your connected services', sources: [] }));
          const body = { summary: { user: BEN, id: MIX, link: `pubky://${BEN}/pub/social/v1/posts/${MIX}`, name: 'Mixed', items: 5, updated_at: 10, layout: 'list', tracks_only: true }, entries: uris.map((uri) => ({ kind: 'track', uri })), play_from: { order: { order: ['tidal'], services: [] }, own_order: false, items } };
          await context.route(`**/v1/shared/${BEN}/playlists/${MIX}`, (r) => r.fulfill({ json: body }));
          await context.route(`**/v1/shared/${BEN}/playlists/${MIX}/play-from`, (r) => r.fulfill({ json: body.play_from }));
          await context.route('**/v1/library/tracks/9', (r) => r.fulfill({ json: { ...fx.track, id: 9, title: 'Mixed 4' } }));
          await fx.go(page, `/shared/${BEN}/${MIX}`);
          await page.locator('#shsongs [data-selstart]').waitFor(); // (the names are in: nothing is drawn again)
          await page.evaluate(() => { window.__sites = []; window.__open = window.open; window.open = (u) => { window.__sites.push(u); return null; }; });
          if (width > 600) { // (on a phone's own layout a tap on the title is the row's: it plays)
            for (const k of [0, 1, 3]) await page.locator(`#shsongs [data-ssong="${k}"]`).click();
            const went = await page.evaluate(() => ({ sites: window.__sites, path: location.pathname, links: [0, 1, 2, 3, 4].map((k) => document.querySelector(`#shsongs [data-ssong="${k}"]`).getAttribute('href')) }));
            check(JSON.stringify(went.sites) === JSON.stringify([SPOT, TUBE, MB]) && went.path === `/shared/${BEN}/${MIX}`, `${at}: the title of a Spotify, YouTube or MusicBrainz song opens its site (${JSON.stringify(went)})`);
            check(JSON.stringify(went.links) === JSON.stringify([SPOT, TUBE, '/song/tidal-703', MB, '/song/mb-11111111-2222-4333-8444-666666666666']), `${at}: and its link is the site, a TIDAL song's and the phone's own go to their page (${JSON.stringify(went.links)})`);
          }
          const pageItem = async (k) => {
            await page.locator(`#shsongs [data-smore="${k}"]`).click();
            await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor();
            const n = await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Go to song page' }).count();
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => !document.querySelector('.popover.menu:not([hidden])') && !(history.state && history.state.transient));
            return n;
          };
          const pages = []; for (const k of [0, 2, 3, 4]) pages.push(await pageItem(k));
          check(pages.join() === '0,1,0,1', `${at}: Go to song page is in the menu of a TIDAL song and one on the phone only (${pages.join()})`);
          await page.evaluate(() => { window.open = window.__open; });
          if (width > 600) {
            await page.locator('#shsongs [data-ssong="2"]').click();
            const own = await page.waitForFunction(() => location.pathname === '/song/tidal-703', null, { timeout: 8000 }).then(() => true, () => false);
            check(own, `${at}: a TIDAL song's title opens its page`);
          }
        }

        // 6a1b. Own collection with a MusicBrainz song while play-from is pending keeps /song/mb-… until play-from answers
        {
          const MB_ID = '11111111-2222-4333-8444-777777777777';
          const MB_URL = `https://musicbrainz.org/recording/${MB_ID}`;
          const PENDING_COL = '0035WKVKQDPND';
          const colSummary = { id: PENDING_COL, name: 'Pending MB', items: 1, covers: [], visibility: 'private', synced: true, layout: 'list', tracks_only: true };
          let releasePendingPf = null;
          await context.route(`**/v1/playlists/${PENDING_COL}`, (r) => r.fulfill({
            json: {
              summary: colSummary,
              playlist: { ...colSummary, items: [{ uri: MB_URL }] },
              tracks: [null],
              entries: [{ index: 0, uri: MB_URL, kind: 'track' }],
              local_tracks: [],
            },
          }));
          await context.route(`**/v1/playlists/${PENDING_COL}/play-from`, async (r) => {
            await new Promise((res) => { releasePendingPf = res; });
            return r.fulfill({
              json: {
                order: { order: ['tidal'], services: [] },
                own_order: false,
                items: [{ index: 0, uri: MB_URL, title: 'Pending MB Song', artist: 'Artist', plays_from: null, reason: 'Not on your connected services', sources: [] }],
              },
            });
          });
          await fx.go(page, `/playlist/${PENDING_COL}`);
          await page.locator('#plsongs [data-ssong="0"]').waitFor();
          const hrefWhilePending = await page.locator('#plsongs [data-ssong="0"]').getAttribute('href');
          for (let i = 0; i < 200 && !releasePendingPf; i++) await page.waitForTimeout(20);
          if (!releasePendingPf) throw new Error(`playlists/${PENDING_COL}/play-from request did not start in time`);
          await fx.landed(page, new RegExp(`/playlists/${PENDING_COL}/play-from$`), releasePendingPf);
          await page.waitForFunction(() => (document.querySelector('#plsongs [data-ssong="0"]')?.getAttribute('href') || '').startsWith('https://musicbrainz.org/'));
          const hrefAfterPf = await page.locator('#plsongs [data-ssong="0"]').getAttribute('href');
          check(
            hrefWhilePending === `/song/mb-${MB_ID}` && hrefAfterPf === MB_URL,
            `${at}: MusicBrainz song href stays /song/mb-… while play-from is pending (${hrefWhilePending}), then switches to ${hrefAfterPf}`,
          );
        }

        // 6a2. A person's pk: key or Pubky profile link in the search box opens their page without a node too
        for (const said of [`pk:${BEN}`, `https://pubky.app/profile/${BEN}`]) {
          await fx.go(page, '/search');
          await page.locator('#search').fill(said);
          await page.locator('#search').press('Enter');
          const there = await page.locator('#pfollow').waitFor({ timeout: 8000 }).then(() => new URL(page.url()).pathname, () => new URL(page.url()).pathname);
          check(there === `/person/${BEN}`, `${at}: ${said.slice(0, 24)}… opens the person on a phone (${there})`);
        }

        // 6b. Song page /song/tidal-123 resolves discover/uri faces map + batch /v1/profiles cleanly
        const discP = page.waitForResponse((r) => r.url().includes('/v1/discover/uri'));
        await fx.go(page, '/song/tidal-123');
        await discP;
        await page.locator('#htags [data-htag-chip="dub"]').waitFor();
        await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
        await page.locator('dialog.tagsheet [data-tsheet-faces][data-label="dub"] .face').first().waitFor();
        await page.keyboard.press('Escape');
        await fx.cleanCopy(page);
        check(!state.hits.some((h) => h.v === '/profiles' && (h.q || '').includes('object')), `${at}: Item tag faces do not query [object Object]`);
        check(state.hits.some((h) => h.v === '/profiles' && (h.q || '').includes(BEN)), `${at}: Item tag faces hydrate via batch /v1/profiles`);

        // 7. Tag discover page (/tag/dub)
        await fx.go(page, '/tag/dub');
        await page.locator('#tagbody .list-row, #tagbody .tile').first().waitFor();
        check(await page.locator('#tagcotags [data-tag-add="ambient"]').isVisible(), `${at}: Tag page shows co-tags from /home/tag`);
        await fx.cleanCopy(page);

        // 8. Fixed-name Rule 6 & Rule 8 assertions
        // 8a. Share without a session says why and offers Try again
        pub = false; synced = true;
        syncError = 'Not signed in with Pubky yet; sign in with Pubky in Settings';
        syncRetryHits = 0;
        await fx.go(page, `/playlist/${COL.id}`);
        await page.locator('#plshare').click();
        await page.getByRole('button', { name: 'Share', exact: true }).click();
        await page.locator('#plsyncretry').waitFor();
        const noSessNote = await page.locator('#plsyncnote').innerText();
        check(
          /Not signed in with Pubky yet/i.test(noSessNote) && await page.locator('#plsyncretry').isVisible(),
          `${at}: Share without a session says why and offers Try again`,
        );
        await page.locator('#plsyncretry').click();
        await page.waitForFunction(() => !/Sync paused/i.test(document.querySelector('#plsyncnote')?.textContent || ''));
        check(syncRetryHits >= 1, `${at}: Try again triggers /v1/pubky/sync`);

        // 8b. a person's tags that could not be read are not called none
        taggedError = 'Pubky did not answer (503)';
        await fx.go(page, `/person/${BEN}`);
        await page.locator('#ptagretry').waitFor();
        const errPersonText = await page.locator('#main').innerText();
        check(
          !/Nothing tagged on Pubky yet/i.test(errPersonText) && await page.locator('#ptagretry').isVisible(),
          `${at}: a person's tags that could not be read are not called none`,
        );
        taggedError = null;

        // 8c. a collection of 200 songs draws before the names are there
        releaseBigPf = null;
        await fx.go(page, `/playlist/${BIG_COL_ID}`);
        await page.waitForFunction(() => document.querySelectorAll('#plsongs [data-srow]').length === 200);
        const rowsBeforeNames = await page.locator('#plsongs [data-srow]').count();
        const bodyBeforeNames = await page.locator('#plsongs').innerText();
        check(
          rowsBeforeNames === 200 && !bodyBeforeNames.includes('Loaded Title 199'),
          `${at}: a collection of 200 songs draws before the names are there`,
        );
        if (releaseBigPf) releaseBigPf();
        await page.waitForFunction(() => (document.querySelector('#plsongs')?.textContent || '').includes('Loaded Title 199'));

        // 8d. Delete while the public copy is still up says so
        pubKeptOnDel = true; pub = false; synced = false;
        await fx.go(page, `/playlist/${COL.id}`);
        await page.locator('#plshare').waitFor();
        check(!(await page.locator('#pldel').count()), `${at}: no Delete button beside Play`);
        await page.locator('#plmore').click();
        await page.getByRole('menuitem', { name: /Delete collection/i }).click();
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
        await page.waitForFunction(() => /public copy goes/i.test(document.querySelector('#toast')?.textContent || ''));
        check(
          /public copy goes/i.test(await page.locator('#toast').innerText()),
          `${at}: Delete while the public copy is still up says so`,
        );

        // 8e. Make private while offline says the public copy is still up
        pubKeptOnDel = true; pub = false; synced = false;
        syncError = 'Offline (check your connection)';
        await fx.go(page, `/playlist/${COL.id}`);
        await page.locator('#plsyncretry').waitFor();
        const privOffNote = await page.locator('#plsyncnote').innerText();
        check(
          /The public copy is still up\./.test(privOffNote) && /Sync paused:/.test(privOffNote),
          `${at}: Make private while offline says the public copy is still up`,
        );
        pubKeptOnDel = false; syncError = null; synced = true;

        // 8f. Play waits for the names
        releaseBigPf = null;
        await fx.go(page, `/playlist/${BIG_COL_ID}`);
        await page.waitForFunction(() => document.querySelectorAll('#plsongs [data-srow]').length === 200);
        await page.locator('#plplay').click();
        const busyDuring = await page.locator('#plplay.is-busy').count();
        const falseToast = /play only elsewhere|Nothing here plays/i.test(await page.locator('#toast').innerText().catch(() => ''));
        if (releaseBigPf) releaseBigPf();
        await page.waitForFunction(() => /Loaded Title 0/.test(document.querySelector('#np')?.textContent || ''));
        await page.waitForFunction(() => !document.querySelector('#plplay.is-busy'));
        check(
          busyDuring > 0 && !falseToast && /Loaded Title 0/.test(await page.locator('#np').innerText()),
          `${at}: Play waits for the names`,
        );
        pubKeptOnDel = false;

        // 8g. With a node a library song plays at once while names are on their way
        {
          let relNodePf = null;
          const nodeCtx = await fx.create(b, width, {
            mobile,
            collections: [fx.summary],
            tracks: [fx.track],
          });
          try {
            await nodeCtx.context.route(`**/v1/playlists/${fx.summary.id}/play-from`, async (r) => {
              await new Promise((res) => { relNodePf = res; });
              return r.fulfill({ json: { order: { order: ['library'], services: [] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }, { index: 1, uri: fx.LINK, plays_from: null, sources: [] }] } });
            });
            await fx.go(nodeCtx.page, `/playlist/${fx.summary.id}`);
            await nodeCtx.page.waitForFunction(() => document.querySelectorAll('#plsongs [data-srow]').length === 2);
            await nodeCtx.page.locator('#plsongs [data-srow="0"] .name').click();
            await nodeCtx.page.waitForFunction(() => /Journey Through Time/.test(document.querySelector('#np')?.textContent || ''));
            const busyWhileHeld = await nodeCtx.page.locator('#plplay.is-busy').count();
            check(
              busyWhileHeld === 0 && /Journey Through Time/.test(await nodeCtx.page.locator('#np').innerText()),
              `${at}: with a node a library song plays at once while names are on their way`,
            );
            if (relNodePf) relNodePf();

            // with a node a shared song that plays nowhere still opens the menu
            const UNAVAIL_SH = '0035WKVKQDUNV';
            const UNAVAIL_SONG = 'https://tidal.com/track/999001';
            let discoverPlayHits = 0;
            await nodeCtx.context.route(`**/v1/shared/${BEN}/playlists/${UNAVAIL_SH}`, (r) => r.fulfill({
              json: {
                summary: { user: BEN, id: UNAVAIL_SH, link: `pubky://${BEN}/pub/social/v1/posts/${UNAVAIL_SH}`, name: 'Nowhere Mix', items: 1, updated_at: 10, layout: 'list', tracks_only: true },
                entries: [{ kind: 'track', uri: UNAVAIL_SONG }],
                play_from: { order: { order: ['library'], services: [] }, own_order: false, items: [{ index: 0, uri: UNAVAIL_SONG, title: 'Unplayable Song', artist: 'Nobody', unavailable: 'Not on your services', plays_from: null, sources: [] }] },
              },
            }));
            await nodeCtx.context.route('**/v1/discover/play*', (r) => {
              discoverPlayHits += 1;
              return r.fulfill({ json: { items: [], connect: ['tidal'], preview: null } });
            });
            await fx.go(nodeCtx.page, `/shared/${BEN}/${UNAVAIL_SH}`);
            await nodeCtx.page.locator('#shsongs [data-srow="0"] .name').waitFor();
            await nodeCtx.page.locator('#shsongs [data-srow="0"] .name').click();
            await nodeCtx.page.locator('[role="menu"]').waitFor();
            const menuText = await nodeCtx.page.locator('[role="menu"]').textContent();
            check(
              discoverPlayHits >= 1 && /Not on your services/.test(menuText) && /Connect TIDAL/.test(menuText),
              `${at}: with a node a shared song that plays nowhere still opens the menu`,
            );
          } finally { await nodeCtx.context.close(); }
        }

        // 8h. A Play that waited plays after leaving the page, and gives way to a newer press
        relBig2 = null;
        await fx.go(page, `/playlist/${BIG2.col.id}`);
        await page.waitForFunction(() => document.querySelectorAll('#plsongs [data-srow]').length === 200);
        await page.locator('#plplay').click();
        await page.locator('[data-back]').click();
        await page.locator('#pllist').waitFor();
        if (relBig2) relBig2();
        await page.waitForFunction(() => /AfterLeave Title 0/.test(document.querySelector('#np')?.textContent || ''));
        const playedAfterLeave = /AfterLeave Title 0/.test(await page.locator('#np').innerText());

        relBig3 = null;
        await fx.go(page, `/playlist/${BIG3.col.id}`);
        await page.waitForFunction(() => document.querySelectorAll('#plsongs [data-srow]').length === 200);
        await page.locator('#plplay').click();
        await page.locator('[data-back]').click();
        await page.locator(`.tile[data-pl="${COL.id}"]`).click();
        await page.locator('#plplay').waitFor();
        await page.locator('#plplay').click();
        await page.waitForFunction(() => /Journey Through Time/.test(document.querySelector('#np')?.textContent || ''));
        check(!!relBig3, `${at}: BIG3 play-from was held before landing`);
        if (relBig3) await fx.landed(page, new RegExp(`/playlists/${BIG3.col.id}/play-from$`), relBig3);
        const newerWon = /Journey Through Time/.test(await page.locator('#np').innerText());
        check(
          playedAfterLeave && newerWon,
          `${at}: a Play that waited plays after leaving the page, and gives way to a newer press`,
        );

        const nodeOnlyHits = observedApiHits.filter((h) => !isPhoneRoute(h.v)).map((h) => `${h.m} ${h.v}${h.q || ''}`);
        check(nodeOnlyHits.length === 0, `${at}: zero node-only route calls across all observed requests (${nodeOnlyHits.join('; ')})`);
        check(state.unhandled.length === 0, `${at}: no unhandled API routes (${state.unhandled.join('; ')})`);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // 9. Person & Tag pages opened directly fall back to Home when available (listener with Home) and to Discover when Home is unavailable
    for (const [label, width, mobile, infoBody, role, wantBack] of [
      ['360 phone without Home', 360, true, { name: 'This phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'listens', 'songs'] }, 'owner', { label: 'Discover', target: 'search', path: '/search' }],
      ['360 listener without Home', 360, true, { name: 'Node', offline: false, capabilities: ['search', 'items', 'sources', 'library', 'bookmarks', 'collections', 'tags', 'listens'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } }, 'listener', { label: 'Discover', target: 'search', path: '/search' }],
      ['360 listener with Home', 360, true, { name: 'Node', offline: false, library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } }, 'listener', { label: 'Home', target: 'home', path: '/' }],
    ]) {
      const { context, page, state } = await fx.create(b, width, {
        mobile,
        role,
        fixtures: {
          '/info': { body: infoBody },
          [`/profiles/${BEN}`]: { body: { id: BEN, name: 'Ben', known: true, following: false, follow_known: true, followers: 12, following_count: 4, tags: [], tagged: [] } },
          [`/shared/${BEN}/playlists`]: { body: [] },
          '/discover/tag/dub': { body: { label: 'dub', count: 0, tracks: [], albums: [], artists: [], items: [], co_tags: [] } },
        },
      });
      try {
        await fx.go(page, `/person/${BEN}`);
        await page.locator('#main .hero.person').waitFor();
        const personBack = await page.evaluate(() => ({
          label: document.querySelector('[data-back]')?.textContent?.trim(),
          target: document.querySelector('[data-back]')?.dataset?.back,
          tab: document.querySelector('.bnav.on')?.dataset?.bnav || null,
        }));
        check(personBack.label === wantBack.label && personBack.target === wantBack.target && personBack.tab === wantBack.target,
          `${label}: Person page opened directly backs to ${wantBack.label} (${JSON.stringify(personBack)})`);
        await page.locator('[data-back]').click();
        check(await page.waitForFunction((p) => location.pathname === p, wantBack.path, { timeout: 5000 }).then(() => true, () => false),
          `${label}: Person page ${wantBack.label} back button opens ${wantBack.path}`);

        // (a person who can't be read: the page with Try again goes back there too)
        await fx.go(page, `/person/${BEN.slice(0, -1)}${BEN.endsWith('y') ? 'b' : 'y'}`);
        await page.locator('#main [data-failed]').waitFor();
        const failBack = await page.evaluate(() => { const x = document.querySelector('#main [data-back]'); return x ? `${x.textContent.trim()} ${x.dataset.back}` : 'none'; });
        await page.locator('#main [data-back]').click();
        check(failBack === `${wantBack.label} ${wantBack.target}` && await page.waitForFunction((p) => location.pathname === p, wantBack.path, { timeout: 5000 }).then(() => true, () => false),
          `${label}: a person page that failed to load backs to ${wantBack.label} (${failBack})`);

        await fx.go(page, '/tag/dub');
        await page.locator('#main .page-head').waitFor();
        const tagBack = await page.evaluate(() => ({
          label: document.querySelector('[data-back]')?.textContent?.trim(),
          target: document.querySelector('[data-back]')?.dataset?.back,
          tab: document.querySelector('.bnav.on')?.dataset?.bnav || null,
        }));
        check(tagBack.label === wantBack.label && tagBack.target === wantBack.target && tagBack.tab === wantBack.target,
          `${label}: Tag page opened directly backs to ${wantBack.label} (${JSON.stringify(tagBack)})`);
        await page.locator('[data-back]').click();
        check(await page.waitForFunction((p) => location.pathname === p, wantBack.path, { timeout: 5000 }).then(() => true, () => false),
          `${label}: Tag page ${wantBack.label} back button opens ${wantBack.path}`);
        check(state.errors.length === 0, `${label}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await b.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
