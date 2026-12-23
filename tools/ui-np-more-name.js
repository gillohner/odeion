// Now playing's ⋯ button says what its menu holds, and the empty Now playing has Leave while you
// listen along on a phone. Real candidate assets on the fixture origin (tools/ui-fixture.js): no node,
// no network.
//   * the ⋯'s name lists the menu's lines: "sound" where the menu has Sound (a phone, a window under
//     900 px), "leave listening along" where it has "Leave Anna's music", never one it doesn't have
//     (1280 and 900 px: the bar beside Now playing has both). Before, it always read "More: dashboard,
//     sleep timer, DSP";
//   * it follows a change with Now playing open: the window made narrower (1280 → 768: Sound comes in)
//     and wider again; leaving from the menu (the Leave part goes);
//   * the empty Now playing on a phone (360/412 px, the Android app too), listening along: "Leave
//     Anna's music" under "Nothing playing on …" (the mini player with its Leave chip is under it).
//     Pressing it leaves once (DELETE /v1/presence/along), says "You left Anna's music", the button
//     goes and Now playing stays open with the keyboard focus inside; by keyboard too;
//   * not listening along, or a desktop window (its bar and Leave chip show beside the empty Now
//     playing): no such button.
//   * one leave at a time: the pressed Leave, and one Now playing draws again (a queue change) while
//     the node answers, shows it waits (disabled, aria-busy, a spinner); Leave again from the bar's
//     chip meanwhile asks nothing more and, once left, the queue is read once; if leaving fails the drawn Leave
//     comes back enabled with the keyboard focus on it (not Close), one error toast; failing with no
//     drawing again, the pressed Leave itself comes back with no busy mark left on it; a node that
//     never answers the leave: after 15 s Leave and the bar's chip come back, one toast says so, and
//     Leave works again; the presence read after it is the one leaving asks for (its call stack), and
//     a node that left all the same takes Leave away with the keyboard focus going to Close;
//   * the 15 s count from the send: a press while the connection to the node is down waits for it,
//     and the node still gets its 15 s once it is back;
//   * logged out while Leave waits (the Log in screen): no "didn't answer" toast on it, no read; a
//     leave the node answers after that writes nothing back (no "You left" toast, no saved zone);
//   * logged out while Leave waits and logged in again before the node answers it: the old session's
//     answer writes nothing into the new one (no toast, no saved zone), but the new session reads
//     presence once, so its "Along with Anna" goes when the node ended it (before: until the read
//     every 20 s); a leave that was never sent (it waited for the connection) asks for no read;
//   * what a presence read dropped by the leave carried (a group you host, made while the node
//     answered; who sees what you play, when it wasn't read yet) comes with the read leaving asks
//     for: the bar follows your music into it at once; the dropped read's own answer is ignored;
//   * listening along starting or ending while the empty Now playing is open (the presence read a
//     zone coming or going asks for) brings the button or takes it away; an older presence answer
//     landing after a newer one (or after Leave was answered) doesn't bring it back;
//   * a long name (two words, or one long word) at 360 px wraps inside the button, nothing cut.
//   node tools/ui-np-more-name.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'np-more-name-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const queue = [{ id: 1, uri: 'track:1', title: 'Wonderful Tonight', artist: 'Eric Clapton', duration_ms: 219000 }];
const np = { item: { ...queue[0], album: 'Eric Clapton Story' }, index: 0, position_ms: 61000, duration_ms: 219000, source_format: fmt, output_format: fmt, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const playing = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np };
const idle = { ...playing, transport: 'stopped', queue: [], queue_index: null, now_playing: null };
// presence.rs's GET /v1/presence: listening along with Anna on this zone
const along = { key: 'k-anna', name: 'Anna', mine: true, you: false, hosting: false, zone: { id: 'linn', name: 'Linn Klimax DS3' }, your_zone: 'linn' };
const fixtures = (on, zone) => ({
  '/zones': { body: [zone] }, '/zones/linn/queue': { body: zone.queue },
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
  '/pubky/files/jobs': { body: { current: null, queued: [], last: null } },
  '/presence': { body: on ? [along] : [] }, '/me/presence': { body: { visible: 'hidden' } }, '/presence/along': { body: zone },
});
const LINE = "Leave Anna's music";
const open = async (browser, width, on, { android = false, empty = false, name = null, clock = false, token, unseen = false } = {}) => {
  const zone = empty ? idle : playing;
  const fxs = fixtures(on, zone); if (name) fxs['/presence'] = { body: on ? [{ ...along, name }] : [] };
  // (unseen: who sees what you play can't be read yet, so the page has no answer for it; the first
  // presence read stops there and draws nothing, the bar's chip stays hidden)
  if (unseen) fxs['/me/presence'] = { status: 500, body: { error: 'not now' } };
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, fixtures: fxs, ...(token === undefined ? {} : { token }) });
  state.seq = 0;
  // (as the node: a leave it answers ends your listening along, so a presence read after it says so;
  // leaving reads presence again once left. Run as the fixture's per-request hook, before it answers)
  state.delay = (v, m) => {
    const ok = !((state.fixtures['/presence/along'] || {}).status >= 400); const pr = state.fixtures['/presence'];
    if (v === '/presence/along' && m === 'DELETE' && ok && pr && Array.isArray(pr.body)) state.fixtures['/presence'] = { ...pr, body: pr.body.map((l) => (l.mine ? { ...l, mine: false } : l)) };
    return 0;
  };
  // (each GET /v1/presence the page sends, with the call stack it was sent from: which code asked)
  await context.addInitScript(() => { window.presenceReads = []; const f = window.fetch; window.fetch = function (u, o) { if (/\/v1\/presence$/.test(String(u)) && !(o && o.method && o.method !== 'GET')) { const k = Error.stackTraceLimit; Error.stackTraceLimit = 50; window.presenceReads.push(new Error().stack || ''); Error.stackTraceLimit = k; } return f.apply(this, arguments); }; });
  // (state.wsDown: the node's events socket closes at once, as a node that is down)
  await context.routeWebSocket(/\/v1\/events/, (ws) => { if (state.wsDown) { ws.close(); return; } state.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
  await context.addInitScript((a) => { localStorage.setItem('pm.zone', 'linn'); if (a) window.pmDesktop = { platform: 'android', version: '0.0.0' }; }, android);
  if (clock) await page.clock.install();
  await fx.go(page, '/');
  if (empty) await page.waitForSelector('#np', { timeout: 8000 });
  else await page.waitForFunction(() => /Wonderful Tonight/.test(document.querySelector('#np .np-title')?.textContent || ''));
  if (on && !unseen) await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
  if (unseen) await until(() => state.hits.some((h) => h.v === '/me/presence'));
  // Now playing, opened from the bar (the mini player on a phone)
  await page.locator(empty ? '#np' : '#np .np-art').click();
  await until(() => page.evaluate((e) => !document.querySelector('#nowplaying').hidden && (e ? document.querySelector('#nowplaying').dataset.npidle === '1' : !!document.querySelector('#npmore')), empty));
  await sleep(400);
  return { context, page, state };
};
const menuLines = (page) => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()));
const menuOpen = (page) => page.evaluate(() => !!document.querySelector('.popover.menu:not([hidden])'));
// A node event, numbered after the snapshot's 0
const send = (state, ev) => { state.seq += 1; state.ws.send(JSON.stringify({ ...ev, seq: state.seq })); };
const toasts = (page, re) => page.evaluate((r) => [...document.querySelectorAll('.toast')].filter((t) => new RegExp(r).test(t.textContent)).length, re);
const leaves = (state) => state.hits.filter((h) => h.v === '/presence/along' && h.m === 'DELETE').length;
const nameOf = (page) => page.evaluate(() => document.querySelector('#npmore')?.getAttribute('aria-label') || '');
// The ⋯'s name against its menu: each of Sound and Leave named exactly when it is a line
const nameMatches = async (page, where) => {
  const name = await nameOf(page);
  await page.locator('#npmore').click(); await until(() => menuOpen(page));
  const lines = await menuLines(page);
  await page.keyboard.press('Escape'); await until(async () => !await menuOpen(page));
  const sound = lines.some((l) => l.startsWith('Sound')); const leave = lines.some((l) => l.startsWith(LINE));
  check(lines.length > 0 && /\bsound\b/.test(name) === sound, `${where}: the ⋯'s name has "sound" ${sound ? '' : 'not '}as its menu has${sound ? '' : ' no'} Sound ("${name}" / ${lines.join(' | ')})`);
  check(/leave listening along/.test(name) === leave, `${where}: the ⋯'s name has "leave listening along" ${leave ? '' : 'not '}as its menu has${leave ? '' : ' no'} "${LINE}" ("${name}")`);
  // (Dashboard: off a phone only, tools/ui-np-more-dashboard.js)
  const dash = lines.some((l) => l.startsWith('Dashboard'));
  check(/\bdashboard\b/.test(name) === dash && /sleep timer/.test(name), `${where}: the ⋯'s name has dashboard ${dash ? '' : 'not '}as its menu has${dash ? '' : ' no'} Dashboard, and sleep timer ("${name}")`);
  return { name, sound, leave };
};

(async () => {
  const browser = await chromium.launch();
  // 1. The ⋯'s name says what its menu holds
  for (const [width, on, android, sound, leave] of [[1280, false, false, false, false], [1280, true, false, false, false], [900, true, false, false, false], [768, false, false, true, false], [768, true, false, true, true], [360, true, false, true, true], [412, false, true, true, false]]) {
    const where = `${width} px${android ? ', Android app' : ''}${on ? ', listening along' : ''}`;
    const { context, page, state } = await open(browser, width, on, { android });
    const r = await nameMatches(page, where);
    check(r.sound === sound && r.leave === leave, `${where}: the menu has Sound ${sound ? 'and' : 'not'}${leave ? '' : ' no'} Leave, as expected (${r.sound}/${r.leave})`);
    if (width === 768 && on) await page.screenshot({ path: path.join(SHOTS, `np-more-${width}-along.png`) });
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 2. It follows the window's width and the listen-along with Now playing open
  {
    const where = '1280 → 768 → 1280 px, listening along';
    const { context, page, state } = await open(browser, 1280, true);
    const a = await nameOf(page);
    await page.setViewportSize({ width: 768, height: 900 }); await sleep(400);
    const b = await nameMatches(page, `${where} (at 768)`);
    check(!/sound/.test(a) && /\bsound\b/.test(b.name) && /leave listening along/.test(b.name), `${where}: made narrower, Sound and Leave come into the name ("${a}" → "${b.name}")`);
    await page.setViewportSize({ width: 1280, height: 900 }); await sleep(400);
    const c = await nameMatches(page, `${where} (back at 1280)`);
    check(!c.sound && !c.leave, `${where}: made wider, they go again ("${c.name}")`);
    await page.setViewportSize({ width: 768, height: 900 }); await sleep(400);
    await page.locator('#npmore').click(); await until(() => menuOpen(page));
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: LINE }).first().click();
    await until(() => page.evaluate(() => document.querySelector('#along').hidden));
    await sleep(300);
    const d = await nameMatches(page, `${where}, left from the menu`);
    check(d.sound && !d.leave, `${where}: once left, the name has no Leave part ("${d.name}")`);
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 3. The empty Now playing on a phone, listening along: Leave in it
  for (const [width, android, how] of [[360, false, 'click'], [412, false, 'click'], [360, true, 'keys']]) {
    const where = `empty Now playing, ${width} px${android ? ', Android app' : ''}, ${how === 'keys' ? 'by keyboard' : 'by click'}`;
    const { context, page, state } = await open(browser, width, true, { android, empty: true });
    const b = page.locator('#nowplaying #npleave');
    const shown = await b.isVisible();
    check(shown, `${where}: "${LINE}" shows`);
    check(shown && (await b.textContent()).trim() === LINE, `${where}: the button reads "${LINE}" (${shown ? (await b.textContent()).trim() : '-'})`);
    check(await page.evaluate(() => /Nothing playing on/.test(document.querySelector('#nowplaying .empty h3')?.textContent || '')), `${where}: under "Nothing playing on …"`);
    if (shown) {
      const box = await b.boundingBox();
      check(box.height >= 44 && box.height <= 56, `${where}: the button is a 44 px tap, one line tall (${Math.round(box.height)} px tall)`);
      const ic = await page.evaluate(() => { const i = document.querySelector('#npleave .ic'); const r = i && i.getBoundingClientRect(); return r ? Math.round(r.width) : 0; });
      check(ic > 0 && ic <= 20, `${where}: its icon is a button's, not the empty state's big one (${ic} px)`);
    }
    await page.screenshot({ path: path.join(SHOTS, `np-empty-leave-${width}${android ? '-android' : ''}.png`) });
    if (shown) {
      if (how === 'keys') { await b.focus(); await page.keyboard.press('Enter'); } else await b.click();
      check(await until(() => leaves(state) === 1), `${where}: pressing it asks the node to leave once (DELETE /presence/along: ${leaves(state)})`);
      check(await until(() => page.evaluate(() => /You left Anna's music/.test(document.querySelector('.toast')?.textContent || ''))), `${where}: the toast says "You left Anna's music"`);
      check(await until(() => page.evaluate(() => !document.querySelector('#npleave'))), `${where}: the button goes`);
      check(await page.isVisible('#nowplaying'), `${where}: Now playing stays open`);
      await sleep(300);
      if (how === 'keys') {
        const f = await page.evaluate(() => { const a = document.activeElement; return { inNp: !!a && !!a.closest('#nowplaying'), id: a ? a.id || a.className : '' }; });
        check(f.inNp, `${where}: the keyboard focus stays in Now playing (${f.id})`);
      }
      check(leaves(state) === 1, `${where}: only one leave asked (${leaves(state)})`);
    }
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 4. No such button: not listening along (phone), or a desktop window with its bar beside it
  for (const [width, on] of [[360, false], [768, true], [1280, true]]) {
    const where = `empty Now playing, ${width} px${on ? ', listening along' : ', not listening along'}`;
    const { context, page, state } = await open(browser, width, on, { empty: true });
    check(!await page.$('#nowplaying #npleave'), `${where}: no Leave button in Now playing`);
    if (on) check(await page.isVisible('#alongleave'), `${where}: the bar's Leave shows beside it`);
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 5. One leave at a time: Now playing drawn again while the node answers. The node's answer is
  // held (page.route) until the checks ran (the spinner is read by its ring, drawn after the words as the icon goes:
  // the fixture asks for reduced motion, which stops its turning), so a slow runner can't let it through early; the
  // fixture's own route answers once let go
  // (and once without the drawing again, leaving failing: the pressed Leave itself comes back, no busy
  // mark left on it)
  for (const [fails, redraw] of [[false, true], [true, true], [true, false]]) {
    const where = `empty Now playing, 360 px, Leave pressed by keyboard${redraw ? ', drawn again while it waits' : ''}${fails ? ', leaving fails' : ''}`;
    const { context, page, state } = await open(browser, 360, true, { empty: true });
    if (fails) state.fixtures['/presence/along'] = { status: 500, body: { error: 'The node could not leave' } };
    let held = 0; let release = () => {}; const gate = new Promise((r) => { release = r; });
    const hold = async (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); held += 1; await gate; return route.fallback(); };
    await page.route('**/v1/presence/along', hold);
    try {
      await page.evaluate(() => { window.firstLeave = document.querySelector('#npleave'); });
      await page.locator('#npleave').focus(); await page.keyboard.press('Enter');
      check(await until(() => held === 1), `${where}: pressing it asks the node to leave (${held})`);
      const busy = () => page.evaluate(() => { const b = document.querySelector('#npleave'); return b ? { dis: b.disabled, busy: b.getAttribute('aria-busy'), spin: b.classList.contains('is-spinning'), ic: !!b.querySelector('.ic') && getComputedStyle(b.querySelector('.ic')).display === 'none', after: (() => { const a = getComputedStyle(b, '::after'); return a.content !== 'none' && parseFloat(a.width) >= 10 && a.borderTopWidth === '2px'; })() } : null; });
      const b0 = await busy();
      check(!!b0 && b0.dis && b0.busy === 'true' && b0.spin && b0.ic && b0.after, `${where}: the pressed Leave shows it waits: disabled, aria-busy, a spinner (${JSON.stringify(b0)})`);
      if (redraw) {
        // a queue change on this zone: the queue is read again and Now playing drawn again (09-play-queue refreshQueue)
        send(state, { type: 'zone', state: { ...idle, queue_version: 2 } });
        const redrawn = await until(() => page.evaluate(() => { const b = document.querySelector('#npleave'); return !!b && b !== window.firstLeave; }));
        check(redrawn, `${where}: Now playing is drawn again with a new Leave button while the node answers`);
        const b1 = await busy();
        check(!!b1 && b1.dis && b1.busy === 'true' && b1.spin && b1.ic && b1.after, `${where}: the Leave drawn while it waits shows it waits too: disabled, aria-busy, a spinner (${JSON.stringify(b1)})`);
        await page.screenshot({ path: path.join(SHOTS, `np-empty-leave-waiting-360${fails ? '-fails' : ''}.png`) });
      }
      // Leave again from another of its buttons while the first waits (the bar's chip under Now
      // playing; its handler run as is, as its disabled look is not what keeps it to one leave)
      // (not awaited. The one-leave guard sends it back at once; without it, it would share the held
      // DELETE and wait with it, which held and the toasts can't tell apart: api() shares the request and a
      // second toast of the same words looks the same)
      await page.evaluate(() => { window.secondBack = false; Promise.resolve(document.querySelector('#alongleave').onclick()).then(() => { window.secondBack = true; }); });
      await sleep(200);
      check(held === 1, `${where}: no second leave asked while it waits (${held})`);
      check(await page.evaluate(() => window.secondBack), `${where}: the second Leave is turned away at once, not left waiting on the first one's answer`);
    } finally { state.letGo = Date.now(); release(); }
    if (!fails) {
      check(await until(() => page.evaluate(() => !document.querySelector('#npleave'))), `${where}: once left, the button goes`);
      await sleep(300);
      check(await toasts(page, 'You left Anna') === 1, `${where}: one "You left Anna's music" toast`);
      // (the second press shares the one DELETE and its toast reads the same, so what tells it went
      // ahead is the work after it: the queue read again a second time)
      const reads = () => state.hits.filter((h) => h.at >= state.letGo && h.m === 'GET' && h.v === '/zones/linn/queue').length;
      await until(() => reads() >= 1, 2000); await sleep(300);
      check(reads() === 1, `${where}: once left, the queue is read once, not again for the second press (${reads()})`);
      const f = await page.evaluate(() => document.activeElement?.id || '');
      check(f === 'npclose', `${where}: the keyboard focus goes to Close (${f})`);
    } else {
      const back = () => page.evaluate(() => { const b = document.querySelector('#npleave'); return !!b && !b.disabled && !b.hasAttribute('aria-busy') && !b.hasAttribute('aria-disabled') && !b.classList.contains('is-spinning') && !b.classList.contains('is-busy'); });
      check(await until(back, 3000), `${where}: the Leave shown comes back enabled, without the spinner`);
      await sleep(300);
      check(await back(), `${where}: and stays so, no busy mark put back on it (${await page.evaluate(() => document.querySelector('#npleave')?.outerHTML.slice(0, 120))})`);
      const f = await page.evaluate(() => ({ id: document.activeElement?.id || '', fresh: document.activeElement !== window.firstLeave }));
      check(f.id === 'npleave' && f.fresh === redraw, `${where}: the keyboard focus goes back to the Leave shown, not Close (${f.id}${f.fresh ? '' : ', the pressed button'})`);
      check(await toasts(page, 'could not leave') === 1, `${where}: one error toast`);
      check(!await page.locator('#alongleave').isDisabled(), `${where}: the bar's Leave chip is given back too`);
    }
    await page.unroute('**/v1/presence/along', hold);
    check(leaves(state) === 1 && held === 1, `${where}: one leave asked in all (${leaves(state)})`);
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 5a2. Enter still held after a failed #npleave (or a successful one moving to #npclose) sends nothing again
  {
    const where = 'empty Now playing, 360 px, Enter held on #npleave';
    const { context, page, state } = await open(browser, 360, true, { empty: true });
    state.fixtures['/presence/along'] = { status: 500, body: { error: 'The node could not leave' } };
    try {
      await page.locator('#npleave').focus();
      await page.keyboard.down('Enter');
      check(await until(async () => leaves(state) === 1 && await page.evaluate(() => !document.querySelector('#npleave')?.disabled)), `${where}: first Enter sends one leave and re-enables`);
      for (let i = 0; i < 6; i++) { await sleep(40); await page.keyboard.down('Enter'); }
      await page.keyboard.up('Enter');
      check(leaves(state) === 1 && await page.evaluate(() => document.activeElement?.id === 'npleave'), `${where}: held Enter after failure sends no second leave (${leaves(state)})`);
      state.fixtures['/presence/along'] = { body: idle };
      await page.keyboard.down('Enter');
      check(await until(() => page.evaluate(() => !document.querySelector('#npleave') && document.activeElement?.id === 'npclose')), `${where}: fresh Enter succeeds and moves focus to #npclose`);
      for (let i = 0; i < 6; i++) { await sleep(40); await page.keyboard.down('Enter'); }
      await page.keyboard.up('Enter');
      check(await page.isVisible('#nowplaying'), `${where}: held Enter after leaving does not close Now playing`);
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await context.close(); }
  }
  // 5b. A node that takes the leave but never answers: after 15 s the page gives up waiting. The
  // Leave and the bar's chip come back (they stayed disabled for good before), one toast says the
  // node didn't answer. The page's clock is paused (page.clock.pauseAt), so only fastForward moves it
  // (late: the node did leave, just too late to answer: the presence read after the cut takes Leave away)
  // The page's clock paused a moment ahead, as the clock runs on meanwhile; read again if that moment
  // had passed before the pause (pauseAt refuses a time behind the clock)
  const pauseSoon = async (page) => { for (let i = 0; ; i++) { try { await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000); return; } catch (e) { if (i === 2) throw e; } } };
  // The presence reads leaving asked for (sent from leaveAlong: its call stack), not a timed one or an event's
  const cutReads = (page) => page.evaluate(() => window.presenceReads.filter((st) => /\bleaveAlong\b/.test(st)).length);
  for (const [redraw, late] of [[false, false], [true, false], [false, true]]) {
    const where = `empty Now playing, 360 px, the node never answers the leave${redraw ? ', drawn again while it waits' : ''}${late ? ', it left all the same' : ''}`;
    const { context, page, state } = await open(browser, 360, true, { empty: true, clock: true });
    let held = 0;
    const hang = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); held += 1; }; // never answered
    await page.route('**/v1/presence/along', hang);
    try {
      await pauseSoon(page);
      // The press goes just after the page's own presence read (every 20 s from the load), so the next is
      // ~19 s away: a read after the cut (15 s) is then the one leaving asks for, not the timed one
      const reads = () => state.hits.filter((h) => h.m === 'GET' && h.v === '/presence').length;
      const r0 = reads(); let polled = false;
      for (let i = 0; i < 22 && !polled; i++) { await page.clock.fastForward(1000); polled = await until(() => reads() > r0, 300); }
      check(polled, `${where}: the page's own presence read seen before the press`);
      await page.locator('#npleave').focus(); await page.keyboard.press('Enter');
      check(await until(() => held === 1), `${where}: pressing it asks the node to leave (${held})`);
      const t0 = await page.evaluate(() => Date.now()); // (the paused clock at the press: the cut counts from here)
      const waiting = () => page.evaluate(() => { const b = document.querySelector('#npleave'); return !!b && b.disabled && b.getAttribute('aria-busy') === 'true' && document.querySelector('#alongleave').disabled; });
      if (redraw) {
        await page.evaluate(() => { window.firstLeave = document.querySelector('#npleave'); });
        send(state, { type: 'zone', state: { ...idle, queue_version: 2 } });
        const redrawn = await until(async () => { await page.clock.fastForward(50); return page.evaluate(() => { const b = document.querySelector('#npleave'); return !!b && b !== window.firstLeave; }); }, 3000);
        check(redrawn, `${where}: Now playing is drawn again with a new Leave button while the node is asked`);
      }
      // (to 14 s after the press, less what the redraw's steps already moved the clock)
      await page.clock.fastForward(Math.max(0, t0 + 14000 - await page.evaluate(() => Date.now()))); await sleep(300);
      check(await waiting(), `${where}: 14 s on, Leave and the bar's chip still wait (disabled, aria-busy)`);
      check(await cutReads(page) === 0, `${where}: no presence read from leaving while it waits (${await cutReads(page)})`);
      if (late) state.fixtures['/presence'] = { body: [] };
      await page.clock.fastForward(1500);
      const back = () => page.evaluate(() => { const b = document.querySelector('#npleave'); return !!b && !b.disabled && !b.hasAttribute('aria-busy') && !b.classList.contains('is-spinning') && !document.querySelector('#alongleave').disabled; });
      const gaveBack = late ? await until(() => page.evaluate(() => !document.querySelector('#alongleave').disabled), 3000) : await until(back, 3000);
      check(await until(async () => await cutReads(page) === 1, 3000), `${where}: once it stops waiting, it asks the node again whether you listen along (one read sent from leaving: ${await cutReads(page)})`);
      if (late) {
        check(gaveBack, `${where}: 15 s on, it stops waiting: the bar's chip is given back`);
        check(await until(() => page.evaluate(() => !document.querySelector('#npleave') && document.querySelector('#along').hidden), 3000), `${where}: the node says you left: Leave goes from Now playing and the bar`);
        check(await toasts(page, 'didn’t answer, so you may still be listening along') === 1, `${where}: one toast says the node didn't answer`);
        await sleep(300);
        const f = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check(f === 'npclose', `${where}: the keyboard focus goes to Close once Leave goes (${f})`);
        check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
        continue;
      }
      check(gaveBack, `${where}: 15 s on, it stops waiting: Leave and the bar's chip are given back (${await page.evaluate(() => document.querySelector('#npleave')?.outerHTML.slice(0, 120))})`);
      check(await until(async () => await toasts(page, 'didn’t answer, so you may still be listening along') === 1, 2000), `${where}: one toast says the node didn't answer (${await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim()).join(' | '))})`);
      check(await page.evaluate(() => !!document.querySelector('#npleave')) && await page.isVisible('#nowplaying'), `${where}: still listening along as far as the page knows: Leave stays in the open Now playing`);
      const f = await page.evaluate(() => document.activeElement?.id || '');
      check(f === 'npleave', `${where}: the keyboard focus is on the Leave shown (${f})`);
      if (!redraw) await page.screenshot({ path: path.join(SHOTS, 'np-empty-leave-no-answer-360.png') });
      // and Leave works again: pressed once more, the node answers this time
      await page.unroute('**/v1/presence/along', hang);
      if (gaveBack) {
        await page.locator('#npleave').click();
        await page.clock.fastForward(500);
        // (the held one never reached the fixture's route, which counts leaves)
        check(await until(() => leaves(state) === 1) && held === 1, `${where}: pressed again, it asks the node again (${held} held, then ${leaves(state)} answered)`);
        check(await until(() => page.evaluate(() => !document.querySelector('#npleave'))), `${where}: and this time it leaves (the button goes)`);
      }
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence/along', hang).catch(() => {}); await context.close(); }
  }
  // 5c. Pressed while the connection to the node is down: the leave waits for it (nothing sent), and
  // the node gets its whole 15 s once it is back and the leave is sent (the count started at the
  // press before, so the wait for the connection was taken off the node's time)
  {
    const where = 'empty Now playing, 360 px, Leave pressed while the node is unreachable';
    const { context, page, state } = await open(browser, 360, true, { empty: true, clock: true });
    let held = 0;
    const hang = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); held += 1; }; // never answered
    await page.route('**/v1/presence/along', hang);
    try {
      await pauseSoon(page);
      state.wsDown = true; state.ws.close();
      const down = await until(async () => { await page.clock.fastForward(100); return page.evaluate(() => /Reconnecting|offline/i.test(document.querySelector('#conn')?.textContent || '')); }, 3000);
      check(down, `${where}: the page sees the node gone (${await page.evaluate(() => document.querySelector('#conn')?.textContent.trim())})`);
      await page.locator('#npleave').focus(); await page.keyboard.press('Enter');
      // (4 s: the wait for the connection gives up 8 s after the press, whenConnected)
      for (let i = 0; i < 4; i++) { await page.clock.fastForward(1000); await sleep(50); }
      check(held === 0 && await page.evaluate(() => document.querySelector('#npleave')?.getAttribute('aria-busy') === 'true'), `${where}: 4 s on, Leave waits for the connection, nothing sent yet (${held})`);
      state.wsDown = false;
      const sent = await until(async () => { await page.clock.fastForward(250); return held === 1; }, 5000);
      check(sent, `${where}: once the node is back, the leave is sent (${held})`);
      const t1 = await page.evaluate(() => Date.now());
      await page.clock.fastForward(14000); await sleep(300);
      check(await page.evaluate(() => { const b = document.querySelector('#npleave'); return !!b && b.disabled && b.getAttribute('aria-busy') === 'true'; }) && await toasts(page, 'didn’t answer') === 0, `${where}: 14 s after it was sent, Leave still waits for the node's answer (no toast yet)`);
      await page.clock.fastForward(Math.max(0, t1 + 15500 - await page.evaluate(() => Date.now())));
      check(await until(async () => await toasts(page, 'didn’t answer, so you may still be listening along') === 1, 3000), `${where}: 15 s after it was sent, it stops waiting and says so`);
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence/along', hang).catch(() => {}); await context.close(); }
  }
  // 5d. Logged out while Leave waits (the node refuses the page: the Log in screen): when the 15 s
  // pass, no "didn't answer" toast on the Log in screen, and no presence read
  {
    const where = 'empty Now playing, 360 px, logged out while Leave waits';
    const { context, page, state } = await open(browser, 360, true, { empty: true, clock: true, token: '' });
    let held = 0;
    const hang = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); held += 1; }; // never answered
    await page.route('**/v1/presence/along', hang);
    try {
      await pauseSoon(page);
      await page.locator('#npleave').focus(); await page.keyboard.press('Enter');
      check(await until(() => held === 1), `${where}: pressing it asks the node to leave (${held})`);
      // a queue change: the queue read the node refuses ends the session (05-login sessionEnded)
      state.fixtures['/zones/linn/queue'] = { status: 401, body: { error: 'missing or wrong bearer token' } };
      send(state, { type: 'zone', state: { ...idle, queue_version: 2 } });
      const out = await until(async () => { await page.clock.fastForward(50); return page.evaluate(() => document.body.classList.contains('signedout') && !document.querySelector('#loginpage').hidden); }, 3000);
      check(out, `${where}: the Log in screen shows`);
      await page.clock.fastForward(16000); await sleep(400);
      check(await toasts(page, 'didn’t answer') === 0, `${where}: 15 s on, no "didn't answer" toast on the Log in screen (${await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim()).join(' | '))})`);
      check(await cutReads(page) === 0, `${where}: and no presence read from leaving (${await cutReads(page)})`);
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence/along', hang).catch(() => {}); await context.close(); }
  }
  // 5e. Logged out while Leave waits, and the node answers the leave after the Log in screen shows:
  // nothing of the old account is written back (no "You left" toast on the Log in screen, the old
  // account's zone not saved over the one this browser keeps for the next log in)
  {
    const where = 'empty Now playing, 360 px, logged out while Leave waits, answered after';
    const { context, page, state } = await open(browser, 360, true, { empty: true, clock: true, token: '' });
    let held = null;
    const hold = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); held = route; }; // answered by hand below
    await page.route('**/v1/presence/along', hold);
    try {
      await pauseSoon(page);
      await page.locator('#npleave').focus(); await page.keyboard.press('Enter');
      check(await until(() => !!held), `${where}: pressing it asks the node to leave`);
      state.fixtures['/zones/linn/queue'] = { status: 401, body: { error: 'missing or wrong bearer token' } };
      send(state, { type: 'zone', state: { ...idle, queue_version: 2 } });
      const out = await until(async () => { await page.clock.fastForward(50); return page.evaluate(() => document.body.classList.contains('signedout') && !document.querySelector('#loginpage').hidden); }, 3000);
      check(out, `${where}: the Log in screen shows`);
      // (a zone saved on this browser meanwhile, not the old account's: the leave's answer must not
      // put the old account's zone back over it)
      await page.evaluate(() => localStorage.setItem('pm.zone', 'kitchen'));
      // the node answers the leave now, within its 15 s
      await page.clock.fastForward(2000);
      // (the page got the answer: the request finished, not cancelled by the log out, so the checks
      // below are about what leaving did with it)
      let fin = null; const answered = (r) => { if (r.method() === 'DELETE' && /\/v1\/presence\/along$/.test(r.url())) fin = 'finished'; };
      const cancelled = (r) => { if (r.method() === 'DELETE' && /\/v1\/presence\/along$/.test(r.url())) fin = `failed: ${r.failure()?.errorText}`; };
      page.on('requestfinished', answered); page.on('requestfailed', cancelled);
      await held.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(idle) });
      check(await until(() => !!fin, 3000) && fin === 'finished', `${where}: the page receives the leave's answer (${fin})`);
      page.off('requestfinished', answered); page.off('requestfailed', cancelled);
      for (let i = 0; i < 6; i++) { await page.clock.fastForward(250); await sleep(50); }
      await sleep(300);
      check(await toasts(page, 'You left') === 0, `${where}: no "You left" toast on the Log in screen (${await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim()).join(' | '))})`);
      const after = await page.evaluate(() => localStorage.getItem('pm.zone'));
      check(after === 'kitchen', `${where}: the old account's zone is not written back for the next log in (${after})`);
      check(await cutReads(page) === 0, `${where}: no presence read from the leave on the Log in screen (${await cutReads(page)})`);
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence/along', hold).catch(() => {}); await context.close(); }
  }
  // 5f. Pressed while the connection to the node is down, then the session ends (the Log in screen)
  // and someone logs in again before the node is back: the old session's leave is not sent with the
  // new log in (it waited for the connection; the new session is not the one that pressed it), no toast
  {
    const where = 'empty Now playing, 360 px, Leave pressed while the node is unreachable, logged out and in again meanwhile';
    const { context, page, state } = await open(browser, 360, true, { empty: true, clock: true, token: '' });
    let held = 0;
    const hang = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); held += 1; }; // never answered
    await page.route('**/v1/presence/along', hang);
    try {
      await pauseSoon(page);
      // (just after the page's own presence read, so the next one, every 20 s, comes ~2 s after the press)
      const reads = () => state.hits.filter((h) => h.m === 'GET' && h.v === '/presence').length;
      const r0 = reads(); let polled = false;
      for (let i = 0; i < 22 && !polled; i++) { await page.clock.fastForward(1000); polled = await until(() => reads() > r0, 300); }
      check(polled, `${where}: the page's own presence read seen before the press`);
      state.wsDown = true; state.ws.close();
      const down = await until(async () => { await page.clock.fastForward(100); return page.evaluate(() => /Reconnecting|offline/i.test(document.querySelector('#conn')?.textContent || '')); }, 3000);
      check(down, `${where}: the page sees the node gone`);
      await page.clock.fastForward(16000); await sleep(100);
      await page.locator('#npleave').focus(); await page.keyboard.press('Enter');
      const t0 = await page.evaluate(() => Date.now()); // (the paused clock at the press: the wait for the connection gives up 8 s on)
      // the next presence read is refused (the session ended): the Log in screen
      state.fixtures['/presence'] = { status: 401, body: { error: 'missing or wrong bearer token' } };
      const out = await until(async () => { await page.clock.fastForward(250); return page.evaluate(() => document.body.classList.contains('signedout') && !document.querySelector('#loginpage').hidden); }, 3000);
      check(out, `${where}: the Log in screen shows while Leave waits for the connection`);
      check(held === 0, `${where}: nothing sent yet (${held})`);
      // logged in again (a pasted token), and the node is back: the page connects, within the 8 s
      state.fixtures['/presence'] = { body: [] }; state.wsDown = false;
      await page.evaluate(() => { document.querySelector('#logintoken').open = true; });
      await page.fill('#tok', 'another-session'); await page.press('#tok', 'Enter');
      const back = await until(async () => { await page.clock.fastForward(100); return page.evaluate(() => !document.body.classList.contains('signedout')); }, 3000);
      check(back, `${where}: logged in again`);
      const up = await until(async () => { await page.clock.fastForward(100); return page.evaluate(() => !/Reconnecting|offline/i.test(document.querySelector('#conn')?.textContent || '')); }, 3000);
      check(up, `${where}: connected again (${await page.evaluate(() => document.querySelector('#conn')?.textContent.trim())})`);
      // (within the 8 s Leave waits for the connection: so it is the leave's own check that keeps it from being sent, not the wait giving up)
      const waited = await page.evaluate((t) => Date.now() - t, t0);
      check(waited < 7500, `${where}: connected again while Leave still waited for it (${waited} ms after the press)`);
      for (let i = 0; i < 10; i++) { await page.clock.fastForward(1000); await sleep(50); }
      check(held === 0 && leaves(state) === 0, `${where}: the old session's leave is not sent with the new log in (${held})`);
      check(await cutReads(page) === 0, `${where}: no presence read from the leave that was never sent (${await cutReads(page)})`);
      check(await toasts(page, 'You left|didn’t answer|Not connected') === 0, `${where}: no toast of it (${await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim()).join(' | '))})`);
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence/along', hang).catch(() => {}); await context.close(); }
  }
  // 5g. Home's "Listening now", desktop: while you listen along the node offers no Listen along for
  // that person (can_join false); once you leave from the bar, presence is read at once and her row
  // gets its Listen along button, not only at the next read every 20 s
  {
    const where = '1280 px, Home, Leave from the bar';
    const { context, page, state } = await open(browser, 1280, true);
    await page.locator('#npclose').click().catch(() => {});
    await until(() => page.evaluate(() => document.querySelector('#nowplaying').hidden));
    const joinBtn = () => page.evaluate(() => !!document.querySelector('#h-listening [data-alongjoin]'));
    check(await until(() => page.evaluate(() => !!document.querySelector('#h-listening .pill.ok'))) && !await joinBtn(), `${where}: Anna's row says "Listening along", no Listen along button`);
    await page.screenshot({ path: path.join(SHOTS, 'home-listening-along-1280.png') });
    // (once the node answers the leave: Anna can be joined. Set then, so a timed read before the press still says you listen along)
    state.delay = (v, m) => { if (v === '/presence/along' && m === 'DELETE') state.fixtures['/presence'] = { body: [{ ...along, mine: false, can_join: true }] }; return 0; };
    await page.locator('#alongleave').click();
    check(await until(async () => await toasts(page, 'You left Anna') === 1), `${where}: "You left Anna's music"`);
    check(await until(joinBtn, 3000), `${where}: Anna's row gets its Listen along button at once`);
    check(await cutReads(page) === 1, `${where}: from the one presence read leaving asks for (${await cutReads(page)})`);
    await page.screenshot({ path: path.join(SHOTS, 'home-left-along-1280.png') });
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 5h. Logged out while Leave waits, logged in again, and only then the node answers the old
  // session's leave: the answer belongs to the session that ended, so nothing of it is written into
  // the new one (no "You left" toast, no zone saved). The node did leave, though: the new session
  // read presence at its log in, before that, so it reads it once more and its "Along with Anna"
  // goes at once (before: it stayed until the read every 20 s)
  {
    const where = 'empty Now playing, 360 px, logged out while Leave waits, logged in again, answered after';
    const { context, page, state } = await open(browser, 360, true, { empty: true, clock: true, token: '' });
    let held = null;
    const hold = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); held = route; }; // answered by hand below
    await page.route('**/v1/presence/along', hold);
    try {
      await pauseSoon(page);
      await page.locator('#npleave').focus(); await page.keyboard.press('Enter');
      check(await until(() => !!held), `${where}: pressing it asks the node to leave`);
      const t0 = await page.evaluate(() => Date.now());
      state.fixtures['/zones/linn/queue'] = { status: 401, body: { error: 'missing or wrong bearer token' } };
      send(state, { type: 'zone', state: { ...idle, queue_version: 2 } });
      const out = await until(async () => { await page.clock.fastForward(50); return page.evaluate(() => document.body.classList.contains('signedout') && !document.querySelector('#loginpage').hidden); }, 3000);
      check(out, `${where}: the Log in screen shows`);
      // logged in again (a pasted token): the node says this session listens along with Anna too
      state.fixtures['/zones/linn/queue'] = { body: idle.queue };
      const gets = () => state.hits.filter((h) => h.m === 'GET' && h.v === '/presence').length; const g0 = gets();
      await page.evaluate(() => { document.querySelector('#logintoken').open = true; });
      await page.fill('#tok', 'another-session'); await page.press('#tok', 'Enter');
      const back = await until(async () => { await page.clock.fastForward(100); return page.evaluate(() => !document.body.classList.contains('signedout')); }, 3000);
      check(back, `${where}: logged in again`);
      const chip = () => page.evaluate(() => !document.querySelector('#along').hidden);
      // (the new session's own presence read, answered: so the old leave's answer lands after it)
      check(await until(async () => { await page.clock.fastForward(100); return gets() > g0; }, 3000), `${where}: the new session reads presence (${gets() - g0})`);
      for (let i = 0; i < 4; i++) { await page.clock.fastForward(100); await sleep(50); }
      check(await chip(), `${where}: the new session shows "Along with Anna"`);
      const reads0 = await cutReads(page); const gets1 = gets();
      // (a zone saved on this browser meanwhile: the old session's answer must not put its zone over it)
      await page.evaluate(() => localStorage.setItem('pm.zone', 'kitchen'));
      // the node answers the old leave now, within its 15 s
      const waited = await page.evaluate((t) => Date.now() - t, t0);
      check(waited < 12000, `${where}: answered while the old leave still waits for it (${waited} ms after the press)`);
      let fin = null; const answered = (r) => { if (r.method() === 'DELETE' && /\/v1\/presence\/along$/.test(r.url())) fin = 'finished'; };
      const cancelled = (r) => { if (r.method() === 'DELETE' && /\/v1\/presence\/along$/.test(r.url())) fin = `failed: ${r.failure()?.errorText}`; };
      // (as the node, which has left now: a presence read from here on says so. The held answer
      // passes by the fixture's per-request hook, so it is set here)
      state.fixtures['/presence'] = { body: [{ ...along, mine: false }] };
      check(await chip(), `${where}: "Along with Anna" still shows until the node answers`);
      page.on('requestfinished', answered); page.on('requestfailed', cancelled);
      await held.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(idle) });
      check(await until(() => !!fin, 3000) && fin === 'finished', `${where}: the page receives the old leave's answer (${fin})`);
      page.off('requestfinished', answered); page.off('requestfailed', cancelled);
      // (well before the read every 20 s)
      for (let i = 0; i < 6; i++) { await page.clock.fastForward(250); await sleep(50); }
      await sleep(300);
      check(await until(async () => !await chip(), 2000), `${where}: the new session's "Along with Anna" goes at once`);
      await page.screenshot({ path: path.join(SHOTS, 'relogin-old-leave-answered-360.png') });
      check(await cutReads(page) === reads0 + 1 && gets() === gets1 + 1, `${where}: from one presence read, sent when the old leave was answered (${reads0} → ${await cutReads(page)}, ${gets1} → ${gets()})`);
      check(await toasts(page, 'You left') === 0, `${where}: no "You left" toast in the new session (${await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim()).join(' | '))})`);
      const after = await page.evaluate(() => localStorage.getItem('pm.zone'));
      check(after === 'kitchen', `${where}: the old session's zone is not saved over this browser's (${after})`);
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence/along', hold).catch(() => {}); await context.close(); }
  }
  // 6. Listening along starts, then ends, while the empty Now playing is open: the read a zone coming
  // or going asks for (the 20 s poll reads the same)
  {
    const where = 'empty Now playing, 360 px, listening along starts and ends while it is open';
    const { context, page, state } = await open(browser, 360, false, { empty: true });
    check(!await page.$('#npleave'), `${where}: no Leave before`);
    state.fixtures['/presence'] = { body: [along] };
    send(state, { type: 'zone', state: { ...idle, id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen' } });
    check(await until(() => page.evaluate(() => !!document.querySelector('#nowplaying #npleave'))), `${where}: "${LINE}" comes once the node says you listen along`);
    check(await page.isVisible('#nowplaying'), `${where}: Now playing stays open`);
    state.fixtures['/presence'] = { body: [] };
    send(state, { type: 'zone_removed', zone: 'kitchen' });
    check(await until(() => page.evaluate(() => !document.querySelector('#nowplaying #npleave'))), `${where}: and goes once it says you don't`);
    check(leaves(state) === 0, `${where}: nothing asked to leave (${leaves(state)})`);
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  // 6b. An older presence answer landing last can't bring Leave back: one read held while a newer
  // read says you don't listen along (or Leave is answered), then let go with the old "listening along"
  for (const by of ['read', 'leave']) {
    const where = `empty Now playing, 360 px, an older presence answer lands after ${by === 'read' ? 'a newer read' : 'Leave was answered'}`;
    const { context, page, state } = await open(browser, 360, true, { empty: true });
    let heldRead = null;
    const holdOne = (route) => { if (heldRead || route.request().method() !== 'GET') return route.fallback(); heldRead = route; };
    await page.route('**/v1/presence', holdOne);
    try {
      // a zone coming asks for a presence read (28-connection: refreshAlong): this one is held
      send(state, { type: 'zone', state: { ...idle, id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen' } });
      check(await until(() => !!heldRead), `${where}: a presence read is on its way`);
      const marked = () => page.evaluate(() => !!document.querySelector('#h-listening .pill.ok'));
      if (by === 'leave') check(await marked(), `${where}: Home's "Listening now" (behind Now playing) marks Anna as the one you listen along with`);
      state.fixtures['/presence'] = { body: [] };
      if (by === 'read') send(state, { type: 'zone', state: { ...idle, id: 'den', name: 'Den', output: 'upnp:den' } });
      else await page.locator('#npleave').click();
      check(await until(() => page.evaluate(() => !document.querySelector('#npleave') && document.querySelector('#along').hidden)), `${where}: ${by === 'read' ? 'the newer read says you don\'t listen along' : 'Leave is answered'}: Leave goes`);
      if (by === 'leave') check(await until(async () => !await marked(), 2000), `${where}: once left, Home's "Listening now" no longer marks her`);
      await heldRead.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([along]) });
      await sleep(600);
      check(await page.evaluate(() => !document.querySelector('#npleave') && document.querySelector('#along').hidden), `${where}: the older answer, let go after it, doesn't bring Leave back`);
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence', holdOne).catch(() => {}); await context.close(); }
  }
  // 6c. What a read dropped by the leave carried comes with the read leaving asks for: while the node
  // answers the leave, a group you host appears (Linn + Den, made from your Linn: you: true,
  // hosting: true) and the presence read it asks for is held; the leave's answer drops that read,
  // and the read after the leave is applied: the page follows your music into the group (the bar
  // names it, it is saved for the next visit) at once, not only at the read every 20 s. The dropped
  // read is let go with an answer of its own (still along with Anna, no group): ignored.
  // (unseen: and who sees what you play, not read yet when the leave dropped that read, is read with
  // the read after it: the Play to menu says so)
  for (const unseen of [false, true]) {
    const where = `empty Now playing, 360 px, a read saying you host a group is dropped by the leave${unseen ? ', who sees what you play not read yet' : ''}`;
    const { context, page, state } = await open(browser, 360, true, { empty: true, unseen });
    const group = { ...idle, id: 'group:linn', name: 'Linn + Den', output: 'group:linn' };
    const host = { key: 'k-me', name: 'Me', mine: false, you: true, hosting: true, zone: { id: group.id, name: group.name }, your_zone: 'linn' };
    const after = [host, { ...along, mine: false }];
    let heldLeave = null; let heldRead = null;
    const holdLeave = (route) => { if (route.request().method() !== 'DELETE') return route.fallback(); heldLeave = route; };
    const holdOne = (route) => { if (heldRead || route.request().method() !== 'GET') return route.fallback(); heldRead = route; };
    await page.route('**/v1/presence/along', holdLeave);
    try {
      const bar = () => page.evaluate(() => document.querySelector('#zonename')?.textContent.trim());
      check(await bar() === 'Linn Klimax DS3', `${where}: the bar plays to your Linn before (${await bar()})`);
      const seen = () => state.hits.filter((h) => h.v === '/me/presence' && h.m === 'GET').length; const seen0 = seen();
      if (unseen) state.fixtures['/me/presence'] = { body: { visible: 'followed' } };
      check(await until(() => page.evaluate(() => !!document.querySelector('#npleave'))), `${where}: Leave shows`);
      await page.locator('#npleave').click();
      check(await until(() => !!heldLeave), `${where}: pressing it asks the node to leave`);
      // (what the node says from now on: you left Anna, you host the group)
      state.fixtures['/presence'] = { body: after };
      await page.route('**/v1/presence', holdOne);
      // the group zone coming asks for a presence read (28-connection: refreshAlong): this one is held
      send(state, { type: 'zone', state: group });
      check(await until(() => !!heldRead), `${where}: a presence read is on its way`);
      check(seen() === seen0, `${where}: who sees what you play not asked for before the leave is answered (${seen0} → ${seen()})`);
      await heldLeave.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(idle) });
      check(await until(async () => await toasts(page, 'You left Anna') === 1), `${where}: "You left Anna's music"`);
      check(await until(async () => await bar() === group.name, 3000), `${where}: the bar follows your music into the group you host (${await bar()})`);
      check(await page.evaluate(() => localStorage.getItem('pm.zone')) === group.id, `${where}: the group is saved for the next visit (${await page.evaluate(() => localStorage.getItem('pm.zone'))})`);
      check(await cutReads(page) === 1, `${where}: from the one presence read leaving asks for (${await cutReads(page)})`);
      if (unseen) check(await until(() => seen() === seen0 + 1, 3000), `${where}: that read asks who sees what you play (${seen0} → ${seen()})`);
      else check(seen() === seen0, `${where}: who sees what you play, read before, is not asked again (${seen0} → ${seen()})`);
      // the held read, let go now with an answer of its own (still along with Anna, no group): dropped;
      // Leave stays gone and the bar keeps the group
      let fin = null; const done = (r) => { if (r.method() === 'GET' && /\/v1\/presence$/.test(r.url())) fin = fin || 'finished'; };
      page.on('requestfinished', done);
      await heldRead.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([along]) });
      check(await until(() => !!fin, 3000), `${where}: the page receives the held read's answer (${fin})`);
      page.off('requestfinished', done);
      await sleep(300);
      check(await page.evaluate(() => !document.querySelector('#npleave') && document.querySelector('#along').hidden), `${where}: Leave stays gone`);
      check(await bar() === group.name, `${where}: and the bar still names the group (${await bar()})`);
      check(!await page.evaluate(() => !!document.querySelector('#h-listening .pill.ok')), `${where}: Home's "Listening now" (behind Now playing) doesn't mark Anna again`);
      if (unseen) {
        // the Play to menu (Now playing's device line) says who sees what you play: the answer read after the leave
        await page.locator('#npzone').click();
        const row = page.locator('#zonepop:not([hidden]) #zpvisible .sub');
        const said = await row.waitFor({ timeout: 3000 }).then(() => row.textContent(), () => null);
        check(said === 'People you follow', `${where}: the Play to menu says "People you follow" can see what you play (${said})`);
        await page.screenshot({ path: path.join(SHOTS, 'np-left-visible-360.png') });
        await page.keyboard.press('Escape');
      }
      check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    } finally { await page.unroute('**/v1/presence/along', holdLeave).catch(() => {}); await page.unroute('**/v1/presence', holdOne).catch(() => {}); await context.close(); }
  }
  // 7. A long name: the button's text wraps inside it, nothing cut
  for (const [name, shot] of [['Maximiliane Rosenzweig-Abendroth', 'long'], ['Wolfeschlegelsteinhausenbergerdorff', 'word']]) {
    const where = `empty Now playing, 360 px, "${name}"`;
    const { context, page, state } = await open(browser, 360, true, { empty: true, name });
    const m = await page.evaluate(() => { const b = document.querySelector('#npleave'); if (!b) return null; const r = b.getBoundingClientRect(); const p = b.closest('.np-page').getBoundingClientRect(); return { w: r.width, l: r.left, rt: r.right, sw: b.scrollWidth, cw: b.clientWidth, pl: p.left, pr: p.right, text: b.textContent.trim(), vw: innerWidth, dw: document.documentElement.scrollWidth }; });
    check(!!m && m.text === `Leave ${name}'s music`, `${where}: the button reads "Leave ${name}'s music" (${m && m.text})`);
    check(!!m && m.sw <= m.cw + 1, `${where}: its text fits inside it (scrollWidth ${m && m.sw} <= ${m && m.cw})`);
    check(!!m && m.l >= m.pl - 1 && m.rt <= m.pr + 1 && m.rt <= m.vw, `${where}: the button is inside Now playing (${m && Math.round(m.l)}-${m && Math.round(m.rt)} of ${m && Math.round(m.pl)}-${m && Math.round(m.pr)})`);
    check(!!m && m.dw <= m.vw, `${where}: no sideways overflow (${m && m.dw} <= ${m && m.vw})`);
    await page.screenshot({ path: path.join(SHOTS, `np-empty-leave-${shot}-360.png`) });
    check(state.errors.length === 0, `${where}: no page errors (${state.errors.join(' ; ')})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
