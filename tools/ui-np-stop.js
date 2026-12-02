// Now playing follows a node zone that stops and starts again with its queue as it was. A Stop
// (another app's: MPD, DLNA) or Next past the last song changes no queue_version, so the app fetched no queue and
// Now playing was drawn again only for a song changing to another song: it kept showing the stopped
// song, its title and seek bar, until it was closed. Now it says "Nothing playing on Kitchen" at
// once; Play again (the same song, no queue change) brings the song back, also into a Now playing
// opened while stopped (its one-second tick did that before); a pause keeps the song. The keyboard
// focus on Close stays there. Desktop 1280, the desktop layout at 768 (Now playing over
// the bar), and a phone at 412.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-np-stop.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'np-stop-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };
const say = (s) => JSON.stringify(s);

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const item = (id, title) => ({ id, uri: `track:${id}`, title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 });
const np = (it) => ({ item: it, index: 0, position_ms: 61000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } });
const song = item(1, fx.track.title);
const kitchen = (over = {}) => ({ id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: [song], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np(song), ...over });
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];

// What Now playing shows: the song's title, or its "Nothing playing" heading, and the focus
const shown = (page) => page.evaluate(() => {
  const ov = document.querySelector('#nowplaying');
  const h = ov && ov.querySelector('.np-titles h1'); const idle = ov && ov.querySelector('.empty h3');
  const a = document.activeElement;
  return { open: !!ov && !ov.hidden, title: h ? h.textContent.trim() : null, idle: idle ? idle.textContent.trim() : null, seek: !!(ov && ov.querySelector('input[type="range"]:not(#npvol)')), focus: a ? a.id || a.tagName : null, overflow: document.documentElement.scrollWidth - innerWidth };
});

const run = async (browser, width) => {
  const zones = [kitchen()];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  const zone = (over) => sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen(over) }));
  try {
    await fx.go(page, '/albums');
    await page.waitForSelector('#np .np-art', { timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.waitForTimeout(300);
    const s0 = await shown(page);
    check(s0.open && s0.title === fx.track.title, `${width}: Now playing shows the song playing on Kitchen ${say(s0)}`);
    await page.screenshot({ path: path.join(SHOTS, `np-playing-${width}.png`) });

    // A pause keeps the song (the same now_playing)
    zone({ transport: 'paused' });
    await sleep(400);
    const s1 = await shown(page);
    check(s1.title === fx.track.title && !s1.idle, `${width}: paused, Now playing keeps the song ${say(s1)}`);

    // A plain Stop: no song, the queue as it was (queue_version 1, nothing to fetch)
    await page.focus('#npclose');
    const asked = state.hits.length;
    zone({ transport: 'stopped', now_playing: null });
    const s2 = await until(async () => { const v = await shown(page); return v.idle ? v : null; }, 1500) || await shown(page);
    check(s2.open && s2.idle === 'Nothing playing on Kitchen' && !s2.title && !s2.seek, `${width}: stopped, Now playing says nothing is playing, not the stopped song ${say(s2)}`);
    check(!state.hits.slice(asked).some((h) => h.v === '/zones/kitchen/queue'), `${width}: the Stop needed no queue fetch to show it`);
    check(s2.focus === 'npclose', `${width}: the focus on Close stays on Close ${say(s2)}`);
    check(s2.overflow <= 0, `${width}: no horizontal overflow (${s2.overflow})`);
    await page.screenshot({ path: path.join(SHOTS, `np-stopped-${width}.png`) });

    // Play again: the same song from the same queue comes back
    zone({ transport: 'playing' });
    const s3 = await until(async () => { const v = await shown(page); return v.title ? v : null; }, 1500) || await shown(page);
    check(s3.open && s3.title === fx.track.title && !s3.idle, `${width}: played again, Now playing shows the song again ${say(s3)}`);
    await page.screenshot({ path: path.join(SHOTS, `np-played-again-${width}.png`) });

    // Now playing opened while the zone is stopped ("Nothing playing"), then Play: the song comes in
    zone({ transport: 'stopped', now_playing: null });
    await sleep(300);
    await page.click('#npclose');
    await page.waitForSelector('#nowplaying', { state: 'hidden', timeout: 3000 });
    await page.locator('#np').click();
    const s4 = await until(async () => { const v = await shown(page); return v.open && v.idle ? v : null; }, 2000) || await shown(page);
    check(s4.open && s4.idle === 'Nothing playing on Kitchen', `${width}: opened while stopped, Now playing says nothing is playing ${say(s4)}`);
    zone({ transport: 'playing' });
    const s5 = await until(async () => { const v = await shown(page); return v.title ? v : null; }, 1500) || await shown(page);
    check(s5.open && s5.title === fx.track.title && !s5.idle && s5.seek, `${width}: Play from there, Now playing shows the song, not "Nothing playing" ${say(s5)}`);
    check(!state.errors.length, `${width}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768, 412]) await run(browser, w);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
