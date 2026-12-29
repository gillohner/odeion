// Phone-shell Android WebView compositing regression check: phone #main gets an opaque theme
// background matching body (even across Dark <-> Light theme switches), @keyframes viewin uses
// individual `translate` so #main does not lose its translateZ(0) layer while .view-in runs, and
// #main, .zone-card, .set-nav, .set-rows, .list, .tracks and .card get their own paint layer
// (translateZ(0)), while desktop stays unforced. (Swangle tile artifacts themselves are verified in
// Android emulator screenshots.)
// Real candidate assets, isolated responses: node tools/ui-phone-webview-layers.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-webview-layers-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const outputs = [
  { id: 'upnp:living', name: 'Living room', kind: 'upnp', caps: { hw_volume: 'percent' } },
  { id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } },
  { id: 'airplay:study', name: 'Study', kind: 'airplay', caps: {} },
];
const queue = [
  { id: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 },
  { id: 2, uri: 'track:2', title: 'Road Home', artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 210000 },
];
const zones = outputs.map((o, i) => ({
  id: ['living', 'kitchen', 'study'][i],
  name: o.name,
  output: o.id,
  transport: i === 0 ? 'playing' : 'stopped',
  now_playing: null,
  queue: i === 0 ? queue : [],
  queue_index: i === 0 ? 0 : null,
  queue_version: 1,
  repeat: 'off',
  shuffle: false,
  radio: false,
  error: null,
  acked: 1,
  sync: 'single',
  crossfade_ms: 0,
  volume: o.kind === 'upnp' ? { percent: 40 + i * 20, muted: false } : null,
}));
const playlists = [
  { id: 'c1', name: 'Evening Mix', description: 'Ambient sets', items: 4, covers: [], visibility: 'private', synced: false, layout: 'list' },
  { id: 'c2', name: 'Morning Focus', description: '', items: 2, covers: [], visibility: 'private', synced: false, layout: 'list' },
];
const fixtures = {
  '/zones': { body: zones },
  '/zones/living/queue': { body: queue },
  '/outputs': { body: outputs },
  '/playlists': { body: playlists },
  '/smart': { body: [] },
};

const inspect = (page, sel) => page.evaluate((s) => {
  const main = document.querySelector('#main');
  const mcs = getComputedStyle(main);
  const bcs = getComputedStyle(document.body);
  const els = [...document.querySelectorAll(s)].filter((el) => el.getClientRects().length > 0).map((el) => {
    const r = el.getBoundingClientRect();
    return {
      tf: getComputedStyle(el).transform,
      top: r.top,
      bottom: r.bottom,
      h: r.height,
    };
  });
  return {
    shell: document.documentElement.dataset.shell,
    theme: document.documentElement.dataset.theme || '',
    bodyBg: bcs.backgroundColor,
    mainBg: mcs.backgroundColor,
    mainTf: mcs.transform,
    viewIn: main.classList.contains('view-in'),
    overflow: document.documentElement.scrollWidth - innerWidth,
    els,
  };
}, sel);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[360, false], [412, true]]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { context, page, state } = await fx.create(browser, width, { mobile: true, touch: true, zone: 'living', fixtures });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => {
          let j;
          try { j = JSON.parse(m); } catch { return; }
          if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
        });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await page.setViewportSize({ width, height: width === 360 ? 740 : 915 });
        await page.emulateMedia({ reducedMotion: 'no-preference' });

        // 1. Settings: opaque background across Dark -> Light -> Dark, scrolled list, and .view-in stays layered
        await fx.go(page, '/settings');
        await page.waitForSelector('.set-nav .set-tab', { timeout: 10000 });
        await page.waitForTimeout(350);
        const sv = await inspect(page, '.set-nav');
        check(sv.viewIn && sv.mainTf !== 'none', `${at} settings #main keeps paint layer while .view-in runs (${sv.viewIn}, ${sv.mainTf})`);
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 120; });
        await page.waitForTimeout(100);
        await page.locator('.set-nav .set-tab', { hasText: 'This device' }).click();
        await page.waitForSelector('[data-theme-pick="dark"]', { timeout: 10000 });
        await page.locator('[data-theme-pick="dark"]').click();
        const sd = await inspect(page, '#set-device .set-rows');
        check(sd.shell === 'phone' && sd.theme === 'dark', `${at} settings switches to dark theme (${sd.shell}/${sd.theme})`);
        check(sd.mainBg !== 'rgba(0, 0, 0, 0)' && sd.mainBg === sd.bodyBg, `${at} dark #main has opaque theme background (${sd.mainBg} vs body ${sd.bodyBg})`);
        check(sd.mainTf !== 'none' && sd.els.length > 0 && sd.els.every((e) => e.tf !== 'none'), `${at} dark #main and .set-rows have paint layers (${sd.mainTf})`);

        await page.locator('[data-theme-pick="light"]').click();
        await page.locator('#set-device [data-tabs-back]').click();
        await page.waitForSelector('.set-nav .set-tab', { timeout: 10000 });
        await page.waitForTimeout(150);
        const sl = await inspect(page, '.set-nav');
        check(sl.theme === 'light' && sl.mainBg === sl.bodyBg && sl.mainBg !== 'rgba(0, 0, 0, 0)', `${at} light #main background updates to match body (${sl.mainBg})`);
        check(sl.mainTf !== 'none' && sl.els.length > 0 && sl.els.every((e) => e.tf !== 'none'), `${at} light .set-nav has paint layer (${sl.els[0] && sl.els[0].tf})`);
        await page.locator('.set-nav .set-tab', { hasText: 'This device' }).click();
        await page.locator('[data-theme-pick="dark"]').click();
        await page.locator('#set-device [data-tabs-back]').click();
        await page.waitForSelector('.set-nav .set-tab', { timeout: 10000 });
        const sl2 = await inspect(page, '.set-nav');
        check(sl2.theme === 'dark' && sl2.mainBg === sl2.bodyBg && sl2.mainBg !== 'rgba(0, 0, 0, 0)', `${at} dark return #main background matches body (${sl2.mainBg})`);
        check(sl2.overflow <= 0, `${at} settings fits horizontally (${sl2.overflow})`);
        await page.screenshot({ path: path.join(SHOTS, `settings-${at}.png`) });

        // 2. Zones: all zone cards have own paint layers and do not overlap vertically when scrolled
        await fx.go(page, '/zones');
        await page.waitForSelector('#main .zone-card [data-zsel]', { timeout: 10000 });
        await page.waitForTimeout(200);
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 260; });
        await page.waitForTimeout(150);
        const z = await inspect(page, '#main .zone-card');
        let overlap = false;
        for (let i = 1; i < z.els.length; i++) {
          if (z.els[i].top < z.els[i - 1].bottom - 1) overlap = true;
        }
        check(z.els.length >= 3 && z.els.every((e) => e.tf !== 'none') && !overlap, `${at} zones cards (${z.els.length}) layered without overlap`);
        await page.screenshot({ path: path.join(SHOTS, `zones-${at}.png`) });

        // 3. Queue (.list), Library (.card), and Songs (.tracks) get own paint layers
        await fx.go(page, '/queue');
        await page.waitForSelector('#main .list', { timeout: 10000 });
        const ql = await inspect(page, '#main .list');
        check(ql.els.length > 0 && ql.els.every((e) => e.tf !== 'none'), `${at} queue .list has paint layer`);

        await fx.go(page, '/library');
        await page.waitForSelector('#main .card:not([hidden])', { timeout: 10000 });
        const hc = await inspect(page, '#main .card:not([hidden])');
        check(hc.els.length > 0 && hc.els.every((e) => e.tf !== 'none'), `${at} library .card has paint layer`);

        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .tracks', { timeout: 10000 });
        const tr = await inspect(page, '#main .tracks');
        check(tr.els.length > 0 && tr.els.every((e) => e.tf !== 'none'), `${at} songs .tracks has paint layer`);
        check(!state.errors.length, `${at} no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      } finally {
        await context.close();
      }
    }

    // Desktop stays untouched (no forced transform: translateZ(0) on desktop #main or .set-nav/.list)
    const { context, page, state } = await fx.create(browser, 1280, { zone: 'living', fixtures });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => {
        let j;
        try { j = JSON.parse(m); } catch { return; }
        if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
      });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
    });
    try {
      await fx.go(page, '/settings');
      await page.waitForSelector('.set-nav .set-tab', { timeout: 10000 });
      const d = await inspect(page, '.set-nav');
      check(d.shell === 'desktop' && d.mainTf === 'none' && d.els.every((e) => e.tf === 'none'), `desktop #main and .set-nav do not force phone paint transform (${d.shell}, ${d.mainTf})`);
      await fx.go(page, '/queue');
      await page.waitForSelector('#main .list', { timeout: 10000 });
      const dq = await inspect(page, '#main .list');
      check(dq.els.length > 0 && dq.els.every((e) => e.tf === 'none'), `desktop queue .list does not force phone paint transform`);
      check(!state.errors.length, `desktop no page errors`);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
