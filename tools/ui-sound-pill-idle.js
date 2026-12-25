// The player bar's Sound pill with nothing playing says "Sound", what it opens. Before, on the
// desktop bar (600 px and up) it was an empty pill with a grey dot in it under 1800 px, and a grey
// dot and a dash ("—") above: nothing said what it was. While a song plays the pill is as before
// (its source mark, the quality dot and badge; no word "Sound"). On a phone the idle pill stays
// hidden. Checked at 600/768/1024/1280/1920 px, with a files job's chip beside it at 600/1024/1280/1920,
// and at 360 px (phone).
// Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-sound-pill-idle.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'sound-pill-idle-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// What the pill shows: its visible words, whether its dot is drawn, its name, and whether it
// stays clear of the transport and seek bar in the middle
const pillState = (page) => page.evaluate(() => {
  const q = document.querySelector('#quality'); const dot = q.querySelector('.qdot');
  const r = q.getBoundingClientRect(); const c = document.querySelector('.player-center').getBoundingClientRect();
  return {
    shown: q.offsetParent !== null && r.width > 0,
    idle: q.classList.contains('idle'),
    words: q.innerText.replace(/\s+/g, ' ').trim(),
    dot: !!dot && getComputedStyle(dot).display !== 'none' && dot.getBoundingClientRect().width > 0,
    label: q.getAttribute('aria-label') || '',
    clear: r.left >= c.right - 0.5 || r.width === 0,
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
});

const song = { uri: 'tidal:track:123', title: 'Journey Through Time', artist: 'Sefa', album: 'Journey', duration_ms: 240000 };
const PLAYING = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'playing', now_playing: { item: song, index: 0, position_ms: 30000, duration_ms: 240000, signal_path: { stages: [{ name: 'Source', in_format: { sample_rate: 44100, bits: 16, channels: 2, codec: 'flac' }, out_format: { sample_rate: 44100, bits: 16, channels: 2, codec: 'pcm' }, quality: 'lossless' }] } }, queue: [song], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };

(async () => {
  const browser = await chromium.launch();
  try {
    // Nothing playing (the fixture's own zone, This browser)
    for (const w of [360, 600, 768, 1024, 1280, 1920]) {
      const { page, context, state } = await fx.create(browser, w, w < 600 ? { mobile: true } : {});
      try {
        await fx.go(page, '/');
        const s = await until(async () => { const v = await pillState(page); return v.idle ? v : null; });
        if (!s) { check(false, `${w}: the Sound pill is drawn idle`); continue; }
        if (w < 600) {
          check(!s.shown, `${w}: a phone hides the idle Sound pill, as before (${JSON.stringify(s)})`);
        } else {
          check(s.shown && s.words === 'Sound', `${w}: with nothing playing the pill says "Sound" (${JSON.stringify(s.words)})`);
          check(!s.dot, `${w}: no grey dot beside it`);
          check(/^Sound\. Nothing playing on .+\. Open the sound panel$/.test(s.label), `${w}: its name says nothing plays and what it opens (${s.label})`);
          check(s.clear && !s.overflow, `${w}: it stays clear of the transport, no sideways scroll (${JSON.stringify({ clear: s.clear, overflow: s.overflow })})`);
          // It still opens the Sound panel
          await page.click('#quality');
          const open = await until(() => page.evaluate(() => { const p = document.querySelector('#qpanel'); return p && !p.hidden; }), 3000);
          check(!!open, `${w}: pressing it opens the Sound panel`);
          await page.keyboard.press('Escape');
          if ([600, 1024, 1280, 1920].includes(w)) {
            // A files job's chip beside it: the pill still says "Sound" and still fits
            await page.evaluate(() => { const j = document.querySelector('#jobchip'); j.hidden = false; j.innerHTML = '<span class="jc-text">Scanning 3 of 12</span>'; });
            await sleep(50);
            const j = await pillState(page);
            check(j.shown && j.words === 'Sound' && !j.dot && j.clear && !j.overflow, `${w}: beside a files job's chip it still says "Sound" and fits (${JSON.stringify(j)})`);
            await page.screenshot({ path: path.join(SHOTS, `idle-job-${w}.png`) });
            await page.evaluate(() => { document.querySelector('#jobchip').hidden = true; });
          }
        }
        await page.screenshot({ path: path.join(SHOTS, `idle-${w}.png`) });
        check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // A song playing: the pill is its source mark, dot and badge (or line), no word "Sound"
    for (const w of [1280, 1920]) {
      const fixtures = { '/zones': { body: [PLAYING] }, '/zones/z1': { body: PLAYING }, '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] } };
      const { page, context, state } = await fx.create(browser, w, { fixtures });
      await context.addInitScript(() => localStorage.setItem('pm.zone', 'z1'));
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [PLAYING] })); });
      try {
        await fx.go(page, '/');
        const s = await until(async () => { const v = await pillState(page); return v.shown && !v.idle && /Journey/.test(await page.evaluate(() => document.querySelector('#np').textContent)) ? v : null; });
        check(!!s && !/\bSound\b/.test(s.words) && s.dot, `${w} playing: the pill shows the quality dot, not the word "Sound" (${JSON.stringify(s)})`);
        await page.screenshot({ path: path.join(SHOTS, `playing-${w}.png`) });
        check(!state.errors.length, `${w} playing: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Ended group ("Pick a zone"): Sound pill aria-label says no zone selected, not "Nothing playing on this zone"
    {
      const grp = { id: 'group:z1+z2', name: 'Kitchen + Study', output: 'group:z1+z2', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
      const fixtures = { '/zones': { body: [grp] }, '/zones/group%3Az1%2Bz2': { body: grp }, '/outputs': { body: [] } };
      const { page, context, state } = await fx.create(browser, 360, { mobile: true, fixtures, zone: 'group:z1+z2' });
      let wsSock = null;
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [grp] }));
      });
      try {
        await fx.go(page, '/');
        await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen + Study'));
        wsSock.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'group:z1+z2' }));
        const s = await until(async () => { const v = await pillState(page); return /Pick a zone/.test(v.words) ? v : null; });
        check(!!s && /No zone selected/.test(s.label) && !/this zone/.test(s.label), `360 Pick a zone: Sound label says no zone selected (${s ? s.label : 'missing'})`);
        check(!state.errors.length, `360 Pick a zone: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
