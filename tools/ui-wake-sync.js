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

async function setupWakePage(browser, width, { mobile = false, initialTitle = 'Before Sleep', tracks = [fx.track] } = {}) {
  const stateObj = {
    currentZones: [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(1, initialTitle))],
    outputs: [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }],
    tracks: [...tracks],
    wsCount: 0,
    ignorePings: false,
    zonesFetches: 0,
    libFetches: 0,
    lastWs: null,
    seq: 1,
  };
  const { context, page, state } = await fx.create(browser, width, {
    mobile,
    zone: 'living',
    tracks: stateObj.tracks,
    fixtures: {
      '/outputs': { body: stateObj.outputs },
      '/zones/living/queue': { body: stateObj.currentZones[0].queue },
    },
  });
  await context.route(/\/v1\/(?:zones|info|library\/tracks)(?:\?|$)/, async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname === '/v1/zones') {
      stateObj.zonesFetches++;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stateObj.currentZones) });
    }
    if (u.pathname === '/v1/info') {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: stateObj.tracks.length, albums: 1, artists: 2, files: stateObj.tracks.length, missing_files: 0 } }) });
    }
    if (u.pathname === '/v1/library/tracks') {
      stateObj.libFetches++;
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
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'wake-boot', library_rev: 0, zones: stateObj.currentZones }));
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
      const connHidden = await page.evaluate(() => document.querySelector('#connbar')?.hidden);
      check(!!barUpdated && env.zonesFetches > zonesBefore, `app resume [${ENGINE}]: pmdesktop:resumed refreshes /zones without visibilitychange`);
      check(!!wsReopened && state.errors.length === 0, `app resume [${ENGINE}]: dead ws.send exception caught and fresh WS opened cleanly (errors=${state.errors.length})`);
      check(connHidden === true, `app resume [${ENGINE}]: no red disconnect bar flashed across resume`);

      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(12, 'Live After App Resume'))];
      env.lastWs.send(JSON.stringify({ type: 'zone', seq: ++env.seq, state: env.currentZones[0] }));
      const liveUpdated = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Live After App Resume'), 2500);
      check(!!liveUpdated, `app resume [${ENGINE}]: reopened event stream delivers live zone updates`);

      await page.screenshot({ path: path.join(SHOTS, '01-phone-app-resumed.png') });
      await fx.cleanCopy(page);
      await context.close();
    }

    // 2) Early `pmdesktop:resumed` while visibilityState is still 'hidden' + deferred library refresh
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

      const zonesBefore = env.zonesFetches;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(21, 'Early Resume Track'))];
      await page.evaluate(() => { window.dispatchEvent(new Event('pmdesktop:resumed')); });

      const zoneUpdated = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Early Resume Track'), 2500);
      const libUpdated = await until(() => page.evaluate(() => document.body.innerText.includes('Road Home')), 2500);
      check(!!zoneUpdated && env.zonesFetches > zonesBefore, `app early resume [${ENGINE}]: forced resume syncs zone even before visibilityState flips`);
      check(!!libUpdated && env.libFetches > libBefore && state.errors.length === 0, `app early resume [${ENGINE}]: forced resume flushes deferred library refresh`);

      await fx.cleanCopy(page);
      await context.close();
    }

    // 3) Desktop browser `window` focus without visibilitychange (plus search input focus isolation & stalled ping recovery)
    {
      const { context, page, state, env } = await setupWakePage(browser, 1280, { initialTitle: 'Before Window Focus' });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Before Window Focus');

      await sleep(150);
      const zonesBeforeInput = env.zonesFetches;
      await page.click('#search');
      await sleep(150);
      check(env.zonesFetches === zonesBeforeInput, `desktop focus [${ENGINE}]: focusing an in-page input does not trigger wake sync`);

      const zonesBefore = env.zonesFetches;
      const wsBefore = env.wsCount;
      env.ignorePings = true;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(31, 'After Window Focus'))];
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });

      const focusUpdated = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'After Window Focus'), 2500);
      const wsRecovered = await until(() => env.wsCount > wsBefore, 4000);
      const connHidden = await page.evaluate(() => document.querySelector('#connbar')?.hidden);
      check(!!focusUpdated && env.zonesFetches > zonesBefore, `desktop focus [${ENGINE}]: window focus refreshes /zones without visibilitychange`);
      check(!!wsRecovered && connHidden === true, `desktop focus [${ENGINE}]: unresponsive WS replaced without red banner`);

      env.ignorePings = false;
      const liveWs = env.lastWs;
      env.currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(32, 'Live Desktop Focus'))];
      liveWs.send(JSON.stringify({ type: 'zone', seq: ++env.seq, state: env.currentZones[0] }));
      const liveFocus = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Live Desktop Focus'), 2500);
      check(!!wsRecovered && liveWs.__wsId > wsBefore && !!liveFocus && state.errors.length === 0,
        `desktop focus [${ENGINE}]: recovered WS (${wsBefore}->${liveWs.__wsId}) delivers live events`);

      await page.screenshot({ path: path.join(SHOTS, '02-desktop-focused.png') });
      await fx.cleanCopy(page);
      await context.close();
    }

    // 4) Browser `document` resume without visibilitychange + silently closed WS + fresh CONNECTING WS preserved
    {
      const { context, page, state, env } = await setupWakePage(browser, 1280, { initialTitle: 'Before Doc Resume' });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Before Doc Resume');

      await sleep(150);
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
      const connHidden = await page.evaluate(() => document.querySelector('#connbar')?.hidden);
      check(!!docResumed && env.zonesFetches > zonesBefore, `document resume [${ENGINE}]: freeze resume refreshes /zones without visibilitychange`);
      check(!!wsReplaced && connHidden === true, `document resume [${ENGINE}]: silently closed WS reopened cleanly`);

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

    console.log(`wake-sync (${ENGINE}): ${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  } finally {
    await browser.close();
  }
})();
