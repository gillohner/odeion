// Now playing on a phone (TASK-phone-nowplaying-integrated-1105, revised by TASK-phone-ui-simplify-1108;
// owner, 2026-11-08: the one long scroll "feels weird"). Real candidate assets on the fixture origin
// (tools/ui-fixture.js) with a phone's viewport rules and the app's bridge, a Linn playing with a
// queue, at 360x800, 390x844 and 412x915, dark and light:
//   * Now playing takes the whole screen: the app's tabs and the mini player are hidden, nothing of
//     it sits under another bar, and the page is the screen's width;
//   * the player is one screen that doesn't scroll: cover, title, seek, transport, volume and three
//     buttons (Up next, Lyrics, More), one 16 px side inset for the cover, title and seek;
//   * no five-tab row, side sheet, close button or long scroll of sections;
//   * Lyrics opens as a sheet; synced lyrics scroll their own box; a redraw keeps the sheet, its
//     place and the focus;
//   * a swipe down inside the sheet's list doesn't close it, on its head it does; a swipe down from
//     the player closes Now playing and focus goes back to the mini player;
//   * on the library page the mini player and the tabs share an edge (one surface), the tabs reach
//     the screen's bottom, and the filter row and the quality chips are at least 12 px apart;
//   * on a small phone (320x640 with the system's bars) a finger that swipes up from just above the seek
//     bar opens Up next and doesn't seek (the emulator's phone tour does the same swipe).
//   * the quality line's words stay inside its box: a converted stream's are whole at 320, 360 and 412 px,
//     longer ones than the screen end in "…".
//   node tools/ui-nowplaying-phone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'nowplaying-phone-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitNpSettled = (page) => page.waitForFunction(() => {
  const ov = document.querySelector('#nowplaying');
  const sk = document.querySelector('#npseek');
  if (!ov || ov.hidden || !sk) return false;
  const cur = `${Math.round(ov.getBoundingClientRect().top * 10)}:${Math.round(sk.getBoundingClientRect().top * 10)}`;
  if (window.__npPos === cur && Math.abs(ov.getBoundingClientRect().top) <= 0.5) {
    window.__npStable = (window.__npStable || 0) + 1;
    return window.__npStable >= 2;
  }
  window.__npPos = cur;
  window.__npStable = 0;
  return false;
}, null, { timeout: 5000 });

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const TITLES = ['Come On', 'Flowing River', 'Illusions', 'Bad Dreams', 'Shine', 'Gone', 'Nights', 'Days'];
const queue = TITLES.map((title, i) => ({ id: i + 1, uri: `track:${i + 1}`, title, artist: 'Dr. Peacock, Sefa' }));
const np = { item: { id: 1, uri: 'track:1', title: 'Come On', artist: 'Dr. Peacock, Sefa', album: 'Frenchcore Worldwide 02', duration_ms: 230000 }, index: 0, position_ms: 61000, duration_ms: 230000, source_format: fmt, output_format: fmt, signal_path: { stages: [{ name: 'decode', in_format: fmt, out_format: fmt, quality: 'bit_perfect', note: null }] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const zone = { id: 'linn', name: 'Linn Klimax DS3:UPnP AV', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
const albums = Array.from({ length: 8 }, (_, i) => ({ id: 70 + i, title: `Album ${i}`, album_artist: 'Sefa', year: 2017, tracks: 10 }));
// Mixed qualities, so the Quality row narrows and shows (it hides when every album is the same)
const formats = albums.map((a, i) => ({ album_id: a.id, label: i % 2 ? '24/96 FLAC' : 'FLAC', hi_res: !!(i % 2), lossless: true, dsd: false }));
// Synced lyrics: their follower scrolls their own box, never the page (review: it scrolled the one screen)
const lyrics = { synced: true, source: 'file', lines: Array.from({ length: 40 }, (_, i) => ({ ms: i * 2000, text: `Line ${i + 1} of the song` })) };
const fixtures = { '/library/albums/formats': { body: formats }, '/library/tracks/1/lyrics': { body: lyrics }, '/zones': { body: [zone] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: queue }, '/library/albums': { body: albums } };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  for (const [w, h] of [[360, 800], [390, 844], [412, 915]]) {
    for (const theme of ['dark', 'light']) {
      const at = `${w} ${theme}`;
      const { page, context, state } = await fx.create(browser, w, { mobile: true, fixtures });
      await page.setViewportSize({ width: w, height: h });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
      await context.addInitScript((t) => { localStorage.setItem('pm.zone', 'linn'); localStorage.setItem('pm.theme', t); window.pmDesktop = { platform: 'android', version: '0.0.0' }; }, theme);
      // The library page: the mini player on the tabs, the tabs to the bottom, the header's gap
      await fx.go(page, '/albums'); await page.waitForSelector('#main .grid .tile'); await sleep(400);
      // The gap is measured to the first chip: on a touch phone the row's box also holds the chips'
      // tap reach (padding), which is not a visible gap
      const lib = await page.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect(); const cs = (s) => getComputedStyle(document.querySelector(s));
        const head = document.querySelector('#main > .page-head'); const chips = head && head.nextElementSibling;
        return { player: r('.player'), nav: r('.bottomnav'), vh: innerHeight, pbg: cs('.player').backgroundColor, nbg: cs('.bottomnav').backgroundColor, pradius: cs('.player').borderTopLeftRadius, gap: head && chips && chips.matches('.chips') && chips.querySelector('.chip') ? Math.round(chips.querySelector('.chip').getBoundingClientRect().top - head.getBoundingClientRect().bottom) : null };
      });
      check(Math.abs(lib.player.bottom - lib.nav.top) <= 0.5 && lib.player.left === 0 && lib.player.right === w && lib.pbg === lib.nbg && lib.pradius === '0px', `${at}: the mini player sits on the tabs as one surface (gap ${Math.round(lib.nav.top - lib.player.bottom)} px, ${lib.player.left}..${lib.player.right}, ${lib.pbg} / ${lib.nbg})`);
      check(Math.abs(lib.nav.bottom - lib.vh) <= 0.5, `${at}: the tabs reach the screen's bottom (${Math.round(lib.nav.bottom)} of ${lib.vh})`);
      check(lib.gap != null && lib.gap >= 12, `${at}: the filter row and the quality chips are ${lib.gap} px apart`);
      if (theme === 'dark') await page.screenshot({ path: path.join(SHOTS, `library-${w}.png`) });
      // Now playing, its first screen
      await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-transport'); await sleep(500);
      const top = await page.evaluate(() => {
        const ov = document.querySelector('#nowplaying'); const o = ov.getBoundingClientRect(); const r = (s) => { const e = ov.querySelector(s); return e ? e.getBoundingClientRect() : null; };
        const vis = (s) => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== 'none' && e.getClientRects().length > 0; };
        const pg = ov.querySelector('.np-page');
        return { o: { top: o.top, bottom: o.bottom, left: o.left, right: o.right }, vh: innerHeight, vw: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth, iw: innerWidth, nav: vis('.bottomnav'), player: vis('.player'), npTop: r('.np-top'), big: r('.np-big'), title: r('.np-titles h1'), seek: r('#npseek'), transport: r('.np-transport'), vol: r('.np-vol'), dock: r('.np-dock'), over: Math.max(ov.scrollHeight - ov.clientHeight, pg.scrollHeight - pg.clientHeight), oldTabs: vis('#nowplaying .np-tabs'), sideSheet: vis('#nowplaying .np-sheet'), sheet: vis('#nowplaying .np-bsheet'), close: vis('#npsheetclose'), sections: ov.querySelectorAll('.np-sec, .np-jump').length, dockBtns: [...ov.querySelectorAll('.np-dock [data-npsheet]')].map((c) => `${c.tagName}:${c.textContent.trim()}`) };
      });
      check(!top.nav && !top.player && top.o.top === 0 && Math.abs(top.o.bottom - top.vh) <= 0.5 && top.iw === top.vw && top.sw <= top.vw, `${at}: Now playing takes the whole screen (tabs ${top.nav ? 'shown' : 'hidden'}, mini player ${top.player ? 'shown' : 'hidden'}, ${top.o.top}..${Math.round(top.o.bottom)} of ${top.vh}, width ${top.sw} of ${top.vw})`);
      check(top.transport && top.vol && top.dock && top.dock.bottom <= top.vh && top.over <= 1 && top.big.top - top.npTop.bottom >= 4, `${at}: the player is one screen that doesn't scroll (buttons end at ${top.dock && Math.round(top.dock.bottom)} of ${top.vh}, overflow ${top.over} px)`);
      const lefts = [top.big.left, top.title.left, top.seek.left].map(Math.round);
      check(lefts.every((l) => l === 16) && Math.round(top.big.right) === w - 16, `${at}: one 16 px side inset for the cover, title and seek (${lefts.join(', ')}; cover ends ${Math.round(top.big.right)})`);
      check(!top.oldTabs && !top.sideSheet && !top.sheet && !top.close && !top.sections, `${at}: no five-tab row, side sheet, close button or long scroll of sections on the first screen`);
      check(top.dockBtns.join(',') === 'BUTTON:Up next,BUTTON:Lyrics,BUTTON:More', `${at}: Up next, Lyrics and More as three buttons under the player (${top.dockBtns.join(' ')})`);
      if (theme === 'dark') await page.screenshot({ path: path.join(SHOTS, `nowplaying-${w}.png`) });
      // Lyrics: a sheet; synced lines follow in their own box
      await page.click('.np-dock [data-npsheet="lyrics"]'); await page.waitForSelector('.np-bsheet:not([hidden]) .lyric-lines'); await sleep(1600);
      const ly = await page.evaluate(() => { const box = document.querySelector('#nplyrics .lyric-lines'); const on = document.querySelector('#nplyrics .lyric-line.on'); const b = box && box.getBoundingClientRect(); const o = on && on.getBoundingClientRect(); const body = document.querySelector('.np-bsheet .np-sheet-body'); return { lines: !!on, boxTop: box ? box.scrollTop : 0, inBox: !!(b && o && o.top >= b.top - 1 && o.bottom <= b.bottom + 1), body: body.scrollTop, tab: document.querySelector('.np-stabs [aria-selected="true"]')?.textContent.trim() }; });
      check(ly.lines && ly.boxTop > 0 && ly.inBox && ly.tab === 'Lyrics', `${at}: Lyrics opens as a sheet and synced lines follow in their own box (scrolled ${ly.boxTop}, the current line in view ${ly.inBox})`);
      if (theme === 'dark') await page.screenshot({ path: path.join(SHOTS, `nowplaying-lyrics-${w}.png`) });
      // More: Details first; a redraw keeps the sheet's place and the focus on its Play
      await page.click('.np-stabs [data-npsheet="more"]'); await page.waitForSelector('.np-bsheet[data-tab="more"] #nppart-details'); await sleep(500);
      await page.$eval('.np-bsheet .np-sheet-body', (b) => { b.scrollTop = 120; });
      const before = await page.$eval('.np-bsheet .np-sheet-body', (b) => b.scrollTop);
      await page.click('.np-bsheet .np-strip [data-npt="toggle"]'); await sleep(900);
      const after = await page.evaluate(() => ({ top: document.querySelector('.np-bsheet .np-sheet-body').scrollTop, focus: !!document.activeElement && document.activeElement.matches('.np-strip [data-npt="toggle"]'), tab: document.querySelector('.np-bsheet').dataset.tab }));
      check(after.tab === 'more' && Math.abs(after.top - before) <= 4 && after.focus, `${at}: a redraw keeps the sheet, its place and the focus on its Play (${before} → ${after.top}, focus ${after.focus})`);
      if (theme === 'dark') await page.screenshot({ path: path.join(SHOTS, `nowplaying-more-${w}.png`) });
      // A finger's swipe (Pointer Events): down on the sheet's head closes it, down on the player closes Now playing
      const swipe = (sel, dy) => page.$eval(sel, (el, d) => {
        const b = el.getBoundingClientRect(); const x = b.left + b.width / 2; const y = b.top + Math.min(20, b.height / 2);
        const t = document.elementFromPoint(x, y) || el;
        const ev = (type, yy) => t.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: x, clientY: yy }));
        ev('pointerdown', y); for (let i = 1; i <= 5; i++) ev('pointermove', y + (d * i) / 5); ev('pointerup', y + d);
      }, dy);
      await swipe('.np-bsheet .np-sheet-body', 200); await sleep(300);
      check(!(await page.$eval('.np-bsheet', (e) => e.hidden)), `${at}: a swipe down inside the sheet's list doesn't close it (only its head does)`);
      await swipe('.np-bsheet .np-sheet-head', 200); await sleep(400);
      check(await page.$eval('.np-bsheet', (e) => e.hidden) && !(await page.$eval('#nowplaying', (e) => e.hidden)), `${at}: a swipe down on the sheet's head closes it, Now playing stays`);
      await swipe('.np-big', 200); await sleep(400);
      const closed = await page.evaluate(() => ({ hidden: document.querySelector('#nowplaying').hidden, focus: document.activeElement && document.activeElement.id, nav: getComputedStyle(document.querySelector('.bottomnav')).display }));
      check(closed.hidden && closed.focus === 'np' && closed.nav !== 'none', `${at}: a swipe down from the player closes it, the tabs come back and focus is on the mini player (${closed.focus})`);
      check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }
  }
  // A tablet keeps the player beside the open sheet, and switching speakers resets Up next and Lyrics scroll
  {
    const longQueue = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, uri: `track:${i + 1}`, title: `Song ${i + 1}`, artist: 'Dr. Peacock, Sefa', duration_ms: 210000 }));
    // Both speakers play unsynced lyrics so the 500 ms followLyrics timer on position_ms 61 s cannot race the post-switch
    // scroll=0 check, and switching back to Study hits cached lyrics synchronously without an intermediate Loading render
    // dropping keep.lyric (would restore 200 without sameZone).
    const unsyncedLyrics = { synced: false, source: 'file', lines: lyrics.lines.map(({ text }) => ({ text })) };
    const zLinn = { ...zone, queue: longQueue, now_playing: { ...np, item: longQueue[2] } };
    const zStudy = { ...zone, id: 'study', name: 'Study', output: 'upnp:study', queue: longQueue, now_playing: { ...np, item: { ...longQueue[1], id: 2, uri: 'track:2' } } };
    const tabFixtures = { ...fixtures, '/zones': { body: [zLinn, zStudy] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }, { id: 'upnp:study', name: 'Study', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/linn/queue': { body: longQueue }, '/zones/study/queue': { body: longQueue }, '/library/tracks/2/lyrics': { body: unsyncedLyrics }, '/library/tracks/3/lyrics': { body: unsyncedLyrics } };
    const { page, context } = await fx.create(browser, 1024, { fixtures: tabFixtures });
    await page.setViewportSize({ width: 1024, height: 768 });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zLinn, zStudy] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
    await fx.go(page, '/albums'); await page.waitForSelector('#np'); await sleep(600);
    await page.click('#npart'); await page.waitForSelector('#nowplaying:not([hidden]) .np-player', { timeout: 5000 });
    const t = await page.evaluate(() => { const ov = document.querySelector('#nowplaying'); const p = ov.querySelector('.np-player').getBoundingClientRect(); const sh = ov.querySelector('.np-sheet:not([hidden])'); const r = sh && sh.getBoundingClientRect(); return { open: !ov.hidden, sheet: !!r && r.width > 0, beside: !!r && p.right <= r.left + 1 && r.top < p.bottom, one: !!ov.querySelector('.np-dock, .np-bsheet') }; });
    check(t.open && t.sheet && t.beside && !t.one, `1024: a tablet keeps the player beside the open sheet (open ${t.open}, sheet ${t.sheet}, beside ${t.beside}, one screen ${t.one})`);
    await page.$eval('#nowplaying .np-sheet-body', (b) => { b.scrollTop = 180; });
    const qScrolled = await page.$eval('#nowplaying .np-sheet-body', (b) => b.scrollTop);
    await page.click('#npzone');
    await page.waitForSelector('#zonepop:not([hidden]) [data-zone="study"]');
    await page.click('#zonepop [data-zone="study"]');
    await page.waitForFunction(() => document.querySelector('#nowplaying .np-zone-name')?.textContent?.trim() === 'Study', null, { timeout: 5000 });
    const qAfterSwitch = await page.$eval('#nowplaying .np-sheet-body', (b) => b.scrollTop);
    check(qScrolled > 0 && qAfterSwitch === 0, `1024: switching speakers with Up next open resets sheet scroll (${qScrolled} -> ${qAfterSwitch})`);
    await page.click('#nowplaying .np-sheet-tabs [data-npsheet="lyrics"]');
    await page.waitForSelector('#nowplaying .lyric-lines .lyric-line');
    await page.click('#npzone');
    await page.waitForSelector('#zonepop:not([hidden]) [data-zone="linn"]');
    await page.click('#zonepop [data-zone="linn"]');
    await page.waitForFunction(() => document.querySelector('#nowplaying .np-zone-name')?.textContent?.trim() === 'Linn Klimax DS3:UPnP AV', null, { timeout: 5000 });
    await page.waitForSelector('#nowplaying .lyric-lines .lyric-line');
    await page.$eval('#nowplaying .lyric-lines', (l) => { l.scrollTop = 200; });
    const lyScrolled = await page.$eval('#nowplaying .lyric-lines', (l) => l.scrollTop);
    await page.click('#npzone');
    await page.waitForSelector('#zonepop:not([hidden]) [data-zone="study"]');
    await page.click('#zonepop [data-zone="study"]');
    await page.waitForFunction(() => document.querySelector('#nowplaying .np-zone-name')?.textContent?.trim() === 'Study', null, { timeout: 5000 });
    await page.waitForSelector('#nowplaying .lyric-lines .lyric-line');
    // Wait past renderLyrics()'s setTimeout(npRestore, 0) so a kept w.lyric (without sameZone) is applied before reading scrollTop.
    await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(r), 50)));
    const lyAfterSwitch = await page.$eval('#nowplaying .lyric-lines', (l) => l.scrollTop);
    check(lyScrolled > 0 && lyAfterSwitch === 0, `1024: switching speakers with Lyrics open resets lyrics scroll (${lyScrolled} -> ${lyAfterSwitch})`);
    await context.close();
  }
  // Two-finger touches (by identifier), swipe pointerId, and background visibilitychange clearing [data-dragging]
  {
    let sock = null;
    const { page, context, state } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await page.setViewportSize({ width: 360, height: 800 });
    await fx.go(page, '/albums'); await page.waitForSelector('#np');
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-big');
    await waitNpSettled(page);
    const cdp = await context.newCDPSession(page);
    const big = await page.$eval('#nowplaying .np-big', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    // 1. Two fingers: finger 1's swipe ends with a real pointerup while finger 2 rests on .np-big (Chromium cancels a CDP swipe once a second finger lands, so the events are made here)
    await page.evaluate(({ x, y }) => {
      const t = document.querySelector('#nowplaying .np-big');
      const pt = (id, cx) => new Touch({ identifier: id, target: t, clientX: cx, clientY: y });
      const touch = (type, all, ch) => t.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: all, targetTouches: all, changedTouches: ch }));
      const ptr = (type, id, prim, cx) => t.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: id, pointerType: 'touch', isPrimary: prim, button: 0, clientX: cx, clientY: y }));
      const a = pt(11, x - 40); const b = pt(12, x + 40);
      touch('touchstart', [a], [a]); ptr('pointerdown', 21, true, x - 40);
      touch('touchstart', [a, b], [b]); ptr('pointerdown', 22, false, x + 40);
      for (let i = 1; i <= 3; i++) ptr('pointermove', 21, true, x - 40 - i * 6);
      ptr('pointerup', 21, true, x - 58); touch('touchend', [b], [pt(11, x - 58)]);
    }, big);
    const swipeEnded = await page.$eval('#nowplaying', (o) => Number(o.dataset.swiped || 0) > 0);
    check(swipeEnded, '360x800 two fingers: the swipe ended as a swipe');
    await sleep(100);
    sock.send(JSON.stringify({ type: 'zone', seq: 1, state: { ...zone, queue_index: 1, now_playing: { ...np, index: 1, item: { ...np.item, id: 2, uri: 'track:2', title: 'Flowing River' } } } }));
    await page.waitForFunction(() => /Flowing River/.test(document.querySelector('#np .np-title')?.textContent || ''), null, { timeout: 5000 });
    await sleep(150);
    const heldBySecondFinger = await page.$eval('#nowplaying .np-titles h1', (h) => h.textContent);
    check(/Come On/.test(heldBySecondFinger), `360x800 two fingers: swipe ending keeps second resting finger holding background redraw ("${heldBySecondFinger}")`);
    // 2. While finger 2 still rests, tapping a dock button and sheet tab draws at once
    await page.evaluate(() => document.querySelector('#nowplaying .np-dock [data-npsheet="queue"]').click());
    const sheetAtOnce = await page.evaluate(() => { const sh = document.querySelector('#nowplaying .np-bsheet'); return !!sh && !sh.hidden && sh.dataset.tab === 'queue'; });
    check(sheetAtOnce, `360x800 two fingers: tapping Up next while a finger rests draws the sheet at once`);
    await page.evaluate(() => document.querySelector('#nowplaying .np-stabs [data-npsheet="lyrics"]').click());
    const tabAtOnce = await page.evaluate(() => document.querySelector('#nowplaying .np-bsheet')?.dataset.tab === 'lyrics');
    check(tabAtOnce, `360x800 two fingers: tapping Lyrics tab while a finger rests draws it at once`);
    await page.evaluate(() => document.querySelector('#nowplaying #npgrab').click());
    await page.evaluate(({ x, y }) => { const t = document.querySelector('#nowplaying .np-big'); const p = new Touch({ identifier: 12, target: t, clientX: x + 40, clientY: y }); t.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [p] })); }, big);
    await page.waitForFunction(() => document.querySelector('#nowplaying .np-bsheet')?.hidden, null, { timeout: 3000 });
    await page.waitForFunction(() => /Flowing River/.test(document.querySelector('#nowplaying .np-titles h1')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
    // 3. onNpSwipeDone compares pointerId instead of only isPrimary
    await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying')?.dataset.swiped || 0) >= 420, null, { timeout: 2000 });
    await page.evaluate(({ x, y }) => {
      const t = document.querySelector('#nowplaying .np-big');
      t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 31, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y }));
      t.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 31, pointerType: 'touch', isPrimary: true, clientX: x - 15, clientY: y }));
      document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 32, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y }));
    }, big);
    sock.send(JSON.stringify({ type: 'zone', seq: 2, state: { ...zone, queue_index: 2, now_playing: { ...np, index: 2, item: { ...np.item, id: 3, uri: 'track:3', title: 'Illusions' } } } }));
    await page.waitForFunction(() => /Illusions/.test(document.querySelector('#np .np-title')?.textContent || ''), null, { timeout: 5000 });
    await sleep(150);
    const stillSwipingTitle = await page.$eval('#nowplaying .np-titles h1', (h) => h.textContent);
    check(/Flowing River/.test(stillSwipingTitle), `360x800 swipe pointerId: another pointerup does not clear active swipe hold ("${stillSwipingTitle}")`);
    await page.evaluate(({ x, y }) => {
      const t = document.querySelector('#nowplaying .np-big');
      t.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 31, pointerType: 'touch', isPrimary: true, clientX: x - 15, clientY: y }));
    }, big);
    const drawnAfterOwnUp = await page.waitForFunction(() => /Illusions/.test(document.querySelector('#nowplaying .np-titles h1')?.textContent || ''), null, { timeout: 3000 }).then(() => true, () => false);
    check(drawnAfterOwnUp, '360x800 swipe pointerId: own pointerup releases the swipe hold');
    // 3b. pointerdown before touchstart (Chromium/Android WebView): pointerup releases touch hold without waiting for touchend
    await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying')?.dataset.swiped || 0) >= 420, null, { timeout: 2000 });
    await page.evaluate(({ x, y }) => {
      const t = document.querySelector('#nowplaying .np-big');
      const p = typeof Touch === 'function' ? new Touch({ identifier: 13, target: t, clientX: x + 15, clientY: y }) : { identifier: 13, target: t, clientX: x + 15, clientY: y };
      t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 33, pointerType: 'touch', isPrimary: true, button: 0, clientX: x + 15, clientY: y }));
      t.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [p], targetTouches: [p], changedTouches: [p] }));
      for (let i = 1; i <= 3; i++) t.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 33, pointerType: 'touch', isPrimary: true, clientX: x + 15 - i * 6, clientY: y }));
    }, big);
    sock.send(JSON.stringify({ type: 'zone', seq: 21, state: { ...zone, queue_index: 2, now_playing: { ...np, index: 2, item: { ...np.item, id: 30, uri: 'track:30', title: 'Midnight Echo' } } } }));
    await page.waitForFunction(() => /Midnight Echo/.test(document.querySelector('#np .np-title')?.textContent || ''), null, { timeout: 5000 });
    await sleep(100);
    const heldBeforePtrUp = await page.$eval('#nowplaying .np-titles h1', (h) => h.textContent);
    await page.evaluate(({ x, y }) => {
      const t = document.querySelector('#nowplaying .np-big');
      t.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 33, pointerType: 'touch', isPrimary: true, clientX: x - 3, clientY: y }));
    }, big);
    const drawnAtPtrUp = await page.waitForFunction(() => /Midnight Echo/.test(document.querySelector('#nowplaying .np-titles h1')?.textContent || ''), null, { timeout: 1200 }).then(() => true, () => false);
    await page.evaluate(({ x, y }) => {
      const t = document.querySelector('#nowplaying .np-big');
      const p = typeof Touch === 'function' ? new Touch({ identifier: 13, target: t, clientX: x - 3, clientY: y }) : { identifier: 13, target: t, clientX: x - 3, clientY: y };
      t.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [p] }));
    }, big);
    check(/Illusions/.test(heldBeforePtrUp) && drawnAtPtrUp, `360x800 pointerdown-before-touchstart: pointerup releases touch hold before touchend (held="${heldBeforePtrUp}", drawn=${drawnAtPtrUp})`);
    // 4. Real touch drag on #npvol far from thumb without a pending track redraw, then visibilitychange hidden:
    // clears both [data-dragging] and internal touchDrag so a later near-thumb touch does not snap back
    const volBox = await page.$eval('#nowplaying #npvol', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; });
    const farX = Math.round(volBox.left + volBox.width * 0.85);
    const volY = Math.round(volBox.top + volBox.height / 2);
    await page.evaluate(({ x, y }) => {
      const v = document.querySelector('#nowplaying #npvol');
      const t = typeof Touch === 'function' ? new Touch({ identifier: 41, target: v, clientX: x, clientY: y }) : { identifier: 41, target: v, clientX: x, clientY: y };
      v.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
      v.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 41, pointerType: 'touch', isPrimary: true, button: 0, clientX: x, clientY: y }));
    }, { x: farX, y: volY });
    const volDraggingBeforeVis = await page.$eval('#nowplaying #npvol', (el) => !!el.dataset.dragging);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
      delete document.visibilityState;
    });
    const volDraggingAfterVis = await page.$eval('#nowplaying #npvol', (el) => !!el.dataset.dragging);
    // Remote update sets volume to 60; touching near 60% later must not reuse stale touchDrag (startVal 20)
    sock.send(JSON.stringify({ type: 'zone', seq: 3, state: { ...zone, queue_index: 2, volume: { percent: 60, muted: false }, now_playing: { ...np, index: 2, item: { ...np.item, id: 3, uri: 'track:3', title: 'Illusions' } } } }));
    await page.waitForFunction(() => document.querySelector('#nowplaying #npvol')?.value === '60', null, { timeout: 5000 });
    const nearX = Math.round(volBox.left + volBox.width * 0.6);
    const nearDragPrevented = await page.evaluate(({ x, y }) => {
      const v = document.querySelector('#nowplaying #npvol');
      const down = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 42, pointerType: 'touch', isPrimary: true, button: 0, clientX: x, clientY: y });
      v.dispatchEvent(down);
      v.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 42, pointerType: 'touch', isPrimary: true, clientX: x + 15, clientY: y }));
      v.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 42, pointerType: 'touch', isPrimary: true, clientX: x + 15, clientY: y }));
      return { prevented: down.defaultPrevented, val: Number(v.value) };
    }, { x: nearX, y: volY });
    check(volDraggingBeforeVis && !volDraggingAfterVis && !nearDragPrevented.prevented && nearDragPrevented.val === 60, `360x800 visibilitychange: real touch drag on #npvol clears touchDrag and data-dragging without track redraw (${JSON.stringify({ volDraggingBeforeVis, volDraggingAfterVis, nearDragPrevented })})`);
    // 4b. Near-thumb drag on #npvol (touchDrag === null) interrupted by visibilitychange restores committed volume
    await page.evaluate(({ x, y }) => {
      const v = document.querySelector('#nowplaying #npvol');
      v.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 43, pointerType: 'touch', isPrimary: true, button: 0, clientX: x, clientY: y }));
      v.value = '85';
      v.dispatchEvent(new Event('input', { bubbles: true }));
    }, { x: nearX, y: volY });
    const nearChangedDuring = await page.evaluate(() => ({ val: Number(document.querySelector('#nowplaying #npvol').value), drag: !!document.querySelector('#nowplaying #npvol').dataset.dragging, lbl: document.querySelector('#nowplaying [data-vollevel]')?.textContent }));
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
      delete document.visibilityState;
    });
    const nearAfterCancel = await page.evaluate(() => ({ val: Number(document.querySelector('#nowplaying #npvol').value), drag: !!document.querySelector('#nowplaying #npvol').dataset.dragging, lbl: document.querySelector('#nowplaying [data-vollevel]')?.textContent }));
    check(nearChangedDuring.drag && nearChangedDuring.val === 85 && !nearAfterCancel.drag && nearAfterCancel.val === 60 && nearAfterCancel.lbl === '60 %',
      `360x800 visibilitychange: near-thumb drag without change restores committed #npvol (${JSON.stringify({ nearChangedDuring, nearAfterCancel })})`);
    // 5. visibilitychange hidden also clears [data-dragging] on #npseek and #npvol and flushes held song redraw
    await page.evaluate(() => {
      document.querySelector('#nowplaying #npseek').dataset.dragging = '1';
      document.querySelector('#nowplaying #npvol').dataset.dragging = '1';
    });
    sock.send(JSON.stringify({ type: 'zone', seq: 4, state: { ...zone, queue_index: 3, volume: { percent: 60, muted: false }, now_playing: { ...np, index: 3, item: { ...np.item, id: 4, uri: 'track:4', title: 'Bad Dreams' } } } }));
    await page.waitForFunction(() => /Bad Dreams/.test(document.querySelector('#np .np-title')?.textContent || ''), null, { timeout: 5000 });
    await sleep(100);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
      delete document.visibilityState;
    });
    const afterVis = await page.evaluate(() => ({
      dragging: document.querySelectorAll('#nowplaying [data-dragging]').length,
      title: document.querySelector('#nowplaying .np-titles h1')?.textContent || '',
    }));
    check(afterVis.dragging === 0 && /Bad Dreams/.test(afterVis.title), `360x800 visibilitychange: clears [data-dragging] and draws held song (${JSON.stringify(afterVis)})`);
    check(!state.errors.length, `360x800 two-finger/visibility: no page errors`);
    await context.close();
  }
  {
    // (the emulator's song: a title only, and a quality chip that ends in the middle of the screen. A finger is
    // wide and the nearest thing gets it: the chip, or the seek bar once that stands 2 px higher)
    const it = { id: 1, uri: 'track:1', title: 'Tone', artist: '', album: '', duration_ms: 120000 };
    const tone = { ...zone, queue: [1, 2, 3].map((id) => ({ id, uri: `track:${id}`, title: 'Tone', artist: '' })), now_playing: { item: it, index: 0, position_ms: 6000, duration_ms: 120000, source_format: fmt, output_format: fmt, signal_path: { stages: [], bit_perfect: true, lossless: true, summary: '' } } };
    const { page, context } = await fx.create(browser, 320, { mobile: true, touch: true, fixtures: { ...fixtures, '/zones': { body: [tone] } } });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [tone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await page.setViewportSize({ width: 320, height: 640 }); await fx.go(page, '/albums'); await page.waitForSelector('#main .grid .tile');
    // (24 px put in for the status bar and the gesture bar)
    await page.evaluate(async () => { const s = new CSSStyleSheet(); s.replaceSync((await (await fetch('/app.css')).text()).replace(/env\(safe-area-inset-(top|bottom)(, 0px)?\)/g, '24px')); document.adoptedStyleSheets = [s]; });
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-transport');
    await waitNpSettled(page);
    const seeks = []; page.on('request', (r) => { if (r.method() === 'POST' && /"seek"/.test(r.postData() || '')) seeks.push(r.postData()); });
    const on = await page.evaluate(() => { window.addEventListener('pointerdown', (e) => { window.__down = e.target.id || String(e.target.className); }, { capture: true, once: true }); const r = (s) => document.querySelector(`#nowplaying ${s}`).getBoundingClientRect(); return { seek: Math.round(r('#npseek').top), vol: Math.round(r('.np-vol').height), steps: document.querySelectorAll('#nowplaying .np-vol .vol-step, #nowplaying [data-volstep]').length }; });
    const cdp = await context.newCDPSession(page); const finger = (y) => [{ x: 160, y, radiusX: 12, radiusY: 12, force: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: finger(352) });
    for (let i = 1; i <= 12; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: finger(352 - i * 18) }); await sleep(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    // (the finger starts at 352, as in the emulator: that is "just above" only while the bar's touch area begins at about 363)
    const opened = await page.waitForFunction(() => {
      const sh = document.querySelector('#nowplaying .np-bsheet');
      const tabs = document.querySelector('#nowplaying .np-sheet-tabs');
      return !!sh && !sh.hidden && sh.dataset.tab === 'queue' && (tabs?.getBoundingClientRect().height || 0) > 0;
    }, null, { timeout: 5000 }).then(() => true, () => false);
    check(on.steps === 0 && on.vol <= 20 && on.seek > 358 && on.seek < 370 && opened && !seeks.length, `320x640: the volume row has no −/+ buttons and is as low as its slider, and a swipe up from just above the seek bar opens Up next and doesn't seek (${JSON.stringify({ ...on, down: await page.evaluate(() => window.__down), opened, seeks })})`);
    await context.close();
  }
  // Landscape with a notch: .overlay adds env(safe-area-inset-left/right), so .np2.compact must not double it
  {
    const { page, context } = await fx.create(browser, 740, { mobile: true, touch: true, fixtures });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await page.setViewportSize({ width: 740, height: 360 });
    await fx.go(page, '/albums'); await page.waitForSelector('#np');
    await page.evaluate(async () => { const s = new CSSStyleSheet(); s.replaceSync((await (await fetch('/app.css')).text()).replace(/env\(safe-area-inset-(left|right)(, 0px)?\)/g, '48px')); document.adoptedStyleSheets = [s]; });
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-transport');
    const pad = await page.evaluate(() => {
      const ov = getComputedStyle(document.querySelector('#nowplaying'));
      const np = getComputedStyle(document.querySelector('#nowplaying .np2.compact'));
      return { ovL: parseFloat(ov.paddingLeft), ovR: parseFloat(ov.paddingRight), npL: parseFloat(np.paddingLeft), npR: parseFloat(np.paddingRight) };
    });
    check(pad.ovL === 48 && pad.ovR === 48 && pad.npL <= 20 && pad.npR <= 20, `740x360 landscape notch: .overlay applies 48 px safe area once without .np2.compact doubling it (${JSON.stringify(pad)})`);
    const seeks = [];
    page.on('request', (r) => { if (r.method() === 'POST' && /"seek"/.test(r.postData() || '')) seeks.push(r.postData()); });
    const cdp = await context.newCDPSession(page);
    const touch = (x, y) => [{ x, y, radiusX: 12, radiusY: 12, force: 1 }];
    const sb1 = await page.$eval('#npseek', (el) => { el.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: document.querySelector('#nowplaying .np2.compact').scrollTop }; });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(sb1.x, sb1.y) });
    for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(sb1.x, sb1.y - i * 16) }); await sleep(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(250);
    const landUp = await page.evaluate(() => ({ open: !document.querySelector('#nowplaying').hidden, sheet: !document.querySelector('#nowplaying .np-bsheet').hidden, top: document.querySelector('#nowplaying .np2.compact').scrollTop }));
    check(landUp.open && !landUp.sheet && !seeks.length && landUp.top > sb1.top, `740x360 landscape: swipe up on #npseek scrolls .np2.compact without opening Up next or seeking (${JSON.stringify({ sb1, landUp, seeks })})`);
    await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying')?.dataset.swiped || 0) >= 420, null, { timeout: 2000 });
    const sb2 = await page.$eval('#npseek', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: document.querySelector('#nowplaying .np2.compact').scrollTop }; });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(sb2.x, sb2.y) });
    for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(sb2.x, sb2.y + i * 16) }); await sleep(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(250);
    const landDown = await page.evaluate(() => ({ open: !document.querySelector('#nowplaying').hidden, sheet: !document.querySelector('#nowplaying .np-bsheet').hidden, top: document.querySelector('#nowplaying .np2.compact').scrollTop }));
    check(landDown.open && !landDown.sheet && !seeks.length && landDown.top < sb2.top, `740x360 landscape: swipe down on #npseek scrolls .np2.compact back without closing Now playing or seeking (${JSON.stringify({ sb2, landDown, seeks })})`);
    await context.close();
  }
  // 412x915 tall phone: tapping #npseek while #npmore menu is open closes the menu without seeking,
  // and a second finger touching #npseek while another finger rests on .np-big is prevented from seeking
  {
    const { page, context, state } = await fx.create(browser, 412, { mobile: true, touch: true, fixtures });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await page.setViewportSize({ width: 412, height: 1100 });
    await fx.go(page, '/albums'); await page.waitForSelector('#np');
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) #npseek');
    await waitNpSettled(page);
    const seeks = [];
    page.on('request', (r) => { if (r.method() === 'POST' && /"seek"/.test(r.postData() || '')) seeks.push(r.postData()); });
    await page.click('#npmore');
    await page.waitForSelector('.menu:not([hidden])');
    const cdp = await context.newCDPSession(page);
    const sb = await page.$eval('#npseek', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width * 0.75, y: r.top + r.height / 2, val: el.value }; });
    const touchPt = (x, y) => [{ x, y, radiusX: 12, radiusY: 12, force: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touchPt(sb.x, sb.y) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(250);
    const afterMenuTap = await page.evaluate(() => ({ menuHidden: document.querySelector('.menu').hidden, val: document.querySelector('#npseek').value }));
    check(afterMenuTap.menuHidden && !seeks.length && afterMenuTap.val === sb.val, `412x1100: tapping #npseek with #npmore menu open closes menu without seeking (${JSON.stringify({ afterMenuTap, seeks, before: sb.val })})`);
    const big = await page.$eval('.np-big', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.evaluate(() => {
      window.__secondSeekPrevented = null;
      document.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2 && e.target.closest('#npseek')) window.__secondSeekPrevented = e.defaultPrevented;
      }, false);
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: big.x, y: big.y, radiusX: 12, radiusY: 12, force: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: big.x, y: big.y, radiusX: 12, radiusY: 12, force: 1 }, { id: 2, x: sb.x, y: sb.y, radiusX: 12, radiusY: 12, force: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ id: 1, x: big.x, y: big.y, radiusX: 12, radiusY: 12, force: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(150);
    const secPrevented = await page.evaluate(() => window.__secondSeekPrevented);
    check(secPrevented === true && !seeks.length, `412x1100: second finger on #npseek while first rests on .np-big is prevented from seeking (${JSON.stringify({ secPrevented, seeks })})`);
    check(!state.errors.length, `412x1100: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
    await context.close();
  }
  // 360x640 & 360x800: vertical swipes starting on #npseek open Up next / close Now playing without seeking,
  // horizontal drags and taps on #npseek still seek, and #npmute/#npvol keep 44 px clear of .np-dock with no -/+ buttons
  for (const [w, h] of [[360, 640], [360, 800]]) {
    const { page, context, state } = await fx.create(browser, w, { mobile: true, touch: true, fixtures });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await page.setViewportSize({ width: w, height: h });
    await fx.go(page, '/albums'); await page.waitForSelector('#main .grid .tile');
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) #npseek');
    const seen = await page.evaluate(async () => { const out = new Set(); for (let i = 0; i < 40; i++) { out.add(document.querySelector('#nowplaying .np2').className); await new Promise((r) => requestAnimationFrame(r)); } return [...out]; });
    check(seen.length === 1 && !/np-scroll/.test(seen[0]), `${w}x${h}: at the usual text size Now playing doesn't scroll, and doesn't turn that on and off (${JSON.stringify(seen)})`);
    await waitNpSettled(page);
    const volReach = await page.evaluate(() => {
      const dock = document.querySelector('#nowplaying .np-dock').getBoundingClientRect();
      const trBot = Math.max(...[...document.querySelectorAll('#nowplaying .np-transport [data-npt="shuffle"], #nowplaying .np-transport [data-npt="next"], #nowplaying .np-transport [data-npt="repeat"]')].map((b) => {
        const br = b.getBoundingClientRect();
        const bb = getComputedStyle(b, '::before');
        return br.bottom - (parseFloat(bb.bottom) || 0);
      }));
      const mute = document.querySelector('#nowplaying #npmute');
      const sl = document.querySelector('#nowplaying #npvol');
      const lvl = document.querySelector('#nowplaying .np-vol .vol-level');
      const mb = mute.getBoundingClientRect();
      const sb = sl.getBoundingClientRect();
      const lb = lvl.getBoundingClientRect();
      const bef = getComputedStyle(mute, '::before');
      const mTop = Math.max(trBot, mb.top + (parseFloat(bef.top) || 0));
      const mBot = Math.min(dock.top, mb.bottom - (parseFloat(bef.bottom) || 0));
      const cx = mb.left + mb.width / 2;
      const mid = (r) => r.top + r.height / 2;
      return {
        steps: document.querySelectorAll('#nowplaying .np-vol .vol-step, #nowplaying [data-volstep]').length,
        muteH: Math.round(mBot - mTop),
        muteTopHit: document.elementFromPoint(cx, mTop + 1)?.closest('button') === mute,
        muteBotHit: document.elementFromPoint(cx, mBot - 1)?.closest('button') === mute,
        sliderH: Math.round(sb.height),
        sliderW: Math.round(sb.width),
        gapLeft: Math.round(sb.left - mb.right),
        gapRight: Math.round(lb.left - sb.right),
        inline: Math.max(mid(mb), mid(sb), mid(lb)) - Math.min(mid(mb), mid(sb), mid(lb)) <= 4,
      };
    });
    check(volReach.steps === 0 && volReach.muteH >= 44 && volReach.muteTopHit && volReach.muteBotHit && volReach.sliderH >= 44 && volReach.sliderW >= 150 && volReach.inline && volReach.gapLeft <= 12 && volReach.gapRight <= 12, `${w}x${h}: no -/+ buttons, Mute and slider keep 44 px touch clear of transport and dock, and slider fills row (${JSON.stringify(volReach)})`);
    if (h === 640) {
      const seeks = [];
      page.on('request', (r) => { if (r.method() === 'POST' && /"seek"/.test(r.postData() || '')) seeks.push(JSON.parse(r.postData())); });
      const sb = await page.$eval('#npseek', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 8, left: r.left, width: r.width, val: el.value }; });
      const cdp = await context.newCDPSession(page);
      const touch = (x, y) => [{ x, y, radiusX: 12, radiusY: 12, force: 1 }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(sb.x, sb.y) });
      for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(sb.x, sb.y - i * 16) }); await sleep(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const upOpened = await page.waitForFunction(() => document.querySelector('#nowplaying .np-bsheet:not([hidden])')?.dataset.tab === 'queue', null, { timeout: 5000 }).then(() => true, () => false);
      const valAfterUp = await page.$eval('#npseek', (el) => el.value);
      check(upOpened && !seeks.length && valAfterUp === sb.val, `360x640: swipe up starting on #npseek opens Up next without seeking (${JSON.stringify({ upOpened, seeks, before: sb.val, after: valAfterUp })})`);
      const upFocus = await page.evaluate(() => { const a = document.activeElement; return a?.closest('.np-sheet-tabs') ? a.dataset.npsheet : a?.id || a?.tagName; });
      check(upFocus === 'queue', `360x640: Up next opened by a swipe has the focus on its tab (${upFocus})`);
      if (upOpened) {
        await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying')?.dataset.swiped || 0) >= 420, null, { timeout: 2000 });
        await page.click('#npgrab');
        await page.waitForFunction(() => document.querySelector('#nowplaying .np-bsheet')?.hidden, null, { timeout: 5000 });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(sb.x, sb.y) });
        for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(sb.x, sb.y + i * 16) }); await sleep(16); }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const closedBySeekSwipe = await page.waitForFunction(() => document.querySelector('#nowplaying')?.hidden, null, { timeout: 5000 }).then(() => true, () => false);
        check(closedBySeekSwipe && !seeks.length, `360x640: swipe down starting on #npseek closes Now playing without seeking (${JSON.stringify({ closedBySeekSwipe, seeks })})`);
        await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) #npseek');
        await waitNpSettled(page);
      }
      const waitSeek1 = page.waitForRequest((r) => r.method() === 'POST' && /"seek"/.test(r.postData() || ''), { timeout: 10000 }).catch(() => null);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(sb.x, sb.y) });
      for (let i = 1; i <= 8; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(sb.x + i * 12, sb.y) }); await sleep(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const seek1 = await waitSeek1;
      const afterHoriz = await page.evaluate(() => ({ hidden: document.querySelector('#nowplaying').hidden, sheet: !document.querySelector('#nowplaying .np-bsheet').hidden }));
      check(!!seek1 && seeks.length === 1 && seeks[0].position_ms > 115000 && !afterHoriz.hidden && !afterHoriz.sheet, `360x640: horizontal drag on #npseek seeks without opening a sheet (${JSON.stringify({ seeks, afterHoriz })})`);
      const tapX = sb.left + sb.width * 0.25;
      const waitSeek2 = page.waitForRequest((r) => r.method() === 'POST' && /"seek"/.test(r.postData() || ''), { timeout: 10000 }).catch(() => null);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(tapX, sb.y) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const seek2 = await waitSeek2;
      check(!!seek2 && seeks.length === 2 && seeks[1].position_ms < 90000, `360x640: touch tap on #npseek still seeks (${JSON.stringify({ seeks })})`);
      // A second tap whose finger is down when the first seek's answer draws Now playing again: it seeks too
      await sleep(500);
      const isSeek = (r) => r.method() === 'POST' && /"seek"/.test(r.postData() || '');
      const at = (f) => touch(sb.left + sb.width * f, sb.y);
      const answer = fx.held(); state.delay = (v, m) => (m === 'POST' && v.startsWith('/zones/') ? answer.wait : 0);
      seeks.length = 0;
      const first = page.waitForRequest(isSeek, { timeout: 10000 }).catch(() => null);
      const firstBack = page.waitForResponse((r) => isSeek(r.request()), { timeout: 10000 }).catch(() => null);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0.6) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await first;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0.8) });
      await page.evaluate(() => { window.__sk = document.querySelector('#npseek'); });
      state.delay = 0; answer.go(); const back = !!(await firstBack); await sleep(300);
      const second = page.waitForRequest(isSeek, { timeout: 3000 }).catch(() => null);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      check(back && !!(await second) && seeks.length === 2 && seeks[1].position_ms > seeks[0].position_ms, `360x640: a tap on #npseek held while Now playing is drawn again still seeks (${JSON.stringify({ back, seeks })})`);
      const drawn = await page.waitForFunction(() => document.querySelector('#npseek') !== window.__sk, null, { timeout: 5000 }).then(() => true, () => false);
      check(drawn, '360x640: Now playing is drawn again once the finger is up');
      // A pen without touch events (Windows): one seek for a drag, none for a swipe up
      await sleep(500); seeks.length = 0;
      const pen = (type, x, y) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen' });
      await pen('mousePressed', sb.left + sb.width * 0.3, sb.y);
      for (let i = 1; i <= 8; i++) { await pen('mouseMoved', sb.left + sb.width * 0.3 + i * 12, sb.y); await sleep(16); }
      await pen('mouseReleased', sb.left + sb.width * 0.3 + 96, sb.y); await sleep(600);
      check(seeks.length === 1, `360x640: a pen's drag on #npseek seeks once (${JSON.stringify({ seeks })})`);
      seeks.length = 0;
      await pen('mousePressed', sb.left + sb.width * 0.7, sb.y);
      for (let i = 1; i <= 10; i++) { await pen('mouseMoved', sb.left + sb.width * 0.7, sb.y - i * 16); await sleep(16); }
      await pen('mouseReleased', sb.left + sb.width * 0.7, sb.y - 160); await sleep(600);
      const penUp = await page.evaluate(() => document.querySelector('#nowplaying .np-bsheet:not([hidden])')?.dataset.tab === 'queue');
      check(penUp && !seeks.length, `360x640: a pen's swipe up on #npseek opens Up next without seeking (${JSON.stringify({ penUp, seeks })})`);
      // Now playing closed while the pen is down on the seek bar: it draws again when it is opened next
      if (penUp) { await page.click('#npgrab'); await page.waitForFunction(() => document.querySelector('#nowplaying .np-bsheet')?.hidden, null, { timeout: 5000 }); }
      seeks.length = 0;
      await pen('mousePressed', sb.left + sb.width * 0.5, sb.y);
      const pressed = await page.evaluate(() => !!document.querySelector('#npseek[data-dragging]'));
      await page.evaluate(() => document.querySelector('#npclose').click());
      await page.waitForFunction(() => document.querySelector('#nowplaying').hidden, null, { timeout: 5000 });
      await pen('mouseReleased', sb.left + sb.width * 0.5, sb.y); await sleep(300);
      const held = await page.evaluate(() => !!document.querySelector('#npseek[data-dragging]'));
      check(pressed && !held && !seeks.length, `360x640: a pen let go after Now playing closed leaves no seek bar held and seeks nothing (${JSON.stringify({ pressed, held, seeks })})`);
    }
    check(!state.errors.length, `${w}x${h}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
    await context.close();
  }
  // 844x390 landscape with notch and Layout: Desktop on a phone: sidebar and player clear safe areas
  {
    const { page, context, state } = await fx.create(browser, 844, { mobile: true, touch: true, fixtures });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); localStorage.setItem('pm.layout', 'desktop'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await page.setViewportSize({ width: 844, height: 390 });
    await fx.go(page, '/albums'); await page.waitForSelector('#main .grid .tile');
    await page.evaluate(async () => { const s = new CSSStyleSheet(); s.replaceSync((await (await fetch('/app.css')).text()).replace(/env\(safe-area-inset-(left|right)(, 0px)?\)/g, '47px')); document.adoptedStyleSheets = [s]; });
    await page.screenshot({ path: path.join(SHOTS, 'desktop-landscape-notch-844x390.png') });
    const notch = await page.evaluate(() => {
      const pl = getComputedStyle(document.querySelector('.player'));
      const mn = getComputedStyle(document.querySelector('.main'));
      const sb = document.querySelector('.sidebar');
      const sbCs = getComputedStyle(sb);
      const nav = document.querySelector('.sidebar .nav-item').getBoundingClientRect();
      return {
        shell: document.documentElement.dataset.shell,
        playerPadL: parseFloat(pl.paddingLeft),
        playerPadR: parseFloat(pl.paddingRight),
        mainPadR: parseFloat(mn.paddingRight),
        sidebarW: Math.round(sb.getBoundingClientRect().width),
        sidebarPadL: parseFloat(sbCs.paddingLeft),
        sidebarPadR: parseFloat(sbCs.paddingRight),
        navW: Math.round(nav.width),
        navLeft: Math.round(nav.left),
      };
    });
    check(notch.shell === 'desktop' && notch.playerPadL >= 47 && notch.playerPadR >= 47 && notch.mainPadR >= 47 && notch.sidebarW >= 106 && notch.navLeft >= 47 && notch.navW >= 44, `844x390 landscape notch + Layout: Desktop keeps sidebar and player clear of 47 px notch (${JSON.stringify(notch)})`);
    check(!state.errors.length, `844x390 desktop notch: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
    await context.close();
  }
  // The quality line: the box is as wide as its words (the player bar's 150 px limit cut it), at most the screen
  for (const w of [320, 360, 412]) {
    const hi = { ...fmt, rate_hz: 96000, bits: 24 }; const out = { ...fmt, rate_hz: 48000, bits: 24 };
    for (const [service, tier, whole] of [['stream', '', true], ['qobuz', 'a tier with a name that is far too long for any phone', false]]) {
      const z = { ...zone, now_playing: { ...np, source_format: hi, output_format: out, format: { codec: 'FLAC', lossless: true, service, tier } } };
      const { page, context } = await fx.create(browser, w, { mobile: true, fixtures: { ...fixtures, '/zones': { body: [z] } } });
      await page.setViewportSize({ width: w, height: 800 });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z] })); });
      await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      await fx.go(page, '/albums'); await page.waitForSelector('#main .grid .tile');
      await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) #npquality'); await sleep(500);
      const q = await page.$eval('#npquality', (e) => { const s = e.lastElementChild; const b = e.getBoundingClientRect(); const r = s.getBoundingClientRect(); const pad = parseFloat(getComputedStyle(e).paddingRight); return { text: s.textContent, inside: r.left >= b.left && r.right <= b.right - pad + 1, spill: Math.round(e.scrollWidth - e.clientWidth), cut: s.scrollWidth > s.clientWidth, right: Math.round(b.right), box: Math.round(b.width) }; });
      check(q.inside && q.spill <= 0 && q.right <= w - 16 && q.cut === !whole && (!whole || q.text === 'FLAC 96/24 → 48 kHz · your library'), `${w}: the quality line's words stay inside its box, ${whole ? 'whole' : 'the end as "…"'} (${JSON.stringify(q)})`);
      await page.screenshot({ path: path.join(SHOTS, `quality-${whole ? 'stream' : 'long'}-${w}.png`) });
      await context.close();
    }
  }
  // Long title sheet overflow at 360x640, volume −/+ 44 px touch reach at 360x640 & 320x640, and
  // 200% text size layout on Now playing and its sheet (no .np-vol/.np-dock overlap, no horizontal overflow).
  {
    const longItem = { id: 1, uri: 'track:1', title: 'Journey Through Time (Extended Festival Mix)', artist: 'Dr. Peacock, Sefa', album: 'Frenchcore Worldwide 02', duration_ms: 230000 };
    const hiFmt = { kind: 'pcm', rate_hz: 96000, bits: 24, channels: 2 };
    const longNp = { ...np, item: longItem, source_format: hiFmt, output_format: fmt, signal_path: { quality: 'lossless', stages: [
      { name: 'Your library', in_format: hiFmt, out_format: hiFmt, quality: 'bit_perfect', note: '' },
      { name: 'Linn Klimax DS3:UPnP AV', in_format: hiFmt, out_format: fmt, quality: 'lossless', note: 'Shared mixer converted 96000Hz_24bit_stereo_unbroken_pipeline_tag_for_narrow_phone' },
    ] } };
    const longZone = { ...zone, now_playing: longNp };
    const zone2 = { ...zone, id: 'study', name: 'Study', output: 'upnp:study', now_playing: { ...longNp, item: { ...longItem, id: 2, uri: 'track:2', title: 'Flowing River (Extended Festival Mix)' } } };
    const twoZoneFixtures = { ...fixtures, '/zones': { body: [longZone, zone2] }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }, { id: 'upnp:study', name: 'Study', kind: 'upnp', caps: { hw_volume: 'percent' } }] }, '/zones/study/queue': { body: queue } };
    for (const [w, zoom] of [[320, 1], [360, 1], [360, 2], [344, 2]]) { // (344 at 200 %: three equal columns only when a button may be narrower than its words; at 320 a wide font fills them to the pixel)
      const at = `${w}x640${zoom > 1 ? ' zoom200' : ''}`; let sock = null;
      const { page, context, state } = await fx.create(browser, w, { mobile: true, touch: true, fixtures: twoZoneFixtures });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [longZone, zone2] })); });
      await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      await page.setViewportSize({ width: w, height: 640 });
      await fx.go(page, '/albums'); await page.waitForSelector('#main .grid .tile');
      if (zoom > 1) { await textZoom(page, zoom); await sleep(200); }
      await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-transport'); await sleep(400);
      if (zoom > 1) {
        const sc0 = await page.evaluate(() => {
          const pg = document.querySelector('#nowplaying .np2.compact');
          const b = document.querySelector('#nowplaying .np-body');
          return { hasClass: pg.classList.contains('np-scroll'), top: b.scrollTop, ovY: getComputedStyle(b).overflowY, ta: getComputedStyle(b).touchAction, sh: b.scrollHeight, ch: b.clientHeight };
        });
        const cdp = await context.newCDPSession(page);
        const finger = (y) => [{ x: Math.round(w / 2), y, radiusX: 12, radiusY: 12, force: 1 }];
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: finger(380) });
        for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: finger(380 - i * 18) }); await sleep(16); }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await sleep(200);
        const sc1 = await page.evaluate(() => ({ top: document.querySelector('#nowplaying .np-body').scrollTop, sheetHidden: document.querySelector('#nowplaying .np-bsheet').hidden }));
        check(sc0.hasClass && sc0.ovY === 'auto' && sc0.ta === 'pan-y' && sc1.top > sc0.top && sc1.sheetHidden, `${at}: touch drag inside overflowing .np-body scrolls without opening Up next (${JSON.stringify({ sc0, sc1 })})`);
        // The next song starts while a finger is down scrolling: Now playing waits until the finger lifts, then keeps where it was scrolled
        await page.evaluate(() => { document.querySelector('#nowplaying .np-body').dataset.before = '1'; });
        const y0 = await page.$eval('#nowplaying .np-titles h1', (h) => { const r = h.getBoundingClientRect(); return Math.round(r.top + r.height / 2); });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: finger(y0) });
        // (on the title, not the seek bar, which scrolls the page itself; back down, the page stands at its end: until the browser has taken the touch for its own scrolling, pointercancel. From then on only the finger itself holds the redraw)
        await page.evaluate(() => { window.scrollTaken = false; document.addEventListener('pointercancel', () => { window.scrollTaken = true; }, { once: true, capture: true }); });
        let taken = false;
        for (let y = y0 + 8; y <= y0 + 100 && !taken; y += 8) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: finger(y) }); await sleep(16); taken = await page.evaluate(() => window.scrollTaken); }
        sock.send(JSON.stringify({ type: 'zone', seq: 1, state: { ...longZone, queue_index: 1, now_playing: { ...longNp, index: 1, position_ms: 0, item: { ...longItem, id: 2, uri: 'track:2', title: 'Flowing River (Extended Festival Mix)' } } } }));
        // (the mini player shows it: Now playing has been asked to, too)
        await page.waitForFunction(() => /Flowing River/.test(document.querySelector('#np .np-title')?.textContent || ''), null, { timeout: 5000 });
        await sleep(200);
        const heldDuringScroll = await page.$eval('#nowplaying .np-body', (b) => ({ before: b.dataset.before === '1', top: b.scrollTop }));
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const anew = await page.waitForFunction(() => /Flowing River/.test(document.querySelector('#nowplaying .np-titles h1')?.textContent || '') && !document.querySelector('#nowplaying .np-body').dataset.before, null, { timeout: 5000 }).then(() => true, () => false);
        const top2 = await page.$eval('#nowplaying .np-body', (b) => b.scrollTop);
        check(taken && heldDuringScroll.before && anew && heldDuringScroll.top > 0 && Math.abs(top2 - heldDuringScroll.top) <= 1, `${at}: mid-scroll song change waits for finger lift and keeps scroll (${JSON.stringify({ taken, heldDuringScroll, anew, top2 })})`);
        // The cover redrawn under the finger, then the next song: drawn once the finger is up, not seconds later
        const big = await page.$eval('#nowplaying .np-big', (h) => { h.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = h.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...big, radiusX: 12, radiusY: 12, force: 1 }] });
        const swapped = await page.evaluate(({ x, y }) => { const h = document.querySelector('#nowplaying .np-big'); const on = h.contains(document.elementFromPoint(x, y)); h.replaceWith(h.cloneNode(true)); return on; }, big);
        sock.send(JSON.stringify({ type: 'zone', seq: 2, state: { ...longZone, queue_index: 1, now_playing: { ...longNp, index: 1, position_ms: 0, item: { ...longItem, id: 3, uri: 'track:3', title: 'Flowing Again (Extended Festival Mix)' } } } }));
        await page.waitForFunction(() => /Flowing Again/.test(document.querySelector('#np .np-title')?.textContent || ''), null, { timeout: 5000 });
        const oldTitle = await page.$eval('#nowplaying .np-titles h1', (h) => h.textContent);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const soon = await page.waitForFunction(() => /Flowing Again/.test(document.querySelector('#nowplaying .np-titles h1')?.textContent || ''), null, { timeout: 2500 }).then(() => true, () => false);
        check(swapped && /Flowing River/.test(oldTitle) && soon, `${at}: what the finger pressed is gone from the page: the next song shows once the finger is up (${swapped}, "${oldTitle}", ${soon})`);
        await page.$eval('#nowplaying .np-body', (b, top) => { b.scrollTop = top; }, heldDuringScroll.top);
        // Switching speakers resets Now playing's scroll to the top
        await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying')?.dataset.swiped || 0) >= 420, null, { timeout: 2000 });
        await page.click('#npzone');
        await page.waitForSelector('#zonepop:not([hidden]) [data-zone="study"]');
        await page.click('#zonepop [data-zone="study"]');
        const switchedTop = await page.waitForFunction(() => document.querySelector('#nowplaying .np-zone-name')?.textContent?.trim() === 'Study', null, { timeout: 5000 }).then(() => page.$eval('#nowplaying .np-body', (b) => b.scrollTop), () => -1);
        check(switchedTop === 0, `${at}: switching speakers resets Now playing scroll to 0 (${switchedTop})`);
        await page.click('#npzone');
        await page.waitForSelector('#zonepop:not([hidden]) [data-zone="linn"]');
        await page.click('#zonepop [data-zone="linn"]');
        await page.waitForFunction(() => document.querySelector('#nowplaying .np-zone-name')?.textContent?.trim() === 'Linn Klimax DS3:UPnP AV', null, { timeout: 5000 });
        await page.$eval('#nowplaying .np-body', (b) => { const sk = document.querySelector('#nowplaying #npseek'); sk.scrollIntoView({ block: 'center', behavior: 'instant' }); });
        // Vertical swipes starting on #npseek scroll .np-body by the finger's movement without opening/closing sheets or seeking
        for (const [dir, dy] of [['down', 160], ['up', -160]]) {
          const from = await page.evaluate(() => {
            const ov = document.querySelector('#nowplaying'); const sk = ov.querySelector('#npseek'); const b = ov.querySelector('.np-body');
            delete ov.dataset.swiped;
            const r = sk.getBoundingClientRect(); const x = r.left + r.width / 2; const y = r.top + r.height / 2;
            return { x, y, on: document.elementFromPoint(x, y) === sk, scrolls: !!sk.closest('.np-scroll'), topBefore: b.scrollTop };
          });
          const at2 = (y) => [{ x: from.x, y, radiusX: 12, radiusY: 12, force: 1 }];
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at2(from.y) });
          for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at2(from.y + (dy * i) / 10) }); await sleep(16); }
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          // (`swiped`: the app has taken the swipe's end; what it opens or closes, it does in the same step)
          const taken = await page.waitForFunction(() => !!document.querySelector('#nowplaying').dataset.swiped, null, { timeout: 5000 }).then(() => true, () => false);
          const st = await page.evaluate(() => ({ open: !document.querySelector('#nowplaying').hidden, sheet: !document.querySelector('#nowplaying .np-bsheet').hidden, topAfter: document.querySelector('#nowplaying .np-body').scrollTop }));
          const movedRightWay = dir === 'up' ? st.topAfter > from.topBefore : st.topAfter < from.topBefore;
          check(from.on && from.scrolls && taken && st.open && !st.sheet && movedRightWay, `${at}: a swipe ${dir} from the seek bar scrolls .np-body without opening Up next or closing Now playing (${JSON.stringify({ ...from, taken, ...st })})`);
          // (a tap right after a swipe is the swipe's own: the app leaves it out for 400 ms)
          await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying').dataset.swiped || 0) >= 420, null, { timeout: 5000 });
          if (st.sheet) { await page.evaluate(() => document.querySelector('#npgrab').click()); await page.waitForFunction(() => document.querySelector('#nowplaying .np-bsheet').hidden, null, { timeout: 5000 }); }
          if (!st.open) { await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-body'); }
        }
      }
      const npCheck = await page.evaluate(() => {
        const body = document.querySelector('#nowplaying .np-body');
        const vol = document.querySelector('#nowplaying .np-vol');
        const dock = document.querySelector('#nowplaying .np-dock');
        const bb = body.getBoundingClientRect();
        const db = dock.getBoundingClientRect();
        const dockHit = [...dock.querySelectorAll('.np-dockbtn')].every((b) => {
          const r = b.getBoundingClientRect();
          const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !!h && (h === b || b.contains(h));
        });
        const steps = document.querySelectorAll('#nowplaying .np-vol .vol-step, #nowplaying [data-volstep]').length;
        const mute = document.querySelector('#nowplaying #npmute');
        const sl = document.querySelector('#nowplaying #npvol');
        const mb = mute.getBoundingClientRect();
        const onM = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === mute || mute.contains(h)); };
        const mcx = mb.left + mb.width / 2; const mcy = mb.top + mb.height / 2;
        const outM = (sx, sy) => { let d = 0; while (d < 40 && onM(mcx + sx * (d + 0.5), mcy + sy * (d + 0.5))) d += 0.5; return d; };
        const muteReach = { w: outM(-1, 0) + outM(1, 0), h: outM(0, -1) + outM(0, 1) };
        const slH = Math.round(sl.getBoundingClientRect().height);
        const transportBelow = ['next', 'repeat'].map((k) => {
          const t = document.querySelector(`#nowplaying .np-transport [data-npt="${k}"]`);
          const q = t.getBoundingClientRect();
          const h = document.elementFromPoint(q.left + q.width / 2, q.bottom + 5.5);
          return { k, own: !!h && (h === t || t.contains(h)) };
        });
        const vb = vol.getBoundingClientRect();
        const ovY = getComputedStyle(body).overflowY;
        return {
          bodyAboveDock: bb.bottom <= db.top + 0.5,
          volClearOfDock: vb.bottom <= db.top + 0.5 || (ovY === 'auto' && dockHit),
          dockHit,
          dockFits: dock.scrollWidth <= dock.clientWidth + 1 && db.right <= innerWidth + 0.5,
          dockNoMidBreak: [...dock.querySelectorAll('.np-dockbtn')].every((b) => {
            const sp = b.querySelector('span');
            return !sp || (sp.textContent.trim().includes(' ') || Math.round(sp.getBoundingClientRect().height / parseFloat(getComputedStyle(sp).lineHeight)) <= 1);
          }),
          steps,
          muteReach,
          slH,
          transportBelow,
        };
      });
      check(npCheck.bodyAboveDock && npCheck.volClearOfDock && npCheck.dockHit && npCheck.dockFits && npCheck.dockNoMidBreak, `${at}: Now playing .np-body/.np-vol clear .np-dock and .np-dock fits without mid-word breaks (${JSON.stringify(npCheck)})`);
      check(npCheck.steps === 0 && npCheck.muteReach.w >= 44 && npCheck.muteReach.h >= 44 && npCheck.slH >= 44, `${at}: no -/+ volume buttons, Mute >= 44x44 px and slider >= 44 px tall (${JSON.stringify({ steps: npCheck.steps, muteReach: npCheck.muteReach, slH: npCheck.slH })})`);
      check(npCheck.transportBelow.every((t) => t.own), `${at}: 5-6 px below Next and Repeat still hits those buttons (${JSON.stringify(npCheck.transportBelow)})`);
      await page.click('#nowplaying .np-dock [data-npsheet="more"]');
      await page.waitForSelector('.np-bsheet[data-tab="more"] #nppart-details'); await sleep(300);
      const shCheck = await page.evaluate(() => {
        const sh = document.querySelector('#nowplaying .np-bsheet');
        const head = sh.querySelector('.np-sheet-head');
        const strip = sh.querySelector('.np-strip');
        const play = sh.querySelector('.np-strip .icon-btn.play');
        const tabs = sh.querySelector('.np-stabs');
        // (the handle, the song and the tabs one right under the other: no empty strips between them)
        const parts = [...head.children].map((e) => e.getBoundingClientRect()).filter((r) => r.height > 0);
        const gaps = parts.slice(1).map((r, i) => Math.round((r.top - parts[i].bottom) * 10) / 10);
        const tabRects = [...sh.querySelectorAll('.np-stab')].map((t) => ({ txt: t.textContent.trim(), r: t.getBoundingClientRect().right, sw: t.scrollWidth, cw: t.clientWidth }));
        const pathRows = [...sh.querySelectorAll('.path-row')].map((pr) => ({ sw: pr.scrollWidth, cw: pr.clientWidth, right: pr.getBoundingClientRect().right }));
        return {
          shSw: sh.scrollWidth, shCw: sh.clientWidth,
          headSw: head.scrollWidth, headCw: head.clientWidth, gaps,
          stripRight: strip.getBoundingClientRect().right,
          playRight: play.getBoundingClientRect().right,
          tabsRight: tabs.getBoundingClientRect().right,
          tabOk: tabRects.every((t) => t.r <= innerWidth + 0.5 && t.sw <= t.cw + 1),
          pathOk: pathRows.length === 2 && pathRows.every((pr) => pr.sw <= pr.cw + 1 && pr.right <= innerWidth + 0.5),
          tabRects,
          pathRows,
        };
      });
      check(shCheck.shSw <= shCheck.shCw + 1 && shCheck.headSw <= shCheck.headCw + 1 && shCheck.playRight <= w + 0.5 && shCheck.tabsRight <= w + 0.5 && shCheck.tabOk && shCheck.pathOk,
        `${at}: Now playing sheet head, Play, tabs, and signal path fit within ${w} px (${JSON.stringify(shCheck)})`);
      check(shCheck.gaps.length === 2 && shCheck.gaps.every((g) => Math.abs(g) <= 0.5), `${at}: the sheet's handle, song and tabs stand right under one another (${JSON.stringify(shCheck.gaps)} px between)`);
      if (zoom > 1) {
        const left = await page.evaluate(() => { const t = document.querySelector('#nowplaying .np-body').scrollTop; document.querySelector('#npclose').click(); return { t, shut: document.querySelector('#nowplaying').hidden }; });
        await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-body');
        const top3 = await page.$eval('#nowplaying .np-body', (b) => b.scrollTop);
        check(left.t > 0 && left.shut && top3 === 0, `${at}: opened again it starts at its top (${JSON.stringify(left)} -> ${top3})`);
      }
      if (zoom > 1) {
        // A swipe down from the top row, which doesn't scroll, closes Now playing at large text too
        await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying').dataset.swiped || 0) >= 420, null, { timeout: 5000 });
        const row = await page.evaluate(() => { const r = document.querySelector('#nowplaying .np-top').getBoundingClientRect(); const x = r.left + r.width / 2; const y = r.top + r.height / 2; return { x, y, open: !document.querySelector('#nowplaying').hidden, sheet: !document.querySelector('#nowplaying .np-bsheet').hidden, on: !!document.elementFromPoint(x, y)?.closest('.np-top') }; });
        const cdp2 = await context.newCDPSession(page); const on = (y) => [{ x: row.x, y, radiusX: 12, radiusY: 12, force: 1 }];
        await cdp2.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: on(row.y) });
        for (let i = 1; i <= 10; i++) { await cdp2.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: on(row.y + i * 16) }); await sleep(16); }
        await cdp2.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const closed = await page.waitForFunction(() => document.querySelector('#nowplaying').hidden, null, { timeout: 5000 }).then(() => true, () => false);
        check(row.open && !row.sheet && row.on && closed, `${at}: a swipe down from the top row closes Now playing (${JSON.stringify({ ...row, closed })})`);
      }
      check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
      await context.close();
    }
    // 320x640 zoom200 with letters as wide as DejaVu Sans (GitHub's runner has it, not every machine): .np-dockbtn icons and labels stay inside their buttons
    {
      const { page, context, state } = await fx.create(browser, 320, { mobile: true, touch: true, fixtures: twoZoneFixtures });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [longZone] })); });
      await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      await page.setViewportSize({ width: 320, height: 640 });
      await fx.go(page, '/albums'); await page.waitForSelector('#np');
      await page.addStyleTag({ content: 'html { -webkit-text-size-adjust: 200%; text-size-adjust: 200%; } * { font-size-adjust: ch-width 0.64 !important; }' });
      await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-dock'); await sleep(300);
      const em = await page.evaluate(() => { const s = document.createElement('span'); s.style.cssText = 'position:absolute;font-size:20px'; s.textContent = '0'.repeat(20); document.body.append(s); const w = s.getBoundingClientRect().width / 20 / parseFloat(getComputedStyle(s).fontSize); s.remove(); return Math.round(w * 100) / 100; });
      check(em >= 0.6, `320x640 zoom200 dock: the wide letters are drawn (0 is ${em} em)`);
      const dockBtns = await page.evaluate(() => [...document.querySelectorAll('#nowplaying .np-dockbtn')].map((b) => {
        const br = b.getBoundingClientRect();
        const ir = b.querySelector('.ic').getBoundingClientRect();
        const sr = b.querySelector('span').getBoundingClientRect();
        return { txt: b.textContent.trim(), icOut: Math.round((br.left - ir.left) * 10) / 10, spOut: Math.round((sr.right - br.right) * 10) / 10 };
      }));
      check(dockBtns.length === 3 && dockBtns.every((b) => b.icOut <= 0.5 && b.spOut <= 0.5), `320x640 zoom200 wide letters: .np-dockbtn icons and labels stay inside their buttons (${JSON.stringify(dockBtns)})`);
      check(!state.errors.length, `320x640 zoom200 dock: no page errors`);
      await context.close();
    }
  }

  // Closing Now playing while "Add to collection…" loads playlists for a stream/URI song must not open the picker over the page behind it
  {
    const streamUri = 'https://tidal.com/track/42';
    const streamNp = { ...np, item: { id: 'tidal-42', uri: streamUri, title: 'Stream Song', artist: 'Kiasmos', duration_ms: 190000 } };
    const streamZone = { ...zone, queue: [{ uri: streamUri, title: 'Stream Song', artist: 'Kiasmos' }], now_playing: streamNp };
    let holdPl = fx.held();
    let plAsked = null;
    const plAskedP = new Promise((res) => { plAsked = res; });
    const { page, context, state } = await fx.create(browser, 360, {
      mobile: true,
      fixtures: { ...fixtures, '/zones': { body: [streamZone] }, '/zones/linn/queue': { body: streamZone.queue } },
    });
    await page.setViewportSize({ width: 360, height: 800 });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [streamZone] }));
    });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); localStorage.setItem('pm.theme', 'dark'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await context.route('**/v1/playlists', async (r) => {
      if (plAsked) { plAsked(); plAsked = null; }
      if (holdPl) await holdPl.wait;
      return r.fulfill({ json: [fx.summary] });
    });
    await fx.go(page, '/albums');
    await page.click('#np');
    await page.waitForSelector('#nowplaying:not([hidden]) #npmore');
    await page.click('#npmore');
    await page.locator('.sheet .menu-item, .popover.menu .menu-item, button:has-text("Add to collection")', { hasText: 'Add to collection' }).first().click();
    await Promise.race([plAskedP, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /playlists did not start')), 10000))]);
    await page.click('#npclose');
    await page.waitForFunction(() => document.querySelector('#nowplaying')?.hidden === true, null, { timeout: 5000 });
    await fx.landed(page, /\/v1\/playlists$/, () => holdPl.go());
    const leakedPicker = await page.locator('dialog.dialog[open] .picker').count();
    check(leakedPicker === 0, `Closing Now playing while Add to collection… loads keeps collection picker closed (count=${leakedPicker})`);
    check(!state.errors.length, `Now playing close during uriMenu: no page errors (${state.errors.join(' | ')})`);
    await context.close();
  }

  // Closing and immediately reopening Now playing while pickTrackCollection loads track details must not open the picker on the reopened Now playing
  {
    let holdTrack1 = fx.held();
    let trAsked = null;
    const trAskedP = new Promise((res) => { trAsked = res; });
    const { page, context, state } = await fx.create(browser, 360, {
      mobile: true,
      fixtures,
    });
    await page.setViewportSize({ width: 360, height: 800 });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] }));
    });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); localStorage.setItem('pm.theme', 'dark'); window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await context.route('**/v1/library/tracks/1', async (r) => {
      if (trAsked) { trAsked(); trAsked = null; }
      if (holdTrack1) await holdTrack1.wait;
      return r.fulfill({ json: fx.track });
    });
    await fx.go(page, '/albums');
    await page.click('#np');
    await page.waitForSelector('#nowplaying:not([hidden]) #npmore');
    await page.click('#npmore');
    await page.locator('.sheet .menu-item, .popover.menu .menu-item, button:has-text("Add to collection")', { hasText: 'Add to collection' }).first().click();
    await Promise.race([trAskedP, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /library/tracks/1 did not start')), 10000))]);
    await page.click('#npclose');
    await page.waitForFunction(() => document.querySelector('#nowplaying')?.hidden === true, null, { timeout: 5000 });
    await page.click('#np');
    await page.waitForSelector('#nowplaying:not([hidden]) #npmore');
    await fx.landed(page, /\/v1\/library\/tracks\/1$/, () => holdTrack1.go());
    const leakedReopen = await page.locator('dialog.dialog[open] .picker').count();
    check(leakedReopen === 0, `Closing and reopening Now playing while pickTrackCollection loads keeps collection picker closed (count=${leakedReopen})`);
    check(!state.errors.length, `Now playing close-reopen during pickTrackCollection: no page errors (${state.errors.join(' | ')})`);
    await context.close();
  }

  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
