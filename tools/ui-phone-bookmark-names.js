// Phone mode Bookmarks > From other services: progressive naming (on-screen rows first, list shown
// at once), cached names, filter and play titles, failure/404/429 messages (never "Untitled"),
// retry on reopen or online, bookmark-made-in-app metadata hint, and 337/2,000 scale without jank
// or lost scroll/focus. Also verifies the node's page when /discover/describe fails.
// Real candidate assets, isolated API fixtures; no live node or external network.
//   node tools/ui-phone-bookmark-names.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-bookmark-names-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++; else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve(fn()).catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(40);
  }
};

const PHONE_CAPABILITIES = [
  'search', 'items', 'sources', 'bookmarks', 'listens', 'songs', 'add-songs',
  'homeserver-files', 'service-library', 'home', 'service-downloads',
];
const COVER_SVG = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#3a6ea5"/><circle cx="32" cy="32" r="18" fill="#f3c677"/></svg>');

function makeMeta(uri, idx) {
  if (uri.includes('/track/')) {
    const svc = uri.includes('qobuz') ? 'qobuz' : 'tidal';
    const site = svc === 'qobuz' ? 'Qobuz' : 'TIDAL';
    const id = uri.split('/').pop();
    return {
      uri,
      page: uri,
      title: `${site} Song ${idx}`,
      artist: `${site} Artist ${idx}`,
      image: COVER_SVG,
      kind: 'track',
      site,
      playable: `${svc}:track:${id}`,
      also_on: [],
      plays_from: { service: svc, kind: 'track', id: `track:${id}`, label: site, url: uri, mode: 'full' },
      connect: [],
    };
  }
  if (uri.includes('/album/')) {
    const site = uri.includes('qobuz') ? 'Qobuz' : 'TIDAL';
    const svc = site.toLowerCase();
    const id = uri.split('/').pop();
    return {
      uri,
      page: uri,
      title: `${site} Album ${idx}`,
      artist: `${site} Band ${idx}`,
      image: COVER_SVG,
      kind: 'album',
      site,
      playable: null,
      also_on: [],
      plays_from: { service: svc, kind: 'album', id: `album:${id}`, label: site, url: uri, mode: 'full' },
      connect: [],
    };
  }
  const site = uri.includes('qobuz') ? 'Qobuz' : 'TIDAL';
  return {
    uri,
    page: uri,
    title: `${site} Musician ${idx}`,
    artist: null,
    image: COVER_SVG,
    kind: 'artist',
    site,
    playable: null,
    also_on: [],
    plays_from: { service: site.toLowerCase(), kind: 'artist', id: `artist:${uri.split('/').pop()}`, label: site, url: uri, mode: 'full' },
    connect: [],
  };
}

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Phone mode 337 bookmarks: list shows immediately, on-screen rows come first,
    // filter finds names once arrived, Play updates player bar & queue title, clean 412 px layout.
    {
      const uris = [
        'https://tidal.com/track/101',
        'https://tidal.com/album/202',
        'https://tidal.com/artist/303',
        'https://open.qobuz.com/track/404',
        ...Array.from({ length: 333 }, (_, i) => `https://tidal.com/track/${1000 + i}`),
      ];
      const byUri = new Map(uris.map((u, i) => [u, makeMeta(u, i)]));
      const batchCalls = [];
      let releaseRest = null;
      let holdAfterFirst = true;

      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        touch: true,
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPABILITIES, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } },
          '/item/song/tidal-101': {
            body: {
              kind: 'song', id: 'tidal-101', uri: 'https://tidal.com/track/101',
              title: 'TIDAL Song 0', artist: { name: 'TIDAL Artist 0' }, image: COVER_SVG,
              source: 'TIDAL', source_id: 'tidal',
              plays_from: { service: 'tidal', kind: 'track', id: 'track:101', label: 'TIDAL', url: 'https://tidal.com/track/101', mode: 'full' },
              songs: [{ no: 1, title: 'TIDAL Song 0', artist: 'TIDAL Artist 0', duration_ms: 185000, uri: 'tidal:track:101', page: 'https://tidal.com/track/101', image: COVER_SVG, id: 'tidal-101' }],
              total_ms: 185000, albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'home',
            },
          },
        },
      });
      await context.addInitScript(() => {
        window.pmDesktop = { platform: 'android', version: 'fixture' };
        localStorage.removeItem('pm.browserQueue');
        localStorage.removeItem('pm.browserAt');
      });
      await page.route('**/v1/discover/describe', async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        const reqUris = body.uris || [];
        batchCalls.push({ cached_only: !!body.cached_only, uris: reqUris });
        if (body.cached_only) {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(reqUris.map((u) => ({ uri: u, page: u, title: null, site: u.includes('qobuz') ? 'Qobuz' : 'TIDAL', kind: 'track', also_on: [] }))),
          });
        }
        if (holdAfterFirst && batchCalls.filter((c) => !c.cached_only).length === 2) {
          await new Promise((res) => { releaseRest = res; });
        }
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(reqUris.map((u) => byUri.get(u))),
        });
      });

      try {
        await fx.go(page, '/favourites');
        const shownAtOnce = await until(() => page.evaluate(() => document.querySelectorAll('#favother .list-row').length === 337));
        check(!!shownAtOnce, '412 phone 337: all 337 rows show at once without waiting for all batches');
        const roles = await page.evaluate(() => [...document.querySelectorAll('#favother .list-row')].every((r) => r.getAttribute('role') === 'button' && r.tabIndex === 0));
        check(roles, '412 phone 337: every row is a button for a screen reader and the keyboard');
        const firstFilled = await until(() => page.evaluate(() => {
          const names = [...document.querySelectorAll('#favother .list-row .name')].slice(0, 4).map((el) => el.textContent);
          return names[0]?.includes('TIDAL Song 0') && names[1]?.includes('TIDAL Album 1') && names[2]?.includes('TIDAL Musician 2') && names[3]?.includes('Qobuz Song 3');
        }));
        check(!!firstFilled, '412 phone 337: visible TIDAL song/album/artist and Qobuz song fill in while later batches are held');
        const neverUntitled = await page.evaluate(() => !/Untitled on (TIDAL|Qobuz)/.test(document.querySelector('#favother').textContent));
        check(neverUntitled, '412 phone 337: rows never show "Untitled on TIDAL/Qobuz" while loading');
        check(batchCalls.some((c) => c.cached_only) && batchCalls.filter((c) => !c.cached_only).every((c) => c.uris.length <= 24), `412 phone 337: queries cached_only first and batches <= 24 (calls=${batchCalls.map((c) => `${c.cached_only ? 'c' : 'n'}:${c.uris.length}`).join(',')})`);

        // Scroll to row 220 while batch 2 is held -> batch 3 after release must prioritize rows near 220!
        await page.evaluate(() => {
          const row = document.querySelector('#favother [data-ditem="220"]');
          if (row) row.scrollIntoView({ block: 'center', behavior: 'instant' });
        });
        const batchesBeforeRelease = batchCalls.filter((c) => !c.cached_only).length;
        holdAfterFirst = false;
        if (releaseRest) releaseRest();
        const scrolledFilled = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="220"] .name')?.textContent?.includes('TIDAL Song 220')), 8000);
        check(!!scrolledFilled, '412 phone 337: scrolling prioritizes visible rows around 220 before finishing all 337');
        const thirdBatch = batchCalls.filter((c) => !c.cached_only)[batchesBeforeRelease];
        check(!!thirdBatch && thirdBatch.uris.includes(uris[220]), '412 phone 337: batch after scroll requests visible row 220 before offscreen rows');

        // Wait for all 337 names to settle, scroll back to top, check 412px screenshot + overflow + images
        await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="336"] .name')?.textContent?.includes('TIDAL Song 336')), 10000);
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 0; });
        await sleep(100);
        await fx.cleanCopy(page).then(() => check(true, '412 phone 337: clean copy and no overflow'), (e) => check(false, `412 phone 337: ${e.message}`));
        const covers = await page.evaluate(() => [...document.querySelectorAll('#favother [data-ditem]')].slice(0, 4).every((r) => !!r.querySelector('img.thumb')));
        check(covers, '412 phone 337: first 4 rows render cover thumbnails');
        await page.screenshot({ path: path.join(SHOTS, 'after-412.png') });

        // Filter finds a row named later
        await page.fill('#filter', 'TIDAL Song 220');
        const filtered = await until(() => page.evaluate(() => {
          const vis = [...document.querySelectorAll('#favother .list-row:not(.filtered)')];
          return vis.length === 1 && vis[0].textContent.includes('TIDAL Song 220');
        }));
        check(!!filtered, '412 phone 337: filter finds row by its loaded name');
        await page.fill('#filter', '');
        await sleep(100);

        // Play from first row gives player bar and queue the right title
        await page.locator('#favother [data-dplay="0"]').tap();
        const played = await until(() => page.evaluate(() => {
          const player = document.querySelector('.player')?.textContent || '';
          const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
          return player.includes('TIDAL Song 0') && q.some((x) => x.title === 'TIDAL Song 0');
        }));
        check(!!played, '412 phone 337: Play gives player bar and queue the right title');
        check(!state.errors.length, `412 phone 337: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 2. Failures, 404 gone, 429 stop, retry on online/button, and bookmark made in app keeps name
    {
      const uris = [
        'https://tidal.com/track/701',
        'https://tidal.com/track/702',
        'https://open.qobuz.com/track/703',
      ];
      let phase = 'fail';
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPABILITIES, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } },
          '/item/song/tidal-888': {
            body: {
              kind: 'song', id: 'tidal-888', uri: 'https://tidal.com/track/888',
              target: { uri: 'https://tidal.com/track/888' },
              title: 'Saved From Page', artist: { name: 'Page Artist' }, image: COVER_SVG,
              source: 'TIDAL', source_id: 'tidal',
              plays_from: { service: 'tidal', kind: 'track', id: 'track:888', label: 'TIDAL', url: 'https://tidal.com/track/888', mode: 'full' },
              songs: [{ no: 1, title: 'Saved From Page', artist: 'Page Artist', uri: 'tidal:track:888', page: 'https://tidal.com/track/888', image: COVER_SVG }],
              total_ms: 120000, albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'home',
            },
          },
        },
      });
      await page.route('**/v1/discover/describe', (r) => {
        if (phase === 'fail') {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify([
              { uri: uris[0], page: uris[0], title: null, kind: 'track', site: 'TIDAL', error: 'Sign in to TIDAL first', connect: ['tidal'], also_on: [] },
              { uri: uris[1], page: uris[1], title: null, kind: 'track', site: 'TIDAL', gone: true, error: 'No longer on TIDAL', also_on: [] },
              { uri: uris[2], page: uris[2], title: 'Qobuz Good', artist: 'Q Artist', kind: 'track', site: 'Qobuz', also_on: [] },
            ]),
          });
        }
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { uri: uris[0], page: uris[0], title: 'Recovered Song', artist: 'T Artist', kind: 'track', site: 'TIDAL', also_on: [] },
            { uri: uris[1], page: uris[1], title: null, kind: 'track', site: 'TIDAL', gone: true, error: 'No longer on TIDAL', also_on: [] },
            { uri: uris[2], page: uris[2], title: 'Qobuz Good', artist: 'Q Artist', kind: 'track', site: 'Qobuz', also_on: [] },
          ]),
        });
      });

      try {
        await fx.go(page, '/favourites');
        const failText = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#favother .list-row')];
          return rows.length === 3 ? rows.map((r) => r.innerText) : null;
        }));
        check(!!failText && !/Untitled/.test(failText[0]) && /Couldn’t load/i.test(failText[0]), `412 failures: signed-out/failed row says couldn't load, not Untitled (${failText && failText[0]})`);
        check(!!failText && !/Untitled/.test(failText[1]) && /No longer on TIDAL/i.test(failText[1]), `412 gone: 404 row says No longer on TIDAL, not Untitled (${failText && failText[1]})`);
        check(!!failText && failText[2].includes('Qobuz Good'), '412 failures: healthy Qobuz row still displays');

        // Network comes back (`online` event) -> retries failed row automatically
        phase = 'ok';
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        const recovered = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="0"] .name')?.textContent?.includes('Recovered Song')));
        check(!!recovered, '412 failures: online event retries and loads failed bookmark name');

        // Bookmark made in app sends name metadata with PUT /v1/favourites
        await fx.go(page, '/song/tidal-888');
        await page.waitForSelector('#ifav');
        await page.click('#ifav');
        const putHit = await until(() => state.hits.find((h) => h.v === '/favourites' && h.m === 'PUT'));
        const putBody = putHit ? JSON.parse(putHit.body || '{}') : {};
        check(putBody.title === 'Saved From Page' && putBody.artist === 'Page Artist', `412 bookmark in app: PUT /v1/favourites carries shown name (${JSON.stringify(putBody)})`);
        // The ⋯ menu's Add to Bookmarks too, with the service's name as people read it
        await fx.go(page, '/song/tidal-888');
        const putsBefore = state.hits.filter((h) => h.v === '/favourites' && h.m === 'PUT').length;
        await page.click('#imore');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to Bookmarks' }).click({ timeout: 6000 });
        const menuPut = await until(() => state.hits.filter((h) => h.v === '/favourites' && h.m === 'PUT')[putsBefore]);
        const menuBody = menuPut ? JSON.parse(menuPut.body || '{}') : {};
        check(menuBody.title === 'Saved From Page' && menuBody.site === 'TIDAL', `412 bookmark from the menu: carries the shown name and "TIDAL" (${JSON.stringify(menuBody)})`);
        check(!state.errors.length, `412 failures/meta: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 3. Node page when /discover/describe fails (503/network error): never "Untitled", shows retry
    {
      const uris = ['https://tidal.com/track/901'];
      let failDescribe = true;
      const { context, page, state } = await fx.create(browser, 1280, {
        fixtures: { '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } } },
      });
      await page.route('**/v1/discover/describe', (r) => {
        if (failDescribe) return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Node busy' }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ uri: uris[0], page: uris[0], title: 'Node Recovered', artist: 'Node Band', kind: 'track', site: 'TIDAL', also_on: [] }]) });
      });
      try {
        await fx.go(page, '/favourites');
        const row = await until(() => page.evaluate(() => document.querySelector('#favother .list-row')?.innerText || ''));
        check(!!row && !/Untitled/.test(row) && /Couldn’t load/i.test(row), `1280 node describe error: never "Untitled", says couldn't load (${row})`);
        const retryBtn = page.locator('#favother [data-favretry]');
        check(await retryBtn.count() === 1, '1280 node describe error: shows Try again button');
        await retryBtn.focus();
        failDescribe = false;
        await page.keyboard.press('Enter');
        const ok = await until(() => page.evaluate(() => document.querySelector('#favother .list-row .name')?.textContent?.includes('Node Recovered')));
        check(!!ok, '1280 node describe error: keyboard Enter on Try again loads the name');
        const retryFocused = await page.evaluate(() => !!document.activeElement?.closest('#favother'));
        check(retryFocused, '1280 node describe error: focus stays inside #favother after Try again');
        check(!state.errors.length, `1280 node describe error: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 4. 2,000 bookmarks at 412 px: no jank, scroll place and keyboard focus kept while names fill in
    {
      const uris = Array.from({ length: 2000 }, (_, i) => `https://tidal.com/track/${5000 + i}`);
      const byUri = new Map(uris.map((u, i) => [u, makeMeta(u, i)]));
      let releaseBatch = null;
      let batchN = 0;
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPABILITIES, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } },
        },
      });
      await page.route('**/v1/discover/describe', async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        const reqUris = body.uris || [];
        if (body.cached_only) {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(reqUris.map((u) => ({ uri: u, page: u, title: null, site: 'TIDAL', kind: 'track', also_on: [] }))),
          });
        }
        batchN++;
        if (batchN === 2) await new Promise((res) => { releaseBatch = res; });
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(reqUris.map((u) => byUri.get(u))),
        });
      });
      try {
        await fx.go(page, '/favourites');
        const allRendered = await until(() => page.evaluate(() => document.querySelectorAll('#favother .list-row').length === 2000));
        check(!!allRendered, '412 phone 2000: all 2,000 rows render immediately');
        await page.locator('#favother [data-ditem="10"] [data-dmore]').focus();
        const scrollBefore = await page.evaluate(() => Math.round(document.querySelector('#main').scrollTop));
        if (releaseBatch) releaseBatch();
        await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="30"] .name')?.textContent?.includes('TIDAL Song 30')), 8000);
        const kept = await page.evaluate(() => ({
          scroll: Math.round(document.querySelector('#main').scrollTop),
          focusUri: document.activeElement?.closest('[data-ditem]')?.dataset.ditem,
          focusCtrl: document.activeElement?.hasAttribute('data-dmore'),
        }));
        check(Math.abs(kept.scroll - scrollBefore) <= 2 && kept.focusUri === '10' && kept.focusCtrl, `412 phone 2000: scroll (${scrollBefore}->${kept.scroll}) and focus (row ${kept.focusUri}, more=${kept.focusCtrl}) kept while batches fill in`);
        check(!state.errors.length, `412 phone 2000: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 5. 429 rate limit stops further TIDAL lookups while Qobuz keeps loading
    {
      const uris = [
        ...Array.from({ length: 40 }, (_, i) => `https://tidal.com/track/${6000 + i}`),
        ...Array.from({ length: 20 }, (_, i) => `https://open.qobuz.com/track/${7000 + i}`),
      ];
      let tidalBatches = 0;
      let qobuzDone = 0;
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPABILITIES, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } },
        },
      });
      await page.route('**/v1/discover/describe', (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        const reqUris = body.uris || [];
        if (body.cached_only) {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(reqUris.map((u) => ({ uri: u, page: u, title: null, site: u.includes('tidal') ? 'TIDAL' : 'Qobuz', kind: 'track', also_on: [] }))),
          });
        }
        const hasTidal = reqUris.some((u) => u.includes('tidal'));
        if (hasTidal) tidalBatches++;
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(reqUris.map((u) => {
            if (u.includes('tidal')) return { uri: u, page: u, title: null, site: 'TIDAL', kind: 'track', rate_limited: true, error: 'Too many requests', also_on: [] };
            qobuzDone++;
            return makeMeta(u, qobuzDone);
          })),
        });
      });
      try {
        await fx.go(page, '/favourites');
        const qobuzLoaded = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="59"] .name')?.textContent?.includes('Song')), 8000);
        check(!!qobuzLoaded && tidalBatches === 1 && qobuzDone === 20, `412 phone 429: stopped after 1st TIDAL 429 (tidalBatches=${tidalBatches}) while Qobuz finished (${qobuzDone}/20)`);
        const retryVisible = await page.locator('#favother [data-favretry]').count();
        check(retryVisible === 1, '412 phone 429: Try again banner shown for paused TIDAL rows');
        check(!state.errors.length, `412 phone 429: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 6. 503/network failure on >50 list stops remaining batches after first error + shows Qobuz site badge
    {
      const uris = Array.from({ length: 60 }, (_, i) => `https://open.qobuz.com/track/${8000 + i}`);
      let liveCalls = 0;
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPABILITIES, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } },
        },
      });
      await page.route('**/v1/discover/describe', (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        const reqUris = body.uris || [];
        if (body.cached_only) {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(reqUris.map((u) => ({ uri: u, page: u, title: null, site: 'Qobuz', kind: 'track', also_on: [] }))),
          });
        }
        liveCalls++;
        return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Offline' }) });
      });
      try {
        await fx.go(page, '/favourites');
        const stopped = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#favother .list-row')];
          return rows.length === 60 && /Couldn’t load/i.test(rows[59].textContent) && rows[59].querySelector('.src-badge')?.textContent === 'QOBUZ' && !!document.querySelector('#favother [data-favretry]');
        }));
        check(!!stopped && liveCalls === 1, `412 phone 503 stop: stopped after 1 live call (${liveCalls}) and preserved QOBUZ badge on remaining rows`);
        check(!state.errors.length, `412 phone 503 stop: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 7. Signed out of TIDAL on a long list: asked once, every TIDAL row says why, Qobuz goes on
    {
      const uris = [
        ...Array.from({ length: 60 }, (_, i) => `https://tidal.com/track/${9000 + i}`),
        ...Array.from({ length: 20 }, (_, i) => `https://open.qobuz.com/track/${9500 + i}`),
      ];
      let tidalBatches = 0;
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPABILITIES, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } },
        },
      });
      await page.route('**/v1/discover/describe', (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        const reqUris = body.uris || [];
        const none = (u) => ({ uri: u, page: u, title: null, site: u.includes('tidal') ? 'TIDAL' : 'Qobuz', kind: 'track', also_on: [] });
        if (!body.cached_only && reqUris.some((u) => u.includes('tidal'))) tidalBatches++;
        // (one Qobuz link that never answers: the others still get their names)
        const rows = reqUris.map((u, i) => (body.cached_only ? none(u) : u.includes('tidal') ? { ...none(u), error: 'Sign in to TIDAL first', connect: ['tidal'] } : u.endsWith('/9500') ? { ...none(u), error: 'Qobuz gave no title' } : makeMeta(u, i)));
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rows) });
      });
      try {
        await fx.go(page, '/favourites');
        const done = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#favother .list-row')];
          return rows.length === 80 && !!document.querySelector('#favother [data-favretry]') && !rows.some((r) => /Loading/.test(r.textContent))
            ? { why: rows.slice(0, 60).every((r) => /Sign in to TIDAL first/.test(r.textContent)), named: rows.slice(61).filter((r) => /Qobuz Song/.test(r.textContent)).length } : null;
        }), 10000);
        check(!!done && done.why && done.named === 19, `412 phone signed out: each TIDAL row says why, the other Qobuz names load (${JSON.stringify(done)})`);
        check(tidalBatches === 1, `412 phone signed out: TIDAL is asked once, not batch after batch (${tidalBatches})`);
        check(!state.errors.length, `412 phone signed out: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
