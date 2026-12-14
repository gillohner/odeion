// A Smart collection's Play and Shuffle, and a shared collection's Play, spin while the music
// starts, as every page's Play does. Before, they were missing from the presses the player bar
// watches (12-player-bar.js), so on those pages nothing showed the press was taken until the music
// came (the bar's "Starting on This browser…" alone), while Bookmarks, a genre, an album or a
// collection spun the button pressed.
//   * a Smart collection of six songs: Play spins, and Shuffle spins;
//   * someone's shared collection of six songs in your library: Play spins (it has no Shuffle);
//   * Bookmarks and a genre, the same (they already did: kept as the same check);
//   * the press spins only the button pressed (not its neighbour).
// At 1280, 1024 and 768 px, and the phone shell at 412 and 360 px. Isolated API fixtures; no node needed.
//   node tools/ui-head-play-spins.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'head-play-spins-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const tracks = Array.from({ length: 6 }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, canonical: `https://example.com/song/${i + 1}` }));
const smart = (ts) => ({ '/smart/s1/tracks': { body: { playlist: { id: 's1', name: 'Mix', rules: [], matches: 'all' }, tracks: ts, matched: ts.length } } });
const favs = (ts) => ({ '/favourites': { body: { uris: ts.map((t) => `track:${t.id}`), tracks: ts, albums: [], artists: [], other: [] } } });
const KEY = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o'; const ID = '0035WKVKQDHSM';
const shared = (ts) => ({
  [`/shared/${KEY}/playlists/${ID}`]: { body: {
    summary: { id: ID, name: 'Night drives', items: ts.length, link: 'https://example.com/night-drives', description: '' },
    entries: ts.map((t) => ({ kind: 'track', uri: t.canonical })),
    play_from: { order: { order: ['library'], services: [] }, own_order: false, items: ts.map((t, i) => ({ index: i, uri: t.canonical, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) },
  } },
  // (its library songs are read one by one before they play)
  ...Object.fromEntries(ts.map((t) => [`/library/tracks/${t.id}`, { body: t }])),
});
const genre = (ts) => ({ '/library/genres/5': { body: { genre: { id: 5, name: 'Jazz', albums: 1, tracks: ts.length }, albums: [], tracks: ts } } });

const PAGES = [
  ['the Smart collection', '/smart/s1', '#smplay', '#smshuffle', smart],
  ['Bookmarks', '/favourites', '#favplay', '#favshuffle', favs],
  ['the genre', '/genre/5', '#gplay', '#gshuffle', genre],
  ['the shared collection', `/shared/${KEY}/${ID}`, '#shplay', null, shared],
];

// Every element that took the `starting` class, by id, from the page's first paint (a start can
// be quick: polling could miss it)
const watchSpins = () => {
  window.__spins = [];
  const start = () => new MutationObserver((ms) => {
    for (const m of ms) if (m.target.classList && m.target.classList.contains('starting') && !(m.oldValue || '').split(/\s+/).includes('starting')) window.__spins.push(m.target.id || m.target.getAttribute('aria-label') || m.target.className);
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360]) {
      for (const [what, route, play, shuffle, fixtures] of PAGES) {
        for (const pressed of [play, shuffle].filter(Boolean)) {
          const other = pressed === play ? shuffle : play;
          const at = `${width} ${what} ${pressed === play ? 'Play' : 'Shuffle'}`;
          const { page, context, state } = await fx.create(browser, width, { tracks, mobile: width < 600, fixtures: fixtures(tracks) });
          try {
            await page.addInitScript(watchSpins);
            await fx.go(page, route);
            const found = await page.locator(pressed).waitFor({ timeout: 5000 }).then(() => true, () => false);
            check(found, `${at}: the button is there`);
            if (!found) continue;
            await page.evaluate(() => { window.__spins = []; });
            await page.click(pressed);
            const spun = await page.waitForFunction((id) => window.__spins.includes(id), pressed.slice(1), { timeout: 2000 }).then(() => true, () => false);
            if (width === 1280 && pressed === play) await page.screenshot({ path: path.join(SHOTS, `${what.replace(/\W+/g, '-')}-${width}.png`) });
            check(spun, `${at}: it spins while the music starts (${JSON.stringify(await page.evaluate(() => window.__spins))})`);
            if (other) check(!(await page.evaluate((id) => window.__spins.includes(id), other.slice(1))), `${at}: only the button pressed spins, not ${other}`);
            await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length > 0, null, { timeout: 3000 }).catch(() => {});
            const n = await page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length; } catch { return -1; } });
            check(n === tracks.length, `${at}: the ${tracks.length} songs are queued (${n})`);
            check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
