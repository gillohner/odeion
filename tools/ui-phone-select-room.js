// On a phone, the selection bar sits 8 px above the actual mini player and tabs even when Android
// text zoom or a growing mini player makes them taller, so the bar never covers the mini player's
// title or Play button; and the extra scroll room while selecting lives in a ::after spacer inside
// #main rather than box padding, so #main never grows past the mini player on short screens.
// Real candidate assets, isolated responses: node tools/ui-phone-select-room.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-select-room-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const r0 = (v) => (v == null ? 'none' : v.toFixed(1));
const until = async (fn, ms = 2500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 40)); }
  return null;
};

const uri = (n) => `https://musicbrainz.org/recording/00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const tracks = Array.from({ length: 14 }, (_, i) => i + 1).map((id) => ({
  ...fx.track, id, mbid: uri(id).split('/').pop(), canonical_uri: uri(id), title: `Song ${id}`
}));
const summary = { ...fx.summary, items: tracks.length };
const detail = {
  summary,
  playlist: { ...summary, items: tracks.map((t) => ({ uri: t.canonical_uri })) },
  tracks,
  entries: tracks.map((t) => ({ kind: 'track', uri: t.canonical_uri })),
  local_tracks: []
};
const fixtures = { '/playlists/c1': { body: detail } };
const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const zone = { id: 'linn', name: 'Linn', output: 'upnp:linn', transport: 'playing', queue: tracks.map((t) => ({ id: t.id, uri: `track:${t.id}`, title: t.title, artist: 'Sefa' })), queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: { item: { id: 1, uri: 'track:1', title: 'Song 1', artist: 'Sefa', duration_ms: 230000 }, index: 0, position_ms: 61000, duration_ms: 230000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } } };

const measureBar = (page) => page.evaluate(() => {
  const sb = document.querySelector('.selbar')?.getBoundingClientRect();
  const pl = document.querySelector('.player')?.getBoundingClientRect();
  const bnEl = document.querySelector('#bottomnav');
  const bn = bnEl?.getBoundingClientRect();
  const main = document.querySelector('#main')?.getBoundingClientRect();
  const hit = (q) => {
    const el = document.querySelector(q);
    if (!el || !el.getClientRects().length) return false;
    const b = el.getBoundingClientRect();
    const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return !!at && (at === el || el.contains(at));
  };
  return {
    selBottom: sb ? sb.bottom : null,
    playerTop: pl ? pl.top : null,
    navTop: bn ? bn.top : null,
    mainBottom: main ? main.bottom : null,
    titleHit: hit('.player .np-title'),
    playHit: hit('.player #toggle'),
    tabsHit: bn && bnEl.getClientRects().length ? (() => { const a = document.elementFromPoint(innerWidth / 2, bn.top + 1); return !!a && bnEl.contains(a); })() : false,
    shell: document.documentElement.dataset.shell,
    varSelbar: document.documentElement.style.getPropertyValue('--selbar'),
    varBottom: document.documentElement.style.getPropertyValue('--selbar-bottom')
  };
});

(async () => {
  const browser = await chromium.launch({
    args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements']
  });
  try {
    // 1. Android text zoom 130% and 200%, plus 100% baseline: .selbar stays 8 px above .player,
    // and the mini player's title and Play button take taps.
    for (const [w, h, zoom] of [[360, 640, 100], [320, 640, 130], [360, 640, 200], [412, 800, 200]]) {
      const at = `${w}×${h} Android text ${zoom}%`;
      const { context, page, state } = await fx.create(browser, w, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      await page.setViewportSize({ width: w, height: h });
      try {
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await fx.go(page, '/playlist/c1');
        if (zoom !== 100) {
          await page.addStyleTag({ content: `html { text-size-adjust: ${zoom}% !important; -webkit-text-size-adjust: ${zoom}% !important; }` });
        }
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
        await page.waitForSelector('.selbar');
        const m = await until(async () => {
          const v = await measureBar(page);
          return v.selBottom != null && v.playerTop != null && v.selBottom <= v.playerTop - 7 ? v : null;
        }, 1500) || await measureBar(page);
        const big = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.selbar .selcount')).fontSize));
        check(big > 13 * (zoom / 100) - 1, `${at}: the text is that size (the count at ${big} px)`);
        check(
          m.selBottom != null && m.playerTop != null && Math.abs((m.playerTop - m.selBottom) - 8) <= 1.5,
          `${at}: selection bar sits 8 px above mini player (selbar bottom ${r0(m.selBottom)}, player top ${r0(m.playerTop)})`
        );
        check(m.titleHit && m.playHit, `${at}: mini player title and Play take taps (${m.titleHit}/${m.playHit})`);
        await page.screenshot({ path: path.join(SHOTS, `zoom-${w}-t${zoom}.png`) });
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally { await context.close(); }
    }

    // 2. Mini player growing while Select is already open moves .selbar up at once.
    {
      const at = '360×640 growing mini player';
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      await page.setViewportSize({ width: 360, height: 640 });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        const m0 = await until(async () => {
          const v = await measureBar(page);
          return v.selBottom != null && Math.abs((v.playerTop - v.selBottom) - 8) <= 1.5 ? v : null;
        }, 1500) || await measureBar(page);
        check(Math.abs((m0.playerTop - m0.selBottom) - 8) <= 1.5, `${at}: initially 8 px above mini player (${r0(m0.selBottom)} vs ${r0(m0.playerTop)})`);
        await page.evaluate(() => {
          const pl = document.querySelector('.player');
          pl.style.minHeight = `${pl.offsetHeight + 28}px`;
        });
        const m1 = await until(async () => {
          const v = await measureBar(page);
          return v.playerTop < m0.playerTop - 20 && Math.abs((v.playerTop - v.selBottom) - 8) <= 1.5 ? v : null;
        }, 1500) || await measureBar(page);
        check(
          m1.playerTop < m0.playerTop - 20 && Math.abs((m1.playerTop - m1.selBottom) - 8) <= 1.5 && m1.titleHit,
          `${at}: after mini player grows, bar moves up to stay 8 px above it (${r0(m1.selBottom)} vs ${r0(m1.playerTop)}, titleHit ${m1.titleHit})`
        );
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally { await context.close(); }
    }

    // 2b. Now playing opened while selecting: the bar is out of the way (it lay on Up next, Lyrics and
    // More, its Remove under the finger), and is back 8 px above the mini player once it closes
    {
      const at = '360×640 Now playing while selecting';
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures: { ...fixtures, '/zones': { body: [zone] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: zone.queue } }, tracks, collections: [summary] });
      await page.setViewportSize({ width: 360, height: 640 });
      try {
        // (a song playing: its Now playing has the three buttons at the bottom)
        await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
        await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.evaluate(() => document.querySelector('#plsongs .selbox input').click());
        await page.click('#np');
        await page.waitForSelector('#nowplaying:not([hidden]) .np-dock'); await page.waitForTimeout(400);
        const n = await page.evaluate(() => {
          const dock = [...document.querySelectorAll('#nowplaying .np-dock button')].filter((b) => b.getClientRects().length);
          const own = (b) => { const r = b.getBoundingClientRect(); const a = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!a && (a === b || b.contains(a)); };
          const s = document.querySelector('.selbar'); const r = s.getBoundingClientRect(); const a = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { open: document.body.classList.contains('np-open'), dock: dock.length, own: dock.filter(own).length, shown: getComputedStyle(s).visibility !== 'hidden', takes: !!a && s.contains(a) };
        });
        check(n.open && !n.shown && !n.takes, `${at}: the selection's bar is not over it (shown ${n.shown}, takes taps ${n.takes})`);
        check(n.dock >= 3 && n.own === n.dock, `${at}: its bottom buttons take taps (${n.own} of ${n.dock})`);
        await page.screenshot({ path: path.join(SHOTS, 'now-playing-360.png') });
        // Pressing Escape while Now playing is open closes only Now playing, leaving selection open.
        await page.keyboard.press('Escape');
        await page.waitForSelector('#nowplaying', { state: 'hidden' });
        const vEsc = await until(async () => { const m = await measureBar(page); return m.selBottom != null && m.playerTop > 0 && Math.abs((m.playerTop - m.selBottom) - 8) <= 1.5 ? m : null; }, 1500) || await measureBar(page);
        const backEsc = await page.evaluate(() => ({ bar: !!document.querySelector('.selbar'), shown: document.querySelector('.selbar') && getComputedStyle(document.querySelector('.selbar')).visibility, count: document.querySelector('.selbar .selcount')?.textContent }));
        check(backEsc.bar && backEsc.shown === 'visible' && /^1 song/.test(backEsc.count || '') && Math.abs((vEsc.playerTop - vEsc.selBottom) - 8) <= 1.5, `${at}: Escape closes Now playing without ending selection (${r0(vEsc.selBottom)} vs ${r0(vEsc.playerTop)}, "${backEsc.count}")`);
        await page.click('#np');
        await page.waitForSelector('#nowplaying:not([hidden]) .np-dock'); await page.waitForTimeout(200);
        await page.click('#npclose');
        await page.waitForSelector('#nowplaying', { state: 'hidden' });
        const v = await until(async () => { const m = await measureBar(page); return m.selBottom != null && m.playerTop > 0 && Math.abs((m.playerTop - m.selBottom) - 8) <= 1.5 ? m : null; }, 1500) || await measureBar(page);
        const back = await page.evaluate(() => ({ shown: getComputedStyle(document.querySelector('.selbar')).visibility, count: document.querySelector('.selbar .selcount').textContent }));
        check(back.shown === 'visible' && /^1 song/.test(back.count) && Math.abs((v.playerTop - v.selBottom) - 8) <= 1.5, `${at}: closed, the bar is back 8 px above the mini player with its song (${r0(v.selBottom)} vs ${r0(v.playerTop)}, "${back.count}")`);
        // Pressing Escape on an open dialog (e.g. Tag…) or Help menu closes only that layer, leaving selection open.
        await page.click('.selbar [data-sel="tag"]');
        await page.waitForSelector('dialog[open]');
        await page.keyboard.press('Escape');
        await page.waitForSelector('dialog[open]', { state: 'detached' });
        const afterDlg = await page.evaluate(() => ({ bar: !!document.querySelector('.selbar'), count: document.querySelector('.selbar .selcount')?.textContent }));
        check(afterDlg.bar && /^1 song/.test(afterDlg.count || ''), `${at}: Escape closes Tag dialog without ending selection ("${afterDlg.count}")`);
        await page.click('.topbar .fb-help');
        await page.waitForSelector('.fb-menu');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.fb-menu', { state: 'detached' });
        const afterHelp = await page.evaluate(() => ({ bar: !!document.querySelector('.selbar'), count: document.querySelector('.selbar .selcount')?.textContent }));
        check(afterHelp.bar && /^1 song/.test(afterHelp.count || ''), `${at}: Escape closes Help menu without ending selection ("${afterHelp.count}")`);
        // Help menu open with focus moved to the page: Escape still closes only Help, keeping selection open
        await page.click('.topbar .fb-help');
        await page.waitForSelector('.fb-menu');
        await page.evaluate(() => document.querySelector('#search').focus());
        await page.keyboard.press('Escape');
        await page.waitForSelector('.fb-menu', { state: 'detached' });
        const afterHelpPage = await page.evaluate(() => ({ bar: !!document.querySelector('.selbar'), count: document.querySelector('.selbar .selcount')?.textContent }));
        check(afterHelpPage.bar && /^1 song/.test(afterHelpPage.count || ''), `${at}: Escape closes Help menu with focus on page without ending selection ("${afterHelpPage.count}")`);
        // visualViewport scroll updates --selbar-bottom too (e.g. soft keyboard pan).
        const vv = await page.evaluate(() => {
          const b0 = parseFloat(document.documentElement.style.getPropertyValue('--selbar-bottom')) || 0;
          if (!window.visualViewport) return { ok: true, b0, b1: b0 };
          Object.defineProperty(window.visualViewport, 'height', { value: 360, configurable: true });
          Object.defineProperty(window.visualViewport, 'offsetTop', { value: 0, configurable: true });
          window.visualViewport.dispatchEvent(new Event('scroll'));
          const b1 = parseFloat(document.documentElement.style.getPropertyValue('--selbar-bottom')) || 0;
          return { ok: b1 > b0 + 100, b0, b1 };
        });
        check(vv.ok, `${at}: visualViewport scroll updates --selbar-bottom (${vv.b0} → ${vv.b1})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally { await context.close(); }
    }

    // 3. Short screens while selecting: #main never grows past .player, tabs stay clickable,
    // last song scrolls clear above .selbar, and Stop selecting clears --selbar and --selbar-bottom.
    for (const [w, h] of [[360, 400], [360, 340], [360, 316], [560, 320]]) {
      const at = `${w}×${h} short screen`;
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      await page.setViewportSize({ width: w, height: h });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        const m = await until(async () => {
          const v = await measureBar(page);
          return v.selBottom != null && v.varSelbar ? v : null;
        }, 1500) || await measureBar(page);
        check(
          m.mainBottom <= m.playerTop + 0.5 && m.tabsHit,
          `${at}: #main ends at or above mini player (${r0(m.mainBottom)} <= ${r0(m.playerTop)}) and tabs take taps (${m.tabsHit})`
        );
        const end = await page.evaluate(() => {
          const main = document.querySelector('#main');
          main.scrollTo({ top: main.scrollHeight, behavior: 'instant' });
          const bar = document.querySelector('.selbar').getBoundingClientRect();
          const topBottom = document.querySelector('.topbar').getBoundingClientRect().bottom;
          const visible = [...main.children].filter((e) => e.getClientRects().length);
          const pageBottom = visible.length ? Math.max(...visible.map((e) => e.getBoundingClientRect().bottom)) : 0;
          const last = [...document.querySelectorAll('#plsongs .srow')].pop();
          if (bar.top - topBottom >= 50) last.scrollIntoView({ block: 'end', behavior: 'instant' });
          const lr = last.getBoundingClientRect();
          const box = last.querySelector('.selbox input');
          const b = box.getBoundingClientRect();
          const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
          return {
            barTop: bar.top,
            topBottom,
            pageBottom,
            lastTop: lr.top,
            lastBottom: lr.bottom,
            boxOwn: !!hit && (hit === box || hit.closest('.selbox') === box.closest('.selbox')),
          };
        });
        const fitsRow = end.barTop - end.topBottom >= 50;
        check(end.pageBottom <= end.barTop, `${at}: scrolling to end clears last visible line above bar (${r0(end.pageBottom)} <= ${r0(end.barTop)})`);
        check(end.lastBottom <= end.barTop && (w === 360 && h === 400 ? fitsRow && end.lastTop >= end.topBottom - 0.5 && end.boxOwn : !fitsRow || (end.lastTop >= end.topBottom - 0.5 && end.boxOwn)), `${at}: last song scrolls whole below top bar and above bar (${r0(end.lastTop)}..${r0(end.lastBottom)} in ${r0(end.topBottom)}..${r0(end.barTop)}, fitsRow ${fitsRow}, boxOwn ${end.boxOwn})`);
        await page.screenshot({ path: path.join(SHOTS, `short-${w}x${h}.png`) });
        await page.click('.selbar [data-sel="cancel"]');
        await page.waitForTimeout(100);
        const cleared = await page.evaluate(() => ({
          bar: !!document.querySelector('.selbar'),
          selbar: document.documentElement.style.getPropertyValue('--selbar'),
          selbarBottom: document.documentElement.style.getPropertyValue('--selbar-bottom')
        }));
        check(!cleared.bar && !cleared.selbar && !cleared.selbarBottom, `${at}: Stop selecting clears bar and vars (${JSON.stringify(cleared)})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally { await context.close(); }
    }

    // 4. Resizing phone -> desktop -> phone while selecting clears and restores --selbar-bottom.
    {
      const at = 'phone ↔ desktop resize';
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      await page.setViewportSize({ width: 360, height: 640 });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.setViewportSize({ width: 1280, height: 800 });
        const desk = await until(async () => {
          const v = await measureBar(page);
          return v.shell === 'desktop' && !v.varBottom ? v : null;
        }, 1500) || await measureBar(page);
        check(!desk.varBottom && desk.selBottom <= desk.playerTop - 10, `${at}: desktop clears --selbar-bottom and bar clears desktop player (${r0(desk.selBottom)} vs ${r0(desk.playerTop)})`);
        await page.setViewportSize({ width: 360, height: 640 });
        const back = await until(async () => {
          const v = await measureBar(page);
          return v.shell === 'phone' && v.varBottom && Math.abs((v.playerTop - v.selBottom) - 8) <= 1.5 ? v : null;
        }, 1500) || await measureBar(page);
        check(!!back.varBottom && Math.abs((back.playerTop - back.selBottom) - 8) <= 1.5, `${at}: returning to phone restores --selbar-bottom (${r0(back.selBottom)} vs ${r0(back.playerTop)})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
