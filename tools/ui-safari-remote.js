// iPhone / iPad Safari PWA remote checks (Part A1-A5).
// Runs under Chromium (default for ui-fixtures-run.js) or WebKit (PM_PW_ENGINE=webkit / --engine webkit):
//   node tools/ui-safari-remote.js <repo> <shots> [--engine chromium|webkit]
const pw = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const args = process.argv.slice(2);
const engineIdx = args.indexOf('--engine');
const ENGINE = engineIdx >= 0 ? args.splice(engineIdx, 2)[1] : (process.env.PM_PW_ENGINE || 'chromium');
const SHOTS = path.resolve(args[1] || path.join(process.env.TMPDIR || '.', 'safari-remote-shots'));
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

    // 1b) A1: Tapping cached Pause on pm.bar when zone is already paused elsewhere NEVER starts music
    {
      const pausedZone = makeZone('living', 'Living Room', 'upnp:living', 'paused', makeSong(12, 'Paused Elsewhere'));
      const transportHits = [];
      let releaseZones = null;
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'living',
        delay: (p) => (p === '/me' ? 2500 : 0),
        fixtures: {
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
      await until(async () => page.evaluate(() => {
        const pl = document.querySelector('.player');
        const t = document.querySelector('#toggle');
        return !!(pl && pl.dataset.stale === '1' && t && t.getAttribute('aria-label') === 'Pause');
      }).catch(() => false), 4000);
      await page.click('#toggle');
      await sleep(80);
      if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'boot-p', library_rev: 0, zones: [pausedZone] }));
      if (releaseZones) releaseZones();
      await until(() => page.evaluate(() => !document.querySelector('.player')?.dataset.stale), 4000);
      await sleep(250);
      check(transportHits.length === 0, `A1 [${ENGINE}]: tapping cached Pause when zone already paused never starts music (hits=${JSON.stringify(transportHits)})`);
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
      stallAllWs = true;
      trackTitle = 'HTTP Fallback Polled';
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      // After WAKE_PING_MS + WS_CONNECT_MS (~5.5 s), fallback polling takes over and picks up next track update
      await sleep(5800);
      trackTitle = 'HTTP Polled Update 2';
      currentZones = [makeZone('living', 'Living Room', 'upnp:living', 'playing', makeSong(22, trackTitle))];
      const polled = await until(async () => {
        return await page.evaluate(() => document.querySelector('#np .np-title')?.textContent === 'HTTP Polled Update 2');
      }, 6000);
      const sameDoc = await page.evaluate(() => window.__noReload === 'same-doc');
      const barHidden = await page.evaluate(() => document.querySelector('#connbar')?.hidden);
      check(!!polled && sameDoc, `A1 [${ENGINE}]: stuck WS falls back cleanly to HTTP polling without page reload (wsOpens=${wsOpens}, zFetches=${zFetches})`);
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
        const p = u.pathname.slice(3);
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
      await sleep(150);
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
      const npVolBox = await page.locator('#npvol').boundingBox();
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

      // Step + button increments cleanly by 1 step and satisfies 44px hit target
      const stepSize = await page.evaluate(() => {
        const b = document.querySelector('.np-vol [data-volstep="1"]');
        const r = b.getBoundingClientRect();
        const bef = getComputedStyle(b, '::before');
        const bw = parseFloat(bef.width) ? r.width - (parseFloat(bef.left) || 0) - (parseFloat(bef.right) || 0) : r.width;
        const bh = parseFloat(bef.height) ? r.height - (parseFloat(bef.top) || 0) - (parseFloat(bef.bottom) || 0) : r.height;
        const rowH = Math.round(document.querySelector('.np-vol').getBoundingClientRect().height);
        return { w: Math.round(Math.max(r.width, bw)), h: Math.round(Math.max(r.height, bh)), rowH };
      });
      check(stepSize.w >= 44 && stepSize.h >= 44 && stepSize.rowH <= 24, `A4 [${ENGINE}]: volume step buttons have >= 44px hit target (${stepSize.w}x${stepSize.h}) within compact row (${stepSize.rowH}px)`);
      await page.click('.np-vol [data-volstep="1"]');
      await until(() => volPosts.length > beforeTouchCount, 1000);
      check(volPosts[volPosts.length - 1]?.volume?.percent === 21, `A3 [${ENGINE}]: volume + step adjusts by 1% (${volPosts[volPosts.length - 1]?.volume?.percent})`);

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

      // Switch to group zone in <= 2 taps (#npzone -> group) & verify group volume + member sliders in #volpop
      await page.click('#npzone');
      await page.waitForSelector('#zonepop:not([hidden]) [data-zone="group:z1+z2"]');
      await page.click('#zonepop [data-zone="group:z1+z2"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining + Kitchen'), 1500);
      const grpVolCount = await page.evaluate(() => !!document.querySelector('#npvol') && Number(document.querySelector('#npvol').value));
      check(grpVolCount === 41, `A3 [${ENGINE}]: group zone shows live member-derived volume control (${grpVolCount}%)`);
      // Verify #volpop step button size & member sliders; and test unknown-level single zone steps "up"
      await page.keyboard.press('Escape'); // close NP to inspect desktop/popover volpop
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      await page.setViewportSize({ width: 900, height: 700 });
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol');
      const popInfo = await page.evaluate(() => {
        const b = document.querySelector('#volpop .vol-step');
        const r = b ? b.getBoundingClientRect() : { width: 0, height: 0 };
        return { members: document.querySelectorAll('#volpop .volpop-members [data-zvol]').length, stepW: Math.round(r.width), stepH: Math.round(r.height) };
      });
      check(popInfo.members === 2 && popInfo.stepW >= 44 && popInfo.stepH >= 44,
        `A3 [${ENGINE}]: group volume popover exposes member sliders (${popInfo.members}) and 44px step targets (${popInfo.stepW}x${popInfo.stepH})`);

      // M2: Stepping one member updates derived group level and group drag moves members relatively (no jump)
      const beforeM2 = volPosts.length;
      z1.volume.percent = 20; z2.volume.percent = 60;
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 30, boot: 'b3', library_rev: 0, zones: [z1, z2, grp] }));
      await until(() => page.evaluate(() => Number(document.querySelector('#volpopvol')?.value) === 40), 1500);
      await page.click('#volpop .volpop-members [data-volzone="z1"][data-volstep="1"]');
      await until(() => volPosts.length > beforeM2, 1500);
      const derivedAfterStep = await page.evaluate(() => Number(document.querySelector('#volpopvol')?.value));
      const beforeM2Drag = volPosts.length;
      await page.evaluate(() => {
        const el = document.querySelector('#volpopvol');
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', isPrimary: true }));
        el.value = String(Number(el.value) + 5);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await until(() => volPosts.length >= beforeM2Drag + 2, 1500);
      const dragPosts = volPosts.slice(beforeM2Drag);
      const dz1 = dragPosts.find((p) => p.z === 'z1')?.volume?.percent;
      const dz2 = dragPosts.find((p) => p.z === 'z2')?.volume?.percent;
      check(derivedAfterStep === 41 && dz1 === 26 && dz2 === 65,
        `M2 [${ENGINE}]: member step updates group level (40->${derivedAfterStep}) and group drag preserves member offsets (${dz1}, ${dz2})`);
      await page.keyboard.press('Escape');

      // Unknown-level zone step + sends "up", not jumping from 0%
      const zUnknown = makeZone('z1', 'Dining', 'upnp:z1', 'playing', makeSong(1, 'Dinner Jazz'), null);
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 31, boot: 'b3', library_rev: 0, zones: [zUnknown, z2, grp] }));
      await page.waitForTimeout(100);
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
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npzone');
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="z1"]');
      await page.click('#zonepop [data-zone="z1"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining'), 1500);
      const beforeUp = volPosts.length;
      await page.click('.np-vol [data-volstep="1"]');
      await until(() => volPosts.length > beforeUp, 1500);
      check(volPosts[volPosts.length - 1]?.volume === 'up', `A3 [${ENGINE}]: unknown-level zone step + sends "up" instead of 1% (${JSON.stringify(volPosts[volPosts.length - 1]?.volume)})`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      await page.setViewportSize({ width: 900, height: 700 });
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 32, boot: 'b3', library_rev: 0, zones: [z1, z2, grp] }));
      await page.waitForTimeout(100);
      await page.click('#npzone, #zonebtn');
      await page.waitForSelector('#zonepop [data-zone="group:z1+z2"]');
      await page.click('#zonepop [data-zone="group:z1+z2"]');
      await page.waitForTimeout(100);

      // Group with unknown level + fixed-volume member must hide slider (NoVolume), and unknown group steps send "up" instead of jumping from 0%
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 3, boot: 'b3', library_rev: 0, zones: [z1, z2, grpUnknown, grpMixed] }));
      await page.waitForTimeout(150);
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
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npzone');
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="group:z1+z3"]');
      await page.click('#zonepop [data-zone="group:z1+z3"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining + Fixed'), 1500);
      check(await page.evaluate(() => !document.querySelector('#npvol')), `A3 [${ENGINE}]: group with fixed-volume member hides master slider`);
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="group:z1+z2"]');
      await page.click('#zonepop [data-zone="group:z1+z2"]');
      await until(() => page.evaluate(() => document.querySelector('#npzone .np-zone-name')?.textContent === 'Dining + Kitchen'), 1500);
      const beforeUnknownStep = volPosts.length;
      z1.volume.percent = 40; z2.volume.percent = 15;
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 35, boot: 'b3', library_rev: 0, zones: [z1, z2, grpUnknown] }));
      await page.waitForTimeout(100);
      await page.click('.np-vol [data-volstep="1"]');
      await until(() => volPosts.length >= beforeUnknownStep + 2, 1500);
      const memberSteps = volPosts.slice(beforeUnknownStep);
      const z1Step = memberSteps.find((p) => p.z === 'z1')?.volume?.percent;
      const z2Step = memberSteps.find((p) => p.z === 'z2')?.volume?.percent;
      check(z1Step === 41 && z2Step === 16, `A3 [${ENGINE}]: group + steps each member from its own level without pulling down/up (${z1Step}, ${z2Step})`);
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
      const styleAudit = await page.evaluate(() => {
        const rules = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
        const hasStandaloneOverscroll = rules.some((r) => /display-mode:\s*standalone/.test(r.conditionText || (r.media && r.media.mediaText) || '') && [...(r.cssRules || [])].some((cr) => /overscroll-behavior(-[xy])?:\s*none/.test(cr.cssText || '')));
        const hasIosInput16Rule = rules.some((r) => /-webkit-touch-callout:\s*none/.test(r.conditionText || '') && /16px|var\(--fs-lg\)/.test(r.cssText || ''));
        return {
          hasStandaloneOverscroll,
          hasIosInput16Rule,
          hasTouchCallout: typeof CSS !== 'undefined' && CSS.supports && CSS.supports('-webkit-touch-callout', 'none'),
          searchFontPx: parseFloat(getComputedStyle(document.querySelector('#search')).fontSize),
          noHorizOverflow: document.documentElement.scrollWidth <= window.innerWidth,
        };
      });
      check(styleAudit.hasStandaloneOverscroll, `A4 [${ENGINE}]: standalone overscroll-behavior: none rule is present`);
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
        const p = document.querySelector('.player').getBoundingClientRect();
        return { kbOpen: document.body.classList.contains('kb-open'), kbVar: getComputedStyle(document.documentElement).getPropertyValue('--kb').trim(), searchBottom: s.bottom, playerBottom: p.bottom, maxVis: 844 - 290 };
      });
      check(kbFit.kbOpen && kbFit.kbVar === '290px' && kbFit.searchBottom <= kbFit.maxVis && kbFit.playerBottom <= kbFit.maxVis,
        `A4 [${ENGINE}]: real visualViewport kb resize leaves search (${Math.round(kbFit.searchBottom)}) and player (${Math.round(kbFit.playerBottom)}) above ${kbFit.maxVis}px`);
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
      const alongPres = [{ key: 'friend', name: 'Friend', mine: true, you: false, your_zone: 'z1', zone: { id: 'group:along', name: 'Friend Room' }, title: 'Friend Track', playing: true }];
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

      // M3 + listener dB group NaN check: Listener (no /outputs) stepping group + updates member speakers individually and handles dB members without NaN
      const z1Db = { ...z1, id: 'z1db', name: 'Study', output: 'upnp:z1db', volume: { db: -20, muted: false } };
      const z2Db = { ...z2, id: 'z2db', name: 'Hall', output: 'upnp:z2db', volume: { db: -30, muted: false } };
      const grpDb = makeZone('group:z1db+z2db', 'Study + Hall', 'group:upnp:z1db+upnp:z2db', 'playing', makeSong(1, 'Main Song'), { db: -25, muted: false });
      zonesNow = [z1, z2, grp, alongGrp, z1Db, z2Db, grpDb];
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 11, boot: 'bfix2', library_rev: 0, zones: zonesNow }));
      await fx.go(page, '/zones');
      await page.waitForSelector('.zone-card[data-zcard="group:z1+z2"]');
      const beforeM3 = volCalls.length;
      await page.evaluate(() => document.querySelector('[data-zsel="group:z1+z2"]').click());
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) .np-vol [data-volstep="1"]');
      await page.click('.np-vol [data-volstep="1"]');
      await until(() => volCalls.length >= beforeM3 + 2, 1500);
      const m3Calls = volCalls.slice(beforeM3);
      check(m3Calls.some((c) => c.zid === 'z1' && c.body?.volume?.percent === 26) && m3Calls.some((c) => c.zid === 'z2' && c.body?.volume?.percent === 56),
        `M3 [${ENGINE}]: listener group + steps individual members instead of setting single absolute group level (${JSON.stringify(m3Calls)})`);
      await page.click('#npzone');
      await page.waitForSelector('#zonepop [data-zone="group:z1db+z2db"]');
      await page.click('#zonepop [data-zone="group:z1db+z2db"]');
      const dbGroupState = await page.evaluate(() => {
        const s = document.querySelector('#npvol');
        const txt = document.querySelector('#nowplaying [data-vollevel]')?.textContent || '';
        return { min: s?.min, max: s?.max, val: s?.value, txt };
      });
      check(dbGroupState.min === '-60' && dbGroupState.max === '0' && dbGroupState.val === '-25' && dbGroupState.txt === '-25 dB',
        `M3 [${ENGINE}]: listener dB group derives valid -25 dB level without NaN (${JSON.stringify(dbGroupState)})`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });

      // a9: Optimistic bar toggle on /zones updates card Play/Pause immediately
      await page.click('[data-zsel="z1"]');
      await page.click('#toggle');
      const cardBtnTitle = await page.evaluate(() => document.querySelector('[data-zcard="z1"] [data-zt="toggle"]')?.title);
      check(cardBtnTitle === 'Play', `a9 [${ENGINE}]: optimistic bar Pause redraws /zones card to Play immediately (${cardBtnTitle})`);

      // L1 + M2 touch guard on [data-zvol]: pan-y touchAction + trailing synthetic input/change after pointerup blocked
      const z1SliderTa = await page.evaluate(() => getComputedStyle(document.querySelector('[data-zcard="z1"] [data-zvol="z1"]')).touchAction);
      const beforeZvolTap = volCalls.length;
      const zvolValAfterTap = await page.evaluate(() => {
        const s = document.querySelector('[data-zcard="z1"] [data-zvol="z1"]');
        const r = s.getBoundingClientRect();
        s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 12, isPrimary: true, clientX: r.left + r.width * 0.95, clientY: r.top + r.height / 2 }));
        s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 12, isPrimary: true, clientX: r.left + r.width * 0.95, clientY: r.top + r.height / 2 }));
        s.value = '95';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return Number(s.value);
      });
      check(z1SliderTa === 'pan-y' && zvolValAfterTap === 25 && volCalls.length === beforeZvolTap,
        `L1 [${ENGINE}]: [data-zvol] keeps touch-action: pan-y (${z1SliderTa}) while blocking post-pointerup track tap jump (val=${zvolValAfterTap})`);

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
      zonesNow = [z2];
      await fx.go(page, '/queue');
      wsSock.send(JSON.stringify({ type: 'snapshot', seq: 3, boot: 'bfix2', library_rev: 0, zones: zonesNow }));
      await sleep(120);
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
      const { context, page } = await fx.create(browser, 390, { mobile: true, zone: 'gone-room' });
      await context.addInitScript(() => {
        localStorage.removeItem('pm.zonePicked');
        localStorage.setItem('pm.zone', 'gone-room');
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
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Gone Room'), 2000);
      await page.waitForSelector('#toggle', { state: 'visible' });
      await page.click('#toggle');
      await sleep(50);
      if (wsSock) wsSock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'ba5', library_rev: 0, zones: [z2] }));
      if (releaseZ) releaseZ();
      await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen'), 2500);
      await sleep(200);
      check(trHits === 0, `a5 [${ENGINE}]: press on empty-title cached bar refuses cleanly when zone changed before /zones arrived (hits=${trHits})`);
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
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
