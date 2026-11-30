// A song page's "On the album" is a list row per album (docs/ux/12-item-page.html), as a
// Collections list row: a small cover, the album's title and year, Play; the row opens the album.
// It was a tile: on a phone one album took half the screen's width and ~300 px of height, for an
// album the page already names in its title line. At 360 and 412 px (also in the Android app) and
// 1280 px, a song on two albums (one with a year, one without):
//   * the section has a row per album, no tile; each row is at most 72 px tall, and the section is
//     shorter than the tiles were (two albums: under 200 px);
//   * the cover is 44 px with the album's initials on its colours (never an empty square) and the
//     tile's source badge, and is decoration for screen readers; the row says the album's name,
//     year and where it is from;
//   * Play is a 44 px target on a phone, drawn 44 px as Versions' Play and in its column (it was
//     36 px, its icon a few px left of the one under it), starts the album's songs and stays on the
//     song's page;
//   * a tap (or Enter on the row, on a computer) opens the album; no sideways scroll, no page errors.
// Real candidate assets, isolated responses: node tools/ui-song-album-row.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'song-album-row-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const sefa = { id: 11, name: 'Sefa' };
const tracks = [
  { ...fx.track, id: 1, title: 'Journey Through Time', artists: [sefa], album: { id: 7, title: 'Journey', year: 2019 }, duration_ms: 240000 },
  { ...fx.track, id: 2, title: 'Second Step', artists: [sefa], album: { id: 7, title: 'Journey', year: 2019 }, duration_ms: 180000 },
];
// The song is also on a collection the library doesn't have (no year known)
const song = fx.itemPage('song', 'lib-1', tracks);
song.albums = [...song.albums, { id: 'mb-best-of', title: 'Best of Sefa', year: null, image: null, page: '' }];
const fixtures = { '/item/song/lib-1': { body: song }, ...Object.fromEntries(tracks.map((t) => [`/library/tracks/${t.id}`, { body: t }])) };

const read = (page) => page.evaluate(() => {
  const sec = document.querySelector('#ialbums');
  if (!sec) return null;
  const rows = [...sec.querySelectorAll('.list-row')].map((r) => {
    const b = r.getBoundingClientRect(); const art = r.querySelector('.art'); const ab = art && art.getBoundingClientRect();
    const play = r.querySelector('[data-tileplay]'); const pb = play && play.getBoundingClientRect();
    const reach = play && getComputedStyle(play, '::before');
    const rb = reach && reach.content !== 'none' && reach.position === 'absolute' ? { w: pb.width - parseFloat(reach.left) - parseFloat(reach.right), h: pb.height - parseFloat(reach.top) - parseFloat(reach.bottom) } : null;
    return {
      h: Math.round(b.height), name: (r.querySelector('.name') || {}).textContent, sub: (r.querySelector('.sub') || {}).textContent || '',
      label: r.getAttribute('aria-label'), title: r.title, focusable: r.tabIndex >= 0,
      badge: (() => { const bd = art && art.querySelector('.src-badge.cover'); if (!bd) return null; const bb = bd.getBoundingClientRect(); return { hidden: bd.getAttribute('aria-hidden') === 'true', inside: bb.left >= ab.left && bb.right <= ab.right && bb.top >= ab.top && bb.bottom <= ab.bottom, w: Math.round(bb.width) }; })(),
      art: art && { w: Math.round(ab.width), h: Math.round(ab.height), bg: getComputedStyle(art).backgroundImage, text: (art.querySelector('span') || {}).textContent, hidden: art.getAttribute('aria-hidden') === 'true' },
      play: play && { w: Math.max(pb.width, rb ? rb.w : 0), h: Math.max(pb.height, rb ? rb.h : 0), drawn: `${Math.round(pb.width)}x${Math.round(pb.height)}`, mid: Math.round(pb.left + pb.width / 2), label: play.getAttribute('aria-label') },
    };
  });
  // Versions' Play, the section under it: the same button, drawn the same and in the same column
  const vp = document.querySelector('#iversions [data-vplay]'); const vb = vp && vp.getBoundingClientRect();
  return { vplay: vb && { drawn: `${Math.round(vb.width)}x${Math.round(vb.height)}`, mid: Math.round(vb.left + vb.width / 2) }, tiles: sec.querySelectorAll('.tile').length, h: Math.round(sec.getBoundingClientRect().height), rows, over: document.documentElement.scrollWidth - innerWidth };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const at = `${w}${android ? ' android' : ''}`;
      const phone = w < 600;
      const { page, context, state } = await fx.create(browser, w, { mobile: phone, tracks, fixtures });
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      try {
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#ialbums', { timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(300);
        const r = await read(page);
        if (!r) { check(false, `${at}: the song page has On the album`); continue; }
        await page.locator('#ialbums').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `song-album-row-${at.replace(' ', '-')}.png`) });
        check(r.tiles === 0 && r.rows.length === 2, `${at}: a row per album, no tile (${r.rows.length} rows, ${r.tiles} tiles)`);
        check(r.rows.length > 0 && r.rows.every((x) => x.h <= 72), `${at}: each row is at most 72 px tall (${r.rows.map((x) => x.h)})`);
        check(r.h < 200, `${at}: the section is under 200 px tall (${r.h})`);
        const [a, b] = r.rows;
        check(!!a && a.name === 'Journey' && a.sub === '2019' && !!b && b.name === 'Best of Sefa' && b.sub === '', `${at}: the albums' titles, and the year where it is known (${r.rows.map((x) => `${x.name}/${x.sub}`)})`);
        check(!!a && a.label === 'Journey, 2019, from your library' && !!b && b.label === 'Best of Sefa' && r.rows.every((x) => x.focusable), `${at}: each row is reachable and named, with where it plays from when known (${r.rows.map((x) => x.label)})`);
        check(r.rows.length > 0 && r.rows.every((x) => x.title === x.name), `${at}: a long title is whole in the row's tooltip`);
        check(!!a && !!a.badge && a.badge.hidden && a.badge.inside && a.badge.w === 16 && !!b && !b.badge, `${at}: the library album's cover has the small source badge in its corner, as a tile had (${JSON.stringify(a && a.badge)})`);
        check(r.rows.length > 0 && r.rows.every((x) => x.art && x.art.w === 44 && x.art.h === 44 && /linear-gradient/.test(x.art.bg) && x.art.hidden), `${at}: a 44 px cover on the album's colours, decoration for screen readers`);
        check(!!a && a.art && a.art.text === 'J' && !!b && b.art && b.art.text === 'BS', `${at}: the cover shows the album's initials (${r.rows.map((x) => x.art && x.art.text)})`);
        check(r.rows.length > 0 && r.rows.every((x) => x.play && x.play.label === `Play ${x.name}`), `${at}: each row has Play, named for its album`);
        if (phone) check(r.rows.length > 0 && r.rows.every((x) => x.play.w >= 44 && x.play.h >= 44), `${at}: Play is a 44 px target (${r.rows.map((x) => x.play && `${Math.round(x.play.w)}x${Math.round(x.play.h)}`)})`);
        if (phone) check(!!r.vplay && r.rows.length > 0 && r.rows.every((x) => x.play.drawn === '44x44' && x.play.drawn === r.vplay.drawn && x.play.mid === r.vplay.mid), `${at}: Play is drawn as Versions' Play, 44 px, in the same column (${r.rows.map((x) => x.play && `${x.play.drawn}@${x.play.mid}`)} vs ${r.vplay && `${r.vplay.drawn}@${r.vplay.mid}`})`);
        check(r.over <= 0, `${at}: no sideways scroll (${r.over})`);
        // Play starts the album's songs and stays on the song's page
        await page.locator('#ialbums [data-tileplay="0"]').click();
        const queued = () => page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((q) => q.title));
        const want = JSON.stringify(['Journey Through Time', 'Second Step']);
        for (let i = 0; i < 30 && JSON.stringify(await queued()) !== want; i++) await page.waitForTimeout(100);
        check(JSON.stringify(await queued()) === want, `${at}: Play starts the album's songs (${await queued()})`);
        check(new URL(page.url()).pathname === '/song/lib-1', `${at}: Play stays on the song's page (${new URL(page.url()).pathname})`);
        // The row opens the album: a tap on a phone, Enter on a computer
        if (phone) await page.locator('#ialbums [data-tile="0"] .name').tap();
        else { await page.locator('#ialbums [data-tile="0"]').focus(); await page.keyboard.press('Enter'); }
        await page.waitForFunction(() => location.pathname === '/album/lib-7', null, { timeout: 4000 }).catch(() => {});
        check(new URL(page.url()).pathname === '/album/lib-7', `${at}: the row opens the album (${new URL(page.url()).pathname})`);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
      } catch (e) { check(false, `${at}: ${String(e.message || e).split('\n')[0]}`); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
