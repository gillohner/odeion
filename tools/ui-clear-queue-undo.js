// Clear queue carries Undo (no confirmation dialog) when the node supports queue_undo:
//   * desktop (#qclear) and phone (⋯ › Clear queue) send DELETE /zones/{id}/queue without a prior
//     GET snapshot and show an Undo toast (>= 44 px target on phone);
//   * Undo sends POST /zones/{id}/queue/undo and restores order, sources, selected place,
//     repeat, and shuffle while keeping the zone stopped without sending any transport command
//     (and without calling GET /queue + POST /load);
//   * on an older node without queue_undo, Clear works as before without offering Undo;
//   * works for owner and listener on open zones;
//   * on 409 (queue changed meanwhile), refuses to overwrite and explains why (no Try again);
//   * on 429 (with Retry-After) or offline/lost Undo answer, keeps Undo recoverable via Try again;
//   * on a lost DELETE answer (network error/drop after node cleared it), reconciles via GET /queue
//     and still offers Undo;
//   * keeps keyboard focus on #qradio after Clear, holds the toast while Undo is focused, and returns
//     focus to #qclear / #qmenu after pressing Undo with Enter.
//   node tools/ui-clear-queue-undo.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'clear-queue-undo-shots'));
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

const baseTracks = [
  { ...fx.track, id: 1, title: 'Song 1', mbid: null, canonical_uri: null },
  { ...fx.track, id: 4, title: 'Song 4', mbid: null, canonical_uri: null },
  { ...fx.track, id: 5, title: 'Song 5', mbid: null, canonical_uri: null },
];
const mixedItems = [
  { id: 101, uri: 'track:1', track_id: 1, title: 'Song 1', artist: 'Sefa', album: 'Journey', duration_ms: 180000 },
  { id: 102, uri: 'tidal:track:42', title: 'Song 2', artist: 'D-Sturb', album: 'Next', duration_ms: 210000 },
  { id: 103, uri: 'qobuz:track:99', title: 'Song 3', artist: 'Sub Zero', album: 'Live', duration_ms: 200000 },
  { id: 104, uri: 'track:4', track_id: 4, title: 'Song 4', artist: 'Sefa', album: 'Journey', duration_ms: 195000 },
];
const rows = (page) => page.evaluate(() => [...document.querySelectorAll('.queue [data-qrow]')].map((r) => r.querySelector('.name')?.textContent.trim() || ''));
const curIndex = (page) => page.evaluate(() => [...document.querySelectorAll('.queue [data-qrow]')].findIndex((r) => r.classList.contains('cur')));
const toastInfo = (page) => page.evaluate(() => {
  const t = document.getElementById('toast');
  const b = t && t.querySelector('.toast-act');
  const words = t ? [...t.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim() : '';
  return {
    shown: !!(t && t.classList.contains('show')),
    words,
    role: t ? t.getAttribute('role') : null,
    live: t ? t.getAttribute('aria-live') : null,
    btn: b ? b.textContent.trim() : null,
    btnH: b ? b.getBoundingClientRect().height : 0,
  };
});

async function setupZone(browser, width, opts = {}) {
  const initial = (opts.items || mixedItems).map((it) => ({ ...it }));
  const Z = {
    id: 'z1',
    name: 'Kitchen',
    output: 'upnp:z1',
    transport: opts.transport || 'playing',
    now_playing: opts.transport === 'stopped' ? null : (opts.index != null ? { item: initial[opts.index], index: opts.index, position_ms: opts.positionMs ?? 15000, duration_ms: initial[opts.index].duration_ms } : { item: initial[1], index: 1, position_ms: 15000, duration_ms: initial[1].duration_ms }),
    queue: initial.map((it) => ({ ...it })),
    queue_index: opts.index != null ? opts.index : 1,
    queue_version: 1,
    repeat: opts.repeat || 'all',
    shuffle: !!opts.shuffle,
    radio: !!opts.radio,
    error: null,
    acked: 1,
    volume: { percent: 40 },
  };
  let items = initial.map((it) => ({ ...it }));
  let savedClear = null;
  const stateRef = {
    offline: false,
    dropDeleteAnswer: false,
    failQueueGetOnce: false,
    dropUndoAnswer: false,
    undo429Left: 0,
    retryAfterSec: null,
    holdUndoOnce: null,
    holdQueueGetOnce: null,
    queueGetsTotal: 0,
    loads: [],
    transports: [],
    deletes: 0,
    undos: 0,
    queueGetsBeforeDelete: 0,
    queueGetsAfterUndo: 0,
    sock: null,
    setItems: (next) => {
      items = next.map((x) => ({ ...x }));
      Z.queue = items.map((x) => ({ ...x }));
      Z.queue_version++;
    },
  };
  const infoBody = {
    name: 'Fixture node',
    offline: false,
    library: { tracks: baseTracks.length, albums: 1, artists: 2, files: 1, missing_files: 0 },
    ...(opts.oldNode ? {} : { queue_undo: true }),
  };
  const fixtures = {
    '/info': { body: infoBody },
    '/zones': { get body() { return [Z]; } },
    '/zones/z1': { get body() { return Z; } },
    '/zones/z1/queue': { get body() { return items; } },
    '/outputs': { body: [{ id: 'upnp:z1', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
  };
  const run = await fx.create(browser, width, {
    mobile: width < 600,
    zone: 'z1',
    role: opts.role || 'owner',
    tracks: baseTracks,
    fixtures,
  });
  await run.context.routeWebSocket(/\/v1\/events/, (ws) => {
    stateRef.sock = ws;
    ws.onMessage((m) => {
      try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {}
    });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] }));
  });
  await run.context.route(/\/v1\/zones\/z1(\/.*)?$/, async (r) => {
    const req = r.request();
    const m = req.method();
    const pathname = new URL(req.url()).pathname;
    if (stateRef.offline && (pathname === '/v1/zones/z1' || pathname === '/v1/zones/z1/queue/undo')) {
      return r.abort('failed');
    }
    if (pathname === '/v1/zones/z1/queue' && m === 'GET') {
      stateRef.queueGetsTotal++;
      if (stateRef.deletes === 0) stateRef.queueGetsBeforeDelete++;
      if (stateRef.undos > 0) stateRef.queueGetsAfterUndo++;
      if (stateRef.failQueueGetOnce) {
        stateRef.failQueueGetOnce = false;
        return r.abort('failed');
      }
      if (stateRef.holdQueueGetOnce) {
        const snapBody = JSON.stringify(items.map((x) => ({ ...x })));
        const gate = stateRef.holdQueueGetOnce;
        stateRef.holdQueueGetOnce = null;
        await gate;
        return r.fulfill({ status: 200, contentType: 'application/json', body: snapBody });
      }
      return r.fallback();
    }
    if (pathname === '/v1/zones/z1/queue' && m === 'DELETE') {
      stateRef.deletes++;
      if (items.length > 0) {
        savedClear = {
          items: items.map((x) => ({ ...x })),
          index: Z.queue_index,
          transport: Z.transport,
          repeat: Z.repeat,
          shuffle: Z.shuffle,
          radio: Z.radio,
          now_playing: Z.now_playing ? { ...Z.now_playing } : null,
          cleared_version: Z.queue_version + 1,
          restored: false,
          restored_version: null,
        };
      }
      const clearedCount = items.length;
      items = [];
      Z.queue = [];
      Z.transport = 'stopped';
      Z.now_playing = null;
      Z.queue_index = null;
      Z.queue_version++;
      if (stateRef.dropDeleteAnswer) {
        stateRef.dropDeleteAnswer = false;
        return r.abort('failed');
      }
      return r.fulfill({
        status: 204,
        headers: { 'x-cleared-count': String(clearedCount) },
        body: '',
      });
    }
    if (pathname === '/v1/zones/z1/queue/undo' && m === 'POST') {
      stateRef.undos++;
      if (stateRef.undo429Left > 0) {
        stateRef.undo429Left--;
        const headers = stateRef.retryAfterSec != null ? { 'retry-after': String(stateRef.retryAfterSec) } : {};
        return r.fulfill({
          status: 429,
          headers,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Too many requests' }),
        });
      }
      if (!savedClear) {
        return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Nothing to undo: that cleared queue is no longer kept' }) });
      }
      if (savedClear.restored) {
        if (Z.queue_version === savedClear.restored_version) {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Z) });
        }
        return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'The queue changed meanwhile' }) });
      }
      if (Z.queue_version !== savedClear.cleared_version) {
        return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'The queue changed meanwhile' }) });
      }
      items = savedClear.items.map((it, k) => ({ ...it, id: 200 + k }));
      Z.queue = items.map((it) => ({ ...it }));
      Z.queue_index = savedClear.index;
      Z.transport = 'stopped';
      Z.repeat = savedClear.repeat;
      Z.radio = savedClear.radio;
      Z.shuffle = savedClear.shuffle;
      Z.queue_version++;
      Z.now_playing = null;
      savedClear.restored = true;
      savedClear.restored_version = Z.queue_version;
      if (stateRef.dropUndoAnswer) {
        stateRef.dropUndoAnswer = false;
        return r.abort('failed');
      }
      const undoBody = JSON.stringify(Z);
      if (stateRef.holdUndoOnce) {
        const gate = stateRef.holdUndoOnce;
        stateRef.holdUndoOnce = null;
        await gate;
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: undoBody });
    }
    if (pathname === '/v1/zones/z1/load' && m === 'POST') {
      stateRef.loads.push(JSON.parse(req.postData() || '{}'));
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Z) });
    }
    if (pathname === '/v1/zones/z1/transport' && m === 'POST') {
      stateRef.transports.push(JSON.parse(req.postData() || '{}'));
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Z) });
    }
    return r.fallback();
  });
  await fx.go(run.page, '/queue');
  await until(async () => (await rows(run.page)).length === initial.length, `${width}: initial queue shows`);
  await sleep(200);
  return { ...run, Z, ref: stateRef };
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  const check = async (label, fn) => {
    try { await fn(); console.log('ok   ' + label); }
    catch (e) { failed++; console.log('FAIL ' + label + '\n     ' + e.message.split('\n').slice(0, 4).join(' ')); }
  };
  try {
    // 1. Desktop (1280) & Phone (360): Clear sends DELETE without prior GET; Undo sends POST /queue/undo
    for (const width of [1280, 360]) {
      await check(`${width}: Clear queue shows Undo (no dialog) and POST /queue/undo restores exact order & selected song`, async () => {
        const { page, context, state, ref, Z } = await setupZone(browser, width, { shuffle: true });
        try {
          const getsBefore = ref.queueGetsBeforeDelete;
          if (width === 1280) await page.click('#qclear');
          else {
            await page.click('#qmenu');
            await page.locator('[data-mi]', { hasText: 'Clear queue' }).click();
          }
          await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'queue cleared');
          assert.equal(ref.queueGetsBeforeDelete, getsBefore, 'Clear did not read GET /queue before DELETE');
          assert.equal(await page.locator('dialog[open]').count(), 0, 'no confirmation dialog opened');
          const t = await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'Undo toast appears');
          assert.equal(t.words, 'Cleared 4 songs from queue', 'cleared toast wording');
          if (width < 600) assert.ok(t.btnH >= 44, `phone Undo touch target >= 44 px (${t.btnH})`);
          await page.screenshot({ path: path.join(SHOTS, `after-clear-toast-${width}.png`) });

          await page.click('#toast .toast-act');
          await until(async () => ref.undos === 1 && (await rows(page)).length === 4, 'queue restored via POST /queue/undo');
          await sleep(150);
          assert.equal(ref.queueGetsAfterUndo, 0, 'Undo skipped redundant GET /queue after POST /queue/undo returned ZoneState');
          assert.equal(ref.loads.length, 0, 'POST /load was NOT used');
          assert.equal(ref.transports.length, 0, 'POST /transport was NOT used');
          assert.equal(Z.transport, 'stopped', 'zone stays stopped after Undo');
          assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4'], 'UI rows restored in order');
          assert.equal(await curIndex(page), 1, 'Song 2 stays selected');
          const rt = await until(async () => { const x = await toastInfo(page); return x.shown && /Restored 4 songs/.test(x.words) ? x : false; }, 'restored toast');
          assert.equal(rt.words, 'Restored 4 songs to queue');
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          assert.ok(over <= 0, `no horizontal overflow (${over})`);
          await page.screenshot({ path: path.join(SHOTS, `after-undo-restored-${width}.png`) });
          assert.deepEqual(state.errors, [], 'no page errors');
          assert.deepEqual(state.unhandled.filter((u) => /^\/zones\b/.test(u)), [], 'no unhandled zone endpoints');
        } finally { await context.close(); }
      });
    }

    // 1b. Stopped zone keeps its selected place after Clear + Undo without starting playback
    await check('1280: stopped zone keeps selected place on Undo without sending transport', async () => {
      const { page, context, state, ref } = await setupZone(browser, 1280, { transport: 'stopped', index: 1 });
      try {
        await page.click('#qclear');
        await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'stopped queue cleared');
        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 1 && (await rows(page)).length === 4, 'stopped queue restored');
        assert.equal(ref.transports.length, 0, 'no transport command sent');
        assert.equal(await curIndex(page), 1, 'Song 2 stays selected on stopped zone');
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });
    // 2. Old node (no queue_undo capability): Clear works as before without Undo
    await check('1280: older node without queue_undo clears without offering Undo', async () => {
      const { page, context, state, ref } = await setupZone(browser, 1280, { oldNode: true });
      try {
        await page.click('#qclear');
        await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'old node queue cleared');
        await sleep(300);
        const t = await toastInfo(page);
        assert.notEqual(t.btn, 'Undo', `older node must not offer Undo (${JSON.stringify(t)})`);
        assert.equal(ref.undos, 0, 'no undo call sent');
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    // 3. Listener (360 phone): same rights as Clear, POST /queue/undo restores all cleared items
    await check('360: listener Clear queue + Undo restores queue via POST /queue/undo', async () => {
      const { page, context, state, ref } = await setupZone(browser, 360, { role: 'listener' });
      try {
        await page.click('#qmenu');
        await page.locator('[data-mi]', { hasText: 'Clear queue' }).click();
        await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'listener cleared queue');
        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 1 && (await rows(page)).length === 4, 'listener restored queue');
        assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4']);
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    // 4. Undo after another change (409 Conflict): refuses to overwrite new songs, no Try again
    await check('1280: Undo after another change (409) refuses to overwrite new song and says why', async () => {
      const { page, context, state, ref } = await setupZone(browser, 1280);
      try {
        await page.click('#qclear');
        await until(async () => (await rows(page)).length === 0, 'queue cleared');
        ref.setItems([{ id: 301, uri: 'track:5', track_id: 5, title: 'Song 5', artist: 'Sefa', album: 'New', duration_ms: 150000 }]);
        await page.click('#toast .toast-act');
        const et = await until(async () => { const x = await toastInfo(page); return x.shown && x.role === 'alert' && /changed meanwhile/.test(x.words) ? x : false; }, 'changed meanwhile alert');
        assert.equal(et.words, 'Couldn’t put 4 songs back: the queue changed meanwhile');
        assert.equal(et.btn, null, '409 conflict does not offer Try again');
        assert.equal(ref.loads.length, 0, 'POST /load was NOT called');
        await until(async () => (await rows(page)).join(',') === 'Song 5', 'new song stayed in queue');
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    // 5. 429 on Undo (with Retry-After): keeps Undo recoverable via Try again and respects Retry-After
    await check('1280: 429 on Undo keeps Try again pressable and respects Retry-After before succeeding', async () => {
      const { page, context, state, ref } = await setupZone(browser, 1280);
      try {
        await page.click('#qclear');
        await until(async () => (await rows(page)).length === 0, 'queue cleared');
        ref.undo429Left = 1;
        ref.retryAfterSec = 1;
        await page.click('#toast .toast-act');
        const et = await until(async () => { const x = await toastInfo(page); return x.shown && x.role === 'alert' && x.btn === 'Try again' ? x : false; }, '429 error toast with Try again');
        assert.match(et.words, /^Couldn’t restore the queue:/);
        assert.equal((await rows(page)).length, 0, 'queue stayed empty after 429');

        const retryAt = Date.now();
        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 2 && (await rows(page)).length === 4, 'restored on Try again after 429');
        assert.ok(Date.now() - retryAt >= 750, `waited Retry-After before second Undo (${Date.now() - retryAt} ms)`);
        assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4']);
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    // 6. Lost DELETE answer: reconciles with node, still offers Undo, and restores
    await check('1280: lost DELETE answer reconciles with empty queue and still offers Undo', async () => {
      const { page, context, state, ref } = await setupZone(browser, 1280);
      try {
        ref.dropDeleteAnswer = true;
        await page.click('#qclear');
        await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'queue cleared despite dropped DELETE answer');
        const t = await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'Undo toast offered after reconciliation');
        assert.equal(t.words, 'Cleared 4 songs from queue');

        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 1 && (await rows(page)).length === 4, 'restored after lost DELETE answer');
        assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4']);
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    // 6b. Lost DELETE + failed reconciliation GET + concurrent add by another controller: Try again must NOT re-delete
    await check('1280: Try again after lost DELETE and failed GET does not delete newer items or overwrite Undo snapshot', async () => {
      const { page, context, state, ref } = await setupZone(browser, 1280);
      try {
        ref.dropDeleteAnswer = true;
        ref.failQueueGetOnce = true;
        await page.click('#qclear');
        const et = await until(async () => { const x = await toastInfo(page); return x.shown && x.role === 'alert' && x.btn === 'Try again' ? x : false; }, 'lost DELETE + failed GET shows Try again');
        assert.match(et.words, /^Couldn’t clear the queue:/);
        assert.equal(ref.deletes, 1, 'initial DELETE ran once');

        // Another controller adds Song 5 to the zone before Alice presses Try again
        ref.setItems([{ id: 301, uri: 'track:5', track_id: 5, title: 'Song 5', artist: 'Sefa', album: 'New', duration_ms: 150000 }]);
        await page.click('#toast .toast-act');
        const nt = await until(async () => { const x = await toastInfo(page); return x.shown && /isn’t empty/.test(x.words) ? x : false; }, 'non-empty notice without re-delete');
        assert.equal(nt.btn, null, 'non-empty reconciliation does not offer another retry-delete');
        assert.equal(ref.deletes, 1, 'Try again must NOT send a second DELETE');
        await until(async () => (await rows(page)).join(',') === 'Song 5', 'queue redraws with newly added Song 5 intact');
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    // 7. Lost Undo answer + offline retry: Try again repeats POST /queue/undo harmlessly
    await check('1280: lost Undo answer keeps Try again and repeating POST /queue/undo succeeds cleanly', async () => {
      const { page, context, state, ref } = await setupZone(browser, 1280);
      try {
        await page.click('#qclear');
        await until(async () => (await rows(page)).length === 0, 'queue cleared');
        ref.dropUndoAnswer = true;
        await page.click('#toast .toast-act');
        const et = await until(async () => { const x = await toastInfo(page); return x.shown && x.role === 'alert' && x.btn === 'Try again' ? x : false; }, 'lost Undo answer shows Try again');
        assert.match(et.words, /^Couldn’t restore the queue:/);

        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 2 && (await rows(page)).length === 4, 'second Undo idempotently succeeds');
        const rt = await until(async () => { const x = await toastInfo(page); return x.shown && /Restored 4 songs/.test(x.words) ? x : false; }, 'restored toast on repeat');
        assert.equal(rt.words, 'Restored 4 songs to queue');
        assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4']);
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    // 8. Keyboard focus on Undo: stays on #qradio after Clear, holds toast while focused, returns focus to #qclear / #qmenu
    for (const width of [1280, 360]) {
      await check(`${width}: keyboard focus holds Undo toast and returns to ${width === 1280 ? '#qclear' : '#qmenu'} after Enter`, async () => {
        const { page, context, state, ref } = await setupZone(browser, width);
        try {
          if (width === 1280) {
            await page.focus('#qclear');
            await page.keyboard.press('Enter');
          } else {
            await page.focus('#qmenu');
            await page.keyboard.press('Enter');
            const item = page.locator('[data-mi]', { hasText: 'Clear queue' }).first();
            await item.waitFor();
            await item.focus();
            await page.keyboard.press('Enter');
          }
          await until(async () => (await rows(page)).length === 0, 'queue cleared');
          await until(async () => page.evaluate(() => document.activeElement && document.activeElement.id === 'qradio'), 'focus falls back to #qradio');

          await page.focus('#toast .toast-act');
          await until(async () => page.evaluate(() => document.activeElement && document.activeElement.matches('#toast .toast-act')), 'Undo focused');
          await sleep(width === 1280 ? 8500 : 1500);
          assert.equal((await toastInfo(page)).btn, 'Undo', 'toast stays while Undo is focused');

          await page.keyboard.press('Enter');
          await until(async () => ref.undos === 1 && (await rows(page)).length === 4, 'Undo restored via Enter');
          const wantId = width === 1280 ? 'qclear' : 'qmenu';
          await until(async () => page.evaluate((id) => document.activeElement && document.activeElement.id === id, wantId), `focus returned to #${wantId}`);
          assert.deepEqual(state.errors, [], 'no page errors');
        } finally { await context.close(); }
      });
    }

    // 9. This browser & node-less phone mode: Clear with Undo, conflict guard, and keyboard focus
    const setupBrowserQueue = async (width, opts = {}) => {
      const initial = (opts.items || mixedItems).map((it) => ({ ...it }));
      const browserAt = { index: opts.index != null ? opts.index : 1, id: initial[opts.index != null ? opts.index : 1].id, pos: opts.pos ?? 12 };
      const fixtures = {
        '/info': {
          body: opts.offlinePhone
            ? { mode: 'phone', name: 'This phone', offline: false, capabilities: ['search', 'items', 'sources'], library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } }
            : { name: 'Fixture node', offline: false, capabilities: ['search', 'items', 'bookmarks', 'collections', 'tags', 'songs', 'home'], library: { tracks: baseTracks.length, albums: 1, artists: 2, files: 1, missing_files: 0 }, queue_undo: true },
        },
        '/zones': { body: [] },
        '/outputs': { body: [] },
      };
      const run = await fx.create(browser, width, {
        mobile: width < 600,
        zone: 'browser',
        role: opts.role || 'owner',
        tracks: opts.offlinePhone ? [] : baseTracks,
        fixtures,
      });
      await run.context.addInitScript(({ q, at, shuffle, repeat, android }) => {
        if (android) window.pmDesktop = { platform: 'android', version: '1.0.0' };
        localStorage.setItem('pm.browserQueue', JSON.stringify(q));
        localStorage.setItem('pm.browserAt', JSON.stringify(at));
        if (shuffle) localStorage.setItem('pm.shuffle', 'on');
        else localStorage.removeItem('pm.shuffle');
        if (repeat) localStorage.setItem('pm.repeat', repeat);
        else localStorage.removeItem('pm.repeat');
      }, { q: initial, at: browserAt, shuffle: !!opts.shuffle, repeat: opts.repeat || 'all', android: !!opts.android });
      await fx.go(run.page, '/queue');
      await until(async () => (await rows(run.page)).length === initial.length, `${width}: initial browser queue shows`);
      await sleep(200);
      return run;
    };

    for (const width of [1280, 360]) {
      await check(`${width}: This browser Clear shows Undo and restores queue, selected song, modes, and storage without playing`, async () => {
        const { page, context, state } = await setupBrowserQueue(width, { shuffle: true, repeat: 'all' });
        try {
          if (width === 1280) await page.click('#qclear');
          else {
            await page.click('#qmenu');
            await page.locator('[data-mi]', { hasText: 'Clear queue' }).click();
          }
          await until(async () => (await rows(page)).length === 0, 'browser queue cleared');
          const t = await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'Undo toast appears for This browser');
          assert.equal(t.words, 'Cleared 4 songs from queue', 'cleared toast wording');
          if (width < 600) assert.ok(t.btnH >= 44, `phone Undo touch target >= 44 px (${t.btnH})`);
          const storedEmpty = await page.evaluate(() => ({ q: localStorage.getItem('pm.browserQueue'), at: localStorage.getItem('pm.browserAt') }));
          assert.equal(storedEmpty.q, '[]', 'pm.browserQueue cleared');
          assert.equal(storedEmpty.at, null, 'pm.browserAt cleared');
          await page.screenshot({ path: path.join(SHOTS, `after-browser-clear-toast-${width}.png`) });

          await page.click('#toast .toast-act');
          await until(async () => (await rows(page)).length === 4, 'browser queue restored via Undo');
          assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4'], 'UI rows restored in order');
          assert.equal(await curIndex(page), 1, 'Song 2 stays selected');
          const restored = await page.evaluate(() => ({
            now: window.pmPlayer.now(),
            qLen: window.pmPlayer.queue().length,
            shuffle: localStorage.getItem('pm.shuffle'),
            repeat: localStorage.getItem('pm.repeat'),
            storedLen: JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length,
          }));
          assert.equal(restored.now.paused, true, 'stays paused after Undo');
          assert.equal(restored.now.index, 1, 'browserIndex restored to 1');
          assert.equal(restored.qLen, 4, '4 songs in browserQueue');
          assert.equal(restored.shuffle, 'on', 'shuffle mode kept');
          assert.equal(restored.repeat, 'all', 'repeat mode kept');
          assert.equal(restored.storedLen, 4, 'pm.browserQueue restored');
          const rt = await until(async () => { const x = await toastInfo(page); return x.shown && /Restored 4 songs/.test(x.words) ? x : false; }, 'restored toast');
          assert.equal(rt.words, 'Restored 4 songs to queue');
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          assert.ok(over <= 0, `no horizontal overflow (${over})`);
          assert.equal(state.hits.filter((h) => h.m !== 'GET').length, 0, 'no node mutations sent');
          await page.screenshot({ path: path.join(SHOTS, `after-browser-undo-restored-${width}.png`) });
          assert.deepEqual(state.errors, [], 'no page errors');
        } finally { await context.close(); }
      });
    }

    await check('360: node-less phone mode Clear queue + Undo restores local queue (including saved pm.browserAt before play)', async () => {
      const { page, context, state } = await setupBrowserQueue(360, { offlinePhone: true, android: true });
      try {
        await page.click('#qmenu');
        await page.locator('[data-mi]', { hasText: 'Clear queue' }).click();
        await until(async () => (await rows(page)).length === 0, 'offline phone queue cleared');
        const t = await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'Undo toast appears in phone mode');
        assert.ok(t.btnH >= 44, `phone mode Undo target >= 44 px (${t.btnH})`);
        await page.click('#toast .toast-act');
        await until(async () => (await rows(page)).length === 4, 'offline phone queue restored');
        assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4']);
        assert.equal(await curIndex(page), 1, 'Song 2 stays selected from saved pm.browserAt');
        assert.equal(await page.evaluate(() => window.pmPlayer.now().paused), true, 'stays paused after Undo');
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(over <= 0, `no horizontal overflow (${over})`);
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    await check('1280: This browser Undo after switching to a node zone restores queue without hijacking active zone audio or MediaSession', async () => {
      const Z1 = {
        id: 'z1', name: 'Kitchen', output: 'upnp:z1', transport: 'playing',
        now_playing: { item: { id: 901, uri: 'track:1', title: 'Kitchen Song', artist: 'Sefa', album: 'Journey', duration_ms: 180000 }, index: 0, position_ms: 5000, duration_ms: 180000 },
        queue: [{ id: 901, uri: 'track:1', title: 'Kitchen Song', artist: 'Sefa', album: 'Journey', duration_ms: 180000 }],
        queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, volume: { percent: 40 },
      };
      const fixtures = {
        '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['search', 'items', 'bookmarks', 'collections', 'tags', 'songs', 'home'], library: { tracks: baseTracks.length, albums: 1, artists: 2, files: 1, missing_files: 0 }, queue_undo: true } },
        '/zones': { body: [Z1] },
        '/zones/z1': { body: Z1 },
        '/zones/z1/queue': { body: Z1.queue },
        '/outputs': { body: [{ id: 'upnp:z1', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
      };
      const run = await fx.create(browser, 1280, { zone: 'browser', tracks: baseTracks, fixtures });
      await run.context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => {
          try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {}
        });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z1] }));
      });
      await run.context.addInitScript((q) => {
        localStorage.setItem('pm.browserQueue', q);
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 1, id: 102, pos: 12 }));
      }, JSON.stringify(mixedItems));
      try {
        await fx.go(run.page, '/queue');
        await until(async () => (await rows(run.page)).length === 4, 'initial browser queue shows');
        await run.page.click('#qclear');
        await until(async () => (await rows(run.page)).length === 0, 'browser queue cleared');

        await run.page.click('#zonebtn');
        await run.page.locator('#zonepop [data-zone="z1"]').click();
        await until(async () => (await rows(run.page)).join(',') === 'Kitchen Song', 'switched to Kitchen zone');
        await run.page.evaluate(() => {
          window.__metaUpdates = [];
          if (navigator.mediaSession) {
            const orig = Object.getOwnPropertyDescriptor(MediaSession.prototype, 'metadata')?.set;
            Object.defineProperty(navigator.mediaSession, 'metadata', {
              configurable: true,
              set(v) { window.__metaUpdates.push(v ? v.title : null); if (orig) orig.call(this, v); },
            });
          }
        });

        await run.page.click('#toast .toast-act');
        const rt = await until(async () => { const x = await toastInfo(run.page); return x.shown && /Restored 4 songs/.test(x.words) ? x : false; }, 'restored toast');
        assert.equal(rt.words, 'Restored 4 songs to queue');
        const checkState = await run.page.evaluate(() => ({
          zone: localStorage.getItem('pm.zone'),
          qLen: window.pmPlayer.queue().length,
          src: window.pmPlayer.now().src,
          metaUpdates: window.__metaUpdates || [],
          storedLen: JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length,
        }));
        assert.equal(checkState.zone, 'z1', 'Kitchen stays selected');
        assert.equal(checkState.qLen, 4, 'browser queue restored');
        assert.equal(checkState.storedLen, 4, 'pm.browserQueue restored');
        assert.equal(checkState.src, '', 'audio src stays empty while another zone is active');
        assert.deepEqual(checkState.metaUpdates, [], 'MediaSession not hijacked by browser queue restore');
        assert.deepEqual(run.state.errors, [], 'no page errors');
      } finally { await run.context.close(); }
    });

    await check('1280: node-zone Undo does not overwrite newer queue when WebSocket zone event arrives in flight', async () => {
      const { page, context, state, ref, Z } = await setupZone(browser, 1280);
      try {
        await page.click('#qclear');
        await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'queue cleared');
        let releaseUndo = null;
        ref.holdUndoOnce = new Promise((r) => { releaseUndo = r; });
        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 1, 'Undo POST in flight');

        const newer = [{ id: 501, uri: 'track:5', track_id: 5, title: 'Song 5', artist: 'Sefa', album: 'New', duration_ms: 150000 }];
        ref.setItems(newer);
        Z.queue_version++;
        ref.sock.send(JSON.stringify({ type: 'zone', seq: 99, state: { ...Z, queue: newer } }));
        await until(async () => (await rows(page)).join(',') === 'Song 5', 'newer WebSocket queue renders before Undo resolves');
        const undoRes = page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/zones/z1/queue/undo' && res.request().method() === 'POST');
        releaseUndo();
        await undoRes;
        await sleep(150);
        assert.equal((await rows(page)).join(','), 'Song 5', `newer WebSocket queue wins over stale Undo (${await rows(page)})`);
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    await check('1280: node-zone Undo invalidates older in-flight GET /queue so late pre-Undo response cannot overwrite restored queue', async () => {
      const { page, context, state, ref, Z } = await setupZone(browser, 1280);
      try {
        await page.click('#qclear');
        await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'queue cleared');
        let releaseQueueGet = null;
        ref.holdQueueGetOnce = new Promise((r) => { releaseQueueGet = r; });
        const getsBefore = ref.queueGetsTotal;
        // DELETE bumped Z.queue_version to 2 while state.zones['z1'] is still at 1, so sending Z triggers a pre-Undo GET /queue without changing cleared_version.
        ref.sock.send(JSON.stringify({ type: 'zone', seq: 98, state: { ...Z, queue: [] } }));
        await until(async () => ref.queueGetsTotal > getsBefore, 'pre-Undo GET /queue in flight');

        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 1 && (await rows(page)).length === 4, 'queue restored via POST /queue/undo');
        assert.equal(ref.queueGetsAfterUndo, 0, 'Undo skipped extra GET /queue');

        const getRes = page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/zones/z1/queue' && res.request().method() === 'GET');
        releaseQueueGet();
        await getRes;
        await sleep(100);
        // Trigger queueShown() via a zone event with unchanged queue_version: if state.queue was overwritten with [], Queue turns empty.
        ref.sock.send(JSON.stringify({ type: 'zone', seq: 99, state: { ...Z } }));
        await sleep(150);
        assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4'], 'stale pre-Undo GET /queue did not overwrite restored state.queue');
        assert.equal(ref.queueGetsAfterUndo, 0, 'no redundant GET /queue triggered after stale pre-Undo response');
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    await check('1280: node-zone Undo invalidates older in-flight Queue-page refreshQueue(false, true)', async () => {
      const { page, context, state, ref, Z } = await setupZone(browser, 1280);
      try {
        await page.click('#qclear');
        await until(async () => ref.deletes === 1 && (await rows(page)).length === 0, 'queue cleared');
        await page.click('.nav-item[data-view="library"]');
        await page.waitForSelector('#main .page-head');

        let releaseQueueGet = null;
        ref.holdQueueGetOnce = new Promise((r) => { releaseQueueGet = r; });
        const getsBefore = ref.queueGetsTotal;
        await page.goBack();
        await until(async () => ref.queueGetsTotal > getsBefore, 'Queue-page refreshQueue(false, true) in flight');

        await page.click('#toast .toast-act');
        await until(async () => ref.undos === 1 && (await rows(page)).length === 4, 'queue restored via POST /queue/undo');
        assert.equal(ref.queueGetsAfterUndo, 0, 'Undo skipped extra GET /queue');

        const getRes = page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/zones/z1/queue' && res.request().method() === 'GET');
        releaseQueueGet();
        await getRes;
        await sleep(100);
        ref.sock.send(JSON.stringify({ type: 'zone', seq: 99, state: { ...Z } }));
        await sleep(150);
        assert.deepEqual(await rows(page), ['Song 1', 'Song 2', 'Song 3', 'Song 4'], 'late refreshQueue(false, true) did not overwrite restored state.queue');
        assert.equal(ref.queueGetsAfterUndo, 0, 'no redundant GET /queue triggered after late ownDraw response');
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    await check('1280: This browser Clear then delayed second Play then Undo clears Starting… immediately', async () => {
      const fixtures = {
        '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['search', 'items', 'bookmarks', 'collections', 'tags', 'songs', 'home'], library: { tracks: baseTracks.length, albums: 1, artists: 2, files: 1, missing_files: 0 }, queue_undo: true } },
        '/zones': { body: [] },
        '/outputs': { body: [] },
        '/playlists': { body: [{ id: 'c2', name: 'Library List', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' }] },
        '/playlists/c2': { body: { summary: { id: 'c2', name: 'Library List', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' }, playlist: { id: 'c2', name: 'Library List', items: [{ uri: fx.SONG }] }, tracks: [baseTracks[0]], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] } },
        '/playlists/c2/play-from': { body: { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: baseTracks[0].title, artist: 'Sefa', track_id: baseTracks[0].id, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] } },
      };
      const run = await fx.create(browser, 1280, { zone: 'browser', tracks: baseTracks, fixtures });
      let releasePlay = null;
      let playHit = false;
      const holdPat = /\/v1\/playlists\/c2\/play-from$/;
      await run.page.route(holdPat, async (r) => {
        playHit = true;
        if (releasePlay) {
          const p = new Promise((res) => { const prev = releasePlay; releasePlay = () => { prev(); res(); }; });
          await p;
        }
        return r.fallback();
      });
      await run.context.addInitScript((q) => {
        localStorage.setItem('pm.browserQueue', q);
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 1, id: 102, pos: 12 }));
      }, JSON.stringify(mixedItems));
      try {
        await fx.go(run.page, '/queue');
        await until(async () => (await rows(run.page)).length === 4, '4 songs in browser queue');
        await run.page.click('#qclear');
        await until(async () => (await rows(run.page)).length === 0, 'browser queue cleared');

        await run.page.click('.nav-item[data-view="playlists"]');
        await run.page.waitForSelector('[data-plplay="c2"]');
        releasePlay = () => {};
        await run.page.click('[data-plplay="c2"]');
        await until(async () => playHit && (await run.page.locator('.player .np-wait').count()) === 1, 'Starting… indicator shown for delayed second Play');

        await run.page.click('#toast .toast-act');
        await until(async () => (await run.page.evaluate(() => window.pmPlayer.queue().length)) === 4, 'Undo restored 4 songs');
        const waitCount = await run.page.locator('.player .np-wait').count();
        assert.equal(waitCount, 0, 'Starting… indicator cleared immediately on Undo');
        const barTitle = await run.page.textContent('.player .np-title');
        assert.equal(barTitle.trim(), 'Song 2', 'restored song shown in player bar immediately');

        const resWait = run.page.waitForResponse((res) => holdPat.test(new URL(res.url()).pathname));
        releasePlay();
        await resWait;
        await sleep(150);
        assert.deepEqual(await run.page.evaluate(() => window.pmPlayer.queue().map((x) => x.title)), ['Song 1', 'Song 2', 'Song 3', 'Song 4'], 'late second Play did not overwrite restored queue');
        assert.equal(await run.page.evaluate(() => window.pmPlayer.now().paused), true, 'late second Play did not start playback');
        assert.deepEqual(run.state.errors, [], 'no page errors');
      } finally { await run.context.close(); }
    });

    await check('1280: node-zone Spotify Connect unaffected by browser Clear+Undo while browser Connect is canceled by Clear', async () => {
      const z1 = { id: 'z1', name: 'Kitchen', output: 'upnp:z1', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const connectFixtures = {
        '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['search', 'items', 'bookmarks', 'collections', 'tags', 'songs', 'home'], library: { tracks: baseTracks.length, albums: 1, artists: 2, files: 1, missing_files: 0 }, queue_undo: true } },
        '/item/album/lib-7': {
          body: {
            kind: 'album', id: 'lib-7', uri: null, target: {}, title: 'Spotify Album', artist: { name: 'Sefa', id: 'lib-11' }, album: null, year: 2020, image: null, source: 'spotify', source_id: 'sp7',
            plays_from: { service: 'spotify', kind: 'album', id: 'album:sp7', label: 'Spotify · plays on a Connect device', mode: 'connect' },
            connect: ['spotify'],
            songs: [{ no: 1, title: 'Sp 1', artist: 'Sefa', artist_id: 'lib-11', album_id: 'lib-7', duration_ms: 180000, uri: 'spotify:track:sp1', id: 'sp-1', page: 'sp-1' }],
            total_ms: 180000, albums: [], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library',
          },
        },
        '/item/album/lib-7/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
        '/zones': { body: [z1] }, '/zones/z1': { body: z1 }, '/zones/z1/queue': { body: [] },
        '/outputs': { body: [{ id: 'upnp:z1', name: 'Kitchen', kind: 'upnp', caps: {} }] },
        '/sources/spotify/devices': { body: [{ id: 'sp-phone', name: 'Phone', type: 'Smartphone', is_active: true }] },
        '/sources/spotify/play': { body: {} },
      };
      const run = await fx.create(browser, 1280, { zone: 'z1', tracks: baseTracks, fixtures: connectFixtures });
      await run.context.routeWebSocket(/\/v1\/events/, (w) => {
        w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); });
        w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1] }));
      });
      let releaseDevs = null;
      let devHits = 0;
      await run.page.route('**/v1/sources/spotify/devices', async (r) => {
        devHits++;
        if (releaseDevs) {
          const p = new Promise((res) => { const prev = releaseDevs; releaseDevs = () => { prev(); res(); }; });
          await p;
        }
        return r.fallback();
      });
      await run.context.addInitScript((q) => {
        localStorage.setItem('pm.browserQueue', q);
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 1, id: 102, pos: 12 }));
      }, JSON.stringify(mixedItems));
      try {
        // 1. Node-zone Connect start held, then user switches to This browser and clears + undoes browser queue
        await fx.go(run.page, '/album/lib-7');
        await run.page.waitForSelector('#iplay');
        await run.page.click('#zonebtn');
        await run.page.waitForSelector('#zonepop [data-zone="z1"]');
        await run.page.click('#zonepop [data-zone="z1"]');
        await until(async () => (await run.page.textContent('#zonename')).trim() === 'Kitchen', 'selected Kitchen node zone before Connect Play');
        releaseDevs = () => {};
        await run.page.click('#iplay');
        await until(async () => devHits === 1, 'node-zone Connect GET /devices in flight');

        await run.page.click('#zonebtn');
        await run.page.waitForSelector('#zonepop [data-zone="browser"]');
        await run.page.click('#zonepop [data-zone="browser"]');
        await run.page.click('#np');
        await run.page.waitForSelector('#npqfull, #npq');
        await run.page.click(await run.page.locator('#npq').isVisible() ? '#npq' : '#npqfull');
        await until(async () => (await rows(run.page)).length === 4, 'switched to This browser Queue (4 songs)');
        await run.page.click('#qclear');
        await until(async () => (await rows(run.page)).length === 0, 'cleared browser queue');
        await run.page.click('#toast .toast-act');
        await until(async () => (await rows(run.page)).length === 4, 'undid browser clear');

        const devRes1 = run.page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/sources/spotify/devices');
        releaseDevs();
        await devRes1;
        await until(async () => run.state.hits.filter((h) => h.v === '/sources/spotify/play').length === 1, 'node-zone Spotify Connect still started after browser Clear+Undo');

        // 2. Browser-zone Connect start held, then browser Clear cancels it
        await fx.go(run.page, '/album/lib-7');
        await run.page.waitForSelector('#iplay');
        releaseDevs = () => {};
        await run.page.click('#iplay');
        await until(async () => devHits === 2, 'browser Connect GET /devices in flight');

        await run.page.click('#np');
        await run.page.waitForSelector('#npqfull, #npq');
        await run.page.click(await run.page.locator('#npq').isVisible() ? '#npq' : '#npqfull');
        await until(async () => (await rows(run.page)).length === 4, 'on This browser Queue (4 songs)');
        await run.page.click('#qclear');
        await until(async () => (await rows(run.page)).length === 0, 'cleared browser queue while browser Connect in flight');

        const devRes2 = run.page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/sources/spotify/devices');
        releaseDevs();
        await devRes2;
        await sleep(150);
        assert.equal(run.state.hits.filter((h) => h.v === '/sources/spotify/play').length, 1, 'browser Clear canceled in-flight browser Connect start');
        assert.deepEqual(run.state.errors, [], 'no page errors');
      } finally { await run.context.close(); }
    });

    await check('1280: This browser Clear invalidates in-flight library/service Play so late response neither starts playback nor blocks Undo', async () => {
      for (const kind of ['library', 'service']) {
        const colId = kind === 'library' ? 'c2' : 'c1';
        const fixtures = {
          '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['search', 'items', 'bookmarks', 'collections', 'tags', 'songs', 'home'], library: { tracks: baseTracks.length, albums: 1, artists: 2, files: 1, missing_files: 0 }, queue_undo: true } },
          '/zones': { body: [] },
          '/outputs': { body: [] },
          '/playlists': {
            body: [
              { id: 'c1', name: 'Tidal List', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' },
              { id: 'c2', name: 'Library List', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' },
            ],
          },
          '/playlists/c1': { body: { summary: { id: 'c1', name: 'Tidal List', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' }, playlist: { id: 'c1', name: 'Tidal List', items: [{ uri: 'https://tidal.com/track/101' }] }, tracks: [null], entries: [{ kind: 'track', uri: 'https://tidal.com/track/101' }], local_tracks: [] } },
          '/playlists/c1/play-from': { body: { order: { order: ['tidal'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }] }, own_order: false, items: [{ index: 0, uri: 'https://tidal.com/track/101', title: 'Tidal Tune', artist: 'Artist', album: 'Album', duration_ms: 180000, plays_from: { service: 'tidal', label: 'TIDAL', uri: 'tidal:track:101' }, sources: [] }] } },
          '/playlists/c2': { body: { summary: { id: 'c2', name: 'Library List', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' }, playlist: { id: 'c2', name: 'Library List', items: [{ uri: fx.SONG }] }, tracks: [baseTracks[0]], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] } },
          '/playlists/c2/play-from': { body: { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: baseTracks[0].title, artist: 'Sefa', track_id: baseTracks[0].id, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] } },
        };
        const run = await fx.create(browser, 1280, { zone: 'browser', tracks: baseTracks, fixtures });
        let releasePlay = null;
        let playHit = false;
        const holdPat = new RegExp(`\\/v1\\/playlists\\/${colId}\\/play-from$`);
        await run.page.route(holdPat, async (r) => {
          playHit = true;
          if (releasePlay) {
            const p = new Promise((res) => { const prev = releasePlay; releasePlay = () => { prev(); res(); }; });
            await p;
          }
          return r.fallback();
        });
        await run.context.addInitScript((q) => {
          localStorage.setItem('pm.browserQueue', q);
          localStorage.setItem('pm.browserAt', JSON.stringify({ index: 1, id: 102, pos: 12 }));
        }, JSON.stringify(mixedItems));
        try {
          await fx.go(run.page, '/playlists');
          await run.page.waitForSelector(`[data-plplay="${colId}"]`);
          releasePlay = () => {};
          await run.page.click(`[data-plplay="${colId}"]`);
          await until(async () => playHit, `${kind}: delayed Play read in flight`);

          await run.page.click('#np');
          await run.page.waitForSelector('#npqfull, #npq');
          await run.page.click(await run.page.locator('#npq').isVisible() ? '#npq' : '#npqfull');
          await until(async () => (await rows(run.page)).length === 4, `${kind}: Queue page rendered with 4 songs`);
          await run.page.click('#qclear');
          await until(async () => (await rows(run.page)).length === 0, `${kind}: browser queue cleared`);

          const resWait = run.page.waitForResponse((res) => holdPat.test(new URL(res.url()).pathname));
          releasePlay();
          await resWait;
          await sleep(150);
          assert.deepEqual(await rows(run.page), [], `${kind}: late Play response did not repopulate cleared queue`);
          assert.equal(await run.page.evaluate(() => window.pmPlayer.now().src), '', `${kind}: late Play response did not start playback`);

          await run.page.click('#toast .toast-act');
          await until(async () => (await rows(run.page)).length === 4, `${kind}: Undo still restores the 4 cleared songs`);
          assert.deepEqual(run.state.errors, [], `${kind}: no page errors`);
        } finally { await run.context.close(); }
      }
    });

    await check('1280: This browser Undo after new queue loaded refuses to overwrite and says why', async () => {
      const { page, context, state } = await setupBrowserQueue(1280);
      try {
        await page.click('#qclear');
        await until(async () => (await rows(page)).length === 0, 'browser queue cleared');
        await page.evaluate(() => window.pmPlayer.play([{ uri: 'track:5', track_id: 5, title: 'Song 5', artist: 'Sefa', album: 'New', duration_ms: 150000 }]));
        await until(async () => (await rows(page)).join(',') === 'Song 5', 'new song queued');
        await page.click('#toast .toast-act');
        const et = await until(async () => { const x = await toastInfo(page); return x.shown && x.role === 'alert' && /changed meanwhile/.test(x.words) ? x : false; }, 'changed meanwhile alert');
        assert.equal(et.words, 'Couldn’t put 4 songs back: the queue changed meanwhile');
        assert.equal(et.btn, null, 'conflict does not offer Try again');
        assert.equal((await rows(page)).join(','), 'Song 5', 'new song stayed in queue');
        assert.deepEqual(state.errors, [], 'no page errors');
      } finally { await context.close(); }
    });

    for (const width of [1280, 360]) {
      await check(`${width}: This browser keyboard focus holds Undo toast and returns to ${width === 1280 ? '#qclear' : '#qmenu'} after Enter`, async () => {
        const { page, context, state } = await setupBrowserQueue(width);
        try {
          if (width === 1280) {
            await page.focus('#qclear');
            await page.keyboard.press('Enter');
          } else {
            await page.focus('#qmenu');
            await page.keyboard.press('Enter');
            const item = page.locator('[data-mi]', { hasText: 'Clear queue' }).first();
            await item.waitFor();
            await item.focus();
            await page.keyboard.press('Enter');
          }
          await until(async () => (await rows(page)).length === 0, 'browser queue cleared');
          await until(async () => page.evaluate(() => document.activeElement && document.activeElement.id === 'qmine'), 'focus falls back to #qmine');

          await page.focus('#toast .toast-act');
          await until(async () => page.evaluate(() => document.activeElement && document.activeElement.matches('#toast .toast-act')), 'Undo focused');
          await sleep(1500);
          assert.equal((await toastInfo(page)).btn, 'Undo', 'toast stays while Undo is focused');

          await page.keyboard.press('Enter');
          await until(async () => (await rows(page)).length === 4, 'browser Undo restored via Enter');
          const wantId = width === 1280 ? 'qclear' : 'qmenu';
          await until(async () => page.evaluate((id) => document.activeElement && document.activeElement.id === id, wantId), `focus returned to #${wantId}`);
          assert.deepEqual(state.errors, [], 'no page errors');
        } finally { await context.close(); }
      });
    }

    await check('1280: AI queue Undo restoring empty queue advances browserQueueMark so overlapping Clear Undo cannot restore stale songs', async () => {
      const rate = 8000;
      const wav = Buffer.alloc(44 + rate, 128);
      wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
      wav.write('data', 36); wav.writeUInt32LE(rate, 40);
      const fixtures = {
        '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['search', 'items', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'], library: { tracks: baseTracks.length, albums: 1, artists: 2, files: 1, missing_files: 0 }, queue_undo: true } },
        '/zones': { body: [] },
        '/outputs': { body: [] },
        '/ai/status': { body: { enabled: true, configured: true, provider: 'openai_compatible', model: 'llama3.2' } },
        '/ai/ask': {
          body: {
            reply: 'Two songs.',
            title_suggestion: 'Late Dub',
            picks: [
              { track_id: baseTracks[0].id, title: baseTracks[0].title, artist: 'Sefa', album: 'Journey', duration_ms: 180000, reason: 'matches' },
              { track_id: baseTracks[1].id, title: baseTracks[1].title, artist: 'Sefa', album: 'Journey', duration_ms: 195000, reason: 'matches' },
            ],
            dropped_count: 0,
            suggested_rules: null,
          },
        },
      };
      const run = await fx.create(browser, 1280, { zone: 'browser', tracks: baseTracks, fixtures });
      await run.page.route(/\/v1\/library\/tracks\/\d+\/file/, (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: wav }));
      await run.context.addInitScript(() => {
        localStorage.setItem('pm.browserQueue', '[]');
        localStorage.removeItem('pm.browserAt');
      });
      try {
        const { page } = run;
        await fx.go(page, '/queue');
        await page.waitForSelector('#qask:not([hidden])');
        await page.click('#qask');
        await page.waitForSelector('#aiinput');
        await page.fill('#aiinput', 'dub');
        await page.click('#aisubmit');
        await page.waitForSelector('#aiundo');
        await until(async () => (await rows(page)).length === 2, 'AI queued 2 songs');

        // Close Ask, clear the browser queue (shows Clear Undo toast), reopen Ask, undo AI back to empty,
        // close Ask, and click Clear's overlapping Undo toast -> must refuse instead of restoring stale songs.
        await page.keyboard.press('Escape');
        await page.locator('dialog[open].ai-dialog').waitFor({ state: 'detached' });
        await page.click('#qclear');
        await until(async () => (await rows(page)).length === 0, 'browser queue cleared');
        const clearToast = await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'Clear Undo toast up');
        assert.equal(clearToast.words, 'Cleared 2 songs from queue');

        await page.click('#qask');
        await page.waitForSelector('#aiundo');
        await page.click('#aiundo');
        await page.waitForFunction(() => /Restored the previous queue/.test(document.querySelector('.ai-queue-status')?.textContent || ''));
        await page.keyboard.press('Escape');
        await page.locator('dialog[open].ai-dialog').waitFor({ state: 'detached' });

        await until(async () => { const x = await toastInfo(page); return x.shown && x.btn === 'Undo' ? x : false; }, 'Clear Undo toast still up');
        await page.click('#toast .toast-act');
        const et = await until(async () => { const x = await toastInfo(page); return x.shown && x.role === 'alert' && /changed meanwhile/.test(x.words) ? x : false; }, 'Clear Undo refuses after AI Undo');
        assert.equal(et.words, 'Couldn’t put 2 songs back: the queue changed meanwhile');
        assert.deepEqual(await rows(page), [], 'browser queue stays empty after refused Clear Undo');
        assert.deepEqual(run.state.errors, [], 'no page errors');
      } finally { await run.context.close(); }
    });
  } finally {
    await browser.close();
  }
  if (failed) { console.log(`${failed} failed`); process.exit(1); }
  console.log('all clear-queue-undo checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
