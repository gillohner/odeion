// Where the connection bar sits on a phone. Real candidate assets on the fixture origin
// (tools/ui-fixture.js): no node, no network. The node's event socket drops when the check says so
// and every later one is refused until it says the node is back. At 360 and 412 px, in a browser
// and in the Android app:
//   * the bar ("Reconnecting…", Retry now) sits 8 px above the mini player, 16 px from each side,
//     as the toast does; at the top it covered the search field and Help: both take their taps now;
//   * the page's foot gets the bar's room: its last row still scrolls out from under the bar;
//   * a toast on screen moves 8 px above the bar when the node drops, and back down when it is back;
//   * Now playing hides the mini player and the tabs: there the bar is at the top (between Close
//     and Queue) as before, and above the mini player again once Now playing closes.
//   * a YouTube song's panel (or TIDAL's player) over the mini player: the bar sits 8 px above it and
//     Retry now takes its taps; it follows the panel opening, closing and getting smaller;
//   * a row's ⋯ sheet and Play to open over the bar (the bar was over their lowest items); while selecting songs
//     the bar sits 8 px above the selection's bar, and the page's foot makes room for both.
// With the YouTube panel open on a long page, a toast on screen follows the bar, Retry now takes taps at
// its top and bottom edges too, and the page's foot makes room for the panel. Now playing (its sheet covers the panel) keeps the
// bar at the top. With the node there (no bar), an open YouTube or TIDAL panel also gets its room at the page's foot (its last
// song and last control scroll out from under the panel), not on Now playing, and the room goes when the panel closes. A mini player that grows moves the bar at once (not on its next 1 s update), and
// a control scrolled into view at the page's foot stops above the bar (scroll padding), not under it.
// On a short screen (560×320, 320×480) the bar does not fit above the panel and goes to the top,
// whole; at 320×568 it fits and stays 8 px above the panel.
// With the node there on a short screen (560×320, 320×480) and the YouTube panel open, the page's foot's room for it
// leaves 48 px between the page's scroll paddings (a sticky header's and Library's taller top one, a selection's
// taller bottom one), counted again when the page changes; after a selection ends the page keeps its height (it grew
// past the tabs, whose top edge took no taps), and a control focused at the page's end is not put under its sticky header or chips.
// The same on an album page. With the node gone and no panel on a short screen (360×262, 560×262) the bar's own
// room is capped the same way: the page ends at the mini player; while selecting (360×316, 560×322) the tabs'
// top edge takes taps.
// With the node there, a toast follows a mini player that grows.
// A toast on screen also follows the bar when a selection's bar opens under it.
// With motion (360): the bar's fade-in plays once: not again each second as its text updates, nor
// when it moves to the top for Now playing and back. Until it shows (its 2 s wait, so a short drop
// doesn't flash it) a toast stays where it is and the page's foot is unchanged.
// A desktop window (1280 px): the bar stays at the top, in the middle; the page's foot is unchanged.
// Turning a phone page into a wide one (resize to 1280) puts the bar at the top at once, its own
// height (a phone's bottom place left behind stretched it from the top to above the mini player).
//   node tools/ui-phone-connbar-place.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-connbar-place-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };
const snapshot = JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] });

// A collection of four songs (Select shows from two)
const uri = (n) => `https://musicbrainz.org/recording/00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const tracks = [1, 2, 3, 4].map((id) => ({ ...fx.track, id, mbid: uri(id).split('/').pop(), canonical_uri: uri(id), title: `Song ${id}` }));
const summary = { ...fx.summary, items: tracks.length };
const detail = { summary, playlist: { ...summary, items: tracks.map((t) => ({ uri: t.canonical_uri })) }, tracks, entries: tracks.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: [] };
const playFrom = { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: tracks.map((t, index) => ({ index, uri: t.canonical_uri, title: t.title, artist: 'Sefa, Dr. Peacock', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) };
const fixtures = { '/playlists/c1': { body: detail }, '/playlists/c1/play-from': { body: playFrom } };
// (and one of 30 songs, so the page scrolls under the bar)
const many = Array.from({ length: 30 }, (_, i) => ({ ...fx.track, id: 100 + i, mbid: uri(i + 10).split('/').pop(), canonical_uri: uri(i + 10), title: `Long song ${i + 1}` }));
const manySummary = { ...fx.summary, id: 'c2', items: many.length };
const manyDetail = { summary: manySummary, playlist: { ...manySummary, items: many.map((t) => ({ uri: t.canonical_uri })) }, tracks: many, entries: many.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: [] };
const manyFixtures = { '/playlists/c2': { body: manyDetail } };

// A page whose node is there until net.drop(), then gone until net.back()
async function open(browser, width, opts = {}) {
  const { page, context, state } = await fx.create(browser, width, opts);
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  if (opts.init) await opts.init(context);
  if (opts.motion) await page.emulateMedia({ reducedMotion: 'no-preference' });
  const net = { up: true, sock: null };
  await context.routeWebSocket(/\/v1\/events/, (ws) => { if (!net.up) { ws.close(); return; } net.sock = ws; ws.send(snapshot); });
  net.drop = () => { net.up = false; if (net.sock) net.sock.close(); net.sock = null; };
  net.back = () => { net.up = true; };
  await fx.go(page, opts.path || '/album/lib-7');
  await until(() => net.sock);
  const close = context.close.bind(context);
  context.close = async () => {
    // Stop reconnect timers and settle in-flight HTTP/WebSocket route callbacks before closing the
    // context, avoiding unhandled TargetClosedError rejections when close() interrupts a retry.
    await context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await page.goto('about:blank').catch(() => {});
    await sleep(20);
    await close();
  };
  return { page, context, state, net };
}
const barShown = (page) => until(() => page.evaluate(() => { const b = document.querySelector('#connbar'); return !!b && !b.hidden && getComputedStyle(b).opacity === '1'; }), 15000);
const measure = (page) => page.evaluate(() => {
  const r = (q) => { const e = document.querySelector(q); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, h: b.height }; };
  const bar = document.querySelector('#connbar'); const main = document.querySelector('#main');
  const t = document.querySelector('#toast');
  const hit = (q) => { const e = document.querySelector(q); if (!e || !e.getClientRects().length) return 'none'; const b = e.getBoundingClientRect(); const at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2); return at && at.closest(q) ? 'it' : at && at.closest('#connbar') ? 'bar' : 'other'; };
  return {
    vw: innerWidth, over: document.documentElement.scrollWidth - innerWidth,
    hidden: bar.hidden, low: bar.classList.contains('low'), bar: r('#connbar'), player: r('.player'), topbar: r('.topbar'),
    toast: t.classList.contains('show') ? r('#toast') : null,
    pad: parseFloat(getComputedStyle(main).paddingBottom), main: r('#main'),
    search: hit('#search'), help: hit('.topbar .fb-help'),
  };
});
const near = (a, b, d = 0.6) => Math.abs(a - b) <= d;
const r0 = (n) => (n == null ? n : Math.round(n));
// The page's foot's room and what it should be: the bar's height + 8 + the panel's lift with the bar
// placed low, else the panel's lift + 8; either at most what leaves 48 px between the page's scroll
// paddings, the page's height taken from its top to the bars at the bottom (and the bottom scroll
// padding less the room itself). tabs: a tap at the top edge of the bottom tabs reaches them
const roomRead = (page, q = '#ytpanel') => page.evaluate((q) => {
  const main = document.querySelector('#main'); const cs = getComputedStyle(main);
  const room = parseFloat(document.documentElement.style.getPropertyValue('--connbar-room')) || 0;
  const tb = (e) => e.getBoundingClientRect().top;
  const shown = (e) => e && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const low = Math.min(innerHeight, ...['.player', '#bottomnav'].map((x) => document.querySelector(x)).filter(shown).map(tb));
  const sel = document.querySelector('.selbar'); const lowAll = shown(sel) ? Math.min(low, tb(sel)) : low;
  const pnl = document.querySelector(q); const lift = pnl && !pnl.hidden ? Math.max(0, lowAll - tb(pnl)) : 0;
  const mt = tb(main); const spt = parseFloat(cs.scrollPaddingTop); const spb = parseFloat(cs.scrollPaddingBottom);
  const cap = Math.max(0, low - mt - spt - (spb - room) - 48);
  const cb = document.querySelector('#connbar'); const barLow = !!cb && !cb.hidden && cb.classList.contains('low');
  const ask = barLow ? cb.offsetHeight + 8 + lift : lift > 0 ? lift + 8 : 0;
  const nav = document.querySelector('#bottomnav'); let tabs = null;
  if (shown(nav)) { const b = nav.getBoundingClientRect(); const e = document.elementFromPoint(b.left + b.width / 4, b.top + 1); tabs = !!e && !!e.closest('#bottomnav'); }
  return { room, lift, cap, barLow, ask, want: Math.min(ask, cap), spt, spb, high: low - mt, mainB: main.getBoundingClientRect().bottom, low, tabs, libnav: !!main.querySelector(':scope > .libnav') };
}, q);
// The bar's place with the YouTube panel open, and where it should be: 8 px above the panel where that is 8 px
// clear of the top bar, else 10 px from the top, clear of the panel
const placeRead = (page) => page.evaluate(() => {
  const cb = document.querySelector('#connbar'); const b = cb.getBoundingClientRect(); const low = cb.classList.contains('low');
  const panel = document.querySelector('#ytpanel').getBoundingClientRect().top; const top = document.querySelector('.topbar').getBoundingClientRect().bottom;
  const fits = panel - 8 - cb.offsetHeight >= top + 8;
  return { low, t: b.top, b: b.bottom, panel, fits, right: low === fits && (fits ? Math.abs(b.bottom - (panel - 8)) <= 0.6 : Math.abs(b.top - 10) <= 0.6 && b.bottom <= panel) };
});
// The app's next update of the bar, drawn (each second while the node is gone it writes the node status's class, then
// the bar's: a class written again counts as a change, the same text doesn't). False: none came
const nextUpdate = (page) => page.evaluate(() => new Promise((res) => {
  const mo = new MutationObserver(() => done(true)); const timer = setTimeout(() => done(false), 3000);
  const done = (came) => { mo.disconnect(); clearTimeout(timer); requestAnimationFrame(() => requestAnimationFrame(() => res(came))); };
  mo.observe(document.querySelector('#conn'), { attributes: true, attributeFilter: ['class'] });
}));

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const tag = `${width}${android ? '-android' : ''}`;
      const { page, context, net } = await open(browser, width, { mobile: true, android });
      const base = await measure(page);
      check(base.hidden && near(base.pad, 28), `${tag}: with the node there no bar shows and the page's foot is 28 px (${base.pad})`);
      // A toast first (Play with an empty queue: "The queue is empty", 8 s): above the mini player
      await page.evaluate(() => document.querySelector('#toggle').click());
      const t1 = await until(async () => { const m = await measure(page); return m.toast ? m : null; });
      check(!!t1 && near(t1.toast.b, t1.player.t - 8), `${tag}: a toast sits 8 px above the mini player (${t1 && r0(t1.toast.b)}, the mini player at ${t1 && r0(t1.player.t)})`);
      // The node drops: the bar comes, above the mini player
      net.drop();
      const low = await until(async () => { const m = await measure(page); return !m.hidden && m.low ? m : null; });
      check(!!low && low.toast && near(low.toast.b, low.bar.t - 8), `${tag}: when the node drops the toast moves 8 px above the bar (${low && low.toast && r0(low.toast.b)}, the bar at ${low && r0(low.bar.t)})`);
      const shown = await barShown(page);
      const m = await measure(page);
      check(shown && m.low, `${tag}: the node dropped and the bar shows, placed low`);
      check(near(m.bar.b, m.player.t - 8), `${tag}: the bar sits 8 px above the mini player (its bottom ${m.bar.b}, the mini player at ${m.player.t})`);
      check(near(m.bar.l, 16) && near(m.bar.r, m.vw - 16) && m.over <= 0, `${tag}: 16 px from each side, no sideways scroll (${r0(m.bar.l)}–${r0(m.bar.r)} of ${m.vw}, overflow ${m.over})`);
      check(m.bar.t >= m.topbar.b && m.search === 'it' && m.help === 'it', `${tag}: the top bar is uncovered: the search field and Help take their taps (bar from ${r0(m.bar.t)}, top bar to ${r0(m.topbar.b)}; search ${m.search}, help ${m.help})`);
      check(near(m.pad, 28 + m.bar.h + 8, 1) && m.main.b - m.pad + 28 <= m.bar.t + 1, `${tag}: the page's foot makes room for the bar: its end scrolls out from under it (padding ${m.pad} = 28 + ${m.bar.h} + 8)`);
      await page.screenshot({ path: path.join(SHOTS, `low-${tag}.png`) });
      // Now playing: no mini player, no tabs; the bar goes to the top, and comes back down on close
      await page.locator('.player').first().click({ position: { x: 120, y: 30 } });
      const np = await until(async () => { const v = await measure(page); return v.player == null && !v.low ? v : null; });
      check(!!np && near(np.bar.t, 10) && near((np.bar.l + np.bar.r) / 2, np.vw / 2, 1) && np.bar.r - np.bar.l < np.vw - 32, `${tag}: in Now playing the bar is at the top, in the middle, as before (${np && `${r0(np.bar.l)}–${r0(np.bar.r)}, top ${np.bar.t}`})`);
      check(!!np && !np.low, `${tag}: …not placed low there`);
      await page.screenshot({ path: path.join(SHOTS, `nowplaying-${tag}.png`) });
      await page.keyboard.press('Escape');
      const back = await until(async () => { const v = await measure(page); return v.player && v.low ? v : null; });
      check(!!back && near(back.bar.b, back.player.t - 8), `${tag}: Now playing closed: the bar is above the mini player again (${back && r0(back.bar.b)}, the mini player at ${back && r0(back.player.t)})`);
      // The node is back: the bar goes, a toast on screen moves back down, the foot is 28 px again
      await page.evaluate(() => document.querySelector('#toggle').click());
      const t2 = await until(async () => { const v = await measure(page); return v.toast && near(v.toast.b, v.bar.t - 8) ? v : null; });
      check(!!t2, `${tag}: a toast raised while the bar shows sits 8 px above it`);
      net.back();
      await page.evaluate(() => document.querySelector('#connretry').click());
      const up = await until(async () => { const v = await measure(page); return v.hidden ? v : null; }, 8000);
      check(!!up && up.toast && near(up.toast.b, up.player.t - 8), `${tag}: the node is back: the bar goes and the toast moves back down, 8 px above the mini player (${up && up.toast && r0(up.toast.b)}, the mini player at ${up && r0(up.player.t)})`);
      check(!!up && near(up.pad, 28) && !up.low, `${tag}: …and the page's foot is 28 px again (${up && up.pad})`);
      await context.close();
    }
    // A row's ⋯ sheet opened while the bar shows: the sheet is over the bar (it was drawn over the
    // sheet's lowest items), and a selection's bar: the connection bar goes 8 px above it
    for (const width of [360, 412]) {
      const tag = `${width}`;
      const { page, context, net } = await open(browser, width, { mobile: true, fixtures, tracks, collections: [summary], path: '/playlist/c1' });
      net.drop();
      await barShown(page);
      await page.locator('#plsongs [data-act="more"], #plsongs .srow [aria-label*="More"]').first().tap();
      const sheet = await until(() => page.evaluate(() => { const s = document.querySelector('.popover.menu.sheet:not([hidden])'); const b = document.querySelector('#connbar'); if (!s) return null; const r = b.getBoundingClientRect(); const e = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); return { over: !!e && !!e.closest('.popover.menu.sheet'), bar: !!e && !!e.closest('#connbar') }; }));
      check(!!sheet && sheet.over && !sheet.bar, `${tag}: a row's ⋯ sheet is drawn over the bar, not under it (${JSON.stringify(sheet)})`);
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !document.querySelector('.popover.menu.sheet:not([hidden])')));
      // (Play to: a sheet that comes before the bar in the page. Its button in the mini player shows
      // with a song or a speaker; here it is pressed as a key press would)
      await page.evaluate(() => document.querySelector('#zonebtn').click());
      const zp = await until(() => page.evaluate(() => { const s = document.querySelector('#zonepop:not([hidden])'); if (!s) return null; const r = document.querySelector('#connbar').getBoundingClientRect(); const z = s.getBoundingClientRect(); const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2; const e = document.elementFromPoint(x, y); return { under: z.top <= y && z.bottom >= y && z.left <= x && z.right >= x, over: !!e && !!e.closest('#zonepop'), bar: !!e && !!e.closest('#connbar') }; }));
      check(!!zp && zp.under && zp.over && !zp.bar, `${tag}: Play to's sheet is drawn over the bar, not under it (${JSON.stringify(zp)})`);
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !document.querySelector('#zonepop:not([hidden])')));
      await page.evaluate(() => document.querySelector('#toggle').click());
      check(!!(await until(async () => { const v = await measure(page); return v.toast && near(v.toast.b, v.bar.t - 8) ? v : null; })), `${tag}: a toast sits 8 px above the bar`);
      await page.click('#plsongs [data-selstart]');
      const sel = await until(async () => { const v = await page.evaluate(() => { const s = document.querySelector('.selbar'); const b = document.querySelector('#connbar'); const m = document.querySelector('#main'); if (!s) return null; return { sel: s.getBoundingClientRect().top, bar: b.getBoundingClientRect().bottom, pad: parseFloat(getComputedStyle(m).paddingBottom), spacer: parseFloat(getComputedStyle(m, '::after').height) || 0, selH: s.offsetHeight, barH: b.offsetHeight }; }); return v && near(v.bar, v.sel - 8) ? v : null; }, 3000);
      check(!!sel, `${tag}: while selecting, the bar sits 8 px above the selection's bar (${JSON.stringify(sel)})`);
      check(!!sel && near(sel.pad + sel.spacer, 28 + 14 + sel.selH + sel.barH + 8, 1), `${tag}: …and the page's foot makes room for both (${sel && (sel.pad + sel.spacer)})`);
      { const v = await measure(page); check(!!v.toast && near(v.toast.b, v.bar.t - 8), `${tag}: …and the toast on screen moved up with the bar, 8 px above it (toast ${v.toast && r0(v.toast.b)}, the bar at ${r0(v.bar.t)})`); }
      await page.keyboard.press('Escape');
      const gone = await until(async () => { const v = await measure(page); return !(await page.evaluate(() => !!document.querySelector('.selbar'))) && v.player && near(v.bar.b, v.player.t - 8) ? v : null; }, 3000);
      check(!!gone, `${tag}: selection ended: the bar is back 8 px above the mini player`);
      await context.close();
    }
    // A YouTube song playing in this browser (its panel over the mini player), or TIDAL's player: the bar
    // goes 8 px above the panel and Retry now takes its taps (the panel covered the bar and most of
    // Retry now); opened while the bar shows, the bar moves up at once; YouTube's smaller video moves it
    // with the panel's top; the panel closed, the bar is back 8 px above the mini player. ("At once":
    // the change is made just after one of the bar's once-a-second updates and read two frames later;
    // a check passes only if no update came in between, which would have placed the bar anyway)
    for (const width of [360, 412]) for (const q of ['#ytpanel', '#embedpanel']) {
      const tag = `${width} ${q === '#ytpanel' ? 'YouTube' : 'TIDAL'} panel`;
      const { page, context, net } = await open(browser, width, { mobile: true });
      // (do `act` to the panel, then read the bar two frames later: { panel top, bar, Retry now's hit, player
      // top, updated: the bar's text was set again between the act and the read })
      const after = (act) => page.evaluate(async ([q, act]) => {
        const p = document.querySelector(q); const cb = document.querySelector('#connbar');
        // (each second while the node is gone the bar writes #conn's class, then updates the bar;
        // watching #conn's class catches repeated ticks even when .connbar-text stays identical)
        let updates = 0;
        const mo = new MutationObserver(() => { updates++; }); mo.observe(document.querySelector('#conn'), { attributes: true, attributeFilter: ['class'] });
        if (act && !cb.hidden) { const end = Date.now() + 1500; while (!updates && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); }
        const before = updates;
        if (act === 'show') p.hidden = false; else if (act === 'hide') p.hidden = true; else if (act === 'min') document.querySelector('#ytmin').click();
        if (act) await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        mo.takeRecords().forEach(() => { updates++; }); mo.disconnect();
        const b = cb.getBoundingClientRect();
        const r = document.querySelector('#connretry').getBoundingClientRect(); const at = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        const pl = document.querySelector('.player'); const top = document.querySelector('.topbar').getBoundingClientRect();
        return { panel: p.hidden ? null : p.getBoundingClientRect().top, bar: b.bottom, barTop: b.top, topbar: top.bottom, player: pl && pl.getClientRects().length ? pl.getBoundingClientRect().top : null, retry: !!at && !!at.closest('#connretry'), low: cb.classList.contains('low'), updated: updates > before };
      }, [q, act]);
      const above = (v) => v.panel != null && near(v.bar, v.panel - 8) && v.retry && v.low && v.barTop >= v.topbar;
      // (a retry of the node lands at a random time and sets the text too: if one came in between, undo
      // the act and do it again, up to 3 times)
      const atOnce = async (act, undo) => { let v; for (let i = 0; i < 3; i++) { v = await after(act); if (!v.updated) return v; await after(undo); } return v; };
      await after('show');
      net.drop();
      await barShown(page);
      const a = await until(async () => { const v = await after(null); return above(v) ? v : null; }, 3000);
      check(!!a, `${tag}: the bar sits 8 px above the panel, below the top bar, and Retry now takes its taps (${JSON.stringify(a || await after(null))})`);
      await page.screenshot({ path: path.join(SHOTS, `panel-${q.slice(1)}-${width}.png`) });
      const back = await atOnce('hide', 'show');
      check(!back.updated && back.player != null && back.low && near(back.bar, back.player - 8), `${tag}: the panel closed: the bar is back 8 px above the mini player at once (${JSON.stringify(back)})`);
      const up = await atOnce('show', 'hide');
      check(!up.updated && above(up), `${tag}: the panel opened while the bar shows: the bar moves above it at once (${JSON.stringify(up)})`);
      if (q === '#ytpanel' && width === 412) {
        const small = await atOnce('min', 'min');
        check(!small.updated && small.panel > up.panel + 4 && above(small), `${tag}: YouTube's smaller video: the bar moves down with the panel's top at once (${up.panel} → ${small.panel}; ${JSON.stringify(small)})`);
      }
      await context.close();
    }
    // With a long page: the page's foot scrolled into view; the YouTube panel opened under a toast (the
    // toast follows the bar, the foot makes room for the panel, Retry now takes taps top to bottom); Now
    // playing over the panel; a mini player that grows (the panel's own open, close and smaller cases are above)
    for (const width of [360, 412]) {
      const tag = `${width}`;
      const { page, context, net } = await open(browser, width, { mobile: true, tracks: many, collections: [manySummary], fixtures: manyFixtures, path: '/playlist/c2' });
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      check(!!(await until(() => page.evaluate(() => document.querySelectorAll('#plsongs .srow').length >= 30))), `${tag}: the 30 songs are drawn`);
      const panel = (q) => page.evaluate((q) => { const e = document.querySelector(q); if (!e || e.hidden) return null; const b = e.getBoundingClientRect(); return { t: b.top, b: b.bottom }; }, q);
      const retryHit = () => page.evaluate(() => { const b = document.querySelector('#connretry').getBoundingClientRect(); const x = (b.left + b.right) / 2; return [b.top + 2, (b.top + b.bottom) / 2, b.bottom - 2].map((y) => { const e = document.elementFromPoint(x, y); return !!e && !!e.closest('#connretry'); }); });
      const above = async (q) => until(async () => { const v = await measure(page); const p = await panel(q); return p && v.low && near(v.bar.b, p.t - 8) ? { ...v, p } : null; }, 3000);
      // A control scrolled into view at the page's foot stops above the bar (scroll padding; as a
      // keyboard's focus does where the browser scrolls it only as far as needed)
      const foc = await page.evaluate(() => { const main = document.querySelector('#main'); main.scrollTop = 0; const els = [...main.querySelectorAll('a[href], button:not([disabled])')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().width); const el = els[els.length - 1]; el.scrollIntoView({ block: 'nearest' }); const b = document.querySelector('#connbar').getBoundingClientRect(); return { scrolls: main.scrollHeight > main.clientHeight + 100, el: el.getBoundingClientRect().bottom, bar: b.top, pad: parseFloat(getComputedStyle(main).scrollPaddingBottom), h: b.height }; });
      check(foc.scrolls && foc.el <= foc.bar + 0.5, `${tag}: the last control on the page, scrolled into view, stops above the bar, not under it (its bottom ${r0(foc.el)}, the bar at ${r0(foc.bar)})`);
      check(near(foc.pad, 8 + foc.h + 8, 1), `${tag}: …the page's scroll padding counts the bar (${foc.pad} = 8 + ${foc.h} + 8)`);
      await page.evaluate(() => { document.querySelector('#main').scrollTop = 0; });
      // A toast, then the YouTube panel opens (as playing a YouTube song in this browser does)
      await page.evaluate(() => document.querySelector('#toggle').click());
      await until(async () => (await measure(page)).toast);
      await page.evaluate(() => { const p = document.querySelector('#ytpanel'); document.querySelector('#yttitle').textContent = 'A video'; p.hidden = false; });
      const yt = await above('#ytpanel');
      check(!!yt, `${tag}: the YouTube panel opened: the bar sits 8 px above it (${yt && `bar ${r0(yt.bar.b)}, panel ${r0(yt.p.t)}`})`);
      const hits = await retryHit();
      check(hits.every(Boolean), `${tag}: …Retry now takes taps at its top, middle and bottom (${hits.join(', ')})`);
      check(!!yt && !!yt.toast && near(yt.toast.b, yt.bar.t - 8), `${tag}: …and the toast on screen moved 8 px above the bar (${yt && yt.toast && r0(yt.toast.b)}, the bar at ${yt && r0(yt.bar.t)})`);
      check(!!yt && yt.bar.t >= yt.topbar.b && yt.search === 'it', `${tag}: …and the top bar is still uncovered`);
      check(!!yt && near(yt.pad, 28 + yt.bar.h + 8 + (yt.player.t - yt.p.t), 1), `${tag}: …and the page's foot makes room for the bar and the panel (${yt && yt.pad} = 28 + ${yt && yt.bar.h} + 8 + ${yt && r0(yt.player.t - yt.p.t)})`);
      await page.screenshot({ path: path.join(SHOTS, `youtube-${tag}.png`) });
      // Now playing covers the panel: the bar is at the top there
      await page.locator('.player').first().click({ position: { x: 120, y: 30 } });
      const np = await until(async () => { const v = await measure(page); return v.player == null && !v.low ? v : null; });
      check(!!np && near(np.bar.t, 10), `${tag}: with the panel open, Now playing keeps the bar at the top (${np && np.bar.t})`);
      await page.keyboard.press('Escape');
      check(!!(await above('#ytpanel')), `${tag}: …and Now playing closed puts it above the panel again`);
      await page.evaluate(() => { document.querySelector('#ytpanel').hidden = true; });
      check(!!(await until(async () => { const v = await measure(page); return v.player && v.low && near(v.bar.b, v.player.t - 8) ? v : null; }, 3000)), `${tag}: the panel closed: the bar is back 8 px above the mini player`);
      // A mini player that grows (the first song's is taller): the bar moves at once, before its next update
      const grown = await page.evaluate(async () => {
        const pl = document.querySelector('.player'); const cb = document.querySelector('#connbar');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        pl.style.minHeight = `${pl.offsetHeight + 24}px`;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { bar: cb.getBoundingClientRect().bottom, player: pl.getBoundingClientRect().top };
      });
      check(near(grown.bar, grown.player - 8), `${tag}: a mini player that grows moves the bar up with it at once (bar ${r0(grown.bar)}, the mini player at ${r0(grown.player)})`);
      await context.close();
    }
    // The node there (no bar), a long page and a YouTube or TIDAL panel open over the mini player: the
    // page's foot makes room for the panel (its last song scrolled out from under it, and a control
    // scrolled into view stops above it); Now playing (its sheet covers the panel) and the panel closed
    // leave the foot at 28 px; the node dropping then counts the bar on top of the panel
    for (const width of [360, 412]) for (const q of ['#ytpanel', '#embedpanel']) {
      const tag = `${width} ${q === '#ytpanel' ? 'YouTube' : 'TIDAL'} panel, no bar`;
      const { page, context, net } = await open(browser, width, { mobile: true, tracks: many, collections: [manySummary], fixtures: manyFixtures, path: '/playlist/c2' });
      check(!!(await until(() => page.evaluate(() => document.querySelectorAll('#plsongs .srow').length >= 30))), `${tag}: the 30 songs are drawn`);
      const foot = () => page.evaluate((q) => {
        const main = document.querySelector('#main'); const p = document.querySelector(q); const pl = document.querySelector('.player');
        const cs = getComputedStyle(main); const rows = main.querySelectorAll('#plsongs .srow');
        main.scrollTop = main.scrollHeight;
        const last = [...main.querySelectorAll('a[href], button:not([disabled])')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().width).pop();
        main.scrollTop = 0; last.scrollIntoView({ block: 'nearest' });
        const lastB = last.getBoundingClientRect().bottom;
        main.scrollTop = main.scrollHeight;
        return { pad: parseFloat(cs.paddingBottom), spad: parseFloat(cs.scrollPaddingBottom), row: rows[rows.length - 1].getBoundingClientRect().bottom, ctl: lastB, panel: p.hidden ? null : p.getBoundingClientRect().top, player: pl && pl.getClientRects().length ? pl.getBoundingClientRect().top : null, hidden: document.querySelector('#connbar').hidden };
      }, q);
      const f0 = await foot();
      check(f0.hidden && near(f0.pad, 28), `${tag}: no panel: the page's foot is 28 px (${f0.pad})`);
      await page.evaluate((q) => { document.querySelector(q).hidden = false; }, q);
      const f1 = await until(async () => { const v = await foot(); return v.panel != null && near(v.pad, 28 + (v.player - v.panel) + 8, 1) ? v : null; }, 3000) || await foot();
      check(f1.hidden && near(f1.pad, 28 + (f1.player - f1.panel) + 8, 1), `${tag}: the panel opened: the page's foot makes room for it (padding ${f1.pad} = 28 + ${r0(f1.player - f1.panel)} + 8)`);
      check(f1.row <= f1.panel - 8 + 0.5, `${tag}: …the last song scrolls out from under the panel (its bottom ${r0(f1.row)}, the panel at ${r0(f1.panel)})`);
      check(f1.ctl <= f1.panel + 0.5 && near(f1.spad, 8 + (f1.player - f1.panel) + 8, 1), `${tag}: …and the last control, scrolled into view, stops above the panel (its bottom ${r0(f1.ctl)}, the panel at ${r0(f1.panel)}; scroll padding ${f1.spad})`);
      await page.screenshot({ path: path.join(SHOTS, `nobar-${q.slice(1)}-${width}.png`) });
      await page.locator('.player').first().click({ position: { x: 120, y: 30 } });
      check(!!(await until(async () => { const v = await foot(); return v.player == null && near(v.pad, 28) ? v : null; }, 3000)), `${tag}: Now playing (over the panel): no room kept for the panel`);
      await page.keyboard.press('Escape');
      check(!!(await until(async () => { const v = await foot(); return v.player != null && near(v.pad, 28 + (v.player - v.panel) + 8, 1) ? v : null; }, 3000)), `${tag}: …Now playing closed: the room is back`);
      net.drop();
      await barShown(page);
      const both = await until(() => page.evaluate((q) => { const b = document.querySelector('#connbar'); const p = document.querySelector(q).getBoundingClientRect().top; const pl = document.querySelector('.player').getBoundingClientRect().top; const pad = parseFloat(getComputedStyle(document.querySelector('#main')).paddingBottom); return b.classList.contains('low') && Math.abs(pad - (28 + b.offsetHeight + 8 + pl - p)) <= 1 ? { pad } : null; }, q), 3000);
      check(!!both, `${tag}: the node dropped: the foot makes room for the bar and the panel`);
      net.back();
      await page.evaluate(() => document.querySelector('#connretry').click());
      check(!!(await until(async () => { const v = await foot(); return v.hidden && near(v.pad, 28 + (v.player - v.panel) + 8, 1) ? v : null; }, 8000)), `${tag}: the node is back: the room for the panel stays, the bar's goes`);
      await page.evaluate((q) => { document.querySelector(q).hidden = true; }, q);
      check(!!(await until(async () => { const v = await foot(); return v.panel == null && near(v.pad, 28) ? v : null; }, 3000)), `${tag}: the panel closed: the page's foot is 28 px again`);
      await context.close();
    }
    // Short screens: 560×320 and 320×480 do not fit the bar between the YouTube panel and the top
    // bar, so it goes to the top, whole, and Retry now takes its taps; 320×568 fits and stays 8 px above the panel
    for (const [w, h] of [[560, 320], [320, 480], [320, 568]]) {
      const tag = `${w}×${h}`;
      const { page, context, net } = await open(browser, 360, { mobile: true });
      await page.setViewportSize({ width: w, height: h });
      check(!!(await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'phone'))), `${tag}: the phone layout`);
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      await page.evaluate(() => { document.querySelector('#ytpanel').hidden = false; });
      // (settled, then read once: the bar's place and the foot's room both right, and the same after the app's next
      // update. The room alone is not enough: at 560×320 it is the same before the bar leaves its place over the panel)
      const settled = await until(async () => {
        const a = await placeRead(page); const ra = await roomRead(page);
        if (!a.right || !(ra.lift > 0) || !near(ra.room, ra.want, 1)) return null;
        if (!await nextUpdate(page)) return null;
        const b = await placeRead(page); const rb = await roomRead(page);
        return b.right && a.low === b.low && near(a.t, b.t) && near(a.b, b.b) && near(ra.room, rb.room) ? b : null;
      }, 8000);
      check(!!settled, `${tag}: the YouTube panel opened: the bar's place and the page's foot are right and stay so over the app's next update`);
      const m = await measure(page);
      const hits = await page.evaluate(() => { const b = document.querySelector('#connretry').getBoundingClientRect(); const x = (b.left + b.right) / 2; return [b.top + 2, b.bottom - 2].map((y) => { const e = document.elementFromPoint(x, y); return !!e && !!e.closest('#connretry'); }); });
      const place = await placeRead(page);
      check(m.bar.t >= 0 && m.bar.b <= h && (!m.low || m.bar.t >= m.topbar.b + 7.5) && place.right && place.low === m.low, `${tag}: with the YouTube panel open the bar is whole on screen, at the top, or 8 px above the panel where it fits under the top bar (${r0(m.bar.t)}–${r0(m.bar.b)}, ${m.low ? 'low' : 'top'}; top bar to ${r0(m.topbar.b)}, panel from ${r0(place.panel)})`);
      check(hits.every(Boolean), `${tag}: …and Retry now takes its taps (${hits.join(', ')})`);
      const room = await roomRead(page);
      check(room.barLow === m.low && room.lift > 0 && near(room.room, room.want, 1) && (room.cap < 1 || room.room > 0) && room.mainB <= room.low + 0.5, `${tag}: …and the page ends at the mini player (${r0(room.mainB)}, the bars at ${r0(room.low)}); its foot's room is ${m.low ? "the bar's height + 8 + the panel's lift (the bar fits low here)" : "the panel's lift + 8"}, at most what leaves 48 px between the page's scroll paddings (${r0(room.room)}, want ${r0(room.want)}: asked ${r0(room.ask)}, lift ${r0(room.lift)}, cap ${r0(room.cap)})`);
      await page.screenshot({ path: path.join(SHOTS, `short-${w}x${h}.png`) });
      await context.close();
    }
    // The node there (no bar) on a short screen, the YouTube panel open: the page's foot's room for the
    // panel leaves 48 px between the page's scroll paddings, on a collection, while selecting and after,
    // and on Library (its chips' taller top padding), counted again when the page changes. After a
    // selection the page keeps its height: it grew past the tabs, whose top edge took no taps
    for (const [w, h] of [[560, 320], [320, 480]]) {
      const tag = `${w}×${h} YouTube panel, no bar`;
      const { page, context } = await open(browser, 360, { mobile: true, tracks: many, collections: [manySummary], fixtures: manyFixtures, path: '/playlist/c2' });
      await page.setViewportSize({ width: w, height: h });
      check(!!(await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'phone' && document.querySelectorAll('#plsongs .srow').length >= 30))), `${tag}: the phone layout, the 30 songs drawn`);
      await page.evaluate(() => { document.querySelector('#ytpanel').hidden = false; });
      const ok = (v) => v.lift > 0 && near(v.room, v.want, 1) && (v.cap < 1 || v.room > 0);
      const c1 = await until(async () => { const v = await roomRead(page); return ok(v) ? v : null; }, 3000) || await roomRead(page);
      check(ok(c1), `${tag}: a collection: the room is the panel's lift + 8, at most what leaves 48 px between the scroll paddings (${r0(c1.room)}, want ${r0(c1.want)}: lift ${r0(c1.lift)}, page ${r0(c1.high)}, scroll paddings ${c1.spt}/${c1.spb})`);
      check(c1.spt + c1.spb + 48 <= c1.high + 1 && c1.mainB <= c1.low + 0.5, `${tag}: …so the scroll paddings leave 48 px of the page (${c1.spt} + ${c1.spb} of ${r0(c1.high)}), and the page ends at the mini player (${r0(c1.mainB)}, the bars at ${r0(c1.low)})`);
      // (the last control drawn in the page (the last song's ⋯ here), focused as Tab would: scrolled
      // into view below the page's top scroll padding (a sticky header, Library's chips), not under it)
      const focusLast = (q) => page.evaluate(async (q) => {
        const main = document.querySelector('#main'); main.scrollTop = 0;
        const b = [...main.querySelectorAll(q)].filter((e) => e.getBoundingClientRect().width).pop();
        b.focus(); await new Promise((r) => setTimeout(r, 400));
        const out = { t: b.getBoundingClientRect().top, b: b.getBoundingClientRect().bottom, mt: main.getBoundingClientRect().top, spt: parseFloat(getComputedStyle(main).scrollPaddingTop), focused: document.activeElement === b };
        b.blur(); return out;
      }, q);
      const foc = await focusLast('#plsongs .srow button:not([disabled])');
      check(foc.focused && foc.t >= foc.mt + foc.spt - 1, `${tag}: …and a control focused at the page's end is scrolled into view below the sticky header (${r0(foc.t)}–${r0(foc.b)}, the page from ${r0(foc.mt)} + ${foc.spt})`);
      await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
      // (whether the selection is on is read with the room: a wait that ran out hands back both as they are)
      const selOn = () => page.evaluate(() => !!document.querySelector('.selbar, .selecting'));
      const barOn = () => page.evaluate(() => !!document.querySelector('.selbar'));
      const c2 = await until(async () => { const v = { ...(await roomRead(page)), sel: await barOn() }; return v.sel && ok(v) ? v : null; }, 3000) || { ...(await roomRead(page)), sel: await barOn() };
      check(c2.sel && ok(c2), `${tag}: while selecting (its bar there: ${c2.sel}), the selection's taller scroll padding is counted (${r0(c2.room)}, want ${r0(c2.want)}; scroll paddings ${c2.spt}/${c2.spb})`);
      await page.keyboard.press('Escape');
      const c3 = await until(async () => { const v = { ...(await roomRead(page)), sel: await selOn() }; return !v.sel && ok(v) && near(v.room, c1.room, 1) ? v : null; }, 3000) || { ...(await roomRead(page)), sel: await selOn() };
      const sel3 = c3.sel;
      check(!sel3 && ok(c3) && near(c3.room, c1.room, 1), `${tag}: selection ended (its bar gone: ${!sel3}): the room is as before it (${r0(c3.room)}, was ${r0(c1.room)}, want ${r0(c3.want)})`);
      check(c3.mainB <= c3.low + 0.5 && c3.tabs !== false, `${tag}: …the page ends at the mini player again, not over the tabs (${r0(c3.mainB)}, the bars at ${r0(c3.low)}), and the tabs' top edge takes taps (${c3.tabs})`);
      await page.screenshot({ path: path.join(SHOTS, `short-nobar-${w}x${h}.png`) });
      await page.evaluate(() => document.querySelector('.bnav[data-bnav="library"]').click());
      const c4 = await until(async () => { const v = await roomRead(page); return v.libnav && ok(v) ? v : null; }, 3000) || await roomRead(page);
      check(c4.libnav && ok(c4), `${tag}: Library (its chips' taller top scroll padding): the room is counted again (${r0(c4.room)}, want ${r0(c4.want)}; scroll paddings ${c4.spt}/${c4.spb})`);
      check(c4.spt + c4.spb + 48 <= c4.high + 1 && c4.mainB <= c4.low + 0.5, `${tag}: …so its scroll paddings leave 48 px of the page (${c4.spt} + ${c4.spb} of ${r0(c4.high)}), and the page ends at the mini player (${r0(c4.mainB)}, the bars at ${r0(c4.low)})`);
      const foc4 = await focusLast('a[href], button:not([disabled])');
      check(foc4.focused && foc4.t >= foc4.mt + foc4.spt - 1, `${tag}: …and a control focused at Library's end is scrolled into view below its chips (${r0(foc4.t)}–${r0(foc4.b)}, the page from ${r0(foc4.mt)} + ${foc4.spt})`);
      // (an album page: the room is counted again there too, and the page ends at the mini player)
      await page.evaluate(() => { history.pushState({}, '', '/album/lib-7'); dispatchEvent(new PopStateEvent('popstate')); });
      const onAlbum = () => page.evaluate(() => location.pathname === '/album/lib-7' && !document.querySelector('#main > .libnav') && !!document.querySelector('#main .srow, #main .track'));
      const c5 = await until(async () => { const v = { ...(await roomRead(page)), album: await onAlbum() }; return v.album && ok(v) ? v : null; }, 3000) || { ...(await roomRead(page)), album: await onAlbum() };
      const album5 = c5.album;
      check(album5 && ok(c5) && !c5.libnav, `${tag}: an album page (drawn, its songs listed: ${album5}): the room is counted again (${r0(c5.room)}, want ${r0(c5.want)}; scroll paddings ${c5.spt}/${c5.spb})`);
      check(c5.spt + c5.spb + 48 <= c5.high + 1 && c5.mainB <= c5.low + 0.5 && c5.tabs !== false, `${tag}: …so its scroll paddings leave 48 px of the page (${c5.spt} + ${c5.spb} of ${r0(c5.high)}), the page ends at the mini player (${r0(c5.mainB)}, the bars at ${r0(c5.low)}) and the tabs' top edge takes taps (${c5.tabs})`);
      await context.close();
    }
    // The node gone, no panel, on a short screen (a phone on its side, split screen): the bar's own
    // room at the page's foot is at most what leaves 48 px between the page's scroll paddings: the page's
    // padding was taller than the page, which reached over the mini player; while selecting (the
    // selection's taller padding with it) over the tabs too, whose top edge took no taps. (The
    // selection's own room is inside the page's scroll, so the page ends at the mini player then too)
    for (const [w, h, hs, hsFit] of [[360, 262, 316, 420], [560, 262, 322, 420]]) {
      const tag = `${w}×${h} the bar alone`;
      const { page, context, net } = await open(browser, 360, { mobile: true, tracks: many, collections: [manySummary], fixtures: manyFixtures, path: '/playlist/c2' });
      await page.setViewportSize({ width: w, height: h });
      check(!!(await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'phone' && document.querySelectorAll('#plsongs .srow').length >= 30))), `${tag}: the phone layout, the 30 songs drawn`);
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      const ok = (v) => v.barLow && v.lift === 0 && near(v.room, v.want, 1) && v.mainB <= v.low + 0.5 && v.tabs !== false;
      const say = (v) => `room ${r0(v.room)}, want ${r0(v.want)}: asked ${r0(v.ask)}, cap ${r0(v.cap)}; the page ends at ${r0(v.mainB)}, the bars at ${r0(v.low)}; tabs ${v.tabs}`;
      const d1 = await until(async () => { const v = await roomRead(page); return ok(v) ? v : null; }, 3000) || await roomRead(page);
      check(ok(d1), `${tag}: the bar is low, its room fits: the page ends at the mini player, not under it (${say(d1)})`);
      await page.screenshot({ path: path.join(SHOTS, `short-bar-${w}x${h}.png`) });
      await page.setViewportSize({ width: w, height: hs });
      await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
      // (once the selection's bar has its height in --selbar: before that its padding is not counted yet)
      const selSet = () => page.evaluate(() => { const b = document.querySelector('.selbar'); return !!b && b.offsetHeight > 0 && near(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--selbar')) || 0, b.offsetHeight); function near(a, c) { return Math.abs(a - c) <= 0.6; } });
      // (at 316 / 322 high while selecting, the connection bar doesn't fit below the top bar, so it goes to the top)
      const okTop = (v) => !v.barLow && v.lift === 0 && v.room === 0 && v.mainB <= v.low + 0.5 && v.tabs === true;
      const d2 = await until(async () => { const v = { ...(await roomRead(page)), sel: await selSet() }; return v.sel && okTop(v) ? v : null; }, 3000) || { ...(await roomRead(page)), sel: await selSet() };
      const retryTop = await page.evaluate(() => { const b = document.querySelector('#connretry').getBoundingClientRect(); const r = document.querySelector('#connbar').getBoundingClientRect(); const at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2); return { t: r.top, b: r.bottom, hit: !!at && !!at.closest('#connretry') }; });
      check(d2.sel && okTop(d2) && retryTop.t >= 0 && retryTop.b <= hs && retryTop.hit, `${w}×${hs} the bar alone: while selecting (its bar there: ${d2.sel}), the connection bar moves to the top and Retry now takes taps (${say(d2)}, bar ${r0(retryTop.t)}–${r0(retryTop.b)}, hit ${retryTop.hit})`);
      await page.screenshot({ path: path.join(SHOTS, `short-bar-select-${w}x${hs}.png`) });
      // (a touch taller: the bar fits low above the selection bar under the top bar, and its room is still capped)
      await page.setViewportSize({ width: w, height: hsFit });
      const okSel = (v) => v.barLow && v.lift === 0 && near(v.room, v.want, 1) && v.room > 0 && v.room < v.ask && v.mainB <= v.low + 0.5 && v.tabs === true;
      const d2b = await until(async () => { const v = { ...(await roomRead(page)), sel: await selSet() }; return v.sel && okSel(v) ? v : null; }, 3000) || { ...(await roomRead(page)), sel: await selSet() };
      check(d2b.sel && okSel(d2b), `${w}×${hsFit} the bar alone: while selecting, the bar fits low and the selection's taller scroll padding is counted (${say(d2b)})`);
      await page.setViewportSize({ width: w, height: hs });
      await page.keyboard.press('Escape');
      const selOn = () => page.evaluate(() => !!document.querySelector('.selbar, .selecting'));
      const d3 = await until(async () => { const v = { ...(await roomRead(page)), sel: await selOn() }; return !v.sel && ok(v) && v.room > 0 ? v : null; }, 3000) || { ...(await roomRead(page)), sel: await selOn() };
      const sel3 = d3.sel;
      check(!sel3 && ok(d3) && d3.room > 0, `${w}×${hs} the bar alone: selection ended (its bar gone: ${!sel3}): the bar's room comes back (${say(d3)})`);
      await context.close();
    }
    // 200% text while selecting on short screens (360×316, 360×360, 360×400, 360×440), with "Reconnecting…" and with
    // the longer "Node offline · retrying in 12 s" (put in by hand: it comes after 20 s): the connection bar
    // goes to the top rather than over the top bar or off screen, and does not cover All or Stop selecting.
    const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
    try {
      for (const h of [316, 360, 400, 440]) {
        const tag = `360×${h} text 200% selecting`;
        const { page, context, net } = await open(zoomed, 360, { mobile: true, tracks, collections: [summary], fixtures, path: '/playlist/c1' });
        await page.addStyleTag({ content: 'html { text-size-adjust: 200% !important; -webkit-text-size-adjust: 200% !important; }' });
        await page.setViewportSize({ width: 360, height: h });
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
        await page.waitForSelector('.selbar');
        net.drop();
        check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
        const read = (text) => page.evaluate(async (text) => {
          const cb = document.querySelector('#connbar');
          if (text && cb) { cb.querySelector('.connbar-text').textContent = text; for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r)); if (cb.querySelector('.connbar-text').textContent !== text) return 'again'; }
          const sb = document.querySelector('.selbar');
          if (!cb || cb.hidden || !sb) return null;
          const hit = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!at && (at === el || el.contains(at)); };
          const r = cb.getBoundingClientRect();
          const s = sb.getBoundingClientRect();
          const big = parseFloat(getComputedStyle(sb.querySelector('.selcount')).fontSize);
          return !cb.classList.contains('low') && r.top >= 0 && r.bottom <= innerHeight && s.top >= r.bottom && hit('#connretry') && hit('.selbar [data-sel="all"]') && hit('.selbar [data-sel="cancel"]') ? { big, cbT: r.top, cbB: r.bottom, sbT: s.top, sbB: s.bottom } : null;
        }, text);
        const z = await until(() => read(''), 3000);
        check(!!z && z.big > 24, `${tag}: connection bar stays at top without covering All/Stop selecting and Retry now takes taps (${JSON.stringify(z)})`);
        // (one reading, taken again only when the page's own text came in between)
        let z2 = 'again'; for (let i = 0; i < 20 && z2 === 'again'; i++) z2 = await read('Node offline · retrying in 12 s');
        check(!!z2 && z2 !== 'again', `${tag}: …"Node offline · retrying in 12 s" covers none of them either (${JSON.stringify(z2)})`);
        await page.screenshot({ path: path.join(SHOTS, `zoom-200-select-360x${h}.png`) });
        await context.close();
      }
      // Without selection or TIDAL at 200% text on short screens: one-line bar keeps the same height and place across retries
      for (const h of [350, 400]) {
        const tag = `360×${h} text 200% no selection`;
        const { page, context, net } = await open(zoomed, 360, { mobile: true });
        await page.addStyleTag({ content: 'html { text-size-adjust: 200% !important; -webkit-text-size-adjust: 200% !important; }' });
        await page.setViewportSize({ width: 360, height: h });
        net.drop();
        check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
        const readPair = () => page.evaluate(async () => {
          const cb = document.querySelector('#connbar'); const t = cb.querySelector('.connbar-text');
          const out = {};
          for (const txt of ['Node offline · retrying in 12 s', 'Node offline · retrying…']) {
            t.textContent = txt; window.dispatchEvent(new Event('resize'));
            for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
            if (t.textContent !== txt) return 'again';
            out[txt] = { low: cb.classList.contains('low'), h: Math.round(cb.offsetHeight) };
          }
          return out;
        });
        let p = 'again'; for (let i = 0; i < 20 && p === 'again'; i++) p = await readPair();
        const a = p && p !== 'again' ? p['Node offline · retrying in 12 s'] : null;
        const b = p && p !== 'again' ? p['Node offline · retrying…'] : null;
        check(!!a && !!b && a.low === b.low && a.h === b.h, `${tag}: retrying countdown and "retrying…" keep the same height and place (${JSON.stringify(p)})`);
        await context.close();
      }
    } finally { await zoomed.close(); }
    // TIDAL's player on a very short screen, where its head is at the top: the connection bar, up there too,
    // ends left of its Close, with the short and the long text
    for (const [w, h] of [[360, 300], [360, 280], [412, 300]]) for (const text of ['Reconnecting…', 'Node offline · retrying in 12 s']) {
      const tag = `${w}×${h} TIDAL's player, "${text}"`;
      const { page, context, net } = await open(browser, w, { mobile: true });
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => { document.querySelector('#embedtitle').textContent = 'A song with quite a long title on TIDAL'; document.querySelector('#embedpanel').hidden = false; });
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      const read = () => page.evaluate(async (text) => {
        const cb = document.querySelector('#connbar'); cb.querySelector('.connbar-text').textContent = text;
        for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r));
        if (cb.querySelector('.connbar-text').textContent !== text) return null; // (the page's own text came in between)
        const hits = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); return [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5]].map(([x, y]) => { const at = document.elementFromPoint(b.left + b.width * x, b.top + b.height * y); return !!at && (at === el || el.contains(at)); }); };
        const r = cb.getBoundingClientRect(); const c = document.querySelector('#embedclose').getBoundingClientRect();
        return { low: cb.classList.contains('low'), t: Math.round(r.top), b: Math.round(r.bottom), l: Math.round(r.left), r: Math.round(r.right), close: [Math.round(c.left), Math.round(c.top)], closeHits: hits('#embedclose'), retry: hits('#connretry') };
      }, text);
      const ok = (v) => !v.low && v.t >= 0 && v.b <= h && v.l >= 0 && v.closeHits.every(Boolean) && v.retry.every(Boolean);
      const v = await until(read, 3000);
      check(!!v && ok(v), `${tag}: the bar is whole at the top, Close and Retry now both take taps (${JSON.stringify(v)})`);
      if (text !== 'Reconnecting…') await page.screenshot({ path: path.join(SHOTS, `tidal-short-${w}x${h}.png`) });
      await context.close();
    }
    // Short / zoomed screen: when the long text doesn't fit on one line, the bar shows "Offline"
    // whole instead of clipping to a letter or two, and restores the long text once there is room. A
    // screen reader keeps the long text. Where not even "Offline" fits: the dot and Retry now.
    const WORD = `window.__word = (cb) => {
      const q = (s) => cb.querySelector(s); const el = q('.connbar-word'); const ct = q('.connbar-text'); if (!el) return { word: 'none' };
      const box = (e) => e.getBoundingClientRect(); const rg = document.createRange(); rg.selectNodeContents(el);
      const t = rg.getBoundingClientRect(); const b = box(el); const c = box(cb); const x = box(q('#connretry'));
      return {
        word: cb.classList.contains('tiny') ? 'tiny' : cb.classList.contains('short') ? 'short' : 'long', drawn: el.getClientRects().length > 0,
        whole: t.width > 20 && t.left >= b.left - 1 && t.right <= b.right + 1 && t.left > c.left && t.right <= x.left,
        read: ct.getClientRects().length > 0 && getComputedStyle(ct).visibility === 'visible' && el.getAttribute('aria-hidden') === 'true',
        cut: ct.offsetWidth > 1, btn: x.left >= c.left && x.right <= c.right,
      };
    }`;
    const saysOffline = (v) => !!v && v.word === 'short' && v.drawn && v.whole && v.read && !v.cut && v.btn;
    {
      const { page, context, net } = await open(browser, 320, {
        mobile: true, tracks: [fx.track],
        init: (ctx) => ctx.addInitScript(([q, a]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', a); }, [JSON.stringify([{ id: 1, uri: 'track:1', track_id: 1, title: fx.track.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 }]), JSON.stringify({ index: 0, id: 1, pos: 0 })]),
      });
      await page.setViewportSize({ width: 320, height: 640 });
      net.drop();
      check(!!(await barShown(page)), '320×640 Now playing: the node dropped and the bar shows');
      await page.locator('.player').first().click({ position: { x: 80, y: 30 } });
      await page.evaluate(WORD);
      const readNp = (txt) => page.evaluate(async (txt) => {
        const cb = document.querySelector('#connbar'); const ct = cb && cb.querySelector('.connbar-text');
        if (!cb || !document.body.classList.contains('np-open') || cb.classList.contains('low')) return null;
        ct.textContent = txt; window.dispatchEvent(new Event('resize'));
        for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
        if (ct.textContent !== txt) return 'again';
        const hit = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!at && (at === el || el.contains(at)); };
        return { ...window.__word(cb), close: hit('#npclose'), more: hit('#npmore'), retry: hit('#connretry') };
      }, txt);
      for (const txt of ['Reconnecting…', 'Node offline · retrying in 12 s']) {
        let v = 'again'; for (let i = 0; i < 20 && (!v || v === 'again'); i++) v = await readNp(txt);
        check(saysOffline(v) && v.close && v.more && v.retry, `320×640 Now playing ("${txt}"): shows "Offline" whole (${JSON.stringify(v)})`);
      }
      await page.screenshot({ path: path.join(SHOTS, 'short-text-320-np.png') });
      // The same with 200% text, where the bar has no room for the word either
      const zoom = await page.addStyleTag({ content: '#connbar { font-size: 26px !important; } #connbar .connbar-retry { font-size: 24px !important; }' });
      let z = 'again'; for (let i = 0; i < 20 && (!z || z === 'again'); i++) z = await readNp('Reconnecting…');
      check(!!z && z.word === 'tiny' && !z.drawn && z.read && !z.cut && z.close && z.more && z.retry && z.btn, `320×640 Now playing, 200% text: only the dot and Retry now, whole (${JSON.stringify(z)})`);
      await page.screenshot({ path: path.join(SHOTS, 'short-text-320-np-zoom.png') });
      await zoom.evaluate((el) => el.remove());
      await page.keyboard.press('Escape');
      const back = await until(async () => page.evaluate(async () => {
        const cb = document.querySelector('#connbar'); const ct = cb && cb.querySelector('.connbar-text');
        if (!cb || document.body.classList.contains('np-open') || !cb.classList.contains('low')) return null;
        ct.textContent = 'Reconnecting…'; window.dispatchEvent(new Event('resize'));
        for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
        return ct.textContent === 'Reconnecting…' && !cb.classList.contains('short') && ct.scrollWidth <= ct.clientWidth + 1 && ct.offsetWidth > 20;
      }), 3000);
      check(!!back, '320×640 back to mini player: "Reconnecting…" fits again without .short');
      await context.close();
    }
    {
      const { page, context, net } = await open(browser, 360, { mobile: true });
      await page.setViewportSize({ width: 360, height: 440 });
      await page.addStyleTag({ content: '#connbar { font-size: 26px !important; } #connbar .connbar-retry { font-size: 24px !important; }' });
      net.drop();
      check(!!(await barShown(page)), '360×440 200% text: the node dropped and the bar shows');
      await page.evaluate(WORD);
      const readZoom = (txt) => page.evaluate(async (txt) => {
        const cb = document.querySelector('#connbar'); const ct = cb && cb.querySelector('.connbar-text');
        if (!cb || cb.hidden) return null;
        ct.textContent = txt; window.dispatchEvent(new Event('resize'));
        for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
        if (ct.textContent !== txt) return 'again';
        const b = document.querySelector('#connretry').getBoundingClientRect();
        const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return { ...window.__word(cb), retry: !!at && !!at.closest('#connretry') };
      }, txt);
      for (const txt of ['Reconnecting…', 'Node offline · retrying in 12 s']) {
        let v = 'again'; for (let i = 0; i < 20 && (!v || v === 'again'); i++) v = await readZoom(txt);
        check(saysOffline(v) && v.retry, `360×440 200% text ("${txt}"): shows "Offline" whole and Retry now takes taps (${JSON.stringify(v)})`);
      }
      await page.screenshot({ path: path.join(SHOTS, 'short-text-360-zoom.png') });
      // Text so large that the word has no room here either: Retry now stays at the bar's right end
      await page.addStyleTag({ content: '#connbar { font-size: 60px !important; }' });
      let z = 'again'; for (let i = 0; i < 20 && (!z || z === 'again'); i++) z = await readZoom('Reconnecting…');
      const gap = await page.evaluate(() => { const c = document.querySelector('#connbar'); const x = document.querySelector('#connretry').getBoundingClientRect(); return { low: c.classList.contains('low'), right: Math.round(c.getBoundingClientRect().right - x.right) }; });
      check(!!z && z.word === 'tiny' && !z.drawn && z.read && z.btn && z.retry && gap.low && gap.right <= 12, `360×440, larger text yet: only the dot and Retry now, at the right (${JSON.stringify({ ...z, ...gap })})`);
      await context.close();
    }
    // TIDAL's player open and Now playing over it: while Now playing's Close is above TIDAL's panel (including
    // 360×360 and 360×375, and idle Now playing at 360×640, and 360×360 sliding in with motion), the bar stays
    // centered and Close, More/Queue, TIDAL's Close, and Retry now all take taps; when TIDAL's panel covers
    // Now playing's Close (360×300, 360×330), the bar moves left of TIDAL's Close
    {
      const tag = '360×640 idle Now playing with TIDAL';
      const { page, context, net } = await open(browser, 360, { mobile: true });
      await page.setViewportSize({ width: 360, height: 640 });
      await page.evaluate(() => { document.querySelector('#embedpanel').hidden = false; });
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      await page.locator('.player').first().click({ position: { x: 80, y: 30 } });
      const v = await until(() => page.evaluate(async () => {
        const cb = document.querySelector('#connbar'); const el = document.querySelector('#npclose'); const q = document.querySelector('#npq');
        if (!el || !q || !document.body.classList.contains('np-open') || cb.classList.contains('low')) return null;
        const txt = 'Reconnecting…';
        cb.querySelector('.connbar-text').textContent = txt;
        window.dispatchEvent(new Event('resize'));
        for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
        if (cb.querySelector('.connbar-text').textContent !== txt) return null;
        const hits = (sel) => { const node = document.querySelector(sel); const b = node.getBoundingClientRect(); return [0.1, 0.5, 0.9].map((fx) => { const at = document.elementFromPoint(b.left + b.width * fx, b.top + b.height / 2); return !!at && (at === node || node.contains(at)); }); };
        const r = cb.getBoundingClientRect();
        return { mid: Math.abs((r.left + r.right) / 2 - innerWidth / 2) <= 1, embedLeft: cb.classList.contains('embed-left'), closeHits: hits('#npclose'), embedCloseHits: hits('#embedclose'), retryHits: hits('#connretry') };
      }), 4000);
      check(!!v && v.mid && !v.embedLeft && v.closeHits.every(Boolean) && v.embedCloseHits.every(Boolean) && v.retryHits.every(Boolean), `${tag}: the bar stays centered and Close, TIDAL Close, and Retry now all take taps (${JSON.stringify(v)})`);
      await context.close();
    }
    for (const [w, h, motion] of [[360, 640, false], [412, 640, false], [360, 360, false], [360, 360, true], [360, 375, false]]) {
      const tag = `${w}×${h}${motion ? ' with motion' : ''} TIDAL's player under Now playing`;
      const { page, context, net } = await open(browser, w, {
        mobile: true, motion, tracks: [fx.track],
        init: (ctx) => ctx.addInitScript(([q, a]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', a); }, [JSON.stringify([{ id: 1, uri: 'track:1', track_id: 1, title: fx.track.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 }]), JSON.stringify({ index: 0, id: 1, pos: 0 })]),
      });
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => { document.querySelector('#embedpanel').hidden = false; });
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      if (!motion) await page.locator('.player').first().click({ position: { x: 120, y: 30 } });
      else {
        // (pressed and read in one step: the sheet has only begun to slide in)
        const early = await page.evaluate(() => {
          const cb = document.querySelector('#connbar');
          const b = document.querySelector('.player').getBoundingClientRect(); document.elementFromPoint(b.left + 120, b.top + 30).click();
          return { open: document.body.classList.contains('np-open'), low: cb.classList.contains('low'), embedLeft: cb.classList.contains('embed-left'), npTop: document.getElementById('nowplaying').getBoundingClientRect().top };
        });
        check(early.open && early.npTop > 0 && !early.low && !early.embedLeft, `${tag}: during slide-in (overlay top ${Math.round(early.npTop)}), the bar stays centered without embed-left (${JSON.stringify(early)})`);
      }
      const read = () => page.evaluate(async () => {
        const cb = document.querySelector('#connbar'); const el = document.querySelector('#npclose'); const mr = document.querySelector('#npmore');
        if (!el || !mr || !document.body.classList.contains('np-open') || cb.classList.contains('low')) return null;
        const txt = 'Node offline · retrying in 12 s';
        cb.querySelector('.connbar-text').textContent = txt;
        window.dispatchEvent(new Event('resize'));
        for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r));
        if (cb.querySelector('.connbar-text').textContent !== txt) return null;
        const hits = (q) => { const node = document.querySelector(q); const b = node.getBoundingClientRect(); return [0.1, 0.5, 0.9].map((fx) => { const at = document.elementFromPoint(b.left + b.width * fx, b.top + b.height / 2); return !!at && (at === node || node.contains(at)); }); };
        const r = cb.getBoundingClientRect();
        return { l: Math.round(r.left), r: Math.round(r.right), mid: Math.abs((r.left + r.right) / 2 - innerWidth / 2) <= 1, closeHits: hits('#npclose'), moreHits: hits('#npmore'), embedCloseHits: hits('#embedclose'), retryHits: hits('#connretry') };
      });
      const v = await until(read, 4000);
      check(!!v && v.mid && v.closeHits.every(Boolean) && v.moreHits.every(Boolean) && v.embedCloseHits.every(Boolean) && v.retryHits.every(Boolean), `${tag}: the bar stays in the middle and Close, More, TIDAL Close, and Retry now all take taps (${JSON.stringify(v)})`);
      await context.close();
    }
    // Near the overlap boundary (360×355, 360×360 with coarse touch targets): #embedclose's 48 px reach
    // (6 px outside its 36 px box) stays clear of #connbar / #connretry's touch reach, with the default
    // text and with the bar as wide as it may get (whatever the font). Without TIDAL's player it may be wider
    for (const [w, h, tidal] of [[360, 355, true], [360, 360, true], [360, 640, false]]) for (const [txt, full] of tidal ? [['Reconnecting…', false], ['Wait', true]] : [['Wait', true]]) {
      const tag = `${w}×${h} coarse touch ("${txt}"${full ? ', widest bar' : ''}) ${tidal ? 'TIDAL under' : 'no TIDAL under'} Now playing`;
      const { page, context, net } = await open(browser, w, {
        mobile: true, touch: true, tracks: [fx.track],
        init: (ctx) => ctx.addInitScript(([q, a]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', a); }, [JSON.stringify([{ id: 1, uri: 'track:1', track_id: 1, title: fx.track.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 }]), JSON.stringify({ index: 0, id: 1, pos: 0 })]),
      });
      await page.setViewportSize({ width: w, height: h });
      if (tidal) await page.evaluate(() => { document.querySelector('#embedpanel').hidden = false; });
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      await page.locator('.player').first().click({ position: { x: 120, y: 30 } });
      if (full) await page.evaluate(() => { document.querySelector('#connbar').style.width = '100vw'; });
      const v = await until(() => page.evaluate(async (txt) => {
        const cb = document.querySelector('#connbar');
        if (!document.body.classList.contains('np-open') || cb.classList.contains('low')) return null;
        cb.querySelector('.connbar-text').textContent = txt;
        window.dispatchEvent(new Event('resize'));
        for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r));
        if (cb.querySelector('.connbar-text').textContent !== txt) return null;
        const hits = (sel) => { const el = document.querySelector(sel); const b = el.getBoundingClientRect(); return [0.1, 0.5, 0.9].map((fx) => { const at = document.elementFromPoint(b.left + b.width * fx, b.top + b.height / 2); return !!at && (at === el || el.contains(at)); }); };
        const ec = document.querySelector('#embedclose'); const eb = ec.getBoundingClientRect();
        const ecReach = [[eb.left - 5, eb.top + eb.height / 2], [eb.right + 5, eb.top + eb.height / 2], [eb.left + eb.width / 2, eb.top - 5], [eb.left + eb.width / 2, eb.bottom + 5], [eb.left - 5, eb.top - 5]]
          .every(([x, y]) => { const at = document.elementFromPoint(x, y); return !!at && (at === ec || ec.contains(at)); });
        const rt = document.querySelector('#connretry'); const rb = rt.getBoundingClientRect();
        const retryReach = [[rb.left - 5, rb.top + rb.height / 2], [rb.right + 5, rb.top + rb.height / 2], [rb.left + rb.width / 2, rb.top - 7], [rb.left + rb.width / 2, rb.bottom + 7]]
          .every(([x, y]) => { const at = document.elementFromPoint(x, y); return !!at && (at === rt || rt.contains(at)); });
        const r = cb.getBoundingClientRect(); const short = cb.classList.contains('short');
        if (document.querySelector('#embedpanel').hidden) return { l: Math.round(r.left), r: Math.round(r.right), short, ncHits: hits('#npclose'), retryReach };
        return { l: Math.round(r.left), r: Math.round(r.right), short, clearOfClose: r.right <= eb.left - 6, embedLeft: cb.classList.contains('embed-left'), ecReach, ncHits: hits('#npclose'), retryReach };
      }, txt), 4000);
      if (full) check(!!v && !v.short && v.r === w - (tidal ? 72 : 66), `${tag}: the bar is as wide as it may get (${JSON.stringify(v)})`);
      if (!tidal) { check(!!v && v.ncHits.every(Boolean) && v.retryReach, `${tag}: Close and Retry now take taps`); await context.close(); continue; }
      check(!!v && !v.embedLeft && v.clearOfClose && v.ecReach && v.ncHits.every(Boolean) && v.retryReach, `${tag}: centered connbar leaves #embedclose 48 px reach, #npclose, and #connretry clear (${JSON.stringify(v)})`);
      await context.close();
    }
    for (const [w, h] of [[360, 300], [360, 330]]) {
      const tag = `${w}×${h} TIDAL under Now playing`;
      const { page, context, net } = await open(browser, w, { mobile: true });
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => { document.querySelector('#embedpanel').hidden = false; });
      net.drop();
      check(!!(await barShown(page)), `${tag}: the node dropped and the bar shows`);
      // Stop the 1 s paint timer before opening Now playing so we verify first-open placement without any timer or resize tick
      await page.evaluate(() => { const hi = setInterval(() => {}, 1e6); for (let i = 1; i <= hi; i++) clearInterval(i); });
      await page.locator('.player').first().click({ position: { x: 120, y: 30 } });
      const read = (txt) => page.evaluate(async (txt) => {
        const cb = document.querySelector('#connbar');
        if (!document.body.classList.contains('np-open') || cb.classList.contains('low')) return null;
        if (txt) { cb.querySelector('.connbar-text').textContent = txt; window.dispatchEvent(new Event('resize')); }
        for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r));
        const hits = (q) => { const node = document.querySelector(q); const b = node.getBoundingClientRect(); return [0.1, 0.5, 0.9].map((fx) => { const at = document.elementFromPoint(b.left + b.width * fx, b.top + b.height / 2); return !!at && (at === node || node.contains(at)); }); };
        const r = cb.getBoundingClientRect();
        return { l: Math.round(r.left), r: Math.round(r.right), closeHits: hits('#embedclose'), retryHits: hits('#connretry') };
      }, txt);
      const first = await until(() => read(null), 4000);
      check(!!first && first.l === 16 && first.closeHits.every(Boolean) && first.retryHits.every(Boolean), `${tag}: on first open (no resize/tick), the bar takes its left place clear of TIDAL Close (${JSON.stringify(first)})`);
      const v = await until(() => read('Node offline · retrying in 12 s'), 4000);
      check(!!v && v.l === 16 && v.closeHits.every(Boolean) && v.retryHits.every(Boolean), `${tag}: with retrying text, the bar keeps its left place, and TIDAL Close and Retry now both take taps (${JSON.stringify(v)})`);
      await context.close();
    }
    // The node there (no bar): a toast on screen moves up with a mini player that grows
    {
      const { page, context } = await open(browser, 360, { mobile: true });
      await page.evaluate(() => document.querySelector('#toggle').click());
      const t0 = await until(async () => { const v = await measure(page); return v.toast && near(v.toast.b, v.player.t - 8) ? v : null; });
      check(!!t0 && t0.hidden, '360: a toast 8 px above the mini player, no bar');
      const g = await page.evaluate(async () => {
        const pl = document.querySelector('.player');
        pl.style.minHeight = `${pl.offsetHeight + 24}px`;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { toast: document.querySelector('#toast').getBoundingClientRect().bottom, player: pl.getBoundingClientRect().top };
      });
      check(near(g.toast, g.player - 8), `360: the mini player grew: the toast moved up with it at once (toast ${r0(g.toast)}, the mini player at ${r0(g.player)})`);
      await context.close();
    }
    // With motion: the fade-in plays once, not again each second while the node stays gone, nor when
    // Now playing moves it to the top and back. Before it shows, a toast stays put.
    {
      const { page, context, net } = await open(browser, 360, { mobile: true, motion: true });
      const opacity = () => page.evaluate(() => getComputedStyle(document.querySelector('#connbar')).opacity);
      const watch = async (ms) => { const seen = []; for (let i = 0; i < ms / 100; i++) { seen.push(await opacity()); await sleep(100); } return seen; };
      await page.evaluate(() => document.querySelector('#toggle').click());
      await until(async () => (await measure(page)).toast);
      await sleep(500); // (its own slide up is done)
      const t0 = await measure(page);
      net.drop();
      await until(() => page.evaluate(() => !document.querySelector('#connbar').hidden));
      await sleep(600);
      const wait = await measure(page);
      check(await opacity() === '0' && !!t0.toast && wait.toast && near(wait.toast.b, t0.toast.b) && near(wait.pad, 28), `360 with motion: during the bar's 2 s wait the toast stays put and the page's foot is unchanged (toast ${wait.toast && r0(wait.toast.b)} was ${t0 && r0(t0.toast.b)}, foot ${wait.pad})`);
      const shown = await barShown(page);
      check(!!shown, '360 with motion: the bar fades in and shows');
      const shownM = await measure(page);
      check(near(shownM.pad, 28 + shownM.bar.h + 8, 1), `360 with motion: once it shows the page's foot makes room (${shownM.pad})`);
      const seen = await watch(3000);
      check(seen.every((o) => o === '1'), `360 with motion: over 3 s of updates it stays shown, its fade-in not started again (${[...new Set(seen)].join(', ')})`);
      await page.locator('.player').first().click({ position: { x: 120, y: 30 } });
      check(!!(await until(async () => !(await measure(page)).low)), '360 with motion: Now playing opened and the bar went to the top');
      const npSeen = await watch(1500);
      check(npSeen.every((o) => o === '1'), `360 with motion: Now playing moves it to the top without fading it out and in again (${[...new Set(npSeen)].join(', ')})`);
      await page.keyboard.press('Escape');
      check(!!(await until(async () => (await measure(page)).low)), '360 with motion: Now playing closed and the bar came back down');
      const backSeen = await watch(1500);
      check(backSeen.every((o) => o === '1'), `360 with motion: …nor back down when Now playing closes (${[...new Set(backSeen)].join(', ')})`);
      await context.close();
    }
    // A phone page turned wide: at the top at once, its own height
    {
      const { page, context, net } = await open(browser, 360, { mobile: true });
      net.drop();
      await barShown(page);
      await page.setViewportSize({ width: 1280, height: 900 });
      await until(() => page.evaluate(() => document.documentElement.dataset.shell !== 'phone'));
      const m = await measure(page);
      check(!m.low && near(m.bar.t, 10) && m.bar.h < 60, `360 → 1280: the bar is at the top at once, its own height (top ${m.bar.t}, ${r0(m.bar.h)} px tall)`);
      check(!(await page.evaluate(() => document.documentElement.style.getPropertyValue('--connbar-room'))), "360 → 1280: the page's foot has no bar room left");
      await context.close();
    }
    // A desktop window: at the top in the middle, the page's foot unchanged
    {
      const { page, context, net } = await open(browser, 1280, {});
      const padBefore = (await measure(page)).pad;
      net.drop();
      const shown = await barShown(page);
      const m = await measure(page);
      check(!!shown && !m.low && near(m.bar.t, 10) && near((m.bar.l + m.bar.r) / 2, m.vw / 2, 1), `1280: the bar is at the top, in the middle (${r0(m.bar.l)}–${r0(m.bar.r)}, top ${m.bar.t})`);
      check(near(m.pad, padBefore), `1280: the page's foot is unchanged (${padBefore} → ${m.pad})`);
      await context.close();
    }
    // 740×360 landscape phone (automatic phone layout, no Layout › Phone): when scrolled so the sticky Play bar
    // shows and Select is open, the connection bar moves to the top instead of lying over the Play bar
    {
      const tag = '740×360 landscape Select + sticky Play bar';
      const { page, context, net } = await open(browser, 740, { mobile: true, touch: true, tracks: many, collections: [manySummary], fixtures: manyFixtures, path: '/playlist/c2' });
      await page.setViewportSize({ width: 740, height: 360 });
      check(!!(await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'phone' && document.querySelectorAll('#plsongs .srow').length >= 30))), `${tag}: phone layout with 30 songs`);
      await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
      await page.waitForSelector('.selbar');
      await page.evaluate(() => { document.querySelector('#main').scrollTop = 500; });
      await until(() => page.evaluate(() => { const s = document.querySelector('.stickyhead'); return s && !s.hidden; }), 3000);
      net.drop();
      check(!!(await barShown(page)), `${tag}: node dropped and connection bar shows`);
      const readState = () => page.evaluate(() => {
        const hit = (q) => { const el = document.querySelector(q); if (!el || !el.getClientRects().length) return false; const b = el.getBoundingClientRect(); const at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2); return !!at && (at === el || el.contains(at)); };
        const box = (q) => { const el = document.querySelector(q); if (!el || !el.getClientRects().length) return null; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom) }; };
        const cb = document.querySelector('#connbar');
        return { low: cb.classList.contains('low'), cb: box('#connbar'), sticky: box('.stickyhead'), sel: box('.selbar'), playHit: hit('.stickyhead [data-sticky-play]'), retryHit: hit('#connretry'), allHit: hit('.selbar [data-sel="all"]'), cancelHit: hit('.selbar [data-sel="cancel"]') };
      });
      const st1 = await until(async () => { const v = await readState(); return v.sticky && !v.low ? v : null; }, 3000) || await readState();
      check(!st1.low && st1.cb && st1.sticky && st1.cb.b <= st1.sticky.t && st1.playHit && st1.retryHit && st1.allHit && st1.cancelHit, `${tag}: connection bar stays at top clear of sticky Play bar (${JSON.stringify(st1)})`);
      await page.screenshot({ path: path.join(SHOTS, 'landscape-740x360-sticky-select.png') });
      // Scroll without waiting for the 1 s connection-bar tick (as atOnce above): IntersectionObserver toggling
      // .stickyhead must call placeConnbar() immediately so the bar never covers or lingers past the Play bar.
      const scrollAtOnce = async (to, undo, wantHidden) => {
        const step = (y, wh) => page.evaluate(async ([y, wh]) => {
          const main = document.querySelector('#main'); const sh = document.querySelector('.stickyhead'); const cb = document.querySelector('#connbar');
          let updates = 0; const mo = new MutationObserver(() => { updates++; });
          mo.observe(document.querySelector('#conn'), { attributes: true, attributeFilter: ['class'] });
          const waitTick = Date.now() + 1500;
          while (!updates && Date.now() < waitTick) await new Promise((r) => setTimeout(r, 10));
          const before = updates;
          main.scrollTop = y;
          const waitSh = Date.now() + 500;
          while (sh.hidden !== wh && Date.now() < waitSh) await new Promise((r) => requestAnimationFrame(r));
          for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
          mo.takeRecords().forEach(() => { updates++; }); mo.disconnect();
          const hit = (q) => { const el = document.querySelector(q); if (!el || !el.getClientRects().length) return false; const b = el.getBoundingClientRect(); const at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2); return !!at && (at === el || el.contains(at)); };
          const box = (q) => { const el = document.querySelector(q); if (!el || !el.getClientRects().length) return null; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom) }; };
          return { updated: updates > before, hidden: sh.hidden, low: cb.classList.contains('low'), cb: box('#connbar'), sticky: box('.stickyhead'), sel: box('.selbar'), playHit: hit('.stickyhead [data-sticky-play]'), retryHit: hit('#connretry') };
        }, [y, wh]);
        let v;
        for (let i = 0; i < 3; i++) {
          v = await step(to, wantHidden);
          if (!v.updated) return v;
          await step(undo, !wantHidden);
        }
        return v;
      };
      const st2 = await scrollAtOnce(0, 500, true);
      check(!st2.updated && st2.hidden && !st2.sticky && st2.low && st2.cb && st2.sel && st2.cb.b <= st2.sel.t, `${tag}: scroll back up -> connection bar moves low above selection bar at once (${JSON.stringify(st2)})`);
      const st3 = await scrollAtOnce(500, 0, false);
      check(!st3.updated && !st3.hidden && !!st3.sticky && !st3.low && st3.playHit && st3.retryHit, `${tag}: scroll down again -> connection bar leaves sticky Play bar clear at once (${JSON.stringify(st3)})`);
      await context.close();
    }
    // 740×360 landscape phone on Library Bookmarks (/favourites, sticky .libnav) with Select open: connection bar moves to top
    {
      const tag = '740×360 landscape Bookmarks Select + libnav';
      const favBody = { uris: many.map((t) => t.canonical_uri), tracks: many, albums: [], artists: [], other: [] };
      const { page, context, net } = await open(browser, 740, { mobile: true, touch: true, tracks: many, fixtures: { '/bookmarks': { body: favBody }, '/favourites': { body: favBody } }, path: '/favourites' });
      await page.setViewportSize({ width: 740, height: 360 });
      await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'phone' && !!document.querySelector('#main > .libnav') && !!document.querySelector('#favsongs [data-selstart]')), 3000);
      await page.evaluate(() => document.querySelector('#favsongs [data-selstart]').click());
      await page.waitForSelector('.selbar');
      net.drop();
      check(!!(await barShown(page)), `${tag}: node dropped and connection bar shows`);
      const lib = await until(async () => {
        const v = await page.evaluate(() => {
          const cb = document.querySelector('#connbar'); const ln = document.querySelector('#main > .libnav');
          const b = cb.getBoundingClientRect(); const l = ln.getBoundingClientRect();
          const r = document.querySelector('#connretry').getBoundingClientRect();
          const at = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
          return { low: cb.classList.contains('low'), cbB: Math.round(b.bottom), lnT: Math.round(l.top), retryHit: !!at && !!at.closest('#connretry') };
        });
        return !v.low ? v : null;
      }, 3000) || await page.evaluate(() => ({ low: document.querySelector('#connbar').classList.contains('low') }));
      check(!lib.low && lib.cbB <= lib.lnT && lib.retryHit, `${tag}: connection bar moves to top clear of sticky Library chips (${JSON.stringify(lib)})`);
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
