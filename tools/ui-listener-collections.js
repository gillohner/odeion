// A listener's own collections (TASK-listener-personal-library-1104 PR 2, updated for
// same-everywhere-1227 PR 1):
//   * a listener has Collections (no longer sent to Albums), including Smart collections;
//     before their homeserver is connected (or when an older grant lacks prefs.json), a change
//     that needs it opens the Pubky Ring dialog;
//   * connected: their own hand-made collections, From the queue…, and Smart collections made,
//     opened, edited, shared on their homeserver (the link is theirs), plus "Add to collection…"
//     in a menu; lost (revoked in Ring): "Approve this node again";
//   * none of the owner's: no imports, Play from orders or pins;
//   * the owner's pages are as they were.
// The node's /v1/me, /v1/me/homeserver… and /v1/playlists… are mocked here (pm-api's
// tests/listener_collections.rs covers them against a fake homeserver).
//   node tools/ui-listener-collections.js <api token> <node URL> [screenshot dir]
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const TOKEN = process.argv[2] || 'ci-token';
const BASE = process.argv[3] || 'http://127.0.0.1:7788';
const OUT = process.argv[4] || null;
const ANN = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const ID = '0034A0Z1Y2X3W';
const RELEASE = 'https://musicbrainz.org/release/833f00e1-781f-4edd-90e4-e52712618862';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4" width="120" height="120"><rect width="4" height="4" fill="#fff"/><rect width="2" height="2" fill="#000"/></svg>';

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 820, 390]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', colorScheme: 'dark', hasTouch: width < 1100 });
      // What Copy link copies is kept for the checks
      await ctx.addInitScript((t) => { localStorage.setItem('pm.token', t); localStorage.setItem('pm.zone', 'browser'); HTMLMediaElement.prototype.play = async function () {}; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (x) => { window.copied = x; } }, configurable: true }); }, TOKEN);
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(e.message));
      const shot = async (name) => { if (OUT) { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot({ path: path.join(OUT, `${width}-${name}.png`) }); } };
      // ---- the mocked node: Ann, a listener, and her collections ----
      let listener = true; let hs = { connected: false, lost: false, pending: 0, stale: false }; let polls = 0;
      let mine = []; let smarts = []; const asked = [];
      const summary = (c) => ({ id: c.id, name: c.name, items: c.items.length, created_at: 1, updated_at: 2, visibility: c.public ? 'public' : 'private', synced: !hs.pending, covers: [], layout: 'list', tracks_only: true });
      const detail = (c) => ({ summary: summary(c), playlist: { name: c.name, items: c.items.map((uri) => ({ uri, added_at: 1 })), created_at: 1, updated_at: 2 }, tracks: c.items.map(() => null), entries: c.items.map((uri, index) => (uri === RELEASE ? { index, uri, kind: 'album', added_at: 1, album: { id: 7, title: 'Lists', album_artist: 'Tester' } } : { index, uri, kind: 'track', added_at: 1 })), local_tracks: [] });
      const refused = (r) => r.fulfill({ status: 409, json: { error: 'Connect your homeserver first', needs_connect: true, lost: hs.lost } });
      await page.route(/\/v1\/me(\?.*)?$/, (r) => (listener ? r.fulfill({ json: { role: 'listener', key: ANN, can: ['artwork', 'session', 'library', 'zone_list', 'zone_use', 'collections', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in'], zones: null } }) : r.fallback()));
      await page.route(/\/v1\/me\/homeserver(\?.*)?$/, (r) => r.fulfill({ json: hs }));
      await page.route(/\/v1\/me\/homeserver\/connect$/, (r) => { polls = 0; return r.fulfill({ json: { id: 'c1', url: 'pubkyauth:///?caps=/priv/social/v1/posts/:rw,/priv/pubky.music/prefs.json:rw', qr_svg: QR } }); });
      await page.route(/\/v1\/me\/homeserver\/connect\/poll\?/, (r) => { polls += 1; if (polls < 2) return r.fulfill({ json: { state: 'pending' } }); hs = { connected: true, lost: false, pending: 0, stale: false }; return r.fulfill({ json: { state: 'ok' } }); });
      // The library has that album: one song
      await page.route(/\/v1\/library\/albums\/7\/tracks$/, (r) => r.fulfill({ json: { tracks: [{ id: 70, title: 'Album song', artists: [{ id: 1, name: 'Tester' }], album: { id: 7, title: 'Lists' }, duration_ms: 1000 }] } }));
      await page.route(/\/v1\/(playlists|collections|smart)(\/.*)?(\?.*)?$/, (r) => {
        if (!listener) return r.fallback();
        const req = r.request(); const m = req.method(); const u = new URL(req.url()).pathname.replace(/^\/v1/, '');
        asked.push(`${m} ${u}`);
        if (m === 'GET' && u === '/playlists') return r.fulfill({ json: hs.connected ? mine.map(summary) : [] });
        if (m === 'GET' && u === '/smart') return r.fulfill({ json: hs.connected ? smarts : [] });
        if (/play-from|\/order|\/source|import/.test(u)) return r.fulfill({ status: 403, json: { error: 'Not for listeners: that is the owner’s' } });
        if (u === '/smart/preview') return r.fulfill({ json: { matched: 0, tracks: [], items: [] } });
        if (!hs.connected || hs.lost) return refused(r);
        if (m === 'POST' && u === '/smart') { const b = req.postDataJSON(); const n = { id: 'sm1', ...b }; smarts.push(n); return r.fulfill({ json: n }); }
        if (u.startsWith('/smart/')) {
          const sm = smarts.find((x) => u.startsWith(`/smart/${x.id}`));
          if (!sm) return r.fulfill({ status: 404, json: { error: 'no smart collection' } });
          if (u.endsWith('/tracks')) return r.fulfill({ json: { playlist: sm, matched: 0, tracks: [], items: [] } });
          if (u.endsWith('/suggestions')) return r.fulfill({ json: { items: [], total: 0, offset: 0, has_more: false } });
          if (m === 'PUT') { Object.assign(sm, req.postDataJSON()); return r.fulfill({ json: sm }); }
          if (m === 'GET') return r.fulfill({ json: sm });
          return r.fulfill({ json: sm });
        }
        if (m === 'POST' && u === '/playlists/from-queue') { const b = req.postDataJSON(); const n = { id: 'fq1', name: b.name || 'Queue', items: b.uris || [], public: false }; mine.push(n); return r.fulfill({ json: { playlist: detail(n), skipped: [] } }); }
        const c = mine.find((x) => u.startsWith(`/playlists/${x.id}`));
        if (m === 'GET') return c ? r.fulfill({ json: detail(c) }) : r.fulfill({ status: 404, json: { error: 'no collection' } });
        if (m === 'POST' && u === '/playlists') { const b = req.postDataJSON(); const n = { id: ID, name: b.name, items: b.uris || [], public: false }; mine.push(n); return r.fulfill({ json: detail(n) }); }
        if (!c) return r.fulfill({ status: 404, json: { error: 'no collection' } });
        if (m === 'PUT' && u.endsWith('/visibility')) { c.public = req.postDataJSON().public; return r.fulfill({ json: detail(c) }); }
        if (m === 'PUT') { const b = req.postDataJSON(); if (b.name) c.name = b.name; return r.fulfill({ json: detail(c) }); }
        if (m === 'POST' && u.endsWith('/items')) { c.items.push(...(req.postDataJSON().uris || [])); return r.fulfill({ json: detail(c) }); }
        return r.fulfill({ json: detail(c) });
      });
      const go = async (p) => { await page.goto(BASE + p); await page.locator('#main h1, #main h2').first().waitFor({ timeout: 20000 }); await sleep(400); };
      const main = () => page.locator('#main').innerText();

      // ---- not connected: Playlists asks to connect; Smart collections shown without ambush ----
      await go('/playlists');
      assert.match(await main(), /Collections/, 'a listener has Collections (not sent to Albums)');
      assert.match(await page.locator('#hsnote').innerText(), /collections are kept on your own homeserver/);
      assert.match(await main(), /Smart collections/, 'smart collections section available to listener');
      assert.doesNotMatch(await main(), /Import M3U/, 'imports stay the owner’s');
      assert.ok(asked.some((a) => a === 'GET /smart'), 'smart collections are loaded cleanly without 409');
      await shot('collections-connect');
      // Creating one before connecting opens the Ring dialog; approved, it goes again
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From tags' }).waitFor();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).waitFor();
      assert.equal(await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Import M3U' }).count(), 0);
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
      await page.locator('dialog.dialog input').fill('Road trip');
      await page.locator('dialog.dialog button.primary').click();
      const dlg = page.locator('dialog.dialog h2').filter({ hasText: /Connect your homeserver/ });
      await dlg.waitFor();
      await page.locator('dialog.dialog .qr svg').waitFor();
      await dlg.waitFor({ state: 'detached', timeout: 10000 });
      await page.locator('#plplay').waitFor({ timeout: 5000 });
      assert.equal(mine.length, 1, 'created once connected');
      await go('/playlists');
      await page.locator('[data-pl]').first().waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#hsnote').count(), 0, 'connected, nothing to say');
      assert.match(await page.locator('[data-pl]').first().innerText(), /Road trip/i);
      assert.doesNotMatch(await page.locator('[data-pl]').first().innerText(), /waiting|not synced/i, 'synced collection must not show not synced yet');
      await shot('collections-list');
      // Its row's Play, in this browser: what the library has of it, never the owner's play-from
      await page.locator('[data-plplay]').first().click(); await sleep(600);
      assert.ok(!asked.some((x) => /play-from/.test(x)), `no play-from: ${asked.join(', ')}`);
      assert.match(await page.locator('#toast').innerText(), /None of its songs is in this library/);
      // With a library album in it: its songs play here, as on a zone
      mine[0].items.push(RELEASE);
      const albumSong = page.waitForRequest((q) => /\/v1\/library\/history$/.test(q.url()) && /"track_id":70\b/.test(q.postData() || ''), { timeout: 5000 });
      await page.locator('[data-plplay]').first().click();
      await albumSong;
      mine[0].items = [SONG]; // (a song in it: an empty collection has nothing to add to another one)

      // ---- her collection's page: hers to change and share, nothing of the owner's ----
      await page.locator('[data-pl] .t').first().click();
      await page.locator('#plshare').waitFor();
      await sleep(300);
      let txt = await main();
      assert.match(txt, /on your homeserver/);
      assert.equal(await page.locator('#plorder, #plorderopen, .pfnote, [data-psrc]').count(), 0, 'no Play from orders or pins');
      assert.ok(!asked.some((a) => /play-from/.test(a)), 'play-from (the owner’s) isn’t asked');
      await page.locator('#plshare').click();
      const share = page.locator('dialog.dialog');
      assert.match(await share.innerText(), /A public copy goes to your homeserver: the songs/);
      await share.locator('button', { hasText: 'Share' }).click();
      await page.locator('#plshare[aria-pressed="true"]').waitFor();
      await page.locator('#plshare').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Copy Pubky link' }).click(); await sleep(300);
      assert.match(await page.evaluate(() => window.copied), new RegExp(`^pubky://${ANN}/pub/social/v1/posts/${ID}$`), 'the link is on her homeserver');
      await shot('collection-shared');
      // Her ⋯ menu offers Add to playlist… (no longer hidden for listeners)
      await page.locator('#plmore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }).first().waitFor();
      await page.keyboard.press('Escape'); await sleep(200);
      // Revoked in Ring: a change opens "Approve this node again"
      hs = { ...hs, lost: true };
      await page.locator('#plmore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Rename…' }).first().click();
      const ren = page.locator('dialog.dialog');
      await ren.locator('input').fill('Road trip 26');
      await ren.locator('button', { hasText: 'Save' }).click();
      await page.locator('dialog.dialog h2').filter({ hasText: /Approve this node again/ }).waitFor();
      await shot('collection-lost');
      await page.locator('[data-hsclose]').click(); await sleep(300);
      await go('/playlists');
      assert.match(await page.locator('#hsnote').innerText(), /no longer lets this node in/);
      hs = { connected: true, lost: false, pending: 1, stale: false };
      await go('/playlists');
      assert.match(await page.locator('#hsnote').innerText(), /1 change waits on this node/);
      assert.match(await page.locator('[data-pl]').first().innerText(), /not synced yet/i);
      if (width < 1100) {
        for (const sel of ['#plnew', '[data-plplay]']) {
          const h = await page.locator(sel).first().evaluate((e) => e.getBoundingClientRect().height);
          assert.ok(h >= 40, `${sel} is 40 px to touch at ${width} (${h})`);
        }
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0, `no sideways scroll at ${width}`);

      // Smart collection: create and open as listener
      await page.locator('#smartnew').click();
      await page.locator('#smname').waitFor();
      await page.fill('#smname', 'Ann Dub');
      await page.fill('#smtagq', 'dub');
      await page.press('#smtagq', 'Enter');
      await page.locator('#smsave').click();
      await page.locator('#smedit').waitFor({ timeout: 5000 });
      assert.equal(smarts.length, 1, 'listener smart collection created');
      await shot('smart-detail');
      await go('/playlists');
      await page.locator('[data-smart="sm1"]').waitFor({ timeout: 5000 });
      // ---- the owner's pages are as they were ----
      listener = false;
      await go('/playlists');
      txt = await main();
      assert.match(txt, /Smart collections/);
      await page.locator('#plnew').click();
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Import M3U' }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#hsnote').count(), 0);
      await shot('owner-playlists');

      assert.deepEqual(errors, []);
      await ctx.close();
      console.log(`ok ${width}: listener collections (connect, create, share, lost, pending), none of the owner's, owner unchanged`);
    }
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
