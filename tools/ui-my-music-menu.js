// Library › My music song ⋯ menu ([data-mmore]): Play next, Add to queue, Add to collection…,
// Tag…, Download, Go to song page, Go to album, Edit song info…, Delete from my homeserver;
// keyboard focus restoration, capability gating, and 1280/768/360 px layouts.
//   node tools/ui-my-music-menu.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'my-music-menu-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
};

const PK1 = 'pk' + 'a'.repeat(50);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 360]) {
      const mobile = width < 600;
      const track1 = { ...fx.track, canonical: { kind: 'recording', mbid: fx.track.mbid } };
      const track2NoAlbum = { ...fx.track2, album: null };
      const addedToCols = [];
      const putTags = [];
      let trackGets = 0;
      let tagsList = [];

      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        role: 'owner',
        tracks: [track1, track2NoAlbum],
        collections: [{ ...fx.summary, items: 2 }],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'external', user: PK1, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } } },
          '/me/music': { body: { files: [
            { path: '/priv/pubky.music/files/01.flac', name: '01.flac', size: 30e6, song: { id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000, edited: false } },
            { path: '/priv/pubky.music/files/02.flac', name: '02.flac', size: 28e6, song: { id: 2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', duration_ms: 240000, edited: true } },
          ], count: 2, bytes: 58e6 } },
        },
      });

      await page.route('**/v1/library/tracks/*', async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/library/tracks/1' && r.request().method() === 'GET') {
          trackGets++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(track1) });
        }
        if (u.pathname === '/v1/library/tracks/2' && r.request().method() === 'GET') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(track2NoAlbum) });
        }
        return r.fallback();
      });
      await page.route('**/v1/playlists/*/items', async (r) => {
        if (r.request().method() === 'POST') {
          addedToCols.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.summary, items: 3 }) });
        }
        return r.fallback();
      });
      await page.route('**/v1/tags*', async (r) => {
        const u = new URL(r.request().url());
        const m = r.request().method();
        if (u.pathname === '/v1/tags' && m === 'GET' && u.searchParams.has('track_id')) {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: tagsList, indexed: true }) });
        }
        if (u.pathname === '/v1/tags' && m === 'PUT') {
          const body = r.request().postDataJSON();
          putTags.push(body);
          tagsList = [{ label: body.label, mine: true, count: 1 }];
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: body.label }) });
        }
        if (u.pathname === '/v1/tags/suggestions') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mine: [], following: [], network: [], suggested: [], genres: [], ranked: [] }) });
        }
        return r.fallback();
      });
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');

        // 1. Menu items & order on row 0 (with album_id) and row 1 (without album_id)
        await page.click('#mmlist [data-mmore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        const items0 = await page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
        const expected0 = ['Play next', 'Add to queue', 'Add to collection…', 'Tag…', 'Download', 'Add to Bookmarks', 'Go to song page', 'Go to album', 'Edit song info…', 'Delete from my homeserver'];
        check(JSON.stringify(items0) === JSON.stringify(expected0), `${width}: My music row 0 menu items match expected order (${items0.join(' | ')})`);
        await page.screenshot({ path: path.join(SHOTS, `after-mymusic-menu-${width}.png`), fullPage: true });
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => document.querySelector('.popover.menu').hidden));

        await page.click('#mmlist [data-mmore="1"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        const items1 = await page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
        check(!items1.includes('Go to album') && items1.includes('Add to collection…') && items1.includes('Tag…') && items1.includes('Add to Bookmarks') && items1.includes('Go to song page'), `${width}: row without album_id omits Go to album while keeping collection/tag/bookmark/song-page items (${items1.join(' | ')})`);
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => document.querySelector('.popover.menu').hidden));

        // 2. Play next & Add to queue (browser zone, caches track after first fetch)
        await page.click('#mmlist [data-mmore="0"]');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Play next' }).click();
        check(await until(() => page.evaluate(() => /Playing next/.test(document.querySelector('#toast')?.textContent || ''))), `${width}: Play next queues on browser and says Playing next`);
        await page.click('#mmlist [data-mmore="0"]');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
        check(await until(() => page.evaluate(() => /Added to queue/.test(document.querySelector('#toast')?.textContent || ''))), `${width}: Add to queue on cached track 1 reuses track cache`);
        check(trackGets === 1, `${width}: track 1 fetched once across menu/queue actions (${trackGets})`);

        await page.click('#mmlist [data-mmore="1"]');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
        check(await until(() => page.evaluate(() => /Road Home|Added to queue/.test(document.querySelector('#toast')?.textContent || ''))), `${width}: Add to queue appends track 2 and says Added to queue`);
        await fx.go(page, '/queue');
        await page.waitForSelector('.list.queue [data-qrow]');
        const qNames = await page.$$eval('.list.queue [data-qrow] .name', (els) => els.map((e) => e.textContent.trim()));
        check(qNames.some((n) => /Journey Through Time/.test(n)) && qNames.some((n) => /Road Home/.test(n)), `${width}: Queue shows both songs queued from My music (${JSON.stringify(qNames)})`);
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');

        // 2b. Add to Bookmarks -> Remove from Bookmarks round-trip (via canonical URI match)
        await page.locator('#mmlist [data-mmore="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to Bookmarks' }).focus();
        await page.keyboard.press('Enter');
        check(await until(() => page.evaluate(() => /Added to Bookmarks/.test(document.querySelector('#toast')?.textContent || ''))), `${width}: Add to Bookmarks sends PUT /favourites`);
        check(await until(() => page.evaluate(() => document.activeElement?.matches('#mmlist [data-mmore="0"]'))), `${width}: Add to Bookmarks restores keyboard focus to [data-mmore="0"]`);
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        const itemsAfterFav = await page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
        check(itemsAfterFav.includes('Remove from Bookmarks') && !itemsAfterFav.includes('Add to Bookmarks'), `${width}: bookmarked song shows Remove from Bookmarks (${itemsAfterFav.join(' | ')})`);
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).focus();
        await page.keyboard.press('Enter');
        check(await until(() => page.evaluate(() => /Removed from Bookmarks/.test(document.querySelector('#toast')?.textContent || ''))), `${width}: Remove from Bookmarks sends DELETE /favourites`);

        // 3. Add to collection… (keyboard Escape focus restore + adding to c1)
        await page.locator('#mmlist [data-mmore="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] #pplist');
        await page.keyboard.press('Escape');
        check(await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && document.activeElement?.matches('#mmlist [data-mmore="0"]'))), `${width}: Add to collection… Escape restores focus to [data-mmore="0"]`);

        await page.locator('#mmlist [data-mmore="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] [data-ppi="0"]');
        await page.locator('dialog[open] [data-ppi="0"]').focus();
        await page.keyboard.press('Enter');
        check(await until(() => addedToCols.length === 1 && page.evaluate(() => !document.querySelector('dialog[open]'))), `${width}: Add to collection… adds song to c1`);
        check(addedToCols[0]?.path === '/v1/playlists/c1/items' && JSON.stringify(addedToCols[0]?.body?.track_ids) === '[1]', `${width}: POST /v1/playlists/c1/items sent track_ids [1] (${JSON.stringify(addedToCols[0])})`);
        check(await until(() => page.evaluate(() => document.activeElement?.matches('#mmlist [data-mmore="0"]'))), `${width}: Add to collection… keyboard submit restores focus to [data-mmore="0"]`);

        // 4. Tag… (keyboard focus restore + PUT /v1/tags)
        await page.locator('#mmlist [data-mmore="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Tag…' }).click();
        await page.waitForSelector('dialog[open] #tdinput');
        await page.fill('dialog[open] #tdinput', 'ambient');
        await page.click('dialog[open] #tdadd');
        check(await until(() => putTags.length === 1), `${width}: Tag… sends PUT /v1/tags`);
        check(putTags[0]?.track_id === 1 && putTags[0]?.label === 'ambient', `${width}: PUT /v1/tags sent track_id 1 and label ambient (${JSON.stringify(putTags[0])})`);
        await page.keyboard.press('Escape');
        check(await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && document.activeElement?.matches('#mmlist [data-mmore="0"]'))), `${width}: Tag… Escape restores focus to [data-mmore="0"]`);

        // 5. Go to song page
        await page.click('#mmlist [data-mmore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Go to song page' }).click();
        check(await until(() => page.evaluate(() => location.pathname === '/song/lib-1' && /Journey Through Time/.test(document.querySelector('#main h1')?.textContent || ''))), `${width}: Go to song page opens /song/lib-1`);

        // 6. Overflow and page errors
        const ov = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(ov <= 0, `${width}: no horizontal overflow (${ov})`);
        check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
      } finally {
        await context.close();
      }
    }

    // 7. Node zone queueing from My music (at 1280 and 360)
    for (const width of [1280, 360]) {
      const queuedZones = [];
      const z1 = { id: 'z1', name: 'Living Room', output: 'upnp:l', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const { context, page, state } = await fx.create(browser, width, {
        mobile: width < 600,
        role: 'owner',
        zone: 'z1',
        tracks: [fx.track],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'external', user: PK1, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } } },
          '/zones': { body: [z1] },
          '/zones/z1': { body: z1 },
          '/outputs': { body: [{ id: 'upnp:l', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
          '/me/music': { body: { files: [
            { path: '/priv/pubky.music/files/01.flac', name: '01.flac', size: 30e6, song: { id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000, edited: false } },
          ], count: 1, bytes: 30e6 } },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1] }));
      });
      await page.route('**/v1/zones/*/queue', async (r) => {
        if (r.request().method() === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        if (r.request().method() === 'POST') {
          queuedZones.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        return r.fallback();
      });
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');
        await page.click('#mmlist [data-mmore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Play next' }).click();
        check(await until(() => queuedZones.length === 1), `${width}: node zone Play next posts to /zones/z1/queue`);
        check(queuedZones[0]?.path === '/v1/zones/z1/queue' && JSON.stringify(queuedZones[0]?.body) === JSON.stringify({ track_ids: [1], replace: false, play: false, at: 'next' }), `${width}: node zone queue payload correct (${JSON.stringify(queuedZones[0])})`);
        check(!state.errors.length, `${width} node zone: no page errors (${state.errors.join(' | ')})`);
      } finally {
        await context.close();
      }
    }

    // 8. Missing zone on phone: pressing Play next when selected zone is unavailable opens #zonepop cleanly (no DOMException)
    {
      const z1 = { id: 'z1', name: 'Living Room', output: 'upnp:l', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const { context, page, state } = await fx.create(browser, 360, {
        mobile: true,
        role: 'owner',
        zone: 'missing-zone',
        tracks: [fx.track],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'external', user: PK1, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } } },
          '/zones': { body: [z1] },
          '/me/music': { body: { files: [
            { path: '/priv/pubky.music/files/01.flac', name: '01.flac', size: 30e6, song: { id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000, edited: false } },
          ], count: 1, bytes: 30e6 } },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1] }));
      });
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');
        await page.click('#mmlist [data-mmore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Play next' }).click();
        check(await until(() => page.evaluate(() => { const z = document.querySelector('#zonepop'); return !!z && !z.hidden; })), '360 missing zone: Play next opens zone picker cleanly');
        await page.keyboard.press('Escape');
        check(await until(() => page.evaluate(() => { const z = document.querySelector('#zonepop'); return !!z && z.hidden; })), '360 missing zone: Escape closes zone picker cleanly');
        check(!state.errors.length, `360 missing zone: no page errors (${state.errors.join(' | ')})`);
      } finally {
        await context.close();
      }
    }

    // 9. Redraw while opening ⋯: if #mmlist redraws while GET /library/tracks/1 waits, replacement [data-mmore="0"] stays busy and opens menu
    {
      const trackHold = fx.held();
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [fx.track],
        delay: (v, m) => (v === '/library/tracks/1' && m === 'GET' ? trackHold.wait : 0),
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'external', user: PK1, quota_mb: 'unlimited' }, saving: { state: 'saving', pending: 1 } } },
          '/me/music': { body: { files: [
            { path: '/priv/pubky.music/files/01.flac', name: '01.flac', size: 30e6, song: { id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000, edited: false } },
          ], count: 1, bytes: 30e6 } },
        },
      });
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');
        await page.click('#mmlist [data-mmore="0"]');
        check(await until(() => page.evaluate(() => document.querySelector('#mmlist [data-mmore="0"]')?.getAttribute('aria-busy') === 'true')), '1280 redraw while opening ⋯: original button marks aria-busy');
        await page.evaluate(() => { const el = document.querySelector('#mmlist [data-mmore="0"]'); if (el) el.dataset.beforeRedraw = '1'; });
        check(await until(() => page.evaluate(() => { const el = document.querySelector('#mmlist [data-mmore="0"]'); return !!el && !el.dataset.beforeRedraw && el.getAttribute('aria-busy') === 'true'; }), 12000), '1280 redraw while opening ⋯: replacement button stays aria-busy across 3s saving poll redraw');
        trackHold.go();
        await page.waitForSelector('.popover.menu:not([hidden])');
        check(await page.locator('.popover.menu:not([hidden]) .pop-item').count() >= 9, '1280 redraw while opening ⋯: menu opens on replacement row once track load settles');
        check(!state.errors.length, `1280 redraw while opening ⋯: no page errors (${state.errors.join(' | ')})`);
      } finally {
        trackHold.go();
        await context.close();
      }
    }

    // 10. Capability gating: when tags, collections, and bookmarks capabilities are absent, those items stay hidden
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [fx.track],
        fixtures: {
          '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['library', 'zones'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } },
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'external', user: PK1, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } } },
          '/me/music': { body: { files: [
            { path: '/priv/pubky.music/files/01.flac', name: '01.flac', size: 30e6, song: { id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000, edited: false } },
          ], count: 1, bytes: 30e6 } },
        },
      });
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');
        await page.click('#mmlist [data-mmore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        const items = await page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
        check(!items.includes('Add to collection…') && !items.includes('Tag…') && !items.includes('Add to Bookmarks') && items.includes('Play next') && items.includes('Go to song page'), `1280 capability gate: omits Add to collection…, Tag…, and Add to Bookmarks when unavailable (${items.join(' | ')})`);
        check(!state.errors.length, `1280 capability gate: no page errors (${state.errors.join(' | ')})`);
      } finally {
        await context.close();
      }
    }

    // 11. Merged bookmark removal in My music deletes all aliases (from real f.groups response, no fake entry_uris) and Undo restores them
    {
      const TIDAL_URI = 'https://tidal.com/track/7777';
      const plainTrack = { ...fx.track, canonical: { kind: 'recording', mbid: fx.track.mbid } };
      let favEntries = ['track:1', TIDAL_URI];
      const favDeletes = [];
      const favPuts = [];
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [plainTrack],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'external', user: PK1, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } } },
          '/me/music': { body: { files: [
            { path: '/priv/pubky.music/files/01.flac', name: '01.flac', size: 30e6, song: { id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000, edited: false } },
          ], count: 1, bytes: 30e6 } },
        },
      });
      await page.route(/\/v1\/(?:favourites|bookmarks)(?:\?.*)?$/, async (r) => {
        const u = new URL(r.request().url());
        const m = r.request().method();
        if (m === 'GET') {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              uris: [...favEntries],
              tracks: favEntries.length ? [plainTrack] : [],
              albums: [],
              artists: [],
              posts: [],
              other: [],
              ...(favEntries.length > 1 ? { groups: { 'track:1': [...favEntries] } } : {}),
            }),
          });
        }
        if (m === 'DELETE') {
          const tid = u.searchParams.get('track_id');
          const uri = u.searchParams.get('uri');
          const k = tid != null ? `track:${tid}` : uri;
          favDeletes.push(k);
          favEntries = favEntries.filter((x) => x !== k);
          return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        }
        if (m === 'PUT') {
          const body = r.request().postDataJSON() || {};
          favPuts.push(body);
          const k = body.track_id != null ? `track:${body.track_id}` : body.uri;
          if (k && !favEntries.includes(k)) favEntries.push(k);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: k }) });
        }
        return r.fallback();
      });
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');
        await page.click('#mmlist [data-mmore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        check(await until(() => favDeletes.length === 2), `1280 merged My music bookmark: deletes all aliases (${JSON.stringify(favDeletes)})`);
        check(favDeletes.includes('track:1') && favDeletes.includes(TIDAL_URI), `1280 merged My music bookmark: deleted track:1 and TIDAL alias (${JSON.stringify(favDeletes)})`);
        check(await until(() => page.evaluate(() => !!document.querySelector('#toast.show .toast-act'))), '1280 merged My music bookmark: Undo toast shown');
        if (favDeletes.length === 2) {
          await page.click('#toast .toast-act');
          check(await until(() => favPuts.length === 2), `1280 merged My music bookmark: Undo restores both aliases (${JSON.stringify(favPuts)})`);
        }
        check(!state.errors.length, `1280 merged My music bookmark: no page errors (${state.errors.join(' | ')})`);
      } finally {
        await context.close();
      }
    }

    // 12. Delayed My music queue action keeps the zone selected at press time even if zone changes mid-fetch
    {
      const trackHold = fx.held();
      const queuedTo = [];
      const z1 = { id: 'z1', name: 'Living Room', output: 'upnp:l', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const z2 = { id: 'z2', name: 'Kitchen', output: 'upnp:k', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        zone: 'z1',
        tracks: [fx.track],
        delay: (v, m) => (v === '/library/tracks/1' && m === 'GET' ? trackHold.wait : 0),
        fixtures: {
          // Omit 'bookmarks' from capabilities and can so opening ⋯ skips track prefetch and Play next hits the delayed GET /library/tracks/1.
          '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['library', 'zones'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } },
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'external', user: PK1, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } } },
          '/zones': { body: [z1, z2] },
          '/me/music': { body: { files: [
            { path: '/priv/pubky.music/files/01.flac', name: '01.flac', size: 30e6, song: { id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000, edited: false } },
          ], count: 1, bytes: 30e6 } },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1, z2] }));
      });
      await page.route('**/v1/zones/*/queue', async (r) => {
        const m = r.request().method();
        const zid = new URL(r.request().url()).pathname.split('/')[3];
        if (m === 'POST') {
          queuedTo.push(zid);
          return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      });
      try {
        await fx.go(page, '/library');
        await page.waitForSelector('#mmlist [data-mmore="0"]');
        await page.click('#mmlist [data-mmore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Play next' }).click();
        await page.click('#zonebtn');
        await page.waitForSelector('#zonepop:not([hidden]) [data-zone="z2"]');
        await page.click('#zonepop [data-zone="z2"]');
        trackHold.go();
        check(await until(() => queuedTo.length === 1), `1280 delayed My music queue: queued once (${JSON.stringify(queuedTo)})`);
        check(queuedTo[0] === 'z1', `1280 delayed My music queue: targets z1 selected at press time, not z2 (${JSON.stringify(queuedTo)})`);
        check(!state.errors.length, `1280 delayed My music queue: no page errors (${state.errors.join(' | ')})`);
      } finally {
        trackHold.go();
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} FAIL` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
