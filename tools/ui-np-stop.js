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

// Each draw of Now playing (it sets the overlay's contents whole) counted, and whether one said "Nothing playing";
// `songInEvent`: the last draw with a song came in the task of a zone event (not on a later tick)
const watchDraws = (page) => page.evaluate(() => {
  if (window.__npObs) window.__npObs.disconnect();
  const ov = document.querySelector('#nowplaying'); window.__npDraws = { n: 0, idle: 0, songInEvent: null };
  window.__npObs = new MutationObserver((recs) => { if (recs.some((r) => r.target === ov && r.type === 'childList')) { window.__npDraws.n++; if (ov.querySelector('.empty h3')) window.__npDraws.idle++; if (ov.querySelector('.np-titles h1')) window.__npDraws.songInEvent = !!window.__inZoneEvent; } });
  window.__npObs.observe(ov, { childList: true });
});
const draws = (page) => page.evaluate(() => window.__npDraws);
// (marks the task in which the page handles a zone event: set before the app's onmessage, cleared after it)
const tagZoneEvents = (context) => context.addInitScript(() => {
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...a) { super(...a); this.addEventListener('message', (m) => { if (/"type":"zone"/.test(String(m.data))) { window.__inZoneEvent = true; setTimeout(() => { window.__inZoneEvent = false; }, 0); } }); }
  };
});
const toastNow = (page) => page.evaluate(() => { const t = document.querySelector('#toast'); return t && t.classList.contains('show') ? t.textContent.trim() : ''; });

const run = async (browser, width) => {
  const zones = [kitchen()];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  await tagZoneEvents(context);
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

    // Play again: the same song from the same queue comes back, drawn on the event itself
    await watchDraws(page);
    zone({ transport: 'playing' });
    const s3 = await until(async () => { const v = await shown(page); return v.title ? v : null; }, 1500) || await shown(page);
    const d3 = await draws(page);
    check(s3.open && s3.title === fx.track.title && !s3.idle && d3.songInEvent === true, `${width}: played again, Now playing shows the song again at once, not on a later tick ${say({ s3, d3 })}`);
    await page.screenshot({ path: path.join(SHOTS, `np-played-again-${width}.png`) });

    // Now playing opened while the zone is stopped ("Nothing playing"), then Play: the song comes in
    zone({ transport: 'stopped', now_playing: null });
    await sleep(300);
    await page.click('#npclose');
    await page.waitForSelector('#nowplaying', { state: 'hidden', timeout: 3000 });
    await page.locator('#np').click();
    const s4 = await until(async () => { const v = await shown(page); return v.open && v.idle ? v : null; }, 2000) || await shown(page);
    check(s4.open && s4.idle === 'Nothing playing on Kitchen', `${width}: opened while stopped, Now playing says nothing is playing ${say(s4)}`);
    await watchDraws(page);
    zone({ transport: 'playing' });
    const s5 = await until(async () => { const v = await shown(page); return v.title ? v : null; }, 1500) || await shown(page);
    const d5 = await draws(page);
    check(s5.open && s5.title === fx.track.title && !s5.idle && s5.seek && d5.songInEvent === true, `${width}: Play from there, Now playing shows the song at the event, not "Nothing playing" or on a later tick ${say({ s5, d5 })}`);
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

// Up next open on a phone, another app replaces the queue: a row of the old queue tapped while the new
// song opens plays nothing (its song is gone; the old index would be another song of the new queue)
// and says so, keeping that Up next until the new song comes. A row tapped with the queue as drawn plays
// its song at its place, also the second of a song queued twice under one id (as on this device).
const songB = item(11, 'Song B'); const songC = item(12, 'Song C'); const songD = item(13, 'Song D');
const rowTap = async (browser, width) => {
  const q0 = [song, songB, songC, songB, songD];
  const zones = [kitchen({ queue: q0 })];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: q0 }, '/zones/kitchen/transport': { body: kitchen({ queue: q0 }) } } });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  const zone = (over) => sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen(over) }));
  const plays = (from) => state.hits.slice(from).filter((h) => h.v === '/zones/kitchen/transport' && h.m === 'POST').map((h) => JSON.parse(h.body || '{}'));
  const tag = `${width} Up next row`;
  try {
    await fx.go(page, '/albums');
    await page.waitForSelector('#np .np-art', { timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.click('.np-dock [data-npsheet="queue"]');
    await page.waitForSelector('#nowplaying .np-bsheet:not([hidden]) .np-qitem', { timeout: 3000 });
    await page.waitForTimeout(400);
    // the queue as drawn: the second Song B plays at its place (index 3), not at the first one's
    let from = state.hits.length;
    await page.locator('.np-qitem', { hasText: 'Song B' }).nth(1).click();
    const p0 = await until(async () => plays(from).length ? plays(from) : null, 1500) || [];
    check(p0.length === 1 && p0[0].action === 'play' && p0[0].index === 3, `${tag}: a row plays its song where it is in the queue, the second copy of a song queued twice too ${say(p0)}`);
    zone({ now_playing: np(songB), queue: q0, queue_index: 3 });
    await until(async () => (await shown(page)).title === 'Song B', 1500);
    await page.waitForSelector('#nowplaying .np-bsheet:not([hidden]) .np-qitem', { timeout: 3000 });
    await sleep(700);
    // another app replaces the queue (all new songs, new ids); its first song is still opening
    const nq = [21, 22, 23, 24, 25].map((k) => item(k, `New ${k}`));
    state.fixtures['/zones/kitchen/queue'] = { body: nq };
    zone({ transport: 'stopped', now_playing: null, queue: nq, queue_index: 0, queue_version: 2 });
    await sleep(500);
    const held = await page.evaluate(() => !!document.querySelector('#nowplaying .np-bsheet:not([hidden]) .np-qitem'));
    from = state.hits.length;
    const row = page.locator('.np-qitem', { hasText: 'Song D' });
    const had = await row.count();
    if (had) await row.click();
    await sleep(600);
    const p1 = plays(from); const t1 = await toastNow(page);
    check(held && had === 1, `${tag}: Up next with the old queue is still open while the new song opens ${say({ held, had })}`);
    check(p1.length === 0, `${tag}: a row of the old queue tapped then plays nothing (not another song at its old place) ${say(p1)}`);
    check(/queue has changed/.test(t1), `${tag}: it says the queue has changed ${say(t1)}`);
    const kept = await shown(page); const sheetKept = await page.evaluate(() => !!document.querySelector('#nowplaying .np-bsheet:not([hidden])'));
    check(!kept.idle && sheetKept, `${tag}: …and keeps Up next while the new song opens, no "Nothing playing" ${say({ kept, sheetKept })}`);
    await page.screenshot({ path: path.join(SHOTS, `np-row-gone-${width}.png`) });
    zone({ transport: 'playing', now_playing: np(nq[0]), queue: nq, queue_index: 0, queue_version: 2 });
    const k2 = await until(async () => { const v = await shown(page); return v.title === 'New 21' ? v : null; }, 1500) || await shown(page);
    check(k2.title === 'New 21', `${tag}: then the new song comes in ${say(k2)}`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

// A failed replace whose error text is the one the zone already had: the error event says it is new,
// so "Nothing playing" comes with it, not after the 10 s wait
const sameError = async (browser, width) => {
  const zones = [kitchen({ error: 'Could not open Third Song' })];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  const zone = (over) => sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen({ error: 'Could not open Third Song', ...over }) }));
  const tag = `${width} same error`;
  try {
    await fx.go(page, '/albums');
    await page.waitForSelector('#np .np-art', { timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.waitForTimeout(300);
    const song3 = item(3, 'Third Song');
    for (const errFirst of [false, true]) {
      if (errFirst) { zone({ transport: 'playing', now_playing: np(song), queue: [song], queue_index: 0, queue_version: 4 }); await until(async () => (await shown(page)).title === fx.track.title, 1500); await sleep(2500); }
      const qv = errFirst ? 5 : 3;
      state.fixtures['/zones/kitchen/queue'] = { body: [song3] };
      const err = () => sock.ws.send(JSON.stringify({ type: 'zone_event', zone: 'kitchen', event: { type: 'error', message: 'Could not open Third Song' } }));
      if (errFirst) err();
      zone({ transport: 'stopped', now_playing: null, queue: [song3], queue_index: 0, queue_version: qv });
      if (!errFirst) { await sleep(500); err(); }
      const f1 = await until(async () => { const v = await shown(page); return v.idle ? v : null; }, 1500) || await shown(page);
      check(f1.idle === 'Nothing playing on Kitchen', `${tag}${errFirst ? ' (error event first)' : ''}: a replace failing with the zone's earlier error says "Nothing playing" at the error ${say(f1)}`);
    }
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

// The seek bar and synced lyric lines of the song held while a queue replace's new song opens send
// no seek: the node would apply it to the new song once it opens, starting it at the old one's place.
// With the song playing, both seek as before.
const lyrics = { synced: true, source: 'file', lines: Array.from({ length: 12 }, (_, i) => ({ ms: i * 10000, text: `Line ${i + 1} of the song` })) };
const seekHold = async (browser, width) => {
  const zones = [kitchen()];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue }, '/zones/kitchen/transport': { body: kitchen() }, '/library/tracks/1/lyrics': { body: lyrics } } });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  const zone = (over) => sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen(over) }));
  const seeks = (from) => state.hits.slice(from).filter((h) => h.v === '/zones/kitchen/transport' && h.m === 'POST').map((h) => JSON.parse(h.body || '{}')).filter((b) => b.action === 'seek');
  const drag = () => page.evaluate(() => { const sk = document.querySelector('#npseek'); sk.value = '500'; sk.dispatchEvent(new Event('input', { bubbles: true })); sk.dispatchEvent(new Event('change', { bubbles: true })); });
  const tapLine = () => page.locator('#nplyrics .lyric-line[data-ms]').nth(6).click();
  const tag = `${width} seek while held`;
  try {
    await fx.go(page, '/albums');
    await page.waitForSelector('#np .np-art', { timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.locator('#nowplaying [data-npsheet="lyrics"]:visible').first().click();
    await page.waitForSelector('#nplyrics .lyric-line[data-ms]', { timeout: 3000 });
    await page.waitForTimeout(400);
    // the song playing: the seek bar and a lyric line seek it
    let from = state.hits.length;
    await drag(); await tapLine();
    const s0 = await until(async () => seeks(from).length >= 2 ? seeks(from) : null, 1500) || seeks(from);
    check(s0.length === 2 && s0[0].position_ms === 120000 && s0[1].position_ms === 60000, `${tag}: with the song playing, the seek bar and a lyric line seek it ${say(s0)}`);
    await sleep(700);
    // another app replaces the queue; its new song is still opening, the old one stays drawn
    state.fixtures['/zones/kitchen/queue'] = { body: [song2] };
    zone({ transport: 'stopped', now_playing: null, queue: [song2], queue_index: 0, queue_version: 2 });
    await sleep(500);
    const held = await shown(page);
    const lines = await page.locator('#nplyrics .lyric-line[data-ms]').count();
    from = state.hits.length;
    await drag(); await tapLine();
    await sleep(600);
    const s1 = seeks(from);
    const thumb = await page.evaluate(() => { const sk = document.querySelector('#npseek'); return { value: sk.value, pos: document.querySelector('#nppos').textContent.trim() }; });
    check(held.title === fx.track.title && held.seek && lines > 6, `${tag}: the old song, its seek bar and lyrics are still drawn while the new song opens ${say({ held, lines })}`);
    check(s1.length === 0, `${tag}: the seek bar dragged and a lyric line tapped then send no seek (it would land on the new song) ${say(s1)}`);
    check(thumb.value !== '500' && thumb.pos !== '2:00', `${tag}: …and the seek bar's thumb and time go back, not left where it was dropped ${say(thumb)}`);
    await page.screenshot({ path: path.join(SHOTS, `np-seek-held-${width}.png`) });
    const kept = await shown(page);
    check(kept.title === fx.track.title && !kept.idle, `${tag}: …and Now playing keeps the old song until the new one comes ${say(kept)}`);
    zone({ transport: 'playing', now_playing: np(song2), queue: [song2], queue_index: 0, queue_version: 2 });
    const k2 = await until(async () => { const v = await shown(page); return v.title === 'Second Song' ? v : null; }, 1500) || await shown(page);
    from = state.hits.length;
    await drag();
    const s2 = await until(async () => seeks(from).length ? seeks(from) : null, 1500) || seeks(from);
    check(k2.title === 'Second Song' && s2.length === 1, `${tag}: the new song come in, its seek bar seeks it ${say({ title: k2.title, s2 })}`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

// Now playing open on Kitchen's Up next, another zone picked from its zone chip: a row tapped before
// Now playing is drawn for the new zone plays nothing there (queue item ids are each zone's own, so the
// row's id can be another song in the new zone's queue); Now playing is drawn for the new zone
const zoneSwitchRow = async (browser, width) => {
  const kq = [song, songB, songC, songD];
  const dq = [item(1, 'Den One'), item(11, 'Den Two'), item(12, 'Den Three'), item(13, 'Den Four')];
  const den = { ...kitchen({ queue: dq, now_playing: np(dq[0]) }), id: 'den', name: 'Den', output: 'upnp:den' };
  const zones = [kitchen({ queue: kq }), den];
  const outs = [...outputs, { id: 'upnp:den', name: 'Den', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], delay: (v) => (v === '/zones/den/queue' ? 2500 : 0), fixtures: { '/zones': { body: zones }, '/outputs': { body: outs }, '/zones/kitchen/queue': { body: kq }, '/zones/den/queue': { body: dq }, '/zones/den/transport': { body: den }, '/zones/kitchen/transport': { body: zones[0] } } });
  await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  const plays = (from) => state.hits.slice(from).filter((h) => /^\/zones\/[^/]+\/transport$/.test(h.v) && h.m === 'POST').map((h) => ({ zone: h.v.split('/')[2], ...JSON.parse(h.body || '{}') }));
  const tag = `${width} zone switch`;
  try {
    await fx.go(page, '/albums');
    await page.waitForSelector('#np .np-art', { timeout: 8000 });
    await page.waitForTimeout(300);
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.locator('#nowplaying [data-npsheet="queue"]:visible').first().click();
    await page.waitForSelector('#nowplaying .np-qitem', { timeout: 3000 });
    await page.waitForTimeout(400);
    await page.click('#npzone');
    await page.waitForSelector('#zonepop [data-zone="den"]', { timeout: 3000 });
    const from = state.hits.length;
    // (the pick and the tap in one task: before any redraw for Den)
    const tapped = await page.evaluate(() => { document.querySelector('#zonepop [data-zone="den"]').click(); const r = [...document.querySelectorAll('#nowplaying .np-qitem')].find((b) => /Song B/.test(b.textContent)); if (r) r.click(); return !!r; });
    await sleep(600);
    const p = plays(from); const s = await shown(page);
    check(tapped, `${tag}: Kitchen's Up next row is still there right after Den is picked ${say(tapped)}`);
    check(p.length === 0, `${tag}: that row plays nothing on Den (its id is another song there) ${say(p)}`);
    check(s.title === 'Den One', `${tag}: Now playing is drawn for Den ${say(s)}`);
    await page.screenshot({ path: path.join(SHOTS, `np-zone-switch-${width}.png`) });
    // drawn for Den before Den's queue has come: its Up next is Den's songs, not Kitchen's, and a row plays its song there
    const rows = await page.evaluate(() => [...document.querySelectorAll('#nowplaying .np-qitem .name')].map((n) => n.textContent.trim()));
    const early = state.hits.filter((h) => h.v === '/zones/den/queue').every((h) => Date.now() - h.at < 2400); // (read before Den's queue answers)
    const from2 = state.hits.length;
    const denRow = page.locator('#nowplaying .np-qitem', { hasText: 'Den Three' });
    if (await denRow.count()) await denRow.click();
    const p2 = await until(async () => plays(from2).length ? plays(from2) : null, 1500) || plays(from2);
    check(early && say(rows) === say(['Den Two', 'Den Three', 'Den Four']), `${tag}: before Den's queue has come, Up next lists Den's songs, not Kitchen's ${say({ rows, early })}`);
    check(p2.length === 1 && p2[0].zone === 'den' && p2[0].index === 2, `${tag}: …and a row there plays its song on Den ${say(p2)}`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

// Closing a sheet over Now playing right before Now playing closes (session ends) leaves no transient history step.
const sheetCloseEnd = async (browser, width) => {
  const zones = [kitchen()];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  await context.routeWebSocket(/\/v1\/events/, (ws) => {
    ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
  });
  const tag = `${width} sheet close end`;
  try {
    await fx.go(page, '/albums');
    await page.waitForSelector('#np .np-art', { timeout: 8000 });
    await page.waitForTimeout(200);
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.click('.np-dock [data-npsheet="queue"]');
    await page.waitForSelector('#nowplaying .np-bsheet:not([hidden])', { timeout: 3000 });
    await page.waitForTimeout(250);
    await page.evaluate(() => { document.querySelector('#npgrab').click(); document.querySelector('#npclose').click(); });
    await page.waitForSelector('#nowplaying', { state: 'hidden', timeout: 3000 });
    await until(() => page.evaluate(() => !(history.state && history.state.transient)), 5000); // (two pops, one after the other)
    const st = await page.evaluate(() => history.state);
    check(!(st && st.transient), `${tag}: closing a sheet right before Now playing closes leaves no transient history entry (${JSON.stringify(st)})`);

    // Opening a page from a sheet (#npqfull) replaces Now playing's entry so one Back returns to /albums
    await page.locator('#np .np-art').click();
    await page.waitForSelector('#nowplaying:not([hidden]) .np-titles h1', { timeout: 4000 });
    await page.click('.np-dock [data-npsheet="queue"]');
    await page.waitForSelector('#npqfull', { timeout: 3000 });
    await page.click('#npqfull');
    await until(() => page.evaluate(() => location.pathname === '/queue'), 3000);
    await page.goBack();
    const backAlbums = await until(() => page.evaluate(() => location.pathname === '/albums' && !(history.state && history.state.transient)), 3000);
    check(!!backAlbums, `${tag}: Back from a page opened inside a phone sheet returns to /albums in one step (${new URL(page.url()).pathname})`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768, 412]) await run(browser, w);
    for (const w of [1280, 412]) for (const early of [false, true]) await replace(browser, w, early);
    await rowTap(browser, 412);
    await sameError(browser, 1280);
    await seekHold(browser, 1280);
    await seekHold(browser, 412);
    await zoneSwitchRow(browser, 1280);
    await sheetCloseEnd(browser, 412);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
