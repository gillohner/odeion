// Item pages (/song/*, /album/*, /artist/*) at phone (360/412 Android stub) and desktop (1280) widths:
// 1. Unavailable items (pg.unavailable): #imore omits Play next and Add to queue while Play/Shuffle are disabled.
// 2. Bookmarks (#ifav): aligns with albumFav / openCardMenu — reflects state.favAlbumIds / state.favArtistIds,
//    removes compound (album_id + release-group URI) or release-group-only bookmarks cleanly, and restores via Undo.
// 3. Two-artist library song pages (/song/lib-*): #imore lists one "Go to <artist>" per artist (or "Search …" in
//    phone mode without library), matching song rows.
// 4. Album hero Match prompt: gated on isOwner() && offers('library-admin'), matching the ⋯ menu.
//   node tools/ui-phone-item-menu-and-fav.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-item-menu-fav-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++; else failed++;
};
const until = async (fn, ms = 7000, label = 'condition') => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

const MB_SONG = '11111111-1111-4111-8111-111111111111';
const MB_REL = '22222222-2222-4222-8222-222222222222';
const MB_RG = '33333333-3333-4333-8333-333333333333';
const U_REL = `https://musicbrainz.org/release/${MB_REL}`;
const U_RG = `https://musicbrainz.org/release-group/${MB_RG}`;
const PK1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';

const menuLabels = (page) => page.evaluate(() => {
  const m = [...document.querySelectorAll('.popover.menu')].find((x) => x.getClientRects().length);
  return m ? [...m.querySelectorAll('.pop-item')].map((b) => b.textContent.trim().replace(/\s+/g, ' ')) : null;
});
const openMore = async (page, touch) => {
  await page.waitForSelector('#imore', { timeout: 8000 });
  if (touch) await page.locator('#imore').tap();
  else await page.locator('#imore').click();
  return until(() => menuLabels(page), 5000, '#imore menu');
};
const closeMenu = async (page) => {
  await page.keyboard.press('Escape');
  await until(async () => !(await menuLabels(page)), 4000, 'menu close');
};

async function runConfig(browser, cfg) {
  const { width, mobile, android, phoneMode } = cfg;
  const tag = `${width}${android ? '-android' : ''}${phoneMode ? '-phonemode' : ''}`;
  let favState = { uris: [], albums: [], artists: [] };
  let role = 'owner';
  let libAdmin = true;
  let libCap = !phoneMode;
  const delReqs = [];
  const putReqs = [];

  const songUnavail = {
    kind: 'song',
    id: `mb-${MB_SONG}`,
    title: 'Restricted Recording',
    source: 'MusicBrainz',
    source_id: 'global',
    uri: `https://musicbrainz.org/recording/${MB_SONG}`,
    link: `https://musicbrainz.org/recording/${MB_SONG}`,
    target: { uri: `https://musicbrainz.org/recording/${MB_SONG}` },
    artist: { name: 'Sefa' },
    songs: [],
    unavailable: 'Not on your connected services',
    connect: ['tidal'],
    open_on: [{ source: 'musicbrainz', url: `https://musicbrainz.org/recording/${MB_SONG}` }],
    about: [],
    also_on: [],
    versions: [],
    albums: [],
    section: 'home',
  };

  const albumUnavail = {
    kind: 'album',
    id: 'tidal-999',
    title: 'Restricted Album',
    source: 'TIDAL',
    source_id: 'tidal',
    uri: 'https://tidal.com/album/999',
    link: 'https://tidal.com/album/999',
    target: { uri: 'https://tidal.com/album/999' },
    artist: { name: 'Archive Artist' },
    songs: [{ title: 'Track 1', uri: 'https://tidal.com/track/9991', duration_ms: 120000 }],
    unavailable: 'Access restricted',
    open_on: [{ source: 'tidal', url: 'https://tidal.com/album/999' }],
    about: [],
    also_on: [],
    versions: [],
    albums: [],
    section: 'home',
  };

  const songRow1 = {
    no: 1, title: fx.track.title, artist: 'Sefa', artist_id: 'lib-11', album: 'Journey',
    album_id: 'lib-7', duration_ms: 240000, uri: null, track_id: 1, id: 'lib-1', page: null, image: null, versions: [],
  };
  const songRowUnmatched = {
    no: 1, title: 'Unmatched Song', artist: 'Sefa', artist_id: 'lib-11', album: 'Unmatched Album',
    album_id: 'lib-137', duration_ms: 240000, uri: null, track_id: 501, id: 'lib-501', page: null, image: null, versions: [],
  };

  const albumLib = {
    kind: 'album',
    id: 'lib-7',
    title: 'Journey',
    source: 'Your library',
    source_id: 'library',
    uri: U_RG,
    target: { album_id: 7 },
    artist: { id: 'lib-11', name: 'Sefa' },
    songs: [songRow1],
    about: [],
    also_on: [],
    versions: [],
    albums: [],
    open_on: [],
    connect: [],
    plays_from: { service: 'library', label: 'Your library' },
    section: 'albums',
  };

  const albumUnmatched = {
    kind: 'album',
    id: 'lib-137',
    title: 'Unmatched Album',
    source: 'Your library',
    source_id: 'library',
    uri: null,
    target: { album_id: 137 },
    artist: { id: 'lib-11', name: 'Sefa' },
    songs: [songRowUnmatched],
    about: [],
    also_on: [],
    versions: [],
    albums: [],
    open_on: [],
    connect: [],
    plays_from: { service: 'library', label: 'Your library' },
    section: 'albums',
  };

  const artistLib = {
    kind: 'artist',
    id: 'lib-11',
    title: 'Sefa',
    source: 'Your library',
    source_id: 'library',
    uri: null,
    target: { artist_id: 11 },
    songs: [songRow1],
    about: [],
    also_on: [],
    versions: [],
    albums: [],
    open_on: [],
    connect: [],
    plays_from: { service: 'library', label: 'Your library' },
    section: 'artists',
  };

  const twoArtistSong = phoneMode
    ? {
        kind: 'song',
        id: 'lib-1',
        title: fx.track.title,
        source: 'This phone',
        uri: fx.SONG,
        target: { track_id: 1 },
        artist: { name: 'Sefa, Dr. Peacock' },
        artists: [{ name: 'Sefa' }, { name: 'Dr. Peacock' }],
        album: { id: 'lib-7', name: 'Journey' },
        songs: [{ no: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', artists: [{ name: 'Sefa' }, { name: 'Dr. Peacock' }], track_id: 1, id: 'lib-1', page: fx.SONG }],
        about: [],
        also_on: [],
        versions: [],
        albums: [],
        open_on: [],
        connect: [],
        section: 'home',
      }
    : {
        kind: 'song',
        id: 'lib-1',
        title: fx.track.title,
        source: 'Your library',
        source_id: 'library',
        uri: fx.SONG,
        target: { track_id: 1 },
        artist: { id: 'lib-11', name: 'Sefa, Dr. Peacock' },
        album: { id: 'lib-7', name: 'Journey' },
        songs: [],
        about: [],
        also_on: [],
        versions: [],
        albums: [],
        open_on: [],
        connect: [],
        plays_from: { service: 'library', label: 'Your library' },
        section: 'tracks',
      };

  const { context, page, state } = await fx.create(browser, width, {
    mobile,
    touch: mobile,
    tracks: [fx.track],
    fixtures: {
      '/pubky': { body: { user: { pubky: PK1, name: 'Alice' } } },
      '/tags/suggestions': { body: { tags: [] } },
      '/tags/suggested': { body: { tags: [] } },
      '/item/album/lib-137/extras': { body: { related: [], concerts: [], similar: [] } },
      '/item/album/tidal-999/extras': { body: { related: [], concerts: [], similar: [] } },
      [`/item/song/mb-${MB_SONG}/extras`]: { body: { related: [], concerts: [], similar: [] } },
    },
  });
  if (android) {
    await context.addInitScript(() => {
      window.pmDesktop = { platform: 'android', version: '0.2.4', hasLocalOutput: true, hasUsbDac: false };
    });
  }

  await page.route('**/v1/**', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname.slice(3);
    const m = req.method();
    if (p === '/info') {
      const caps = [
        'search', 'items', 'sources', 'bookmarks', 'collections', 'tags',
        ...(libCap ? ['library'] : []),
        ...(libAdmin ? ['library-admin'] : []),
      ];
      return route.fulfill({
        json: {
          name: phoneMode ? 'This phone' : 'Fixture node',
          mode: phoneMode ? 'phone' : 'node',
          offline: false,
          collection_undo: true,
          capabilities: caps,
          library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 },
        },
      });
    }
    if (p === '/me') return route.fulfill({ json: { role, key: PK1, zones: null } });
    if (p === '/favourites' || p === '/bookmarks') {
      if (m === 'GET') {
        return route.fulfill({
          json: {
            uris: [...favState.uris],
            tracks: [],
            albums: [...favState.albums],
            artists: [...favState.artists],
            posts: [],
            other: [],
          },
        });
      }
      if (m === 'PUT') {
        const body = req.postDataJSON();
        putReqs.push(body);
        if (body.album_id != null) {
          if (!favState.albums.some((a) => a.id === body.album_id)) {
            favState.albums.push({ id: body.album_id, title: 'Journey', release_mbid: MB_REL });
          }
          if (!favState.uris.includes(U_REL)) favState.uris.push(U_REL);
        } else if (body.artist_id != null) {
          if (!favState.artists.some((a) => a.id === body.artist_id)) {
            favState.artists.push({ id: body.artist_id, name: 'Sefa' });
          }
        } else if (body.uri && !favState.uris.includes(body.uri)) {
          favState.uris.push(body.uri);
        }
        return route.fulfill({ json: { uri: body.uri || U_REL, bookmarked: true } });
      }
      if (m === 'DELETE') {
        const alb = u.searchParams.get('album_id');
        const art = u.searchParams.get('artist_id');
        const uri = u.searchParams.get('uri');
        delReqs.push({ album_id: alb, artist_id: art, uri });
        if (alb != null) {
          favState.albums = favState.albums.filter((a) => String(a.id) !== alb);
          favState.uris = favState.uris.filter((x) => x !== U_REL);
        }
        if (art != null) {
          favState.artists = favState.artists.filter((a) => String(a.id) !== art);
        }
        if (uri) {
          favState.uris = favState.uris.filter((x) => x !== uri);
        }
        return route.fulfill({ json: { bookmarked: false } });
      }
    }
    if (p === `/item/song/mb-${MB_SONG}`) return route.fulfill({ json: songUnavail });
    if (p === '/item/album/tidal-999') return route.fulfill({ json: albumUnavail });
    if (p === '/item/album/lib-7') return route.fulfill({ json: albumLib });
    if (p === '/item/album/lib-137') return route.fulfill({ json: albumUnmatched });
    if (p === '/item/artist/lib-11') return route.fulfill({ json: artistLib });
    if (p === '/item/song/lib-1') return route.fulfill({ json: twoArtistSong });
    if (p === '/tags' && m === 'GET') {
      if (u.searchParams.get('album_id') === '137') {
        return route.fulfill({ json: { needs_match: true, tags: [] } });
      }
      return route.fulfill({ json: { uri: u.searchParams.get('uri') || fx.SONG, tags: [] } });
    }
    if (p === '/discover/uri') return route.fulfill({ json: { tags: [], faces: {} } });
    return route.fallback();
  });

  try {
    // 1. Unavailable items omit Play next and Add to queue from #imore
    await fx.go(page, `/song/mb-${MB_SONG}`);
    const songMenu = await openMore(page, mobile);
    check(
      songMenu && !songMenu.includes('Play next') && !songMenu.includes('Add to queue') && songMenu.includes('Copy link') === !phoneMode,
      `${tag}: unavailable song #imore omits Play next & Add to queue, Copy link ${phoneMode ? 'too (this phone\'s page)' : 'kept'} (${JSON.stringify(songMenu)})`
    );
    await page.screenshot({ path: path.join(SHOTS, `unavail-song-menu-${tag}.png`) });
    await closeMenu(page);

    await fx.go(page, '/album/tidal-999');
    const albUnavailMenu = await openMore(page, mobile);
    check(
      albUnavailMenu && !albUnavailMenu.includes('Play next') && !albUnavailMenu.includes('Add to queue') && albUnavailMenu.includes('Copy link') === !phoneMode,
      `${tag}: unavailable album with songs #imore omits Play next & Add to queue, Copy link ${phoneMode ? 'too (this phone\'s page)' : 'kept'} (${JSON.stringify(albUnavailMenu)})`
    );
    await closeMenu(page);

    // 2a. Album page #ifav reflects state.favAlbumIds (release_mbid in uris, pg.uri is release-group)
    favState = { uris: [U_REL], albums: [{ id: 7, title: 'Journey', release_mbid: MB_REL }], artists: [] };
    delReqs.length = 0;
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#ifav');
    const initPressed = await page.locator('#ifav').getAttribute('aria-pressed');
    check(initPressed === 'true', `${tag}: album #ifav is pressed when favAlbumIds has album 7`);
    await page.locator('#ifav').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'false'), 5000, 'album unbookmarked');
    check(delReqs.some((d) => d.album_id === '7'), `${tag}: unbookmarking album sends DELETE album_id=7`);

    // 2b. Compound bookmark (album_id + release-group URI) removes both and Undo restores both
    favState = { uris: [U_REL, U_RG], albums: [{ id: 7, title: 'Journey', release_mbid: MB_REL }], artists: [] };
    delReqs.length = 0;
    putReqs.length = 0;
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#ifav[aria-pressed="true"]');
    await page.locator('#ifav').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'false' && !!document.querySelector('#toast .toast-act')), 5000, 'compound album unbookmarked + Undo');
    check(
      delReqs.some((d) => d.album_id === '7') && delReqs.some((d) => d.uri === U_RG),
      `${tag}: compound album #ifav removes both album_id=7 and release-group URI (${JSON.stringify(delReqs)})`
    );
    await page.locator('#toast .toast-act').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'true'), 5000, 'compound album Undo restored');
    check(
      putReqs.some((r) => r.album_id === 7) && putReqs.some((r) => r.uri === U_RG),
      `${tag}: Undo restores both album_id=7 and release-group URI (${JSON.stringify(putReqs)})`
    );

    // 2c. Release-group-only bookmark on /album/lib-7 deletes { uri: U_RG } (not album_id=7)
    favState = { uris: [U_RG], albums: [], artists: [] };
    delReqs.length = 0;
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#ifav[aria-pressed="true"]');
    await page.locator('#ifav').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'false'), 5000, 'rg-only album unbookmarked');
    check(
      delReqs.length === 1 && delReqs[0].uri === U_RG && delReqs[0].album_id == null,
      `${tag}: release-group-only album #ifav deletes uri=${U_RG} (${JSON.stringify(delReqs)})`
    );

    // 2d. Artist page #ifav reflects state.favArtistIds even when uris has no artist:11
    favState = { uris: [], albums: [], artists: [{ id: 11, name: 'Sefa' }] };
    delReqs.length = 0;
    await fx.go(page, '/artist/lib-11');
    await page.waitForSelector('#ifav');
    const artPressed = await page.locator('#ifav').getAttribute('aria-pressed');
    check(artPressed === 'true', `${tag}: artist #ifav is pressed when favArtistIds has artist 11`);
    await page.locator('#ifav').click();
    await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'false'), 5000, 'artist unbookmarked');
    check(delReqs.some((d) => d.artist_id === '11'), `${tag}: unbookmarking artist sends DELETE artist_id=11`);

    // 3. Two-artist library song page /song/lib-1 lists one Go to / Search per artist in #imore
    await fx.go(page, '/song/lib-1');
    if (libCap) {
      await until(() => page.evaluate(() => document.querySelectorAll('[data-artist-credit]').length >= 2), 5000, 'hydrated artist credits');
    } else {
      await page.waitForSelector('#imore');
    }
    const twoArtMenu = await openMore(page, mobile);
    if (libCap) {
      check(
        twoArtMenu && twoArtMenu.includes('Go to Sefa') && twoArtMenu.includes('Go to Dr. Peacock') && !twoArtMenu.includes('Go to artist'),
        `${tag}: two-artist song #imore has Go to Sefa & Go to Dr. Peacock (${JSON.stringify(twoArtMenu)})`
      );
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Go to Dr. Peacock' }).click();
      await until(() => page.evaluate(() => location.pathname === '/artist/lib-22'), 5000, 'navigated to Dr. Peacock');
    } else {
      check(
        twoArtMenu && twoArtMenu.includes('Search “Sefa”') && twoArtMenu.includes('Search “Dr. Peacock”') && !twoArtMenu.includes('Go to artist'),
        `${tag}: phone-mode two-artist song #imore has Search “Sefa” & Search “Dr. Peacock” (${JSON.stringify(twoArtMenu)})`
      );
      await closeMenu(page);
    }

    // 4. Unmatched album hero Match is gated on isOwner() && offers('library-admin')
    role = 'owner';
    libAdmin = false;
    await fx.go(page, '/album/lib-137');
    await page.waitForSelector('#htags .hnote');
    const noAdminMatch = await page.locator('[data-htag-match]').count();
    check(noAdminMatch === 0, `${tag}: unmatched album omits Match button when library-admin capability is off`);

    role = 'listener';
    libAdmin = true;
    await fx.go(page, '/album/lib-137');
    await page.waitForSelector('#htags .hnote');
    const listenerMatch = await page.locator('[data-htag-match]').count();
    check(listenerMatch === 0, `${tag}: unmatched album omits Match button for listener`);

    role = 'owner';
    libAdmin = true;
    await fx.go(page, '/album/lib-137');
    await page.waitForSelector('#hmatch [data-htag-match]');
    const ownerMatch = await page.locator('#hmatch [data-htag-match]').count();
    check(ownerMatch === 1, `${tag}: unmatched album shows Match button for owner with library-admin`);

    check(state.errors.length === 0, `${tag}: zero page errors (${state.errors.join(' | ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await runConfig(browser, { width: 360, mobile: true, android: true, phoneMode: false });
    await runConfig(browser, { width: 412, mobile: true, android: true, phoneMode: true });
    await runConfig(browser, { width: 1280, mobile: false, android: false, phoneMode: false });
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
