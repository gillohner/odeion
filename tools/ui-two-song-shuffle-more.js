// Shuffle shows from two songs on a Smart collection and on a service's album page too, as it does on
// Bookmarks and a genre: with one song Shuffle played exactly what Play plays, one more button in the
// hero's row (with none, it was a greyed-out button next to a greyed-out Play). At 360 and 412 px
// phones (also in the Android app) and at 1280 px:
//   * a Smart collection with no song: Play (disabled) and Edit rules, no Shuffle; with one song: Play
//     and Edit rules, Play starts the song with shuffle off; with two: Play, Shuffle and Edit rules,
//     Shuffle plays both with shuffle on;
//   * a service's album with one song it gives an address for (and one it doesn't): Play, ♡ and ⋯, no
//     Shuffle; Play starts that song; with two such songs: Play, Shuffle, ♡ and ⋯, Shuffle plays both
//     with shuffle on;
//   * phone: the row's buttons sit on one line, each at least 44 px; the album's ♡ and ⋯ stay 48 px
//     with ⋯ at the page's right edge, also without Shuffle; no sideways scroll, no page errors;
//   * Android's larger font size (130 %, 200 %) at 360 px: without Shuffle, Play keeps its icon and the
//     row stays on one line (the steps that drop icons are for Play + Shuffle).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-two-song-shuffle-more.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'two-song-shuffle-more-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// Library songs for the Smart collection (the fixture's song, then a second one)
const libSongs = [fx.track, { ...fx.track, id: 2, title: 'Second Light', mbid: null, canonical_uri: `${fx.SONG}?2` }];
const smartFor = (n) => ({ '/smart/s1/tracks': { body: { playlist: { id: 's1', name: 'Late night', rules: [{ field: 'genre', op: 'contains', value: 'jazz' }], matches: 'all', sort: 'random', limit: 100 }, tracks: libSongs.slice(0, n), matched: n } } });

// A service's album: songs with an address, and one the service gives none for (it can't play)
const url = 'https://soundcloud.com/sefa/sets/journey';
const svcSong = (title, i, addr = true) => ({ url: addr ? `https://soundcloud.com/sefa/${title.toLowerCase()}` : '', title, track_no: i + 1, duration_ms: 200000, format: 'mp3' });
const albumFor = (tracks) => ({
  '/sources': { body: [{ id: 'soundcloud', name: 'SoundCloud', enabled: true, status: 'signed in' }] },
  '/sources/soundcloud/likes': { body: { tracks: [], playlists: [{ id: 'abc', title: 'Journey', creator: 'Sefa' }] } },
  '/sources/soundcloud/playlists': { body: [] },
  '/sources/soundcloud/items/abc': { body: { title: 'Journey', creator: 'Sefa', year: 2020, url, image: null, tracks } },
  '/favourites': { body: { uris: [], tracks: [], albums: [], artists: [], other: [] } },
});

const row = (page, sel) => page.evaluate((s) => {
  const acts = document.querySelector(s);
  if (!acts) return null;
  const kids = [...acts.children].filter((e) => getComputedStyle(e).display !== 'none').map((e) => { const b = e.getBoundingClientRect(); const ic = e.querySelector(':scope > .ic'); return { id: e.id, mid: b.top + b.height / 2, right: b.right, w: b.width, h: b.height, off: e.disabled, icon: !!ic && getComputedStyle(ic).display !== 'none' }; });
  return { kids, ids: kids.map((k) => k.id).join(), over: document.documentElement.scrollWidth - innerWidth, inner: innerWidth, font: parseFloat(getComputedStyle(acts.firstElementChild).fontSize) };
}, sel);
const queue = (page, n) => page.waitForFunction((k) => { try { return JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length === k; } catch { return false; } }, n, { timeout: 3000 }).catch(() => {})
  .then(() => page.evaluate(() => { try { return { q: JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((x) => x.title), sh: localStorage.getItem('pm.shuffle') }; } catch { return null; } }));

async function page(browser, width, android, fixtures, tracks) {
  const mobile = width < 600;
  const run = await fx.create(browser, width, { fixtures, ...(tracks ? { tracks } : {}), ...(mobile ? { mobile: true } : {}) });
  if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
  run.press = (sel) => (mobile ? run.page.locator(sel).first().tap() : run.page.locator(sel).first().click());
  return run;
}
const phoneRow = (at, h) => {
  const mids = h.kids.map((k) => k.mid);
  check(Math.max(...mids) - Math.min(...mids) <= 1, `${at}: the buttons sit on one row (${mids.map(Math.round).join(', ')})`);
  check(h.kids.every((k) => k.w >= 44 && k.h >= 44), `${at}: each button is at least 44 px (${h.kids.map((k) => `${k.id} ${Math.round(k.w)}x${Math.round(k.h)}`).join(', ')})`);
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const mobile = width < 600;
      const tag = `${width}${android ? ' android' : ''}`;
      // ---- Smart collection: no song, one, two
      for (const n of [0, 1, 2]) {
        const at = `${tag} smart, ${n} song${n === 1 ? '' : 's'}`;
        const run = await page(browser, width, android, smartFor(n), libSongs);
        const { page: pg, state } = run;
        try {
          await fx.go(pg, '/smart/s1');
          await pg.waitForSelector('#smplay');
          await pg.waitForTimeout(200);
          const h = await row(pg, '#main .hero .actions');
          const want = n > 1 ? 'smplay,smshuffle,smedit' : 'smplay,smedit';
          check(h && h.ids === want, `${at}: ${n > 1 ? 'Play, Shuffle and Edit rules' : 'Play and Edit rules, no Shuffle'} (${h && h.ids})`);
          check(h && h.kids[0].off === (n === 0), `${at}: Play is ${n === 0 ? 'off (nothing to play)' : 'on'}`);
          check(h && h.over <= 0, `${at}: no sideways scroll (${h && h.over})`);
          if (mobile && h) phoneRow(at, h);
          if (width === 360 && !android && n === 2) {
            const hero = await pg.evaluate(() => {
              const art = document.querySelector('#main > .hero > .art')?.getBoundingClientRect();
              const h1 = document.querySelector('#main > .hero h1')?.getBoundingClientRect();
              const play = document.querySelector('#smplay')?.getBoundingClientRect();
              const songs = document.querySelector('#smsongs')?.getBoundingClientRect();
              return art && h1 && play && songs ? { artW: Math.round(art.width), beside: h1.left >= art.right - 1, playBottom: Math.round(play.bottom), songsTop: Math.round(songs.top) } : null;
            });
            check(hero && hero.artW === 112 && hero.beside && hero.playBottom <= 500 && hero.songsTop <= 540, `${at}: Smart collection uses compact 112 px hero (${JSON.stringify(hero)})`);
          }
          if (width !== 412 || android) await pg.screenshot({ path: path.join(SHOTS, `smart-${n}-${tag.replace(' ', '-')}.png`) });
          if (n === 1) {
            await run.press('#smplay');
            const r = await queue(pg, 1);
            check(r && r.q.join() === 'Journey Through Time' && r.sh !== 'on', `${at}: Play starts the song, shuffle off (${JSON.stringify(r)})`);
          } else if (n === 2 && (await pg.$('#smshuffle'))) {
            await run.press('#smshuffle');
            const r = await queue(pg, 2);
            check(r && r.q.slice().sort().join() === 'Journey Through Time,Second Light' && r.sh === 'on', `${at}: Shuffle plays both with shuffle on (${JSON.stringify(r)})`);
          }
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await run.context.close(); }
      }
      // ---- A service's album: one playable song (and one it can't play), two playable songs
      for (const [k, tracks, two] of [['one song to play', [svcSong('First', 0), svcSong('Gone', 1, false)], false], ['two songs to play', [svcSong('First', 0), svcSong('Second', 1)], true]]) {
        const at = `${tag} service album, ${k}`;
        const run = await page(browser, width, android, albumFor(tracks));
        const { page: pg, state } = run;
        try {
          await fx.go(pg, '/sources/soundcloud');
          await run.press('[data-sitem="abc"]');
          await pg.waitForSelector('#main .tracks .track');
          await pg.waitForTimeout(200);
          const h = await row(pg, '#main .artist-hero .actions');
          const want = two ? 'aplay,ashuffle,aheart,amenu' : 'aplay,aheart,amenu';
          check(h && h.ids === want, `${at}: ${two ? 'Play, Shuffle, ♡ and ⋯' : 'Play, ♡ and ⋯, no Shuffle'} (${h && h.ids})`);
          check(h && h.over <= 0, `${at}: no sideways scroll (${h && h.over})`);
          if (mobile && h) {
            phoneRow(at, h);
            const by = Object.fromEntries(h.kids.map((x) => [x.id, x]));
            check(by.aheart && by.amenu && [by.aheart.w, by.aheart.h, by.amenu.w, by.amenu.h].every((v) => Math.round(v) === 48), `${at}: ♡ and ⋯ are 48 px, as with Shuffle (${by.amenu && [by.aheart.w, by.aheart.h, by.amenu.w, by.amenu.h].map(Math.round).join('/')})`);
            check(by.amenu && Math.abs(by.amenu.right - (h.inner - 14)) <= 1, `${at}: ⋯ ends at the page's right edge (${by.amenu && Math.round(by.amenu.right)} of ${h.inner})`);
          }
          if (width !== 412 || android) await pg.screenshot({ path: path.join(SHOTS, `album-${two ? 2 : 1}-${tag.replace(' ', '-')}.png`) });
          if (!two) {
            await run.press('#aplay');
            const r = await queue(pg, 1);
            check(r && r.q.join() === 'First' && r.sh !== 'on', `${at}: Play starts the one song with an address, shuffle off (${JSON.stringify(r)})`);
          } else if (await pg.$('#ashuffle')) {
            await run.press('#ashuffle');
            const r = await queue(pg, 2);
            check(r && r.q.slice().sort().join() === 'First,Second' && r.sh === 'on', `${at}: Shuffle plays both with shuffle on (${JSON.stringify(r)})`);
          }
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await run.context.close(); }
      }
    }
  } finally { await browser.close(); }
  // Android's larger font size (the app's WebView applies it as text zoom), one song: no Shuffle, so
  // Play keeps its icon, and the row stays on one line
  const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
  try {
    for (const k of [130, 200]) {
      for (const [what, fixtures, go, sel] of [
        ['smart, 1 song', smartFor(1), async (pg) => { await fx.go(pg, '/smart/s1'); await pg.waitForSelector('#smplay'); }, '#main .hero .actions'],
        ['service album, one song to play', albumFor([svcSong('First', 0), svcSong('Gone', 1, false)]), async (pg) => { await fx.go(pg, '/sources/soundcloud'); await pg.locator('[data-sitem="abc"]').tap(); await pg.waitForSelector('#main .tracks .track'); }, '#main .artist-hero .actions'],
      ]) {
        const at = `360 at ${k} % ${what}`;
        const run = await page(zoomed, 360, true, fixtures, libSongs);
        try {
          await go(run.page);
          await run.page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${k}%; text-size-adjust: ${k}%; }` });
          await run.page.waitForTimeout(250);
          const h = await row(run.page, sel);
          check(h && h.font > 14 * (1 + (k / 100 - 1) / 2), `${at}: the larger font took effect (${h && h.font} px)`);
          check(h && !h.ids.includes('shuffle') && h.kids[0].icon, `${at}: no Shuffle, and Play keeps its icon (${h && h.ids})`);
          if (h) phoneRow(at, h);
          check(h && h.over <= 0, `${at}: no sideways scroll (${h && h.over})`);
          if (what.startsWith('smart')) {
            const stack = await run.page.evaluate(() => {
              const art = document.querySelector('#main > .hero > .art')?.getBoundingClientRect();
              const h1 = document.querySelector('#main > .hero h1')?.getBoundingClientRect();
              return art && h1 ? { artW: Math.round(art.width), beside: h1.left >= art.right - 1, stacked: h1.top >= art.bottom - 1 } : null;
            });
            check(stack && (k === 200 ? (stack.artW === 96 && stack.stacked) : (stack.artW === 112 && stack.beside)), `${at}: ${k === 200 ? 'cover stacks above title at 200%' : 'cover sits beside title at 130%'} (${JSON.stringify(stack)})`);
          }
          await run.page.screenshot({ path: path.join(SHOTS, `zoom-${k}-${what.split(',')[0].replace(' ', '-')}.png`) });
        } finally { await run.context.close(); }
      }
    }
  } finally { await zoomed.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
