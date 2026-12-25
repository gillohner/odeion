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
//   node tools/ui-nowplaying-phone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'nowplaying-phone-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  // A tablet keeps the player beside the open sheet
  {
    const { page, context } = await fx.create(browser, 1024, { fixtures });
    await page.setViewportSize({ width: 1024, height: 768 });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
    await context.addInitScript(() => { localStorage.setItem('pm.zone', 'linn'); });
    await fx.go(page, '/albums'); await page.waitForSelector('#np'); await sleep(600);
    await page.click('#npart'); await page.waitForSelector('#nowplaying:not([hidden]) .np-player', { timeout: 5000 });
    const t = await page.evaluate(() => { const ov = document.querySelector('#nowplaying'); const p = ov.querySelector('.np-player').getBoundingClientRect(); const sh = ov.querySelector('.np-sheet:not([hidden])'); const r = sh && sh.getBoundingClientRect(); return { open: !ov.hidden, sheet: !!r && r.width > 0, beside: !!r && p.right <= r.left + 1 && r.top < p.bottom, one: !!ov.querySelector('.np-dock, .np-bsheet') }; });
    check(t.open && t.sheet && t.beside && !t.one, `1024: a tablet keeps the player beside the open sheet (open ${t.open}, sheet ${t.sheet}, beside ${t.beside}, one screen ${t.one})`);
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
    await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-transport'); await sleep(500);
    const seeks = []; page.on('request', (r) => { if (r.method() === 'POST' && /"seek"/.test(r.postData() || '')) seeks.push(r.postData()); });
    const on = await page.evaluate(() => { window.addEventListener('pointerdown', (e) => { window.__down = e.target.id || String(e.target.className); }, { capture: true, once: true }); const r = (s) => document.querySelector(`#nowplaying ${s}`).getBoundingClientRect(); return { seek: Math.round(r('#npseek').top), vol: Math.round(r('.np-vol').height), steps: document.querySelectorAll('#nowplaying .np-vol .vol-step').length }; });
    const cdp = await context.newCDPSession(page); const finger = (y) => [{ x: 160, y, radiusX: 12, radiusY: 12, force: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: finger(352) });
    for (let i = 1; i <= 12; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: finger(352 - i * 18) }); await sleep(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    // (the finger starts at 352, as in the emulator: that is "just above" only while the bar's touch area begins at about 363)
    const opened = await page.waitForFunction(() => (document.querySelector('#nowplaying .np-sheet-tabs')?.getBoundingClientRect().height || 0) > 0, null, { timeout: 5000 }).then(() => true, () => false);
    check(on.steps === 2 && on.vol <= 20 && on.seek > 358 && on.seek < 370 && opened && !seeks.length, `320x640: the volume row with − and + is as low as its slider, and a swipe up from just above the seek bar opens Up next and doesn't seek (${JSON.stringify({ ...on, down: await page.evaluate(() => window.__down), opened, seeks })})`);
    await context.close();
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
    for (const [w, zoom] of [[320, 1], [360, 1], [360, 2]]) {
      const at = `${w}x640${zoom > 1 ? ' zoom200' : ''}`;
      const { page, context, state } = await fx.create(browser, w, { mobile: true, touch: true, fixtures: { ...fixtures, '/zones': { body: [longZone] } } });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [longZone] })); });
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
        const steps = [...document.querySelectorAll('#nowplaying .np-vol .vol-step')].map((el) => {
          const b = el.getBoundingClientRect(); const cx = b.left + b.width / 2; const cy = b.top + b.height / 2;
          const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
          const out = (sx, sy) => { let d = 0; while (d < 40 && on(cx + sx * (d + 0.5), cy + sy * (d + 0.5))) d += 0.5; return d; };
          return { id: el.textContent.trim(), w: out(-1, 0) + out(1, 0), h: out(0, -1) + out(0, 1) };
        });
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
          transportBelow,
        };
      });
      check(npCheck.bodyAboveDock && npCheck.volClearOfDock && npCheck.dockHit && npCheck.dockFits && npCheck.dockNoMidBreak, `${at}: Now playing .np-body/.np-vol clear .np-dock and .np-dock fits without mid-word breaks (${JSON.stringify(npCheck)})`);
      check(npCheck.steps.length === 2 && npCheck.steps.every((s) => s.w >= 44 && s.h >= 44), `${at}: volume −/+ reach >= 44x44 px (${JSON.stringify(npCheck.steps)})`);
      check(npCheck.transportBelow.every((t) => t.own), `${at}: 5-6 px below Next and Repeat still hits those buttons (${JSON.stringify(npCheck.transportBelow)})`);
      await page.click('#nowplaying .np-dock [data-npsheet="more"]');
      await page.waitForSelector('.np-bsheet[data-tab="more"] #nppart-details'); await sleep(300);
      const shCheck = await page.evaluate(() => {
        const sh = document.querySelector('#nowplaying .np-bsheet');
        const head = sh.querySelector('.np-sheet-head');
        const strip = sh.querySelector('.np-strip');
        const play = sh.querySelector('.np-strip .icon-btn.play');
        const tabs = sh.querySelector('.np-stabs');
        const tabRects = [...sh.querySelectorAll('.np-stab')].map((t) => ({ txt: t.textContent.trim(), r: t.getBoundingClientRect().right, sw: t.scrollWidth, cw: t.clientWidth }));
        const pathRows = [...sh.querySelectorAll('.path-row')].map((pr) => ({ sw: pr.scrollWidth, cw: pr.clientWidth, right: pr.getBoundingClientRect().right }));
        return {
          shSw: sh.scrollWidth, shCw: sh.clientWidth,
          headSw: head.scrollWidth, headCw: head.clientWidth,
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
      check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
      await context.close();
    }
  }
  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
