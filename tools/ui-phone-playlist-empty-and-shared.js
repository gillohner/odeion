// Phone & desktop UX checks for Collection detail (empty / links-only Play, stickyHead, and
// source-filter chip focus across pending and shrinking play-from redraws):
//   1. Empty or links-only collections (`songsHere === 0`) disable `#plplay` and omit `.stickyhead`,
//      matching Smart collections, Shared collections, and Genres.
//   2. When a `[data-pfilter]` chip has focus and a collection redraws while `play-from` is pending
//      (`pfPending`), focus returns to the same chip if it still exists once `play-from` arrives, or
//      hands off to a remaining chip / song `⋯` if that chip disappeared (both when `pfPending` and
//      when `play-from` is already cached).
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
      let releasePf = null;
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
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsConn = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
      });
      await context.route('**/v1/playlists/c1', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(c1State === 'one' ? detailOne : detailTwo) }));
      await context.route('**/v1/playlists/c1/play-from', async (r) => {
        if (releasePf) { await new Promise((res) => { releasePf = res; }); }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(c1State === 'one' ? pfOne : pfTwo) });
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

      // 3. Focused [data-pfilter="library"] disappears on fast play-from (<1200ms, !pfPending)
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#plsongs [data-pfilter="library"]');
      await page.evaluate(() => { document.querySelector('#plsongs [data-pfilter="library"]').focus(); });
      c1State = 'one';
      assert.ok(wsConn, 'events websocket connected');
      wsConn.send(JSON.stringify({ type: 'library_changed', seq: 1 }));
      await page.waitForFunction(() => document.querySelectorAll('#plsongs [data-srow]').length === 1 && !document.querySelector('#plsongs [data-pfilter="library"]'));
      await page.waitForTimeout(100);
      const fastChipFocus = await page.evaluate(() => ({
        tag: document.activeElement?.tagName,
        pfilter: document.activeElement?.getAttribute('data-pfilter'),
        smore: document.activeElement?.getAttribute('data-smore'),
      }));
      check(fastChipFocus.pfilter === '' || fastChipFocus.smore === '0',
        `${cfg.label} missing [data-pfilter="library"] (!pfPending) hands focus to remaining chip or song ⋯ (${JSON.stringify(fastChipFocus)})`);

      // 4. Focused [data-pfilter="library"] disappears when play-from is pending (>1200ms, pfPending) and resolves without library
      c1State = 'two';
      wsConn.send(JSON.stringify({ type: 'library_changed', seq: 2 }));
      await page.waitForSelector('#plsongs [data-pfilter="library"]');
      await page.evaluate(() => { document.querySelector('#plsongs [data-pfilter="library"]').focus(); });
      releasePf = () => {};
      c1State = 'one';
      wsConn.send(JSON.stringify({ type: 'library_changed', seq: 3 }));
      await page.waitForSelector('#plsongs .chip-sk');
      await page.waitForTimeout(50);
      releasePf();
      releasePf = null;
      await page.waitForSelector('#plsongs [data-pfilter=""]');
      await page.waitForTimeout(100);
      const movedFromMissingChip = await page.evaluate(() => ({
        tag: document.activeElement?.tagName,
        pfilter: document.activeElement?.getAttribute('data-pfilter'),
        smore: document.activeElement?.getAttribute('data-smore'),
      }));
      check(movedFromMissingChip.pfilter === '' || movedFromMissingChip.smore === '0',
        `${cfg.label} missing [data-pfilter="library"] after pfPending hands focus to remaining chip or song ⋯ (${JSON.stringify(movedFromMissingChip)})`);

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
