// From 1280 px the player bar has room for its volume slider, and the speaker before it was a
// picture: muting took the slider down to the bottom (and back up to where it was), or Now playing,
// whose speaker is Mute, or the Zones page. Now the bar's speaker is Mute too, as in Now playing, the
// bar's volume popover and a Zones card: one press mutes the zone it plays on (a node zone by POST,
// this browser's own player by its audio), the button is pressed and says Unmute, the slider dims;
// pressed again it unmutes. It follows the zone: muted elsewhere (the node's zone event) it shows it,
// a refused mute puts it back, another zone picked makes it that zone's Mute. The bar keeps its
// height and the slider keeps its length. Under 1280 px the bar's volume button (and its popover's
// Mute) stays as it was; a phone has neither. Across 1280 px the keyboard follows: the bar's Mute or
// slider ↔ its volume button (also at 1600 px while a files job shows its chip); the volume popover
// open as the window gets 1280 px wide (or, between 1280 and 1599 px, as a files job's chip goes)
// closes, its focus (or one on its button) to the bar's Mute or slider, and under 760 px beside a
// files job's chip, to the chip (a phone keeps it). Offline the slider
// and Mute stay down to 760 px (no Sound panel there), and Now playing's Mute hands the focus to it.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-bar-mute.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'bar-mute-shots'));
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

// A node zone (Kitchen) playing, on the Albums page
const openKitchen = async (browser, width, opts = {}) => {
  const zones = [kitchen()];
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], ...opts, fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue }, '/zones/kitchen/volume': { body: {} }, ...(opts.fixtures || {}) } });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  await fx.go(page, '/albums');
  await page.waitForSelector('#np .np-art', { timeout: 8000 });
  await page.waitForTimeout(400);
  return { context, page, state, sock };
};
// The bar's speaker: a button or not, on screen, its name and state, and the slider beside it
const speaker = (page) => page.evaluate(() => {
  const v = document.querySelector('.player .volume'); if (!v) return null;
  const b = v.querySelector('button'); const r = b && b.getBoundingClientRect();
  const hit = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const s = document.getElementById('vol'); const sr = s && s.getBoundingClientRect();
  const bar = document.querySelector('.player');
  const vb = document.getElementById('volbtn');
  return {
    shown: v.getClientRects().length > 0,
    button: !!b, tag: v.firstElementChild && v.firstElementChild.tagName.toLowerCase(),
    onTop: !!b && !!hit && (hit === b || b.contains(hit)),
    label: b && b.getAttribute('aria-label'), pressed: b && b.getAttribute('aria-pressed'), title: b && b.title,
    zone: b && b.getAttribute('data-volmute'),
    next: b && b.nextElementSibling && b.nextElementSibling.id, size: r ? [Math.round(r.width), Math.round(r.height)] : null,
    sliderW: sr ? Math.round(sr.width) : 0, sliderMuted: !!(s && s.classList.contains('muted')),
    barH: Math.round(bar.getBoundingClientRect().height),
    volbtn: !!(vb && vb.getClientRects().length),
    focus: document.activeElement && document.activeElement.id,
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
});
const posts = (state) => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/volume').map((h) => JSON.parse(h.body || '{}').volume);

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. A node zone, 1280 px and wider: one press mutes, again unmutes
    for (const [w, opts] of [[1280], [1440], [1280, { touch: true }]]) {
      const tag = `${w}${opts && opts.touch ? ' touch' : ''}`;
      const { context, page, state, sock } = await openKitchen(browser, w, opts || {});
      const s = await speaker(page);
      check(!!s && s.shown && s.button && s.onTop, `${tag}: the bar's speaker is a button, on screen ${say(s)}`);
      if (w === 1280 && !opts) await page.screenshot({ path: path.join(SHOTS, `bar-mute-${w}.png`) });
      if (!s || !s.button) { check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`); await context.close(); continue; }
      check(s.label === 'Mute' && s.pressed === 'false' && s.title === 'Mute', `${tag}: it is Mute, not pressed (${s.label}, ${s.pressed}, ${s.title})`);
      check(s.zone === 'kitchen', `${tag}: it is the playing zone's Mute (${s.zone})`);
      check(s.next === 'vol', `${tag}: it sits just before the volume slider (${s.next})`);
      check(s.size && s.size[0] >= 36 && s.size[1] >= 36, `${tag}: an icon button's size ${say(s.size)}`);
      check(s.sliderW >= 100, `${tag}: the slider keeps its length (${s.sliderW} px)`);
      check(s.barH <= 88, `${tag}: the bar keeps its height (${s.barH} px)`);
      check(!s.volbtn, `${tag}: no volume button beside the slider`);
      check(s.overflow <= 0, `${tag}: no sideways overflow (${s.overflow})`);
      const sel = '.player .volume button';
      if (opts && opts.touch) await page.tap(sel); else await page.click(sel);
      const m = await until(async () => { const v = await speaker(page); return posts(state).length === 1 && v.pressed === 'true' ? v : null; }) || await speaker(page);
      check(say(posts(state)) === '[{"mute":true}]', `${tag}: one press sends the zone's mute (${say(posts(state))})`);
      check(m.pressed === 'true' && m.title === 'Unmute' && m.sliderMuted, `${tag}: pressed, says Unmute, the slider dims ${say(m)}`);
      check(m.barH === s.barH, `${tag}: muting doesn't move the bar (${s.barH} → ${m.barH})`);
      if (w === 1280 && !opts) await page.screenshot({ path: path.join(SHOTS, `bar-muted-${w}.png`) });
      await page.click(sel);
      const u = await until(async () => { const v = await speaker(page); return posts(state).length === 2 && v.pressed === 'false' ? v : null; }) || await speaker(page);
      check(say(posts(state)) === '[{"mute":true},{"mute":false}]' && u.pressed === 'false' && u.title === 'Mute' && !u.sliderMuted, `${tag}: pressed again it unmutes (${say(posts(state))}, ${u.pressed})`);
      if (!opts && w === 1280) {
        // The keyboard: Tab from the Sound button reaches it, Enter mutes and the focus stays
        await page.focus('#quality'); await page.keyboard.press('Tab');
        const tabbed = await page.evaluate(() => document.activeElement && document.activeElement.id);
        check(tabbed === 'barmute', `${tag}: Tab from Sound reaches the bar's Mute (${tabbed})`);
        await page.keyboard.press('Enter');
        const k = await until(async () => { const v = await speaker(page); return posts(state).length === 3 && v.pressed === 'true' ? v : null; }) || await speaker(page);
        check(posts(state).length === 3 && k.pressed === 'true' && await page.evaluate(() => !!document.activeElement.closest('.player .volume')), `${tag}: Enter mutes, the focus stays on Mute ${say({ posts: posts(state), pressed: k.pressed })}`);
        // Unmuted elsewhere (the zone's own remote): the button follows
        sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen({ volume: { percent: 20, muted: false } }) }));
        const f = await until(async () => { const v = await speaker(page); return v.pressed === 'false' ? v : null; }, 3000);
        check(!!f && f.title === 'Mute' && !f.sliderMuted, `${tag}: unmuted elsewhere, Mute follows (not pressed) ${say(f)}`);
        // Muted elsewhere: pressed
        sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen({ volume: { percent: 20, muted: true } }) }));
        const g = await until(async () => { const v = await speaker(page); return v.pressed === 'true' ? v : null; }, 3000);
        check(!!g && g.title === 'Unmute', `${tag}: muted elsewhere, Mute follows (pressed) ${say(g)}`);
        sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen({ volume: { percent: 20, muted: false } }) }));
        await until(async () => { const v = await speaker(page); return v.pressed === 'false' ? v : null; }, 3000);
        // A mute the zone refuses puts the button back
        state.fixtures['/zones/kitchen/volume'] = { body: { error: 'The speaker did not answer' }, status: 502 };
        const before = posts(state).length;
        await page.click(sel);
        const r = await until(async () => { const v = await speaker(page); const t = await page.evaluate(() => /did not answer/.test((document.querySelector('.toast.show') || {}).textContent || '')); return posts(state).length === before + 1 && v.pressed === 'false' && t ? v : null; }, 4000) || await speaker(page);
        check(posts(state).length === before + 1 && r.pressed === 'false', `${tag}: a refused mute leaves it unpressed ${say({ posts: posts(state).length, pressed: r.pressed })}`);
        // Another zone picked while Kitchen is muted: the bar's Mute is that zone's (This browser, not muted)
        sock.ws.send(JSON.stringify({ type: 'zone', state: kitchen({ volume: { percent: 20, muted: true } }) }));
        await until(async () => { const v = await speaker(page); return v.pressed === 'true' ? v : null; }, 3000);
        await page.$eval('#zonebtn', (b) => b.click()); await sleep(300);
        await page.click('#zonepop [data-zone="browser"]'); await sleep(500);
        const z = await until(async () => { const v = await speaker(page); return v.zone === 'browser' ? v : null; }, 3000) || await speaker(page);
        check(z.zone === 'browser' && z.pressed === 'false' && z.title === 'Mute' && !z.sliderMuted, `${tag}: This browser picked from a muted Kitchen, it is This browser's Mute, not pressed ${say({ zone: z.zone, pressed: z.pressed, title: z.title })}`);
        const was = posts(state).length;
        await page.click(sel);
        const am = await until(() => page.evaluate(() => (document.querySelector('audio#browser').muted ? true : null)));
        const z2 = await speaker(page);
        check(am === true && z2.pressed === 'true' && posts(state).length === was, `${tag}: it mutes this browser's player, not Kitchen ${say({ muted: am, pressed: z2.pressed, posts: posts(state).length - was })}`);
        await page.click(sel);
        check(await until(() => page.evaluate(() => document.querySelector('audio#browser').muted === false)) === true, `${tag}: pressed again it unmutes this browser`);
      }
      check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }

    // 2. This browser's own player from the start: Mute mutes its audio, and unmutes it
    {
      const { context, page, state } = await fx.create(browser, 1280);
      await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .btn.primary');
      await page.click('#main .hero .btn.primary');
      await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)), 5000);
      const s = await speaker(page);
      check(!!s && s.button && s.zone === 'browser', `1280 this browser: the bar's speaker is This browser's Mute ${say(s)}`);
      if (s && s.button) {
        await page.click('.player .volume button');
        const m = await until(() => page.evaluate(() => (document.querySelector('audio#browser').muted ? true : null))).then(() => page.evaluate(() => ({ muted: document.querySelector('audio#browser').muted, pressed: document.querySelector('.player .volume button').getAttribute('aria-pressed') })));
        check(m.muted === true && m.pressed === 'true', `1280 this browser: Mute mutes its player ${say(m)}`);
        await page.click('.player .volume button');
        check(await until(() => page.evaluate(() => document.querySelector('audio#browser').muted === false)) === true, '1280 this browser: pressed again it unmutes');
      }
      check(!state.errors.length, `1280 this browser: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }

    // 3. Under 1280 px the bar keeps its volume button (its popover has Mute); a phone has neither
    for (const [w, opts] of [[1024], [900], [412, { mobile: true }], [360, { mobile: true }]]) {
      const { context, page, state } = await openKitchen(browser, w, opts || {});
      const s = await speaker(page);
      check(!!s && !s.shown, `${w}: no bar slider (nor its Mute) ${say(s && { shown: s.shown })}`);
      if (w >= 900) check(!!s && s.volbtn, `${w}: the bar's volume button stays`);
      check(!s || s.overflow <= 0, `${w}: no sideways overflow (${s && s.overflow})`);
      check(!state.errors.length, `${w}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }

    // 4. The window made narrower than 1280 px with the keyboard on the bar's Mute or slider: they go,
    //    and the focus moves to the bar's volume button (whose popover has Mute), not to the page.
    //    Wider again from the button: the focus moves to the slider
    const focused = (page) => page.evaluate(() => { const a = document.activeElement; return { id: a && a.id, seen: !!(a && a.getClientRects().length) }; });
    for (const from of ['barmute', 'vol']) {
      const { context, page, state } = await openKitchen(browser, 1280);
      for (let k = 0; k < 2; k++) {
        await page.focus(`#${from}`);
        await page.setViewportSize({ width: 1024, height: 900 });
        const f = await until(async () => { const v = await focused(page); return v.id === 'volbtn' ? v : null; }, 2000) || await focused(page);
        check(f.id === 'volbtn' && f.seen, `1280 → 1024 (${k + 1}): the focus on the bar's ${from} moves to its volume button ${say(f)}`);
        if (from === 'barmute' && k === 0) await page.screenshot({ path: path.join(SHOTS, 'bar-mute-narrower-1024.png') });
        await page.setViewportSize({ width: 1280, height: 900 });
        const g = await until(async () => { const v = await focused(page); return v.id === 'vol' ? v : null; }, 2000) || await focused(page);
        check(g.id === 'vol' && g.seen, `1024 → 1280 (${k + 1}): the focus on the volume button moves to the bar's slider ${say(g)}`);
      }
      check(!state.errors.length, `1280 ↔ 1024 from ${from}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // (between 1280 and 1599 px a files job's chip coming or going swaps the bar's slider and Mute with
    //  its volume button, with no width change: the focus on the one that goes moves to the other, not
    //  to the page. Wider than 1599 px or narrower than 1280 px nothing swaps, and the focus stays)
    {
      const job = { id: 'j1', kind: 'copy', state: 'running', total: 25, done: 9, failed: 0, skipped: 0, bytes_total: 750e6, bytes_done: 270e6, errors: [], errors_count: 0, current_folder: '/music/Artist 0001' };
      const none = { current: null, queued: [], last: null }; const running = { current: job, queued: [], last: null };
      const chipShown = (page) => page.evaluate(() => { const c = document.getElementById('jobchip'); return !!c && !c.hidden && c.getClientRects().length > 0; });
      for (const [w, from, start, to] of [[1500, 'vol', none, 'volbtn'], [1500, 'barmute', none, 'volbtn'], [1500, 'volbtn', running, 'vol'], [1700, 'vol', none, 'vol'], [1024, 'volbtn', none, 'volbtn']]) {
        const comes = start === none;
        const what = `${w} with the keyboard on the bar's ${from}, a files job's chip ${comes ? 'comes' : 'goes'}`;
        const { context, page, state, sock } = await openKitchen(browser, w, { fixtures: { '/pubky/files/jobs': { body: start }, '/pubky/files/jobs/j1': { status: 404, body: { error: 'no such job' } } } });
        // (the page's own first look at the jobs answered first, so it can't undo the event below)
        const looked = await until(async () => (state.hits.some((h) => h.v === '/pubky/files/jobs') ? true : null), 8000);
        await sleep(300);
        const before = looked && await until(async () => ((await chipShown(page)) === !comes ? true : null), 8000);
        await page.focus(`#${from}`);
        const next = comes ? running : none;
        state.fixtures['/pubky/files/jobs'] = { body: next };
        sock.ws.send(JSON.stringify({ type: 'jobs', seq: 1, jobs: next }));
        const after = await until(async () => ((await chipShown(page)) === comes ? true : null), 4000);
        await sleep(300);
        const f = await until(async () => { const v = await focused(page); return v.id === to ? v : null; }, 2000) || await focused(page);
        if (w === 1500 && from === 'vol') await page.screenshot({ path: path.join(SHOTS, 'bar-chip-comes-1500.png'), clip: { x: 0, y: 800, width: w, height: 100 } });
        check(before && after && f.id === to && f.seen, `${what}: the focus ${from === to ? 'stays on it' : `moves to its ${to}`} ${say({ before, after, f })}`);
        check(!state.errors.length, `${what}: no page errors ${state.errors.join(' | ')}`);
        await context.close();
      }
    }
    // (while a files job shows its chip the bar has the button up to 1599 px: the same there)
    {
      const job = { id: 'j1', kind: 'copy', state: 'running', total: 25, done: 9, failed: 0, skipped: 0, bytes_total: 750e6, bytes_done: 270e6, errors: [], errors_count: 0, current_folder: '/music/Artist 0001' };
      const { context, page, state } = await openKitchen(browser, 1700, { fixtures: { '/pubky/files/jobs': { body: { current: job, queued: [], last: null } } } });
      const chip = await until(() => page.evaluate(() => { const c = document.getElementById('jobchip'); return !!c && !c.hidden && c.getClientRects().length > 0; }), 8000);
      await page.focus('#barmute');
      await page.setViewportSize({ width: 1500, height: 900 });
      const f = await until(async () => { const v = await focused(page); return v.id === 'volbtn' ? v : null; }, 2000) || await focused(page);
      check(chip && f.id === 'volbtn' && f.seen, `1700 → 1500 with a files job: the focus on the bar's Mute moves to its volume button ${say({ chip, f })}`);
      await page.setViewportSize({ width: 1700, height: 900 });
      const g = await until(async () => { const v = await focused(page); return v.id === 'vol' ? v : null; }, 2000) || await focused(page);
      check(g.id === 'vol' && g.seen, `1500 → 1700 with a files job: the focus on the volume button moves to the bar's slider ${say(g)}`);
      check(!state.errors.length, `1700 ↔ 1500 with a files job: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // (the volume popover open when the window is made 1280 px or wider: its button is gone and the
    //  bar's own slider shows, so the popover and its scrim close; a focus in it moves to the bar's
    //  Mute (from the popover's Mute) or slider, and the page stays where it was)
    const popState = (page) => page.evaluate(() => {
      const vp = document.getElementById('volpop'); const a = document.activeElement;
      return { open: !!vp && !vp.hidden, inPop: !!vp && !!a && vp.contains(a), scrim: !document.getElementById('scrim').hidden, expanded: document.getElementById('volbtn').getAttribute('aria-expanded'), focus: a && a.id, seen: !!(a && a.getClientRects().length), path: location.pathname, transient: !!(history.state && history.state.transient) };
    });
    for (const [from, to, sel] of [['slider', 'vol', '#volpopvol'], ['Mute', 'barmute', '#volpop [data-volmute]']]) {
      const { context, page, state } = await openKitchen(browser, 1024);
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 3000 });
      await page.focus(sel);
      const before = await popState(page);
      await page.setViewportSize({ width: 1280, height: 900 });
      const p = await until(async () => { const v = await popState(page); return !v.open && v.focus === to ? v : null; }, 2000) || await popState(page);
      if (from === 'slider') await page.screenshot({ path: path.join(SHOTS, 'bar-volpop-wider-1280.png') });
      check(before.open && before.inPop && !p.open && !p.scrim && p.expanded === 'false', `1024 → 1280 with the volume popover open (focus on its ${from}): the popover and its scrim close ${say({ before, p })}`);
      check(p.focus === to && p.seen, `1024 → 1280: the focus on the popover's ${from} moves to the bar's ${to} ${say(p)}`);
      await sleep(700);
      const q = await popState(page);
      check(q.path === '/albums' && !q.transient && q.focus === to, `1024 → 1280: the page stays on Albums, its popover's history entry gone, the focus kept ${say(q)}`);
      await page.setViewportSize({ width: 1024, height: 900 });
      const r = await until(async () => { const v = await popState(page); return v.focus === 'volbtn' ? v : null; }, 2000) || await popState(page);
      check(!r.open && !r.scrim && r.focus === 'volbtn', `1280 → 1024 again: the popover stays closed, the focus on the volume button ${say(r)}`);
      check(!state.errors.length, `volume popover 1024 ↔ 1280 from its ${from}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // (one change from 1280 px with a files job's chip, so the volume button shows, to under 900 px
    //  with Now playing open: the whole bar goes, and the popover's focus moves to Now playing's slider)
    {
      const job = { id: 'j1', kind: 'copy', state: 'running', total: 25, done: 9, failed: 0, skipped: 0, bytes_total: 750e6, bytes_done: 270e6, errors: [], errors_count: 0, current_folder: '/music/Artist 0001' };
      const { context, page, state } = await openKitchen(browser, 1280, { fixtures: { '/pubky/files/jobs': { body: { current: job, queued: [], last: null } } } });
      const chip = await until(() => page.evaluate(() => { const c = document.getElementById('jobchip'); const b = document.getElementById('volbtn'); return !!c && !c.hidden && c.getClientRects().length > 0 && b.getClientRects().length > 0; }), 8000);
      await page.locator('#np .np-art').click();
      await page.waitForSelector('#nowplaying:not([hidden]) #npvol', { timeout: 4000 }).catch(() => null);
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 3000 }).catch(() => null);
      await page.focus('#volpopvol').catch(() => null);
      const before = await popState(page);
      await page.setViewportSize({ width: 800, height: 900 });
      const p = await until(async () => { const v = await popState(page); return !v.open && v.focus === 'npvol' ? v : null; }, 2000) || await popState(page);
      check(chip && before.open && before.inPop && !p.open && !p.scrim && p.focus === 'npvol' && p.seen, `1280 → 800 with a files job and Now playing open: the popover closes, its focus to Now playing's slider ${say({ chip, before, p })}`);
      check(!state.errors.length, `1280 → 800 with Now playing open: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // (the popover open but the keyboard back on its button, which the popover does not hold: made
    //  1280 px wide, the popover closes and the focus moves from the button to the bar's slider)
    {
      const { context, page, state } = await openKitchen(browser, 1024);
      await page.focus('#volbtn'); await page.keyboard.press('Enter');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 3000 }).catch(() => null);
      for (let k = 0; k < 6 && (await popState(page)).focus !== 'volbtn'; k++) await page.keyboard.press('Shift+Tab');
      const before = await popState(page);
      await page.setViewportSize({ width: 1280, height: 900 });
      const p = await until(async () => { const v = await popState(page); return !v.open && v.focus === 'vol' ? v : null; }, 2000) || await popState(page);
      check(before.open && before.focus === 'volbtn' && !p.open && !p.scrim && p.expanded === 'false' && p.focus === 'vol' && p.seen, `1024 → 1280 with the popover open, the focus on its button: the popover closes, the focus to the bar's slider ${say({ before, p })}`);
      check(!state.errors.length, `1024 → 1280 from the volume button: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // (under 760 px a files job's chip leaves no room for the volume button: from 800 px, so only the
    //  760 px line is crossed, the popover open from it closes with its scrim, and a focus in it or on
    //  the button moves to the chip, not to the page; with the popover closed, too)
    for (const [from, sel, popOpen] of [["popover's slider", '#volpopvol', true], ['volume button', '#volbtn', true], ['volume button (popover closed)', '#volbtn', false]]) {
      const job = { id: 'j1', kind: 'copy', state: 'running', total: 25, done: 9, failed: 0, skipped: 0, bytes_total: 750e6, bytes_done: 270e6, errors: [], errors_count: 0, current_folder: '/music/Artist 0001' };
      const { context, page, state } = await openKitchen(browser, 800, { fixtures: { '/pubky/files/jobs': { body: { current: job, queued: [], last: null } } } });
      const chip = await until(() => page.evaluate(() => { const c = document.getElementById('jobchip'); const b = document.getElementById('volbtn'); return !!c && !c.hidden && c.getClientRects().length > 0 && b.getClientRects().length > 0; }), 8000);
      if (popOpen) {
        await page.click('#volbtn');
        await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 3000 }).catch(() => null);
      }
      await page.focus(sel).catch(() => null);
      const before = await popState(page);
      await page.setViewportSize({ width: 700, height: 900 });
      const p = await until(async () => { const v = await popState(page); return !v.open && v.focus === 'jobchip' ? v : null; }, 2000) || await popState(page);
      if (sel === '#volpopvol') await page.screenshot({ path: path.join(SHOTS, 'bar-volpop-chip-700.png') });
      check(chip && before.open === popOpen && before.focus === sel.slice(1) && !p.open && !p.scrim && p.expanded === 'false' && p.focus === 'jobchip' && p.seen, `800 → 700 with a files job, the focus on the ${from}: ${popOpen ? 'the popover and its scrim close, ' : ''}the focus to the job's chip ${say({ chip, before, p })}`);
      check(!state.errors.length, `800 → 700 with a files job from the ${from}: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // (between 1280 and 1599 px the volume popover, opened from the button a files job's chip brings,
    //  open as the job ends and its chip goes: no width change, but the button goes and the bar's own
    //  slider and Mute show, so the popover and its scrim close, and a focus in it (or on its button)
    //  moves to the bar's Mute (from the popover's Mute) or slider, not to the page; the page stays)
    for (const [from, sel, to] of [["popover's slider", '#volpopvol', 'vol'], ["popover's Mute", '#volpop [data-volmute]', 'barmute'], ['volume button', '#volbtn', 'vol']]) {
      const job = { id: 'j1', kind: 'copy', state: 'running', total: 25, done: 9, failed: 0, skipped: 0, bytes_total: 750e6, bytes_done: 270e6, errors: [], errors_count: 0, current_folder: '/music/Artist 0001' };
      const running = { current: job, queued: [], last: null }; const none = { current: null, queued: [], last: null };
      const { context, page, state, sock } = await openKitchen(browser, 1500, { fixtures: { '/pubky/files/jobs': { body: running }, '/pubky/files/jobs/j1': { status: 404, body: { error: 'no such job' } } } });
      // (the page's own first look at the jobs answered first, so it can't undo the event below)
      const looked = await until(async () => (state.hits.some((h) => h.v === '/pubky/files/jobs') ? true : null), 8000);
      const chip = looked && await until(() => page.evaluate(() => { const c = document.getElementById('jobchip'); const b = document.getElementById('volbtn'); return !!c && !c.hidden && c.getClientRects().length > 0 && b.getClientRects().length > 0; }), 8000);
      await sleep(300);
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 3000 }).catch(() => null);
      await page.focus(sel).catch(() => null);
      const before = await popState(page);
      state.fixtures['/pubky/files/jobs'] = { body: none };
      sock.ws.send(JSON.stringify({ type: 'jobs', seq: 1, jobs: none }));
      const gone = await until(() => page.evaluate(() => { const c = document.getElementById('jobchip'); return !!c && (c.hidden || !c.getClientRects().length); }), 4000);
      const p = await until(async () => { const v = await popState(page); return !v.open && v.focus === to ? v : null; }, 2000) || await popState(page);
      if (sel === '#volpopvol') await page.screenshot({ path: path.join(SHOTS, 'bar-volpop-chip-goes-1500.png') });
      check(chip && gone && before.open && (sel === '#volbtn' ? before.focus === 'volbtn' : before.inPop && (sel === '#volpopvol') === (before.focus === 'volpopvol')) && !p.open && !p.scrim && p.expanded === 'false', `1500 with the volume popover open (focus on its ${from}), a files job's chip goes: the popover and its scrim close ${say({ chip, gone, before, p })}`);
      check(p.focus === to && p.seen, `1500, the chip gone: the focus on the ${from} moves to the bar's ${to} ${say(p)}`);
      // (the popover's history entry goes by an async history.go(-1): read again once it has settled)
      await sleep(700);
      const q = await popState(page);
      check(q.path === '/albums' && !q.transient && !q.open && q.focus === to && q.seen, `1500, the chip gone (${from}): the page stays on Albums, its popover's history entry gone, the focus kept ${say(q)}`);
      check(!state.errors.length, `1500 popover open as the chip goes (${from}): no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // (made a phone's width with the popover open, a files job's chip showing: the popover stays, as
    //  the phone's sheet, and the focus stays in it, not on the page or the chip)
    {
      const job = { id: 'j1', kind: 'copy', state: 'running', total: 25, done: 9, failed: 0, skipped: 0, bytes_total: 750e6, bytes_done: 270e6, errors: [], errors_count: 0, current_folder: '/music/Artist 0001' };
      const { context, page, state } = await openKitchen(browser, 1024, { fixtures: { '/pubky/files/jobs': { body: { current: job, queued: [], last: null } } } });
      await until(() => page.evaluate(() => { const c = document.getElementById('jobchip'); return !!c && !c.hidden && c.getClientRects().length > 0; }), 8000);
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 3000 }).catch(() => null);
      await page.focus('#volpopvol').catch(() => null);
      const before = await popState(page);
      await page.setViewportSize({ width: 500, height: 900 });
      await sleep(500);
      const p = await popState(page);
      const shell = await page.evaluate(() => document.documentElement.dataset.shell);
      check(before.inPop && shell === 'phone' && p.open && p.inPop && p.seen, `1024 → 500 with the volume popover open and a files job: it stays open, the focus in it ${say({ before, shell, p })}`);
      check(!state.errors.length, `1024 → 500 with the volume popover: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }

    // 5. Offline (no node, no Sound panel) the bar keeps its slider down to 760 px, and its Mute with it:
    //    at 800 px it is on screen and mutes this browser's player
    {
      const tracks = [1, 2].map((id) => ({ ...fx.track, id, title: `Song ${id}` }));
      const offline = { offline: true, device_id: 'fixture-device', synced_at: null, bytes: 1, queued: 0, tracks, albums: [{ id: 7, title: 'Journey', track_ids: [1, 2], cover: false }], playlists: [], favourites: { track_ids: [] } };
      const { context, page, state } = await fx.create(browser, 800, { offline: true, tracks, fixtures: { '/offline': { body: offline } } });
      await fx.go(page, '/downloads');
      await page.waitForSelector('#main [aria-label="Play Song 1"]', { timeout: 8000 });
      await page.click('#main [aria-label="Play Song 1"]');
      await until(() => page.evaluate(() => !/Nothing playing/.test(document.querySelector('#np').textContent)), 5000);
      const s = await speaker(page);
      check(!!s && s.shown && s.button && s.onTop && s.zone === 'browser' && !s.volbtn, `800 offline: the bar's slider and This browser's Mute are on screen, no volume button ${say(s)}`);
      check(!!s && s.overflow <= 0, `800 offline: no sideways overflow (${s && s.overflow})`);
      await page.screenshot({ path: path.join(SHOTS, 'bar-mute-offline-800.png') });
      if (s && s.button) {
        await page.click('.player .volume button');
        const m = await until(() => page.evaluate(() => (document.querySelector('audio#browser').muted ? true : null)));
        const p = await speaker(page);
        check(m === true && p.pressed === 'true' && p.title === 'Unmute', `800 offline: Mute mutes this browser's player ${say({ muted: m, pressed: p.pressed })}`);
        await page.click('.player .volume button');
        check(await until(() => page.evaluate(() => document.querySelector('audio#browser').muted === false)) === true, '800 offline: pressed again it unmutes');
        // Now playing open, the keyboard on its Mute, the window made wider (900 px and up: the bar is
        // back, Now playing's volume goes): the focus moves to the bar's Mute (offline there is no button)
        await page.locator('#np .np-art').click();
        await page.waitForSelector('#nowplaying:not([hidden]) #npmute', { timeout: 4000 });
        await page.focus('#npmute');
        await page.setViewportSize({ width: 1024, height: 900 });
        const f = await until(() => page.evaluate(() => { const a = document.activeElement; return a && a.id === 'barmute' && a.getClientRects().length > 0 ? a.id : null; }), 2000);
        check(f === 'barmute', `800 → 1024 offline: the focus on Now playing's Mute moves to the bar's Mute (${await page.evaluate(() => document.activeElement && document.activeElement.id)})`);
      }
      check(!state.errors.length, `800 offline: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }

    // 6. Overlapping zone snapshot during setZoneMute keeps muted state while in flight AND after
    //    POST settles (plus rolls back cleanly on failure after snapshot replacement), and #volpop
    //    while connecting says "Still connecting to the node..." and updates once zones arrive.
    {
      let releaseMute; let failNext = false;
      const { context, page, state, sock } = await openKitchen(browser, 1280);
      await page.route('**/v1/zones/kitchen/volume', async (r) => {
        const p = new Promise((res) => { releaseMute = res; });
        await p;
        if (failNext) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Mute rejected' }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      releaseMute = null;
      await page.click('#barmute');
      await until(async () => (releaseMute ? true : null));
      await until(() => page.evaluate(() => document.querySelector('#barmute')?.getAttribute('aria-pressed') === 'true'));
      // Simulate an overlapping snapshot with the old unmuted state arriving while the POST is in flight
      sock.ws.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 0, zones: [kitchen({ volume: { percent: 20, muted: false } })] }));
      await sleep(100);
      const midMute = await speaker(page);
      check(midMute && midMute.pressed === 'true', `1280: overlapping unmuted snapshot during in-flight setZoneMute stays muted (${say(midMute)})`);
      releaseMute();
      await sleep(150);
      const afterMute = await speaker(page);
      check(afterMute && afterMute.pressed === 'true', `1280: after POST settles muted state remains (${say(afterMute)})`);

      // Unmute fails after a snapshot replaced state.zones.kitchen -> rolls back to muted on live object
      failNext = true;
      releaseMute = null;
      await page.click('#barmute');
      await until(async () => (releaseMute ? true : null));
      await until(() => page.evaluate(() => document.querySelector('#barmute')?.getAttribute('aria-pressed') === 'false'));
      sock.ws.send(JSON.stringify({ type: 'snapshot', seq: 2, boot: 'fixture-boot', library_rev: 0, zones: [kitchen({ volume: { percent: 22, muted: true } })] })); // (the node still has it muted)
      await sleep(100);
      releaseMute();
      const rolledBack = await until(async () => { const v = await speaker(page); return v && v.pressed === 'true' ? v : null; }, 3000);
      check(!!rolledBack && rolledBack.pressed === 'true', `1280: failed unmute after snapshot rolls back muted state on live zone (${say(rolledBack)})`);
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.waitForSelector('#volbtn:visible');
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) [data-volmute="kitchen"]');
      const popMute = await page.evaluate(() => ({
        pressed: document.querySelector('#volpop [data-volmute="kitchen"]')?.getAttribute('aria-pressed'),
        level: document.querySelector('#volpop [data-vollevel="kitchen"]')?.textContent?.trim(),
      }));
      check(popMute.pressed === 'true' && popMute.level === 'Muted', `1280→1024: #volpop redrawn from live zone after failed unmute stays Muted (${say(popMute)})`);
      await context.close();
    }
    // 7. While a mute is on its way only the mute is held: a level from elsewhere shows at once. The last of two presses
    //    decides, a failed one goes back to what the node has, and one without an answer ends
    {
      const { context, page, state, sock } = await openKitchen(browser, 1024); const asked = []; let seq = 0;
      await page.route('**/v1/zones/kitchen/volume', async (r) => {
        let go; const wait = new Promise((res) => { go = res; }); const mine = { body: JSON.parse(r.request().postData() || '{}').volume, go, fail: false }; asked.push(mine); await wait;
        return r.fulfill(mine.fail ? { status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Mute rejected' }) } : { status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
      });
      const count = (n) => until(async () => (asked.length >= n ? true : null), 5000);
      const tell = async (volume) => { sock.ws.send(JSON.stringify({ type: 'zone', seq: ++seq, state: kitchen({ volume }) })); await sleep(120); };
      const pop = () => page.evaluate(() => { const b = document.querySelector('#volpop [data-volmute="kitchen"]'); const s = document.querySelector('#volpop input[type="range"]'); return { muted: b && b.getAttribute('aria-pressed') === 'true', level: s && Number(s.value) }; });
      const is = async (muted, level, ms = 3000) => { await until(async () => { const v = await pop(); return v.muted === muted && v.level === level ? true : null; }, ms); const v = await pop(); return [v.muted === muted && v.level === level, say(v)]; };
      const btn = '#volpop [data-volmute="kitchen"]';
      await page.click('#volbtn'); await page.waitForSelector(btn);
      await page.click(btn); await count(1); await tell({ percent: 35, muted: false });
      let [ok, got] = await is(true, 35);
      check(ok, `1024: a level set elsewhere while a mute is on its way shows at once, still muted (${got})`);
      asked[0].go(); await sleep(150); [ok, got] = await is(true, 35);
      check(ok, `1024: and stays once the mute is answered (${got})`);
      await page.click(btn); await count(2); asked[1].go(); await is(false, 35);
      // Mute, then Unmute before the first is answered
      await page.click(btn); await count(3); await page.click(btn); const [shown] = await is(false, 35);
      asked[2].go(); await count(4); await sleep(100); [ok, got] = await is(false, 35, 300);
      check(shown && ok, `1024: Mute and Unmute in a row: the first's answer doesn't bring Mute back (${shown}, ${got})`);
      asked[3].fail = true; asked[3].go(); [ok, got] = await is(true, 35);
      check(ok && asked.map((a) => a.body.mute).join() === 'true,false,true,false', `1024: the Unmute failed: back to muted, as the node has it (${got}, ${asked.map((a) => a.body.mute)})`);
      // A level on its way, muted elsewhere meanwhile: the node's mute shows once the level is answered
      await page.click(btn); await count(5); asked[4].go(); await is(false, 35);
      await page.locator('#volpop input[type="range"]').fill('40'); await count(6); await tell({ percent: 40, muted: true });
      for (let k = 5; k < asked.length; k++) { asked[k].go(); await sleep(250); }
      [ok, got] = await is(true, 40);
      check(ok, `1024: muted elsewhere while a level is on its way: shown muted after it (${got})`);
      // No answer at all: the press ends by itself
      const n = asked.length; await page.click(btn); await count(n + 1); const [off] = await is(false, 40);
      [ok, got] = await is(true, 40, 18000); const told = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
      check(off && ok && /didn’t answer in time/.test(told), `1024: a mute the node never answers ends, and says so (${off}, ${got}, "${told.trim()}")`);
      asked[n].go();
      check(!state.errors.length, `1024 mute and level: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    {
      let releaseZones; const holdZones = new Promise((r) => { releaseZones = r; });
      const { context, page, state } = await fx.create(browser, 1024, { zone: 'kitchen' });
      await context.route('**/v1/zones', async (r) => { await holdZones; return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }); });
      await fx.go(page, '/albums');
      await page.waitForSelector('#volbtn');
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden])');
      const note = await page.locator('#volpop .qp-note').textContent().catch(() => '');
      check(/Still connecting to the node\./.test(note), `1024: #volpop while connecting says so (${say(note)})`);
      releaseZones();
      const updatedTitle = await until(() => page.evaluate(() => {
        const t = document.querySelector('#volpop .pop-title')?.textContent || '';
        return /Volume · This browser/.test(t) ? t : null;
      }), 3000);
      check(!!updatedTitle && /Volume · This browser/.test(updatedTitle), `1024: #volpop updates once zones resolve (${say(updatedTitle)})`);
      check(!state.errors.length, `1024 connecting #volpop: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // #volpopvol letGo keeps data-dragging until change or 100 ms so a waiting redraw doesn't eat the dragged level
    {
      const { context, page, state, sock } = await openKitchen(browser, 1024);
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol');
      const sent0 = posts(state).length;
      await page.evaluate(() => {
        const v = document.querySelector('#volpopvol');
        v.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 11, pointerType: 'mouse', isPrimary: true }));
        v.value = '42';
        v.dispatchEvent(new Event('input', { bubbles: true }));
      });
      sock.ws.send(JSON.stringify({ type: 'snapshot', seq: 2, boot: 'fixture-boot', library_rev: 0, zones: [kitchen({ name: 'Kitchen 2', volume: { percent: 20, muted: false } })] }));
      await sleep(120);
      await page.evaluate(() => new Promise((res) => {
        const v = document.querySelector('#volpopvol');
        v.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 11, pointerType: 'mouse', isPrimary: true }));
        // A waiting redraw check right after pointerup must still see data-dragging until change fires
        window.__heldAfterUp = !!document.querySelector('#volpopvol')?.dataset.dragging;
        setTimeout(() => {
          const cur = document.querySelector('#volpopvol');
          if (cur) cur.dispatchEvent(new Event('change', { bubbles: true }));
          res();
        }, 30);
      }));
      const sentLevel = await until(async () => posts(state).slice(sent0).some((v) => v.percent === 42), 2000);
      const redrewPop = await until(() => page.evaluate(() => /Kitchen 2/.test(document.querySelector('#volpop .pop-title')?.textContent || '')), 2000);
      const heldAfterUp = await page.evaluate(() => window.__heldAfterUp);
      check(heldAfterUp && sentLevel && redrewPop, `1024: #volpopvol keeps data-dragging between pointerup and change, sends 42, then redraws (${JSON.stringify({ heldAfterUp, sentLevel, redrewPop })})`);
      check(!state.errors.length, `1024 #volpopvol letGo: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // #npvol pointermove calls maybeRedrawNp() immediately when the zone disappears during a drag
    {
      const { context, page, state, sock } = await openKitchen(browser, 390, { mobile: true, touch: true });
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npvol');
      await page.evaluate(() => {
        const v = document.querySelector('#npvol');
        const r = v.getBoundingClientRect();
        const startX = r.left + r.width * 0.8; const y = r.top + r.height / 2;
        v.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 12, pointerType: 'touch', isPrimary: true, clientX: startX, clientY: y }));
        v.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, pointerType: 'touch', isPrimary: true, clientX: startX + 20, clientY: y }));
      });
      sock.ws.send(JSON.stringify({ type: 'zone', seq: 2, state: kitchen({ now_playing: np(item(2, 'Next Song')) }) }));
      await sleep(80);
      sock.ws.send(JSON.stringify({ type: 'zone_removed', seq: 3, zone: 'kitchen' }));
      await sleep(80);
      const beforeMove = await page.evaluate(() => ({ title: document.querySelector('#nowplaying h1')?.textContent || '', dragging: !!document.querySelector('#npvol')?.dataset.dragging }));
      await page.evaluate(() => {
        const v = document.querySelector('#npvol');
        const r = v.getBoundingClientRect();
        v.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, pointerType: 'touch', isPrimary: true, clientX: r.left + r.width * 0.8 + 30, clientY: r.top + r.height / 2 }));
      });
      const redrewMidDrag = await page.evaluate(() => {
        const t = document.querySelector('#nowplaying h1')?.textContent || '';
        return { title: t, dragging: !!document.querySelector('#npvol')?.dataset.dragging, redrew: !/Journey/.test(t) };
      });
      await page.evaluate(() => {
        const v = document.querySelector('#npvol');
        if (v) v.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 12, pointerType: 'touch', isPrimary: true }));
      });
      check(/Journey/.test(beforeMove.title) && beforeMove.dragging && redrewMidDrag.redrew && !redrewMidDrag.dragging, `390 phone: #npvol pointermove redraws Now playing when zone disappears mid-drag without active touch (before=${say(beforeMove)}, after=${say(redrewMidDrag)})`);
      check(!state.errors.length, `390 phone #npvol zone disappeared: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
    // #volpopvol pointermove calls maybeRedrawVolPop() immediately when the zone disappears during a far touch drag
    {
      const { context, page, state, sock } = await openKitchen(browser, 1024, { touch: true });
      await page.click('#volbtn');
      await page.waitForSelector('#volpop:not([hidden]) #volpopvol');
      await page.evaluate(() => {
        const v = document.querySelector('#volpopvol');
        const r = v.getBoundingClientRect();
        const startX = r.left + r.width * 0.8; const y = r.top + r.height / 2;
        v.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 13, pointerType: 'touch', isPrimary: true, clientX: startX, clientY: y }));
        v.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 13, pointerType: 'touch', isPrimary: true, clientX: startX + 20, clientY: y }));
      });
      sock.ws.send(JSON.stringify({ type: 'zone_removed', seq: 2, zone: 'kitchen' }));
      await sleep(80);
      const beforeMove = await page.evaluate(() => ({ title: document.querySelector('#volpop .pop-title')?.textContent || '', dragging: !!document.querySelector('#volpopvol')?.dataset.dragging }));
      await page.evaluate(() => {
        const v = document.querySelector('#volpopvol');
        const r = v.getBoundingClientRect();
        v.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 13, pointerType: 'touch', isPrimary: true, clientX: r.left + r.width * 0.8 + 30, clientY: r.top + r.height / 2 }));
      });
      const afterMove = await page.evaluate(() => ({ title: document.querySelector('#volpop .pop-title')?.textContent || '', dragging: !!document.querySelector('#volpopvol')?.dataset.dragging }));
      await page.evaluate(() => {
        const v = document.querySelector('#volpopvol');
        if (v) v.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 13, pointerType: 'touch', isPrimary: true }));
      });
      check(/Kitchen/.test(beforeMove.title) && beforeMove.dragging && /This browser/.test(afterMove.title) && !afterMove.dragging, `1024: #volpopvol pointermove redraws #volpop immediately when zone disappears mid-drag (before=${say(beforeMove)}, after=${say(afterMove)})`);
      check(!state.errors.length, `1024 #volpopvol zone disappeared: no page errors ${state.errors.join(' | ')}`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
