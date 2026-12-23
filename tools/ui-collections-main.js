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
      let plTags = [];
      let shTags = [{ label: 'late-night', uri: 'pubky://tag/1' }];
      const createdPayloads = [];
      const fromQueuePayloads = [];
      const dupPayloads = [];
      const addedToCol = [];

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
      state.collections = [mkCol(false).summary];
      page.on('pageerror', (e) => console.error('PAGEERR:', e.message));
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: ZONES }));
      });

      await context.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'POST') {
          const b = JSON.parse(r.request().postData() || '{}');
          createdPayloads.push(b);
          return r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-new', name: b.name } } });
        }
        return r.fulfill({ json: [mkCol(pub).summary] });
      });
      await context.route('**/v1/playlists/c1', async (r) => r.fulfill({ json: mkCol(pub) }));
      await context.route('**/v1/playlists/c-dup', async (r) => r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-dup', name: 'Late Night Dubs' } } }));
      await context.route('**/v1/playlists/c-new', async (r) => r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-new', name: 'Empty test' } } }));
      await context.route('**/v1/playlists/c1/visibility', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        pub = !!b.public;
        return r.fulfill({ json: mkCol(pub) });
      });
      await context.route('**/v1/playlists/from-queue', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        fromQueuePayloads.push(b);
        return r.fulfill({ json: { playlist: { summary: { id: 'c-q', name: b.name || 'Queue mix' } }, skipped: [] } });
      });
      await context.route('**/v1/playlists/c1/items', async (r) => {
        addedToCol.push(JSON.parse(r.request().postData() || '{}'));
        return r.fulfill({ json: mkCol(pub) });
      });
      await context.route('**/v1/shared/following', async (r) => {
        const list = followed ? [{ user: KEY, id: SHARED_ID, link: SHARED_LINK, name: 'Late Night Dubs', description: 'Curated dub plates', items: 2, covers: ['/v1/library/albums/7/cover'], updated_at: 200, gone: false }] : [];
        return r.fulfill({ json: list });
      });
      await context.route(`**/v1/shared/${KEY}/playlists/${SHARED_ID}`, async (r) => r.fulfill({ json: sharedDetail }));
      await context.route(`**/v1/shared/${KEY}/collections/${SHARED_ID}/duplicate`, async (r) => {
        dupPayloads.push(true);
        return r.fulfill({ json: { ...mkCol(false), summary: { ...mkCol(false).summary, id: 'c-dup', name: 'Late Night Dubs' } } });
      });
      await context.route('**/v1/bookmarks*', async (r) => {
        const m = r.request().method();
        if (m === 'PUT') { followed = true; return r.fulfill({ json: { uri: SHARED_LINK, bookmarked: true } }); }
        if (m === 'DELETE') { followed = false; return r.fulfill({ json: { uri: SHARED_LINK, bookmarked: false } }); }
        return r.fulfill({ json: { tracks: [], albums: [], artists: [], posts: followed ? [SHARED_LINK] : [], uris: followed ? [SHARED_LINK] : [], other: [] } });
      });
      await context.route('**/v1/tags*', async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname.endsWith('/tags/suggestions')) return r.fallback();
        const m = r.request().method();
        const b = m === 'PUT' ? JSON.parse(r.request().postData() || '{}') : null;
        const qUri = (b && b.uri) || u.searchParams.get('uri') || '';
        const isShared = qUri === SHARED_LINK;
        const targetArr = isShared ? shTags : plTags;
        if (m === 'PUT') {
          if (!targetArr.some((x) => x.label === b.label)) targetArr.push({ label: b.label, uri: 'pubky://tag/new' });
          return r.fulfill({ json: { label: b.label, tagged: true, uri: b.uri } });
        }
        if (m === 'DELETE') {
          const lbl = u.searchParams.get('label');
          if (isShared) shTags = shTags.filter((x) => x.label !== lbl);
          else plTags = plTags.filter((x) => x.label !== lbl);
          return r.fulfill({ json: { label: lbl, tagged: false } });
        }
        return r.fulfill({ json: { uri: qUri, tags: targetArr } });
      });

      // 1. Navigation placement (sidebar + bottom nav) & Collections cover grid + New menu
      await fx.go(page, '/playlists');
      await page.locator('#pllist .tile[data-pl="c1"]').waitFor();
      if (!mobile) {
        const navOrder = await page.evaluate(() => [...document.querySelectorAll('.sidebar .nav-item')].map((el) => el.dataset.view));
        check(navOrder[0] === 'home' && navOrder[1] === 'playlists', `${at}: sidebar places Collections right after Home (${navOrder.slice(0, 3).join(', ')})`);
      } else {
        const bnavOrder = await page.evaluate(() => [...document.querySelectorAll('#bottomnav .bnav')].map((el) => el.dataset.bnav));
        check(bnavOrder[0] === 'home' && bnavOrder[1] === 'playlists', `${at}: bottom nav places Collections right after Home (${bnavOrder.join(', ')})`);
        const bnavOn = await page.locator('#bottomnav .bnav[data-bnav="playlists"].on').count();
        check(bnavOn === 1, `${at}: bottom nav highlights Collections`);
      }
      check(await page.locator('#pllist.grid .tile[data-pl="c1"] .art').count() === 1, `${at}: collections render in a cover grid`);
      check(await page.locator('#plnew').count() === 1, `${at}: single New button present`);

      // Smart tile Play calls /smart/:id/tracks
      const smartPlayReq = page.waitForRequest((r) => /\/v1\/smart\/s1\/tracks$/.test(r.url()), { timeout: 5000 });
      await page.locator('#plsmart .tile[data-smart="s1"] [data-splay="s1"]').click({ force: true });
      await smartPlayReq;
      check(true, `${at}: smart collection tile Play calls /smart/:id/tracks`);

      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden])').waitFor();
      const newMenuLabels = await page.locator('.popover.menu:not([hidden]) button').allInnerTexts();
      check(
        newMenuLabels.some((t) => /Empty collection/.test(t))
        && newMenuLabels.some((t) => /From tags/.test(t))
        && newMenuLabels.some((t) => /From the queue/.test(t)),
        `${at}: New menu has Empty, From tags, and From the queue (${newMenuLabels.join(' | ')})`,
      );

      // Test From tags… from menu
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From tags' }).click();
      await page.locator('#smname').waitFor();
      check(await page.locator('#smname').isVisible(), `${at}: From tags… opens smart-edit composer`);

      // Test Empty collection… from menu
      await fx.go(page, '/playlists');
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
      await page.locator('dialog.dialog input').fill('Empty test');
      await page.locator('dialog.dialog button', { hasText: 'Create' }).click();
      await page.locator('#plplay').waitFor();
      check(createdPayloads.some((p) => p.name === 'Empty test'), `${at}: Empty collection… creates collection`);

      // 2. Collection detail: one Share button (private/public state) + Share & tag prompt
      await fx.go(page, '/playlist/c1');
      await page.locator('#plshare').waitFor();
      check(await page.locator('#plunshare, #plcopylink').count() === 0, `${at}: Share is a single button (no separate unshare/copylink buttons)`);
      check((await page.locator('#plshare').getAttribute('aria-pressed')) === 'false' && (await page.locator('#plvis').textContent()).trim() === 'Private', `${at}: initial plain Private state`);

      // Private tag click prompts "Share & tag"
      await page.locator('#pltag').click();
      await page.locator('dialog.dialog button', { hasText: 'Share & tag' }).click();
      await page.locator('dialog.dialog #tdinput').waitFor();
      await page.locator('dialog.dialog [data-tsugg="ambient"]').click();
      await page.locator('dialog.dialog #tdclose').click();
      await page.locator('#pltags [data-pltag-open="ambient"]').waitFor();
      check(pub === true && (await page.locator('#plshare').getAttribute('aria-pressed')) === 'true' && (await page.locator('#plvis').textContent()).trim() === 'Public', `${at}: Share & tag publishes collection and attaches #ambient tag`);

      // Public Share button opens Copy link / Make private menu
      await page.locator('#plshare').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Make private' }).waitFor();
      await page.keyboard.press('Escape');

      // 3. Shared collection: Follow, Duplicate, Tags, and live Following grid
      await fx.go(page, `/shared/${KEY}/${SHARED_ID}`);
      await page.locator('#shfollow').waitFor();
      await page.locator('#shcopy').waitFor();
      check((await page.locator('#shcopy').innerText()).trim() === 'Duplicate', `${at}: Duplicate button shown`);
      await page.locator('#shfollow').click();
      await page.locator('#shfollow[aria-pressed="true"]').waitFor();
      check(followed === true, `${at}: Follow bookmarks the shared pubky:// post`);

      await page.locator('#shtag').click();
      await page.locator('dialog.dialog [data-tsugg="ambient"]').click();
      await page.locator('dialog.dialog #tdclose').click();
      await page.locator('#shtags [data-shtag-open="ambient"]').waitFor();

      await fx.go(page, '/playlists');
      await page.locator('#plfollowed .tile[data-followed="0"]').waitFor();
      check(/Late Night Dubs/.test(await page.locator('#plfollowed .tile[data-followed="0"]').innerText()), `${at}: Followed collection updates live in Following grid`);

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
      await page.locator('#pplist .list-row, #pplist button', { hasText: 'Midnight Ambient' }).first().click();
      await page.waitForFunction(() => true);
      check(addedToCol.some((p) => (p.track_ids && p.track_ids.includes(1)) || (p.uris && p.uris.includes(fx.SONG))), `${at}: Add to collection… works from song row menu`);

      // Check Queue ⋯ menu (streaming item) & Now playing #npmore both offer Add to collection…
      await fx.go(page, '/queue');
      await page.locator('.qmore').nth(1).waitFor();
      await page.locator('.qmore').nth(1).click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).waitFor();
      await page.keyboard.press('Escape');

      await page.locator('#np .np-art').click();
      await page.locator('#nowplaying:not([hidden])').waitFor();
      await page.locator('#npmore').waitFor();
      await page.locator('#npmore').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' }).waitFor();
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');

      // Horizontal overflow check
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      check(!overflow, `${at}: no horizontal overflow (${width}px)`);

      await page.screenshot({ path: path.join(SHOTS, `${width}-collections-grid.png`), fullPage: true });
      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
})();
