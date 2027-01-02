// On a phone a collection's Play, Shuffle, Play on…, Share and ⋯ are the size of an album's: Play and Shuffle
// 48 px tall, the three icons 48 × 48 (they were 44 on a collection and 48 on an album, the same controls in
// two sizes). Where the row is short for its words (a 320 px phone, a larger font size) the icons go to 44 px
// as an album's do, and the row stays one line; Play keeps its icon on a 320 px phone, as before. A collection
// of one song (no Shuffle) keeps its 48 px icons.
// On a computer (1280, 1024, 768 px) the buttons keep their compact size, and every hero's buttons are one height:
// Bookmark and Play on… as its icon were 36 px beside Play and Shuffle's 38 on album, artist, song and collection pages,
// and on a service's own album page (Sources › SoundCloud › a set).
// A touch screen in that layout keeps its 40 px.
// Real UI in Chromium against fixtures (no node), phones at 320, 360 and 412 px (also with the Android app's
// pmDesktop), Android's font size as text zoom, and 1280 px.
//   node tools/ui-collection-hero-size.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'collection-hero-size-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
// Android's font size as the app's WebView applies it (text zoom; as ui-text-zoom-fit.js)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

// The hero's button row: each shown button's id and size, how many lines it takes, and sideways scroll
const row = (page, play) => page.evaluate((play) => {
  const el = document.querySelector(`#main :is(.hero, .artist-hero) .actions:has(> #${play})`);
  if (!el) return null;
  const boxes = [...el.children].filter((e) => e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(); return { id: e.id, w: Math.round(r.width), h: Math.round(r.height), top: r.top, bottom: r.bottom }; });
  let lines = 0; let bottom = -1e9;
  for (const b of [...boxes].sort((a, c) => a.top - c.top)) { if (b.top >= bottom - 1) { lines++; bottom = b.bottom; } else bottom = Math.max(bottom, b.bottom); }
  return { boxes, lines, overflow: document.documentElement.scrollWidth - innerWidth };
}, play);
const fmt = (r) => r.boxes.map((b) => `${b.id}:${b.w}×${b.h}`).join(' ');
// Sizes without the ids, in order: Play's and Shuffle's heights, then the three icons (Play's width follows its
// icon: a collection's Play keeps it on a 320 px phone, where an album's drops it)
// A service's own album page (as tools/ui-source-album-actions.js): Play, Shuffle, the Bookmark and ⋯
const sourceAlbum = {
  '/sources': { body: [{ id: 'soundcloud', name: 'SoundCloud', enabled: true, status: 'signed in' }] },
  '/sources/soundcloud/likes': { body: { tracks: [], playlists: [{ id: 'abc', title: 'Journey', creator: 'Sefa' }] } },
  '/sources/soundcloud/playlists': { body: [] },
  '/sources/soundcloud/items/abc': { body: { title: 'Journey', creator: 'Sefa', year: 2020, url: 'https://soundcloud.com/sefa/sets/journey', image: null, tracks: ['First', 'Second'].map((title, i) => ({ url: `${fx.ORIGIN}/audio/${title.toLowerCase()}.wav`, title, track_no: i + 1, duration_ms: 200000, format: 'mp3' })) } },
};
const shape = (r) => r.boxes.map((b, i) => (i < 2 ? `${b.h}` : `${b.w}×${b.h}`)).join(' ');

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const w of [320, 360, 412]) for (const android of [false, true]) for (const k of [1, 1.3, 2]) {
      if (android && k === 2) continue;
      const at = `${w}${android ? '-android' : ''} at ${Math.round(k * 100)} %`;
      const { context, page, state } = await fx.create(browser, w, { mobile: true, tracks: [fx.track, fx.track2], fixtures: fx.twoSongs });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/album/lib-7'); await page.waitForSelector('#main .hero .actions > #ishuffle');
        if (k !== 1) await textZoom(page, k);
        await page.waitForTimeout(300);
        const album = await row(page, 'iplay');
        await fx.go(page, '/playlist/c1'); await page.waitForSelector('#main .hero .actions > #plshuffle'); await page.waitForSelector('#plsongs .srow');
        if (k !== 1) await textZoom(page, k);
        await page.waitForTimeout(300);
        const pl = await row(page, 'plplay');
        check(pl && pl.boxes.map((b) => b.id).join(' ') === 'plplay plshuffle plzone plshare plmore', `${at}: the collection's row is Play, Shuffle, Play on…, Share, ⋯ (${pl && fmt(pl)})`);
        check(pl && shape(pl) === shape(album), `${at}: its buttons are the album's heights and icon sizes (collection ${pl && fmt(pl)}; album ${fmt(album)})`);
        check(pl && pl.boxes.slice(0, 2).every((b) => b.h === 48), `${at}: Play and Shuffle are 48 px tall (${pl && fmt(pl)})`);
        const icons = pl ? pl.boxes.slice(2) : [];
        const want = w >= 360 && (k === 1 || w === 412 && k < 2) ? 48 : 44;
        check(icons.length === 3 && icons.every((b) => b.w === want && b.h === want), `${at}: Play on…, Share and ⋯ are ${want} × ${want} px (${pl && fmt(pl)})`);
        check(pl && pl.lines === album.lines && pl.lines === (w === 320 && k === 2 ? 2 : 1), `${at}: the row takes ${pl && pl.lines} line(s), as the album's (${album.lines})`);
        check(pl && pl.overflow <= 0, `${at}: nothing scrolls sideways (${pl && pl.overflow})`);
        if (w === 320 && k === 1) check(await page.evaluate(() => getComputedStyle(document.querySelector('#plplay > .ic')).display !== 'none'), `${at}: Play keeps its icon`);
        if (k !== 2) await page.locator('#main .hero').screenshot({ path: path.join(SHOTS, `${w}${android ? '-android' : ''}-${Math.round(k * 100)}.png`) });
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // One song: no Shuffle, and the icons keep 48 px even at 320 px and 200 %
    for (const [w, k] of [[320, 1], [320, 2], [360, 1], [412, 1.3]]) {
      const at = `one song, ${w} at ${Math.round(k * 100)} %`;
      const { context, page } = await fx.create(browser, w, { mobile: true });
      try {
        await fx.go(page, '/playlist/c1'); await page.waitForSelector('#main .hero .actions > #plplay'); await page.waitForSelector('#plsongs .srow');
        if (k !== 1) await textZoom(page, k);
        await page.waitForTimeout(300);
        const pl = await row(page, 'plplay');
        check(pl && pl.boxes.map((b) => b.id).join(' ') === 'plplay plzone plshare plmore', `${at}: Play, Play on…, Share, ⋯ (${pl && fmt(pl)})`);
        check(pl && pl.boxes[0].h === 48 && pl.boxes.slice(1).every((b) => b.w === 48 && b.h === 48), `${at}: Play is 48 px tall and the icons 48 × 48 (${pl && fmt(pl)})`);
        check(pl && pl.lines === 1 && pl.overflow <= 0, `${at}: one line, nothing scrolls sideways (${pl && `${pl.lines} lines, ${pl.overflow}`})`);
      } finally { await context.close(); }
    }

    // Desktop keeps its compact row, and each hero's buttons are as tall as its Play (the icon-only ones were 2 px
    // shorter: an 18 px icon against the words' line), including touch screens with larger text
    for (const [w, touch, zoom] of [[1280, false, 1], [1024, false, 1], [768, false, 1], [768, true, 1], [768, true, 1.5]]) {
      const { context, page } = await fx.create(browser, w, { touch, mobile: touch && zoom > 1, tracks: [fx.track, fx.track2], fixtures: { ...fx.twoSongs, ...sourceAlbum } });
      try {
        const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
        const tag = `${w}${touch ? ' touch' : ''}${zoom > 1 ? ` ${Math.round(zoom * 100)}%` : ''}`;
        check(coarse === touch, `${tag}: the pointer is ${touch ? 'coarse' : 'fine'} (${coarse ? 'coarse' : 'fine'})`);
        for (const [where, play, more] of [['/album/lib-7', 'iplay', 'imore'], ['/artist/lib-11', 'iplay', 'imore'], ['/song/lib-1', 'iplay', 'imore'], ['/playlist/c1', 'plplay', 'plmore'], ['/sources/soundcloud', 'aplay', 'amenu']]) {
          const at = `${tag} ${where}${play === 'aplay' ? ' › a set' : ''}`;
          await fx.go(page, where);
          if (play === 'aplay') await page.click('[data-sitem="abc"]');
          await page.waitForSelector(`#main :is(.hero, .artist-hero) .actions > #${play}`);
          await page.waitForSelector(`#main :is(.hero, .artist-hero) .actions > #${more}`);
          if (zoom > 1) await textZoom(page, zoom);
          await page.waitForTimeout(200);
          const r = await row(page, play);
          const h = r && r.boxes[0].h;
          check(r && r.lines === 1 && r.overflow <= 0, `${at}: one line, nothing scrolls sideways (${r && fmt(r)})`);
          check(r && r.boxes.every((b) => b.h === h), `${at}: every button is as tall as Play, ${h} px (${r && fmt(r)})`);
          if (zoom > 1) check(h > 42 && (await page.evaluate(() => document.documentElement.dataset.shell === 'desktop')), `${at}: Play grows in desktop shell (${h} px)`);
          else check(h === (coarse ? 40 : 38), `${at}: Play is ${coarse ? 40 : 38} px, as before (${h})`);
          if (w === 768) await page.locator('#main :is(.hero, .artist-hero)').screenshot({ path: path.join(SHOTS, `desktop-${w}${touch ? '-touch' : ''}${zoom > 1 ? `-${Math.round(zoom * 100)}` : ''}-${where.split('/')[1]}.png`) });
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
