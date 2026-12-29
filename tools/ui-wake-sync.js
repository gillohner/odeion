// Wake and return-to-front sync checks for app (`pmdesktop:resumed`) and browser (`focus`, `resume`).
// Runs under Chromium (default for ui-fixtures-run.js) or WebKit (PM_PW_ENGINE=webkit / --engine webkit):
//   node tools/ui-wake-sync.js [<repo> <shots>] [--engine chromium|webkit]
const rawArgs = process.argv.slice(2);
let cliEngine = '';
const posArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--engine' && i + 1 < rawArgs.length) cliEngine = rawArgs[++i];
  else posArgs.push(rawArgs[i]);
}
process.argv = [process.argv[0], process.argv[1], ...posArgs];

const pw = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const ENGINE = cliEngine || process.env.PM_PW_ENGINE || 'chromium';
const SHOTS = path.resolve(posArgs[1] || path.join(process.env.TMPDIR || '.', 'wake-sync-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() <= end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* ignore transient navigation context */ }
    await sleep(40);
  }
  return null;
};

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const makeSong = (id, title, artist = 'Dr. Peacock', album = 'Trip to the Wild') => ({
  id, uri: `track:${id}`, title, artist, album, duration_ms: 210000,
});
const makeZone = (id, name, output, transport = 'playing', song = makeSong(1, 'Initial Song')) => ({
  id, name, output, transport,
  queue: [song, makeSong(2, 'Second Song')],
  queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1,
  sync: 'single', crossfade_ms: 0, volume: { percent: 25, muted: false },
  now_playing: song ? { item: song, index: 0, position_ms: 32000, duration_ms: 210000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } } : null,
});

const watchConnFlash = () => pageEvaluateWatch();
function pageEvaluateWatch() {
  return () => {
    const bar = document.querySelector('#connbar');
    window.__connFlashed = !!bar && !bar.hidden;
    if (!bar || window.__connObs) return;
    window.__connObs = new MutationObserver(() => {
      if (!bar.hidden) window.__connFlashed = true;
    });
    window.__connObs.observe(bar, { attributes: true, attributeFilter: ['hidden', 'class'] });
  };
}

async function setupWakePage(browser, width, { mobile = false, initialTitle = 'Before Sleep', tracks = [fx.track], queueStatus = 200 } = {}) {
  const stateObj = {
    currentZones: [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(1, initialTitle))],
    outputs: [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }],
    tracks: [...tracks],
    wsCount: 0,
    ignorePings: false,
    holdNewWsSnapshot: false,
    failLibStatus: 0,
    queueStatus,
    zonesFetches: 0,
    queueFetches: 0,
    libFetches: 0,
    transportHits: [],
    lastWs: null,
    seq: 0,
  };
  const { context, page, state } = await fx.create(browser, width, {
    mobile,
    zone: 'living',
    tracks: stateObj.tracks,
    fixtures: {
      '/outputs': { body: stateObj.outputs },
    },
  });
  await context.route(/\/v1\/(?:zones(?:\/living\/(?:transport|queue))?|info|library\/tracks)(?:\?|$)/, async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname === '/v1/zones') {
      stateObj.zonesFetches++;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stateObj.currentZones) });
    }
    if (u.pathname === '/v1/zones/living/queue') {
      stateObj.queueFetches++;
      if (stateObj.queueStatus !== 200) {
        return r.fulfill({ status: stateObj.queueStatus, contentType: 'application/json', body: JSON.stringify({ error: 'Fixture endpoint unavailable' }) });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stateObj.currentZones[0].queue) });
    }
    if (u.pathname === '/v1/zones/living/transport' && r.request().method() === 'POST') {
      const b = JSON.parse(r.request().postData() || '{}');
      stateObj.transportHits.push(b);
      if (b.action === 'pause') stateObj.currentZones[0].transport = 'paused';
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stateObj.currentZones[0]) });
    }
    if (u.pathname === '/v1/info') {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: stateObj.tracks.length, albums: 1, artists: 2, files: stateObj.tracks.length, missing_files: 0 } }) });
    }
    if (u.pathname === '/v1/library/tracks') {
      stateObj.libFetches++;
      if (stateObj.failLibStatus) {
        return r.fulfill({ status: stateObj.failLibStatus, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary library error' }) });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: stateObj.tracks, next: null }) });
    }
    return r.fallback();
  });
  await context.routeWebSocket(/\/v1\/events/, (ws) => {
    stateObj.wsCount++;
    const wsId = stateObj.wsCount;
    ws.__wsId = wsId;
    stateObj.lastWs = ws;
    ws.onMessage((m) => {
      let j; try { j = JSON.parse(m); } catch { return; }
      if (j.type === 'ping' && !stateObj.ignorePings) ws.send(JSON.stringify({ type: 'pong', id: j.id }));
    });
    if (!stateObj.holdNewWsSnapshot || wsId === 1) {
      ws.send(JSON.stringify({ type: 'snapshot', seq: stateObj.seq, boot: 'wake-boot', library_rev: 0, zones: stateObj.currentZones }));
    }
  });
  await context.addInitScript(() => {
    const OrigWS = window.WebSocket;
    window.WebSocket = function (...a) {
      const w = new OrigWS(...a);
      window.__lastWs = w;
      return w;
    };
    window.WebSocket.prototype = OrigWS.prototype;
  });
  return { context, page, state, env: stateObj };
}

(async () => {
  const browserType = pw[ENGINE] || pw.chromium;
  const browser = await browserType.launch();
  try {
    // 1) App `pmdesktop:resumed` without visibilitychange, plus send() throwing on a dead WebSocket
    {
      const { context, page, state, env } = await setupWakePage(browser, 390, { mobile: true, initialTitle: 'Before App Sleep' });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Before App Sleep');

      await sleep(150);
      await page.evaluate(watchConnFlash());
      const zonesBefore = env.zonesFetches;
      const wsBefore = env.wsCount;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(11, 'After App Resume'))];
      await page.evaluate(() => {
        if (window.__lastWs) {
          window.__lastWs.send = () => { throw new Error('WebSocket is already in CLOSING or CLOSED state'); };
        }
        window.dispatchEvent(new Event('pmdesktop:resumed'));
      });

      const barUpdated = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'After App Resume'), 2500);
      const wsReopened = await until(() => env.wsCount > wsBefore, 2500);
      await until(() => page.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected'), 2500);
      const flashed = await page.evaluate(() => window.__connFlashed);
      check(!!barUpdated && env.zonesFetches > zonesBefore, `app resume [${ENGINE}]: pmdesktop:resumed refreshes /zones without visibilitychange`);
      check(!!wsReopened && state.errors.length === 0, `app resume [${ENGINE}]: dead ws.send exception caught and fresh WS opened cleanly (errors=${state.errors.length})`);
      check(flashed === false, `app resume [${ENGINE}]: no red disconnect bar flashed across resume`);

      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(12, 'Live After App Resume'))];
      env.lastWs.send(JSON.stringify({ type: 'zone', seq: ++env.seq, state: env.currentZones[0] }));
      const liveUpdated = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Live After App Resume'), 2500);
      check(!!liveUpdated, `app resume [${ENGINE}]: reopened event stream delivers live zone updates`);

      // Opening Now playing and focusing #npclose must keep its DOM node & focus on an unchanged wake
      await page.click('#npart');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await sleep(150);
      await page.evaluate(() => {
        const b = document.querySelector('#npclose');
        if (b) { b.dataset.tapProbe = '1'; b.focus(); }
      });
      await sleep(150);
      const zonesUnchanged = env.zonesFetches;
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await until(() => env.zonesFetches > zonesUnchanged, 2500);
      await sleep(150);
      const kept = await page.evaluate(() => {
        const b = document.querySelector('#npclose');
        return { sameNode: !!b && b.dataset.tapProbe === '1', focused: document.activeElement === b };
      });
      check(kept.sameNode && kept.focused, `app resume [${ENGINE}]: unchanged focus wake preserves #npclose DOM & focus (${JSON.stringify(kept)})`);

      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(13, 'Updated While Open'))];
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      const npChangedUpdated = await until(() => page.evaluate(() => document.querySelector('#nowplaying h1')?.textContent === 'Updated While Open'), 2500);
      check(!!npChangedUpdated, `app resume [${ENGINE}]: changed song on wake redraws open Now playing`);
      await page.click('#npclose');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });

      await page.screenshot({ path: path.join(SHOTS, '01-phone-app-resumed.png') });
      await fx.cleanCopy(page);
      await context.close();
    }

    // 1b) Missing /queue (404) must not trigger wake queue refetch + Now playing DOM rebuild
    {
      const { context, page, env } = await setupWakePage(browser, 390, { mobile: true, initialTitle: 'Queue 404 Focus', queueStatus: 404 });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Queue 404 Focus');
      await until(() => env.queueFetches >= 1, 2000);
      await sleep(150);

      await page.click('#npart');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await sleep(150);
      await page.evaluate(() => {
        const b = document.querySelector('#npclose');
        if (b) { b.dataset.tapProbe = '1'; b.focus(); }
      });
      await sleep(150);
      const zonesBefore = env.zonesFetches;
      const queueBefore = env.queueFetches;
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await until(() => env.zonesFetches > zonesBefore, 2500);
      await sleep(200);
      const kept404 = await page.evaluate(() => {
        const b = document.querySelector('#npclose');
        return { sameNode: !!b && b.dataset.tapProbe === '1', focused: document.activeElement === b };
      });
      check(kept404.sameNode && kept404.focused && env.queueFetches === queueBefore,
        `queue 404 focus [${ENGINE}]: unchanged wake skips 404 /queue retry and preserves #npclose (${JSON.stringify(kept404)}, q=${queueBefore}->${env.queueFetches})`);
      await context.close();
    }

    // 2) Early `pmdesktop:resumed` while hidden + transient tracks 503 preserves libMissed for visible retry
    {
      const { context, page, state, env } = await setupWakePage(browser, 390, { mobile: true, initialTitle: 'Before Early Resume' });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/tracks');
      await page.waitForFunction(() => document.body.innerText.includes('Journey Through Time'));
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Before Early Resume');

      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      });
      const libBefore = env.libFetches;
      env.tracks = [fx.track, fx.track2];
      env.lastWs.send(JSON.stringify({ type: 'library_changed', seq: ++env.seq }));
      await sleep(150);
      check(env.libFetches === libBefore, `app early resume [${ENGINE}]: library redraw stays deferred while hidden`);

      // Transient 503 on early forced resume must keep libMissed armed so visible/focus retries cleanly
      await sleep(150);
      const zonesBefore = env.zonesFetches;
      env.failLibStatus = 503;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(21, 'Early Resume Track'))];
      await page.evaluate(() => { window.dispatchEvent(new Event('pmdesktop:resumed')); });

      const zoneUpdated = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Early Resume Track'), 2500);
      await until(() => env.libFetches > libBefore, 2500);
      await sleep(150);
      check(!!zoneUpdated && env.zonesFetches > zonesBefore, `app early resume [${ENGINE}]: forced resume syncs zone even before visibilityState flips`);

      env.failLibStatus = 0;
      const libAfterFail = env.libFetches;
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const libRetried = await until(() => env.libFetches > libAfterFail && page.evaluate(() => document.body.innerText.includes('Road Home')), 2500);
      check(!!libRetried && state.errors.length === 0, `app early resume [${ENGINE}]: failed forced library redraw retries on visible and renders Road Home`);

      await fx.cleanCopy(page);
      await context.close();
    }

    // 3) Desktop browser `window` focus + stalled WS replacement preserves link.httpOk after wake HTTP
    {
      const { context, page, state, env } = await setupWakePage(browser, 1280, { initialTitle: 'Before Window Focus' });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Before Window Focus');

      await sleep(150);
      const zonesBeforeInput = env.zonesFetches;
      await page.click('#search');
      await sleep(150);
      check(env.zonesFetches === zonesBeforeInput, `desktop focus [${ENGINE}]: focusing an in-page input does not trigger wake sync`);

      await page.evaluate(watchConnFlash());
      const zonesBefore = env.zonesFetches;
      const wsBefore = env.wsCount;
      env.ignorePings = true;
      env.holdNewWsSnapshot = true;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(31, 'After Window Focus'))];
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });

      const focusUpdated = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'After Window Focus'), 2500);
      const wsRecovered = await until(() => env.wsCount > wsBefore, 4000);
      // Even before the replacement WS sends its snapshot, link.httpOk stays true so Pause goes straight over HTTP
      await page.click('#toggle');
      const sentImmediate = await until(() => env.transportHits.length === 1, 1000);
      check(!!focusUpdated && env.zonesFetches > zonesBefore, `desktop focus [${ENGINE}]: window focus refreshes /zones without visibilitychange`);
      check(!!wsRecovered && !!sentImmediate, `desktop focus [${ENGINE}]: stalled WS replacement preserves HTTP readiness for immediate taps`);

      env.ignorePings = false;
      env.holdNewWsSnapshot = false;
      const liveWs = env.lastWs;
      liveWs.send(JSON.stringify({ type: 'snapshot', seq: env.seq, boot: 'wake-boot', library_rev: 0, zones: env.currentZones }));
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(32, 'Live Desktop Focus'))];
      liveWs.send(JSON.stringify({ type: 'zone', seq: ++env.seq, state: env.currentZones[0] }));
      const liveFocus = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Live Desktop Focus'), 2500);
      const flashed = await page.evaluate(() => window.__connFlashed);
      check(!!wsRecovered && liveWs.__wsId > wsBefore && !!liveFocus && state.errors.length === 0,
        `desktop focus [${ENGINE}]: recovered WS (${wsBefore}->${liveWs.__wsId}) delivers live events`);
      check(flashed === false, `desktop focus [${ENGINE}]: no red disconnect bar flashed during stalled WS replacement`);

      await page.screenshot({ path: path.join(SHOTS, '02-desktop-focused.png') });
      await fx.cleanCopy(page);
      await context.close();
    }

    // 4) Browser `document` resume + silently closed WS + fresh CONNECTING WS preserved
    {
      const { context, page, state, env } = await setupWakePage(browser, 1280, { initialTitle: 'Before Doc Resume' });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Before Doc Resume');

      await sleep(150);
      await page.evaluate(watchConnFlash());
      const zonesBefore = env.zonesFetches;
      const wsBefore = env.wsCount;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(41, 'After Document Resume'))];
      await page.evaluate(() => {
        if (window.__lastWs) {
          window.__lastWs.onclose = null;
          Object.defineProperty(window.__lastWs, 'readyState', { value: 3, configurable: true });
        }
        document.dispatchEvent(new Event('resume'));
      });

      const docResumed = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'After Document Resume'), 2500);
      const wsReplaced = await until(() => env.wsCount > wsBefore, 2500);
      const flashed = await page.evaluate(() => window.__connFlashed);
      check(!!docResumed && env.zonesFetches > zonesBefore, `document resume [${ENGINE}]: freeze resume refreshes /zones without visibilitychange`);
      check(!!wsReplaced && flashed === false, `document resume [${ENGINE}]: silently closed WS reopened cleanly without red banner`);

      // Fresh CONNECTING socket opened right before a focus/resume wake must not be aborted prematurely
      await sleep(150);
      const wsBeforeFresh = env.wsCount;
      const zonesBeforeFresh = env.zonesFetches;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(42, 'Fresh Handshake Kept'))];
      await page.evaluate(() => {
        if (window.__lastWs) {
          Object.defineProperty(window.__lastWs, 'readyState', { value: 0, configurable: true });
        }
        window.dispatchEvent(new Event('focus'));
      });
      const freshKept = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Fresh Handshake Kept'), 2500);
      await sleep(200);
      check(!!freshKept && env.zonesFetches > zonesBeforeFresh && env.wsCount === wsBeforeFresh && state.errors.length === 0,
        `fresh handshake [${ENGINE}]: recent CONNECTING WS (${wsBeforeFresh}->${env.wsCount}) not aborted on wake`);

      // Stale CONNECTING socket aged past WAKE_PING_MS (1500 ms) must be replaced on wake
      await sleep(1650);
      const wsBeforeStale = env.wsCount;
      const zonesBeforeStale = env.zonesFetches;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(43, 'Stale Handshake Replaced'))];
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      const staleReplaced = await until(() => env.wsCount > wsBeforeStale, 2500);
      const staleBar = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Stale Handshake Replaced'), 2500);
      check(!!staleReplaced && !!staleBar && env.zonesFetches > zonesBeforeStale && state.errors.length === 0,
        `stale handshake [${ENGINE}]: CONNECTING WS older than 1500 ms replaced (${wsBeforeStale}->${env.wsCount})`);

      await context.close();
    }

    // 5) Node Queue page wake reconciles zone name, Radio state & zone list even when queue_version is unchanged
    {
      const { context, page, state, env } = await setupWakePage(browser, 1280, { initialTitle: 'Queue Page Wake' });
      await fx.go(page, '/queue');
      await page.waitForFunction(() => (document.querySelector('.page-head')?.textContent || '').includes('Living Room') && /Radio off/.test(document.querySelector('#qradio')?.textContent || ''));

      await sleep(150);
      await page.evaluate(() => {
        const b = document.querySelector('#main [data-qi="0"]');
        if (b) { b.dataset.qProbe = '1'; b.focus(); }
      });
      await sleep(150);
      const qBeforeSame = env.queueFetches;
      const zBeforeSame = env.zonesFetches;
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await until(() => env.zonesFetches > zBeforeSame, 2500);
      await sleep(150);
      const keptQueueRow = await page.evaluate(() => {
        const b = document.querySelector('#main [data-qi="0"]');
        return { sameNode: !!b && b.dataset.qProbe === '1', focused: document.activeElement === b };
      });
      check(keptQueueRow.sameNode && keptQueueRow.focused && env.queueFetches === qBeforeSame,
        `queue page unchanged wake [${ENGINE}]: keeps row DOM & focus without extra /queue fetch (${JSON.stringify(keptQueueRow)}, q=${qBeforeSame}->${env.queueFetches})`);

      await sleep(150);
      const zBeforeMeta = env.zonesFetches;
      const qBeforeMeta = env.queueFetches;
      const renamedZone = makeZone('living', 'Dining Room', 'upnp:living', 'playing', makeSong(1, 'Queue Page Wake'));
      renamedZone.radio = true;
      env.currentZones = [renamedZone, makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'stopped', null)];
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      const reconciled = await until(() => page.evaluate(() => (
        (document.querySelector('.page-head')?.textContent || '').includes('Dining Room')
        && /Radio on/.test(document.querySelector('#qradio')?.textContent || '')
        && !!document.querySelector('#qtransfer')
      )), 2500);
      check(!!reconciled && env.zonesFetches > zBeforeMeta && env.queueFetches === qBeforeMeta + 1 && state.errors.length === 0,
        `queue page wake [${ENGINE}]: reconciles zone name, Radio state & zone list with unchanged queue_version (reconciled=${!!reconciled}, q=${qBeforeMeta}->${env.queueFetches})`);

      await context.close();
    }

    console.log(`wake-sync (${ENGINE}): ${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  } finally {
    await browser.close();
  }
})();
