// A page head's buttons on a computer are one height. Under 900 px Songs' Shuffle and Add music are their icons,
// and under 720 px Collections' Ideas is: those icon buttons were 36 px tall beside the 38 px Play all and New (the 18 px
// icon is shorter than the words' line), so their bottoms did not line up. A touch screen (40 px) and a phone (44 px)
// keep their own sizes. Checked on Songs, Collections, the Queue, Bookmarks and a tag page at 1280, 1024, 900, 768,
// 720 and 640 px with a mouse, and at 768 and 720 px with a touch screen:
//   * every worded and icon button of the head's row is as tall as the primary one, on one row, top to bottom;
//   * Collections' Ideas stays round (as wide as it is tall) where it is its icon, with a mouse and on a touch screen;
//   * nothing is wider than the window.
// Real candidate assets, isolated API fixtures; no node needed.
//   node tools/ui-page-head-size.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'page-head-size-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, what, arg = null, ms = 10000) => { const end = Date.now() + ms; for (;;) { if (await page.evaluate(fn, arg).catch(() => false)) return; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(50); } };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const items = [fx.track, fx.track2].map((t, k) => ({ id: 101 + k, uri: `track:${t.id}`, track_id: t.id, title: t.title, artist: 'Sefa', album: 'Journey', duration_ms: t.duration_ms }));
const TAG = { count: 2, taggers: 1, tags: [], items: [fx.track, fx.track2].map((t) => ({ uri: t.canonical_uri, title: t.title, artist: 'Sefa', kind: 'track', taggers: 1, in_library: { id: t.id, duration_ms: t.duration_ms }, plays_from: { service: 'library', kind: 'track', id: String(t.id), label: 'Your library' } })) };
const FAVS = { uris: [fx.SONG, fx.SONG2], tracks: [fx.track, fx.track2], albums: [], artists: [], other: [] };
const PAGES = [
  // [name, path, the head's primary button, a button the page must show there]
  ['songs', '/tracks', '#shuffle', '#allshuffle'],
  ['collections', '/playlists', '#plnew', '#plideas'],
  ['queue', '/queue', null, null],
  ['bookmarks', '/bookmarks', '#favplay', '#favplay'],
  ['tag', '/tag/ambient', '#tagplay', '#tagmkcol'],
];
// The head's row of buttons (the small Select beside the title is a different kind of button and is left out)
const head = (page) => page.evaluate(() => {
  const h = document.querySelector('#main .page-head');
  const bs = h ? [...h.querySelectorAll('.actions > .btn:not(.sm)')].filter((e) => e.getClientRects().length) : [];
  const box = (e) => { const r = e.getBoundingClientRect(); return { id: e.id || (e.dataset.addmusic != null ? 'addmusic' : e.className), top: r.top, h: r.height, w: r.width, primary: e.classList.contains('primary') }; };
  return { bs: bs.map(box), over: document.documentElement.scrollWidth - innerWidth };
});
const say = (bs) => bs.map((b) => `${b.id} ${Math.round(b.w)}×${Math.round(b.h * 10) / 10}`).join(', ');

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  for (const [width, touch, zoom] of [[1280, false, 1], [1024, false, 1], [900, false, 1], [768, false, 1], [720, false, 1], [640, false, 1], [768, true, 1], [720, true, 1], [768, true, 1.5], [720, true, 1.5]]) {
    const at = `${width}${touch ? ' touch' : ''}${zoom > 1 ? ` ${Math.round(zoom * 100)}%` : ''}`;
    const { page, context, state } = await fx.create(browser, width, {
      touch, mobile: touch && zoom > 1, tracks: [fx.track, fx.track2], collections: [fx.summary],
      fixtures: { '/home/tag': { body: TAG }, '/bookmarks': { body: FAVS }, '/favourites': { body: FAVS } },
    });
    await context.addInitScript((q) => { localStorage.setItem('pm.zone', 'browser'); localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 101, pos: 0 })); }, JSON.stringify(items));
    if (touch) check(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), `${at}: the pointer is coarse`);
    for (const [name, url, primary, shown] of PAGES) {
      await fx.go(page, url);
      await until(page, () => !!document.querySelector('#main .page-head .actions > .btn'), `${at} ${name}: the head's buttons`);
      if (zoom > 1) await textZoom(page, zoom);
      for (const s of new Set([primary, shown].filter(Boolean))) await until(page, (q) => !!document.querySelector(q)?.getClientRects().length, `${at} ${name}: ${s} shows`, s);
      await sleep(250);
      const r = await head(page);
      const main = primary ? r.bs.find((b) => b.id === primary.slice(1)) : r.bs[0];
      check(!!main && r.bs.length >= 2 && (!shown || r.bs.some((b) => b.id === shown.slice(1))), `${at} ${name}: the head has its buttons (${say(r.bs)})`);
      if (!main) continue;
      const want = touch ? (zoom > 1 ? Math.max(40, main.h) : 40) : main.h;
      if (!touch) check(Math.abs(main.h - 38) < 1, `${at} ${name}: ${main.id} is 38 px tall (${main.h})`);
      if (touch && zoom > 1) check(main.h > 42 && (await page.evaluate(() => document.documentElement.dataset.shell === 'desktop')), `${at} ${name}: desktop shell zoomed (${main.h})`);
      const off = r.bs.filter((b) => Math.abs(b.h - want) > 0.5);
      check(!off.length, `${at} ${name}: every button is as tall as ${main.id} (${want}); off: ${say(off) || 'none'}`);
      check(r.bs.every((b) => Math.abs(b.top - main.top) <= 0.5), `${at} ${name}: one row, tops in line (${r.bs.map((b) => Math.round(b.top * 10) / 10).join(', ')})`);
      const ideas = r.bs.find((b) => b.id === 'plideas');
      if (ideas && width <= 720) check(Math.abs(ideas.w - ideas.h) <= 0.5, `${at} ${name}: Ideas as its icon stays round (${Math.round(ideas.w * 10) / 10}×${Math.round(ideas.h * 10) / 10})`);
      check(r.over <= 0, `${at} ${name}: nothing wider than the window (${r.over})`);
      await page.locator('#main .page-head').first().screenshot({ path: path.join(SHOTS, `${name}-${width}${touch ? '-touch' : ''}${zoom > 1 ? `-${Math.round(zoom * 100)}` : ''}.png`) }).catch(() => {});
    }
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
    await context.close();
  }
  await browser.close();
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
