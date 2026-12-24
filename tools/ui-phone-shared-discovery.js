// Opening and playing shared Pubky collections and external tiles from Tag pages, Home, Item
// Tagged alike on Pubky, Search, and Bookmarks -> From other services across node-connected phone,
// Android, desktop, and collections-capable phone-mode fixtures.
// Real candidate assets, isolated API fixtures; no live node or external network required.
//   node tools/ui-phone-shared-discovery.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-shared-discovery-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (ok) passed++; else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(40);
  }
};

const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const SH = '0035WKVKQDHSP';
const SH_EMPTY = '0035WKVKQDHSR';
const POST_URI = `pubky://${PK}/pub/social/v1/posts/${SH}`;
const EMPTY_URI = `pubky://${PK}/pub/social/v1/posts/${SH_EMPTY}`;
const POD_URL = 'https://example.com/synth-cast';

const sharedBody = {
  summary: { id: SH, name: 'Dub Vibes', items: 1, tracks_only: true, visibility: 'public', synced: true, link: POST_URI },
  entries: [{ kind: 'track', uri: fx.SONG }],
  play_from: {
    items: [{
      index: 0,
      uri: fx.SONG,
      title: fx.track.title,
      artist: 'Sefa, Dr. Peacock',
      duration_ms: 240000,
      track_id: 1,
      plays_from: { service: 'library', label: 'Your library' },
    }],
  },
};

const emptySharedBody = {
  summary: { id: SH_EMPTY, name: 'Empty Shared', items: 1, tracks_only: false, visibility: 'public', synced: true, link: EMPTY_URI },
  entries: [{ kind: 'link', uri: fx.LINK }],
  play_from: { items: [{ index: 0, uri: fx.LINK, plays_from: null, sources: [] }] },
};

const connectThenTrackBody = {
  summary: { id: SH_EMPTY, name: 'Connect Mix', items: 2, tracks_only: true, visibility: 'public', synced: true, link: EMPTY_URI },
  entries: [{ kind: 'track', uri: 'https://open.spotify.com/track/1' }, { kind: 'track', uri: fx.SONG }],
  play_from: {
    items: [
      { index: 0, uri: 'https://open.spotify.com/track/1', title: 'Connect Only', artist: 'Artist', duration_ms: 180000, plays_from: { service: 'spotify', mode: 'connect', label: 'Spotify' } },
      { index: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: 240000, track_id: 1, plays_from: { service: 'library', label: 'Your library' } },
    ],
  },
};

const clearBrowserQueue = (page) => page.evaluate(() => {
  localStorage.removeItem('pm.browserQueue');
});

const playedTrack = (page, title) => until(() => page.evaluate((t) => {
  const playerText = document.querySelector('.player')?.textContent || '';
  const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
  return playerText.includes(t) && q.some((x) => x.title === t);
}, title));

const checkPhoneFitsAndTargets = async (page, label, selectors) => {
  const res = await page.evaluate((sels) => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const targets = sels.map((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { sel, missing: true };
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const cx = Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2));
      const cy = Math.min(innerHeight - 1, Math.max(1, r.top + r.height / 2));
      const on = (x, y) => {
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
        const hit = document.elementFromPoint(x, y);
        return !!hit && (hit === el || el.contains(hit));
      };
      const run = (dx, dy) => {
        let d = 0;
        while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5;
        return d;
      };
      const reachW = Math.round(run(-1, 0) + run(1, 0));
      const reachH = Math.round(run(0, -1) + run(0, 1));
      const ok = on(cx, cy) && (r.width >= 44 || reachW >= 43.5) && (r.height >= 44 || reachH >= 43.5);
      return { sel, w: Math.round(r.width), h: Math.round(r.height), reachW, reachH, ok };
    });
    return { overflow, targets };
  }, selectors);
  check(res.overflow <= 0, `${label}: no horizontal overflow (${res.overflow})`);
  for (const t of res.targets) check(!t.missing && t.ok, `${label} ${t.sel}: touch target >= 44 px (${t.w}x${t.h}, reach ${t.reachW}x${t.reachH})`);
};

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Node-connected flows across phone, Android stub, and desktop
    for (const [label, width, height, mobile, android] of [
      ['360-phone', 360, 640, true, false],
      ['412-android', 412, 915, true, true],
      ['1280-desktop', 1280, 900, false, false],
    ]) {
      let describeKind = 'other'; // matches real /discover/describe until discover.rs parses pubky://
      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        touch: mobile,
        fixtures: {
          '/pubky': { body: { user: PK, sync: { running: false } } },
          '/home/new': {
            body: {
              items: [{ kind: 'Collection', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI }],
              tags: [],
            },
          },
          '/home/tag': {
            body: {
              items: [
                { kind: 'playlist', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI },
                { kind: 'other', title: 'Dub Vibes Row', site: 'Pubky', page: POST_URI, uri: POST_URI },
              ],
              tags: [['ambient', 3]],
            },
          },
          '/item/song/lib-1/extras': {
            body: {
              related: [{ kind: 'Collection', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI }],
              concerts: [],
              similar: [],
            },
          },
          [`/shared/${PK}/playlists/${SH}`]: { body: sharedBody },
          [`/shared/${PK}/playlists/${SH_EMPTY}`]: { body: connectThenTrackBody },
          '/bookmarks': { body: { uris: [POST_URI], tracks: [], albums: [], artists: [], other: [{ uri: POST_URI }] } },
          '/favourites': { body: { uris: [POST_URI], tracks: [], albums: [], artists: [], other: [{ uri: POST_URI }] } },
        },
      });
      await context.route('**/v1/discover/describe', (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ uri: POST_URI, kind: describeKind, title: 'Dub Vibes', artist: 'Ada', site: 'Pubky' }]),
      }));
      await context.route('**/v1/search?*', (r) => r.fulfill({
        status: 200,
        contentType: 'application/x-ndjson',
        body: JSON.stringify({
          source: 'pubky',
          status: 'ok',
          hits: [{ kind: 'playlist', id: SH, title: 'Dub Vibes', subtitle: 'Ada', sources: ['pubky'], page: POST_URI }],
          counts: [],
        }) + '\n',
      }));
      await page.setViewportSize({ width, height });
      if (android) {
        await context.addInitScript(() => {
          window.pmDesktop = { platform: 'android', version: '1.0.0' };
        });
      }

      // 1a. Tag page playlist tile Play & Open + node-connected /home Collection tile
      await fx.go(page, '/home');
      await page.waitForSelector('#h-new [data-tile="0"]');
      if (mobile) {
        await checkPhoneFitsAndTargets(page, `${label} /home`, ['#h-new [data-tile="0"]', '#h-new [data-tileplay="0"]']);
        await page.locator('#h-new [data-tile="0"]').tap();
      } else {
        await page.locator('#h-new [data-tile="0"]').click();
      }
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /home Collection tile: opens /shared/${PK}/${SH}`,
      );

      await fx.go(page, '/tag/dub');
      await page.waitForSelector('#tagbody [data-tile="0"]');
      if (mobile) await checkPhoneFitsAndTargets(page, `${label} /tag/dub`, ['#tagbody [data-tile="0"]', '#tagbody [data-tileplay="0"]', '#tagbody [data-hopen="0"]']);
      await clearBrowserQueue(page);
      const sharedBeforeTagPlay = state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length;
      if (mobile) await page.locator('#tagbody [data-tileplay="0"]').tap();
      else await page.locator('#tagbody [data-tileplay="0"]').click();
      check(!!(await playedTrack(page, fx.track.title)), `${label} /tag/dub Play: plays shared collection (${fx.track.title})`);
      check(
        state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length > sharedBeforeTagPlay,
        `${label} /tag/dub Play: fetches /shared/${PK}/playlists/${SH} instead of /discover/play`,
      );

      if (mobile) await page.locator('#tagbody [data-tile="0"]').tap();
      else await page.locator('#tagbody [data-tile="0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /tag/dub: tapping shared collection tile opens /shared/${PK}/${SH}`,
      );
      await fx.cleanCopy(page);
      if (label === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'tag-shared-open-360.png') });

      await fx.go(page, '/tag/dub');
      await page.waitForSelector('#tagbody [data-hopen="0"]');
      const tagRowA11y = await page.evaluate(() => {
        const r = document.querySelector('#tagbody [data-hopen="0"]');
        return !!r && r.getAttribute('role') === 'button' && r.getAttribute('tabindex') === '0' && !!r.querySelector('use[href="#i-chevron"]');
      });
      check(tagRowA11y, `${label} /tag/dub: kind=other shared collection row has role=button, tabindex=0, and chevron`);
      if (mobile) await page.locator('#tagbody [data-hopen="0"]').tap();
      else await page.locator('#tagbody [data-hopen="0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /tag/dub: tapping kind=other shared collection row opens /shared/${PK}/${SH}`,
      );

      // 1b. Item page Tagged alike on Pubky playlist tile Play & Open
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#isimilar [data-tile="0"]');
      await clearBrowserQueue(page);
      const sharedBeforeSimPlay = state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length;
      if (mobile) await page.locator('#isimilar [data-tileplay="0"]').tap();
      else await page.locator('#isimilar [data-tileplay="0"]').click();
      check(!!(await playedTrack(page, fx.track.title)), `${label} /song/lib-1 #isimilar Play: plays shared collection`);
      check(
        state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length > sharedBeforeSimPlay,
        `${label} /song/lib-1 #isimilar Play: fetches /shared/${PK}/playlists/${SH}`,
      );

      if (mobile) await page.locator('#isimilar [data-tile="0"]').tap();
      else await page.locator('#isimilar [data-tile="0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /song/lib-1 #isimilar: tapping shared collection tile opens /shared/${PK}/${SH}`,
      );

      // 1c. Search Collections result for public Pubky collection
      await fx.go(page, '/search?q=dub');
      await page.waitForSelector('[data-sother="playlist:0"]');
      const searchHasChevron = await page.evaluate(() => {
        const r = document.querySelector('[data-sother="playlist:0"]');
        return !!r && r.getAttribute('role') === 'button' && !!r.querySelector('use[href="#i-chevron"]');
      });
      check(searchHasChevron, `${label} Search Collections: Pubky collection row has role=button and chevron`);
      if (mobile) await page.locator('[data-sother="playlist:0"]').tap();
      else await page.locator('[data-sother="playlist:0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} Search Collections: tapping Pubky collection opens /shared/${PK}/${SH}`,
      );

      // 1d. Bookmarks -> From other services Play, row tap, and ... menu (both kind='other' and kind='playlist')
      for (const dk of ['other', 'playlist']) {
        describeKind = dk;
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="0"]');
        if (mobile && dk === 'other') await checkPhoneFitsAndTargets(page, `${label} /favourites`, ['#favother [data-ditem="0"]', '#favother [data-dplay="0"]', '#favother [data-dmore="0"]']);
        if (dk === 'other') {
          await clearBrowserQueue(page);
          const sharedBeforeFavPlay = state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length;
          if (mobile) await page.locator('#favother [data-dplay="0"]').tap();
          else await page.locator('#favother [data-dplay="0"]').click();
          check(!!(await playedTrack(page, fx.track.title)), `${label} #favother (kind=${dk}) Play: plays shared collection`);
          check(
            state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length > sharedBeforeFavPlay,
            `${label} #favother (kind=${dk}) Play: fetches /shared/${PK}/playlists/${SH}`,
          );
        }
        if (mobile) await page.locator('#favother [data-dmore="0"]').tap();
        else await page.locator('#favother [data-dmore="0"]').click();
        await page.waitForSelector('.popover.menu .pop-item');
        const menuLabels = await page.locator('.popover.menu .pop-item').allInnerTexts();
        check(
          menuLabels.some((t) => t.trim() === 'Open shared collection')
            && (dk === 'other' ? menuLabels.some((t) => t.trim() === 'Details, tags and notes') : !menuLabels.some((t) => t.trim() === 'Details, tags and notes'))
            && !menuLabels.some((t) => /Open in Pubky/.test(t)),
          `${label} #favother (kind=${dk}) menu: offers "Open shared collection" (${menuLabels.join(', ')})`,
        );
        await page.locator('.popover.menu .pop-item', { hasText: 'Open shared collection' }).click();
        await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
        check(
          await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
          `${label} #favother (kind=${dk}) menu: Open shared collection navigates to /shared/${PK}/${SH}`,
        );
        if (label === '360-phone' && dk === 'playlist') await page.screenshot({ path: path.join(SHOTS, 'favother-shared-open-360.png') });

        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="0"]');
        if (mobile) await page.locator('#favother [data-ditem="0"]').tap();
        else await page.locator('#favother [data-ditem="0"]').click();
        await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
        check(
          await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
          `${label} #favother (kind=${dk}) row: tapping row opens /shared/${PK}/${SH}`,
        );
      }

      // 1e. Direct /shared/<user>/<id> 422 non-collection post shows non-retryable notice;
      // and Connect-only leading track in shared collection does not hijack remaining songs into discoverPlay
      await fx.go(page, '/home');
      await page.waitForSelector('#h-new [data-tile="0"]');
      await clearBrowserQueue(page);
      await context.route('**/v1/home/tag?*', (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [{ kind: 'playlist', title: 'Connect Mix', artist: 'Ada', page: EMPTY_URI, uri: EMPTY_URI }],
          tags: [],
        }),
      }));
      await fx.go(page, '/tag/connect');
      await page.waitForSelector('#tagbody [data-tileplay="0"]');
      if (mobile) await page.locator('#tagbody [data-tileplay="0"]').tap();
      else await page.locator('#tagbody [data-tileplay="0"]').click();
      check(!!(await playedTrack(page, fx.track.title)), `${label} Connect-leading shared collection Play: plays remaining library track`);
      const connectToast = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Spotify Connect; left out/.test(t.textContent || ''))));
      check(!!connectToast, `${label} Connect-leading shared collection Play: explains omitted Spotify Connect track`);

      await context.route(`**/v1/shared/${PK}/playlists/${SH_EMPTY}`, (r) => r.fulfill({
        status: 422,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Not a playlist' }),
      }));
      await fx.go(page, `/shared/${PK}/${SH_EMPTY}`);
      await page.waitForSelector('[data-gone]');
      const gone422 = await page.evaluate(() => ({
        text: document.querySelector('[data-gone]')?.textContent || '',
        retry: !!document.querySelector('[data-retry]'),
      }));
      check(/not a collection/.test(gone422.text) && !gone422.retry, `${label} /shared 422: shows non-retryable notice (${gone422.text})`);

      check(
        !state.hits.some((h) => h.v === '/discover/play'),
        `${label}: zero /discover/play requests sent for shared collections`,
      );
      check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // 2. Collections-capable phone-mode fixture (mode: 'phone' with 'collections' in capabilities):
    // Home & Bookmarks open & play shared collections and external links (standalone pm-offline omits 'collections').
    for (const [label, width, height, android] of [
      ['360-phone-mode', 360, 640, false],
      ['412-android-mode', 412, 915, true],
    ]) {
      const { context, page, state } = await fx.create(browser, width, {
        mobile: true,
        touch: true,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture phone',
              mode: 'phone',
              capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'listens', 'reviews', 'tags', 'add-songs', 'homeserver-files', 'service-library', 'home'],
              library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 },
            },
          },
          '/home/new': {
            body: {
              items: [
                { kind: 'playlist', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI },
                { kind: 'playlist', title: 'Empty Shared', artist: 'Ada', page: EMPTY_URI, uri: EMPTY_URI },
                { kind: 'podcast', title: 'Synth Cast', artist: 'Host', page: POD_URL, uri: POD_URL },
                { kind: 'podcast', title: 'Local Cast', artist: 'Host', page: 'urn:cast:1', uri: 'urn:cast:1' },
              ],
              tags: [],
            },
          },
          [`/shared/${PK}/playlists/${SH}`]: { body: sharedBody },
          [`/shared/${PK}/playlists/${SH_EMPTY}`]: { body: emptySharedBody },
          '/bookmarks': { body: { uris: [POST_URI, POD_URL], tracks: [], albums: [], artists: [], other: [{ uri: POST_URI }, { uri: POD_URL }] } },
          '/favourites': { body: { uris: [POST_URI, POD_URL], tracks: [], albums: [], artists: [], other: [{ uri: POST_URI }, { uri: POD_URL }] } },
          '/discover/describe': { body: [
            { uri: POST_URI, kind: 'other', title: 'Dub Vibes', artist: 'Ada', site: 'Pubky' },
            { uri: POD_URL, kind: 'other', title: 'Synth Cast', site: 'example.com', playable: true },
          ] },
        },
      });
      await page.setViewportSize({ width, height });
      if (android) {
        await context.addInitScript(() => {
          window.pmDesktop = { platform: 'android', version: '1.0.0' };
        });
      }
      await page.addInitScript(() => {
        window.__opened = [];
        window.open = (u, t, f) => { window.__opened.push({ u, t, f }); return null; };
      });

      await fx.go(page, '/home');
      await page.waitForSelector('#h-new [data-tile="0"]');
      await checkPhoneFitsAndTargets(page, label, ['#h-new [data-tile="0"]', '#h-new [data-tileplay="0"]']);

      // 2a. Shared Pubky collection tile Play -> fetches /v1/shared/... & plays
      await page.locator('#h-new [data-tileplay="0"]').tap();
      check(!!(await playedTrack(page, fx.track.title)), `${label} #h-new shared collection Play: starts playback (${fx.track.title})`);
      check(
        state.hits.some((h) => h.v === `/shared/${PK}/playlists/${SH}`),
        `${label} #h-new shared collection Play: fetches /shared/${PK}/playlists/${SH}`,
      );

      // 2b. Unplayable shared collection Play -> plain message
      await page.locator('#h-new [data-tileplay="1"]').tap();
      const unavailMsg = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing in “Empty Shared” plays here/.test(t.textContent || ''))));
      check(!!unavailMsg, `${label} #h-new empty shared collection Play: shows plain message`);

      // 2c. External podcast Play -> opens web link instead of 400 /item/podcast/...
      await page.locator('#h-new [data-tileplay="2"]').tap();
      await sleep(150);
      const opened = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(opened.includes(POD_URL), `${label} #h-new external podcast Play: opens web URL (${opened.join(', ')})`);

      // 2d. Non-HTTP podcast Play -> shows plain message instead of 400 /item/podcast/...
      await page.locator('#h-new [data-tileplay="3"]').tap();
      const noPlayMsg = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing here plays on your services/.test(t.textContent || ''))));
      check(!!noPlayMsg, `${label} #h-new non-HTTP podcast Play: shows plain message`);
      await page.locator('#h-new [data-tile="3"]').tap({ position: { x: 12, y: 12 } });
      const noOpenMsg = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing to open here/.test(t.textContent || ''))));
      check(!!noOpenMsg, `${label} #h-new non-HTTP podcast tile tap: shows plain message instead of silent no-op`);
      if (label === '360-phone-mode') await page.screenshot({ path: path.join(SHOTS, 'phone-mode-home-play-360.png') });

      // 2e. Tapping shared collection tile in mode: 'phone' opens /shared/<user>/<id>, and pasting link in #search opens it too
      await page.locator('#h-new [data-tile="0"]').tap();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} #h-new tile tap: opens /shared/${PK}/${SH} in mode: phone`,
      );

      await fx.go(page, '/home');
      await page.waitForSelector('#search');
      await page.locator('#search').fill(POST_URI);
      await page.locator('#search').press('Enter');
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} #search paste: opens /shared/${PK}/${SH} in collections-capable mode: phone`,
      );

      // 2f. Bookmarks #favother in mode: 'phone' plays & opens shared collection and opens kind='other' https link
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="1"]');
      await checkPhoneFitsAndTargets(page, `${label} /favourites`, ['#favother [data-ditem="0"]', '#favother [data-dplay="0"]', '#favother [data-dmore="0"]']);
      await page.locator('#favother [data-dmore="0"]').tap();
      await page.waitForSelector('.popover.menu .pop-item');
      const phoneFavMenu = await page.locator('.popover.menu .pop-item').allInnerTexts();
      check(
        phoneFavMenu.some((t) => t.trim() === 'Open shared collection')
          && !phoneFavMenu.some((t) => /Details, tags and notes/.test(t)),
        `${label} #favother menu: omits broken Details, tags and notes in mode: phone (${phoneFavMenu.join(', ')})`,
      );
      await page.keyboard.press('Escape');
      await page.locator('.popover.menu').waitFor({ state: 'hidden' });
      await page.locator('#favother [data-dplay="1"]').tap();
      await sleep(150);
      const openedOther = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(
        openedOther.includes(POD_URL) && !state.hits.some((h) => h.v.startsWith('/item/other/')),
        `${label} #favother kind=other https Play: opens web URL without /item/other/ 400`,
      );
      await page.evaluate(() => { window.__opened = []; });
      await page.locator('#favother [data-ditem="1"]').tap({ position: { x: 12, y: 12 } });
      await sleep(150);
      const openedOtherRow = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(
        openedOtherRow.includes(POD_URL) && !state.hits.some((h) => h.v.startsWith('/item/other/')),
        `${label} #favother kind=other https row tap: opens web URL without /item/other/ 400`,
      );
      await page.evaluate(() => { window.__opened = []; });
      await page.locator('#favother [data-dmore="1"]').tap();
      await page.waitForSelector('.popover.menu .pop-item');
      const otherMenuLabels = await page.locator('.popover.menu .pop-item').allInnerTexts();
      check(
        !otherMenuLabels.some((t) => /Details, tags and notes/.test(t))
          && !otherMenuLabels.some((t) => /Play on example\.com/.test(t))
          && otherMenuLabels.some((t) => t.trim() === 'Open in example.com'),
        `${label} #favother kind=other menu: offers single Open in example.com without duplicate Play or Details in mode: phone (${otherMenuLabels.join(', ')})`,
      );
      await page.locator('.popover.menu .pop-item', { hasText: 'Open in example.com' }).click();
      await sleep(150);
      const openedFromMenu = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(
        openedFromMenu.includes(POD_URL) && !state.hits.some((h) => h.v === '/discover/play'),
        `${label} #favother menu "Open in example.com": opens link cleanly instead of /discover/play`,
      );
      await clearBrowserQueue(page);
      await page.locator('#favother [data-dplay="0"]').tap();
      check(!!(await playedTrack(page, fx.track.title)), `${label} #favother Play: starts playback in mode: phone`);
      await page.locator('#favother [data-ditem="0"]').tap();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} #favother row tap: opens /shared/${PK}/${SH} in mode: phone`,
      );

      // 2g. Superseded shared collection fetch does not toast or steal playback after newer Play
      await clearBrowserQueue(page);
      await fx.go(page, '/home');
      await page.waitForSelector('#h-new [data-tile="1"]');
      let slowSharedDone = false;
      const slowRoute = new RegExp(`/v1/shared/${PK}/playlists/${SH_EMPTY}$`);
      await page.route(slowRoute, async (route) => {
        await sleep(350);
        slowSharedDone = true;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(emptySharedBody) });
      });
      await page.locator('#h-new [data-tileplay="1"]').tap();
      await sleep(60);
      await page.locator('#h-new [data-tileplay="0"]').tap();
      check(!!(await playedTrack(page, fx.track.title)), `${label} superseded shared collection Play: newer Play starts playback`);
      await until(async () => slowSharedDone, 3000);
      await sleep(150);
      const staleToast = await page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing in “Empty Shared” plays here/.test(t.textContent || '')));
      check(!staleToast, `${label} superseded shared collection Play: late empty response does not show stale toast`);
      await page.unroute(slowRoute);

      const finalBad = state.hits.filter((h) => /^\/item\/(playlist|podcast|other|concert)\//.test(h.v) || h.v === '/discover/play');
      check(!finalBad.length, `${label}: zero /item/playlist, /item/podcast, /item/other, /item/concert, or /discover/play requests sent`);
      check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
