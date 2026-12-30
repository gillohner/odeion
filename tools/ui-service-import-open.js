// One-tap "Open collection" toast after importing a service (TIDAL/Spotify/SoundCloud/Jellyfin/
// OpenSubsonic) or ListenBrainz playlist from Settings, ListenBrainz playlist Import busy/focus/
// singular-count behavior, and concise phone-mode #psfiles copy.
//   node tools/ui-service-import-open.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'service-import-open-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const until = async (fn, what, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for: ${what}`);
};

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. ListenBrainz & Music services imports at 360 (phone) and 1280 (desktop)
    for (const cfg of [
      { tag: '360-phone', w: 360, h: 740, mobile: true, android: true },
      { tag: '1280-desktop', w: 1280, h: 900, mobile: false, android: false },
    ]) {
      let lbImportCalls = 0;
      let lbImportStarted = null;
      let holdDone = null;
      let lbMode = 'ok';
      let collections = [{ id: 'c0', name: 'Existing', items: 1, visibility: 'private', synced: false, covers: [], layout: 'list' }];

      const fixtures = {
        '/sources': {
          body: [
            { id: 'tidal', name: 'TIDAL', connected: true, enabled: true },
            { id: 'jellyfin', name: 'Jellyfin', connected: true, enabled: true },
          ],
        },
        '/sources/tidal/signin': {
          body: {
            in_use: { way: 'app', label: 'Your TIDAL app', user: 'alice', gives: 'your collection' },
            ways: [{ id: 'app', label: 'Your TIDAL app', available: true, recommended: true }],
            details: { status: { signed_in: true, configured: true }, unofficial: {} },
          },
        },
        '/sources/tidal/playlists': { body: [{ id: 'tp1', name: 'TIDAL Chill Mix', items: 4 }] },
        '/sources/jellyfin/server': { body: { connected: true, server_name: 'Home Jellyfin', url: 'https://jf.local', user: 'alice', version: '10.9.6' } },
        '/sources/jellyfin/playlists': { body: [{ id: 'jf1', name: 'JF Late Night', songs: 3 }] },
        '/play-order': { body: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] } },
        '/listenbrainz': { body: { connected: true, user: 'alice', submit: false, pending: 0 } },
        '/listenbrainz/playlists': {
          body: [
            { id: 'lb1', name: 'Solo Track Mix', songs: 1 },
            { id: 'lb2', name: 'Exploration Mix', songs: 5 },
          ],
        },
      };

      const { context, page, state } = await fx.create(browser, cfg.w, {
        height: cfg.h,
        mobile: cfg.mobile,
        fixtures,
        collections,
      });
      if (cfg.android) {
        await context.addInitScript(() => {
          window.pmDesktop = { platform: 'android', version: '0.1.0' };
        });
      }

      await page.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'GET') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(collections) });
        }
        return r.fallback();
      });
      await page.route('**/v1/playlists/c-lb1', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          summary: { id: 'c-lb1', name: 'Solo Track Mix', items: 1, visibility: 'private', synced: false, covers: [], layout: 'list' },
          playlist: { id: 'c-lb1', name: 'Solo Track Mix', items: [{ uri: fx.SONG }] },
          tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [],
        }),
      }));
      await page.route('**/v1/playlists/c-lb1/play-from', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] }),
      }));
      await page.route('**/v1/playlists/c-td1', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          summary: { id: 'c-td1', name: 'TIDAL Chill Mix', items: 1, visibility: 'private', synced: false, covers: [], layout: 'list' },
          playlist: { id: 'c-td1', name: 'TIDAL Chill Mix', items: [{ uri: fx.SONG }] },
          tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [],
        }),
      }));
      await page.route('**/v1/playlists/c-td1/play-from', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] }),
      }));

      await page.route('**/v1/listenbrainz/playlists/*/import', async (r) => {
        lbImportCalls++;
        if (lbImportStarted) lbImportStarted();
        await new Promise((res) => { holdDone = res; });
        if (lbMode === 'fail') {
          return r.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'the playlist has no songs to import' }) });
        }
        if (lbMode === 'nosummary') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ imported: 2, kept: 0, skipped: 0 }) });
        }
        collections = [{ id: 'c-lb1', name: 'Solo Track Mix', items: 1, visibility: 'private', synced: false, covers: [], layout: 'list' }, ...collections];
        return r.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ playlist: { summary: { id: 'c-lb1', name: 'Solo Track Mix', items: 1 } }, imported: 1, kept: 0, skipped: 2 }),
        });
      });

      await page.route('**/v1/playlists/c-jf1', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          summary: { id: 'c-jf1', name: 'JF Late Night', items: 1, visibility: 'private', synced: false, covers: [], layout: 'list' },
          playlist: { id: 'c-jf1', name: 'JF Late Night', items: [{ uri: fx.SONG }] },
          tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [],
        }),
      }));
      await page.route('**/v1/playlists/c-jf1/play-from', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] }),
      }));
      await page.route('**/v1/sources/tidal/playlists/tp1/import*', (r) => {
        collections = [{ id: 'c-td1', name: 'TIDAL Chill Mix', items: 4, visibility: 'private', synced: false, covers: [], layout: 'list' }, ...collections];
        return r.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ playlist: { summary: { id: 'c-td1', name: 'TIDAL Chill Mix', items: 4 } }, imported: 4, kept: 0, skipped: 0 }),
        });
      });
      await page.route('**/v1/sources/jellyfin/playlists/jf1/import*', (r) => {
        collections = [{ id: 'c-jf1', name: 'JF Late Night', items: 3, visibility: 'private', synced: false, covers: [], layout: 'list' }, ...collections];
        return r.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ playlist: { summary: { id: 'c-jf1', name: 'JF Late Night', items: 3 } }, imported: 3, omitted: 0, skipped: 0 }),
        });
      });

      // Open Settings > Account (ListenBrainz)
      await fx.go(page, cfg.mobile ? '/settings' : '/settings/accounts');
      if (cfg.mobile) {
        await page.waitForSelector('[data-stab="accounts"]', { timeout: 5000 });
        await page.click('[data-stab="accounts"]');
      }
      await page.waitForSelector('[data-lbpl="lb1"]', { timeout: 5000 });
      const lbSubText = await page.locator('[data-lbpl="lb1"]').locator('xpath=..').locator('.sub').textContent();
      check(lbSubText.trim() === '1 song', `${cfg.tag}: ListenBrainz 1-track playlist uses singular "1 song" (${JSON.stringify(lbSubText.trim())})`);

      // Focus and press Enter on Import for lb1 while held in flight
      const gate = new Promise((res) => { lbImportStarted = res; });
      await page.focus('[data-lbpl="lb1"]');
      await page.keyboard.press('Enter');
      await Promise.race([gate, sleep(5000).then(() => { throw new Error('lb1 import did not start'); })]);

      // Verify busy state + focus kept (not disabled) + duplicate click ignored
      const busyInfo = await page.evaluate(() => {
        const b = document.querySelector('[data-lbpl="lb1"]');
        return {
          disabled: b.disabled,
          ariaBusy: b.getAttribute('aria-busy'),
          ariaDisabled: b.getAttribute('aria-disabled'),
          isBusy: b.classList.contains('is-busy'),
          focused: document.activeElement === b,
        };
      });
      check(!busyInfo.disabled && busyInfo.ariaBusy === 'true' && busyInfo.ariaDisabled === 'true' && busyInfo.isBusy && busyInfo.focused,
        `${cfg.tag}: ListenBrainz Import uses busy() and keeps focus (${JSON.stringify(busyInfo)})`);

      await page.click('[data-lbpl="lb1"]', { force: true });
      await sleep(100);
      check(lbImportCalls === 1, `${cfg.tag}: duplicate click on busy ListenBrainz Import sends 1 request (${lbImportCalls})`);

      // Navigate to Playback and back to Account while import is still in flight; redrawn button keeps busy mark & ignores clicks
      if (cfg.mobile) {
        await page.click('[data-panel="accounts"] [data-tabs-back]');
        await page.waitForSelector('[data-stab="playback"]', { timeout: 5000 });
        await page.click('[data-stab="playback"]');
        await page.click('[data-panel="playback"] [data-tabs-back]');
        await page.waitForSelector('[data-stab="accounts"]', { timeout: 5000 });
        await page.click('[data-stab="accounts"]');
      } else {
        await page.click('[data-stab="playback"]');
        await page.click('[data-stab="accounts"]');
      }
      await page.waitForSelector('[data-lbpl="lb1"]', { timeout: 5000 });
      const redrawnBusy = await page.evaluate(() => {
        const b = document.querySelector('[data-lbpl="lb1"]');
        return {
          ariaBusy: b.getAttribute('aria-busy'),
          ariaDisabled: b.getAttribute('aria-disabled'),
          isBusy: b.classList.contains('is-busy'),
        };
      });
      check(redrawnBusy.ariaBusy === 'true' && redrawnBusy.ariaDisabled === 'true' && redrawnBusy.isBusy,
        `${cfg.tag}: redrawn ListenBrainz Import stays busy across tab switches (${JSON.stringify(redrawnBusy)})`);
      await page.click('[data-lbpl="lb1"]', { force: true });
      await sleep(100);
      check(lbImportCalls === 1, `${cfg.tag}: redrawn busy ListenBrainz Import drops duplicate click (${lbImportCalls})`);

      holdDone();
      await until(async () => page.evaluate(() => /Imported “Solo Track Mix”/.test(document.querySelector('#toast')?.textContent || '')), 'LB import toast');
      const lbToast = await page.evaluate(() => ({
        text: document.querySelector('#toast')?.textContent || '',
        act: document.querySelector('#toast .toast-act')?.textContent || '',
        actRect: document.querySelector('#toast .toast-act')?.getBoundingClientRect().toJSON() || null,
      }));
      check(/1 song, 2 skipped/.test(lbToast.text) && lbToast.act === 'Open collection',
        `${cfg.tag}: LB import toast offers Open collection (${JSON.stringify(lbToast)})`);
      if (cfg.mobile && lbToast.actRect) {
        check(lbToast.actRect.height >= 44 && lbToast.actRect.width >= 44, `${cfg.tag}: toast Open collection touch target >= 44px (${Math.round(lbToast.actRect.width)}x${Math.round(lbToast.actRect.height)})`);
      }
      await page.screenshot({ path: path.join(SHOTS, `lb-toast-${cfg.tag}.png`) });
      await fx.cleanCopy(page);

      if (lbToast.act === 'Open collection') {
        await page.click('#toast .toast-act');
        await until(async () => page.evaluate(() => location.pathname === '/playlist/c-lb1'), 'navigate to imported LB collection');
        check(true, `${cfg.tag}: Open collection navigates directly to /playlist/c-lb1`);
      }

      // Missing playlist.summary falls back cleanly without crashing; failed import keeps focus
      await fx.go(page, cfg.mobile ? '/settings' : '/settings/accounts');
      if (cfg.mobile) {
        await page.waitForSelector('[data-stab="accounts"]', { timeout: 5000 });
        await page.click('[data-stab="accounts"]');
      }
      await page.waitForSelector('[data-lbpl="lb2"]', { timeout: 5000 });
      lbMode = 'nosummary';
      let gate2 = new Promise((res) => { lbImportStarted = res; });
      await page.focus('[data-lbpl="lb2"]');
      await page.keyboard.press('Enter');
      await Promise.race([gate2, sleep(5000).then(() => { throw new Error('lb2 nosummary import did not start'); })]);
      holdDone();
      await until(async () => page.evaluate(() => /Imported “Exploration Mix”: 2 songs/.test(document.querySelector('#toast')?.textContent || '')), 'LB nosummary toast');
      const noSumFocused = await page.evaluate(() => document.activeElement?.dataset?.lbpl === 'lb2');
      check(noSumFocused, `${cfg.tag}: LB import without summary falls back to playlist name and keeps focus`);

      lbMode = 'fail';
      let gate3 = new Promise((res) => { lbImportStarted = res; });
      await page.focus('[data-lbpl="lb2"]');
      await page.keyboard.press('Enter');
      await Promise.race([gate3, sleep(5000).then(() => { throw new Error('lb2 fail import did not start'); })]);
      holdDone();
      await until(async () => page.evaluate(() => {
        const t = document.querySelector('#toast');
        return !!t && t.classList.contains('error') && /no songs to import/.test(t.textContent || '');
      }), 'LB failed toast');
      const failFocused = await page.evaluate(() => document.activeElement?.dataset?.lbpl === 'lb2');
      check(failFocused, `${cfg.tag}: failed LB import keeps focus on Import button`);

      // Music services import (TIDAL) -> Open collection in 1 tap
      await fx.go(page, cfg.mobile ? '/settings' : '/settings/services?source=tidal');
      if (cfg.mobile) {
        await page.waitForSelector('[data-stab="services"]', { timeout: 5000 });
        await page.click('[data-stab="services"]');
        await page.waitForSelector('details[data-svc="tidal"] > summary', { timeout: 5000 });
        await page.click('details[data-svc="tidal"] > summary');
      }
      await page.waitForSelector('[data-tpl="tp1"]', { timeout: 5000 });
      await page.click('[data-tpl="tp1"]');
      await page.waitForSelector('dialog[open] button.primary', { timeout: 5000 });
      await page.click('dialog[open] button.primary');
      await until(async () => page.evaluate(() => /Imported “TIDAL Chill Mix”/.test(document.querySelector('#toast')?.textContent || '')), 'TIDAL import toast');
      const tdAct = await page.evaluate(() => document.querySelector('#toast .toast-act')?.textContent || '');
      check(tdAct === 'Open collection', `${cfg.tag}: service import toast offers Open collection (${JSON.stringify(tdAct)})`);
      await page.screenshot({ path: path.join(SHOTS, `service-toast-${cfg.tag}.png`) });
      if (tdAct === 'Open collection') {
        await page.click('#toast .toast-act');
        await until(async () => page.evaluate(() => location.pathname === '/playlist/c-td1'), 'navigate to imported TIDAL collection');
        check(true, `${cfg.tag}: service Open collection navigates directly to /playlist/c-td1`);
      }

      // Jellyfin / OpenSubsonic server playlist import -> Open collection in 1 tap
      await fx.go(page, cfg.mobile ? '/settings' : '/settings/services?source=jellyfin');
      if (cfg.mobile) {
        await page.waitForSelector('[data-stab="services"]', { timeout: 5000 });
        await page.click('[data-stab="services"]');
        await page.waitForSelector('details[data-svc="jellyfin"] > summary', { timeout: 5000 });
        await page.click('details[data-svc="jellyfin"] > summary');
      }
      await page.waitForSelector('[data-jfpl="jf1"]', { timeout: 5000 });
      await page.click('[data-jfpl="jf1"]');
      await until(async () => page.evaluate(() => /Imported “JF Late Night”/.test(document.querySelector('#toast')?.textContent || '')), 'Jellyfin import toast');
      const jfAct = await page.evaluate(() => document.querySelector('#toast .toast-act')?.textContent || '');
      check(jfAct === 'Open collection', `${cfg.tag}: Jellyfin import toast offers Open collection (${JSON.stringify(jfAct)})`);
      if (jfAct === 'Open collection') {
        await page.click('#toast .toast-act');
        await until(async () => page.evaluate(() => location.pathname === '/playlist/c-jf1'), 'navigate to imported Jellyfin collection');
        check(true, `${cfg.tag}: Jellyfin Open collection navigates directly to /playlist/c-jf1`);
      }

      check(!state.errors.length, `${cfg.tag}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 2. Phone mode #psfiles concise description (no duplicate sentence)
    const pmFx = {
      '/info': { body: { name: 'Fixture phone', mode: 'phone', offline: false, capabilities: ['tags', 'bookmarks', 'collections', 'homeserver-files'], library: { tracks: 1, albums: 1, artists: 1, files: 0, missing_files: 0 } } },
      '/phone/storage': { body: { on: true, bundled: true, total: 1, uploaded: 1, cant: 0 } },
    };
    const { context, page } = await fx.create(browser, 360, { height: 740, mobile: true, fixtures: pmFx });
    await fx.go(page, '/settings');
    await page.waitForSelector('[data-stab="accounts"]', { timeout: 5000 });
    await page.click('[data-stab="accounts"]');
    await page.waitForSelector('#psfiles', { timeout: 5000 });
    const psText = await page.locator('#phonestore .set-help').textContent();
    check(!/keeps private copies on your Pubky homeserver/i.test(psText), `phone mode #psfiles drops duplicate sentence (${JSON.stringify(psText)})`);
    check(/On by default\./.test(psText), `phone mode #psfiles keeps "On by default." (${JSON.stringify(psText)})`);
    await fx.cleanCopy(page);
    await context.close();

    console.log(failed ? `${failed} checks failed` : 'service import open checks passed');
    if (failed) process.exit(1);
  } finally {
    await browser.close();
  }
})();
