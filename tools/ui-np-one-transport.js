// Now playing on a tablet or a narrow computer window (the desktop layout under 900 px) has the
// whole transport (shuffle and repeat move there from the player bar) and its own seek bar. The
// player bar stayed under it with a second Previous / Play / Next, seek bar, title and zone. Now
// the bar goes while Now playing shows a song, as on a phone (and as in docs/ux's tablet design),
// and Now playing takes the whole height. Its volume slider stands in for the bar's volume button
// from 760 to 899 px (one volume control on screen). At 900 px and wider nothing changes: Now
// playing has no transport and the bar stays. With nothing playing Now playing has no transport,
// so the bar stays. A keyboard focus on the bar when it goes (Now playing opened from the bar by
// keyboard, the window made narrower) moves to the same control in Now playing, or to Close. What
// the bar opened is in Now playing: the zone list (its zone button), the Sound panel (⋯ › Sound).
// Up to 720 px its sheets (Up next, Lyrics, More) reach the window's foot, as Now playing does. Made
// wider again (900 px and up) with the focus on Now playing's transport or volume, which go
// there, the focus moves to the same control in the bar. A popover the bar opened goes with the bar
// when a song starts under 900 px (Now playing opened with nothing playing), its focus to the twin.
// The queue ending with the focus on a song control (Play, the seek bar, More, a link) moves it to Close.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-np-one-transport.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/np-one-transport-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

// What is on screen: the play buttons, seek bars (from 900 px Now playing keeps its own beside the bar's) and volume controls a person can see (not covered
// by another layer at their centre), the bar, the overlay's foot, and the focus
const look = (page) => page.evaluate(() => {
  const seen = (e) => {
    if (!e || !e.getClientRects().length) return false;
    const cs = getComputedStyle(e); if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = e.getBoundingClientRect(); const x = r.left + r.width / 2; const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const top = document.elementFromPoint(x, y); return !!top && (top === e || e.contains(top) || top.contains(e));
  };
  const all = (q) => [...document.querySelectorAll(q)].filter(seen);
  const bar = document.querySelector('.player'); const ov = document.querySelector('#nowplaying');
  const a = document.activeElement;
  return {
    open: !!ov && !ov.hidden,
    plays: all('#toggle, #nowplaying [data-npt="toggle"]').map((e) => e.id || 'np'),
    prevs: all('#prev, #nowplaying [data-npt="prev"]').length,
    seeks: all('#seek, #nowplaying input[type="range"]:not(#npvol)').length,
    vols: all('#vol, #volbtn, #npvol').map((e) => e.id),
    bar: !!bar && bar.getClientRects().length > 0,
    foot: ov && !ov.hidden ? Math.round(ov.getBoundingClientRect().bottom) : null,
    h: innerHeight,
    focus: a ? (a.id || (a.dataset && a.dataset.npt ? `npt:${a.dataset.npt}` : a.tagName)) : null,
    focusSeen: !!a && a !== document.body && a.getClientRects().length > 0,
    focusIn: !!a && !!ov && ov.contains(a),
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
});
const say = (s) => JSON.stringify(s);

(async () => {
  const browser = await chromium.launch();
  const start = async (w, opts = {}) => {
    const run = await fx.create(browser, w, opts);
    const { page } = run;
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
    await page.click('#main .hero .btn.primary');
    await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)));
    return run;
  };
  const openNp = async (page) => { await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-top'); await sleep(250); };

  // 1. One transport at every width: under 900 px Now playing's own, the bar gone; from 900 px the bar's
  for (const [w, opts] of [[1280], [1024], [900], [899], [768], [768, { touch: true }], [760], [759], [700], [640]]) {
    const tag = `${w}${opts && opts.touch ? ' touch' : ''}`;
    const { context, page, state } = await start(w, opts);
    const closed = await look(page);
    check(closed.bar && closed.plays.length === 1 && closed.plays[0] === 'toggle', `${tag}: Now playing closed: the bar and its one Play ${say(closed.plays)}`);
    await openNp(page);
    const s = await look(page);
    const narrow = w < 900;
    check(s.plays.length === 1, `${tag}: one Play on screen with Now playing open ${say(s.plays)}`);
    check(s.prevs === 1, `${tag}: one Previous on screen (${s.prevs})`);
    check(s.vols.length <= 1, `${tag}: at most one volume control on screen ${say(s.vols)}`);
    if (narrow) {
      check(s.plays[0] === 'np', `${tag}: it is Now playing's own Play ${say(s.plays)}`);
      check(s.seeks === 1, `${tag}: one seek bar on screen (${s.seeks})`);
      check(!s.bar, `${tag}: the player bar is gone while Now playing shows the song`);
      check(s.foot === s.h, `${tag}: Now playing reaches the foot of the window (${s.foot} of ${s.h})`);
      check(s.vols.length === 1 && s.vols[0] === 'npvol', `${tag}: the volume is Now playing's slider ${say(s.vols)}`);
    } else {
      check(s.plays[0] === 'toggle' && s.bar, `${tag}: the bar stays, with its Play ${say(s.plays)}`);
      check(s.vols.length === 1 && s.vols[0] !== 'npvol', `${tag}: the volume stays in the bar ${say(s.vols)}`);
    }
    check(s.overflow <= 0, `${tag}: no sideways overflow (${s.overflow})`);
    if ([1024, 768, 700].includes(w) && !(opts && opts.touch)) await page.screenshot({ path: path.join(shots, `np-open-${w}.png`) });
    await page.click('#npclose'); await until(() => page.evaluate(() => document.querySelector('#nowplaying').hidden));
    const back = await look(page);
    check(back.bar && back.plays.length === 1 && back.plays[0] === 'toggle', `${tag}: closed again, the bar is back ${say(back)}`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }

  // 2. Nothing playing: Now playing has no transport, so the bar (and its Play) stays
  for (const w of [768, 640]) {
    const { context, page } = await fx.create(browser, w);
    await fx.go(page, '/albums'); await page.waitForSelector('#np');
    await openNp(page);
    const s = await look(page);
    check(s.bar && s.plays.length === 1 && s.plays[0] === 'toggle', `${w}: nothing playing: the bar stays with its Play ${say(s)}`);
    await context.close();
  }

  // 3. Keyboard: Now playing opened from the bar by Enter: the focus is not left on the hidden bar,
  //    but on Close in Now playing; Escape closes it, the bar is back and the focus on the bar again
  for (const w of [768, 1024]) {
    const { context, page } = await start(w);
    await page.focus('#np'); await page.keyboard.press('Enter');
    await page.waitForSelector('#nowplaying:not([hidden]) .np-top'); await sleep(250);
    const s = await look(page);
    check(s.focusSeen, `${w}: opened by keyboard, the focus is on something on screen ${say({ focus: s.focus, in: s.focusIn })}`);
    if (w < 900) check(s.focus === 'npclose' && s.focusIn, `${w}: it is Close in Now playing (${s.focus})`);
    else check(s.focus === 'np', `${w}: the bar stays, so the focus stays on it (${s.focus})`);
    await page.keyboard.press('Escape'); await until(() => page.evaluate(() => document.querySelector('#nowplaying').hidden));
    await sleep(100);
    const b = await look(page);
    check(b.bar && b.focus === 'np' && b.focusSeen, `${w}: Escape: the bar is back with the focus on it (${b.focus})`);
    await context.close();
  }

  // 4. The window made narrower with Now playing open and the focus on one of the bar's controls: the
  //    bar goes, the focus goes to the same control in Now playing (the browser may drop a focus on a
  //    control it hides before the width change is told: each width, three times); wider again: the bar is back
  for (const [id, twin] of [['next', 'npt:next'], ['toggle', 'npt:toggle'], ['seek', 'npseek'], ['zonebtn', 'npzone']]) {
    for (const to of [880, 850, 800, 760]) {
      const { context, page } = await start(1024);
      await openNp(page);
      for (let k = 0; k < 3; k++) {
        await page.focus(`#${id}`);
        await page.setViewportSize({ width: to, height: 900 });
        const s = await until(async () => { const v = await look(page); return !v.bar && v.focus === twin ? v : null; }, 2000) || await look(page);
        check(!s.bar && s.plays.length === 1 && s.plays[0] === 'np', `1024 → ${to} (${k + 1}): the bar goes, Now playing's Play is the one ${say(s.plays)}`);
        check(s.focus === twin && s.focusIn && s.focusSeen, `1024 → ${to} (${k + 1}): the focus on the bar's ${id} moves to Now playing's ${twin} (${s.focus})`);
        await page.setViewportSize({ width: 1024, height: 900 });
        const b = await until(async () => { const v = await look(page); return v.bar ? v : null; }, 2000) || await look(page);
        check(b.bar && b.plays.length === 1 && b.plays[0] === 'toggle', `${to} → 1024 (${k + 1}): the bar is back with its Play ${say(b.plays)}`);
      }
      await context.close();
    }
  }
  // 4b. The bar's volume popover open (its slider focused) when the window gets narrower: it goes with
  //     the bar (one volume control on screen) and the focus moves to Now playing's slider
  {
    const { context, page } = await start(1000);
    await openNp(page);
    await page.click('#volbtn');
    const pop = await until(() => page.evaluate(() => { const p = document.querySelector('#volpop'); return p && !p.hidden; }), 2000);
    await page.evaluate(() => { const i = document.querySelector('#volpop input'); if (i) i.focus(); });
    await page.setViewportSize({ width: 800, height: 900 });
    const s = await until(async () => { const v = await look(page); const gone = await page.evaluate(() => { const p = document.querySelector('#volpop'); return !p || p.hidden; }); return !v.bar && gone && v.focus === 'npvol' ? v : null; }, 2000) || await look(page);
    const left = await page.evaluate(() => { const p = document.querySelector('#volpop'); return !!p && !p.hidden; });
    check(pop && !left && s.vols.length === 1 && s.vols[0] === 'npvol', `1000 → 800: the bar's volume popover goes with the bar, one volume on screen ${say({ pop, left, vols: s.vols })}`);
    check(s.focus === 'npvol', `1000 → 800: the focus in the popover moves to Now playing's slider (${s.focus})`);
    await context.close();
  }
  // 4c. A message (the bookmark button pressed) over Now playing without the bar: at 768 px it
  //     sits at the foot under the transport and volume; at 700 px (.np2.compact with the bottom dock)
  //     it sits above the title row so it covers neither the dock, volume, transport, seek, nor title
  for (const w of [768, 700]) {
    const { context, page } = await start(w);
    await openNp(page);
    const heart = page.locator('#npheart');
    if (await heart.count()) await heart.click();
    const t = await until(() => page.evaluate(() => {
      const e = document.querySelector('.toast.show'); if (!e) return null;
      const r = e.getBoundingClientRect();
      const box = (q) => { const el = document.querySelector(q); if (!el || !el.getClientRects().length) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
      return {
        top: Math.round(r.top), bottom: Math.round(r.bottom),
        play: box('#nowplaying [data-npt="toggle"]')?.bottom ?? null,
        vol: box('#npvol')?.bottom ?? null,
        controls: [['top', '#nowplaying .np-top'], ['title', '#nowplaying .np-titlerow'], ['quality', '#nowplaying .np-quality'], ['seek', '#nowplaying #npseek'], ['transport', '#nowplaying .np-transport'], ['mute', '#nowplaying #npmute'], ['vol', '#npvol'], ['dock', '#nowplaying .np-dock']].map(([k, q]) => { const b = box(q); return b ? { k, ...b } : null; }).filter(Boolean),
      };
    }), 3000);
    if (w > 720) {
      check(!!t && t.vol != null && t.top >= Math.max(t.play, t.vol) && t.bottom <= 900, `${w}: a message over Now playing sits under its transport and volume ${say(t)}`);
    } else {
      await page.screenshot({ path: path.join(shots, `toast-np-${w}.png`) });
      const hit = t ? t.controls.filter((c) => t.top < c.bottom && t.bottom > c.top) : ['missing'];
      check(!!t && t.vol != null && t.top >= 8 && t.bottom <= 892 && !hit.length, `${w}: a message over compact Now playing clears top, title, quality, seek, transport, volume, and dock ${say({ top: t && t.top, bottom: t && t.bottom, hit })}`);
    }
    await context.close();
  }

  // 5. What the bar opened is in Now playing: the zone list from its zone button, the Sound panel
  //    from ⋯ › Sound (as on a phone), on screen; from 900 px ⋯ has no Sound (the bar's pill opens it)
  for (const w of [768, 700, 1024]) {
    const { context, page } = await start(w);
    await openNp(page);
    await page.click('#npzone');
    const z = await until(() => page.evaluate(() => { const p = document.querySelector('#zonepop'); if (!p || p.hidden) return null; const r = p.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }; }), 2000);
    check(!!z && z.top >= 0 && z.bottom <= 900 && z.left >= 0 && z.right <= w, `${w}: Now playing's zone button opens the zone list, on screen ${say(z)}`);
    await page.keyboard.press('Escape'); await until(() => page.evaluate(() => document.querySelector('#zonepop').hidden), 2000);
    await page.click('#npmore');
    const items = await until(() => page.evaluate(() => { const m = [...document.querySelectorAll('.popover.menu')].find((e) => !e.hidden && e.getClientRects().length); return m ? [...m.querySelectorAll('.pop-item')].map((e) => e.innerText.split('\n')[0].trim()) : null; }), 2000) || [];
    if (w < 900) {
      check(items.includes('Sound'), `${w}: Now playing's ⋯ has Sound, the bar's sound pill being gone ${say(items)}`);
      await page.locator('.popover.menu .pop-item', { hasText: 'Sound' }).first().click();
      const q = await until(() => page.evaluate(() => { const p = document.querySelector('#qpanel'); if (!p || p.hidden || !p.getClientRects().length) return null; const r = p.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), focusIn: p.contains(document.activeElement) }; }), 2000);
      check(!!q && q.top >= 0 && q.bottom <= 900 && q.focusIn, `${w}: ⋯ › Sound opens the Sound panel on screen, the focus in it ${say(q)}`);
      if (w === 768) await page.screenshot({ path: path.join(shots, `np-sound-${w}.png`) });
    } else check(items.length > 0 && !items.includes('Sound'), `${w}: the bar stays, so ⋯ has no Sound (its pill opens it) ${say(items)}`);
    await context.close();
  }

  // 6. Up to 720 px Now playing's sheets (the buttons at its foot) reach the window's foot, as Now
  //    playing does with the bar gone: no strip of the page under them where the bar was
  for (const w of [700, 640]) {
    const { context, page } = await start(w);
    await openNp(page);
    for (const k of ['queue', 'more']) {
      const b = page.locator(`#nowplaying .np-dock [data-npsheet="${k}"]`);
      if (!(await b.count())) { check(false, `${w}: Now playing has its ${k} sheet button`); continue; }
      await b.first().click();
      const r = await until(() => page.evaluate(() => { const e = document.querySelector('#nowplaying .np-bsheet:not([hidden])'); if (!e || !e.getClientRects().length) return null; const q = e.getBoundingClientRect(); return { top: Math.round(q.top), bottom: Math.round(q.bottom), h: innerHeight }; }), 2000);
      check(!!r && r.bottom === r.h, `${w}: the ${k} sheet reaches the foot of the window ${say(r)}`);
      if (k === 'queue') await page.screenshot({ path: path.join(shots, `np-sheet-${w}.png`) });
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !document.querySelector('#nowplaying .np-bsheet:not([hidden])')), 2000);
      await sleep(250);
    }
    await context.close();
  }

  // 7. The window made wider (900 px and up) with the focus on Now playing's own transport (Play, Next,
  //    Previous, Shuffle, Repeat) or volume, which go there: the focus moves to the same control in the bar (three times each), not
  //    to the page's start
  for (const [sel, twins] of [['#nowplaying .np-transport [data-npt="toggle"]', ['toggle']], ['#nowplaying .np-transport [data-npt="next"]', ['next']], ['#nowplaying .np-transport [data-npt="prev"]', ['prev']], ['#nowplaying .np-transport [data-npt="shuffle"]', ['shufflebtn']], ['#nowplaying .np-transport [data-npt="repeat"]', ['repeatbtn']], ['#npvol', ['vol', 'volbtn']]]) {
    for (const from of [800, 700]) {
      const { context, page } = await start(from);
      await openNp(page);
      for (let k = 0; k < 3; k++) {
        await page.focus(sel);
        const before = await look(page);
        await page.setViewportSize({ width: 1024, height: 900 });
        const s = await until(async () => { const v = await look(page); return v.bar && twins.includes(v.focus) ? v : null; }, 2000) || await look(page);
        check(before.focusIn && s.bar && twins.includes(s.focus) && s.focusSeen, `${from} → 1024 (${k + 1}): the focus on Now playing's ${before.focus} moves to the bar's ${twins.join(' or ')} (${s.focus}, seen ${s.focusSeen})`);
        await page.setViewportSize({ width: from, height: 900 });
        await until(async () => { const v = await look(page); return !v.bar ? v : null; }, 2000);
        await sleep(100);
      }
      await context.close();
    }
  }

  // 8. Now playing opened under 900 px with nothing playing (the bar stays), the bar's volume popover
  //    open with the focus in it; then a song starts: the bar goes, its popover with it (one volume
  //    control on screen), and the focus moves to Now playing's slider
  {
    const { context, page } = await fx.create(browser, 800);
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
    await openNp(page);
    const idle = await look(page);
    await page.click('#volbtn');
    const pop = await until(() => page.evaluate(() => { const p = document.querySelector('#volpop'); return p && !p.hidden; }), 2000);
    await page.evaluate(() => { const i = document.querySelector('#volpop input'); if (i) i.focus(); });
    const before = await page.evaluate(() => document.activeElement && document.activeElement.id);
    check(before === 'volpopvol', `800: before the song starts the focus is in the bar's volume popover (${before})`);
    await page.evaluate(() => document.querySelector('#main .hero .btn.primary').click()); // (a song starts)
    const s = await until(async () => { const v = await look(page); const gone = await page.evaluate(() => { const p = document.querySelector('#volpop'); return !p || p.hidden; }); return !v.bar && gone && v.focus === 'npvol' ? v : null; }, 3000) || await look(page);
    const left = await page.evaluate(() => { const p = document.querySelector('#volpop'); return !!p && !p.hidden; });
    check(idle.bar && pop && !s.bar && !left && s.vols.length === 1 && s.vols[0] === 'npvol', `800: a song starts: the bar's volume popover goes with the bar, one volume on screen ${say({ idle: idle.bar, pop, bar: s.bar, left, vols: s.vols })}`);
    check(s.focus === 'npvol' && s.focusSeen, `800: the focus in the popover moves to Now playing's slider (${s.focus})`);
    await context.close();
  }

  // 9. Now playing opened with nothing playing, the focus on a control only that view has (Queue; on
  //    a phone Sound too); then a song starts: the view is drawn again without that control, and the
  //    focus goes to Close in Now playing, not to the page
  for (const [w, id, opts] of [[800, 'npq'], [1024, 'npq'], [412, 'npq', { mobile: true }], [412, 'npsound', { mobile: true }]]) {
    const tag = `${w}${opts ? ' phone' : ''} ${id}`;
    const { context, page, state } = await fx.create(browser, w, opts);
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
    await page.evaluate(() => document.querySelector('#np').click());
    await page.waitForSelector('#nowplaying:not([hidden]) .np-top'); await sleep(250);
    const has = await page.evaluate((i) => { const e = document.getElementById(i); if (!e) return false; e.focus(); return document.activeElement === e; }, id);
    check(has, `${tag}: with nothing playing Now playing has ${id}, focused`);
    await page.evaluate(() => document.querySelector('#main .hero .btn.primary').click()); // (a song starts)
    const s = await until(async () => { const v = await look(page); return v.open && v.focus === 'npclose' ? v : null; }, 3000) || await look(page);
    const drawn = await page.evaluate(() => !!document.querySelector('#nowplaying #npseek'));
    check(drawn && s.focus === 'npclose' && s.focusIn && s.focusSeen, `${tag}: a song starts: the focus goes to Close in Now playing ${say({ drawn, focus: s.focus, in: s.focusIn, seen: s.focusSeen })}`);
    if (w === 800 || id === 'npsound') await page.screenshot({ path: path.join(shots, `idle-to-song-focus-${w}${opts ? '-phone' : ''}.png`) });
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }

  // 10. Now playing showing a song on a node zone, the focus on one of its song controls (Play, the
  //     seek bar, ⋯ More, the title link); then the queue ends (the node's zone event: nothing playing,
  //     a new queue version): the view is drawn again as "Nothing playing" without that control, and
  //     the focus goes to Close in Now playing, not to the page
  {
    const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
    const queue = [{ id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa' }];
    const np = { item: { id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa', album: 'Frenchcore Worldwide 02', duration_ms: 230000 }, index: 0, position_ms: 61000, duration_ms: 230000, source_format: fmt, output_format: fmt };
    const zone = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
    const fixtures = { '/zones': { body: [zone] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: queue } };
    for (const [w, sel, opts] of [[800, '#nowplaying .np-transport [data-npt="toggle"]'], [1024, '#npseek'], [1280, '#npmore'], [1024, '#nowplaying a[data-np-song]'], [412, '#nowplaying .np-transport [data-npt="toggle"]', { mobile: true }]]) {
      const tag = `${w}${opts ? ' phone' : ''} ${sel.replace('#nowplaying ', '')}`;
      const { context, page, state } = await fx.create(browser, w, { fixtures, ...opts });
      let seq = 0; let ws = null;
      await context.routeWebSocket(/\/v1\/events/, (s) => { ws = s; s.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') s.send(JSON.stringify({ type: 'pong', id: j.id })); }); s.send(JSON.stringify({ type: 'snapshot', seq: seq++, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
      await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
      await fx.go(page, '/albums'); await page.waitForSelector('#np');
      await until(() => page.evaluate(() => /Come On/.test(document.querySelector('#np').textContent)));
      await page.click(w < 600 ? '#np' : '#npart'); await page.waitForSelector('#nowplaying:not([hidden]) #npseek'); await sleep(250);
      const has = await page.evaluate((q) => { const e = document.querySelector(q); if (!e || !e.getClientRects().length) return false; e.focus(); return document.activeElement === e; }, sel);
      check(has, `${tag}: Now playing shows the song, its control focused`);
      ws.send(JSON.stringify({ type: 'zone', seq: seq++, state: { ...zone, transport: 'stopped', queue_index: null, queue_version: 2, now_playing: null } })); // (the queue ends)
      const s = await until(async () => { const v = await look(page); const idle = await page.evaluate(() => /Nothing playing/.test(document.querySelector('#nowplaying').textContent)); return v.open && idle && v.focus === 'npclose' ? v : null; }, 3000) || await look(page);
      const idle = await page.evaluate(() => /Nothing playing/.test(document.querySelector('#nowplaying').textContent));
      check(idle && s.open && s.focus === 'npclose' && s.focusIn && s.focusSeen, `${tag}: playback ends: the focus goes to Close in Now playing ${say({ idle, open: s.open, focus: s.focus, in: s.focusIn, seen: s.focusSeen })}`);
      if ((w === 800 || opts) && !sel.includes('np-song')) await page.screenshot({ path: path.join(shots, `song-to-idle-focus-${w}${opts ? '-phone' : ''}.png`) });
      check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
  }

  await browser.close();
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
