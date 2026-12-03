// Now playing under 900 px (a tablet or a narrow computer window) has its own volume slider, and the
// player bar, with its volume button and that popover's Mute, goes while Now playing shows a song. The
// speaker before the slider was a picture, so muting took three presses (close Now playing, the bar's
// volume button, Mute) and Now playing was closed after. Now that speaker is Mute, as in the bar's
// volume popover and on a Zones card: one press mutes the zone it plays on (a node zone by POST, this
// browser's own player by its audio), the level says Muted, the button is pressed and says Unmute;
// pressed again it unmutes. The row keeps its height (Mute's 36 px reach past it). Enter works and keeps the focus, also over a redraw (the next song). A
// refused mute puts it back; one muted elsewhere (the node's zone event) follows. A phone (and the
// Android app) has the same Mute: it has no player bar, so muting a speaker meant dragging its volume
// to 0 and back; a tap there reaches 44 px without taking a tap meant for the transport above or, on a
// short screen, the dock below (Up next, Lyrics, More). In the Android app it mutes a zone, or the
// phone's own player without touching the phone's media volume. From
// 900 px Now playing has no volume of its own.
// Across 900 px the keyboard follows Mute: Now playing's Mute ↔ the bar's Mute (from 1280 px) or volume (its popover's Mute).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-np-mute.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'np-mute-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };
const say = (s) => JSON.stringify(s);

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const item = (id, title) => ({ id, uri: `track:${id}`, title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 });
const np = (it) => ({ item: it, index: 0, position_ms: 61000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } });
const kitchen = (over = {}) => ({ id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: [item(1, fx.track.title)], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np(item(1, fx.track.title)), ...over });
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];

// A node zone (Kitchen) playing, Now playing opened from the bar
const openKitchen = async (browser, width, opts = {}) => {
  const zones = [kitchen()];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], ...opts, fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue }, '/zones/kitchen/volume': { body: {} } } });
  // (the Android app's page: its shell says so, as the app does before the page's own script)
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
  if (opts.height) await page.setViewportSize({ width, height: opts.height });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  await fx.go(page, '/albums');
  await page.waitForSelector('#np .np-art', { timeout: 8000 });
  await page.waitForTimeout(300);
  await page.locator('#np .np-art').click();
  await page.waitForSelector('#nowplaying:not([hidden]) .np-top', { timeout: 4000 });
  await page.waitForTimeout(300);
  return { context, page, state, sock };
};
// Now playing's speaker: a button or not, on screen, its name and state, and the slider beside it
const speaker = (page) => page.evaluate(() => {
  const v = document.querySelector('#nowplaying .np-vol'); if (!v) return null;
  const b = v.querySelector('#npmute'); const r = b && b.getBoundingClientRect();
  const hit = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return {
    shown: v.getClientRects().length > 0,
    button: !!b, tag: v.firstElementChild && v.firstElementChild.tagName.toLowerCase(),
    onTop: !!b && !!hit && (hit === b || b.contains(hit)),
    label: b && b.getAttribute('aria-label'), pressed: b && b.getAttribute('aria-pressed'), title: b && b.title,
    next: b && b.nextElementSibling && b.nextElementSibling.id, size: r ? [Math.round(r.width), Math.round(r.height)] : null,
    level: (v.querySelector('.vol-level') || {}).textContent || '',
    sliderMuted: !!v.querySelector('#npvol.muted'),
    rowH: Math.round(v.getBoundingClientRect().height),
    focus: document.activeElement && document.activeElement.id,
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
});
const posts = (state) => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/volume').map((h) => JSON.parse(h.body || '{}').volume);

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. A node zone, 760-899 px and under 760 px (the desktop layout): one press mutes, again unmutes
    for (const [w, opts] of [[880], [768], [768, { touch: true }], [700], [640]]) {
      const tag = `${w}${opts && opts.touch ? ' touch' : ''}`;
      const { context, page, state, sock } = await openKitchen(browser, w, opts || {});
      const s = await speaker(page);
      check(!!s && s.shown && s.button && s.onTop, `${tag}: Now playing's speaker is a button, on screen ${say(s)}`);
      if (!s || !s.button) { await context.close(); continue; }
      check(s.label === 'Mute' && s.pressed === 'false' && s.title === 'Mute', `${tag}: it is Mute, not pressed (${s.label}, ${s.pressed}, ${s.title})`);
      check(s.next === 'npvol', `${tag}: it sits just before the volume slider, as in the bar's popover (${s.next})`);
      check(s.size && s.size[0] >= 36 && s.size[1] >= 36, `${tag}: an icon button's size ${say(s.size)}`);
      check(s.overflow <= 0, `${tag}: no sideways overflow (${s.overflow})`);
      check(s.rowH <= 24, `${tag}: the volume row keeps a speaker's height, the page below doesn't move (${s.rowH} px)`);
      if (w === 768 && !opts) await page.screenshot({ path: path.join(SHOTS, `np-mute-${w}.png`) });
      if (opts && opts.touch) await page.tap('#npmute'); else await page.click('#npmute');
      const m = await until(async () => { const v = await speaker(page); return posts(state).length === 1 && v.pressed === 'true' ? v : null; }) || await speaker(page);
      check(say(posts(state)) === '[{"mute":true}]', `${tag}: one press sends the zone's mute (${say(posts(state))})`);
      check(m.pressed === 'true' && m.title === 'Unmute' && /Muted/.test(m.level) && m.sliderMuted, `${tag}: pressed, says Unmute, the level says Muted ${say(m)}`);
      check(await page.evaluate(() => !document.getElementById('nowplaying').hidden), `${tag}: Now playing stays open`);
      if (w === 768 && !opts) await page.screenshot({ path: path.join(SHOTS, `np-muted-${w}.png`) });
      await page.click('#npmute');
      const u = await until(async () => { const v = await speaker(page); return posts(state).length === 2 && v.pressed === 'false' ? v : null; }) || await speaker(page);
      check(say(posts(state)) === '[{"mute":true},{"mute":false}]' && u.pressed === 'false' && u.title === 'Mute', `${tag}: pressed again it unmutes (${say(posts(state))}, ${u.pressed})`);
      // The keyboard: Enter mutes and the focus stays; the next song (Now playing drawn again) keeps it
      if (!opts) {
        await page.focus('#npmute'); await page.keyboard.press('Enter');
        const k = await until(async () => { const v = await speaker(page); return posts(state).length === 3 && v.pressed === 'true' ? v : null; }) || await speaker(page);
        check(posts(state).length === 3 && k.pressed === 'true' && k.focus === 'npmute', `${tag}: Enter mutes, the focus stays on Mute ${say({ posts: posts(state), pressed: k.pressed, focus: k.focus })}`);
        const next = kitchen({ volume: { percent: 20, muted: true }, now_playing: np(item(2, 'The next song')), queue: [item(1, fx.track.title), item(2, 'The next song')], queue_index: 1 });
        sock.ws.send(JSON.stringify({ type: 'zone', state: next }));
        const d = await until(async () => { const v = await page.evaluate(() => (document.querySelector('#nowplaying h1') || {}).textContent || ''); return /The next song/.test(v) ? v : null; }, 4000);
        const k2 = await speaker(page);
        check(!!d && k2.focus === 'npmute' && k2.pressed === 'true', `${tag}: the next song draws Now playing again, Mute keeps the focus and stays pressed ${say({ drawn: !!d, focus: k2.focus, pressed: k2.pressed })}`);
        // Unmuted elsewhere (the zone's own remote): the button follows
        sock.ws.send(JSON.stringify({ type: 'zone', state: { ...next, volume: { percent: 20, muted: false } } }));
        const f = await until(async () => { const v = await speaker(page); return v.pressed === 'false' ? v : null; }, 3000);
        check(!!f && f.title === 'Mute', `${tag}: unmuted elsewhere, Mute follows (not pressed) ${say(f)}`);
        // A mute the zone refuses puts the button back
        state.fixtures['/zones/kitchen/volume'] = { body: { error: 'The speaker did not answer' }, status: 502 };
        await page.click('#npmute');
        // (the refusal answered: the button back, and the error message shown)
        const r = await until(async () => { const v = await speaker(page); const t = await page.evaluate(() => /did not answer/.test((document.querySelector('.toast.show') || {}).textContent || '')); return posts(state).length === 4 && v.pressed === 'false' && t ? v : null; }, 4000) || await speaker(page);
        check(posts(state).length === 4 && r.pressed === 'false' && !/Muted/.test(r.level), `${tag}: a refused mute leaves it unpressed ${say({ posts: posts(state).length, pressed: r.pressed, level: r.level })}`);
      }
      check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }

    // 2. This browser's own player: Mute mutes its audio, and unmutes it
    {
      const { context, page, state } = await fx.create(browser, 768);
      await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
      await page.click('#main .hero .btn.primary');
      await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)), 5000);
      await page.click('#np'); await page.waitForSelector('#nowplaying:not([hidden]) .np-top'); await sleep(300);
      const s = await speaker(page);
      check(!!s && s.button, `768 this browser: Now playing's speaker is Mute ${say(s)}`);
      if (s && s.button) {
        await page.click('#npmute');
        const m = await until(() => page.evaluate(() => document.querySelector('audio').muted ? true : null)).then(() => page.evaluate(() => ({ muted: document.querySelector('audio').muted, pressed: document.querySelector('#npmute').getAttribute('aria-pressed') })));
        check(m.muted === true && m.pressed === 'true', `768 this browser: Mute mutes its player ${say(m)}`);
        await page.click('#npmute');
        check(await until(() => page.evaluate(() => document.querySelector('audio').muted === false)) === true, '768 this browser: pressed again it unmutes');
      }
      check(!state.errors.length, `768 this browser: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }

    // 3. A phone (the browser, and the Android app's page) has the same Mute: a tap mutes the zone and
    //    a second unmutes it; the row keeps its height; a tap reaches 44 px round its 36 px, and the
    //    transport above keeps every tap on its own buttons. From 900 px Now playing has no volume of
    //    its own (the bar's stays)
    // (who a tap at each point gets: Mute's reach, and the transport buttons' bottom strip)
    const reach = (page) => page.evaluate(() => {
      const b = document.querySelector('#npmute'); if (!b) return null;
      const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === b || b.contains(h)); };
      const r = b.getBoundingClientRect(); const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const out = (dx, dy) => { let n = 0; while (n < 30 && on(cx + dx * (r.width / 2 + n + 1), cy + dy * (r.height / 2 + n + 1))) n++; return n; };
      const lost = [];
      // (inside the drawn boxes round it: the transport's bottom strip above (48 px buttons: their own
      // touch reach under them may be Mute's), and on a short screen the dock's top strip below: Up next, Lyrics, More)
      for (const t of document.querySelectorAll('#nowplaying .np-transport .icon-btn, #nowplaying .np-dockbtn')) {
        const q = t.getBoundingClientRect(); if (!q.width) continue;
        const ys = t.matches('.np-dockbtn') ? [q.top + 0.5, q.top + 4] : [q.bottom - 0.5, q.bottom - 4];
        // (a dock button is a pill: its top edge runs between its rounded corners, outside them is no button)
        const cut = t.matches('.np-dockbtn') ? Math.min(q.height / 2, parseFloat(getComputedStyle(t).borderTopLeftRadius) || 0) : 0;
        for (let x = q.left + 1 + cut; x < q.right - 1 - cut; x += 2) for (const y of ys) { const h = document.elementFromPoint(x, y); if (h && b.contains(h)) lost.push(`${t.getAttribute('aria-label') || t.textContent.trim()}@${Math.round(x)},${Math.round(y)}`); }
      }
      return { w: Math.round(r.width + out(-1, 0) + out(1, 0)), h: Math.round(r.height + out(0, -1) + out(0, 1)), lost };
    });
    // (560 px tall: a 360 x 640 phone's browser or app page, where Mute sits just over the dock; 540 px
    // or less (a split screen, a phone on its side: 640 x 360 is the compact computer layout) the column
    // has no room to spare; 541-600 px it has a little, and before, just over 540 px, Shuffle's box ended
    // 9 px over Mute's: the volume row's room then comes from the cover)
    for (const [w, opts] of [[412, { mobile: true }], [360, { mobile: true }], [360, { mobile: true, height: 560 }], [412, { mobile: true, height: 600 }], [360, { mobile: true, android: true }], [360, { mobile: true, height: 520 }], [360, { mobile: true, height: 545 }], [360, { mobile: true, height: 552 }], [360, { mobile: true, height: 580 }], [360, { mobile: true, height: 594 }], [640, { mobile: true, height: 360 }]]) {
      const tag = `${w}${opts.height ? `x${opts.height}` : ''} ${w < 600 ? 'phone' : 'phone on its side'}${opts.android ? ' Android' : ''}`;
      const { context, page, state } = await openKitchen(browser, w, opts);
      // (360 px tall, Now playing scrolls: the transport, Mute and the dock under it brought into view, as a thumb would)
      if (opts.height && opts.height < 400) { await page.evaluate(() => document.querySelector('#nowplaying .np-dock').scrollIntoView({ block: 'end' })); await sleep(200); }
      const s = await speaker(page);
      check(!!s && s.shown && s.button && s.onTop && s.label === 'Mute' && s.pressed === 'false', `${tag}: Now playing's speaker is Mute, not pressed ${say(s)}`);
      if (!s || !s.button) { await context.close(); continue; }
      check(s.next === 'npvol', `${tag}: it sits just before the volume slider (${s.next})`);
      check(s.overflow <= 0, `${tag}: no sideways overflow (${s.overflow})`);
      check(s.rowH <= 24, `${tag}: the volume row keeps a speaker's height, nothing below moves (${s.rowH} px)`);
      const t = await reach(page);
      check(!!t && t.w >= 44 && t.h >= 44, `${tag}: a tap reaches Mute across 44 px or more ${say(t)}`);
      check(!!t && !t.lost.length, `${tag}: no tap on a transport button or on the dock lands on Mute ${say(t && t.lost.slice(0, 4))}`);
      // Shuffle (above Mute) and Mute share the gap between their boxes half and half: going down from
      // Shuffle's box, taps are Shuffle's for 5 px (or half a narrower gap), then Mute's, never back;
      // the gap is 10 px or more at any height (before, 6-9 px just over 540 px tall, and Mute's reach
      // took all but 2 px of it; 1 px is left to the page's rounding to whole pixels). Where there's room the cover keeps its size (the screen less 450 px)
      const g = await page.evaluate(() => {
        const sh = document.querySelector('#nowplaying .np-transport [data-npt="shuffle"]'), mu = document.querySelector('#npmute');
        const a = sh.getBoundingClientRect(), b = mu.getBoundingClientRect();
        const x = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2;
        const who = []; for (let y = a.bottom + 0.5; y < b.top; y += 1) { const h = document.elementFromPoint(x, y); who.push(h && (h === sh || sh.contains(h)) ? 'S' : h && (h === mu || mu.contains(h)) ? 'M' : '-'); }
        const big = document.querySelector('#nowplaying .np-big').getBoundingClientRect().width, pw = document.querySelector('#nowplaying .np-player').clientWidth;
        return { gap: +(b.top - a.bottom).toFixed(1), who: who.join(''), h: innerHeight, big: Math.round(big), want: Math.round(Math.min(pw, Math.max(140, innerHeight - 450))) };
      });
      const sTaps = (g.who.match(/^S*/) || [''])[0].length;
      check(g.gap >= 10 && sTaps >= Math.min(5, Math.floor(g.gap / 2)) - 1 && /^S*-*M*$/.test(g.who), `${tag}: Shuffle and Mute share the gap between them, half each ${say(g)}`);
      if (g.h >= 600) check(Math.abs(g.big - g.want) <= 1, `${tag}: with room to spare the cover keeps its size ${say(g)}`);
      // Only Shuffle gives up 1 px of its reach to Mute: the other transport buttons (Previous, Play, Next,
      // Repeat) keep their 6 px down, so a tap 5-6 px under one is that button's (it landed on the
      // transport row or the gap before, and did nothing)
      const under = await page.evaluate(() => [...document.querySelectorAll('#nowplaying .np-transport .icon-btn:not([data-npt="shuffle"])')].map((t) => {
        const q = t.getBoundingClientRect(), h = document.elementFromPoint(q.left + q.width / 2, q.bottom + 5.5);
        return { b: t.dataset.npt, hit: h && (h === t || t.contains(h)) ? 'own' : h ? (h.id || h.className || h.tagName) : null };
      }));
      check(under.length === 4 && under.every((u) => u.hit === 'own'), `${tag}: a tap 5-6 px under Previous, Play, Next or Repeat is that button's ${say(under)}`);
      if (!opts.android) await page.screenshot({ path: path.join(SHOTS, `np-mute-phone-${tag.split(' ')[0]}.png`) });
      // A tap on Shuffle's bottom edge turns Shuffle on, it doesn't mute
      const sb = await page.evaluate(() => { const r = document.querySelector('#nowplaying .np-transport [data-npt="shuffle"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.bottom - 1 }; });
      const hitsBefore = state.hits.length;
      await page.touchscreen.tap(sb.x, sb.y);
      const sh = await until(async () => { const h = state.hits.slice(hitsBefore).filter((x) => x.m !== 'GET'); return h.length ? h : null; }, 2000) || [];
      check(!posts(state).length && sh.some((x) => x.m === 'PUT' && x.v === '/zones/kitchen/shuffle'), `${tag}: a tap on Shuffle's bottom edge goes to Shuffle, not Mute ${say({ sent: sh.map((x) => `${x.m} ${x.v} ${x.body || ''}`), mute: posts(state) })}`);
      await page.tap('#npmute');
      const m = await until(async () => { const v = await speaker(page); return posts(state).length === 1 && v.pressed === 'true' ? v : null; }) || await speaker(page);
      check(say(posts(state)) === '[{"mute":true}]' && m.pressed === 'true' && m.title === 'Unmute' && /Muted/.test(m.level), `${tag}: one tap mutes the zone, the level says Muted ${say({ posts: posts(state), pressed: m.pressed, level: m.level })}`);
      const levelBefore = s.level;
      check(await page.evaluate(() => !document.getElementById('nowplaying').hidden), `${tag}: Now playing stays open`);
      await page.tap('#npmute');
      const u = await until(async () => { const v = await speaker(page); return posts(state).length === 2 && v.pressed === 'false' ? v : null; }) || await speaker(page);
      check(say(posts(state)) === '[{"mute":true},{"mute":false}]' && u.pressed === 'false', `${tag}: a second tap unmutes (${say(posts(state))}, ${u.pressed})`);
      check(!!levelBefore && u.level === levelBefore && !u.sliderMuted, `${tag}: unmuted, the level shown before muting is back ${say({ before: levelBefore, after: u.level })}`);
      check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // The Android app playing on the phone itself (its WebView player): Mute mutes that player and
    // leaves the phone's media volume alone; a second tap unmutes
    {
      const { context, page, state } = await fx.create(browser, 360, { mobile: true });
      await context.addInitScript(() => { window.pmDesktop = { platform: 'android', mediaVolume: 40 }; window.__vol = []; window.OdeionAndroid = { controlling() {}, setMediaVolume(p, k) { window.__vol.push([p, k || null]); } }; });
      await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
      await page.tap('#main .hero .btn.primary');
      await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)), 5000);
      await page.locator('#np .np-art').click(); await page.waitForSelector('#nowplaying:not([hidden]) .np-top'); await sleep(300);
      const s = await speaker(page);
      check(!!s && s.shown && s.button && s.onTop, `360 Android, this phone: Now playing's speaker is Mute ${say(s)}`);
      if (s && s.button) {
        await page.tap('#npmute');
        const m = await until(() => page.evaluate(() => (document.querySelector('audio').muted ? { muted: true, pressed: document.querySelector('#npmute').getAttribute('aria-pressed'), vol: window.__vol } : null)), 3000);
        check(!!m && m.pressed === 'true' && !m.vol.length, `360 Android, this phone: a tap mutes its player, the media volume untouched ${say(m)}`);
        await page.tap('#npmute');
        check(await until(() => page.evaluate(() => document.querySelector('audio').muted === false && document.querySelector('#npmute').getAttribute('aria-pressed') === 'false')) === true, '360 Android, this phone: a second tap unmutes');
      }
      check(!state.errors.length, `360 Android, this phone: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    for (const w of [1024, 1280]) {
      const { context, page } = await openKitchen(browser, w);
      const s = await speaker(page);
      check(!s || !s.shown, `${w}: Now playing has no volume (nor Mute) of its own, the bar's stays ${say(s)}`);
      await context.close();
    }

    // 4. The window made wider with the keyboard on Now playing's Mute: the bar is back and Mute goes,
    //    so the focus moves to the bar's volume button (whose popover has Mute; from 1280 px, where the
    //    bar has no button, to the bar's own Mute beside its slider), not to the page. Narrower again
    //    with the focus on the popover's Mute, or on the bar's Mute: the popover goes with the bar and
    //    the focus moves to Now playing's Mute (not to Close)
    const focusNow = (page) => page.evaluate(() => { const a = document.activeElement; return { id: a && a.id, mute: !!(a && a.matches('#volpop [data-volmute]')), seen: !!(a && a.getClientRects().length) }; });
    for (const [to, twin] of [[1024, 'volbtn'], [1280, 'barmute']]) {
      const { context, page, state } = await openKitchen(browser, 800);
      for (let k = 0; k < 2; k++) {
        await page.focus('#npmute');
        await page.setViewportSize({ width: to, height: 900 });
        const f = await until(async () => { const v = await focusNow(page); return v.id === twin ? v : null; }, 2000) || await focusNow(page);
        check(f.id === twin && f.seen, `800 → ${to} (${k + 1}): the focus on Now playing's Mute moves to the bar's ${twin} ${say(f)}`);
        if (k === 0) await page.screenshot({ path: path.join(SHOTS, `np-mute-wider-${to}.png`) });
        await page.setViewportSize({ width: 800, height: 900 });
        await until(() => page.evaluate(() => !!document.querySelector('#npmute') && document.querySelector('#npmute').getClientRects().length > 0), 2000);
      }
      check(!state.errors.length, `800 → ${to}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    {
      const { context, page, state } = await openKitchen(browser, 1024);
      await page.click('#volbtn');
      const pop = await until(() => page.evaluate(() => { const p = document.querySelector('#volpop'); return p && !p.hidden && !!p.querySelector('[data-volmute]'); }), 2000);
      await page.focus('#volpop [data-volmute]');
      const before = await focusNow(page);
      await page.setViewportSize({ width: 800, height: 900 });
      const f = await until(async () => { const v = await focusNow(page); return v.id === 'npmute' ? v : null; }, 2000) || await focusNow(page);
      const left = await page.evaluate(() => { const p = document.querySelector('#volpop'); return !!p && !p.hidden; });
      check(!!pop && before.mute && !left, `1024 → 800: the bar's volume popover goes with the bar ${say({ pop, before, left })}`);
      check(f.id === 'npmute' && f.seen, `1024 → 800: the focus on the popover's Mute moves to Now playing's Mute, not its slider ${say(f)}`);
      await page.screenshot({ path: path.join(SHOTS, 'np-mute-narrower-800.png') });
      check(!state.errors.length, `1024 → 800: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    {
      const { context, page, state } = await openKitchen(browser, 1280);
      await page.focus('#barmute');
      const before = await focusNow(page);
      await page.setViewportSize({ width: 800, height: 900 });
      const f = await until(async () => { const v = await focusNow(page); return v.id === 'npmute' ? v : null; }, 2000) || await focusNow(page);
      check(before.id === 'barmute' && f.id === 'npmute' && f.seen, `1280 → 800: the focus on the bar's Mute moves to Now playing's Mute, not to Close ${say({ before, f })}`);
      check(!state.errors.length, `1280 → 800: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
