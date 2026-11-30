// While a search runs, Search's Artists and Albums wait as a tile: the cover and the tile's two
// text lines (title, then artist or year), as Home's rows wait. They waited as a bare square, so
// when the answer came each section grew by the text lines (48 px on a phone) and everything under
// it jumped. At 360 and 412 px (also in the Android app) and 1280 px, the search held until measured:
//   * while it waits, Artists and Albums each show placeholder tiles (a cover and two text lines),
//     hidden from screen readers, in the grid (on a phone the sideways row) the covers come in;
//   * a placeholder tile is as tall and as wide as the tile that replaces it;
//   * on a phone (one row each) the Artists and Albums sections don't change height when the answer
//     comes, so the Albums heading moves no more than the Artists heading does;
//   * no sideways scroll, no page errors.
// Real candidate assets, isolated responses: node tools/ui-search-tile-wait.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'search-tile-wait-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// Six of each, as a real search finds; no exact match, so no Top result card comes above them
const NAMES = ['Journey', 'Journey Band', 'Journey South', 'Journeyman', 'The Journey', 'Journey Home'];
const searchHits = [
  ...NAMES.map((t, i) => ({ kind: 'artist', id: i ? `mb-artist-${i}` : 'lib-11', title: `${t} Artists`, subtitle: '', keys: [`artist:${i ? `mb${i}` : 11}`] })),
  ...NAMES.map((t, i) => ({ kind: 'album', id: i ? `mb-album-${i}` : 'lib-7', title: `${t} Record`, subtitle: 'Sefa', keys: [`album:${i ? `mb${i}` : 7}`] })),
  ...NAMES.map((t, i) => ({ kind: 'song', id: `lib-${i + 1}`, title: `${t} Song`, subtitle: 'Sefa', keys: [`track:${i + 1}`], track_id: i + 1 })),
];
const tracks = NAMES.map((t, i) => ({ ...fx.track, id: i + 1, title: `${t} Song` }));

const read = (page) => page.evaluate(() => {
  const box = (el) => el && el.getBoundingClientRect();
  const sec = (k) => {
    const s = document.querySelector(`#sresults [data-skind="${k}"]`); if (!s) return null;
    const grid = s.querySelector(':scope > .grid, :scope > .sk-grid');
    const tile = grid && grid.firstElementChild; const art = tile && tile.querySelector('.art');
    return {
      h: Math.round(box(s).height), head: Math.round(box(s.querySelector('h3')).top + scrollY),
      waiting: s.querySelectorAll('.sk-tile').length, bare: [...s.querySelectorAll('.skeleton')].filter((x) => !x.closest('.sk-tile')).length,
      hidden: !!grid && grid.getAttribute('aria-hidden') === 'true', lines: tile ? tile.querySelectorAll(':scope > .t, :scope > .a').length : 0,
      tileH: tile ? Math.round(box(tile).height) : 0, tileW: tile ? Math.round(box(tile).width) : 0,
      art: art ? [Math.round(box(art).width), Math.round(box(art).height)] : null,
      rows: grid ? new Set([...grid.children].map((c) => Math.round(box(c).top))).size : 0,
    };
  };
  return { artist: sec('artist'), album: sec('album'), over: document.documentElement.scrollWidth - innerWidth };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const at = `${w}${android ? ' android' : ''}`;
      const phone = w < 600;
      const run = await fx.create(browser, w, { mobile: phone, tracks });
      const { page, context } = run;
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      let hold = true;
      await page.route(/\/v1\/search\?/, async (r) => {
        while (hold) await new Promise((res) => setTimeout(res, 50));
        return r.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'library' }, body: JSON.stringify({ source: 'library', status: 'ok', hits: searchHits, counts: [] }) + '\n' });
      });
      try {
        await fx.go(page, '/search?q=journey');
        await page.waitForSelector('#sresults [data-skind="album"] .skeleton', { timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(200);
        const wait = await read(page);
        await page.screenshot({ path: path.join(SHOTS, `waiting-${at.replace(' ', '-')}.png`) });
        hold = false;
        await page.waitForSelector('#sresults [data-skind="album"] .tile:not(.sk-tile)', { timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(400);
        const done = await read(page);
        await page.screenshot({ path: path.join(SHOTS, `answered-${at.replace(' ', '-')}.png`) });
        if (!wait.artist || !wait.album || !done.artist || !done.album) { check(false, `${at}: Artists and Albums are drawn while waiting and after (${!!wait.artist}/${!!wait.album}, ${!!done.artist}/${!!done.album})`); continue; }
        for (const k of ['artist', 'album']) {
          const a = wait[k]; const b = done[k];
          check(a.waiting >= 1 && a.bare === 0 && a.lines === 2, `${at} ${k}: waits as a tile with its two text lines (${a.waiting} tiles, ${a.bare} bare squares, ${a.lines} lines)`);
          check(a.hidden, `${at} ${k}: the placeholder is hidden from screen readers`);
          check(b.waiting === 0 && b.lines === 2, `${at} ${k}: the answer replaces it (${b.waiting} placeholders left)`);
          check(Math.abs(a.tileH - b.tileH) <= 1 && Math.abs(a.tileW - b.tileW) <= 1, `${at} ${k}: a placeholder tile is the tile's size (${a.tileW}x${a.tileH} -> ${b.tileW}x${b.tileH})`);
          check(!!a.art && a.art[0] === a.art[1] && Math.abs(a.art[0] - b.art[0]) <= 1, `${at} ${k}: its cover is square and the cover's width (${a.art} -> ${b.art})`);
          if (phone) check(b.rows === 1 && Math.abs(a.h - b.h) <= 1, `${at} ${k}: the section keeps its height when the answer comes (${a.h} -> ${b.h} px)`);
        }
        if (phone) {
          const moved = (k) => done[k].head - wait[k].head;
          check(moved('album') - moved('artist') <= 1, `${at}: the Albums heading moves no more than the Artists heading (${moved('artist')} / ${moved('album')} px)`);
        }
        check(wait.over <= 0 && done.over <= 0, `${at}: no sideways scroll (${wait.over}, ${done.over})`);
        check(!run.state.errors.length, `${at}: no page errors (${run.state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // A keyboard: the songs are in (one source answered) while Artists and Albums still wait for
    // another. ↓ from the search box walks the results, never onto a cover still loading (it is
    // hidden from screen readers and opens nothing)
    {
      const run = await fx.create(browser, 1280, { tracks });
      const { page, context } = run;
      const songs = searchHits.filter((h) => h.kind === 'song');
      await context.addInitScript((line) => {
        const real = window.fetch;
        window.fetch = (u, o) => {
          if (!String(u).includes('/v1/search?')) return real(u, o);
          const enc = new TextEncoder();
          // (the library's line comes at once; the other source never answers while this runs)
          const body = new ReadableStream({ start(c) { c.enqueue(enc.encode(line + '\n')); } });
          return Promise.resolve(new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'x-pm-sources': 'library,deezer' } }));
        };
      }, JSON.stringify({ source: 'library', status: 'ok', hits: songs, counts: [] }));
      try {
        await fx.go(page, '/search?q=journey');
        await page.waitForSelector('#sresults [data-skind="song"] .srow', { timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(300);
        const waiting = await page.evaluate(() => ['artist', 'album'].map((k) => document.querySelectorAll(`#sresults [data-skind="${k}"] .sk-tile`).length));
        check(waiting.every((n) => n > 0), `1280 keys: Artists and Albums still wait while the songs are in (${waiting})`);
        await page.focus('#search');
        const seen = [];
        for (let i = 0; i < 4; i++) {
          await page.keyboard.press('ArrowDown');
          seen.push(await page.evaluate(() => { const k = document.querySelector('#sresults .kfocus'); return k ? (k.matches('.sk-tile') ? 'placeholder' : k.matches('.srow') ? 'song' : k.matches('.toprow') ? 'top' : k.className) : 'none'; }));
        }
        check(seen.every((s) => s === 'top' || s === 'song') && seen.slice(1).every((s) => s === 'song'), `1280 keys: ↓ goes from the Top result to the songs, not onto a loading cover (${seen.join(', ')})`);
        const said = await page.evaluate(() => (document.querySelector('#sresults-said') || {}).textContent || '');
        check(/Song/.test(said) && !/^\s*[ ,\s]*\(/.test(said), `1280 keys: the line read out names the song (${JSON.stringify(said)})`);
        check(!run.state.errors.length, `1280 keys: no page errors (${run.state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
