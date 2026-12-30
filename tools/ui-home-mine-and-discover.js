// Home = mine & Discover = new (both node and phone mode, owner and listener, desktop and mobile).
// Verifies row ordering, zero Discover fetches from Home, dedup of owned/bookmarked music on
// Discover (with Yours unfiltered on Home), legacy home_layout migration + non-Home ID preservation,
// Edit Home / Edit Discover / admin default save, phone local play history metadata, new account,
// and partial source failure tolerance.
//   node tools/ui-home-mine-and-discover.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', {
  paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'],
}));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'home-mine-discover-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++; else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMG = (n) => `https://resources.tidal.com/images/aa11/bb2${n}/640x640.jpg`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const OWNED_URI = fx.SONG; // https://musicbrainz.org/recording/... (in local library)
const BM_URI = 'https://tidal.com/browse/track/202'; // in TIDAL saved bookmarks
const NEW_URI_1 = 'https://tidal.com/browse/track/301';
const NEW_URI_2 = 'https://tidal.com/browse/track/302';
const NEW_ALBUM_URI = 'https://tidal.com/browse/album/401';
const OWNED_ALBUM_URI = 'https://tidal.com/browse/album/101';

const CAN_OWNER = ['artwork', 'session', 'library', 'zone_list', 'zone_use', 'collections', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in', 'owner_music', 'zone_manage', 'zone_group', 'library_manage', 'settings', 'service_logins', 'people', 'tokens', 'vault', 'backup', 'identity'];
const CAN_LISTENER = ['artwork', 'session', 'library', 'zone_list', 'collections', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in'];

function buildNodeFixtures({ role = 'owner', prefs = null } = {}) {
  const mkTrack = (uri, title, artist = 'Artist') => ({
    kind: 'track',
    uri,
    page: uri,
    title,
    artist,
    playable: uri.includes('tidal.com/browse/track/') ? `tidal:track:${uri.split('/').pop()}` : undefined,
  });
  return {
    '/me': { body: { role, key: role === 'listener' ? 'k-listener' : 'k-owner-pubky', can: role === 'listener' ? CAN_LISTENER : CAN_OWNER, zones: role === 'owner' ? [{ id: 'z1', name: 'Kitchen', state: 'playing' }] : [] } },
    '/pubky': { body: { user: 'pk-owner-123' } },
    '/presence': {
      body: role === 'owner'
        ? [{ key: 'pk-ana', name: 'Ana', you: false, title: 'Live Track', artist: 'Live Artist', zone: { id: 'z1', name: 'Kitchen' }, can_join: true, playing: true }]
        : [],
    },
    '/zones': {
      body: role === 'owner'
        ? [{
          id: 'z1',
          name: 'Kitchen',
          state: 'playing',
          position_ms: 10000,
          now_playing: { title: 'Live Track', artist: 'Live Artist', track_id: 1, album_id: 7 },
        }]
        : [],
    },
    '/sources': {
      body: role === 'owner'
        ? [{ id: 'tidal', name: 'TIDAL', enabled: true, status: 'signed in', healthy: true }]
        : [],
    },
    '/play-order': { body: { order: ['tidal'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }] } },
    '/playlists': { body: [fx.summary] },
    '/favourites': { body: { uris: [OWNED_URI], tracks: [fx.track], albums: [], artists: [], other: [] } },
    '/listenbrainz': { body: { connected: role === 'owner' } },
    '/listenbrainz/recommendations': {
      body: [
        { uri: OWNED_URI, title: 'Owned LB Track', artist: 'Sefa', page: OWNED_URI },
        { uri: NEW_URI_1, title: 'Fresh LB Track', artist: 'Fresh Artist', page: NEW_URI_1, playable: 'tidal:track:301' },
      ],
    },
    '/sources/tidal/library/tracks': {
      body: {
        source: 'tidal',
        kind: 'tracks',
        items: [{ id: 'track:202', title: 'Bookmarked TIDAL Song', creator: 'BM Artist', kind: 'track', image: IMG(1), uri: 'tidal:track:202', url: BM_URI }],
        total: 1,
      },
    },
    '/sources/tidal/library/playlists': {
      body: {
        source: 'tidal',
        kind: 'playlists',
        items: [{ id: 'playlist:p1', title: 'My TIDAL List', creator: 'Me', kind: 'playlist', image: IMG(2), url: 'https://tidal.com/browse/playlist/p1' }],
        total: 1,
      },
    },
    '/sources/tidal/library/albums': {
      body: {
        source: 'tidal',
        kind: 'albums',
        items: [{ id: 'album:101', title: 'Saved TIDAL Album', creator: 'Saved Band', kind: 'album', image: IMG(3), url: OWNED_ALBUM_URI }],
        total: 1,
      },
    },
    '/sources/tidal/library/new': {
      body: {
        source: 'tidal',
        kind: 'new',
        items: [
          { id: 'album:101', title: 'Saved TIDAL Album', creator: 'Saved Band', year: 2025, kind: 'album', image: IMG(3), url: OWNED_ALBUM_URI },
          { id: 'album:401', title: 'Brand New TIDAL LP', creator: 'Saved Band', year: 2026, kind: 'album', image: IMG(4), url: NEW_ALBUM_URI },
          { id: 'album:402', title: 'Another Fresh EP', creator: 'Other Band', kind: 'album', image: IMG(6), url: 'https://tidal.com/browse/album/402' },
        ],
        total: 2,
      },
    },
    '/sources/tidal/discover': {
      body: {
        source: 'tidal',
        items: [
          { id: 'track:202', title: 'Bookmarked TIDAL Song', creator: 'BM Artist', kind: 'track', image: IMG(1), uri: 'tidal:track:202', url: BM_URI },
          { id: 'track:302', title: 'Suggested TIDAL Gem', creator: 'Near Artist', kind: 'track', image: IMG(5), uri: 'tidal:track:302', url: NEW_URI_2 },
        ],
        reasons: ['Because you saved “Bookmarked TIDAL Song”', 'Because you like Near Artist'],
      },
    },
    '/library/home': {
      body: {
        recently_played: [fx.track.album],
        recently_added: [{ id: 8, title: 'Local Added LP', album_artist: 'Local Artist', year: 2024 }],
        forgotten: [{ ...fx.track, id: 2, title: 'Forgotten Local Song' }],
      },
    },
    '/library/new-releases': {
      body: {
        items: [{ kind: 'Single', artist_id: 11, artist: 'Sefa', title: 'Node Artist Release', first_release_date: '2026-01-01', release_group_mbid: '99999999-0000-4000-8000-000000000999', url: 'https://musicbrainz.org/release-group/99999999-0000-4000-8000-000000000999' }],
      },
    },
    '/home/yours': {
      body: { section: 'yours', items: [mkTrack(OWNED_URI, 'Owned Song In Yours', 'Sefa')] },
    },
    '/discover/explore/following': {
      body: {
        section: 'following',
        items: [
          mkTrack(OWNED_URI, 'Owned Duplicate Track'),
          mkTrack(NEW_URI_1, 'Friend Tagged Gem', 'Friend Artist'),
        ],
        collections: [],
      },
    },
    '/discover/explore/new-collections': {
      body: { section: 'new-collections', collections: [{ user: 'pk-ben', id: 'c-new', link: '/collection/pk-ben/c-new', name: 'Fresh Dub Col', items: 4 }] },
    },
    '/discover/explore/tags': { body: { section: 'tags', tags: [['dub', 7]] } },
    '/discover/explore/trending-songs': {
      body: {
        section: 'trending-songs',
        items: [
          mkTrack(OWNED_URI, 'Owned Trending Song'),
          mkTrack(BM_URI, 'Bookmarked Trending Song'),
          mkTrack(NEW_URI_2, 'Fresh Trending Song', 'Trend Artist'),
        ],
      },
    },
    '/discover/explore/trending-albums': {
      body: { section: 'trending-albums', items: [{ kind: 'album', uri: NEW_ALBUM_URI, page: NEW_ALBUM_URI, title: 'Trending Album X', artist: 'Trend Artist' }] },
    },
    '/discover/explore/trending-artists': {
      body: { section: 'trending-artists', items: [{ kind: 'artist', uri: 'https://musicbrainz.org/artist/00000000-0000-4000-8000-000000000055', title: 'Trending Artist X' }] },
    },
    '/discover/explore/similar-people': {
      body: { section: 'similar-people', people: [{ id: 'pk-ben', name: 'Ben', known: true, following: false, follow_known: role === 'owner', reason: 'Tagged #dub too' }] },
    },
    '/discover/explore/concerts': role === 'owner'
      ? { body: { section: 'concerts', needs: 'location', note: 'Set your city to see concerts near you.', items: [] } }
      : { body: { section: 'concerts', items: [] } },
    '/discover/explore/podcasts': {
      body: { section: 'podcasts', items: [{ kind: 'podcast', uri: 'https://example.org/pod', page: 'https://example.org/pod', title: 'Dub Radio Cast', artist: 'Host' }] },
    },
    '/discover/explore/new': {
      body: {
        section: 'new',
        items: [
          mkTrack(OWNED_URI, 'Owned New Song'),
          mkTrack('https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000777', 'Brand New Pubky Song', 'New Artist'),
        ],
      },
    },
    '/me/prefs': { body: prefs || { home_layout: { applies: 'default', value: null }, discover_layout: { applies: 'default', value: null }, quality: {} } },
  };
}

async function stubArt(context) {
  await context.route((u) => u.hostname === 'resources.tidal.com', (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
}

async function measureRowGaps(page, sel) {
  await page.waitForFunction(() => [...document.querySelectorAll('#sexplore .section, #main .section')].every((s) => {
    const t = getComputedStyle(s).transform;
    return !t || t === 'none';
  }), { timeout: 2000 }).catch(() => {});
  return page.evaluate((selector) => {
    const sp5 = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sp-5')) || 24;
    const els = [...document.querySelectorAll(selector)].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.width > 0;
    });
    const gaps = [];
    for (let i = 1; i < els.length; i++) {
      const prev = els[i - 1];
      const next = els[i];
      const gap = Math.round(next.getBoundingClientRect().top - prev.getBoundingClientRect().bottom);
      gaps.push({ prev: prev.id || prev.className, next: next.id || next.className, gap });
    }
    return { sp5, count: els.length, gaps };
  }, sel);
}

function checkRowGaps(res, label) {
  const bad = res.gaps.filter((g) => g.gap < res.sp5 || g.gap > res.sp5 * 1.5);
  check(res.count >= 2 && bad.length === 0, `${label}: all ${res.count} visible rows spaced cleanly >= ${res.sp5}px (${bad.map((b) => `${b.prev}->${b.next}:${b.gap}px`).join(', ') || 'ok'})`);
}

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Node owner at 1280px & 412px: Home = mine, Discover = new, dedup, Edit Home preserves non-Home IDs
    for (const [w, mobile] of [[1280, false], [412, true]]) {
      const at = `${w}px node owner`;
      const fixtures = buildNodeFixtures({ role: 'owner' });
      const { context, page, state } = await fx.create(browser, w, { mobile, tracks: [fx.track], albums: [fx.track.album], fixtures });
      await stubArt(context);
      try {
        await fx.go(page, '/');
        await page.waitForSelector('#h-listening .list-row', { timeout: 6000 });
        await page.waitForSelector('#h-svc-new .tile', { timeout: 6000 });
        await page.waitForSelector('#h-yours .srow', { timeout: 6000 });
        await page.waitForSelector('#h-discover-link', { timeout: 6000 });
        await sleep(200);

        const homeIds = await page.evaluate(() => [...document.querySelectorAll('#main section.section:not([hidden]), #h-discover-link')].map((s) => s.id));
        const wantHome = ['h-listening', 'h-played', 'h-collections', 'h-added', 'h-svc-lists', 'h-svc-albums', 'h-forgotten', 'h-yours', 'h-svc-new', 'h-discover-link'];
        check(JSON.stringify(homeIds) === JSON.stringify(wantHome), `${at}: Home exact section order (${homeIds.join(' > ')})`);
        checkRowGaps(await measureRowGaps(page, '#main section.section:not([hidden]), #h-discover-link'), `${at} Home`);

        const homeNewSub = await page.locator('#h-svc-new [data-tile]', { hasText: 'Brand New TIDAL LP' }).locator('.a').innerText();
        const homeNewNoYear = await page.locator('#h-svc-new [data-tile]', { hasText: 'Another Fresh EP' }).locator('.a').innerText();
        check(homeNewSub === 'Saved Band · 2026', `${at}: Home #h-svc-new tile shows artist · year (${JSON.stringify(homeNewSub)})`);
        check(homeNewNoYear === 'Other Band', `${at}: Home #h-svc-new tile shows artist when year is absent (${JSON.stringify(homeNewNoYear)})`);

        const addedText = await page.locator('#h-added').innerText();
        check(addedText.includes('Local Added LP') && addedText.includes('Bookmarked TIDAL Song'), `${at}: #h-added mixes local additions + service bookmarks`);
        check((await page.locator('#h-yours').innerText()).includes('Owned Song In Yours'), `${at}: #h-yours on Home keeps owned songs unfiltered`);

        const leakedDiscoverReqs = state.hits.filter((h) => h.v.startsWith('/discover/explore') || h.v.startsWith('/listenbrainz') || /\/sources\/[^/]+\/discover/.test(h.v));
        check(leakedDiscoverReqs.length === 0, `${at}: Home sends zero Discover/LB requests (${leakedDiscoverReqs.map((x) => x.v).join(', ')})`);

        // Click #h-discover-link -> opens Discover
        await page.locator('#h-discover-link').click();
        await page.waitForSelector('#ex-svc-new .tile', { timeout: 6000 });
        await page.waitForSelector('#ex-svc-discover .srow', { timeout: 6000 });
        await page.waitForSelector('#ex-lb .srow', { timeout: 6000 });
        await page.waitForSelector('#ex-new .srow', { timeout: 6000 });
        await sleep(200);

        const discIds = await page.evaluate(() => [...document.querySelectorAll('#sexplore section.section:not([hidden])')].map((s) => s.id));
        const wantDisc = ['ex-svc-new', 'ex-svc-discover', 'ex-lb', 'ex-following', 'ex-new-collections', 'ex-tags', 'ex-trending-songs', 'ex-trending-albums', 'ex-trending-artists', 'ex-similar-people', 'ex-concerts', 'ex-podcasts', 'ex-new'];
        check(JSON.stringify(discIds) === JSON.stringify(wantDisc), `${at}: Discover exact section order (${discIds.join(' > ')})`);
        checkRowGaps(await measureRowGaps(page, '#sexplore section.section:not([hidden])'), `${at} Discover (TIDAL+LB on)`);

        const discNewSub = await page.locator('#ex-svc-new [data-tile]', { hasText: 'Brand New TIDAL LP' }).locator('.a').innerText();
        const discMbSub = await page.locator('#ex-svc-new [data-tile]', { hasText: 'Node Artist Release' }).locator('.a').innerText();
        check(discNewSub === 'Saved Band · 2026', `${at}: Discover #ex-svc-new tile shows artist · year (${JSON.stringify(discNewSub)})`);
        check(discMbSub === 'Sefa · 2026', `${at}: Discover #ex-svc-new MusicBrainz tile shows artist · year (${JSON.stringify(discMbSub)})`);

        await page.click('#dedit');
        await page.waitForSelector('#ex-edit');
        await page.waitForSelector('#ex-new .srow', { timeout: 6000 });
        checkRowGaps(await measureRowGaps(page, '#sexplore section.section:not([hidden])'), `${at} Discover (Edit Discover open)`);
        await page.click('#ddone');
        await page.waitForSelector('#ex-new .srow', { timeout: 6000 });
        await page.waitForSelector('#ex-lb .srow', { timeout: 6000 });
        await page.waitForSelector('#ex-svc-discover .srow', { timeout: 6000 });

        const discText = await page.locator('#sexplore').innerText();
        check(!discText.includes('Owned Duplicate Track') && !discText.includes('Owned Trending Song') && !discText.includes('Bookmarked Trending Song') && !discText.includes('Owned New Song') && !discText.includes('Owned LB Track') && !discText.includes('Bookmarked TIDAL Song'), `${at}: Discover dedups owned & bookmarked tracks across all new-music rows`);
        check(discText.includes('Fresh Trending Song') && discText.includes('Brand New Pubky Song') && discText.includes('Fresh LB Track') && discText.includes('Suggested TIDAL Gem'), `${at}: Discover keeps non-owned new music`);
        check(discText.includes('Node Artist Release') && discText.includes('Brand New TIDAL LP'), `${at}: Discover #ex-svc-new merges TIDAL & library new releases`);
        check(!(await page.locator('#ex-svc-new').innerText()).includes('Saved TIDAL Album'), `${at}: Discover #ex-svc-new filters already saved album`);
        check(await page.locator('#ex-concerts [data-city]').isVisible(), `${at}: node owner sees Concerts city prompt on Discover`);
        await fx.cleanCopy(page);
        if (w === 1280) {
          await page.locator('#ex-svc-new [data-tile]', { hasText: 'Node Artist Release' }).click();
          await sleep(150);
          const itemPath = await page.evaluate(() => location.pathname);
          check(itemPath === '/album/mb-99999999-0000-4000-8000-000000000999', `${at}: /library/new-releases Single opens as /album/mb-... (${itemPath})`);
          check(!state.hits.some((h) => h.v.startsWith('/item/Single/')), `${at}: no invalid /item/Single request`);
        }
        check(state.errors.length === 0, `${at}: zero page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 2. Node listener: Discover shows public + personal-service rows without lb or Concerts city prompt, and Edit Discover hides lb
    {
      const fixtures = buildNodeFixtures({ role: 'listener' });
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track], fixtures });
      await fx.go(page, '/discover');
      await page.waitForSelector('#ex-trending-songs .srow', { timeout: 6000 });
      await page.waitForSelector('#ex-svc-discover .srow', { timeout: 6000 });
      await sleep(200);
      const discIds = await page.evaluate(() => [...document.querySelectorAll('#sexplore section.section:not([hidden])')].map((s) => s.id));
      check(discIds.includes('ex-svc-new') && discIds.includes('ex-svc-discover') && !discIds.includes('ex-lb') && !discIds.includes('ex-concerts'), `listener Discover includes personal svc rows and omits lb/empty concerts (${discIds.join(', ')})`);
      check((await page.locator('#ex-concerts [data-city]').count()) === 0, `listener Discover omits city prompt`);
      await page.click('#dedit');
      await page.waitForSelector('#ex-edit');
      check((await page.locator('#ex-edit [data-dshow="svc-new"]').count()) === 1 && (await page.locator('#ex-edit [data-dshow="lb"]').count()) === 0, 'listener Edit Discover keeps personal svc rows and hides owner-only lb');
      check(state.errors.length === 0, `listener Discover: zero page errors`);
      await context.close();
    }

    // 3. Phone mode (412px): Home = mine + POST /library/history metadata + albumless local song navigation; Discover = new without concerts/lb
    {
      const playHistoryPosts = [];
      const fixtures = {
        ...buildNodeFixtures({ role: 'owner' }),
        '/info': { body: { name: 'This phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'suggested-tags'] } },
        '/library/home': {
          body: {
            recently_played_items: [{ id: null, uri: 'https://tidal.com/browse/track/77', page: 'https://tidal.com/browse/track/77', playable: 'tidal:track:77', title: 'Recent Phone Song', artist: 'Phone Artist', album: 'Phone Album', kind: 'track', image: IMG(9) }],
            added_items: [{ id: 'lib-1', title: 'Phone Local Track', artist: 'Sefa', album: 'Journey', kind: 'track' }, { id: 'lib-8', title: 'Phone Local LP', artist: 'Four Tet', year: 2024, kind: 'album' }],
            forgotten: [fx.track],
          },
        },
        '/item/song/lib-1': { body: { title: 'Phone Local Track', artist: { name: 'Sefa' }, album: 'Journey', songs: [fx.track], plays_from: null } },
      };
      const { context, page, state } = await fx.create(browser, 412, { mobile: true, tracks: [fx.track], fixtures });
      await stubArt(context);
      await page.route('**/v1/library/history', async (r) => {
        if (r.request().method() === 'POST') playHistoryPosts.push(JSON.parse(r.request().postData() || '{}'));
        return r.fulfill({ status: 204, body: '' });
      });
      await page.route('**/v1/sources/tidal/stream/*', (r) => r.fulfill({ status: 200, contentType: 'audio/flac', body: Buffer.alloc(8) }));
      await context.addInitScript(() => {
        HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      });
      await fx.go(page, '/');
      await page.waitForSelector('#h-played .tile', { timeout: 6000 });
      await page.waitForSelector('#h-svc-new .tile', { timeout: 6000 });
      const phoneHomeIds = await page.evaluate(() => [...document.querySelectorAll('#main section.section:not([hidden]), #h-discover-link')].map((s) => s.id));
      check(phoneHomeIds.includes('h-played') && phoneHomeIds.includes('h-added') && phoneHomeIds.includes('h-svc-lists') && phoneHomeIds.includes('h-svc-albums') && phoneHomeIds.includes('h-svc-new') && phoneHomeIds.includes('h-discover-link'), `phone Home shows mine + svc-new + discover link (${phoneHomeIds.join(', ')})`);
      const phoneAddedSub = await page.locator('#h-added [data-tile]', { hasText: 'Phone Local LP' }).locator('.a').innerText();
      check(phoneAddedSub === 'Four Tet · 2024', `phone Home #h-added album tile shows artist · year (${JSON.stringify(phoneAddedSub)})`);
      const phoneHomeNewSub = await page.locator('#h-svc-new [data-tile]', { hasText: 'Brand New TIDAL LP' }).locator('.a').innerText();
      check(phoneHomeNewSub === 'Saved Band · 2026', `phone Home #h-svc-new tile shows artist · year (${JSON.stringify(phoneHomeNewSub)})`);
      check(state.hits.filter((h) => h.v.startsWith('/discover/explore')).length === 0, 'phone Home sends zero /discover/explore requests');
      // Layout > Phone (fine pointer) Home footer Discover button stays >= 44 px
      {
        const lpFixtures = { ...buildNodeFixtures({ role: 'owner' }), '/info': { body: { name: 'Fixture node', library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } } };
        const lp = await fx.create(browser, 412, { mobile: false, touch: false, tracks: [fx.track], albums: [fx.track.album], fixtures: lpFixtures });
        await stubArt(lp.context);
        await lp.context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await fx.go(lp.page, '/');
        await lp.page.waitForSelector('#h-discover-link', { timeout: 6000 });
        const dBox = await lp.page.evaluate(() => { const r = document.getElementById('h-discover-link').getBoundingClientRect(); return { h: Math.round(r.height * 10) / 10, over: document.documentElement.scrollWidth - innerWidth }; });
        check(dBox.h >= 43.5 && dBox.over <= 0, `412px Layout > Phone #h-discover-link target height >= 44 px (${JSON.stringify(dBox)})`);
        await lp.context.close();
      }

      // Clicking an albumless local track in phone #h-added opens /item/song/... (never /item/track/... or /item/album/...)
      await page.locator('#h-added [data-tile]', { hasText: 'Phone Local Track' }).click();
      await sleep(150);
      const localSongPath = await page.evaluate(() => location.pathname);
      check(localSongPath === '/song/lib-1' && state.hits.some((h) => h.v === '/item/song/lib-1'), `phone albumless local track opens /song/lib-1 & requests /item/song/lib-1 (${localSongPath})`);
      check(!state.hits.some((h) => h.v.startsWith('/item/track/') || h.v.startsWith('/item/album/lib-1')), 'no bad /item/track or /item/album call for albumless song');

      // Go to Discover -> verify no concerts / lb rows on phone mode (or in Edit Discover), and tap song sends metadata in /library/history
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-trending-songs .srow', { timeout: 6000 });
      await page.waitForSelector('#ex-svc-new .tile', { timeout: 6000 });
      await page.waitForSelector('#ex-svc-discover .srow', { timeout: 6000 });
      await sleep(250);
      const phoneDiscSub = await page.locator('#ex-svc-new [data-tile]', { hasText: 'Brand New TIDAL LP' }).locator('.a').innerText();
      check(phoneDiscSub === 'Saved Band · 2026', `phone Discover #ex-svc-new tile shows artist · year (${JSON.stringify(phoneDiscSub)})`);
      checkRowGaps(await measureRowGaps(page, '#sexplore section.section:not([hidden])'), 'phone Discover (TIDAL on)');
      check(await page.locator('#ex-concerts').count() === 0 && await page.locator('#ex-lb').count() === 0, 'phone Discover omits concerts and lb rows');
      await page.click('#dedit');
      await page.waitForSelector('#ex-edit');
      check((await page.locator('#ex-edit [data-dshow="concerts"]').count()) === 0 && (await page.locator('#ex-edit [data-dshow="lb"]').count()) === 0, 'phone Edit Discover hides node-only concerts and lb rows');
      await page.click('#ddone');
      await page.locator('#ex-trending-songs [data-srow]').first().tap();
      await sleep(300);
      check(playHistoryPosts.some((p) => p.title === 'Fresh Trending Song' && p.artist === 'Trend Artist'), `phone play sends metadata in POST /v1/library/history (${JSON.stringify(playHistoryPosts)})`);
      check(state.errors.length === 0, `phone mode: zero page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 4. Legacy home_layout inheritance + Edit Home preserves non-Home IDs + Edit Discover saves discover_layout + admin Settings default
    {
      const putHomeLayouts = [];
      const putDiscLayouts = [];
      const legacyPrefs = {
        home_layout: { applies: 'yours', value: { order: ['concerts', 'following', 'played', 'added', 'podcasts'], hidden: ['podcasts', 'forgotten'] } },
        discover_layout: { applies: 'default', value: null },
        quality: {},
      };
      const fixtures = buildNodeFixtures({ role: 'admin', prefs: legacyPrefs });
      fixtures['/discover/explore/concerts'] = { body: { section: 'concerts', items: [{ kind: 'concert', uri: 'https://example.org/gig', title: 'Zurich Live', artist: 'Band' }] } };
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track], albums: [fx.track.album], fixtures });
      await stubArt(context);
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-following .srow', { timeout: 6000 });
      await page.waitForSelector('#ex-concerts .list-row, #ex-concerts .hbody > *', { timeout: 6000 });
      const inheritedOrder = await page.evaluate(() => [...document.querySelectorAll('#sexplore section.section:not([hidden])')].map((s) => s.id));
      check(inheritedOrder.indexOf('ex-concerts') < inheritedOrder.indexOf('ex-following') && inheritedOrder.indexOf('ex-following') < inheritedOrder.indexOf('ex-new-collections') && !inheritedOrder.includes('ex-podcasts'), `Discover inherits legacy home_layout order and hidden podcasts (${inheritedOrder.join(' > ')})`);
      await context.close();
    }

    {
      const putPrefsBodies = [];
      const putAdminHome = [];
      const putAdminDisc = [];
      const legacyPrefs = {
        home_layout: { applies: 'yours', value: { order: ['concerts', 'following', 'played', 'added', 'podcasts'], hidden: ['podcasts', 'forgotten'] } },
        discover_layout: { applies: 'default', value: null },
        quality: {},
      };
      const fixtures = buildNodeFixtures({ role: 'admin', prefs: legacyPrefs });
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track], albums: [fx.track.album], fixtures });
      await stubArt(context);
      await page.route('**/v1/me/prefs', async (r) => {
        if (r.request().method() === 'PUT') {
          const b = JSON.parse(r.request().postData() || '{}');
          putPrefsBodies.push(b);
          if (b.home_layout !== undefined) fixtures['/me/prefs'].body.home_layout = b.home_layout ? { applies: 'yours', value: b.home_layout } : { applies: 'default', value: null };
          if (b.discover_layout !== undefined) fixtures['/me/prefs'].body.discover_layout = b.discover_layout ? { applies: 'yours', value: b.discover_layout } : { applies: 'default', value: null };
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixtures['/me/prefs'].body) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixtures['/me/prefs'].body) });
      });
      await page.route('**/v1/home/layout', async (r) => {
        if (r.request().method() === 'PUT') {
          const b = JSON.parse(r.request().postData() || '{}');
          putAdminHome.push(b);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ order: [], hidden: [] }) });
      });
      await page.route('**/v1/discover/layout', async (r) => {
        if (r.request().method() === 'PUT') {
          const b = JSON.parse(r.request().postData() || '{}');
          putAdminDisc.push(b);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ order: [], hidden: [] }) });
      });

      await fx.go(page, '/');
      await page.waitForSelector('#hedit');
      await page.click('#hedit');
      await page.waitForSelector('#h-edit [data-hup="1"]');
      await page.click('#h-edit [data-hup="1"]');
      await sleep(200);
      const lastHomePut = putPrefsBodies.findLast((b) => b.home_layout);
      check(lastHomePut && lastHomePut.home_layout.order.includes('concerts') && lastHomePut.home_layout.hidden.includes('podcasts'), `Edit Home preserves non-Home Discover IDs (${JSON.stringify(lastHomePut && lastHomePut.home_layout)})`);

      await fx.go(page, '/search');
      await page.waitForSelector('#dedit');
      await page.click('#dedit');
      await page.waitForSelector('#ex-edit [data-dshow="podcasts"]');
      await page.click('#ex-edit [data-dshow="podcasts"]');
      await sleep(200);
      const lastDiscPut = putPrefsBodies.findLast((b) => b.discover_layout);
      check(lastDiscPut && !lastDiscPut.discover_layout.hidden.includes('podcasts'), `Edit Discover saves discover_layout cleanly (${JSON.stringify(lastDiscPut && lastDiscPut.discover_layout)})`);

      await fx.go(page, '/settings/nodehome');
      await page.waitForSelector('#sethomedefault:not([disabled])', { timeout: 6000 });
      await page.click('#sethomedefault');
      await sleep(250);
      check(putAdminHome.length === 1 && putAdminDisc.length === 1, `admin Make my Home the default saves both /home/layout and /discover/layout (${putAdminHome.length}, ${putAdminDisc.length})`);
      check(state.errors.length === 0, `layouts & admin default: zero page errors`);
      await context.close();
    }

    // 5. New account (no plays, services off vs service bookmarks, partial failure tolerance)
    {
      const fixtures = {
        ...buildNodeFixtures({ role: 'owner' }),
        '/zones': { body: [] },
        '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
        '/playlists': { body: [] },
        '/favourites': { body: { uris: [], tracks: [], albums: [], artists: [], other: [] } },
        '/home/yours': { body: { section: 'yours', items: [] } },
        '/sources/tidal/library/new': { status: 500, body: { error: 'TIDAL new releases failed' } },
      };
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [], albums: [], fixtures });
      await stubArt(context);
      await fx.go(page, '/');
      await page.waitForSelector('#h-added .tile', { timeout: 6000 });
      await page.waitForSelector('#h-svc-albums .tile', { timeout: 6000 });
      check(await page.locator('#h-none').isHidden() && await page.locator('#h-added').isVisible() && await page.locator('#h-svc-lists').isVisible(), 'new account with service bookmarks shows them at once even when svc-new 500s');
      check(state.errors.length === 0, 'new account partial failure: zero page errors');
      await context.close();
    }

    // 6. Discover row spacing matrix: Suggested on TIDAL on/off x ListenBrainz on/off (412 & 1280 node, 412 phone) + cold Home dedup
    for (const [w, mobile, phone] of [[1280, false, false], [412, true, false], [412, true, true]]) {
      const combos = phone ? [[true, false], [false, false]] : [[true, false], [false, true], [false, false]];
      for (const [tidalDisc, lbOn] of combos) {
        const fixtures = buildNodeFixtures({ role: 'owner' });
        if (phone) fixtures['/info'] = { body: { name: 'This phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'suggested-tags'] } };
        if (!tidalDisc) fixtures['/sources/tidal/discover'] = { body: { source: 'tidal', items: [], reasons: [] } };
        if (!lbOn) fixtures['/listenbrainz'] = { body: { connected: false } };
        const { context, page, state } = await fx.create(browser, w, { mobile, tracks: [fx.track], albums: [fx.track.album], fixtures });
        await stubArt(context);
        await fx.go(page, '/search');
        await page.waitForSelector('#ex-following .srow', { timeout: 6000 });
        if (lbOn) await page.waitForSelector('#ex-lb .srow', { timeout: 6000 });
        if (tidalDisc) await page.waitForSelector('#ex-svc-discover .srow', { timeout: 6000 });
        await sleep(200);
        checkRowGaps(await measureRowGaps(page, '#sexplore section.section:not([hidden])'), `${w}px ${phone ? 'phone' : 'node'} Discover (tidalDisc=${tidalDisc}, lb=${lbOn})`);
        check(state.errors.length === 0, `${w}px ${phone ? 'phone' : 'node'} Discover (tidalDisc=${tidalDisc}, lb=${lbOn}): zero errors`);
        await context.close();
      }
    }

    // Cold Home load (empty localStorage, slow /sources/tidal/library/albums, /library/home, /favourites):
    // #h-svc-new still filters saved TIDAL album, local album, and bookmarked album, even when svc-albums is hidden
    for (const hideAlbums of [false, true]) {
      const fixtures = buildNodeFixtures({ role: 'owner' });
      fixtures['/favourites'].body.uris.push('https://tidal.com/browse/album/888');
      fixtures['/sources/tidal/library/new'].body.items.push(
        {
          id: 'album:999',
          title: 'Local Added LP',
          creator: 'Local Artist',
          year: 2024,
          kind: 'album',
          image: IMG(7),
          url: 'https://tidal.com/browse/album/999',
        },
        {
          id: 'album:888',
          title: 'Bookmarked LP',
          creator: 'BM Band',
          year: 2025,
          kind: 'album',
          image: IMG(8),
          url: 'https://tidal.com/browse/album/888',
        },
      );
      if (hideAlbums) {
        fixtures['/me/prefs'] = {
          body: {
            home_layout: { applies: 'yours', value: { order: ['played', 'added', 'svc-new'], hidden: ['svc-albums'] } },
            discover_layout: { applies: 'default', value: null },
            quality: {},
          },
        };
      }
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [fx.track],
        albums: [fx.track.album],
        fixtures,
        delay: (v) => (['/sources/tidal/library/albums', '/library/home', '/favourites'].includes(v) ? 150 : 0),
      });
      await stubArt(context);
      await fx.go(page, '/');
      if (!hideAlbums) await page.waitForSelector('#h-svc-albums .tile', { timeout: 6000 });
      await page.waitForSelector('#h-svc-new .tile', { timeout: 6000 });
      await sleep(250);
      const hNewText = await page.locator('#h-svc-new').innerText();
      check(!hNewText.includes('Saved TIDAL Album') && !hNewText.includes('Local Added LP') && !hNewText.includes('Bookmarked LP') && hNewText.includes('Brand New TIDAL LP'), `cold Home (hideAlbums=${hideAlbums}) #h-svc-new filters saved, local & bookmarked albums (${hNewText.replace(/\s+/g, ' ').trim()})`);
      check(state.errors.length === 0, `cold Home (hideAlbums=${hideAlbums}) dedup: zero page errors`);
      await context.close();
    }

    // Cold Discover when /favourites is slow: ensureFavourites waits for in-flight favLoad so bookmarked song does not leak
    {
      const fixtures = buildNodeFixtures({ role: 'owner' });
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [fx.track],
        albums: [fx.track.album],
        fixtures,
        delay: (v) => (v === '/favourites' ? 200 : 0),
      });
      await stubArt(context);
      await fx.go(page, '/discover');
      await page.waitForSelector('#ex-trending-songs .srow', { timeout: 6000 });
      await page.waitForSelector('#ex-lb .srow', { timeout: 6000 });
      await sleep(250);
      const discText = await page.locator('#sexplore').innerText();
      check(!discText.includes('Owned Trending Song') && !discText.includes('Owned LB Track') && discText.includes('Fresh Trending Song'), 'cold Discover waits for slow /favourites before rendering deduped rows');
      check(state.errors.length === 0, 'cold Discover slow /favourites: zero page errors');
      await context.close();
    }

    // Discover row spacing when #ex-needcontact is shown and Pubky rows collapse on failure
    {
      const fixtures = buildNodeFixtures({ role: 'owner' });
      fixtures['/discover/explore/following'] = { body: { section: 'following', needs: 'contact', items: [], note: 'Set contact' } };
      fixtures['/discover/explore/tags'] = { body: { section: 'tags', needs: 'contact', items: [], note: 'Set contact' } };
      fixtures['/discover/explore/trending-songs'] = { status: 500, body: { error: 'Pubky down' } };
      fixtures['/discover/explore/trending-albums'] = { status: 500, body: { error: 'Pubky down' } };
      const { context, page, state } = await fx.create(browser, 412, { mobile: true, tracks: [fx.track], fixtures });
      await stubArt(context);
      await fx.go(page, '/discover');
      await page.waitForSelector('#ex-needcontact', { timeout: 6000 });
      await page.waitForSelector('#ex-trending-songs [data-hretry]', { timeout: 6000 });
      await sleep(250);
      checkRowGaps(await measureRowGaps(page, '#sexplore section.section:not([hidden])'), '412px node Discover (needcontact + collapsed failLine)');
      check(state.errors.length === 0, '412px node Discover needcontact + failLine: zero page errors');
      await context.close();
    }
    // Slow Home GET /playlists must not overwrite a newer collection list kept by askPlaylists()
    {
      const fixtures = buildNodeFixtures({ role: 'owner' });
      fixtures['/library/home'].body.forgotten = [fx.track];
      const oldList = [{ id: 'c-old', name: 'Old Collection', items: 1, tracks_only: true, covers: [] }];
      const newList = [
        { id: 'c-new', name: 'Fresh Collection', items: 1, tracks_only: true, covers: [] },
        ...oldList,
      ];
      let releaseHomePls = null;
      let plGets = 0;
      let created = false;
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track], fixtures });
      await stubArt(context);
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        let getN = 0;
        window.__pl2Settled = false;
        window.__pl3Settled = false;
        window.fetch = (...args) => {
          const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
          const method = (args[1] && args[1].method) || (args[0] && args[0].method) || 'GET';
          const p = origFetch(...args);
          if (method.toUpperCase() === 'GET' && /\/v1\/playlists$/.test(url)) {
            getN += 1;
            const n = getN;
            if (n === 2 || n === 3) {
              p.then((r) => r.clone().text().catch(() => ''), () => {}).finally(() => {
                setTimeout(() => {
                  if (n === 2) window.__pl2Settled = true;
                  if (n === 3) window.__pl3Settled = true;
                }, 0);
              });
            }
          }
          return p;
        };
      });
      await page.route('**/v1/playlists', async (route, req) => {
        if (req.method() === 'POST') {
          created = true;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ summary: newList[0] }),
          });
        }
        if (req.method() !== 'GET') return route.fallback();
        plGets += 1;
        if (plGets === 2) {
          await new Promise((res) => { releaseHomePls = res; });
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(oldList) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(created ? newList : oldList) });
      });
      await page.route('**/v1/playlists/c-new/items', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ summary: newList[0] }),
      }));
      try {
        await fx.go(page, '/collections');
        await page.waitForSelector('[data-pl="c-old"]', { timeout: 5000 });
        await page.click('.nav-item[data-view="home"]');
        await page.waitForSelector('#h-forgotten [data-smore]', { timeout: 5000 });
        const waitPls = Date.now() + 5000;
        while (!releaseHomePls) {
          if (Date.now() > waitPls) throw new Error('Home GET /playlists was not sent');
          await sleep(20);
        }
        await page.locator('#h-forgotten .srow').first().hover();
        await page.click('#h-forgotten [data-smore="0"]', { force: true });
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] [data-ppnew]', { timeout: 5000 });
        await page.fill('dialog[open] #ppq', 'Fresh Collection');
        await page.click('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]') && window.__pl3Settled === true, null, { timeout: 5000 });
        releaseHomePls();
        await page.waitForFunction(() => window.__pl2Settled === true && !!document.querySelector('#h-collections'), null, { timeout: 5000 });
        const homeCols = await page.locator('#h-collections').innerText();
        check(homeCols.includes('Fresh Collection'), `slow Home /playlists shows Fresh Collection on Home (${homeCols.replace(/\s+/g, ' ').trim()})`);
        await page.locator('#h-forgotten .srow').first().hover();
        await page.click('#h-forgotten [data-smore="0"]', { force: true });
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] .picker', { timeout: 5000 });
        const pickerText = await page.locator('dialog[open]').innerText();
        check(pickerText.includes('Fresh Collection'), `slow Home /playlists does not overwrite newer state.playlists (${pickerText.replace(/\s+/g, ' ').trim()})`);
        check(state.errors.length === 0, `slow Home /playlists: zero page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // Regression: delayed stale Home GET /playlists + failed follow-up (503) must keep kept collections on Home
    {
      const fixtures = buildNodeFixtures({ role: 'owner' });
      fixtures['/library/home'].body.forgotten = [fx.track];
      const oldList = [{ id: 'c-old', name: 'Old Collection', items: 1, tracks_only: true, covers: [] }];
      const fresh = { id: 'c-new', name: 'Fresh Collection', items: 1, tracks_only: true, covers: [] };
      let releaseHomePls = null;
      let plGets = 0;
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track], fixtures });
      await stubArt(context);
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        let getN = 0;
        window.__pl4Settled = false;
        window.fetch = (...args) => {
          const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
          const method = (args[1] && args[1].method) || (args[0] && args[0].method) || 'GET';
          const p = origFetch(...args);
          if (method.toUpperCase() === 'GET' && /\/v1\/playlists$/.test(url)) {
            getN += 1;
            if (getN === 4) {
              p.then((r) => r.clone().text().catch(() => ''), () => {}).finally(() => {
                setTimeout(() => { window.__pl4Settled = true; }, 0);
              });
            }
          }
          return p;
        };
      });
      await page.route('**/v1/playlists', async (route, req) => {
        if (req.method() === 'POST') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: fresh }) });
        }
        if (req.method() !== 'GET') return route.fallback();
        plGets += 1;
        if (plGets === 1) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(oldList) });
        if (plGets === 2) {
          await new Promise((res) => { releaseHomePls = res; });
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(oldList) });
        }
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) });
      });
      await page.route('**/v1/playlists/c-new/items', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ summary: fresh }),
      }));
      try {
        await fx.go(page, '/collections');
        await page.waitForSelector('[data-pl="c-old"]', { timeout: 5000 });
        await page.click('.nav-item[data-view="home"]');
        await page.waitForSelector('#h-forgotten [data-smore]', { timeout: 5000 });
        await page.waitForFunction(() => !!document.querySelector('#h-collections'), null, { timeout: 5000 });
        const waitPls = Date.now() + 5000;
        while (!releaseHomePls) {
          if (Date.now() > waitPls) throw new Error('Home GET /playlists was not sent');
          await sleep(20);
        }
        await page.locator('#h-forgotten .srow').first().hover();
        await page.click('#h-forgotten [data-smore="0"]', { force: true });
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] [data-ppnew]', { timeout: 5000 });
        await page.fill('dialog[open] #ppq', 'Fresh Collection');
        await page.click('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
        const waitGet3 = Date.now() + 5000;
        while (plGets < 3) {
          if (Date.now() > waitGet3) throw new Error('Follow-up GET /playlists after create was not sent');
          await sleep(20);
        }
        releaseHomePls();
        await page.waitForFunction(() => window.__pl4Settled === true, null, { timeout: 5000 });
        const hasCols = await page.locator('#h-collections').count();
        const colText = hasCols ? await page.locator('#h-collections').innerText() : '';
        check(hasCols === 1 && colText.includes('Fresh Collection') && colText.includes('Old Collection'), `failed follow-up /playlists keeps Fresh Collection and Old Collection on Home (count=${hasCols}, text=${colText.replace(/\s+/g, ' ').trim()})`);
        check(state.errors.length === 0, `failed follow-up /playlists: zero page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // Edit Home and Edit Discover keep keyboard focus across toggle, checkbox, Move up/down (including boundary arrows), Done, and PUT /me/prefs rollback
    for (const cfg of [{ width: 360, mobile: true, label: '360px phone' }, { width: 1280, mobile: false, label: '1280px desktop' }]) {
      const fixtures = buildNodeFixtures({ role: 'owner' });
      let failPut = false;
      let putCount = 0;
      let holdPut = null;
      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, tracks: [fx.track], fixtures });
      await stubArt(context);
      await context.route('**/v1/me/prefs', async (r) => {
        if (r.request().method() !== 'PUT') return r.fallback();
        putCount++;
        if (holdPut) await holdPut();
        if (failPut) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'prefs save failed' }) });
        const body = JSON.parse(r.request().postData() || '{}');
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            home_layout: { applies: 'yours', value: body.home_layout || { order: [], hidden: [] } },
            discover_layout: { applies: 'yours', value: body.discover_layout || { order: [], hidden: [] } },
            quality: {},
          }),
        });
      });

      const active = () => page.evaluate(() => {
        const el = document.activeElement;
        return el ? { tag: el.tagName, id: el.id, ds: { ...el.dataset }, disabled: !!el.disabled } : null;
      });
      const rowShowKey = (prefix, idx) => page.evaluate(({ prefix, idx }) => {
        const rows = document.querySelectorAll('.homeedit .list-row');
        const input = rows[idx]?.querySelector(`[data-${prefix}show]`);
        return input ? input.dataset[`${prefix}show`] : null;
      }, { prefix, idx });
      const waitQuiet = async (fn) => {
        const putP = page.waitForResponse((res) => res.url().endsWith('/v1/me/prefs') && res.request().method() === 'PUT', { timeout: 6000 });
        await fn();
        await putP;
        await sleep(50);
      };

      // Home editor
      await fx.go(page, '/');
      await page.waitForSelector('#hedit', { timeout: 6000 });
      await page.focus('#hedit');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#h-edit', { timeout: 6000 });
      let a = await active();
      check(a && a.id === 'hedit', `${cfg.label} Edit Home: Enter on #hedit keeps focus on #hedit (${JSON.stringify(a)})`);

      const homeKey1 = await rowShowKey('h', 1);
      await page.focus(`[data-hshow="${homeKey1}"]`);
      await waitQuiet(() => page.keyboard.press('Space'));
      a = await active();
      check(a && a.ds.hshow === homeKey1, `${cfg.label} Edit Home: Space on row checkbox keeps focus on ${homeKey1} (${JSON.stringify(a)})`);

      // Move row 1 -> 0: up becomes disabled at 0 so focus moves to row 0's down button
      await page.focus('#h-edit [data-hup="1"]');
      await waitQuiet(() => page.keyboard.press('Enter'));
      a = await active();
      check(a && a.ds.hdown === '0' && !a.disabled && (await rowShowKey('h', 0)) === homeKey1, `${cfg.label} Edit Home: moving row 1 to top focuses enabled Move down at 0 (${JSON.stringify(a)})`);

      // Move row 0 -> 1: down stays enabled at 1
      await waitQuiet(() => page.keyboard.press('Enter'));
      a = await active();
      check(a && a.ds.hdown === '1' && !a.disabled && (await rowShowKey('h', 1)) === homeKey1, `${cfg.label} Edit Home: moving row 0 down keeps focus on Move down at 1 (${JSON.stringify(a)})`);

      // Move second-to-last row to bottom: down becomes disabled so focus moves to Move up at last
      const homeLen = await page.locator('#h-edit .list-row').count();
      const homePenultKey = await rowShowKey('h', homeLen - 2);
      await page.focus(`#h-edit [data-hdown="${homeLen - 2}"]`);
      await waitQuiet(() => page.keyboard.press('Enter'));
      a = await active();
      check(a && a.ds.hup === String(homeLen - 1) && !a.disabled && (await rowShowKey('h', homeLen - 1)) === homePenultKey, `${cfg.label} Edit Home: moving row to bottom focuses enabled Move up at ${homeLen - 1} (${JSON.stringify(a)})`);

      // Failed PUT /me/prefs rollback while focused on an editor control restores focus on the rolled-back row
      failPut = true;
      const beforeFailPuts = putCount;
      const failResP = page.waitForResponse((res) => res.url().endsWith('/v1/me/prefs') && res.request().method() === 'PUT' && res.status() === 500, { timeout: 6000 });
      await page.focus(`#h-edit [data-hup="${homeLen - 1}"]`);
      await page.keyboard.press('Enter');
      await failResP;
      await page.waitForFunction(({ idx, want }) => {
        const rows = document.querySelectorAll('#h-edit .list-row');
        const input = rows[idx]?.querySelector('[data-hshow]');
        return input && input.dataset.hshow === want;
      }, { idx: homeLen - 1, want: homePenultKey }, { timeout: 6000 });
      a = await active();
      check(putCount === beforeFailPuts + 1 && a && a.ds.hup === String(homeLen - 1) && !a.disabled && (await rowShowKey('h', homeLen - 1)) === homePenultKey, `${cfg.label} Edit Home: failed PUT /me/prefs rollback reverts order and keeps focus on Move up at ${homeLen - 1} (${JSON.stringify(a)})`);
      failPut = false;

      // Delayed PUT /me/prefs fails after leaving and returning to Home: visible order rolls back
      const homeKey0 = await rowShowKey('h', 0);
      const homeMoveKey = await rowShowKey('h', 1);
      let relHomePut = null;
      let homePutSent = false;
      holdPut = () => new Promise((res) => { homePutSent = true; relHomePut = res; });
      failPut = true;
      await page.focus('#h-edit [data-hup="1"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => true);
      const putWaitStartHome = Date.now();
      while (!homePutSent) {
        if (Date.now() - putWaitStartHome > 5000) throw new Error(`${cfg.label} Edit Home: PUT /me/prefs not sent within 5s`);
        await sleep(20);
      }
      await page.locator(cfg.mobile ? '[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]').click();
      await page.waitForSelector('#pllist', { timeout: 6000 });
      await page.locator(cfg.mobile ? '[data-bnav="home"]' : '.nav-item[data-view="home"]').click();
      await page.waitForSelector('#h-edit', { timeout: 6000 });
      check((await rowShowKey('h', 0)) === homeMoveKey, `${cfg.label} Edit Home: returning before delayed PUT settles shows pending order`);
      const homeFailP = page.waitForResponse((res) => res.url().endsWith('/v1/me/prefs') && res.request().method() === 'PUT' && res.status() === 500, { timeout: 6000 });
      relHomePut();
      await homeFailP;
      const homeRolledBack = await page.waitForFunction(({ want }) => {
        const input = document.querySelector('#h-edit .list-row [data-hshow]');
        return input && input.dataset.hshow === want;
      }, { want: homeKey0 }, { timeout: 3000 }).then(() => true, () => false);
      check(homeRolledBack, `${cfg.label} Edit Home: failed PUT /me/prefs after leaving and returning redraws rolled-back order (${await rowShowKey('h', 0)})`);
      holdPut = null;
      failPut = false;

      await page.focus('#hdone');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('#h-edit'), null, { timeout: 6000 });
      a = await active();
      check(a && a.id === 'hedit', `${cfg.label} Edit Home: Done returns focus to #hedit (${JSON.stringify(a)})`);

      // Discover editor (even while /discover/explore/* sections are still slow)
      await context.route('**/discover/explore/*', async (r) => { await sleep(200); return r.fallback(); });
      await fx.go(page, '/discover');
      await page.waitForSelector('#dedit', { timeout: 6000 });
      await page.focus('#dedit');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#ex-edit', { timeout: 6000 });
      a = await active();
      check(a && a.id === 'dedit', `${cfg.label} Edit Discover: Enter on #dedit keeps focus on #dedit (${JSON.stringify(a)})`);

      const discKey1 = await rowShowKey('d', 1);
      await page.focus(`[data-dshow="${discKey1}"]`);
      await waitQuiet(() => page.keyboard.press('Space'));
      a = await active();
      check(a && a.ds.dshow === discKey1, `${cfg.label} Edit Discover: Space on row checkbox keeps focus on ${discKey1} (${JSON.stringify(a)})`);

      await page.focus('#ex-edit [data-dup="1"]');
      await waitQuiet(() => page.keyboard.press('Enter'));
      a = await active();
      check(a && a.ds.ddown === '0' && !a.disabled && (await rowShowKey('d', 0)) === discKey1, `${cfg.label} Edit Discover: moving row 1 to top focuses enabled Move down at 0 (${JSON.stringify(a)})`);

      // Delayed PUT /me/prefs fails after leaving and returning to Discover: visible order rolls back without stealing #city focus
      const discKey0 = await rowShowKey('d', 0);
      const discMoveKey = await rowShowKey('d', 1);
      let relDiscPut = null;
      let discPutSent = false;
      holdPut = () => new Promise((res) => { discPutSent = true; relDiscPut = res; });
      failPut = true;
      await page.focus('#ex-edit [data-dup="1"]');
      await page.keyboard.press('Enter');
      const putWaitStartDisc = Date.now();
      while (!discPutSent) {
        if (Date.now() - putWaitStartDisc > 5000) throw new Error(`${cfg.label} Edit Discover: PUT /me/prefs not sent within 5s`);
        await sleep(20);
      }
      await page.locator(cfg.mobile ? '[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]').click();
      await page.waitForSelector('#pllist', { timeout: 6000 });
      await page.locator(cfg.mobile ? '[data-bnav="search"]' : '.nav-item[data-view="search"]').click();
      await page.waitForSelector('#ex-edit', { timeout: 6000 });
      await page.waitForSelector('[data-city]', { timeout: 6000 });
      const hasCity = (await page.locator('[data-city]').count()) > 0;
      if (hasCity) await page.focus('[data-city]');
      check((await rowShowKey('d', 0)) === discMoveKey, `${cfg.label} Edit Discover: returning before delayed PUT settles shows pending order`);
      const discFailP = page.waitForResponse((res) => res.url().endsWith('/v1/me/prefs') && res.request().method() === 'PUT' && res.status() === 500, { timeout: 6000 });
      relDiscPut();
      await discFailP;
      const discRolledBack = await page.waitForFunction(({ want }) => {
        const input = document.querySelector('#ex-edit .list-row [data-dshow]');
        return input && input.dataset.dshow === want;
      }, { want: discKey0 }, { timeout: 3000 }).then(() => true, () => false);
      if (hasCity) await page.waitForSelector('[data-city]', { timeout: 6000 });
      const afterDiscRb = await active();
      check(discRolledBack && (!hasCity || afterDiscRb?.ds?.city != null), `${cfg.label} Edit Discover: failed PUT /me/prefs after leaving and returning redraws rolled-back order without stealing focus (${await rowShowKey('d', 0)}, active=${JSON.stringify(afterDiscRb)})`);
      holdPut = null;
      failPut = false;

      await page.focus('#ddone');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('#ex-edit'), null, { timeout: 6000 });
      a = await active();
      check(a && a.id === 'dedit', `${cfg.label} Edit Discover: Done returns focus to #dedit (${JSON.stringify(a)})`);

      check(state.errors.length === 0, `${cfg.label} Edit Home/Discover focus: zero page errors`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
