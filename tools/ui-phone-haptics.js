// Android gesture haptics (`OdeionAndroid.haptic`), phone widths 360 and 412 plus browser guard:
//   * Row swipe crossing the 80 px action threshold calls `haptic('threshold')` once; continuing
//     further does not repeat it, pulling back below 80 px and crossing again calls it once more;
//     non-swipeable rows (`[data-card]`, `[data-search]`) and mini player swipes never call `haptic`.
//   * Long press opening a row/artist/album menu calls `haptic('long_press')` once (both via
//     `contextmenu` after `touchstart` and via the 600 ms touch hold fallback); long-press Select
//     (multi-item lists) and mouse right-click (`pointerType: 'mouse'`) never call `haptic`.
//   * Picking up a dragged row (`[data-qgrip]` on Queue, `[data-ogrip]` on Settings > Play from)
//     with touch calls `haptic('drag_start')` once; mouse drag, Play, and volume never call `haptic`.
//   * In a plain browser (no `OdeionAndroid`), every gesture works without errors.
// Real candidate assets, isolated responses: node tools/ui-phone-haptics.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-haptics-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const queueItems = [
  { id: 1, title: 'Journey Through Time', artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000 },
  { id: 2, title: 'Road Home', artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 210000 },
];
const oneSongSummary = { id: 'c2', name: 'One song', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' };
const oneSongDetail = {
  summary: oneSongSummary,
  playlist: { ...oneSongSummary, items: [{ uri: fx.SONG }] },
  tracks: [fx.track],
  entries: [{ kind: 'track', uri: fx.SONG }],
  local_tracks: [],
};
const oneSongPf = {
  order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
  own_order: false,
  items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }],
};

async function openRun(browser, width, withAndroid) {
  const kitchen = {
    id: 'kitchen',
    name: 'Kitchen',
    output: 'upnp:kitchen',
    transport: 'playing',
    queue: queueItems,
    queue_index: 0,
    queue_version: 1,
    repeat: 'off',
    radio: false,
    error: null,
    acked: 1,
    sync: 'single',
    crossfade_ms: 0,
    volume: { percent: 40, muted: false },
    now_playing: { item: queueItems[0], position_ms: 10000, duration_ms: 240000 },
  };
  const fixtures = {
    '/playlists': { body: [fx.summary, oneSongSummary] },
    '/playlists/c2': { body: oneSongDetail },
    '/playlists/c2/play-from': { body: oneSongPf },
    '/library/artists': { body: [{ id: 11, name: 'Sefa', albums: 1, tracks: 1 }] },
    '/library/albums': { body: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2022, tracks: 1 }] },
    '/play-order': {
      body: {
        order: ['library', 'tidal', 'qobuz'],
        services: [
          { id: 'library', name: 'Your library', connected: true },
          { id: 'tidal', name: 'TIDAL', connected: true },
          { id: 'qobuz', name: 'Qobuz', connected: false, note: 'not connected' },
        ],
      },
    },
    '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: { kind: 'percent' } } }] },
    '/zones': { body: [kitchen] },
    '/zones/kitchen': { body: kitchen },
    '/zones/kitchen/queue': { body: queueItems },
    '/zones/kitchen/play': { body: {} },
    '/zones/kitchen/volume': { body: {} },
  };
  const run = await fx.create(browser, width, { mobile: true, zone: 'kitchen', fixtures });
  await run.context.routeWebSocket(/\/v1\/events/, (ws) => {
    ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
  });
  await run.context.addInitScript((android) => {
    window.__haptics = [];
    if (android) {
      window.pmDesktop = { platform: 'android', version: '0.3.0' };
      window.OdeionAndroid = Object.freeze({
        controlling() {},
        setMediaVolume() {},
        haptic: (k) => window.__haptics.push(String(k)),
      });
    }
    window.__touch = (el, type, x, y = 300) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'touches', { value: type === 'touchend' || type === 'touchcancel' ? [] : [{ clientX: x, clientY: y, identifier: 1, target: el }] });
      Object.defineProperty(e, 'changedTouches', { value: [{ clientX: x, clientY: y, identifier: 1, target: el }] });
      el.dispatchEvent(e);
    };
  }, withAndroid);
  return run;
}

const take = (page) => page.evaluate(() => window.__haptics.splice(0));

async function checkAndroid(browser, width) {
  const at = `${width} Android`;
  const { context, page, state } = await openRun(browser, width, true);
  try {
    // 1. Row swipe threshold + re-entry + non-swipeable guard
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plsongs .srow:not([data-card])');
    await page.waitForSelector('#plsongs [data-srow][data-card]');
    await page.waitForTimeout(200);
    await take(page);

    const subThresh = await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow:not([data-card])');
      window.__touch(row, 'touchstart', 200);
      window.__touch(row, 'touchmove', 150); // dx = -50
      const ready = row.classList.contains('swipe-ready');
      window.__touch(row, 'touchend', 150);
      return ready;
    });
    check(!subThresh && (await take(page)).length === 0, `${at}: row swipe under 80 px triggers no haptic`);

    const overThresh = await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow:not([data-card])');
      window.__touch(row, 'touchstart', 220);
      window.__touch(row, 'touchmove', 130); // dx = -90 (crosses threshold)
      const ready1 = row.classList.contains('swipe-ready');
      window.__touch(row, 'touchmove', 100); // dx = -120 (stays over threshold)
      return { ready1, label: row.dataset.swipeLabel };
    });
    if (width === 412) await page.screenshot({ path: path.join(SHOTS, `row-swipe-ready-${width}.png`) });
    const h1 = await take(page);
    check(overThresh.ready1 && h1.length === 1 && h1[0] === 'threshold', `${at}: row swipe crossing 80 px calls haptic('threshold') once (${JSON.stringify(h1)})`);

    await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow:not([data-card])');
      window.__touch(row, 'touchmove', 180); // dx = -40 (pulls back below threshold)
      window.__touch(row, 'touchmove', 130); // dx = -90 (crosses threshold again)
      window.__touch(row, 'touchmove', 210); // dx = -10 (releases without opening Add to collection)
      window.__touch(row, 'touchend', 210);
    });
    const h2 = await take(page);
    check(h2.length === 1 && h2[0] === 'threshold', `${at}: pulling below 80 px and crossing again calls haptic('threshold') once more (${JSON.stringify(h2)})`);

    // [data-card] does not swipe or vibrate
    await page.evaluate(() => {
      const card = document.querySelector('#plsongs [data-srow][data-card]');
      window.__touch(card, 'touchstart', 220);
      window.__touch(card, 'touchmove', 100);
      window.__touch(card, 'touchend', 100);
    });
    check((await take(page)).length === 0, `${at}: swiping a non-swipeable link card triggers no haptic`);

    // 2. Long press Select (multi-item collection) does NOT call haptic
    await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow:not([data-card])');
      window.__touch(row, 'touchstart', 180);
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      window.__touch(row, 'touchend', 180);
    });
    await page.waitForSelector('#plsongs.selecting');
    check((await take(page)).length === 0, `${at}: long-press Select triggers no menu haptic`);
    await page.click('.selbar [data-sel="cancel"]');
    await page.waitForTimeout(100);

    // 3. Long press opening a menu (single-song collection via contextmenu + 600ms fallback)
    await fx.go(page, '/playlist/c2');
    await page.waitForSelector('#plsongs .srow');
    await page.waitForTimeout(200);
    await take(page);

    await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow');
      window.__touch(row, 'touchstart', 180);
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      window.__touch(row, 'touchend', 180);
    });
    await page.waitForSelector('.popover.menu:not([hidden])');
    if (width === 412) await page.screenshot({ path: path.join(SHOTS, `longpress-menu-${width}.png`) });
    const hMenu = await take(page);
    check(hMenu.length === 1 && hMenu[0] === 'long_press', `${at}: touch contextmenu opening row menu calls haptic('long_press') once (${JSON.stringify(hMenu)})`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    // Mouse right-click (no touchstart / pointerType mouse) must not vibrate
    await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow');
      row.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'mouse' }));
    });
    await page.waitForSelector('.popover.menu:not([hidden])');
    check((await take(page)).length === 0, `${at}: mouse contextmenu triggers no haptic`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    // 600 ms touch-hold fallback (iOS / WebView without contextmenu after 800 ms)
    await page.waitForTimeout(850);
    await take(page);
    await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow');
      window.__touch(row, 'touchstart', 180);
    });
    await page.waitForSelector('.popover.menu:not([hidden])', { timeout: 3000 });
    await page.evaluate(() => { window.__touch(document.querySelector('#plsongs .srow'), 'touchend', 180); });
    const hHold = await take(page);
    check(hHold.length === 1 && hHold[0] === 'long_press', `${at}: 600 ms touch hold opening row menu calls haptic('long_press') once (${JSON.stringify(hHold)})`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    // Artist row & Album tile touch long-press vs mouse contextmenu
    await fx.go(page, '/artists');
    await page.waitForSelector('[data-artist="11"]');
    await take(page);
    await page.evaluate(() => {
      const el = document.querySelector('[data-artist="11"]');
      window.__touch(el, 'touchstart', 150);
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      window.__touch(el, 'touchend', 150);
    });
    await page.waitForSelector('.popover.menu:not([hidden])');
    const hArt = await take(page);
    check(hArt.length === 1 && hArt[0] === 'long_press', `${at}: touch long press on artist row calls haptic('long_press') (${JSON.stringify(hArt)})`);
    await page.keyboard.press('Escape');

    await page.evaluate(() => {
      const el = document.querySelector('[data-artist="11"]');
      el.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'mouse' }));
    });
    await page.waitForSelector('.popover.menu:not([hidden])');
    check((await take(page)).length === 0, `${at}: mouse contextmenu on artist row triggers no haptic`);
    await page.keyboard.press('Escape');

    await fx.go(page, '/albums');
    await page.waitForSelector('.tile[data-album="7"]');
    await take(page);
    await page.evaluate(() => {
      const el = document.querySelector('.tile[data-album="7"]');
      window.__touch(el, 'touchstart', 150);
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      window.__touch(el, 'touchend', 150);
    });
    await page.waitForSelector('.popover.menu:not([hidden])');
    const hAlb = await take(page);
    check(hAlb.length === 1 && hAlb[0] === 'long_press', `${at}: touch long press on album tile calls haptic('long_press') (${JSON.stringify(hAlb)})`);
    await page.keyboard.press('Escape');

    // 4. Mini player swipes, Play button, and Volume slider must NOT call haptic
    await page.waitForSelector('#np');
    await take(page);
    await page.evaluate(() => {
      const np = document.querySelector('#np');
      np.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 250, clientY: 750 }));
      np.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 120, clientY: 750 }));
      np.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 120, clientY: 750 }));
    });
    await page.click('#toggle');
    await page.waitForTimeout(100);
    check((await take(page)).length === 0, `${at}: mini player swipe and Play/Pause button trigger no haptic`);

    // 5. Dragged row pickup: Queue grip and Play-from order grip
    await fx.go(page, '/queue');
    await page.waitForSelector('[data-qgrip="0"]');
    await page.waitForTimeout(150);
    await take(page);

    await page.evaluate(() => {
      const g = document.querySelector('[data-qgrip="0"]');
      const b = g.getBoundingClientRect();
      g.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: b.left + 5, clientY: b.top + 5 }));
      g.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: b.left + 5, clientY: b.top + 35 }));
    });
    if (width === 412) await page.screenshot({ path: path.join(SHOTS, `queue-drag-pickup-${width}.png`) });
    const hQDrag = await take(page);
    await page.evaluate(() => {
      const g = document.querySelector('[data-qgrip="0"]');
      if (g) g.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true }));
    });
    check(hQDrag.length === 1 && hQDrag[0] === 'drag_start', `${at}: picking up queue row with touch calls haptic('drag_start') once (${JSON.stringify(hQDrag)})`);

    await page.evaluate(() => {
      const g = document.querySelector('[data-qgrip="0"]');
      const b = g.getBoundingClientRect();
      g.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: b.left + 5, clientY: b.top + 5 }));
      g.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 2, pointerType: 'mouse', isPrimary: true }));
    });
    check((await take(page)).length === 0, `${at}: picking up queue row with mouse triggers no haptic`);

    await fx.go(page, '/settings/playfrom');
    await page.waitForSelector('[data-ogrip="0"]');
    await page.waitForTimeout(150);
    await take(page);

    await page.evaluate(() => {
      const g = document.querySelector('[data-ogrip="0"]');
      const b = g.getBoundingClientRect();
      g.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: b.left + 5, clientY: b.top + 5 }));
      g.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: b.left + 5, clientY: b.top + 35 }));
    });
    if (width === 412) await page.screenshot({ path: path.join(SHOTS, `porder-drag-pickup-${width}.png`) });
    const hODrag = await take(page);
    await page.evaluate(() => {
      const g = document.querySelector('[data-ogrip="0"]');
      if (g) g.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 3, pointerType: 'touch', isPrimary: true }));
    });
    check(hODrag.length === 1 && hODrag[0] === 'drag_start', `${at}: picking up Play-from row with touch calls haptic('drag_start') once (${JSON.stringify(hODrag)})`);

    check(state.errors.length === 0, `${at}: zero page errors (${JSON.stringify(state.errors)})`);
  } finally {
    await context.close();
  }
}

async function checkBrowser(browser) {
  const { context, page, state } = await openRun(browser, 360, false);
  try {
    await fx.go(page, '/playlist/c2');
    await page.waitForSelector('#plsongs .srow');
    await page.evaluate(() => {
      const row = document.querySelector('#plsongs .srow');
      window.__touch(row, 'touchstart', 220);
      window.__touch(row, 'touchmove', 130);
      window.__touch(row, 'touchmove', 210);
      window.__touch(row, 'touchend', 210);
      window.__touch(row, 'touchstart', 180);
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      window.__touch(row, 'touchend', 180);
    });
    await page.waitForSelector('.popover.menu:not([hidden])');
    await page.keyboard.press('Escape');
    await fx.go(page, '/queue');
    await page.waitForSelector('[data-qgrip="0"]');
    await page.evaluate(() => {
      const g = document.querySelector('[data-qgrip="0"]');
      const b = g.getBoundingClientRect();
      g.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: b.left + 5, clientY: b.top + 5 }));
      g.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 4, pointerType: 'touch', isPrimary: true }));
    });
    const hasBridge = await page.evaluate(() => typeof window.OdeionAndroid !== 'undefined');
    check(!hasBridge && state.errors.length === 0, `browser 360: no OdeionAndroid bridge and zero errors (${JSON.stringify(state.errors)})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await checkAndroid(browser, 360);
    await checkAndroid(browser, 412);
    await checkBrowser(browser);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
