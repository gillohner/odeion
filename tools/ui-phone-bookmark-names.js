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
          // (its album: a song row's ⋯ there keeps Add to Bookmarks; the song page's ⋯ leaves it to its heart)
          '/item/album/tidal-999': {
            body: {
              kind: 'album', id: 'tidal-999', uri: 'https://tidal.com/album/999',
              target: { uri: 'https://tidal.com/album/999' },
              title: 'Page Album', artist: { name: 'Page Artist' }, image: COVER_SVG,
              source: 'TIDAL', source_id: 'tidal',
              plays_from: { service: 'tidal', kind: 'album', id: 'album:999', label: 'TIDAL', url: 'https://tidal.com/album/999', mode: 'full' },
              songs: [
                { no: 1, title: 'Saved From Page', artist: 'Page Artist', uri: 'tidal:track:888', page: 'https://tidal.com/track/888', image: COVER_SVG },
                { no: 2, title: 'Second On Page', artist: 'Page Artist', uri: 'tidal:track:889', page: 'https://tidal.com/track/889', image: COVER_SVG },
              ],
              total_ms: 240000, albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'home',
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
        // A song row's ⋯ Add to Bookmarks too, with the service's name as people read it
        await fx.go(page, '/album/tidal-999');
        await page.waitForSelector('#isongs [data-smore]');
        const putsBefore = state.hits.filter((h) => h.v === '/favourites' && h.m === 'PUT').length;
        await page.locator('#isongs [data-smore]').first().click();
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
      let holdDescribe = null;
      const { context, page, state } = await fx.create(browser, 1280, {
        fixtures: { '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } } },
      });
      await page.route('**/v1/discover/describe', async (r) => {
        if (holdDescribe) await holdDescribe;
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
        // Clicking elsewhere while retry is in flight does not steal focus back to #favother
        let relRetry; holdDescribe = new Promise((res) => { relRetry = res; });
        await page.keyboard.press('Enter');
        await page.locator('.topbar').click({ position: { x: 10, y: 10 } });
        // (Try again is away while the names are read: there again, the answer is read and the row drawn)
        check(await page.locator('#favother [data-favretry]').count() === 0, '1280 node describe error: Try again is away while the names are read');
        await fx.landed(page, /\/discover\/describe$/, () => { holdDescribe = null; relRetry(); });
        await page.locator('#favother [data-favretry]').waitFor();
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        check(await page.evaluate(() => !document.activeElement?.closest('#favother')), '1280 node describe error: clicking elsewhere during retry does not steal focus back');
        // Keyboard Enter on Try again recovers and keeps focus inside #favother
        await page.locator('#favother [data-favretry]').focus();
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
        const headCount = await page.evaluate(() => document.querySelector('#main .page-head .count')?.textContent?.trim() || '');
        check(!!allRendered && /2,000 from other services/.test(headCount), `412 phone 2000: all 2,000 rows render immediately with formatted count (${headCount})`);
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
            if (u.includes('tidal')) return { uri: u, page: u, title: null, site: 'TIDAL', kind: 'track', rate_limited: true, error: 'TIDAL is busy; try again in a moment', also_on: [] };
            qobuzDone++;
            return makeMeta(u, qobuzDone);
          })),
        });
      });
      try {
        await fx.go(page, '/favourites');
        const qobuzLoaded = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="59"] .name')?.textContent?.includes('Song')), 8000);
        check(!!qobuzLoaded && tidalBatches === 1 && qobuzDone === 20, `412 phone 429: stopped after 1st TIDAL 429 (tidalBatches=${tidalBatches}) while Qobuz finished (${qobuzDone}/20)`);
        const rlSub = await page.evaluate(() => ({
          asked: document.querySelector('#favother [data-ditem="0"] .sub')?.textContent || '',
          left: document.querySelector('#favother [data-ditem="39"] .sub')?.textContent || '',
        }));
        check(rlSub.asked.includes('TIDAL is busy; try again in a moment') && rlSub.left === rlSub.asked, `412 phone 429: asked and leftover rows use identical wording (${JSON.stringify(rlSub)})`);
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

    // 8. <= 50 bookmarks on a phone show immediately from cache while live batches load
    {
      const uris = Array.from({ length: 12 }, (_, i) => `https://tidal.com/track/${11000 + i}`);
      const byUri = new Map(uris.map((u, i) => [u, makeMeta(u, i)]));
      let releaseLive = null;
      const calls = [];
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
        calls.push(!!body.cached_only);
        if (body.cached_only) {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(reqUris.map((u) => ({ uri: u, page: u, title: null, site: 'TIDAL', kind: 'track', also_on: [] }))),
          });
        }
        await new Promise((res) => { releaseLive = res; });
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(reqUris.map((u) => byUri.get(u))),
        });
      });
      try {
        await fx.go(page, '/favourites');
        const shownEarly = await until(() => page.evaluate(() => document.querySelectorAll('#favother .list-row').length === 12));
        check(!!shownEarly, '412 phone <=50: all 12 rows show at once before live describe returns');
        const loadingCopy = await page.evaluate(() => {
          const text = document.querySelector('#favother')?.textContent || '';
          return text.includes('Loading name') && !/Untitled on/.test(text);
        });
        check(loadingCopy, '412 phone <=50: uncached rows show Loading name while waiting');
        await until(() => !!releaseLive);
        releaseLive();
        const filled = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="11"] .name')?.textContent?.includes('TIDAL Song 11')));
        check(!!filled && calls.includes(true) && calls.includes(false), `412 phone <=50: rows fill in after cached_only (${calls.join(',')})`);
        check(!state.errors.length, `412 phone <=50: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 9. A failing service with < 4 rows per batch of 16 pauses across batches
    {
      const uris = [];
      for (let b = 0; b < 4; b++) {
        for (let q = 0; q < 14; q++) uris.push(`https://open.qobuz.com/track/${12000 + b * 20 + q}`);
        for (let t = 0; t < 2; t++) uris.push(`https://tidal.com/track/${13000 + b * 10 + t}`);
      }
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
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(reqUris.map((u, i) => (body.cached_only ? none(u) : u.includes('tidal') ? { ...none(u), error: 'Sign in to TIDAL first', connect: ['tidal'] } : makeMeta(u, i)))),
        });
      });
      try {
        await fx.go(page, '/favourites');
        const done = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#favother .list-row')];
          return rows.length === 64 && !rows.some((r) => /Loading/.test(r.textContent)) && !!document.querySelector('#favother [data-favretry]');
        }), 8000);
        check(!!done && tidalBatches === 2, `412 phone <4/batch fail: TIDAL asked in 2 batches only (4 failures), skipped in batches 3-4 (tidalBatches=${tidalBatches})`);
        check(!state.errors.length, `412 phone <4/batch fail: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 9b. Broken links between good ones never pause the service, also in a list of 50 or fewer; Try again asks in batches too
    {
      const uris = Array.from({ length: 50 }, (_, i) => `https://tidal.com/track/${13500 + i}`);
      const at = new Map(uris.map((u, i) => [u, i]));
      const asked = [];
      let mended = false;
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
        if (!body.cached_only) asked.push(reqUris);
        const none = (u) => ({ uri: u, page: u, title: null, site: 'TIDAL', kind: 'track', also_on: [] });
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(reqUris.map((u) => (body.cached_only ? none(u) : !mended && at.get(u) % 2 ? { ...none(u), error: 'Unavailable on TIDAL' } : makeMeta(u, at.get(u))))),
        });
      });
      const rows = () => page.evaluate(() => {
        const all = [...document.querySelectorAll('#favother .list-row')].map((r) => r.textContent);
        return { n: all.length, loading: all.filter((t) => /Loading/.test(t)).length, named: all.filter((t) => /TIDAL Song/.test(t)).length };
      });
      try {
        await fx.go(page, '/favourites');
        await until(async () => { const x = await rows(); return x.n === 50 && !x.loading && await page.locator('#favother [data-favretry]').count() === 1; }, 8000);
        const first = await rows();
        const firstSizes = asked.map((x) => x.length);
        check(firstSizes.length > 1 && Math.max(...firstSizes) <= 16 && new Set(asked.flat()).size === 50 && first.named === 25, `412 phone every second link broken: first requests run in batches <= 16 (${firstSizes.join(', ')}), all 50 are asked for, the 25 good ones get their names (${new Set(asked.flat()).size} asked, ${JSON.stringify(first)})`);
        mended = true; asked.length = 0;
        await page.click('#favother [data-favretry]');
        await until(async () => (await rows()).named === 50, 8000);
        const sizes = asked.map((x) => x.length);
        check((await rows()).named === 50 && sizes.length > 1 && Math.max(...sizes) <= 16 && asked.flat().length === 25 && new Set(asked.flat()).size === 25, `412 phone Try again: the 25 failed ones are asked for in batches <= 16 and get their names (${sizes.join(', ')}, total=${asked.flat().length}, ${JSON.stringify(await rows())})`);
        check(!state.errors.length, `412 phone every second link broken: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 10. MusicBrainz album bookmark opens its site on phone without a node, local MB song stays in app, and kept site normalizes musicbrainz / This phone
    {
      const MB_URI = 'https://musicbrainz.org/release-group/11111111-1111-4111-8111-111111111111';
      const MB2_URI = 'https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222';
      const MB_LOCAL_URI = 'https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333';
      const ISRC_LOCAL_URI = 'https://musicbrainz.org/isrc/US-RC1-76-07839';
      const ISRC_NORM_URI = 'https://musicbrainz.org/isrc/USRC17607839';
      const MB_WWW_LOCAL_URI = 'http://www.musicbrainz.org/recording/33333333-3333-4333-8333-333333333333';
      const uris = [MB_URI, 'https://tidal.com/track/14001', MB_LOCAL_URI, 'tidal:track:14002', ISRC_LOCAL_URI, MB_WWW_LOCAL_URI];
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: PHONE_CAPABILITIES, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/favourites': { body: { uris, tracks: [], albums: [], artists: [], other: uris } },
          '/item/song/lib-1': {
            body: {
              kind: 'song', id: 'lib-1', uri: 'track:1', target: { track_id: 1 },
              title: 'Phone File', artist: { name: 'Local Artist' }, source: 'This phone',
              plays_from: { service: 'library', label: 'This phone' },
              songs: [], albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'tracks',
            },
          },
          '/item/song/tidal-14002': {
            body: {
              kind: 'song', id: 'tidal-14002', uri: 'https://tidal.com/track/14002',
              title: 'Short URI Track', artist: { name: 'T Artist' }, source: 'TIDAL', source_id: 'tidal',
              songs: [], albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'home',
            },
          },
          '/item/song/mb-22222222-2222-4222-8222-222222222222': {
            body: {
              kind: 'song', id: 'mb-22222222-2222-4222-8222-222222222222', uri: MB2_URI, target: { uri: MB2_URI },
              title: 'MB Track', artist: { name: 'MB Artist' }, source: 'musicbrainz', source_id: 'musicbrainz',
              songs: [], albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'home',
            },
          },
          '/item/song/mb-33333333-3333-4333-8333-333333333333': {
            body: {
              kind: 'song', id: 'mb-33333333-3333-4333-8333-333333333333', uri: MB_LOCAL_URI, target: { uri: MB_LOCAL_URI },
              title: 'Local MB Track', artist: { name: 'Local Artist' }, source: 'This phone',
              plays_from: { service: 'library', label: 'This phone' },
              songs: [{ no: 1, title: 'Local MB Track', artist: 'Local Artist', track_id: 1, id: 'lib-1', page: MB_LOCAL_URI }],
              albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'home',
            },
          },
          '/item/song/isrc-USRC17607839': {
            body: {
              kind: 'song', id: 'isrc-USRC17607839', uri: ISRC_NORM_URI, target: { uri: ISRC_NORM_URI },
              title: 'Local ISRC Track', artist: { name: 'Local Artist' }, source: 'This phone',
              plays_from: { service: 'library', label: 'This phone' },
              songs: [{ no: 1, title: 'Local ISRC Track', artist: 'Local Artist', track_id: 1, id: 'lib-1', page: ISRC_NORM_URI }],
              albums: [], versions: [], also_on: [], open_on: [], about: [], section: 'home',
            },
          },
        },
      });
      await page.route('**/v1/discover/describe', (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify((body.uris || []).map((u) => (u === MB_URI
            ? { uri: MB_URI, page: MB_URI, title: 'MB Album', artist: 'MB Artist', kind: 'album', site: 'MusicBrainz', also_on: [] }
            : u === MB_LOCAL_URI
              ? { uri: MB_LOCAL_URI, page: MB_LOCAL_URI, title: 'Local MB Track', artist: 'Local Artist', kind: 'track', playable: 'track:1', plays_from: { service: 'library', kind: 'track', id: 'track:1', label: 'This phone', mode: 'full' }, also_on: [] }
              : u === ISRC_LOCAL_URI
                ? { uri: ISRC_LOCAL_URI, page: ISRC_NORM_URI, title: 'Local ISRC Track', artist: 'Local Artist', kind: 'track', playable: 'track:1', plays_from: { service: 'library', kind: 'track', id: 'track:1', label: 'This phone', mode: 'full' }, also_on: [] }
                : u === MB_WWW_LOCAL_URI
                  ? { uri: MB_WWW_LOCAL_URI, page: MB_LOCAL_URI, title: 'Local WWW MB Track', artist: 'Local Artist', kind: 'other', playable: 'track:1', plays_from: { service: 'library', kind: 'track', id: 'track:1', label: 'This phone', mode: 'full' }, also_on: [] }
                  : u === 'tidal:track:14002'
                  ? { uri: u, page: 'https://tidal.com/track/14002', title: 'Short URI Track', artist: 'T Artist', kind: 'track', site: 'TIDAL', also_on: [] }
                  : { uri: u, page: u, title: null, kind: 'track', site: 'This phone', error: 'Not found', also_on: [] }))),
        });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="2"]');
        const row1 = await page.evaluate(() => ({
          text: document.querySelector('#favother [data-ditem="1"]')?.innerText || '',
          badge: document.querySelector('#favother [data-ditem="1"] .src-badge')?.textContent || '',
        }));
        check(!row1.badge && !/This phone/.test(row1.text) && /Couldn’t load name(?! on)/.test(row1.text), `412 This phone site: no badge and never prints "Couldn’t load name on This phone" (${JSON.stringify(row1)})`);
        await page.locator('#favother [data-dmore="1"]').click();
        await page.waitForSelector('.popover.menu .pop-item');
        const row1Menu = await page.locator('.popover.menu .pop-item').allInnerTexts();
        check(row1Menu.some((t) => t.trim() === 'Open link') && !row1Menu.some((t) => /Open in This phone/.test(t)), `412 This phone menu: says Open link instead of Open in This phone (${row1Menu.join(', ')})`);
        await page.keyboard.press('Escape');
        await page.locator('.popover.menu').waitFor({ state: 'hidden' });

        await page.evaluate(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }; });
        await page.locator('#favother [data-ditem="0"]').click({ position: { x: 12, y: 12 } });
        const openedMb = await until(() => page.evaluate(() => window.__opened.length > 0 && window.__opened[0]));
        check(openedMb === MB_URI && new URL(page.url()).pathname === '/favourites', `412 MusicBrainz bookmark: opens ${MB_URI} instead of /song/mb-… (${openedMb})`);
        await page.locator('#favother [data-dmore="0"]').click();
        await page.waitForSelector('.popover.menu .pop-item');
        const mbMenu = await page.locator('.popover.menu .pop-item').allInnerTexts();
        check(!mbMenu.some((t) => /Details, tags and notes/.test(t)) && mbMenu.some((t) => /Open in MusicBrainz/.test(t)), `412 MusicBrainz menu: offers Open in MusicBrainz without Details (${mbMenu.join(', ')})`);
        await page.keyboard.press('Escape');
        await page.locator('.popover.menu').waitFor({ state: 'hidden' });

        // Local phone song with a MusicBrainz canonical URL stays in the app instead of opening musicbrainz.org
        await page.locator('#favother [data-dmore="2"]').click();
        await page.waitForSelector('.popover.menu .pop-item');
        const localMbMenu = await page.locator('.popover.menu .pop-item').allInnerTexts();
        check(localMbMenu.some((t) => /Details, tags and notes/.test(t)) && localMbMenu.some((t) => t.trim() === 'Play next') && localMbMenu.some((t) => t.trim() === 'Add to queue') && localMbMenu.some((t) => t.trim() === 'Play') && !localMbMenu.some((t) => /Play on service/.test(t)), `412 local MB song menu: keeps Details, Play next, Add to queue and Play (${localMbMenu.join(', ')})`);
        await page.keyboard.press('Escape');
        await page.locator('.popover.menu').waitFor({ state: 'hidden' });
        await page.locator('#favother [data-ditem="2"]').click({ position: { x: 12, y: 12 } });
        const openedLocalPage = await until(() => page.evaluate(() => (location.pathname.endsWith('/song/mb-33333333-3333-4333-8333-333333333333') ? { path: location.pathname, ext: window.__opened.length } : null)));
        check(!!openedLocalPage && openedLocalPage.ext === 1, `412 local MB song bookmark: opens ${openedLocalPage && openedLocalPage.path} in app without external open`);

        // Short-URI bookmark uses resolved `page` URL so row tap navigates to /song/tidal-14002 instead of /song/u-…
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="3"]');
        await page.locator('#favother [data-ditem="3"]').click({ position: { x: 12, y: 12 } });
        const openedShort = await until(() => page.evaluate(() => (location.pathname.endsWith('/song/tidal-14002') ? location.pathname : null)));
        check(!!openedShort, `412 short URI bookmark: opens ${openedShort} instead of /song/u-…`);

        // Hyphenated ISRC bookmark of a local phone song opens /song/isrc-USRC17607839 instead of /song/u-…
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="4"]');
        await page.locator('#favother [data-ditem="4"]').click({ position: { x: 12, y: 12 } });
        const openedIsrc = await until(() => page.evaluate(() => (location.pathname !== '/favourites' ? location.pathname : null)));
        check(!!openedIsrc && openedIsrc.endsWith('/song/isrc-USRC17607839'), `412 hyphenated ISRC local bookmark: opens ${openedIsrc} instead of /song/u-…`);

        // http://www.musicbrainz.org bookmark of a local phone song (even with kind: 'other') opens /song/mb-33333333-… in app
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="5"]');
        await page.locator('#favother [data-ditem="5"]').click({ position: { x: 12, y: 12 } });
        const openedWwwMb = await until(() => page.evaluate(() => (location.pathname !== '/favourites' ? location.pathname : null)));
        check(!!openedWwwMb && openedWwwMb.endsWith('/song/mb-33333333-3333-4333-8333-333333333333'), `412 http://www.musicbrainz.org local bookmark: opens ${openedWwwMb} instead of /song/u-…`);

        // Bookmarking a local phone page omits "This phone"; bookmarking MB sends "MusicBrainz"
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#ifav');
        await page.click('#ifav');
        const localPut = await until(() => state.hits.find((h) => h.v === '/favourites' && h.m === 'PUT'));
        const localBody = localPut ? JSON.parse(localPut.body || '{}') : {};
        check(!('site' in localBody), `412 phone local favMeta: omits "This phone" site (${JSON.stringify(localBody)})`);

        await fx.go(page, '/song/mb-22222222-2222-4222-8222-222222222222');
        await page.waitForSelector('#ifav');
        const putsBeforeMb = state.hits.filter((h) => h.v === '/favourites' && h.m === 'PUT').length;
        await page.click('#ifav');
        const mbPut = await until(() => state.hits.filter((h) => h.v === '/favourites' && h.m === 'PUT')[putsBeforeMb]);
        const mbBody = mbPut ? JSON.parse(mbPut.body || '{}') : {};
        check(mbBody.site === 'MusicBrainz', `412 MB favMeta: keeps "MusicBrainz", not lowercase (${JSON.stringify(mbBody)})`);
        check(!state.errors.length, `412 MB & siteName: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 11. In-place Bookmarks redraw keeps kept Try again active while describe is slow, returns focus to Try again if retry fails again, and moves focus off cleared errors
    {
      const EXT = 'https://tidal.com/track/15001';
      let descCall = 0;
      let releaseSecond = null;
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [fx.track],
        fixtures: {
          '/favourites': { body: { uris: ['track:1', EXT], tracks: [fx.track], albums: [], artists: [], other: [EXT] } },
        },
      });
      await page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        if (req.method() === 'DELETE' && u.pathname === '/v1/favourites') {
          state.fixtures['/favourites'] = { body: { uris: [EXT], tracks: [], albums: [], artists: [], other: [EXT] } };
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, on: false }) });
        }
        if (u.pathname === '/v1/discover/describe') {
          descCall += 1;
          if (descCall === 1) {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ uri: EXT, page: EXT, title: '', site: 'TIDAL', error: 'Timed out', kind: 'track' }]) });
          }
          if (descCall === 2) {
            await new Promise((res) => { releaseSecond = res; });
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ uri: EXT, page: EXT, title: '', site: 'TIDAL', error: 'Still timed out', kind: 'track' }]) });
          }
          if (descCall === 3) {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ uri: EXT, page: EXT, title: '', site: 'TIDAL', error: 'Third time out', kind: 'track' }]) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ uri: EXT, page: EXT, title: 'Recovered Name', artist: 'Artist', site: 'TIDAL', kind: 'track' }]) });
        }
        return route.fallback();
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-favretry]', { timeout: 5000 });
        await page.locator('#favsongs .track').first().hover();
        await page.click('#favsongs .track:first-child [data-act="more"]', { force: true });
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        const redrawn = await until(() => page.evaluate(() => !document.querySelector('#favsongs') && !!document.querySelector('#favother [data-favretry]')), 5000);
        check(!!redrawn, '1280 kept Try again: in-place redraw keeps Try again while describe is pending');
        await page.locator('#favother [data-favretry]').focus();
        await page.keyboard.press('Enter');
        const busyDuringRedraw = await until(() => page.evaluate(() => document.querySelector('#favother [data-favretry]')?.getAttribute('aria-busy') === 'true'), 1500);
        check(!!busyDuringRedraw, '1280 kept Try again after in-place redraw enters aria-busy while describe is pending');
        await until(() => !!releaseSecond, 5000);
        releaseSecond();
        const stillTimedOut = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="0"] .sub')?.textContent?.includes('Still timed out') && !!document.activeElement?.hasAttribute('data-favretry')), 5000);
        check(!!stillTimedOut, '1280 kept Try again: keeps Try again focused after redraw describe fails');
        await page.keyboard.press('Enter');
        const failedAgainFocus = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="0"] .sub')?.textContent?.includes('Third time out') && !!document.activeElement?.hasAttribute('data-favretry')), 5000);
        check(!!failedAgainFocus, '1280 retryFailed: when retry fails again, focus returns to Try again');
        await page.keyboard.press('Enter');
        const recovered = await until(() => page.evaluate(() => document.querySelector('#favother .list-row .name')?.textContent?.includes('Recovered Name')), 5000);
        check(!!recovered, '1280 kept Try again resolves cleanly on next retry with Recovered Name');
        check(await page.evaluate(() => !!document.activeElement?.closest('#favother')), '1280 kept Try again preserves focus inside #favother after errors clear');
        check(!state.errors.length, `1280 kept Try again: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 12. Over-50 batch path: kept Try again triggers retry after cached_only, syncBannerAndOnline moves focus off cleared banner, and failed retry returns focus to Try again
    {
      const many = Array.from({ length: 51 }, (_, i) => `https://tidal.com/track/${16000 + i}`);
      let batchCalls = 0;
      let releaseCached = null;
      let releaseRetry1 = null;
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [fx.track],
        fixtures: {
          '/favourites': { body: { uris: ['track:1', ...many], tracks: [fx.track], albums: [], artists: [], other: many } },
        },
      });
      await page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        if (req.method() === 'DELETE' && u.pathname === '/v1/favourites') {
          state.fixtures['/favourites'] = { body: { uris: many, tracks: [], albums: [], artists: [], other: many } };
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, on: false }) });
        }
        if (u.pathname === '/v1/discover/describe') {
          const body = JSON.parse(req.postData() || '{}');
          const uris = body.uris || [];
          if (body.cached_only) {
            if (releaseCached !== undefined && releaseCached === null) {
              await new Promise((res) => { releaseCached = res; });
            }
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify(uris.map((uri, idx) => idx === 0
                ? { uri, page: uri, title: '', site: 'TIDAL', error: 'Cached miss', kind: 'track' }
                : { uri, page: uri, title: `Song ${idx}`, artist: 'Artist', site: 'TIDAL', kind: 'track' })),
            });
          }
          batchCalls += 1;
          if (batchCalls === 1) {
            await new Promise((res) => { releaseRetry1 = res; });
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(uris.map((uri) => ({ uri, page: uri, title: '', site: 'TIDAL', error: 'Batch timed out', kind: 'track' }))) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(uris.map((uri) => ({ uri, page: uri, title: 'Recovered Batch Item', artist: 'Artist', site: 'TIDAL', kind: 'track' }))) });
        }
        return route.fallback();
      });
      try {
        releaseCached = 'skip';
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-favretry]', { timeout: 5000 });
        releaseCached = null;
        await page.locator('#favsongs .track').first().hover();
        await page.click('#favsongs .track:first-child [data-act="more"]', { force: true });
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(() => page.evaluate(() => !document.querySelector('#favsongs') && !!document.querySelector('#favother [data-favretry]')), 5000);
        await page.locator('#favother [data-favretry]').focus();
        await page.keyboard.press('Enter');
        const busyOnKept = await until(() => page.evaluate(() => document.querySelector('#favother [data-favretry]')?.getAttribute('aria-busy') === 'true'), 1500);
        check(!!busyOnKept, '1280 >50 kept Try again enters aria-busy while cached_only is pending');
        await until(() => typeof releaseCached === 'function', 5000);
        releaseCached();
        await until(() => typeof releaseRetry1 === 'function', 5000);
        const movedOffClearedBanner = await page.evaluate(() => !document.querySelector('#favother [data-favretry]') && !!document.activeElement?.closest('#favother [data-dmore], #favother [data-dplay]'));
        check(!!movedOffClearedBanner, '1280 >50 batch retry: moves focus onto row action instead of body when error banner clears');
        releaseRetry1();
        const returnedToRetry = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="0"] .sub')?.textContent?.includes('Batch timed out') && !!document.activeElement?.hasAttribute('data-favretry')), 5000);
        check(!!returnedToRetry, '1280 >50 batch retry: returns focus to Try again when batch retry fails again');
        await page.keyboard.press('Enter');
        const batchDone = await until(() => page.evaluate(() => document.querySelector('#favother [data-ditem="0"] .name')?.textContent?.includes('Recovered Batch Item')), 5000);
        check(!!batchDone, '1280 >50 batch retry: patchRows updates retried row to Recovered Batch Item');
        check(await page.evaluate(() => !!document.activeElement?.closest('#favother')), '1280 >50 batch retry: keeps focus inside #favother after patchRows');
        check(!state.errors.length, `1280 >50 batch retry: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
