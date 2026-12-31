// Bookmarks › From other services row ⋯ menu: Play next, Add to queue, Add to collection…,
// Remove from Bookmarks (with keyboard focus kept on the list or moved back onto the page when the
// section empties), Copy link for music items, an anchored Play on menu when a service isn't
// connected yet, valid numeric album navigation for Open album, and non-overlapping 44 px phone
// row-action targets. Before: ⋯ had none of the queue/collection/bookmark actions, Open album
// passed { id } to an unknown view, non-playable kinds offered queue actions, and phone row buttons
// overlapped.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-bookmarks-other-menu.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'bookmarks-other-menu-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const TIDAL_TRACK = 'https://tidal.com/browse/track/9911';
const CONCERT = 'https://example.com/live-berlin';
const DESCR = {
  [TIDAL_TRACK]: { uri: TIDAL_TRACK, page: TIDAL_TRACK, title: 'Midnight Drift', artist: 'Orbital', site: 'tidal.com', playable: 'tidal:track:9911', also_on: [], kind: 'track' },
  [fx.LINK]: { uri: fx.LINK, page: fx.LINK, title: 'Liner notes', artist: null, site: 'example.com', playable: null, also_on: [], kind: 'other', in_library: fx.track },
  [CONCERT]: { uri: CONCERT, page: CONCERT, title: 'Live in Berlin', artist: null, site: 'example.com', playable: null, also_on: [], kind: 'concert' },
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [{ width: 1280 }, { width: 768 }, { width: 360, mobile: true, touch: true }]) {
      const width = cfg.width;
      const T = `${width} Bookmarks other ⋯:`;
      let otherUris = [TIDAL_TRACK, CONCERT, fx.LINK];
      let addedToCollection = [];
      let deletedFavs = [];
      const playPlan = { plays_from: { service: 'tidal', label: 'TIDAL' }, items: [{ uri: 'tidal:track:9911', title: 'Midnight Drift', artist: 'Orbital', album: '', duration_ms: 210000 }] };

      const favBody = () => ({
        uris: otherUris,
        albums: [],
        artists: [],
        tracks: [fx.track],
        other: otherUris,
        homeserver: { connected: true, lost: false, pending: 0, stale: false },
      });
      const { page, context, state } = await fx.create(browser, width, {
        mobile: !!cfg.mobile,
        touch: !!cfg.touch,
        fixtures: {
          '/playlists': { body: [fx.summary] },
          '/favourites': { body: favBody() },
          '/discover/describe': { body: otherUris.map((u) => DESCR[u]) },
          '/discover/play': { body: playPlan },
        },
      });
      await page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        if (req.method() === 'DELETE' && u.pathname === '/v1/favourites') {
          const target = u.searchParams.get('uri');
          deletedFavs.push(target);
          otherUris = otherUris.filter((x) => x !== target);
          state.fixtures['/favourites'] = { body: favBody() };
          state.fixtures['/discover/describe'] = { body: otherUris.map((x) => DESCR[x]) };
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        if (req.method() === 'POST' && u.pathname === '/v1/playlists/c1/items') {
          addedToCollection.push(JSON.parse(req.postData() || '{}'));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        return route.fallback();
      });

      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore]');
        await fx.cleanCopy(page);

        if (cfg.mobile) {
          const hit = await page.evaluate(() => {
            const p = document.querySelector('#favother [data-dplay]');
            const m = document.querySelector('#favother [data-dmore]');
            const pb = p.getBoundingClientRect();
            const mb = m.getBoundingClientRect();
            const hitBox = (el, r) => {
              const b = getComputedStyle(el, '::before');
              if (b.content === 'none') return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height };
              const l = r.left + (parseFloat(b.left) || 0);
              const t = r.top + (parseFloat(b.top) || 0);
              const w = parseFloat(b.width) || r.width;
              const h = parseFloat(b.height) || r.height;
              return { left: l, right: l + w, top: t, bottom: t + h, w, h };
            };
            const ph = hitBox(p, pb);
            const mh = hitBox(m, mb);
            return { pw: ph.w, ph: ph.h, mw: mh.w, mh: mh.h, overlap: ph.right > mh.left };
          });
          check(hit.pw >= 44 && hit.ph >= 44 && hit.mw >= 44 && hit.mh >= 44 && !hit.overlap, `${T} phone row buttons >= 44 px with no overlap (${JSON.stringify(hit)})`);
        }

        // 1. Playable music row menu items
        await page.locator('#favother [data-dmore="0"]').click();
        await page.waitForSelector('.popover.menu:not([hidden])');
        const labels0 = await page.locator('.popover.menu .pop-item').allInnerTexts();
        check(labels0.includes('Play next') && labels0.includes('Add to queue'), `${T} playable row has Play next & Add to queue`);
        check(labels0.includes('Add to collection…'), `${T} playable row has Add to collection…`);
        check(labels0.includes('Remove from Bookmarks'), `${T} playable row has Remove from Bookmarks`);
        check(labels0.includes('Copy link'), `${T} music row has Copy link`);
        if (width === 1280) await page.screenshot({ path: path.join(SHOTS, 'after-1280-bookmarks-other-menu.png') });

        // 2. Add to queue works from the menu
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to queue' }).click();
        await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Added to queue'));
        check(true, `${T} Add to queue queues the external song`);

        // 2b. Spotify plays on its own devices only: an add says so and starts nothing there
        state.fixtures['/discover/play'] = { body: { plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' }, spotify_uris: ['spotify:track:99'], items: [], track_ids: [], connect: [] } };
        state.fixtures['/sources/spotify/devices'] = { body: [{ id: 'sp1', name: 'Speaker', type: 'Speaker', is_active: true }] };
        for (const add of ['Play next', 'Add to queue']) {
          await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
          await page.locator('#favother [data-dmore="0"]').click();
          await page.locator('.popover.menu .pop-item', { hasText: add }).click();
          const told = await page.waitForFunction(() => /can’t join this queue|Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
          check(/can’t join this queue/.test(told) && !state.hits.some((h) => h.v.startsWith('/sources/spotify/')), `${T} ${add} of a Spotify song says it can't be queued and starts nothing (${told})`);
        }

        // 3. Unconnected service Play on opens anchored "Not on your services" menu
        state.fixtures['/discover/play'] = { body: { plays_from: null, connect: ['tidal'], items: [] } };
        await page.locator('#favother [data-dmore="0"]').click();
        await page.locator('.popover.menu .pop-item', { hasText: 'Play on' }).click();
        await page.waitForFunction(() => {
          const m = document.querySelector('.popover.menu:not([hidden])');
          return m && m.textContent.includes('Not on your services') && m.textContent.includes('Connect TIDAL');
        });
        check(true, `${T} Play on opens anchored Not on your services menu when unconnected`);
        await page.keyboard.press('Escape');

        // 4. Non-playable concert row omits Play next / Add to queue / Copy link, keeps Add to collection… & Remove from Bookmarks
        await page.locator('#favother [data-dmore="1"]').click();
        await page.waitForSelector('.popover.menu:not([hidden])');
        const labels1 = await page.locator('.popover.menu .pop-item').allInnerTexts();
        check(!labels1.includes('Play next') && !labels1.includes('Add to queue') && !labels1.includes('Copy link'), `${T} concert row omits queue & Copy link`);
        check(labels1.includes('Add to collection…') && labels1.includes('Remove from Bookmarks'), `${T} concert row keeps Add to collection… & Remove from Bookmarks`);
        await page.keyboard.press('Escape');

        // 5. Add to collection… adds the library's song to the chosen collection, and Open album routes to /album/lib-7
        await page.locator('#favother [data-dmore="2"]').click();
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] [data-ppi="0"]');
        await page.locator('dialog[open] [data-ppi="0"]').click();
        await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Music and notes'));
        check(addedToCollection.length === 1 && JSON.stringify(addedToCollection[0].track_ids) === JSON.stringify([fx.track.id]), `${T} Add to collection… sends the library's song for a link that is in it (${JSON.stringify(addedToCollection)})`);

        await page.locator('#favother [data-dmore="2"]').click();
        await page.locator('.popover.menu .pop-item', { hasText: 'Open album' }).click();
        await page.waitForFunction(() => location.pathname === '/album/lib-7' && /Journey/.test((document.querySelector('#main h1') || {}).textContent || ''));
        check(true, `${T} Open album opens /album/lib-7 instead of Unknown view`);
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore]');

        // 5b. Non-HTTP uri (e.g. tidal:track:...) alongside https:// page still offers Add to collection… and sends https:// uri
        if (width === 1280) {
          const MIXED_SCHEME = 'tidal:track:9922';
          const MIXED_PAGE = 'https://tidal.com/browse/track/9922';
          state.fixtures['/favourites'] = {
            body: { uris: [MIXED_SCHEME], albums: [], artists: [], tracks: [], other: [MIXED_SCHEME], homeserver: { connected: true, lost: false, pending: 0, stale: false } },
          };
          state.fixtures['/discover/describe'] = {
            body: [{ uri: MIXED_SCHEME, page: MIXED_PAGE, title: 'Scheme Drift', artist: 'Orbital', site: 'tidal.com', playable: MIXED_SCHEME, also_on: [], kind: 'track' }],
          };
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favother [data-dmore="0"]');
          await page.locator('#favother [data-dmore="0"]').click();
          await page.waitForSelector('.popover.menu:not([hidden])');
          const hasCol = await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).count();
          check(hasCol === 1, `${T} non-HTTP uri with https:// page offers Add to collection…`);
          if (hasCol === 1) {
            await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).click();
            await page.waitForSelector('dialog[open] [data-ppi="0"]');
            await page.locator('dialog[open] [data-ppi="0"]').click();
            await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Music and notes'));
            check(addedToCollection.some((x) => Array.isArray(x.uris) && x.uris[0] === MIXED_PAGE), `${T} Add to collection… sends https:// page instead of raw scheme (${JSON.stringify(addedToCollection)})`);
          } else {
            await page.keyboard.press('Escape');
          }
          // Non-HTTP uri alongside explicit https:// entry_uris prefers the explicit web URL over synthesizing
          const EXPLICIT_PAGE = 'https://tidal.com/browse/track/9933';
          state.fixtures['/favourites'] = {
            body: { uris: [EXPLICIT_PAGE], albums: [], artists: [], tracks: [], other: [EXPLICIT_PAGE], homeserver: { connected: true, lost: false, pending: 0, stale: false } },
          };
          state.fixtures['/discover/describe'] = {
            body: [{ uri: MIXED_SCHEME, page: MIXED_SCHEME, entry_uris: [EXPLICIT_PAGE], title: 'Explicit Web Drift', artist: 'Orbital', site: 'tidal.com', playable: MIXED_SCHEME, also_on: [], kind: 'track' }],
          };
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favother [data-dmore="0"]');
          await page.locator('#favother [data-dmore="0"]').click();
          await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).click();
          await page.waitForSelector('dialog[open] [data-ppi="0"]');
          await page.locator('dialog[open] [data-ppi="0"]').click();
          await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Music and notes'));
          check(addedToCollection.some((x) => Array.isArray(x.uris) && x.uris[0] === EXPLICIT_PAGE), `${T} Add to collection… prefers explicit https:// entry_uris over synthesized scheme URL (${JSON.stringify(addedToCollection)})`);

          // Tag page song row with non-HTTP page (tidal:track:9922) resolves https:// URI for Add to Bookmarks,
          // shows filled bookmark / Remove from Bookmarks / Tag… after bookmarking, and removes cleanly
          const CANON_SCHEME_WEB = 'https://tidal.com/track/9922';
          let putFavBody = null;
          let delFavUri = null;
          let schemeFavs = [];
          await page.route('**/v1/favourites*', async (route, req) => {
            if (req.method() === 'GET') {
              return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uris: schemeFavs, tracks: [], albums: [], artists: [], other: [] }) });
            }
            if (req.method() === 'PUT') {
              putFavBody = JSON.parse(req.postData() || '{}');
              schemeFavs = [putFavBody.uri];
              return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: putFavBody.uri }) });
            }
            if (req.method() === 'DELETE') {
              delFavUri = new URL(req.url()).searchParams.get('uri');
              schemeFavs = [];
              return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
            }
            return route.fallback();
          });
          state.fixtures['/home/tag'] = {
            body: { section: 'tag', items: [{ kind: 'track', title: 'Scheme Song', artist: 'Orbital', uri: MIXED_SCHEME, page: MIXED_SCHEME, playable: MIXED_SCHEME }], tags: [] },
          };
          await fx.go(page, '/tag/dub');
          await page.waitForSelector('#tagbody [data-smore="0"]');
          await page.locator('#tagbody [data-smore="0"]').click();
          await page.locator('.popover.menu .pop-item', { hasText: 'Add to Bookmarks' }).click();
          await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Added to Bookmarks'));
          check(putFavBody && putFavBody.uri === CANON_SCHEME_WEB, `${T} Tag page song ⋯ › Add to Bookmarks resolves https:// URI when page is raw scheme (${JSON.stringify(putFavBody)})`);
          const heartOn = await page.waitForSelector('#tagbody [data-sfav="0"].on', { timeout: 3000 }).then(() => true, () => false);
          check(heartOn, `${T} Tag page raw-scheme song heart fills after Add to Bookmarks`);
          await page.locator('#tagbody [data-smore="0"]').click();
          await page.waitForSelector('.popover.menu:not([hidden])');
          const tagLabels = await page.locator('.popover.menu .pop-item').allInnerTexts();
          check(tagLabels.includes('Remove from Bookmarks') && tagLabels.includes('Tag…'), `${T} Tag page raw-scheme song ⋯ shows Remove from Bookmarks and Tag… (${JSON.stringify(tagLabels)})`);
          await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
          await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Removed from Bookmarks'));
          check(delFavUri === CANON_SCHEME_WEB, `${T} Tag page raw-scheme song ⋯ › Remove from Bookmarks deletes canonical URI (${delFavUri})`);
          putFavBody = null;
          delFavUri = null;
          await page.locator('#tagbody [data-sfav="0"]').click();
          await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Added to Bookmarks'));
          check(!!putFavBody && putFavBody.uri === CANON_SCHEME_WEB, `${T} Tag page raw-scheme song heart sends canonical URI (${JSON.stringify(putFavBody)})`);
          await page.locator('#tagbody [data-sfav="0"]').click();
          await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Removed from Bookmarks'));
          check(delFavUri === CANON_SCHEME_WEB, `${T} Tag page raw-scheme song heart deletes canonical URI (${delFavUri})`);
          await page.unroute('**/v1/favourites*');
          state.fixtures['/favourites'] = { body: favBody() };
          state.fixtures['/discover/describe'] = { body: otherUris.map((u) => DESCR[u]) };
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favother [data-dmore]');
        }

        // 6. Keyboard Remove from Bookmarks on first item keeps focus in #favother
        await page.locator('#favother [data-dmore="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelectorAll('#favother .list-row').length === 2);
        check(deletedFavs[0] === TIDAL_TRACK, `${T} Remove from Bookmarks deletes first item`);
        const focusAfterFirst = await page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a.closest('#favother') && a.matches('[data-dmore]'));
        });
        check(focusAfterFirst, `${T} keyboard focus stays on remaining #favother row More button`);

        // 7. Remove remaining external items via keyboard and verify focus stays off body (#favsongs)
        for (const wantLeft of [1, 0]) {
          await page.locator('#favother [data-dmore="0"]').focus();
          await page.keyboard.press('Enter');
          await page.waitForSelector('.popover.menu:not([hidden])');
          await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).focus();
          await page.keyboard.press('Enter');
          if (wantLeft) await page.waitForFunction((n) => document.querySelectorAll('#favother .list-row').length === n, wantLeft);
          else await page.waitForFunction(() => !document.querySelector('#favothersec'));
        }
        const focusAfterLast = await page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a !== document.body && a.closest('#favsongs'));
        });
        check(deletedFavs.includes(CONCERT) && deletedFavs.includes(fx.LINK) && focusAfterLast, `${T} removing last external bookmark keeps focus on #favsongs`);
        if (width === 1280) await page.screenshot({ path: path.join(SHOTS, 'after-1280-bookmarks-removed.png') });
        await fx.cleanCopy(page);
        check(state.errors.length === 0, `${T} no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 8. Filtered Bookmarks (> 12 items, #favplay disabled) skips disabled #favplay and focuses heading,
    // both when no external item remains and when remaining external items are hidden by the filter
    for (const extra of [[], [CONCERT]]) {
      const label = extra.length ? 'hidden non-matching external item remains' : 'no external items remain';
      const T = `1280 filtered Bookmarks disabled Play (${label}):`;
      let otherUris = [TIDAL_TRACK, ...extra];
      const manyTracks = Array.from({ length: 13 }, (_, i) => ({ ...fx.track, id: i + 1, title: `Track ${i + 1}` }));
      const favBody = () => ({
        uris: otherUris,
        albums: [],
        artists: [],
        tracks: manyTracks,
        other: otherUris,
        homeserver: { connected: true, lost: false, pending: 0, stale: false },
      });
      const { page, context, state } = await fx.create(browser, 1280, {
        tracks: manyTracks,
        fixtures: {
          '/playlists': { body: [fx.summary] },
          '/favourites': { body: favBody() },
          '/discover/describe': { body: otherUris.map((u) => DESCR[u]) },
        },
      });
      await page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        if (req.method() === 'DELETE' && u.pathname === '/v1/favourites') {
          otherUris = otherUris.filter((x) => x !== u.searchParams.get('uri'));
          state.fixtures['/favourites'] = { body: favBody() };
          state.fixtures['/discover/describe'] = { body: otherUris.map((u2) => DESCR[u2]) };
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        return route.fallback();
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore="0"]');
        await page.fill('#filter', 'Midnight');
        await page.waitForFunction(() => document.getElementById('favplay')?.disabled === true);
        await page.locator('#favother [data-dmore="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction((wantSec) => {
          const sec = document.querySelector('#favothersec');
          return wantSec ? !!(sec && sec.hidden) : !sec;
        }, extra.length > 0);
        const onHead = await page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a !== document.body && a.matches('.page-head h2'));
        });
        check(onHead, `${T} removing last matching external bookmark skips disabled #favplay and focuses heading`);
        check(state.errors.length === 0, `${T} no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 9. Filtered Bookmarks (> 12 items) with focus in #favother: when a library_changed redraw updates #favother
    // and applyFilter() hides the old index fallback keepPlace() picked, focus recovers cleanly instead of dropping to body
    {
      const T = '1280 filtered Bookmarks late #favother redraw:';
      let otherUris = [TIDAL_TRACK, CONCERT];
      const manyTracks = Array.from({ length: 13 }, (_, i) => ({ ...fx.track, id: i + 1, title: `Track ${i + 1}` }));
      let holdDescribe = null;
      let describeCount = 0;
      let eventsWs = null;
      const favBody = () => ({
        uris: otherUris,
        albums: [],
        artists: [],
        tracks: manyTracks,
        other: otherUris,
        homeserver: { connected: true, lost: false, pending: 0, stale: false },
      });
      const { page, context, state } = await fx.create(browser, 1280, {
        tracks: manyTracks,
        fixtures: {
          '/playlists': { body: [fx.summary] },
          '/favourites': { body: favBody() },
        },
      });
      await page.routeWebSocket(/\/v1\/events/, (ws) => {
        eventsWs = ws;
        ws.onMessage((m) => {
          try {
            const j = JSON.parse(m);
            if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
          } catch { /* ignore */ }
        });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
      });
      let releaseDescribe = null;
      let describeWait = null;
      let resolveDescribeWait = null;
      await page.route('**/v1/discover/describe', async (route) => {
        describeCount++;
        if (describeCount > 1 && holdDescribe) {
          if (resolveDescribeWait) resolveDescribeWait();
          await Promise.race([
            holdDescribe,
            new Promise((_, rej) => setTimeout(() => rej(new Error('describe hold timed out')), 15000)),
          ]);
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(otherUris.map((u) => DESCR[u] || { uri: u, page: u, title: u, artist: null, site: 'example.com', playable: null, also_on: [], kind: 'other' })) });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore="1"]');
        await page.fill('#filter', 'Berlin');
        await page.waitForFunction(() => document.querySelectorAll('#favother .list-row:not(.filtered)').length === 1);
        await page.locator('#favother [data-dmore="1"]').focus();
        holdDescribe = new Promise((res) => { releaseDescribe = res; });
        describeWait = new Promise((res) => { resolveDescribeWait = res; });
        otherUris = [TIDAL_TRACK];
        state.fixtures['/favourites'] = { body: favBody() };
        eventsWs.send(JSON.stringify({ type: 'library_changed', rev: 1 }));
        await Promise.race([
          describeWait,
          new Promise((_, rej) => setTimeout(() => rej(new Error('second /discover/describe request timed out')), 15000)),
        ]);
        releaseDescribe();
        await page.waitForFunction(() => document.querySelector('#favothersec')?.hidden === true, null, { timeout: 6000 });
        const recovered = await page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a !== document.body && a.matches('.page-head h2'));
        });
        check(recovered, `${T} focus recovers to heading when applyFilter() hides keepPlace()'s fallback row`);

        // Also cover library_changed emptying From other services completely while filtered
        await page.fill('#filter', '');
        await page.locator('#favother [data-dmore="0"]').focus();
        await page.fill('#filter', 'Midnight');
        await page.locator('#favother [data-dmore="0"]').focus();
        otherUris = [];
        state.fixtures['/favourites'] = { body: favBody() };
        eventsWs.send(JSON.stringify({ type: 'library_changed', rev: 2 }));
        await page.waitForFunction(() => !document.querySelector('#favothersec'), null, { timeout: 6000 });
        const recoveredAllGone = await page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a !== document.body && a.matches('.page-head h2'));
        });
        check(recoveredAllGone, `${T} focus recovers when library_changed removes the last external bookmark while filtered`);

        // Open menu on #favother [data-dmore] via keyboard survives library_changed redraw + row reordering (liveMore)
        await page.fill('#filter', '');
        otherUris = [TIDAL_TRACK, CONCERT, fx.LINK];
        state.fixtures['/favourites'] = { body: favBody() };
        eventsWs.send(JSON.stringify({ type: 'library_changed', rev: 3 }));
        await page.locator('#favother .list-row').filter({ hasText: 'Liner notes' }).locator('[data-dmore]').waitFor({ timeout: 6000 });
        await page.locator('#favother .list-row').filter({ hasText: 'Liner notes' }).locator('[data-dmore]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        await page.evaluate(() => { window.__oldDmore = document.querySelector('#favother [data-dmore="2"]'); });
        otherUris = [CONCERT, fx.LINK, TIDAL_TRACK];
        state.fixtures['/favourites'] = { body: favBody() };
        eventsWs.send(JSON.stringify({ type: 'library_changed', rev: 4 }));
        const dRedrawn = await page.waitForFunction(() => !window.__oldDmore.isConnected && !!document.querySelector('#favother [data-ditem="1"] [data-dmore]') && /Liner notes/.test(document.querySelector('#favother [data-ditem="1"]')?.textContent || ''), null, { timeout: 10000 }).then(() => true, () => false);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !!document.querySelector('.popover.menu')?.hidden);
        const focusRestored = await page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a.matches('#favother [data-ditem="1"] [data-dmore]') && /Liner notes/.test(a.getAttribute('aria-label') || ''));
        });
        check(dRedrawn && focusRestored, `${T} open #favother [data-dmore] menu tracks its moved row across redraw and returns focus on Escape (${JSON.stringify({ dRedrawn, focusRestored })})`);
        check(state.errors.length === 0, `${T} no page errors (${state.errors.join('; ')})`);
      } finally {
        if (releaseDescribe) releaseDescribe();
        await context.close();
      }
    }

    // 10. A menu's choice still at work: Back leaves the page and nothing opens over the page before; a jump over
    // two pages goes no further; the menu's history entry stays until the choice made last is done
    {
      const T = '360 a choice at work:';
      let otherUris = [TIDAL_TRACK, CONCERT, fx.LINK];
      const favBody = () => ({ uris: otherUris, albums: [], artists: [], tracks: [fx.track], other: otherUris, homeserver: { connected: true, lost: false, pending: 0, stale: false } });
      const { page, context, state } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures: { '/playlists': { body: [] }, '/favourites': { body: favBody() }, '/discover/describe': { body: otherUris.map((u) => DESCR[u]) } } });
      const held = {}; const hold = (k) => { held[k] = {}; held[k].p = new Promise((res) => { held[k].go = res; }); };
      await page.route('**/v1/playlists', async (route) => { if (held.lists) await held.lists.p; return route.fallback(); });
      await page.route('**/v1/favourites?*', async (route, req) => {
        const uri = new URL(req.url()).searchParams.get('uri');
        if (req.method() !== 'DELETE') return route.fallback();
        if (held[uri]) await held[uri].p;
        otherUris = otherUris.filter((x) => x !== uri);
        state.fixtures['/favourites'] = { body: favBody() }; state.fixtures['/discover/describe'] = { body: otherUris.map((x) => DESCR[x]) };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      });
      const inApp = async (k) => { await page.waitForSelector(`#main .libnav [data-libnav="${k}"]`, { state: 'attached' }); await page.evaluate((x) => document.querySelector(`#main .libnav [data-libnav="${x}"]`).click(), k); await page.waitForFunction((x) => location.pathname === `/${x}`, k); };
      const pick = async (row, label) => { await page.locator('#favother .list-row').filter({ hasText: row }).locator('[data-dmore]').click(); await page.locator('.popover.menu .pop-item').filter({ hasText: label }).click(); };
      const now = () => page.evaluate(() => ({ path: location.pathname, open: document.querySelectorAll('dialog[open], .popover.menu:not([hidden])').length, transient: !!(history.state && history.state.transient), same: !!window.__samePage }));
      try {
        await fx.go(page, '/tracks');
        await page.evaluate(() => { window.__samePage = true; });
        await inApp('albums'); await inApp('favourites');
        await page.waitForSelector('#favother [data-dmore="2"]');
        hold('lists');
        await pick('Liner notes', 'Add to collection');
        await page.goBack();
        await page.waitForFunction(() => location.pathname === '/albums', null, { timeout: 5000 });
        await fx.landed(page, /\/v1\/playlists$/, held.lists.go); delete held.lists;
        const left = await now();
        check(left.path === '/albums' && left.open === 0 && left.same, `${T} Back while Add to collection… reads leaves Bookmarks, nothing opens over Albums (${JSON.stringify(left)})`);

        await inApp('favourites');
        await page.waitForSelector('#favother [data-dmore="2"]');
        hold(TIDAL_TRACK); hold(CONCERT);
        await pick('Midnight Drift', 'Remove from Bookmarks');
        await pick('Live in Berlin', 'Remove from Bookmarks');
        await fx.landed(page, /\/v1\/favourites$/, held[TIDAL_TRACK].go);
        await page.waitForFunction(() => !/Midnight Drift/.test(document.querySelector('#favother').textContent));
        const one = await now();
        check(one.transient, `${T} the choice made first is done, the entry stays for the one still at work (${JSON.stringify(one)})`);
        // (a jump: the browser's list of pages; two back from the menu's entry is Albums)
        await page.evaluate(() => history.go(-2));
        await page.waitForFunction(() => location.pathname !== '/favourites', null, { timeout: 5000 });
        await page.waitForTimeout(400);
        const jump = await now();
        check(jump.path === '/albums', `${T} a jump two pages back goes no further (${JSON.stringify(jump)})`);
        await fx.landed(page, /\/v1\/favourites$/, held[CONCERT].go);
        await page.waitForFunction(() => location.pathname === '/albums');

        // Reverse order: dismissing a second menu via Escape or finishing a second choice first keeps the transient entry for the earlier choice
        await inApp('favourites');
        await page.waitForSelector('#favother [data-dmore]');
        hold('lists');
        await pick('Liner notes', 'Add to collection');
        await page.locator('#favother .list-row').filter({ hasText: 'Liner notes' }).locator('[data-dmore]').click();
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !!document.querySelector('.popover.menu')?.hidden);
        await page.waitForTimeout(100);
        const midEsc = await now();
        check(midEsc.transient, `${T} dismissing a second menu via Escape keeps the entry for the earlier choice (${JSON.stringify(midEsc)})`);
        await pick('Liner notes', 'Remove from Bookmarks');
        await page.waitForFunction(() => !/Liner notes/.test((document.querySelector('#favother') || {}).textContent || ''));
        await page.waitForTimeout(150);
        const mid = await now();
        check(mid.transient, `${T} the choice picked last ends first, the entry stays for the earlier choice (${JSON.stringify(mid)})`);
        await fx.landed(page, /\/v1\/playlists$/, held.lists.go); delete held.lists;
        await page.waitForSelector('dialog[open] #ppq');
        await page.goBack();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        const afterDlg = await now();
        check(afterDlg.path === '/favourites' && !afterDlg.transient && afterDlg.open === 0, `${T} closing the earlier choice's dialog via Back keeps the page on Bookmarks (${JSON.stringify(afterDlg)})`);
        check(state.errors.length === 0, `${T} no page errors (${state.errors.join('; ')})`);
      } finally {
        for (const k of Object.values(held)) k.go();
        await context.close();
      }
    }

    // 10. Listener without `collections` capability hides Add to collection… and Bookmarks on Discover/other rows
    {
      const T = '1280 listener without collections:';
      const { page, context, state } = await fx.create(browser, 1280, {
        role: 'listener',
        tracks: [fx.track],
        fixtures: {
          '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null, can: ['session', 'library', 'zone_list', 'zone_use', 'own'] } },
          '/search': { body: { q: 'Orbital', hits: [], items: [{ uri: TIDAL_TRACK, page: TIDAL_TRACK, title: 'Halcyon', artist: 'Orbital', site: 'tidal.com', playable: TIDAL_TRACK, also_on: [], kind: 'track' }] } },
          '/favourites': { body: { uris: [TIDAL_TRACK], albums: [], artists: [], tracks: [], other: [TIDAL_TRACK], homeserver: { connected: true, lost: false, pending: 0, stale: false } } },
          '/discover/describe': { body: [DESCR[TIDAL_TRACK]] },
        },
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore="0"]');
        await page.locator('#favother [data-dmore="0"]').click();
        await page.waitForSelector('.popover.menu:not([hidden])');
        const labels = await page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts();
        check(!labels.some((l) => /Add to collection|Bookmarks/i.test(l)), `${T} #favother ⋯ hides Add to collection… and Bookmarks (${JSON.stringify(labels)})`);
        await page.keyboard.press('Escape');
        check(state.errors.length === 0, `${T} no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 11. Tablet/desktop width in phone mode (`mode: 'phone'`): Tag page raw-scheme song heart sends canonical URI + site='TIDAL'
    {
      const T = '1280 phoneMode raw-scheme heart:';
      const MIXED_SCHEME = 'tidal:track:9922';
      const CANON_SCHEME_WEB = 'https://tidal.com/track/9922';
      let putFavBody = null;
      const { page, context, state } = await fx.create(browser, 1280, {
        fixtures: {
          '/info': { body: { name: 'This phone', mode: 'phone', capabilities: ['songs', 'tags', 'bookmarks', 'collections', 'pubky'], library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'owner_music', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o' } },
          '/home/tag': { body: { section: 'tag', items: [{ kind: 'track', title: 'Scheme Song', artist: 'Orbital', uri: MIXED_SCHEME, page: MIXED_SCHEME, playable: MIXED_SCHEME }], tags: [] } },
        },
      });
      await page.route('**/v1/favourites*', async (route, req) => {
        if (req.method() === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uris: [], tracks: [], albums: [], artists: [], other: [] }) });
        }
        if (req.method() === 'PUT') {
          putFavBody = JSON.parse(req.postData() || '{}');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: putFavBody.uri }) });
        }
        return route.fallback();
      });
      try {
        await fx.go(page, '/tag/dub');
        await page.waitForSelector('#tagbody [data-sfav="0"]');
        await page.locator('#tagbody [data-sfav="0"]').click();
        await page.waitForFunction(() => (document.getElementById('toast') || {}).textContent.includes('Added to Bookmarks'));
        check(!!putFavBody && putFavBody.uri === CANON_SCHEME_WEB && putFavBody.site === 'TIDAL', `${T} sends canonical URI and site='TIDAL' (${JSON.stringify(putFavBody)})`);
        check(state.errors.length === 0, `${T} no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
