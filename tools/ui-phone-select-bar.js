// Select on a song list (a playlist here). On a phone: the rows hide the source chip's "finding"
// placeholder as well as the chip, so nothing spins beside the ticks while the sources load, and
// Select stays on when they come; every button on the selection bar is a 44 px tap; the page scrolls
// on past the bar, so the last songs and the end of the page come out from under it and the last
// song can be ticked; Stop selecting puts the page's end back. The desktop page scrolls past its
// bar too. Nothing runs past the screen.
// The phone's bar is two rows, not three (at 360 px it was 170 px tall): the count, All and Stop
// selecting on top, the actions below side by side, each an icon over a short word whole (Queue,
// Collection, Tag), the button's name still the whole label (Add to queue, Tag…). While selecting, Select
// looks pressed (as Share does), and looks as before once selecting ends; in forced colours (Windows contrast
// themes) its keyboard ring still shows while it is pressed. On a desktop it is one row
// with the whole labels (the short words where the window is too narrow for them). With Android's font size at 130–200 % every button stays on the screen
// (the actions may take a third row). A tap just inside any button's edge is that button's, not a
// neighbour's (Stop selecting's reach took All's edge, a wrapped Remove's the action's above it). In a
// desktop window the bar stays over the page, off the sidebar.
// Real candidate assets, isolated responses: node tools/ui-phone-select-bar.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-select-bar-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// Fourteen songs, more than a phone screen holds.
const uri = (n) => `https://musicbrainz.org/recording/00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const tracks = Array.from({ length: 14 }, (_, i) => i + 1).map((id) => ({ ...fx.track, id, mbid: uri(id).split('/').pop(), canonical_uri: uri(id), title: `Song ${id}` }));
const summary = { ...fx.summary, items: tracks.length };
const detail = { summary, playlist: { ...summary, items: tracks.map((t) => ({ uri: t.canonical_uri })) }, tracks, entries: tracks.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: [] };
// (where each song plays, under the list's own uris as the node answers them)
const playFrom = { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: tracks.map((t, index) => ({ index, uri: t.canonical_uri, title: t.title, artist: 'Sefa, Dr. Peacock', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) };
const fixtures = { '/playlists/c1': { body: detail }, '/playlists/c1/play-from': { body: playFrom } };

// The bar's layout: its rows (by the middle of each control), its height, its horizontal middle vs
// the page's middle, whether each action's icon sits above its word, the words each action shows
// and whether any is cut short, and each button's name as a screen reader reads it.
const layout = (page) => page.evaluate(() => {
  const bar = document.querySelector('.selbar'); const r = bar.getBoundingClientRect();
  const main = document.querySelector('#main').getBoundingClientRect();
  const parts = [bar.querySelector('.selcount'), ...bar.querySelectorAll('button')].filter((e) => e.getClientRects().length);
  const key = (e) => e.matches('.selcount') ? 'count' : e.dataset.sel;
  const rows = [];
  for (const e of parts) { const b = e.getBoundingClientRect(); const mid = (b.top + b.bottom) / 2; let row = rows.find((x) => Math.abs(x.mid - mid) < 4); if (!row) rows.push(row = { mid, keys: [] }); row.keys.push(key(e)); }
  rows.sort((a, b) => a.mid - b.mid);
  const acts = [...bar.querySelectorAll('button[data-sel]')].filter((b) => !['all', 'cancel'].includes(b.dataset.sel) && b.getClientRects().length);
  const cut = acts.flatMap((b) => [...b.querySelectorAll('span')].filter((s) => s.getClientRects().length && s.scrollWidth > s.clientWidth + 0.5).map(() => b.dataset.sel));
  const icons = acts.map((b) => { const ic = b.querySelector('.ic'); const sp = [...b.querySelectorAll('span')].find((s) => s.getClientRects().length); const ib = ic && ic.getClientRects().length ? ic.getBoundingClientRect() : null; const sb = sp ? sp.getBoundingClientRect() : null; return { k: b.dataset.sel, ok: !!ib && !!sb && ib.width > 0 && ib.height > 0 && ib.bottom <= sb.top + 0.5 }; });
  return { h: r.height, barMid: (r.left + r.right) / 2, pageMid: (main.left + main.right) / 2, rows: rows.map((x) => x.keys), shows: Object.fromEntries(acts.map((b) => [b.dataset.sel, b.innerText.trim()])), cut, icons };
});
const names = async (page) => { const out = {}; for (const [k, n] of [['queue', 'Add to queue'], ['playlist', 'Add to collection…'], ['tag', 'Tag…']]) out[k] = await page.getByRole('button', { name: n, exact: true }).and(page.locator(`.selbar [data-sel="${k}"]`)).count(); return out; };
const ACTS = ['play', 'queue', 'playlist', 'tag', 'remove'];
// Select's look: its background, border and words' colours, and whether it says it is pressed
const selLook = (page) => page.evaluate(() => { const b = document.querySelector('#plsongs [data-selstart]'); const s = getComputedStyle(b); return { pressed: b.getAttribute('aria-pressed'), bg: s.backgroundColor, border: s.borderTopColor, color: s.color }; });
const clear = (c) => /^rgba\(\d+, \d+, \d+, 0\)$|^transparent$/.test(c);
// Wait for ResizeObserver -> fitEmbed() to record visible panel heights (--embed-h / --yt-head)
// and for two animation frames so CSS calc() placement settles before measuring.
const waitEmbedFit = async (page, { yt = false, td = false, sel = true } = {}) => {
  await page.waitForFunction(({ yt, td, sel }) => {
    const s = document.documentElement.style;
    if (sel && !(parseFloat(s.getPropertyValue('--selbar')) > 0)) return false;
    if (td) {
      const p = document.querySelector('#embedpanel');
      if (!p || p.hidden || p.offsetHeight <= 0) return false;
      if (!(Math.abs(parseFloat(s.getPropertyValue('--embed-h')) - p.offsetHeight) < 1)) return false;
    }
    if (yt) {
      const y = document.querySelector('#ytpanel');
      const yh = document.querySelector('#ytpanel .embedhead');
      if (!y || y.hidden || !yh || yh.offsetHeight <= 0) return false;
      if (!(Math.abs(parseFloat(s.getPropertyValue('--yt-head')) - yh.offsetHeight) < 1)) return false;
    }
    return true;
  }, { yt, td, sel }, { timeout: 5000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
};
// Where a tap 1 px inside each edge of each button (in the middle of that edge) lands on another one
const stolen = (page) => page.evaluate(() => [...document.querySelectorAll('.selbar button')].filter((b) => b.getClientRects().length).flatMap((b) => { const r = b.getBoundingClientRect(); const x = (r.left + r.right) / 2; const y = (r.top + r.bottom) / 2; return [['top', x, r.top + 1], ['bottom', x, r.bottom - 1], ['left', r.left + 1, y], ['right', r.right - 1, y]].map(([side, px, py]) => { const e = document.elementFromPoint(px, py); const at = e && e.closest('button'); return at === b ? '' : `${b.dataset.sel}'s ${side} → ${at ? at.dataset.sel || 'another button' : e ? e.className || e.tagName : 'nothing'}`; }).filter(Boolean); }));

// Scroll the page to its end (at once, not smoothly) and measure the bar and what is under it.
const atEnd = (page) => page.evaluate(() => {
  const m = document.querySelector('#main'); m.scrollTo({ top: m.scrollHeight, behavior: 'instant' });
  const bar = document.querySelector('.selbar'); const top = bar ? bar.getBoundingClientRect().top : Infinity;
  const rows = [...document.querySelectorAll('#plsongs .srow')]; const last = rows[rows.length - 1];
  const box = last.querySelector('.selbox input'); const b = box && box.getBoundingClientRect();
  const hit = b && document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
  return { barTop: top, end: m.lastElementChild.getBoundingClientRect().bottom, lastRow: last.getBoundingClientRect().bottom, boxOwn: !!hit && (hit === box || hit.closest('.selbox') === box.closest('.selbox')), pad: parseFloat(getComputedStyle(m).paddingBottom) };
});

async function phone(browser, width, android) {
  const at = `${width}${android ? ' Android' : ''}`;
  const { context, page, state } = await fx.create(browser, width, { mobile: true, fixtures, tracks, collections: [summary] });
  try {
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    // The services don't answer until the test has looked at the rows in Select.
    let release; const held = new Promise((r) => { release = r; });
    await context.route('**/v1/playlists/c1/play-from', async (r) => { await Promise.race([held, new Promise((res) => setTimeout(res, 10000))]); await r.fallback().catch(() => {}); });
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plsongs .srcchip.wait');
    const pad0 = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#main')).paddingBottom));
    const look0 = await selLook(page);
    await page.click('#plsongs [data-selstart]');
    await page.waitForSelector('.selbar');
    await page.mouse.move(0, 0);
    await page.waitForTimeout(150);
    const look1 = await selLook(page);
    check(look0.pressed === 'false' && clear(look0.bg) && look1.pressed === 'true' && !clear(look1.bg) && !clear(look1.border) && look1.color !== look0.color, `${at}: while selecting, Select looks pressed (${JSON.stringify(look0)} → ${JSON.stringify(look1)})`);
    const spinning = await page.evaluate(() => [...document.querySelectorAll('#plsongs .srow .srcchip.wait')].filter((c) => c.getClientRects().length).length);
    check(spinning === 0, `${at}: in Select, no row shows the "finding" placeholder while the sources load (${spinning} shown)`);
    await page.screenshot({ path: path.join(SHOTS, `select-loading-${width}${android ? '-android' : ''}.png`) });
    // (the sources' answer redraws the page in place: Select stays on, its chips stay hidden)
    release();
    await page.waitForSelector('#plsongs [data-psrc]', { state: 'attached' });
    await page.waitForTimeout(150);
    const kept = await page.evaluate(() => !!document.querySelector('.selbar') && !!document.querySelector('#plsongs .selbox input'));
    check(kept, `${at}: Select stays on when the sources come`);
    const btns = await page.evaluate(() => [...document.querySelectorAll('.selbar button')].map((b) => { const r = b.getBoundingClientRect(); return { name: b.getAttribute('aria-label') || b.innerText.trim(), w: r.width, h: r.height }; }));
    check(btns.length >= 6, `${at}: the bar has its buttons (${btns.length})`);
    for (const b of btns) check(b.w >= 44 && b.h >= 44, `${at}: bar button "${b.name}" is a 44 px tap (${b.w.toFixed(0)}×${b.h.toFixed(0)})`);
    const end = await atEnd(page);
    check(end.end <= end.barTop, `${at}: at the end of the page, the page's end is above the bar (ends ${end.end.toFixed(0)}, bar ${end.barTop.toFixed(0)})`);
    check(end.lastRow <= end.barTop && end.boxOwn, `${at}: the last song is clear of the bar and its tick box takes a tap (row ends ${end.lastRow.toFixed(0)})`);
    await page.screenshot({ path: path.join(SHOTS, `select-end-${width}${android ? '-android' : ''}.png`) });
    const box = await page.locator('#plsongs .srow:last-child .selbox input').boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    const count = await page.locator('.selbar .selcount').textContent();
    check(/^1 song selected$/.test(count.trim()), `${at}: a tap ticks the last song (${count.trim()})`);
    const lay = await layout(page);
    const two = lay.rows.length === 2 && ['count', 'all', 'cancel'].every((k) => lay.rows[0].includes(k)) && lay.rows[0].length === 3 && ACTS.every((k) => lay.rows[1].includes(k)) && lay.rows[1].length === ACTS.length;
    check(two, `${at}: the bar is two rows: the count, All and Stop selecting, then the actions (${JSON.stringify(lay.rows)})`);
    check(lay.h <= 120, `${at}: the bar is at most 120 px tall (${lay.h.toFixed(0)}; three rows were 170)`);
    check(Math.abs(lay.barMid - lay.pageMid) <= 2, `${at}: the bar's middle is the page's middle (${lay.barMid.toFixed(1)} vs ${lay.pageMid.toFixed(1)})`);
    check(lay.icons.every((x) => x.ok), `${at}: each action's icon is there, above its word (${lay.icons.filter((x) => !x.ok).map((x) => x.k).join(', ') || 'all'})`);
    check(lay.shows.queue === 'Queue' && lay.shows.playlist === 'Collection' && lay.shows.tag === 'Tag' && lay.shows.play === 'Play' && !lay.cut.length, `${at}: each action shows its short word whole (${JSON.stringify(lay.shows)}; cut: ${lay.cut.join(', ') || 'none'})`);
    const spinGrow = await page.evaluate(() => { const b = document.querySelector('.selacts [data-sel="play"]'); const h0 = b.getBoundingClientRect().height; b.classList.add('is-spinning'); const h1 = b.getBoundingClientRect().height; b.classList.remove('is-spinning'); return { h0, h1 }; });
    check(Math.abs(spinGrow.h1 - spinGrow.h0) < 0.5, `${at}: a busy action on the bar does not grow (${spinGrow.h0.toFixed(1)} → ${spinGrow.h1.toFixed(1)})`);
    const took = await stolen(page);
    check(!took.length, `${at}: a tap just inside a button's edge is that button's (${took.join('; ') || 'all'})`);
    const nm = await names(page);
    check(nm.queue === 1 && nm.playlist === 1 && nm.tag === 1, `${at}: the buttons' names are still the whole labels, Add to queue, Add to collection… and Tag… (${JSON.stringify(nm)})`);
    await page.screenshot({ path: path.join(SHOTS, `select-bar-${width}${android ? '-android' : ''}.png`) });
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(over <= 0, `${at}: nothing runs past the screen (${over})`);
    // (the room under the list while selecting: a spacer at #main's end; a kept place, data-hold, has one too)
    await page.evaluate(() => { window.foot = () => { const m = document.querySelector('#main'); return m.hasAttribute('data-hold') ? 0 : Math.round(parseFloat(getComputedStyle(m, '::after').height)) || 0; }; });
    const foot1 = await page.evaluate(() => Math.round(parseFloat(getComputedStyle(document.querySelector('#main'), '::after').height)) || 0);
    await page.click('.selbar [data-sel="cancel"]');
    await page.mouse.move(0, 0);
    await page.waitForTimeout(100);
    const look2 = await selLook(page);
    check(look2.pressed === 'false' && look2.bg === look0.bg && look2.border === look0.border && look2.color === look0.color, `${at}: Stop selecting gives Select its own look back (${JSON.stringify(look2)})`);
    const after = await page.evaluate(() => ({ pad: parseFloat(getComputedStyle(document.querySelector('#main')).paddingBottom), v: document.documentElement.style.getPropertyValue('--selbar'), bar: !!document.querySelector('.selbar'), left: document.querySelectorAll('.selecting').length, foot: foot() })).catch(() => null);
    check(after && !after.bar && after.pad === pad0 && !after.v && !after.left && foot1 > 100 && after.foot === 0, `${at}: Stop selecting puts the page's end back (padding ${pad0} → ${after && after.pad} px, the room under the list ${foot1} → ${after && after.foot} px, --selbar "${after && after.v}")`);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412]) await phone(browser, w, false);
    await phone(browser, 360, true);
    // A large font size on Android (the WebView's text zoom, as Chromium's text-size-adjust): the
    // actions may wrap to a third row, but every button stays on the screen, a 44 px tap, its word whole.
    const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
    try {
      for (const [w, zoom] of [[320, 130], [320, 200], [360, 200], [412, 200]]) {
        const at = `${w} Android text ${zoom}%`;
        const { context, page, state } = await fx.create(zoomed, w, { mobile: true, fixtures, tracks, collections: [summary] });
        try {
          await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
          await fx.go(page, '/playlist/c1');
          await page.addStyleTag({ content: `html { text-size-adjust: ${zoom}% !important; -webkit-text-size-adjust: ${zoom}% !important; }` });
          await page.waitForSelector('#plsongs [data-selstart]');
          await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
          await page.waitForSelector('.selbar');
          await page.evaluate(() => document.querySelector('#plsongs .selbox input').click());
          await page.waitForTimeout(200);
          const big = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.selbar .selcount')).fontSize));
          const lay = await layout(page);
          const off = await page.evaluate(() => [...document.querySelectorAll('.selbar button')].filter((b) => b.getClientRects().length).map((b) => { const r = b.getBoundingClientRect(); return { k: b.dataset.sel, l: r.left, r: r.right, w: r.width, h: r.height }; }).filter((b) => b.l < -0.5 || b.r > innerWidth + 0.5 || b.w < 44 || b.h < 44).map((b) => `${b.k} ${b.l.toFixed(0)}–${b.r.toFixed(0)} ${b.w.toFixed(0)}×${b.h.toFixed(0)}`));
          check(big > 13 * (zoom / 100) - 1, `${at}: the text is zoomed (the count at ${big} px)`);
          check(!off.length && !lay.cut.length, `${at}: every bar button is on the screen and a 44 px tap, each word whole (${off.join('; ') || 'all'}; cut: ${lay.cut.join(', ') || 'none'})`);
          check(Math.abs(lay.barMid - lay.pageMid) <= 2, `${at}: the bar's middle is the page's middle (${lay.barMid.toFixed(1)} vs ${lay.pageMid.toFixed(1)})`);
          check(lay.icons.every((x) => x.ok), `${at}: each action's icon is there, above its word (${lay.icons.filter((x) => !x.ok).map((x) => x.k).join(', ') || 'all'})`);
          const took = await stolen(page);
          check(!took.length, `${at}: a tap just inside a button's edge is that button's (${took.join('; ') || 'all'})`);
          check(['all', 'cancel'].every((k) => lay.rows[0].includes(k)), `${at}: All and Stop selecting stay on the top row (${JSON.stringify(lay.rows)})`);
          const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          check(over <= 0, `${at}: nothing runs past the screen (${over})`);
          await page.screenshot({ path: path.join(SHOTS, `select-bar-${w}-text${zoom}.png`) });
          // (the mini player is taller there, so the bar sits higher: an open panel still ends above it)
          if (w === 412) for (const q of ['#ytpanel', '#embedpanel']) {
            await page.evaluate((q) => { document.querySelector(q).hidden = false; }, q);
            await waitEmbedFit(page, { yt: q === '#ytpanel', td: q === '#embedpanel' });
            const p = await page.evaluate((q) => { const p = document.querySelector(q).getBoundingClientRect(); return { h: p.height, b: p.bottom, s: document.querySelector('.selbar').getBoundingClientRect().top }; }, q);
            check(p.h > 100 && p.b <= p.s + 0.5, `${at}: ${q} (${p.h.toFixed(0)} px tall) ends above the bar (${p.b.toFixed(0)} <= ${p.s.toFixed(0)})`);
            await page.evaluate((q) => { document.querySelector(q).hidden = true; }, q);
          }
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    } finally { await zoomed.close(); }
    // Desktop windows: the bar over the page, off the sidebar (icons, or names; ☰ switches them), and on
    // the screen (it was in the middle of the window: over the sidebar's foot)
    for (const [w, side] of [[1280, 'auto'], [1280, 'icons'], [1101, 'auto'], [1024, 'auto'], [768, 'auto'], [768, 'names']]) {
      const at = `${w} desktop, sidebar ${side}`;
      const { context, page, state } = await fx.create(browser, w, { fixtures, tracks, collections: [summary] });
      try {
        await context.addInitScript((side) => { try { localStorage.setItem('pm.sidebar', side); } catch { /* none */ } }, side);
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
        await page.waitForSelector('.selbar'); await page.waitForTimeout(400);
        const b = await page.evaluate(() => { const s = document.querySelector('.selbar').getBoundingClientRect(); const n = document.querySelector('.sidebar').getBoundingClientRect(); const m = document.querySelector('#main').getBoundingClientRect(); return { l: s.left, r: s.right, side: n.right, w: innerWidth, barMid: (s.left + s.right) / 2, pageMid: (m.left + m.right) / 2 }; });
        check(b.side > 60 && b.l >= b.side + 11 && b.r <= b.w - 11, `${at}: the bar is over the page, 12 px or more off the sidebar and the window's edge (${b.l.toFixed(0)}–${b.r.toFixed(0)}, the sidebar to ${b.side.toFixed(0)} of ${b.w})`);
        check(Math.abs(b.barMid - b.pageMid) <= 2, `${at}: the bar's middle is the page's middle (${b.barMid.toFixed(1)} vs ${b.pageMid.toFixed(1)})`);
        await page.screenshot({ path: path.join(SHOTS, `select-bar-${w}-${side}.png`) });
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Forced colours, by keyboard: Select is a chosen item while selecting (a single line inside it, its word
    // underlined), and its keyboard ring is a double line inside, pressed or not, so the mark never hides the ring
    for (const w of [1280, 360]) {
      const at = `${w} forced colours`;
      const { context, page, state } = await fx.create(browser, w, { mobile: w < 600, fixtures, tracks, collections: [summary] });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.emulateMedia({ forcedColors: 'active' });
        const look = async () => { await page.waitForTimeout(150); return page.evaluate(() => { const b = document.querySelector('#plsongs [data-selstart]'); const s = getComputedStyle(b); const r = b.getBoundingClientRect(); return { pressed: b.getAttribute('aria-pressed'), focus: document.activeElement === b && b.matches(':focus-visible'), line: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineOffset}`, ul: s.textDecorationLine.includes('underline'), size: `${r.width.toFixed(1)}×${r.height.toFixed(1)}` }; }); };
        const RING = 'double 4px -4px';
        await page.keyboard.press('Shift');
        await page.focus('#plsongs [data-selstart]');
        const off = await look();
        check(off.pressed === 'false' && off.focus && off.line === RING && !off.ul, `${at}: Select with the keyboard's focus shows the double ring, not underlined (${JSON.stringify(off)})`);
        await page.keyboard.press('Enter');
        await page.waitForSelector('.selbar', { timeout: 5000 });
        const on = await look();
        check(on.pressed === 'true' && on.focus && on.line === RING && on.ul, `${at}: pressed with Enter it keeps the double ring, and is underlined (${JSON.stringify(on)})`);
        await page.locator('#plsongs .section-head').screenshot({ path: path.join(SHOTS, `select-forced-focus-${w}.png`) });
        await page.evaluate(() => document.activeElement.blur());
        const rest = await look();
        check(rest.pressed === 'true' && !rest.focus && rest.line === 'solid 2px -2px' && rest.ul, `${at}: pressed without the focus it has the single line and the underline (${JSON.stringify(rest)})`);
        check(off.size === on.size && on.size === rest.size, `${at}: neither the mark nor the ring changes its size (${off.size}, ${on.size}, ${rest.size})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // The desktop page scrolls past its (one-line) bar too.
    const { page, context, state } = await fx.create(browser, 1280, { fixtures, tracks, collections: [summary] });
    try {
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#plsongs .srow');
      await page.click('#plsongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await page.waitForTimeout(150);
      const end = await atEnd(page);
      const lay = await layout(page);
      check(lay.rows.length === 1 && lay.shows.queue === 'Add to queue' && lay.shows.playlist === 'Add to collection…' && lay.shows.tag === 'Tag…' && !lay.cut.length, `1280 desktop: the bar is one row with the whole labels (${JSON.stringify(lay.rows)}; ${JSON.stringify(lay.shows)})`);
      const nm = await names(page);
      check(nm.queue === 1 && nm.playlist === 1 && nm.tag === 1, `1280 desktop: the buttons' names are the whole labels (${JSON.stringify(nm)})`);
      check(end.end <= end.barTop && end.lastRow <= end.barTop, `1280 desktop: at the end of the page, the page's end is above the bar (ends ${end.end.toFixed(0)}, bar ${end.barTop.toFixed(0)})`);
      await page.screenshot({ path: path.join(SHOTS, 'select-end-1280.png') });
      // Selecting while YouTube or TIDAL panel is open on desktop: the panel lifts above the bar
      for (const q of ['#ytpanel', '#embedpanel']) {
        await page.evaluate((q) => { if (q === '#ytpanel') document.querySelector('#yttitle').textContent = 'A video'; document.querySelector(q).hidden = false; }, q);
        await page.waitForTimeout(100);
        const ov = await page.evaluate((q) => { const p = document.querySelector(q).getBoundingClientRect(); const s = document.querySelector('.selbar').getBoundingClientRect(); const btn = document.querySelector(q === '#ytpanel' ? '#ytmin' : '#embedclose'); const b = btn.getBoundingClientRect(); const a = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { pH: p.height, pBottom: p.bottom, sTop: s.top, hit: !!a && (a === btn || btn.contains(a)) }; }, q);
        check(ov.pH > 100 && ov.pBottom <= ov.sTop + 0.5 && ov.hit, `1280 desktop: selecting lifts ${q} (${ov.pH.toFixed(0)} px tall) above the bar (${ov.pBottom.toFixed(0)} <= ${ov.sTop.toFixed(0)}), its button takes a tap (${ov.hit})`);
        await page.evaluate((q) => { document.querySelector(q).hidden = true; }, q);
      }
      check(!state.errors.length, `1280 desktop: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
    // Selecting on a phone with YouTube small (360×380) or TIDAL (360×640): panel lifts above the bar, "Show the video" takes a tap
    for (const [w, h, q, small] of [[360, 380, '#ytpanel', true], [360, 640, '#embedpanel', false]]) {
      const at = `${w}×${h} phone selecting + ${q}`;
      const { page, context, state } = await fx.create(browser, w, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      try {
        await fx.go(page, '/playlist/c1');
        await page.setViewportSize({ width: w, height: h });
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.evaluate(([q, small]) => { if (q === '#ytpanel') { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector(q).hidden = false; if (small) document.querySelector('#ytmin').click(); } else document.querySelector(q).hidden = false; }, [q, small]);
        await waitEmbedFit(page, { yt: q === '#ytpanel', td: q === '#embedpanel' });
        const r = await page.evaluate(([q, small]) => {
          const p = document.querySelector(q).getBoundingClientRect(); const s = document.querySelector('.selbar').getBoundingClientRect();
          const btn = document.querySelector(small ? '#ytmin' : '#embedclose'); const b = btn.getBoundingClientRect();
          const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
          return { pBottom: p.bottom, sTop: s.top, hit: !!at && (at === btn || btn.contains(at)) };
        }, [q, small]);
        check(r.pBottom <= r.sTop + 0.5 && r.hit, `${at}: panel lifts above the bar (${r.pBottom.toFixed(0)} <= ${r.sTop.toFixed(0)}), button takes a tap (${r.hit})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // A phone on its side, or a short window, has the desktop layout: the lift ends where the panel's head is
    // still on the screen, under the top bar (it went off the top, Close or Make the video smaller with it)
    let tapped = 0;
    for (const [w, h, q, title] of [[915, 412, '#ytpanel', 'A video'], [740, 360, '#embedpanel', 'A song'], [900, 600, '#ytpanel', 'A long title that goes on and on (Official Video)'], [900, 600, '#embedpanel', 'A long title that goes on and on']]) {
      const at = `${w}×${h} desktop layout selecting + ${q}`;
      const { page, context, state } = await fx.create(browser, w, { fixtures, tracks, collections: [summary] });
      try {
        await fx.go(page, '/playlist/c1');
        await page.setViewportSize({ width: w, height: h });
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.evaluate(([q, title]) => { document.querySelector(q === '#ytpanel' ? '#yttitle' : '#embedtitle').textContent = title; document.querySelector(q).hidden = false; }, [q, title]);
        await waitEmbedFit(page, { yt: q === '#ytpanel', td: q === '#embedpanel', sel: false });
        const top0 = await page.evaluate((q) => document.querySelector(q).getBoundingClientRect().top, q);
        await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
        await page.waitForSelector('.selbar');
        await waitEmbedFit(page, { yt: q === '#ytpanel', td: q === '#embedpanel' });
        const r = await page.evaluate((q) => { const hits = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const a = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!a && (a === el || el.contains(a)); }; const p = document.querySelector(q).getBoundingClientRect(); return { shell: document.documentElement.dataset.shell, h: p.height, top: p.top, floor: document.querySelector('.topbar').getBoundingClientRect().bottom, hit: hits(q === '#ytpanel' ? '#ytmin' : '#embedclose') }; }, q);
        check(r.shell === 'desktop' && r.h > 100 && r.hit && (r.top >= r.floor + 7 || Math.abs(r.top - top0) < 1), `${at}: the panel's top stays under the top bar, or where it was (${top0.toFixed(0)} → ${r.top.toFixed(0)}, the top bar to ${r.floor.toFixed(0)}), its button takes a tap (${r.hit})`);
        await page.screenshot({ path: path.join(SHOTS, `select-panel-${w}x${h}-${q.slice(1)}.png`) });
        // (YouTube's open too: its button, above TIDAL's panel before the selection, still takes a tap)
        if (q === '#embedpanel' || h === 412) for (const small of [false, true]) {
          const t = small && w === 900 ? 'A song' : title;
          await page.evaluate(([t, small]) => { const y = document.querySelector('#ytpanel'); document.querySelector('#yttitle').textContent = t; document.querySelector('#embedtitle').textContent = t; y.hidden = false; document.querySelector('#embedpanel').hidden = false; if (small !== y.classList.contains('small')) document.querySelector('#ytmin').click(); }, [t, small]);
          await waitEmbedFit(page, { yt: true, td: true });
          const was = await page.evaluate(() => { const hits = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const a = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!a && (a === el || el.contains(a)); }; const s = document.querySelector('.selbar'); const n = s.nextSibling; s.remove(); const r = hits('#ytmin'); document.body.insertBefore(s, n); return r; });
          const two = await page.evaluate(() => { const hits = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const a = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!a && (a === el || el.contains(a)); }; return { min: hits('#ytmin'), close: hits('#embedclose') }; });
          check((two.min || !was) && two.close, `${at}: both players open${small ? ', YouTube\'s small' : ''}: YouTube's button takes a tap where it does without a selection (${was} → ${two.min}), TIDAL's Close too (${two.close})`);
          tapped += was && two.min ? 1 : 0;
        }
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    check(tapped >= 5, `desktop layout, both players open: YouTube's button took a tap in ${tapped} of 6 windows`);
    // Selecting with YouTube open on a phone under 575 px high logs no ResizeObserver loop error.
    {
      const at = '360×500 phone YouTube + selecting (no ResizeObserver loop)';
      const { page, context, state } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      try {
        await context.addInitScript(() => { window.__roLoop = 0; window.addEventListener('error', (e) => { if (/ResizeObserver/.test(e.message || '')) window.__roLoop++; }); });
        await fx.go(page, '/playlist/c1');
        await page.setViewportSize({ width: 360, height: 500 });
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.evaluate(() => { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector('#ytpanel').hidden = false; });
        await waitEmbedFit(page, { yt: true, sel: false });
        await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
        await page.waitForSelector('.selbar');
        await waitEmbedFit(page, { yt: true });
        const roLoop = await page.evaluate(() => window.__roLoop);
        check(roLoop === 0 && !state.errors.length, `${at}: no ResizeObserver loop error (${roLoop}) and no page errors (${state.errors.join('; ') || 'none'})`);
      } finally { await context.close(); }
    }
    // Both open on a phone of middling height: no room for all, but both heads' buttons take a tap (TIDAL's
    // panel, lifted, hid YouTube's title and Make the video smaller)
    for (const [w, h] of [[360, 480], [360, 520], [360, 560], [360, 600]]) {
      const at = `${w}×${h} phone selecting + both panels`;
      const { page, context, state } = await fx.create(browser, w, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      try {
        await fx.go(page, '/playlist/c1');
        await page.setViewportSize({ width: w, height: h });
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.evaluate(() => { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector('#ytpanel').hidden = false; document.querySelector('#embedpanel').hidden = false; });
        await waitEmbedFit(page, { yt: true, td: true });
        const r = await page.evaluate(() => { const hits = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const a = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!a && (a === el || el.contains(a)); }; const yt = document.querySelector('#ytpanel').getBoundingClientRect(); const td = document.querySelector('#embedpanel').getBoundingClientRect(); return { ytTop: yt.top, ytBottom: yt.bottom, tdTop: td.top, floor: document.querySelector('.topbar').getBoundingClientRect().bottom, min: hits('#ytmin'), title: hits('#yttitle'), close: hits('#embedclose') }; });
        check(r.ytBottom - r.ytTop > 50 && r.ytBottom <= r.tdTop - 7 && r.ytTop >= r.floor + 7 && r.min && r.title && r.close, `${at}: YouTube's head is above TIDAL's panel (${r.ytTop.toFixed(0)}–${r.ytBottom.toFixed(0)}, TIDAL from ${r.tdTop.toFixed(0)}), its title, Make the video smaller and TIDAL's Close take a tap (${r.title}/${r.min}/${r.close})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Both YouTube and TIDAL open while selecting on a tall phone screen (360×640, 412×915): both lift above the bar
    for (const [w, h] of [[360, 640], [412, 915]]) {
      const at = `${w}×${h} phone selecting + both panels`;
      const { page, context, state } = await fx.create(browser, w, { mobile: true, touch: true, fixtures, tracks, collections: [summary] });
      try {
        await fx.go(page, '/playlist/c1');
        await page.setViewportSize({ width: w, height: h });
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.evaluate(() => { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector('#ytpanel').hidden = false; document.querySelector('#embedpanel').hidden = false; });
        await waitEmbedFit(page, { yt: true, td: true });
        const r = await page.evaluate(() => {
          const yt = document.querySelector('#ytpanel').getBoundingClientRect();
          const td = document.querySelector('#embedpanel').getBoundingClientRect();
          const s = document.querySelector('.selbar').getBoundingClientRect();
          const top = document.querySelector('.topbar').getBoundingClientRect();
          const hits = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const a = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!a && (a === el || el.contains(a)); };
          return { tdBottom: td.bottom, ytBottom: yt.bottom, ytTop: yt.top, tdTop: td.top, sTop: s.top, topBottom: top.bottom, minHit: hits('#ytmin'), closeHit: hits('#embedclose') };
        });
        check(r.tdBottom <= r.sTop + 0.5 && r.ytBottom <= r.tdTop - 7.5 && r.ytTop >= r.topBottom + 7.5 && r.minHit && r.closeHit, `${at}: both panels lift above the bar (TIDAL ${r.tdBottom.toFixed(0)} <= ${r.sTop.toFixed(0)}, YouTube ${r.ytTop.toFixed(0)}–${r.ytBottom.toFixed(0)}, hits ${r.minHit}/${r.closeHit})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Narrower desktop widths (768–960 px collapsed sidebar, 921–1120 px with the 232 px sidebar):
    // the selection bar uses its shorter Queue / Collection labels (keeping full aria-labels) and
    // tighter spacing so it stays on one row down to 768 px collapsed (and 921–1120 px expanded) even
    // with two-digit selection counts and None shown; where even that cannot fit (<= 760 px collapsed,
    // or <= 920 px with the expanded sidebar), it wraps cleanly into two balanced rows with count,
    // All/None and Stop selecting on top and actions below. Run under a true coarse pointer
    // (isMobile: true at desktop viewport widths, as tools/ui-tablet.js does) so @media (pointer: coarse)
    // matches and verifies touch targets do not steal adjacent button edges across the 6 px gaps.
    const coarseBrowser = (() => {
      const orig = browser.newContext.bind(browser);
      const b2 = Object.create(browser);
      b2.newContext = (o) => orig({ ...o, hasTouch: true, isMobile: true });
      return b2;
    })();
    for (const [w, side, wantOneRow] of [[1101, 'auto', true], [900, 'auto', true], [820, 'auto', true], [768, 'auto', true], [1024, 'names', true], [930, 'names', true], [900, 'names', false], [768, 'names', false], [740, 'auto', false], [640, 'auto', false]]) {
      const at = `${w} desktop bar wrap, sidebar ${side}`;
      const { context, page, state } = await fx.create(coarseBrowser, w, { touch: true, fixtures, tracks, collections: [summary] });
      try {
        await context.addInitScript((side) => { try { localStorage.setItem('pm.sidebar', side); } catch { /* none */ } }, side);
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        // Press All so the wider "14 songs selected" + "None" + Remove state is measured too.
        await page.click('.selbar [data-sel="all"]');
        await page.waitForTimeout(200);
        const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
        check(coarse, `${at}: @media (pointer: coarse) matches`);
        const gapSafe = await page.evaluate(() => {
          const btns = [...document.querySelectorAll('.selbar button')].filter((b) => b.getClientRects().length);
          const bad = [];
          for (const b of btns) {
            const r = b.getBoundingClientRect();
            const midY = (r.top + r.bottom) / 2;
            const midX = (r.left + r.right) / 2;
            for (const [side, px, py] of [['right', r.right + 2, midY], ['left', r.left - 2, midY], ['top', midX, r.top - 2], ['bottom', midX, r.bottom + 2]]) {
              const hit = document.elementFromPoint(px, py)?.closest('button');
              if (hit && hit !== b) bad.push(`${b.dataset.sel}+2px ${side} → ${hit.dataset.sel}`);
            }
          }
          return bad;
        });
        check(!gapSafe.length, `${at}: coarse touch targets stay clear across gaps (${gapSafe.join('; ') || 'all'})`);
        const reach = await page.evaluate(() => [...document.querySelectorAll('.selbar button')].filter((b) => b.getClientRects().length).map((b) => {
          const r = b.getBoundingClientRect();
          const top = parseFloat(getComputedStyle(b, '::before').top) || 0;
          const bot = parseFloat(getComputedStyle(b, '::before').bottom) || 0;
          const h = r.height - top - bot;
          return { k: b.dataset.sel, h };
        }).filter((x) => x.h < 39.5).map((x) => `${x.k}=${x.h.toFixed(1)}`));
        check(!reach.length, `${at}: coarse touch targets are at least 40 px tall (${reach.join(', ') || 'all'})`);
        const lay = await layout(page);
        const nm = await names(page);
        const took = await stolen(page);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (wantOneRow) {
          check(lay.rows.length === 1 && !lay.cut.length, `${at}: the bar fits on one row with no clipped label (${JSON.stringify(lay.rows)}; cut: ${lay.cut.join(', ') || 'none'})`);
          check(lay.shows.queue === 'Queue' && lay.shows.playlist === 'Collection' && lay.shows.tag === 'Tag', `${at}: short labels shown (${JSON.stringify(lay.shows)})`);
        } else {
          const two = lay.rows.length === 2 && ['count', 'all', 'cancel'].every((k) => lay.rows[0].includes(k)) && lay.rows[0].length === 3 && ACTS.every((k) => lay.rows[1].includes(k)) && lay.rows[1].length === ACTS.length;
          check(two && !lay.cut.length, `${at}: wraps cleanly into two balanced rows without stranding × alone (${JSON.stringify(lay.rows)}; cut: ${lay.cut.join(', ') || 'none'})`);
        }
        check(!took.length, `${at}: a tap just inside a button's edge is that button's (${took.join('; ') || 'all'})`);
        check(nm.queue === 1 && nm.playlist === 1, `${at}: accessible names stay Add to queue and Add to collection… (${JSON.stringify(nm)})`);
        check(Math.abs(lay.barMid - lay.pageMid) <= 2 && over <= 0, `${at}: centred over page without overflow (bar ${lay.barMid.toFixed(1)} vs page ${lay.pageMid.toFixed(1)}, over ${over})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
