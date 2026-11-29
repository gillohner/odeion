// Bookmarks and a genre have Shuffle beside their Play, as an album, an artist and a collection do.
// Before, Bookmarks had only "Play songs" and a genre only "Play all": shuffling them took Play, then
// the bar's shuffle (two presses, and the first song was always the list's first).
//   * Bookmarks with songs: Play songs (primary) then Shuffle (outline, the shuffle icon) on one row,
//     level with each other; Shuffle starts the bookmarked songs with shuffle on, Play songs with it off;
//   * a genre: Play all then Shuffle, the same;
//   * one bookmarked song (or a genre of one song): no Shuffle, Play alone;
//   * Shuffle spins while the music starts, as every page's Play;
//   * nothing wider than the screen; on the narrowest phones Shuffle is its word only, as elsewhere.
// At 1280, 1024 and 768 px, and the phone shell at 412 and 360 px. Isolated API fixtures; no node needed.
//   node tools/ui-bookmarks-shuffle.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'bookmarks-shuffle-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const tracks = Array.from({ length: 6 }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, canonical: `https://example.com/song/${i + 1}` }));
const favs = (ts) => ({ '/favourites': { body: { uris: ts.map((t) => `track:${t.id}`), tracks: ts, albums: [], artists: [], other: [] } } });
const genre = (ts) => ({ '/library/genres/5': { body: { genre: { id: 5, name: 'Jazz', albums: 1, tracks: ts.length }, albums: [], tracks: ts } } });

// The head's Play and Shuffle: where they are and how they look
const head = (page, play, shuffle) => page.evaluate(([play, shuffle]) => {
  const one = (sel) => { const b = document.querySelector(sel); if (!b) return null; const r = b.getBoundingClientRect(); const ic = b.querySelector(':scope > svg.ic'); return { primary: b.classList.contains('primary'), icon: ic && getComputedStyle(ic).display !== 'none' ? (ic.querySelector('use') || {}).getAttribute?.('href') : null, text: b.textContent.trim(), left: r.left, right: r.right, mid: r.top + r.height / 2, next: b.nextElementSibling ? b.nextElementSibling.id : null }; };
  return { play: one(play), shuffle: one(shuffle), sw: document.documentElement.scrollWidth, iw: innerWidth };
}, [play, shuffle]);
const shuffleOn = (page) => page.evaluate(() => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b ? b.getAttribute('aria-pressed') === 'true' : null; });
const queued = (page) => page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length; } catch { return -1; } });

const PAGES = [
  ['Bookmarks', '/favourites', '#favplay', '#favshuffle', 'Play songs', favs],
  ['the genre', '/genre/5', '#gplay', '#gshuffle', 'Play all', genre],
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360]) {
      for (const [what, route, play, shuffle, playWords, fixtures] of PAGES) {
        const at = `${width} ${what}`;
        // Six songs: Play and Shuffle
        {
          const { page, context, state } = await fx.create(browser, width, { tracks, mobile: width < 600, fixtures: fixtures(tracks) });
          try {
            await fx.go(page, route);
            const found = await page.locator(play).waitFor({ timeout: 5000 }).then(() => true, () => false);
            check(found, `${at}: ${playWords} is there`);
            if (!found) continue;
            const h = await head(page, play, shuffle);
            await page.screenshot({ path: path.join(SHOTS, `${what.replace(/\W+/g, '-')}-${width}.png`) });
            check(h.play.primary && h.play.text === playWords, `${at}: ${playWords} is the primary button (${h.play.text})`);
            check(!!h.shuffle, `${at}: Shuffle is beside it`);
            if (!h.shuffle) continue;
            check(!h.shuffle.primary, `${at}: Shuffle is an outline button, one primary per head`);
            check(h.shuffle.text === 'Shuffle', `${at}: its label is "Shuffle" (${h.shuffle.text})`);
            check(h.shuffle.icon === (width >= 380 ? '#i-shuffle' : null), `${at}: ${width >= 380 ? 'the shuffle icon' : 'its word only on the narrowest phones'} (${h.shuffle.icon})`);
            check(h.play.next === shuffle.slice(1) && Math.abs(h.play.mid - h.shuffle.mid) <= 1 && h.shuffle.left > h.play.right, `${at}: Shuffle comes right after ${playWords}, on its row (${h.play.mid} / ${h.shuffle.mid})`);
            check(h.shuffle.right <= width && h.sw <= h.iw, `${at}: nothing wider than the screen (right ${h.shuffle.right}, scrollWidth ${h.sw} / ${h.iw})`);
            // Shuffle: the songs, shuffle on, and it spins while they start
            await page.click(shuffle);
            const spun = await page.waitForFunction((s) => { const el = document.querySelector(s); return el && el.classList.contains('starting'); }, shuffle, { timeout: 2000 }).then(() => true, () => false);
            check(spun, `${at}: Shuffle spins while the music starts`);
            await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length > 0, null, { timeout: 3000 }).catch(() => {});
            check(await queued(page) === tracks.length, `${at}: Shuffle queues the ${tracks.length} songs (${await queued(page)})`);
            check(await shuffleOn(page) === true, `${at}: Shuffle turns shuffle on`);
            // Play: the same songs, in order (shuffle off)
            await page.click(play);
            await page.waitForFunction(() => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b && b.getAttribute('aria-pressed') === 'false'; }, null, { timeout: 3000 }).catch(() => {});
            check(await shuffleOn(page) === false, `${at}: ${playWords} plays in order (shuffle off)`);
            // (the queue is saved a moment after the press: wait for the list's order, up to 3 s)
            await page.waitForFunction((want) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id).join(',') === want, tracks.map((t) => t.id).join(','), { timeout: 3000 }).catch(() => {});
            const order = await page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id).join(','));
            check(order === tracks.map((t) => t.id).join(','), `${at}: ${playWords} queues the songs in the list's order (${order})`);
            check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
        // One song: Play alone
        {
          const { page, context } = await fx.create(browser, width, { tracks: tracks.slice(0, 1), mobile: width < 600, fixtures: fixtures(tracks.slice(0, 1)) });
          try {
            await fx.go(page, route);
            await page.locator(play).waitFor({ timeout: 5000 }).catch(() => {});
            const h = await head(page, play, shuffle);
            check(!!h.play && !h.shuffle, `${at}, one song: ${playWords} alone, no Shuffle`);
          } finally { await context.close(); }
        }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
