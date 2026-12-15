// A phone's Songs head has Shuffle beside Play all, as Bookmarks, a genre, an album, an artist and a
// collection have on a phone. Before, the phone hid it (its head keeps the filter, Play all and Add music
// on one row): shuffling the whole library took Play all, opening Now playing and its Shuffle (3 taps,
// the first song always the list's first). Now one tap.
//   * a 44 px square icon named "Shuffle", after Play all and before Add music, on the same row;
//   * it shows while the filter keeps 120 px to type; on a narrower head (a 320 px phone, a large
//     Android font size) it steps out and the row is as before; a listener (no Add music) has more room;
//   * a short list (no filter) always shows it;
//   * one tap queues every song with shuffle on.
// The sweep checks both ways at every width from 320 to 440 px and 100-200 % font size: shown means one
// row with room to type; hidden means a 44 px Shuffle would have left the filter less than 136 px.
// Phone shell at 320-440 px, the Android app (pmDesktop stub) too, and the phone layout picked in
// Settings on a 800/1280 px window (its word stays out of the 44 px button). Isolated API fixtures; no node needed.
//   node tools/ui-phone-songs-shuffle.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-songs-shuffle-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const many = (n) => Array.from({ length: n }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, mbid: null, canonical_uri: null }));
const stats = (n) => ({ '/library/stats': { body: { tracks: n, albums: 1, artists: 2 } } });
// Android's font size as the app's WebView applies it (text zoom)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

// The head's filter, Play all, Shuffle and Add music; force: show Shuffle whatever the rule says
const head = (page, force = false) => page.evaluate((force) => {
  const h = document.querySelector('#main .page-head');
  let st = null;
  if (force) { st = document.createElement('style'); st.textContent = 'html[data-shell="phone"] #main .page-head .actions > #allshuffle { display: inline-flex !important; }'; document.head.appendChild(st); }
  const one = (sel) => {
    const b = h.querySelector(sel); if (!b || !b.getClientRects().length) return null;
    const r = b.getBoundingClientRect(); const ic = b.querySelector(':scope > svg.ic'); const lbl = b.querySelector(':scope > .lbl');
    return { mid: r.top + r.height / 2, left: r.left, right: r.right, w: r.width, h: r.height, name: b.getAttribute('aria-label') || '', icon: ic && getComputedStyle(ic).display !== 'none' ? (ic.querySelector('use') || {}).getAttribute?.('href') : null, words: lbl && lbl.getClientRects().length ? lbl.textContent.trim() : '', primary: b.classList.contains('primary') };
  };
  const out = { filter: one('#filter'), all: one('#shuffle'), sh: one('#allshuffle'), add: one('[data-addmusic]'), fits: document.documentElement.scrollWidth <= innerWidth, iw: innerWidth };
  if (st) st.remove();
  return out;
}, force);
const oneRow = (els) => { const xs = els.filter(Boolean); return xs.every((b) => Math.abs(b.mid - xs[0].mid) < 4); };
const inside = (els, iw) => els.filter(Boolean).every((b) => b.left >= 0 && b.right <= iw + 0.5);
const fmt = (o) => ['filter', 'all', 'sh', 'add'].filter((k) => o[k]).map((k) => `${k} ${o[k].left.toFixed(0)} ${o[k].w.toFixed(0)}×${o[k].h.toFixed(0)}`).join(', ');
const queue = (page) => page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id); } catch { return []; } });
const queuedIs = (page, n) => page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, n, { timeout: 5000 }).catch(() => {});
const shuffleOn = (page) => page.evaluate(() => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b ? b.getAttribute('aria-pressed') === 'true' : null; });
const shuffleIs = (page, on) => page.waitForFunction((on) => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b && b.getAttribute('aria-pressed') === String(on); }, on, { timeout: 3000 }).catch(() => {});

async function open(browser, width, { n = 30, role = 'owner', android = false, k = 1, forced = false } = {}) {
  const made = await fx.create(browser, width, { mobile: !forced, role, tracks: many(n), fixtures: stats(n) });
  // Settings › Layout › Phone on a wide window
  if (forced) await made.context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
  if (android) await made.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  await fx.go(made.page, '/tracks');
  await made.page.waitForSelector('#tracklist > *', { timeout: 8000 }).catch(() => {});
  if (k !== 1) await textZoom(made.page, k);
  await made.page.waitForTimeout(250);
  return made;
}

(async () => {
  const browser = await chromium.launch();
  const zoomed = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // ---- 360/412 px, the browser and the Android app: Shuffle on the row, one tap shuffles all ----
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { page, context, state } = await open(browser, width, { android });
      try {
        const h = await head(page);
        await page.screenshot({ path: path.join(SHOTS, `songs-${at}.png`) });
        check(!!h.sh, `${at}: Shuffle is in the Songs head (${fmt(h)})`);
        if (!h.sh) continue;
        check(h.sh.w >= 44 && h.sh.h >= 44 && Math.abs(h.sh.w - h.sh.h) < 1, `${at}: Shuffle is a 44 px square (${h.sh.w.toFixed(0)}×${h.sh.h.toFixed(0)})`);
        check(h.sh.name === 'Shuffle' && /shuffle/.test(h.sh.icon || '') && !h.sh.words && !h.sh.primary, `${at}: its shuffle icon only, named "Shuffle", an outline button (${h.sh.name}, ${h.sh.icon}, "${h.sh.words}")`);
        check(oneRow([h.filter, h.all, h.sh, h.add]) && h.all.right <= h.sh.left && h.sh.right <= h.add.left, `${at}: filter, Play all, Shuffle, Add music in that order on one row`);
        check(h.filter.w >= 120, `${at}: the filter keeps room to type (${h.filter.w.toFixed(0)} px)`);
        check(h.fits && inside([h.filter, h.all, h.sh, h.add], h.iw), `${at}: nothing wider than the screen`);
        await page.locator('#allshuffle').tap();
        await queuedIs(page, 30); await shuffleIs(page, true);
        const q = await queue(page);
        check(q.length === 30 && new Set(q).size === 30, `${at}: one tap queues all 30 songs (${q.length})`);
        check(await shuffleOn(page) === true, `${at}: with shuffle on`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }

    // ---- Where it steps out, and where it stays ------------------------------------------------
    const cases = [
      [320, 'owner', 1, false, 30, '320 px: no room beside the filter'],
      [412, 'owner', 2, false, 30, '412 px at 200 %: no room beside the filter'],
      [360, 'owner', 1.3, true, 30, '360 px at 130 %: room'],
      [412, 'owner', 1.5, true, 30, '412 px at 150 %: room'],
      [320, 'listener', 1, true, 30, 'a listener at 320 px (no Add music): room'],
      [320, 'owner', 1, true, 5, '5 songs (no filter) at 320 px'],
      [320, 'owner', 2, true, 5, '5 songs (no filter) at 320 px and 200 %'],
    ];
    for (const [width, role, k, shown, n, what] of cases) {
      const { page, context, state } = await open(k === 1 ? browser : zoomed, width, { role, k, n, android: k !== 1 });
      try {
        const h = await head(page);
        await page.screenshot({ path: path.join(SHOTS, `case-${width}-${role}-${n}-${Math.round(k * 100)}.png`) });
        check(!!h.sh === shown, `${what}: Shuffle ${shown ? 'shown' : 'steps out'} (${fmt(h)})`);
        if (h.filter) check(h.filter.w >= 120, `${what}: the filter keeps 120 px (${h.filter.w.toFixed(0)})`);
        check(oneRow([h.all, h.sh, h.add]), `${what}: Play all${h.sh ? ', Shuffle' : ''}${h.add ? ' and +' : ''} on one row`);
        check(h.fits && inside([h.filter, h.all, h.sh, h.add], h.iw), `${what}: nothing wider than the screen`);
        check(!state.errors.length, `${what}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }

    // ---- The phone layout picked in Settings on a wide window: still its icon only, inside the button --
    for (const width of [1280, 800]) {
      const { page, context, state } = await open(browser, width, { forced: true });
      try {
        const shell = await page.evaluate(() => document.documentElement.dataset.shell);
        const h = await head(page);
        await page.screenshot({ path: path.join(SHOTS, `forced-phone-${width}.png`) });
        check(shell === 'phone' && !!h.sh, `phone layout at ${width} px: Shuffle in the head (${shell}; ${fmt(h)})`);
        if (h.sh) check(h.sh.w >= 44 && h.sh.w < 45 && !h.sh.words && /shuffle/.test(h.sh.icon || ''), `phone layout at ${width} px: its icon only in a 44 px square, no word spilling out ("${h.sh.words}", ${h.sh.w.toFixed(0)} px)`);
        check(oneRow([h.filter, h.all, h.sh, h.add]) && (!h.sh || (h.all.right <= h.sh.left && h.sh.right <= h.add.left)), `phone layout at ${width} px: filter, Play all, Shuffle, Add music in order on one row`);
        check(!state.errors.length, `phone layout at ${width} px: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }

    // ---- Sweep: shown = one row with room to type; hidden = it wouldn't have had that room --------
    let bad = []; let count = 0; let shownN = 0;
    for (const role of ['owner', 'listener']) for (const k of [1, 1.3, 1.5, 2]) {
      const { page, context } = await open(zoomed, 320, { role, k, android: true });
      try {
        for (let width = 320; width <= 440; width += 4) {
          await page.setViewportSize({ width, height: 800 }); await page.waitForTimeout(60);
          const h = await head(page); count++;
          if (h.sh) {
            shownN++;
            const ok = h.filter && h.filter.w >= 120 && oneRow([h.filter, h.all, h.sh, h.add]) && h.fits && inside([h.filter, h.all, h.sh, h.add], h.iw);
            if (!ok) bad.push(`${role} ${width} ${k * 100}%: shown, ${fmt(h)}`);
          } else {
            const f = await head(page, true);
            const room = f.filter && f.filter.w >= 136 && oneRow([f.filter, f.all, f.sh, f.add]);
            if (room) bad.push(`${role} ${width} ${k * 100}%: hidden, though ${fmt(f)}`);
          }
        }
      } finally { await context.close(); }
    }
    check(!bad.length, `sweep 320-440 px × 100-200 % × owner/listener: ${count} heads, Shuffle on ${shownN}; ${bad.length ? bad.slice(0, 6).join(' | ') : 'each with room to type, none hidden with room to spare'}`);
    check(shownN > count / 3, `sweep: Shuffle shows on most heads (${shownN} of ${count})`);
  } finally { await browser.close(); await zoomed.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
