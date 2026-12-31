// Motion and lyrics (TASK-ui-motion-polish-1106; owner: "scrollbars on lyrics … make it like a
// player's", "small subtle animations … a more premium feeling"). Real candidate assets on the
// fixture origin (tools/ui-fixture.js), a Linn playing a song with synced lyrics, at 360, 390, 834
// and 1440 px:
//   * the lyrics panel has no scrollbars (its scrollbar takes no width, nothing scrolls sideways) and
//     long lines wrap;
//   * synced lyrics: the current line is larger and fuller than the others, its neighbours step
//     down, and the panel keeps the current line about a third of the way down;
//   * a tap on a line seeks there; a scroll by hand holds the following off for a few seconds;
//   * Now playing: a pause settles the cover back and pops the play icon; a track change cross-fades
//     the cover (the last one fades out over the new) and slides the title in;
//   * app-wide: a fresh page rises in and its first tiles follow one after another (the 13th and
//     later don't); Play to rises in as a sheet (phone) or a popover (desktop); the mini player
//     cross-fades on a track change;
//   * under reduced motion every transition and animation is off (the motion scale is 0);
//   * every transition and animation in app.css takes a duration from the scale (design-lint);
//   * no horizontal overflow on any main page.
//   node tools/ui-motion.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'motion-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const queue = [{ id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa' }, { id: 2, uri: 'track:2', title: 'Flowing River', artist: 'Dr. Peacock, Sefa' }];
const np = { item: { id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa', album: 'Frenchcore Worldwide 02', duration_ms: 230000 }, index: 0, position_ms: 61000, duration_ms: 230000, source_format: fmt, output_format: fmt, signal_path: { stages: [{ name: 'decode', in_format: fmt, out_format: fmt, quality: 'bit_perfect', note: null }] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const zone = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
// 40 lines, 2 s apart; one of them long enough to wrap on a phone
const lyrics = { synced: true, source: 'file', lines: Array.from({ length: 40 }, (_, i) => ({ ms: i * 2000, text: i === 33 ? 'A line long enough that it has to wrap on a phone screen, and on a tablet it very nearly does as well' : `Line ${i + 1} of the song` })) };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const fixtures = { '/library/tracks/1/lyrics': { body: lyrics }, '/zones': { body: [zone] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: queue } };

const openNp = async (browser, w, h, opts = {}) => {
  const { page, context, state } = await fx.create(browser, w, { mobile: w < 600, fixtures, ...opts });
  await page.setViewportSize({ width: w, height: h });
  // The fixture's context asks for reduced motion (its suites measure end states); the motion is the
  // point here. A 1×1 cover, so the cross-fade has an image to fade
  await page.emulateMedia({ reducedMotion: opts.reduced ? 'reduce' : 'no-preference' });
  await page.route(/\/cover(\?|$)/, (r) => r.fulfill({ contentType: 'image/png', body: PNG }));
  let seq = 0;
  await context.routeWebSocket(/\/v1\/events/, (ws) => { state.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: seq++, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
  // Another state of the zone, as the node would send it
  state.send = (z) => state.ws.send(JSON.stringify({ type: 'snapshot', seq: seq++, boot: 'fixture-boot', library_rev: 0, zones: [z] }));
  await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
  await fx.go(page, '/albums'); await page.waitForSelector('#np'); await sleep(500);
  await page.click(w < 600 ? '#np' : '#npart'); await page.waitForSelector('#nowplaying:not([hidden]) .np-player'); await sleep(300);
  await page.click(w >= 600 ? '.np-sheet-tabs [data-npsheet="lyrics"]' : '.np-dock [data-npsheet="lyrics"]'); await sleep(300);
  await page.waitForSelector('#nplyrics .lyric-line.on', { timeout: 8000 }); await sleep(900);
  return { page, context, state };
};
const lyricBox = (page) => page.evaluate(() => {
  const box = document.querySelector('#nplyrics .lyric-lines'); const b = box.getBoundingClientRect();
  const on = box.querySelector('.lyric-line.on'); const lines = [...box.querySelectorAll('.lyric-line')];
  const size = (el) => { const r = el.getBoundingClientRect(); return { h: r.height, w: r.width, top: r.top - b.top, op: parseFloat(getComputedStyle(el).opacity), fs: parseFloat(getComputedStyle(el).fontSize), scale: el.getBoundingClientRect().width / el.offsetWidth }; };
  const k = lines.indexOf(on);
  return { scrollbar: box.offsetWidth - box.clientWidth, sidew: box.scrollWidth - box.clientWidth, synced: box.classList.contains('synced'), n: lines.length, k, scrollTop: box.scrollTop, maxScroll: box.scrollHeight - box.clientHeight, boxH: box.clientHeight, on: on && size(on), prev: k > 0 && size(lines[k - 1]), prev2: k > 1 && size(lines[k - 2]), far: k > 5 && size(lines[k - 5]), longWraps: lines[33].getBoundingClientRect().height > lines[0].getBoundingClientRect().height * 1.6, role: on && on.getAttribute('role') };
});
// Wheel input scrolls asynchronously. Record where it actually stopped, without moving it again.
const settledLyricsScroll = (page) => page.$eval('#nplyrics .lyric-lines', (box) => new Promise((resolve, reject) => {
  let last = box.scrollTop; let since = performance.now(); let raf;
  const timeout = setTimeout(() => { cancelAnimationFrame(raf); reject(new Error('Lyrics scrolling did not settle')); }, 2500);
  const frame = () => {
    if (!box.isConnected) { clearTimeout(timeout); reject(new Error('Lyrics replaced during wheel input')); return; }
    const now = performance.now();
    if (box.scrollTop !== last) { last = box.scrollTop; since = now; }
    if (now - since >= 120) { clearTimeout(timeout); resolve(last); } else raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
}));

(async () => {
  const browser = await chromium.launch();
  for (const [w, h] of [[360, 800], [390, 844], [834, 1112], [1440, 900]]) {
    const at = `${w}`;
    const { page, context, state } = await openNp(browser, w, h);
    const a = await lyricBox(page);
    check(a.scrollbar === 0 && a.sidew <= 0, `${at}: the lyrics panel shows no scrollbar (${a.scrollbar} px) and nothing scrolls sideways (${a.sidew})`);
    check(a.longWraps, `${at}: a long line wraps`);
    check(a.synced && a.on && a.prev && a.on.scale > 1.1 && a.prev.scale <= 1.01 && a.on.op === 1 && a.prev.op < 1 && a.prev2.op < a.prev.op && a.far.op < a.prev2.op, `${at}: the current line is larger (×${a.on && a.on.scale.toFixed(2)}) and fuller (${a.on && a.on.op}) than its neighbours (${a.prev && a.prev.op}, ${a.prev2 && a.prev2.op}, far ${a.far && a.far.op})`);
    check(a.on && a.on.top > a.boxH * 0.15 && a.on.top < a.boxH * 0.55, `${at}: the current line sits about a third of the way down the panel (${a.on && Math.round(a.on.top)} of ${a.boxH})`);
    check(a.role === 'button', `${at}: a synced line is a button (tap to play from there)`);
    await page.$eval('#nplyrics', (el) => el.scrollIntoView({ block: 'start' })); await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, `lyrics-${w}.png`) });
    // A tap on a line seeks there (the node is asked for position = the line's time)
    const hits0 = state.hits.length;
    // (a line far enough down that the phone's taller lyrics sheet can still put it at its bottom)
    const TAP = w < 600 ? 50000 : 20000;
    // (the line is put at the very bottom of the box first, outside the band the follower keeps, and
    // clicked where it is: so the follow after the seek is what moves it)
    await page.$eval(`#nplyrics .lyric-line[data-ms="${TAP}"]`, (ln) => { const box = ln.closest('.lyric-lines'); box.dataset.auto = '1'; box.scrollTop += ln.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom + 2; setTimeout(() => { delete box.dataset.auto; }, 50); });
    await sleep(120);
    const placed = await page.$eval(`#nplyrics .lyric-line[data-ms="${TAP}"]`, (ln) => { const b = ln.closest('.lyric-lines').getBoundingClientRect(); const o = ln.getBoundingClientRect(); return (o.top - b.top + o.height / 2) / b.height; });
    check(placed > 0.7, `${at}: the line to tap sits low in the box before the tap (${Math.round(placed * 100)}%)`);
    // (a real tap where the line is: its touch sets the hold the seek must end)
    const lr = await page.$eval(`#nplyrics .lyric-line[data-ms="${TAP}"]`, (ln) => { const r = ln.getBoundingClientRect(); return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 }; });
    if (w < 600) await page.touchscreen.tap(lr.x, lr.y); else await page.mouse.click(lr.x, lr.y);
    await sleep(400);
    const seek = state.hits.slice(hits0).find((x) => /\/zones\/linn\/transport|\/zones\/linn\/seek/.test(x.v) && x.body && x.body.includes(String(TAP)));
    check(!!seek, `${at}: a tap on a line asks the node to play from its time (${seek ? seek.v : 'no seek sent'})`);
    // …and once the node is there, the panel follows that line at once (the tap's own hold is over)
    state.send({ ...zone, now_playing: { ...np, position_ms: TAP + 500 } });
    await page.waitForFunction((ms) => {
      const box = document.querySelector('#nplyrics .lyric-lines');
      const on = box?.querySelector('.lyric-line.on');
      if (!on || on.dataset.ms !== String(ms) || box.dataset.auto) return false;
      const b = box.getBoundingClientRect(); const o = on.getBoundingClientRect();
      const frac = (o.top - b.top + o.height / 2) / b.height;
      return frac > 0.15 && frac < 0.55;
    }, TAP, { timeout: 8000 }).catch(() => {});
    await settledLyricsScroll(page);
    const followed = await page.evaluate(() => { const box = document.querySelector('#nplyrics .lyric-lines'); const on = box.querySelector('.lyric-line.on'); const b = box.getBoundingClientRect(); const o = on && on.getBoundingClientRect(); return { ms: on && on.dataset.ms, frac: on ? (o.top - b.top + o.height / 2) / b.height : null }; });
    check(followed.ms === String(TAP) && followed.frac != null && followed.frac > 0.15 && followed.frac < 0.55, `${at}: the tapped line is followed at once (${followed.ms}, ${followed.frac != null ? Math.round(followed.frac * 100) : '?'}% down the panel)`);
    state.send({ ...zone, now_playing: { ...np, position_ms: 61000 } });
    await page.waitForFunction(() => {
      const box = document.querySelector('#nplyrics .lyric-lines');
      const on = box?.querySelector('.on');
      if (!on || on.dataset.ms !== '60000' || on.dataset.seen !== '1' || box.dataset.auto || box.scrollTop <= 400) return false;
      const b = box.getBoundingClientRect(); const o = on.getBoundingClientRect();
      const frac = (o.top - b.top + o.height / 2) / b.height;
      return box.scrollTop >= box.scrollHeight - box.clientHeight - 2 || (frac > 0.15 && frac < 0.50);
    });
    const beforeWheel = await settledLyricsScroll(page);
    // A scroll by hand holds the following off: the box stays where the finger left it
    // (the song moves on to line 36 meanwhile). Use real input: dispatchEvent plus scrollTop = 0
    // can leave a compositor delta from the preceding smooth scroll on a busy browser.
    const wheelPoint = await page.$eval('#nplyrics .lyric-lines', (box) => { const r = box.getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; });
    await page.mouse.move(wheelPoint.x, wheelPoint.y);
    await page.mouse.wheel(0, -400);
    await page.waitForFunction((top) => document.querySelector('#nplyrics .lyric-lines').scrollTop < top, beforeWheel);
    const manualTop = await settledLyricsScroll(page);
    check(manualTop > 0 && manualTop < beforeWheel, `${at}: real wheel input moves the lyrics to an interior position (${beforeWheel} → ${manualTop})`);
    state.send({ ...zone, now_playing: { ...np, position_ms: 70000 } }); await sleep(1600);
    const held = await page.evaluate(() => ({ top: document.querySelector('#nplyrics .lyric-lines').scrollTop, on: document.querySelector('#nplyrics .lyric-line.on')?.dataset.ms }));
    check(held.top === manualTop && held.on === '70000', `${at}: after a scroll by hand the panel stays put for a while (${manualTop} → ${held.top}, the current line moved on to ${held.on})`);
    await page.screenshot({ path: path.join(SHOTS, `lyrics-held-${w}.png`) });
    await sleep(2600); state.send({ ...zone, now_playing: { ...np, position_ms: 74000 } });
    await page.waitForFunction((top) => {
      const box = document.querySelector('#nplyrics .lyric-lines');
      return box?.querySelector('.on')?.dataset.ms === '74000' && !box.dataset.auto && box.scrollTop > top && box.scrollTop >= box.scrollHeight - box.clientHeight - 1;
    }, manualTop, { timeout: 8000 }).catch(() => {});
    await settledLyricsScroll(page);
    const resumed = await lyricBox(page);
    // Line 38 of 40 cannot reach the usual third-of-panel band: following clamps at the end.
    check(resumed.scrollTop > manualTop && resumed.scrollTop === resumed.maxScroll && resumed.k === 37, `${at}: once the hold is over the panel follows again (at ${resumed.scrollTop} of ${resumed.maxScroll}, line ${resumed.k + 1})`);
    await page.screenshot({ path: path.join(SHOTS, `lyrics-resumed-${w}.png`) });
    if (w === 834) {
      // Cancelled smooth scroll (without user input) must retry on the same line instead of sticking.
      state.send({ ...zone, now_playing: { ...np, position_ms: 20500 } });
      await page.waitForFunction(() => {
        const box = document.querySelector('#nplyrics .lyric-lines');
        return box?.querySelector('.on')?.dataset.ms === '20000' && box.dataset.auto === '1';
      }, null, { timeout: 4000 });
      await page.$eval('#nplyrics .lyric-lines', (box) => { box.scrollTo({ top: box.scrollTop, behavior: 'auto' }); });
      await page.waitForFunction(() => {
        const box = document.querySelector('#nplyrics .lyric-lines');
        return box?.querySelector('.on')?.dataset.ms === '20000' && !box.dataset.auto && box.scrollTop < 400;
      }, null, { timeout: 5000 }).catch(() => {});
      await settledLyricsScroll(page);
      const retried = await lyricBox(page);
      check(retried.scrollTop < 400 && retried.k === 10, `${at}: a cancelled smooth scroll retries on the same line (at ${retried.scrollTop}, line ${retried.k + 1})`);
      // Redrawing Now playing keeps .lyric-line.on immediately (without waiting for the 500 ms tick)
      // and a same-queue snapshot skips a redundant teardown when its queue check returns.
      let releaseQueue = () => {};
      const queueGate = new Promise((r) => { releaseQueue = r; });
      let queueGets = 0;
      const countQueue = async (route) => { queueGets++; await queueGate; await route.fulfill({ contentType: 'application/json', body: JSON.stringify(queue) }); };
      await page.route('**/v1/zones/linn/queue', countQueue);
      state.send({ ...zone, now_playing: { ...np, position_ms: 61000 } });
      const immediateOn = await page.evaluate(() => {
        window.__keptLyricBox = document.querySelector('#nplyrics .lyric-lines');
        return document.querySelector('#nplyrics .lyric-line.on')?.dataset.ms;
      });
      releaseQueue();
      const qDeadline = Date.now() + 2000;
      while (queueGets < 1 && Date.now() < qDeadline) await sleep(20);
      await sleep(50);
      const keptBox = await page.evaluate(() => document.querySelector('#nplyrics .lyric-lines') === window.__keptLyricBox);
      await page.unroute('**/v1/zones/linn/queue', countQueue);
      check(immediateOn === '60000' && queueGets >= 1 && keptBox, `${at}: redraw keeps current line highlighted immediately (${immediateOn}) and same-queue snapshot keeps lyrics box (${keptBox})`);
      // A delayed queue redraw restoring scrollTop right after wheel must not extend the 4 s manual hold.
      state.send({ ...zone, now_playing: { ...np, position_ms: 61000 } });
      await page.waitForFunction(() => {
        const box = document.querySelector('#nplyrics .lyric-lines');
        const on = box?.querySelector('.on');
        if (!on || on.dataset.ms !== '60000' || on.dataset.seen !== '1' || box.dataset.auto || box.scrollTop <= 400) return false;
        const b = box.getBoundingClientRect(); const o = on.getBoundingClientRect();
        const frac = (o.top - b.top + o.height / 2) / b.height;
        return box.scrollTop >= box.scrollHeight - box.clientHeight - 2 || (frac > 0.15 && frac < 0.50);
      });
      const beforeDelay = await settledLyricsScroll(page);
      const slowQueue = async (route) => { await sleep(1000); await route.fulfill({ contentType: 'application/json', body: JSON.stringify([...queue, { id: 3, uri: 'track:3', title: 'End', artist: 'Dr. Peacock, Sefa' }]) }); };
      await page.route('**/v1/zones/linn/queue', slowQueue);
      const wheelAt = Date.now();
      await page.mouse.move(wheelPoint.x, wheelPoint.y);
      await page.mouse.wheel(0, -400);
      await page.waitForFunction((top) => document.querySelector('#nplyrics .lyric-lines').scrollTop < top, beforeDelay);
      const manualTop2 = await settledLyricsScroll(page);
      state.send({ ...zone, now_playing: { ...np, position_ms: 70000 } });
      await sleep(Math.max(0, 4050 - (Date.now() - wheelAt)));
      await page.unroute('**/v1/zones/linn/queue', slowQueue);
      state.send({ ...zone, now_playing: { ...np, position_ms: 74000 } });
      const moved = await page.waitForFunction((top) => {
        const box = document.querySelector('#nplyrics .lyric-lines');
        return box?.querySelector('.on')?.dataset.ms === '74000' && box.scrollTop > top;
      }, manualTop2, { timeout: 750 }).then(() => true, () => false);
      if (moved) {
        await page.waitForFunction(() => {
          const box = document.querySelector('#nplyrics .lyric-lines');
          return box && !box.dataset.auto && box.scrollTop >= box.scrollHeight - box.clientHeight - 1;
        }, null, { timeout: 4000 }).catch(() => {});
      }
      await settledLyricsScroll(page);
      const afterDelay = await lyricBox(page);
      check(moved && afterDelay.scrollTop > manualTop2 && afterDelay.scrollTop === afterDelay.maxScroll && afterDelay.k === 37, `${at}: a redraw restoring scrollTop does not extend the 4 s hold (at ${afterDelay.scrollTop} of ${afterDelay.maxScroll}, line ${afterDelay.k + 1})`);
    }
    // A pause: the cover settles back and the play icon pops. The pop is caught as it starts: the app
    // keeps its mark for 300 ms, so a later redraw (the queue's refresh, on a busy machine) may drop it
    // before a fixed wait is over
    state.send({ ...zone, transport: 'paused' });
    const popped = await page.waitForFunction(() => { const b = document.querySelector('#nowplaying .np-transport [data-npt="toggle"]'); return b?.getAttribute('aria-label') === 'Play' && !!b.querySelector('.ic.swap'); }, null, { timeout: 3000 }).then(() => true, () => false);
    await sleep(900);
    const paused = await page.evaluate(() => { const ov = document.querySelector('#nowplaying'); const big = ov.querySelector('.np-big'); const m = new DOMMatrix(getComputedStyle(big).transform); const b = ov.querySelector('.np-transport [data-npt="toggle"]'); return { t: ov.dataset.transport, scale: m.a, label: b.getAttribute('aria-label') }; });
    paused.swapped = popped;
    check(paused.t === 'paused' && paused.scale < 0.99 && paused.label === 'Play' && paused.swapped, `${at}: a pause settles the cover back (×${paused.scale.toFixed(2)}) and swaps the icon to Play with a pop`);
    // Under the finger the fill is where the finger is (no glide), and letting go without a change lets go of the drag
    const drag = await page.evaluate(() => { const sk = document.querySelector('#npseek'); sk.dataset.dragging = '1'; const t = getComputedStyle(sk).transitionProperty; sk.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); const bar = document.querySelector('#seek'); bar.dataset.dragging = '1'; bar.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); return new Promise((r) => setTimeout(() => r({ t, cleared: !sk.dataset.dragging, barCleared: !bar.dataset.dragging }), 20)); });
    check(drag.t === 'none' && drag.cleared && drag.barCleared, `${at}: the seek fill doesn't glide under a drag (${drag.t}) and a drag let go without a change is over, in Now playing (${drag.cleared}) and the bar (${drag.barCleared})`);
    // A deferred redraw (npNeedsRedraw set while dragging) is still flushed by a same-queue snapshot once the drag clears
    let relDragQ; let seenDragQ;
    const dragQGate = new Promise((r) => { relDragQ = r; });
    const dragQSeen = new Promise((r) => { seenDragQ = r; });
    const dragQRoute = async (route) => { seenDragQ(); await dragQGate; await route.fulfill({ contentType: 'application/json', body: JSON.stringify(queue) }); };
    await page.route('**/v1/zones/linn/queue', dragQRoute);
    await page.evaluate(() => { const sk = document.querySelector('#npseek'); if (sk) sk.dataset.dragging = '1'; });
    state.send({ ...zone, name: 'Linn Renamed', transport: 'playing', now_playing: { ...np, position_ms: 1400 } });
    await Promise.race([dragQSeen, sleep(8000).then(() => { throw new Error('GET /zones/linn/queue not seen during drag'); })]);
    await sleep(60);
    await page.evaluate(() => { const sk = document.querySelector('#npseek'); if (sk) delete sk.dataset.dragging; });
    const dragQResp = page.waitForResponse((r) => r.url().endsWith('/v1/zones/linn/queue'));
    relDragQ();
    await dragQResp;
    await page.unroute('**/v1/zones/linn/queue', dragQRoute);
    const flushedNeedsRedraw = await page.waitForFunction(() => document.querySelector('#nowplaying #npzone .np-zone-name')?.textContent?.trim() === 'Linn Renamed', null, { timeout: 1500 }).then(() => true, () => false);
    check(flushedNeedsRedraw, `${at}: same-queue snapshot flushes deferred npNeedsRedraw after seek drag clears`);
    state.send({ ...zone, transport: 'playing', now_playing: { ...np, position_ms: 1500 } });
    await page.waitForFunction(() => document.querySelector('#nowplaying')?.dataset.transport === 'playing' && document.querySelector('#nowplaying #npzone .np-zone-name')?.textContent?.trim() === 'Linn Klimax DS3', null, { timeout: 3000 });
    // A real drag on the seek bar still sends the seek (with a mouse: a phone's touch emulation gives a
    // range input no change from a synthetic mouse drag)
    if (w >= 600) {
    const sb = await page.$eval('#npseek', (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; });
    const h0 = state.hits.length;
    await page.mouse.move(sb.x + sb.w * 0.3, sb.y); await page.mouse.down(); await page.mouse.move(sb.x + sb.w * 0.6, sb.y, { steps: 5 }); await page.mouse.up(); await sleep(400);
    const dragged = state.hits.slice(h0).find((x) => /transport|seek/.test(x.v) && x.body && /seek/.test(x.body));
    const after2 = await page.$eval('#npseek', (el) => !el.dataset.dragging);
    check(!!dragged && after2, `${at}: a real drag on the seek bar sends the seek (${dragged ? dragged.v : 'none'}) and lets go (${after2})`);
    }
    // A track change: the last cover fades out over the new one, the title slides in
    const next = { ...zone, transport: 'playing', queue_index: 1, now_playing: { ...np, item: { ...np.item, id: 2, uri: 'track:2', title: 'Flowing River' }, position_ms: 1000 } };
    // (each marker lasts only its animation's length, 400-500 ms: read after a fixed sleep, a slow
    // runner's later redraw had already cleared it. So the first state each one is drawn in is
    // recorded as the render draws it, and the checks read that record)
    await page.evaluate(() => {
      const seen = window.__swapSeen = {};
      const look = () => {
        const el = document.querySelector('#np');
        if (!seen.mini && el && el.classList.contains('swap')) seen.mini = { swap: true, anim: getComputedStyle(el).animationName };
        const ov = document.querySelector('#nowplaying'); const h1 = ov && ov.querySelector('.np-titles h1');
        if (!seen.np && ov && ov.classList.contains('np-swap') && h1 && h1.textContent.trim() === 'Flowing River') {
          const prev = ov.querySelector('.np-big .np-prev');
          seen.np = { cls: true, prev: !!prev, fading: !!prev && getComputedStyle(prev).animationName === 'fadeout', title: h1.textContent.trim(), anim: getComputedStyle(ov.querySelector('.np-titles')).animationName };
        }
        if (seen.mini && seen.np) seen.obs.disconnect();
      };
      seen.obs = new MutationObserver(look); seen.obs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    });
    state.send(next);
    await page.waitForFunction(() => window.__swapSeen.mini && window.__swapSeen.np, null, { timeout: 3000 }).catch(() => {});
    const seen = await page.evaluate(() => { const s = window.__swapSeen; s.obs.disconnect(); return { mini: s.mini || { swap: false, anim: 'none seen' }, np: s.np || { cls: false, prev: false, fading: false, title: document.querySelector('#nowplaying .np-titles h1')?.textContent.trim(), anim: 'none seen' } }; });
    const mini = seen.mini;
    check(mini.swap && mini.anim === 'fadein', `${at}: the mini player cross-fades on the track change (${mini.anim})`);
    const swap = seen.np;
    await sleep(900);
    const after = await page.evaluate(() => ({ prev: !!document.querySelector('#nowplaying .np-big .np-prev'), scale: new DOMMatrix(getComputedStyle(document.querySelector('#nowplaying .np-big')).transform).a }));
    check(swap.cls && swap.title === 'Flowing River' && swap.anim === 'npslide' && swap.fading && !after.prev && after.scale > 0.99, `${at}: a track change slides the title in (${swap.anim}; np-swap ${swap.cls}, title “${swap.title}”), fades the last cover out over the new (${swap.fading}) and the cover is back at rest (×${after.scale.toFixed(2)}; old cover gone ${!after.prev})`);
    check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
    await context.close();
  }
  // A fresh page rises in, its first tiles one after another; Play to rises in
  for (const [w, h] of [[390, 844], [1440, 900]]) {
    const { page, context } = await fx.create(browser, w, { mobile: w < 600, fixtures: { ...fixtures, '/library/albums': { body: Array.from({ length: 16 }, (_, i) => ({ id: 70 + i, title: `Album ${i}`, album_artist: 'Sefa', year: 2017, tracks: 10 })) } } });
    await page.setViewportSize({ width: w, height: h }); await page.emulateMedia({ reducedMotion: 'no-preference' });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
    await fx.go(page, '/'); await page.waitForSelector('#main'); await sleep(400);
    // To Albums the way the app's own Back and links go (a fresh page, not a reload)
    await page.evaluate(() => { history.pushState({}, '', '/albums'); dispatchEvent(new PopStateEvent('popstate', { state: null })); });
    await page.waitForSelector('#main .grid .tile', { timeout: 8000 }); await sleep(80);
    const r = await page.evaluate(() => { const m = document.querySelector('#main'); const tiles = [...document.querySelectorAll('#main .grid > .tile')]; const d = (i) => tiles[i] ? getComputedStyle(tiles[i]).animationDelay : null; const a = (i) => tiles[i] ? getComputedStyle(tiles[i]).animationName : null; return { view: m.classList.contains('view-in'), anim: getComputedStyle(m).animationName, n: tiles.length, d1: d(0), d3: d(2), a3: a(2), a13: a(12) }; });
    check(r.view && r.anim === 'viewin', `${w}: a fresh page rises in (${r.anim})`);
    check(r.n >= 13 && r.a3 === 'fadein' && parseFloat(r.d3) > parseFloat(r.d1) && r.a13 === 'none', `${w}: the first tiles follow one after another (3rd ${r.d3} after the 1st ${r.d1}); the 13th doesn't move (${r.a13})`);
    await sleep(1000);
    const later = await page.evaluate(() => document.querySelector('#main').classList.contains('view-in'));
    check(!later, `${w}: the page's entrance is over after a second (so what arrives later doesn't move)`);
    // (a phone's bar has no zone button: Now playing's zone label presses it)
    if (w < 600) await page.$eval('#zonebtn', (b) => b.click()); else await page.click('#zonebtn'); await sleep(50);
    const pop = await page.evaluate(() => getComputedStyle(document.querySelector('#zonepop')).animationName);
    check(pop === (w < 600 ? 'sheetin' : 'popin-rise'), `${w}: Play to rises in (${pop})`);
    await context.close();
  }
  // Reduced motion: the scale is 0, and no element has a running transition or animation
  {
    const { page, context } = await openNp(browser, 390, 844, { reduced: true });
    await sleep(300);
    const r = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const durs = ['--dur-fast', '--dur-base', '--dur-slow'].map((k) => cs.getPropertyValue(k).trim());
      let moving = 0; for (const el of document.querySelectorAll('body *')) { const s = getComputedStyle(el); if ((s.transitionDuration.split(',').some((d) => parseFloat(d) > 0) && s.transitionProperty !== 'none') || (s.animationName !== 'none' && parseFloat(s.animationDuration) > 0)) moving++; }
      return { durs, moving };
    });
    check(r.durs.every((d) => d === '0ms' || d === '0s') && r.moving === 0, `reduced motion: the scale is 0 (${r.durs.join(' ')}) and nothing transitions or animates (${r.moving} elements)`);
    await context.close();
  }
  // The scale itself: design-lint's rule 4 (every duration from the scale)
  {
    const { execFileSync } = require('node:child_process');
    let out = ''; let ok = true;
    try { out = execFileSync(process.execPath, [path.join(__dirname, 'design-lint.js'), path.join(path.resolve(process.argv[2] || path.join(__dirname, '..')), 'crates/pm-web/static')], { encoding: 'utf8' }); } catch (e) { ok = false; out = String(e.stdout || e.message); }
    check(ok && !/raw duration/.test(out), `design-lint: every transition and animation takes its duration from the motion scale${ok ? '' : ': ' + out.split('\n').filter((l) => /raw duration/.test(l)).slice(0, 3).join(' | ')}`);
  }
  // No horizontal overflow on the main pages
  for (const [w, h] of [[360, 800], [390, 844], [834, 1112], [1440, 900]]) {
    const { page, context } = await fx.create(browser, w, { mobile: w < 600, fixtures });
    await page.setViewportSize({ width: w, height: h });
    const bad = [];
    for (const p of ['/', '/search', '/library', '/albums', '/zones', '/settings']) {
      await fx.go(page, p); await page.waitForSelector('#main'); await sleep(350);
      const o = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, main: document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth }));
      if (o.doc > 0 || o.main > 1) bad.push(`${p} (${o.doc}/${o.main})`);
    }
    check(!bad.length, `${w}: no horizontal overflow on the main pages${bad.length ? ': ' + bad.join(', ') : ''}`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
