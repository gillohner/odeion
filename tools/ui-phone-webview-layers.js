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
const longTracks = Array.from({ length: 24 }, (_, i) => ({
  id: i + 1,
  track_no: i + 1,
  uri: `https://musicbrainz.org/recording/00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  canonical_uri: `https://musicbrainz.org/recording/00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  title: `Track ${i + 1}`,
  artists: [{ id: 11, name: 'Sefa' }],
  album: { id: 7, title: 'Journey', year: 2024 },
  duration_ms: 180000,
  file: { container: 'flac', format: { kind: 'pcm', bits: 16, rate_hz: 44100, channels: 2 } },
}));
const zones = outputs.map((o, i) => ({
  id: ['living', 'kitchen', 'study'][i],
  name: o.name,
  output: o.id,
  transport: i === 0 ? 'playing' : 'stopped',
  now_playing: i === 0 ? { item: { id: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 }, position_ms: 10000, duration_ms: 240000 } : null,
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
  { id: 'c1', name: 'Evening Mix', description: 'Ambient sets', items: longTracks.length, covers: [], visibility: 'private', synced: false, layout: 'list' },
  { id: 'c2', name: 'Morning Focus', description: '', items: 2, covers: [], visibility: 'private', synced: false, layout: 'list' },
];
const fixtures = {
  '/zones': { body: zones },
  '/zones/living/queue': { body: queue },
  '/outputs': { body: outputs },
  '/playlists': { body: playlists },
  '/playlists/c1': {
    body: {
      summary: playlists[0],
      playlist: { ...playlists[0], items: longTracks.map((t) => ({ uri: t.uri })) },
      tracks: longTracks,
      entries: longTracks.map((t) => ({ kind: 'track', uri: t.uri })),
      local_tracks: [],
    },
  },
  '/playlists/c1/play-from': {
    body: {
      order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
      own_order: false,
      items: longTracks.map((t, idx) => ({ index: idx, uri: t.uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
    },
  },
  '/library/tracks': { body: { tracks: longTracks, next: null } },
  '/tags': { body: { uri: longTracks[0].uri, tags: [{ label: 'ambient', mine: true, count: 1 }] } },
  '/tags/suggestions': { body: { mine: ['ambient', 'chill'], following: [], network: [], suggested: ['electronic'], genres: [] } },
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

const inspectLibnav = async (page) => {
  await page.evaluate(() => { document.querySelector('#main').scrollTop = 500; });
  await page.waitForFunction(() => {
    const main = document.querySelector('#main');
    const ln = main && main.querySelector(':scope > .libnav');
    return main && ln && main.scrollTop >= 300 && ln.getBoundingClientRect().top <= main.getBoundingClientRect().top + 2;
  }, null, { timeout: 5000 });
  return page.evaluate(() => {
    const main = document.querySelector('#main');
    const ln = main.querySelector(':scope > .libnav');
    const chip = ln.querySelector('.chip[data-libnav="tracks"]') || ln.querySelector('.chip');
    const tr = main.querySelector('.tracks');
    const mr = main.getBoundingClientRect();
    const lnr = ln.getBoundingClientRect();
    const cr = chip.getBoundingClientRect();
    const lcs = getComputedStyle(ln);
    const bbg = getComputedStyle(document.body).backgroundColor;
    const hitX = Math.max(mr.left + 8, Math.min(cr.left + cr.width / 2, mr.right - 8));
    const hitY = Math.max(mr.top + 4, Math.min(cr.top + cr.height / 2, lnr.bottom - 4));
    const hit = document.elementFromPoint(hitX, hitY);
    return {
      trTf: tr ? getComputedStyle(tr).transform : 'none',
      pos: lcs.position,
      z: Number(lcs.zIndex),
      bgOk: lcs.backgroundColor !== 'rgba(0, 0, 0, 0)' && lcs.backgroundColor === bbg,
      sticky: lnr.top <= mr.top + 2 && lnr.bottom > mr.top + 20,
      hit: !!(hit && ln.contains(hit)),
    };
  });
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[360, false], [412, true]]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { context, page, state } = await fx.create(browser, width, { mobile: true, touch: true, zone: 'living', tracks: longTracks, fixtures });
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
        // Observe #main.view-in as soon as pageIn() adds it so a loaded runner cannot sleep past the 900 ms window.
        await context.addInitScript(() => {
          const sample = () => {
            const main = document.querySelector('#main');
            if (!main || !main.classList.contains('view-in')) return null;
            return { viewIn: true, mainTf: getComputedStyle(main).transform, at: performance.now() };
          };
          const record = () => {
            if (window.__viewInProbe?.done) return;
            const main = document.querySelector('#main');
            if (!main || !main.classList.contains('view-in')) return;
            if (!window.__viewInProbe) {
              window.__viewInProbe = { startedAt: performance.now(), early: null, mid: null, done: false };
              requestAnimationFrame(() => {
                const s = sample();
                if (s && window.__viewInProbe) window.__viewInProbe.early = s;
              });
              setTimeout(() => {
                const s = sample();
                if (window.__viewInProbe) {
                  if (s) window.__viewInProbe.mid = s;
                  window.__viewInProbe.done = true;
                }
              }, 220);
            }
          };
          new MutationObserver(record).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
        });
        await page.setViewportSize({ width, height: width === 360 ? 740 : 915 });
        await page.emulateMedia({ reducedMotion: 'no-preference' });

        // 1. Settings: opaque background across Dark -> Light -> Dark, scrolled list, and .view-in stays layered
        await fx.go(page, '/settings');
        await page.waitForSelector('.set-nav .set-tab', { timeout: 10000 });
        await page.waitForFunction(() => !!window.__viewInProbe?.done || !document.querySelector('#main')?.classList.contains('view-in'), null, { timeout: 2000 });
        const sv = await page.evaluate(() => {
          const p = window.__viewInProbe;
          const main = document.querySelector('#main');
          return (p && (p.mid || p.early)) || { viewIn: !!main?.classList.contains('view-in'), mainTf: main ? getComputedStyle(main).transform : 'none' };
        });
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
        const libnavLayer = await inspectLibnav(page);
        check(libnavLayer.pos === 'sticky' && libnavLayer.z >= 6 && libnavLayer.bgOk && libnavLayer.sticky && libnavLayer.hit, `${at} scrolled /tracks .libnav stays sticky and layers above .tracks (${JSON.stringify(libnavLayer)})`);

        // 4. Scrolled down on Album & Collection: stickyhead, .libnav, menus, dialogs, toasts, selbar, and player bar
        // still sit in the viewport and layer above .list/.tracks/.card even with translateZ(0).
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#main .srow [data-smore]', { timeout: 10000 });
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 650; });
        await page.waitForFunction(() => {
          const sh = document.querySelector('#main .stickyhead');
          return sh && !sh.hidden;
        }, null, { timeout: 5000 });
        const albLayer = await page.evaluate(() => {
          const sh = document.querySelector('#main .stickyhead');
          const main = document.querySelector('#main');
          const pl = document.querySelector('.player');
          const bn = document.querySelector('#bottomnav');
          const shr = sh.getBoundingClientRect();
          const mr = main.getBoundingClientRect();
          const plr = pl.getBoundingClientRect();
          const bnr = bn.getBoundingClientRect();
          const shHit = document.elementFromPoint(shr.left + 40, shr.top + shr.height / 2);
          const plHit = document.elementFromPoint(plr.left + 40, plr.top + plr.height / 2);
          const bnHit = document.elementFromPoint(bnr.left + 40, bnr.top + bnr.height / 2);
          return {
            shStuck: Math.abs(shr.top - mr.top) <= 2 && shr.bottom <= plr.top,
            shHit: !!(shHit && sh.contains(shHit)),
            plOk: plr.bottom <= bnr.top + 1 && !!(plHit && pl.contains(plHit)),
            bnOk: bnr.bottom <= innerHeight + 1 && !!(bnHit && bn.contains(bnHit)),
          };
        });
        check(albLayer.shStuck && albLayer.shHit, `${at} scrolled album stickyhead sits and layers above list (${JSON.stringify(albLayer)})`);
        check(albLayer.plOk && albLayer.bnOk, `${at} scrolled album player bar and bottomnav sit and layer cleanly`);

        await page.locator('#main .srow [data-smore]').nth(10).scrollIntoViewIfNeeded();
        await page.locator('#main .srow [data-smore]').nth(10).click();
        await page.waitForSelector('.popover.menu:not([hidden])', { timeout: 5000 });
        await page.waitForFunction(() => {
          const m = document.querySelector('.popover.menu');
          return m && m.getAnimations().every((a) => a.playState === 'finished');
        }, null, { timeout: 5000 });
        const menuLayer = await page.evaluate(() => {
          const m = document.querySelector('.popover.menu');
          const mr = m.getBoundingClientRect();
          const hit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + Math.min(40, mr.height / 2));
          return { inView: mr.left >= 0 && mr.right <= innerWidth + 1 && mr.top >= 0 && mr.bottom <= innerHeight + 1, hit: !!(hit && m.contains(hit)) };
        });
        check(menuLayer.inView && menuLayer.hit, `${at} scrolled row menu sits in viewport and layers on top (${JSON.stringify(menuLayer)})`);

        await page.locator('.popover.menu:not([hidden]) button', { hasText: /^Tag/ }).click();
        await page.waitForSelector('dialog.tagdialog[open]', { timeout: 5000 });
        await page.waitForFunction(() => {
          const d = document.querySelector('dialog.tagdialog[open]');
          return d && d.getAnimations().every((a) => a.playState === 'finished');
        }, null, { timeout: 5000 });
        const dlgLayer = await page.evaluate(() => {
          const d = document.querySelector('dialog.tagdialog[open]');
          const dr = d.getBoundingClientRect();
          const hit = document.elementFromPoint(dr.left + dr.width / 2, dr.top + 30);
          return { inView: dr.left >= 0 && dr.right <= innerWidth + 1 && dr.top >= 0 && dr.bottom <= innerHeight + 1, hit: !!(hit && d.contains(hit)) };
        });
        check(dlgLayer.inView && dlgLayer.hit, `${at} scrolled tag dialog sits in viewport and layers on top (${JSON.stringify(dlgLayer)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        await page.locator('#main .srow [data-smore]').nth(10).click();
        await page.waitForSelector('.popover.menu:not([hidden])', { timeout: 5000 });
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to queue' }).click();
        await page.waitForSelector('#toast.show', { timeout: 5000 });
        await page.waitForFunction(() => {
          const t = document.querySelector('#toast');
          return t && t.getAnimations().every((a) => a.playState === 'finished');
        }, null, { timeout: 5000 });
        const toastLayer = await page.evaluate(() => {
          const t = document.querySelector('#toast');
          const tr = t.getBoundingClientRect();
          const pl = document.querySelector('.player').getBoundingClientRect();
          return {
            inView: tr.left >= 0 && tr.right <= innerWidth + 1 && tr.top >= 0 && tr.bottom <= pl.top + 1,
            zOk: Number(getComputedStyle(t).zIndex) >= 65,
          };
        });
        check(toastLayer.inView && toastLayer.zOk, `${at} scrolled toast sits above player bar (${JSON.stringify(toastLayer)})`);

        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#main [data-selstart]', { timeout: 10000 });
        await page.click('#main [data-selstart]');
        await page.waitForSelector('.selbar', { timeout: 5000 });
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 650; });
        await page.waitForFunction(() => {
          const sh = document.querySelector('#main .stickyhead');
          return sh && !sh.hidden;
        }, null, { timeout: 5000 });
        const plLayer = await page.evaluate(() => {
          const sb = document.querySelector('.selbar');
          const sbr = sb.getBoundingClientRect();
          const plr = document.querySelector('.player').getBoundingClientRect();
          const sh = document.querySelector('#main .stickyhead');
          const shr = sh.getBoundingClientRect();
          const sbHit = document.elementFromPoint(sbr.left + sbr.width / 2, sbr.top + sbr.height / 2);
          const shHit = document.elementFromPoint(shr.left + 40, shr.top + shr.height / 2);
          return {
            sbOk: sbr.bottom <= plr.top + 1 && !!(sbHit && sb.contains(sbHit)),
            shHit: !!(shHit && sh.contains(shHit)),
          };
        });
        check(plLayer.sbOk && plLayer.shHit, `${at} scrolled collection selbar and stickyhead layer above .list (${JSON.stringify(plLayer)})`);
        await page.screenshot({ path: path.join(SHOTS, `scrolled-layers-${at}.png`) });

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

      // Settings > Layout > Phone on a wide (1280 px) viewport engages phone paint layers, theme background, and sticky .libnav
      await fx.go(page, '/settings');
      await page.waitForSelector('.set-nav .set-tab', { timeout: 10000 });
      await page.locator('.set-nav .set-tab', { hasText: 'This device' }).click();
      await page.waitForSelector('[data-layout-pick="phone"]', { timeout: 10000 });
      await page.locator('[data-layout-pick="phone"]').click();
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone', null, { timeout: 5000 });
      const wpDark = await inspect(page, '#set-device .set-rows');
      check(wpDark.shell === 'phone' && wpDark.mainBg !== 'rgba(0, 0, 0, 0)' && wpDark.mainBg === wpDark.bodyBg && wpDark.mainTf !== 'none' && wpDark.els.length > 0 && wpDark.els.every((e) => e.tf !== 'none'), `wide 1280 Settings > Layout > Phone enables #main/.set-rows layers and theme bg (${wpDark.shell}, ${wpDark.mainTf})`);
      await page.locator('[data-theme-pick="light"]').click();
      const wpLight = await inspect(page, '#set-device .set-rows');
      check(wpLight.theme === 'light' && wpLight.mainBg === wpLight.bodyBg && wpLight.mainBg !== 'rgba(0, 0, 0, 0)', `wide 1280 Phone layout updates #main background on theme switch (${wpLight.mainBg})`);
      await fx.go(page, '/tracks');
      await page.waitForSelector('#main .tracks', { timeout: 10000 });
      const wpTracks = await inspectLibnav(page);
      check(wpTracks.trTf !== 'none' && wpTracks.pos === 'sticky' && wpTracks.z >= 6 && wpTracks.bgOk && wpTracks.sticky && wpTracks.hit, `wide 1280 Phone layout scrolled /tracks .libnav stays sticky above .tracks (${JSON.stringify(wpTracks)})`);
      await page.screenshot({ path: path.join(SHOTS, `wide-phone-tracks.png`) });
      await fx.go(page, '/settings');
      await page.waitForSelector('.set-nav .set-tab', { timeout: 10000 });
      await page.locator('.set-nav .set-tab', { hasText: 'This device' }).click();
      await page.waitForSelector('[data-layout-pick="auto"]', { timeout: 10000 });
      await page.locator('[data-layout-pick="auto"]').click();
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop', null, { timeout: 5000 });
      const wpAuto = await inspect(page, '.set-rows');
      check(wpAuto.shell === 'desktop' && wpAuto.mainTf === 'none', `wide 1280 Layout > Automatic returns to desktop without phone transform (${wpAuto.shell}, ${wpAuto.mainTf})`);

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
