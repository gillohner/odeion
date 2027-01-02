// Phase 3 collections redesign verification:
//   * Collections in sidebar & phone bottom nav (right after Home)
//   * Covers grid with private/public pills, Following section, and Smart collections grid
//   * One "+ New" button menu: Empty collection…, From tags…, From the queue…, Import…, Open shared link…
//   * "Add to collection…" everywhere a song shows: song row ⋯, album/song hero ⋯, Queue ⋯, Now playing ⋯
//   * One "#plshare" button with Private/Public state + menu (Copy link / Make private)
//   * Tags on a public/shared collection, plus "Share & tag" prompt when private
//   * Follow & Duplicate on shared collection page, plus live Following tile updates on Collections
// At 1280, 412, and 360 px (owner + listener).
//   node tools/ui-collections-main.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collections-main-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const KEY = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const SHARED_ID = '0035WKVKQDHSM';
const SHARED_LINK = `pubky://${KEY}/pub/social/v1/posts/${SHARED_ID}`;
const STREAM_URI = 'https://tidal.com/track/42';
const ZONES = [{
  id: 'kitchen',
  name: 'Kitchen',
  output: 'upnp:kitchen',
  queue: [
    { uri: 'track:1', title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: 240000, image: null },
    { uri: 'tidal:track:42', title: 'Stream Song', artist: 'Kiasmos', duration_ms: 190000, image: null, page: STREAM_URI },
    { uri: 'soundcloud:track:99', title: 'Unidentified Radio Rip', artist: 'Anon', duration_ms: 120000, image: null },
  ],
  queue_index: 0,
  queue_version: 1,
  transport: 'playing',
  shuffle: false,
  repeat: 'off',
  volume: 50,
  outputs: [],
  now_playing: { uri: 'track:1', item: { uri: 'track:1', title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: 240000, image: null }, position_ms: 1000, length_ms: 240000 },
}];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [412, true], [360, true]]) {
      const at = `${width}px`;
      let pub = false;
      let followed = false;
      let folMode = 'normal'; // 'normal' | 'fail' | 'mixed'
      let plTags = [];
      let shTags = [{ label: 'late-night', uri: 'pubky://tag/1' }];
      const createdPayloads = [];
      const visPayloads = [];
      const fromQueuePayloads = [];
      const dupPayloads = [];
      const addedToCol = [];
      const tagPutPayloads = [];
      const bookmarkPutPayloads = [];
      const deletedBookmarks = [];
      const folFreshFlags = [];
      const zoneLoadPayloads = [];
      let folDelayMs = 0;
      let folGate = null;
      let delBmGate = null;
      let plGetGate = null;
      let plChangedExtra = false;
      const deletedBookmarkSet = new Set();
      let bmGate = null;
      let tagsGate = null;
      let sharedPlayDelayMs = 0;
      let smartPlayDelayMs = 0;
      let delBmDelayMs = 0;
      let failBookmarksGet = false;
      let failNextTagPut409 = false;
      let uncheckedHeader = 0;
      let sendWsEvent = () => {};

      const mkCol = (isPub) => ({
        summary: { ...fx.summary, id: 'c1', name: 'Midnight Ambient', visibility: isPub ? 'public' : 'private', synced: true, covers: ['/v1/library/albums/7/cover', '/v1/library/albums/8/cover'] },
        playlist: { name: 'Midnight Ambient', items: [{ uri: fx.SONG, added_at: 1 }], created_at: 1, updated_at: 2 },
        tracks: [fx.track],
        entries: [{ index: 0, uri: fx.SONG, kind: 'track', added_at: 1 }],
        local_tracks: [],
      });
      const sharedDetail = {
        summary: { id: SHARED_ID, name: 'Late Night Dubs', link: SHARED_LINK, description: 'Curated dub plates', items: 1, visibility: 'public', synced: true, covers: ['/v1/library/albums/7/cover'] },
        play_from: { items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000, image: '/v1/library/albums/7/cover', plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' } }] },
        entries: [{ index: 0, uri: fx.SONG, kind: 'track' }],
      };

      const { page, context, state } = await fx.create(browser, width, {
        mobile,
        zone: 'kitchen',
        tracks: [fx.track],
        fixtures: {
          '/pubky': { body: { user: KEY, sync: { running: false } } },
          '/me': { body: { role: 'owner', key: KEY, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks'] } },
          '/zones': { body: ZONES },
          '/zones/kitchen/queue': { body: ZONES[0].queue },
          '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', available: true }] },
          '/smart': { body: [{ id: 's1', name: '#ambient', reach: 'all', tags: ['ambient'], rules: [], matches: 'all', sort: 'random', limit: 50 }] },
          '/smart/s1/tracks': { body: { playlist: { id: 's1', name: '#ambient' }, items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' } }] } },
          '/tags/suggestions': { body: { mine: [{ label: 'ambient', count: 3 }], following: [{ label: 'dub', by: [KEY] }], genres: [] } },
          '/discover/co-tags': { body: { tags: [] } },
          '/home': { body: { recent_tracks: [fx.track], recent_albums: [], favourites: [] } },
          '/playlists/c1/play-from': { body: { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, items: [{ index: 0, uri: fx.SONG, track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] } },
        },
      });
      const sharedPlayDelayMs_init = sharedPlayDelayMs; void sharedPlayDelayMs_init;
      const allTagsList = [
        { uri: 'https://musicbrainz.org/recording/11111111-1111-1111-1111-111111111111', label: 'mixedtag', created_at: 1, synced: true },
        { uri: `pubky://${KEY}/pub/social/v1/posts/note1`, label: 'mixedtag', created_at: 2, synced: true, stays: true },
        { uri: `pubky://${KEY}/pub/social/v1/posts/note2`, label: 'postonly', created_at: 3, synced: true, stays: true },
      ];
      state.collections = [mkCol(false).summary];
      page.on('pageerror', (e) => console.error('PAGEERR:', e.message));
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        sendWsEvent = (ev) => { try { ws.send(JSON.stringify(ev)); } catch {} };
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });

      await context.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'POST') {
          const b = JSON.parse(r.request().postData() || '{}');
          createdPayloads.push(b);
          return r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-new', name: b.name } } });
        }
        if (plGetGate) await plGetGate;
        return r.fulfill({ json: [mkCol(pub).summary] });
      });
      await context.route('**/v1/playlists/c1', async (r) => r.fulfill({ json: mkCol(pub) }));
      await context.route('**/v1/playlists/c-dup', async (r) => r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-dup', name: 'Late Night Dubs' } } }));
      await context.route('**/v1/playlists/c-new', async (r) => r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-new', name: 'Empty test' } } }));
      await context.route('**/v1/playlists/c1/visibility', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        visPayloads.push(b);
        pub = !!b.public;
        return r.fulfill({ json: mkCol(pub) });
      });
      await context.route('**/v1/zones/kitchen/load', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        zoneLoadPayloads.push(b);
        return r.fulfill({ json: ZONES[0] });
      });
      await context.route('**/v1/zones/kitchen/queue', async (r) => {
        if (r.request().method() === 'POST') {
          const b = JSON.parse(r.request().postData() || '{}');
          zoneLoadPayloads.push(b);
          return r.fulfill({ json: ZONES[0] });
        }
        return r.fulfill({ json: ZONES[0].queue });
      });
      await context.route('**/v1/playlists/c-q', async (r) => r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-q', name: 'Queue mix' } } }));
      await context.route('**/v1/playlists/from-queue', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        fromQueuePayloads.push(b);
        return r.fulfill({ json: { playlist: { summary: { id: 'c-q', name: b.name || 'Queue mix' } }, skipped: [] } });
      });
      await context.route('**/v1/playlists/c1/items', async (r) => {
        addedToCol.push(JSON.parse(r.request().postData() || '{}'));
        return r.fulfill({ json: mkCol(pub) });
      });
      await context.route('**/v1/smart/s1/tracks', async (r) => {
        if (smartPlayDelayMs) await new Promise((res) => setTimeout(res, smartPlayDelayMs));
        return r.fulfill({ json: { playlist: { id: 's1', name: '#ambient' }, items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' } }] } });
      });
      await context.route('**/v1/shared/following*', async (r) => {
        const u = new URL(r.request().url());
        folFreshFlags.push(u.searchParams.get('fresh') === '1');
        if (folGate) await folGate;
        if (folDelayMs) await new Promise((res) => setTimeout(res, folDelayMs));
        if (folMode === 'fail') return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Their homeserver didn’t answer' }) });
        if (folMode === 'empty_unchecked') {
          const hdrs = uncheckedHeader ? { 'x-unchecked-bookmarks': String(uncheckedHeader), 'access-control-expose-headers': 'x-unchecked-bookmarks' } : {};
          return r.fulfill({ headers: hdrs, json: [] });
        }
        if (folMode === 'mixed') {
          const hdrs = uncheckedHeader ? { 'x-unchecked-bookmarks': String(uncheckedHeader), 'access-control-expose-headers': 'x-unchecked-bookmarks' } : {};
          const allMixed = [
            { user: KEY, id: SHARED_ID, link: SHARED_LINK, name: 'Late Night Dubs', description: 'Curated dub plates', items: 2, covers: ['/v1/library/albums/7/cover'], updated_at: 200, gone: false },
            { user: KEY, id: '0035WKVKQDHZG', link: `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZG`, name: 'Unavailable collection', items: 0, covers: [], updated_at: 0, gone: true, note: 'This collection isn’t shared any more.' },
            { user: KEY, id: '0035WKVKQDHZH', link: `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZH`, name: 'Unknown author offline', items: 0, covers: [], updated_at: 0, gone: false, note: 'Their homeserver didn’t answer' },
            { user: KEY, id: '0035WKVKQDHZJ', link: `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZJ`, name: 'Known collection #51', items: 4, covers: [], updated_at: 0, gone: false, unchecked: true, note: 'Not checked yet' },
          ];
          if (plChangedExtra) {
            allMixed.push({ user: KEY, id: '0035WKVKQDHZK', link: `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZK`, name: 'Fresh Arrival', items: 3, covers: [], updated_at: 300, gone: false });
          }
          return r.fulfill({ headers: hdrs, json: allMixed.filter((item) => !deletedBookmarkSet.has(item.link)) });
        }
        const list = followed ? [{ user: KEY, id: SHARED_ID, link: SHARED_LINK, name: 'Late Night Dubs', description: 'Curated dub plates', items: 2, covers: ['/v1/library/albums/7/cover'], updated_at: 200, gone: false }] : [];
        return r.fulfill({ json: list });
      });
      await context.route(`**/v1/shared/${KEY}/playlists/0035WKVKQDHSN`, async (r) => r.fulfill({
        json: {
          summary: { id: '0035WKVKQDHSN', name: 'Mixed Sources', link: `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHSN`, description: '', items: 2, visibility: 'public', synced: true, covers: [] },
          play_from: { items: [
            { index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' } },
            { index: 1, uri: 'soundcloud:track:99', title: 'Unidentified Radio Rip', artist: 'Anon', duration_ms: 120000, plays_from: { service: 'soundcloud', label: 'SoundCloud' } },
          ] },
          entries: [{ index: 0, uri: fx.SONG, kind: 'track' }, { index: 1, uri: 'soundcloud:track:99', kind: 'track' }],
        },
      }));
      await context.route(`**/v1/shared/${KEY}/playlists/0035WKVKQDHZG`, async (r) => r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) }));
      await context.route(`**/v1/shared/${KEY}/playlists/${SHARED_ID}`, async (r) => {
        if (sharedPlayDelayMs) await new Promise((res) => setTimeout(res, sharedPlayDelayMs));
        return r.fulfill({ json: sharedDetail });
      });
      await context.route(`**/v1/shared/${KEY}/collections/${SHARED_ID}/duplicate`, async (r) => {
        dupPayloads.push(true);
        return r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-dup', name: 'Late Night Dubs' } } });
      });
      await context.route('**/v1/bookmarks*', async (r) => {
        const m = r.request().method();
        if (m === 'GET' && bmGate) await bmGate;
        if (m === 'PUT') {
          const b = JSON.parse(r.request().postData() || '{}');
          bookmarkPutPayloads.push(b);
          followed = true;
          return r.fulfill({ json: { uri: b.uri, bookmarked: true } });
        }
        if (m === 'DELETE') {
          if (delBmGate) await delBmGate;
          if (delBmDelayMs) await new Promise((res) => setTimeout(res, delBmDelayMs));
          const u = new URL(r.request().url()).searchParams.get('uri');
          deletedBookmarks.push(u);
          deletedBookmarkSet.add(u);
          if (u === SHARED_LINK) followed = false;
          return r.fulfill({ json: { uri: u, bookmarked: false } });
        }
        if (failBookmarksGet) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'bookmarks down' }) });
        return r.fulfill({ json: { tracks: [], albums: [], artists: [], posts: followed ? [SHARED_LINK, `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZG`] : [], uris: followed ? [SHARED_LINK] : [], other: [] } });
      });
      await context.route('**/v1/tags*', async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname.endsWith('/tags/suggestions')) return r.fallback();
        const m = r.request().method();
        if (m === 'GET' && tagsGate) await tagsGate;
        const b = m === 'PUT' ? JSON.parse(r.request().postData() || '{}') : null;
        const qUri = (b && b.uri) || u.searchParams.get('uri') || '';
        const isShared = qUri === SHARED_LINK;
        const targetArr = isShared ? shTags : plTags;
        if (m === 'PUT') {
          if (failNextTagPut409) {
            failNextTagPut409 = false;
            return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'make this collection public before tagging it' }) });
          }
          tagPutPayloads.push(b);
          if (!targetArr.some((x) => x.label === b.label)) targetArr.push({ label: b.label, uri: 'pubky://tag/new' });
          return r.fulfill({ json: { label: b.label, tagged: true, uri: b.uri } });
        }
        if (m === 'DELETE') {
          const lbl = u.searchParams.get('label');
          if (!qUri) {
            const rm = allTagsList.filter((t) => t.label === lbl && !t.stays).length;
            const kp = allTagsList.filter((t) => t.label === lbl && t.stays).length;
            for (let i = allTagsList.length - 1; i >= 0; i--) {
              if (allTagsList[i].label === lbl && !allTagsList[i].stays) allTagsList.splice(i, 1);
            }
            return r.fulfill({ json: { label: lbl, tagged: false, removed: rm, kept: kp } });
          }
          if (isShared) shTags = shTags.filter((x) => x.label !== lbl);
          else plTags = plTags.filter((x) => x.label !== lbl);
          return r.fulfill({ json: { label: lbl, tagged: false } });
        }
        if (!qUri) return r.fulfill({ json: { tags: allTagsList } });
        return r.fulfill({ json: { uri: qUri, tags: targetArr } });
      });

      // 1. Navigation placement (sidebar + bottom nav) & Collections cover grid + New menu
      // Own collections render immediately even while /shared/following hangs.
      folDelayMs = 600;
      await fx.go(page, '/playlists');
      await page.locator('#pllist .tile[data-pl="c1"]').waitFor();
      check(await page.locator('#flloading').isVisible(), `${at}: own collections draw right away with Following loading line while /shared/following is in flight`);
      await page.locator('#flloading').waitFor({ state: 'detached' });
      folDelayMs = 0;
      if (!mobile) {
        const navOrder = await page.evaluate(() => [...document.querySelectorAll('.sidebar .nav-item')].map((el) => el.dataset.view));
        check(navOrder[0] === 'home' && navOrder[1] === 'search' && navOrder[2] === 'playlists' && navOrder[3] === 'library', `${at}: sidebar places Home, Discover, Collections, Library (${navOrder.slice(0, 4).join(', ')})`);
      } else {
        const bnavOrder = await page.evaluate(() => [...document.querySelectorAll('#bottomnav .bnav')].map((el) => el.dataset.bnav));
        check(bnavOrder.join(',') === 'home,search,playlists,library,zones', `${at}: bottom nav places Home, Discover, Collections, Library, Zones (${bnavOrder.join(', ')})`);
        const bnavOn = await page.locator('#bottomnav .bnav[data-bnav="playlists"].on').count();
        check(bnavOn === 1, `${at}: bottom nav highlights Collections`);
      }
      check(await page.locator('#pllist.grid .tile[data-pl="c1"] .art').count() === 1, `${at}: collections render in a cover grid`);
      check(await page.locator('#plnew').count() === 1, `${at}: single New button present`);

      // Snapshot /playlists overflow & grid layout while actually on /playlists
      check(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), `${at}: /playlists no horizontal overflow (${width}px)`);
      await page.screenshot({ path: path.join(SHOTS, `${width}-collections-grid.png`), fullPage: true });

      // Smart tile Play calls /smart/:id/tracks and loads zone queue once even on two quick clicks
      const sPlayBtn = page.locator('#plsmart .tile[data-smart="s1"] [data-splay="s1"]');
      await sPlayBtn.scrollIntoViewIfNeeded();
      smartPlayDelayMs = 250;
      const zBeforeSmart = zoneLoadPayloads.length;
      await sPlayBtn.click();
      await sPlayBtn.click({ force: true });
      for (let i = 0; i < 400 && zoneLoadPayloads.length === zBeforeSmart; i++) await page.waitForTimeout(20);
      await page.waitForTimeout(450); // (a second one would be here by now)
      smartPlayDelayMs = 0;
      check(zoneLoadPayloads.length === zBeforeSmart + 1 && zoneLoadPayloads[zBeforeSmart]?.shuffle === false, `${at}: smart collection tile Play loads zone once (shuffle=false)`);

      // Test New -> Import M3U/CSV/Roon triggers real file chooser
      await page.locator('#plnew').click();
      const [fc] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 5000 }),
        page.locator('.popover.menu:not([hidden]) button', { hasText: /Import/ }).click(),
      ]);
      check(!!fc, `${at}: New -> Import opens file chooser`);

      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden])').waitFor();
      const newMenuLabels = await page.locator('.popover.menu:not([hidden]) button').allInnerTexts();
      check(
        newMenuLabels.some((t) => /Empty collection/.test(t))
        && newMenuLabels.some((t) => /From tags/.test(t))
        && newMenuLabels.some((t) => /From the queue/.test(t)),
        `${at}: New menu has Empty, From tags, and From the queue (${newMenuLabels.join(' | ')})`,
      );

      // Test From the queue… from menu
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).click();
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await page.waitForFunction(() => location.pathname === '/playlist/c-q');
      check(fromQueuePayloads.length === 1 && fromQueuePayloads[0].zone === 'kitchen', `${at}: From the queue… creates collection from zone queue`);

      // Test From tags… from menu
      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From tags' }).click();
      await page.locator('#smname').waitFor();
      check(await page.locator('#smname').isVisible(), `${at}: From tags… opens smart-edit composer`);

      // Test Empty collection… validates non-empty required field, then creates collection
      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
      check(await page.locator('dialog.dialog button', { hasText: 'Create' }).isDisabled(), `${at}: Empty collection dialog disables Create when name is empty`);
      await page.locator('dialog.dialog input').fill('Empty test');
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await page.locator('#plplay').waitFor();
      check(createdPayloads.some((p) => p.name === 'Empty test'), `${at}: Empty collection… creates collection`);

      // 2. Collection detail: one Share button (private/public state), Cancel leaves private, Share & tag publishes
      await fx.go(page, '/playlist/c1');
      await page.locator('#plshare').waitFor();
      check(await page.locator('#plunshare, #plcopylink').count() === 0, `${at}: Share is a single button (no separate unshare/copylink buttons)`);
      check(await page.locator('#plvis').count() === 0 && (await page.locator('#plshare').getAttribute('aria-pressed')) === 'false' && /Private/.test(await page.locator('#plsyncnote').textContent()) && /No tags yet/.test(await page.locator('#pltags').textContent()), `${at}: initial plain Private state without duplicate visibility pill`);

      // Cancel Share & tag keeps collection private (never sends /visibility) and opens no tag dialog
      const visBeforeCancel = visPayloads.length;
      await page.locator('#pltag').click();
      await page.locator('dialog.dialog button', { hasText: 'Cancel' }).click();
      await page.waitForTimeout(150);
      check(pub === false && visPayloads.length === visBeforeCancel && await page.locator('dialog.dialog #tdinput').count() === 0, `${at}: Cancel on Share & tag leaves collection private`);

      // Private tag click prompts "Share & tag" and sends public post pubky:// URI; verify 409 surfaced if returned
      await page.locator('#pltag').click();
      await page.locator('dialog.dialog button', { hasText: 'Share & tag' }).click();
      await page.locator('dialog.dialog #tdinput').waitFor();
      failNextTagPut409 = true;
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.locator('dialog.dialog [data-tsugg="ambient"]').click();
      await page.locator('dialog[open].tagdialog #tdmsg[role="alert"]').waitFor();
      const tag409 = await page.evaluate(() => {
        const d = document.querySelector('dialog[open].tagdialog');
        const m = d?.querySelector('#tdmsg[role="alert"]');
        const r = m ? m.getBoundingClientRect() : null;
        const cs = m ? getComputedStyle(m) : null;
        return {
          open: !!d,
          msg: m?.textContent?.trim() || '',
          visible: !!(r && r.width > 0 && r.height > 0 && cs && cs.visibility !== 'hidden' && cs.display !== 'none'),
          toastErr: !!document.querySelector('#toast.show.error'),
        };
      });
      check(tag409.open && tag409.visible && tag409.msg.includes('public') && !tag409.toastErr, `${at}: PUT /tags 409 displays clear conflict message inside dialog (${JSON.stringify(tag409)})`);
      await page.locator('dialog.dialog [data-tsugg="ambient"]').click();
      await page.locator('dialog.dialog #tdclose').click();
      await page.locator('#pltags [data-pltag-open="ambient"]').waitFor();
      check(visPayloads.length === visBeforeCancel + 1 && visPayloads[visBeforeCancel]?.public === true, `${at}: Share & tag sends exactly one {public: true} visibility change`);
      check(tagPutPayloads.some((p) => p.uri === `pubky://${KEY}/pub/social/v1/posts/c1` && p.label === 'ambient'), `${at}: collection tag sent to pubky:// post URI`);
      check(pub === true && await page.locator('#plvis').count() === 0 && (await page.locator('#plshare').getAttribute('aria-pressed')) === 'true' && /Public/.test(await page.locator('#plsyncnote').textContent()) && !/No tags yet/.test(await page.locator('#pltags').textContent()), `${at}: Share & tag publishes collection and attaches #ambient tag without duplicate visibility pill`);

      // Public Share button & ⋯ use Copy Pubky link (distinct from Copy node link)
      await page.locator('#plshare').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Copy Pubky link' }).waitFor();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Make private' }).waitFor();
      await page.keyboard.press('Escape');

      // 3. Shared collection: Follow, Duplicate, Tags, live Following + retry/gone/offline/unchecked/Unfollow
      await fx.go(page, `/shared/${KEY}/${SHARED_ID}`);
      await page.locator('#shfollow').waitFor();
      await page.locator('#shcopy').waitFor();
      check((await page.locator('#shcopy').isVisible()) && (await page.locator('#shcopy').getAttribute('aria-label')) === 'Duplicate', `${at}: Duplicate button shown`); // (on a phone, its icon with that name)
      await page.locator('#shfollow').click();
      await page.locator('#shfollow[aria-pressed="true"]').waitFor();
      check(followed === true && bookmarkPutPayloads.some((p) => p.uri === SHARED_LINK), `${at}: Follow bookmarks the exact shared pubky:// post`);

      await page.locator('#shtag').click();
      await page.locator('dialog.dialog h2').waitFor();
      check((await page.locator('dialog.dialog h2').innerText()).trim() === 'Tag Late Night Dubs', `${at}: shared collection tag dialog uses collection title`);
      await page.locator('dialog.dialog [data-tsugg="ambient"]').click();
      await page.locator('dialog.dialog #tdclose').click();
      await page.locator('#shtags [data-shtag-open="ambient"]').waitFor();
      const shPut = tagPutPayloads.find((p) => p.uri === SHARED_LINK && p.label === 'ambient');
      check(!!shPut && Object.keys(shPut).every((k) => k === 'uri' || k === 'label'), `${at}: shared collection tag payload has only uri and label (${JSON.stringify(shPut)})`);

      // Test Following failure + Retry (?fresh=1), then mixed states (gone/offline/unchecked) & tile Play/Unfollow
      folMode = 'fail';
      await fx.go(page, '/playlists');
      await page.locator('#flretry').waitFor();
      folMode = 'mixed';
      await page.locator('#flretry').click();
      await page.locator('#plfollowed .tile[data-followed="0"]').waitFor();
      check(folFreshFlags[folFreshFlags.length - 1] === true, `${at}: Following Try again passes ?fresh=1`);
      const tilesInfo = await page.locator('#plfollowed .tile').evaluateAll((els) => els.map((el) => ({
        pill: el.querySelector('.tile-pill')?.textContent?.trim() || '',
        t: el.querySelector('.t')?.textContent?.trim() || '',
        a: el.querySelector('.a')?.textContent?.trim() || '',
      })));
      check(
        tilesInfo.length === 4
        && tilesInfo[0].t === 'Late Night Dubs' && tilesInfo[0].pill === ''
        && tilesInfo[1].pill === 'Unavailable' && /Removed by author/.test(tilesInfo[1].a)
        && tilesInfo[2].pill === 'Offline' && /didn’t answer/.test(tilesInfo[2].a)
        && tilesInfo[3].pill === 'Not checked' && /Not checked yet/.test(tilesInfo[3].a),
        `${at}: Following distinguishes live, Unavailable, Offline, and Not checked tiles (${JSON.stringify(tilesInfo)})`,
      );
      await page.screenshot({ path: path.join(SHOTS, `${width}-collections-following-states.png`), fullPage: true });

      // Tile Play on followed item calls shared collection detail & loads zone queue once
      const fPlayBtn = page.locator('#plfollowed .tile[data-followed="0"] [data-fplay="0"]');
      await fPlayBtn.scrollIntoViewIfNeeded();
      sharedPlayDelayMs = 200;
      const loadWas = zoneLoadPayloads.length;
      await fPlayBtn.click();
      await fPlayBtn.click({ force: true });
      for (let i = 0; i < 400 && zoneLoadPayloads.length === loadWas; i++) await page.waitForTimeout(20);
      await page.waitForTimeout(450); // (a second one would be here by now)
      sharedPlayDelayMs = 0;
      check(zoneLoadPayloads.length === loadWas + 1 && zoneLoadPayloads[loadWas]?.shuffle === undefined, `${at}: Following tile Play loads shared playlist into zone once (never forces shuffle=false)`);

      // Two quick Unfollows + library_changed WS redraw during delayed Unfollow neither drops nor revives tiles (`t 11` + `e 1`)
      let openDel, openPlGet, openFol;
      delBmGate = new Promise((r) => { openDel = r; });
      plGetGate = new Promise((r) => { openPlGet = r; });
      folGate = new Promise((r) => { openFol = r; });
      await page.evaluate(() => { window.__oldFol = document.querySelector('#plfollowed'); });
      await page.locator('#plfollowed .tile[data-followed="1"] [data-funfollow]').click();
      await page.locator('#plfollowed .tile[data-followed="2"] [data-funfollow]').click();
      sendWsEvent({ type: 'library_changed', library_rev: 2 });
      // Release DELETEs while GET /playlists + redraw GET /shared/following stay gated -> count drops to 2
      openDel();
      delBmGate = null;
      await page.waitForFunction((n) => document.querySelectorAll('#plfollowed .tile').length === n, 2);
      // Release GET /playlists, then let slow /shared/following complete with a changed answer while deletedSet stays applied
      openPlGet();
      plGetGate = null;
      await page.waitForTimeout(50);
      plChangedExtra = true;
      openFol();
      folGate = null;
      await page.locator('#plfollowed .tile[data-followed="0"]').waitFor();
      await page.locator('#plfollowed', { hasText: 'Fresh Arrival' }).waitFor();
      plChangedExtra = false;
      deletedBookmarkSet.clear();
      const folReplaced = await page.evaluate(() => document.querySelector('#plfollowed') !== window.__oldFol);
      check(
        folReplaced
        && await page.locator('#plfollowed .tile').count() === 3
        && deletedBookmarks.includes(`pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZG`)
        && deletedBookmarks.includes(`pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZH`),
        `${at}: two quick Unfollows + redraw replace #plfollowed cleanly with changed response and keep both unfollowed tiles gone`,
      );

      // 404 Shared page for bookmarked gone collection shows Unfollow & screenshot
      const delBefore404 = deletedBookmarks.length;
      await fx.go(page, `/shared/${KEY}/0035WKVKQDHZG`);
      await page.locator('[data-gone]').waitFor();
      await page.locator('#shunfollow').waitFor();
      await page.screenshot({ path: path.join(SHOTS, `${width}-shared-gone.png`), fullPage: true });
      await page.locator('#shunfollow').click();
      await page.locator('#shunfollow').waitFor({ state: 'detached' });
      check(deletedBookmarks[delBefore404] === `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZG`, `${at}: 404 page Unfollow sends exact post URI`);
      folMode = 'normal';

      // Shared page shows "Follow unavailable" + Retry recovery when GET /bookmarks fails,
      // and draws hero/Play/songs BEFORE gated /bookmarks & /tags answer (`e M4`)
      failBookmarksGet = true;
      await fx.go(page, `/shared/${KEY}/${SHARED_ID}`);
      await page.locator('#shfollow', { hasText: 'Follow unavailable' }).waitFor();
      failBookmarksGet = false;
      await page.locator('#shfollowRetry').click();
      await page.locator('#shfollow[aria-pressed]').waitFor();

      let openBmGate, openTagsGate;
      bmGate = new Promise((res) => { openBmGate = res; });
      tagsGate = new Promise((res) => { openTagsGate = res; });
      await fx.go(page, `/shared/${KEY}/${SHARED_ID}`);
      await page.locator('#main .hero h1', { hasText: 'Late Night Dubs' }).waitFor();
      await page.locator('#shplay').waitFor();
      await page.locator('#shsongs .srow').first().waitFor();
      check(await page.locator('#shfollow[aria-pressed]').count() === 0 && await page.locator('#shtags [data-shtag-open]').count() === 0, `${at}: /shared hero/Play/songs render while /bookmarks and /tags are still pending`);
      openBmGate();
      openTagsGate();
      bmGate = null;
      tagsGate = null;
      await page.locator('#shfollow[aria-pressed]').waitFor();
      await page.locator('#shtags [data-shtag-open="late-night"]').waitFor();

      // Multi-select "Add to collection…" counts left out songs without a link yet
      state.searchHits = [
        { kind: 'song', title: fx.track.title, subtitle: 'Sefa', track_id: 1, id: 'lib-1', uri: 'track:1', sources: ['library'] },
        { kind: 'song', title: 'Acid Unidentified', subtitle: 'Anon', track_id: null, id: null, uri: 'soundcloud:track:99', sources: ['soundcloud'] },
      ];
      if (mobile) await page.locator('#bottomnav [data-bnav="search"]').click();
      await page.locator('#search').fill('Acid');
      await page.locator('#search').press('Enter');
      await page.locator('#sresults [data-skind="song"] [data-selstart]').click();
      await page.locator('.selbar [data-sel="all"]').click();
      await page.locator('.selbar [data-sel="playlist"]').click();
      await page.locator('#pplist .list-row, #pplist button', { hasText: 'Midnight Ambient' }).first().click();
      await page.locator('#toast', { hasText: '1 song has no address yet and was left out.' }).waitFor();

      // Cached return with changed Following (`e M2`/`e M4`), plus leaving while /shared/following is slow (`e M1`)
      deletedBookmarkSet.clear();
      followed = true;
      folMode = 'normal';
      await fx.go(page, '/playlists');
      await page.locator('#plfollowed .tile[data-followed="0"]').waitFor();
      const homeNav = mobile ? '#bottomnav .bnav[data-bnav="home"]' : '.sidebar [data-view="home"]';
      const plNav = mobile ? '#bottomnav .bnav[data-bnav="playlists"]' : '.sidebar [data-view="playlists"]';
      await page.locator(homeNav).click();
      await page.waitForFunction(() => location.pathname !== '/playlists');
      folMode = 'mixed';
      uncheckedHeader = 3;
      folDelayMs = 400;
      await page.locator(plNav).click();
      await page.waitForFunction(() => location.pathname === '/playlists');
      // Cached single tile appears at once while refreshed answer is still delayed
      await page.locator('#plfollowed .tile[data-followed="0"]').waitFor();
      check(await page.locator('#pllist .tile[data-pl]').count() >= 1 && await page.locator('#plfollowed .tile').count() === 1, `${at}: back to Collections by the menu shows the tiles (cached Following + playlist tiles)`);
      folDelayMs = 0;
      await page.locator('#plfollowed .tile[data-followed="3"]').waitFor();
      check((await page.locator('#plfollowedBox .section-head').innerText()).includes('3 bookmarks couldn’t be checked yet'), `${at}: X-Unchecked-Bookmarks shows count on Following`);

      // Empty Following + X-Unchecked-Bookmarks still shows section & count (`e 2`)
      folMode = 'empty_unchecked';
      uncheckedHeader = 3;
      await fx.go(page, '/playlists');
      await page.locator('#plfollowedBox .section-head', { hasText: '3 bookmarks couldn’t be checked yet' }).waitFor();
      uncheckedHeader = 0;

      // Leaving Collections while slow /shared/following is in flight keeps the shared in-flight request across visits (`e low 3`)
      const reqCountBefore = folFreshFlags.length;
      let releaseSlowFol;
      folGate = new Promise((r) => { releaseSlowFol = r; });
      folMode = 'mixed';
      await fx.go(page, '/playlists');
      await page.locator('#flloading').waitFor();
      await page.locator(homeNav).click();
      await page.waitForFunction(() => location.pathname !== '/playlists');
      await page.locator(plNav).click();
      await page.waitForFunction(() => location.pathname === '/playlists');
      releaseSlowFol();
      folGate = null;
      await page.locator('#plfollowed .tile[data-followed="3"]').waitFor();
      check(folFreshFlags.length === reqCountBefore + 1, `${at}: leaving and returning joins in-flight followed request without duplicate fetch (${folFreshFlags.length - reqCountBefore})`);
      folMode = 'normal';

      // /tags Remove-everywhere respects `stays` counts & all-stays notice (`e 5`, `e low 5`), and Share & tag synced=false skips dialog (`e 4`)
      await fx.go(page, '/tags');
      await page.locator('[data-ytrow="mixedtag"]').waitFor();
      await page.locator('[data-ytrow="mixedtag"] [data-ytdel="mixedtag"]').click();
      await page.locator('dialog.dialog p').waitFor();
      const mixText = await page.locator('dialog.dialog p').innerText();
      check(/^Deletes the public tag #mixedtag from 1 item[;.]/.test(mixText) && /; 1 item on posts not in your collections stay\.$/.test(mixText), `${at}: Remove dialog counts removable (1) vs stays (1) (${mixText})`);
      await page.locator('dialog.dialog button', { hasText: 'Remove' }).click();
      // (#toast is always on the page, empty and see-through: wait for its words, not for the box)
      await page.waitForFunction(() => /item\)/.test(document.querySelector('#toast.show')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const delToast = await page.locator('#toast').innerText();
      check(/\(1 item\).*1 item left/.test(delToast), `${at}: Remove toast numbers match dialog (${delToast})`);
      await page.locator('[data-ytrow="postonly"] [data-ytdel="postonly"]').click();
      await page.locator('dialog.dialog p').waitFor();
      const postOnlyText = await page.locator('dialog.dialog p').innerText();
      check(/isn’t in your collections/.test(postOnlyText) && await page.locator('dialog.dialog button', { hasText: 'Remove' }).count() === 0, `${at}: all-stays tag shows notice instead of Remove action (${postOnlyText})`);
      await page.locator('dialog.dialog [data-ci="-1"]').click();

      // Nav away while /shared/following is in flight and return with SAME answer -> never stuck on Checking following... (`e 1`, `e M1`)
      // Reset followedCache by unfollowing+following on /shared while followedDrawn still holds [Late Night Dubs]
      await fx.go(page, `/shared/${KEY}/${SHARED_ID}`);
      await page.locator('#shfollow[aria-pressed="true"]').click();
      await page.locator('#shfollow[aria-pressed="false"]').waitFor();
      await page.locator('#shfollow').click();
      await page.locator('#shfollow[aria-pressed="true"]').waitFor();
      folDelayMs = 200;
      await fx.go(page, '/playlists');
      await page.locator('#flloading').waitFor();
      await fx.go(page, '/genres');
      await fx.go(page, '/playlists');
      await page.locator('#plfollowed [data-followed="0"]').waitFor({ timeout: 5000 });
      check(await page.locator('#plfollowed .tile').count() === 1 && await page.locator('#flloading').count() === 0, `${at}: nav away & back with same /shared/following answer does not leave Checking following... stuck`);
      folDelayMs = 0;

      // Return Collection c1 back to Private with synced:false Share&tag -> shows toast without opening dialog (`e 4`)
      await fx.go(page, '/playlist/c1');
      await page.locator('#plshare').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Make private' }).click();
      await page.locator('#plsyncnote', { hasText: 'Private' }).waitFor();
      check(await page.locator('#plvis').count() === 0, `${at}: Make private leaves no duplicate visibility pill`);
      await context.unroute('**/v1/playlists/c1/visibility');
      await context.route('**/v1/playlists/c1/visibility', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        visPayloads.push(b);
        pub = !!b.public;
        return r.fulfill({ json: { ...mkCol(pub), summary: { ...mkCol(pub).summary, visibility: pub ? 'public' : 'private', synced: false } } });
      });
      await page.locator('#pltag').click();
      await page.locator('dialog.dialog button', { hasText: 'Share & tag' }).click();
      await page.locator('#toast', { hasText: 'once your homeserver has it' }).waitFor();
      check(await page.locator('dialog.dialog #tdinput').count() === 0, `${at}: Share & tag when synced:false skips tag dialog and shows toast`);

      // Make private & Delete while public copy stays (x-public-kept) show info toasts, not error toasts (`l`, `e`)
      let keptOnC1 = false;
      await context.unroute('**/v1/playlists/c1/visibility');
      await context.route('**/v1/playlists/c1/visibility', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        visPayloads.push(b);
        pub = !!b.public;
        keptOnC1 = !pub;
        return r.fulfill({ json: { ...mkCol(pub), summary: { ...mkCol(pub).summary, visibility: pub ? 'public' : 'private', synced: pub, public_kept: keptOnC1 } } });
      });
      await context.unroute('**/v1/playlists/c1');
      await context.route('**/v1/playlists/c1', async (r) => {
        if (r.request().method() === 'DELETE') {
          return r.fulfill({
            status: 204,
            headers: { 'x-public-kept': '1', 'access-control-expose-headers': 'x-public-kept' },
            body: '',
          });
        }
        return r.fulfill({ json: { ...mkCol(pub), summary: { ...mkCol(pub).summary, visibility: pub ? 'public' : 'private', synced: !keptOnC1, public_kept: keptOnC1 } } });
      });
      // Make public cleanly first, verify untagged public collection shows "No tags yet", then Make private with public_kept: true
      pub = true;
      keptOnC1 = false;
      plTags = [];
      await fx.go(page, '/playlist/c1');
      await page.locator('#pltags', { hasText: 'No tags yet' }).waitFor({ timeout: 3000 }).catch(() => {});
      check(await page.locator('#plvis').count() === 0 && /No tags yet/.test(await page.locator('#pltags').textContent()), `${at}: public collection with no tags shows No tags yet without duplicate visibility pill`);
      await page.locator('#plshare').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Make private' }).click();
      await page.locator('#toast', { hasText: /public copy goes/ }).waitFor();
      await page.locator('#main p[role="status"]', { hasText: /Private on this node; the public copy goes on the next sync/ }).waitFor();
      const visKeptOk = await page.evaluate(() => {
        const t = document.getElementById('toast');
        const note = document.querySelector('#main p[role="status"]')?.textContent || '';
        return !!t && /public copy goes/.test(t.textContent || '') && !t.classList.contains('error')
          && /Private on this node; the public copy goes on the next sync/.test(note);
      });
      check(visKeptOk, `${at}: Make private while the public copy is still there says so, not as an error`);
      // Delete collection returns x-public-kept: 1 -> toast without error class
      check(!(await page.locator('#pldel').count()), `${at}: no Delete button beside Play`);
      await page.locator('#plmore').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Delete collection' }).click();
      await page.locator('dialog.dialog button', { hasText: 'Delete' }).click();
      await page.locator('#toast', { hasText: /^Deleted “Midnight Ambient”; its public copy goes on the next sync/ }).waitFor();
      const delKeptOk = await page.evaluate(() => {
        const t = document.getElementById('toast');
        return !!t && /^Deleted “Midnight Ambient”; its public copy goes on the next sync/.test(t.textContent || '') && !t.classList.contains('error');
      });
      check(delKeptOk, `${at}: Delete with x-public-kept says so, not as an error`);
      await context.unroute('**/v1/playlists/c1');
      await context.route('**/v1/playlists/c1', async (r) => r.fulfill({ json: mkCol(pub) }));

      // Following 422 newer-version pill ("Can't be read") + focus preserved by link across redraw + Unfollow during held read
      await context.unroute('**/v1/shared/following*');
      let folOrder = 0;
      let heldFolGate = null;
      let notifyFolAsked = null;
      const rowC = { user: KEY, id: '0035WKVKQDHZY', link: `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZY`, name: 'Offline Set', items: 0, covers: [], updated_at: 0, gone: false, note: 'Their homeserver didn’t answer' };
      const rowB = { user: KEY, id: '0035WKVKQDHZV', link: `pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZV`, name: 'Future v2', items: 0, covers: [], updated_at: 0, gone: false, note: 'This collection uses a newer version this node can’t read yet' };
      await context.route('**/v1/shared/following*', async (r) => {
        const rows = (folOrder === 0 ? [rowC, rowB] : [rowB, rowC]).filter((x) => !deletedBookmarkSet.has(x.link));
        if (notifyFolAsked) { const fn = notifyFolAsked; notifyFolAsked = null; fn(); }
        if (heldFolGate) await heldFolGate;
        return r.fulfill({ json: rows });
      });
      await fx.go(page, '/playlists');
      await page.locator('#plfollowed [data-followed="1"] .t', { hasText: 'Future v2' }).waitFor();
      check((await page.locator('#plfollowed [data-followed="1"] .tile-pill').textContent()).trim() === 'Can’t be read', `${at}: 422 newer-version collection shows Can’t be read pill`);
      await page.locator('#plfollowed [data-funfollow="1"]').focus();
      folOrder = 1;
      sendWsEvent({ type: 'library_changed', library_rev: 99 });
      await page.waitForFunction(() => document.querySelector('#plfollowed .tile .t')?.textContent === 'Future v2');
      const keptFocus = await page.evaluate(() => {
        const a = document.activeElement;
        return !!(a && a.matches('[data-funfollow]') && a.closest('.tile')?.querySelector('.t')?.textContent === 'Future v2');
      });
      check(keptFocus, `${at}: focus on Unfollow stays on the same collection after a redraw`);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('#plfollowed .tile').length === 1);
      check(
        await page.evaluate(() => {
          const a = document.activeElement;
          return a && !a.matches('[data-funfollow]');
        }),
        `${at}: clicking Unfollow moves focus to remaining tile or #plnew, never another Unfollow button`,
      );

      // Re-seed two unfollowable followed rows, hold next /shared/following refresh while pressing Unfollow
      deletedBookmarkSet.delete(rowB.link);
      deletedBookmarkSet.delete(rowC.link);
      folOrder = 0;
      await fx.go(page, '/genres');
      await fx.go(page, '/playlists');
      await page.locator('#plfollowed [data-followed="1"]').waitFor();
      await page.locator(homeNav).click();
      await page.waitForFunction(() => location.pathname !== '/playlists');
      let releaseHeldFol;
      heldFolGate = new Promise((res) => { releaseHeldFol = res; });
      const folWasAsked = new Promise((res) => { notifyFolAsked = res; });
      await page.locator(plNav).click();
      await page.waitForFunction(() => location.pathname === '/playlists');
      await page.locator('#plfollowed [data-followed="1"]').waitFor();
      await folWasAsked;
      await page.locator('#plfollowed [data-funfollow="0"]').click();
      await page.waitForFunction(() => document.querySelectorAll('#plfollowed .tile').length === 1);
      releaseHeldFol();
      heldFolGate = null;
      await page.waitForTimeout(200);
      const stayedGone = await page.evaluate((cLink) => {
        const tiles = [...document.querySelectorAll('#plfollowed .tile')];
        return tiles.length === 1 && !tiles.some((t) => t.dataset.link === cLink);
      }, rowC.link);
      check(stayedGone, `${at}: Unfollow while Following is still being read`);

      // Duplicate makes a copy
      await fx.go(page, `/shared/${KEY}/${SHARED_ID}`);
      await page.locator('#shcopy').click();
      await page.waitForFunction(() => location.pathname === '/playlist/c-dup');
      check(dupPayloads.length === 1, `${at}: Duplicate calls duplicate endpoint`);

      // 4. Add to collection… from Song row, Item hero ⋯, Album row ⋯, Queue ⋯, and Now playing ⋯
      await fx.go(page, '/song/lib-1');
      await page.locator('#imore').waitFor();
      await page.locator('#imore').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).waitFor();
      await page.keyboard.press('Escape');

      await fx.go(page, '/album/lib-7');
      await page.locator('#main .srow [data-smore]').first().waitFor();
      await page.locator('#main .srow [data-smore]').first().click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).waitFor();
      await page.keyboard.press('Escape');

      await fx.go(page, '/tracks');
      await page.locator('.track [data-act="more"]').first().waitFor();
      await page.locator('.track [data-act="more"]').first().click({ force: true });
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).click();
      const addedBefore = addedToCol.length;
      await Promise.all([
        page.waitForRequest((r) => /\/v1\/playlists\/c1\/items$/.test(r.url()) && r.method() === 'POST', { timeout: 5000 }),
        page.locator('#pplist .list-row, #pplist button', { hasText: 'Midnight Ambient' }).first().click(),
      ]);
      check(addedToCol.length > addedBefore && addedToCol.some((p) => (p.track_ids && p.track_ids.includes(1)) || (p.uris && p.uris.includes(fx.SONG))), `${at}: Add to collection… works from song row menu`);

      // Check Queue ⋯ menu: streaming URI offers & presses Add to collection…, raw soundcloud:track: URI hides it
      await fx.go(page, '/queue');
      await page.locator('.qmore').nth(1).waitFor();
      const qBefore = addedToCol.length;
      await page.locator('.qmore').nth(1).click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).click();
      await page.locator('#pplist .list-row, #pplist button', { hasText: 'Midnight Ambient' }).first().click();
      for (let i = 0; i < 400 && addedToCol.length === qBefore; i++) await page.waitForTimeout(20);
      check(addedToCol.length === qBefore + 1 && Array.isArray(addedToCol[qBefore]?.uris) && addedToCol[qBefore].uris.length === 1, `${at}: Add to collection… from streamed Queue row sends uri (${JSON.stringify(addedToCol[qBefore])})`);

      await page.locator('.qmore').nth(2).click();
      await page.locator('.popover.menu:not([hidden])').waitFor();
      check(await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).count() === 0, `${at}: unidentified soundcloud:track: queue item hides Add to collection…`);
      await page.keyboard.press('Escape');

      // Now playing #npmore offers Add to collection… and sends POST /playlists/c1/items with track_ids
      const npBefore = addedToCol.length;
      await page.locator('#np .np-art').click();
      await page.locator('#nowplaying:not([hidden])').waitFor();
      await page.locator('#npmore').waitFor();
      await page.locator('#npmore').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).click();
      await Promise.all([
        page.waitForRequest((r) => /\/v1\/playlists\/c1\/items$/.test(r.url()) && r.method() === 'POST', { timeout: 5000 }),
        page.locator('#pplist .list-row, #pplist button', { hasText: 'Midnight Ambient' }).first().click(),
      ]);
      check(addedToCol.length > npBefore && Array.isArray(addedToCol[npBefore]?.track_ids) && addedToCol[npBefore].track_ids.includes(1), `${at}: Add to collection… from Now playing sends track_ids ([1])`);
      await page.keyboard.press('Escape');

      check(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), `${at}: Queue no horizontal overflow (${width}px)`);
      check(state.errors.length === 0, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      await context.close();
    }

    // Listener view at 1280, 412, and 360 px: + New hides Import while offering From tags/queue, shows Smart collections, Following & hs notice
    for (const [lW, lMob] of [[1280, false], [412, true], [360, true]]) {
      const { page, context, state: lState } = await fx.create(browser, lW, {
        mobile: lMob,
        role: 'listener',
        fixtures: {
          '/me/homeserver': { body: { connected: true, lost: false, pending: 0, stale: false } },
          '/shared/following': { body: [{ user: KEY, id: SHARED_ID, link: SHARED_LINK, name: 'Late Night Dubs', items: 2, covers: [], updated_at: 200, gone: false }] },
          '/playlists/l1': { body: { summary: { ...fx.summary, id: 'l1', name: 'Listener Mix', visibility: 'private', synced: false, public_kept: true }, playlist: { name: 'Listener Mix', items: [], updated_at: 100 }, tracks: [], entries: [], local_tracks: [] } },
        },
        collections: [{ ...fx.summary, id: 'l1', name: 'Listener Mix', synced: false, public_kept: true }],
      });
      await fx.go(page, '/playlists');
      await page.locator('#pllist .tile[data-pl="l1"]').waitFor();
      await page.locator('#plfollowed .tile[data-followed="0"]').waitFor();
      { const lSub = await page.locator('#pllist .tile[data-pl="l1"] .a').innerText(); check(/not synced yet/.test(lSub) && !/waiting/.test(lSub), `listener ${lW}px: unsynced collection says not synced yet (${lSub})`); }
      check(await page.locator('#smartnew').count() === 1, `listener ${lW}px: Smart collections section shown`);
      await page.locator('#plnew').click();
      const lMenu = await page.locator('.popover.menu:not([hidden])').innerText();
      check(/Empty collection/.test(lMenu) && /From tags/.test(lMenu) && /From the queue/.test(lMenu) && /Open shared link/.test(lMenu) && !/Import/.test(lMenu), `listener ${lW}px: New menu hides Import (${lMenu})`);
      await page.keyboard.press('Escape');
      if (lW === 1280) {
        await fx.go(page, '/playlist/l1');
        await page.locator('#main p[role="status"]', { hasText: /public copy goes once your homeserver answers/ }).waitFor();
        check(true, 'listener Make private while the public copy is still there says so on the page');
      }
      check(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), `listener ${lW}px: no horizontal overflow`);
      check(lState.errors.length === 0, `listener ${lW}px: no page errors (${JSON.stringify(lState.errors)})`);
      await context.close();
    }

    // Owner "waiting" only shown when signed in with Pubky, and appears before description; 404 Unfollow retry (`e M3`/`e Low 1,4`)
    {
      let signedPubky = false;
      let failBookmarksOnce = true;
      const { page, context, state: oState } = await fx.create(browser, 1280, {
        mobile: false,
        role: 'owner',
        fixtures: {
          '/shared/following': { body: [] },
        },
        collections: [{ ...fx.summary, id: 'ow1', name: 'Owner Unsynced', description: 'Notes here', synced: false }],
      });
      await context.route('**/v1/pubky', (r) => r.fulfill({ json: { user: signedPubky ? KEY : null, sync: { running: false } } }));
      await context.route(`**/v1/shared/${KEY}/playlists/0035WKVKQDHZG`, (r) => r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) }));
      await context.route('**/v1/bookmarks*', (r) => {
        const m = r.request().method();
        if (m === 'DELETE') return r.fulfill({ json: { bookmarked: false } });
        if (failBookmarksOnce) {
          failBookmarksOnce = false;
          return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'bookmarks failed' }) });
        }
        return r.fulfill({ json: { tracks: [], albums: [], artists: [], posts: [`pubky://${KEY}/pub/social/v1/posts/0035WKVKQDHZG`], uris: [], other: [] } });
      });

      await fx.go(page, '/playlists');
      await page.locator('#pllist .tile[data-pl="ow1"]').waitFor();
      await page.waitForTimeout(150);
      const subSignedOut = await page.locator('#pllist .tile[data-pl="ow1"] .a').innerText();
      check(!/waiting|not synced/.test(subSignedOut), `owner signed out hides not synced yet (${subSignedOut})`);

      signedPubky = true;
      await fx.go(page, '/playlists');
      await page.locator('#pllist .tile[data-pl="ow1"] .a', { hasText: 'not synced yet' }).waitFor();
      const subSignedIn = await page.locator('#pllist .tile[data-pl="ow1"] .a').innerText();
      check(/not synced yet\s*·\s*Notes here/.test(subSignedIn), `owner signed in puts not synced yet before description (${subSignedIn})`);

      await fx.go(page, `/shared/${KEY}/0035WKVKQDHZG`);
      await page.locator('#shunfollowRetry').waitFor();
      await page.locator('#shunfollowRetry').click();
      await page.locator('#shunfollow').waitFor();
      await page.locator('#shunfollow').click();
      await page.locator('#shunfollow').waitFor({ state: 'detached' });
      check(oState.errors.length === 0, `owner retry: no page errors (${JSON.stringify(oState.errors)})`);
      await context.close();
    }

    // Now playing note matches real track identity (no canonical check bug) and New collection list fetch does not revive a deleted collection
    {
      const matchedNp = { ...fx.track, id: 101, title: 'Matched NP', canonical: [{ kind: 'recording', mbid: fx.track.mbid }] };
      const unmatchedNp = { ...fx.track, id: 102, title: 'Unmatched NP', mbid: null, canonical_uri: null, canonical: [] };
      const colKeep = { ...fx.summary, id: 'c-keep', name: 'Keep One', items: 1 };
      const colDel = { ...fx.summary, id: 'c-del', name: 'Drop While Busy', items: 1 };
      let cols = [colKeep, colDel];
      let gateNextGet = false;
      let relStaleGet = null;
      let staleGetHit = false;
      let delDone = false;
      let sendNpWs = () => {};
      const npZone = (tid, title) => ({
        ...ZONES[0],
        queue: [{ uri: `track:${tid}`, title, artist: 'Sefa', duration_ms: 240000, image: null }],
        now_playing: { uri: `track:${tid}`, item: { uri: `track:${tid}`, title, artist: 'Sefa', duration_ms: 240000, image: null }, position_ms: 1000, length_ms: 240000 },
      });
      const { page, context, state: rState } = await fx.create(browser, 1280, {
        mobile: false,
        role: 'owner',
        zone: 'kitchen',
        tracks: [matchedNp, unmatchedNp],
        fixtures: {
          '/pubky': { body: { user: KEY, sync: { running: false } } },
          '/me': { body: { role: 'owner', key: KEY, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks'] } },
          '/shared/following': { body: [] },
          '/zones': { body: [npZone(101, 'Matched NP')] },
          '/library/tracks/101': { body: matchedNp },
          '/library/tracks/102': { body: unmatchedNp },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        sendNpWs = (ev) => { try { ws.send(JSON.stringify(ev)); } catch {} };
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [npZone(101, 'Matched NP')] }));
      });
      await context.route('**/v1/library/tracks/103', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'read failed' }) }));
      await context.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'POST') {
          const b = JSON.parse(r.request().postData() || '{}');
          const created = { ...fx.summary, id: `c-${cols.length + 1}`, name: b.name || 'New', items: 1 };
          cols = [...cols, created];
          if (b.name === 'Race New') gateNextGet = true;
          return r.fulfill({ json: { summary: created, playlist: { ...created, items: [] }, tracks: [], entries: [], local_tracks: [] } });
        }
        const snap = cols.slice();
        if (gateNextGet) {
          gateNextGet = false;
          staleGetHit = true;
          await new Promise((res) => { relStaleGet = res; });
        }
        return r.fulfill({ json: snap });
      });
      await context.route('**/v1/playlists/c-del', async (r) => {
        if (r.request().method() === 'DELETE') {
          cols = cols.filter((c) => c.id !== 'c-del');
          delDone = true;
          return r.fulfill({ json: { ok: true } });
        }
        return r.fulfill({ json: { summary: colDel, playlist: { ...colDel, items: [] }, tracks: [], entries: [], local_tracks: [] } });
      });
      const npCreateFrom = async (name) => {
        await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
        await page.locator('#np .np-art').click();
        await page.locator('#nowplaying:not([hidden])').waitFor();
        await page.locator('#npmore').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).click();
        await page.locator('dialog[open] #ppq').fill(name);
        await page.locator('dialog[open] [data-ppnew]').click();
      };
      await fx.go(page, '/tracks');
      await npCreateFrom('Matched From NP');
      await page.waitForFunction(() => /Created “Matched From NP”/.test(document.querySelector('#toast')?.textContent || ''));
      const matchedToast = (await page.locator('#toast').innerText()).trim();
      check(!/stays on this node/.test(matchedToast), `Now playing matched song shows no node-only note (${matchedToast})`);
      await page.keyboard.press('Escape');

      sendNpWs({ type: 'zone', seq: 1, state: npZone(102, 'Unmatched NP') });
      await page.locator('#np .np-title', { hasText: 'Unmatched NP' }).waitFor();
      await npCreateFrom('Unmatched From NP');
      await page.waitForFunction(() => /Created “Unmatched From NP”/.test(document.querySelector('#toast')?.textContent || ''));
      const unmatchedToast = (await page.locator('#toast').innerText()).trim();
      check(/stays on this node/.test(unmatchedToast), `Now playing unmatched song shows node-only note (${unmatchedToast})`);
      await page.keyboard.press('Escape');

      sendNpWs({ type: 'zone', seq: 2, state: npZone(103, 'Unreadable NP') });
      await page.locator('#np .np-title', { hasText: 'Unreadable NP' }).waitFor();
      await npCreateFrom('Unreadable From NP');
      await page.waitForFunction(() => /Created “Unreadable From NP”/.test(document.querySelector('#toast')?.textContent || ''));
      const unreadableToast = (await page.locator('#toast').innerText()).trim();
      check(!/stays on this node/.test(unreadableToast), `Now playing unreadable song shows no node-only note (${unreadableToast})`);
      await page.keyboard.press('Escape');

      await fx.go(page, '/playlists');
      await page.locator('#pllist .tile[data-pl="c-del"]').waitFor();
      await npCreateFrom('Race New');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      await page.locator('#nowplaying .np-head button, #npclose').first().click().catch(() => {});
      await page.waitForTimeout(30);
      if (await page.locator('#nowplaying:not([hidden])').count()) await page.keyboard.press('Escape');
      const endGate = Date.now() + 5000;
      while (!staleGetHit && Date.now() < endGate) await page.waitForTimeout(20);
      check(staleGetHit, 'race setup: stale GET /playlists after New collection is in flight');
      await page.locator('#pllist .tile[data-pl="c-del"]').click();
      await page.locator('#plmore').waitFor();
      await page.locator('#plmore').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Delete collection' }).click();
      await page.locator('dialog.dialog button', { hasText: 'Delete' }).click();
      await page.waitForFunction(() => location.pathname === '/playlists');
      await page.locator('#pllist .tile[data-pl="c-keep"]').waitFor();
      await page.waitForTimeout(100);
      if (relStaleGet) relStaleGet();
      await page.waitForTimeout(250);
      await page.locator('#np .np-art').click();
      await page.locator('#nowplaying:not([hidden])').waitFor();
      await page.locator('#npmore').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).click();
      await page.locator('dialog[open] #pplist [data-ppi]').first().waitFor();
      const pickerNames = await page.locator('dialog[open] #pplist .name').allTextContents();
      check(delDone && !pickerNames.includes('Drop While Busy') && pickerNames.includes('Race New'), `delete during New collection list fetch does not revive deleted collection (${pickerNames.join(' | ')})`);
      check(rState.errors.length === 0, `np/delete race: no page errors (${JSON.stringify(rState.errors)})`);
      await context.close();
    }

    // Layout > Phone with a mouse: Play sits in the cover's corner at its full 44 px, on your own covers as on smart and followed ones
    for (const width of [360, 412, 1280]) {
      const at = `phone layout with a mouse, ${width}px`;
      const { page, context } = await fx.create(browser, width, {
        role: 'owner',
        fixtures: {
          '/shared/following': { body: [{ link: SHARED_LINK, user: KEY, id: SHARED_ID, name: 'Late Night Dubs', by: 'Rhea', items: 1, covers: [] }] },
          '/smart': { body: [{ id: 's1', name: '#ambient', reach: 'all', tags: ['ambient'], rules: [], matches: 'all', sort: 'random', limit: 50 }] },
        },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
      });
      await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
      await fx.go(page, '/playlists');
      const plays = ['[data-plplay]', '[data-splay]', '[data-fplay]'];
      for (const sel of plays) await page.locator(`#main .tile ${sel}`).first().waitFor(); // (all three lists are drawn)
      for (const sel of plays) {
        const b = page.locator(`#main .tile ${sel}`).first();
        const m = await b.evaluate((el) => { const p = el.getBoundingClientRect(); const c = el.closest('.art').getBoundingClientRect(); return [c.right - p.right, c.bottom - p.bottom, p.width, p.height].map((v) => Math.round(v)).join(); });
        check(m === '8,8,44,44', `${at}: Play ${sel} is 8 px from the cover's corner and 44 px (right, bottom, width, height: ${m})`);
      }
      await context.close();
    }

    // New › Empty collection… and From the queue…: the new collection is in Add to collection… at once, the list isn't read for it
    {
      const { page, context, state: kState } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'kitchen',
        fixtures: { '/zones': { body: ZONES }, '/zones/kitchen/queue': { body: ZONES[0].queue }, '/shared/following': { body: [] } },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      const kept = (id, name) => ({ ...fx.summary, id, name, items: 0 });
      for (const [id, name] of [['k1', 'Kept empty'], ['k2', 'Kept queue']]) await context.route(`**/v1/playlists/${id}`, (r) => r.fulfill({ json: { summary: kept(id, name), playlist: { name, items: [], created_at: 1, updated_at: 2 }, tracks: [], entries: [], local_tracks: [] } }));
      await context.route('**/v1/playlists', (r) => (r.request().method() === 'POST' ? r.fulfill({ json: { summary: kept('k1', 'Kept empty') } }) : r.fallback()));
      await context.route('**/v1/playlists/from-queue', (r) => r.fulfill({ json: { skipped: [], playlist: { summary: kept('k2', 'Kept queue') } } }));
      for (const [item, name, id] of [['Empty collection', 'Kept empty', 'k1'], ['From the queue', 'Kept queue', 'k2']]) {
        await fx.go(page, '/playlists');
        await page.locator('#pllist .tile[data-pl="own1"]').waitFor();
        await page.locator('#plnew').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: item }).click();
        await page.locator('dialog.dialog input').fill(name);
        await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
        await page.waitForFunction((at) => location.pathname === at, `/playlist/${id}`);
        await page.locator('#np .np-art').click();
        await page.locator('#nowplaying:not([hidden])').waitFor();
        await page.locator('#npmore').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).click();
        await page.locator('dialog[open] #pplist [data-ppi]').first().waitFor();
        const names = await page.locator('dialog[open] #pplist .name').allTextContents();
        check(names.includes(name) && names.includes('Own One'), `${item}…: the new collection is in Add to collection… at once (${names.join(' | ')})`);
      }
      check(kState.errors.length === 0, `kept collections: no page errors (${JSON.stringify(kState.errors)})`);
      await context.close();
    }

    // New › From the queue… while the chosen speaker isn't there: said at once, with the speakers to pick from, no name asked for
    {
      const { page, context, state: qState } = await fx.create(browser, 412, {
        mobile: true,
        role: 'owner',
        zone: 'attic',
        fixtures: { '/zones': { body: ZONES }, '/zones/kitchen/queue': { body: ZONES[0].queue }, '/shared/following': { body: [] } },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
      });
      await context.addInitScript(() => localStorage.setItem('pm.zoneName', 'Attic'));
      const saves = [];
      await context.route('**/v1/playlists/from-queue', (r) => { saves.push(1); return r.fulfill({ json: { skipped: [], playlist: { summary: { ...fx.summary, id: 'q1', name: 'From queue' } } } }); });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      await fx.go(page, '/playlists');
      await page.locator('#zonebtn', { hasText: 'unavailable' }).waitFor({ state: 'attached' });
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).click();
      const what = await page.waitForFunction(() => (document.querySelector('dialog[open]') ? 'dialog' : document.querySelector('#zonepop:not([hidden]) [data-zone="kitchen"]') ? 'speakers' : null)).then((h) => h.jsonValue());
      check(what === 'speakers' && saves.length === 0, `From the queue… with the speaker gone opens the speakers, no name dialog (${what})`);
      await page.waitForFunction(() => /isn’t available right now/.test(document.querySelector('#toast.show')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      check(/isn’t available right now/.test(await page.locator('#toast').innerText()), 'From the queue… with the speaker gone says so');
      check(qState.errors.length === 0, `From the queue…, speaker gone: no page errors (${JSON.stringify(qState.errors)})`);
      await context.close();
    }

    // Queue ⋯ › Add to collection… on a removed library song (404, also when the page has kept it from an earlier press) says it
    // isn't in the library and opens no picker, and navigating away while Add to collection… reads leaves no picker or menu over the next page
    {
      const { page, context, state: gState } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'kitchen',
        tracks: [fx.track],
        fixtures: {
          '/zones': { body: ZONES },
          '/zones/kitchen/queue': { body: ZONES[0].queue },
          '/shared/following': { body: [] },
        },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      // The song is still there: Add to collection… in Now playing reads it (trackCheck, which a queue row's ⋯ only runs for a
      // song it can't read), keeps it in state.trackCache and then opens the picker. No page load from here on (fx.go is one):
      // it would empty that, and no kept song could be trusted by mistake
      await fx.go(page, '/queue');
      await page.locator('#main [data-qmore="0"]').waitFor();
      await page.locator('#np .np-art').click();
      await page.locator('#nowplaying:not([hidden])').waitFor();
      await page.locator('#npmore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).click();
      await page.locator('dialog[open] #pplist [data-ppi]').first().waitFor();
      await page.keyboard.press('Escape');
      await page.locator('dialog[open]').waitFor({ state: 'detached' });
      await page.locator('#npclose').click();
      await page.locator('#nowplaying').waitFor({ state: 'hidden' });
      // Removed on the node: no library_changed is sent, as when it hasn't reached the page yet
      gState.fixtures['/library/tracks/1'] = { status: 404, body: { error: 'no track 1' } };
      await page.locator('#main [data-qmore="0"]').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).click();
      await page.waitForFunction(() => /isn’t in the library any more/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      const goneState = await page.evaluate(() => ({ toast: document.querySelector('#toast')?.textContent || '', dialogs: document.querySelectorAll('dialog[open]').length }));
      check(/isn’t in the library any more/.test(goneState.toast) && goneState.dialogs === 0, `Queue Add to collection… on 404 song warns and opens no picker (${JSON.stringify(goneState)})`);
      await page.keyboard.press('Escape').catch(() => {});

      // Now playing ⋯ › Add to collection… on a removed library song (404) warns and opens no picker
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.locator('#np .np-art').click();
      await page.locator('#nowplaying:not([hidden])').waitFor();
      await page.locator('#npmore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).waitFor();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).click();
      await page.waitForFunction(() => /isn’t in the library any more/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      const npGoneState = await page.evaluate(() => ({ toast: document.querySelector('#toast')?.textContent || '', dialogs: document.querySelectorAll('dialog[open]').length }));
      check(/isn’t in the library any more/.test(npGoneState.toast) && npGoneState.dialogs === 0, `Now playing Add to collection… on 404 song warns and opens no picker (${JSON.stringify(npGoneState)})`);
      check(gState.errors.length === 0, `Queue/NP Add to collection… 404: no page errors (${JSON.stringify(gState.errors)})`);
      await context.close();
    }

    // Navigating away while pickTrackCollection reads GET /playlists opens no picker over the next page
    {
      const plHold = fx.held();
      const { page, context, state: pState } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'kitchen',
        fixtures: {
          '/zones': { body: ZONES },
          '/zones/kitchen/queue': { body: ZONES[0].queue },
          '/shared/following': { body: [] },
        },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
        delay: (v, m) => (v === '/playlists' && m === 'GET' ? plHold.wait : 0),
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      await fx.go(page, '/queue');
      await page.locator('#main [data-qmore="0"]').waitFor();
      await page.locator('#main [data-qmore="0"]').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).waitFor();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).click();
      await page.locator('.nav-item[data-view="library"]').click();
      await page.waitForFunction(() => location.pathname === '/library', null, { timeout: 5000 });
      await fx.landed(page, /\/v1\/playlists$/, plHold.go);
      const afterNav = await page.evaluate(() => ({ path: location.pathname, dialogs: document.querySelectorAll('dialog[open]').length }));
      check(afterNav.path === '/library' && afterNav.dialogs === 0, `Navigating away while Queue Add to collection… reads opens no picker over Library (${JSON.stringify(afterNav)})`);
      check(pState.errors.length === 0, `Queue Add to collection… nav: no page errors (${JSON.stringify(pState.errors)})`);
      await context.close();
    }

    // Closing Now playing while pickTrackCollection reads GET /playlists opens no picker over the underlying page
    {
      const npHold = fx.held();
      const { page, context, state: npState } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'kitchen',
        fixtures: {
          '/zones': { body: ZONES },
          '/zones/kitchen/queue': { body: ZONES[0].queue },
          '/shared/following': { body: [] },
        },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
        delay: (v, m) => (v === '/playlists' && m === 'GET' ? npHold.wait : 0),
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      await fx.go(page, '/tracks');
      await page.locator('#np .np-art').click();
      await page.locator('#nowplaying:not([hidden])').waitFor();
      await page.locator('#npmore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).waitFor();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).click();
      await page.locator('#npclose').click();
      await page.waitForFunction(() => document.querySelector('#nowplaying')?.hidden === true, null, { timeout: 5000 });
      await fx.landed(page, /\/v1\/playlists$/, npHold.go);
      const afterClose = await page.evaluate(() => ({ path: location.pathname, npHidden: !!document.querySelector('#nowplaying')?.hidden, dialogs: document.querySelectorAll('dialog[open]').length }));
      check(afterClose.path === '/tracks' && afterClose.npHidden && afterClose.dialogs === 0, `Closing Now playing while Add to collection… reads opens no picker over Songs (${JSON.stringify(afterClose)})`);
      check(npState.errors.length === 0, `Now playing close Add to collection… nav: no page errors (${JSON.stringify(npState.errors)})`);
      await context.close();
    }

    // Navigating away while itemMenu reads /playlists opens no menu over the next page
    {
      const { page, context, state: mState } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [fx.track],
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
      });
      const plHold = fx.held();
      mState.delay = (v, m) => (v === '/playlists' && m === 'GET' ? plHold.wait : 0);
      await fx.go(page, '/album/lib-7');
      await page.locator('#isongs [data-smore="0"]').waitFor();
      await page.locator('#isongs [data-smore="0"]').click();
      await page.locator('.nav-item[data-view="library"]').click();
      await page.waitForFunction(() => location.pathname === '/library', null, { timeout: 5000 });
      await fx.landed(page, /\/v1\/playlists$/, plHold.go);
      const afterMenu = await page.evaluate(() => ({ path: location.pathname, menus: document.querySelectorAll('.popover.menu:not([hidden])').length }));
      check(afterMenu.path === '/library' && afterMenu.menus === 0, `Navigating away while itemMenu reads /playlists opens no menu over Library (${JSON.stringify(afterMenu)})`);
      check(mState.errors.length === 0, `itemMenu nav guard: no page errors (${JSON.stringify(mState.errors)})`);
      await context.close();
    }

    // The same page drawn again (a late play-from answer) while a song's ⋯ reads /playlists: its menu still opens, on a desktop beside the song's new ⋯
    for (const w of [1280, 390]) {
      const plHold = fx.held(); const pfHold = fx.held();
      // (two songs of one name, the other way round on the new page: the menu goes to the song, not to its name or place)
      const two = (order) => { const t = [fx.track, { ...fx.track2, title: fx.track.title }]; return { body: { ...fx.detail2, playlist: { ...fx.detail2.playlist, items: order.map((k) => fx.detail2.playlist.items[k]) }, tracks: order.map((k) => t[k]), entries: order.map((k) => fx.detail2.entries[k]) } }; };
      const { page, context, state: rState } = await fx.create(browser, w, {
        role: 'owner', mobile: w < 600, tracks: [fx.track], collections: [], // (with none kept the list is read at each press)
        fixtures: { '/playlists/c1': two([0, 1]) },
        delay: (v, m) => (v === '/playlists/c1/play-from' ? pfHold.wait : v === '/playlists' && m === 'GET' && rState.holdList ? plHold.wait : 0),
      });
      await fx.go(page, '/playlist/c1');
      await page.locator('#plsongs [data-smore="0"]').waitFor();
      rState.holdList = true;
      const reads = () => rState.hits.filter((h) => h.v === '/playlists' && h.m === 'GET').length; const before = reads();
      await page.evaluate(() => { window.oldMore = document.querySelector('#plsongs [data-smore="0"]'); });
      await page.locator('#plsongs [data-smore="0"]').click();
      for (let i = 0; i < 100 && reads() === before; i++) await page.waitForTimeout(50);
      rState.fixtures['/playlists/c1'] = two([1, 0]);
      pfHold.go();
      const redrawn = await page.waitForFunction(() => !window.oldMore.isConnected && !!document.querySelector('#plsongs [data-smore="0"]'), null, { timeout: 15000 }).then(() => true, () => false);
      const early = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden);
      plHold.go();
      const opened = await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor({ timeout: 15000 }).then(() => true, () => false);
      // (gap: below its ⋯, or above it where the window has no room below)
      const at = await page.evaluate(() => {
        const m = document.querySelector('.popover.menu').getBoundingClientRect(); const more = document.querySelector('#plsongs .srow[data-tid="1"] [data-smore]'); const b = more.getBoundingClientRect();
        return { place: more.dataset.smore, right: Math.round(m.right - b.right), gap: Math.round(Math.max(m.top - b.bottom, b.top - m.bottom)), sheet: document.querySelector('.popover.menu').classList.contains('sheet') };
      });
      check(reads() > before && redrawn && !early && opened && at.place === '1' && (w < 600 ? at.sheet : Math.abs(at.right) <= 8 && at.gap >= 0 && at.gap <= 12), `${w}px: a song's ⋯ opens its menu${w < 600 ? ' (a sheet, it has no place)' : ' beside that song'} although the page was drawn again meanwhile (${JSON.stringify({ asked: reads() - before, redrawn, early, opened, ...at })})`);
      check(rState.errors.length === 0, `${w}px ⋯ over a redraw: no page errors (${JSON.stringify(rState.errors)})`);
      await context.close();
    }

    // Equal rows & section boundaries in liveMore, plus #plmore redraw while itemMenu reads /playlists
    {
      const plHold = fx.held(); const pfHold = fx.held();
      const dupDetail = (items, tracks, { name = fx.summary.name, desc = '', local = [] } = {}) => ({
        body: {
          ...fx.detail2,
          summary: { ...fx.summary, name, items: items.length },
          playlist: { ...fx.summary, name, description: desc, items },
          tracks,
          entries: items.map((it) => ({ kind: 'track', uri: it.uri })),
          local_tracks: local,
        },
      });
      const dupPf = (items) => ({
        body: {
          ...fx.pf2,
          items: items.map((it, k) => ({ index: k, uri: it.uri, title: it.title, artist: 'Sefa, Dr. Peacock', track_id: it.track_id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
        },
      });
      const it1 = { uri: fx.SONG, title: fx.track.title, track_id: 1 };
      const it2 = { uri: fx.SONG2, title: fx.track2.title, track_id: 2 };
      let ws = null;
      const { page, context, state: dState } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [fx.track, fx.track2],
        collections: [],
        fixtures: {
          '/playlists/c1': dupDetail([it1, it2, it1], [fx.track, fx.track2, fx.track]),
          '/playlists/c1/play-from': dupPf([it1, it2, it1]),
        },
        delay: (v, m) => (v === '/playlists/c1/play-from' ? pfHold.wait : v === '/playlists' && m === 'GET' && dState.holdList ? plHold.wait : 0),
      });
      await context.routeWebSocket(/\/v1\/events/, (s) => {
        ws = s;
        s.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') s.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* ignore */ } });
        s.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
      });
      await fx.go(page, '/playlist/c1');
      pfHold.go();
      await page.locator('#plsongs [data-smore="2"]').waitFor();
      for (let i = 0; i < 50 && !ws; i++) await page.waitForTimeout(50);
      const gets0 = () => dState.hits.filter((h) => h.v === '/playlists' && h.m === 'GET').length;
      const waitGets = async (was) => { for (let i = 0; i < 100 && !(gets0() > was); i++) await page.waitForTimeout(50); if (!(gets0() > was)) throw new Error('GET /playlists did not start'); };

      // 1) Two copies of the same song ([track1, track2, track1]): open ⋯ on the 2nd copy (index 2),
      //    while track2 is removed so the 2nd copy shifts to index 1. Menu must follow the 2nd copy (smore=1), not jump to copy 1 (smore=0).
      dState.holdList = true;
      let g0 = gets0();
      await page.evaluate(() => { window.oldMore = document.querySelector('#plsongs [data-smore="2"]'); });
      await page.locator('#plsongs [data-smore="2"]').click();
      await waitGets(g0);
      dState.fixtures['/playlists/c1'] = dupDetail([it1, it1], [fx.track, fx.track]);
      dState.fixtures['/playlists/c1/play-from'] = dupPf([it1, it1]);
      ws.send(JSON.stringify({ type: 'library_changed' }));
      await page.waitForFunction(() => !window.oldMore.isConnected && document.querySelectorAll('#plsongs .srow').length === 2, null, { timeout: 10000 });
      plHold.go();
      await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor({ timeout: 10000 });
      const copy2Menu = await page.evaluate(() => {
        const m = document.querySelector('.popover.menu').getBoundingClientRect();
        const b0 = document.querySelector('#plsongs [data-smore="0"]');
        const b1 = document.querySelector('#plsongs [data-smore="1"]');
        const r1 = b1.getBoundingClientRect();
        return {
          rightDelta: Math.round(m.right - r1.right),
          gap: Math.round(Math.max(m.top - r1.bottom, r1.top - m.bottom)),
          exp0: b0.getAttribute('aria-expanded'),
          exp1: b1.getAttribute('aria-expanded'),
        };
      });
      check(Math.abs(copy2Menu.rightDelta) <= 8 && copy2Menu.gap >= 0 && copy2Menu.gap <= 12 && copy2Menu.exp1 === 'true' && copy2Menu.exp0 === 'false', `liveMore follows 2nd equal copy across shift instead of jumping to 1st (${JSON.stringify(copy2Menu)})`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !!document.querySelector('.popover.menu')?.hidden);
      // And on phone width (390px) where rowActs puts Move up / Move down in ⋯, menu has Move up and not Move down
      await page.setViewportSize({ width: 390, height: 844 });
      dState.fixtures['/playlists/c1'] = dupDetail([it1, it2, it1], [fx.track, fx.track2, fx.track]);
      dState.fixtures['/playlists/c1/play-from'] = dupPf([it1, it2, it1]);
      ws.send(JSON.stringify({ type: 'library_changed' }));
      await page.waitForFunction(() => document.querySelectorAll('#plsongs .srow').length === 3 && !document.querySelector('#plsongs .skeleton') && !!document.querySelector('#plsongs [data-smore="2"]'), null, { timeout: 10000 });
      const plHoldPhone = fx.held();
      dState.delay = (v, m) => (v === '/playlists' && m === 'GET' && dState.holdList ? plHoldPhone.wait : 0);
      dState.holdList = true; g0 = gets0();
      await page.evaluate(() => { window.oldMoreP = document.querySelector('#plsongs [data-smore="2"]'); });
      await page.locator('#plsongs [data-smore="2"]').click();
      await waitGets(g0);
      dState.fixtures['/playlists/c1'] = dupDetail([it1, it1], [fx.track, fx.track]);
      dState.fixtures['/playlists/c1/play-from'] = dupPf([it1, it1]);
      ws.send(JSON.stringify({ type: 'library_changed' }));
      await page.waitForFunction(() => !window.oldMoreP.isConnected && document.querySelectorAll('#plsongs .srow').length === 2, null, { timeout: 10000 });
      plHoldPhone.go();
      await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor({ timeout: 10000 });
      const phoneCopy2 = await page.evaluate(() => {
        const labels = [...document.querySelectorAll('.popover.menu .pop-item')].map((x) => x.textContent.trim());
        return {
          exp0: document.querySelector('#plsongs [data-smore="0"]')?.getAttribute('aria-expanded'),
          exp1: document.querySelector('#plsongs [data-smore="1"]')?.getAttribute('aria-expanded'),
          hasUp: labels.includes('Move up'),
          hasDown: labels.includes('Move down'),
        };
      });
      check(phoneCopy2.exp1 === 'true' && phoneCopy2.exp0 === 'false' && phoneCopy2.hasUp && !phoneCopy2.hasDown, `390px: liveMore follows 2nd equal copy with its Move up and no Move down (${JSON.stringify(phoneCopy2)})`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !!document.querySelector('.popover.menu')?.hidden);
      await page.setViewportSize({ width: 1280, height: 800 });

      // 2) Section boundary: track1 in #plsongs and track1 in #pllocal. Open ⋯ in #plsongs, remove track1 from #plsongs -> must NOT jump to #pllocal
      const plHold2 = fx.held();
      dState.delay = (v, m) => (v === '/playlists' && m === 'GET' && dState.holdList ? plHold2.wait : 0);
      dState.fixtures['/playlists/c1'] = dupDetail([it1], [fx.track], { local: [fx.track] });
      dState.fixtures['/playlists/c1/play-from'] = dupPf([it1]);
      ws.send(JSON.stringify({ type: 'library_changed' }));
      await page.waitForFunction((wantNp) => !!document.querySelector('#pllocal [data-smore="0"]') && document.querySelectorAll('#plsongs .srow').length === 1 && document.querySelector('#plsongs .srow')?.dataset.np === wantNp && !document.querySelector('#plsongs .skeleton'), 'track:1', { timeout: 10000 });
      dState.holdList = true; g0 = gets0();
      await page.evaluate(() => { window.oldSongsMore = document.querySelector('#plsongs [data-smore="0"]'); });
      await page.locator('#plsongs [data-smore="0"]').click();
      await waitGets(g0);
      dState.fixtures['/playlists/c1'] = dupDetail([it2], [fx.track2], { local: [fx.track] });
      dState.fixtures['/playlists/c1/play-from'] = dupPf([it2]);
      ws.send(JSON.stringify({ type: 'library_changed' }));
      await page.waitForFunction((wantNp) => !window.oldSongsMore.isConnected && document.querySelector('#plsongs .srow')?.dataset.np === wantNp && !!document.querySelector('#plsongs [data-smore="0"]'), 'track:2', { timeout: 10000 });
      const listDone2 = page.waitForResponse((r) => new URL(r.url()).pathname === '/v1/playlists' && r.request().method() === 'GET');
      plHold2.go();
      await listDone2;
      await page.waitForTimeout(150);
      const jumpedSection = await page.evaluate(() => {
        const m = document.querySelector('.popover.menu:not([hidden])');
        const locBtn = document.querySelector('#pllocal [data-smore="0"]');
        const locExp = locBtn?.getAttribute('aria-expanded') || null;
        if (!m) return { open: false, locExp, nearLocal: false };
        const mr = m.getBoundingClientRect();
        const loc = locBtn?.getBoundingClientRect();
        const nearLocal = !!loc && Math.abs(mr.right - loc.right) <= 8 && mr.top <= loc.bottom + 20 && mr.bottom >= loc.top - 20;
        return { open: true, locExp, nearLocal };
      });
      check(!jumpedSection.open && !jumpedSection.nearLocal && jumpedSection.locExp !== 'true', `liveMore does not leave #plsongs for #pllocal when the song leaves #plsongs (${JSON.stringify(jumpedSection)})`);
      if (jumpedSection.open) { await page.keyboard.press('Escape'); await page.waitForFunction(() => !!document.querySelector('.popover.menu')?.hidden); }

      // 3) #plmore redrawn while itemMenu reads /playlists opens at new #plmore with new page's options
      await page.waitForFunction(() => !document.querySelector('#plsongs .skeleton'), null, { timeout: 10000 });
      const plHold3 = fx.held();
      dState.delay = (v, m) => (v === '/playlists' && m === 'GET' && dState.holdList ? plHold3.wait : 0);
      dState.holdList = true; g0 = gets0();
      await page.evaluate(() => { window.oldPlmore = document.querySelector('#plmore'); });
      await page.locator('#plmore').click();
      await waitGets(g0);
      dState.fixtures['/playlists/c1'] = dupDetail([it2], [fx.track2], { name: 'Renamed Collection', desc: 'Notes added', local: [] });
      dState.fixtures['/playlists/c1/play-from'] = dupPf([it2]);
      ws.send(JSON.stringify({ type: 'library_changed' }));
      await page.waitForFunction(() => !window.oldPlmore.isConnected && document.querySelector('.hero h1')?.textContent.trim() === 'Renamed Collection', null, { timeout: 10000 });
      plHold3.go();
      await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor({ timeout: 10000 });
      const plMoreMenu = await page.evaluate(() => ({
        title: document.querySelector('.popover.menu .pop-title')?.textContent.trim() || '',
        labels: [...document.querySelectorAll('.popover.menu .pop-item')].map((x) => x.textContent.trim()),
      }));
      check(plMoreMenu.title === 'Renamed Collection' && plMoreMenu.labels.includes('Edit description…'), `#plmore redrawn during itemMenu reads uses the new page options (${JSON.stringify(plMoreMenu)})`);
      check(dState.errors.length === 0, `liveMore/#plmore redraw: no page errors (${JSON.stringify(dState.errors)})`);
      await context.close();
    }

    // A node that never answers for the song: after 15 s the collections open all the same
    {
      const { page, context, state: sState } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'kitchen',
        fixtures: { '/zones': { body: ZONES }, '/zones/kitchen/queue': { body: ZONES[0].queue }, '/shared/following': { body: [] } },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      let songReads = 0;
      await context.route('**/v1/library/tracks/1', () => { songReads++; }); // (never answered)
      await fx.go(page, '/queue');
      await page.locator('#main [data-qmore="0"]').click();
      const add = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' });
      await add.waitFor({ timeout: 10000 });
      await page.clock.install();
      const asked = songReads;
      await add.click();
      for (let i = 0; i < 100 && songReads === asked; i++) await page.clock.runFor(50);
      const waits = await page.evaluate(() => document.querySelectorAll('dialog[open]').length === 0);
      await page.clock.fastForward(15500);
      const picker = await page.locator('dialog[open]', { hasText: 'Own One' }).waitFor({ timeout: 15000 }).then(() => true, () => false);
      check(songReads > asked && waits && picker, `Queue Add to collection… opens the collections after 15 s without the song's answer (asked ${songReads - asked}, waits ${waits}, picker ${picker})`);
      check(sState.errors.length === 0, `Add to collection… without an answer: no page errors (${JSON.stringify(sState.errors)})`);
      await context.close();
    }

    // Long tag chips in .pl-tags wrap cleanly at 600 px and 720 px desktop widths with sidebar open
    for (const w of [600, 720]) {
      const longTag = 'W'.repeat(20);
      const col = {
        summary: { ...fx.summary, id: 'c-long', name: 'Long Tag Collection', link: `pubky://${KEY}/pub/social/v1/posts/c-long`, visibility: 'public', synced: true, covers: ['/v1/library/albums/7/cover'] },
        playlist: { name: 'Long Tag Collection', items: [{ uri: fx.SONG, added_at: 1 }], created_at: 1, updated_at: 2 },
        tracks: [fx.track],
        entries: [{ index: 0, uri: fx.SONG, kind: 'track', added_at: 1 }],
        local_tracks: [],
      };
      const shared = {
        summary: { id: SHARED_ID, name: 'Long Tag Shared', link: SHARED_LINK, description: '', items: 1, visibility: 'public', synced: true, covers: ['/v1/library/albums/7/cover'] },
        play_from: { items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000, image: '/v1/library/albums/7/cover', plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' } }] },
        entries: [{ index: 0, uri: fx.SONG, kind: 'track' }],
      };
      const { page, context, state: tState } = await fx.create(browser, w, {
        role: 'owner',
        tracks: [fx.track],
        fixtures: {
          '/pubky': { body: { user: KEY, sync: { running: false } } },
          '/playlists/c-long': { body: col },
          '/playlists/c-long/play-from': { body: { items: [] } },
          [`/shared/${KEY}/playlists/${SHARED_ID}`]: { body: shared },
          [`/shared/${KEY}/playlists/${SHARED_ID}/play-from`]: { body: shared.play_from },
          '/tags': { body: { tags: [{ label: longTag, count: 1, mine: true }], suggestions: [] } },
        },
        collections: [col.summary],
      });
      await context.addInitScript(() => localStorage.setItem('pm.sidebar', 'names'));
      for (const [label, pathUrl, boxSel, tagChipSel] of [
        ['collection', '/playlist/c-long', '#pltags', '#pltags [data-pltag-open]'],
        ['shared', `/shared/${KEY}/${SHARED_ID}`, '#shtags', '#shtags [data-shtag-open]'],
      ]) {
        await fx.go(page, pathUrl);
        await page.locator(tagChipSel).first().waitFor();
        // (measured in the step that finds the chip: a late play-from answer draws the page again, first without its tags)
        const box = await page.waitForFunction((sel) => {
          if (!(document.querySelector(sel)?.textContent || '').includes('W'.repeat(20))) return null;
          const doc = document.documentElement;
          const main = document.getElementById('main');
          const mr = main.getBoundingClientRect();
          const chips = [...document.querySelectorAll(`${sel} .ptag`)].map((c) => {
            const r = c.getBoundingClientRect();
            return { text: c.textContent.trim(), right: Math.round(r.right), mrRight: Math.round(mr.right) };
          });
          return {
            sideW: Math.round(document.getElementById('sidebar')?.getBoundingClientRect().width || 0),
            docOver: doc.scrollWidth - window.innerWidth,
            mainOver: main.scrollWidth - main.clientWidth,
            chips,
          };
        }, boxSel, { timeout: 10000 }).then((h) => h.jsonValue());
        check(
          box.sideW >= 200 && box.chips.some((c) => c.text.includes('W'.repeat(20)))
          && box.docOver <= 0 && box.mainOver <= 0 && box.chips.every((c) => c.right <= c.mrRight),
          `${w}px desktop (sidebar ${box.sideW}px) ${label} .pl-tags wraps 20-char tag without overflow (${JSON.stringify(box)})`,
        );
      }
      check(tState.errors.length === 0, `${w}px desktop long tag: no page errors (${JSON.stringify(tState.errors)})`);
      await context.close();
    }

    // New › From the queue… reports left-out unmatched songs uniformly and honors queueSaving across Queue and Collections
    {
      const { page, context, state: uState } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'kitchen',
        fixtures: {
          '/zones': { body: ZONES },
          '/zones/kitchen/queue': { body: ZONES[0].queue },
          '/shared/following': { body: [] },
        },
        collections: [{ ...fx.summary, id: 'own1', name: 'Own One' }],
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      const keptSkip = { ...fx.summary, id: 'qskip', name: 'Queue skip', items: 1 };
      await context.route('**/v1/playlists/qskip', (r) => r.fulfill({ json: { summary: keptSkip, playlist: { name: 'Queue skip', items: [], created_at: 1, updated_at: 2 }, tracks: [], entries: [], local_tracks: [] } }));
      let holdSave = null;
      let notifySave = null;
      let savePosts = 0;
      await context.route('**/v1/playlists/from-queue', async (r) => {
        savePosts++;
        if (notifySave) { notifySave(); notifySave = null; }
        if (holdSave) await holdSave.wait;
        return r.fulfill({ json: { skipped: ['u1', 'u2'], playlist: { summary: keptSkip } } });
      });
      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).click();
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await page.waitForFunction(() => location.pathname === '/playlist/qskip');
      await page.waitForFunction(() => /Saved “Queue skip”/.test(document.querySelector('#toast.show')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const skipToast = await page.locator('#toast').innerText();
      check(/Saved “Queue skip”; 2 songs left out: not matched to a song yet$/.test(skipToast.trim()), `From the queue… uses unified left-out unmatched wording (${skipToast})`);

      // Start a slow Queue › Save as collection, navigate in-app to Collections, and try New › From the queue…
      holdSave = fx.held();
      const saveHit = new Promise((res) => { notifySave = res; });
      const postsBefore = savePosts;
      await fx.go(page, '/queue');
      await page.locator('#qsave').click();
      await page.locator('dialog[open] .choice.primary').click(); // (named first)
      await Promise.race([saveHit, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /playlists/from-queue did not start')), 10000))]);
      await page.keyboard.press('Escape'); // (the dialog closed while the save is on its way; the save goes on)
      await page.locator('.sidebar .nav-item[data-view="playlists"]').click();
      await page.waitForFunction(() => location.pathname === '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).click();
      await page.waitForFunction(() => /Still saving the queue as a collection/.test(document.querySelector('#toast.show')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      const busyToast = await page.locator('#toast').innerText();
      check(/Still saving the queue as a collection/.test(busyToast) && savePosts === postsBefore + 1, `From the queue… honors in-flight queueSaving lock (${busyToast}, posts=${savePosts - postsBefore})`);
      holdSave.go();
      await page.waitForTimeout(300);
      check(uState.errors.length === 0, `From the queue… unified save: no page errors (${JSON.stringify(uState.errors)})`);
      await context.close();
    }

    // New › Empty collection… and New › From the queue… spin inline while saving and keep typed name on error for 1-click retry
    {
      const { page, context, state: cState } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'kitchen',
        fixtures: {
          '/zones': { body: ZONES },
          '/zones/kitchen/queue': { body: ZONES[0].queue },
          '/shared/following': { body: [] },
        },
        collections: [],
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not for us */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });
      const madeEmpty = { ...fx.summary, id: 'c-empty-retry', name: 'Rainy afternoon', items: 0 };
      const madeQueue = { ...fx.summary, id: 'c-queue-retry', name: 'Late queue', items: 1 };
      await context.route('**/v1/playlists/c-empty-retry', (r) => r.fulfill({ json: { summary: madeEmpty, playlist: { ...madeEmpty, items: [] }, tracks: [], entries: [], local_tracks: [] } }));
      await context.route('**/v1/playlists/c-queue-retry', (r) => r.fulfill({ json: { summary: madeQueue, playlist: { ...madeQueue, items: [] }, tracks: [], entries: [], local_tracks: [] } }));

      let emptyPosts = 0; let holdEmpty = null; let notifyEmpty = null;
      await context.route('**/v1/playlists', async (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        emptyPosts++;
        if (notifyEmpty) { notifyEmpty(); notifyEmpty = null; }
        if (holdEmpty) await holdEmpty.wait;
        if (emptyPosts === 1) return r.fulfill({ status: 503, json: { error: 'Node busy' } });
        return r.fulfill({ json: { summary: madeEmpty, playlist: { ...madeEmpty, items: [] }, tracks: [], entries: [], local_tracks: [] } });
      });

      let fqPosts = 0; let holdFq = null; let notifyFq = null;
      await context.route('**/v1/playlists/from-queue', async (r) => {
        fqPosts++;
        if (notifyFq) { notifyFq(); notifyFq = null; }
        if (holdFq) await holdFq.wait;
        if (fqPosts === 1) return r.fulfill({ status: 503, json: { error: 'Queue save failed' } });
        return r.fulfill({ json: { skipped: [], playlist: { summary: madeQueue } } });
      });

      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
      await page.locator('dialog.dialog input').fill('Rainy afternoon');
      holdEmpty = fx.held();
      const emptyHit = new Promise((res) => { notifyEmpty = res; });
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await Promise.race([emptyHit, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /playlists did not start')), 10000))]);
      await page.waitForFunction(() => document.querySelector('dialog[open] .is-spinning'), null, { timeout: 5000 }).catch(() => {});
      const emptyBusy = await page.evaluate(() => {
        const d = document.querySelector('dialog[open]');
        const b = d && [...d.querySelectorAll('button')].find((x) => /Create/.test(x.textContent || ''));
        return { open: !!d, busy: !!b && b.getAttribute('aria-busy') === 'true', spin: !!b && b.classList.contains('is-spinning') };
      });
      check(emptyBusy.open && emptyBusy.busy && emptyBusy.spin, `Empty collection… stays open and spins Create while saving (${JSON.stringify(emptyBusy)})`);
      holdEmpty.go();
      holdEmpty = null;
      await page.waitForFunction(() => /Node busy/.test(document.querySelector('#toast.show')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const emptyAfterFail = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        val: document.querySelector('dialog[open] input')?.value || '',
      }));
      check(emptyAfterFail.open && emptyAfterFail.val === 'Rainy afternoon', `Empty collection… keeps dialog and typed name on error (${JSON.stringify(emptyAfterFail)})`);
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await page.waitForFunction(() => location.pathname === '/playlist/c-empty-retry', null, { timeout: 10000 });
      check(emptyPosts === 2, `Empty collection… retries in 1 click (posts=${emptyPosts})`);

      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).click();
      await page.locator('dialog.dialog input').fill('Late queue');
      holdFq = fx.held();
      const fqHit = new Promise((res) => { notifyFq = res; });
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await Promise.race([fqHit, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /playlists/from-queue did not start')), 10000))]);
      await page.waitForFunction(() => document.querySelector('dialog[open] .is-spinning'), null, { timeout: 5000 }).catch(() => {});
      const fqBusy = await page.evaluate(() => {
        const d = document.querySelector('dialog[open]');
        const b = d && [...d.querySelectorAll('button')].find((x) => /Create/.test(x.textContent || ''));
        return { open: !!d, busy: !!b && b.getAttribute('aria-busy') === 'true', spin: !!b && b.classList.contains('is-spinning') };
      });
      check(fqBusy.open && fqBusy.busy && fqBusy.spin, `From the queue… stays open and spins Create while saving (${JSON.stringify(fqBusy)})`);
      holdFq.go();
      holdFq = null;
      await page.waitForFunction(() => /Queue save failed/.test(document.querySelector('#toast.show')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const fqAfterFail = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        val: document.querySelector('dialog[open] input')?.value || '',
      }));
      check(fqAfterFail.open && fqAfterFail.val === 'Late queue', `From the queue… keeps dialog and typed name on error (${JSON.stringify(fqAfterFail)})`);
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await page.waitForFunction(() => location.pathname === '/playlist/c-queue-retry', null, { timeout: 10000 });
      check(fqPosts === 2, `From the queue… retries in 1 click (posts=${fqPosts})`);

      // Cancelling Empty collection… while POST /playlists is in flight still shows the created collection on Collections
      const madeCancel = { ...fx.summary, id: 'c-cancel-mid', name: 'Midnight drive', items: 0 };
      await context.route('**/v1/playlists', async (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        if (notifyEmpty) { notifyEmpty(); notifyEmpty = null; }
        if (holdEmpty) await holdEmpty.wait;
        cState.collections = [madeCancel, ...cState.collections];
        return r.fulfill({ json: { summary: madeCancel, playlist: { ...madeCancel, items: [] }, tracks: [], entries: [], local_tracks: [] } });
      });
      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
      await page.locator('dialog.dialog input').fill('Midnight drive');
      holdEmpty = fx.held();
      const cancelHit = new Promise((res) => { notifyEmpty = res; });
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await Promise.race([cancelHit, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /playlists did not start for cancel check')), 10000))]);
      await page.locator('dialog.dialog button', { hasText: 'Cancel' }).click();
      await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
      holdEmpty.go();
      holdEmpty = null;
      await page.waitForFunction(() => [...document.querySelectorAll('#main [data-pl] .t')].some((el) => /Midnight drive/.test(el.textContent || '')), null, { timeout: 10000 }).catch(() => {});
      const cancelShown = await page.evaluate(() => ({
        path: location.pathname,
        titles: [...document.querySelectorAll('#main [data-pl] .t')].map((el) => el.textContent.trim()),
      }));
      check(cancelShown.path === '/playlists' && cancelShown.titles.includes('Midnight drive'), `Empty collection… cancelled mid-save renders new collection on Collections (${JSON.stringify(cancelShown)})`);

      // The same for From the queue…
      const madeFqCancel = { ...fx.summary, id: 'c-fq-cancel', name: 'Night queue', items: 1 };
      let relFq; const fqHeld = new Promise((res) => { relFq = res; }); let fqSeen; const fqAsked = new Promise((res) => { fqSeen = res; });
      await context.route('**/v1/playlists/from-queue', async (r) => {
        fqSeen(); await fqHeld;
        cState.collections = [madeFqCancel, ...cState.collections];
        return r.fulfill({ json: { skipped: [], playlist: { summary: madeFqCancel } } });
      });
      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).click();
      await page.locator('dialog.dialog input').fill('Night queue');
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await Promise.race([fqAsked, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /playlists/from-queue did not start for cancel check')), 10000))]);
      await page.locator('dialog.dialog button', { hasText: 'Cancel' }).click();
      await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
      const fqEarly = await page.locator('#main [data-pl]', { hasText: 'Night queue' }).count();
      relFq();
      const fqShown = await page.waitForFunction(() => [...document.querySelectorAll('#main [data-pl] .t')].some((el) => /Night queue/.test(el.textContent || '')), null, { timeout: 10000 }).then(() => true, () => false);
      check(fqEarly === 0 && fqShown && new URL(page.url()).pathname === '/playlists', `From the queue… cancelled mid-save renders new collection on Collections (before ${fqEarly}, after ${fqShown}, ${page.url()})`);

      // Empty collection… toast uses the name the node saved (made.summary.name)
      const madeSavedName = { ...fx.summary, id: 'c-saved-name', name: 'Sunday morning (node)', items: 0 };
      await context.route('**/v1/playlists', async (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        cState.collections = [madeSavedName, ...cState.collections];
        return r.fulfill({ json: { summary: madeSavedName, playlist: { ...madeSavedName, items: [] }, tracks: [], entries: [], local_tracks: [] } });
      });
      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
      await page.locator('dialog.dialog input').fill('Sunday morning');
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await page.waitForFunction(() => location.pathname === '/playlist/c-saved-name', null, { timeout: 10000 });
      const savedToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
      check(/Created “Sunday morning \(node\)”/.test(savedToast), `Empty collection… toast uses saved summary name (${JSON.stringify(savedToast)})`);
      check(cState.errors.length === 0, `New collection error retention: no page errors (${JSON.stringify(cState.errors)})`);
      await context.close();
    }

    // Songs row ⋯ (trackMenu): navigating away while playlists load opens no menu, and 404 song warns before picker
    {
      let holdPl = null;
      let notifyPl = null;
      let holdAlbums = null;
      let versionsAsked = 0;
      let track404 = false;
      const trackWithIsrc = { ...fx.track, isrc: 'USRC17607839' };
      const { page, context, state: mState } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [trackWithIsrc],
        collections: [fx.summary],
      });
      await context.route('**/v1/playlists', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        if (notifyPl) { notifyPl(); notifyPl = null; }
        if (holdPl) await holdPl.wait;
        return r.fulfill({ json: [fx.summary] });
      });
      await context.route('**/v1/library/albums', async (r) => {
        if (holdAlbums) await holdAlbums.wait;
        return r.fulfill({ json: [] });
      });
      await context.route('**/v1/library/tracks/1/versions', (r) => {
        versionsAsked++;
        return r.fulfill({ json: [] });
      });
      await context.route('**/v1/library/tracks/1', (r) => (track404
        ? r.fulfill({ status: 404, json: { error: 'no track 1' } })
        : r.fulfill({ json: trackWithIsrc })));
      await fx.go(page, '/tracks');
      await page.locator('#tracklist .track [data-act="more"]').first().waitFor();
      holdPl = fx.held();
      holdAlbums = fx.held();
      const plHit = new Promise((res) => { notifyPl = res; });
      await page.locator('#tracklist .track [data-act="more"]').first().click({ force: true });
      await Promise.race([plHit, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /playlists did not start')), 10000))]);
      // Navigate to /albums, then release /playlists: the menu's reads stop there (the old row is gone at once, so only versionsAsked shows it)
      await page.evaluate(() => {
        history.pushState({ v: 'albums', depth: 2 }, '', '/albums');
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      });
      await page.waitForFunction(() => location.pathname === '/albums');
      const goPl = holdPl.go; holdPl = null;
      await fx.landed(page, /\/v1\/playlists$/, goPl);
      const staleMenu = await page.evaluate(() => ({
        path: location.pathname,
        menus: document.querySelectorAll('.popover.menu:not([hidden])').length,
      }));
      holdAlbums.go();
      holdAlbums = null;
      check(staleMenu.path === '/albums' && staleMenu.menus === 0 && versionsAsked === 0, `Songs ⋯ aborted after navigating away while playlists load (${JSON.stringify(staleMenu)}, versionsAsked=${versionsAsked})`);

      // The same while the song's versions load, the menu's last read: gone on to Collections, whose reads are held, so the
      // Songs page still stands there (the app's skeleton timer, 120 ms, is swallowed) and its ⋯ could open a menu
      let relVs; const vsHeld = new Promise((res) => { relVs = res; }); let vsSeen; const vsAsked = new Promise((res) => { vsSeen = res; });
      let relSm; const smHeld = new Promise((res) => { relSm = res; });
      const heldVersions = async (r) => { vsSeen(); await vsHeld; return r.fulfill({ json: [] }); }; const heldSmart = async (r) => { await smHeld; return r.fulfill({ json: [] }); };
      await context.route('**/v1/library/tracks/1/versions', heldVersions); await context.route('**/v1/smart', heldSmart);
      await fx.go(page, '/tracks');
      await page.locator('#tracklist .track [data-act="more"]').first().waitFor();
      await page.locator('#tracklist .track [data-act="more"]').first().click({ force: true });
      await Promise.race([vsAsked, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /library/tracks/1/versions did not start')), 10000))]);
      await page.evaluate(() => {
        window.__menus = 0; new MutationObserver(() => { if (document.querySelector('.popover.menu:not([hidden])')) window.__menus++; }).observe(document.querySelector('.popover.menu'), { attributes: true, childList: true });
        const later = window.setTimeout; window.setTimeout = (f, ms, ...rest) => (ms === 120 ? 0 : later(f, ms, ...rest));
        history.pushState({ v: 'playlists', depth: 2 }, '', '/playlists');
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      });
      await page.waitForFunction(() => location.pathname === '/playlists');
      await fx.landed(page, /\/library\/tracks\/1\/versions$/, relVs);
      const vsLeft = await page.evaluate(() => ({ path: location.pathname, row: !!document.querySelector('#tracklist .track [data-act="more"]'), menus: window.__menus }));
      relSm(); await context.unroute('**/v1/library/tracks/1/versions', heldVersions); await context.unroute('**/v1/smart', heldSmart);
      check(vsLeft.path === '/playlists' && vsLeft.row && vsLeft.menus === 0, `Songs ⋯ left while its versions load opens no menu (${JSON.stringify(vsLeft)})`);

      await fx.go(page, '/tracks');
      await page.locator('#tracklist .track [data-act="more"]').first().waitFor();
      await page.locator('#tracklist .track [data-act="more"]').first().click({ force: true });
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).waitFor();
      track404 = true;
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).click();
      await page.waitForFunction(() => /isn’t in the library any more/.test(document.querySelector('#toast.show')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const goneState = await page.evaluate(() => ({
        toast: document.querySelector('#toast.show')?.textContent || '',
        dialogs: document.querySelectorAll('dialog[open]').length,
      }));
      check(/isn’t in the library any more/.test(goneState.toast) && goneState.dialogs === 0, `Songs ⋯ Add to collection… catches 404 deleted song (${JSON.stringify(goneState)})`);
      check(mState.errors.length === 0, `trackMenu nav/404 guards: no page errors (${JSON.stringify(mState.errors)})`);
      await context.close();
    }

    // Public collection "+ Tag…" when signed out of Pubky opens a 1-tap Open Account dialog
    {
      const pubCol = {
        summary: { ...fx.summary, id: 'cpub', name: 'Public Untaggable', visibility: 'public', synced: true },
        playlist: { ...fx.detail.playlist, id: 'cpub', name: 'Public Untaggable', visibility: 'public', synced: true },
        tracks: [fx.track],
        entries: [{ kind: 'track', uri: fx.SONG }],
        local_tracks: [],
      };
      const pubUnsynced = {
        summary: { ...fx.summary, id: 'cpub_unsync', name: 'Public Unsynced', visibility: 'public', synced: false },
        playlist: { ...fx.detail.playlist, id: 'cpub_unsync', name: 'Public Unsynced', visibility: 'public', synced: false },
        tracks: [fx.track],
        entries: [{ kind: 'track', uri: fx.SONG }],
        local_tracks: [],
      };
      const { page, context, state: pState } = await fx.create(browser, 360, {
        mobile: true,
        touch: true,
        role: 'owner',
        tracks: [fx.track],
        collections: [pubCol.summary, pubUnsynced.summary],
        fixtures: {
          '/pubky': { body: { user: null } },
          '/playlists/cpub': { body: pubCol },
          '/playlists/cpub/play-from': { body: fx.pf },
          '/playlists/cpub_unsync': { body: pubUnsynced },
          '/playlists/cpub_unsync/play-from': { body: fx.pf },
        },
      });
      await fx.go(page, '/playlist/cpub_unsync');
      await page.locator('#pltag').click();
      await page.locator('dialog.dialog[open] button', { hasText: 'Open Account' }).waitFor({ timeout: 2500 }).catch(() => {});
      const unsyncText = await page.locator('dialog.dialog[open] p').innerText().catch(() => '');
      check(/Sign in with Pubky Ring first \(Settings › Account\); the collection stays on this node until then\./.test(unsyncText), `360px public unsynced collection + Tag… when signed out keeps local stay note (${unsyncText})`);
      await page.locator('dialog.dialog[open] button', { hasText: 'Cancel' }).click();
      await page.waitForFunction(() => !document.querySelector('dialog.dialog[open]'), null, { timeout: 3000 });
      await fx.go(page, '/playlist/cpub');
      await page.locator('#pltag').focus();
      await page.keyboard.press('Enter');
      const dlgOpen = await page.locator('dialog.dialog[open] button', { hasText: 'Open Account' }).waitFor({ timeout: 2500 }).then(() => true, () => false);
      const toastShown = await page.locator('#toast.show').count();
      const pubText = dlgOpen ? await page.locator('dialog.dialog[open] p').innerText() : '';
      check(dlgOpen && toastShown === 0, `360px public collection + Tag… when signed out opens Open Account dialog without error toast (dlgOpen=${dlgOpen}, toastShown=${toastShown})`);
      check(!/stays on this/.test(pubText) && /Sign in with Pubky Ring first \(Settings › Account\)\./.test(pubText), `360px public synced collection + Tag… when signed out omits stays-on-phone note (${pubText})`);
      if (dlgOpen) {
        await page.locator('dialog.dialog[open] button', { hasText: 'Cancel' }).click();
        await page.waitForFunction(() => !document.querySelector('dialog.dialog[open]'), null, { timeout: 3000 });
        check((await page.evaluate(() => document.activeElement?.id)) === 'pltag', '360px public collection + Tag… Cancel restores focus to #pltag');
        await page.locator('#pltag').click();
        await page.locator('dialog.dialog[open] button', { hasText: 'Open Account' }).click();
        await page.waitForFunction(() => location.pathname.startsWith('/settings/accounts'), null, { timeout: 5000 });
        check(await page.evaluate(() => location.pathname.startsWith('/settings/accounts')), '360px public collection + Tag… Open Account navigates to Settings › Account in 1 tap');
      }
      check(pState.errors.length === 0, `360px public collection + Tag… signed out: no page errors (${JSON.stringify(pState.errors)})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
})();
