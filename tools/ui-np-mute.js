// Now playing under 900 px (a tablet or a narrow computer window) has its own volume slider, and the
// player bar, with its volume button and that popover's Mute, goes while Now playing shows a song. The
// speaker before the slider was a picture, so muting took three presses (close Now playing, the bar's
// volume button, Mute) and Now playing was closed after. Now that speaker is Mute, as in the bar's
// volume popover and on a Zones card: one press mutes the zone it plays on (a node zone by POST, this
// browser's own player by its audio), the level says Muted, the button is pressed and says Unmute;
// pressed again it unmutes. The row keeps its height (Mute's 36 px reach past it). Enter works and keeps the focus, also over a redraw (the next song). A
// refused mute puts it back; one muted elsewhere (the node's zone event) follows. A phone keeps the
// plain speaker (its Zones cards have no Mute either); from 900 px Now playing has no volume of its own.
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

    // 3. A phone keeps the plain speaker; from 900 px Now playing has no volume of its own (the bar's stays)
    for (const w of [412, 360]) {
      const { context, page, state } = await openKitchen(browser, w, { mobile: true });
      const s = await speaker(page);
      check(!!s && s.shown && !s.button && s.tag === 'svg', `${w} phone: the speaker stays a picture, no Mute ${say(s)}`);
      check(!s || s.overflow <= 0, `${w} phone: no sideways overflow (${s && s.overflow})`);
      check(!state.errors.length, `${w} phone: no page errors ${state.errors.join(' | ')}`);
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
