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
//     drawing again, the pressed Leave itself comes back with no busy mark left on it;
//   * listening along starting or ending while the empty Now playing is open (the presence read a
//     zone coming or going asks for) brings the button or takes it away;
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
const open = async (browser, width, on, { android = false, empty = false, name = null } = {}) => {
  const zone = empty ? idle : playing;
  const fxs = fixtures(on, zone); if (name) fxs['/presence'] = { body: on ? [{ ...along, name }] : [] };
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, fixtures: fxs });
  state.seq = 0;
  await context.routeWebSocket(/\/v1\/events/, (ws) => { state.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
  await context.addInitScript((a) => { localStorage.setItem('pm.zone', 'linn'); if (a) window.pmDesktop = { platform: 'android', version: '0.0.0' }; }, android);
  await fx.go(page, '/');
  if (empty) await page.waitForSelector('#np', { timeout: 8000 });
  else await page.waitForFunction(() => /Wonderful Tonight/.test(document.querySelector('#np .np-title')?.textContent || ''));
  if (on) await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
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
  check(/\bdashboard\b/.test(name) && /sleep timer/.test(name), `${where}: the ⋯'s name still has dashboard and sleep timer ("${name}")`);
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
      await page.evaluate(() => { document.querySelector('#alongleave').onclick(); }); // (not awaited: it waits for the held answer)
      await sleep(200);
      check(held === 1, `${where}: no second leave asked while it waits (${held})`);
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
