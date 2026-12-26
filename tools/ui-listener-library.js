// A listener's own bookmarks and sign-ins (TASK-listener-personal-library-1104):
//   * a listener sees Favourites and the hearts; before their homeserver is connected the page
//     asks them to connect it (one Pubky Ring approval), and a heart that needs it opens that
//     (choosing "Not now" there leaves the heart as it was);
//   * connected: their own bookmarks; lost (revoked in Ring): the node's copy and "Approve again";
//     changes waiting on the node say so;
//   * Settings › You: My homeserver (connect, disconnect), My streaming accounts (their own
//     sign-ins, never the node's apps), and no "your own come in a later version";
//   * the owner's pages are as they were.
// The node's /v1/me, /v1/bookmarks (/favourites), /v1/me/homeserver… and /v1/me/services are
// mocked here (pm-api's tests/listener_library.rs covers them against a fake homeserver).
//   node tools/ui-listener-library.js <api token> <node URL> [screenshot dir]
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const TOKEN = process.argv[2] || 'ci-token';
const BASE = process.argv[3] || 'http://127.0.0.1:7788';
const OUT = process.argv[4] || null;
const ANN = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4" width="120" height="120"><rect width="4" height="4" fill="#fff"/><rect width="2" height="2" fill="#000"/></svg>';

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 820, 390]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', colorScheme: 'dark', hasTouch: width < 1100 });
      await ctx.addInitScript((t) => { localStorage.setItem('pm.token', t); localStorage.setItem('pm.zone', 'browser'); HTMLMediaElement.prototype.play = async function () {}; }, TOKEN);
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(e.message));
      const shot = async (name) => { if (OUT) { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot({ path: path.join(OUT, `${width}-${name}.png`) }); } };
      // ---- the mocked node: Ann, a listener ----
      let listener = true; let hs = { connected: false, lost: false, pending: 0, stale: false }; let mine = []; let polls = 0; let refuse = null;
      const writes = [];
      await page.route(/\/v1\/me(\?.*)?$/, (r) => (listener ? r.fulfill({ json: { role: 'listener', key: ANN, zones: null } }) : r.fallback()));
      await page.route(/\/v1\/(bookmarks|favourites)(\?.*)?$/, (r) => {
        if (!listener) return r.fallback();
        const req = r.request(); const m = req.method();
        if (m === 'GET') return r.fulfill({ json: { tracks: [], albums: [], artists: [], other: mine.slice(), posts: [], uris: mine.slice(), homeserver: hs } });
        if (!hs.connected || hs.lost || refuse) { writes.push({ m, refused: true }); return r.fulfill({ status: 409, json: { error: 'Connect your homeserver first', needs_connect: true, lost: hs.lost } }); }
        const uri = m === 'PUT' ? req.postDataJSON().uri : new URL(req.url()).searchParams.get('uri');
        writes.push({ m, uri });
        mine = mine.filter((u) => u !== uri); if (m === 'PUT') mine.push(uri);
        return r.fulfill({ json: { uri, bookmarked: m === 'PUT', favourite: m === 'PUT', ...(hs.pending ? { pending: true } : {}) } });
      });
      await page.route(/\/v1\/me\/homeserver(\?.*)?$/, (r) => { if (r.request().method() === 'DELETE') { hs = { ...hs, connected: false }; writes.push({ m: 'DISCONNECT' }); } return r.fulfill({ json: hs }); });
      await page.route(/\/v1\/me\/homeserver\/connect$/, (r) => { polls = 0; return r.fulfill({ json: { id: 'c1', url: 'pubkyauth:///?caps=/priv/social/v1/bookmarks/:rw', qr_svg: QR } }); });
      await page.route(/\/v1\/me\/homeserver\/connect\/poll\?/, (r) => { polls += 1; if (polls < 2) return r.fulfill({ json: { state: 'pending' } }); hs = { connected: true, lost: false, pending: 0, stale: false }; return r.fulfill({ json: { state: 'ok' } }); });
      await page.route(/\/v1\/me\/services$/, (r) => (listener ? r.fulfill({ json: [
        { source: 'tidal', name: 'TIDAL', connected: false, available: true, setup: '/v1/sources/tidal/signin' },
        { source: 'qobuz', name: 'Qobuz', connected: false, available: true, setup: '/v1/sources/qobuz/signin' },
        { source: 'spotify', name: 'Spotify', connected: true, user: 'ann-spot', way: 'app', available: true, setup: '/v1/sources/spotify/signin' }] }) : r.fallback()));
      await page.route(/\/v1\/sources\/tidal\/signin$/, (r) => (listener && r.request().method() === 'GET' ? r.fulfill({ json: { source: 'tidal', chosen: 'own-device', in_use: null, ways: [
        { id: 'app', label: 'TIDAL’s own sign-in', available: true }, { id: 'device', label: 'A device code', available: true, recommended: true }, { id: 'own-device', label: 'A device client of your own', available: true }],
        details: { unofficial: { client_from: null }, status: { signed_in: false } }, imports: [], places: [] } }) : r.fallback()));
      // Qobuz: their own account, signed in on Qobuz's page (the node finds Qobuz's app itself)
      await page.route(/\/v1\/sources\/qobuz\/unofficial$/, (r) => (listener && r.request().method() === 'GET' ? r.fulfill({ json: { signed_in: false, enabled: false, quality: 'max', hires: false } }) : r.fallback()));
      await page.route(/\/v1\/sources\/spotify\/signin$/, (r) => (listener && r.request().method() === 'GET' ? r.fulfill({ json: { source: 'spotify', chosen: 'app', in_use: null, ways: [{ id: 'app', label: 'Spotify’s own sign-in', available: true, recommended: true }],
        details: { status: { configured: true, signed_in: false, app_from: 'settings', client_id: 'nodesclientid0123', redirect_uri: 'http://node.example/v1/sources/spotify/callback' }, librespot: {} }, imports: [], places: [] } }) : r.fallback()));
      const go = async (p) => { await page.goto(BASE + p); await page.locator('#main h1, #main h2').locator('visible=true').first().waitFor({ timeout: 20000 }); await sleep(400); };

      // ---- not connected: Favourites asks to connect ----
      await go('/favourites');
      assert.ok(await page.locator('#main').innerText().then((t) => /Bookmarks/.test(t)), 'a listener has Bookmarks (not sent to Albums)');
      assert.match(await page.locator('#hsnote').innerText(), /own homeserver/);
      await shot('bookmarks-connect');
      // Connect: the Ring QR, the link, then theirs
      await page.locator('[data-hsconnect]').click();
      const dlg = page.locator('dialog.dialog');
      await dlg.locator('.qr svg').waitFor();
      assert.match(await dlg.locator('a.btn').getAttribute('href'), /^pubkyauth:/);
      await shot('connect-dialog');
      await dlg.waitFor({ state: 'detached', timeout: 10000 });
      await page.locator('#main h1, #main h2').first().waitFor(); await sleep(500);
      assert.equal(await page.locator('#hsnote').count(), 0, 'connected, nothing to say');
      // ---- a heart on a song page is theirs ----
      await go('/song/lib-1');
      const heart = page.locator('#ifav');
      assert.ok(await heart.isVisible(), 'the heart is there for a listener');
      await heart.click(); await sleep(500);
      assert.ok(writes.some((w) => w.m === 'PUT' && !w.refused), JSON.stringify(writes));
      // Revoked in Ring: the heart opens "Approve this node again"
      hs = { ...hs, lost: true };
      await go('/song/lib-1');
      await page.locator('#ifav').click();
      await page.locator('dialog.dialog h2').filter({ hasText: /Approve this node again/ }).waitFor();
      await page.locator('[data-hsclose]').click(); await sleep(200);
      // "Not now" on a song row's heart: the heart stays as it was and nothing is saved
      await go('/tracks');
      const rowHeart = page.locator('#main .track [data-act="fav"]').first();
      await rowHeart.waitFor({ state: 'attached' });
      const wasOn = await rowHeart.evaluate((b) => b.classList.contains('on'));
      const saved = writes.filter((w) => !w.refused).length;
      await rowHeart.evaluate((b) => b.click());
      await page.locator('dialog.dialog h2').filter({ hasText: /Approve this node again/ }).waitFor();
      await page.locator('[data-hsclose]').click(); await sleep(400);
      assert.equal(await rowHeart.evaluate((b) => b.classList.contains('on')), wasOn, 'cancelling the dialog leaves the heart as it was');
      assert.equal(writes.filter((w) => !w.refused).length, saved, 'cancelling the dialog saves nothing');
      await go('/favourites');
      assert.match(await page.locator('#hsnote').innerText(), /no longer lets this node in/);
      await shot('bookmarks-lost');
      hs = { connected: true, lost: false, pending: 2, stale: false };
      await go('/favourites');
      assert.match(await page.locator('#hsnote').innerText(), /2 changes wait on this node/);

      // ---- Settings › Account & Music services ----
      hs = { connected: true, lost: false, pending: 0, stale: false };
      await go('/settings/accounts');
      const txt = await page.locator('#main').innerText();
      assert.doesNotMatch(txt, /later version/, 'the old promise is gone');
      assert.match(txt, /My homeserver/); assert.match(txt, /Connected: your bookmarks are kept there/);
      assert.doesNotMatch(txt, /Service apps|Device client ID|App ID and secret/, 'never the node’s own apps');
      await go('/settings/services'); await page.locator('#servicesbox details[data-svc]').first().waitFor();
      const svcTxt = await page.locator('#main').innerText();
      assert.match(svcTxt, /My streaming accounts/i); assert.match(svcTxt, /Signed in as ann-spot/); assert.match(svcTxt, /Qobuz[\s\S]*Not signed in/);
      assert.doesNotMatch(svcTxt, /Service apps|Device client ID|App ID and secret/, 'never the node’s own apps');
      await shot('settings-listener');
      // TIDAL: their own sign-in (one action, the rest under Other ways); the node's device client is
      // the owner's to set, so no device client way at all for a listener
      await page.locator('details[data-svc="tidal"] > summary').click();
      await page.locator('details[data-svc="tidal"] [data-sg="action"], details[data-svc="tidal"] [data-sg="none"]').first().waitFor();
      assert.match(await page.locator('details[data-svc="tidal"]').innerText(), /Sign in with a code/);
      assert.equal(await page.locator('#tfclient').count(), 0, 'no device client form for a listener');
      assert.doesNotMatch(await page.locator('details[data-svc="tidal"]').textContent(), /device client/i, 'no device client way for a listener, also under Other ways');
      await shot('settings-tidal');
      // Spotify: their own sign-in; the node's app (its client id, Change, Forget) stays the owner's
      await page.locator('details[data-svc="spotify"] > summary').click();
      await page.locator('details[data-svc="spotify"] #spotin').waitFor();
      const sp = await page.locator('details[data-svc="spotify"]').innerText();
      assert.doesNotMatch(sp, /nodesclientid0123|Your Spotify app/, 'never the node’s Spotify app');
      assert.equal(await page.locator('details[data-svc="spotify"] #spotapp, details[data-svc="spotify"] #spotappchange').count(), 0);
      // Qobuz: the browser sign-in button for their own account, no app ID or secret (the node's)
      await page.locator('details[data-svc="qobuz"] > summary').click();
      await page.locator('details[data-svc="qobuz"] #qbin').waitFor();
      assert.equal(await page.locator('details[data-svc="qobuz"] #qbapp, details[data-svc="qobuz"] input[name="secret"], details[data-svc="qobuz"] input[type="password"]').count(), 0, 'never the node’s Qobuz app');
      await shot('settings-qobuz');
      // Disconnect
      // (the page says so once the node answers and it is drawn again: wait for the words, up to
      // 10 s, not a fixed time a slow runner can outlast; a locator, as the node's page allows no
      // eval for waitForFunction)
      // ---- Disconnect (back on Account) ----
      await go('/settings/accounts');
      await page.locator('#hsoff').click();
      await page.locator('#main').getByText(/Not connected/).first().waitFor({ timeout: 10000 }).catch(() => {});
      assert.ok(writes.some((w) => w.m === 'DISCONNECT'));
      assert.match(await page.locator('#main').innerText(), /Not connected/);
      if (width < 1100) {
        const hOn = await page.locator('#hson').first().evaluate((e) => e.getBoundingClientRect().height);
        assert.ok(hOn >= 40, `#hson is 40 px to touch at ${width} (${hOn})`);
        await go('/settings/services');
        const hSvc = await page.locator('details[data-svc] > summary').first().evaluate((e) => e.getBoundingClientRect().height);
        assert.ok(hSvc >= 40, `details[data-svc] > summary is 40 px to touch at ${width} (${hSvc})`);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0, `no sideways scroll at ${width}`);

      // ---- the owner's pages are as they were ----
      listener = false;
      await go('/settings');
      assert.doesNotMatch(await page.locator("#main").innerText(), /My homeserver|My streaming accounts/i);
      await go('/settings/services'); await page.locator('#servicesbox #svc-list, #servicesbox p.muted').first().waitFor();
      assert.doesNotMatch(await page.locator("#main").innerText(), /My homeserver|My streaming accounts/i);
      await go('/favourites');
      assert.equal(await page.locator('#hsnote').count(), 0);
      await shot('owner-bookmarks');

      assert.deepEqual(errors, []);
      await ctx.close();
      console.log(`ok ${width}: listener bookmarks (connect, lost, pending), hearts, Settings › You, owner unchanged`);
    }
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
