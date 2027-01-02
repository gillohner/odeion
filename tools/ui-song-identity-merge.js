// Song identity PR 1 UI verification:
// - Smart collection / Tag page / Bookmarks: one merged row per song, winner in play order
//   (badge, cover, album), others listed in menu › Sources…, joined tags/bookmarks, multi-entry
//   tag & bookmark removal (reporting when one fails), progressive merge without jumping under
//   a held finger/scroll, and hand-made collection Add warning ("already in it", the toast "… again") keeping duplicates.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-song-identity-merge.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/song-identity-merge-shots');
fs.mkdirSync(shots, { recursive: true });

const U_TIDAL = 'https://tidal.com/track/101';
const U_QOBUZ = 'https://open.qobuz.com/track/201';
const U_REMIX = 'https://tidal.com/track/102';
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0W8AAAAASUVORK5CYII=', 'base64');

async function runAt(browser, width, opts = {}) {
  const tagDeleted = [];
  const favDeleted = [];
  const favAdded = [];
  const favQueries = [];
  const playlistsPosted = [];
  const libTrackGets = [];
  let smartFetch = 0;
  let smart2Fetch = 0;
  let pfFetch = 0;
  let shPfFetch = 0;
  let failTidalTagOnce = true;

  const mergedRow = {
    uri: U_QOBUZ,
    page: U_QOBUZ,
    title: 'Dawn Song',
    artist: 'Same Artist',
    album: 'Complete Album',
    image: '/v1/library/albums/7/cover',
    duration_ms: 200000,
    stream_uri: 'qobuz:track:201',
    plays_from: { service: 'qobuz', kind: 'track', id: '201', label: 'Qobuz', url: U_QOBUZ, mode: 'full' },
    sources: [
      { service: 'qobuz', name: 'Qobuz', url: U_QOBUZ, stream_uri: 'qobuz:track:201', label: 'Qobuz', mode: 'full', available: true, chosen: true },
      { service: 'tidal', name: 'TIDAL', url: U_TIDAL, stream_uri: 'tidal:track:101', label: 'TIDAL', mode: 'full', available: true, chosen: false },
      { service: 'library', name: 'Your library', track_id: 99, label: 'Your library', mode: 'full', available: true, chosen: false },
    ],
    tags: ['night', 'chill'],
    entry_uris: [U_QOBUZ, U_TIDAL],
    tagged_by: [{ key: 'a', name: 'Ann', labels: ['night'] }],
  };
  const remixRow = {
    uri: U_REMIX,
    page: U_REMIX,
    title: 'Dawn Song',
    artist: 'Same Artist',
    album: 'Club Mixes',
    duration_ms: 210000,
    stream_uri: 'tidal:track:102',
    plays_from: { service: 'tidal', kind: 'track', id: '102', label: 'TIDAL', url: U_REMIX, mode: 'full' },
    sources: [
      { service: 'tidal', name: 'TIDAL', url: U_REMIX, stream_uri: 'tidal:track:102', label: 'TIDAL', mode: 'full', available: true, chosen: true },
    ],
    tags: ['night'],
    entry_uris: [U_REMIX],
  };

  let ownedTags = {
    [U_QOBUZ]: [{ uri: U_QOBUZ, label: 'night', created_at: 1, synced: true }],
    [U_TIDAL]: [{ uri: U_TIDAL, label: 'chill', created_at: 2, synced: true }, { uri: U_TIDAL, label: 'night', created_at: 3, synced: true }],
  };
  let favSet = [U_QOBUZ, U_TIDAL];
  let releaseSmart2 = null;
  const smart2Gate = new Promise((r) => { releaseSmart2 = r; });
  let releaseSm2Poll2 = null;
  let sm2Poll2Started = null;
  const sm2Poll2Gate = new Promise((r) => { releaseSm2Poll2 = r; });
  const sm2Poll2Wait = new Promise((r) => { sm2Poll2Started = r; });
  let releaseDescribe = null;
  let describeStarted = null;
  const describeGate = new Promise((r) => { releaseDescribe = r; });
  const describeWait = new Promise((r) => { describeStarted = r; });

  const fixtures = {
    '/play-order': { body: { order: ['qobuz', 'tidal', 'library'], services: [{ id: 'qobuz', name: 'Qobuz' }, { id: 'tidal', name: 'TIDAL' }] } },
    '/smart': { body: [
      { id: 'sm1', name: 'Night Mix', reach: 'me', tags: ['night'], match: 'any', items: 2 },
      { id: 'sm2', name: 'Pending Hero Mix', reach: 'me', tags: ['night'], match: 'any', items: 2 },
    ] },
    '/playlists': { body: [{ id: 'p1', name: 'Hand Mix', items: 1, updated_at: 100, visibility: 'private', synced: true, already_has: true }] },
    '/home/tag': { body: { section: 'tag', items: [
      { ...mergedRow, in_library: { id: 99, title: 'Dawn Song', artists: [{ id: 1, name: 'Same Artist' }], album: { id: 7, title: 'Library Rip' } }, kind: 'track', site: 'Qobuz', also_on: [{ source: 'tidal', id: '101', label: 'TIDAL', url: U_TIDAL }] },
      { ...remixRow, kind: 'track', site: 'TIDAL', also_on: [] },
    ], tags: [] } },
  };

  const { page, context } = await fx.create(browser, width, { ...opts, favs: favSet, fixtures });
  await page.route('**/*', async (route, req) => {
    const u = new URL(req.url());
    if (u.origin !== 'http://odeion-fixture.test' || !u.pathname.startsWith('/v1/')) return route.fallback();
    const p = u.pathname.slice(3);
    if (p === '/smart/sm1/tracks') {
      smartFetch += 1;
      if (smartFetch === 1) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
          playlist: { id: 'sm1', name: 'Night Mix', reach: 'me', tags: ['night'], match: 'any' },
          matched: 3,
          identity_pending: true,
          tracks: [],
          items: [
            { ...mergedRow, uri: U_TIDAL, page: U_TIDAL, plays_from: mergedRow.sources[1], sources: [mergedRow.sources[1]], entry_uris: [U_TIDAL] },
            { ...mergedRow, entry_uris: [U_QOBUZ], sources: [mergedRow.sources[0]] },
            remixRow,
          ],
        }) });
      }
      await smart2Gate;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        playlist: { id: 'sm1', name: 'Night Mix', reach: 'me', tags: ['night'], match: 'any' },
        matched: 2,
        identity_pending: false,
        tracks: [],
        items: [mergedRow, remixRow],
      }) });
    }
    if (p === '/smart/sm2/tracks') {
      smart2Fetch += 1;
      if (smart2Fetch === 1) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
          playlist: { id: 'sm2', name: 'Pending Hero Mix', reach: 'me', tags: ['night'], match: 'any' },
          matched: 2,
          identity_pending: true,
          tracks: [],
          items: [
            { ...mergedRow, image: null, stream_uri: null, plays_from: null, sources: [{ ...mergedRow.sources[0], available: false, stream_uri: null }] },
            { ...remixRow, image: null, stream_uri: null, plays_from: null, sources: [{ ...remixRow.sources[0], available: false, stream_uri: null }] },
          ],
        }) });
      }
      sm2Poll2Started();
      await sm2Poll2Gate;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        playlist: { id: 'sm2', name: 'Pending Hero Mix', reach: 'me', tags: ['night'], match: 'any' },
        matched: 2,
        identity_pending: false,
        tracks: [],
        items: [mergedRow, remixRow],
      }) });
    }
    if (p === '/favourites' && req.method() === 'GET') {
      favQueries.push(u.search);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        tracks: [], albums: [], artists: [], posts: [], other: favSet.slice(), uris: favSet.slice(),
      }) });
    }
    if (p === '/favourites' && req.method() === 'DELETE') {
      const target = u.searchParams.get('uri');
      favDeleted.push(target);
      if (target === U_TIDAL) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver busy' }) });
      }
      favSet = favSet.filter((x) => x !== target);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: target, favourite: false }) });
    }
    if (p === '/discover/describe' && req.method() === 'POST') {
      describeStarted();
      await describeGate;
      const body = JSON.parse(req.postData() || '{}');
      const uris = body.uris || [];
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(uris.map((u0) => ({
        uri: u0, page: u0, kind: 'track',
        title: 'Dawn Song', artist: 'Same Artist',
        album: u0 === U_QOBUZ ? 'Complete Album' : 'Dawn Single',
        site: u0 === U_QOBUZ ? 'Qobuz' : 'TIDAL',
        isrc: 'GBSIN0000001',
        plays_from: u0 === U_QOBUZ ? mergedRow.plays_from : mergedRow.sources[1],
        sources: mergedRow.sources,
        entry_uris: [U_QOBUZ, U_TIDAL],
        also_on: [{ source: 'tidal', id: '101', label: 'TIDAL', url: U_TIDAL }],
      }))) });
    }
    if (p === '/library/albums/7/cover') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX });
    }
    if (p === '/library/tracks/99') {
      libTrackGets.push(p);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 99, title: 'Dawn Song', artists: [{ id: 1, name: 'Same Artist' }], album: { id: 7, title: 'Library Rip' } }) });
    }
    if (p === '/tags' && req.method() === 'GET') {
      const target = u.searchParams.get('uri');
      if (target === U_TIDAL && failTidalTagOnce) {
        failTidalTagOnce = false;
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver read failed' }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: target, tags: ownedTags[target] || [] }) });
    }
    if (p === '/tags' && req.method() === 'DELETE') {
      const target = u.searchParams.get('uri');
      const lbl = u.searchParams.get('label');
      tagDeleted.push({ target, lbl });
      ownedTags[target] = (ownedTags[target] || []).filter((t) => t.label !== lbl);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: target, label: lbl, tagged: false }) });
    }
    if (p === '/tags/suggestions') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [] }) });
    }
    if (p === '/playlists' && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixtures['/playlists'].body) });
    }
    if (p === '/playlists/p1' && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        summary: { id: 'p1', name: 'Hand Mix', items: 2, updated_at: 100, visibility: 'private', synced: true },
        playlist: { id: 'p1', name: 'Hand Mix', description: '', items: [{ uri: U_TIDAL }, { uri: U_REMIX }] },
        entries: [{ kind: 'track', uri: U_TIDAL }, { kind: 'track', uri: U_REMIX }],
        tracks: [null, null],
        local_tracks: [],
      }) });
    }
    if (p === '/playlists/p1/play-from' && req.method() === 'GET') {
      pfFetch += 1;
      const pending = pfFetch === 1;
      const remixItem = { index: 1, uri: U_REMIX, title: 'Dawn Song', artist: 'Same Artist', album: 'Club Mixes', duration_ms: 210000, stream_uri: 'tidal:track:102', plays_from: remixRow.plays_from, sources: remixRow.sources };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        order: { order: ['qobuz', 'tidal', 'library'], services: [{ id: 'qobuz', name: 'Qobuz', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
        own_order: false,
        identity_pending: pending,
        items: pending
          ? [{ index: 0, uri: U_TIDAL, title: 'Dawn Song', artist: 'Same Artist', plays_from: null, reason: 'Finding sources…', sources: [] }, remixItem]
          : [{ index: 0, uri: U_TIDAL, title: 'Dawn Song', artist: 'Same Artist', album: 'Complete Album', duration_ms: 200000, stream_uri: 'qobuz:track:201', plays_from: mergedRow.plays_from, sources: mergedRow.sources }, remixItem],
      }) });
    }
    if (p === '/shared/zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o/playlists/0035WKVKQDHSM' && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        summary: { user: 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o', id: '0035WKVKQDHSM', link: 'pubky://zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o/pub/social/v1/posts/0035WKVKQDHSM', name: 'Shared Pending', items: 1, updated_at: 100 },
        entries: [{ kind: 'track', uri: U_TIDAL, track: { title: 'Dawn Song', artist: 'Same Artist', duration_ms: 200000 } }],
        play_from: {
          order: { order: ['qobuz', 'tidal'], services: [{ id: 'qobuz', name: 'Qobuz', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
          own_order: false,
          identity_pending: true,
          items: [{ index: 0, uri: U_TIDAL, title: 'Dawn Song', artist: 'Same Artist', plays_from: null, reason: 'Finding sources…', sources: [] }],
        },
      }) });
    }
    if (p === '/shared/zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o/playlists/0035WKVKQDHSM/play-from' && req.method() === 'GET') {
      shPfFetch += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        order: { order: ['qobuz', 'tidal'], services: [{ id: 'qobuz', name: 'Qobuz', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
        own_order: false,
        identity_pending: false,
        items: [{ index: 0, uri: U_TIDAL, title: 'Dawn Song', artist: 'Same Artist', album: 'Complete Album', duration_ms: 200000, stream_uri: 'qobuz:track:201', plays_from: mergedRow.plays_from, sources: mergedRow.sources }],
      }) });
    }
    if (p === '/playlists/p1/items' && req.method() === 'POST') {
      playlistsPosted.push(JSON.parse(req.postData() || '{}'));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        summary: { id: 'p1', name: 'Hand Mix', items: 2, updated_at: 101, visibility: 'private', synced: true },
        playlist: { id: 'p1', name: 'Hand Mix', items: [{ uri: U_TIDAL }, { uri: U_QOBUZ }] },
        already_in: 1,
      }) });
    }
    return route.fallback();
  });

  try {
    // 1. Smart collection: while a pointer is held down, identity_pending follow-up waits and does not jump rows under a finger!
    await fx.go(page, '/smart/sm1');
    await page.waitForSelector('#smsongs .srow');
    assert.equal(await page.locator('#smsongs .srow').count(), 3, 'initial smart draw shows 3 unmerged rows before background lookup completes');
    await page.evaluate(() => {
      const r = document.querySelector('#smsongs .srow');
      if (r) r.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    releaseSmart2();
    await page.waitForTimeout(350);
    assert.equal(await page.locator('#smsongs .srow').count(), 3, 'rows do not collapse under a held pointer/finger');
    await page.evaluate(() => {
      const r = document.querySelector('#smsongs .srow');
      if (r) r.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelectorAll('#smsongs .srow').length === 2, null, { timeout: 6000 });
    const firstText = await page.locator('#smsongs .srow').first().innerText();
    assert.ok(/Complete Album/.test(firstText), `merged row shows winning Qobuz album (${firstText})`);
    const badgeLabel = await page.locator('#smsongs .srow').first().locator('.src-badge.cover').getAttribute('title');
    assert.ok(/Qobuz/i.test(badgeLabel || ''), `winning cover badge says Qobuz (${badgeLabel})`);
    const tagChipBox = await page.evaluate(() => {
      const el = document.querySelector('.hero .ptag-l');
      if (!el) return null;
      const cs = getComputedStyle(el);
      const r = document.createRange();
      r.selectNodeContents(el);
      const textRect = r.getBoundingClientRect();
      const boxRect = el.getBoundingClientRect();
      return {
        fontSize: parseFloat(cs.fontSize),
        lineHeight: parseFloat(cs.lineHeight),
        clientH: el.clientHeight,
        scrollH: el.scrollHeight,
        boxBottom: boxRect.bottom,
        textBottom: textRect.bottom,
      };
    });
    assert.ok(tagChipBox, '.hero .ptag-l exists');
    assert.ok(
      tagChipBox.lineHeight >= tagChipBox.fontSize * 1.2 && tagChipBox.scrollH <= tagChipBox.clientH && tagChipBox.boxBottom >= tagChipBox.textBottom - 0.5,
      `tag label must not clip descenders (${JSON.stringify(tagChipBox)})`,
    );
    await page.screenshot({ path: path.join(shots, `smart-${width}.png`) });

    // Open ⋯ -> Sources… lists Qobuz and TIDAL
    await page.locator('#smsongs .srow').first().locator('[data-smore]').click();
    await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: 'Sources' }).click();
    await page.waitForFunction(() => document.querySelector('.popover.menu:not([hidden]) .pop-title')?.textContent === 'Sources', null, { timeout: 4000 });
    const sourcesItems = await page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts();
    assert.ok(sourcesItems.some((s) => /Qobuz/i.test(s)) && sourcesItems.some((s) => /TIDAL/i.test(s)), `Sources submenu lists both (${JSON.stringify(sourcesItems)})`);
    await page.keyboard.press('Escape');

    // Open ⋯ -> Tag…: when one entry fails to read, partial warning + disabled remove buttons appear; after retry, all entries untag cleanly!
    await page.locator('#smsongs .srow').first().locator('[data-smore]').click();
    await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: 'Tag' }).click();
    await page.waitForSelector('#tdretry');
    assert.equal(await page.locator('[data-tdrm="night"]').isDisabled(), true, 'remove disabled on partial tag read');
    await page.click('#tdretry');
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-tdrm="chill"]');
      return !!b && !b.disabled;
    }, null, { timeout: 4000 });
    await page.locator('[data-tdrm="night"]').click();
    await page.locator('[data-tdrm="night"]').waitFor({ state: 'detached', timeout: 4000 });
    assert.ok(tagDeleted.some((x) => x.target === U_QOBUZ && x.lbl === 'night') && tagDeleted.some((x) => x.target === U_TIDAL && x.lbl === 'night'),
      `removing joined tag deletes from every own entry (${JSON.stringify(tagDeleted)})`);
    await page.click('#tdclose');

    // Add to collection… warns already in it while still adding duplicate copy!
    await page.locator('#smsongs .srow').first().locator('[data-smore]').click();
    await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: 'Add to collection' }).click();
    await page.waitForSelector('#pplist [data-ppi]');
    await page.waitForFunction(() => /already in/i.test((document.querySelector('#pplist [data-ppi="0"]') || {}).innerText || ''), null, { timeout: 3000 });
    const pickerRowText = await page.locator('#pplist [data-ppi="0"]').innerText();
    assert.ok(/already in/i.test(pickerRowText), `picker says song already in collection (${pickerRowText})`);
    await page.locator('#pplist [data-ppi="0"]').click();
    await page.waitForFunction(() => /Added to “Hand Mix” again/.test((document.querySelector('#toast') || {}).textContent || ''), null, { timeout: 4000 });
    assert.equal(playlistsPosted.length, 1, 'duplicate still added to hand-made collection');

    // 2. Tag page keeps different recordings apart, shows winning badge/album, and plays winning streaming source even when `in_library` is present!
    await fx.go(page, '/tag/night');
    await page.waitForSelector('#tagbody .srow');
    assert.equal(await page.locator('#tagbody .srow').count(), 2, 'tag page keeps merged song separate from remix with same title+artist');
    const tagFirstText = await page.locator('#tagbody .srow').first().innerText();
    assert.ok(/Complete Album/.test(tagFirstText), `tag page row shows winning Qobuz album (${tagFirstText})`);
    const tagBadge = await page.locator('#tagbody .srow').first().locator('.src-badge.cover').getAttribute('title');
    assert.ok(/Qobuz/i.test(tagBadge || ''), `tag page winning badge says Qobuz (${tagBadge})`);
    await page.locator('#tagbody .srow').first().locator(width <= 600 ? '.sub' : '[data-splay]').click();
    await page.waitForFunction(() => (localStorage.getItem('pm.browserQueue') || '').includes('qobuz:track:201'), null, { timeout: 4000 });
    const bQueue = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]'));
    assert.ok(bQueue.some((q) => q && q.uri === 'qobuz:track:201'),
      `playing winning Qobuz row with in_library queues qobuz:track:201 (${JSON.stringify(bQueue)})`);
    assert.ok(libTrackGets.length === 0 && !bQueue.some((q) => q && q.track_id === 99),
      `must not queue library track 99 when Qobuz wins (gets=${libTrackGets.length}, queue=${JSON.stringify(bQueue)})`);
    await page.screenshot({ path: path.join(shots, `tag-${width}.png`) });

    // 3. Bookmarks requests ?merge=1, holds late describe rewrite under pointerdown, and merges once released!
    await fx.go(page, '/favourites');
    await page.waitForSelector('#favother');
    await describeWait;
    assert.ok(favQueries.some((q) => q === '?merge=1'), `Bookmarks uses opt-in ?merge=1 (${JSON.stringify(favQueries)})`);
    await page.evaluate(() => {
      const box = document.querySelector('#favother');
      if (box) box.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    releaseDescribe();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#favother .list-row').count(), 0, 'Bookmarks late describe does not draw rows under held pointer');
    await page.evaluate(() => {
      const box = document.querySelector('#favother');
      if (box) box.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await page.waitForSelector('#favother .list-row');
    assert.equal(await page.locator('#favother .list-row').count(), 1, 'Bookmarks merged shared-ISRC entries to 1 row');
    const favCountText = await page.locator('.page-head .count').innerText();
    assert.ok(/1 from other services/i.test(favCountText), `Bookmarks count updates to merged count (${favCountText})`);
    const favRowText = await page.locator('#favother .list-row').first().innerText();
    assert.ok(/Complete Album/.test(favRowText) && /QOBUZ/i.test(favRowText), `Bookmarks row shows winning album and Qobuz badge (${favRowText})`);
    await page.screenshot({ path: path.join(shots, `bookmarks-${width}.png`) });

    // 4. Un-bookmark merged row tries both entries & reports partial failure clearly when one fails!
    await fx.go(page, '/smart/sm1');
    await page.waitForSelector('#smsongs .srow');
    if (width <= 600) {
      await page.locator('#smsongs .srow').first().locator('[data-smore]').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: 'Remove from Bookmarks' }).click();
    } else {
      await page.locator('#smsongs .srow').first().locator('[data-sfav]').click();
    }
    await page.waitForFunction(() => /couldn’t|failed|partially|of/i.test((document.querySelector('#toast') || {}).textContent || ''), null, { timeout: 4000 });
    assert.ok(favDeleted.includes(U_QOBUZ) && favDeleted.includes(U_TIDAL), `un-bookmark attempted every entry (${JSON.stringify(favDeleted)})`);

    // 5. Playlist & shared play-from automatically poll when `identity_pending` is true, and wait cleanly while selecting!
    await fx.go(page, '/playlist/p1');
    await page.waitForSelector('#plsongs [data-selstart]:not(.selone)');
    await page.click('#plsongs [data-selstart]');
    await page.waitForSelector('[data-sel="cancel"]');
    await page.waitForTimeout(1800);
    assert.equal(pfFetch, 1, 'playlist poll waits while selection mode is active instead of dropping or redrawing');
    assert.ok(await page.locator('[data-sel="cancel"]').isVisible(), 'selection toolbar stays active across poll timer');
    await page.click('[data-sel="cancel"]');
    await page.waitForFunction(() => /Qobuz/i.test((document.querySelector('#plsongs .srow .srcchip') || {}).getAttribute?.('title') || ''), null, { timeout: 6000 });
    assert.ok(pfFetch >= 2, `playlist polled /play-from after selection cleared (fetches=${pfFetch})`);

    await fx.go(page, '/shared/zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o/0035WKVKQDHSM');
    await page.waitForSelector('#shsongs .srow');
    await page.waitForFunction(() => /Qobuz/i.test((document.querySelector('#shsongs .srow .srcchip') || {}).getAttribute?.('title') || ''), null, { timeout: 6000 });
    assert.ok(shPfFetch >= 1, `shared collection polled /play-from when identity_pending was true (fetches=${shPfFetch})`);

    // 6. Smart collection poll waits through active selection mode and updates hero art, #smplay, and #smshuffle when identity_pending settles!
    await fx.go(page, '/smart/sm2');
    await page.waitForSelector('#smsongs [data-selstart]:not(.selone)');
    assert.ok(await page.locator('#smplay').isDisabled(), 'sm2 #smplay starts disabled when 0 playable');
    assert.equal(await page.locator('#smshuffle').count(), 0, 'sm2 #smshuffle starts hidden when <= 1 playable');
    assert.equal(await page.locator('.hero > .art img').count(), 0, 'sm2 hero starts without images before resolve');
    await Promise.race([
      sm2Poll2Wait,
      new Promise((_, reject) => setTimeout(() => reject(new Error('sm2 second poll request timed out')), 8000)),
    ]);
    await page.click('#smsongs [data-selstart]');
    await page.waitForSelector('[data-sel="cancel"]');
    releaseSm2Poll2();
    await page.waitForTimeout(300);
    assert.ok(await page.locator('[data-sel="cancel"]').isVisible(), 'sm2 selection stays active while poll response waits');
    assert.ok(await page.locator('#smplay').isDisabled(), 'sm2 does not redraw while selection mode is active');
    await page.click('[data-sel="cancel"]');
    await page.waitForFunction(() => !document.querySelector('#smplay')?.disabled && !!document.querySelector('#smshuffle'), null, { timeout: 5000 });
    assert.ok(smart2Fetch >= 2, `sm2 applied settled poll after selection ended (fetches=${smart2Fetch})`);
    assert.ok((await page.locator('.hero > .art img').count()) >= 1, 'sm2 hero art refreshed after resolve');
    await page.screenshot({ path: path.join(shots, `smart2-settled-${width}.png`) });
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await runAt(browser, 412, { mobile: true, touch: true });
    await runAt(browser, 1280, {});
    console.log('PASS ui-song-identity-merge');
  } finally {
    await browser.close();
  }
})();
