// A Zones card's volume is the bar's volume popover's: Mute, the slider, the level. Before, the card
// had only the slider and the level (no speaker, so it read like a seek bar), and a 1280 px window had
// no Mute anywhere (its bar shows a slider, not the popover). Mute sits just before the slider, names
// its zone, says whether it is pressed, and mutes that zone (a node zone by POST, this browser's own
// player by its audio) without choosing it; pressed again it unmutes. A refused mute puts the button
// back, and one muted or unmuted elsewhere (the node's zone event) follows. Enter on it works; Zones
// drawn again gives a focused Mute its focus back. A zone without a volume has none. Mute, slider and
// level stay on one line together; cards that had one line keep it (1024, ~1000, ~1150 px), except this
// browser's card at ~1000 and ~1150 px, whose volume goes under the transport there with "selected"
// (tools/ui-zone-card-volume-room.js) rather than keep a 66-70 px slider beside it. On a
// touch tablet Next and Mute share the 6 px between them, and where the volume goes under the
// transport a press just under Previous is Previous's, not Mute's (the split checked by the half
// pixel: 4 / 4.5 px on this browser's card, 5.5 / 6.5 px on a node's). Three quick presses while the zone
// answers: busy at once, one request. With another zone in use, only the card's own zone changes.
// Phones (a browser and the Android app) have Mute too, one tap, on the cards' one line. With larger
// text (115-200 %) the text grows, a level going unknown moves nothing, and on a 360 px phone the volume
// goes under the transport, Mute keeping its 44 px touch under Previous's.
//   node tools/ui-zone-card-mute.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'zone-card-mute-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };

const zone = (id, name, kind, volume) => ({ id, name, output: `${kind}:${id}`, transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume });
const zones = [
  zone('linn', 'Linn Klimax DS3', 'upnp', { percent: 20, muted: false }),
  zone('kitchen', 'Kitchen', 'upnp', { percent: 35, muted: true }),
  zone('frame', 'The Frame', 'upnp', { percent: 10, muted: false }),
  zone('heimkino', 'Heimkino', 'airplay', null),
];
const outputs = zones.map((z) => ({ id: z.output, name: z.name, kind: z.output.split(':')[0], caps: z.volume ? { hw_volume: 'percent' } : {} }));

const setup = async (browser, width, touch, inUse, android) => {
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, touch, zone: inUse, fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/linn/volume': { body: {} }, '/zones/kitchen/volume': { body: {} }, '/zones/frame/volume': { body: { error: 'The TV did not answer' }, status: 502 } } });
  const sock = {};
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  await fx.go(page, '/zones');
  await page.waitForSelector('[data-zcard="frame"] [data-zvol]');
  await page.waitForTimeout(400);
  return { context, page, state, sock };
};
const card = (id) => `[data-zcard="${id}"]`;
const mute = (id) => `${card(id)} [data-volmute]`;
const press = async (page, sel, touch) => { if (touch) await page.tap(sel); else await page.click(sel); await page.waitForTimeout(300); };
const posts = (state, id) => state.hits.filter((h) => h.m === 'POST' && h.v === `/zones/${id}/volume`).map((h) => JSON.parse(h.body || '{}').volume);
const lineOf = (page, id) => page.$eval(card(id), (c) => { const kids = [...c.querySelector('.zc-controls').children].filter((e) => e.getClientRects().length); const tops = new Set(kids.map((e) => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2))); return { lines: tops.size, spread: Math.max(...tops) - Math.min(...tops) }; });

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768]) {
      const { context, page, state, sock } = await setup(browser, width, false);
      if (!await page.$(mute('linn'))) { check(false, `${width}: a card with a volume shows Mute`); await context.close(); continue; }
      const info = await page.$eval(mute('linn'), (b) => ({ label: b.getAttribute('aria-label'), pressed: b.getAttribute('aria-pressed'), title: b.title, next: b.nextElementSibling && b.nextElementSibling.dataset.zvol, icon: !!b.querySelector('svg use[href="#i-volume"]'), shown: !!b.getClientRects().length }));
      check(info.shown && info.icon, `${width}: a card with a volume shows Mute, the speaker icon`);
      check(info.label === 'Mute Linn Klimax DS3', `${width}: Mute names its zone (${info.label})`);
      check(info.next === 'linn', `${width}: Mute sits just before the card's slider, as in the volume popover`);
      check(info.pressed === 'false' && info.title === 'Mute', `${width}: a zone that isn't muted: not pressed, "Mute" (${info.pressed}, ${info.title})`);
      check(await page.$eval(mute('kitchen'), (b) => b.getAttribute('aria-pressed') === 'true' && b.title === 'Unmute'), `${width}: a muted zone's Mute is pressed and says Unmute`);
      check(await page.$(mute('heimkino')) === null, `${width}: a zone without a volume has no Mute`);
      check(await page.$(mute('browser')) !== null, `${width}: this browser's own card has Mute`);
      await page.screenshot({ path: path.join(SHOTS, `zones-${width}.png`) });

      // Mute a zone that isn't the one in use: that zone, nothing chosen
      await press(page, mute('linn'));
      check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true}]', `${width}: Mute sends that zone's mute (${JSON.stringify(posts(state, 'linn'))})`);
      check(await page.$eval(mute('linn'), (b) => b.getAttribute('aria-pressed') === 'true' && b.title === 'Unmute'), `${width}: and is pressed`);
      check(/Muted/.test(await page.textContent(`${card('linn')} .vol-level`)), `${width}: the card's level says Muted`);
      check(await page.evaluate(() => localStorage.getItem('pm.zone')) === 'browser', `${width}: the zone in use stays this browser`);
      await page.screenshot({ path: path.join(SHOTS, `zones-muted-${width}.png`) });
      await press(page, mute('linn'));
      check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true},{"mute":false}]', `${width}: pressed again it unmutes (${JSON.stringify(posts(state, 'linn'))})`);
      check(await page.$eval(mute('linn'), (b) => b.getAttribute('aria-pressed') === 'false'), `${width}: and is no longer pressed`);
      // A refused mute puts the button back
      await press(page, mute('frame'));
      check(posts(state, 'frame').length === 1 && await page.$eval(mute('frame'), (b) => b.getAttribute('aria-pressed') === 'false'), `${width}: a mute the zone refused leaves it unpressed`);
      // This browser's own player
      await press(page, mute('browser'));
      check(await page.evaluate(() => document.querySelector('audio') ? document.querySelector('audio').muted : null) === true && await page.$eval(mute('browser'), (b) => b.getAttribute('aria-pressed') === 'true'), `${width}: this browser's Mute mutes its player`);
      await press(page, mute('browser'));
      check(await page.evaluate(() => document.querySelector('audio').muted) === false, `${width}: and unmutes it`);
      // The node says a zone was unmuted elsewhere (its own remote, another window): the card follows
      sock.ws.send(JSON.stringify({ type: 'zone', state: { ...zones[1], volume: { percent: 35, muted: false } } }));
      check(await page.waitForFunction(() => { const b = document.querySelector('[data-zcard="kitchen"] [data-volmute]'); return b && b.getAttribute('aria-pressed') === 'false' && b.title === 'Mute'; }, null, { timeout: 3000 }).then(() => true, () => false), `${width}: a zone unmuted elsewhere: its Mute follows (not pressed, "Mute")`);
      // The keyboard: Mute takes Enter, and keeps the focus
      await page.focus(mute('kitchen')); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
      check(JSON.stringify(posts(state, 'kitchen')) === '[{"mute":true}]' && await page.evaluate(() => document.activeElement && document.activeElement.matches('[data-zcard="kitchen"] [data-volmute]')), `${width}: Enter on a focused Mute mutes, focus stays on it (${JSON.stringify(posts(state, 'kitchen'))})`);
      // The page drawn again (this browser's player paused) while Mute has the focus: it has it again
      await page.focus(mute('browser'));
      await page.evaluate(() => document.querySelector('audio').dispatchEvent(new Event('pause')));
      await page.waitForTimeout(600);
      check(await page.evaluate(() => document.activeElement && document.activeElement.matches('[data-zcard="browser"] [data-volmute]')), `${width}: after Zones is drawn again, the focused Mute keeps the focus (${await page.evaluate(() => document.activeElement && (document.activeElement.getAttribute('aria-label') || document.activeElement.tagName))})`);
      if (width === 1024) for (const id of ['browser', 'linn']) { const l = await lineOf(page, id); check(l.lines === 1 || l.spread <= 4, `1024: ${id}'s controls stay on one line (${JSON.stringify(l)})`); }
      check(!state.errors.length, `${width}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // A touch tablet (landscape; narrower, the volume goes under the transport): a tap in the 6 px between Next and Mute goes to the nearer one
    {
      const { context, page } = await setup(browser, 1024, true);
      const hit = await page.$eval(card('linn'), (c) => {
        const n = c.querySelector('[data-zt="next"]'); const m = c.querySelector('[data-volmute]'); if (!m) return { mute: null };
        n.scrollIntoView({ block: 'center', behavior: 'instant' });
        const a = n.getBoundingClientRect(); const b = m.getBoundingClientRect(); const y = a.top + a.height / 2;
        const at = (x) => { const h = document.elementFromPoint(x, y); return h && (n.contains(h) ? 'next' : m.contains(h) ? 'mute' : 'other'); };
        return { gap: Math.round(b.left - a.right), nearNext: at(a.right + 1), nearMute: at(b.left - 1) };
      });
      check(hit.gap === 6 && hit.nearNext === 'next' && hit.nearMute === 'mute', `1024 touch: Next and Mute share the gap between them (${JSON.stringify(hit)})`);
      await context.close();
    }

    // A touch tablet where a card's volume goes under the transport (cards ~304-320 px wide: windows
    // 744-776, 1064-1096, 1224-1272 px): Mute sits 8-10 px under Previous, and the gap is shared, as
    // the one between Next and Mute is (Mute, drawn later, took it all: a tap 4 px under Previous muted)
    for (const width of [760, 1080, 1248]) {
      const { context, page, state } = await setup(browser, width, true);
      const scan = [];
      for (const id of await page.$$eval('#main [data-zcard]', (cs) => cs.map((c) => c.dataset.zcard))) {
        const r = await page.$eval(card(id), (c) => {
          const p = c.querySelector('[data-zt="previous"]'); const m = c.querySelector('[data-volmute]'); if (!p || !m) return null;
          p.scrollIntoView({ block: 'center', behavior: 'instant' });
          const a = p.getBoundingClientRect(); const b = m.getBoundingClientRect(); if (b.top < a.bottom) return null; // one line
          const x = a.left + a.width / 2;
          const at = (y) => { const h = document.elementFromPoint(x, y); return h && (p.contains(h) ? 'previous' : m.contains(h) ? 'mute' : 'other'); };
          const gap = Math.round(b.top - a.bottom); const own = [];
          for (let d = 1; d < gap; d++) own.push(at(a.bottom + d));
          // (and every half pixel down the gap: where Previous's reach ends and Mute's starts)
          const half = []; for (let d = 0.5; d < gap; d += 0.5) half.push([d, at(a.bottom + d)]);
          return { gap, x: Math.round(x), y4: Math.round(a.bottom + 4), under4: at(a.bottom + 4), aboveMute: at(b.top - 1), own, half };
        });
        if (r) scan.push({ id, ...r });
      }
      check(scan.length >= 2, `${width} touch: cards whose volume went under the transport (${scan.map((r) => r.id).join(',') || 'none'})`);
      for (const r of scan) {
        // (what the reaches promise: Previous's first 4 px down are Previous's, the 2 px next to Mute are Mute's)
        const fair = r.own.every((o, i) => { const d = i + 1; return d <= 4 ? o === 'previous' : d >= r.gap - 2 ? o === 'mute' : true; });
        check(r.under4 === 'previous' && r.aboveMute === 'mute' && fair, `${width} touch, ${r.id}: a tap 4 px under Previous is Previous's, 1 px over Mute is Mute's, the ${r.gap} px between them shared (${r.own.join(' ')})`);
        // The split itself, measured by the half pixel: this browser's card (Mute 8 px under Previous)
        // gives 4 px to Previous and 4.5 px on to Mute; a node's card (10 px) gives up to 5.5 px to
        // Previous, 6 px to the card, 6.5 px on to Mute. Previous's reach (6 px down) or Mute's
        // (3 px up) grown or shrunk by half a pixel moves it.
        const [prevTo, muteFrom] = r.id === 'browser' ? [4, 4.5] : [5.5, 6.5];
        const split = r.half.every(([d, o]) => (d <= prevTo ? o === 'previous' : d >= muteFrom ? o === 'mute' : o === 'other'));
        check(split, `${width} touch, ${r.id}: Previous to ${prevTo} px under it, Mute from ${muteFrom} px (${r.half.map(([d, o]) => `${d}:${o}`).join(' ')})`);
      }
      // Pressed for real 4 px under a node zone's Previous: never Mute. A click at that exact point (a
      // stylus, a mouse on a touch screen) is what the reach decides: Previous. A finger's tap also
      // goes through Chromium's touch adjustment, which may give it to the card instead: not Mute
      const linn = scan.find((r) => r.id === 'linn');
      if (linn) {
        for (const how of ['tap', 'click']) {
          await page.evaluate(() => { window.__pressed = []; window.__seen = (e) => { const b = e.target.closest && e.target.closest('button'); window.__pressed.push(b ? b.dataset.zt || (b.dataset.volmute != null ? 'mute' : b.title) : e.target.tagName); }; document.addEventListener('click', window.__seen, true); });
          const at = await page.$eval(card('linn'), (c) => { const p = c.querySelector('[data-zt="previous"]'); p.scrollIntoView({ block: 'center', behavior: 'instant' }); const a = p.getBoundingClientRect(); return { x: a.left + a.width / 2, y: a.bottom + 4.5 }; });
          if (how === 'click') await page.mouse.click(at.x, at.y); else await page.touchscreen.tap(at.x, at.y);
          await page.waitForTimeout(300);
          const pressed = await page.evaluate(() => { document.removeEventListener('click', window.__seen, true); return window.__pressed; });
          check((how === 'click' ? JSON.stringify(pressed) === '["previous"]' : !pressed.includes('mute')) && !posts(state, 'linn').length && await page.$eval(mute('linn'), (b) => b.getAttribute('aria-pressed') === 'false'), `${width} touch: a ${how} 4 px under Linn's Previous ${how === 'click' ? 'presses Previous' : 'doesn\'t press Mute'} (${JSON.stringify(pressed)}, ${JSON.stringify(posts(state, 'linn'))})`);
        }
      } else check(false, `${width} touch: Linn's volume went under the transport`);
      if (width === 1080) await page.screenshot({ path: path.join(SHOTS, 'zones-1080-touch.png') });
      check(!state.errors.length, `${width} touch: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // Mute pressed three times quickly while the zone hasn't answered: busy at once (aria-busy, the
    // spinner), one request, and itself again once the answer is in
    {
      const { context, page, state } = await setup(browser, 1280, false);
      state.delay = (v, m) => (v === '/zones/linn/volume' && m === 'POST' ? 1500 : 0);
      for (let i = 0; i < 3; i++) await page.click(mute('linn'), { force: true });
      const now = await page.$eval(mute('linn'), (b) => ({ busy: b.getAttribute('aria-busy'), off: b.getAttribute('aria-disabled'), pressed: b.getAttribute('aria-pressed') }));
      check(now.busy === 'true' && now.off === 'true' && now.pressed === 'true', `1280: Mute pressed three times while the zone answers: busy at once, pressed (${JSON.stringify(now)})`);
      await page.waitForTimeout(400);
      check(await page.$eval(mute('linn'), (b) => b.classList.contains('is-spinning')), '1280: …and shows the spinner');
      await page.waitForTimeout(1600);
      check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true}]', `1280: …one request (${JSON.stringify(posts(state, 'linn'))})`);
      const after = await page.$eval(mute('linn'), (b) => ({ busy: b.getAttribute('aria-busy'), off: b.getAttribute('aria-disabled'), spin: b.classList.contains('is-spinning') || b.classList.contains('is-busy'), pressed: b.getAttribute('aria-pressed') }));
      check(after.busy == null && after.off == null && !after.spin && after.pressed === 'true', `1280: …and after the answer it is itself again, pressed (${JSON.stringify(after)})`);
      check(!state.errors.length, `1280: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // Another zone in use (Kitchen): muting Linn from its card touches only Linn, Kitchen stays the zone
    {
      const { context, page, state } = await setup(browser, 1280, false, 'kitchen');
      const was = await page.$eval(mute('kitchen'), (b) => b.getAttribute('aria-pressed'));
      await press(page, mute('linn'));
      check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true}]', `1280, Kitchen in use: Mute on Linn's card mutes Linn (${JSON.stringify(posts(state, 'linn'))})`);
      check(!state.hits.some((h) => h.v === '/zones/kitchen/volume'), `1280, Kitchen in use: Kitchen gets no volume request (${state.hits.filter((h) => h.v.startsWith('/zones/kitchen')).map((h) => `${h.m} ${h.v}`).join(', ') || 'none'})`);
      check(await page.$eval(mute('kitchen'), (b) => b.getAttribute('aria-pressed')) === was, '1280, Kitchen in use: Kitchen\'s Mute is unchanged');
      check(await page.evaluate(() => localStorage.getItem('pm.zone')) === 'kitchen', '1280, Kitchen in use: Kitchen stays the zone in use');
      check(/Kitchen/.test(await page.evaluate(() => (document.querySelector('#zonename') || document.querySelector('.player')).textContent)), '1280, Kitchen in use: the player bar still names Kitchen');
      check(!state.errors.length, `1280, Kitchen in use: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // Window widths between tablet and wide: the level stays with its slider (Mute, slider, level go
    // to a second line as one, not the level alone), and where the cards had one line they keep it
    // (no Mute: 984-1000 and 1144-1160 px lost it with the selected pill)
    {
      const { context, page } = await setup(browser, 1280, false);
      for (let w = 760; w <= 1280; w += 24) {
        await page.setViewportSize({ width: w, height: 900 }); await page.waitForTimeout(120);
        const bad = await page.$$eval('#main .zone-card', (cs) => cs.flatMap((c) => { const r = c.querySelector('[data-zvol]'); const l = c.querySelector('.vol-level'); if (!r || !l) return []; const mid = (e) => { const b = e.getBoundingClientRect(); return (b.top + b.bottom) / 2; }; return Math.abs(mid(r) - mid(l)) > 4 ? [c.dataset.zcard] : []; }));
        check(!bad.length, `${w}: each card's level is on its slider's line (${bad.join(',') || 'all'})`);
      }
      for (const w of [992, 1000, 1152, 1160]) {
        await page.setViewportSize({ width: w, height: 900 }); await page.waitForTimeout(150);
        { const l = await lineOf(page, 'linn'); check(l.lines === 1 || l.spread <= 4, `${w}: linn's controls stay on one line (${JSON.stringify(l)})`); }
        // (this browser's card, whose "selected" and dB level are wider: one line, or its volume and
        // "selected" together under the transport, not a slider under 80 px beside it)
        const l = await lineOf(page, 'browser'); const sw = await page.$eval(`${card('browser')} [data-zvol]`, (r) => r.getBoundingClientRect().width);
        check(l.lines === 1 || l.spread <= 4 ? sw >= 80 : l.lines === 2 && sw >= 80, `${w}: browser's controls stay on one line, or its volume goes under the transport with room (${JSON.stringify(l)}, slider ${Math.round(sw)} px)`);
      }
      await context.close();
    }

    // Phones (a browser and the Android app): Mute on each card with a volume too, as on a phone's Now
    // playing, so a zone is muted from Zones without choosing it (before: Play to, open Now playing,
    // Mute, and Play to back: 4 taps, 1 now). The controls keep their one line: the slider gives up
    // the room, as on a wider card (360 px: 57 px). Mute and Next each take a touch of 44 px or more
    // and share the 9 px between them
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${width}${android ? ' android' : ''}`;
      const { context, page, state, sock } = await setup(browser, width, true, undefined, android);
      const shown = await page.$$eval('#main [data-volmute]', (bs) => bs.filter((b) => b.getClientRects().length).map((b) => b.closest('[data-zcard]').dataset.zcard).sort());
      check(JSON.stringify(shown) === JSON.stringify(['browser', 'frame', 'kitchen', 'linn']), `${at}: each phone card with a volume shows Mute, none without (${shown.join(', ')})`);
      if (shown.includes('linn')) {
        const info = await page.$eval(mute('linn'), (b) => ({ label: b.getAttribute('aria-label'), next: b.nextElementSibling && b.nextElementSibling.dataset.zvol, w: Math.round(b.getBoundingClientRect().width), h: Math.round(b.getBoundingClientRect().height) }));
        check(info.label === 'Mute Linn Klimax DS3' && info.next === 'linn' && info.w === 36 && info.h === 36, `${at}: Mute names its zone, sits before the slider, drawn 36 px (${JSON.stringify(info)})`);
        for (const id of ['browser', 'linn', 'kitchen', 'frame']) { const l = await lineOf(page, id); check(l.lines === 1 || l.spread <= 8, `${at}: ${id}'s controls stay on one line (${JSON.stringify(l)})`); }
        // (57 px: the room the 360 px line leaves the slider; 56 would be only its CSS minimum)
        const sw = await page.$$eval('#main [data-zvol]', (rs) => rs.map((r) => Math.round(r.getBoundingClientRect().width)));
        // A level's words ("20 %", "Muted") are drawn level with its slider, not at the top of the level's box
        const off = await page.$$eval('#main [data-zcard]', (cs) => cs.filter((c) => c.querySelector('[data-volmute]')).map((c) => { const v = c.querySelector('[data-zvol]').getBoundingClientRect(); const rg = document.createRange(); rg.selectNodeContents(c.querySelector('.vol-level')); const ls = [...rg.getClientRects()]; return Math.round(Math.abs((Math.min(...ls.map((q) => q.top)) + Math.max(...ls.map((q) => q.bottom))) / 2 - (v.top + v.height / 2)) * 10) / 10; }));
        check(off.length === 4 && off.every((d) => d <= 2), `${at}: each level's words are level with its slider (${off.join('/')} px off)`);
        check(sw.length === 4 && sw.every((w) => w >= (width === 360 ? 57 : 100)), `${at}: the sliders keep room to drag (${sw.join('/')} px)`);
        const reach = await page.$eval(card('linn'), (c) => {
          const n = c.querySelector('[data-zt="next"]'); const m = c.querySelector('[data-volmute]');
          m.scrollIntoView({ block: 'center', behavior: 'instant' });
          const a = n.getBoundingClientRect(); const b = m.getBoundingClientRect(); const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
          const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && m.contains(h); };
          const run = (dx, dy) => { let k = 0; while (k < 40 && on(cx + dx * (k + 1), cy + dy * (k + 1))) k++; return k; };
          const who = (x) => { const h = document.elementFromPoint(x, cy); return h && (n.contains(h) ? 'next' : m.contains(h) ? 'mute' : 'other'); };
          const onN = (x) => { const h = document.elementFromPoint(x, cy); return !!h && n.contains(h); }; const nx = a.left + a.width / 2; let nl = 0, nr = 0; while (nl < 40 && onN(nx - nl - 1)) nl++; while (nr < 40 && onN(nx + nr + 1)) nr++;
          return { nextAcross: nl + nr + 1, across: run(-1, 0) + run(1, 0) + 1, down: run(0, -1) + run(0, 1) + 1, gap: Math.round(b.left - a.right), nearNext: who(a.right + 1), nearMute: who(b.left - 1) };
        });
        check(reach.across >= 44 && reach.down >= 44, `${at}: Mute takes a touch at least 44 px wide and tall (${reach.across}x${reach.down})`);
        check(reach.gap === 9 && reach.nearNext === 'next' && reach.nearMute === 'mute' && reach.nextAcross >= 45, `${at}: Next and Mute share the 9 px between them, Next keeps 45 px (${JSON.stringify(reach)})`);
        await page.screenshot({ path: path.join(SHOTS, `zones-${width}${android ? '-android' : ''}.png`) });
        // One tap mutes that zone; the zone in use stays this browser
        await press(page, mute('linn'), true);
        check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true}]', `${at}: a tap on Mute sends that zone's mute (${JSON.stringify(posts(state, 'linn'))})`);
        check(await page.$eval(mute('linn'), (b) => b.getAttribute('aria-pressed') === 'true' && b.title === 'Unmute') && /Muted/.test(await page.textContent(`${card('linn')} .vol-level`)), `${at}: and is pressed, the card's level says Muted`);
        check(await page.evaluate(() => localStorage.getItem('pm.zone')) === 'browser', `${at}: the zone in use stays this browser`);
        const l = await lineOf(page, 'linn'); check(l.lines === 1 || l.spread <= 8, `${at}: "Muted" keeps the card's one line (${JSON.stringify(l)})`);
        await page.screenshot({ path: path.join(SHOTS, `zones-muted-${width}${android ? '-android' : ''}.png`) });
        await press(page, mute('linn'), true);
        check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true},{"mute":false}]', `${at}: tapped again it unmutes (${JSON.stringify(posts(state, 'linn'))})`);
        // A level not read yet ("Level unknown", two short lines) keeps the level's width: Mute stays
        // 36 px and the card's line doesn't change
        sock.ws.send(JSON.stringify({ type: 'zone', state: { ...zones[2], volume: { percent: null, muted: false } } }));
        await page.waitForFunction(() => /unknown/.test(document.querySelector('[data-zcard="frame"] .vol-level')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
        const unk = await page.$$eval('#main [data-zcard="frame"], #main [data-zcard="linn"]', (cs) => cs.map((c) => { const b = (s) => c.querySelector(s).getBoundingClientRect(); return { id: c.dataset.zcard, text: c.querySelector('.vol-level').textContent, level: Math.round(b('.vol-level').width), mute: Math.round(b('[data-volmute]').width), muteX: Math.round(b('[data-volmute]').left) }; }));
        const [f, l2] = [unk.find((c) => c.id === 'frame'), unk.find((c) => c.id === 'linn')];
        check(/unknown/.test(f.text) && f.mute === 36 && f.level === l2.level && f.muteX === l2.muteX, `${at}: "Level unknown" keeps Mute 36 px and the level's width, nothing moves (${JSON.stringify(unk)})`);
      }
      check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways scroll`);
      check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // A larger font size (Android's reaches the page as text zoom: words and ch grow, px boxes don't):
    // a tap on Mute ("20 %" -> "Muted") never moves the card's volume between beside and under the
    // transport, so a second tap still lands on Mute; a level not read yet ("Level unknown") moves
    // nothing either. From Android's Large (115 %) a 360 px card has no room for the volume beside the
    // transport: Mute, the slider and the level go under it together (the slider takes the line),
    // and Mute there keeps its 44 px touch without taking Previous's, just above it. 412 px keeps them beside
    const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
    try {
      for (const width of [360, 412]) for (const pct of [115, 130, 200]) {
        const at = `${width} ${pct} %`;
        const { context, page, state, sock } = await setup(zoomed, width, true, undefined, true);
        const font = () => page.$eval(`${card('linn')} .vol-level`, (e) => parseFloat(getComputedStyle(e).fontSize));
        const base = await font();
        await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${pct}%; text-size-adjust: ${pct}%; }` });
        await page.waitForTimeout(300);
        const grown = await font();
        check(Math.abs(grown / base - pct / 100) < 0.05, `${at}: the larger text took (level font ${base} -> ${grown} px)`);
        const layout = () => page.$$eval('#main [data-zcard]', (cs) => cs.filter((c) => c.querySelector('[data-volmute]')).map((c) => {
          const r = (s) => c.querySelector(s).getBoundingClientRect(); const p = r('[data-zt="previous"]'); const m = r('[data-volmute]'); const v = r('[data-zvol]'); const l = r('.vol-level');
          const mid = (b) => b.top + b.height / 2;
          // (where the level's words are drawn, not its box: their lines' middle is the slider's)
          const rg = document.createRange(); rg.selectNodeContents(c.querySelector('.vol-level')); const lines = [...rg.getClientRects()];
          const words = lines.length ? (Math.min(...lines.map((q) => q.top)) + Math.max(...lines.map((q) => q.bottom))) / 2 : NaN;
          return { id: c.dataset.zcard, under: m.top >= p.bottom, oneLine: Math.max(mid(m), mid(v), mid(l)) - Math.min(mid(m), mid(v), mid(l)) <= 8, wordsOff: Math.round(Math.abs(words - mid(v)) * 10) / 10, slider: Math.round(v.width), level: Math.round(l.width), font: Math.round(parseFloat(getComputedStyle(c.querySelector('.vol-level')).fontSize) * 10) / 10, mute: Math.round(m.width), muteX: Math.round(m.left), muteY: Math.round(m.top - c.getBoundingClientRect().top), cardH: Math.round(c.getBoundingClientRect().height) };
        }));
        const lay = await layout();
        check(lay.length === 4 && lay.every((c) => c.under === lay[0].under && c.oneLine && c.mute === 36), `${at}: every card's Mute, slider and level stay together on one line, each card laid out alike (${JSON.stringify(lay.map((c) => [c.id, c.under, c.oneLine, c.mute]))})`);
        check(lay.every((c) => c.wordsOff <= 2), `${at}: each level's words are level with its slider (${lay.map((c) => c.wordsOff).join('/')} px off)`);
        if (pct === 115) check(lay[0].under === (width === 360), `${at}: the volume is ${width === 360 ? 'under' : 'beside'} the transport (${lay.map((c) => c.under).join('/')}; level ${lay[0].level} px at ${lay[0].font} px text)`);
        if (lay[0].under) {
          check(lay.every((c) => c.slider >= 100), `${at}: under the transport the slider takes the rest of the line (${lay.map((c) => c.slider).join('/')} px)`);
          const reach = await page.$eval(card('linn'), (c) => {
            const p = c.querySelector('[data-zt="previous"]'); const m = c.querySelector('[data-volmute]');
            m.scrollIntoView({ block: 'center', behavior: 'instant' });
            const span = (el) => { const b = el.getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2; const on = (yy) => { const h = document.elementFromPoint(x, yy); return !!h && el.contains(h); }; let u = 0, d = 0; while (u < 40 && on(y - u - 1)) u++; while (d < 40 && on(y + d + 1)) d++; return { tall: u + d + 1, top: Math.round(y - u), bottom: Math.round(y + d) }; };
            const pb = p.getBoundingClientRect(); const mb = m.getBoundingClientRect();
            return { prev: span(p), mute: span(m), gap: Math.round(mb.top - pb.bottom), sameColumn: mb.left < pb.right && mb.right > pb.left };
          });
          check(reach.sameColumn && reach.mute.tall >= 44 && reach.prev.tall >= 44 && reach.mute.top > reach.prev.bottom, `${at}: Mute, under Previous, takes a 44 px tall touch and leaves Previous its own 44 px (${JSON.stringify(reach)})`);
        }
        const where = () => page.$eval(mute('linn'), (b) => { b.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = b.getBoundingClientRect(); const c = b.closest('[data-zcard]').getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top - c.top), w: Math.round(r.width) }; });
        const a = await where();
        await press(page, mute('linn'), true);
        const b = await where();
        check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true}]' && /Muted/.test(await page.textContent(`${card('linn')} .vol-level`)), `${at}: a tap on Mute mutes (${JSON.stringify(posts(state, 'linn'))})`);
        check(a.x === b.x && a.y === b.y && b.w === 36, `${at}: muting doesn't move Mute (${JSON.stringify(a)} -> ${JSON.stringify(b)})`);
        await press(page, mute('linn'), true);
        check(JSON.stringify(posts(state, 'linn')) === '[{"mute":true},{"mute":false}]', `${at}: a second tap in the same place unmutes`);
        // A level not read yet ("Level unknown", two short lines) keeps the level's width at this text size too
        const before = (await layout()).find((c) => c.id === 'frame');
        sock.ws.send(JSON.stringify({ type: 'zone', state: { ...zones[2], volume: { percent: null, muted: false } } }));
        const unknown = await page.waitForFunction(() => /unknown/.test(document.querySelector('[data-zcard="frame"] .vol-level')?.textContent || ''), null, { timeout: 3000 }).then(() => true, () => false);
        await page.waitForTimeout(100);
        const after = (await layout()).find((c) => c.id === 'frame');
        const keys = ['under', 'oneLine', 'slider', 'level', 'mute', 'muteX', 'muteY', 'cardH'];
        check(unknown && keys.every((k) => before[k] === after[k]) && after.wordsOff <= 2, `${at}: "Level unknown" moves nothing on its card, its two lines level with the slider (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
        check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways scroll`);
        if (pct !== 130) await page.screenshot({ path: path.join(SHOTS, `zones-unknown-${width}-zoom${pct}.png`) });
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
        if (pct === 115 && width === 360) {
          // Now playing has no -/+ step buttons, and repeated identical zone events do not rewrite #npvol / #npmute
          const linnPlaying = { ...zones[0], transport: 'playing', now_playing: { item: { id: 't1', title: 'Track 1', artist: 'Sefa', uri: 'track:1' }, position_ms: 0, duration_ms: 200000 } };
          await page.click('[data-zcard="linn"] [data-zsel]');
          await page.waitForFunction(() => !document.querySelector('[data-zcard="linn"] [data-zsel]'));
          sock.ws.send(JSON.stringify({ type: 'zone', state: linnPlaying }));
          await page.waitForFunction(() => /Track 1/.test(document.querySelector('#np')?.textContent || ''));
          await page.click('#np');
          await page.waitForSelector('#nowplaying #npvol');
          const noSteps = await page.evaluate(() => document.querySelectorAll('#nowplaying .vol-step, #nowplaying [data-volstep]').length === 0);
          check(noSteps, `${at}: Now playing has no -/+ step buttons`);
          await page.evaluate(() => {
            window.__npVolWrites = 0;
            const valDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            const sl = document.querySelector('#nowplaying #npvol');
            Object.defineProperty(sl, 'value', {
              configurable: true,
              get() { return valDesc.get.call(this); },
              set(v) { window.__npVolWrites++; valDesc.set.call(this, v); },
            });
            const m = document.querySelector('#nowplaying #npmute');
            const origSetAttr = m.setAttribute.bind(m);
            m.setAttribute = (k, v) => { window.__npVolWrites++; return origSetAttr(k, v); };
          });
          for (let i = 0; i < 3; i++) sock.ws.send(JSON.stringify({ type: 'zone', state: linnPlaying }));
          // (the next one, with another level, is on screen: the three before it are done)
          sock.ws.send(JSON.stringify({ type: 'zone', state: { ...linnPlaying, volume: { ...linnPlaying.volume, percent: 33 } } }));
          const done = await page.waitForFunction(() => /33/.test(document.querySelector('[data-zcard="linn"] .vol-level')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false);
          const npVolWrites = await page.evaluate(() => window.__npVolWrites);
          check(done && npVolWrites === 1, `${at}: unchanged zone events cause 0 redundant writes on Now playing volume (${npVolWrites})`);
          await page.keyboard.press('Escape');
        }
        await context.close();
      }
    } finally { await zoomed.close(); }

    // Keyboard focus & scroll continuity across /zones redraws (transport, Play to, WS zone update, Ungroup)
    for (const width of [1280, 1024, 768]) {
      const z1 = { ...zone('linn', 'Linn Klimax DS3', 'upnp', { percent: 20, muted: false }), queue: [{ id: 1, title: 'S', uri: 'track:1' }], queue_index: 0 };
      const z2 = { ...zone('kitchen', 'Kitchen', 'upnp', { percent: 35, muted: false }), queue: [{ id: 2, title: 'S2', uri: 'track:2' }], queue_index: 0 };
      const z3 = zone('group:g1', 'All rooms', 'group:g1', { percent: 30, muted: false });
      z3.now_playing = { item: { title: 'Group Song', artist: 'Sefa' }, members: ['upnp:linn', 'upnp:kitchen'] };
      let liveZones = [z1, z2, z3]; let posts = 0;
      const liveOutputs = [
        { id: 'upnp:linn', name: 'Linn Klimax DS3', kind: 'upnp', caps: { hw_volume: 'percent' } },
        { id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } },
      ];
      const sock = {};
      const { context, page, state } = await fx.create(browser, width, {
        zone: 'browser',
        fixtures: {
          '/zones': () => ({ body: liveZones }),
          '/outputs': { body: liveOutputs },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        sock.ws = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: liveZones }));
      });
      await context.route(/\/v1\/zones\/[^/]+\/transport$/, (r) => {
        const id = decodeURIComponent(new URL(r.request().url()).pathname.split('/')[3]);
        const b = JSON.parse(r.request().postData() || '{}'); posts++;
        const cur = liveZones.find((z) => z.id === id);
        if (cur && (b.action === 'play' || b.action === 'pause')) cur.transport = b.action === 'play' ? 'playing' : 'paused';
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cur || {}) });
      });
      await context.route(/\/v1\/zones\/group%3Ag1$/, (r) => {
        if (r.request().method() !== 'DELETE') return r.fallback();
        liveZones = liveZones.filter((z) => z.id !== 'group:g1');
        return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });
      try {
        await fx.go(page, '/zones');
        await page.waitForSelector('[data-zcard="group:g1"] [data-zone-del="group:g1"]');
        await page.waitForTimeout(200);

        // 1. Enter on Play/Pause keeps focus on that card's toggle button
        await page.focus('[data-zcard="linn"] [data-zt="toggle"]');
        await page.keyboard.press('Enter');
        const plays = await page.waitForFunction(() => document.querySelector('[data-zcard="linn"] [data-zt="toggle"]')?.title === 'Pause', null, { timeout: 5000 }).then(() => true, () => false);
        check(plays && await page.evaluate(() => document.activeElement?.matches('[data-zcard="linn"] [data-zt="toggle"]')), `${width}: Play/Pause on zone card keeps focus on toggle`);

        // 2. WebSocket zone update that redraws /zones (transport + volume change) while slider is focused replaces DOM and keeps focus on slider
        await page.focus('[data-zcard="kitchen"] [data-zvol="kitchen"]');
        await page.evaluate(() => { window.__oldSlider = document.querySelector('[data-zcard="kitchen"] [data-zvol="kitchen"]'); });
        sock.ws.send(JSON.stringify({ type: 'zone', seq: 2, state: { ...z2, transport: 'playing', volume: { percent: 55, muted: false } } }));
        await page.waitForFunction(() => window.__oldSlider && !window.__oldSlider.isConnected && document.querySelector('[data-zcard="kitchen"] .vol-level')?.textContent?.includes('55'), null, { timeout: 3000 }).catch(() => {});
        check(await page.evaluate(() => window.__oldSlider && !window.__oldSlider.isConnected && document.activeElement?.matches('[data-zcard="kitchen"] [data-zvol="kitchen"]')), `${width}: WS zone redraw replaces slider and keeps focus on it`);

        // 3. Enter on Play to (which turns into "selected" pill) moves focus to that card's Play/Pause
        await page.focus('[data-zcard="linn"] [data-zsel="linn"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('[data-zcard="linn"].on .pill.ok', { timeout: 3000 }).catch(() => {});
        check(await page.evaluate(() => document.activeElement?.matches('[data-zcard="linn"] [data-zt="toggle"]')), `${width}: Play to moves focus to selected card toggle`);

        // 4. Enter on Ungroup removes group card and moves focus to adjacent card or #zgroup (not BODY)
        await page.focus('[data-zcard="group:g1"] [data-zone-del="group:g1"]');
        const sent = posts; await page.keyboard.down('Enter');
        await page.waitForFunction(() => !document.querySelector('[data-zcard="group:g1"]'), null, { timeout: 5000 }).catch(() => {});
        // (Enter still held: its repeats press nothing on the speaker the focus went to)
        for (let i = 0; i < 3; i++) await page.keyboard.down('Enter');
        await page.keyboard.up('Enter'); await page.evaluate(() => new Promise((res) => setTimeout(res, 100)));
        check(posts === sent, `${width}: Enter held on Ungroup starts no other speaker (${posts - sent})`);
        check(await page.evaluate(() => { const a = document.activeElement; return !!a && a !== document.body && a !== document.getElementById('main') && (a.matches('[data-zcard="kitchen"] [data-zt="toggle"]') || a.id === 'zgroup'); }), `${width}: Ungroup moves focus to adjacent card toggle or #zgroup`);

        // 5. Focused Play to button whose zone disappears on WS snapshot falls back to adjacent card instead of BODY
        await page.focus('[data-zcard="kitchen"] [data-zsel="kitchen"]');
        liveZones = [z1];
        sock.ws.send(JSON.stringify({ type: 'snapshot', seq: 3, boot: 'fixture-boot', library_rev: 0, zones: liveZones }));
        await page.waitForFunction(() => !document.querySelector('[data-zcard="kitchen"]'), null, { timeout: 3000 }).catch(() => {});
        check(await page.evaluate(() => { const a = document.activeElement; return !!a && a !== document.body && a !== document.getElementById('main') && a.matches('[data-zcard="linn"] [data-zt="toggle"]'); }), `${width}: removed zone while Play to focused moves focus to remaining card toggle`);
        check(!state.errors.length, `${width} focus: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // applyVol skips redundant DOM/style writes on unchanged zone updates; This browser skips queue redraws on node snapshots
    {
      const browserQueue = [{ id: 1, uri: 'track:1', title: 'Browser Track', artist: 'Sefa', album: 'Journey', duration_ms: 240000 }];
      const zPlay = { ...zones[2], now_playing: null };
      let sock = null;
      const { context, page, state } = await fx.create(browser, 390, {
        mobile: true,
        zone: 'browser',
        fixtures: { '/zones': { body: [zPlay] }, '/outputs': { body: outputs } },
      });
      await context.addInitScript((bq) => {
        localStorage.setItem('pm.browserQueue', JSON.stringify(bq));
        localStorage.setItem('pm.browserIndex', '0');
      }, browserQueue);
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        sock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'b1', library_rev: 0, zones: [zPlay] }));
      });
      try {
        await fx.go(page, '/zones');
        await page.waitForSelector('[data-zcard="frame"] [data-zvol]');
        const writes = await page.evaluate(() => {
          const el = document.querySelector('[data-zcard="frame"] [data-zvol]');
          window.__volWrites = [];
          const note = (k) => window.__volWrites.push(`${k}@${el.value}`);
          const origSetAttr = el.setAttribute.bind(el);
          el.setAttribute = (k, v) => { note(k); return origSetAttr(k, v); };
          const origSetProp = el.style.setProperty.bind(el.style);
          el.style.setProperty = (k, v) => { note(k); return origSetProp(k, v); };
          return el.value;
        });
        sock.send(JSON.stringify({ type: 'zone', seq: 1, state: { ...zPlay, volume: { ...zPlay.volume } } }));
        // (then one that does change the level: once that shows, the one before it was handled)
        const next = Number(writes) + 7;
        sock.send(JSON.stringify({ type: 'zone', seq: 2, state: { ...zPlay, volume: { ...zPlay.volume, percent: next } } }));
        await page.waitForFunction((v) => document.querySelector('[data-zcard="frame"] [data-zvol]')?.value === v, String(next));
        const log = await page.evaluate(() => window.__volWrites);
        check(log.length > 0 && log.every((x) => x.endsWith(`@${next}`)), `applyVol skips redundant DOM/style writes on unchanged volume (${log.join(' ')})`);

        await page.click('#np');
        await page.waitForSelector('#nowplaying:not([hidden]) #npclose');
        await page.evaluate(() => { const b = document.querySelector('#nowplaying #npclose'); if (b) b._kept = 1; });
        sock.send(JSON.stringify({ type: 'snapshot', seq: 3, boot: 'b1', library_rev: 0, zones: [zPlay] }));
        await page.waitForFunction((v) => document.querySelector('[data-zcard="frame"] [data-zvol]')?.value === v, writes); // (the snapshot's level: it was handled)
        const keptNp = await page.evaluate(() => document.querySelector('#nowplaying #npclose')?._kept === 1);
        check(keptNp, 'This browser skips refreshQueue/Now playing redraw on node snapshot when zone did not change');
        check(!state.errors.length, `applyVol/browser-queue: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
