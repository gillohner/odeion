// Bookmarks remove carries Undo (no confirmation dialog):
//   * single-item remove (row ⋯, #favother ⋯, #ifav, #npfav) and multi-select Remove (#favsongs)
//     show a toast with Undo and restore the removed entries (preserving order on multi-select and
//     passing saved metadata in phone mode);
//   * works for owner and listener (including 409 homeserver re-approval on Undo);
//   * handles Undo after another change (skips items already back in Bookmarks, and reports items
//     that could not be put back with 404/422);
//   * shows an error alert with Try again when offline/unreachable, then restores on retry;
//   * holds the Undo toast while focused and returns keyboard focus to the restored bookmark on Enter.
//   node tools/ui-bookmarks-undo.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'bookmarks-undo-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, label, ms = 6000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => false);
    if (v) return v;
    await sleep(50);
  }
  throw new Error('Timed out: ' + label);
};

const track1 = { ...fx.track, id: 1, title: 'Song One', mbid: null, canonical_uri: null };
const track2 = { ...fx.track, id: 2, title: 'Song Two', mbid: null, canonical_uri: null };
const track3 = { ...fx.track, id: 3, title: 'Song Three', mbid: null, canonical_uri: null };
const ALBUM = { ...fx.track.album, id: 7, title: 'Journey', album_artist: 'Sefa', year: 2024 };
const TIDAL_URI = 'https://tidal.com/track/42';
const EXT_URI = 'https://example.com/liner-notes';

const toastInfo = (page) => page.evaluate(() => {
  const t = document.getElementById('toast');
  const b = t && t.querySelector('.toast-act');
  const words = t ? [...t.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim() : '';
  return {
    shown: !!(t && t.classList.contains('show')),
    words,
    role: t ? t.getAttribute('role') : null,
    cls: t ? t.className : '',
    btn: b ? b.textContent.trim() : null,
  };
});

async function setupBookmarks(browser, width, opts = {}) {
  const tracks = (opts.tracks || [track1, track2, track3]).map((t) => ({ ...t }));
  let seq = 100;
  // Ordered newest first (descending createdAt), matching bookmarks.rs ORDER BY created_at DESC.
  let entries = (opts.initial || [
    { key: 'track:1', track: track1, at: 30 },
    { key: 'track:2', track: track2, at: 20 },
    { key: 'track:3', track: track3, at: 10 },
  ]).map((e) => ({ ...e }));

  const stateRef = {
    offline: false,
    needsConnect: false,
    failGetStatus: null,
    failPutStatus: null,
    failNextGet: null,
    holdNextGet: null,
    holdGets: [],
    abortedGets: 0,
    missingTrackIds: new Set(opts.missingTrackIds || []),
    puts: [],
    deletes: [],
    gets: 0,
    setEntries: (next) => { entries = next.map((e) => ({ ...e })); },
    addEntry: (key, trackObj) => {
      if (!entries.some((e) => e.key === key)) entries.unshift({ key, track: trackObj, at: ++seq });
    },
    getKeys: () => entries.map((e) => e.key),
  };

  const buildPayload = () => {
    const sorted = [...entries].sort((a, b) => b.at - a.at);
    const uris = [];
    const outTracks = [];
    const outAlbums = [];
    const other = [];
    const groups = {};
    for (const e of sorted) {
      uris.push(e.key);
      if (e.track) {
        if (!outTracks.some((x) => x.id === e.track.id)) outTracks.push(e.track);
        if (e.group && e.group.length > 1) {
          for (const g of e.group) if (!uris.includes(g)) uris.push(g);
          groups[`track:${e.track.id}`] = [...e.group];
        }
      } else if (e.album) {
        outAlbums.push(e.album);
      } else if (e.other) {
        other.push(e.key);
        if (e.group && e.group.length > 1) {
          for (const g of e.group) if (!uris.includes(g)) uris.push(g);
          groups[e.key] = [...e.group];
        }
      }
    }
    return {
      uris,
      tracks: outTracks,
      albums: outAlbums,
      artists: [],
      posts: [],
      other,
      ...(Object.keys(groups).length ? { groups } : {}),
    };
  };

  const run = await fx.create(browser, width, {
    mobile: width < 600,
    role: opts.role || 'owner',
    tracks,
    fixtures: {
      '/me': { body: { role: opts.role || 'owner', key: opts.role === 'listener' ? 'pk_listener' : null, zones: opts.zones ?? null, can: opts.role === 'listener' ? ['artwork', 'session', 'library', 'zone_list', 'zone_use', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in', 'tags', 'bookmarks', 'collections', 'listens'] : ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
      '/library/albums': { body: [ALBUM] },
      '/library/albums/7': { body: { ...ALBUM, tracks, artists: fx.artists } },
      '/sources': { body: [{ id: 'soundcloud', name: 'SoundCloud', enabled: true, status: 'signed in' }] },
      '/sources/soundcloud/likes': { body: { tracks: [], playlists: [{ id: 'al1', title: 'Midnight Album', creator: 'Sefa' }] } },
      '/sources/soundcloud/playlists': { body: [] },
      '/sources/soundcloud/items/al1': { body: { id: 'al1', kind: 'album', url: TIDAL_URI, title: 'Midnight Album', creator: 'Sefa', tracks: [{ title: 'Midnight Drift', artist: 'Sefa', duration_ms: 180000, uri: TIDAL_URI }] } },
      '/discover/describe': {
        body: [
          { uri: TIDAL_URI, status: 'found', kind: 'track', title: 'Midnight Drift', artist: 'Sefa', site: 'tidal' },
          { uri: EXT_URI, status: 'found', kind: 'link', title: 'Liner Notes', site: 'example.com' },
        ],
      },
      '/pubky/connect': { body: { url: 'pubkyring://ok', state: 'ok' } },
      ...(opts.fixtures || {}),
    },
  });

  await run.context.route(/\/v1\/(?:favourites|bookmarks)(?:\?.*)?$/, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    const m = req.method();
    if (stateRef.offline) return r.abort('failed');
    if (stateRef.needsConnect && m !== 'GET') {
      return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver needed', needs_connect: true, lost: true }) });
    }
    if (m === 'GET') {
      stateRef.gets++;
      if (stateRef.holdNextGet) {
        const h = stateRef.holdNextGet;
        stateRef.holdNextGet = null;
        await h;
      } else if (stateRef.holdGets.length) {
        await stateRef.holdGets.shift();
      }
      const st = stateRef.failGetStatus || (stateRef.failNextGet && (() => { const x = stateRef.failNextGet; stateRef.failNextGet = null; return x; })());
      if (st) return r.fulfill({ status: st, contentType: 'application/json', body: JSON.stringify({ error: `HTTP ${st}` }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(buildPayload()) });
    }
    if (m === 'DELETE') {
      const tid = u.searchParams.get('track_id');
      const aid = u.searchParams.get('album_id');
      const uri = u.searchParams.get('uri');
      const k = tid != null ? `track:${tid}` : aid != null ? `album:${aid}` : uri;
      stateRef.deletes.push(k);
      entries = entries.filter((e) => e.key !== k && (!e.group || !e.group.includes(k)));
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(opts.role === 'listener' ? { pending: true } : {}) });
    }
    if (m === 'PUT') {
      if (stateRef.failPutStatus) {
        return r.fulfill({ status: stateRef.failPutStatus, contentType: 'application/json', body: JSON.stringify({ error: `HTTP ${stateRef.failPutStatus}` }) });
      }
      const body = JSON.parse(req.postData() || '{}');
      stateRef.puts.push(body);
      if (body.track_id != null && stateRef.missingTrackIds.has(Number(body.track_id))) {
        return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `track ${body.track_id} not in library` }) });
      }
      const k = body.track_id != null ? `track:${body.track_id}` : body.album_id != null ? `album:${body.album_id}` : body.uri;
      const tr = body.track_id != null ? tracks.find((x) => x.id === Number(body.track_id)) : null;
      const al = body.album_id != null ? ALBUM : null;
      const isOther = !tr && !al;
      entries = entries.filter((e) => e.key !== k);
      entries.unshift({ key: k, track: tr || null, album: al || null, other: isOther, at: ++seq });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: k, ...(opts.role === 'listener' ? { pending: true } : {}) }) });
    }
    return r.fallback();
  });

  if (opts.role === 'listener') {
    await run.context.route(/\/v1\/me\/homeserver\/connect(?:\/poll)?(?:\?.*)?$/, async (r) => {
      const u = new URL(r.request().url());
      if (u.pathname.endsWith('/poll')) {
        stateRef.needsConnect = false;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'ok' }) });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'hs1', url: 'pubkyring://ok' }) });
    });
  }

  run.page.on('requestfailed', (req) => {
    if (/\/v1\/(?:favourites|bookmarks)(?:\?.*)?$/.test(req.url()) && req.method() === 'GET') stateRef.abortedGets++;
  });

  return { ...run, ref: stateRef };
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  const check = async (name, fn) => {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.error(`FAIL ${name}: ${e.stack || e.message}`);
    }
  };

  try {
    // 1. Desktop (1280): single song ⋯ Remove + Undo, and item hero #ifav Remove + Undo
    await check('1280: single song Remove from Bookmarks + Undo restores song without confirmation', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track');
        assert.equal(await page.locator('#favsongs .track').count(), 3);
        await page.click('#favsongs .track[data-tid="2"] [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => (await page.locator('#favsongs .track').count()) === 2, 'song 2 removed');
        const ti = await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'Undo toast shown');
        assert.equal(ti.words, 'Removed from Bookmarks');
        assert.equal(await page.locator('dialog[open]').count(), 0, 'no confirmation dialog');

        await page.click('#toast .toast-act');
        await until(async () => (await page.locator('#favsongs .track').count()) === 3, 'song 2 restored');
        assert.equal(ref.puts.length, 1);
        assert.deepEqual(ref.puts[0], { track_id: 2 });
        const ti2 = await until(async () => { const x = await toastInfo(page); return x.shown && /Put back in Bookmarks/.test(x.words) ? x : false; }, 'restored toast');
        assert.equal(ti2.words, 'Put back in Bookmarks');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('1280: album hero #ifav unbookmark + Undo restores album bookmark and #ifav state', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280, {
        initial: [{ key: 'album:7', album: ALBUM, at: 30 }],
      });
      try {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#ifav.on');
        await page.click('#ifav');
        await until(async () => !(await page.locator('#ifav').evaluate((el) => el.classList.contains('on'))), '#ifav unbookmarked');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast on album');
        await page.click('#toast .toast-act');
        await until(async () => page.locator('#ifav').evaluate((el) => el.classList.contains('on')), '#ifav restored');
        assert.deepEqual(ref.puts[0], { album_id: 7 });
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    // 2. Multi-select Remove + order after Undo (1280 and 360 phone)
    for (const width of [1280, 360]) {
      await check(`${width}: multi-select Remove from Bookmarks + Undo preserves song order`, async () => {
        const { page, context, state, ref } = await setupBookmarks(browser, width);
        try {
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favsongs .track');
          const beforeTitles = await page.locator('#favsongs .track [data-act="song"]').allInnerTexts();
          assert.deepEqual(beforeTitles, ['Song One', 'Song Two', 'Song Three']);

          await page.click('#favsongs [data-selstart]');
          await page.waitForSelector('.selbar');
          await page.locator('#favsongs .track[data-tid="1"] .dur').click();
          await page.locator('#favsongs .track[data-tid="2"] .dur').click();
          await page.click('.selbar [data-sel="remove"]');

          await until(async () => (await page.locator('#favsongs .track').count()) === 1, 'two songs removed');
          const ti = await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'batch Undo toast');
          assert.equal(ti.words, 'Removed 2 songs from Bookmarks');
          await page.screenshot({ path: path.join(SHOTS, `after-bookmarks-removed-${width}.png`), fullPage: true });

          await page.click('#toast .toast-act');
          await until(async () => (await page.locator('#favsongs .track').count()) === 3, 'all 3 songs back');
          const afterTitles = await page.locator('#favsongs .track [data-act="song"]').allInnerTexts();
          assert.deepEqual(afterTitles, ['Song One', 'Song Two', 'Song Three'], 'original order preserved after Undo');
          assert.deepEqual(ref.puts.map((p) => p.track_id), [2, 1], 'restores Song Two before Song One so Song One stays newest');
          await page.screenshot({ path: path.join(SHOTS, `after-bookmarks-restored-${width}.png`), fullPage: true });
          assert.deepEqual(state.errors, []);
        } finally { await context.close(); }
      });
    }

    // 3. Phone mode (360) #favother external item Remove + Undo sends saved metadata, and listener works (including 409 re-approval)
    await check('360: phone mode #favother Remove + Undo keeps metadata and works for listener', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 360, {
        role: 'listener',
        initial: [{ key: TIDAL_URI, other: true, at: 30 }],
        fixtures: {
          '/info': { body: { name: 'Phone', mode: 'phone', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/discover/describe': {
            body: [{ uri: TIDAL_URI, status: 'found', kind: 'track', title: 'Midnight Drift', artist: 'Sefa', site: 'tidal' }],
          },
        },
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore]');
        await page.click('#favother [data-dmore="0"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => !(await page.locator('#favothersec').count()), '#favother removed');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast shown');

        // Homeserver approval revoked meanwhile -> Undo asks to approve again, then restores
        ref.needsConnect = true;
        await page.click('#toast .toast-act');
        await page.locator('dialog[open] .qrbox').waitFor({ state: 'visible' });
        await until(async () => (await page.locator('#favother [data-ditem]').count()) === 1, '#favother restored', 8000);
        assert.equal(ref.puts.length, 1);
        assert.equal(ref.puts[0].uri, TIDAL_URI);
        assert.equal(ref.puts[0].title, 'Midnight Drift', 'phoneMode PUT includes saved title metadata');
        assert.equal(ref.puts[0].artist, 'Sefa');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    // 4. Undo after another change:
    // (a) item was already re-bookmarked meanwhile
    await check('1280: Undo after item already re-bookmarked skips redundant PUT and says Already back', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track');
        await page.click('#favsongs .track[data-tid="2"] [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => (await page.locator('#favsongs .track').count()) === 2, 'song 2 removed');

        // Another device/tab adds Song Two back meanwhile
        ref.addEntry('track:2', track2);
        await page.click('#toast .toast-act');
        const ti = await until(async () => { const x = await toastInfo(page); return x.shown && /Already back in Bookmarks/.test(x.words) ? x : false; }, 'already back toast');
        assert.equal(ti.words, 'Already back in Bookmarks');
        assert.equal(ref.puts.length, 0, 'no redundant PUT when already back');
        await until(async () => (await page.locator('#favsongs .track').count()) === 3, 'page refreshed to show Song Two');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    // (b) multi-select where one was deleted from library (404) and the other restores
    await check('1280: Undo after one selected song left the library restores the rest and names what could not be put back', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track');
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('#favsongs .track[data-tid="1"] .dur').click();
        await page.locator('#favsongs .track[data-tid="2"] .dur').click();
        await page.click('.selbar [data-sel="remove"]');
        await until(async () => (await page.locator('#favsongs .track').count()) === 1, 'two songs removed');

        // Song Two disappears from library meanwhile
        ref.missingTrackIds.add(2);
        await page.click('#toast .toast-act');
        const ti = await until(async () => { const x = await toastInfo(page); return x.shown && /couldn’t put “Song Two” back/.test(x.words) ? x : false; }, 'partial restore warning');
        assert.match(ti.words, /Put 1 song back in Bookmarks; couldn’t put “Song Two” back/);
        await until(async () => (await page.locator('#favsongs .track').count()) === 2, 'Song One restored while Song Two could not be');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    // 5. Offline on Undo: alert toast with Try again, restores once back online
    await check('1280: Undo while offline shows alert with Try again and restores once online', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track');
        await page.click('#favsongs .track[data-tid="2"] [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => (await page.locator('#favsongs .track').count()) === 2, 'song 2 removed');

        ref.offline = true;
        await page.click('#toast .toast-act');
        const et = await until(async () => { const x = await toastInfo(page); return x.shown && x.role === 'alert' && x.btn === 'Try again' ? x : false; }, 'offline error toast');
        assert.match(et.words, /^Couldn’t put .*back in Bookmarks:/);
        assert.equal(await page.locator('#favsongs .track').count(), 2, 'still removed while offline');

        ref.offline = false;
        await page.click('#toast .toast-act');
        await until(async () => (await page.locator('#favsongs .track').count()) === 3, 'restored after Try again');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    // 6. Keyboard focus on Undo: holds toast while focused, returns focus to restored row on Enter
    for (const width of [1280, 360]) {
      await check(`${width}: keyboard focus holds Undo toast and returns to restored song on Enter`, async () => {
        const { page, context, state } = await setupBookmarks(browser, width);
        try {
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favsongs .track');
          await page.focus('#favsongs .track[data-tid="2"] [data-act="more"]');
          await page.keyboard.press('Enter');
          const item = page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).first();
          await item.waitFor();
          await item.focus();
          await page.keyboard.press('Enter');

          await until(async () => (await page.locator('#favsongs .track').count()) === 2, 'song 2 removed by keyboard');
          await until(async () => page.evaluate(() => document.activeElement?.closest('.track')?.dataset.tid === '3'), 'focus stays on remaining song 3');

          await page.focus('#toast .toast-act');
          await until(async () => page.evaluate(() => document.activeElement?.matches('#toast .toast-act')), 'Undo focused');
          await sleep(width === 1280 ? 8500 : 1500);
          assert.equal((await toastInfo(page)).btn, 'Undo', 'toast stays open while Undo is focused');

          await page.keyboard.press('Enter');
          await until(async () => (await page.locator('#favsongs .track').count()) === 3, 'song 2 restored by Enter');
          await until(async () => page.evaluate(() => {
            const a = document.activeElement;
            return !!(a && a.closest('#favsongs .track[data-tid="2"]') && a.matches('[data-act="more"]'));
          }), 'focus returned to restored song 2 More button');
          assert.deepEqual(state.errors, []);
        } finally { await context.close(); }
      });
    }

    // 7. Source-item #aheart visual update after Undo, phone-mode song-row meta & 44px toast target,
    // and keyboard Undo from album song row returning focus to that song row instead of #ifav
    await check('1280: source-item #aheart reflects restored bookmark after Undo', async () => {
      const { page, context, state } = await setupBookmarks(browser, 1280, {
        initial: [{ key: TIDAL_URI, other: true, at: 30 }],
      });
      try {
        await fx.go(page, '/sources/soundcloud');
        await page.click('[data-sitem="al1"]');
        await page.waitForSelector('#aheart.on');
        await page.click('#aheart');
        await until(async () => !(await page.locator('#aheart').evaluate((el) => el.classList.contains('on'))), '#aheart unbookmarked');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast on source page');
        await page.click('#toast .toast-act');
        await until(async () => page.locator('#aheart').evaluate((el) => el.classList.contains('on') && el.getAttribute('aria-pressed') === 'true'), '#aheart visually restored');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('360 non-coarse phone: toast Undo is >= 44px and song-row ⋯ Undo sends meta', async () => {
      const run = await fx.create(browser, 360, {
        mobile: false,
        role: 'owner',
        tracks: [track1],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'bookmarks', 'collections'] } },
          '/info': { body: { name: 'Phone', mode: 'phone', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/playlists': { body: [{ ...fx.summary, id: 'c1', name: 'Mix', items: 1 }] },
          '/playlists/c1': { body: { summary: { ...fx.summary, id: 'c1', name: 'Mix', items: 1 }, playlist: { ...fx.summary, id: 'c1', name: 'Mix', items: [{ uri: TIDAL_URI }] }, tracks: [null], entries: [{ kind: 'track', uri: TIDAL_URI, title: 'Midnight Drift', artist: 'Sefa' }], local_tracks: [] } },
          '/playlists/c1/play-from': { body: { order: { order: ['tidal'], services: [] }, own_order: false, items: [{ index: 0, uri: TIDAL_URI, title: 'Midnight Drift', artist: 'Sefa', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] }] } },
        },
      });
      const puts = [];
      let faved = true;
      await run.context.route(/\/v1\/(?:favourites|bookmarks)(?:\?.*)?$/, async (r) => {
        const m = r.request().method();
        if (m === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uris: faved ? [TIDAL_URI] : [], tracks: [], albums: [], artists: [], posts: [], other: faved ? [TIDAL_URI] : [] }) });
        if (m === 'DELETE') { faved = false; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pending: true }) }); }
        if (m === 'PUT') { puts.push(JSON.parse(r.request().postData() || '{}')); faved = true; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: TIDAL_URI, pending: true }) }); }
        return r.fallback();
      });
      try {
        await fx.go(run.page, '/playlist/c1');
        await run.page.waitForSelector('#plsongs [data-smore="0"]');
        await run.page.click('#plsongs [data-smore="0"]');
        await run.page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => (await toastInfo(run.page)).btn === 'Undo', 'Undo toast on collection song row');
        const btnH = await run.page.locator('#toast .toast-act').evaluate((el) => el.getBoundingClientRect().height);
        assert.ok(btnH >= 44, `phone Undo button height >= 44 (got ${btnH})`);
        await run.page.click('#toast .toast-act');
        await until(async () => puts.length === 1, 'PUT sent on Undo');
        assert.equal(puts[0].uri, TIDAL_URI);
        assert.equal(puts[0].title, 'Midnight Drift');
        assert.equal(puts[0].artist, 'Sefa');
        assert.deepEqual(run.state.errors, []);
      } finally { await run.context.close(); }
    });

    await check('1280: keyboard Undo from album song row returns focus to that song row instead of #ifav', async () => {
      const { page, context, state } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-tid="1"] [data-sfav].on');
        await page.focus('#isongs [data-tid="1"] [data-sfav]');
        await page.keyboard.press('Enter');
        await until(async () => !(await page.locator('#isongs [data-tid="1"] [data-sfav]').evaluate((el) => el.classList.contains('on'))), 'song 1 unbookmarked');
        await page.focus('#toast .toast-act');
        await page.keyboard.press('Enter');
        await until(async () => page.locator('#isongs [data-tid="1"] [data-sfav]').evaluate((el) => el.classList.contains('on')), 'song 1 restored');
        await until(async () => page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a.closest('#isongs [data-tid="1"]') && a.matches('[data-sfav], [data-smore]'));
        }), 'focus returned to album song row 1');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('1280: keyboard Undo from source-item #srcsongs row returns focus to that row while #aheart Undo keeps #aheart', async () => {
      const PL_URI = 'https://soundcloud.com/sefa/sets/midnight-mix';
      const { page, context, state } = await setupBookmarks(browser, 1280, {
        initial: [
          { key: PL_URI, other: true, at: 30 },
          { key: TIDAL_URI, other: true, at: 20 },
        ],
        fixtures: {
          '/sources/soundcloud/likes': { body: { tracks: [], playlists: [{ id: 'al1', title: 'Midnight Album', creator: 'Sefa' }, { id: 'playlist:p1', title: 'Midnight Mix', creator: 'Sefa' }] } },
          '/sources/soundcloud/items/playlist%3Ap1': { body: { id: 'playlist:p1', kind: 'playlist', url: PL_URI, title: 'Midnight Mix', creator: 'Sefa', tracks: [{ title: 'Midnight Drift', artist: 'Sefa', duration_ms: 180000, url: TIDAL_URI }] } },
        },
      });
      try {
        await fx.go(page, '/sources/soundcloud');
        await page.click('[data-sitem="playlist:p1"]');
        await page.waitForSelector('#aheart.on');
        await page.waitForSelector('#srcsongs [data-sfav="0"].on');

        // 1) Row heart [data-sfav] remove + keyboard Undo -> focus returns to [data-sfav], not #aheart
        await page.focus('#srcsongs [data-sfav="0"]');
        await page.keyboard.press('Enter');
        await until(async () => !(await page.locator('#srcsongs [data-sfav="0"]').evaluate((el) => el.classList.contains('on'))), 'source-item song heart unbookmarked');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast shown after [data-sfav]');
        await page.focus('#toast .toast-act');
        await page.keyboard.press('Enter');
        await until(async () => page.locator('#srcsongs [data-sfav="0"]').evaluate((el) => el.classList.contains('on')), 'source-item song heart restored');
        await until(async () => page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a.matches('#srcsongs [data-sfav="0"]'));
        }), 'focus returned to #srcsongs [data-sfav="0"] instead of #aheart');

        // 2) Row ⋯ menu Remove + keyboard Undo -> focus returns to song row, not #aheart
        await page.focus('#srcsongs [data-smore="0"]');
        await page.keyboard.press('Enter');
        const rmItem = page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).first();
        await rmItem.waitFor();
        await rmItem.focus();
        await page.keyboard.press('Enter');
        await until(async () => !(await page.locator('#srcsongs [data-sfav="0"]').evaluate((el) => el.classList.contains('on'))), 'source-item song unbookmarked via ⋯');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast shown after ⋯ Remove');
        await page.focus('#toast .toast-act');
        await page.keyboard.press('Enter');
        await until(async () => page.locator('#srcsongs [data-sfav="0"]').evaluate((el) => el.classList.contains('on')), 'source-item song restored after ⋯ Undo');
        await until(async () => page.evaluate(() => {
          const a = document.activeElement;
          return !!(a && a.closest('#srcsongs [data-srow="0"]') && a.matches('[data-sfav], [data-smore]'));
        }), 'focus returned to #srcsongs song row 0 after ⋯ Undo');

        // 3) #aheart remove + keyboard Undo -> focus returns to #aheart
        await page.focus('#aheart');
        await page.keyboard.press('Enter');
        await until(async () => !(await page.locator('#aheart').evaluate((el) => el.classList.contains('on'))), '#aheart unbookmarked');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast shown after #aheart');
        await page.focus('#toast .toast-act');
        await page.keyboard.press('Enter');
        await until(async () => page.locator('#aheart').evaluate((el) => el.classList.contains('on')), '#aheart restored');
        await until(async () => page.evaluate(() => document.activeElement?.id === 'aheart'), 'focus returned to #aheart');
        await page.screenshot({ path: path.join(SHOTS, 'after-source-item-undo-1280.png') });
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('1280: track ⋯ menu Remove + Undo removes and restores all merged entry_uris', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280, {
        initial: [{ key: 'track:1', track: track1, group: ['track:1', TIDAL_URI], at: 30 }],
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track[data-tid="1"]');
        await page.click('#favsongs .track[data-tid="1"] [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => !(await page.locator('#favsongs').count()), 'merged song removed');
        assert.deepEqual(ref.deletes, ['track:1', TIDAL_URI]);
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast shown');
        await page.click('#toast .toast-act');
        await until(async () => (await page.locator('#favsongs .track').count()) === 1, 'merged song restored');
        assert.deepEqual(ref.puts, [{ track_id: 1 }, { uri: TIDAL_URI, verbatim: true }]);
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('1280: transient 429 on Undo offers Try again and recovers', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track[data-tid="1"]');
        await page.click('#favsongs .track[data-tid="1"] [data-act="fav"]');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast shown');
        ref.failGetStatus = 429;
        await page.click('#toast .toast-act');
        await until(async () => {
          const t = await toastInfo(page);
          return t.shown && t.btn === 'Try again';
        }, '429 shows Try again');
        ref.failGetStatus = null;
        await page.click('#toast .toast-act');
        await until(async () => (await page.locator('#favsongs .track').count()) === 3, 'Try again restores song 1 after 429');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('1280: failed refresh after DELETE still shows Undo toast and restores', async () => {
      const { page, context, state, ref } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-tid="1"] [data-sfav].on');
        ref.failNextGet = 503;
        await page.click('#isongs [data-tid="1"] [data-sfav]');
        await until(async () => {
          const t = await toastInfo(page);
          return t.shown && /Removed from Bookmarks/.test(t.words) && t.btn === 'Undo';
        }, 'Undo toast shown despite 503 refresh');
        await until(async () => !(await page.locator('#isongs [data-tid="1"] [data-sfav]').evaluate((el) => el.classList.contains('on'))), 'heart updated to off despite 503 refresh');
        await page.click('#toast .toast-act');
        await until(async () => page.locator('#isongs [data-tid="1"] [data-sfav]').evaluate((el) => el.classList.contains('on')), 'Undo restores song 1 after failed refresh');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('1280: listener on node removes bookmark on Home + Undo, never sees owner My music or closed zone', async () => {
      const z1 = { id: 'z1', name: 'Open Room', output: 'upnp:o', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const z2 = { id: 'z2', name: 'Owner Study', output: 'upnp:s', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const { page, context, state, ref } = await setupBookmarks(browser, 1280, {
        role: 'listener',
        zones: ['z1'],
        fixtures: {
          '/me': { body: { role: 'listener', key: 'pk_listener', zones: ['z1'], can: ['artwork', 'session', 'library', 'zone_list', 'zone_use', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in', 'tags', 'bookmarks', 'collections', 'listens'] } },
          '/me/homeserver': { body: { connected: true, lost: false, older_grant: false, pending: 0, stale: false } },
          '/me/prefs': { body: { saved_on: 'node', home_layout: { value: { order: [], hidden: [] }, applies: 'node default' }, discover_layout: { value: { order: [], hidden: [] }, applies: 'node default' }, play_order: { value: ['library'], applies: 'yours' }, quality: {}, appearance: { colour_from: { value: 'source', applies: 'node default' } } } },
          '/me/first-steps': { body: { show: false, hidden: true, steps: [] } },
          '/library/home': { body: { bookmarked_albums: [], favourite_albums: [], recently_added: [], recently_played: [], most_played_albums: [], most_played: [], history: [], forgotten: [track1], stats: { tracks: 3, albums: 1, artists: 2 } } },
          '/zones': { body: [z1, z2] },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1, z2] }));
      });
      try {
        await fx.go(page, '/');
        await page.waitForSelector('#h-forgotten [data-tid="1"] [data-sfav].on');
        await page.click('#h-forgotten [data-tid="1"] [data-sfav]');
        await until(async () => !(await page.locator('#h-forgotten [data-tid="1"] [data-sfav]').evaluate((el) => el.classList.contains('on'))), 'Home forgotten heart off');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Home Undo toast shown');
        await page.click('#toast .toast-act');
        await until(async () => page.locator('#h-forgotten [data-tid="1"] [data-sfav]').evaluate((el) => el.classList.contains('on')), 'Home forgotten heart restored by Undo');
        assert.deepEqual(ref.puts[0], { track_id: 1 });

        await page.click('#zonebtn');
        await page.waitForSelector('#zonepop:not([hidden])');
        const zoneNames = await page.locator('#zonepop [data-zone]').allInnerTexts();
        assert.ok(zoneNames.some((n) => /Open Room/.test(n)), `listener sees open zone (${JSON.stringify(zoneNames)})`);
        assert.ok(!zoneNames.some((n) => /Owner Study/.test(n)), `listener never sees owner-only zone (${JSON.stringify(zoneNames)})`);
        await page.keyboard.press('Escape');

        await fx.go(page, '/library');
        await page.waitForSelector('#libpanel');
        assert.equal(await page.locator('#mmlist, [data-mmore]').count(), 0, 'listener never sees owner My music actions');
        assert.ok(!state.hits.some((h) => h.v === '/me/music'), 'listener never requests /me/music');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    await check('1280: stalled refresh after menu Remove shows Undo toast around 1.5s, aborts GET, cleans menu, and allows in-app navigation', async () => {
      const heldGet = fx.held();
      const { page, context, state, ref } = await setupBookmarks(browser, 1280);
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track[data-tid="2"] [data-act="more"]');
        ref.holdNextGet = heldGet.wait;
        const t0 = Date.now();
        await page.click('#favsongs .track[data-tid="2"] [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => {
          const t = await toastInfo(page);
          return t.shown && /Removed from Bookmarks/.test(t.words) && t.btn === 'Undo';
        }, 'Undo toast shown despite stalled GET /favourites', 2500);
        const elapsed = Date.now() - t0;
        assert.ok(elapsed >= 1300 && elapsed <= 2500, `expected Undo toast around 1.5s (got ${elapsed}ms)`);
        await until(async () => ref.abortedGets >= 1, 'stalled GET /favourites aborted', 1500);
        await until(async () => page.evaluate(() => {
          const btn = document.querySelector('#favsongs .track[data-tid="2"] [data-act="more"]');
          const menu = document.querySelector('.popover.menu');
          return (!menu || menu.hidden) && (!btn || (!btn.disabled && btn.getAttribute('aria-busy') !== 'true')) && !document.querySelector('[aria-busy="true"]');
        }), 'menu hidden and opener busy state cleared', 1500);
        await page.click('.nav-item[data-view="playlists"]');
        await until(async () => page.evaluate(() => location.pathname === '/playlists' && !!document.querySelector('#main h2')), 'in-app navigation to /playlists stayed put', 3000);
        assert.deepEqual(state.errors, []);
      } finally {
        heldGet.go();
        await context.close();
      }
    });

    await check('1280: superseded refresh followed by hung load still shows Undo toast within 1.5s and allows in-app navigation', async () => {
      const heldA = fx.held();
      const heldB = fx.held();
      const { page, context, state, ref } = await setupBookmarks(browser, 1280, {
        initial: [{ key: 'track:2', track: track2, at: 20 }],
      });
      try {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-tid="2"] [data-smore]');
        const getsBefore = ref.gets;
        ref.holdGets.push(heldA.wait, heldB.wait);
        await page.click('#isongs [data-tid="2"] [data-smore]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => ref.gets === getsBefore + 1, 'bounded refresh A started', 2000);
        const t0 = Date.now();
        // Start an unbounded refresh B before A finishes (liking Track 1 awaits loadFavourites()).
        await page.click('#isongs [data-tid="1"] [data-sfav]');
        await until(async () => ref.gets === getsBefore + 2, 'unbounded refresh B started', 2000);
        // Settle A immediately while B remains hung indefinitely.
        heldA.go();
        await until(async () => {
          const t = await toastInfo(page);
          return t.shown && /Removed from Bookmarks/.test(t.words) && t.btn === 'Undo';
        }, 'Undo toast shown despite superseded hung refresh B', 2500);
        const elapsed = Date.now() - t0;
        assert.ok(elapsed >= 1300 && elapsed <= 2500, `expected Undo toast around 1.5s (got ${elapsed}ms)`);
        await until(async () => page.evaluate(() => {
          const btn = document.querySelector('#isongs [data-tid="2"] [data-smore]');
          const menu = document.querySelector('.popover.menu');
          return (!menu || menu.hidden) && (!btn || (!btn.disabled && btn.getAttribute('aria-busy') !== 'true'));
        }), 'menu hidden and opener busy state cleared after superseded load', 1500);
        await page.click('.nav-item[data-view="playlists"]');
        await until(async () => page.evaluate(() => location.pathname === '/playlists' && !!document.querySelector('#main h2')), 'in-app navigation to /playlists stayed put', 3000);
        assert.deepEqual(state.errors, []);
      } finally {
        heldA.go();
        heldB.go();
        await context.close();
      }
    });

    await check('1280: keyboard Undo on coalesced #favother row returns focus to that row via entry_uris', async () => {
      const QOBUZ_URI = 'https://open.qobuz.com/track/99';
      let hasTidal = true;
      const descItems = [
        { uri: EXT_URI, status: 'found', kind: 'link', title: 'Liner Notes', site: 'example.com' },
        { uri: TIDAL_URI, status: 'found', kind: 'track', title: 'Midnight Drift', artist: 'Sefa', site: 'tidal', sources: [{ service: 'qobuz', chosen: true, url: QOBUZ_URI }, { service: 'tidal', chosen: false, url: TIDAL_URI }] },
        { uri: QOBUZ_URI, status: 'found', kind: 'track', title: 'Midnight Drift', artist: 'Sefa', site: 'qobuz', sources: [{ service: 'qobuz', chosen: true, url: QOBUZ_URI }, { service: 'tidal', chosen: false, url: TIDAL_URI }] },
      ];
      const { page, context, state } = await setupBookmarks(browser, 1280, {
        initial: [],
      });
      await page.route(/\/v1\/discover\/describe(?:\?.*)?$/, async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        const want = Array.isArray(body.uris) ? body.uris : [];
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(want.map((u) => descItems.find((d) => d.uri === u)).filter(Boolean)),
        });
      });
      await page.route(/\/v1\/(?:favourites|bookmarks)(?:\?.*)?$/, async (r) => {
        const req = r.request();
        const u = new URL(req.url());
        const m = req.method();
        if (m === 'GET') {
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              uris: hasTidal ? [EXT_URI, TIDAL_URI] : [EXT_URI],
              tracks: [],
              albums: [],
              artists: [],
              posts: [],
              other: hasTidal ? [EXT_URI, TIDAL_URI, QOBUZ_URI] : [EXT_URI],
              groups: hasTidal ? { [TIDAL_URI]: [TIDAL_URI, QOBUZ_URI], [QOBUZ_URI]: [TIDAL_URI, QOBUZ_URI] } : {},
            }),
          });
        }
        if (m === 'DELETE') {
          if (u.searchParams.get('uri') === TIDAL_URI) hasTidal = false;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        if (m === 'PUT') {
          const body = JSON.parse(req.postData() || '{}');
          if (body.uri === TIDAL_URI) hasTidal = true;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: body.uri }) });
        }
        return r.fallback();
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="1"] [data-dmore]');
        const winnerUri = await page.locator('#favother [data-ditem="1"]').getAttribute('data-uri');
        assert.equal(winnerUri, QOBUZ_URI, 'coalesced row 1 uses winning Qobuz URI');
        await page.locator('#favother [data-ditem="1"] [data-dmore]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(async () => (await page.locator('#favother [data-ditem]').count()) === 1, 'coalesced row removed');
        await until(async () => (await toastInfo(page)).btn === 'Undo', 'Undo toast shown');
        await page.locator('#toast .toast-act').focus();
        await page.keyboard.press('Enter');
        await until(async () => (await page.locator('#favother [data-ditem]').count()) === 2, 'coalesced row restored by Undo');
        const focusedUri = await until(() => page.evaluate(() => document.activeElement?.closest('[data-ditem]')?.getAttribute('data-uri') || null), 'focus returned to restored coalesced row');
        assert.equal(focusedUri, QOBUZ_URI, 'keyboard Undo returns focus to coalesced row 1 instead of row 0');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });
  } finally {
    await browser.close();
  }
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
  console.log('all bookmarks-undo checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
