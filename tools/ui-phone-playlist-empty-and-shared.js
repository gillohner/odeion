// Phone & desktop UX checks for Collection detail (empty / links-only Play, stickyHead, and
// source-filter chip focus across pending and shrinking play-from redraws):
//   1. Empty or links-only collections (`songsHere === 0`) disable `#plplay` and omit `.stickyhead`,
//      matching Smart collections, Shared collections, and Genres.
//   2. A source chip that had the focus and is gone after where the songs play was read again (at once,
//      or with the chips left out meanwhile) hands it to the chip of all songs; one still there keeps it.
//   3. The last song taken away while Play has the focus: it goes on to ⋯.
//   4. An empty or links-only collection's ⋯ has no Play next or Add to queue, as its Play is off
//      (Rename… stays); both come back with a song.
// Real candidate assets, isolated responses: node tools/ui-phone-playlist-empty-and-shared.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-playlist-empty-and-shared-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK1 = 'pk' + 'a'.repeat(50);
const SONG = fx.SONG;
const SONG2 = 'https://musicbrainz.org/recording/0d4a6c1e-5b0f-4e9a-9f3c-2a7e8b1c6d55';
const RELEASE = 'https://musicbrainz.org/release/833f00e1-781f-4edd-90e4-e52712618862';
const LINK = 'https://example.com/liner-notes';
const track2 = { ...fx.track, id: 2, title: 'Road Home', track_no: 2, mbid: SONG2.split('/').pop(), canonical_uri: SONG2 };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { label: '360-phone', width: 360, height: 640, mobile: true, android: false },
      { label: '412-android', width: 412, height: 915, mobile: true, android: true },
      { label: '1280-desktop', width: 1280, height: 900, mobile: false, android: false },
    ]) {
      let c1State = 'two';
      let pfGate = null;
      const detailTwo = {
        summary: { id: 'c1', name: 'Music and notes', items: 2, covers: [], visibility: 'private', synced: false, layout: 'list' },
        playlist: { id: 'c1', name: 'Music and notes', items: [{ uri: SONG }, { uri: SONG2 }], visibility: 'private', synced: false, layout: 'list' },
        tracks: [fx.track, track2],
        entries: [{ kind: 'track', uri: SONG }, { kind: 'track', uri: SONG2 }],
        local_tracks: [],
      };
      const pfTwo = {
        order: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
        own_order: false,
        items: [
          { index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
          { index: 1, uri: SONG2, title: track2.title, artist: 'Sefa, Dr. Peacock', track_id: null, plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
        ],
      };
      const detailOne = {
        summary: { id: 'c1', name: 'Music and notes', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' },
        playlist: { id: 'c1', name: 'Music and notes', items: [{ uri: SONG2 }], visibility: 'private', synced: false, layout: 'list' },
        tracks: [track2],
        entries: [{ kind: 'track', uri: SONG2 }],
        local_tracks: [],
      };
      const pfOne = {
        order: pfTwo.order,
        own_order: false,
        items: [{ index: 0, uri: SONG2, title: track2.title, artist: 'Sefa, Dr. Peacock', track_id: null, plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] }],
      };

      const pfTidal = { ...pfTwo, items: pfTwo.items.map((x) => ({ ...x, track_id: null, plays_from: { service: 'tidal', label: 'TIDAL' } })) };
      const pfMixedOut = {
        ...pfTwo,
        items: [
          pfTwo.items[0],
          { index: 1, uri: SONG2, title: track2.title, artist: 'Sefa, Dr. Peacock', track_id: null, plays_from: { service: 'spotify', mode: 'connect', label: 'Spotify' }, sources: [] },
        ],
      };
      const none = { ...detailOne, summary: { ...detailOne.summary, items: 0 }, playlist: { ...detailOne.playlist, items: [] }, tracks: [], entries: [] };
      const detailNow = () => ({ one: detailOne, none }[c1State] || detailTwo);
      const pfNow = () => ({ one: pfOne, tidal: pfTidal, mixed_out: pfMixedOut, none: { ...pfOne, items: [] } }[c1State] || pfTwo);

      const fixtures = {
        '/me': { body: { role: 'owner', key: PK1, zones: null } },
        '/pubky': { body: { user: { pubky: PK1, name: 'Alice' } } },
        '/playlists': {
          body: [
            { id: 'c_empty', name: 'Empty list', items: 0, covers: [], visibility: 'private', synced: false, layout: 'list' },
            { id: 'c_links', name: 'Links only', items: 10, covers: [], visibility: 'private', synced: false, layout: 'list' },
            { id: 'c1', name: 'Music and notes', items: 2, covers: [], visibility: 'private', synced: false, layout: 'list' },
          ],
        },
        '/playlists/c_empty': {
          body: {
            summary: { id: 'c_empty', name: 'Empty list', items: 0, covers: [], visibility: 'private', synced: false, layout: 'list' },
            playlist: { id: 'c_empty', name: 'Empty list', items: [], visibility: 'private', synced: false, layout: 'list' },
            tracks: [],
            entries: [],
            local_tracks: [],
          },
        },
        '/playlists/c_empty/play-from': {
          body: { order: pfTwo.order, own_order: false, items: [] },
        },
        '/playlists/c_links': {
          body: {
            summary: { id: 'c_links', name: 'Links only', items: 10, covers: [], visibility: 'private', synced: false, layout: 'list' },
            playlist: { id: 'c_links', name: 'Links only', items: Array.from({ length: 10 }, (_, k) => ({ uri: `${LINK}/${k}` })), visibility: 'private', synced: false, layout: 'list' },
            tracks: Array(10).fill(null),
            entries: Array.from({ length: 10 }, (_, k) => ({ kind: 'link', uri: `${LINK}/${k}` })),
            local_tracks: [],
          },
        },
        '/playlists/c_links/play-from': {
          body: { order: pfTwo.order, own_order: false, items: Array.from({ length: 10 }, (_, index) => ({ index, uri: `${LINK}/${index}`, plays_from: null, sources: [] })) },
        },
        '/library/tracks/2': { body: track2 },
      };

      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.mobile, tracks: [fx.track, track2], fixtures });
      if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      await page.setViewportSize({ width: cfg.width, height: cfg.height });
      let wsConn = null;
      let zonesNow = [
        { id: 'z1', name: 'Kitchen', transport: 'stopped', queue: [], shuffle: false, repeat: 'off' },
        { id: 'z2', name: 'Study', transport: 'stopped', queue: [], shuffle: false, repeat: 'off' },
      ];
      let albumGate = null;
      let listenerRole = false;
      let phoneModeOn = false;
      let discoverHits = 0;
      const zoneQueues = [];
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsConn = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: zonesNow }));
      });
      await context.route('**/v1/info', (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          name: phoneModeOn ? 'This phone' : 'Fixture node',
          ...(phoneModeOn ? { mode: 'phone', capabilities: ['search', 'items', 'sources', 'songs', 'bookmarks', 'collections', 'tags', 'home'] } : {}),
          offline: false,
          library: { tracks: 2, albums: 1, artists: 2, files: 2, missing_files: 0 },
        }),
      }));
      await context.route('**/v1/me', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ role: listenerRole ? 'listener' : 'owner', key: PK1, zones: null }) }));
      await context.route('**/v1/me/homeserver', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: true, lost: false, pending: 0, stale: false }) }));
      await context.route('**/v1/library/albums/7/tracks', async (r) => {
        if (albumGate) await albumGate;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [track2] }) });
      });
      await context.route(/\/v1\/zones\/[^/]+\/(queue|load|play|shuffle)$/, (r) => {
        const u = new URL(r.request().url()).pathname;
        const m = r.request().method() === 'POST' && /\/v1\/zones\/([^/]+)\/(queue|load)$/.exec(u);
        if (m) zoneQueues.push({ zid: m[1], body: JSON.parse(r.request().postData() || '{}') });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      });
      await context.route('**/v1/playlists/c_album', (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          summary: { id: 'c_album', name: 'Listener Album Mix', items: 3, covers: [], visibility: 'private', synced: true, layout: 'list' },
          playlist: { id: 'c_album', name: 'Listener Album Mix', items: [{ uri: RELEASE }, { uri: LINK }, { uri: SONG }], visibility: 'private', synced: true, layout: 'list' },
          tracks: [null, null, fx.track],
          entries: [{ kind: 'album', uri: RELEASE, album: { id: 7, title: 'Lists', album_artist: 'Tester' } }, { kind: 'link', uri: LINK }, { kind: 'track', uri: SONG }],
          local_tracks: [],
        }),
      }));
      await context.route('**/v1/playlists/c1', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(detailNow()) }));
      await context.route('**/v1/playlists/c1/play-from', async (r) => {
        if (pfGate) await pfGate;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pfNow()) });
      });
      await context.route('**/v1/discover/play*', (r) => {
        discoverHits++;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1 }) });
      });

      // 1. Empty collection: #plplay disabled, no stickyHead
      await fx.go(page, '/playlist/c_empty');
      await page.waitForSelector('#plplay');
      const emptyPlay = await page.evaluate(() => ({
        disabled: document.querySelector('#plplay').disabled,
        title: document.querySelector('#plplay').getAttribute('title'),
        sticky: document.querySelectorAll('.stickyhead').length,
      }));
      check(emptyPlay.disabled && /Nothing to play/.test(emptyPlay.title || '') && emptyPlay.sticky === 0,
        `${cfg.label} empty collection disables #plplay and omits stickyHead (${JSON.stringify(emptyPlay)})`);
      if (cfg.label === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'empty-playlist.png') });
      const menuItems = async () => {
        await page.click('#plmore');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 10000 });
        const items = await page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((x) => x.textContent.trim()));
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.popover.menu:not([hidden])'), null, { timeout: 10000 });
        return items;
      };
      const noQueue = async (what) => {
        const items = await menuItems();
        check(!items.some((t) => /Play next|Add to queue/.test(t)) && items.some((t) => /Rename/.test(t)), `${cfg.label} ${what}: its ⋯ has no Play next or Add to queue, Rename… stays (${items.join(' | ')})`);
      };
      await noQueue('empty collection');

      // 2. Links-only collection: #plplay disabled, scrolling does not mount stickyHead
      await fx.go(page, '/playlist/c_links');
      await page.waitForSelector('#plplay');
      await page.evaluate(() => { const m = document.getElementById('main'); m.scrollTop = m.scrollHeight; });
      await page.waitForTimeout(150);
      const linksPlay = await page.evaluate(() => ({
        disabled: document.querySelector('#plplay').disabled,
        sticky: document.querySelectorAll('.stickyhead').length,
      }));
      check(linksPlay.disabled && linksPlay.sticky === 0,
        `${cfg.label} links-only collection disables #plplay and omits stickyHead (${JSON.stringify(linksPlay)})`);
      if (cfg.label === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'links-playlist.png') });
      await noQueue('links-only collection');

      const focusNow = () => page.evaluate(() => ({ tag: document.activeElement?.tagName, id: document.activeElement?.id || null, pfilter: document.activeElement?.getAttribute('data-pfilter') ?? null, smore: document.activeElement?.getAttribute('data-smore') ?? null }));
      const until = async (ok) => { const end = Date.now() + 8000; let f; do { f = await focusNow(); if (ok(f)) break; await page.waitForTimeout(50); } while (Date.now() < end); return f; };

      // 3. The same songs, both from TIDAL by now, the answer at once: no "Your library" chip any more, the focus goes to "2 songs"
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#plsongs [data-pfilter="library"]');
      await page.evaluate(() => { document.querySelector('#plsongs [data-pfilter="library"]').focus(); const real = Date.now; window.__nowShift = 31000; Date.now = () => real.call(Date) + window.__nowShift; window.__sk = 0; new MutationObserver(() => { if (document.querySelector('#plsongs .chip-sk')) window.__sk++; }).observe(document.querySelector('#main'), { childList: true, subtree: true }); });
      c1State = 'tidal';
      assert.ok(wsConn, 'events websocket connected');
      wsConn.send(JSON.stringify({ type: 'library_changed', seq: 1 }));
      await page.waitForFunction(() => !!document.querySelector('#plsongs [data-pfilter="tidal"]') && !document.querySelector('#plsongs [data-pfilter="library"]'), null, { timeout: 15000 });
      const fastChipFocus = await until((f) => f.pfilter === '');
      const waited = await page.evaluate(() => window.__sk);
      check(fastChipFocus.pfilter === '' && waited === 0, `${cfg.label} a source chip gone with the next answer hands the focus to "2 songs" (${JSON.stringify(fastChipFocus)}, ${waited} draws without chips)`);

      // 4. The chips read again with the focus on one (the list changed: they are left out until the answer): gone after it, on to "1 song"; still there, back on it
      c1State = 'two';
      wsConn.send(JSON.stringify({ type: 'library_changed', seq: 2 }));
      await fx.go(page, '/playlist/c1');
      for (const [to, chip, want] of [['one', 'library', ''], ['two', 'tidal', 'tidal']]) {
        await page.waitForSelector(`#plsongs [data-pfilter="${chip}"]`);
        await page.evaluate((c) => { document.querySelector(`#plsongs [data-pfilter="${c}"]`).focus(); }, chip);
        let letGo; pfGate = new Promise((res) => { letGo = res; });
        c1State = to;
        wsConn.send(JSON.stringify({ type: 'library_changed', seq: to === 'one' ? 3 : 4 }));
        await page.waitForSelector('#plsongs .chip-sk', { timeout: 15000 });
        const between = await focusNow();
        letGo(); pfGate = null;
        await page.waitForSelector('#plsongs [data-pfilter=""]', { timeout: 15000 });
        const after = await until((f) => f.pfilter === want);
        check(between.pfilter === null && after.pfilter === want, `${cfg.label} "${chip}" with the focus, the chips read again: the focus is on "${want || 'all songs'}" (${JSON.stringify(between)} -> ${JSON.stringify(after)})`);
      }

      // 5. The last song taken away by another device while Play has the focus: on to ⋯
      await page.evaluate(() => { document.querySelector('#plplay').focus(); });
      c1State = 'none';
      wsConn.send(JSON.stringify({ type: 'library_changed', seq: 5 }));
      await page.waitForFunction(() => document.querySelector('#plplay')?.disabled === true, null, { timeout: 15000 });
      const offPlay = await until((f) => f.id === 'plmore');
      check(offPlay.id === 'plmore', `${cfg.label} Play goes off under the focus: on to ⋯ (${JSON.stringify(offPlay)})`);
      await noQueue('collection whose last song was taken away');

      // 5b. A song again: ⋯ has Play next and Add to queue once more
      c1State = 'one';
      wsConn.send(JSON.stringify({ type: 'library_changed', seq: 6 }));
      await page.waitForFunction(() => document.querySelector('#plplay')?.disabled === false, null, { timeout: 15000 });
      const oneItems = await menuItems();
      check(oneItems.includes('Play next') && oneItems.includes('Add to queue'), `${cfg.label} a song back: ⋯ has Play next and Add to queue (${oneItems.join(' | ')})`);

      // 6. Phone mode (!mine): overtaken playAll / playPlRow while play-from waits suppresses stale left-out toast and does not overwrite the overtaking queue
      const goAway = async () => {
        await page.click(cfg.mobile ? '#bottomnav [data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
        await page.waitForFunction(() => location.pathname === '/playlists');
      };
      const pickZone = async (zid) => {
        if (cfg.mobile) {
          await page.click('#np');
          await page.click('#npzone');
          await page.locator(`#zonepop [data-zone="${zid}"]`).click();
          await page.click('#npclose');
        } else {
          await page.click('#zonebtn');
          await page.locator(`#zonepop [data-zone="${zid}"]`).click();
        }
      };
      if (cfg.mobile) {
        phoneModeOn = true;
        c1State = 'mixed_out';
        let relPf; pfGate = new Promise((res) => { relPf = res; });
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs .chip-sk');
        await page.waitForSelector('#plplay');
        await page.click('#plplay');
        await page.click('#bottomnav [data-bnav="library"]');
        await page.waitForSelector('[data-dlplay="all"]');
        await page.click('[data-dlplay="all"]');
        await page.waitForFunction(() => /Journey Through Time|Road Home/.test(document.querySelector('.player')?.textContent || ''));
        await page.evaluate(() => { window.__toasts = []; const t = document.querySelector('#toast'); if (t) { t.textContent = ''; t.classList.remove('show'); new MutationObserver(() => { if (t.textContent) window.__toasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true }); } });
        relPf(); pfGate = null;
        await page.waitForTimeout(300);
        const staleOutToast = await page.evaluate(() => (window.__toasts || []).join(' | '));
        check(!/left out/.test(staleOutToast), `${cfg.label}: overtaken playAll (!mine) does not flash left-out toast (${staleOutToast})`);

        let relRowOv; pfGate = new Promise((res) => { relRowOv = res; });
        discoverHits = 0;
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs .chip-sk');
        await page.waitForSelector('#plsongs [data-srow="1"] .grow');
        await page.click('#plsongs [data-srow="1"] .grow');
        await page.click('#bottomnav [data-bnav="library"]');
        await page.waitForSelector('[data-dlplay="all"]');
        await page.click('[data-dlplay="all"]');
        await page.waitForFunction(() => /Journey Through Time|Road Home/.test(document.querySelector('.player')?.textContent || ''));
        await page.evaluate(() => { window.__rowToasts = []; const t = document.querySelector('#toast'); if (t) { t.textContent = ''; t.classList.remove('show'); new MutationObserver(() => { if (t.textContent) window.__rowToasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true }); } });
        relRowOv(); pfGate = null;
        await page.waitForTimeout(300);
        const rowOvToast = await page.evaluate(() => (window.__rowToasts || []).join(' | '));
        check(discoverHits === 0 && !/Nothing here plays/.test(rowOvToast), `${cfg.label}: overtaken playPlRow skips discoverPlay and stale toast (${discoverHits}, ${rowOvToast})`);
        await page.click('#np');
        await page.waitForSelector('[data-npsheet="queue"]');
        await page.click('[data-npsheet="queue"]');
        const qText = await page.evaluate(() => document.querySelector('#npbsheet')?.textContent || '');
        check(/Journey Through Time|Road Home/.test(qText) && !qText.includes('Nothing after this song'), `${cfg.label}: overtaken playPlRow does not overwrite the overtaking queue (${qText})`);
        await page.click('#npgrab');
        await page.click('#npclose');
        phoneModeOn = false;
      }

      // 7. playAll (mine, listener) takes zone turn first, suppresses overtaken left-out toast, and guards late #zonepop
      listenerRole = true;
      await fx.go(page, '/playlist/c_album');
      await pickZone('z1');
      await page.waitForSelector('#plshuffle');
      let relAlb; albumGate = new Promise((res) => { relAlb = res; });
      zoneQueues.length = 0;
      await page.click('#plshuffle');
      await pickZone('z2');
      relAlb(); albumGate = null;
      await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('left out of the queue') || false, null, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(200);
      check(zoneQueues.some((q) => q.zid === 'z1') && !zoneQueues.some((q) => q.zid === 'z2'), `${cfg.label}: listener playAll keeps pressed zone z1 after switching to z2 (${JSON.stringify(zoneQueues.map((q) => q.zid))})`);

      await fx.go(page, '/playlist/c_album');
      await pickZone('z1');
      await page.waitForSelector('#plshuffle');
      let relAlb2; albumGate = new Promise((res) => { relAlb2 = res; });
      await page.click('#plshuffle');
      await page.click(cfg.mobile ? '#plsongs [data-srow="2"] .grow' : '#plsongs [data-srow="2"] [data-splay]');
      await page.waitForTimeout(100);
      await page.evaluate(() => { window.__toasts = []; const t = document.querySelector('#toast'); if (t) { t.textContent = ''; t.classList.remove('show'); new MutationObserver(() => { if (t.textContent) window.__toasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true }); } });
      relAlb2(); albumGate = null;
      await page.waitForTimeout(300);
      const staleMineToast = await page.evaluate(() => (window.__toasts || []).join(' | '));
      check(!/left out/.test(staleMineToast), `${cfg.label}: overtaken listener playAll suppresses left-out toast (${staleMineToast})`);

      let relAlb3; albumGate = new Promise((res) => { relAlb3 = res; });
      await fx.go(page, '/playlist/c_album');
      await pickZone('z1');
      await page.waitForSelector('#plshuffle');
      await page.click('#plshuffle');
      await goAway();
      wsConn.send(JSON.stringify({ type: 'zone_removed', seq: 10, zone: 'z1' }));
      await page.waitForTimeout(80);
      relAlb3(); albumGate = null;
      await page.waitForTimeout(250);
      check(await page.evaluate(() => !!document.querySelector('#zonepop')?.hidden), `${cfg.label}: listener playAll late zone refusal after navigating away keeps #zonepop closed`);

      wsConn.send(JSON.stringify({ type: 'snapshot', seq: 11, boot: 'fixture-boot', library_rev: 0, zones: zonesNow }));
      listenerRole = false;
      await page.evaluate(() => localStorage.setItem('pm.zone', 'browser'));

      // 8. Shared collection omits Copy link (#shlink) when summary.link is absent and keeps it when present
      const SH_ID = '0035WKVKQDHSP';
      let sharedLink = null;
      await context.route(`**/v1/shared/${PK1}/playlists/${SH_ID}`, (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          owner: { id: PK1, name: 'Alice' },
          summary: { id: SH_ID, name: 'No Link Mix', items: 1, tracks_only: true, visibility: 'public', synced: true, ...(sharedLink ? { link: sharedLink } : {}) },
          entries: [{ kind: 'track', uri: SONG }],
          play_from: { items: [{ index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
        }),
      }));
      await fx.go(page, `/shared/${PK1}/${SH_ID}`);
      await page.waitForSelector('#shplay');
      check((await page.locator('#shlink').count()) === 0, `${cfg.label}: shared collection without summary.link omits #shlink`);
      if (cfg.label === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'shared-no-link.png') });
      sharedLink = `pubky://${PK1}/pub/social/v1/posts/${SH_ID}`;
      await fx.go(page, '/playlists');
      await fx.go(page, `/shared/${PK1}/${SH_ID}`);
      await page.waitForSelector('#shlink');
      check((await page.locator('#shlink').count()) === 1, `${cfg.label}: shared collection with summary.link shows #shlink`);

      // 8b. Shared link (#shlink) and song Copy link show error toast instead of leaking URLs when clipboard refuses
      await page.evaluate(() => {
        document.querySelector('#toast').textContent = '';
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
        document.execCommand = () => false;
      });
      await page.click('#shlink');
      const shCopyFail = await page.waitForFunction(() => {
        const el = document.querySelector('#toast');
        const t = (el?.textContent || '').trim();
        return t ? { text: t, err: el.classList.contains('error') } : null;
      }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
      check(shCopyFail && shCopyFail.err && shCopyFail.text === 'Couldn’t copy to clipboard' && !/pubky:\/\//.test(shCopyFail.text), `${cfg.label}: #shlink refused clipboard shows error toast without leaking link (${JSON.stringify(shCopyFail)})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('#shsongs [data-srow="0"] [data-smore]');
      await page.waitForSelector('.menu:not([hidden]) .pop-item');
      await page.locator('.menu:not([hidden]) .pop-item', { hasText: 'Copy link' }).click();
      const rowCopyFail = await page.waitForFunction(() => {
        const el = document.querySelector('#toast');
        const t = (el?.textContent || '').trim();
        return t ? { text: t, err: el.classList.contains('error') } : null;
      }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
      check(rowCopyFail && rowCopyFail.err && rowCopyFail.text === 'Couldn’t copy to clipboard' && !/http|\/song\//.test(rowCopyFail.text), `${cfg.label}: song Copy link refused clipboard shows error toast without leaking URL (${JSON.stringify(rowCopyFail)})`);
      await fx.go(page, '/playlist/c_links');
      await page.waitForSelector('#plsongs [data-cmore]');
      await page.evaluate(() => {
        document.querySelector('#toast').textContent = '';
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
        document.execCommand = () => false;
      });
      await page.click('#plsongs [data-cmore]');
      await page.waitForSelector('.menu:not([hidden]) .pop-item');
      await page.locator('.menu:not([hidden]) .pop-item', { hasText: 'Copy link' }).click();
      const cardCopyFail = await page.waitForFunction(() => {
        const el = document.querySelector('#toast');
        const t = (el?.textContent || '').trim();
        return t ? { text: t, err: el.classList.contains('error') } : null;
      }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
      check(cardCopyFail && cardCopyFail.err && cardCopyFail.text === 'Couldn’t copy to clipboard' && !/example\.com/.test(cardCopyFail.text), `${cfg.label}: card Copy link refused clipboard shows error toast without leaking URL (${JSON.stringify(cardCopyFail)})`);

      // 9. liveMore keeps row identity when play-from on a phone without a node turns a kept song into an external link
      if (cfg.mobile) {
        phoneModeOn = true;
        c1State = 'tidal_stream';
        await context.route('**/v1/playlists/c1', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ...detailTwo,
            tracks: [{ ...fx.track, canonical: { kind: 'recording', mbid: SONG.split('/').pop() } }, track2],
          }),
        }));
        await context.route('**/v1/playlists/c1/play-from', async (r) => {
          if (pfGate) await pfGate;
          const body = c1State === 'tidal_stream'
            ? { ...pfTidal, items: pfTidal.items.map((x, idx) => ({ ...x, stream_uri: `tidal:track:${idx + 10}` })) }
            : pfNow();
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        });
        let relLive; pfGate = new Promise((res) => { relLive = res; });
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-srow="0"] [data-smore]');
        await page.focus('#plsongs [data-srow="0"] [data-smore]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.menu:not([hidden]) .pop-item');
        relLive(); pfGate = null;
        await page.waitForFunction(() => document.querySelector('#plsongs [data-srow="0"]')?.dataset.suri === 'tidal:track:10', null, { timeout: 10000 });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.querySelector('.menu')?.hidden);
        const backMore = await until((f) => f.smore === '0');
        check(backMore.smore === '0', `${cfg.label}: liveMore restores focus to row 0 ⋯ after play-from turns it external (${JSON.stringify(backMore)})`);
        await context.unroute('**/v1/playlists/c1');
        await context.route('**/v1/playlists/c1', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(detailNow()) }));
        await context.unroute('**/v1/playlists/c1/play-from');
        await context.route('**/v1/playlists/c1/play-from', async (r) => {
          if (pfGate) await pfGate;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pfNow()) });
        });
        phoneModeOn = false;
      }

      // 10. trackCheck when isOffline(): 404 from /library/tracks/:id does not falsely report the song removed
      if (cfg.mobile) {
        await context.route('**/v1/info', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ name: 'This phone', mode: 'phone', offline: true, capabilities: ['search', 'items', 'songs', 'collections'], library: { tracks: 1, albums: 1, artists: 1, files: 1, missing_files: 0 } }),
        }));
        await context.route('**/v1/offline', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ offline: true, device_id: 'dev-1', synced_at: null, bytes: 1, queued: 0, tracks: [fx.track], albums: [{ id: 7, title: 'Journey', track_ids: [1], cover: false }], playlists: [], favourites: { track_ids: [] } }),
        }));
        await context.route('**/v1/library/tracks/1', (r) => r.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'not downloaded to this device' }),
        }));
        await fx.go(page, '/downloads');
        await page.waitForSelector('[data-dlplay="all"]');
        await page.click('[data-dlplay="all"]');
        await page.waitForFunction(() => /Journey Through Time/.test(document.querySelector('#np')?.textContent || ''));
        await page.evaluate(() => { window.__offToasts = []; const t = document.querySelector('#toast'); if (t) { t.textContent = ''; t.classList.remove('show'); new MutationObserver(() => { if (t.textContent) window.__offToasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true }); } });
        await page.click('#np');
        await page.waitForSelector('#nowplaying:not([hidden]) #npmore');
        await page.click('#npmore');
        await page.waitForSelector('.menu:not([hidden])');
        await page.locator('.menu button', { hasText: 'Add to collection' }).click();
        const dlgOpened = await page.waitForSelector('dialog[open] #pplist', { timeout: 4000 }).then(() => true, () => false);
        const offToasts = await page.evaluate(() => (window.__offToasts || []).join(' | '));
        check(dlgOpened && !/isn’t in the library/.test(offToasts), `${cfg.label}: offline trackCheck 404 opens Add to collection instead of saying song removed (${dlgOpened}, ${offToasts})`);
        if (dlgOpened) await page.click('dialog[open] [data-ppclose]');
        await page.click('#npclose');
      }

      await fx.cleanCopy(page).then(() => check(true, `${cfg.label}: clean copy and no overflow`), (e) => check(false, `${cfg.label}: ${e.message}`));
      check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
