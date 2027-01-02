// A tag page's head on a phone (Play songs, Shuffle, + Collection) on a narrow phone and under Android's larger
// font sizes (the WebView's text zoom). + Collection went alone onto a second row on every 320 px phone, at 360 px
// from 115 % and at 412 px from 130 %, while Bookmarks' Play songs and Shuffle stayed on one row. Now:
// - the three keep one row at 320 px up to 115 %, at 360 px up to 150 % and at 412 px up to 150 %: Shuffle drops
//   its icon, then is its icon only (its name stays Shuffle), then Play songs drops its icon, then the gaps tighten;
// - with room (360 and 412 px at the normal size) the row is as it was: Play songs with its icon, Shuffle's word;
// - Shuffle as its icon is as tall as Play songs and at least 44 px wide; busy, its spinner takes the icon's place;
// - nothing runs past the screen and no word is cut, at any size (200 % may take two rows, as Bookmarks' head does);
// - Bookmarks' head is as it was.
// At 320, 360 and 412 px with the Android app's stub, in 100 % to 200 %.
//   node tools/ui-tag-head-text-zoom.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'tag-head-text-zoom-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// Android's font size as the app's WebView applies it (text zoom; as ui-text-zoom-fit.js)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const setZoom = (page, k) => page.evaluate((k) => {
  let s = document.getElementById('test-text-zoom');
  if (!s) { s = document.createElement('style'); s.id = 'test-text-zoom'; document.head.append(s); }
  // (and letters as wide as Arial's whatever font this machine draws, as the steps count them)
  s.textContent = `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; } * { font-size-adjust: ch-width 0.556 !important; }`;
}, k);
const ZOOMS = [1, 1.15, 1.3, 1.5, 2];
// The largest text zoom at which the row is one, with the test fonts (evidence after-audit.log)
const ONE_ROW_UP_TO = { 320: 1.15, 360: 1.5, 412: 1.5 };

const tracks = Array.from({ length: 6 }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, canonical: `https://example.com/song/${i + 1}` }));
const taggedSong = (t) => ({ kind: 'track', title: t.title, artist: 'Fixture Artist', uri: t.canonical, page: t.canonical, in_library: { id: t.id }, plays_from: { service: 'library' } });
const fixtures = {
  '/home/tag': { body: { items: tracks.map(taggedSong), tags: [] } },
  ...Object.fromEntries(tracks.map((t) => [`/library/tracks/${t.id}`, { body: t }])),
  '/favourites': { body: { uris: tracks.map((t) => `track:${t.id}`), tracks, albums: [], artists: [], other: [] } },
};

// The head's buttons: their rows, sizes, icons and words
const head = (page, first) => page.evaluate((first) => {
  const row = document.querySelector(first).closest('.actions');
  const btns = [...row.children].filter((e) => !e.hidden && e.getClientRects().length).map((e) => {
    const r = e.getBoundingClientRect(); const ic = e.querySelector(':scope > .ic'); const lbl = e.querySelector(':scope > .lbl');
    return { id: e.id, w: r.width, h: r.height, top: r.top, bottom: r.bottom, right: r.right, icon: !!ic && getComputedStyle(ic).display !== 'none', word: lbl ? getComputedStyle(lbl).display !== 'none' : true, cut: e.scrollWidth > e.clientWidth + 1, name: e.getAttribute('aria-label') || e.textContent.trim() };
  });
  let rows = 0; let bottom = -1e9;
  for (const b of [...btns].sort((a, c) => a.top - c.top)) { if (b.top >= bottom - 1) { rows++; bottom = b.bottom; } else bottom = Math.max(bottom, b.bottom); }
  return { btns, rows, over: document.documentElement.scrollWidth - innerWidth, iw: innerWidth };
}, first);
const by = (h, id) => h.btns.find((b) => b.id === id) || {};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const w of [320, 360, 412]) {
      const { context, page } = await fx.create(browser, w, { mobile: true, tracks, fixtures });
      try {
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        for (const k of ZOOMS) {
          const at = `${w} px at ${Math.round(k * 100)} %`;
          await fx.go(page, '/tag/chill');
          const drawn = await page.waitForFunction(() => { const b = document.querySelector('#tagshuffle'); return !!b && !b.hidden && !!document.querySelector('#tagmkcol'); }, null, { timeout: 15000 }).then(() => true, () => false);
          check(drawn, `${at}: the tag page drew Play songs, Shuffle and + Collection`);
          if (!drawn) continue;
          await setZoom(page, k);
          await page.waitForTimeout(250);
          const h = await head(page, '#tagplay');
          const play = by(h, 'tagplay'); const shuf = by(h, 'tagshuffle'); const mk = by(h, 'tagmkcol');
          check(h.over <= 0, `${at}: nothing runs past the screen (${h.over} px)`);
          check(!h.btns.some((b) => b.cut), `${at}: no word is cut (${h.btns.filter((b) => b.cut).map((b) => b.id).join(', ') || 'none'})`);
          if (k <= ONE_ROW_UP_TO[w]) {
            check(h.rows === 1, `${at}: Play songs, Shuffle and + Collection keep one row (${h.rows})`);
            check(Math.abs(mk.h - play.h) < 1, `${at}: + Collection is as tall as Play songs (${mk.h} / ${play.h})`);
          }
          check(shuf.name === 'Shuffle' && mk.name === 'Make a collection', `${at}: Shuffle and Make a collection keep their names (${shuf.name}, ${mk.name})`);
          check(shuf.icon || shuf.word, `${at}: Shuffle shows its icon or its word`);
          if (!shuf.word) {
            check(shuf.icon && shuf.w >= 44 && shuf.w <= 45, `${at}: Shuffle as its icon is 44 px wide (${shuf.w})`);
            check(Math.abs(shuf.h - play.h) < 1, `${at}: Shuffle as its icon is as tall as Play songs (${shuf.h} / ${play.h})`);
          }
          if (k === 1 && w >= 360) {
            check(play.icon && shuf.word, `${at}: with room Play songs keeps its icon and Shuffle its word`);
            check(shuf.icon === (w >= 380), `${at}: Shuffle's icon as before (${shuf.icon})`);
          }
          // Busy, Shuffle as its icon shows its spinner in the icon's place, at its size
          if (!shuf.word && k === 1.3) {
            const busy = await page.evaluate(() => {
              const b = document.querySelector('#tagshuffle'); const w0 = b.getBoundingClientRect().width; b.classList.add('is-spinning');
              const ic = b.querySelector(':scope > .ic'); const a = getComputedStyle(b, '::after'); const br = b.getBoundingClientRect();
              const out = { w: br.width - w0, icon: getComputedStyle(ic).display, spin: a.content !== 'none' && a.display !== 'none', word: getComputedStyle(b.querySelector('.lbl')).display };
              b.classList.remove('is-spinning'); return out;
            });
            check(busy.spin && busy.icon === 'none' && busy.word === 'none' && Math.abs(busy.w) < 1, `${at}: busy Shuffle shows its spinner in the icon's place (${JSON.stringify(busy)})`);
          }
          if (k === 1 || k === 1.3) await page.screenshot({ path: path.join(SHOTS, `tag-${w}-${Math.round(k * 100)}.png`) });
          // Bookmarks' head, for comparison: as it was
          await fx.go(page, '/favourites');
          const fav = await page.waitForFunction(() => { const b = document.querySelector('#favshuffle'); return !!b && !b.hidden; }, null, { timeout: 15000 }).then(() => true, () => false);
          if (!fav) { check(false, `${at}: Bookmarks drew its Play songs and Shuffle`); continue; }
          await setZoom(page, k);
          await page.waitForTimeout(250);
          const fh = await head(page, '#favplay');
          check(by(fh, 'favshuffle').word && (k < 2 ? fh.rows === 1 : true) && fh.over <= 0, `${at}: Bookmarks' Play songs and Shuffle as they were (Shuffle's word, ${fh.rows} row)`);
        }
      } finally { await context.close(); }
    }
    // On a computer nothing changes: all three keep their words and icons
    {
      const { context, page } = await fx.create(browser, 1280, { tracks, fixtures });
      try {
        await fx.go(page, '/tag/chill');
        await page.waitForFunction(() => { const b = document.querySelector('#tagshuffle'); return !!b && !b.hidden; }, null, { timeout: 15000 });
        const h = await head(page, '#tagplay');
        check(by(h, 'tagplay').icon && by(h, 'tagshuffle').icon && by(h, 'tagshuffle').word && h.rows === 1, '1280 px: Play songs and Shuffle keep their icons and words on one row');
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
