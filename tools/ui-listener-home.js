// Listener Home, History playback, Discover, and Service pages at 412 px (phone) and 1280 px (desktop):
// - landing on `/` opens Home with the Home nav button visible (no redirect to Albums);
// - listener without a homeserver link or with an older grant still opens Home with everything that
//   works and shows a one-line note without popping Ring;
// - listener with zero music shows TIDAL/Qobuz buttons in Connect your music without "Add a folder";
// - listener sees their own Recently played, Forgotten bookmarks, Yours on Pubky, and their own
//   streaming service rows (and source-item / source-artist pages), never the owner's;
// - playing a streaming song in This browser posts its metadata to /v1/library/history;
// - a new page with an older node (403 on /library/home) still opens cleanly;
// - no page errors, no error toasts, and no sideways scroll at 412 or 1280 px.
// Fixture only: NODE_PATH=/scratch/tmp/pw/node_modules node tools/ui-listener-home.js <repo> <shots dir>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const { create, go, track, cleanCopy } = require('./ui-fixture');

const OUT = process.argv[3] || '/tmp/ui-listener-home';
fs.mkdirSync(OUT, { recursive: true });

const ANN = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const LISTENER_CAN = [
  'artwork', 'session', 'library', 'zone_list', 'zone_use', 'collections',
  'own', 'own_play', 'own_sign_in_state', 'own_sign_in',
];

function listenerSources() {
  return [
    { id: 'archive', name: 'Internet Archive', description: 'Live Music Archive', status: 'ready', enabled: true, features: ['search', 'play'], stage: 'stable', downloadable: false, healthy: true },
    { id: 'tidal', name: 'TIDAL', description: 'TIDAL', status: 'ready', enabled: true, features: ['search', 'play', 'connect', 'artists', 'library', 'playlists'], stage: 'stable', downloadable: false, healthy: true },
    { id: 'qobuz', name: 'Qobuz', description: 'Qobuz', status: 'needs sign-in', enabled: true, features: ['search', 'play', 'artists', 'library'], stage: 'beta', downloadable: false, healthy: false },
  ];
}

function listenerHomePayload() {
  return {
    bookmarked_albums: [{ id: 10, title: 'Listener Album', album_artist: 'Listener Artist', year: 2024 }],
    favourite_albums: [{ id: 10, title: 'Listener Album', album_artist: 'Listener Artist', year: 2024 }],
    recently_added: [{ id: 20, title: 'Shared Library Album', album_artist: 'Node Artist', year: 2024 }],
    recently_played: [{ id: 10, title: 'Listener Album', album_artist: 'Listener Artist', year: 2024 }],
    most_played_albums: [{ id: 10, title: 'Listener Album', album_artist: 'Listener Artist', year: 2024 }],
    most_played: [],
    history: [],
    forgotten: [{
      id: 99,
      title: 'Forgotten Listener Song',
      artists: [{ id: 1, name: 'Listener Artist', mbid: null }],
      album: { id: 10, title: 'Listener Album', album_artist: 'Listener Artist' },
      duration_ms: 180000,
    }],
    stats: { tracks: 5, albums: 2, artists: 2 },
  };
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [412, 1280]) {
      const hsState = { connected: false, lost: false, older_grant: false, pending: 0, stale: false };
      let homePayload = listenerHomePayload();
      let homeStatus = 200;
      let sourcesList = listenerSources();
      let tidalAlbums = [{ id: 'album:501', title: 'My TIDAL Album', creator: 'TIDAL Artist', kind: 'album', source: 'tidal', uri: 'https://tidal.com/album/501' }];
      let tidalPlaylists = [{ id: 'playlist:501', title: 'My TIDAL Playlist', creator: 'TIDAL Curator', kind: 'playlist', source: 'tidal', uri: 'https://tidal.com/browse/playlist/501' }];
      let yoursItems = [{ kind: 'track', uri: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69', title: 'Listener Pubky Tagged Song', artist: 'Tag Artist', pinakes_id: '1' }];
      let discoverItems = [{ id: 'track:777', title: 'Suggested TIDAL Song', creator: 'Sugg Artist', kind: 'track', source: 'tidal', uri: 'https://tidal.com/track/777' }];
      const historyPosts = [];
      let connectCalled = false;

      const { context, page, state } = await create(browser, width, {
        role: 'listener',
        touch: width < 600,
        fixtures: {
          '/me': { body: { role: 'listener', key: ANN, zones: null, can: LISTENER_CAN } },
          '/me/prefs': {
            body: {
              saved_on: 'node',
              home_layout: { value: { order: [], hidden: [] }, applies: 'node default' },
              discover_layout: { value: { order: [], hidden: [] }, applies: 'node default' },
              play_order: { value: ['library'], applies: 'yours' },
              quality: {},
              appearance: { colour_from: { value: 'source', applies: 'node default' } },
            },
          },
          '/me/first-steps': { body: { show: false, hidden: true, steps: [] } },
          '/sources/tidal/library/tracks': { body: { items: [] } },
          '/sources/tidal/library/new': { body: { items: [] } },
          '/sources/tidal/items/album:501': {
            body: {
              source: 'tidal',
              id: 'album:501',
              title: 'My TIDAL Album',
              creator: 'TIDAL Artist',
              year: 2024,
              url: 'https://tidal.com/album/501',
              tracks: [{ track_no: 1, title: 'Tidal Stream Song', duration_ms: 190000, format: 'TIDAL', url: 'https://tidal.com/track/778', artist: 'TIDAL Artist' }],
            },
          },
          '/sources/tidal/artists/10': {
            body: { source: 'tidal', id: 'artist:10', name: 'TIDAL Artist Page', albums: [{ id: 'album:501', title: 'My TIDAL Album', creator: 'TIDAL Artist', year: 2024 }] },
          },
          '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [], partial: false } },
          '/discover/explore/concerts': { body: { section: 'concerts', needs: 'location', note: 'Set your city to see concerts near you.', items: [] } },
          '/bookmarks': { body: { tracks: [], albums: [], artists: [], other: [], posts: [], uris: [] } },
          '/favourites': { body: { tracks: [], albums: [], artists: [], other: [], posts: [], uris: [] } },
          '/playlists': { body: [] },
          '/presence': { body: [] },
        },
      });
      await page.route(/\/v1\/sources$/, (r) => r.fulfill({ json: sourcesList }));
      await page.route(/\/v1\/sources\/tidal\/library\/albums(\?.*)?$/, (r) => r.fulfill({ json: { items: tidalAlbums } }));
      await page.route(/\/v1\/sources\/tidal\/library\/playlists(\?.*)?$/, (r) => r.fulfill({ json: { items: tidalPlaylists } }));
      await page.route(/\/v1\/sources\/tidal\/items\/playlist/, (r) => r.fulfill({
        json: {
          source: 'tidal',
          id: 'playlist:501',
          title: 'My TIDAL Playlist',
          creator: 'TIDAL Curator',
          year: 2024,
          url: 'https://tidal.com/browse/playlist/501',
          tracks: [{ track_no: 1, title: 'Tidal Stream Song', duration_ms: 190000, format: 'TIDAL', url: 'https://tidal.com/track/778', artist: 'TIDAL Artist' }],
        },
      }));
      await page.route(/\/v1\/sources\/tidal\/discover(\?.*)?$/, (r) => r.fulfill({ json: { items: discoverItems, reasons: discoverItems.map(() => 'Because you saved similar songs') } }));
      await page.route(/\/v1\/home\/yours(\?.*)?$/, (r) => r.fulfill({ json: { section: 'yours', items: yoursItems, partial: false } }));
      await page.route(/\/v1\/me\/homeserver(\/connect)?$/, (r) => {
        if (r.request().url().endsWith('/connect')) {
          connectCalled = true;
          return r.fulfill({ json: { id: 'c1', url: 'pubkyauth:///?caps=x', qr_svg: '<svg/>' } });
        }
        return r.fulfill({ json: hsState });
      });
      await page.route(/\/v1\/library\/home(\?.*)?$/, (r) => (
        homeStatus === 200
          ? r.fulfill({ json: homePayload })
          : r.fulfill({ status: homeStatus, json: { error: 'Not for listeners' } })
      ));
      await page.route(/\/v1\/library\/history(\?.*)?$/, (r) => {
        if (r.request().method() === 'POST') {
          try { historyPosts.push(JSON.parse(r.request().postData() || '{}')); } catch {}
        }
        return r.fulfill({ json: { plays: [] } });
      });

      const navSelector = width < 720 ? '.bnav[data-bnav="home"]' : '.nav-item[data-view="home"]';

      // 1. Disconnected listener lands on `/` -> opens Home (not Albums!), shows one-line connect note, never auto-connects
      await go(page, '/');
      await page.locator('#main h2, #main h1').filter({ hasText: 'Home' }).waitFor({ timeout: 5000 });
      const navVisible = await page.locator(navSelector).isVisible();
      assert.ok(navVisible, `${width}: Home nav item must be visible for listeners`);
      await page.locator('#h-hsline').waitFor({ timeout: 5000 });
      const hsLine = await page.locator('#h-hsline').innerText();
      assert.match(hsLine, /homeserver/i, `${width}: one-line homeserver note missing: ${hsLine}`);
      assert.equal(connectCalled, false, `${width}: Ring connect must never fire automatically`);
      await page.locator('#h-played').getByText('Listener Album').waitFor({ timeout: 5000 });
      await page.locator('#h-forgotten').getByText('Forgotten Listener Song').waitFor({ timeout: 5000 });
      await page.locator('#h-yours').getByText('Listener Pubky Tagged Song').waitFor({ timeout: 5000 });
      await page.locator('#h-svc-albums').getByText('My TIDAL Album').waitFor({ timeout: 5000 });
      await page.screenshot({ path: path.join(OUT, `${width}-listener-home.png`) });
      const scroll1 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(scroll1 <= 0, `${width}: sideways scroll (${scroll1})`);

      // 2. Older grant shows one-line upgrade note cleanly on Home
      hsState.connected = true;
      hsState.older_grant = true;
      await go(page, '/');
      await page.locator('#h-hsline').waitFor({ timeout: 5000 });
      const upLine = await page.locator('#h-hsline').innerText();
      assert.match(upLine, /Approve again|Reconnect/i, `${width}: older grant note: ${upLine}`);

      // 3. No music yet on listener Home -> Connect your music shows TIDAL/Qobuz, NEVER "Add a folder"
      hsState.older_grant = false;
      homePayload = { bookmarked_albums: [], favourite_albums: [], recently_added: [], recently_played: [], most_played_albums: [], most_played: [], history: [], forgotten: [], stats: { tracks: 0, albums: 0, artists: 0 } };
      sourcesList = listenerSources().map((s) => (s.id === 'tidal' ? { ...s, status: 'needs sign-in', healthy: false } : s));
      tidalAlbums = [];
      tidalPlaylists = [];
      yoursItems = [];
      await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('pm.svchome.') || k.startsWith('pm.home.')) localStorage.removeItem(k); });
      await go(page, '/');
      await page.locator('#h-none .connect-music-card').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#h-none #setupadd').count(), 0, `${width}: listener must not see Add a folder`);
      assert.ok((await page.locator('#h-none [data-connect-svc]').count()) >= 2, `${width}: listener sees TIDAL/Qobuz buttons`);
      sourcesList = listenerSources();

      // 4. Discover shows streaming service Discover picks + per-person city prompt (no ListenBrainz row)
      await go(page, '/search');
      await page.locator('#ex-svc-discover').getByText('Suggested TIDAL Song').waitFor({ timeout: 5000 });
      await page.locator('#ex-concerts [data-city]').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#ex-lb').count(), 0, `${width}: listener never sees ListenBrainz row`);
      await page.screenshot({ path: path.join(OUT, `${width}-listener-discover.png`) });

      // 5. Open service item from Home (`My TIDAL Playlist` tile) -> streaming browser play posts /v1/library/history
      homePayload = listenerHomePayload();
      sourcesList = listenerSources();
      tidalAlbums = [{ id: 'album:501', title: 'My TIDAL Album', creator: 'TIDAL Artist', kind: 'album', source: 'tidal', uri: 'https://tidal.com/album/501' }];
      tidalPlaylists = [{ id: 'playlist:501', title: 'My TIDAL Playlist', creator: 'TIDAL Curator', kind: 'playlist', source: 'tidal', uri: 'https://tidal.com/browse/playlist/501' }];
      yoursItems = [{ kind: 'track', uri: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69', title: 'Listener Pubky Tagged Song', artist: 'Tag Artist', pinakes_id: '1' }];
      await go(page, '/');
      await page.locator('#h-svc-lists [data-tile] .t').first().click();
      await page.locator('#main h1', { hasText: 'My TIDAL Playlist' }).waitFor({ timeout: 5000 }).catch(async (err) => {
        console.error('MAIN HTML ON FAIL:', await page.locator('#main').innerHTML());
        throw err;
      });
      await page.locator('#aplay').click();
      await page.waitForTimeout(250);
      assert.ok(historyPosts.some((p) => p.uri === 'https://tidal.com/track/778' || p.title === 'Tidal Stream Song'), `${width}: listener streaming play posts /v1/library/history (${JSON.stringify(historyPosts)})`);

      // URI-only streaming play appears in Home -> Recently played via recently_played_items even when recently_played is empty
      const posted = historyPosts.find((p) => p.uri === 'https://tidal.com/track/778' || p.title === 'Tidal Stream Song');
      homePayload = {
        ...listenerHomePayload(),
        recently_played: [],
        recently_played_items: [{
          kind: 'track',
          uri: posted.uri,
          page: posted.uri,
          playable: 'tidal:track:778',
          title: posted.title || 'Tidal Stream Song',
          artist: posted.artist || 'TIDAL Artist',
          image: posted.image || null,
          duration_ms: posted.duration_ms || 190000,
        }],
      };
      await go(page, '/');
      await page.locator('#h-played').getByText('Tidal Stream Song').waitFor({ timeout: 5000 });

      // 6. New page on an older node (403 on /library/home): still opens Home gracefully without error toast
      homeStatus = 403;
      await go(page, '/');
      await page.locator('#main h2, #main h1').filter({ hasText: 'Home' }).waitFor({ timeout: 5000 });
      await page.waitForTimeout(200);
      assert.equal(await page.locator('#toast.show.error').count(), 0, `${width}: older node 403 should not toast error`);

      await cleanCopy(page);
      assert.deepEqual(state.errors, [], `${width}: no page errors`);
      await context.close();
      console.log(`ok ${width}: listener Home, older grant, Discover, service item playback, older-node fallback`);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
