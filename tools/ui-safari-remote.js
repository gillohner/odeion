// iPhone / iPad Safari PWA remote checks (Part A1-A5).
// Runs under Chromium (default for ui-fixtures-run.js) or WebKit (PM_PW_ENGINE=webkit / --engine webkit):
//   node tools/ui-safari-remote.js [<repo> <shots>] [--engine chromium|webkit]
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
const SHOTS = path.resolve(posArgs[1] || path.join(process.env.TMPDIR || '.', 'safari-remote-shots'));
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
const makeZone = (id, name, output, transport = 'playing', song = makeSong(1, 'Initial Song'), vol = { percent: 25, muted: false }, queue = null) => ({
  id, name, output, transport,
  queue: queue || [song, makeSong(2, 'Second Song'), makeSong(3, 'Third Song')],
  queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1,
  sync: 'single', crossfade_ms: 0, volume: vol,
  now_playing: song ? { item: song, index: 0, position_ms: 32000, duration_ms: 210000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } } : null,
});

(async () => {
  const browserType = pw[ENGINE] || pw.chromium;
  const browser = await browserType.launch();
  try {
    // 1) A1: Wake from background (dead WS ignoring pings + pageshow/visibilitychange) + HTTP press
    {
      let zoneTitle = 'Before Sleep';
      let currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(1, zoneTitle))];
      const outputs = [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }];
      let wsCount = 0;
      let ignorePings = false;
      let zonesFetchesOnWake = 0;
      let transportHits = [];
      let zoneDelayMs = 0;
      let meDelayMs = 0;

      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'living',
        delay: (p) => {
          if (p === '/me') return meDelayMs;
          if (p === '/zones') return zoneDelayMs;
          if (p.includes('/transport')) return 350;
          return 0;
        },
        fixtures: {
          '/outputs': { body: outputs },
          '/zones/living/queue': { body: currentZones[0].queue },
        },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') {
          if (zoneDelayMs) await sleep(zoneDelayMs);
          if (ignorePings) zonesFetchesOnWake++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentZones) });
        }
        if (u.pathname === '/v1/zones/living/transport') {
          await sleep(350);
          const b = JSON.parse(r.request().postData() || '{}');
          transportHits.push({ at: Date.now(), action: b.action, position_ms: b.position_ms });
          if (b.action === 'pause') currentZones[0].transport = 'paused';
          else if (b.action === 'play') currentZones[0].transport = 'playing';
          else if (b.action === 'seek' && currentZones[0].now_playing) currentZones[0].now_playing.position_ms = b.position_ms;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentZones[0]) });
        }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsCount++;
        const id = wsCount;
        ws.onMessage((m) => {
          let j; try { j = JSON.parse(m); } catch { return; }
          if (j.type === 'ping' && !ignorePings) ws.send(JSON.stringify({ type: 'pong', id: j.id }));
        });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'boot-1', library_rev: 0, zones: currentZones }));
        // Silence first socket when simulating suspend
        void id;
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
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Before Sleep');
      const wsBefore = wsCount;

      // Simulate iPhone returning from background with dead socket + updated node track
      zoneTitle = 'Woken Track';
      currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(11, zoneTitle))];
      ignorePings = true;
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pageshow'));
      });

      const wakeUpdated = await until(async () => {
        const txt = await page.evaluate(() => document.querySelector('#np .np-title')?.textContent || '');
        return txt === 'Woken Track';
      }, 2500);
      const connHidden = await page.evaluate(() => document.querySelector('#connbar')?.hidden);
      check(!!wakeUpdated && zonesFetchesOnWake >= 1, `A1 [${ENGINE}]: wake updates song over HTTP immediately even when WS ping stalls`);
      check(connHidden === true, `A1 [${ENGINE}]: no red disconnect bar flashed during normal wake`);

      // Press pause right while old WS hasn't reconnected yet: optimistic + sent over HTTP immediately
      const clickAt = Date.now();
      await page.click('#toggle');
      const immediateLabel = await page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label'));
      check(immediateLabel === 'Play', `A3 [${ENGINE}]: toggle updates optimistically to Play immediately before slow node response`);

      const newWs = await until(() => wsCount > wsBefore, 4000);
      await until(() => transportHits.length === 1, 2500);
      check(!!newWs, `A1 [${ENGINE}]: stale socket dropped after ping timeout and replaced by fresh WS`);
      check(transportHits.length === 1 && transportHits[0].action === 'pause' && (transportHits[0].at - clickAt) < 2500,
        `A1 [${ENGINE}]: press during wake went over HTTP once and was not lost or duplicated (${transportHits.length})`);

      // a3: Socket already CLOSED at wake without firing onclose -> drops stale socket, reopens & updates
      zoneTitle = 'After Closed Wake';
      currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(13, zoneTitle))];
      const wsBeforeClosed = wsCount;
      await page.evaluate(() => {
        if (window.__lastWs) {
          window.__lastWs.onclose = null;
          Object.defineProperty(window.__lastWs, 'readyState', { value: 3, configurable: true });
        }
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const wokeClosed = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'After Closed Wake'), 2500);
      await until(() => wsCount > wsBeforeClosed, 2500);
      check(!!wokeClosed && wsCount > wsBeforeClosed, `a3 [${ENGINE}]: closed-state socket without onclose reopens (${wsBeforeClosed}->${wsCount}) and updates song at wake`);

      // Slow initial /me vs fast /zones + stale pm.bar marker (A2)
      await page.evaluate(() => {
        localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Living Room', title: 'Saved Song', sub: 'Saved Artist', transport: 'playing' }));
      });
      zoneDelayMs = 600;
      meDelayMs = 1100;
      ignorePings = false;
      const navP = fx.go(page, '/');
      const staleSeen = await until(async () => {
        return await page.evaluate(() => {
          const pl = document.querySelector('.player');
          const sub = document.querySelector('#np .np-sub');
          return !!(pl && pl.dataset.stale === '1' && sub && /Last known/.test(sub.textContent || ''));
        }).catch(() => false);
      }, 4000);
      check(!!staleSeen, `A2 [${ENGINE}]: cached pm.bar shows immediately marked as not current (data-stale="1")`);
      const freshBeforeMe = await until(async () => {
        return await page.evaluate(() => {
          const pl = document.querySelector('.player');
          const title = document.querySelector('#np .np-title')?.textContent || '';
          return !!(pl && !pl.dataset.stale && title === 'After Closed Wake');
        }).catch(() => false);
      }, 4000);
      check(!!freshBeforeMe, `A2 [${ENGINE}]: fresh /zones draws player bar before slow /me resolves`);
      await navP.catch(() => {});
      await page.waitForTimeout(100);
      await context.close();
    }

    // 1b) A1: Tapping cached Pause on pm.bar immediately (even as listener, before /me or /outputs) when zone is already paused elsewhere NEVER starts music
    {
      const pausedZone = makeZone('living', 'Living Room', 'upnp:living', 'paused', makeSong(12, 'Paused Elsewhere'));
      const transportHits = [];
      let releaseZones = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'living',
        delay: (p) => (p === '/me' ? 2500 : 0),
        fixtures: {
          '/me': { body: { role: 'listener', key: null, zones: ['living'] } },
          '/outputs': { body: [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
          '/zones/living/queue': { body: pausedZone.queue },
        },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') { await new Promise((res) => { releaseZones = res; }); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([pausedZone]) }); }
        if (u.pathname === '/v1/zones/living/transport') {
          transportHits.push(JSON.parse(r.request().postData() || '{}'));
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pausedZone) });
        }
        return r.fallback();
      });
      let wsSock = null;
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      });
      await context.addInitScript(() => {
        localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Living Room', title: 'Stale Playing', sub: 'Artist', transport: 'playing' }));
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
      await page.setViewportSize({ width: 390, height: 844 });
      const navP = fx.go(page, '/');
      await page.waitForSelector('.player[data-stale="1"] #toggle[aria-label="Pause"]');
      await page.waitForFunction(() => typeof document.querySelector('#toggle')?.onclick === 'function');
      await page.click('#toggle');
      await sleep(80);
      if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'boot-p', library_rev: 0, zones: [pausedZone] }));
      if (releaseZones) releaseZones();
      await until(() => page.evaluate(() => !document.querySelector('.player')?.dataset.stale && document.querySelector('#toggle')?.getAttribute('aria-label') === 'Play'), 4000);
      await sleep(250);
      const barCorrectedToPlay = await page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Play' && !document.querySelector('.player')?.dataset.stale);
      check(barCorrectedToPlay && transportHits.length === 0, `A1 [${ENGINE}]: tapping cached Pause immediately as listener when zone already paused never starts music (hits=${JSON.stringify(transportHits)})`);
      await navP.catch(() => {});
      await context.close();
    }

    // 2) A1: Stuck CONNECTING WebSocket -> falls back to HTTP polling without reload or red bar
    {
      let trackTitle = 'Socket Stuck Initial';
      let currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(1, trackTitle))];
      const outputs = [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }];
      let stallAllWs = false;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'living',
        fixtures: {
          '/outputs': { body: outputs },
          '/zones/living/queue': { body: currentZones[0].queue },
        },
      });
      let zFetches = 0;
      await context.route(/\/v1\/zones$/, async (r) => {
        zFetches++;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentZones) });
      });
      let wsOpens = 0;
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsOpens++;
        if (stallAllWs) {
          ws.onMessage(() => {});
          return;
        }
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'boot-2', library_rev: 0, zones: currentZones }));
        ws.onMessage((m) => {
          let j; try { j = JSON.parse(m); } catch { return; }
          if (j.type === 'ping' && !stallAllWs) ws.send(JSON.stringify({ type: 'pong', id: j.id }));
        });
      });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Socket Stuck Initial');

      // Mark session loaded then force wake with stuck pre-snapshot WS
      await page.evaluate(() => { window.__noReload = 'same-doc'; });
      const zBeforeWake = zFetches;
      stallAllWs = true;
      trackTitle = 'HTTP Fallback Polled';
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      // Wait for wake + fallback + first HTTP poll before switching the next poll's track
      const fallbackStarted = await until(() => zFetches >= zBeforeWake + 3, 30000); // (a read cut at 4 s, then a reconnect: about 22 s)
      trackTitle = 'HTTP Polled Update 2';
      currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(22, trackTitle))];
      const polled = await until(async () => {
        return await page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'HTTP Polled Update 2');
      }, 12000);
      const sameDoc = await page.evaluate(() => window.__noReload === 'same-doc');
      const barHidden = await page.evaluate(() => document.querySelector('#connbar')?.hidden);
      check(!!fallbackStarted && !!polled && sameDoc, `A1 [${ENGINE}]: stuck WS falls back cleanly to HTTP polling without page reload (wsOpens=${wsOpens}, zFetches=${zFetches})`);
      check(barHidden === true, `A1 [${ENGINE}]: HTTP fallback keeps normal connected status without red bar`);
      await context.close();
    }

    // 3) A2 ("This browser" never auto-selected on phone) + A3 (Volume safety, steps, coalescing, group volume, 2-tap move, touch queue) + A4 + A5
    {
      const grpOutputs = [
        { id: 'upnp:z1', name: 'Dining', kind: 'upnp', caps: { hw_volume: 'percent' } },
        { id: 'upnp:z2', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } },
      ];
      let z1 = makeZone('z1', 'Dining', 'upnp:z1', 'playing', makeSong(1, 'Dinner Jazz'), { percent: 20, muted: false });
      let z2 = makeZone('z2', 'Kitchen', 'upnp:z2', 'stopped', null, { percent: 35, muted: false }, []);
      let grp = makeZone('group:z1+z2', 'Dining + Kitchen', 'group:upnp:z1+upnp:z2', 'playing', makeSong(1, 'Dinner Jazz'), { percent: 28, muted: false });
      let grpUnknown = makeZone('group:z1+z2', 'Dining + Kitchen', 'group:upnp:z1+upnp:z2', 'playing', makeSong(1, 'Dinner Jazz'), null);
      let grpMixed = makeZone('group:z1+z3', 'Dining + Fixed', 'group:upnp:z1+upnp:z3', 'playing', makeSong(1, 'Dinner Jazz'), null);
      const grpFixedOut = { id: 'upnp:z3', name: 'Fixed', kind: 'upnp', caps: {} };
      const allOutputs = [...grpOutputs, grpFixedOut];
      const volPosts = [];
      const queueEdits = [];
      let wsSock = null;

      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        delay: (p) => (p.includes('/queue') || p.includes('/transfer') ? 220 : 0),
        fixtures: {
          '/outputs': { body: allOutputs },
        },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        const p = decodeURIComponent(u.pathname.slice(3));
        if (p === '/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1, z2, grp]) });
        if (p === '/zones/z1/queue') { await sleep(220); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1.queue) }); }
        if (p === '/zones/z2/queue') { await sleep(220); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z2.queue) }); }
        if (p === '/zones/z1/volume') {
          const b = JSON.parse(r.request().postData() || '{}');
          volPosts.push({ z: 'z1', ...b });
          if (b.volume && b.volume.percent != null) z1.volume.percent = b.volume.percent;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) });
        }
        if (p === '/zones/z2/volume') {
          const b = JSON.parse(r.request().postData() || '{}');
          volPosts.push({ z: 'z2', ...b });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z2) });
        }
        if (p === '/zones/group:z1+z2/volume') {
          const b = JSON.parse(r.request().postData() || '{}');
          volPosts.push({ z: 'group:z1+z2', ...b });
          if (b.volume && b.volume.percent != null) grp.volume.percent = b.volume.percent;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(grp) });
        }
        if (/^\/zones\/z[12]\/queue\/\d+$/.test(p)) {
          await sleep(220);
          queueEdits.push({ m: r.request().method(), body: r.request().postData() });
          return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        }
        if (p === '/zones/z1/transfer') {
          await sleep(220);
          const b = JSON.parse(r.request().postData() || '{}');
          if (b.to === 'z2') { z2.queue = [...z1.queue]; z2.now_playing = z1.now_playing; z2.transport = 'playing'; z1.queue = []; z1.now_playing = null; z1.transport = 'stopped'; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z2) }); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) });
        }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b3', library_rev: 0, zones: [z1, z2, grp] }));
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
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#zonename')?.textContent === 'Dining');
      const initVolVal = await page.evaluate(() => document.querySelector('#vol')?.getAttribute('value'));
      check(initVolVal === '-60', `A3 [${ENGINE}]: initial #vol value in HTML is safe (-60), not 0 dB (got ${initVolVal})`);
      check(await page.evaluate(() => document.querySelector('#zonename')?.textContent) === 'Dining',
        `A2 [${ENGINE}]: phone with no saved zone chooses active speaker zone, never "This browser"`);

      // Simulate active zone removal -> keeps unavailable zone selected, never falls back to "This browser", and restores when it returns
      wsSock.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'z1' }));
      await until(() => page.evaluate(() => /Dining \(unavailable\)/.test(document.querySelector('#zonename')?.textContent || '')), 1500);
      const afterRemoveName = await page.evaluate(() => document.querySelector('#zonename')?.textContent || '');
      check(afterRemoveName !== 'This browser' && /Dining \(unavailable\)/.test(afterRemoveName),
        `A2 [${ENGINE}]: zone_removed keeps missing zone unavailable on phone, never "This browser" (got "${afterRemoveName}")`);

      // Re-restore z1 for control checks
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 2, boot: 'b3', library_rev: 0, zones: [z1, z2, grp] }));
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Dining'), 2500);
      await page.evaluate(() => { localStorage.setItem('pm.zone', 'z1'); });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Dinner Jazz');

      // Open Now Playing -> test touch anti-jump & step buttons & coalescing
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npvol');
      await until(() => page.evaluate(() => document.querySelector('#npvol')?.value === '20'), 2500);

      // Accidental real touchscreen tap at 95% of track on #npvol must NOT jump volume!
      const beforeTouchCount = volPosts.length;
      const npVolBox = await until(async () => { const b = await page.locator('#npvol').boundingBox().catch(() => null); return b && b.width > 0 ? b : null; }, 2500);
      await page.touchscreen.tap(npVolBox.x + npVolBox.width * 0.95, npVolBox.y + npVolBox.height / 2);
      await sleep(200);
      const touchBlocked = await page.evaluate(() => document.querySelector('#npvol')?.value);
      check(Number(touchBlocked) === 20 && volPosts.length === beforeTouchCount,
        `A3 [${ENGINE}]: accidental first-touch track tap at 95% on #npvol does not jump volume or send loud value (val=${touchBlocked}, posts=${volPosts.length - beforeTouchCount})`);

      // Multi-finger touch on slider (finger 1 starts far from thumb at 85% so touchDrag engages, finger 2 at 10% must NOT move it)
      await page.evaluate(() => {
        const el = document.querySelector('#npvol');
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 1, clientX: r.left + r.width * 0.85, clientY: r.top + r.height / 2, isPrimary: true }));
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', pointerId: 2, clientX: r.left + r.width * 0.1, clientY: r.top + r.height / 2, isPrimary: false }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 2, clientX: r.left + r.width * 0.1, clientY: r.top + r.height / 2, isPrimary: false }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 1, clientX: r.left + r.width * 0.85, clientY: r.top + r.height / 2, isPrimary: true }));
      });
      await sleep(150);
      check(volPosts.length === beforeTouchCount && Number(await page.evaluate(() => document.querySelector('#npvol')?.value)) === 20,
        `A3 [${ENGINE}]: second finger on #npvol is ignored (${volPosts.length - beforeTouchCount} posts)`);

      // A key pressed right after a tap far from the level: the tap's own late input and change still set nothing
      const lateTap = await page.evaluate(() => {
        const el = document.querySelector('#npvol');
        const r = el.getBoundingClientRect();
        const at = { bubbles: true, pointerType: 'touch', pointerId: 5, isPrimary: true, clientX: r.left + r.width * 0.95, clientY: r.top + r.height / 2 };
        el.dispatchEvent(new PointerEvent('pointerdown', at));
        el.dispatchEvent(new PointerEvent('pointerup', at));
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
        el.value = '95';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        // (longer than the 250 ms in which the app takes a late change for the tap's; started after it, so it can't end before)
        return new Promise((done) => { setTimeout(() => done(document.querySelector('#npvol').value), 300); });
      });
      check(lateTap === '20' && volPosts.length === beforeTouchCount, `A3 [${ENGINE}]: a key pressed right after a far tap on #npvol lets no loud level through (${lateTap}, ${volPosts.length - beforeTouchCount} posts)`);

      // No -/+ step buttons in Now playing; Mute keeps >= 44px hit target, slider takes free width, and keyboard arrow adjusts by 1 step
      const volLayout = await page.evaluate(() => {
        const steps = document.querySelectorAll('.np-vol .vol-step, .np-vol [data-volstep]').length;
        const m = document.querySelector('.np-vol #npmute');
        const s = document.querySelector('.np-vol #npvol');
        const l = document.querySelector('.np-vol .vol-level');
        const mb = m.getBoundingClientRect();
        const sb = s.getBoundingClientRect();
        const lb = l.getBoundingClientRect();
        const bef = getComputedStyle(m, '::before');
        const mw = parseFloat(bef.width) ? mb.width - (parseFloat(bef.left) || 0) - (parseFloat(bef.right) || 0) : mb.width;
        const mh = parseFloat(bef.height) ? mb.height - (parseFloat(bef.top) || 0) - (parseFloat(bef.bottom) || 0) : mb.height;
        const rowH = Math.round(document.querySelector('.np-vol').getBoundingClientRect().height);
        return { steps, mw: Math.round(Math.max(mb.width, mw)), mh: Math.round(Math.max(mb.height, mh)), sh: Math.round(sb.height), sw: Math.round(sb.width), gapL: Math.round(sb.left - mb.right), gapR: Math.round(lb.left - sb.right), rowH };
      });
      check(volLayout.steps === 0 && volLayout.mw >= 44 && volLayout.mh >= 44 && volLayout.sh >= 44 && volLayout.sw >= 180 && volLayout.gapL <= 12 && volLayout.gapR <= 12 && volLayout.rowH <= 24,
        `A4 [${ENGINE}]: Now playing volume has no -/+ buttons, Mute & slider >= 44px targets, slider fills free width (${JSON.stringify(volLayout)})`);
      await page.focus('#npvol');
      await page.keyboard.press('ArrowRight');
      await until(() => volPosts.length > beforeTouchCount, 1000);
      check(volPosts[volPosts.length - 1]?.volume?.percent === 21, `A3 [${ENGINE}]: keyboard arrow on #npvol adjusts by 1% (${volPosts[volPosts.length - 1]?.volume?.percent})`);

      // Coalesce burst of horizontal drags on #npvol (no flood of requests!)
      const beforeBurst = volPosts.length;
      await page.evaluate(() => {
        const el = document.querySelector('#npvol');
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientX: r.left + r.width * 0.9, clientY: r.top + r.height / 2, isPrimary: true }));
        for (let i = 1; i <= 15; i++) {
          el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', clientX: r.left + r.width * 0.9 + i * 3, clientY: r.top + r.height / 2, isPrimary: true }));
        }
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', clientX: r.left + r.width * 0.9 + 45, clientY: r.top + r.height / 2, isPrimary: true }));
      });
      await sleep(300);
      const burstPosts = volPosts.length - beforeBurst;
      check(burstPosts >= 1 && burstPosts <= 3, `A3 [${ENGINE}]: 15 rapid touch drag moves coalesced to <= 3 HTTP requests (sent ${burstPosts})`);

      // Switch to group zone in <= 2 taps (#npzone -> group) & verify group volume (no -/+ steps on group) + member sliders in #volpop
      // (the group's queue is held until the level was read: its answer draws Now playing once more)
      const grpQueue = /\/v1\/zones\/group[^/]*\/queue$/; let freeGrpQueue; const grpQueueGate = new Promise((res) => { freeGrpQueue = res; });
      await context.route(grpQueue, async (r) => { await grpQueueGate; return r.fallback(); });
      await page.click('#npzone');
      await page.waitForSelector('#zonepop:not([hidden]) [data-zone="group:z1+z2"]');
      await page.click('#zonepop [data-zone="group:z1+z2"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining + Kitchen'), 1500);
      const grpVolState = await page.evaluate(() => ({
        val: document.querySelector('#npvol') ? Number(document.querySelector('#npvol').value) : null,
        steps: document.querySelectorAll('.np-vol [data-volstep]').length,
      }));
      check(grpVolState.val === 28 && grpVolState.steps === 0, `A3 [${ENGINE}]: group zone shows node level (${grpVolState.val}%) without -/+ steps (${grpVolState.steps})`);
      // (that redraw first: a press on a button replaced meanwhile ends in "Element is not visible")
      await page.evaluate(() => { document.querySelector('#npmute').dataset.before = '1'; });
      freeGrpQueue();
      await until(() => page.evaluate(() => { const b = document.querySelector('#npmute'); return !!b && !b.dataset.before; }), 4000);
      await context.unroute(grpQueue);
      // Group Mute shows immediately and second tap unmutes even while the first request is in flight
      let npMuteReqs = 0; let freeNpMute; const npMuteGate = new Promise((res) => { freeNpMute = res; });
      await context.route('**/v1/zones/group%3Az1%2Bz2/volume', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        if (b.volume && typeof b.volume.mute === 'boolean') { npMuteReqs++; await npMuteGate; }
        return r.fallback();
      });
      await page.click('#npmute');
      const grpMuted1 = await page.evaluate(() => document.querySelector('#npmute')?.getAttribute('aria-pressed'));
      await page.locator('#npmute').click({ force: true });
      const grpMuted2 = await page.evaluate(() => document.querySelector('#npmute')?.getAttribute('aria-pressed'));
      freeNpMute();
      await until(() => npMuteReqs >= 2, 1500);
      await context.unroute('**/v1/zones/group%3Az1%2Bz2/volume');
      check(grpMuted1 === 'true' && grpMuted2 === 'false' && npMuteReqs === 2, `A3 [${ENGINE}]: group Mute shows at once and second tap unmutes while in flight (${grpMuted1} -> ${grpMuted2}, reqs=${npMuteReqs})`);
      // Verify #volpop has no -/+ step buttons, keeps member sliders, and member Mute has 44px touch target
      await page.keyboard.press('Escape'); // close NP to inspect desktop/popover volpop
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      await page.setViewportSize({ width: 900, height: 700 });
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol');
      const popInfo = await page.evaluate(() => {
        const m = document.querySelector('#volpop .volpop-members [data-volmute]');
        const r = m ? m.getBoundingClientRect() : { width: 0, height: 0 };
        const bef = m ? getComputedStyle(m, '::before') : null;
        const mw = bef && parseFloat(bef.width) ? r.width - (parseFloat(bef.left) || 0) - (parseFloat(bef.right) || 0) : r.width;
        const mh = bef && parseFloat(bef.height) ? r.height - (parseFloat(bef.top) || 0) - (parseFloat(bef.bottom) || 0) : r.height;
        const sl = document.querySelector('#volpop .volpop-members [data-zvol]');
        return {
          steps: document.querySelectorAll('#volpop [data-volstep], #volpop .vol-step').length,
          members: document.querySelectorAll('#volpop .volpop-members [data-zvol]').length,
          muteW: Math.round(Math.max(r.width, mw)),
          muteH: Math.round(Math.max(r.height, mh)),
          sliderW: sl ? Math.round(sl.getBoundingClientRect().width) : 0,
        };
      });
      check(popInfo.steps === 0 && popInfo.members === 2 && popInfo.muteW >= 44 && popInfo.muteH >= 44 && popInfo.sliderW >= 120,
        `A3 [${ENGINE}]: group volume popover has no -/+ buttons, keeps member sliders (${popInfo.members}, w=${popInfo.sliderW}) with >= 44px Mute (${popInfo.muteW}x${popInfo.muteH})`);

      // Group drag sends single group request without touching individual members; member slider updates that member only
      const z1BeforeStep = z1.volume.percent;
      const beforeM2 = volPosts.length;
      await page.evaluate((nextVal) => {
        const s = document.querySelector('#volpop .volpop-members [data-zvol="z1"]');
        s.value = String(nextVal);
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
      }, z1BeforeStep + 1);
      await until(() => volPosts.length > beforeM2, 1500);
      const stepPost = volPosts[volPosts.length - 1];
      const beforeGrpDrag = volPosts.length;
      await page.evaluate(() => {
        const el = document.querySelector('#volpopvol');
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true }));
        el.value = '35';
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await until(() => volPosts.length > beforeGrpDrag, 1500);
      const grpDragPosts = volPosts.slice(beforeGrpDrag);
      check(stepPost?.z === 'z1' && stepPost?.volume?.percent === z1BeforeStep + 1 && grpDragPosts.length === 1 && grpDragPosts[0]?.z === 'group:z1+z2' && grpDragPosts[0]?.volume?.percent === 35,
        `A3 [${ENGINE}]: member slider targets z1 (${JSON.stringify(stepPost)}) and group slider sends single group POST (${JSON.stringify(grpDragPosts)})`);

      // Far-from-thumb tap on #volpop .volpop-members [data-zvol] does not jump volume (guardFarTouch)
      wsSock.send(JSON.stringify({ type: 'zone', seq: 29, state: { ...z1, volume: { percent: 10, muted: false } } }));
      await until(() => page.evaluate(() => document.querySelector('#volpop .volpop-members [data-zvol="z1"]')?.value === '10'), 1500);
      const beforeMemberFar = volPosts.length;
      const memberFar = await page.evaluate(() => {
        const s = document.querySelector('#volpop .volpop-members [data-zvol="z1"]');
        const startVal = Number(s.value);
        const r = s.getBoundingClientRect();
        const x = r.left + r.width * 0.95;
        const y = r.top + r.height / 2;
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 21, isPrimary: true, clientX: x, clientY: y }));
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 21, isPrimary: true, clientX: x, clientY: y }));
        s.value = '95';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return { startVal, endVal: Number(s.value), w: Math.round(r.width) };
      });
      await sleep(80);
      check(memberFar.endVal === memberFar.startVal && volPosts.length === beforeMemberFar,
        `A3 [${ENGINE}]: far-from-thumb touch on #volpop member [data-zvol] does not jump (${memberFar.startVal}->${memberFar.endVal}, w=${memberFar.w}, posts=${volPosts.length - beforeMemberFar})`);

      // Member slider in #volpop must NOT cancel touchstart >24px (panel can scroll) and must guard vertical swipes within 24px of knob
      const memberScroll = await page.evaluate(() => {
        const s = document.querySelector('#volpop .volpop-members [data-zvol="z1"]');
        const r = s.getBoundingClientRect();
        const farX = r.left + r.width * 0.95;
        const y = r.top + r.height / 2;
        const tsFar = new Event('touchstart', { bubbles: true, cancelable: true });
        Object.defineProperty(tsFar, 'touches', { value: [{ clientX: farX, clientY: y, identifier: 31 }] });
        s.dispatchEvent(tsFar);
        const startVal = Number(s.value);
        const nearX = r.left + r.width * (startVal / 100);
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 32, isPrimary: true, clientX: nearX, clientY: y }));
        s.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', pointerId: 32, isPrimary: true, clientX: nearX, clientY: y + 30 }));
        s.value = '16';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 32, isPrimary: true, clientX: nearX, clientY: y + 30 }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return { farPrevented: tsFar.defaultPrevented, startVal, endVal: Number(s.value) };
      });
      await sleep(80);
      check(!memberScroll.farPrevented && memberScroll.endVal === memberScroll.startVal && volPosts.length === beforeMemberFar,
        `A3 [${ENGINE}]: #volpop member slider allows touch scroll (prevented=${memberScroll.farPrevented}) and guards near-knob vertical swipe (${memberScroll.startVal}->${memberScroll.endVal}, posts=${volPosts.length - beforeMemberFar})`);

      // A finger that starts far from the knob, goes a few px sideways and is then taken by the panel's scrolling
      // (pointercancel) leaves the level as it was, on the slider and on the node
      const beforeTaken = volPosts.length;
      const taken = await page.evaluate(async () => {
        const s = document.querySelector('#volpop .volpop-members [data-zvol="z1"]');
        const r = s.getBoundingClientRect(); const x = r.left + r.width * 0.9; const y = r.top + r.height / 2;
        const startVal = Number(s.value);
        const ev = (type, dx, dy) => s.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: 'touch', pointerId: 41, isPrimary: true, clientX: x + dx, clientY: y + dy }));
        ev('pointerdown', 0, 0); ev('pointermove', -20, 4);
        const midVal = Number(s.value);
        await new Promise((f) => setTimeout(f, 400)); // (the level of the drag has gone out by now, 150 ms)
        ev('pointermove', -20, 30); ev('pointercancel', -20, 40);
        return { startVal, midVal, endVal: Number(s.value) };
      });
      const levels1 = () => volPosts.slice(beforeTaken).filter((p) => p.z === 'z1' && p.volume && p.volume.percent != null).map((p) => p.volume.percent);
      await until(async () => { const l = levels1(); return l.includes(taken.midVal) && l[l.length - 1] === taken.startVal; }, 5000);
      const takenPosts = levels1();
      check(taken.midVal !== taken.startVal && taken.endVal === taken.startVal && takenPosts.includes(taken.midVal) && takenPosts[takenPosts.length - 1] === taken.startVal,
        `A3 [${ENGINE}]: a drag the panel's scrolling takes over leaves the level (${JSON.stringify(taken)}, sent ${JSON.stringify(takenPosts)})`);

      // Dragging #volpopvol holds drawVolPop until drag ends
      await page.evaluate(() => {
        const v = document.querySelector('#volpopvol');
        v.dataset.probe = '1';
        v.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true }));
      });
      const z2Renamed = { ...z2, name: 'Kitchen 2' };
      const grpRenamed = { ...grp, name: 'Dining + Kitchen 2' };
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 291, boot: 'b3', library_rev: 0, zones: [z1, z2Renamed, grpRenamed] }));
      // (the outputs told anew while the finger is down draw the panel by a second way: refreshOutputs)
      const outsRead = page.waitForResponse((r) => /\/v1\/outputs$/.test(r.url()), { timeout: 5000 }).then((r) => r.finished()).then(() => true, () => false);
      wsSock.send(JSON.stringify({ type: 'outputs_changed', seq: 292 }));
      const outsCame = await outsRead;
      await sleep(120);
      const keptDuringDrag = await page.evaluate(() => {
        const v = document.querySelector('#volpopvol');
        return { same: !!v && v.dataset.probe === '1', dragging: !!(v && v.dataset.dragging) };
      });
      await page.evaluate(() => {
        const v = document.querySelector('#volpopvol');
        v.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true }));
      });
      const redrewAfterDrag = await until(() => page.evaluate(() => /Dining \+ Kitchen 2/.test(document.querySelector('#volpop .pop-title')?.textContent || '')), 1500);
      check(outsCame && keptDuringDrag.same && keptDuringDrag.dragging && !!redrewAfterDrag,
        `A3 [${ENGINE}]: #volpop does not redraw while slider is dragged (${JSON.stringify(keptDuringDrag)}, outputs read=${outsCame}, redrew=${!!redrewAfterDrag})`);

      // flushZoneVol passes an AbortSignal so volume POSTs time out
      const beforeSigCheck = volPosts.length;
      await page.evaluate(() => {
        window.__volSignals = [];
        const origFetch = window.fetch;
        window.__restoreVolFetch = () => { window.fetch = origFetch; };
        window.fetch = function (input, init) {
          if (typeof input === 'string' && input.includes('/volume')) window.__volSignals.push(!!(init && init.signal));
          return origFetch.apply(this, arguments);
        };
        const v = document.querySelector('#volpopvol');
        v.value = '36';
        v.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await until(() => volPosts.length > beforeSigCheck, 1500);
      const volHasSignal = await page.evaluate(() => { const s = window.__volSignals; window.__restoreVolFetch(); return s && s.length > 0 && s.every(Boolean); });
      check(!!volHasSignal, `A3 [${ENGINE}]: flushZoneVol passes an AbortSignal (${volHasSignal})`);

      await page.keyboard.press('Escape');
      await page.waitForSelector('#volpop', { state: 'hidden' });

      // Two quick mute presses on a zone with null volume: 1st succeeds, 2nd fails -> keeps 1st press's mute (mp.none = false)
      const zNull = makeZone('z1', 'Dining', 'upnp:z1', 'playing', makeSong(1, 'Dinner Jazz'), null);
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 293, boot: 'b3', library_rev: 0, zones: [zNull, z2, grp] }));
      await page.waitForTimeout(100);
      await page.setViewportSize({ width: 1320, height: 800 });
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Dining' || document.querySelector('.player .volume')), 1500);
      await page.click('#zonebtn');
      await page.waitForSelector('#zonepop [data-zone="z1"]');
      await page.click('#zonepop [data-zone="z1"]');
      await until(() => page.evaluate(() => document.querySelector('#barmute')?.getAttribute('data-volmute') === 'z1'), 1500);
      let muteReqN = 0; let freeMute1; let freeMute2;
      const muteGate1 = new Promise((res) => { freeMute1 = res; });
      const muteGate2 = new Promise((res) => { freeMute2 = res; });
      await context.route('**/v1/zones/z1/volume', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        if (b.volume && typeof b.volume.mute === 'boolean') {
          muteReqN++;
          if (muteReqN === 1) { await muteGate1; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...zNull, volume: { muted: true } }) }); }
          if (muteReqN === 2) { await muteGate2; return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Mute rejected' }) }); }
        }
        return r.fallback();
      });
      // (the second goes to the node once the first is answered: one write at a time per address)
      await page.click('#barmute');
      await page.locator('#barmute').click({ force: true });
      await until(() => muteReqN >= 1, 5000);
      freeMute1();
      await until(() => muteReqN >= 2, 5000);
      freeMute2();
      const muteRefused = await until(() => page.evaluate(() => /Mute rejected/.test(document.querySelector('#toast')?.textContent || '')), 5000);
      const afterNullMuteFail = await page.evaluate(() => ({
        pressed: document.querySelector('#barmute')?.getAttribute('aria-pressed'),
        volMuted: document.querySelector('#vol')?.classList.contains('muted'),
      }));
      await context.unroute('**/v1/zones/z1/volume');
      check(muteReqN === 2 && !!muteRefused && afterNullMuteFail.pressed === 'true' && afterNullMuteFail.volMuted,
        `A3 [${ENGINE}]: two quick presses on the bar's Mute both go through, and a refused 2nd keeps the 1st on a zone without a level (${muteReqN} sent, refused said=${!!muteRefused}, ${JSON.stringify(afterNullMuteFail)})`);
      await page.setViewportSize({ width: 900, height: 700 });
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 294, boot: 'b3', library_rev: 0, zones: [z1, z2, grp] }));
      await page.waitForTimeout(80);
      await page.click('#zonebtn');
      await page.waitForSelector('#zonepop [data-zone="group:z1+z2"]');
      await page.click('#zonepop [data-zone="group:z1+z2"]');
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Dining + Kitchen'), 1500);

      // renderBar does not re-read pm.bar from localStorage once zones are seen
      await page.evaluate(() => {
        window.__pmBarGets = 0;
        const orig = Storage.prototype.getItem;
        window.__restoreStorageGet = () => { Storage.prototype.getItem = orig; };
        Storage.prototype.getItem = function (k) {
          if (k === 'pm.bar') window.__pmBarGets++;
          return orig.call(this, k);
        };
      });
      wsSock.send(JSON.stringify({ type: 'zone', seq: 30, state: { ...grp, now_playing: { ...grp.now_playing, position_ms: 45000 } } }));
      const drawn = await until(() => page.evaluate(() => /^0:4[5-9]/.test(document.querySelector('#pos')?.textContent || '')), 3000);
      const pmBarGets = await page.evaluate(() => { const n = window.__pmBarGets; window.__restoreStorageGet(); return n; });
      check(!!drawn && pmBarGets === 0, `A3 [${ENGINE}]: renderBar skips localStorage pm.bar reads once zones are seen (${pmBarGets}, drawn ${!!drawn})`);

      // Unknown-level zone: far touch does not jump to a loud level, and slider still sets first level
      const zUnknown = makeZone('z1', 'Dining', 'upnp:z1', 'playing', makeSong(1, 'Dinner Jazz'), null);
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 31, boot: 'b3', library_rev: 0, zones: [zUnknown, z2, grp] }));
      await page.waitForTimeout(100);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone');
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npzone');
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="z1"]');
      await page.click('#zonepop [data-zone="z1"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining'), 1500);
      const beforeUnk = volPosts.length;
      const unkFar = await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        const r = s.getBoundingClientRect();
        const x = r.left + r.width * 0.85;
        const y = r.top + r.height / 2;
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 31, isPrimary: true, clientX: x, clientY: y }));
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 31, isPrimary: true, clientX: x, clientY: y }));
        s.value = '85';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return { steps: document.querySelectorAll('.np-vol [data-volstep], .np-vol .vol-step').length, val: s.value, txt: document.querySelector('#nowplaying [data-vollevel]')?.textContent };
      });
      await sleep(300);
      check(unkFar.steps === 0 && unkFar.val === '0' && volPosts.length === beforeUnk, `A3 [${ENGINE}]: unknown-level zone has no -/+ buttons and first far touch does not jump loud (${JSON.stringify(unkFar)}, posts=${volPosts.length - beforeUnk})`);
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.value = '12';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await until(() => volPosts.length > beforeUnk, 1500);
      check(volPosts[volPosts.length - 1]?.volume?.percent === 12, `A3 [${ENGINE}]: unknown-level zone can be set via slider (${JSON.stringify(volPosts[volPosts.length - 1]?.volume)})`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });

      // Group with null volume hides master slider while member sliders stay available in #volpop
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 3, boot: 'b3', library_rev: 0, zones: [z1, z2, grpMixed] }));
      await page.waitForTimeout(150);
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npzone');
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="group:z1+z3"]');
      await page.click('#zonepop [data-zone="group:z1+z3"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining + Fixed'), 1500);
      check(await page.evaluate(() => !document.querySelector('#npvol')), `A3 [${ENGINE}]: group with null volume hides master slider`);
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 4, boot: 'b3', library_rev: 0, zones: [z1, z2, grp] }));
      await page.waitForTimeout(150);
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="z1"]');
      await page.click('#zonepop [data-zone="z1"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining'), 1000);
      await page.click('#npzone'); // Tap 1
      await page.waitForSelector('#zonepop [data-move="z2"]');
      await page.click('#zonepop [data-move="z2"]'); // Tap 2
      const moved = await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Kitchen'), 2000);
      check(!!moved, `A3 [${ENGINE}]: move music to another zone completed in 2 taps (#npzone -> Move here)`);

      // Test touch-friendly queue reorder + optimistic remove + Play next
      await page.keyboard.press('Escape');
      await fx.go(page, '/queue');
      await page.waitForSelector('.list.queue [data-qrow="2"]');
      const firstTitleBefore = await page.evaluate(() => document.querySelector('.list.queue [data-qrow="1"] .name')?.textContent);
      // Remove row 2 via menu & verify optimistic immediate DOM removal and server reconciliation
      const beforeRmHits = queueEdits.length;
      await page.click('[data-qmore="2"]');
      await page.waitForSelector('.popover.menu:not([hidden])');
      await page.click('.popover.menu .pop-item:has-text("Remove")');
      const countImmediate = await page.evaluate(() => document.querySelectorAll('.list.queue .list-row').length);
      await until(() => queueEdits.length > beforeRmHits, 2500);
      check(countImmediate === 2, `A3 [${ENGINE}]: queue remove updates list optimistically immediately (${countImmediate} rows)`);
      // Verify grip enforces touch-action: none, touchstart cancels native scroll, and real pointer drag reorders row 0 -> 1
      const gripCheck = await page.evaluate(() => {
        const g = document.querySelector('[data-qgrip="0"]');
        const ev = new Event('touchstart', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: [{ identifier: 1 }] });
        const ok = g.dispatchEvent(ev);
        return { touchAction: getComputedStyle(g).touchAction, touchPrevented: !ok || ev.defaultPrevented };
      });
      const hitsBeforeDrag = queueEdits.length;
      const gBox = await page.locator('[data-qgrip="0"]').boundingBox();
      const row1Box = await page.locator('[data-qrow="1"]').boundingBox();
      if (gBox && row1Box) {
        const x = gBox.x + gBox.width / 2;
        const y0 = gBox.y + gBox.height / 2;
        const y1 = row1Box.y + row1Box.height / 2 + 12;
        await page.mouse.move(x, y0);
        await page.mouse.down();
        await page.mouse.move(x, y1, { steps: 6 });
        await page.mouse.up();
      }
      await until(() => queueEdits.length > hitsBeforeDrag, 2000);
      const reorderedPut = queueEdits.slice(hitsBeforeDrag).some((e) => e.m === 'PUT');
      check(gripCheck.touchAction === 'none' && gripCheck.touchPrevented && !!firstTitleBefore && reorderedPut,
        `A3 [${ENGINE}]: queue grip blocks touch scroll (${JSON.stringify(gripCheck)}) and real drag reorders (put=${reorderedPut})`);

      // A4: Phone landscape keeps phone shell when coarse touch, iPhone sizes & iPad layout & input 16px zoom lock & overscroll-behavior
      await page.setViewportSize({ width: 430, height: 932 });
      const styleAudit = await page.evaluate(async () => {
        const rules = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
        const standaloneRules = rules.filter((r) => /display-mode:\s*standalone/.test(r.conditionText || (r.media && r.media.mediaText) || ''));
        const supportsOverscroll = typeof CSS !== 'undefined' && CSS.supports && CSS.supports('overscroll-behavior', 'none');
        const hasStandaloneOverscrollCssom = standaloneRules.some((r) => [...(r.cssRules || [])].some((cr) => /overscroll-behavior(-[xy])?:\s*none/.test(cr.cssText || '')));
        const hasStandaloneBlock = standaloneRules.some((r) => [...(r.cssRules || [])].some((cr) => /html,\s*body/.test(cr.selectorText || cr.cssText || '')));
        const cssText = supportsOverscroll ? '' : await fetch('/app.css').then((res) => res.text()).catch(() => '');
        const servedStandaloneOverscroll = /@media\s*\(display-mode:\s*standalone\)\s*\{[^}]*overscroll-behavior:\s*none/.test(cssText);
        const bodyOverflowHidden = getComputedStyle(document.body).overflow === 'hidden';
        const hasStandaloneOverscroll = supportsOverscroll
          ? hasStandaloneOverscrollCssom
          : (hasStandaloneBlock && servedStandaloneOverscroll && bodyOverflowHidden);
        const hasIosInput16Rule = rules.some((r) => /-webkit-touch-callout:\s*none/.test(r.conditionText || '') && /16px|var\(--fs-lg\)/.test(r.cssText || ''));
        return {
          supportsOverscroll,
          hasStandaloneOverscroll,
          hasIosInput16Rule,
          hasTouchCallout: typeof CSS !== 'undefined' && CSS.supports && CSS.supports('-webkit-touch-callout', 'none'),
          searchFontPx: parseFloat(getComputedStyle(document.querySelector('#search')).fontSize),
          noHorizOverflow: document.documentElement.scrollWidth <= window.innerWidth,
        };
      });
      check(styleAudit.hasStandaloneOverscroll, `A4 [${ENGINE}]: standalone overscroll-behavior: none rule is present (supports=${styleAudit.supportsOverscroll})`);
      check(styleAudit.hasIosInput16Rule && (!styleAudit.hasTouchCallout || styleAudit.searchFontPx >= 16), `A4 [${ENGINE}]: iOS 16px input zoom rule present and search input font size respects platform (${styleAudit.searchFontPx}px, callout=${styleAudit.hasTouchCallout})`);
      check(styleAudit.noHorizOverflow, `A4 [${ENGINE}]: zero horizontal overflow at 430x932`);
      await page.screenshot({ path: path.join(SHOTS, 'safari-remote-430x932.png') });

      await context.addInitScript(() => {
        const OrigWS = window.WebSocket;
        window.WebSocket = function (...a) {
          const w = new OrigWS(...a);
          window.__lastWs = w;
          return w;
        };
        window.WebSocket.prototype = OrigWS.prototype;
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('.back[data-back]');
      const backRect = await page.evaluate(() => {
        const b = document.querySelector('.back[data-back]');
        const r = b.getBoundingClientRect();
        const afterH = parseFloat(getComputedStyle(b, '::after').height) || r.height;
        return { w: r.width, h: Math.max(r.height, afterH) };
      });
      check(backRect.h >= 44, `A4 [${ENGINE}]: regression guard: standalone Back control reaches >= 44px touch target (${backRect.h}px)`);
      await page.click('.back[data-back]');
      await page.screenshot({ path: path.join(SHOTS, 'safari-remote-390x844.png') });

      // iPad (820x1180 desktop) first -> resize to landscape phone (844x390) to avoid trivial pass from prior phone shell
      await page.setViewportSize({ width: 820, height: 1180 });
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop');
      check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `A4 [${ENGINE}]: iPad portrait 820x1180 fits cleanly without horizontal overflow`);
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone');
      const landShell = await page.evaluate(() => document.documentElement.dataset.shell);
      check(landShell === 'phone', `A4 [${ENGINE}]: landscape phone (844x390 with coarse touch) transitions to phone shell (${landShell})`);

      // Keyboard open via real visualViewport resize listener (01-toast-busy-api.js)
      await context.addInitScript(() => {
        const OrigWS = window.WebSocket;
        window.WebSocket = function (...a) {
          const w = new OrigWS(...a);
          window.__lastWs = w;
          return w;
        };
        window.WebSocket.prototype = OrigWS.prototype;
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone');
      await page.evaluate(() => {
        const vv = window.visualViewport;
        if (vv) {
          Object.defineProperty(vv, 'height', { get: () => 554, configurable: true });
          Object.defineProperty(vv, 'scale', { get: () => 1, configurable: true });
          vv.dispatchEvent(new Event('resize'));
        }
      });
      await sleep(80);
      const kbFit = await page.evaluate(() => {
        const s = document.querySelector('#search').getBoundingClientRect();
        const p = document.querySelector('.player');
        return { kbOpen: document.body.classList.contains('kb-open'), kbVar: getComputedStyle(document.documentElement).getPropertyValue('--kb').trim(), searchBottom: s.bottom, playerHidden: !!p && getComputedStyle(p).display === 'none', maxVis: 844 - 290 };
      });
      check(kbFit.kbOpen && kbFit.kbVar === '290px' && kbFit.searchBottom <= kbFit.maxVis && kbFit.playerHidden,
        `A4 [${ENGINE}]: real visualViewport kb resize leaves search (${Math.round(kbFit.searchBottom)}) above ${kbFit.maxVis}px and hides mini player (${kbFit.playerHidden})`);
      await page.evaluate(() => {
        const vv = window.visualViewport;
        if (vv) {
          Object.defineProperty(vv, 'height', { get: () => 844, configurable: true });
          vv.dispatchEvent(new Event('resize'));
        }
      });
      await context.close();
    }

    // 4) A5 + M1: iOS read-only audio.volume hides slider while keeping Mute toggleable back & forth
    {
      const { context, page } = await fx.create(browser, 390, { mobile: true, zone: 'browser' });
      await context.addInitScript(() => {
        window.__pmForceVolReadOnly = true;
        localStorage.setItem('pm.zonePicked', 'browser');
        localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 9, uri: 'track:1', title: 'Local', artist: 'Sefa', duration_ms: 120000 }]));
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 9, pos: 0 }));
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
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#zonename')?.textContent === 'This browser');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Local');
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npmute');
      const hasBrowserVol = await page.evaluate(() => !!document.querySelector('#npvol'));
      check(hasBrowserVol === false, `A5 [${ENGINE}]: read-only audio.volume hides useless slider for "This browser"`);
      await page.click('#npmute');
      const muted1 = await page.evaluate(() => document.querySelector('#npmute')?.getAttribute('aria-pressed'));
      await page.click('#npmute');
      const muted2 = await page.evaluate(() => document.querySelector('#npmute')?.getAttribute('aria-pressed'));
      check(muted1 === 'true' && muted2 === 'false', `M1 [${ENGINE}]: Mute on iOS read-only browser volume toggles true->false (${muted1} -> ${muted2})`);
      await context.close();
    }

    // 5) FIX2 checks: a1, a2, a4/M5, a5, a6, a7, a9, a10, M3, M4
    {
      const z1 = makeZone('z1', 'Dining', 'upnp:z1', 'playing', makeSong(1, 'Main Song'), { percent: 25, muted: false });
      const grpOutputs = [
        { id: 'upnp:z1', name: 'Dining', kind: 'upnp', caps: { hw_volume: 'percent' } },
        { id: 'upnp:z2', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } },
      ];
      const z2 = makeZone('z2', 'Kitchen', 'upnp:z2', 'stopped', null, { percent: 55, muted: false }, []);
      const grp = makeZone('group:z1+z2', 'Dining + Kitchen', 'group:upnp:z1+upnp:z2', 'playing', makeSong(1, 'Main Song'), { percent: 40, muted: false });
      const alongGrp = makeZone('group:along', 'Friend Room', 'upnp:along', 'playing', makeSong(5, 'Friend Track'), { percent: 30, muted: false });
      let zonesNow = [z1, z2, grp, alongGrp];
      const volCalls = [];
      let alongPres = [{ key: 'friend', name: 'Friend', mine: true, you: false, your_zone: 'z1', zone: { id: 'group:along', name: 'Friend Room' }, title: 'Friend Track', playing: true }];
      let failHttp = false;
      let fallbackTransportHits = 0;
      let wsSock = null;

      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: {
          '/me': { body: { role: 'listener', key: null, zones: ['z1', 'z2', 'group:z1+z2', 'group:along', 'z1db', 'z2db', 'group:z1db+z2db'] } },
          '/presence': { body: alongPres },
          '/me/presence': { body: { visible: 'hidden' } },
          '/zones/z1/queue': { body: z1.queue },
          '/zones/group:along/queue': { body: alongGrp.queue },
        },
      });
      await context.route(/\/v1\/(info|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/info') {
          return failHttp ? r.abort() : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: 3, albums: 1, artists: 2, files: 1, missing_files: 0 } }) });
        }
        if (u.pathname === '/v1/zones') {
          return failHttp ? r.abort() : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zonesNow) });
        }
        if (decodeURIComponent(u.pathname) === '/v1/zones/group:z1db+z2db/queue') {
          await sleep(150);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1.queue) });
        }
        const vm = /^\/v1\/zones\/([^/]+)\/volume$/.exec(u.pathname);
        if (vm) {
          volCalls.push({ zid: decodeURIComponent(vm[1]), body: JSON.parse(r.request().postData() || '{}') });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) });
        }
        if (/\/v1\/zones\/z1\/transport$/.test(u.pathname)) {
          fallbackTransportHits++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...z1, transport: 'paused' }) });
        }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'bfix2', library_rev: 0, zones: zonesNow }));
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
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#zonename')?.textContent === 'Friend Room');

      // a4/M5: Wake and snapshot must NOT switch back from listening-along group to wantedZone ('z1')
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'bfix2', library_rev: 0, zones: zonesNow }));
      await sleep(150);
      const keptAlongName = await page.evaluate(() => document.querySelector('#zonename')?.textContent);
      check(keptAlongName === 'Friend Room', `a4/M5 [${ENGINE}]: wake/snapshot stays on listening-along group instead of switching back to wantedZone ("${keptAlongName}")`);

      // N5 + listener dB group NaN check: Listener (no /outputs) handles dB group & percent speaker with dB level without NaN
      const z1Db = { ...z1, id: 'z1db', name: 'Study', output: 'upnp:z1db', volume: { db: -20, muted: false } };
      const z2Db = { ...z2, id: 'z2db', name: 'Hall', output: 'upnp:z2db', volume: { db: -30, muted: false } };
      const grpDb = makeZone('group:z1db+z2db', 'Study + Hall', 'group:upnp:z1db+upnp:z2db', 'playing', makeSong(1, 'Main Song'), { db: -25, muted: false });
      zonesNow = [z1, z2, grp, alongGrp, z1Db, z2Db, grpDb];
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 11, boot: 'bfix2', library_rev: 0, zones: zonesNow }));
      await fx.go(page, '/zones');
      await page.waitForSelector('.zone-card[data-zcard="group:z1+z2"]');
      await page.evaluate(() => document.querySelector('[data-zsel="group:z1+z2"]').click());
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npvol');
      check(await page.evaluate(() => document.querySelectorAll('.np-vol [data-volstep]').length === 0),
        `FIX3 [${ENGINE}]: group in Now playing renders no -/+ step buttons`);
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="group:z1db+z2db"]');
      await page.click('#zonepop [data-zone="group:z1db+z2db"]');
      const dbGroupState = await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        const txt = document.querySelector('#nowplaying [data-vollevel]')?.textContent || '';
        return { min: s?.min, max: s?.max, val: s?.value, txt };
      });
      check(dbGroupState.min === '-60' && dbGroupState.max === '0' && dbGroupState.val === '-25' && dbGroupState.txt === '-25 dB',
        `M3 [${ENGINE}]: listener dB group shows -25 dB level without NaN (${JSON.stringify(dbGroupState)})`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });

      // a9: Optimistic bar toggle on /zones updates card Play/Pause immediately
      await page.click('[data-zsel="z1"]');
      await page.click('#toggle');
      const cardBtnTitle = await page.evaluate(() => document.querySelector('[data-zcard="z1"] [data-zt="toggle"]')?.title);
      check(cardBtnTitle === 'Play', `a9 [${ENGINE}]: optimistic bar Pause redraws /zones card to Play immediately (${cardBtnTitle})`);
      await until(() => fallbackTransportHits >= 1, 1500);
      await sleep(80);

      // L1 + M2 + N9 touch guard: [data-zvol] keeps pan-y and blocks post-vertical-swipe jump (while still allowing genuine taps), and #npvol blocks far-from-thumb tap jumps
      const z1SliderTa = await page.evaluate(() => getComputedStyle(document.querySelector('[data-zcard="z1"] [data-zvol="z1"]')).touchAction);
      const beforeZvolTap = volCalls.length;
      const zvolSwipeCheck = await page.evaluate(() => {
        const s = document.querySelector('[data-zcard="z1"] [data-zvol="z1"]');
        const startVal = Number(s.value);
        const r = s.getBoundingClientRect();
        const x = r.left + r.width * 0.95;
        const y = r.top + r.height / 2;
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 12, isPrimary: true, clientX: x, clientY: y }));
        s.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', pointerId: 12, isPrimary: true, clientX: x, clientY: y - 24 }));
        s.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'touch', pointerId: 12, isPrimary: true, clientX: x, clientY: y - 24 }));
        s.value = '95';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return { startVal, endVal: Number(s.value) };
      });
      check(z1SliderTa === 'pan-y' && zvolSwipeCheck.endVal === zvolSwipeCheck.startVal && volCalls.length === beforeZvolTap,
        `L1/N9 [${ENGINE}]: [data-zvol] keeps touch-action: pan-y (${z1SliderTa}) while blocking post-swipe jump (${zvolSwipeCheck.startVal}->${zvolSwipeCheck.endVal})`);

      // M4: Ordinary mouse drag on #npvol (whose zoneOf() is currentZone()) across zone removal does NOT send slider value to new active zone
      const beforeM4 = volCalls.length;
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npvol');
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', isPrimary: true }));
      });
      wsSock.send(JSON.stringify({ type: 'zone_removed', seq: 2, zone: 'z1' }));
      await until(() => page.evaluate(() => !/Dining/.test(document.querySelector('#zonename')?.textContent || '')), 1500);
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        if (s) {
          s.value = '40';
          s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', isPrimary: true }));
          s.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      await sleep(100);
      const m4Zero = volCalls.length === beforeM4;
      check(m4Zero, `M4 [${ENGINE}]: ordinary #npvol drag after zone removal sends no mismatched volume (${volCalls.length - beforeM4} posts)`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });

      // a10: Unavailable zone on /queue shows unavailable notice instead of empty queue / Shuffle my music
      alongPres.length = 0;
      zonesNow = [z2];
      await page.evaluate(() => { try { localStorage.removeItem('pm.alongHome'); localStorage.removeItem('pm.zoneGroup'); } catch {} });
      await fx.go(page, '/queue');
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 3, boot: 'bfix2', library_rev: 0, zones: zonesNow }));
      await sleep(150);
      const unavailQueue = await page.evaluate(() => ({
        text: document.querySelector('#main')?.textContent || '',
        hasShuffleMine: !!document.querySelector('#qmine'),
      }));
      check(/available/i.test(unavailQueue.text) && !unavailQueue.hasShuffleMine,
        `a10 [${ENGINE}]: unavailable zone on /queue shows unavailable state without Shuffle button`);

      await context.close();
    }

    // 5b) a1 + a2: Same song twice in browser queue plays row index; missing id refuses & redraws
    {
      const { context, page } = await fx.create(browser, 390, { mobile: true, zone: 'browser' });
      await context.addInitScript(() => {
        localStorage.setItem('pm.zonePicked', 'browser');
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
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Dup Song', duration_ms: 120000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Middle Song', duration_ms: 120000 },
        { id: 1, uri: 'track:1', track_id: 1, title: 'Dup Song', duration_ms: 120000 },
      ]);
      await page.click('#np');
      await page.waitForSelector('.np-dockbtn[data-npsheet="queue"]');
      await page.click('.np-dockbtn[data-npsheet="queue"]');
      await page.waitForSelector('#npqfull');
      await page.click('#npqfull');
      await page.waitForSelector('.list.queue [data-qi="2"]');
      await page.click('.list.queue [data-qi="2"]');
      const dupIdx = await until(() => page.evaluate(() => window.pmPlayer.now().index === 2), 1500);
      check(!!dupIdx, `a1 [${ENGINE}]: tapping second copy of duplicate track in browser queue plays row 2, not row 0`);
      await page.evaluate(() => { const b = document.querySelector('[data-qi="1"]'); if (b) b.dataset.qid = '999999'; });
      await page.click('.list.queue [data-qi="1"]');
      await sleep(80);
      const stayedIdx2 = await page.evaluate(() => window.pmPlayer.now().index === 2);
      check(stayedIdx2, `a2 [${ENGINE}]: tapping row whose id left queue refuses to play another song (index=${stayedIdx2 ? 2 : 'changed'})`);
      await context.close();
    }

    // 5c) a7: In HTTP fallback (never had WS snapshot), offline node holds press until polling reconnects
    {
      const z1 = makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(1, 'Initial Song'));
      let dropNode = false;
      let trCalls = 0;
      const { context, page } = await fx.create(browser, 390, { mobile: true, zone: 'living' });
      await context.routeWebSocket(/\/v1\/events/, () => {}); // WS never connects -> HTTP fallback
      await context.route(/\/v1\/(info|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (dropNode) return r.abort();
        if (u.pathname === '/v1/info') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: 3, albums: 1, artists: 2, files: 1, missing_files: 0 } }) });
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) });
        if (/\/transport$/.test(u.pathname)) { trCalls++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...z1, transport: 'paused' }) }); }
        return r.fallback();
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
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Initial Song'), 9000);
      // Enter HTTP polling fallback (zonesSeen came from /zones), then drop node
      dropNode = true;
      await until(() => page.evaluate(() => !document.querySelector('#connbar')?.hidden), 7000);
      await page.click('#toggle');
      await sleep(250);
      check(trCalls === 0, `a7 [${ENGINE}]: in HTTP fallback, offline press is held instead of sent immediately (calls=${trCalls})`);
      dropNode = false;
      await until(() => trCalls >= 1, 7000);
      check(trCalls === 1, `a7 [${ENGINE}]: held press delivers once polling reconnects (${trCalls})`);
      await context.close();
    }

    // 5b) a5: Empty-title cached bar refuses press when node resolves to different zone
    {
      const z2 = makeZone('z2', 'Kitchen', 'upnp:z2', 'playing', makeSong(2, 'Second Song'));
      let releaseZ = null;
      let trHits = 0;
      const { context, page } = await fx.create(browser, 390, { mobile: true, zone: '' });
      await context.addInitScript(() => {
        localStorage.removeItem('pm.zonePicked');
        localStorage.removeItem('pm.zone');
        localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Gone Room', title: '', sub: '', transport: 'stopped' }));
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') { await new Promise((res) => { releaseZ = res; }); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z2]) }); }
        if (/\/transport$/.test(u.pathname)) { trHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z2) }); }
        return r.fallback();
      });
      let wsSock = null;
      await context.routeWebSocket(/\/v1\/events/, (ws) => { wsSock = ws; });
      await context.addInitScript(() => {
        const OrigWS = window.WebSocket;
        window.WebSocket = function (...a) {
          const w = new OrigWS(...a);
          window.__lastWs = w;
          return w;
        };
        window.WebSocket.prototype = OrigWS.prototype;
      });
      await page.setViewportSize({ width: 390, height: 844 });
      const navP = fx.go(page, '/').catch(() => {});
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Gone Room' && typeof document.querySelector('#toggle')?.onclick === 'function'), 2500);
      await page.waitForSelector('#toggle', { state: 'visible' });
      await page.click('#toggle');
      await sleep(50);
      if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'ba5', library_rev: 0, zones: [z2] }));
      if (releaseZ) releaseZ();
      const settledKitchen = await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen'), 2500);
      const toastText = await until(() => page.evaluate(() => {
        const t = document.querySelector('#toast')?.textContent || '';
        return /changed while reconnecting/i.test(t) ? t : null;
      }), 1500);
      check(!!settledKitchen && !!toastText && trHits === 0, `a5 [${ENGINE}]: press on empty-title cached bar refuses cleanly when zone changed before /zones arrived (hits=${trHits}, toast="${toastText}")`);
      await navP;
      await context.close();
    }

    // 6) a6: Null-only node falls back to "This browser" cleanly instead of empty zone ""
    {
      const nullOnly = [{ id: 'null:0', name: 'Null', output: 'null:0', transport: 'stopped', queue: [] }];
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: {
          '/zones': { body: nullOnly },
          '/outputs': { body: [{ id: 'null:0', name: 'Null', kind: 'null', caps: {} }] },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'bnull', library_rev: 0, zones: nullOnly }));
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
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'This browser'), 2500);
      const zNameNull = await page.evaluate(() => document.querySelector('#zonename')?.textContent || '');
      check(zNameNull === 'This browser', `a6 [${ENGINE}]: node with only Null output defaults phone to "This browser" instead of "" ("${zNameNull}")`);
      await context.close();
    }

    // 7) FIX3 checks: N5, a1, a2, a3, a4, a5, N6/a9, a7, a8/N8
    {
      // 7a) N5 (percent speaker with dB level), a1 (failed Play rollback even after masked event), N6 (song change during #npvol drag redraws on release + right-click ignored)
      const pctSpeaker = makeZone('zpct', 'AirPlay', 'airplay:zpct', 'paused', makeSong(1, 'Track One'), { db: -20, muted: false });
      const pctOutputs = [{ id: 'airplay:zpct', name: 'AirPlay', kind: 'airplay', caps: { hw_volume: { kind: 'percent' } } }];
      const volPosts = [];
      let failPlay = false;
      let holdTransport = false;
      let releaseTransport = null;
      let transportStarted = null;
      let wsSock = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'zpct',
        fixtures: {
          '/outputs': { body: pctOutputs },
          '/zones/zpct/queue': { body: pctSpeaker.queue },
        },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([pctSpeaker]) });
        if (u.pathname === '/v1/zones/zpct/volume') {
          const b = JSON.parse(r.request().postData() || '{}');
          volPosts.push(b);
          if (b.volume && b.volume.db != null) pctSpeaker.volume.db = b.volume.db;
          return r.fulfill({ status: 204, body: '' });
        }
        if (u.pathname === '/v1/zones/zpct/transport') {
          if (transportStarted) { const fn = transportStarted; transportStarted = null; fn(); }
          if (holdTransport) await new Promise((res) => { releaseTransport = res; });
          else await sleep(150);
          if (failPlay) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Device gone' }) });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pctSpeaker) });
        }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'bfix3a', library_rev: 0, zones: [pctSpeaker] }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Track One');

      // N5: percent speaker with dB level shows -20 dB (not NaN dB) and slider sends {"db":-19}
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npvol');
      const n5Text = await page.evaluate(() => ({
        val: document.querySelector('#npvol')?.value,
        aria: document.querySelector('#npvol')?.getAttribute('aria-valuetext'),
        lbl: document.querySelector('#nowplaying [data-vollevel]')?.textContent,
      }));
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.value = '-19';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await until(() => volPosts.length >= 1, 1500);
      check(n5Text.val === '-20' && n5Text.lbl === '-20 dB' && !/NaN/.test(n5Text.aria || '') && volPosts[0]?.volume?.db === -19,
        `N5 [${ENGINE}]: percent speaker with dB level shows -20 dB without NaN and slider sends db:-19 (${JSON.stringify({ n5Text, post: volPosts[0] })})`);

      // N6: right-click on #npvol ignored; song change during #npvol drag preserves change POST and redraws on release
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, pointerType: 'mouse', isPrimary: true }));
      });
      const rightClickDragging = await page.evaluate(() => !!document.querySelector('#npvol')?.dataset.dragging);
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true }));
      });
      pctSpeaker.now_playing = { ...pctSpeaker.now_playing, item: makeSong(99, 'Track Two While Dragging') };
      pctSpeaker.queue = [pctSpeaker.now_playing.item];
      wsSock.send(JSON.stringify({ type: 'zone', seq: 1, state: pctSpeaker }));
      await sleep(650); // allow 500ms NP tick to run while dragging
      const duringDragTitle = await page.evaluate(() => document.querySelector('#nowplaying h1')?.textContent || '');
      const postsBeforeRelease = volPosts.length;
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.value = '-15';
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const sentDraggedVol = await until(() => volPosts.length > postsBeforeRelease, 1500);
      const afterReleaseTitle = await until(() => page.evaluate(() => document.querySelector('#nowplaying h1')?.textContent), 1500);
      const updatedAfterRelease = await until(() => page.evaluate(() => document.querySelector('#nowplaying h1')?.textContent === 'Track Two While Dragging'), 1500);
      check(!rightClickDragging && duringDragTitle === 'Track One' && !!sentDraggedVol && volPosts[volPosts.length - 1]?.volume?.db === -15 && !!updatedAfterRelease,
        `N6 [${ENGINE}]: right-click ignored and song change during #npvol drag sends db:-15 and redraws on release (rightDrag=${rightClickDragging}, during="${duringDragTitle}", post=${JSON.stringify(volPosts[volPosts.length - 1])}, after="${afterReleaseTitle}")`);
      // Also check pointerup without change (dragClearTimer 100ms fallback) redraws deferred song change
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true }));
      });
      pctSpeaker.now_playing = { ...pctSpeaker.now_playing, item: makeSong(100, 'Track Three No Change') };
      pctSpeaker.queue = [pctSpeaker.now_playing.item];
      wsSock.send(JSON.stringify({ type: 'zone', seq: 2, state: pctSpeaker }));
      await sleep(650);
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true }));
      });
      const updatedNoChange = await until(() => page.evaluate(() => document.querySelector('#nowplaying h1')?.textContent === 'Track Three No Change'), 1500);
      check(!!updatedNoChange, `N6 [${ENGINE}]: pointerup without change redraws deferred song change via dragClearTimer`);

      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });

      // a1: Failed Play after intermediate paused event rolls back to paused, never stuck on playing
      failPlay = true;
      holdTransport = true;
      const waitReq1 = new Promise((res) => { transportStarted = res; });
      await page.click('#toggle');
      await waitReq1;
      const optLabel = await page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label'));
      if (releaseTransport) { releaseTransport(); releaseTransport = null; }
      holdTransport = false;
      wsSock.send(JSON.stringify({ type: 'zone', seq: 2, state: { ...pctSpeaker, transport: 'paused' } }));
      const rolledBack = await until(() => page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Play'), 2000);
      check(optLabel === 'Pause' && !!rolledBack,
        `a1 [${ENGINE}]: failed Play after intermediate paused event restores Play instead of sticking on Pause`);

      // Medium 1 guard: HTTP 200 Play answer arriving AFTER WS cleared pend and moved to stopped must NOT overwrite stopped -> playing
      failPlay = false;
      pctSpeaker.transport = 'paused';
      wsSock.send(JSON.stringify({ type: 'zone', seq: 3, state: { ...pctSpeaker, transport: 'paused' } }));
      await until(() => page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Play'), 1000);
      holdTransport = true;
      const waitReq2 = new Promise((res) => { transportStarted = res; });
      await page.click('#toggle');
      await waitReq2;
      // WS emits playing (clears pend), then immediately stopped (evOf > ev0) before the held HTTP 200 (paused) returns
      pctSpeaker.transport = 'playing';
      wsSock.send(JSON.stringify({ type: 'zone', seq: 4, state: { ...pctSpeaker, transport: 'playing' } }));
      await sleep(20);
      wsSock.send(JSON.stringify({ type: 'zone', seq: 5, state: { ...pctSpeaker, transport: 'stopped' } }));
      await sleep(40);
      if (releaseTransport) { releaseTransport(); releaseTransport = null; }
      holdTransport = false;
      await sleep(120);
      const stayedStopped = await page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Play');
      check(stayedStopped, `a1 [${ENGINE}]: stale HTTP /transport answer after WS cleared pendingTransport does not overwrite stopped -> playing`);
      await context.close();
    }

    {
      // 7b) a3 (first visit with no saved zone refuses press before /zones), a7 (?zone=X does not write pm.zone), a8 (missing group: id does not stay unavailable)
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'playing', makeSong(1, 'Song A'));
      const z2 = makeZone('z2', 'Study', 'upnp:z2', 'paused', makeSong(2, 'Song B'));
      let releaseZ = null;
      let trHits = 0;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: {
          '/zones/z1/queue': { body: z1.queue },
          '/zones/z2/queue': { body: z2.queue },
        },
      });
      await context.addInitScript(() => {
        if (!sessionStorage.getItem('__fix3b_cleared')) {
          sessionStorage.setItem('__fix3b_cleared', '1');
          localStorage.removeItem('pm.zone');
          localStorage.removeItem('pm.bar');
          localStorage.removeItem('pm.zonePicked');
        }
      });
      let holdFirstZ = true;
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') {
          if (holdFirstZ) { holdFirstZ = false; await new Promise((res) => { releaseZ = res; }); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1, z2]) });
        }
        if (/\/transport$/.test(u.pathname)) { trHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) }); }
        return r.fallback();
      });
      let wsSock = null;
      await context.routeWebSocket(/\/v1\/events/, (ws) => { wsSock = ws; });
      await page.setViewportSize({ width: 390, height: 844 });
      const navP = fx.go(page, '/').catch(() => {});
      await page.waitForSelector('#toggle', { state: 'visible' });
      await page.waitForFunction(() => typeof document.querySelector('#toggle')?.onclick === 'function');
      await page.click('#toggle');
      await sleep(50);
      if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'bfix3b', library_rev: 0, zones: [z1, z2] }));
      if (releaseZ) releaseZ();
      const refusedToast = await until(() => page.evaluate(() => document.querySelector('#toast')?.textContent || ''), 2500);
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Living Room'), 2500);
      await sleep(150);
      check(/zone changed while reconnecting/i.test(refusedToast || '') && trHits === 0, `a3 [${ENGINE}]: first visit with no saved zone or bar refuses press during initial /zones wait (hits=${trHits}, toast="${refusedToast}")`);
      await navP;

      // a7: opening /now-playing?zone=z2 keeps pm.zone as z1 (or untouched)
      await page.evaluate(() => localStorage.setItem('pm.zone', 'z1'));
      await fx.go(page, '/now-playing?zone=z2');
      await until(() => page.evaluate(() => document.querySelector('.dash')?.textContent?.includes('Song B')), 2000);
      const savedAfterDash = await page.evaluate(() => localStorage.getItem('pm.zone'));
      check(savedAfterDash === 'z1', `a7 [${ENGINE}]: opening /now-playing?zone=z2 does not overwrite pm.zone (${savedAfterDash})`);

      // a8 (reopened after listen-along ended): missing group with pm.alongHome moves ONLY to your own zone (z2 Study), NEVER to z1 Living Room just because it plays first
      await context.close();
      const { context: ctxA8, page: pageA8 } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: {
          '/zones': { body: [z1, z2] },
          '/zones/z1/queue': { body: z1.queue },
          '/zones/z2/queue': { body: z2.queue },
        },
      });
      await ctxA8.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'ba8', library_rev: 0, zones: [z1, z2] }));
      });
      await ctxA8.addInitScript(() => {
        if (!sessionStorage.getItem('__a8_init')) {
          sessionStorage.setItem('__a8_init', '1');
          localStorage.setItem('pm.zone', 'dining-kitchen');
          localStorage.setItem('pm.zoneGroup', 'dining-kitchen');
          localStorage.setItem('pm.alongHome', 'z2');
        }
      });
      await pageA8.setViewportSize({ width: 390, height: 844 });
      await fx.go(pageA8, '/');
      await until(() => pageA8.evaluate(() => document.querySelector('#zonename')?.textContent === 'Study'), 2500);
      const alongHomeName = await pageA8.evaluate(() => document.querySelector('#zonename')?.textContent || '');
      let pressTargetOnReopen = null;
      await ctxA8.route(/\/v1\/zones\/[^/]+\/transport/, (r) => {
        const u = new URL(r.request().url());
        pressTargetOnReopen = decodeURIComponent(u.pathname.split('/')[3]);
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...z2, transport: 'playing' }) });
      });
      await pageA8.click('#toggle');
      await until(() => pressTargetOnReopen !== null, 1500);
      check(alongHomeName === 'Study' && pressTargetOnReopen === 'z2',
        `a8/FIX4 [${ENGINE}]: app opened again after listen-along end lands on own zone ("${alongHomeName}") and next press goes to z2 (${pressTargetOnReopen})`);

      // Plain group gone on reload with no pm.alongHome or replacement group -> moves nowhere ("Pick a zone"), stays there across TWICE reopening while another room plays, and press asks for a zone
      await pageA8.evaluate(() => {
        localStorage.setItem('pm.zone', 'group:z1+z2');
        localStorage.setItem('pm.zoneGroup', 'group:z1+z2');
        localStorage.removeItem('pm.alongHome');
        localStorage.removeItem('pm.zoneGone');
      });
      let pressSentGone = 0;
      await ctxA8.route(/\/v1\/zones\/[^/]+\/transport/, () => { pressSentGone++; });
      await fx.go(pageA8, '/');
      await until(() => pageA8.evaluate(() => document.querySelector('#zonename')?.textContent === 'Pick a zone'), 2500);
      await fx.go(pageA8, '/');
      await until(() => pageA8.evaluate(() => document.querySelector('#zonename')?.textContent === 'Pick a zone'), 2500);
      await fx.go(pageA8, '/');
      await until(() => pageA8.evaluate(() => document.querySelector('#zonename')?.textContent === 'Pick a zone'), 2500);
      const goneLabel = await pageA8.evaluate(() => document.querySelector('#zonename')?.textContent || '');
      const goneStored = await pageA8.evaluate(() => localStorage.getItem('pm.zoneGone') || '');
      await pageA8.click('#toggle');
      await sleep(150);
      const zonePickerOpened = await pageA8.evaluate(() => !document.querySelector('#zonepop')?.hidden);
      check(goneLabel === 'Pick a zone' && !!goneStored && zonePickerOpened && pressSentGone === 0,
        `FIX4/FIX5 [${ENGINE}]: missing group stays "Pick a zone" after reopening twice while another room plays ("${goneLabel}", stored="${goneStored}", picker=${zonePickerOpened}, hits=${pressSentGone})`);
      // Picking a zone afterwards clears pm.zoneGone cleanly
      await pageA8.click('#zonepop [data-zone="z2"]');
      const clearedAfterPick = await pageA8.evaluate(() => !localStorage.getItem('pm.zoneGone') && localStorage.getItem('pm.zone') === 'z2');
      check(clearedAfterPick, `FIX5 [${ENGINE}]: selectZone clears pm.zoneGone after user picks a zone`);
      await ctxA8.close();
    }

    {
      // 7c) a4 (desktop fallback zone removal while Now playing is open redraws Now playing to This browser) + a5 (slow /zones timeout while /info 200 never shows connected)
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'playing', makeSong(1, 'Desktop Room Song'));
      let zonesList = [z1];
      let timeoutZones = false;
      let zonesHits = 0;
      const { context, page } = await fx.create(browser, 1280, {
        mobile: false,
        zone: 'z1',
        fixtures: {
          '/zones/z1/queue': { body: z1.queue },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, () => {}); // keep WS stalled so HTTP fallback runs
      await context.route(/\/v1\/(info|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/info') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: 3, albums: 1, artists: 2, files: 1, missing_files: 0 } }) });
        if (u.pathname === '/v1/zones') {
          zonesHits++;
          if (timeoutZones) return r.abort('timedout');
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zonesList) });
        }
        return r.fallback();
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await fx.go(page, '/');
      await until(() => zonesHits >= 2, 14000); // wait until HTTP fallback is active (after snapMs)
      await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Desktop Room Song'), 3000);

      // Open Now playing on desktop, then remove z1 from fallback /zones poll -> must redraw to This browser (not stay on Living Room)
      await page.click('#npart');
      await page.waitForSelector('#nowplaying:not([hidden]) #npzone');
      zonesList = [];
      const npRedrewBrowser = await until(() => page.evaluate(() => /This browser/.test(document.querySelector('#npzone .np-zone-name')?.textContent || '')), 6000);
      check(!!npRedrewBrowser, `a4 [${ENGINE}]: desktop HTTP fallback redraws open Now playing when active zone vanishes -> This browser`);

      // a5: when /zones fails while /info returns 200, status does NOT say "connected"
      timeoutZones = true;
      const notConnected = await until(() => page.evaluate(() => document.querySelector('#conn')?.dataset.state !== 'connected'), 5000);
      check(!!notConnected, `a5 [${ENGINE}]: failing /zones while /info is 200 does not show connected state`);
      await context.close();
    }

    {
      // 7d) a2: press during wake wait whose wall clock exceeds HOLD_MS is rejected instead of sending late
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'paused', makeSong(1, 'Wake Song'));
      let trHits = 0;
      let releaseWakeZones = null;
      let holdWakeZones = false;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: { '/zones/z1/queue': { body: z1.queue } },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') {
          if (holdWakeZones) await new Promise((res) => { releaseWakeZones = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) });
        }
        if (/\/transport$/.test(u.pathname)) { trHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...z1, transport: 'playing' }) }); }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping' && !holdWakeZones) ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'bfix3d', library_rev: 0, zones: [z1] }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Wake Song'), 2500);
      // Trigger wake with held /zones, press Play/Pause (#toggle, calls whenConnected), advance Date.now past HOLD_MS, then let wake resolve
      holdWakeZones = true;
      await page.evaluate(() => {
        let shift = 0;
        const origNow = Date.now;
        Date.now = () => origNow() + shift;
        window.__advanceClock = (ms) => { shift += ms; };
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await sleep(50);
      await page.click('#toggle');
      await page.evaluate(() => window.__advanceClock(10000));
      if (releaseWakeZones) releaseWakeZones();
      await sleep(200);
      check(trHits === 0, `a2 [${ENGINE}]: press held during wake rejects when wall clock passes HOLD_MS (hits=${trHits})`);
      await context.close();
    }

    {
      // 7e) a5 Medium 2 guard: open WebSocket waiting on slow snapshot during HTTP fallback is NOT killed at 15s httpWsRetry
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'playing', makeSong(1, 'Slow Snapshot Song'));
      let wsCount = 0;
      let zonesHits = 0;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: { '/zones/z1/queue': { body: z1.queue } },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') { zonesHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) }); }
        return r.fallback();
      });
      let wsSocks = [];
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsCount++;
        wsSocks.push(ws);
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      });
      await context.addInitScript(() => {
        const origSI = window.setInterval;
        window.setInterval = (fn, ms, ...a) => origSI(fn, ms === 15000 ? 600 : ms, ...a);
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => zonesHits >= 2, 14000); // wait until HTTP fallback is active (wsFailures=1 -> wsCount=1, next wsCount=2 opens via httpWsRetry)
      await until(() => wsCount >= 2, 3000);
      const countAtOpen = wsCount;
      await sleep(1400); // multiple 600ms httpWsRetry ticks fire while ws #2 is OPEN (readyState === 1) awaiting snapshot
      const countWhileOpen = wsCount;
      wsSocks[wsSocks.length - 1].send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'bslow', library_rev: 0, zones: [z1] }));
      const connectedAfterSlowSnap = await until(() => page.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected'), 2000);
      check(countWhileOpen === countAtOpen && !!connectedAfterSlowSnap,
        `a5 [${ENGINE}]: httpWsRetry does not kill open WebSocket mid-snapshot (${countAtOpen} -> ${countWhileOpen}, connected=${!!connectedAfterSlowSnap})`);
      await context.close();
    }

    // 8) FIX4 checks: group-goes-away across all 4 paths, R3 absolute-only unknown volume, and lows a3/a4/a5
    {
      // 8a) Listen-along ended during sleep while host's zone plays and comes first; then group rebuilt during sleep (wake HTTP + WS snapshot)
      const hostZone = makeZone('host-room', 'Host Room', 'upnp:host', 'playing', makeSong(10, 'Host Track'));
      const guestOwn = makeZone('guest-room', 'Guest Room', 'upnp:guest', 'paused', makeSong(11, 'Own Track'));
      const alongGrp = makeZone('group:host+guest', 'Host + Guest', 'group:upnp:host+upnp:guest', 'playing', makeSong(12, 'Together Track'));
      const rebuiltGrp = makeZone('group:host+guest+3', 'Host + Guest + 3', 'group:upnp:host+upnp:guest+upnp:z3', 'playing', makeSong(13, 'Rebuilt Track'));
      let curZones = [hostZone, guestOwn, alongGrp];
      let curPresence = [{ key: 'host', name: 'Host', mine: true, you: false, hosting: false, zone: { id: 'group:host+guest', name: 'Host + Guest' }, your_zone: 'guest-room', playing: true }];
      let transportTarget = null;
      let wsSock = null;
      let seq = 1;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'group:host+guest',
        fixtures: {
          '/zones/group%3Ahost%2Bguest/queue': { body: alongGrp.queue },
          '/zones/group%3Ahost%2Bguest%2B3/queue': { body: rebuiltGrp.queue },
          '/zones/guest-room/queue': { body: guestOwn.queue },
          '/zones/host-room/queue': { body: hostZone.queue },
        },
      });
      await context.route(/\/v1\/(zones|presence|me\/presence)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(curZones) });
        if (u.pathname === '/v1/presence') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(curPresence) });
        if (u.pathname === '/v1/me/presence') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ visible: 'everyone' }) });
        if (/\/transport$/.test(u.pathname)) {
          transportTarget = decodeURIComponent(u.pathname.split('/')[3]);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(curZones.find((z) => z.id === transportTarget) || guestOwn) });
        }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b8a', library_rev: 0, zones: curZones }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Host + Guest'), 2500);
      await until(() => page.evaluate(() => localStorage.getItem('pm.alongHome') === 'guest-room'), 2000);

      // Rebuilt during sleep -> wake over HTTP moves to rebuiltGrp (NOT hostZone)
      curZones = [hostZone, guestOwn, rebuiltGrp];
      curPresence = [{ key: 'host', name: 'Host', mine: true, you: false, hosting: false, zone: { id: 'group:host+guest+3', name: 'Host + Guest + 3' }, your_zone: 'guest-room', playing: true }];
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Host + Guest + 3'), 2500);
      transportTarget = null;
      await page.click('#toggle');
      await until(() => transportTarget !== null, 1500);
      check(transportTarget === 'group:host+guest+3',
        `FIX4 [${ENGINE}]: group rebuilt during sleep moves to replacement group and next press targets it (${transportTarget})`);

      // Listen-along ended during sleep while host-room plays first -> moves to guest-room (NOT host-room)
      curZones = [hostZone, guestOwn];
      curPresence = [];
      await sleep(120); // past 100ms wakeSync debounce
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Guest Room'), 2500);
      transportTarget = null;
      await page.click('#toggle');
      await until(() => transportTarget !== null, 1500);
      check(transportTarget === 'guest-room',
        `FIX4 [${ENGINE}]: listen-along ended during sleep moves to own zone instead of playing host zone (${transportTarget})`);

      // Hidden page receiving snapshot after listen-along ends also reads presence and moves to own zone
      curZones = [hostZone, guestOwn, alongGrp];
      curPresence = [{ key: 'host', name: 'Host', mine: true, you: false, hosting: false, zone: { id: 'group:host+guest', name: 'Host + Guest' }, your_zone: 'guest-room', playing: true }];
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: ++seq, boot: 'b8a', library_rev: 0, zones: curZones }));
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Host + Guest'), 2500);
      curZones = [hostZone, guestOwn];
      curPresence = [];
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      });
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: ++seq, boot: 'b8a', library_rev: 0, zones: curZones }));
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Guest Room'), 2500);
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      });
      transportTarget = null;
      await page.click('#toggle');
      await until(() => transportTarget !== null, 1500);
      check(transportTarget === 'guest-room',
        `FIX4 [${ENGINE}]: hidden page snapshot when listen-along ends reads presence and moves to own zone (${transportTarget})`);
      await context.close();
    }

    {
      // 8b) Ungroup on another device with Now playing open and all others idle (visible + hidden page): redraws NP/bar/queue, moves nowhere, press asks for a zone
      const zIdle1 = makeZone('z1', 'Dining', 'upnp:z1', 'stopped', null);
      const zIdle2 = makeZone('z2', 'Kitchen', 'upnp:z2', 'stopped', null);
      const grp = makeZone('group:z1+z2', 'Dining + Kitchen', 'group:upnp:z1+upnp:z2', 'playing', makeSong(21, 'Group Track'));
      let trCalls = 0;
      let wsSock = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'group:z1+z2',
        fixtures: {
          '/zones': { body: [zIdle1, zIdle2, grp] },
          '/zones/group%3Az1%2Bz2/queue': { body: grp.queue },
          '/presence': { body: [] },
        },
      });
      await context.route(/\/v1\/zones\/[^/]+\/transport/, () => { trCalls++; });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b8b', library_rev: 0, zones: [zIdle1, zIdle2, grp] }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Group Track');
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npzone');
      // Hide page then remove group via WS zone_removed while all others are idle
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      });
      wsSock.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'group:z1+z2' }));
      const npRedrew = await until(() => page.evaluate(() => {
        const z = document.querySelector('#npzone .np-zone-name')?.textContent || '';
        const h3 = document.querySelector('#nowplaying h3')?.textContent || '';
        return z === 'Pick a zone' && /ended/i.test(h3);
      }), 2500);
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      });
      await page.click('#npclose');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      await page.click('#toggle');
      await sleep(150);
      const popOpen = await page.evaluate(() => !document.querySelector('#zonepop')?.hidden);
      check(!!npRedrew && popOpen && trCalls === 0,
        `FIX4 [${ENGINE}]: ungroup on another device (hidden + NP open, all others idle) redraws NP to Pick a zone and press asks for a zone (trCalls=${trCalls})`);
      await context.close();
    }

    {
      // 8c) R3: slimproto/cast/airplay with unknown level have no -/+ in Now playing & member rows, block far-touch jump, and set first level via slider
      const slim1 = makeZone('slim1', 'Squeeze Dining', 'slim:00:11:22', 'playing', makeSong(31, 'Slim Song'), null);
      const slim2 = makeZone('slim2', 'Squeeze Study', 'slim:00:11:33', 'paused', makeSong(32, 'Slim 2'), null);
      const slimGrp = makeZone('group:slim1+slim2', 'Squeeze Group', 'group:slim:00:11:22+slim:00:11:33', 'playing', makeSong(31, 'Slim Song'), null);
      const slimOutputs = [
        { id: 'slim:00:11:22', name: 'Squeeze Dining', kind: 'slimproto', caps: { hw_volume: { kind: 'db', min: -60, max: 0, step: 1 } } },
        { id: 'slim:00:11:33', name: 'Squeeze Study', kind: 'slimproto', caps: { hw_volume: { kind: 'db', min: -60, max: 0, step: 1 } } },
      ];
      let zonesState = [slim1, slim2, slimGrp];
      const volPosts = [];
      let refusedUpDown = 0;
      let wsSock = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'slim1',
        fixtures: {
          '/outputs': { body: slimOutputs },
          '/zones/slim1/queue': { body: slim1.queue },
          '/zones/group%3Aslim1%2Bslim2/queue': { body: slimGrp.queue },
        },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zonesState) });
        const vm = /^\/v1\/zones\/([^/]+)\/volume$/.exec(u.pathname);
        if (vm) {
          const zid = decodeURIComponent(vm[1]);
          const b = JSON.parse(r.request().postData() || '{}');
          volPosts.push({ zid, volume: b.volume });
          if (b.volume === 'up' || b.volume === 'down') {
            refusedUpDown++;
            return r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'slimproto volume needs an absolute level' }) });
          }
          const target = zonesState.find((z) => z.id === zid);
          if (target && b.volume && typeof b.volume === 'object') target.volume = { ...(target.volume || {}), ...b.volume };
          return r.fulfill({ status: 204, body: '' });
        }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b8c', library_rev: 0, zones: zonesState }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Slim Song');
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npvol');
      const noSteps = await page.evaluate(() => document.querySelectorAll('#nowplaying [data-volstep], #nowplaying .vol-step').length === 0);
      const slimFar = await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        const r = s.getBoundingClientRect();
        const x = r.left + r.width * 0.9;
        const y = r.top + r.height / 2;
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 33, isPrimary: true, clientX: x, clientY: y }));
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 33, isPrimary: true, clientX: x, clientY: y }));
        s.value = '-5';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return { val: s.value, txt: document.querySelector('#nowplaying [data-vollevel]')?.textContent };
      });
      await sleep(300);
      // Set absolute level via slider -> sends db:-25 and updates label
      await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        s.value = '-25';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await until(() => volPosts.some((p) => p.zid === 'slim1' && p.volume?.db === -25), 1500);
      const slimLbl = await page.evaluate(() => document.querySelector('#nowplaying [data-vollevel]')?.textContent);
      check(noSteps && slimFar.val === '-60' && volPosts.length === 1 && slimLbl === '-25 dB' && refusedUpDown === 0,
        `R3 [${ENGINE}]: slimproto unknown level has no -/+, blocks far-touch jump, and slider sets -25 dB (noSteps=${noSteps}, far=${JSON.stringify(slimFar)}, lbl=${slimLbl}, refused=${refusedUpDown})`);

      // Member rows in #volpop on Squeezelite group also have no -/+ and set member unknown level via slider
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      await page.setViewportSize({ width: 900, height: 700 });
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop');
      await page.click('#zonebtn');
      await page.waitForSelector('#zonepop [data-zone="group:slim1+slim2"]');
      await page.click('#zonepop [data-zone="group:slim1+slim2"]');
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Squeeze Group'), 1500);
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) [data-zvol="slim2"]');
      const memberNoSteps = await page.evaluate(() => document.querySelectorAll('#volpop [data-volstep], #volpop .vol-step').length === 0);
      const beforeMemberFar2 = volPosts.length;
      const memberUnkFar = await page.evaluate(() => {
        const s = document.querySelector('#volpop [data-zvol="slim2"]');
        const r = s.getBoundingClientRect();
        const x = r.left + r.width * 0.9;
        const y = r.top + r.height / 2;
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 34, isPrimary: true, clientX: x, clientY: y }));
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'touch', pointerId: 34, isPrimary: true, clientX: x, clientY: y }));
        s.value = '-5';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return { val: s.value };
      });
      await sleep(300);
      await page.evaluate(() => {
        const s = document.querySelector('#volpop [data-zvol="slim2"]');
        s.value = '-30';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await until(() => volPosts.some((p) => p.zid === 'slim2' && p.volume?.db === -30), 1500);
      const memberLbl = await page.evaluate(() => document.querySelector('#volpop [data-vollevel="slim2"]')?.textContent);
      check(memberNoSteps && memberUnkFar.val === '-60' && volPosts.length === beforeMemberFar2 + 1 && memberLbl === '-30 dB',
        `R3 [${ENGINE}]: group member row has no -/+, blocks far-touch jump, and slider sets -30 dB`);
      await context.close();
    }

    {
      // 8d) Lows a3 (wake wait ends on pong even while /zones stalls), a4 (timeout limit steps down after 2 successes, not 1), a5 (failed first load retries at once on wake)
      // a3: wake wait ends on pong
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'paused', makeSong(41, 'Pong Song'));
      let stallWakeZones = false;
      let trSentAt = 0;
      let releaseWakeZ = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: { '/zones/z1/queue': { body: z1.queue } },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') {
          if (stallWakeZones) await new Promise((res) => { releaseWakeZ = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) });
        }
        if (/\/transport$/.test(u.pathname)) {
          trSentAt = Date.now();
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...z1, transport: 'playing' }) });
        }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b8d', library_rev: 0, zones: [z1] }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Pong Song'), 2500);
      stallWakeZones = true;
      const wakeAt = Date.now();
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.click('#toggle');
      const gotFast = await until(() => trSentAt > 0, 2000);
      if (releaseWakeZ) releaseWakeZ();
      check(!!gotFast && trSentAt - wakeAt < 2000, `a3 low [${ENGINE}]: press after wake proceeds immediately on pong without waiting for stalled /zones (${trSentAt - wakeAt}ms)`);
      await context.close();
    }

    {
      // a5 low: coming back to a page whose first load failed retries at once
      let infoFails = true;
      let infoCount = 0;
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'playing', makeSong(42, 'Recovered'));
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: { '/zones': { body: [z1] }, '/zones/z1/queue': { body: z1.queue } },
      });
      await context.route(/\/v1\/info/, (r) => {
        infoCount++;
        if (infoFails) return r.abort('failed');
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: 3, albums: 1, artists: 2, files: 1, missing_files: 0 } }) });
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b8e', library_rev: 0, zones: [z1] }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => page.evaluate(() => /Cannot reach the node/.test(document.querySelector('#main')?.textContent || '')), 2500);
      infoFails = false;
      const countBeforeWake = infoCount;
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const recovered = await until(() => page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Recovered'), 2000);
      check(!!recovered && infoCount > countBeforeWake, `a5 low [${ENGINE}]: wake on failed initial load retries immediately and connects`);
      await context.close();
    }

    {
      // a4 low: growing /zones timeout does not reset after 1 success on slow link (hold & release instead of shrinking timers)
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'playing', makeSong(43, 'Slow Link'));
      let zonesCall = 0;
      let releaseCall2 = null;
      let releaseCall4 = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: { '/zones/z1/queue': { body: z1.queue } },
      });
      await context.addInitScript(() => {
        const origST = window.setTimeout;
        const origSI = window.setInterval;
        const origFetch = window.fetch;
        window.__recordedZonesTimeouts = [];
        window.__lastTimedTimer = null;
        window.__zonesAbortFns = [];
        window.__snapTimers = [];
        window.setTimeout = (fn, ms, ...a) => {
          if (ms === 4000 || ms === 8000 || ms === 12000) window.__lastTimedTimer = { ms, fn };
          if (ms === 6000) window.__snapTimers.push(fn);
          return origST(fn, ms, ...a);
        };
        window.setInterval = (fn, ms, ...a) => origSI(fn, ms === 2500 ? 150 : ms === 15000 ? 60000 : ms, ...a);
        window.fetch = function (url, ...rest) {
          if (/\/v1\/zones(\?|$)/.test(String(url)) && window.__lastTimedTimer) {
            const t = window.__lastTimedTimer;
            window.__lastTimedTimer = null;
            window.__recordedZonesTimeouts.push(t.ms);
            window.__zonesAbortFns.push(t.fn);
          }
          return origFetch.call(this, url, ...rest);
        };
      });
      await context.routeWebSocket(/\/v1\/events/, () => {}); // fall back to HTTP
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname !== '/v1/zones') return r.fallback();
        zonesCall++;
        if (zonesCall === 2) {
          await new Promise((res) => { releaseCall2 = res; });
          return r.abort('timedout').catch(() => {});
        }
        if (zonesCall === 4) {
          await new Promise((res) => { releaseCall4 = res; });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) });
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      // Fire stalled WS snapMs=6000 timer once opened so fallback starts promptly
      await until(() => page.evaluate(() => (window.__snapTimers || []).length >= 1), 3000);
      await page.evaluate(() => { const fn = window.__snapTimers.shift(); if (fn) fn(); });
      // Wait for Call 2 (/zones fallback check) -> trigger its 4000ms apiTimed abort deterministically -> bumps zonesFailures=1 (8000ms)
      await until(() => zonesCall >= 2 && !!releaseCall2, 3000);
      await page.evaluate(() => { const fn = window.__zonesAbortFns[window.__zonesAbortFns.length - 1]; if (fn) fn(); });
      if (releaseCall2) releaseCall2();
      // Poll 1 (Call 3) succeeds once -> Poll 2 (Call 4) must still receive 8000ms -> hold & inspect, then release
      await until(() => zonesCall >= 4 && !!releaseCall4, 5000);
      const timeoutsDuring4 = await page.evaluate(() => window.__recordedZonesTimeouts.slice());
      if (releaseCall4) releaseCall4();
      await until(() => zonesCall >= 5, 5000);
      const timeouts = await page.evaluate(() => window.__recordedZonesTimeouts || []);
      check(timeoutsDuring4[timeoutsDuring4.length - 1] === 8000 && timeouts[timeouts.length - 1] === 4000,
        `a4 low [${ENGINE}]: /zones timeout limit stays 8000ms after 1 success and resets only after 2nd (${JSON.stringify(timeouts)})`);
      await context.close();
    }

    // 9) FIX5 checks: playlist & station zone guards, Zones reconnect redraw without wake, non-blocking /presence, hidden polling, alongHome on stopped group & failed /presence, wake onclose
    {
      // 9a) FIX5 #2: playPlaylist & playStation with no zone chosen and with unavailable zone
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'playing', makeSong(50, 'Room Song'));
      let plPlayHits = 0;
      let stPlayHits = 0;
      let repHits = 0;
      let shufHits = 0;
      let qRadioHits = 0;
      let dspHits = 0;
      const playlistOne = { id: 'c1', name: 'Test Mix', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' };
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: {
          '/playlists': { body: [playlistOne] },
          '/radio/stations': { body: { stations: [{ id: 'st1', name: 'Jazz FM', url: 'https://stream.example.test/jazz', tags: ['jazz'] }] } },
        },
      });
      await context.addInitScript(() => {
        if (!sessionStorage.getItem('__fix5_9a_init')) {
          sessionStorage.setItem('__fix5_9a_init', '1');
          localStorage.removeItem('pm.zone');
          localStorage.removeItem('pm.zonePicked');
          localStorage.setItem('pm.zoneGone', 'Old Group');
        }
      });
      await context.route(/\/v1\/(zones|playlists\/c1\/play|radio\/play)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) });
        if (/\/repeat$/.test(u.pathname)) { repHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) }); }
        if (/\/shuffle$/.test(u.pathname)) { shufHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) }); }
        if (/\/radio$/.test(u.pathname)) { qRadioHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) }); }
        if (/\/dsp$/.test(u.pathname)) { dspHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) }); }
        if (u.pathname === '/v1/playlists/c1/play') { plPlayHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ queued: 1, missing: [] }) }); }
        if (u.pathname === '/v1/radio/play') { stPlayHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) }); }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b9a', library_rev: 0, zones: [z1] }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/playlists');
      await until(() => page.evaluate(() => !!document.querySelector('[data-plplay="c1"]')), 2500);
      await page.click('[data-plplay="c1"]');
      await sleep(100);
      const plNoZone = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (plNoZone.pop) await page.keyboard.press('Escape');
      await fx.go(page, '/radio');
      await until(() => page.evaluate(() => !!document.querySelector('[data-st-play="st1"]')), 2500);
      await page.click('[data-st-play="st1"]');
      await sleep(100);
      const stNoZone = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (stNoZone.pop) await page.keyboard.press('Escape');
      await page.evaluate(() => document.querySelector('#repeatbtn').click());
      await sleep(80);
      const repNoZone = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (repNoZone.pop) await page.keyboard.press('Escape');
      await page.evaluate(() => document.querySelector('#shufflebtn').click());
      await sleep(80);
      const shufNoZone = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (shufNoZone.pop) await page.keyboard.press('Escape');
      await fx.go(page, '/queue');
      await until(() => page.evaluate(() => /Pick a zone/.test(document.querySelector('#main')?.textContent || '')), 2500);
      const hasQRadioEmpty = await page.evaluate(() => !!document.querySelector('#qradio'));
      await page.evaluate(() => document.querySelector('#quality').click());
      await sleep(80);
      const qpEmpty = await page.evaluate(() => ({ qpanel: !!document.querySelector('#qpanel')?.hidden, pop: !document.querySelector('#zonepop')?.hidden }));
      if (qpEmpty.pop) await page.keyboard.press('Escape');
      check(plPlayHits === 0 && stPlayHits === 0 && repHits === 0 && shufHits === 0 && qRadioHits === 0 && dspHits === 0 && !hasQRadioEmpty && qpEmpty.qpanel && qpEmpty.pop && plNoZone.pop && stNoZone.pop && repNoZone.pop && shufNoZone.pop && /Pick a zone/i.test(plNoZone.toast) && /Pick a zone/i.test(stNoZone.toast) && /Pick a zone/i.test(repNoZone.toast) && /Pick a zone/i.test(shufNoZone.toast),
        `FIX5 #2 [${ENGINE}]: playPlaylist, playStation, cycleRepeat, toggleShuffle, #qradio, #quality refuse empty zone (pl=${plPlayHits}, st=${stPlayHits}, rep=${repHits}, shuf=${shufHits}, radio=${qRadioHits}, dsp=${dspHits}, hasQRadio=${hasQRadioEmpty})`);

      // Unavailable zone (pick z-missing in storage)
      await page.evaluate(() => {
        localStorage.removeItem('pm.zoneGone');
        localStorage.setItem('pm.zone', 'z-missing');
      });
      await fx.go(page, '/playlists');
      await until(() => page.evaluate(() => !!document.querySelector('[data-plplay="c1"]')), 2500);
      await page.click('[data-plplay="c1"]');
      await sleep(100);
      const plUnavail = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (plUnavail.pop) await page.keyboard.press('Escape');
      await fx.go(page, '/radio');
      await until(() => page.evaluate(() => !!document.querySelector('[data-st-play="st1"]')), 2500);
      await page.click('[data-st-play="st1"]');
      await sleep(100);
      const stUnavail = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (stUnavail.pop) await page.keyboard.press('Escape');
      await page.evaluate(() => document.querySelector('#repeatbtn').click());
      await sleep(80);
      const repUnavail = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (repUnavail.pop) await page.keyboard.press('Escape');
      await page.evaluate(() => document.querySelector('#shufflebtn').click());
      await sleep(80);
      const shufUnavail = await page.evaluate(() => ({ pop: !document.querySelector('#zonepop')?.hidden, toast: document.querySelector('#toast')?.textContent || '' }));
      if (shufUnavail.pop) await page.keyboard.press('Escape');
      await fx.go(page, '/queue');
      await until(() => page.evaluate(() => /isn’t available right now/.test(document.querySelector('#main')?.textContent || '')), 2500);
      const hasQRadioUnavail = await page.evaluate(() => !!document.querySelector('#qradio'));
      await page.evaluate(() => document.querySelector('#quality').click());
      await sleep(80);
      const qpUnavail = await page.evaluate(() => ({ qpanel: !!document.querySelector('#qpanel')?.hidden, pop: !document.querySelector('#zonepop')?.hidden }));
      check(plPlayHits === 0 && stPlayHits === 0 && repHits === 0 && shufHits === 0 && qRadioHits === 0 && dspHits === 0 && !hasQRadioUnavail && qpUnavail.qpanel && qpUnavail.pop && plUnavail.pop && stUnavail.pop && repUnavail.pop && shufUnavail.pop && /available right now/i.test(plUnavail.toast) && /available right now/i.test(stUnavail.toast) && /available right now/i.test(repUnavail.toast) && /available right now/i.test(shufUnavail.toast),
        `FIX5 #2 [${ENGINE}]: playPlaylist, playStation, cycleRepeat, toggleShuffle, #qradio, #quality refuse unavailable zone (pl=${plPlayHits}, st=${stPlayHits}, rep=${repHits}, shuf=${shufHits}, radio=${qRadioHits}, dsp=${dspHits}, hasQRadio=${hasQRadioUnavail})`);
      await context.close();
    }

    {
      // 9b) FIX5 #3: Zones open, link drops, a zone stops, one goes and one comes, reconnect without wake read -> cards/buttons updated
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'playing', makeSong(51, 'Playing Song'));
      const z2 = makeZone('z2', 'Study', 'upnp:z2', 'paused', makeSong(52, 'Study Song'));
      const z3 = makeZone('z3', 'Kitchen', 'upnp:z3', 'playing', makeSong(53, 'Kitchen Song'));
      let curZones = [z1, z2];
      let wsSocks = [];
      let wsCount = 0;
      const { context, page } = await fx.create(browser, 1280, {
        mobile: false,
        zone: 'z1',
        fixtures: { '/zones/z1/queue': { body: z1.queue } },
      });
      await context.route(/\/v1\/zones/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(curZones) });
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsCount++;
        wsSocks.push(ws);
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: wsCount === 1 ? 'b1' : 'b2', library_rev: 0, zones: curZones }));
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await fx.go(page, '/zones');
      await until(() => page.evaluate(() => document.querySelector('[data-zcard="z1"] [data-zt="toggle"]')?.title === 'Pause' && !!document.querySelector('[data-zcard="z2"]')), 2500);
      // Drop link, update zones (z1 stops, z2 leaves, z3 arrives), reconnect WS without any wake read
      curZones = [{ ...z1, transport: 'stopped', now_playing: null, queue: [] }, z3];
      wsSocks[0].close();
      await until(() => wsCount >= 2, 5000);
      const updatedCards = await until(() => page.evaluate(() => {
        const c = {
          z1Title: document.querySelector('[data-zcard="z1"] [data-zt="toggle"]')?.title || null,
          hasZ2: !!document.querySelector('[data-zcard="z2"]'),
          z3Title: document.querySelector('[data-zcard="z3"] [data-zt="toggle"]')?.title || null,
        };
        return c.z1Title === 'Play' && c.hasZ2 === false && c.z3Title === 'Pause' ? c : null;
      }), 3000);
      check(updatedCards?.z1Title === 'Play' && updatedCards?.hasZ2 === false && updatedCards?.z3Title === 'Pause',
        `FIX5 #3 [${ENGINE}]: Zones page redraws cards/buttons on WS snapshot reconnect without wake read (${JSON.stringify(updatedCards)})`);
      await context.close();
    }

    {
      // 9c) FIX5 #4 + #5 + Low 3: /presence never answers -> first page draws, WS opens, polling continues, healthy zone press works; hidden skips 20s /presence poll; wake ws.onclose frees press over HTTP
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'paused', makeSong(60, 'Hung Presence Song'));
      let presHits = 0;
      let trHits = 0;
      let zonesPolls = 0;
      let wsConnected = false;
      let wsSock = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: {
          '/zones/z1/queue': { body: z1.queue },
          '/me': { body: { role: 'listener', key: null, zones: ['z1'] } },
        },
      });
      await context.addInitScript(() => {
        localStorage.setItem('pm.alongHome', 'z1');
        const origSI = window.setInterval;
        window.__presTimers = [];
        window.setInterval = (fn, ms, ...a) => {
          if (ms === 20000) window.__presTimers.push(fn);
          return origSI(fn, ms, ...a);
        };
      });
      await context.route(/\/v1\/(presence|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/presence') { presHits++; return new Promise(() => {}); } // never answers
        if (u.pathname === '/v1/zones') { zonesPolls++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) }); }
        if (/\/transport$/.test(u.pathname)) { trHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...z1, transport: 'playing' }) }); }
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsConnected = true;
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b9c', library_rev: 0, zones: [z1] }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      const drawnAndOpen = await until(() => page.evaluate(() => !!document.querySelector('#main h1, #main h2') && document.querySelector('#zonename')?.textContent === 'Living Room'), 2500);
      await until(() => wsConnected, 2500);
      await page.click('#toggle');
      await until(() => trHits >= 1, 2000);
      check(!!drawnAndOpen && wsConnected && trHits === 1,
        `FIX5 #4 [${ENGINE}]: hung /presence does not block first page, WS connect, or healthy zone press (drawn=${!!drawnAndOpen}, ws=${wsConnected}, tr=${trHits})`);

      // FIX5 #5: 20s /presence timer skips when document.hidden is true
      const presBeforeHidden = presHits;
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        for (const fn of window.__presTimers || []) fn();
      });
      await sleep(100);
      const presWhileHidden = presHits;
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        for (const fn of window.__presTimers || []) fn();
      });
      await until(() => presHits > presWhileHidden, 1500);
      check(presWhileHidden === presBeforeHidden && presHits > presWhileHidden,
        `FIX5 #5 [${ENGINE}]: 20s /presence poll skips hidden tabs (${presBeforeHidden}->${presWhileHidden}->${presHits})`);

      await context.close();

      // Separate poll check when WS stalls and /presence never answers -> polling goes on;
      // then exploratory WS #2 opens during httpFallback, wakeSync pings it, and ws2 closes before pong -> press works over HTTP immediately
      let stallPolls = 0;
      let fallbackTrHits = 0;
      let pWsCount = 0;
      let pWs2 = null;
      let sawWakePing = false;
      let pInfoHits = 0;
      const { context: pCtx, page: pPage } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: { '/zones/z1/queue': { body: z1.queue } },
      });
      await pCtx.addInitScript(() => {
        localStorage.setItem('pm.alongHome', 'z1');
        const origSI = window.setInterval;
        const origST = window.setTimeout;
        window.__heldWake1500 = [];
        window.setTimeout = (fn, ms, ...a) => {
          if (ms === 1500) { window.__heldWake1500.push(() => origST(fn, 0, ...a)); return 999991; }
          return origST(fn, ms, ...a);
        };
        window.setInterval = (fn, ms, ...a) => {
          if (ms === 15000) origST(fn, 250, ...a);
          return origSI(fn, ms === 2500 ? 120 : ms, ...a);
        };
        const OrigWS = window.WebSocket;
        window.__wsOpenCount = 0;
        window.WebSocket = function (...a) {
          const w = new OrigWS(...a);
          w.addEventListener('open', () => { window.__wsOpenCount++; });
          return w;
        };
        window.WebSocket.prototype = OrigWS.prototype;
      });
      await pCtx.routeWebSocket(/\/v1\/events/, (ws) => {
        pWsCount++;
        if (pWsCount <= 2) { ws.close(); return; }
        if (pWsCount === 3) {
          pWs2 = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') sawWakePing = true; });
        }
      });
      await pCtx.route(/\/v1\/(info|presence|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/info') { pInfoHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: 3, albums: 1, artists: 2, files: 1, missing_files: 0 } }) }); }
        if (u.pathname === '/v1/presence') return new Promise(() => {});
        if (u.pathname === '/v1/zones') { stallPolls++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) }); }
        if (/\/transport$/.test(u.pathname)) { fallbackTrHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...z1, transport: 'playing' }) }); }
        return r.fallback();
      });
      await fx.go(pPage, '/');
      await until(async () => stallPolls >= 4 && !!pWs2 && await pPage.evaluate(() => window.__wsOpenCount >= 1), 4000);
      check(stallPolls >= 4, `FIX5 #4 [${ENGINE}]: hung /presence does not stall HTTP fallback polling (polls=${stallPolls})`);
      // Trigger wakeSync while ws2 is open without snapshot; wait for ping & wake /info+/zones so link.wakeP settles while wakePongP is armed, then close ws2 before pong
      const pollsBeforeWake = stallPolls;
      const infoBeforeWake = pInfoHits;
      await pPage.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await until(() => sawWakePing && stallPolls > pollsBeforeWake && pInfoHits > infoBeforeWake, 8000);
      await sleep(30);
      if (pWs2) pWs2.close();
      await sleep(20);
      await pPage.click('#toggle');
      const fastCloseTr = await until(() => fallbackTrHits >= 1, 8000);
      check(sawWakePing && !!fastCloseTr, `FIX5 Low 3 [${ENGINE}]: ws close before pong frees wake press over HTTP immediately (ping=${sawWakePing}, trHits=${fallbackTrHits})`);
      await pCtx.close();
    }

    {
      // 9d) FIX5 Low 1 & Low 2: stopped listen-along group preserves pm.alongHome; failed /presence still recovers to known alongHome
      const hostZ = makeZone('host-room', 'Host Room', 'upnp:host', 'playing', makeSong(70, 'Host Song'));
      const ownZ = makeZone('own-room', 'Own Room', 'upnp:own', 'paused', makeSong(71, 'Own Song'));
      const grpZ = makeZone('group:host+own', 'Host + Own', 'group:upnp:host+upnp:own', 'stopped', null);
      let presMode = 'empty'; // 'empty' (group stopped), 'fail' (HTTP 500)
      let presReads = 0;
      let mePresReads = 0;
      let zonesNow = [hostZ, ownZ, grpZ];
      let wsSock = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'group:host+own',
        fixtures: {
          '/me': { body: { role: 'listener', key: null, zones: ['host-room', 'own-room', 'group:host+own'] } },
          '/zones/own-room/queue': { body: ownZ.queue },
        },
      });
      await context.addInitScript(() => {
        localStorage.setItem('pm.zoneGroup', 'group:host+own');
        localStorage.setItem('pm.alongHome', 'own-room');
      });
      await context.route(/\/v1\/(presence|me\/presence|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/presence') {
          presReads++;
          if (presMode === 'fail') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'presence down' }) });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
        }
        if (u.pathname === '/v1/me/presence') {
          mePresReads++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ visible: 'everyone' }) });
        }
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zonesNow) });
        return r.fallback();
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b9d', library_rev: 0, zones: zonesNow }));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Host + Own'), 2500);
      await until(() => presReads >= 1 && mePresReads >= 1, 2500);
      await sleep(80);
      const keptAlongHomeWhileStopped = await page.evaluate(() => localStorage.getItem('pm.alongHome'));
      check(keptAlongHomeWhileStopped === 'own-room', `FIX5 Low 1 [${ENGINE}]: stopped listen-along group keeps pm.alongHome ("${keptAlongHomeWhileStopped}")`);

      // Low 2: /presence fails when group disappears -> still goes to own-room instead of "Pick a zone"
      presMode = 'fail';
      zonesNow = [hostZ, ownZ];
      wsSock.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'group:host+own' }));
      const recoveredToOwn = await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Own Room' && !localStorage.getItem('pm.alongHome')), 2500);
      check(!!recoveredToOwn, `FIX5 Low 2 [${ENGINE}]: failed /presence when group ends still returns to known alongHome ("Own Room")`);
      await context.close();
    }

    {
      // 9e) Review findings coverage: transport press during state.alongPending preserves state.zone for alongHome fallback; Settings data-zone-del uses removeLocalGroup; Log out clears pm.zoneGone
      const hostZ = makeZone('host-room', 'Host Room', 'upnp:host', 'playing', makeSong(80, 'Host'));
      const ownZ = makeZone('own-room', 'Own Room', 'upnp:own', 'paused', makeSong(81, 'Own'));
      let releaseZones = null;
      const rejectPres = [];
      let trDuringPending = 0;
      const { context: cPend, page: pPend } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'group:host+own',
        fixtures: {
          '/me': { body: { role: 'listener', key: null, zones: ['host-room', 'own-room', 'group:host+own'] } },
          '/zones/own-room/queue': { body: ownZ.queue },
        },
      });
      await cPend.addInitScript(() => {
        localStorage.setItem('pm.zoneGroup', 'group:host+own');
        localStorage.setItem('pm.alongHome', 'own-room');
      });
      await cPend.route(/\/v1\/(presence|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/presence') {
          return new Promise((res) => { rejectPres.push(() => res(r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'down' }) }))); });
        }
        if (u.pathname === '/v1/zones') {
          if (releaseZones) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([hostZ, ownZ]) });
          await new Promise((res) => { releaseZones = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([hostZ, ownZ]) });
        }
        if (/\/transport$/.test(u.pathname)) { trDuringPending++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ownZ) }); }
        return r.fallback();
      });
      await cPend.routeWebSocket(/\/v1\/events/, () => {});
      await pPend.setViewportSize({ width: 390, height: 844 });
      await fx.go(pPend, '/');
      await until(() => !!releaseZones, 2500);
      await pPend.click('#toggle');
      releaseZones();
      await until(() => rejectPres.length >= 1 && pPend.evaluate(() => !!document.querySelector('#h-listenwrap')), 2500);
      await sleep(80);
      rejectPres[0]();
      const landedOwn = await until(() => pPend.evaluate(() => document.querySelector('#zonename')?.textContent === 'Own Room'), 2500);
      check(!!landedOwn && rejectPres.length === 1 && trDuringPending === 0 && !await pPend.evaluate(() => localStorage.getItem('pm.zoneGone')),
        `FIX5 Low 3/review [${ENGINE}]: transport press while alongPending does not clear state.zone before failed /presence recovers to alongHome (pres=${rejectPres.length}, tr=${trDuringPending})`);
      await cPend.close();

      // Settings [data-zone-del] removes active group -> Pick a zone (not BROWSER), and Log out clears pm.zoneGone via ACCOUNT_KEYS
      const grp = makeZone('group:z1+z2', 'Dining + Kitchen', 'group:upnp:z1+upnp:z2', 'stopped', null);
      const z1s = makeZone('z1', 'Dining', 'upnp:z1', 'paused', makeSong(82, 'S1'));
      const z2s = makeZone('z2', 'Kitchen', 'upnp:z2', 'paused', makeSong(83, 'S2'));
      let settingsZones = [z1s, z2s, grp];
      let delHits = 0;
      const { context: cSet, page: pSet } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'group:z1+z2',
        fixtures: {
          '/outputs': { body: [{ id: 'upnp:z1', name: 'Dining', kind: 'upnp', caps: { hw_volume: 'percent' } }, { id: 'upnp:z2', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      await cSet.addInitScript(() => {
        if (!sessionStorage.getItem('__fix5_set_init')) {
          sessionStorage.setItem('__fix5_set_init', '1');
          localStorage.setItem('pm.zoneGroup', 'group:z1+z2');
        }
      });
      await cSet.route(/\/v1\/(zones|me\/token|auth\/pubky\/renewal)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/me/token' && r.request().method() === 'DELETE') return r.fulfill({ status: 204, body: '' });
        if (u.pathname === '/v1/auth/pubky/renewal') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
        if (r.request().method() === 'DELETE' && u.pathname.startsWith('/v1/zones/')) {
          delHits++;
          settingsZones = [z1s, z2s];
          return r.fulfill({ status: 204, body: '' });
        }
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(settingsZones) });
        return r.fallback();
      });
      await cSet.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b9e', library_rev: 0, zones: settingsZones }));
      });
      await pSet.setViewportSize({ width: 390, height: 844 });
      await fx.go(pSet, '/settings/playback');
      await until(() => pSet.evaluate(() => !!document.querySelector('[data-zone-del="group:z1+z2"]')), 2500);
      await pSet.click('[data-zone-del="group:z1+z2"]');
      const afterDel = await until(() => pSet.evaluate(() => ({ name: document.querySelector('#zonename')?.textContent, gone: localStorage.getItem('pm.zoneGone') })).then((x) => (x.name === 'Pick a zone' ? x : null)), 2500);
      check(delHits === 1 && afterDel?.name === 'Pick a zone' && !!afterDel?.gone,
        `FIX5 Low 4/review [${ENGINE}]: Settings [data-zone-del] on active group moves to Pick a zone and sets pm.zoneGone (${JSON.stringify(afterDel)})`);
      await fx.go(pSet, '/settings/accounts');
      await until(() => pSet.evaluate(() => !!document.querySelector('#logout')), 2500);
      await pSet.evaluate(() => { const d = document.querySelector('#logout')?.closest('details'); if (d) d.open = true; });
      await pSet.click('#logout');
      const clearedZoneGoneOnLogout = await until(() => pSet.evaluate(() => sessionStorage.getItem('pm.loginWhy') === 'out' && !localStorage.getItem('pm.zoneGone')), 2500);
      check(!!clearedZoneGoneOnLogout, `FIX5 Low 5/review [${ENGINE}]: Log out clears pm.zoneGone via ACCOUNT_KEYS`);
      await cSet.close();
    }

    // 10) FIX8: pure resolveZone rule table + Medium 1-4 + Low 1-6 page cases
    {
      const k = makeZone('kitchen', 'Kitchen', 'upnp:k', 'paused', makeSong(90, 'Tea'));
      const s = makeZone('study', 'Study', 'upnp:s', 'playing', makeSong(91, 'Focus'));
      const sStop = makeZone('a-stop', 'Atelier', 'upnp:astop', 'stopped', null);
      const n = makeZone('null-z', 'Null Room', 'null:dev', 'stopped', null);
      const g = makeZone('group:k+s', 'Kitchen + Study', 'group:upnp:k+upnp:s', 'stopped', null);
      const own = makeZone('own', 'Own Room', 'upnp:own', 'stopped', null);
      const rep = makeZone('group:rep', 'Replacement', 'group:upnp:rep+upnp:own', 'playing', makeSong(92, 'Rep'));
      const { context: ct, page: pt } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'kitchen',
        fixtures: { '/zones': { body: [k, s] }, '/zones/kitchen/queue': { body: k.queue } },
      });
      await pt.setViewportSize({ width: 390, height: 844 });
      await fx.go(pt, '/');
      await pt.waitForFunction(() => !!window.pmZones?.resolve);
      const tableOk = await pt.evaluate(({ k, s, sStop, n, g, own, rep }) => {
        const res = window.pmZones.resolve;
        const cases = [
          ['L1-play-phone', { phone: true, zones: { study: s }, storedZone: 'study', browserIsPlaying: true }, 'browser', 'browser-playing', false],
          ['L1-pick-phone', { phone: true, zones: { study: s }, storedZone: 'study', browserPicked: true }, 'browser', 'browser-picked', false],
          ['L1-play-desk', { phone: false, zones: { study: s }, storedZone: 'study', browserIsPlaying: true }, 'browser', 'browser-playing', false],
          ['L1-pick-desk', { phone: false, zones: { study: s }, storedZone: 'study', browserPicked: true }, 'browser', 'browser-picked', false],
          ['L2-stored-phone', { phone: true, zones: { kitchen: k, study: s }, storedZone: 'kitchen' }, 'kitchen', 'stored', false],
          ['L2-stored-desk', { phone: false, zones: { kitchen: k, study: s }, storedZone: 'kitchen' }, 'kitchen', 'stored', false],
          ['L2-null-phone', { phone: true, zones: { 'null-z': n, study: s }, storedZone: 'null-z', devOutputs: false }, 'null-z', 'stored', false],
          ['L2-group-phone', { phone: true, zones: { 'group:k+s': g, study: s }, storedZone: 'group:k+s', storedIsGroup: true }, 'group:k+s', 'stored', false],
          ['D-missing-group', { phone: false, zones: { study: s }, storedZone: 'group:k+s', storedIsGroup: true }, 'browser', 'desktop-missing', false],
          ['D-missing-plain', { phone: false, zones: { study: s }, storedZone: 'kitchen' }, 'browser', 'desktop-missing', false],
          ['D-gone-mark', { phone: false, zones: { study: s }, storedZone: '', storedGone: 'Kitchen + Study' }, 'browser', 'desktop-default', false],
          ['D-empty', { phone: false, zones: { study: s }, storedZone: '' }, 'browser', 'desktop-default', false],
          ['L3-replaced-group', { phone: true, zones: { 'group:rep': rep, own, study: s }, storedZone: 'group:k+s', storedIsGroup: true, alongGroup: 'group:rep', ownZone: 'own' }, 'group:rep', 'group-replaced', true],
          ['L3-own-zone', { phone: true, zones: { own, study: s }, storedZone: 'group:k+s', storedIsGroup: true, ownZone: 'own' }, 'own', 'group-own-zone', true],
          ['L3-group-ended', { phone: true, zones: { study: s }, storedZone: 'group:k+s', storedZoneName: 'Kitchen + Study', storedIsGroup: true }, '', 'group-ended', true],
          ['L4-unavail', { phone: true, zones: { study: s }, storedZone: 'kitchen', storedZoneName: 'Kitchen', storedIsGroup: false }, 'kitchen', 'stored-unavailable', false],
          ['L5-gone-mark', { phone: true, zones: { study: s }, storedZone: '', storedGone: 'Kitchen + Study' }, '', 'gone-mark', false],
          ['L6-auto-playing', { phone: true, zones: { kitchen: k, study: s }, storedZone: '' }, 'study', 'auto-pick', true],
          ['L6-auto-paused', { phone: true, zones: { 'a-stop': sStop, 'null-z': n, kitchen: k }, storedZone: '', devOutputs: false }, 'kitchen', 'auto-pick', true],
          ['L6-app-own-player', { phone: true, zones: { kitchen: k, study: s }, storedZone: '', ownPlayer: true }, 'browser', 'own-player', false],
          ['L4-app-unavail', { phone: true, zones: { study: s }, storedZone: 'kitchen', storedZoneName: 'Kitchen', ownPlayer: true }, 'kitchen', 'stored-unavailable', false],
          ['L5-app-gone-mark', { phone: true, zones: { study: s }, storedZone: '', storedGone: 'Kitchen + Study', ownPlayer: true }, '', 'gone-mark', false],
          ['L6-auto-group', { phone: true, zones: { 'group:k+s': g }, storedZone: '' }, 'group:k+s', 'auto-pick', true],
          ['L6-null-only', { phone: true, zones: { 'null-z': n }, storedZone: '', devOutputs: false }, 'browser', 'no-usable-zone', false],
          ['L6-null-devon', { phone: true, zones: { 'null-z': n }, storedZone: '', devOutputs: true }, 'null-z', 'auto-pick', true],
        ];
        const bad = [];
        for (const [label, inp, wantZone, wantWhy, wantSave] of cases) {
          const out = res(inp);
          if (out.zone !== wantZone || out.why !== wantWhy || !!out.save !== wantSave) {
            bad.push({ label, out, wantZone, wantWhy, wantSave });
          }
        }
        return bad;
      }, { k, s, sStop, n, g, own, rep });
      check(Array.isArray(tableOk) && tableOk.length === 0, `FIX8 table [${ENGINE}]: resolveZone covers lines 1-6 phone/desktop/Null/group/ownZone (${JSON.stringify(tableOk)})`);
      await ct.close();
    }

    {
      // FIX8 Medium 1: app auto-picked zone is saved at once; reopen while another room plays stays on auto-picked zone (and auto-picked group -> "<name> ended" after reload)
      const zFirst = makeZone('a-kitchen', 'Kitchen', 'upnp:ak', 'stopped', null);
      const zOther = makeZone('z-study', 'Study', 'upnp:zs', 'playing', makeSong(101, 'Study Beat'));
      let srvZones = [zFirst];
      const { context: c1, page: p1 } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      await c1.addInitScript(() => {
        if (!sessionStorage.getItem('__f8_m1')) { sessionStorage.setItem('__f8_m1', '1'); localStorage.removeItem('pm.zone'); localStorage.removeItem('pm.zoneName'); localStorage.removeItem('pm.zoneGroup'); localStorage.removeItem('pm.zoneGone'); }
      });
      await c1.route(/\/v1\/zones/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(srvZones) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      });
      await c1.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'm1', library_rev: 0, zones: srvZones }));
      });
      await p1.setViewportSize({ width: 390, height: 844 });
      await fx.go(p1, '/');
      const autoSaved = await until(() => p1.evaluate(() => ({ name: document.querySelector('#zonename')?.textContent, z: localStorage.getItem('pm.zone'), zn: localStorage.getItem('pm.zoneName') })).then((x) => (x.z === 'a-kitchen' ? x : null)), 2500);
      // Reopen when Kitchen is offline and Study plays -> stays Kitchen (unavailable), NOT Study
      srvZones = [zOther];
      await p1.reload({ waitUntil: 'domcontentloaded' });
      await until(() => p1.evaluate(() => document.querySelector('#zonename')?.textContent?.includes('Kitchen (unavailable)')), 3000);
      const stayedOnAuto = await p1.evaluate(() => document.querySelector('#zonename')?.textContent);
      // Also auto-picked group -> reopen after group ended while closed -> "<name> ended" (never Study)
      const gAuto = makeZone('group:k+s', 'Kitchen + Study', 'group:upnp:ak+upnp:zs', 'stopped', null);
      let grpZones = [gAuto];
      const { context: cg, page: pg } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      await cg.addInitScript(() => {
        if (!sessionStorage.getItem('__f8_m1g')) { sessionStorage.setItem('__f8_m1g', '1'); localStorage.removeItem('pm.zone'); localStorage.removeItem('pm.zoneName'); localStorage.removeItem('pm.zoneGroup'); localStorage.removeItem('pm.zoneGone'); }
      });
      await cg.route(/\/v1\/zones/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(grpZones) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      });
      await cg.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'm1g', library_rev: 0, zones: grpZones }));
      });
      await pg.setViewportSize({ width: 390, height: 844 });
      await fx.go(pg, '/');
      await until(() => pg.evaluate(() => localStorage.getItem('pm.zoneGroup') === 'group:k+s'), 2500);
      grpZones = [zOther];
      await pg.reload({ waitUntil: 'domcontentloaded' });
      const grpEndedText = await until(() => pg.evaluate(() => (document.querySelector('#zonename')?.textContent === 'Pick a zone' ? localStorage.getItem('pm.zoneGone') : null)), 3000);
      check(autoSaved?.zn === 'Kitchen' && stayedOnAuto === 'Kitchen (unavailable)' && grpEndedText === 'Kitchen + Study',
        `FIX8 M1 [${ENGINE}]: auto-chosen zone & group are stored immediately and stay/end cleanly on reopen (${JSON.stringify({ autoSaved, stayedOnAuto, grpEndedText })})`);
      await c1.close();
      await cg.close();
    }

    {
      // The Android app on a node, never a zone picked: the phone stays the place to play (its media controls
      // follow the phone's own zone then), though a room plays; nothing is stored. A picked room stays picked.
      const zStop = makeZone('a-kitchen', 'Kitchen', 'upnp:ak', 'stopped', null);
      const zPlay = makeZone('z-study', 'Study', 'upnp:zs', 'playing', makeSong(103, 'Study Beat'));
      const { context: ca, page: pa } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] }, '/zones': { body: [zStop, zPlay] } },
      });
      await ca.addInitScript(() => {
        window.pmDesktop = { platform: 'android', version: 'fixture' };
        window.__told = []; window.OdeionAndroid = { controlling: (id) => { window.__told.push(id); }, page: () => {} };
      });
      await ca.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'app1', library_rev: 0, zones: [zStop, zPlay] }));
      });
      await pa.setViewportSize({ width: 390, height: 844 });
      const appSays = () => pa.evaluate(() => ({ name: document.querySelector('#zonename')?.textContent, z: localStorage.getItem('pm.zone'), told: window.__told, cards: document.querySelectorAll('#main [data-zvol]').length }));
      // (the rooms' cards stand only once the node's zones are in, so the choice was made by then)
      await fx.go(pa, '/zones');
      await pa.waitForFunction(() => /Study/.test(document.querySelector('#main')?.textContent || '') && document.querySelector('#zonename')?.textContent !== 'Zone', null, { timeout: 15000 });
      const fresh = await appSays();
      await pa.evaluate(() => localStorage.setItem('pm.zone', 'a-kitchen'));
      await pa.reload({ waitUntil: 'domcontentloaded' });
      await until(() => pa.evaluate(() => window.__told.includes('a-kitchen')), 15000);
      const picked = await appSays();
      check(fresh.name === 'This phone' && !fresh.z && fresh.told.length > 0 && fresh.told.every((x) => x === 'browser') && picked.name === 'Kitchen' && picked.z === 'a-kitchen',
        `safari-remote: the Android app starts on the phone [${ENGINE}]: no room chosen by itself, a picked one stays (${JSON.stringify({ fresh, picked })})`);
      await ca.close();
    }

    {
      // FIX8 Medium 2 (T1) & Medium 3 (T2): Desktop missing -> Phone shows unavailable (never playing room); picked Null zone stays picked across reload before /node/settings
      const zPlay = makeZone('study', 'Study', 'upnp:study', 'playing', makeSong(102, 'Other Song'));
      const zNull = makeZone('null-z', 'Dev Null', 'null:dev', 'stopped', null);
      const { context: c2, page: p2 } = await fx.create(browser, 1280, {
        mobile: false,
        zone: 'kitchen',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      await c2.addInitScript(() => { localStorage.setItem('pm.zoneName', 'Kitchen'); localStorage.removeItem('pm.zonePicked'); localStorage.removeItem('pm.zoneGone'); });
      await c2.route(/\/v1\/zones/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([zPlay]) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      });
      await c2.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'm2', library_rev: 0, zones: [zPlay] }));
      });
      await p2.setViewportSize({ width: 1280, height: 800 });
      await fx.go(p2, '/');
      const desktopFirst = await until(() => p2.evaluate(() => document.querySelector('#zonename')?.textContent === 'This browser' && localStorage.getItem('pm.zone') === 'kitchen'), 8000);
      await p2.setViewportSize({ width: 390, height: 844 });
      const phoneLabel = await until(() => p2.evaluate(() => {
        const txt = document.querySelector('#zonename')?.textContent || '';
        return txt.includes('Kitchen') ? txt : null;
      }), 8000);
      const stillStored = await p2.evaluate(() => ({ z: localStorage.getItem('pm.zone'), picked: localStorage.getItem('pm.zonePicked') }));
      check(!!desktopFirst && phoneLabel === 'Kitchen (unavailable)' && stillStored.z === 'kitchen' && !stillStored.picked,
        `FIX8 M2/T1 [${ENGINE}]: desktop->phone resize keeps stored unavailable zone (${phoneLabel}, desktop=${!!desktopFirst}, stored=${JSON.stringify(stillStored)})`);
      await c2.close();

      // Medium 3 (T2): Null output picked -> reopen phone while dev_outputs comes after WS snapshot -> stays Null Room, never Study
      let settingsDelayResolve = null;
      const { context: c3, page: p3 } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'null-z',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      await c3.route(/\/v1\/(zones|node\/settings)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/node/settings') {
          await new Promise((res) => { settingsDelayResolve = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ dev_outputs: true }) });
        }
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([zPlay, zNull]) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      });
      await c3.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'm3', library_rev: 0, zones: [zPlay, zNull] }));
      });
      await p3.setViewportSize({ width: 390, height: 844 });
      await fx.go(p3, '/');
      await until(() => !!settingsDelayResolve, 8000);
      const stayedNullBeforeSettings = await until(() => p3.evaluate(() => document.querySelector('#zonename')?.textContent === 'Dev Null'), 8000);
      if (settingsDelayResolve) settingsDelayResolve();
      await sleep(100);
      const stayedNullAfterSettings = await p3.evaluate(() => document.querySelector('#zonename')?.textContent === 'Dev Null' && localStorage.getItem('pm.zone') === 'null-z');
      check(!!stayedNullBeforeSettings && stayedNullAfterSettings,
        `FIX8 M3/T2 [${ENGINE}]: picked Null zone stays Dev Null before and after /node/settings`);
      await c3.close();
    }

    {
      // FIX8 Medium 4 (T3) + FIX10 play:true on all 5 callers + Low 4 Shuffle/Repeat message/closed picker
      const z1 = makeZone('z1', 'Living Room', 'upnp:z1', 'paused', makeSong(103, 'S103'));
      let zonesReq4 = 0;
      let releaseZones4 = null;
      let plPlayCount = 0;
      let trQueueCount = 0;
      let loadQueueCount = 0;
      let srcQueueCount = 0;
      let radioPlayCount = 0;
      let shufPutCount = 0;
      const { context: c4, page: p4 } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'z1',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/playlists': { body: [{ id: 1, name: 'Morning Mix', item_count: 1, duration_ms: 180000 }] },
          '/playlists/1': { body: { playlist: { id: 1, name: 'Morning Mix', items: [{ kind: 'track', id: 1 }] }, tracks: [makeSong(1, 'Morning Song')], local_tracks: [], entries: [{ kind: 'track', id: 1 }] } },
        },
      });
      await c4.route(/\/v1\/(zones|playlists|radio|library\/tracks)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') {
          zonesReq4++;
          if (zonesReq4 === 1) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'booting' }) });
          await new Promise((res) => { releaseZones4 = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([z1]) });
        }
        if (u.pathname === '/v1/zones/z1/shuffle') { shufPutCount++; return r.fulfill({ status: 204, body: '' }); }
        if (u.pathname === '/v1/zones/z1/repeat') { shufPutCount++; return r.fulfill({ status: 204, body: '' }); }
        if (u.pathname === '/v1/zones/z1/sleep') { shufPutCount++; return r.fulfill({ status: 204, body: '' }); }
        if (u.pathname === '/v1/playlists/1/play') { plPlayCount++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ queued: 1, missing: [] }) }); }
        if (u.pathname === '/v1/radio/play') { radioPlayCount++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) }); }
        if (u.pathname === '/v1/radio/stations') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stations: [{ id: 'st1', name: 'Jazz', url: 'https://stream.example.test/jazz', tags: [] }] }) });
        if (u.pathname === '/v1/zones/z1/queue') {
          if (r.request().method() === 'POST') {
            const body = r.request().postDataJSON() || {};
            if (body.track_ids) trQueueCount++; else srcQueueCount++;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) });
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        }
        if (u.pathname === '/v1/zones/z1/load') { loadQueueCount++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) }); }
        if (u.pathname === '/v1/library/tracks') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [makeSong(1, 'Connect Track 1'), makeSong(2, 'Connect Track 2')], total: 2, more: false, next: null }) });
        if (u.pathname === '/v1/library/tracks/999') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSong(999, 'Connect Song')) });
        return r.fallback();
      });
      await c4.routeWebSocket(/\/v1\/events/, () => {}); // keep WS silent so zonesSeen stays false
      await p4.setViewportSize({ width: 390, height: 844 });
      await fx.go(p4, '/playlists');
      await until(() => p4.evaluate(() => !!document.querySelector('[data-pl="1"]')), 8000);
      await p4.click('#np');
      await until(() => p4.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npsound')), 4000);
      await p4.click('#npsound');
      const soundConnectToast = await until(() => p4.evaluate(() => document.querySelector('#toast')?.textContent || '').then((t) => (t.includes('Still connecting') ? t : null)), 4000);
      const popHiddenAfterSound = await p4.evaluate(() => document.querySelector('#zonepop')?.hidden);
      await p4.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; document.querySelector('#shufflebtn')?.click(); });
      const shufConnectToast = await until(() => p4.evaluate(() => document.querySelector('#toast')?.textContent || '').then((t) => (t.includes('Still connecting') ? t : null)), 4000);
      const popHiddenAfterShuf = await p4.evaluate(() => document.querySelector('#zonepop')?.hidden);
      await p4.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; document.querySelector('#repeatbtn')?.click(); });
      const repConnectToast = await until(() => p4.evaluate(() => document.querySelector('#toast')?.textContent || '').then((t) => (t.includes('Still connecting') ? t : null)), 4000);
      const popHiddenAfterRep = await p4.evaluate(() => document.querySelector('#zonepop')?.hidden);
      await p4.click('#npzone');
      await until(() => p4.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) #zpsleep')), 4000);
      await p4.click('#zpsleep');
      await until(() => p4.evaluate(() => !!document.querySelector('.popover.menu:not([hidden]) .pop-item')), 4000);
      await p4.click('.popover.menu .pop-item:has-text("15 minutes")');
      await sleep(80);
      const popHiddenAfterSleep = await p4.evaluate(() => document.querySelector('#zonepop')?.hidden);
      await p4.click('#npclose');
      await until(() => p4.evaluate(() => document.querySelector('#nowplaying').hidden), 4000);
      await p4.click('[data-plplay="1"]');
      await until(() => plPlayCount >= 1, 8000);
      const popHiddenAfterPlay = await p4.evaluate(() => document.querySelector('#zonepop')?.hidden);
      // Also exercise play: true in playTracks, loadZoneQueue, playSourceItems, and playStation while zonesSeen === false
      await p4.click('.bottomnav [data-bnav="library"]');
      await until(() => p4.evaluate(() => !!document.querySelector('[data-libnav="tracks"]')), 8000);
      await p4.click('[data-libnav="tracks"]');
      await until(() => p4.evaluate(() => !!document.querySelector('.track[data-i="0"]') && !!document.querySelector('#allshuffle')), 8000);
      await p4.click('.track[data-i="0"]');
      await until(() => trQueueCount >= 1, 8000);
      await p4.click('#allshuffle');
      await until(() => loadQueueCount >= 1, 8000);
      await p4.evaluate(() => window.pmPlayer.play([{ uri: 'tidal:track:99', title: 'Stream Source' }]));
      await until(() => srcQueueCount >= 1, 8000);
      await until(() => p4.evaluate(() => !!document.querySelector('[data-libnav="radio"]')), 8000);
      await p4.click('[data-libnav="radio"]');
      await until(() => p4.evaluate(() => !!document.querySelector('[data-st-play]')), 8000);
      await p4.click('[data-st-play]');
      await until(() => radioPlayCount >= 1, 8000);
      const popStillHidden = await p4.evaluate(() => document.querySelector('#zonepop')?.hidden);
      // Without stored zone before /zones answers, Play also refuses with "Still connecting" and never opens picker
      await p4.evaluate(() => { localStorage.removeItem('pm.zone'); });
      const { context: c4e, page: p4e } = await fx.create(browser, 390, {
        mobile: true,
        zone: '',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/playlists': { body: [{ id: 1, name: 'Morning Mix', item_count: 1, duration_ms: 180000 }] },
        },
      });
      let zonesErrReq = 0; let emptyPlPlay = 0;
      await c4e.route(/\/v1\/(zones|playlists\/1\/play)/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') { zonesErrReq++; if (zonesErrReq === 1) return r.fulfill({ status: 500, body: '{}' }); return new Promise(() => {}); }
        if (u.pathname === '/v1/playlists/1/play') { emptyPlPlay++; return r.fulfill({ status: 200, body: '{}' }); }
        return r.fallback();
      });
      await c4e.routeWebSocket(/\/v1\/events/, () => {});
      await p4e.setViewportSize({ width: 390, height: 844 });
      await fx.go(p4e, '/playlists');
      await until(() => p4e.evaluate(() => !!document.querySelector('[data-plplay="1"]')), 2500);
      await p4e.click('[data-plplay="1"]');
      const emptyConnectToast = await until(() => p4e.evaluate(() => document.querySelector('#toast')?.textContent || '').then((t) => (t.includes('Still connecting') ? t : null)), 2000);
      const emptyPopHidden = await p4e.evaluate(() => document.querySelector('#zonepop')?.hidden);
      if (releaseZones4) releaseZones4();
      check(!!soundConnectToast && !!shufConnectToast && !!repConnectToast && shufPutCount === 0 && popHiddenAfterSound === true && popHiddenAfterShuf === true && popHiddenAfterRep === true && popHiddenAfterSleep === true && plPlayCount === 1 && trQueueCount === 1 && loadQueueCount === 1 && srcQueueCount === 1 && radioPlayCount === 1 && popHiddenAfterPlay === true && popStillHidden === true && !!emptyConnectToast && emptyPlPlay === 0 && emptyPopHidden === true,
        `FIX8 M4/T3 [${ENGINE}]: before /zones, Sound/Shuffle/Repeat/Sleep and Play without stored zone say "${soundConnectToast}" with picker closed, and stored Play callers go through (pl=${plPlayCount}, tr=${trQueueCount}, load=${loadQueueCount}, src=${srcQueueCount}, radio=${radioPlayCount})`);
      await c4.close();
      await c4e.close();
    }

    {
      // FIX8 Low 1-6: fast missing group without waiting 8s for /me/presence; failed /presence clears Leave & never moves off non-group; setSleep guards empty zone; ended group keeps name on reload; accountForgotten guard; fallback doesn't abort slow /presence
      const ownZ = makeZone('own', 'Own Room', 'upnp:own', 'stopped', null);
      const studyZ = makeZone('study', 'Study', 'upnp:study', 'stopped', null);
      const { context: c5, page: p5 } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'group:a+b',
        fixtures: {
          '/me': { body: { role: 'listener', key: null, zones: ['study', 'own', 'group:a+b'] } },
          '/me/presence': { body: { visible: 'everyone' } },
        },
      });
      await c5.addInitScript(() => {
        if (!sessionStorage.getItem('__f8_low')) {
          sessionStorage.setItem('__f8_low', '1');
          localStorage.setItem('pm.zoneGroup', 'group:a+b');
          localStorage.setItem('pm.zoneName', 'Living + Study');
        }
      });
      let presMode5 = 'empty';
      let presAsked5 = 0;
      let mePresAsked5 = 0;
      let releaseMePres5 = null;
      let mePresFinished5 = false;
      p5.on('requestfailed', (req) => { try { if (new URL(req.url()).pathname === '/v1/me/presence') mePresFinished5 = true; } catch {} });
      p5.on('requestfinished', (req) => { try { if (new URL(req.url()).pathname === '/v1/me/presence') mePresFinished5 = true; } catch {} });
      await c5.route(/\/v1\/(presence|me\/presence|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/me/presence') { mePresAsked5++; await new Promise((res) => { releaseMePres5 = res; }); return r.fulfill({ status: 408, body: '' }); } // hangs until aborted (Low 1)
        if (u.pathname === '/v1/presence') {
          presAsked5++;
          if (presMode5 === 'fail') return r.fulfill({ status: 500, body: '{}' });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
        }
        if (/\/sleep$/.test(u.pathname)) { sleepCalls++; return r.fulfill({ status: 204, body: '' }); }
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([studyZ, ownZ]) });
        return r.fallback();
      });
      let sleepCalls = 0;
      await c5.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f8l', library_rev: 0, zones: [studyZ, ownZ] }));
      });
      await p5.setViewportSize({ width: 390, height: 844 });
      await fx.go(p5, '/');
      let nameBeforeMePres5 = false;
      const endedNamed = await until(async () => {
        const g = await p5.evaluate(() => {
          const gone = localStorage.getItem('pm.zoneGone');
          return gone === 'Living + Study' && document.querySelector('#zonename')?.textContent === 'Pick a zone' ? gone : null;
        });
        if (g) { nameBeforeMePres5 = !mePresFinished5; return g; }
        return null;
      }, 8000);
      // Low 3: setSleep via #np -> #npzone -> #zpsleep with empty zone must not hit /zones//sleep
      await p5.click('#np');
      await until(() => p5.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npzone')), 4000);
      await p5.click('#npzone');
      await until(() => p5.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) #zpsleep')), 4000);
      await p5.click('#zpsleep');
      await until(() => p5.evaluate(() => !!document.querySelector('.popover.menu:not([hidden]) .pop-item')), 4000);
      await p5.click('.popover.menu .pop-item:has-text("15 minutes")');
      const pickZoneToast = await until(() => p5.evaluate(() => document.querySelector('#toast')?.textContent || '').then((t) => (t.includes('Pick a zone') ? t : null)), 4000);
      if (releaseMePres5) releaseMePres5();
      check(presAsked5 >= 1 && mePresAsked5 >= 1 && nameBeforeMePres5 && endedNamed === 'Living + Study' && sleepCalls === 0 && !!pickZoneToast,
        `FIX8 Low 1+3+4 [${ENGINE}]: missing group asks /presence (${presAsked5}) and /me/presence (${mePresAsked5}), resolves before /me/presence ends (${nameBeforeMePres5}), preserves name "${endedNamed}", and setSleep guards empty zone`);
      await c5.close();

      // FIX8 Low 5 (FIX10 Low 1): log out while missing-group /presence is held -> accountForgotten keeps pm.zone/zoneName/zoneGone empty and never moves to own even when /presence resolves afterward
      let releasePresLogout = null;
      let presFulfilledLogout = false;
      let presHeldAtLogout = false;
      let presHandledByOldPage = false;
      let ownQueueCallsAfterLogout = 0;
      let logoutDone = false;
      const { context: c5f, page: p5f } = await fx.create(browser, 390, {
        mobile: true,
        zone: null,
        fixtures: { '/me': { body: { role: 'listener', key: null, zones: ['study', 'own', 'group:a+b'] } } },
      });
      await c5f.addInitScript(() => {
        if (!sessionStorage.getItem('__f10_low5')) {
          sessionStorage.setItem('__f10_low5', '1');
          localStorage.setItem('pm.zone', 'group:a+b');
          localStorage.setItem('pm.zoneGroup', 'group:a+b');
          localStorage.setItem('pm.zoneName', 'Living + Study');
          localStorage.setItem('pm.alongHome', 'own');
        }
        const origFetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const url = String(args[0] && args[0].url ? args[0].url : args[0]);
          const isPres = url.includes('/v1/presence') && !url.includes('/me/presence');
          const signalHandled = async () => {
            for (let i = 0; i < 12; i++) await Promise.resolve();
            console.debug('__F10_LOW5_PRES_HANDLED__');
          };
          try {
            const res = await origFetch(...args);
            if (isPres) res.clone().text().finally(signalHandled);
            return res;
          } catch (e) {
            if (isPres) signalHandled();
            throw e;
          }
        };
        window.addEventListener('DOMContentLoaded', () => {
          const zn = document.querySelector('#zonename');
          if (!zn) return;
          new MutationObserver(() => {
            if (zn.textContent === 'Own Room') sessionStorage.setItem('__f10_low5_moved', '1');
          }).observe(zn, { childList: true, characterData: true, subtree: true });
        });
      });
      p5f.on('console', (msg) => {
        if (msg.text().includes('__F10_LOW5_PRES_HANDLED__')) presHandledByOldPage = true;
      });
      await c5f.route(/\/v1\/(presence|zones|me\/token)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/presence') {
          await new Promise((res) => { releasePresLogout = res; });
          presFulfilledLogout = true;
          return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        }
        if (u.pathname === '/v1/me/token' && r.request().method() === 'DELETE') {
          presHeldAtLogout = !!releasePresLogout && !presFulfilledLogout;
          logoutDone = true;
          return r.fulfill({ status: 204, body: '' });
        }
        if (u.pathname === '/v1/zones/own/queue') {
          if (logoutDone) ownQueueCallsAfterLogout++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        }
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([studyZ, ownZ]) });
        return r.fallback();
      });
      await c5f.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f10l5', library_rev: 0, zones: [studyZ, ownZ] }));
      });
      await p5f.setViewportSize({ width: 390, height: 844 });
      await fx.go(p5f, '/settings/accounts');
      await until(() => !!releasePresLogout && p5f.evaluate(() => !!document.querySelector('#lsignout')), 8000);
      // Hold the post-logout "/" navigation until the old session context (accountForgotten=true) finishes handling the late /presence answer,
      // then serve a stub page on the same origin so fx.create's initScript does not re-login and re-run ensureZone on reload
      await p5f.route((url) => logoutDone && url.pathname === '/', async (r) => {
        if (releasePresLogout) { releasePresLogout(); releasePresLogout = null; }
        await until(() => presHandledByOldPage, 4000);
        return r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>logged-out</title>' });
      });
      await p5f.click('#lsignout');
      await p5f.waitForFunction(() => document.title === 'logged-out', null, { timeout: 8000 });
      const afterLogoutStorage = await p5f.evaluate(() => ({
        zone: localStorage.getItem('pm.zone'),
        zoneName: localStorage.getItem('pm.zoneName'),
        zoneGone: localStorage.getItem('pm.zoneGone'),
        movedOwn: sessionStorage.getItem('__f10_low5_moved'),
      }));
      check(presHeldAtLogout && presHandledByOldPage && !afterLogoutStorage.zone && !afterLogoutStorage.zoneName && !afterLogoutStorage.zoneGone && !afterLogoutStorage.movedOwn && ownQueueCallsAfterLogout === 0,
        `FIX10 Low 5 [${ENGINE}]: log out while /presence held (${presHeldAtLogout}, handled=${presHandledByOldPage}) keeps pm.zone/zoneName/zoneGone empty (${JSON.stringify(afterLogoutStorage)}) and never moves to own (${ownQueueCallsAfterLogout})`);
      await c5f.close();

      // Low 2 & Low 6: enter HTTP fallback first, then trigger & hold one slow /presence read while >= 3 recurring 'poll' ticks run -> verify 0 extra /presence calls start/discard it, then fulfill Alice; then test followAlong & catch guards
      let presMode6 = 'idle-empty';
      let releaseSlowPollPres = null;
      let slowPresCompleted = 0;
      let slowPresStarted = 0;
      let slowPollPresReq = 0;
      let zonesPolls6 = 0;
      let host6 = makeZone('host6', 'Host6', 'upnp:h6', 'playing', makeSong(110, 'H6'));
      let zones6 = [host6, studyZ, ownZ];
      const { context: c6, page: p6 } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'study',
        fixtures: {
          '/me': { body: { role: 'listener', key: null, zones: ['host6', 'study', 'own'] } },
          '/me/presence': { body: { visible: 'everyone' } },
        },
      });
      await c6.addInitScript(() => {
        localStorage.setItem('pm.alongHome', 'own');
        const origSI = window.setInterval;
        window.setInterval = (fn, ms, ...a) => origSI(fn, ms === 2500 ? 120 : ms, ...a);
      });
      let leaveAlongCalls6 = 0;
      let failedPres6 = 0;
      await c6.route(/\/v1\/(presence|presence\/along|zones)/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/presence/along' && r.request().method() === 'DELETE') {
          leaveAlongCalls6++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ownZ) });
        }
        if (u.pathname === '/v1/presence') {
          slowPresStarted++;
          if (presMode6 === 'fail') { failedPres6++; return r.fulfill({ status: 500, body: '{}' }); }
          if (presMode6 === 'idle-empty') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ you: true, hosting: true, person: 'Bob', name: 'Bob', zone: { id: 'host6', name: 'Host6' }, your_zone: 'own' }]) });
          if (presMode6 === 'hold-next') {
            slowPollPresReq++;
            const myN = slowPollPresReq;
            if (myN === 1) await new Promise((res) => { releaseSlowPollPres = res; });
            slowPresCompleted++;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ mine: true, person: 'Alice', name: 'Alice', zone: { id: 'host6', name: 'Host6' }, your_zone: 'own' }]) });
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ mine: true, person: 'Alice', name: 'Alice', zone: { id: 'host6', name: 'Host6' }, your_zone: 'own' }]) });
        }
        if (u.pathname === '/v1/zones') { zonesPolls6++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones6) }); }
        return r.fallback();
      });
      await c6.routeWebSocket(/\/v1\/events/, (ws) => { ws.close(); });
      await p6.setViewportSize({ width: 390, height: 844 });
      await fx.go(p6, '/');
      await until(async () => zonesPolls6 >= 3 && (await p6.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected')), 8000);
      // Now inside active httpFallback: arm hold-next, wait for the 1 slow /presence to start, let >= 3 recurring 'poll' ticks run, confirm slowPollPresReq === 1
      presMode6 = 'hold-next';
      await until(() => !!releaseSlowPollPres, 8000);
      const pollsAtHold = zonesPolls6;
      await until(() => zonesPolls6 >= pollsAtHold + 3, 8000);
      const pollsDuringHold = zonesPolls6 - pollsAtHold;
      const startedDuringPolls = slowPollPresReq;
      if (releaseSlowPollPres) releaseSlowPollPres();
      const gotLeaveDespiteFastPolls = await until(() => p6.evaluate(() => {
        const el = document.querySelector('#along');
        return el && !el.hidden && document.querySelector('#alongname')?.textContent === 'Alice';
      }), 8000);
      // Now keep presMode6 = 'alice-ok' -> remove studyZ while /presence succeeds (Low 2 followAlong guard!), then fail /presence (Medium 3: Leave & chip MUST stay visible and work!)
      presMode6 = 'alice-ok';
      zones6 = [host6, ownZ];
      const pollsAtRemove = zonesPolls6;
      await until(() => zonesPolls6 >= pollsAtRemove + 3, 8000);
      const pollsAfterRemove = zonesPolls6 - pollsAtRemove;
      const stayedDuringGoodPres = await p6.evaluate(() => document.querySelector('#zonename')?.textContent === 'Study (unavailable)');
      presMode6 = 'fail';
      const pollsAtFail = zonesPolls6;
      await until(() => zonesPolls6 >= pollsAtFail + 2 && failedPres6 >= 2, 8000);
      const pollsAfterFail = zonesPolls6 - pollsAtFail;
      const stayedStudyWithLeave = await until(() => p6.evaluate(() => {
        const el = document.querySelector('#along');
        return document.querySelector('#zonename')?.textContent === 'Study (unavailable)' && el && !el.hidden && document.querySelector('#alongname')?.textContent === 'Alice';
      }), 8000);
      await p6.click('#alongleave');
      const leftAfterFail = await until(() => leaveAlongCalls6 >= 1, 8000);
      check(startedDuringPolls === 1 && pollsDuringHold >= 3 && slowPresCompleted >= 1 && !!gotLeaveDespiteFastPolls && pollsAfterRemove >= 3 && stayedDuringGoodPres && pollsAfterFail >= 2 && failedPres6 >= 2 && !!stayedStudyWithLeave && !!leftAfterFail,
        `FIX10 M3 + Low 2+6 [${ENGINE}]: slow /presence survives fallback polls (req=${startedDuringPolls}, polls=${pollsDuringHold}/${pollsAfterRemove}/${pollsAfterFail}, failedPres=${failedPres6}) and failed /presence preserves Leave chip which works (left=${leaveAlongCalls6})`);
      await c6.close();
    }

    // 11) FIX10/FIX12: per-page memory choice, pm.bar ownership, automatic move guard, group mark clearing, adoptStoredToken
    {
      const k = makeZone('kitchen', 'Kitchen', 'upnp:k', 'playing', makeSong(201, 'Kettle'));
      const s = makeZone('study', 'Study', 'upnp:s', 'playing', makeSong(202, 'Desk'));
      let zones11 = [k, s];
      const trHits11 = [];
      let wsA = null;
      let polHits11 = 0;

      // 11a) Medium 1 + FIX12 Item 1/8/9/10: Two tabs in ONE browser context share storage; picking in B never moves A on wake, snapshot, or closed-WS poll; pm.bar belongs to pm.zone
      const { context: c11, page: tabA } = await fx.create(browser, 390, {
        mobile: true,
        zone: null,
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      await c11.addInitScript(() => {
        if (!sessionStorage.getItem('__f12_c11')) {
          sessionStorage.setItem('__f12_c11', '1');
          if (!localStorage.getItem('pm.zone')) {
            localStorage.setItem('pm.zone', 'kitchen');
            localStorage.setItem('pm.zoneName', 'Kitchen');
          }
        }
        const origSI = window.setInterval;
        window.setInterval = (fn, ms, ...a) => origSI(fn, ms === 2500 ? 120 : ms, ...a);
      });
      await c11.route(/\/v1\/zones/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones') { polHits11++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones11) }); }
        const mTr = /^\/v1\/zones\/([^/]+)\/transport$/.exec(u.pathname);
        if (mTr) {
          trHits11.push(mTr[1]);
          const zObj = zones11.find((z) => z.id === mTr[1]) || k;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zObj) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      });
      await c11.routeWebSocket(/\/v1\/events/, (ws) => {
        if (!wsA) wsA = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f10m1', library_rev: 0, zones: zones11 }));
      });
      await tabA.setViewportSize({ width: 390, height: 844 });
      await fx.go(tabA, '/');
      await until(() => tabA.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen' && document.querySelector('#np .np-title')?.textContent === 'Kettle'), 8000);

      // Open Tab P in the same context with WS refused for the whole case so it enters and stays in HTTP fallback on Kitchen
      const polBeforeTabP = polHits11;
      const tabP = await c11.newPage();
      await tabP.routeWebSocket(/\/v1\/events/, (ws) => ws.close());
      await tabP.setViewportSize({ width: 390, height: 844 });
      await fx.go(tabP, '/');
      await until(() => polHits11 >= polBeforeTabP + 3 && tabP.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected' && document.querySelector('#zonename')?.textContent === 'Kitchen'), 8000);

      // Open Tab B in the SAME browser context, pick Study -> storage becomes Study and pm.bar becomes Study
      const tabB = await c11.newPage();
      await tabB.setViewportSize({ width: 390, height: 844 });
      await fx.go(tabB, '/');
      await until(() => tabB.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen'), 8000);
      await tabB.click('#np');
      await until(() => tabB.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npzone')), 4000);
      await tabB.click('#npzone');
      await until(() => tabB.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="study"]')), 4000);
      await tabB.click('#zonepop [data-zone="study"]');
      await until(() => tabB.evaluate(() => {
        const b = JSON.parse(localStorage.getItem('pm.bar') || 'null');
        return localStorage.getItem('pm.zone') === 'study' && document.querySelector('#zonename')?.textContent === 'Study' && b && b.zone === 'Study';
      }), 4000);

      // On Tab A after Study pick: 1) Wake HTTP read with new song title, wait for song on screen, then check zone + pm.bar
      await tabA.bringToFront();
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(211, 'Wake After Study') } }, s];
      const polBeforeWake1 = polHits11;
      await sleep(120);
      await tabA.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const wake1Ok = await until(() => polHits11 > polBeforeWake1 && tabA.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Wake After Study'), 4000);
      const tabAWake1Zone = await tabA.evaluate(() => document.querySelector('#zonename')?.textContent);
      const barAfterWake1 = await tabA.evaluate(() => JSON.parse(localStorage.getItem('pm.bar') || 'null'));

      // 2) Snapshot with new song title, wait for song on screen, then check zone + pm.bar + pause Kitchen
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(212, 'Snap After Study') } }, s];
      if (wsA) wsA.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'f10m1', library_rev: 0, zones: zones11 }));
      const snap1Ok = await until(() => tabA.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Snap After Study'), 4000);
      const tabASnap1Zone = await tabA.evaluate(() => document.querySelector('#zonename')?.textContent);
      const barAfterSnap1 = await tabA.evaluate(() => JSON.parse(localStorage.getItem('pm.bar') || 'null'));
      await tabA.click('#toggle');
      await until(() => trHits11.length >= 1, 4000);

      // 2b) HTTP fallback poll on Tab P after Study pick
      await tabP.bringToFront();
      await sleep(150);
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(218, 'Poll After Study') } }, s];
      const polBeforePoll1 = polHits11;
      const poll1Ok = await until(() => polHits11 > polBeforePoll1 && tabP.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Poll After Study'), 6000);
      const tabPPoll1Zone = await tabP.evaluate(() => document.querySelector('#zonename')?.textContent);

      // New page Tab C1 in same context starts on Study (B's pick, fixture must not overwrite pm.zone) and waits for a song only /zones can bring
      zones11 = [k, { ...s, now_playing: { ...s.now_playing, item: makeSong(219, 'Desk C1') } }];
      const tabC1 = await c11.newPage();
      await tabC1.setViewportSize({ width: 390, height: 844 });
      await fx.go(tabC1, '/');
      const tabC1Name = await until(() => tabC1.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Desk C1' ? document.querySelector('#zonename')?.textContent : null), 8000);
      await tabC1.close();
      zones11 = [k, s];

      // Tab B now picks This browser
      await tabB.bringToFront();
      await tabB.click('#npzone');
      await until(() => tabB.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="browser"]')), 4000);
      await tabB.click('#zonepop [data-zone="browser"]');
      await until(() => tabB.evaluate(() => localStorage.getItem('pm.zonePicked') === 'browser'), 4000);

      // On Tab A after Browser pick: 3) Wake HTTP read with new song title
      await tabA.bringToFront();
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(213, 'Wake After Browser') } }, s];
      const polBeforeWake2 = polHits11;
      await sleep(120);
      await tabA.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const wake2Ok = await until(() => polHits11 > polBeforeWake2 && tabA.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Wake After Browser'), 4000);
      const tabAWake2Zone = await tabA.evaluate(() => document.querySelector('#zonename')?.textContent);

      // 4) Snapshot with new song title
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(214, 'Snap After Browser') } }, s];
      if (wsA) wsA.send(JSON.stringify({ type: 'snapshot', seq: 2, boot: 'f10m1', library_rev: 0, zones: zones11 }));
      const snap2Ok = await until(() => tabA.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Snap After Browser'), 4000);
      const tabASnap2Zone = await tabA.evaluate(() => document.querySelector('#zonename')?.textContent);
      await tabA.click('#toggle');
      await until(() => trHits11.length >= 2, 4000);

      // 5) HTTP fallback poll on Tab P (socket closed) with new song title
      await tabP.bringToFront();
      await sleep(150);
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(215, 'Poll After Browser') } }, s];
      const polBeforePoll = polHits11;
      const pollOk = await until(() => polHits11 > polBeforePoll && tabP.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Poll After Browser'), 6000);
      const tabPPollZone = await tabP.evaluate(() => document.querySelector('#zonename')?.textContent);
      await tabP.click('#toggle');
      await until(() => trHits11.length >= 3, 4000);
      await tabP.close();

      // A new Tab C2 in the same context starts on Tab B's saved choice (This browser) and waits for /zones cards
      const tabC2 = await c11.newPage();
      await tabC2.setViewportSize({ width: 390, height: 844 });
      await fx.go(tabC2, '/zones');
      const tabC2Name = await until(() => tabC2.evaluate(() => (document.querySelector('[data-zcard="kitchen"]') && document.querySelector('[data-zcard="study"]') ? document.querySelector('#zonename')?.textContent : null)), 8000);
      await tabC2.close();

      // FIX12 Item 1 (barKeptLast reset): Study in Tab B -> Kitchen in Tab D -> Study again in Tab B => pm.bar must say Study / Desk
      await tabB.bringToFront();
      await tabB.click('#npzone');
      await until(() => tabB.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="study"]')), 4000);
      await tabB.click('#zonepop [data-zone="study"]');
      await until(() => tabB.evaluate(() => JSON.parse(localStorage.getItem('pm.bar') || 'null')?.zone === 'Study'), 4000);
      const tabD = await c11.newPage();
      await tabD.setViewportSize({ width: 390, height: 844 });
      await fx.go(tabD, '/');
      await until(() => tabD.evaluate(() => document.querySelector('#zonename')?.textContent === 'Study'), 8000);
      await tabD.click('#np');
      await until(() => tabD.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npzone')), 4000);
      await tabD.click('#npzone');
      await until(() => tabD.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="kitchen"]')), 4000);
      await tabD.click('#zonepop [data-zone="kitchen"]');
      await until(() => tabD.evaluate(() => localStorage.getItem('pm.zone') === 'kitchen' && JSON.parse(localStorage.getItem('pm.bar') || 'null')?.zone === 'Kitchen'), 4000);
      await tabD.close();
      await tabB.bringToFront();
      await tabB.click('#npzone');
      await until(() => tabB.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="study"]')), 4000);
      await tabB.click('#zonepop [data-zone="study"]');
      const barAfterStudyAgain = await until(() => tabB.evaluate(() => {
        const b = JSON.parse(localStorage.getItem('pm.bar') || 'null');
        return localStorage.getItem('pm.zone') === 'study' && b && b.zone === 'Study' ? b : null;
      }), 4000);

      check(!!wake1Ok && !!wake2Ok && tabAWake1Zone === 'Kitchen' && tabAWake2Zone === 'Kitchen',
        `FIX10 M1 wake [${ENGINE}]: second tab picking Study/Browser never moves Tab A on wake (zones="${tabAWake1Zone}"/"${tabAWake2Zone}")`);
      check(!!snap1Ok && !!snap2Ok && tabASnap1Zone === 'Kitchen' && tabASnap2Zone === 'Kitchen',
        `FIX10 M1 snapshot [${ENGINE}]: second tab picking Study/Browser never moves Tab A on snapshot (zones="${tabASnap1Zone}"/"${tabASnap2Zone}")`);
      check(!!poll1Ok && !!pollOk && tabPPoll1Zone === 'Kitchen' && tabPPollZone === 'Kitchen',
        `FIX10 M1 poll [${ENGINE}]: second tab picking Study/Browser never moves Tab P on HTTP poll (zones="${tabPPoll1Zone}"/"${tabPPollZone}")`);
      check(trHits11.length === 3 && trHits11.every((z) => z === 'kitchen') && tabC1Name === 'Study' && tabC2Name === 'This browser' && barAfterWake1?.zone === 'Study' && barAfterSnap1?.zone === 'Study' && barAfterSnap1?.title === 'Desk' && barAfterStudyAgain?.zone === 'Study' && barAfterStudyAgain?.title === 'Desk',
        `FIX12 M1+bar [${ENGINE}]: pauses stay on kitchen (${JSON.stringify(trHits11)}), new tabs open on Study/Browser (${tabC1Name}/${tabC2Name}), and pm.bar stays Study/Desk (${JSON.stringify({ barAfterWake1, barAfterSnap1, barAfterStudyAgain })})`);
      await c11.close();

      // 11b) Medium 2 + FIX12 Item 1/7/8: Dashboard /now-playing?zone=kitchen & ?zone=browser handle snapshot before song starts, preserve pm.zone and pm.bar, and Space reaches audio
      zones11 = [k, s];
      let dashWs = null;
      const dashTr = [];
      let outputsHitsD = 0;
      const { context: cd, page: pd } = await fx.create(browser, 1280, {
        mobile: false,
        zone: 'study',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      await cd.addInitScript(() => {
        localStorage.setItem('pm.zoneName', 'Study');
        localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Study', title: 'Desk', sub: 'Dr. Peacock', transport: 'playing' }));
        const aPlay = HTMLMediaElement.prototype.play;
        window.__dashAudioPlayCount = 0;
        HTMLMediaElement.prototype.play = function () { window.__dashAudioPlayCount++; return aPlay ? aPlay.call(this) : Promise.resolve(); };
      });
      await cd.route(/\/v1\/(zones|outputs)/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/outputs') { outputsHitsD++; return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }); }
        if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones11) });
        const mTr = /^\/v1\/zones\/([^/]+)\/transport$/.exec(u.pathname);
        if (mTr) { dashTr.push(mTr[1]); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones11[0]) }); }
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      });
      await cd.routeWebSocket(/\/v1\/events/, (ws) => {
        dashWs = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f10m2', library_rev: 0, zones: zones11 }));
      });
      await pd.setViewportSize({ width: 1280, height: 800 });
      await fx.go(pd, '/now-playing?zone=kitchen');
      await until(() => pd.evaluate(() => (document.querySelector('#dash .eyebrow')?.textContent || '').includes('Kitchen')), 8000);
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(216, 'Dash Snap Song') } }, s];
      if (dashWs) dashWs.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'f10m2', library_rev: 0, zones: zones11 }));
      const dashSnapKOk = await until(() => pd.evaluate(() => document.querySelector('#dash h1')?.textContent === 'Dash Snap Song'), 4000);
      const dashZoneK = await pd.evaluate(() => document.querySelector('#dash .eyebrow')?.textContent || '');
      await pd.keyboard.press('Space');
      await until(() => dashTr.length >= 1, 4000);
      const dashStoredAfterK = await pd.evaluate(() => ({ zone: localStorage.getItem('pm.zone'), bar: JSON.parse(localStorage.getItem('pm.bar') || 'null') }));

      await fx.go(pd, '/now-playing?zone=browser');
      await until(() => pd.evaluate(() => (document.querySelector('#dash .eyebrow')?.textContent || '').includes('This browser')), 8000);
      const outBeforeDashSnap = outputsHitsD;
      zones11 = [{ ...k, now_playing: { ...k.now_playing, item: makeSong(217, 'Dash Snap Browser') } }, s];
      if (dashWs) dashWs.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'f10m2', library_rev: 0, zones: zones11 }));
      const dashSnapBOk = await until(() => outputsHitsD > outBeforeDashSnap, 4000);
      const dashZoneB = await pd.evaluate(() => document.querySelector('#dash .eyebrow')?.textContent || '');
      await pd.evaluate(() => window.pmPlayer?.play?.([{ id: 1, uri: 'track:1', track_id: 1, title: 'Local Dash', duration_ms: 800 }]));
      const playBeforeSpace = await until(() => pd.evaluate(() => (window.__dashAudioPlayCount >= 1 ? window.__dashAudioPlayCount : 0)), 4000);
      const trLenBeforeB = dashTr.length;
      await pd.keyboard.press('Space');
      const playedAfterSpace = await until(() => pd.evaluate((n) => (window.__dashAudioPlayCount > n ? window.__dashAudioPlayCount : 0), playBeforeSpace), 4000);
      await sleep(120);
      const dashBState = await pd.evaluate(() => ({ zone: localStorage.getItem('pm.zone'), picked: localStorage.getItem('pm.zonePicked'), bar: JSON.parse(localStorage.getItem('pm.bar') || 'null') }));
      check(!!dashSnapKOk && dashZoneK.includes('Kitchen') && dashTr[0] === 'kitchen' && dashStoredAfterK.zone === 'study' && dashStoredAfterK.bar?.zone === 'Study' && dashStoredAfterK.bar?.title === 'Desk'
        && !!dashSnapBOk && dashZoneB.includes('This browser') && !!playBeforeSpace && !!playedAfterSpace && playedAfterSpace > playBeforeSpace && dashTr.length === trLenBeforeB && dashBState.zone === 'study' && !dashBState.picked && dashBState.bar?.zone === 'Study' && dashBState.bar?.title === 'Desk',
        `FIX10 M2 [${ENGINE}]: dashboard ?zone=kitchen and ?zone=browser handle snapshot before play, keep pm.zone/pm.bar, and Space plays audio (${JSON.stringify({ dashSnapKOk, dashZoneK, dashTr, dashSnapBOk, dashZoneB, playBeforeSpace, playedAfterSpace, dashBState })})`);
      await cd.close();

      // 11c) Medium 4: pm.bar = This browser + missing pm.zone (no pm.zoneName) -> "Zone (unavailable)" and "That group ended" (and pm.zoneName="This browser" filtered at 07:369)
      const { context: cm4p, page: pm4p } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'missing-plain',
        fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
      });
      await cm4p.addInitScript(() => {
        localStorage.removeItem('pm.zoneName');
        localStorage.removeItem('pm.zoneGroup');
        localStorage.removeItem('pm.zoneGone');
        localStorage.setItem('pm.bar', JSON.stringify({ zone: 'This browser' }));
      });
      await cm4p.route(/\/v1\/zones/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([s]) }));
      await cm4p.routeWebSocket(/\/v1\/events/, (ws) => { ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'm4p', library_rev: 0, zones: [s] })); });
      await pm4p.setViewportSize({ width: 390, height: 844 });
      await fx.go(pm4p, '/');
      const plainUnavailText = await until(() => pm4p.evaluate(() => {
        const t = document.querySelector('#zonename')?.textContent || '';
        return t.includes('unavailable') ? t : null;
      }), 8000);
      await cm4p.close();

      const { context: cm4g, page: pm4g } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'group:missing',
        fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
      });
      await cm4g.addInitScript(() => {
        if (!sessionStorage.getItem('__f10_m4g')) {
          sessionStorage.setItem('__f10_m4g', '1');
          localStorage.setItem('pm.zoneName', 'This browser');
          localStorage.setItem('pm.zoneGroup', 'group:missing');
          localStorage.removeItem('pm.zoneGone');
          localStorage.setItem('pm.bar', JSON.stringify({ zone: 'This browser' }));
        }
      });
      await cm4g.route(/\/v1\/zones/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([s]) }));
      await cm4g.routeWebSocket(/\/v1\/events/, (ws) => { ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'm4g', library_rev: 0, zones: [s] })); });
      await pm4g.setViewportSize({ width: 390, height: 844 });
      await fx.go(pm4g, '/');
      const grpGoneTitle = await until(() => pm4g.evaluate(() => {
        const g = localStorage.getItem('pm.zoneGone');
        const npT = document.querySelector('#np .np-title')?.textContent || '';
        return g && npT.includes('ended') ? { g, npT } : null;
      }), 8000);
      check(plainUnavailText === 'Zone (unavailable)' && grpGoneTitle?.g === 'That group' && grpGoneTitle?.npT === 'That group ended',
        `FIX10 M4 [${ENGINE}]: pm.bar/pm.zoneName="This browser" never leaks into missing zone (${plainUnavailText}) or ended group (${JSON.stringify(grpGoneTitle)})`);
      await cm4g.close();

      // 11d) Low 1: group stored by main (id="downstairs", no pm.zoneGroup) learns it is a group on connect and writes pm.zoneGroup if pm.zone matches
      const downGrp = makeZone('downstairs', 'Downstairs', 'group:upnp:k+upnp:s', 'stopped', null);
      let downZones = [downGrp, s];
      const { context: cl1, page: pl1 } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'downstairs',
        fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
      });
      await cl1.addInitScript(() => {
        if (!sessionStorage.getItem('__f10_l1')) {
          sessionStorage.setItem('__f10_l1', '1');
          localStorage.removeItem('pm.zoneGroup');
          localStorage.removeItem('pm.zoneName');
        }
      });
      await cl1.route(/\/v1\/zones/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(downZones) }));
      await cl1.routeWebSocket(/\/v1\/events/, (ws) => { ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f10l1', library_rev: 0, zones: downZones })); });
      await pl1.setViewportSize({ width: 390, height: 844 });
      await fx.go(pl1, '/');
      const learnedGroup = await until(() => pl1.evaluate(() => localStorage.getItem('pm.zoneGroup') === 'downstairs'), 8000);
      downZones = [s];
      await pl1.reload({ waitUntil: 'domcontentloaded' });
      const endedAfterMainGroup = await until(() => pl1.evaluate(() => localStorage.getItem('pm.zoneGone')), 8000);
      check(!!learnedGroup && endedAfterMainGroup === 'Downstairs',
        `FIX10 Low 1 [${ENGINE}]: group without pm.zoneGroup from main is remembered (${!!learnedGroup}) and ends cleanly ("${endedAfterMainGroup}")`);
      await cl1.close();

      // 11e) FIX12 Item 2+10: group ends in Tab A after Tab B picked Study -> Tab A moves in memory without overwriting pm.zone, next start is Study
      const grpAB = makeZone('group:a+b', 'Living + Study', 'group:upnp:a+upnp:b', 'stopped', null);
      const ownZ12 = makeZone('own', 'Own Room', 'upnp:own', 'stopped', null);
      let zones12e = [grpAB, s, ownZ12];
      let ws12e = null;
      const { context: c12e, page: p12eA } = await fx.create(browser, 390, {
        mobile: true,
        zone: null,
        fixtures: {
          '/me': { body: { role: 'listener', key: null, zones: ['group:a+b', 'study', 'own'] } },
          '/presence': { body: [] },
        },
      });
      await c12e.addInitScript(() => {
        if (!sessionStorage.getItem('__f12_e')) {
          sessionStorage.setItem('__f12_e', '1');
          if (!localStorage.getItem('pm.zone')) {
            localStorage.setItem('pm.zone', 'group:a+b');
            localStorage.setItem('pm.zoneGroup', 'group:a+b');
            localStorage.setItem('pm.zoneName', 'Living + Study');
            localStorage.setItem('pm.alongHome', 'own');
          }
        }
      });
      await c12e.route(/\/v1\/zones/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones12e) }));
      await c12e.routeWebSocket(/\/v1\/events/, (ws) => {
        if (!ws12e) ws12e = ws;
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f12e', library_rev: 0, zones: zones12e }));
      });
      await p12eA.setViewportSize({ width: 390, height: 844 });
      await fx.go(p12eA, '/');
      await until(() => p12eA.evaluate(() => document.querySelector('#zonename')?.textContent === 'Living + Study'), 8000);
      const p12eB = await c12e.newPage();
      await p12eB.setViewportSize({ width: 390, height: 844 });
      await fx.go(p12eB, '/');
      await until(() => p12eB.evaluate(() => document.querySelector('#zonename')?.textContent === 'Living + Study'), 8000);
      await p12eB.click('#np');
      await until(() => p12eB.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npzone')), 4000);
      await p12eB.click('#npzone');
      await until(() => p12eB.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="study"]')), 4000);
      await p12eB.click('#zonepop [data-zone="study"]');
      await until(() => p12eB.evaluate(() => localStorage.getItem('pm.zone') === 'study'), 4000);
      await p12eB.close();
      zones12e = [{ ...s, now_playing: { ...s.now_playing, item: makeSong(220, 'Desk 11e') } }, ownZ12];
      if (ws12e) ws12e.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'group:a+b' }));
      const tabAMovedOwn = await until(() => p12eA.evaluate(() => document.querySelector('#zonename')?.textContent === 'Own Room'), 4000);
      const storedAfterGroupEnd = await p12eA.evaluate(() => ({ zone: localStorage.getItem('pm.zone'), gone: localStorage.getItem('pm.zoneGone') }));
      const p12eC = await c12e.newPage();
      await p12eC.setViewportSize({ width: 390, height: 844 });
      await fx.go(p12eC, '/');
      const tabC12eName = await until(() => p12eC.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Desk 11e' ? document.querySelector('#zonename')?.textContent : null), 8000);
      check(!!tabAMovedOwn && storedAfterGroupEnd.zone === 'study' && !storedAfterGroupEnd.gone && tabC12eName === 'Study',
        `FIX12 Item 2 [${ENGINE}]: group ending in Tab A after Tab B picked Study keeps pm.zone="study" and next start opens Study (${JSON.stringify({ tabAMovedOwn, storedAfterGroupEnd, tabC12eName })})`);
      await c12e.close();

      // 11f) FIX12 Item 2 (adoptStoredToken): taking over login without reload loads pm.zone/pm.zoneName from storage
      const { context: cAdopt, page: pAdopt } = await fx.create(browser, 390, {
        mobile: true,
        token: '',
        zone: null,
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/presence': { body: [] },
        },
      });
      let adoptZones = [k, s];
      await cAdopt.route(/\/v1\/auth\/pubky\/start$/, (r) => r.fulfill({ status: 412, contentType: 'application/json', body: '{}' }));
      await cAdopt.route(/\/v1\/(info|zones)$/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/info') {
          if (!r.request().headers().authorization) return r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"missing or wrong bearer token"}' });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(adoptZones) });
      });
      await cAdopt.routeWebSocket(/\/v1\/events/, (ws) => { ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'adopt', library_rev: 0, zones: adoptZones })); });
      await pAdopt.setViewportSize({ width: 390, height: 844 });
      await fx.go(pAdopt, '/');
      await until(() => pAdopt.evaluate(() => document.body.classList.contains('signedout')), 4000);
      await pAdopt.evaluate(() => {
        localStorage.setItem('pm.zone', 'study');
        localStorage.setItem('pm.zoneName', 'Study');
        localStorage.setItem('pm.token', 'fixture-owner');
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const adoptZoneName = await until(() => pAdopt.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Desk' ? document.querySelector('#zonename')?.textContent : null), 8000);
      check(adoptZoneName === 'Study',
        `FIX12 adoptStoredToken [${ENGINE}]: login takeover reads pm.zone from storage and opens on Study ("${adoptZoneName}")`);
      await cAdopt.close();

      // 11g) FIX12 Item 3+10: plain zone with id of an old group clears pm.zoneGroup/removedGroups and says "(unavailable)", not "ended"
      const downPlain = makeZone('downstairs', 'Downstairs', 'upnp:downstairs', 'stopped', null);
      let plainZones = [downPlain, s];
      let wsPlain = null;
      let presReqPlain = 0;
      let presDonePlain = 0;
      const { context: cPlain, page: pPlain } = await fx.create(browser, 390, {
        mobile: true,
        zone: null,
        fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } } },
      });
      await cPlain.addInitScript(() => {
        if (!sessionStorage.getItem('__f12_plain')) {
          sessionStorage.setItem('__f12_plain', '1');
          localStorage.setItem('pm.zone', 'downstairs');
          localStorage.setItem('pm.zoneGroup', 'downstairs');
          localStorage.setItem('pm.zoneName', 'Downstairs');
          localStorage.removeItem('pm.zoneGone');
        }
        window.__plainPresHandled = 0;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const res = await origFetch(...args);
          const url = String(args[0] && args[0].url ? args[0].url : args[0]);
          if (url.includes('/v1/presence') && !url.includes('/me/presence')) {
            res.clone().text().finally(() => {
              setTimeout(() => { window.__plainPresHandled++; }, 0);
            });
          }
          return res;
        };
      });
      await cPlain.route(/\/v1\/(zones|presence)$/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/presence') {
          presReqPlain++;
          const res = r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
          presDonePlain++;
          return res;
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(plainZones) });
      });
      await cPlain.routeWebSocket(/\/v1\/events/, (ws) => {
        wsPlain = ws;
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f12plain', library_rev: 0, zones: plainZones }));
      });
      await pPlain.setViewportSize({ width: 390, height: 844 });
      await fx.go(pPlain, '/');
      const clearedGrpMark = await until(() => pPlain.evaluate(() => document.querySelector('#zonename')?.textContent === 'Downstairs' && localStorage.getItem('pm.zoneGroup') === null), 8000);
      const presSnapOk = await until(() => presDonePlain >= 1 && presDonePlain === presReqPlain && pPlain.evaluate((n) => window.__plainPresHandled >= n, presDonePlain), 4000);
      const presBeforeRemove = presDonePlain;
      const handledBeforeRemove = await pPlain.evaluate(() => window.__plainPresHandled);
      plainZones = [s];
      if (wsPlain) wsPlain.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'downstairs' }));
      const presRemoveOk = await until(() => presDonePlain > presBeforeRemove && pPlain.evaluate((n) => window.__plainPresHandled > n, handledBeforeRemove), 4000);
      const plainStateAfterRemove = await pPlain.evaluate(() => ({
        name: document.querySelector('#zonename')?.textContent || '',
        gone: localStorage.getItem('pm.zoneGone'),
        zone: localStorage.getItem('pm.zone'),
      }));
      check(!!clearedGrpMark && !!presSnapOk && !!presRemoveOk && plainStateAfterRemove.name === 'Downstairs (unavailable)' && !plainStateAfterRemove.gone && plainStateAfterRemove.zone === 'downstairs',
        `FIX12 Item 3 [${ENGINE}]: plain zone with old group id clears group mark (${!!clearedGrpMark}, snap=${!!presSnapOk}, rm=${!!presRemoveOk}) and says "${plainStateAfterRemove.name}" without ended (${JSON.stringify({ gone: plainStateAfterRemove.gone, zone: plainStateAfterRemove.zone })})`);
      await cPlain.close();

      // 11h) FIX13 Item 1 + FIX14 Item 8 (L1, L8): pick This browser before first /zones answer updates pm.bar and sets zonePicked
      let preZTrKitchen = 0;
      let preZZonesAnswered = false;
      let holdPreZZones = false;
      let releasePreZZones = null;
      const { context: cPreZ, page: pPreZ } = await fx.create(browser, 390, {
        mobile: true,
        zone: null,
        fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
      });
      await cPreZ.addInitScript(() => {
        window.__preZAudioPlay = 0;
        HTMLAudioElement.prototype.play = function () {
          window.__preZAudioPlay++;
          return Promise.resolve();
        };
        if (!sessionStorage.getItem('__f13_prez')) {
          sessionStorage.setItem('__f13_prez', '1');
          localStorage.setItem('pm.zone', 'kitchen');
          localStorage.setItem('pm.zoneName', 'Kitchen');
          localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Kitchen', title: 'Kettle', sub: 'Artist', transport: 'playing' }));
          localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 1, uri: 'track:1', track_id: 1, title: 'Saved Phone Song', duration_ms: 800 }]));
        }
      });
      await cPreZ.route(/\/v1\/zones/, (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/zones/kitchen/transport') {
          preZTrKitchen++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(k) });
        }
        if (u.pathname === '/v1/zones') {
          if (holdPreZZones) {
            return new Promise((res) => { releasePreZZones = res; }).then(() => {
              preZZonesAnswered = true;
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([k]) });
            });
          }
          return new Promise(() => {});
        }
        return r.fallback();
      });
      await cPreZ.routeWebSocket(/\/v1\/events/, (ws) => { ws.close(); });
      await pPreZ.setViewportSize({ width: 390, height: 844 });
      await fx.go(pPreZ, '/');
      await until(() => pPreZ.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen' && document.querySelector('#toggle')?.getAttribute('aria-label') === 'Pause'), 8000);
      await pPreZ.click('#np');
      await until(() => pPreZ.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npzone')), 4000);
      await pPreZ.click('#npzone');
      await until(() => pPreZ.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="browser"]')), 4000);
      await pPreZ.click('#zonepop [data-zone="browser"]');
      await until(() => pPreZ.evaluate(() => localStorage.getItem('pm.zone') === 'browser' && document.querySelector('#zonename')?.textContent === 'This browser'), 4000);
      holdPreZZones = true;
      await fx.go(pPreZ, '/');
      await until(() => pPreZ.evaluate(() => !!window.pmPlayer && !document.querySelector('.player')?.dataset.stale), 8000);
      const preZReload = await pPreZ.evaluate(() => ({
        zoneName: document.querySelector('#zonename')?.textContent || '',
        npTitle: document.querySelector('#np .np-title')?.textContent || '',
        stale: !!document.querySelector('.player')?.dataset.stale,
        toggle: document.querySelector('#toggle')?.getAttribute('aria-label') || '',
        bar: JSON.parse(localStorage.getItem('pm.bar') || 'null'),
      }));
      await pPreZ.click('#toggle');
      const preZAudioPlay = await until(() => pPreZ.evaluate(() => (window.__preZAudioPlay >= 1 ? window.__preZAudioPlay : null)), 2000);
      if (releasePreZZones) releasePreZZones();
      await until(() => preZZonesAnswered, 2000);
      await pPreZ.click('.bottomnav [data-bnav="zones"]');
      const preZKitchenDrawn = await until(() => pPreZ.evaluate(() => !!document.querySelector('#main [data-zcard="kitchen"]')), 4000);
      const preZZoneAfter = await pPreZ.evaluate(() => document.querySelector('#zonename')?.textContent || '');
      check(preZZonesAnswered && !!preZKitchenDrawn && preZZoneAfter === 'This browser' && preZReload.zoneName === 'This browser' && !preZReload.zoneName.includes('Kitchen') && preZReload.npTitle !== 'Kettle' && !preZReload.stale && preZReload.toggle === 'Play' && preZAudioPlay === 1 && preZTrKitchen === 0,
        `safari-remote: pick before zones [${ENGINE}]: reload with /zones held shows "${preZReload.zoneName}" + ${preZReload.toggle}, answered=${preZZonesAnswered}, kitchenDrawn=${!!preZKitchenDrawn}, after="${preZZoneAfter}", audioPlay=${preZAudioPlay}, kitchenTr=${preZTrKitchen} (bar=${JSON.stringify(preZReload.bar)})`);
      await cPreZ.close();

      // Second half (L8: checked separately after first context closes): state.zonePicked when storage refuses writes before /zones
      const { context: cZp, page: pZp } = await fx.create(browser, 390, {
        mobile: true,
        zone: null,
        fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
      });
      await cZp.addInitScript(() => {
        localStorage.setItem('pm.zone', 'kitchen');
        localStorage.setItem('pm.zoneName', 'Kitchen');
        localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Kitchen', title: 'Kettle', sub: 'Artist', transport: 'playing' }));
      });
      await cZp.route(/\/v1\/zones$/, () => new Promise(() => {}));
      await cZp.routeWebSocket(/\/v1\/events/, (ws) => { ws.close(); });
      await pZp.setViewportSize({ width: 390, height: 844 });
      await fx.go(pZp, '/');
      await until(() => pZp.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen'), 8000);
      await pZp.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('quota'); }; });
      await pZp.click('#np');
      await until(() => pZp.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npzone')), 4000);
      await pZp.click('#npzone');
      await until(() => pZp.evaluate(() => !!document.querySelector('#zonepop:not([hidden]) [data-zone="browser"]')), 4000);
      await pZp.click('#zonepop [data-zone="browser"]');
      await sleep(80);
      const zpUi = await pZp.evaluate(() => ({
        zoneName: document.querySelector('#zonename')?.textContent || '',
        stale: !!document.querySelector('.player')?.dataset.stale,
      }));
      await cZp.close();
      check(zpUi.zoneName === 'This browser' && !zpUi.stale,
        `safari-remote: pick before zones storage throw [${ENGINE}]: shows "${zpUi.zoneName}", stale=${zpUi.stale}`);

      // 11i) FIX13 Item 2 + FIX14 Item 8 (L3): Listen along saves pm.zone even when pm.zone differs from the current page zone
      const ownZ13 = makeZone('own', 'Own Room', 'upnp:own', 'stopped', null);
      const aliceRoom = makeZone('alice-z', 'Alice Room', 'upnp:alice', 'playing', makeSong(221, 'Alice Song'));
      let groupSong = makeSong(230, 'Group Song');
      const groupAliceBase = makeZone('group:alice', 'Alice + Kitchen', 'group:upnp:k+upnp:alice', 'playing', groupSong);
      const currentGroupAlice = () => ({ ...groupAliceBase, now_playing: { ...groupAliceBase.now_playing, item: groupSong }, queue: [groupSong] });
      let joinedAlice = false;
      const { context: cAlongSave, page: pAlong1 } = await fx.create(browser, 1280, {
        mobile: false,
        zone: null,
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/me/presence': { body: { visible: 'everyone' } },
        },
      });
      await cAlongSave.addInitScript(() => {
        if (!sessionStorage.getItem('__f13_along')) {
          sessionStorage.setItem('__f13_along', '1');
          if (!localStorage.getItem('pm.zone')) {
            localStorage.setItem('pm.zone', 'study');
            localStorage.setItem('pm.zoneName', 'Study');
          }
        }
      });
      await cAlongSave.route(/\/v1\/(zones|presence(\/along)?)$/, async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/presence/along' && r.request().method() === 'POST') {
          joinedAlice = true;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentGroupAlice()) });
        }
        if (u.pathname === '/v1/presence') {
          const list = joinedAlice
            ? [{ key: 'alice', person: 'Alice', name: 'Alice', zone: { id: 'group:alice', name: 'Alice + Kitchen' }, your_zone: 'kitchen', mine: true, title: 'Alice Song', artist: 'Alice Artist' }]
            : [{ key: 'alice', person: 'Alice', name: 'Alice', zone: { id: 'alice-z', name: 'Alice Room' }, can_join: true, title: 'Alice Song', artist: 'Alice Artist' }];
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
        }
        if (u.pathname === '/v1/zones') {
          const zs = joinedAlice ? [k, s, ownZ13, aliceRoom, currentGroupAlice()] : [k, s, ownZ13, aliceRoom];
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zs) });
        }
        return r.fallback();
      });
      await cAlongSave.routeWebSocket(/\/v1\/events/, (ws) => {
        const zs = joinedAlice ? [k, s, ownZ13, aliceRoom, currentGroupAlice()] : [k, s, ownZ13, aliceRoom];
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f13along', library_rev: 0, zones: zs }));
      });
      await pAlong1.setViewportSize({ width: 1280, height: 800 });
      await fx.go(pAlong1, '/now-playing?zone=kitchen');
      await until(() => pAlong1.evaluate(() => (document.querySelector('#dash .eyebrow')?.textContent || '').includes('Kitchen') && document.querySelector('#zonename')?.textContent === 'Kitchen'), 8000);
      await pAlong1.click('#dashhome');
      await until(() => pAlong1.evaluate(() => !!document.querySelector('#h-listening [data-alongjoin]')), 8000);
      await pAlong1.click('#h-listening [data-alongjoin]');
      await until(() => pAlong1.evaluate(() => document.querySelector('#zonename')?.textContent === 'Alice + Kitchen' && !document.querySelector('#along')?.hidden), 8000);
      groupSong = makeSong(231, 'Group Song Two');
      const pAlong2 = await cAlongSave.newPage();
      await pAlong2.setViewportSize({ width: 1280, height: 800 });
      await fx.go(pAlong2, '/');
      const along2State = await until(() => pAlong2.evaluate(() => {
        const t = document.querySelector('#np .np-title')?.textContent;
        if (t !== 'Group Song Two' && t !== 'Desk') return null;
        return {
          title: t,
          zoneName: document.querySelector('#zonename')?.textContent || '',
          storedZone: localStorage.getItem('pm.zone'),
        };
      }), 8000);
      check(!!along2State && along2State.title === 'Group Song Two' && along2State.zoneName === 'Alice + Kitchen' && along2State.storedZone === 'group:alice',
        `safari-remote: listen along saves [${ENGINE}]: Listen along from dashboard saves group:alice and new page opens on ${JSON.stringify(along2State)}`);
      await cAlongSave.close();

      // 11j) FIX14 Item 1+6: tap during redraw (queue answer under #npzone, WS song change under Pause, synchronous sheet open, slide off)
      {
        const tapSong1 = makeSong(501, 'Tap Song One');
        const qBefore = [tapSong1, makeSong(502, 'Queue Before')];
        const qAfter = [tapSong1, makeSong(503, 'Queue After')];
        let tapZone = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', tapSong1, { percent: 25, muted: false }, qBefore);
        let holdNextQueue = false;
        let queueReqArrived = false;
        let releaseHeldQueue = null;
        let wsTap = null;
        const { context: cTap, page: pTap } = await fx.create(browser, 1280, {
          mobile: false,
          zone: 'kitchen',
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cTap.addInitScript(() => {
          window.__qTapHandled = 0;
          const origFetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const res = await origFetch(...args);
            const url = String(args[0] && args[0].url ? args[0].url : args[0]);
            if (url.includes('/v1/zones/kitchen/queue')) {
              res.clone().text().finally(() => {
                setTimeout(() => { window.__qTapHandled++; }, 0);
              });
            }
            return res;
          };
        });
        await cTap.route(/\/v1\/zones(\/kitchen\/queue)?$/, (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/v1/zones/kitchen/queue') {
            if (holdNextQueue) {
              queueReqArrived = true;
              holdNextQueue = false;
              return new Promise((res) => { releaseHeldQueue = res; }).then(() => r.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify(qAfter),
              }));
            }
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(qBefore) });
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([tapZone, s]) });
        });
        await cTap.routeWebSocket(/\/v1\/events/, (ws) => {
          wsTap = ws;
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f14tap1', library_rev: 0, zones: [tapZone, s] }));
        });
        await pTap.setViewportSize({ width: 1280, height: 800 });
        await fx.go(pTap, '/');
        await until(() => pTap.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Tap Song One' && window.__qTapHandled >= 1), 8000);
        await pTap.click('#np');
        await until(() => pTap.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npzone') && /Queue Before/.test(document.querySelector('#nowplaying .np-queue')?.textContent || '')), 4000);
        const qCountBeforeHold = await pTap.evaluate(() => window.__qTapHandled);
        holdNextQueue = true;
        tapZone = { ...tapZone, queue_version: 2, queue: qAfter };
        if (wsTap) wsTap.send(JSON.stringify({ type: 'zone', seq: 1, state: tapZone }));
        await until(() => queueReqArrived, 4000);
        await pTap.evaluate(() => {
          window.__npzoneEl = document.querySelector('#npzone');
          window.__zonePopOpens = 0;
          const zp = document.querySelector('#zonepop');
          if (zp && !window.__zpObs) {
            let wasHidden = zp.hidden;
            window.__zpObs = new MutationObserver(() => {
              if (wasHidden && !zp.hidden) window.__zonePopOpens++;
              wasHidden = zp.hidden;
            });
            window.__zpObs.observe(zp, { attributes: true, attributeFilter: ['hidden'] });
          }
        });
        const npZoneBox = await pTap.locator('#npzone').boundingBox();
        await pTap.mouse.move(npZoneBox.x + npZoneBox.width / 2, npZoneBox.y + npZoneBox.height / 2);
        await pTap.mouse.down();
        if (releaseHeldQueue) releaseHeldQueue();
        const qHandledWhileDown = await until(() => pTap.evaluate((n) => window.__qTapHandled > n, qCountBeforeHold), 2500);
        const whileDownState = await pTap.evaluate(() => ({
          connected: !!(window.__npzoneEl && window.__npzoneEl.isConnected),
          queueText: document.querySelector('#nowplaying .np-queue')?.textContent || '',
        }));
        await pTap.mouse.up();
        const popOpened = await until(() => pTap.evaluate(() => !document.querySelector('#zonepop')?.hidden), 4000);
        await pTap.keyboard.press('Escape');
        const popClosed = await until(() => pTap.evaluate(() => !!document.querySelector('#zonepop')?.hidden), 4000);
        const afterZoneClose = await until(() => pTap.evaluate(() => {
          const qt = document.querySelector('#nowplaying .np-queue')?.textContent || '';
          return /Queue After/.test(qt) ? { qt, replaced: !(window.__npzoneEl && window.__npzoneEl.isConnected), opens: window.__zonePopOpens } : null;
        }), 4000);
        check(!!qHandledWhileDown && whileDownState.connected && /Queue Before/.test(whileDownState.queueText) && !!popOpened && !!popClosed && !!afterZoneClose && afterZoneClose.replaced && afterZoneClose.opens === 1,
          `safari-remote: tap during redraw #npzone [${ENGINE}]: held=${JSON.stringify(whileDownState)}, pop=${!!popOpened}/${afterZoneClose?.opens}, after=${JSON.stringify(afterZoneClose)}`);
        await cTap.close();

        // Phone (390x844): Pause during WS song change, press ends before handler on sheet tap, and slide-off / 400 ms end
        let phZone = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', makeSong(601, 'Alpha Song'));
        let wsPhone = null;
        const phoneTrPosts = [];
        const { context: cPhTap, page: pPhTap } = await fx.create(browser, 390, {
          mobile: true,
          zone: 'kitchen',
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cPhTap.route(/\/v1\/zones(\/.*)?$/, async (r) => {
          const u = new URL(r.request().url());
          const m = /^\/v1\/zones\/([^/]+)\/transport$/.exec(u.pathname);
          if (m && r.request().method() === 'POST') {
            const body = JSON.parse(r.request().postData() || '{}');
            phoneTrPosts.push({ zone: decodeURIComponent(m[1]), action: body.action });
            phZone = { ...phZone, transport: body.action === 'pause' ? 'paused' : 'playing' };
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(phZone) });
          }
          if (u.pathname === '/v1/zones/kitchen/queue') {
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(phZone.queue) });
          }
          if (u.pathname === '/v1/zones') {
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([phZone, s]) });
          }
          return r.fallback();
        });
        await cPhTap.routeWebSocket(/\/v1\/events/, (ws) => {
          wsPhone = ws;
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f14ph', library_rev: 0, zones: [phZone, s] }));
        });
        await pPhTap.setViewportSize({ width: 390, height: 844 });
        await fx.go(pPhTap, '/');
        await until(() => pPhTap.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Alpha Song'), 8000);
        await pPhTap.click('#np');
        await until(() => pPhTap.evaluate(() => document.querySelector('#nowplaying:not([hidden]) .np-titles h1')?.textContent === 'Alpha Song'), 4000);

        // 1) Pause held during WS song change -> exactly 1 pause request to kitchen + Beta Song shown after
        const toggleBox = await pPhTap.locator('#nowplaying .np-transport [data-npt="toggle"]').boundingBox();
        await pPhTap.mouse.move(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2);
        await pPhTap.mouse.down();
        phZone = { ...phZone, now_playing: { ...phZone.now_playing, item: makeSong(602, 'Beta Song') }, queue: [makeSong(602, 'Beta Song')] };
        if (wsPhone) wsPhone.send(JSON.stringify({ type: 'zone', seq: 1, state: phZone }));
        const barSawBeta = await until(() => pPhTap.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Beta Song'), 2500);
        const titleStillAlpha = await pPhTap.evaluate(() => document.querySelector('#nowplaying .np-titles h1')?.textContent);
        await pPhTap.mouse.up();
        const pauseActedAndRedrew = await until(() => phoneTrPosts.length >= 1 && pPhTap.evaluate(() => document.querySelector('#nowplaying .np-titles h1')?.textContent === 'Beta Song'), 4000);
        check(!!barSawBeta && titleStillAlpha === 'Alpha Song' && !!pauseActedAndRedrew && phoneTrPosts.length === 1 && phoneTrPosts[0].zone === 'kitchen' && phoneTrPosts[0].action === 'pause',
          `safari-remote: tap during redraw Pause [${ENGINE}]: held="${titleStillAlpha}", posts=${JSON.stringify(phoneTrPosts)}, betaShown=${!!pauseActedAndRedrew}`);

        // Restore playing state for subsequent checks
        phZone = { ...phZone, transport: 'playing' };
        if (wsPhone) wsPhone.send(JSON.stringify({ type: 'zone', seq: 2, state: phZone }));
        await until(() => pPhTap.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label') === 'Pause'), 4000);

        // 2) Press ends in capture before control's own handler (synchronous sheet open + focus in click turn)
        await pPhTap.evaluate(() => {
          window.__syncClickState = null;
          const ov = document.querySelector('#nowplaying');
          const once = () => {
            ov.removeEventListener('click', once, false);
            const sh = document.querySelector('#npbsheet');
            window.__syncClickState = {
              sheetHidden: sh ? sh.hidden : null,
              activeSheet: document.activeElement?.closest?.('.np-sheet-tabs [data-npsheet]')?.getAttribute('data-npsheet') || null,
            };
          };
          ov.addEventListener('click', once, false);
        });
        const lyrBox = await pPhTap.locator('#nowplaying .np-dock [data-npsheet="lyrics"]').boundingBox();
        await pPhTap.mouse.move(lyrBox.x + lyrBox.width / 2, lyrBox.y + lyrBox.height / 2);
        await pPhTap.mouse.down();
        await pPhTap.mouse.up();
        const syncClickState = await until(() => pPhTap.evaluate(() => window.__syncClickState), 4000);
        check(!!syncClickState && syncClickState.sheetHidden === false && syncClickState.activeSheet === 'lyrics',
          `safari-remote: tap during redraw press ends before handler [${ENGINE}]: ${JSON.stringify(syncClickState)}`);
        await pPhTap.click('#npgrab');
        await until(() => pPhTap.evaluate(() => !!document.querySelector('#npbsheet')?.hidden), 4000);

        // 3) Slide off: nothing sent, owed redraw arrives; also 400 ms no-click pointerup flush before 3 s maxTimer
        const postsBeforeSlide = phoneTrPosts.length;
        const tBox2 = await pPhTap.locator('#nowplaying .np-transport [data-npt="toggle"]').boundingBox();
        await pPhTap.mouse.move(tBox2.x + tBox2.width / 2, tBox2.y + tBox2.height / 2);
        await pPhTap.mouse.down();
        phZone = { ...phZone, now_playing: { ...phZone.now_playing, item: makeSong(603, 'Gamma Song') }, queue: [makeSong(603, 'Gamma Song')] };
        if (wsPhone) wsPhone.send(JSON.stringify({ type: 'zone', seq: 3, state: phZone }));
        await until(() => pPhTap.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Gamma Song'), 2500);
        const heldGamma = await pPhTap.evaluate(() => document.querySelector('#nowplaying .np-titles h1')?.textContent);
        await pPhTap.mouse.move(5, 5);
        await pPhTap.mouse.up();
        const gammaRedrawn = await until(() => pPhTap.evaluate(() => document.querySelector('#nowplaying .np-titles h1')?.textContent === 'Gamma Song'), 1500);
        // No-click pointerup flush (e.g. touch scroll/drag suppresses click): must draw within 1000 ms (400 ms timer, well before 3000 ms maxTimer)
        await pPhTap.evaluate(() => {
          const b = document.querySelector('#nowplaying .np-transport [data-npt="toggle"]');
          b.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true, pointerId: 77, button: 0, bubbles: true }));
        });
        phZone = { ...phZone, now_playing: { ...phZone.now_playing, item: makeSong(604, 'Delta Song') }, queue: [makeSong(604, 'Delta Song')] };
        if (wsPhone) wsPhone.send(JSON.stringify({ type: 'zone', seq: 4, state: phZone }));
        await until(() => pPhTap.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Delta Song'), 2500);
        const heldDelta = await pPhTap.evaluate(() => document.querySelector('#nowplaying .np-titles h1')?.textContent);
        await pPhTap.evaluate(() => {
          document.body.dispatchEvent(new PointerEvent('pointerup', { isPrimary: true, pointerId: 77, button: 0, bubbles: true }));
        });
        const deltaRedrawn = await until(() => pPhTap.evaluate(() => document.querySelector('#nowplaying .np-titles h1')?.textContent === 'Delta Song'), 2000);
        check(heldGamma === 'Beta Song' && !!gammaRedrawn && heldDelta === 'Gamma Song' && !!deltaRedrawn && phoneTrPosts.length === postsBeforeSlide,
          `safari-remote: tap during redraw slide off [${ENGINE}]: heldGamma="${heldGamma}", gammaRedrawn=${!!gammaRedrawn}, heldDelta="${heldDelta}", deltaRedrawn=${!!deltaRedrawn}, posts=${phoneTrPosts.length - postsBeforeSlide}`);
        await cPhTap.close();
      }

      // 11k) FIX14 Item 2+7: Kitchen playing, YouTube song menu -> Play next -> "Play in This browser" updates bar
      {
        const ELSE = 'https://open.spotify.com/track/123';
        const ytZone = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', makeSong(701, 'Kitchen Song'));
        const { context: cYt, page: pYt } = await fx.create(browser, 1280, {
          mobile: false,
          zone: 'kitchen',
          fixtures: {
            '/me': { body: { role: 'owner', key: null, zones: null } },
            '/presence': { body: [] },
            '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [{ kind: 'track', title: 'Elsewhere', artist: 'Sefa', uri: ELSE, page: ELSE }], tags: [] } },
            '/discover/play': { body: { uri: ELSE, plays_from: { service: 'youtube', label: 'YouTube' }, items: [{ uri: 'youtube:video:dQw4w9WgXcQ', title: 'Elsewhere', artist: 'Sefa', album: '', duration_ms: 200000, image: null }], track_ids: [], connect: [] } },
          },
        });
        await cYt.route(/\/v1\/zones$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([ytZone]) }));
        await cYt.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f14yt', library_rev: 0, zones: [ytZone] }));
        });
        await pYt.setViewportSize({ width: 1280, height: 800 });
        await fx.go(pYt, '/home/trending-songs');
        const ytReady = await until(() => pYt.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen' && document.querySelector('#np .np-title')?.textContent === 'Kitchen Song' && !!document.querySelector('[data-srow] [data-smore]')), 8000);
        if (!ytReady) throw new Error(`ytReady timed out: ${await pYt.evaluate(() => document.body.innerText.slice(0, 300))}`);
        await pYt.click('[data-srow] [data-smore]');
        await pYt.getByRole('menuitem', { name: 'Play next' }).click();
        await pYt.getByRole('menuitem', { name: 'Play in This browser' }).click();
        const ytBar = await until(() => pYt.evaluate(() => {
          if (document.querySelector('#zonename')?.textContent !== 'This browser') return null;
          return {
            zoneName: document.querySelector('#zonename')?.textContent || '',
            npTitle: document.querySelector('#np .np-title')?.textContent || '',
            toggle: document.querySelector('#toggle')?.getAttribute('aria-label') || '',
            stored: localStorage.getItem('pm.zone'),
          };
        }), 4000);
        check(!!ytBar && ytBar.zoneName === 'This browser' && !ytBar.npTitle.includes('Kitchen Song') && ytBar.toggle === 'Play' && ytBar.stored === 'browser',
          `safari-remote: YouTube Play next then Play in This browser [${ENGINE}]: ${JSON.stringify(ytBar)}`);
        await cYt.close();
      }

      // 11l) FIX15 Item 1+6: press over a room change (Pause, then Next) sends nothing and redraws Study
      {
        const runRoomChange = async (btnSel) => {
          const groupSong = makeSong(751, 'Group Song');
          const studySong = makeSong(752, 'Study Song');
          const groupAlice = makeZone('group:alice', 'Alice + Study', 'group:upnp:study+upnp:alice', 'playing', groupSong);
          const studyPaused = makeZone('study', 'Study', 'upnp:study', 'paused', studySong);
          let groupGone = false;
          let wsRoom = null;
          const trPosts = [];
          const { context: cRm, page: pRm } = await fx.create(browser, 390, {
            mobile: true,
            zone: null,
            fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } } },
          });
          await cRm.addInitScript(() => {
            if (!sessionStorage.getItem('__f15_room')) {
              sessionStorage.setItem('__f15_room', '1');
              localStorage.setItem('pm.zone', 'group:alice');
              localStorage.setItem('pm.zoneGroup', 'group:alice');
              localStorage.setItem('pm.zoneName', 'Alice + Study');
            }
          });
          await cRm.route(/\/v1\/(zones(\/.*)?|presence)$/, async (r) => {
            const u = new URL(r.request().url());
            const m = /^\/v1\/zones\/([^/]+)\/transport$/.exec(u.pathname);
            if (m && r.request().method() === 'POST') {
              const body = JSON.parse(r.request().postData() || '{}');
              trPosts.push({ zone: decodeURIComponent(m[1]), action: body.action });
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(studyPaused) });
            }
            if (u.pathname === '/v1/presence') {
              const body = groupGone
                ? []
                : [{ key: 'alice', person: 'Alice', name: 'Alice', zone: { id: 'group:alice', name: 'Alice + Study' }, your_zone: 'study', mine: true, title: 'Group Song', artist: 'Test Artist' }];
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
            }
            if (/^\/v1\/zones\/[^/]+\/queue$/.test(u.pathname)) {
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(groupGone ? [studySong] : [groupSong]) });
            }
            if (u.pathname === '/v1/zones') {
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(groupGone ? [studyPaused] : [groupAlice, studyPaused]) });
            }
            return r.fallback();
          });
          await cRm.routeWebSocket(/\/v1\/events/, (ws) => {
            wsRoom = ws;
            ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f15rm', library_rev: 0, zones: [groupAlice, studyPaused] }));
          });
          await pRm.setViewportSize({ width: 390, height: 844 });
          await fx.go(pRm, '/');
          await until(() => pRm.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Group Song'), 8000);
          await pRm.click('#np');
          await until(() => pRm.evaluate(() => document.querySelector('#nowplaying:not([hidden]) .np-titles h1')?.textContent === 'Group Song'), 4000);
          const box = await pRm.locator(btnSel).boundingBox();
          await pRm.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await pRm.mouse.down();
          groupGone = true;
          if (wsRoom) wsRoom.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'group:alice' }));
          const movedToStudy = await until(() => pRm.evaluate(() => document.querySelector('#zonename')?.textContent === 'Study' && document.querySelector('#np .np-title')?.textContent === 'Study Song'), 2500);
          const heldWhileDown = await pRm.evaluate(() => ({
            title: document.querySelector('#nowplaying .np-titles h1')?.textContent || '',
            zone: document.querySelector('#nowplaying #npzone')?.textContent || '',
          }));
          await pRm.mouse.up();
          const redrawnStudy = await until(() => pRm.evaluate(() => {
            const title = document.querySelector('#nowplaying .np-titles h1')?.textContent || '';
            const zone = document.querySelector('#nowplaying #npzone')?.textContent || '';
            const toggle = document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label') || '';
            return title === 'Study Song' && zone.includes('Study') ? { title, zone, toggle } : null;
          }), 2000);
          await sleep(200);
          await cRm.close();
          return { movedToStudy: !!movedToStudy, heldWhileDown, redrawnStudy, trPosts };
        };
        const pauseRm = await runRoomChange('#nowplaying .np-transport [data-npt="toggle"]');
        const nextRm = await runRoomChange('#nowplaying .np-transport [data-npt="next"]');
        check(pauseRm.movedToStudy && pauseRm.heldWhileDown.title === 'Group Song' && !!pauseRm.redrawnStudy && pauseRm.redrawnStudy.toggle === 'Play' && pauseRm.trPosts.length === 0
          && nextRm.movedToStudy && nextRm.heldWhileDown.title === 'Group Song' && !!nextRm.redrawnStudy && nextRm.trPosts.length === 0,
          `safari-remote: press over a room change [${ENGINE}]: pause=${JSON.stringify(pauseRm)}, next=${JSON.stringify(nextRm)}`);
      }

      // 11m) FIX15 Item 1+6: press says pause (WS pauses Kitchen while Pause held -> no play; then two quick presses -> play, pause)
      {
        let ppZone = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', makeSong(801, 'Kitchen Song'));
        let wsPp = null;
        const ppPosts = [];
        let holdFirstPlay = false;
        let firstPlayReqArrived = false;
        let releaseFirstPlay = null;
        const { context: cPp, page: pPp } = await fx.create(browser, 390, {
          mobile: true,
          zone: 'kitchen',
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cPp.route(/\/v1\/zones(\/.*)?$/, async (r) => {
          const u = new URL(r.request().url());
          const m = /^\/v1\/zones\/([^/]+)\/transport$/.exec(u.pathname);
          if (m && r.request().method() === 'POST') {
            const body = JSON.parse(r.request().postData() || '{}');
            ppPosts.push(body.action);
            if (holdFirstPlay && body.action === 'play') {
              holdFirstPlay = false;
              firstPlayReqArrived = true;
              await new Promise((res) => { releaseFirstPlay = res; });
            }
            ppZone = { ...ppZone, transport: body.action === 'pause' ? 'paused' : 'playing' };
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ppZone) });
          }
          if (u.pathname === '/v1/zones/kitchen/queue') {
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ppZone.queue) });
          }
          if (u.pathname === '/v1/zones') {
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([ppZone, s]) });
          }
          return r.fallback();
        });
        await cPp.routeWebSocket(/\/v1\/events/, (ws) => {
          wsPp = ws;
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f15pp', library_rev: 0, zones: [ppZone, s] }));
        });
        await pPp.setViewportSize({ width: 390, height: 844 });
        await fx.go(pPp, '/');
        await until(() => pPp.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Kitchen Song'), 8000);
        await pPp.click('#np');
        await until(() => pPp.evaluate(() => document.querySelector('#nowplaying:not([hidden]) .np-transport [data-npt="toggle"]')?.getAttribute('aria-label') === 'Pause'), 4000);
        const box = await pPp.locator('#nowplaying .np-transport [data-npt="toggle"]').boundingBox();
        await pPp.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await pPp.mouse.down();
        ppZone = { ...ppZone, transport: 'paused' };
        if (wsPp) wsPp.send(JSON.stringify({ type: 'zone', seq: 1, state: ppZone }));
        const barSawPlay = await until(() => pPp.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Play'), 2500);
        const heldLabel = await pPp.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label'));
        await pPp.mouse.up();
        const npSawPlay = await until(() => pPp.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label') === 'Play'), 2000);
        const postsAfterHold = ppPosts.slice();
        holdFirstPlay = true;
        await pPp.click('#nowplaying .np-transport [data-npt="toggle"]');
        await until(() => firstPlayReqArrived, 2000);
        const labelAfterFirst = await pPp.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label'));
        await pPp.click('#nowplaying .np-transport [data-npt="toggle"]');
        if (releaseFirstPlay) releaseFirstPlay();
        const gotTwo = await until(() => ppPosts.length >= 2, 2000);
        const finalLabel = await until(() => pPp.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label') === 'Play'), 2000);
        check(!!barSawPlay && heldLabel === 'Pause' && !!npSawPlay && postsAfterHold.length === 0 && labelAfterFirst === 'Pause' && !!gotTwo && !!finalLabel && JSON.stringify(ppPosts) === JSON.stringify(['play', 'pause']),
          `safari-remote: press says pause [${ENGINE}]: held="${heldLabel}", afterHold=${JSON.stringify(postsAfterHold)}, afterFirst="${labelAfterFirst}", posts=${JSON.stringify(ppPosts)}`);
        await cPp.close();

        // Also check This browser (browserStep): Pause button on an already-paused audio element sends no play and redraws Play; then two quick clicks play then pause
        const { context: cPpBr, page: pPpBr } = await fx.create(browser, 390, {
          mobile: true,
          zone: 'browser',
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cPpBr.addInitScript(() => {
          localStorage.setItem('pm.zone', 'browser');
          localStorage.setItem('pm.zonePicked', 'browser');
          localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 1, uri: 'track:1', track_id: 1, title: 'Local Track', duration_ms: 8000 }]));
          window.__brLog = [];
          let pausedVal = false;
          const a = document.getElementById('browser');
          const installAudioMock = (el) => {
            Object.defineProperty(el, 'paused', { get: () => pausedVal, configurable: true });
            Object.defineProperty(el, 'ended', { get: () => false, configurable: true });
            Object.defineProperty(el, 'currentTime', { get: () => 2, set: () => {}, configurable: true });
            el.play = () => { window.__brLog.push('play'); pausedVal = false; el.dispatchEvent(new Event('play')); return Promise.resolve(); };
            el.pause = () => { window.__brLog.push('pause'); pausedVal = true; el.dispatchEvent(new Event('pause')); };
            window.__setMockPaused = (v) => { pausedVal = v; };
          };
          if (a) installAudioMock(a);
          else {
            const mo = new MutationObserver(() => {
              const el = document.getElementById('browser');
              if (el) { mo.disconnect(); installAudioMock(el); }
            });
            mo.observe(document, { subtree: true, childList: true });
          }
        });
        await cPpBr.route(/\/v1\/zones$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
        await cPpBr.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f15br', library_rev: 0, zones: [] }));
        });
        await pPpBr.setViewportSize({ width: 390, height: 844 });
        await fx.go(pPpBr, '/');
        await until(() => pPpBr.evaluate(() => !!window.pmPlayer && !!window.__setMockPaused), 8000);
        await pPpBr.evaluate(() => window.pmPlayer.play([{ id: 1, uri: 'track:1', track_id: 1, title: 'Local Track', duration_ms: 8000 }]));
        await pPpBr.click('#np');
        await until(() => pPpBr.evaluate(() => document.querySelector('#nowplaying:not([hidden]) .np-transport [data-npt="toggle"]')?.getAttribute('aria-label') === 'Pause'), 4000);
        await pPpBr.evaluate(() => { window.__brLog.length = 0; });
        const brBox = await pPpBr.locator('#nowplaying .np-transport [data-npt="toggle"]').boundingBox();
        await pPpBr.mouse.move(brBox.x + brBox.width / 2, brBox.y + brBox.height / 2);
        await pPpBr.mouse.down();
        await pPpBr.evaluate(() => window.__setMockPaused(true));
        await pPpBr.mouse.up();
        const brUpdated = await until(() => pPpBr.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label') === 'Play'), 2000);
        const brLogAfterHold = await pPpBr.evaluate(() => window.__brLog.slice());
        await pPpBr.click('#nowplaying .np-transport [data-npt="toggle"]');
        const brLabelAfterPlay = await pPpBr.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.getAttribute('aria-label'));
        await pPpBr.click('#nowplaying .np-transport [data-npt="toggle"]');
        const brLogFinal = await pPpBr.evaluate(() => window.__brLog.slice());
        check(!!brUpdated && brLogAfterHold.length === 0 && brLabelAfterPlay === 'Pause' && JSON.stringify(brLogFinal) === JSON.stringify(['play', 'pause']),
          `safari-remote: press says pause browser [${ENGINE}]: afterHold=${JSON.stringify(brLogAfterHold)}, afterFirst="${brLabelAfterPlay}", log=${JSON.stringify(brLogFinal)}`);
        await cPpBr.close();
      }

      // 11n) FIX15 Item 2+6: swipe from a row of Up next opens the next tab within 150 ms of lift
      {
        const swSongs = [makeSong(851, 'Row Swipe 1'), makeSong(852, 'Row Swipe 2'), makeSong(853, 'Row Swipe 3')];
        const swZone = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', swSongs[0], { percent: 25, muted: false }, swSongs);
        const { context: cSw, page: pSw } = await fx.create(browser, 390, {
          mobile: true,
          zone: 'kitchen',
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cSw.route(/\/v1\/zones(\/.*)?$/, (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/v1/zones/kitchen/queue') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(swSongs) });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([swZone]) });
        });
        await cSw.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f15sw', library_rev: 0, zones: [swZone] }));
        });
        await pSw.setViewportSize({ width: 390, height: 844 });
        await fx.go(pSw, '/');
        await until(() => pSw.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Row Swipe 1'), 8000);
        await pSw.click('#np');
        await until(() => pSw.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) .np-dock [data-npsheet="queue"]')), 4000);
        await pSw.click('#nowplaying .np-dock [data-npsheet="queue"]');
        await until(() => pSw.evaluate(() => !!document.querySelector('#npbsheet:not([hidden]) .np-qitem')), 4000);
        const swRes = await pSw.evaluate(() => {
          const row = document.querySelector('#npbsheet .np-qitem');
          const b = row.getBoundingClientRect();
          const x = b.left + b.width / 2;
          const y = b.top + b.height / 2;
          const target = document.elementFromPoint(x, y) || row;
          const beganOnButton = !!(target && target.closest && target.closest('button, a[href], [role="button"]'));
          const ev = (type, xx) => target.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, pointerId: 91, pointerType: 'touch', isPrimary: true, button: 0, clientX: xx, clientY: y,
          }));
          ev('pointerdown', x);
          for (let i = 1; i <= 5; i++) ev('pointermove', x - (120 * i) / 5);
          const t0 = performance.now();
          ev('pointerup', x - 120);
          const dt = performance.now() - t0;
          const tab = document.querySelector('#nowplaying .np-stabs [aria-selected="true"]')?.getAttribute('data-npsheet') || null;
          return { beganOnButton, tab, dt };
        });
        check(swRes.beganOnButton, `safari-remote: swipe from a row began on button [${ENGINE}]: ${JSON.stringify(swRes)}`);
        check(swRes.tab === 'lyrics', `safari-remote: swipe from a row [${ENGINE}]: tab=${swRes.tab}, dt=${swRes.dt.toFixed(1)} ms`);
        await cSw.close();
      }

      // 11o) FIX15 Item 3+6: keyboard on a tablet (960x600 -> 960x300 stays desktop + empty pm.zone; 844x390 stays phone)
      {
        const kbZone = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', makeSong(881, 'Tablet Song'));
        const { context: cKb, page: pKb } = await fx.create(browser, 960, {
          touch: true,
          zone: null,
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cKb.addInitScript(() => {
          localStorage.removeItem('pm.zone');
          window.__testScreen = { w: 960, h: 600 };
          try {
            Object.defineProperty(Screen.prototype, 'width', { get: () => (window.__testScreen ? window.__testScreen.w : 960), configurable: true });
            Object.defineProperty(Screen.prototype, 'height', { get: () => (window.__testScreen ? window.__testScreen.h : 600), configurable: true });
          } catch {
            Object.defineProperty(window.screen, 'width', { get: () => (window.__testScreen ? window.__testScreen.w : 960), configurable: true });
            Object.defineProperty(window.screen, 'height', { get: () => (window.__testScreen ? window.__testScreen.h : 600), configurable: true });
          }
        });
        await cKb.route(/\/v1\/zones$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([kbZone]) }));
        await cKb.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f15kb', library_rev: 0, zones: [kbZone] }));
        });
        await pKb.setViewportSize({ width: 960, height: 600 });
        await fx.go(pKb, '/');
        await until(() => pKb.evaluate(() => document.querySelector('#zonename')?.textContent === 'This browser'), 8000);
        const tabOpen = await pKb.evaluate(() => ({
          shell: document.documentElement.dataset.shell,
          zone: localStorage.getItem('pm.zone'),
          coarse: matchMedia('(hover: none) and (pointer: coarse)').matches,
          sw: screen.width,
          sh: screen.height,
        }));
        await pKb.setViewportSize({ width: 960, height: 300 });
        await pKb.evaluate(() => {
          window.__testScreen = { w: 960, h: 600 };
          window.dispatchEvent(new Event('resize'));
        });
        await sleep(80);
        const tabKb = await pKb.evaluate(() => ({
          shell: document.documentElement.dataset.shell,
          zone: localStorage.getItem('pm.zone'),
          iw: window.innerWidth,
          ih: window.innerHeight,
          sw: screen.width,
          sh: screen.height,
        }));
        await pKb.setViewportSize({ width: 844, height: 390 });
        await pKb.evaluate(() => {
          window.__testScreen = { w: 844, h: 390 };
          window.dispatchEvent(new Event('resize'));
        });
        await until(() => pKb.evaluate(() => document.documentElement.dataset.shell === 'phone'), 2000);
        const phoneLand = await pKb.evaluate(() => ({
          shell: document.documentElement.dataset.shell,
          iw: window.innerWidth,
          ih: window.innerHeight,
          sw: screen.width,
          sh: screen.height,
        }));
        check(tabOpen.coarse && tabOpen.shell === 'desktop' && tabOpen.zone === null && tabKb.shell === 'desktop' && tabKb.zone === null && phoneLand.shell === 'phone',
          `safari-remote: keyboard on a tablet [${ENGINE}]: open=${JSON.stringify(tabOpen)}, kb=${JSON.stringify(tabKb)}, phone=${JSON.stringify(phoneLand)}`);
        await cKb.close();
      }

      // 11p) FIX15 Item 5+6: old zones answer after a volume press keeps the new level
      {
        let volZone = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', makeSong(891, 'Vol Song'), { percent: 30, muted: false });
        let holdZonesPoll = false;
        let pollArrived = false;
        let releaseHeldPoll = null;
        let wsCloses = 0;
        const { context: cVol, page: pVol } = await fx.create(browser, 390, {
          mobile: true,
          zone: 'kitchen',
          fixtures: {
            '/me': { body: { role: 'owner', key: null, zones: null } },
            '/presence': { body: [] },
            '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
          },
        });
        await cVol.addInitScript(() => {
          window.__volPostDone = 0;
          window.__oldZonesIn = false; // (the held answer, with the level from before the press, was read by the page after the press's own answer)
          const origFetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const url = String(args[0] && args[0].url ? args[0].url : args[0]);
            const method = (args[1] && args[1].method) || (args[0] && args[0].method) || 'GET';
            const res = await origFetch(...args);
            if (url.includes('/v1/zones/kitchen/volume') && method === 'POST') {
              res.clone().text().finally(() => { setTimeout(() => { window.__volPostDone++; }, 0); });
            } else if (/\/v1\/zones(\?|$)/.test(url)) {
              res.clone().text().then((t) => { if (window.__volPostDone >= 1 && t.includes('"percent":30')) setTimeout(() => { window.__oldZonesIn = true; }, 0); }, () => {});
            }
            return res;
          };
        });
        await cVol.route(/\/v1\/zones(\/kitchen\/volume)?$/, async (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/v1/zones/kitchen/volume' && r.request().method() === 'POST') {
            const body = JSON.parse(r.request().postData() || '{}');
            volZone = { ...volZone, volume: { ...volZone.volume, ...(body.volume || {}) } };
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(volZone) });
          }
          if (u.pathname === '/v1/zones') {
            if (holdZonesPoll) {
              holdZonesPoll = false;
              pollArrived = true;
              const staleBody = JSON.stringify([{ ...volZone, volume: { percent: 30, muted: false } }]);
              await new Promise((res) => { releaseHeldPoll = res; });
              return r.fulfill({ status: 200, contentType: 'application/json', body: staleBody });
            }
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([volZone]) });
          }
          return r.fallback();
        });
        await cVol.routeWebSocket(/\/v1\/events/, (ws) => { wsCloses++; ws.close(); });
        await pVol.setViewportSize({ width: 390, height: 844 });
        await fx.go(pVol, '/');
        await until(() => pVol.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'Vol Song'), 8000);
        await until(() => wsCloses >= 2, 6000);
        await pVol.click('#np');
        await until(() => pVol.evaluate(() => document.querySelector('#nowplaying [data-vollevel="kitchen"]')?.textContent === '30 %' && document.querySelector('#nowplaying #npvol')?.value === '30'), 6000);
        holdZonesPoll = true;
        await until(() => pollArrived, 6000);
        await pVol.evaluate(() => {
          const s = document.querySelector('#nowplaying #npvol');
          s.value = '31';
          s.dispatchEvent(new Event('input', { bubbles: true }));
          s.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await until(() => pVol.evaluate(() => window.__volPostDone >= 1), 4000);
        const levelAfterPost = await pVol.evaluate(() => document.querySelector('#nowplaying [data-vollevel="kitchen"]')?.textContent || '');
        if (releaseHeldPoll) releaseHeldPoll();
        const oldZonesIn = await until(() => pVol.evaluate(() => window.__oldZonesIn), 4000);
        await sleep(100);
        const afterOldZones = await pVol.evaluate(() => ({
          level: document.querySelector('#nowplaying [data-vollevel="kitchen"]')?.textContent || '',
          slider: document.querySelector('#npvol')?.value || '',
        }));
        check(pollArrived && !!oldZonesIn && levelAfterPost === '31 %' && afterOldZones.level === '31 %' && afterOldZones.slider === '31',
          `safari-remote: old zones answer after a volume press [${ENGINE}]: pollArrived=${pollArrived}, oldZonesIn=${!!oldZonesIn}, afterPost="${levelAfterPost}", afterOld=${JSON.stringify(afterOldZones)}`);
        await cVol.close();
      }

      // 11q) FIX16 Item 4: play on the last known bar (This browser, /zones held, no event socket; #toggle on phone + Space on desktop)
      {
        const runLastKnownBrowser = async (desktop) => {
          let trPosts = 0;
          const { context: cLk, page: pLk } = await fx.create(browser, desktop ? 1280 : 390, {
            mobile: !desktop,
            zone: 'browser',
            fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
          });
          await cLk.addInitScript(() => {
            localStorage.setItem('pm.zone', 'browser');
            localStorage.setItem('pm.zonePicked', 'browser');
            localStorage.setItem('pm.browserQueue', JSON.stringify([
              { id: 911, uri: 'track:911', track_id: 911, title: 'Saved Browser Song', artist: 'Saved Artist', duration_ms: 180000 },
              { id: 912, uri: 'track:912', track_id: 912, title: 'Second Browser Song', artist: 'Second Artist', duration_ms: 180000 },
            ]));
            localStorage.setItem('pm.browserAt', JSON.stringify({ index: 1, id: 912, pos: 12 }));
            localStorage.setItem('pm.bar', JSON.stringify({ zone: 'This browser', title: 'Second Browser Song', sub: 'Second Artist', transport: 'playing' }));
            window.__lkPlays = [];
            let pausedVal = true;
            const hookAudio = (el) => {
              Object.defineProperty(el, 'paused', { get: () => pausedVal, configurable: true });
              Object.defineProperty(el, 'ended', { get: () => false, configurable: true });
              el.play = () => {
                window.__lkPlays.push({ src: el.getAttribute('src') || el.src || '', time: el.currentTime });
                pausedVal = false;
                el.dispatchEvent(new Event('play'));
                el.dispatchEvent(new Event('playing'));
                return Promise.resolve();
              };
              el.pause = () => { pausedVal = true; el.dispatchEvent(new Event('pause')); };
            };
            const a = document.getElementById('browser');
            if (a) hookAudio(a);
            else {
              const mo = new MutationObserver(() => {
                const el = document.getElementById('browser');
                if (el) { mo.disconnect(); hookAudio(el); }
              });
              mo.observe(document, { subtree: true, childList: true });
            }
          });
          await cLk.route(/\/v1\/zones(\/.*)?$/, (r) => {
            const u = new URL(r.request().url());
            if (/^\/v1\/zones\/[^/]+\/transport$/.test(u.pathname)) { trPosts++; return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); }
            if (u.pathname === '/v1/zones') return new Promise(() => {});
            return r.fallback();
          });
          await cLk.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage(() => {}); });
          await pLk.setViewportSize({ width: desktop ? 1280 : 390, height: desktop ? 800 : 844 });
          await fx.go(pLk, '/');
          await until(() => pLk.evaluate(() => !!window.pmPlayer && /Last known/.test(document.querySelector('#np .np-stale')?.textContent || '')), 8000);
          const before = await pLk.evaluate(() => ({
            stale: document.querySelector('.player')?.dataset.stale || '',
            staleText: document.querySelector('#np .np-stale')?.textContent || '',
            toggle: document.querySelector('#toggle')?.getAttribute('aria-label') || '',
            plays: window.__lkPlays.length,
          }));
          if (desktop) {
            await pLk.keyboard.press('Space');
          } else {
            await pLk.click('#toggle');
          }
          const playedOnce = await until(() => pLk.evaluate(() => (window.__lkPlays.length >= 1 ? window.__lkPlays.slice() : null)), 3000);
          await sleep(150);
          const after = await pLk.evaluate(() => ({
            plays: window.__lkPlays.slice(),
            title: document.querySelector('#np .np-title')?.textContent || '',
            toggle: document.querySelector('#toggle')?.getAttribute('aria-label') || '',
          }));
          await cLk.close();
          return { before, playedOnce, after, trPosts };
        };
        const phoneLk = await runLastKnownBrowser(false);
        const deskLk = await runLastKnownBrowser(true);
        const okSide = (r) => r.before.stale === '1' && /Last known/.test(r.before.staleText) && r.before.toggle === 'Play' && r.before.plays === 0
          && r.after.plays.length === 1 && /\/library\/tracks\/912\/file/.test(r.after.plays[0].src) && r.after.title === 'Second Browser Song' && r.after.toggle === 'Pause' && r.trPosts === 0;
        check(okSide(phoneLk) && okSide(deskLk),
          `safari-remote: play on the last known bar [${ENGINE}]: phone=${JSON.stringify(phoneLk)}, desk=${JSON.stringify(deskLk)}`);
      }

      // 11r) FIX16 merge check: playOnMenu (#plzone) selects zone via selectZone so snapshot keeps it and Pause hits Study
      {
        let kitchenZ = makeZone('kitchen', 'Kitchen', 'upnp:kitchen', 'playing', makeSong(921, 'Kitchen PlayOn'));
        let studyZ = makeZone('study', 'Study', 'upnp:study', 'stopped', null, { percent: 30, muted: false }, []);
        let wsPl = null;
        const studyTr = [];
        const { context: cPl, page: pPl } = await fx.create(browser, 390, {
          mobile: true,
          zone: 'kitchen',
          fixtures: {
            '/me': { body: { role: 'owner', key: null, zones: null } },
            '/presence': { body: [] },
            '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }, { id: 'upnp:study', name: 'Study', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
          },
        });
        await cPl.route(/\/v1\/(zones(\/.*)?|playlists(\/.*)?)$/, async (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/v1/zones') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([kitchenZ, studyZ]) });
          if (u.pathname === '/v1/zones/kitchen/queue') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(kitchenZ.queue) });
          if (u.pathname === '/v1/zones/study/queue') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(studyZ.queue) });
          if (u.pathname === '/v1/zones/study/load' && r.request().method() === 'POST') {
            studyZ = makeZone('study', 'Study', 'upnp:study', 'playing', makeSong(922, 'Journey Through Time'));
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(studyZ) });
          }
          if (u.pathname === '/v1/playlists/c1/play' && r.request().method() === 'POST') {
            studyZ = makeZone('study', 'Study', 'upnp:study', 'playing', makeSong(922, 'Journey Through Time'));
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ queued: 1, missing: [] }) });
          }
          if (u.pathname === '/v1/zones/study/transport' && r.request().method() === 'POST') {
            const b = JSON.parse(r.request().postData() || '{}');
            studyTr.push(b.action);
            studyZ = { ...studyZ, transport: b.action === 'pause' ? 'paused' : 'playing' };
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(studyZ) });
          }
          return r.fallback();
        });
        await cPl.routeWebSocket(/\/v1\/events/, (ws) => {
          wsPl = ws;
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'f16pl', library_rev: 0, zones: [kitchenZ, studyZ] }));
        });
        await pPl.setViewportSize({ width: 390, height: 844 });
        await fx.go(pPl, '/playlist/c1');
        await until(() => pPl.evaluate(() => !!document.querySelector('#plzone') && document.querySelector('#zonename')?.textContent === 'Kitchen'), 8000);
        await pPl.click('#plzone');
        await until(() => pPl.evaluate(() => !!document.querySelector('.popover.menu:not([hidden])')), 4000);
        await pPl.click('.popover.menu .pop-item:has-text("Study")');
        await until(() => pPl.evaluate(() => document.querySelector('#zonename')?.textContent === 'Study'), 4000);
        await until(() => studyZ.transport === 'playing', 4000);
        if (wsPl) wsPl.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'f16pl', library_rev: 0, zones: [kitchenZ, studyZ] }));
        await until(() => pPl.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Pause'), 4000);
        const zoneAfterSnap = await pPl.evaluate(() => ({ name: document.querySelector('#zonename')?.textContent || '', stored: localStorage.getItem('pm.zone') }));
        await pPl.click('#toggle');
        await until(() => studyTr.length >= 1, 3000);
        check(zoneAfterSnap.name === 'Study' && zoneAfterSnap.stored === 'study' && JSON.stringify(studyTr) === JSON.stringify(['pause']),
          `safari-remote: playOnMenu stays on picked zone after snapshot and Pause [${ENGINE}]: afterSnap=${JSON.stringify(zoneAfterSnap)}, studyTr=${JSON.stringify(studyTr)}`);
        await cPl.close();
      }

      // 11s) FIX1225abc Part 3 #13 + Joined #6:
      // (a) Android app with no room ever picked: Play and Next right after start work immediately even when /zones never resolves.
      {
        let zonesAsked = false;
        const { context: cApp, page: pApp } = await fx.create(browser, 390, {
          mobile: true,
          zone: '',
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cApp.addInitScript(() => {
          window.pmDesktop = { platform: 'android', version: 'fixture' };
          localStorage.removeItem('pm.zone');
          localStorage.removeItem('pm.zoneName');
          localStorage.removeItem('pm.zonePicked');
          localStorage.removeItem('pm.bar');
          localStorage.setItem('pm.browserQueue', JSON.stringify([
            { id: 931, uri: 'track:931', track_id: 931, title: 'App Startup Song', artist: 'Artist', duration_ms: 180000 },
            { id: 932, uri: 'track:932', track_id: 932, title: 'App Next Song', artist: 'Artist', duration_ms: 180000 },
          ]));
          localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 931, pos: 0 }));
          window.__appPlays = [];
          const hookAudio = (el) => {
            let pausedVal = true;
            Object.defineProperty(el, 'paused', { get: () => pausedVal, configurable: true });
            Object.defineProperty(el, 'ended', { get: () => false, configurable: true });
            el.play = () => { window.__appPlays.push(el.getAttribute('src') || el.src || ''); pausedVal = false; el.dispatchEvent(new Event('play')); el.dispatchEvent(new Event('playing')); return Promise.resolve(); };
            el.pause = () => { pausedVal = true; el.dispatchEvent(new Event('pause')); };
          };
          const a = document.getElementById('browser');
          if (a) hookAudio(a);
          else {
            const mo = new MutationObserver(() => { const el = document.getElementById('browser'); if (el) { mo.disconnect(); hookAudio(el); } });
            mo.observe(document, { subtree: true, childList: true });
          }
        });
        await cApp.route(/\/v1\/zones(\/.*)?$/, (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/v1/zones') { zonesAsked = true; return new Promise(() => {}); }
          return r.fallback();
        });
        await pApp.setViewportSize({ width: 390, height: 844 });
        const navP = fx.go(pApp, '/').catch(() => {});
        await until(() => (zonesAsked ? pApp.evaluate(() => typeof document.querySelector('#toggle')?.onclick === 'function') : false), 4000);
        await pApp.click('#toggle');
        const played = await until(() => pApp.evaluate(() => (window.__appPlays.length ? window.__appPlays.slice() : null)), 1500);
        await pApp.click('#np');
        await until(() => pApp.evaluate(() => !document.querySelector('#nowplaying').hidden && !!document.querySelector('.np-transport [data-npt="next"]')), 2000);
        await pApp.click('.np-transport [data-npt="next"]');
        const playedNext = await until(() => pApp.evaluate(() => (window.__appPlays.length >= 2 ? window.__appPlays.slice() : null)), 1500);
        await pApp.click('.np-transport [data-npt="prev"]');
        const playedPrev = await until(() => pApp.evaluate(() => (window.__appPlays.length >= 3 ? window.__appPlays.slice() : null)), 1500);
        const toastApp = await pApp.evaluate(() => document.querySelector('#toast')?.textContent || '');
        check(!!played && !!playedNext && !!playedPrev && /931/.test(played[0]) && /932/.test(playedNext[1]) && /931/.test(playedPrev[2]) && !/changed while reconnecting|Still connecting/i.test(toastApp),
          `safari-remote: app with no picked zone plays and steps Next/Previous immediately before /zones [${ENGINE}]: played=${JSON.stringify(playedPrev)}, toast="${toastApp}"`);
        await cApp.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
        await pApp.goto('about:blank').catch(() => {});
        await navP;
        await cApp.close();
      }

      // (b) Phone with a stored zone that is unavailable in /zones: first press says unavailable and opens zone picker.
      {
        const zOther = makeZone('other', 'Study', 'upnp:other', 'stopped', null, { percent: 25, muted: false }, []);
        let releaseUnZ = null;
        const { context: cUn, page: pUn } = await fx.create(browser, 390, {
          mobile: true,
          zone: 'kitchen',
          fixtures: { '/me': { body: { role: 'owner', key: null, zones: null } }, '/presence': { body: [] } },
        });
        await cUn.addInitScript(() => {
          localStorage.setItem('pm.zone', 'kitchen');
          localStorage.setItem('pm.zoneName', 'Kitchen');
          localStorage.removeItem('pm.zonePicked');
          localStorage.setItem('pm.bar', JSON.stringify({ zone: 'Kitchen', title: 'Kettle Song', sub: 'Artist', transport: 'playing' }));
        });
        await cUn.route(/\/v1\/zones(\/.*)?$/, async (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/v1/zones') { await new Promise((res) => { releaseUnZ = res; }); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([zOther]) }); }
          return r.fallback();
        });
        await cUn.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'unavail6', library_rev: 0, zones: [zOther] }));
        });
        await pUn.setViewportSize({ width: 390, height: 844 });
        const navP = fx.go(pUn, '/').catch(() => {});
        await until(() => (releaseUnZ ? pUn.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen' && typeof document.querySelector('#toggle')?.onclick === 'function') : false), 4000);
        await pUn.click('#toggle');
        await sleep(50);
        if (releaseUnZ) releaseUnZ();
        const unavailRes = await until(() => pUn.evaluate(() => {
          const t = document.querySelector('#toast')?.textContent || '';
          const pop = document.querySelector('#zonepop');
          return t && pop && !pop.hidden ? { toast: t, open: !pop.hidden } : null;
        }), 3000);
        const curToast = await pUn.evaluate(() => ({ toast: document.querySelector('#toast')?.textContent || '', open: !document.querySelector('#zonepop')?.hidden }));
        check(!!unavailRes && /isn’t available right now/i.test(unavailRes.toast) && unavailRes.open,
          `safari-remote: stored unavailable zone opens zone picker on first press [${ENGINE}]: ${JSON.stringify(unavailRes || curToast)}`);
        await navP;
        await cUn.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
