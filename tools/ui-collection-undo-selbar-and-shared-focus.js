// Collection Undo while Select is open, Shared collection play-from focus, and blocked Tag dialog suggestions:
//   1. Collection Undo failure (non-404) while Select is open re-enables .selbar buttons accurately
//      (cancel/all vs checked action buttons) and returns focus from non-retryable toast errors.
//   2. Shared collection background play-from / identity_pending redraw keeps keyboard focus inside #shsongs.
//   3. Tag dialog when blocked (needs_match) does not redraw #tdbody when /tags/suggestions arrives late.
//   node tools/ui-collection-undo-selbar-and-shared-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname, '/tmp/pw'] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-undo-selbar-shared-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, label, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await Promise.resolve().then(fn).catch(() => false);
    if (v) return v;
    await sleep(40);
  }
  throw new Error('Timed out: ' + label);
};

const u = (n) => `https://musicbrainz.org/recording/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const t1 = { ...fx.track, id: 1, title: 'Alpha Wave', canonical_uri: u(1), mbid: null };
const t2 = { ...fx.track, id: 2, title: 'Beta Drift', canonical_uri: u(2), mbid: null };
const t3 = { ...fx.track, id: 3, title: 'Gamma Pulse', canonical_uri: u(3), mbid: null };
const TRACKS = [t1, t2, t3];
const TRACK_MAP = new Map(TRACKS.map((t) => [t.canonical_uri, t]));

const PK2 = 'pk' + 'b'.repeat(50);
const SH_ID = '0035WKVKQDHSM';
const SH_URI = `pubky://${PK2}/pub/social/v1/posts/${SH_ID}`;

async function testCollectionUndoSelbar(browser, width) {
  let items = [
    { uri: u(1), added_at: 101, source: null },
    { uri: u(2), added_at: 102, source: null },
    { uri: u(3), added_at: 103, source: null },
  ];
  let restoreStatus = 500;
  let restoreCalls = 0;

  const detail = () => ({
    summary: { id: 'c1', name: 'Focus Mix', items: items.length, covers: [], visibility: 'private', synced: false, layout: 'list' },
    playlist: { id: 'c1', name: 'Focus Mix', items: items.map((x) => ({ ...x })), covers: [], visibility: 'private', synced: false, layout: 'list' },
    tracks: items.map((x) => TRACK_MAP.get(x.uri) || null),
    entries: items.map((x) => ({ kind: 'track', uri: x.uri })),
    local_tracks: [],
  });
  const pf = () => ({
    order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
    own_order: false,
    items: items.map((x, index) => {
      const tr = TRACK_MAP.get(x.uri);
      return { index, uri: x.uri, title: tr.title, artist: 'Sefa, Dr. Peacock', track_id: tr.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] };
    }),
  });

  const { context, page, state } = await fx.create(browser, width, {
    mobile: width < 600,
    touch: width < 600,
    tracks: TRACKS,
    collections: [detail().summary],
    fixtures: {
      '/info': { body: { name: 'Fixture node', offline: false, collection_undo: true, capabilities: ['collections', 'tags', 'songs', 'library'], library: { tracks: 3, albums: 1, artists: 2, files: 3, missing_files: 0 } } },
      '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
    },
  });

  await context.route(/\/v1\/playlists\/c1(?:\/.*)?$/, async (r) => {
    const req = r.request();
    const url = new URL(req.url());
    const p = url.pathname.slice(3);
    const m = req.method();
    if (p === '/playlists/c1' && m === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(detail()) });
    if (p === '/playlists/c1/play-from' && m === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pf()) });
    const delMatch = /^\/playlists\/c1\/items\/(\d+)$/.exec(p);
    if (delMatch && m === 'DELETE') {
      items.splice(Number(delMatch[1]), 1);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(detail()) });
    }
    if (p === '/playlists/c1/items/restore' && m === 'POST') {
      restoreCalls++;
      return r.fulfill({ status: restoreStatus, contentType: 'application/json', body: JSON.stringify({ error: restoreStatus === 400 ? 'Invalid restore request' : 'Temporary restore failure' }) });
    }
    return r.fallback();
  });

  await fx.go(page, '/playlist/c1');
  await page.waitForSelector('#plsongs .srow[data-srow="2"]');

  // Remove first song -> Undo toast appears
  if (width >= 600) {
    await page.click('#plsongs .srow[data-srow="0"] [data-rm="0"]');
  } else {
    await page.click('#plsongs .srow[data-srow="0"] [data-smore="0"]');
    await page.waitForSelector('[role="menu"] [role="menuitem"]');
    await page.locator('[role="menu"] [role="menuitem"]', { hasText: 'Remove from collection' }).click();
  }
  await until(() => page.evaluate(() => {
    const b = document.querySelector('#toast .toast-act');
    return !!(b && b.textContent.trim() === 'Undo' && document.querySelectorAll('#plsongs .srow[data-srow]').length === 2);
  }), 'Undo toast and 2 remaining rows');

  // Re-open Select while Undo toast is visible
  await page.click('#plsongs [data-selstart]');
  await page.waitForSelector('.selbar [data-sel="cancel"]');

  // Click Undo (500 retryable failure, no checkboxes ticked)
  await page.click('#toast .toast-act');
  await until(() => page.evaluate(() => {
    const b = document.querySelector('#toast .toast-act');
    return !!(b && b.textContent.trim() === 'Try again');
  }), 'Try again toast after 500 restore failure');
  assert.equal(restoreCalls, 1, `${width}: first restore call recorded`);

  const after500 = await page.evaluate(() => {
    const bar = document.querySelector('.selbar');
    const get = (k) => bar && bar.querySelector(`[data-sel="${k}"]`);
    return {
      inert: !!document.querySelector('#plsongs')?.inert,
      cancelDisabled: get('cancel')?.disabled,
      allDisabled: get('all')?.disabled,
      playDisabled: get('play')?.disabled,
      removeDisabled: get('remove')?.disabled,
    };
  });
  assert.equal(after500.inert, false, `${width}: #plsongs is no longer inert after failed restore`);
  assert.equal(after500.cancelDisabled, false, `${width}: Stop selecting is re-enabled after failed restore`);
  assert.equal(after500.allDisabled, false, `${width}: All is re-enabled after failed restore`);
  assert.equal(after500.playDisabled, true, `${width}: Play stays disabled with 0 rows selected`);
  assert.equal(after500.removeDisabled, true, `${width}: Remove stays disabled with 0 rows selected`);

  // Check one row, then trigger non-retryable 400 failure via keyboard on Try again
  await page.click('#plsongs .srow[data-srow="0"] .selbox input');
  await until(() => page.evaluate(() => !document.querySelector('.selbar [data-sel="remove"]')?.disabled), 'Remove enabled after checking row');

  restoreStatus = 400;
  await page.evaluate(() => document.querySelector('#toast .toast-act')?.focus());
  await page.keyboard.press('Enter');
  await until(() => restoreCalls === 2 && page.evaluate(() => {
    const t = document.getElementById('toast');
    return !!(t && t.classList.contains('show') && !t.querySelector('.toast-act'));
  }), 'non-retryable 400 toast without action');

  const after400 = await page.evaluate(() => {
    const bar = document.querySelector('.selbar');
    const get = (k) => bar && bar.querySelector(`[data-sel="${k}"]`);
    const act = document.activeElement;
    return {
      inert: !!document.querySelector('#plsongs')?.inert,
      cancelDisabled: get('cancel')?.disabled,
      allDisabled: get('all')?.disabled,
      playDisabled: get('play')?.disabled,
      removeDisabled: get('remove')?.disabled,
      focusedSel: act?.dataset?.sel || null,
      focusedBody: act === document.body,
    };
  });
  assert.equal(after400.inert, false, `${width}: #plsongs not inert after 400 failure`);
  assert.equal(after400.cancelDisabled, false, `${width}: Stop selecting enabled after 400 failure`);
  assert.equal(after400.allDisabled, false, `${width}: All enabled after 400 failure`);
  assert.equal(after400.playDisabled, false, `${width}: Play re-enabled with checked row after 400 failure`);
  assert.equal(after400.removeDisabled, false, `${width}: Remove re-enabled with checked row after 400 failure`);
  assert.equal(after400.focusedSel, 'cancel', `${width}: focus returned to Stop selecting on non-retryable failure`);
  assert.equal(after400.focusedBody, false, `${width}: focus did not drop to body`);

  await page.screenshot({ path: path.join(SHOTS, `collection-undo-selbar-${width}.png`) });
  await page.click('.selbar [data-sel="cancel"]');
  await until(() => page.evaluate(() => !document.querySelector('.selbar')), 'selbar closed cleanly');
  assert.equal(state.errors.length, 0, `${width}: no page errors in collection undo selbar check`);
  await context.close();
}

async function testSharedFocus(browser, width) {
  let pfCalls = 0;
  let releasePf = null;
  const pfGate = new Promise((r) => { releasePf = r; });

  const makePf = (pending) => ({
    identity_pending: pending,
    items: [
      { index: 0, uri: u(1), title: t1.title, artist: 'Sefa, Dr. Peacock', duration_ms: t1.duration_ms, track_id: 1, plays_from: { service: 'library', label: 'Your library' } },
      { index: 1, uri: u(2), title: t2.title, artist: 'Sefa, Dr. Peacock', duration_ms: t2.duration_ms, track_id: 2, plays_from: { service: 'library', label: 'Your library' } },
    ],
  });

  const { context, page, state } = await fx.create(browser, width, {
    mobile: width < 600,
    touch: width < 600,
    tracks: TRACKS,
    fixtures: {
      '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['collections', 'tags', 'songs', 'home'], library: { tracks: 3, albums: 1, artists: 2, files: 3, missing_files: 0 } } },
      '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
      [`/profiles/${PK2}`]: { body: { id: PK2, name: 'Bob', known: true } },
      [`/shared/${PK2}/playlists/${SH_ID}`]: {
        body: {
          summary: { id: SH_ID, name: 'Late night mix', items: 2, tracks_only: true, visibility: 'public', synced: true, link: SH_URI },
          entries: [{ kind: 'track', uri: u(1) }, { kind: 'track', uri: u(2) }],
          play_from: makePf(true),
        },
      },
    },
  });

  await context.route(`**/v1/shared/${PK2}/playlists/${SH_ID}/play-from`, async (r) => {
    pfCalls++;
    await Promise.race([pfGate, sleep(5000)]);
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makePf(false)) });
  });

  await fx.go(page, `/shared/${PK2}/${SH_ID}`);
  await page.waitForSelector('#shsongs .srow[data-srow="0"] [data-smore="0"]');

  await page.evaluate(() => document.querySelector('#shsongs .srow[data-srow="0"] [data-smore="0"]')?.focus());
  const beforeFocus = await page.evaluate(() => document.activeElement?.getAttribute('data-smore'));
  assert.equal(beforeFocus, '0', `${width}: focused row 0 more button before shared redraw`);

  releasePf();
  await until(() => pfCalls >= 1, 'shared play-from poll fired');
  await sleep(250);

  const afterFocus = await page.evaluate(() => ({
    smore: document.activeElement?.getAttribute('data-smore') || null,
    isBody: document.activeElement === document.body,
  }));
  assert.equal(afterFocus.smore, '0', `${width}: focus stays on row 0 more button after shared play-from redraw`);
  assert.equal(afterFocus.isBody, false, `${width}: focus did not drop to body on shared redraw`);

  await page.screenshot({ path: path.join(SHOTS, `shared-focus-${width}.png`) });
  assert.equal(state.errors.length, 0, `${width}: no page errors in shared focus check`);
  await context.close();
}

async function testBlockedTagSugg(browser, width) {
  let releaseSugg = null;
  const suggGate = new Promise((r) => { releaseSugg = r; });
  let suggHits = 0;

  const unmatchedTrack = { ...fx.track, id: 77, title: 'Unmatched Cut', canonical_uri: null, mbid: null, album: { id: 7, title: 'Unmatched LP' } };
  const { context, page, state } = await fx.create(browser, width, {
    mobile: width < 600,
    touch: width < 600,
    tracks: [unmatchedTrack],
    fixtures: {
      '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['collections', 'tags', 'songs', 'library'], library: { tracks: 1, albums: 1, artists: 1, files: 1, missing_files: 0 } } },
      '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
      '/pubky': { body: { user: 'pk' + 'a'.repeat(50), sync: { running: false } } },
    },
  });

  await context.route('**/v1/tags?**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ needs_match: true, tags: [] }) }));
  await context.route('**/v1/tags/suggestions?**', async (r) => {
    suggHits++;
    await Promise.race([suggGate, sleep(5000)]);
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ranked: [{ label: 'ambient' }], mine: [{ label: 'ambient', count: 2 }] }) });
  });

  await fx.go(page, '/album/lib-7');
  await page.waitForSelector('#imore');
  await page.click('#imore');
  await page.waitForSelector('[role="menu"] [role="menuitem"]');
  await page.locator('[role="menu"] [role="menuitem"]', { hasText: 'Tag…' }).click();
  await until(() => page.evaluate(() => {
    const p = document.querySelector('#tdbody p');
    return !!(p && /MusicBrainz match/.test(p.textContent));
  }), 'blocked Tag dialog message rendered');

  await page.evaluate(() => { window.__tdBlockedNode = document.querySelector('#tdbody p'); });
  releaseSugg();
  await until(() => suggHits >= 1, 'suggestions request completed');
  await sleep(150);

  const sameNode = await page.evaluate(() => document.querySelector('#tdbody p') === window.__tdBlockedNode);
  assert.equal(sameNode, true, `${width}: blocked Tag dialog did not clobber #tdbody when /tags/suggestions landed`);

  await page.screenshot({ path: path.join(SHOTS, `blocked-tag-dialog-${width}.png`) });
  assert.equal(state.errors.length, 0, `${width}: no page errors in blocked tag dialog check`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 360]) {
      await testCollectionUndoSelbar(browser, width);
      console.log(`ok  ${width}: collection undo selbar`);
      await testSharedFocus(browser, width);
      console.log(`ok  ${width}: shared focus`);
      await testBlockedTagSugg(browser, width);
      console.log(`ok  ${width}: blocked tag dialog`);
    }
  } finally {
    await browser.close();
  }
})();
