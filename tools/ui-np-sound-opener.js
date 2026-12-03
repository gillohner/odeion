// The Sound panel opened from Now playing on a phone stays open when Now playing is drawn again for
// another state, and Escape puts the keyboard focus back on the control that now holds Sound.
// With nothing playing a phone's Now playing has a Sound button (#npsound); with a song it is in
// ⋯ More (#npmore). Opened from one, the panel outlived it: a song starting (or the queue ending)
// drew the other view, and closing the panel looked for the gone button, so the focus fell to the
// page. Now the panel's opener moves to the view's own Sound control (⋯ for a song, Sound for
// nothing playing; Close where the view has neither), which also says it is expanded.
// Under 900 px on a computer "Nothing playing" brings the bar back: its Sound pill holds the panel then
// (main: Close did, while the pill showed with aria-expanded=false), and gives it back to ⋯ when a song
// starts. Sound from ⋯ opens a moment after its menu closes: a draw in that gap moves the opener too.
// From 900 px the bar shows beside Now playing and ⋯ has no Sound line: the bar's Sound pill holds the
// panel then, also when the window is made wider or narrower with it open (main: ⋯ kept it, so it said
// it was open, the pill didn't, and Escape put the focus on ⋯) and when a song starts there.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-np-sound-opener.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/np-sound-opener-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };
const say = (s) => JSON.stringify(s);

// The panel, the focus (where, seen, in which layer) and who says it is expanded
const look = (page) => page.evaluate(() => {
  const p = document.querySelector('#qpanel'); const ov = document.querySelector('#nowplaying'); const a = document.activeElement;
  return {
    panel: !!p && !p.hidden,
    focus: a && a !== document.body ? (a.id || a.tagName) : 'body',
    focusSeen: !!a && a !== document.body && a.getClientRects().length > 0,
    focusInPanel: !!p && !!a && p.contains(a),
    focusInNp: !!ov && !!a && ov.contains(a),
    idle: !!ov && /Nothing playing/.test(ov.textContent),
    song: !!document.querySelector('#nowplaying #npseek'),
    expanded: [...document.querySelectorAll('[aria-expanded="true"]')].filter((e) => e.getClientRects().length).map((e) => e.id || e.className),
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
});

// ⋯ More's Sound, by keyboard: Enter on ⋯, then the menu's Sound item
const soundFromMore = async (page) => {
  await page.evaluate(() => document.querySelector('#npmore').focus());
  await page.keyboard.press('Enter');
  const item = await until(() => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].some((b) => /^Sound/.test(b.textContent.trim()) && b.getClientRects().length)), 2000);
  if (!item) return false;
  await page.evaluate(() => { const b = [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].find((x) => /^Sound/.test(x.textContent.trim()) && x.getClientRects().length); b.focus(); });
  await page.keyboard.press('Enter');
  return !!await until(() => page.evaluate(() => { const p = document.querySelector('#qpanel'); return p && !p.hidden && p.contains(document.activeElement); }), 2000);
};

(async () => {
  const browser = await chromium.launch();

  // 1. Nothing playing, Sound opened from Now playing's Sound button by keyboard; then a song starts:
  //    the panel stays (it was asked for), ⋯ now holds it and says so, and Escape closes it with the
  //    focus on ⋯ (main: the focus fell to the page)
  for (const [w, opts] of [[412, { mobile: true }], [360, { mobile: true }], [412, { mobile: true, android: true }]]) {
    const tag = `${w}${opts.android ? ' Android app' : ''}`;
    const { context, page, state } = await fx.create(browser, w, { mobile: true });
    if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
    await page.evaluate(() => document.querySelector('#np').click());
    await page.waitForSelector('#nowplaying:not([hidden]) #npsound'); await sleep(250);
    await page.evaluate(() => document.querySelector('#npsound').focus());
    await page.keyboard.press('Enter');
    const open = await until(async () => { const v = await look(page); return v.panel && v.focusInPanel ? v : null; }, 2000) || await look(page);
    check(open.panel && open.focusInPanel && open.expanded.includes('npsound'), `${tag}: nothing playing: Sound opens from Now playing's Sound button, the focus in it ${say(open)}`);
    await page.evaluate(() => document.querySelector('#main .hero .btn.primary').click()); // (a song starts)
    const s = await until(async () => { const v = await look(page); return v.song ? v : null; }, 3000) || await look(page);
    await sleep(300);
    const after = await look(page);
    check(s.song && after.panel && after.focusInPanel, `${tag}: a song starts: the Sound panel stays open, the focus in it ${say(after)}`);
    check(after.expanded.includes('npmore') && !after.expanded.includes('npsound'), `${tag}: ⋯ More (which holds Sound now) says the panel is open ${say(after.expanded)}`);
    await page.screenshot({ path: path.join(shots, `idle-to-song-sound-${w}${opts.android ? '-android' : ''}.png`) });
    await page.keyboard.press('Escape');
    const back = await until(async () => { const v = await look(page); return !v.panel && v.focus === 'npmore' ? v : null; }, 2000) || await look(page);
    check(!back.panel && back.focus === 'npmore' && back.focusSeen && back.focusInNp, `${tag}: Escape closes Sound, the focus on ⋯ More in Now playing ${say(back)}`);
    check(!back.expanded.includes('npmore'), `${tag}: ⋯ no longer says it is expanded ${say(back.expanded)}`);
    check(back.overflow <= 0, `${tag}: no sideways overflow (${back.overflow})`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }

  // 2. A song on a node zone, Sound opened from ⋯ More by keyboard; then the queue ends: the panel
  //    stays, Now playing's Sound button holds it, and Escape puts the focus there. Under 900 px on a
  //    computer "Nothing playing" has no Sound button but the bar is back: its Sound pill holds it
  {
    const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
    const queue = [{ id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa' }];
    const np = { item: { id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa', album: 'Frenchcore Worldwide 02', duration_ms: 230000 }, index: 0, position_ms: 61000, duration_ms: 230000, source_format: fmt, output_format: fmt };
    const zone = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
    const fixtures = { '/zones': { body: [zone] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: queue } };
    for (const [w, opts, want] of [[412, { mobile: true }, 'npsound'], [360, { mobile: true }, 'npsound'], [800, {}, 'quality']]) {
      const tag = `${w}${opts.mobile ? ' phone' : ''}`;
      const { context, page, state } = await fx.create(browser, w, { fixtures, ...opts });
      let seq = 0; let ws = null;
      await context.routeWebSocket(/\/v1\/events/, (s) => { ws = s; s.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') s.send(JSON.stringify({ type: 'pong', id: j.id })); }); s.send(JSON.stringify({ type: 'snapshot', seq: seq++, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
      await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
      await fx.go(page, '/albums'); await page.waitForSelector('#np');
      await until(() => page.evaluate(() => /Come On/.test(document.querySelector('#np').textContent)));
      await page.click(w < 600 ? '#np' : '#npart'); await page.waitForSelector('#nowplaying:not([hidden]) #npseek'); await sleep(250);
      const opened = await soundFromMore(page);
      const open = await look(page);
      check(opened && open.panel && open.expanded.includes('npmore'), `${tag}: a song: Sound opens from ⋯ More, the focus in it ${say(open)}`);
      // (the same song drawn again with the panel open, here for a new stream title: ⋯ still says
      // the panel is open, and the focus stays in it)
      await page.evaluate(() => { const ov = document.querySelector('#nowplaying'); ov.dataset.redrawMark = '1'; const m = document.querySelector('#npmore'); if (m) m.dataset.redrawMark = '1'; });
      ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, now_playing: { ...np, stream_title: 'Live set' } } }));
      const redrawn = await until(() => page.evaluate(() => { const m = document.querySelector('#npmore'); return !!m && !m.dataset.redrawMark; }), 3000);
      const same = await look(page);
      check(redrawn && same.panel && same.focusInPanel && same.expanded.includes('npmore'), `${tag}: the same song drawn again: the panel stays, ⋯ still says it is open ${say({ redrawn, ...same })}`);
      ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, transport: 'stopped', queue_index: null, queue_version: 2, now_playing: null } })); // (the queue ends)
      await until(async () => { const v = await look(page); return v.idle ? v : null; }, 3000);
      await sleep(300);
      const after = await look(page);
      check(after.idle && after.panel && after.focusInPanel, `${tag}: the queue ends: the Sound panel stays open, the focus in it ${say(after)}`);
      if (want === 'npsound') check(after.expanded.includes('npsound') && !after.expanded.includes('npmore'), `${tag}: Now playing's Sound button (which holds Sound now) says the panel is open ${say(after.expanded)}`);
      if (want === 'quality') check(after.expanded.length === 1 && after.expanded[0] === 'quality', `${tag}: the bar is back: its Sound pill (which holds Sound now) says the panel is open, nothing else does ${say(after.expanded)}`);
      await page.screenshot({ path: path.join(shots, `song-to-idle-sound-${w}${opts.mobile ? '-phone' : ''}.png`) });
      await page.keyboard.press('Escape');
      const back = await until(async () => { const v = await look(page); return !v.panel && v.focus === want ? v : null; }, 2000) || await look(page);
      check(!back.panel && back.focus === want && back.focusSeen && back.focusInNp === (want !== 'quality'), `${tag}: Escape closes Sound, the focus on ${want}${want === 'quality' ? ' in the bar' : ' in Now playing'} ${say(back)}`);
      check(!back.expanded.length, `${tag}: nothing says it is expanded after ${say(back.expanded)}`);
      { const ax = await page.evaluate(() => document.querySelector('#npclose').getAttribute('aria-expanded')); check(ax === null, `${tag}: Close is not marked as a button that expands (${ax})`); }
      if (want === 'quality') {
        // (the queue ends again with Sound open, then a song starts: the bar goes, ⋯ holds the panel,
        // which stays; Escape puts the focus on ⋯)
        ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, queue_version: 3 } }));
        await until(async () => { const v = await look(page); return v.song ? v : null; }, 3000); await sleep(250);
        const opened2 = await soundFromMore(page);
        ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, transport: 'stopped', queue_index: null, queue_version: 4, now_playing: null } }));
        await until(async () => { const v = await look(page); return v.idle ? v : null; }, 3000); await sleep(250);
        const idle2 = await look(page);
        ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, queue_version: 5 } }));
        await until(async () => { const v = await look(page); return v.song ? v : null; }, 3000); await sleep(300);
        const song2 = await look(page);
        const pillAx = await page.evaluate(() => document.querySelector('#quality').getAttribute('aria-expanded'));
        check(opened2 && idle2.expanded.includes('quality') && song2.song && song2.panel && song2.focusInPanel, `${tag}: queue ends, then a song starts: the Sound panel stays open, the focus in it ${say({ idle: idle2.expanded, ...song2 })}`);
        check(song2.expanded.length === 1 && song2.expanded[0] === 'npmore' && pillAx === 'false', `${tag}: ⋯ holds it again, the hidden bar's Sound pill no longer says it is open ${say({ expanded: song2.expanded, pillAx })}`);
        await page.keyboard.press('Escape');
        const back2 = await until(async () => { const v = await look(page); return !v.panel && v.focus === 'npmore' ? v : null; }, 2000) || await look(page);
        check(!back2.panel && back2.focus === 'npmore' && back2.focusInNp, `${tag}: Escape: the focus on ⋯ in Now playing ${say(back2)}`);
        // (unchanged: Sound opened from the bar's own pill with nothing playing goes with the bar when a
        // song starts; the pill having held one for Now playing before does not keep this one)
        ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, transport: 'stopped', queue_index: null, queue_version: 6, now_playing: null } }));
        await until(async () => { const v = await look(page); return v.idle ? v : null; }, 3000); await sleep(250);
        await page.evaluate(() => document.querySelector('#quality').focus()); await page.keyboard.press('Enter');
        const barOpen = await until(async () => { const v = await look(page); return v.panel ? v : null; }, 2000) || await look(page);
        ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, queue_version: 7 } }));
        await until(async () => { const v = await look(page); return v.song ? v : null; }, 3000); await sleep(300);
        const gone = await look(page);
        check(barOpen.panel && barOpen.expanded.includes('quality') && !gone.panel && gone.focus === 'npmore', `${tag}: Sound from the bar's pill, then a song starts: it goes with the bar, the focus on ⋯ ${say({ barOpen: barOpen.expanded, ...gone })}`);
      }
      check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
  }

  // 3. Unchanged: Sound opened from ⋯ More and closed by Escape while the same song plays: the focus
  //    goes back to ⋯ (the opener is moved only when its view is gone)
  {
    const { context, page, state } = await fx.create(browser, 412, { mobile: true });
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
    await page.click('#main .hero .btn.primary');
    await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)));
    await page.evaluate(() => document.querySelector('#np').click());
    await page.waitForSelector('#nowplaying:not([hidden]) #npseek'); await sleep(250);
    const opened = await soundFromMore(page);
    await page.keyboard.press('Escape');
    const back = await until(async () => { const v = await look(page); return !v.panel && v.focus === 'npmore' ? v : null; }, 2000) || await look(page);
    check(opened && !back.panel && back.focus === 'npmore' && back.focusSeen, `412 same song: Sound from ⋯, Escape: the focus back on ⋯ ${say(back)}`);
    check(!state.errors.length, `412 same song: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }

  // 4. Sound from ⋯ More opens a moment after the menu closes; the queue ends in that moment (the
  //    0 ms timer is held here until "Nothing playing" is drawn): the panel's opener is the control that
  //    holds Sound in the view it opens over, not the gone ⋯ (main: Escape dropped the focus on the page)
  {
    const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
    const queue = [{ id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa' }];
    const np = { item: { id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa', album: 'Frenchcore Worldwide 02', duration_ms: 230000 }, index: 0, position_ms: 61000, duration_ms: 230000, source_format: fmt, output_format: fmt };
    const zone = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
    const fixtures = { '/zones': { body: [zone] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: queue } };
    for (const [w, opts, want] of [[412, { mobile: true }, 'npsound'], [360, { mobile: true, android: true }, 'npsound'], [800, {}, 'quality']]) {
      const tag = `${w}${opts.mobile ? ' phone' : ''}${opts.android ? ' Android app' : ''} gap`;
      const { context, page, state } = await fx.create(browser, w, { fixtures, ...opts });
      if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
      let seq = 0; let ws = null;
      await context.routeWebSocket(/\/v1\/events/, (s) => { ws = s; s.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') s.send(JSON.stringify({ type: 'pong', id: j.id })); }); s.send(JSON.stringify({ type: 'snapshot', seq: seq++, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
      await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
      await fx.go(page, '/albums'); await page.waitForSelector('#np');
      await until(() => page.evaluate(() => /Come On/.test(document.querySelector('#np').textContent)));
      await page.click(w < 600 ? '#np' : '#npart'); await page.waitForSelector('#nowplaying:not([hidden]) #npseek'); await sleep(250);
      await page.evaluate(() => document.querySelector('#npmore').focus());
      await page.keyboard.press('Enter');
      const menu = await until(() => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].some((b) => /^Sound/.test(b.textContent.trim()) && b.getClientRects().length)), 2000);
      // (the menu item pressed with 0 ms timers held, so the panel opens only when released)
      const held = await page.evaluate(() => {
        const b = [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].find((x) => /^Sound/.test(x.textContent.trim()) && x.getClientRects().length);
        const st = window.setTimeout; const q = [];
        window.setTimeout = (f, ms, ...a) => { if (!ms && typeof f === 'function') { q.push(() => f(...a)); return 0; } return st(f, ms, ...a); };
        try { b.focus(); b.click(); } finally { window.setTimeout = st; }
        window.__heldTimers = q; return q.length;
      });
      const shut = await look(page);
      ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, transport: 'stopped', queue_index: null, queue_version: 2, now_playing: null } })); // (the queue ends)
      const idle = await until(async () => { const v = await look(page); return v.idle ? v : null; }, 3000);
      await page.evaluate(() => { for (const f of window.__heldTimers.splice(0)) f(); });
      const after = await until(async () => { const v = await look(page); return v.panel && v.focusInPanel ? v : null; }, 2000) || await look(page);
      check(menu && held > 0 && !shut.panel && idle && after.idle && after.panel && after.focusInPanel, `${tag}: Sound from ⋯, the queue ends before it opens: the panel opens over "Nothing playing", the focus in it ${say({ held, ...after })}`);
      check(after.expanded.length === 1 && after.expanded[0] === want, `${tag}: ${want} (which holds Sound in this view) says the panel is open ${say(after.expanded)}`);
      await page.keyboard.press('Escape');
      const back = await until(async () => { const v = await look(page); return !v.panel && v.focus === want ? v : null; }, 2000) || await look(page);
      check(!back.panel && back.focus === want && back.focusSeen, `${tag}: Escape closes Sound, the focus on ${want} ${say(back)}`);
      check(!back.expanded.length, `${tag}: nothing says it is expanded after ${say(back.expanded)}`);
      check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
  }

  // 5. A computer across 900 px: Sound from ⋯ at 800 px, then the window made 1000 px wide: the bar is
  //    back beside Now playing and ⋯ has no Sound line there, so the bar's Sound pill holds the panel
  //    (which stays) and Escape puts the focus on it. The queue ending at 800 px, the window widened, then
  //    a song starting: the pill keeps it. Made narrower again with a song: ⋯ holds it, the panel stays
  {
    const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
    const queue = [{ id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa' }];
    const np = { item: { id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa', album: 'Frenchcore Worldwide 02', duration_ms: 230000 }, index: 0, position_ms: 61000, duration_ms: 230000, source_format: fmt, output_format: fmt };
    const zone = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
    const fixtures = { '/zones': { body: [zone] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: queue } };
    const tag = '800 to 1000';
    const { context, page, state } = await fx.create(browser, 800, { fixtures });
    let seq = 0; let ws = null;
    await context.routeWebSocket(/\/v1\/events/, (s) => { ws = s; s.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') s.send(JSON.stringify({ type: 'pong', id: j.id })); }); s.send(JSON.stringify({ type: 'snapshot', seq: seq++, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
    const width = async (w) => { await page.setViewportSize({ width: w, height: 800 }); await until(() => page.evaluate((x) => innerWidth === x, w)); await sleep(300); return look(page); };
    const pillAx = () => page.evaluate(() => document.querySelector('#quality').getAttribute('aria-expanded'));
    const escTo = async (want) => { await page.keyboard.press('Escape'); return await until(async () => { const v = await look(page); return !v.panel && v.focus === want ? v : null; }, 2000) || look(page); };
    await fx.go(page, '/albums'); await page.waitForSelector('#np');
    await until(() => page.evaluate(() => /Come On/.test(document.querySelector('#np').textContent)));
    await page.click('#npart'); await page.waitForSelector('#nowplaying:not([hidden]) #npseek'); await sleep(250);
    // (a) Sound from ⋯ at 800 px, then wider
    const opened = await soundFromMore(page);
    const wide = await width(1000);
    check(opened && wide.song && wide.panel && wide.focusInPanel, `${tag}: Sound from ⋯, the window made wider: the panel stays, the focus in it ${say(wide)}`);
    check(wide.expanded.length === 1 && wide.expanded[0] === 'quality' && await pillAx() === 'true', `${tag}: the bar's Sound pill holds it now and says so, ⋯ doesn't ${say(wide.expanded)}`);
    await page.screenshot({ path: path.join(shots, 'wider-sound-1000.png') });
    const back = await escTo('quality');
    check(!back.panel && back.focus === 'quality' && back.focusSeen && !back.focusInNp && !back.expanded.length, `${tag}: Escape closes Sound, the focus on the bar's Sound pill ${say(back)}`);
    // (b) the queue ends at 800 px with Sound open, the window made wider, then a song starts
    await width(800);
    const opened2 = await soundFromMore(page);
    ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, transport: 'stopped', queue_index: null, queue_version: 2, now_playing: null } }));
    await until(async () => { const v = await look(page); return v.idle ? v : null; }, 3000); await sleep(250);
    await width(1000);
    ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, queue_version: 3 } }));
    await until(async () => { const v = await look(page); return v.song ? v : null; }, 3000); await sleep(300);
    const song = await look(page);
    check(opened2 && song.song && song.panel && song.focusInPanel && song.expanded.length === 1 && song.expanded[0] === 'quality', `${tag}: queue ends, window made wider, a song starts: the panel stays, the bar's Sound pill holds it, not ⋯ ${say(song)}`);
    // (c) made narrower again with the song: the bar goes, ⋯ holds the panel, which stays
    const narrow = await width(800);
    check(narrow.song && narrow.panel && narrow.focusInPanel && narrow.expanded.length === 1 && narrow.expanded[0] === 'npmore' && await pillAx() === 'false', `${tag}: made narrower again: the panel stays, ⋯ holds it, the hidden pill no longer says it is open ${say(narrow)}`);
    const back2 = await escTo('npmore');
    check(!back2.panel && back2.focus === 'npmore' && back2.focusSeen && back2.focusInNp && !back2.expanded.length, `${tag}: Escape: the focus on ⋯ in Now playing ${say(back2)}`);
    // (d) unchanged: Sound opened from the bar's own pill at 1000 px with a song goes with the bar when
    //     the window is made narrower, the focus on ⋯
    await width(1000);
    await page.evaluate(() => document.querySelector('#quality').focus()); await page.keyboard.press('Enter');
    const pillOpen = await until(async () => { const v = await look(page); return v.panel && v.focusInPanel ? v : null; }, 2000) || await look(page);
    const gone = await width(800);
    check(pillOpen.panel && pillOpen.expanded.includes('quality') && !gone.panel && gone.focus === 'npmore' && gone.focusInNp, `${tag}: Sound from the bar's pill, made narrower: it goes with the bar, the focus on ⋯ ${say({ pillOpen: pillOpen.expanded, ...gone })}`);
    check(back2.overflow <= 0, `${tag}: no sideways overflow (${back2.overflow})`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }

  await browser.close();
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
