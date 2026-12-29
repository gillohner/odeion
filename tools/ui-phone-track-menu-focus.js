// Song row ⋯ menus (trackMenu and itemMenu) keyboard focus across dialogs and redraws on phones and desktop:
//   1. Bookmarks (/favourites): Remove from Bookmarks on the last song moves focus to #favartists or
//      .empty > .btn; on a filtered list with hidden rows it moves to the next visible song instead of
//      jumping out of #favsongs; From other services (#favother) Add to collection… cancel and
//      Remove from Bookmarks advance focus cleanly; Add to Bookmarks keeps focus on the row's ⋯;
//      touch taps leave focus alone.
//   2. Songs (/tracks): Which song is this?… and Edit song info… keep focus on the row's ⋯ on cancel
//      (even when a background library_changed redraw replaced the old ⋯ node while candidates/tags
//      loaded) and on accept/save; Add to collection… cancel keeps focus; Remove from library returns
//      focus on cancel and moves to the next song's ⋯ or .empty > .btn on confirm (even when a stale
//      background redraw was already in flight).
//   3. Collection (/playlist/c1), Album (/album/lib-7), and Search (/search) itemMenu: Add to Bookmarks,
//      Edit song info… save, and Remove from library (including removing the last of 2 results -> previous
//      result, then last result -> #search) keep or advance keyboard focus.
//   4. Queue (/queue): Which song is this?… keeps focus on [data-qmore] across the queue redraw.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-track-menu-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-track-menu-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await Promise.resolve(fn()).catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(40); } };
const go = async (page, p) => {
  await until(() => page.evaluate(() => !(history.state && history.state.transient)), 2000);
  await fx.go(page, p);
};
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const unmatched = { ...fx.track, id: 3, title: 'Unmatched Song', mbid: null, canonical_uri: null };
const matched = { ...unmatched, mbid: '00000000-0000-4000-8000-000000000003', canonical_uri: 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000003' };

const openMenuByKey = async (page, sel) => {
  const btn = page.locator(sel);
  await btn.waitFor({ state: 'visible' });
  await btn.focus();
  await page.keyboard.press('Enter');
  await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' });
};

const pickMenuItemByKey = async (page, label) => {
  const item = page.locator('.popover.menu .pop-item', { hasText: label });
  await item.waitFor({ state: 'visible' });
  await item.focus();
  await page.keyboard.press('Enter');
};

// (the action is done: its toast is there, and the menu is out of the history; picking an item puts the
// focus back on its ⋯ at once, so a check right after that proves nothing)
const said = async (page, words) => {
  await until(() => page.evaluate((w) => document.querySelector('#toast')?.textContent.includes(w) && !(history.state && history.state.transient), words));
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
};

// (the list is drawn again after the action: a ⋯ from before it still has the focus until then)
const markOld = (page) => page.evaluate(() => { window.__olds = new Set(document.querySelectorAll('[data-act="more"], [data-smore], [data-qmore]')); });

async function runWidth(browser, { width, mobile = false, android = false }) {
  const at = `${width}${android ? ' Android' : mobile ? ' phone' : ' desktop'}`;
  let favTracks = [fx.track];
  let favUris = ['track:1'];
  let favAlbums = [];
  let favArtists = [{ id: 11, name: 'Sefa' }];
  let favOther = [];
  let libTracks = [fx.track, unmatched];
  let mineFiles = [
    { path: '/priv/pubky.music/files/0.flac', name: '0.flac', size: 30e6, song: { id: 1, title: 'Journey', artist: 'Sefa', album: 'Journey' } },
    { path: '/priv/pubky.music/files/1.flac', name: '1.flac', size: 30e6, song: { id: 3, title: 'Unmatched Song', artist: 'Sefa', album: 'Journey' } },
  ];
  let candGate = null;
  let editGate = null;
  let listGate = null;
  let mineGate = null; let listWaits = 0; let mineWaits = 0; let gone1 = 0; // (reads held back, deletes answered)
  let sock = null; let sockGen = 0;
  let plGate = null; let plAsked = 0;
  let itemGate = null; let itemGateHits = 0; let smartTracks = [fx.track, { ...fx.track2, id: 5, title: 'Journey Finale' }];

  const { context, page, state } = await fx.create(browser, width, {
    mobile,
    touch: mobile,
    tracks: libTracks,
    zone: 'browser',
    fixtures: {
      '/library/suggestions/sug-3/accept': { body: matched },
      '/playlists': { body: [fx.summary] },
      '/playlists/c1': {
        body: {
          summary: { ...fx.summary, items: 3 },
          playlist: { ...fx.summary, items: [{ uri: fx.SONG }, { uri: fx.SONG2 }, { uri: fx.SONG }] },
          tracks: [fx.track, fx.track2, fx.track],
          entries: [{ kind: 'track', uri: fx.SONG }, { kind: 'track', uri: fx.SONG2 }, { kind: 'track', uri: fx.SONG }],
          local_tracks: [],
        },
      },
      '/sources': { body: [{ id: 'soundcloud', name: 'SoundCloud', enabled: true, status: 'signed in' }] },
      '/sources/soundcloud/likes': { body: { tracks: [], playlists: [{ id: 'abc', title: 'Journey', creator: 'Sefa' }] } },
      '/sources/soundcloud/playlists': { body: [] },
      '/sources/soundcloud/items/abc': {
        body: {
          title: 'Journey',
          creator: 'Sefa',
          year: 2020,
          url: 'https://soundcloud.com/sefa/sets/journey',
          image: null,
          tracks: [{ url: 'https://example.com/s1', title: 'First Track', track_no: 1, duration_ms: 200000, format: 'mp3' }],
        },
      },
      '/pubky': { body: { user: 'pkuser123456789012345678901234567890123456789012345678' } },
      '/storage': { body: { homeserver: { mode: 'remote', quota_mb: 10000, used_bytes: 0 }, saving: { state: 'idle', pending: 0 } } },
      '/discover/explore/trending-songs': {
        body: {
          section: 'trending-songs',
          items: [{ kind: 'track', title: 'Home Song', artist: 'Sefa', page: 'https://example.com/home-1', uri: 'https://example.com/home-1' }],
          tags: [],
        },
      },
      '/home/tag': {
        body: {
          items: [{ kind: 'track', title: 'Tag Song', artist: 'Sefa', page: 'https://example.com/tag-1', uri: 'https://example.com/tag-1' }],
          tags: [],
        },
      },
    },
  });
  try {
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });

    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      sock = ws; sockGen++;
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
    });
    await page.route('**/v1/playlists', async (r) => {
      if (r.request().method() === 'GET' && plGate) { plAsked++; await plGate; }
      return r.fallback();
    });

    await page.route('**/v1/favourites*', async (r) => {
      const m = r.request().method();
      if (m === 'DELETE') {
        const sp = new URL(r.request().url()).searchParams;
        const uri = sp.get('uri');
        const qid = sp.get('track_id');
        let body = null; try { body = r.request().postDataJSON(); } catch { body = null; }
        const id = qid != null ? Number(qid) : (body && body.track_id != null ? Number(body.track_id) : (uri && uri.startsWith('track:') ? Number(uri.slice(6)) : null));
        favTracks = id != null ? favTracks.filter((t) => t.id !== id) : [];
        favUris = id != null ? favUris.filter((u) => u !== `track:${id}`) : uri ? favUris.filter((u) => u !== uri) : [];
        if (uri) favOther = favOther.filter((u) => u !== uri);
        return json(r, {});
      }
      if (m === 'PUT') {
        let body = null; try { body = r.request().postDataJSON(); } catch { body = null; }
        const added = body && body.track_id != null ? `track:${body.track_id}` : (body && body.uri) || 'track:1';
        if (added === 'track:1') favTracks = [fx.track];
        favUris = [...new Set([...favUris, added])];
        return json(r, { uri: added });
      }
      return json(r, { uris: favUris, tracks: favTracks, albums: favAlbums, artists: favArtists, other: favOther });
    });

    await page.route('**/v1/item/album/lib-7', async (r) => { if (itemGate) { itemGateHits++; await itemGate; } return r.fallback(); });
    await page.route('**/v1/smart/loved/tracks', (r) => json(r, { playlist: { id: 'loved', name: 'Loved', rules: [{ field: 'bookmark', op: 'is', value: 'yes' }], matches: 'all' }, tracks: smartTracks, matched: smartTracks.length }));

    await page.route('**/v1/discover/describe', (r) => json(r, favOther.map((u, i) => ({
      uri: u,
      page: u,
      title: `Other Track ${i + 1}`,
      site: 'example.com',
      also_on: [],
      kind: 'track',
    }))));

    await page.route(/\/v1\/library\/tracks(\/|$|\?)/, async (r) => {
      const u = new URL(r.request().url());
      const p = u.pathname;
      if (p === '/v1/library/tracks') {
        if (listGate) { listWaits++; await listGate; }
        return json(r, { tracks: libTracks, next: null });
      }
      if (p === '/v1/library/tracks/3/candidates') {
        if (candGate) await candGate;
        return json(r, {
          needs_contact: false,
          suggestions: [{ id: 'sug-3', recording_mbid: matched.mbid, title: 'Matched Song', artist: 'Sefa', release_title: 'Journey', score: 0.99 }],
        });
      }
      if (p === '/v1/library/tracks/3/edit' || p === '/v1/library/tracks/1/edit') {
        if (editGate && p === '/v1/library/tracks/3/edit') await editGate;
        if (r.request().method() === 'PUT') return json(r, { ok: true });
        return json(r, { file: { title: unmatched.title, artist: 'Sefa', album: 'Journey', album_artist: 'Sefa' }, edit: {} });
      }
      if (p === '/v1/library/tracks/3' && r.request().method() === 'DELETE') {
        libTracks = libTracks.filter((t) => t.id !== 3);
        return json(r, {});
      }
      if (p === '/v1/library/tracks/1' && r.request().method() === 'DELETE') {
        libTracks = libTracks.filter((t) => t.id !== 1); gone1++;
        return json(r, {});
      }
      if (p === '/v1/library/tracks/3') return json(r, libTracks.find((t) => t.id === 3) || unmatched);
      if (p === '/v1/library/tracks/1') return json(r, libTracks.find((t) => t.id === 1) || fx.track);
      return r.fallback();
    });

    await page.route('**/v1/search*', async (r) => {
      const hits = libTracks.map((t) => ({ kind: 'song', id: `lib-${t.id}`, title: t.title, subtitle: 'Sefa, Dr. Peacock', album: 'Journey', track_id: t.id, uri: `track:${t.id}`, keys: [`track:${t.id}`] }));
      return r.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'library' }, body: JSON.stringify({ source: 'library', status: 'ok', hits, counts: [] }) + '\n' });
    });

    await page.route('**/v1/me/music*', async (r) => {
      if (mineGate) { mineWaits++; await mineGate; }
      return json(r, {
        files: mineFiles,
        count: mineFiles.length,
        bytes: mineFiles.reduce((s, f) => s + (f.size || 0), 0),
      });
    });

    await page.route('**/v1/pubky/files*', async (r) => {
      if (r.request().method() === 'DELETE') {
        let body = null; try { body = r.request().postDataJSON(); } catch { body = null; }
        const paths = (body && body.paths) || [];
        mineFiles = mineFiles.filter((f) => !paths.includes(f.path));
        return json(r, {});
      }
      return r.fallback();
    });

    // 1a. Bookmarks: removing the last song in #favsongs when #favartists remains moves focus to #favartists [data-artist]
    await go(page, '/favourites');
    await openMenuByKey(page, '#favsongs .track[data-i="0"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Remove from Bookmarks');
    const focusedArtist = await until(() => page.evaluate(() => document.activeElement?.matches('#favartists [data-artist]') || false));
    check(!!focusedArtist, `${at}: Bookmarks Remove from Bookmarks on last song moves focus to #favartists`);
    await fx.cleanCopy(page);

    // 1b. Bookmarks: filtered list with hidden rows moves focus to the next visible song instead of leaving #favsongs
    favTracks = [
      fx.track,
      { ...fx.track2, id: 4, title: 'Hidden Alpha', album: { id: 9, title: 'Other Album' } },
      { ...fx.track2, id: 5, title: 'Journey Finale' },
    ];
    favUris = ['track:1', 'track:4', 'track:5'];
    favAlbums = Array.from({ length: 10 }, (_, k) => ({ id: 100 + k, title: `Extra Album ${k}`, album_artist: 'Other' }));
    await go(page, '/favourites');
    await page.locator('#filter').fill('Journey');
    await page.locator('#favsongs .track[data-tid="4"]').waitFor({ state: 'hidden' });
    await openMenuByKey(page, '#favsongs .track[data-tid="1"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Remove from Bookmarks');
    const focusedVisNext = await until(() => page.evaluate(() => document.activeElement?.closest('.track')?.dataset.tid === '5' && document.activeElement?.dataset.act === 'more'));
    check(!!focusedVisNext, `${at}: Bookmarks filtered Remove from Bookmarks stays on next visible song`);

    // 1c. Bookmarks: removing the last song when nothing else remains moves focus to .empty > .btn
    favTracks = [fx.track];
    favUris = ['track:1'];
    favAlbums = [];
    favArtists = [];
    await go(page, '/favourites');
    await openMenuByKey(page, '#favsongs .track[data-i="0"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Remove from Bookmarks');
    const focusedEmpty = await until(() => page.evaluate(() => document.activeElement?.matches('.empty > .btn') || false));
    check(!!focusedEmpty, `${at}: Bookmarks Remove from Bookmarks when empty moves focus to .empty > .btn`);

    // 1d (regression guard). Touch/pointer tap on Remove from Bookmarks does not force keyboard focus
    favTracks = [fx.track];
    favUris = ['track:1'];
    await go(page, '/favourites');
    await page.locator('#favsongs .track[data-i="0"] [data-act="more"]').click();
    await page.locator('.popover.menu .pop-item', { hasText: 'Remove from Bookmarks' }).click();
    await page.locator('.empty > .btn').waitFor({ state: 'visible' });
    await sleep(100);
    const noTouchFocus = await page.evaluate(() => !document.activeElement || document.activeElement === document.body);
    check(noTouchFocus, `${at}: Bookmarks Remove from Bookmarks by click leaves focus alone (regression guard)`);

    // 1e. Bookmarks #favother: Add to collection… cancel restores focus to [data-dmore],
    // plus regression guards for #favother middle/last removal focus restoration
    favTracks = [];
    favOther = ['https://example.com/other-1', 'https://example.com/other-2', 'https://example.com/other-3'];
    favUris = [...favOther];
    await go(page, '/favourites');
    await openMenuByKey(page, '#favother [data-ditem="1"] [data-dmore]');
    await pickMenuItemByKey(page, 'Add to collection…');
    await page.locator('dialog[open] [data-ppclose]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptOtherCol = await until(() => page.evaluate(() => document.activeElement?.closest('[data-ditem]')?.dataset.ditem === '1' && document.activeElement?.hasAttribute('data-dmore')));
    check(!!keptOtherCol, `${at}: Bookmarks #favother Add to collection… cancel restores focus to [data-dmore]`);

    await openMenuByKey(page, '#favother [data-ditem="1"] [data-dmore]');
    await pickMenuItemByKey(page, 'Remove from Bookmarks');
    const movedOtherNext = await until(() => page.evaluate(() => {
      const rows = document.querySelectorAll('#favother [data-ditem]');
      return rows.length === 2 && document.activeElement?.closest('[data-ditem]')?.dataset.ditem === '1' && document.activeElement?.hasAttribute('data-dmore');
    }));
    check(!!movedOtherNext, `${at}: Bookmarks #favother Remove middle row advances focus to replacement [data-ditem="1"] ⋯ (regression guard)`);

    await openMenuByKey(page, '#favother [data-ditem="1"] [data-dmore]');
    await pickMenuItemByKey(page, 'Remove from Bookmarks');
    const movedOtherPrev = await until(() => page.evaluate(() => document.activeElement?.closest('[data-ditem]')?.dataset.ditem === '0' && document.activeElement?.hasAttribute('data-dmore')));
    check(!!movedOtherPrev, `${at}: Bookmarks #favother Remove row 2 of 2 moves focus to remaining row ⋯ (regression guard)`);
    favOther = [];

    // 2a. Songs (/tracks): Which song is this?... cancel across a real background redraw keeps focus on redrawn row's ⋯
    await go(page, '/tracks');
    await until(() => !!sock);
    let releaseCand;
    candGate = new Promise((res) => { releaseCand = res; });
    await openMenuByKey(page, '.track[data-tid="3"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Which song is this?…');
    await sleep(40);
    await page.evaluate(() => { window.__oldBtn = document.querySelector('.track[data-tid="3"] [data-act="more"]'); });
    sock.send(JSON.stringify({ type: 'library_changed' }));
    const redrawnDuringCand = await until(() => page.evaluate(() => {
      const b = document.querySelector('.track[data-tid="3"] [data-act="more"]');
      return !!b && b !== window.__oldBtn;
    }));
    check(!!redrawnDuringCand, `${at}: background library_changed redrew row while candidates waited`);
    releaseCand();
    candGate = null;
    await page.locator('dialog[open] button.choice').first().waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptCancel = await until(() => page.evaluate(() => document.activeElement?.closest('.track')?.dataset.tid === '3' && document.activeElement?.dataset.act === 'more'));
    check(!!keptCancel, `${at}: Songs Which song is this?… cancel after redraw restores focus to row ⋯`);

    // 2b. Songs (/tracks): Which song is this?... accept keeps focus on matched row's ⋯
    await openMenuByKey(page, '.track[data-tid="3"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Which song is this?…');
    await page.locator('dialog[open] button.choice').first().waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice').first().focus(); await markOld(page);
    await page.keyboard.press('Enter');
    const keptAccept = await until(() => page.evaluate(() => !window.__olds.has(document.activeElement) && document.activeElement?.closest('.track')?.dataset.tid === '3' && document.activeElement?.dataset.act === 'more'));
    check(!!keptAccept, `${at}: Songs Which song is this?… accept restores focus to row ⋯`);

    // 2c. Songs (/tracks): Edit song info… cancel across background redraw + save restore focus to row ⋯
    let releaseEdit;
    editGate = new Promise((res) => { releaseEdit = res; });
    await sleep(1100); // pass onLibraryChanged 1s throttle
    await openMenuByKey(page, '.track[data-tid="3"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await sleep(40);
    await page.evaluate(() => { window.__oldEditBtn = document.querySelector('.track[data-tid="3"] [data-act="more"]'); });
    sock.send(JSON.stringify({ type: 'library_changed' }));
    await until(() => page.evaluate(() => {
      const b = document.querySelector('.track[data-tid="3"] [data-act="more"]');
      return !!b && b !== window.__oldEditBtn;
    }));
    releaseEdit();
    editGate = null;
    await page.locator('dialog[open] [data-close]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptEdit = await until(() => page.evaluate(() => document.activeElement?.closest('.track')?.dataset.tid === '3' && document.activeElement?.dataset.act === 'more'));
    check(!!keptEdit, `${at}: Songs Edit song info… cancel after redraw restores focus to row ⋯`);

    await openMenuByKey(page, '.track[data-tid="3"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    await page.locator('dialog[open] [data-save]').focus(); await markOld(page);
    await page.keyboard.press('Enter');
    const keptEditSave = await until(() => page.evaluate(() => !window.__olds.has(document.activeElement) && document.activeElement?.closest('.track')?.dataset.tid === '3' && document.activeElement?.dataset.act === 'more'));
    check(!!keptEditSave, `${at}: Songs Edit song info… save restores focus to row ⋯`);

    // 2d. Songs (/tracks): Add to collection… cancel restores focus to row ⋯
    await openMenuByKey(page, '.track[data-tid="3"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Add to collection…');
    await page.locator('dialog[open] [data-ppclose]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptColCancel = await until(() => page.evaluate(() => document.activeElement?.closest('.track')?.dataset.tid === '3' && document.activeElement?.dataset.act === 'more'));
    check(!!keptColCancel, `${at}: Songs Add to collection… cancel restores focus to row ⋯`);

    // 2e (regression guard). Songs (/tracks): Add to Bookmarks keeps focus on row ⋯
    await openMenuByKey(page, '.track[data-tid="1"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Add to Bookmarks'); await said(page, 'Added to Bookmarks');
    const keptBookmarkAdd = await until(() => page.evaluate(() => document.activeElement?.closest('.track')?.dataset.tid === '1' && document.activeElement?.dataset.act === 'more'));
    check(!!keptBookmarkAdd, `${at}: Songs Add to Bookmarks keeps focus on row ⋯ (regression guard)`);

    // 2f. Songs (/tracks): Remove from library while a stale background redraw is already in flight advances to .empty > .btn
    await openMenuByKey(page, '.track[data-tid="3"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Remove from library');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.keyboard.press('Enter');
    const movedToFirst = await until(() => page.evaluate(() => document.activeElement?.closest('.track')?.dataset.tid === '1' && document.activeElement?.dataset.act === 'more'));
    check(!!movedToFirst, `${at}: Songs Remove from library moves focus to remaining row ⋯`);

    await sleep(1100);
    let releaseList;
    listGate = new Promise((res) => { releaseList = res; });
    const held0 = listWaits; sock.send(JSON.stringify({ type: 'library_changed' }));
    check(!!(await until(() => listWaits > held0)), `${at}: a list read is on its way before Remove from library`);
    const gone0 = gone1; await openMenuByKey(page, '.track[data-tid="1"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Remove from library');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); // (the first Remove said the same words)
    await page.keyboard.press('Enter');
    await until(() => gone1 > gone0); await said(page, 'emoved');
    listGate = null;
    releaseList();
    const movedToEmpty = await until(() => page.evaluate(() => document.activeElement?.matches('.empty > .btn') || false));
    check(!!movedToEmpty, `${at}: Songs Remove from library on last song during stale redraw moves focus to .empty > .btn`);

    // 3. Collection (/playlist/c1), Album (/album/lib-7), and Search (/search) itemMenu
    libTracks = [fx.track, unmatched];
    await go(page, '/playlist/c1');
    await openMenuByKey(page, '#plmore');
    await pickMenuItemByKey(page, 'Rename…');
    await page.locator('dialog[open] [data-ci="-1"]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptPlMore = await until(() => page.evaluate(() => document.activeElement?.id === 'plmore'));
    check(!!keptPlMore, `${at}: Collection #plmore Rename… cancel restores focus to #plmore`);

    await openMenuByKey(page, '#plsongs [data-srow="2"] [data-smore]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    await page.locator('dialog[open] [data-save]').focus(); await markOld(page);
    await page.keyboard.press('Enter');
    const keptCollEdit = await until(() => page.evaluate(() => !window.__olds.has(document.activeElement) && document.activeElement?.closest('[data-srow]')?.dataset.srow === '2' && document.activeElement?.hasAttribute('data-smore')));
    check(!!keptCollEdit, `${at}: Collection itemMenu Edit song info… save on duplicate track keeps focus on row 2 ⋯`);

    if (mobile) {
      // Swiping a row on a phone while its menu read is in flight, then redrawing the row before the read returns,
      // runs the swiped action instead of opening the whole menu sheet.
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      const sg0 = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sg0);
      await page.locator('#plsongs [data-srow="0"] [data-smore]').waitFor({ state: 'visible' });
      await sleep(150);
      await page.locator('#plsongs [data-srow="0"]').scrollIntoViewIfNeeded();
      let releasePl; plGate = new Promise((res) => { releasePl = res; });
      const plBefore = plAsked;
      const cdp = await context.newCDPSession(page);
      const rb = await page.locator('#plsongs [data-srow="0"]').boundingBox();
      const sy = rb.y + rb.height / 2; const sx0 = rb.x + 30;
      await page.evaluate(() => { window.__oldSwipeMore = document.querySelector('#plsongs [data-srow="0"] [data-smore]'); });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx0, y: sy }] });
      for (let k = 1; k <= 8; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: sx0 + k * 15, y: sy }] }); await sleep(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until(() => plAsked > plBefore);
      sock.send(JSON.stringify({ type: 'library_changed' }));
      const redrawn = await until(() => page.evaluate(() => { const b = document.querySelector('#plsongs [data-srow="0"] [data-smore]'); return !!b && b !== window.__oldSwipeMore; }));
      plGate = null; releasePl();
      const queued = await until(() => page.evaluate((want) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).some((x) => x.title === want), fx.track.title));
      await sleep(150);
      const menuOpen = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden);
      check(redrawn && queued && !menuOpen, `${at}: swiped row redrawn before menu opens runs Play next instead of opening menu (redrawn=${redrawn}, queued=${queued}, menuOpen=${menuOpen})`);
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));

      // Same on /tracks (bindTrackRows): swiping row 0 while readPlaylists() is in flight and redrawing via library_changed
      // runs Play next instead of leaving a stale menuPick or opening the full menu.
      await go(page, '/tracks');
      const sg1 = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sg1);
      await page.locator('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]').waitFor({ state: 'visible' });
      await sleep(150);
      await page.locator('.tracks[data-list="all"] .track[data-tid="1"]').scrollIntoViewIfNeeded();
      let releasePlTracks; plGate = new Promise((res) => { releasePlTracks = res; });
      const plBeforeTracks = plAsked;
      const tb = await page.locator('.tracks[data-list="all"] .track[data-tid="1"]').boundingBox();
      const ty = tb.y + tb.height / 2; const tx0 = tb.x + 30;
      await page.evaluate(() => { window.__oldTrackSwipeMore = document.querySelector('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]'); });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx0, y: ty }] });
      for (let k = 1; k <= 8; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx0 + k * 15, y: ty }] }); await sleep(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until(() => plAsked > plBeforeTracks);
      sock.send(JSON.stringify({ type: 'library_changed' }));
      const redrawnTrack = await until(() => page.evaluate(() => { const b = document.querySelector('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]'); return !!b && b !== window.__oldTrackSwipeMore; }));
      plGate = null; releasePlTracks();
      const queuedTrack = await until(() => page.evaluate((want) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).some((x) => x.title === want), fx.track.title));
      await sleep(150);
      const menuOpenTrack = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden);
      check(redrawnTrack && queuedTrack && !menuOpenTrack, `${at}: /tracks swiped row redrawn before menu opens runs Play next instead of opening menu (redrawn=${redrawnTrack}, queued=${queuedTrack}, menuOpen=${menuOpenTrack})`);
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));

      // Swiped, the page left and opened again, the same song swiped there: the first swipe's menu, which ends
      // because its page was left, doesn't take the second one's action away
      await go(page, '/tracks');
      const sgT = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sgT);
      const swipeOne = async () => {
        const row = page.locator('.tracks[data-list="all"] .track[data-tid="1"]');
        await row.locator('[data-act="more"]').waitFor({ state: 'visible' });
        await row.scrollIntoViewIfNeeded(); await sleep(150);
        const b = await row.boundingBox(); const y = b.y + b.height / 2;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: b.x + 30, y }] });
        for (let k = 1; k <= 8; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: b.x + 30 + k * 15, y }] }); await sleep(16); }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.evaluate(() => { window.__swiped = document.querySelector('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]'); });
      };
      // (each swipe's read waits at a gate of its own: the first press gets its answer and ends, then the second gets its own)
      let releaseOne; plGate = new Promise((res) => { releaseOne = res; });
      const plBeforeOne = plAsked;
      await swipeOne();
      const asked1 = !!(await until(() => plAsked > plBeforeOne));
      let releaseTwo; plGate = new Promise((res) => { releaseTwo = res; });
      await page.evaluate(() => { window.__first = window.__swiped; });
      // (the browser makes no click of a tap that comes right after a swipe, on any page: a moment first, and once more if need be)
      let left = null;
      for (let k = 0; k < 4 && !left; k++) { await sleep(400); await page.locator('[data-bnav="zones"]').tap(); left = await until(() => page.evaluate(() => location.pathname === '/zones' && !window.__first.isConnected), 2000); }
      if (left) await page.goBack();
      const back = await until(() => page.evaluate(() => { const m = document.querySelector('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]'); return location.pathname === '/tracks' && !!m && m !== window.__first; }));
      const plBeforeTwo = plAsked;
      await swipeOne();
      const asked2 = !!(await until(() => plAsked > plBeforeTwo));
      if (asked1) await fx.landed(page, /\/v1\/playlists$/, releaseOne);
      const between = await page.evaluate(() => ({ queued: (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length, menuOpen: !document.querySelector('.popover.menu')?.hidden }));
      if (asked2) await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; releaseTwo(); });
      else { plGate = null; releaseOne(); releaseTwo(); }
      const queuedTwo = await until(() => page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length));
      const menuTwo = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden);
      check(left && back && asked1 && asked2 && between.queued === 0 && !between.menuOpen && queuedTwo === 1 && !menuTwo, `${at}: a swipe left behind on a page that was left doesn't end the next swipe of that song (left=${!!left}, back=${!!back}, asked=${asked1}, ${asked2}, between=${JSON.stringify(between)}, queued=${queuedTwo}, menuOpen=${menuTwo})`);
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));

      // And if the swiped row disappears before trackMenu or itemMenu finishes loading, menuPick is cleared
      // and the gone row is neither queued nor opened, even if the same row returns within 4 s.
      await go(page, '/playlist/c1');
      const sgC = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sgC);
      await page.locator('#plsongs [data-srow="0"] [data-smore]').waitFor({ state: 'visible' });
      await sleep(150);
      let releasePlGoneC; plGate = new Promise((res) => { releasePlGoneC = res; });
      const plBeforeGoneC = plAsked;
      const rbGone = await page.locator('#plsongs [data-srow="0"]').boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rbGone.x + 30, y: rbGone.y + rbGone.height / 2 }] });
      for (let k = 1; k <= 8; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: rbGone.x + 30 + k * 15, y: rbGone.y + rbGone.height / 2 }] }); await sleep(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until(() => plAsked > plBeforeGoneC);
      const savedC1 = state.fixtures['/playlists/c1'];
      state.fixtures['/playlists/c1'] = { body: { summary: { ...fx.summary, items: 1 }, playlist: { ...fx.summary, items: [{ uri: fx.SONG2 }] }, tracks: [fx.track2], entries: [{ kind: 'track', uri: fx.SONG2 }], local_tracks: [] } };
      sock.send(JSON.stringify({ type: 'library_changed' }));
      await until(() => page.evaluate(() => !document.querySelector('#plsongs [data-np="track:1"]')));
      await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; releasePlGoneC(); });
      const notQueuedGoneC = await page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length === 0 && document.querySelector('.popover.menu')?.hidden !== false);
      state.fixtures['/playlists/c1'] = savedC1;
      sock.send(JSON.stringify({ type: 'library_changed' }));
      await page.locator('#plsongs [data-np="track:1"] [data-smore]').first().waitFor({ state: 'visible' });
      await page.locator('#plsongs [data-np="track:1"] [data-smore]').first().tap();
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' });
      const reopenedMenuC = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden && /Journey Through Time/.test(document.querySelector('.popover.menu')?.textContent || ''));
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !(history.state && history.state.transient)));
      check(notQueuedGoneC && reopenedMenuC, `${at}: deleted swiped itemMenu row clears menuPick and opens menu when restored within 4 s`);

      await go(page, '/tracks');
      const sg2 = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sg2);
      await page.locator('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]').waitFor({ state: 'visible' });
      await sleep(150);
      let releasePlGone; plGate = new Promise((res) => { releasePlGone = res; });
      const plBeforeGone = plAsked;
      const tb2 = await page.locator('.tracks[data-list="all"] .track[data-tid="1"]').boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tb2.x + 30, y: tb2.y + tb2.height / 2 }] });
      for (let k = 1; k <= 8; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tb2.x + 30 + k * 15, y: tb2.y + tb2.height / 2 }] }); await sleep(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until(() => plAsked > plBeforeGone);
      const savedTracks = libTracks;
      libTracks = [unmatched];
      sock.send(JSON.stringify({ type: 'library_changed' }));
      await until(() => page.evaluate(() => !document.querySelector('.tracks[data-list="all"] .track[data-tid="1"]')));
      await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; releasePlGone(); });
      const notQueuedGoneT = await page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length === 0);
      libTracks = savedTracks;
      sock.send(JSON.stringify({ type: 'library_changed' }));
      await page.locator('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]').waitFor({ state: 'visible' });
      await page.locator('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]').tap();
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' });
      const openedRestored = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden && /Journey Through Time/.test(document.querySelector('.popover.menu')?.textContent || ''));
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !(history.state && history.state.transient)));
      check(notQueuedGoneT && openedRestored, `${at}: deleted swiped trackMenu row clears menuPick and opens menu when restored within 4 s`);

      // 1226l #1: swiping a row whose ⋯ is already busy does not leave a stale menuPick for the next tap
      // Test on /tracks (bindTrackRows -> onBusy) after reloading so /v1/playlists is uncached, and also on a /playlist row busy via Add to Bookmarks.
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      await go(page, '/tracks');
      const sgBusy = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sgBusy);
      let relTrackBusy;
      plGate = new Promise((res) => { relTrackBusy = res; });
      const plBeforeTrackBusy = plAsked;
      await page.locator('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]').tap();
      const askedTrackBusy = !!(await until(() => plAsked > plBeforeTrackBusy));
      const trackBusyState = await page.evaluate(() => document.querySelector('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]')?.getAttribute('aria-busy'));
      const rowT = page.locator('.tracks[data-list="all"] .track[data-tid="1"]');
      const bT = await rowT.boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bT.x + 30, y: bT.y + bT.height / 2 }] });
      for (let k = 1; k <= 8; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: bT.x + 30 + k * 15, y: bT.y + bT.height / 2 }] }); await sleep(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(100);
      if (askedTrackBusy) await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; relTrackBusy(); }); else { plGate = null; relTrackBusy(); }
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' }).catch(() => {});
      if (await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden)) {
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !(history.state && history.state.transient)));
      }
      await sleep(350);
      await page.locator('.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]').tap();
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' }).catch(() => {});
      const afterBusySwipe = await page.evaluate(() => ({
        menuOpen: !document.querySelector('.popover.menu')?.hidden,
        queued: (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length,
      }));
      if (afterBusySwipe.menuOpen) { await page.keyboard.press('Escape'); await until(() => page.evaluate(() => !(history.state && history.state.transient))); }
      check(askedTrackBusy && trackBusyState === 'true' && afterBusySwipe.menuOpen && afterBusySwipe.queued === 0, `${at}: swiping a row with busy ⋯ leaves no stale menuPick (${JSON.stringify({ askedTrackBusy, trackBusyState, ...afterBusySwipe })})`);

      // 1226l #2: swiping a row again after redraw while first swipe reads are still in flight runs the latest swipe and lets the older load end quietly
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      await go(page, '/playlist/c1');
      const sgReswipe = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sgReswipe);
      await page.waitForLoadState('networkidle').catch(() => {});
      await sleep(150);
      const swipeRow = async (dx) => {
        const r = page.locator('#plsongs [data-srow="0"]');
        await r.locator('[data-smore]').waitFor({ state: 'visible' });
        await r.scrollIntoViewIfNeeded();
        await sleep(150);
        const bx = await r.boundingBox(); const y = bx.y + bx.height / 2;
        const sx = dx > 0 ? bx.x + 30 : bx.x + bx.width - 30;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y }] });
        for (let k = 1; k <= 8; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: sx + k * (dx / 8), y }] }); await sleep(16); }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      let relSw1; plGate = new Promise((res) => { relSw1 = res; });
      const plSw1 = plAsked;
      await page.evaluate(() => { window.__swOld = document.querySelector('#plsongs [data-srow="0"] [data-smore]'); });
      await swipeRow(120);
      const askedSw1 = !!(await until(() => plAsked > plSw1));
      let relSw2; plGate = new Promise((res) => { relSw2 = res; });
      sock.send(JSON.stringify({ type: 'library_changed' }));
      await until(() => page.evaluate(() => { const b = document.querySelector('#plsongs [data-srow="0"] [data-smore]'); return !!b && b !== window.__swOld; }));
      const plSw2 = plAsked;
      await sleep(350);
      await swipeRow(-120);
      const askedSw2 = !!(await until(() => plAsked > plSw2));
      if (askedSw1) await fx.landed(page, /\/v1\/playlists$/, relSw1); else relSw1();
      await sleep(120);
      const midSw = await page.evaluate(() => ({
        dlg: !!document.querySelector('dialog[open]'),
        menu: !document.querySelector('.popover.menu')?.hidden,
        q: (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length,
      }));
      if (askedSw2) await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; relSw2(); }); else { plGate = null; relSw2(); }
      const openedColDlg = await page.locator('dialog[open] [data-ppclose]').waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
      const menuAfterSw2 = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden);
      if (openedColDlg) { await page.keyboard.press('Escape'); await until(() => page.evaluate(() => !document.querySelector('dialog[open]'))); }
      if (menuAfterSw2) { await page.keyboard.press('Escape'); await until(() => page.evaluate(() => !(history.state && history.state.transient))); }
      check(askedSw1 && askedSw2 && !midSw.dlg && !midSw.menu && midSw.q === 0 && openedColDlg && !menuAfterSw2, `${at}: second swipe after redraw supersedes older swipe cleanly (${JSON.stringify({ askedSw1, askedSw2, midSw, openedColDlg, menuAfterSw2 })})`);

      // 1226l #3: opening another menu within 4s clears swipe menuPick, and signedOut showMenu clears menuPick
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      const sgClr = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sgClr);
      await page.waitForLoadState('networkidle').catch(() => {});
      await sleep(150);
      let relOtherM; plGate = new Promise((res) => { relOtherM = res; });
      const plOther = plAsked;
      await swipeRow(120);
      const askedOther = !!(await until(() => plAsked > plOther));
      await sleep(350);
      await page.locator('#plzone').tap();
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' });
      if (askedOther) await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; relOtherM(); }); else { plGate = null; relOtherM(); }
      await sleep(350);
      const queuedAfterOther = await page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length);
      if (await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden)) {
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !(history.state && history.state.transient)));
      }
      await page.locator('#plsongs [data-srow="0"] [data-smore]').tap();
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' }).catch(() => {});
      const menuAfterOther = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden);
      if (menuAfterOther) { await page.keyboard.press('Escape'); await until(() => page.evaluate(() => !(history.state && history.state.transient))); }
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      check(askedOther && queuedAfterOther === 0 && menuAfterOther, `${at}: opening another menu within 4s clears swipe menuPick (${JSON.stringify({ askedOther, queuedAfterOther, menuAfterOther })})`);

      // Signed-out early return in showMenu also clears swipe menuPick so signing back in doesn't fire the old swipe
      const sgSo = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sgSo);
      await page.waitForLoadState('networkidle').catch(() => {});
      await sleep(150);
      let relSo; plGate = new Promise((res) => { relSo = res; });
      const plSo = plAsked;
      await swipeRow(120);
      const askedSo = !!(await until(() => plAsked > plSo));
      await page.evaluate(() => {
        document.body.classList.add('signedout');
        document.querySelector('#plzone')?.click();
        document.body.classList.remove('signedout');
      });
      if (askedSo) await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; relSo(); }); else { plGate = null; relSo(); }
      await sleep(350);
      const queuedAfterSo = await page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length);
      if (await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden)) {
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !(history.state && history.state.transient)));
      }
      await page.locator('#plsongs [data-srow="0"] [data-smore]').tap();
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' }).catch(() => {});
      const menuAfterSo = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden);
      if (menuAfterSo) { await page.keyboard.press('Escape'); await until(() => page.evaluate(() => !(history.state && history.state.transient))); }
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      check(askedSo && queuedAfterSo === 0 && menuAfterSo, `${at}: signedOut showMenu clears swipe menuPick (${JSON.stringify({ askedSo, queuedAfterSo, menuAfterSo })})`);

      // Slow swipe menu load (> 4 s) opens the full menu cleanly instead of dropping silently
      const sgLate = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sgLate);
      await page.waitForLoadState('networkidle').catch(() => {});
      await sleep(150);
      let relLate; plGate = new Promise((res) => { relLate = res; });
      const plLate = plAsked;
      await swipeRow(120);
      const askedLate = !!(await until(() => plAsked > plLate));
      await page.evaluate(() => { const orig = Date.now.bind(Date); window.__origNowLate = orig; Date.now = () => orig() + 5000; });
      if (askedLate) await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; relLate(); }); else { plGate = null; relLate(); }
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' }).catch(() => {});
      await page.evaluate(() => { if (window.__origNowLate) { Date.now = window.__origNowLate; delete window.__origNowLate; } });
      await sleep(300);
      const lateMenu = await page.evaluate(() => ({
        menuOpen: !document.querySelector('.popover.menu')?.hidden,
        queued: (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')).length,
      }));
      if (lateMenu.menuOpen) { await page.keyboard.press('Escape'); await until(() => page.evaluate(() => !(history.state && history.state.transient))); }
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      check(askedLate && lateMenu.menuOpen && lateMenu.queued === 0, `${at}: swipe menu load taking >4s falls back to opening full menu (${JSON.stringify({ askedLate, ...lateMenu })})`);
    }

    // 1226l #4: liveMore picks matching duplicate .track row by .track[data-i], not always the first row
    {
      const savedLib = libTracks;
      libTracks = [unmatched, fx.track];
      await go(page, '/tracks');
      await openMenuByKey(page, '.tracks[data-list="all"] .track[data-tid="1"] [data-act="more"]');
      libTracks = [fx.track, { ...fx.track }];
      sock.send(JSON.stringify({ type: 'library_changed' }));
      await until(() => page.evaluate(() => document.querySelectorAll('.tracks[data-list="all"] .track[data-tid="1"]').length === 2));
      await page.keyboard.press('Escape');
      const focusedRowIdx = await until(() => page.evaluate(() => {
        const a = document.activeElement;
        return a?.dataset?.act === 'more' ? a.closest('.track')?.dataset?.i || null : null;
      }));
      libTracks = savedLib;
      check(focusedRowIdx === '1', `${at}: liveMore keeps focus on duplicate .track data-i=1 instead of jumping to row 0 (got ${focusedRowIdx})`);
    }

    // 1226l #5: bindTrackRows keeps redrawn /tracks ⋯ busy while loading and builds menu from refreshed track list
    {
      const savedLib = libTracks;
      libTracks = [fx.track, unmatched];
      await go(page, '/tracks');
      const sg5 = sockGen;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(() => sockGen > sg5);
      await page.locator('.tracks[data-list="all"] .track[data-tid="3"] [data-act="more"]').waitFor({ state: 'visible' });
      let relTrackMenu; plGate = new Promise((res) => { relTrackMenu = res; });
      const plBeforeMenu = plAsked;
      await page.evaluate(() => { window.__oldTrackMenuBtn = document.querySelector('.tracks[data-list="all"] .track[data-tid="3"] [data-act="more"]'); });
      await page.locator('.tracks[data-list="all"] .track[data-tid="3"] [data-act="more"]').click();
      const askedTrackMenu = !!(await until(() => plAsked > plBeforeMenu));
      const origBusy = await page.evaluate(() => window.__oldTrackMenuBtn?.getAttribute('aria-busy'));
      libTracks = [fx.track, { ...unmatched, title: 'Freshly Identified Song', canonical: [{ kind: 'recording', mbid: matched.mbid }] }];
      sock.send(JSON.stringify({ type: 'library_changed' }));
      const redrawnMenuBtn = await until(() => page.evaluate(() => {
        const b = document.querySelector('.tracks[data-list="all"] .track[data-tid="3"] [data-act="more"]');
        return !!b && b !== window.__oldTrackMenuBtn;
      }));
      await sleep(30);
      const redrawnBusy = await page.evaluate(() => document.querySelector('.tracks[data-list="all"] .track[data-tid="3"] [data-act="more"]')?.getAttribute('aria-busy'));
      if (askedTrackMenu) await fx.landed(page, /\/v1\/playlists$/, () => { plGate = null; relTrackMenu(); }); else { plGate = null; relTrackMenu(); }
      await page.locator('.popover.menu:not([hidden])').waitFor({ state: 'visible' }).catch(() => {});
      const menuInfo = await page.evaluate(() => [...document.querySelectorAll('.popover.menu .pop-item, .popover.menu .pop-title')].map((el) => el.textContent.trim()));
      if (await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden)) {
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !(history.state && history.state.transient)));
      }
      libTracks = savedLib;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
      check(
        origBusy === 'true' && redrawnMenuBtn && redrawnBusy === 'true'
          && menuInfo.some((s) => /Freshly Identified Song/.test(s))
          && menuInfo.some((s) => /Wrong match/.test(s)),
        `${at}: redrawn /tracks ⋯ stays aria-busy while loading and reads refreshed track (${JSON.stringify({ origBusy, redrawnBusy, menuInfo })})`,
      );
    }

    await go(page, '/album/lib-7');
    await openMenuByKey(page, '#isongs [data-srow="0"] [data-smore]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    await page.locator('dialog[open] [data-save]').focus();
    await page.keyboard.press('Enter'); await said(page, 'Saved on this node'); // (this page isn't drawn again by it)
    const keptAlbumEdit = await until(() => page.evaluate(() => document.activeElement?.closest('[data-srow]')?.dataset.np === 'track:1' && document.activeElement?.hasAttribute('data-smore')));
    check(!!keptAlbumEdit, `${at}: Album itemMenu Edit song info… save restores focus to row ⋯`);

    await go(page, '/search?q=Journey');
    // Removing the second/last of 2 Search results moves focus to the remaining previous result's ⋯
    await openMenuByKey(page, '#sresults [data-np="track:3"] [data-smore]');
    await pickMenuItemByKey(page, 'Remove from library');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.keyboard.press('Enter');
    const movedSearchPrev = await until(() => page.evaluate(() => document.activeElement?.closest('[data-srow]')?.dataset.np === 'track:1' && document.activeElement?.hasAttribute('data-smore')));
    check(!!movedSearchPrev, `${at}: Search itemMenu Remove last-of-2 moves focus to remaining result ⋯`);

    await openMenuByKey(page, '#sresults [data-np="track:1"] [data-smore]');
    await pickMenuItemByKey(page, 'Remove from library');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.keyboard.press('Enter');
    const movedSearchBox = await until(() => page.evaluate(() => document.activeElement?.id === 'search'));
    check(!!movedSearchBox, `${at}: Search itemMenu Remove last result moves focus to #search (regression guard)`);

    // 4. Queue (/queue): Add to queue from ⋯, then Which song is this?... accept keeps focus on [data-qmore="0"]
    libTracks = [unmatched];
    await go(page, '/tracks');
    await openMenuByKey(page, '.track[data-tid="3"] [data-act="more"]');
    await pickMenuItemByKey(page, 'Add to queue');
    await until(() => page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length > 0));
    await go(page, '/queue');
    await openMenuByKey(page, '[data-qmore="0"]');
    await pickMenuItemByKey(page, 'Which song is this?…');
    await page.locator('dialog[open] button.choice').first().waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice').first().focus(); await markOld(page);
    await page.keyboard.press('Enter');
    const keptQMore = await until(() => page.evaluate(() => !window.__olds.has(document.activeElement) && document.activeElement?.dataset.qmore === '0'));
    check(!!keptQMore, `${at}: Queue Which song is this?… accept restores focus to [data-qmore="0"]`);

    // 5. Sources album (source-item): #amenu and [data-amore1] Add to collection… cancel restore focus
    await go(page, '/sources/soundcloud');
    await page.click('[data-sitem="abc"]');
    await page.locator('[data-amore1="0"]').waitFor({ state: 'visible' });
    await openMenuByKey(page, '#amenu');
    await pickMenuItemByKey(page, 'Add to collection…');
    await page.locator('dialog[open] [data-ppclose]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptAlbumHeaderMore = await until(() => page.evaluate(() => document.activeElement?.id === 'amenu'));
    check(!!keptAlbumHeaderMore, `${at}: Source item #amenu Add to collection… cancel restores focus to #amenu`);

    await openMenuByKey(page, '[data-amore1="0"]');
    await pickMenuItemByKey(page, 'Add to collection…');
    await page.locator('dialog[open] [data-ppclose]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptSourceMore = await until(() => page.evaluate(() => document.activeElement?.dataset.amore1 === '0'));
    check(!!keptSourceMore, `${at}: Source item Add to collection… cancel restores focus to [data-amore1="0"]`);

    // 6. My music (/library): [data-mmore] Edit song info… cancel/save (including delayed reload >15s),
    // Delete moving to remaining [data-mmore] / loose file [data-mdel], and [data-libup] when empty
    await go(page, '/library');
    await page.locator('#mmlist [data-mmore="0"]').waitFor({ state: 'visible' });
    await openMenuByKey(page, '#mmlist [data-mmore="0"]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const keptMineCancel = await until(() => page.evaluate(() => document.activeElement?.dataset.mmore === '0' && !!document.activeElement?.closest('#mmlist')));
    check(!!keptMineCancel, `${at}: My music Edit song info… cancel restores focus to [data-mmore="0"]`);

    let releaseMine;
    mineGate = new Promise((res) => { releaseMine = res; });
    await openMenuByKey(page, '#mmlist [data-mmore="0"]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    // Advance clock past mineList's 15 s kept window so render() reloads #mmlist through skelRows
    await page.evaluate(() => {
      const realNow = Date.now.bind(Date);
      window.__restoreDateNow = Date.now;
      Date.now = () => realNow() + 20000;
    });
    await page.locator('dialog[open] [data-save]').focus();
    const mine0 = mineWaits; await page.keyboard.press('Enter');
    check(!!(await until(() => mineWaits > mine0)), `${at}: My music is read again after Edit song info…`);
    mineGate = null;
    releaseMine();
    await page.evaluate(() => { if (window.__restoreDateNow) { Date.now = window.__restoreDateNow; delete window.__restoreDateNow; } });
    const keptMineSave = await until(() => page.evaluate(() => document.activeElement?.dataset.mmore === '0' && !!document.activeElement?.closest('#mmlist')));
    check(!!keptMineSave, `${at}: My music Edit song info… save (>15s reload) restores focus to [data-mmore="0"]`);

    // Pressing another control while My music's row redraw is still in flight prevents keepMenuRowFocus from stealing focus
    let releaseMineAct;
    mineGate = new Promise((res) => { releaseMineAct = res; });
    await openMenuByKey(page, '#mmlist [data-mmore="0"]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const realNow = Date.now.bind(Date);
      window.__restoreDateNow = Date.now;
      Date.now = () => realNow() + 20000;
    });
    await page.locator('dialog[open] [data-save]').focus();
    const mine1 = mineWaits; await page.keyboard.press('Enter');
    check(!!(await until(() => mineWaits > mine1)), `${at}: My music reload is in flight before pressing another control`);
    if (mobile) await page.locator('#libadd').tap(); else await page.locator('#libadd').click();
    await page.locator('dialog[open] [data-ci="-1"]').waitFor({ state: 'visible' });
    if (mobile) await page.locator('dialog[open] [data-ci="-1"]').tap(); else await page.locator('dialog[open] [data-ci="-1"]').click();
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    mineGate = null;
    releaseMineAct();
    await page.evaluate(() => { if (window.__restoreDateNow) { Date.now = window.__restoreDateNow; delete window.__restoreDateNow; } });
    await page.locator('#mmlist [data-mmore="0"]').waitFor({ state: 'visible' });
    await sleep(80);
    const keptLibAdd = await page.evaluate(() => document.activeElement?.id === 'libadd' && !document.activeElement?.closest('#mmlist'));
    check(keptLibAdd, `${at}: pressing #libadd while My music redraws keeps focus on #libadd`);

    // Clicking outside controls during My music reload drops focus to body (lostFocus() is true, keyedLast becomes false)
    let releaseMineBody;
    mineGate = new Promise((res) => { releaseMineBody = res; });
    await openMenuByKey(page, '#mmlist [data-mmore="0"]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const realNow = Date.now.bind(Date);
      window.__restoreDateNow = Date.now;
      Date.now = () => realNow() + 20000;
    });
    await page.locator('dialog[open] [data-save]').focus();
    const mine2 = mineWaits; await page.keyboard.press('Enter');
    check(!!(await until(() => mineWaits > mine2)), `${at}: My music reload is in flight before clicking outside controls`);
    const blankSpot = await page.evaluate(() => {
      const t = document.querySelector('header.topbar')?.getBoundingClientRect();
      if (t) {
        for (let x = t.left + 4; x < t.right - 4; x += 4) {
          const el = document.elementFromPoint(x, t.top + 1);
          if (el && el.matches('header.topbar')) return { x, y: t.top + 1 };
        }
      }
      return { x: 2, y: 2 };
    });
    await page.mouse.click(blankSpot.x, blankSpot.y);
    mineGate = null;
    releaseMineBody();
    await page.evaluate(() => { if (window.__restoreDateNow) { Date.now = window.__restoreDateNow; delete window.__restoreDateNow; } });
    await page.locator('#mmlist [data-mmore="0"]').waitFor({ state: 'visible' });
    await sleep(80);
    const keptBody = await page.evaluate(() => document.activeElement === document.body);
    check(keptBody, `${at}: clicking outside controls while My music redraws leaves focus on body`);

    // Pressing a non-focusing key during My music reload keeps keyedLast === true and lostFocus() === true, so watchAct (act.acted()) is what prevents keepMenuRowFocus from stealing focus
    let releaseMineKey;
    mineGate = new Promise((res) => { releaseMineKey = res; });
    await openMenuByKey(page, '#mmlist [data-mmore="0"]');
    await pickMenuItemByKey(page, 'Edit song info…');
    await page.locator('dialog[open] [data-save]').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const realNow = Date.now.bind(Date);
      window.__restoreDateNow = Date.now;
      Date.now = () => realNow() + 20000;
    });
    await page.locator('dialog[open] [data-save]').focus();
    const mine3 = mineWaits; await page.keyboard.press('Enter');
    check(!!(await until(() => mineWaits > mine3)), `${at}: My music reload is in flight before non-focusing key press`);
    await page.keyboard.press('Escape');
    mineGate = null;
    releaseMineKey();
    await page.evaluate(() => { if (window.__restoreDateNow) { Date.now = window.__restoreDateNow; delete window.__restoreDateNow; } });
    await page.locator('#mmlist [data-mmore="0"]').waitFor({ state: 'visible' });
    await sleep(80);
    const keptBodyKey = await page.evaluate(() => document.activeElement === document.body);
    check(keptBodyKey, `${at}: pressing a non-focusing key while My music redraws keeps focus on body via watchAct`);

    await openMenuByKey(page, '#mmlist [data-mmore="1"]');
    await pickMenuItemByKey(page, 'Delete from my homeserver');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.keyboard.press('Enter');
    const movedMinePrev = await until(() => page.evaluate(() => {
      const rows = document.querySelectorAll('#mmlist [data-mmore]');
      return rows.length === 1 && document.activeElement?.dataset.mmore === '0' && !!document.activeElement?.closest('#mmlist');
    }));
    check(!!movedMinePrev, `${at}: My music Delete row 2 of 2 moves focus to remaining [data-mmore="0"]`);

    // Replace last song with a song + loose file row to check [data-mdel] fallback, then empty
    mineFiles = [
      { path: '/priv/pubky.music/files/0.flac', name: '0.flac', size: 30e6, song: { id: 1, title: 'Journey', artist: 'Sefa', album: 'Journey' } },
      { path: '/priv/pubky.music/files/loose.flac', name: 'loose.flac', size: 10e6, song: null },
    ];
    await go(page, '/library');
    await page.locator('#mmlist [data-mmore="0"]').waitFor({ state: 'visible' });
    await openMenuByKey(page, '#mmlist [data-mmore="0"]');
    await pickMenuItemByKey(page, 'Delete from my homeserver');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.keyboard.press('Enter');
    const movedMineLoose = await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-mdel') && !!document.activeElement?.closest('#mmlist')));
    check(!!movedMineLoose, `${at}: My music Delete song when loose file remains moves focus to [data-mdel]`);

    // Deleting the remaining loose file directly via [data-mdel] with the keyboard moves focus to [data-libup]
    await page.keyboard.press('Enter');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.keyboard.press('Enter');
    const movedLooseEmpty = await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-libup') || false));
    check(!!movedLooseEmpty, `${at}: My music [data-mdel] Delete loose file moves focus to [data-libup]`);

    mineFiles = [{ path: '/priv/pubky.music/files/0.flac', name: '0.flac', size: 30e6, song: { id: 1, title: 'Journey', artist: 'Sefa', album: 'Journey' } }];
    await go(page, '/library');
    await page.locator('#mmlist [data-mmore="0"]').waitFor({ state: 'visible' });
    await openMenuByKey(page, '#mmlist [data-mmore="0"]');
    await pickMenuItemByKey(page, 'Delete from my homeserver');
    await page.locator('dialog[open] button.choice.primary').waitFor({ state: 'visible' });
    await page.locator('dialog[open] button.choice.primary').focus();
    await page.keyboard.press('Enter');
    const movedMineEmpty = await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-libup') || false));
    check(!!movedMineEmpty, `${at}: My music Delete last song moves focus to [data-libup]`);

    // 6b. A song row's ⋯ on an item page (/album/lib-7; a song page's own ⋯ leaves Bookmarks to its heart):
    // Add to Bookmarks marks the row's heart and keeps focus on that row's ⋯ once the page is drawn again
    const albumRowMore = '#isongs [data-srow="0"] [data-smore]';
    const onAlbumRowMore = () => page.evaluate(() => document.activeElement?.closest('[data-srow]')?.dataset.np === 'track:1' && document.activeElement?.hasAttribute('data-smore') && document.querySelector('#isongs [data-srow="0"] [data-sfav]')?.getAttribute('aria-pressed') === 'true');
    favUris = [];
    await go(page, '/album/lib-7');
    await openMenuByKey(page, albumRowMore);
    await pickMenuItemByKey(page, 'Add to Bookmarks'); await said(page, 'Added to Bookmarks');
    const keptSongItemHeart = await until(onAlbumRowMore);
    check(!!keptSongItemHeart, `${at}: Album song row ⋯ Add to Bookmarks marks the row's heart and keeps focus on that row's ⋯`);

    // 6c. The ⋯ is done, and its menu out of the history, once the bookmark is saved, not only when a slow page is drawn again
    // (a Back press meanwhile would only take the menu's entry and stay on the page)
    favUris = []; await go(page, '/album/lib-7'); await openMenuByKey(page, albumRowMore);
    let relItem; itemGate = new Promise((res) => { relItem = res; }); const gateBefore = itemGateHits;
    await pickMenuItemByKey(page, 'Add to Bookmarks'); await page.locator('.toast', { hasText: 'Added to Bookmarks' }).waitFor();
    const freed = await until(() => page.evaluate(() => !(history.state && history.state.transient) && document.querySelector('#isongs [data-srow="0"] [data-smore]')?.getAttribute('aria-busy') !== 'true'), 3000);
    check(!!freed, `${at}: the menu's history entry goes while the page is still being drawn again`);
    const gateHit = itemGateHits - gateBefore;
    itemGate = null; relItem();
    check(gateHit > 0, `${at}: (the page was being drawn again while the menu was freed: ${gateHit} held read)`);
    check(!!(await until(onAlbumRowMore)), `${at}: and the focus is on the row's ⋯ once it is drawn`);

    // 6d. A smart collection may ask for bookmarks: its songs are listed anew
    favUris = ['track:1', 'track:5']; await go(page, '/smart/loved');
    await openMenuByKey(page, '#smsongs [data-srow="0"] [data-smore]');
    smartTracks = smartTracks.slice(1); await pickMenuItemByKey(page, 'Remove from Bookmarks');
    const smartNext = await until(() => page.evaluate(() => document.querySelectorAll('#smsongs [data-srow]').length === 1 && /Journey Finale/.test(document.querySelector('#smsongs').textContent) && !!document.activeElement?.matches('#smsongs [data-smore="0"]')));
    check(!!smartNext, `${at}: Remove from Bookmarks in a smart collection lists its songs anew and moves the focus to the next one`);

    // 7. Discover (/search), Home section (/home/trending-songs), and Tag (/tag/live):
    // Add/Remove from Bookmarks keeps focus on the non-library song row's [data-smore]
    await go(page, '/search');
    await page.locator('#ex-trending-songs [data-smore="0"]').waitFor({ state: 'visible' });
    await openMenuByKey(page, '#ex-trending-songs [data-smore="0"]');
    await pickMenuItemByKey(page, 'Add to Bookmarks'); await said(page, 'Added to Bookmarks');
    const keptHomeAdd = await until(() => page.evaluate(() => document.activeElement?.dataset.smore === '0' && !!document.activeElement?.closest('#ex-trending-songs')));
    check(!!keptHomeAdd, `${at}: Discover Add to Bookmarks keeps focus on #ex-trending-songs [data-smore="0"]`);

    await openMenuByKey(page, '#ex-trending-songs [data-smore="0"]');
    await pickMenuItemByKey(page, 'Remove from Bookmarks'); await said(page, 'Removed from Bookmarks');
    const keptHomeRem = await until(() => page.evaluate(() => document.activeElement?.dataset.smore === '0' && !!document.activeElement?.closest('#ex-trending-songs')));
    check(!!keptHomeRem, `${at}: Discover Remove from Bookmarks keeps focus on #ex-trending-songs [data-smore="0"]`);

    await go(page, '/home/trending-songs');
    await page.locator('#hsfull [data-smore="0"]').waitFor({ state: 'visible' });
    await openMenuByKey(page, '#hsfull [data-smore="0"]');
    await pickMenuItemByKey(page, 'Add to Bookmarks'); await said(page, 'Added to Bookmarks');
    const keptHomeSec = await until(() => page.evaluate(() => document.activeElement?.dataset.smore === '0' && !!document.activeElement?.closest('#hsfull')));
    check(!!keptHomeSec, `${at}: Home section Add to Bookmarks keeps focus on #hsfull [data-smore="0"]`);

    await go(page, '/tag/live');
    await page.locator('#tagbody [data-smore="0"]').waitFor({ state: 'visible' });
    await openMenuByKey(page, '#tagbody [data-smore="0"]');
    await pickMenuItemByKey(page, 'Add to Bookmarks'); await said(page, 'Added to Bookmarks');
    const keptTag = await until(() => page.evaluate(() => document.activeElement?.dataset.smore === '0' && !!document.activeElement?.closest('#tagbody')));
    check(!!keptTag, `${at}: Tag page Add to Bookmarks keeps focus on #tagbody [data-smore="0"]`);

    await page.screenshot({ path: path.join(SHOTS, `${width}${android ? '-android' : ''}.png`) });
    check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await runWidth(browser, { width: 360, mobile: true });
    await runWidth(browser, { width: 412, mobile: true, android: true });
    await runWidth(browser, { width: 1280, mobile: false });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
