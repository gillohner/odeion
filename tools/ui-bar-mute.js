// From 1280 px the player bar has room for its volume slider, and the speaker before it was a
// picture: muting took the slider down to the bottom (and back up to where it was), or Now playing,
// whose speaker is Mute, or the Zones page. Now the bar's speaker is Mute too, as in Now playing, the
// bar's volume popover and a Zones card: one press mutes the zone it plays on (a node zone by POST,
// this browser's own player by its audio), the button is pressed and says Unmute, the slider dims;
// pressed again it unmutes. It follows the zone: muted elsewhere (the node's zone event) it shows it,
// a refused mute puts it back, another zone picked makes it that zone's Mute. The bar keeps its
// height and the slider keeps its length. Under 1280 px the bar's volume button (and its popover's
// Mute) stays as it was; a phone has neither.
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
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], ...opts, fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue }, '/zones/kitchen/volume': { body: {} } } });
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
        // The keyboard: Tab reaches it, Enter mutes and the focus stays
        await page.focus(sel); await page.keyboard.press('Enter');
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
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
