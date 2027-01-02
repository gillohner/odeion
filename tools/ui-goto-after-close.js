// fx.go opens the next page only once a closed layer's step back in the history has landed, and doesn't wait
// for a layer a test leaves open. The app's history.go is held here and let go by the test, so nothing
// depends on how fast the machine is.
//   NODE_PATH=/tmp/pw/node_modules node tools/ui-goto-after-close.js [repo]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fx = require('./ui-fixture');

let passed = 0;
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await fn()) return true; return false; };
const pathOf = (page) => new URL(page.url()).pathname;
// How often fx.go asked the page whether a step back is due: once when there is nothing to wait for
const countAsks = (page) => {
  const real = page.evaluate; let n = 0;
  page.evaluate = (...a) => { n++; return real.apply(page, a); };
  return () => { page.evaluate = real; return n; };
};

// A phone's Now playing with a song on a speaker, for its Up next sheet
const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const song = { id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 };
const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: [song], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: { item: song, index: 0, position_ms: 61000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } } };
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];
const withSong = { zone: 'kitchen', fixtures: { '/zones': { body: [kitchen] }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: [song] } } };
const playing = (context) => context.routeWebSocket(/\/v1\/events/, (ws) => {
  ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
  ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
});

// What a layer is opened and closed with (Escape, if nothing else is said), and what shows that it is open
const MENU = '.popover.menu:not([hidden])';
const LAYERS = [
  { name: 'a menu', open: async (page) => { await page.click('#main .track [data-act="more"]'); }, top: MENU },
  { name: 'a menu, the page\'s clock stopped', clock: true, open: async (page) => { await page.click('#main .track [data-act="more"]'); }, top: MENU },
  { name: 'Now playing', open: async (page) => { await page.keyboard.press('n'); }, top: '#nowplaying:not([hidden])' },
  { name: 'the shortcuts over Now playing, which stays open', open: async (page) => { await page.keyboard.press('n'); await until(() => page.locator('#nowplaying:not([hidden])').count()); await page.keyboard.press('?'); }, top: 'dialog[open]', under: '#nowplaying:not([hidden])' },
  { name: 'a phone\'s Up next sheet over Now playing, which stays open', phone: true, open: async (page) => { await page.click('#np .np-art'); await page.click('.np-dock [data-npsheet="queue"]'); }, close: (page) => page.evaluate(() => document.querySelector('#npgrab').click()), top: '#nowplaying .np-bsheet:not([hidden])', under: '#nowplaying:not([hidden])' },
];
const READY = { false: '#main .track [data-act="more"]', true: '#np .np-art' };
const start = async (browser, phone) => {
  const made = await fx.create(browser, phone ? 412 : 1280, { tracks: [fx.track], ...(phone ? withSong : {}) });
  if (phone) await playing(made.context);
  return made;
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const { name, clock, phone, open, close, top, under } of LAYERS) {
      const { context, page, state } = await start(browser, phone);
      try {
        await context.addInitScript(() => {
          const real = history.go.bind(history); const held = [];
          history.go = (d) => { if (window.__hold) held.push(d); else real(d); };
          window.__held = () => held.length;
          window.__letGo = () => { window.__hold = false; for (const d of held.splice(0)) real(d); };
        });
        if (clock) await page.clock.install();
        await fx.go(page, '/tracks');
        await page.waitForSelector(READY[!!phone]);
        await open(page);
        check(await until(() => page.locator(top).count()), `${name}: open`);
        await page.evaluate(() => { window.__hold = true; });
        if (close) await close(page); else await page.keyboard.press('Escape');
        const closed = await until(async () => !(await page.locator(top).count()) && await page.evaluate(() => window.__held() === 1));
        check(closed && (!under || await page.locator(under).count() === 1), `${name}: closed, its step back is on its way`);

        // The step back is let go 300 ms later, or as soon as the next page is asked for: that request is held
        // until the step has landed, so a page.goto that didn't wait is ended by it every time
        const seen = [];
        let letGo; const gone = new Promise((r) => { letGo = async (who) => { if (seen.includes('back')) return; seen.push(who, 'back'); await page.evaluate(() => window.__letGo()).catch(() => {}); r(); }; });
        await page.route((u) => u.origin === fx.ORIGIN && u.pathname === '/playlists', async (r) => {
          if (r.request().resourceType() !== 'document') return r.fallback();
          seen.push('asked'); await letGo('early'); await gone; await sleep(300);
          return r.fallback().catch(() => {});
        });
        const timer = setTimeout(() => letGo('waited'), 300);
        const err = await fx.go(page, '/playlists').then(() => '', (e) => e.message.split('\n')[0]);
        clearTimeout(timer);
        check(!err && seen.join(' ') === 'waited back asked' && pathOf(page) === '/playlists', `${name}: the next page is asked for once the step back has landed (${seen.join(', ')}; ${err || pathOf(page)})`);
        check(state.errors.length === 0, `${name}: no page errors (${JSON.stringify(state.errors)})`);
      } finally {
        await context.close();
      }
    }

    for (const { name, clock, phone, open, top } of LAYERS) {
      if (clock) continue;
      const { context, page } = await start(browser, phone);
      try {
        await fx.go(page, '/tracks');
        await page.waitForSelector(READY[!!phone]);
        await open(page); await until(() => page.locator(top).count());
        const entry = await page.evaluate(() => !!(history.state && history.state.transient));
        const asks = countAsks(page); await fx.go(page, '/playlists'); const n = asks();
        check(entry && n === 1 && pathOf(page) === '/playlists', `${name}, left open: no wait (asked ${n} time)`);
      } finally {
        await context.close();
      }
    }

    const { context, page, state } = await start(browser, false);
    try {
      // A step back that never lands, and a page that doesn't answer at all: page.goto is called all the same, once,
      // after the limit (a stand-in page: the app would tidy up an entry put there by hand)
      for (const [what, evaluate] of [['a step back that never lands', async () => true], ["a page that doesn't answer", () => new Promise(() => {})]]) {
        let went = 0; const t0 = Date.now();
        await Promise.race([fx.go({ isClosed: () => false, evaluate, goto: async () => { went++; } }, '/tracks'), new Promise((r) => { setTimeout(r, 20000).unref(); })]);
        const ms = Date.now() - t0;
        check(went === 1 && ms >= 1900 && ms < 10000, `${what}: page.goto is called after the limit (${went} time, ${ms} ms)`);
      }

      const blank = await context.newPage();
      await fx.go(blank, '/playlists');
      check(pathOf(blank) === '/playlists', 'from about:blank');
      await blank.close();
      check(await fx.go(blank, '/tracks').then(() => false, () => true), 'a closed page still ends the test');

      let asked = 0;
      await page.route((u) => u.origin === fx.ORIGIN && u.pathname === '/broken-nav', (r) => { asked++; return r.abort('failed'); });
      check(await fx.go(page, '/broken-nav').then(() => false, () => true) && asked === 1, `a page that fails to open still ends the test, asked for once (${asked})`);
      check(state.errors.length === 0, `no page errors (${JSON.stringify(state.errors)})`);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
