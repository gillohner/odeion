// Now playing follows a node zone that stops and starts again with its queue as it was. A Stop
// (another app's: MPD, DLNA) or Next past the last song changes no queue_version, so the app fetched no queue and
// Now playing was drawn again only for a song changing to another song: it kept showing the stopped
// song, its title and seek bar, until it was closed. Now it says "Nothing playing on Kitchen" at
// once; Play again (the same song, no queue change) brings the song back, also into a Now playing
// opened while stopped (its one-second tick did that before); a pause keeps the song. The keyboard
// focus on Close stays there. Desktop 1280, the desktop layout at 768 (Now playing over
// the bar), and a phone at 412.
// A queue replace (Play from here, another app playing an album) stops and clears the zone before the
// new song opens, seconds for a streamed source: that "no song" between is no Stop, and Now playing
// keeps what it shows (on a phone its open sheet, Up next) until the new song comes, or 10 s go by
// with none (then "Nothing playing"). A pause, a new position or volume draws nothing again.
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

// Each draw of Now playing (it sets the overlay's contents whole) counted, and whether one said "Nothing playing"
const watchDraws = (page) => page.evaluate(() => {
  if (window.__npObs) window.__npObs.disconnect();
  const ov = document.querySelector('#nowplaying'); window.__npDraws = { n: 0, idle: 0 };
  window.__npObs = new MutationObserver((recs) => { if (recs.some((r) => r.target === ov && r.type === 'childList')) { window.__npDraws.n++; if (ov.querySelector('.empty h3')) window.__npDraws.idle++; } });
  window.__npObs.observe(ov, { childList: true });
});
const draws = (page) => page.evaluate(() => window.__npDraws);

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

    // A pause keeps the song (the same now_playing); it, a new position and a volume draw nothing again
    await watchDraws(page);
    zone({ transport: 'paused' });
    zone({ transport: 'paused', now_playing: { ...np(song), position_ms: 62000 } });
    zone({ transport: 'paused', now_playing: { ...np(song), position_ms: 62000 }, volume: { percent: 30, muted: false } });
    await sleep(700);
    const s1 = await shown(page);
    check(s1.title === fx.track.title && !s1.idle, `${width}: paused, Now playing keeps the song ${say(s1)}`);
    const d1 = await draws(page);
    check(d1.n === 0, `${width}: a pause, a new position and a volume draw Now playing no new time ${say(d1)}`);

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
    const s3 = await until(async () => { const v = await shown(page); return v.title ? v : null; }, 400) || await shown(page);
    check(s3.open && s3.title === fx.track.title && !s3.idle, `${width}: played again, Now playing shows the song again at once, not on a later tick ${say(s3)}`);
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
    const s5 = await until(async () => { const v = await shown(page); return v.title ? v : null; }, 400) || await shown(page);
    check(s5.open && s5.title === fx.track.title && !s5.idle && s5.seek, `${width}: Play from there, Now playing shows the song, not "Nothing playing" ${say(s5)}`);
    check(!state.errors.length, `${width}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

// A queue replace, as the node does it: Stop, the queue cleared and filled again (a new
// queue_version), then the new song once its source opens. `early`: the stopped state comes out
// before the queue is cleared (its queue_version still the old one), then the emptied queue
const song2 = item(2, 'Second Song');
const replace = async (browser, width, early) => {
  const zones = [kitchen()];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  const zone = (over) => sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen(over) }));
  const tag = `${width}${early ? ' (stop before the clear)' : ''}`;
  const phone = width < 600;
  try {
    await fx.go(page, '/albums');
    await page.waitForSelector('#np .np-art', { timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.waitForTimeout(300);
    if (phone) {
      await page.click('.np-dock [data-npsheet="queue"]');
      await page.waitForSelector('#nowplaying .np-bsheet:not([hidden])', { timeout: 3000 });
      await page.waitForTimeout(400);
    }
    await watchDraws(page);
    // (early: the Stop, then the queue emptied, then its new songs)
    const qv = early ? 3 : 2;
    if (early) { zone({ transport: 'stopped', now_playing: null }); zone({ transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 2 }); }
    state.fixtures['/zones/kitchen/queue'] = { body: [song2] };
    zone({ transport: 'stopped', now_playing: null, queue: [song2], queue_index: 0, queue_version: qv });
    await sleep(1200); // (a streamed source opening)
    const mid = await shown(page);
    const sheetMid = await page.evaluate(() => !!document.querySelector('#nowplaying .np-bsheet:not([hidden])'));
    await page.screenshot({ path: path.join(SHOTS, `np-replacing-${width}${early ? '-early' : ''}.png`) });
    zone({ transport: 'playing', now_playing: np(song2), queue: [song2], queue_index: 0, queue_version: qv });
    const s1 = await until(async () => { const v = await shown(page); return v.title === 'Second Song' ? v : null; }, 1500) || await shown(page);
    const d = await draws(page);
    check(!mid.idle && d.idle === 0, `${tag}: a queue replace never draws "Nothing playing" while the new song opens ${say({ mid, d })}`);
    check(s1.open && s1.title === 'Second Song', `${tag}: the new song comes into Now playing ${say(s1)}`);
    if (phone) {
      const sheetEnd = await page.evaluate(() => !!document.querySelector('#nowplaying .np-bsheet:not([hidden])'));
      check(sheetMid && sheetEnd, `${tag}: Up next stays open through the replace ${say({ sheetMid, sheetEnd })}`);
      await page.goBack();
      await sleep(400);
      const back = await page.evaluate(() => ({ open: !document.querySelector('#nowplaying').hidden, sheet: !!document.querySelector('#nowplaying .np-bsheet:not([hidden])') }));
      check(back.open && !back.sheet, `${tag}: back then closes Up next, Now playing stays ${say(back)}`);
    }
    await page.screenshot({ path: path.join(SHOTS, `np-replaced-${width}${early ? '-early' : ''}.png`) });
    if (width === 1280 && !early) {
      // A new queue whose song never starts (loaded stopped, or its source failed): "Nothing playing" once the node's wait is over
      state.fixtures['/zones/kitchen/queue'] = { body: [song] };
      zone({ transport: 'stopped', now_playing: null, queue: [song], queue_index: 0, queue_version: 3 });
      await sleep(1500);
      const w1 = await shown(page);
      const w2 = await until(async () => { const v = await shown(page); return v.idle ? v : null; }, 10500) || await shown(page);
      check(w1.title === 'Second Song' && w2.idle === 'Nothing playing on Kitchen', `${tag}: a new queue with no song coming says "Nothing playing" after the wait ${say({ w1: w1.title, w2: w2.idle })}`);
    }
    if (!early) {
      // A replace whose new song fails to open: "Nothing playing" as soon as the error comes, not after the wait
      zone({ transport: 'playing', now_playing: np(song), queue: [song], queue_index: 0, queue_version: 4 });
      await until(async () => (await shown(page)).title === fx.track.title, 1500);
      const song3 = item(3, 'Third Song');
      zone({ transport: 'stopped', now_playing: null, queue: [song3], queue_index: 0, queue_version: 5 });
      await sleep(500);
      const f0 = await shown(page);
      zone({ transport: 'stopped', now_playing: null, queue: [song3], queue_index: 0, queue_version: 5, error: 'Could not open Third Song' });
      const f1 = await until(async () => { const v = await shown(page); return v.idle ? v : null; }, 400) || await shown(page);
      check(f0.title === fx.track.title && f1.idle === 'Nothing playing on Kitchen', `${tag}: a replace whose song fails says "Nothing playing" at the error ${say({ f0: f0.title, f1: f1.idle })}`);
      // The queue played to its end (no song, its index gone: a new queue_version, the same songs): drawn at once, no wait
      zone({ transport: 'playing', now_playing: np(song), queue: [song], queue_index: 0, queue_version: 6 });
      await until(async () => (await shown(page)).title === fx.track.title, 1500);
      zone({ transport: 'stopped', now_playing: null, queue: [song], queue_index: null, queue_version: 7 });
      const e1 = await until(async () => { const v = await shown(page); return v.idle ? v : null; }, 1000) || await shown(page);
      check(e1.idle === 'Nothing playing on Kitchen', `${tag}: the queue played to its end says "Nothing playing" within a second ${say(e1)}`);
    }
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768, 412]) await run(browser, w);
    for (const w of [1280, 412]) for (const early of [false, true]) await replace(browser, w, early);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
