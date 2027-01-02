// Removing items from a collection (data-rm, data-lrm, multi-select Remove) carries Undo:
//   * puts removed items back in their original places with each item's source pin in ONE restore call;
//   * restores node-only songs (data-lrm) and reports items that left the library meanwhile;
//   * handles Undo after another change (preserves newly added items, skips already-present items,
//     and reports deleted collections);
//   * works in phone mode and for listeners (including 409 homeserver re-approval on Undo);
//   * offers Try again with idempotent op_id when offline or on lost response, and omits Undo on older nodes;
//   * keeps focus on the next row after Remove, holds the toast while focused, and returns focus to the
//     restored row on Enter.
//   node tools/ui-collection-remove-undo.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname, '/tmp/pw'] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-remove-undo-shots'));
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

const u = (n) => `https://musicbrainz.org/recording/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TIDAL_PIN = { service: 'tidal', uri: 'https://tidal.com/track/101' };
const QOBUZ_PIN = { service: 'qobuz', uri: 'https://open.qobuz.com/track/303' };

const t1 = { ...fx.track, id: 1, title: 'Alpha Wave', canonical_uri: u(1), mbid: null };
const t2 = { ...fx.track, id: 2, title: 'Beta Drift', canonical_uri: u(2), mbid: null };
const t3 = { ...fx.track, id: 3, title: 'Gamma Pulse', canonical_uri: u(3), mbid: null };
const t4 = { ...fx.track, id: 4, title: 'Delta Echo', canonical_uri: u(4), mbid: null };
const tExtra = { ...fx.track, id: 5, title: 'Extra Visitor', canonical_uri: u(5), mbid: null };
const l1 = { ...fx.track, id: 101, title: 'Local First', canonical_uri: null, mbid: null };
const l2 = { ...fx.track, id: 102, title: 'Local Second', canonical_uri: null, mbid: null };

const TRACK_MAP = new Map([t1, t2, t3, t4, tExtra, l1, l2].map((t) => [t.canonical_uri || `local:${t.id}`, t]));
const TIDAL_SVC = { service: 'tidal', name: 'TIDAL', url: 'https://tidal.com/track/101', label: 'TIDAL · FLAC', mode: 'full', available: true, chosen: true };
const QOBUZ_SVC = { service: 'qobuz', name: 'Qobuz', url: 'https://open.qobuz.com/track/303', label: 'Qobuz · FLAC', mode: 'full', available: true, chosen: true };
const LIB_SVC = { service: 'library', name: 'Your library', url: null, label: 'Your library', mode: 'full', available: true, chosen: true };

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

const rowTitles = (page, sel = '#plsongs') => page.evaluate((s) =>
  [...document.querySelectorAll(`${s} .srow .name`)].map((el) => el.textContent.trim()), sel);

async function setupCollection(browser, width, opts = {}) {
  let items = (opts.items || [
    { uri: u(1), added_at: 101, source: TIDAL_PIN },
    { uri: u(2), added_at: 102, source: null },
    { uri: u(3), added_at: 103, source: QOBUZ_PIN },
    { uri: u(4), added_at: 104, source: null },
  ]).map((x) => ({ ...x }));
  let locals = (opts.locals || [l1, l2]).map((x) => ({ ...x }));

  const ref = {
    deletedCollection: false,
    missingLocalIds: new Set(),
    restoreStatus: 200,
    dropRestoreAnswer: false,
    needsConnectOnce: false,
    restoreCalls: [],
    deleteCalls: [],
    opCache: new Map(),
    getItems: () => items.map((x) => ({ ...x })),
    getLocals: () => locals.map((x) => ({ ...x })),
    addItem: (it) => items.push({ ...it }),
  };

  const phone = width < 600;
  const phoneMode = opts.phoneMode ?? phone;
  const role = opts.role || 'owner';

  const run = await fx.create(browser, width, {
    mobile: phone,
    role,
    tracks: [t1, t2, t3, t4, tExtra],
    collections: [{ ...fx.summary, id: 'c1', name: 'Undo Mix', items: items.length + locals.length }],
    fixtures: {
      '/me': { body: { role, key: role === 'listener' ? 'pk_listener' : null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
      '/info': {
        body: {
          name: phoneMode ? 'This phone' : 'Fixture node',
          ...(phoneMode ? { mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'collections', 'tags', 'bookmarks', 'collection-undo'] } : {}),
          offline: false,
          collection_undo: opts.collectionUndo !== false,
          library: { tracks: 5, albums: 1, artists: 2, files: 5, missing_files: 0 },
        },
      },
      '/pubky': { body: { user: 'pk_owner', sync: { running: false } } },
    },
  });

  const buildDetail = () => {
    const sum = {
      ...fx.summary,
      id: 'c1',
      name: 'Undo Mix',
      items: items.length + (phoneMode || role === 'listener' ? 0 : locals.length),
      visibility: opts.public ? 'public' : 'private',
      synced: opts.synced ?? true,
    };
    return {
      summary: sum,
      playlist: { ...sum, items: items.map((it) => ({ ...it })) },
      tracks: items.map((it) => TRACK_MAP.get(it.uri) || null),
      entries: items.map((it, index) => ({ index, uri: it.uri, kind: 'track', added_at: it.added_at })),
      local_tracks: phoneMode || role === 'listener' ? [] : locals,
    };
  };

  const buildPf = () => ({
    order: { order: ['library', 'tidal', 'qobuz'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }, { id: 'qobuz', name: 'Qobuz', connected: true }] },
    own_order: false,
    items: items.map((it, index) => {
      const tr = TRACK_MAP.get(it.uri);
      const pin = it.source || null;
      const plays_from = pin
        ? { service: pin.service, label: pin.service === 'tidal' ? 'TIDAL' : 'Qobuz' }
        : { service: 'library', label: 'Your library' };
      const sources = [LIB_SVC, TIDAL_SVC, QOBUZ_SVC].map((s) => ({ ...s, chosen: s.service === plays_from.service }));
      return { index, uri: it.uri, title: tr ? tr.title : it.uri, artist: 'Sefa', track_id: tr ? tr.id : null, plays_from, pin, pin_unavailable: false, sources };
    }),
  });

  await run.context.route(/\/v1\/playlists\/c1(?:\/.*)?$/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const m = req.method();

    if (p === '/v1/playlists/c1' && m === 'GET') {
      if (ref.deletedCollection) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no playlist c1' }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(buildDetail()) });
    }
    if (p === '/v1/playlists/c1/play-from' && m === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(buildPf()) });
    }
    if (/^\/v1\/playlists\/c1\/items\/\d+$/.test(p) && m === 'DELETE') {
      const k = Number(p.split('/').pop());
      ref.deleteCalls.push(p);
      if (k >= items.length) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `no item ${k}` }) });
      items.splice(k, 1);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(buildDetail()) });
    }
    if (/^\/v1\/playlists\/c1\/local\/\d+$/.test(p) && m === 'DELETE') {
      const k = Number(p.split('/').pop());
      ref.deleteCalls.push(p);
      if (k >= locals.length) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `no local ${k}` }) });
      locals.splice(k, 1);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(buildDetail()) });
    }
    if (p === '/v1/playlists/c1/items/restore' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      ref.restoreCalls.push(body);
      if (ref.needsConnectOnce) {
        ref.needsConnectOnce = false;
        return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Connect your homeserver first', needs_connect: true, lost: false }) });
      }
      if (ref.deletedCollection) {
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no playlist c1' }) });
      }
      if (ref.restoreStatus >= 400) {
        return route.fulfill({ status: ref.restoreStatus, contentType: 'application/json', body: JSON.stringify({ error: "Can't reach the node." }) });
      }
      if (body.op_id && ref.opCache.has(body.op_id)) {
        const cached = ref.opCache.get(body.op_id);
        if (ref.dropRestoreAnswer) {
          ref.dropRestoreAnswer = false;
          return route.abort('failed');
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cached) });
      }

      let restored = 0;
      let already_present = 0;
      const failed = [];
      const seenUris = new Map();
      const sortedItems = [...(body.items || [])].sort((a, b) => a.index - b.index);
      for (const spec of sortedItems) {
        const cur = items.filter((x) => x.uri === spec.uri).length;
        const handled = seenUris.get(spec.uri) || 0;
        if (spec.after_copies != null && cur > spec.after_copies + handled) {
          already_present++;
          seenUris.set(spec.uri, handled + 1);
          continue;
        }
        const at = Math.max(0, Math.min(spec.index, items.length));
        items.splice(at, 0, { uri: spec.uri, added_at: spec.added_at || Date.now(), source: spec.source || null });
        restored++;
        seenUris.set(spec.uri, handled + 1);
      }

      const sortedLocal = [...(body.local || [])].sort((a, b) => a.index - b.index);
      for (const loc of sortedLocal) {
        if (ref.missingLocalIds.has(loc.track_id)) {
          failed.push({ kind: 'local', track_id: loc.track_id, reason: 'not in this library any more' });
          continue;
        }
        const tr = TRACK_MAP.get(`local:${loc.track_id}`);
        if (!tr) {
          failed.push({ kind: 'local', track_id: loc.track_id, reason: 'not in this library any more' });
          continue;
        }
        const at = Math.max(0, Math.min(loc.index, locals.length));
        locals.splice(at, 0, tr);
        restored++;
      }

      const result = { ...buildDetail(), restored, already_present, failed };
      if (body.op_id) ref.opCache.set(body.op_id, result);
      if (ref.dropRestoreAnswer) {
        ref.dropRestoreAnswer = false;
        return route.abort('failed');
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
    }
    return route.fallback();
  });

  if (role === 'listener') {
    await run.context.route(/\/v1\/me\/homeserver(?:\/|$)/, (r) => {
      const u = new URL(r.request().url());
      if (u.pathname === '/v1/me/homeserver/connect' && r.request().method() === 'POST') {
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'hs1', url: 'pubkyring://connect' }) });
      }
      if (u.pathname === '/v1/me/homeserver/connect/poll') {
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'ok' }) });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: true, user: 'pk_listener' }) });
    });
  }

  return { ...run, ref };
}

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL ${name}: ${e.stack || e.message}`);
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Desktop 1280: single data-rm (pinned), data-lrm (local + missing), multi-select Remove (single restore),
    //    other changes meanwhile (added song, already back, deleted collection), offline Try again + op_id
    await check('1280: data-rm, data-lrm, multi-select Remove + Undo order, pins, other changes, offline Try again', async () => {
      const { page, context, state, ref } = await setupCollection(browser, 1280, { public: true });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-rm="0"]');
        await page.waitForSelector('#plsongs [data-psrc="0"]');

        // 1a. Single data-rm on pinned Alpha Wave -> Undo restores at index 0 with TIDAL pin in 1 restore call
        await page.click('#plsongs [data-rm="0"]');
        await until(async () => (await rowTitles(page)).length === 3, 'Alpha removed');
        const tA = await until(async () => { const x = await toastInfo(page); return x.btn === 'Undo' ? x : false; }, 'Undo toast after data-rm');
        assert.equal(tA.words, 'Removed “Alpha Wave”');
        await page.screenshot({ path: path.join(SHOTS, 'after-remove-toast-1280.png') });

        await page.click('#toast .toast-act');
        await until(async () => (await rowTitles(page)).length === 4, 'Alpha restored');
        assert.deepEqual(await rowTitles(page), ['Alpha Wave', 'Beta Drift', 'Gamma Pulse', 'Delta Echo']);
        assert.equal(ref.restoreCalls.length, 1, 'single POST /items/restore call');
        assert.deepEqual(ref.restoreCalls[0].items[0].source, TIDAL_PIN, 'TIDAL pin sent on restore');
        const chip0 = await page.locator('#plsongs [data-psrc="0"]').innerText();
        assert.match(chip0, /TIDAL/, `restored chip keeps TIDAL pin (${chip0})`);
        await page.screenshot({ path: path.join(SHOTS, 'after-undo-restored-1280.png') });

        // 1b. data-lrm on Local First -> Undo restores at index 0 before Local Second; missing library track reports error
        await page.click('#pllocal [data-lrm="0"]');
        await until(async () => (await rowTitles(page, '#pllocal')).length === 1, 'Local First removed');
        const tL = await until(async () => { const x = await toastInfo(page); return x.btn === 'Undo' ? x : false; }, 'Undo toast after data-lrm');
        assert.equal(tL.words, 'Removed “Local First”');
        await page.click('#toast .toast-act');
        await until(async () => (await rowTitles(page, '#pllocal')).length === 2, 'Local First restored');
        assert.deepEqual(await rowTitles(page, '#pllocal'), ['Local First', 'Local Second']);

        ref.missingLocalIds.add(102);
        await page.click('#pllocal [data-lrm="1"]');
        await until(async () => (await rowTitles(page, '#pllocal')).length === 1, 'Local Second removed');
        await page.click('#toast .toast-act');
        const tMissing = await until(async () => { const x = await toastInfo(page); return x.role === 'alert' && /Couldn’t put/.test(x.words) ? x : false; }, 'missing local track error');
        assert.equal(tMissing.words, 'Couldn’t put “Local Second” back: not in this library any more');
        assert.equal(tMissing.btn, null, 'missing track error is not retryable');

        // 1c. Multi-select Remove on non-adjacent items [0, 2] -> Undo restores both in 1 write with both pins
        const beforeRestoreCount = ref.restoreCalls.length;
        await page.click('#plsongs [data-selstart]');
        await page.locator('#plsongs .selbox input[data-k="0"]').check();
        await page.locator('#plsongs .selbox input[data-k="2"]').check();
        await page.click('.selbar [data-sel="remove"]');
        await until(async () => (await rowTitles(page)).length === 2, 'multi-select removed 2 songs');
        assert.deepEqual(await rowTitles(page), ['Beta Drift', 'Delta Echo']);
        const tM = await until(async () => { const x = await toastInfo(page); return x.btn === 'Undo' ? x : false; }, 'multi-select Undo toast');
        assert.equal(tM.words, 'Removed 2 songs');

        // 1d. Another song added meanwhile -> Undo preserves Extra Visitor and puts Alpha + Gamma back
        ref.addItem({ uri: u(5), added_at: 105, source: null });
        await page.click('#toast .toast-act');
        await until(async () => (await rowTitles(page)).length === 5, 'multi-select Undo restored 2 beside Extra Visitor');
        assert.equal(ref.restoreCalls.length, beforeRestoreCount + 1, 'one restore call for multi-select Undo');
        assert.deepEqual(await rowTitles(page), ['Alpha Wave', 'Beta Drift', 'Gamma Pulse', 'Delta Echo', 'Extra Visitor']);
        assert.deepEqual(ref.getItems()[2].source, QOBUZ_PIN, 'Qobuz pin preserved on multi-select restore');

        // 1e. Song already put back meanwhile -> says already back without duplicating
        await page.click('#plsongs [data-rm="1"]');
        await until(async () => (await rowTitles(page)).length === 4, 'Beta removed');
        ref.addItem({ uri: u(2), added_at: 202, source: null });
        await page.click('#toast .toast-act');
        const tAlready = await until(async () => { const x = await toastInfo(page); return /already back/.test(x.words) ? x : false; }, 'already back toast');
        assert.equal(tAlready.words, '“Beta Drift” is already back in this collection');
        assert.equal(ref.getItems().filter((x) => x.uri === u(2)).length, 1, 'no duplicate copy added');

        // 1f. Lost response + Try again uses same op_id and succeeds without duplicate
        await page.click('#plsongs [data-rm="0"]');
        await until(async () => (await rowTitles(page)).length === 4, 'Alpha removed before lost response');
        ref.dropRestoreAnswer = true;
        await page.click('#toast .toast-act');
        const tRetry = await until(async () => { const x = await toastInfo(page); return x.role === 'alert' && x.btn === 'Try again' ? x : false; }, 'Try again after lost answer');
        assert.match(tRetry.words, /^Couldn’t put “Alpha Wave” back:/);
        const op1 = ref.restoreCalls[ref.restoreCalls.length - 1].op_id;
        await page.click('#toast .toast-act');
        await until(async () => (await rowTitles(page)).length === 5, 'Alpha restored after Try again');
        const op2 = ref.restoreCalls[ref.restoreCalls.length - 1].op_id;
        assert.equal(op1, op2, 'Try again reuses op_id');
        assert.equal(ref.getItems().filter((x) => x.uri === u(1)).length, 1, 'no duplicate after lost response retry');

        // 1g. Collection deleted meanwhile -> 404 says collection isn't here any more
        await page.click('#plsongs [data-rm="0"]');
        await until(async () => (await rowTitles(page)).length === 4, 'Alpha removed before delete');
        ref.deletedCollection = true;
        await page.click('#toast .toast-act');
        const tGone = await until(async () => { const x = await toastInfo(page); return x.role === 'alert' && /isn’t here any more/.test(x.words) ? x : false; }, 'deleted collection error');
        assert.equal(tGone.words, 'Couldn’t put “Alpha Wave” back: this collection isn’t here any more');
        await until(async () => page.locator('#main [data-gone]').count().then((n) => n === 1), 'page shows gone notice');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }
    });

    // 2. Listener 409 homeserver re-approval + older node without collection_undo
    await check('768: listener 409 re-approval on Undo and older-node fallback without Undo', async () => {
      const { page, context, state, ref } = await setupCollection(browser, 768, { role: 'listener', public: true });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-smore="0"]');
        ref.needsConnectOnce = true;
        await page.click('#plsongs [data-smore="0"]');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from collection' }).click();
        await until(async () => (await rowTitles(page)).length === 3, 'listener removed Alpha');
        await page.click('#toast .toast-act');
        await page.waitForSelector('dialog[open] .qrbox');
        await until(async () => (await rowTitles(page)).length === 4, 'listener Undo succeeded after homeserver connect');
        assert.deepEqual(state.errors, []);
      } finally { await context.close(); }

      const old = await setupCollection(browser, 1280, { collectionUndo: false });
      try {
        await fx.go(old.page, '/playlist/c1');
        await old.page.waitForSelector('#plsongs [data-rm="0"]');
        await old.page.click('#plsongs [data-rm="0"]');
        await until(async () => (await rowTitles(old.page)).length === 3, 'older node removed Alpha');
        await sleep(300);
        const ti = await toastInfo(old.page);
        assert.equal(ti.btn, null, 'older node without collection_undo does not show Undo');
        assert.deepEqual(old.state.errors, []);
      } finally { await old.context.close(); }
    });

    // 3. Keyboard focus on Undo (1280 and 360 phone mode)
    for (const width of [1280, 360]) {
      await check(`${width}: keyboard focus stays on next row on Remove, holds Undo toast, returns focus to restored row on Enter`, async () => {
        const { page, context, state } = await setupCollection(browser, width, { phoneMode: width === 360 });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsongs .srow');
          if (width === 1280) {
            await page.focus('#plsongs [data-rm="0"]');
            await page.keyboard.press('Enter');
            await until(async () => (await rowTitles(page)).length === 3, 'Alpha removed at 1280');
            await until(async () => page.evaluate(() => document.activeElement?.matches('#plsongs [data-srow="0"] [data-rm]')), 'focus stays on next row Remove at 1280');
          } else {
            await page.focus('#plsongs [data-smore="0"]');
            await page.keyboard.press('Enter');
            await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
            for (let i = 0; i < 20; i++) {
              const cur = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
              if (cur === 'Remove from collection') break;
              await page.keyboard.press('ArrowDown');
            }
            await page.keyboard.press('Enter');
            await until(async () => (await rowTitles(page)).length === 3, 'Alpha removed at 360');
            await until(async () => page.evaluate(() => document.activeElement?.matches('#plsongs [data-srow="0"] [data-smore]')), 'focus stays on next row ⋯ at 360');
            await page.screenshot({ path: path.join(SHOTS, 'after-remove-toast-360.png') });
          }

          await page.focus('#toast .toast-act');
          await until(async () => page.evaluate(() => document.activeElement?.matches('#toast .toast-act')), 'Undo button focused');
          await sleep(width === 1280 ? 8500 : 1500);
          assert.equal((await toastInfo(page)).btn, 'Undo', 'toast stays open while Undo has focus');

          await page.keyboard.press('Enter');
          await until(async () => (await rowTitles(page)).length === 4, 'Alpha restored via Enter on Undo');
          await until(async () => page.evaluate(() => {
            const a = document.activeElement;
            return !!(a && a.closest('#plsongs [data-srow="0"]') && a.matches('[data-smore], [data-cmore]'));
          }), 'focus returns to restored Alpha row ⋯');
          if (width === 360) await page.screenshot({ path: path.join(SHOTS, 'after-undo-restored-360.png') });
          assert.deepEqual(state.errors, []);
        } finally { await context.close(); }
      });
    }
  } finally {
    await browser.close();
  }
  if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
  }
  console.log('all collection-remove-undo checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
