// Bookmarks at scale: past 12 bookmarked items (albums + artists + songs + other services), the
// page head gets "Filter bookmarks" ("Filter" on phones) to filter across all four sections at once,
// hiding empty sections, showing "N shown" and "No bookmark matches", and clearing on Escape.
// Bookmarks' Songs section also gets Select (with Play, Queue, Collection, Tag and Remove) so
// multiple bookmarked songs can be queued, collected, tagged or unbookmarked in one action.
// At 1280, 1024, 768, 412 and 360 px. Isolated API fixtures; no node needed.
//   node tools/ui-bookmarks-scale.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'bookmarks-scale-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const makeTracks = () => [
  { ...fx.track, id: 1, title: 'Ambient Dawn', artists: [{ id: 10, name: 'Solaris' }], album: { id: 100, title: 'Glass Sky', year: 2021 } },
  { ...fx.track, id: 2, title: 'Deep Techno', artists: [{ id: 11, name: 'Klang' }], album: { id: 101, title: 'Night Shift', year: 2022 } },
  { ...fx.track, id: 3, title: 'Ambient Echo', artists: [{ id: 12, name: 'Vesper' }], album: { id: 102, title: 'Horizon', year: 2020 } },
  { ...fx.track, id: 4, title: 'Morning Jazz', artists: [{ id: 13, name: 'Trio Nord' }], album: { id: 103, title: 'Blue Note', year: 2019 } },
  { ...fx.track, id: 5, title: 'Drift Song', artists: [{ id: 14, name: 'Ambient Ensemble' }], album: { id: 104, title: 'Stillness', year: 2023 } },
  { ...fx.track, id: 6, title: 'Solar Flare', artists: [{ id: 15, name: 'Helios' }], album: { id: 105, title: 'Pulse', year: 2024 } },
];
const ALBUMS = [
  { id: 100, title: 'Ambient Fields', album_artist: 'Solaris', year: 2021 },
  { id: 101, title: 'Night Shift', album_artist: 'Klang', year: 2022 },
  { id: 102, title: 'Horizon', album_artist: 'Vesper', year: 2020 },
  { id: 103, title: 'Blue Note', album_artist: 'Trio Nord', year: 2019 },
];
const ARTISTS = [
  { id: 10, name: 'Solaris' },
  { id: 11, name: 'Ambient Collective' },
  { id: 12, name: 'Vesper' },
];
const OTHER = [
  'https://audius.co/solaris/ambient-waves',
  'https://archive.org/details/midnight-dub',
];
const DESCRIBED = OTHER.map((u, i) => ({
  uri: u, page: u, title: i === 0 ? 'Ambient Waves' : 'Midnight Dub', artist: i === 0 ? 'Solaris' : 'Dub Unit', site: new URL(u).hostname, also_on: [], kind: 'track',
}));

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360]) {
      const phone = width < 600;
      // 12 items: no filter, Select present for >= 2 songs
      {
        const ts = makeTracks().slice(0, 6);
        const favs = { uris: ts.map((t) => `track:${t.id}`), albums: ALBUMS, artists: ARTISTS.slice(0, 2), tracks: ts, other: [] };
        const { page, context, state } = await fx.create(browser, width, { tracks: ts, mobile: phone, fixtures: { '/favourites': { body: favs } } });
        try {
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favsongs [data-selstart]', { timeout: 6000 });
          check(await page.locator('#filter').count() === 0, `${width} 12 items: no filter box`);
          check(await page.locator('#favsongs [data-selstart]').count() === 1, `${width} 12 items: Songs has Select`);
          check(!state.errors.length, `${width} 12 items: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }

      // 15 items (4 albums + 3 artists + 6 songs + 2 other): filter + Select + Remove
      {
        let tracks = makeTracks();
        let favs = { uris: tracks.map((t) => `track:${t.id}`), albums: ALBUMS, artists: ARTISTS, tracks, other: OTHER };
        const deletedIds = [];
        const { page, context, state } = await fx.create(browser, width, { tracks, mobile: phone, fixtures: { '/discover/describe': { body: DESCRIBED } } });
        await page.route('**/v1/favourites**', (r) => {
          const req = r.request();
          if (req.method() === 'DELETE') {
            const u = new URL(req.url());
            const tid = Number(u.searchParams.get('track_id'));
            deletedIds.push(tid);
            tracks = tracks.filter((t) => t.id !== tid);
            favs = { ...favs, uris: tracks.map((t) => `track:${t.id}`), tracks };
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: `track:${tid}`, on: false }) });
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(favs) });
        });
        try {
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favother .list-row', { timeout: 6000 });
          const f = page.locator('.page-head #filter');
          check(await f.count() === 1, `${width}: > 12 items shows #filter in head`);
          const named = await page.getByRole('searchbox', { name: 'Filter bookmarks', exact: true }).count();
          const ph = await f.getAttribute('placeholder');
          check(named === 1 && ph === (phone ? 'Filter' : 'Filter bookmarks'), `${width}: filter named "Filter bookmarks", placeholder "${ph}"`);

          // Filter "  AMBIENT " -> 1 album, 1 artist, 3 songs, 1 other = 6 shown
          await f.click();
          await page.keyboard.type('  AMBIENT ');
          const counts = await page.evaluate(() => ({
            albums: document.querySelectorAll('#favalbums .tile[data-album]:not([hidden])').length,
            artists: document.querySelectorAll('#favartists [data-artist]:not([hidden])').length,
            songs: document.querySelectorAll('#favsongs .track:not(.filtered)').length,
            other: document.querySelectorAll('#favother .list-row:not(.filtered)').length,
            filtered: document.querySelector('.page-head .count')?.dataset.filtered || '',
            sw: document.documentElement.scrollWidth,
            iw: innerWidth,
          }));
          check(counts.albums === 1 && counts.artists === 1 && counts.songs === 3 && counts.other === 1, `${width}: "AMBIENT" shows 1 album, 1 artist, 3 songs, 1 other (${JSON.stringify(counts)})`);
          check(counts.filtered === '6 shown', `${width}: count says "6 shown" (${counts.filtered})`);
          check(counts.sw <= counts.iw, `${width}: no sideways overflow while filtering (${counts.sw}/${counts.iw})`);
          await fx.cleanCopy(page).then(() => check(true, `${width}: clean copy while filtering`), (e) => check(false, `${width}: ${e.message}`));
          await page.screenshot({ path: path.join(SHOTS, `filtered-${width}.png`) });

          // Nothing matches -> all sections hidden, "No bookmark matches" shown, Play/Shuffle disabled
          await f.fill('zydeco');
          await page.waitForTimeout(350);
          const none = await page.evaluate(() => ({
            secVis: [...document.querySelectorAll('#main > .section')].filter((s) => !s.hidden).length,
            line: document.querySelector('#main .filter-none')?.textContent || '',
            filtered: document.querySelector('.page-head .count')?.dataset.filtered || '',
            playDis: document.querySelector('#favplay')?.disabled,
            shufDis: document.querySelector('#favshuffle')?.disabled,
          }));
          check(none.secVis === 0 && none.line === 'No bookmark matches “zydeco”.' && none.filtered === '0 shown' && none.playDis && none.shufDis, `${width}: zero matches hides sections, disables play/shuffle, shows line (${JSON.stringify(none)})`);

          // Filter to "ambient" -> Select -> All picks only the 3 visible songs
          await f.fill('ambient');
          await page.click('#favsongs [data-selstart]');
          await page.waitForSelector('.selbar', { timeout: 3000 });
          await page.click('.selbar [data-sel="all"]');
          check((await page.textContent('.selbar .selcount')).trim() === '3 songs selected', `${width}: Select All while filtering picks only the 3 visible songs`);
          await page.screenshot({ path: path.join(SHOTS, `selecting-${width}.png`) });

          // Narrow filter to "dawn" (1 song) -> hidden ticks drop, Select updates to 1 selected
          await f.fill('dawn');
          check((await page.textContent('.selbar .selcount')).trim() === '1 song selected', `${width}: narrowing filter drops hidden ticks (${await page.textContent('.selbar .selcount')})`);

          // Filter to 0 songs while selecting -> bar shows 0 selected and disabled "All" (not "None")
          await f.fill('zydeco');
          const zeroSel = await page.evaluate(() => ({ count: document.querySelector('.selbar .selcount')?.textContent?.trim(), allText: document.querySelector('.selbar [data-sel="all"]')?.textContent?.trim(), allDis: document.querySelector('.selbar [data-sel="all"]')?.disabled }));
          check(zeroSel.count === '0 songs selected' && zeroSel.allText === 'All' && zeroSel.allDis === true, `${width}: zero-match filter while selecting disables "All" (${JSON.stringify(zeroSel)})`);

          // Escape clears filter
          await page.click('.selbar [data-sel="cancel"]');
          await f.focus();
          await page.keyboard.press('Escape');
          check((await f.inputValue()) === '' && (await page.locator('#favsongs .track:not(.filtered)').count()) === 6, `${width}: Escape clears filter and restores all 6 songs (val=${JSON.stringify(await f.inputValue())}, count=${await page.locator('#favsongs .track:not(.filtered)').count()})`);

          // Select 2 songs by clicking their rows, then Remove from Bookmarks
          await page.click('#favsongs [data-selstart]');
          await page.waitForSelector('.selbar');
          const r0 = page.locator('#favsongs .track[data-i="0"]');
          const r1 = page.locator('#favsongs .track[data-i="1"]');
          await r0.locator('.dur').click();
          await r1.locator('.dur').click();
          check((await page.textContent('.selbar .selcount')).trim() === '2 songs selected', `${width}: clicking 2 rows while selecting ticks them without playing`);
          check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}: no sideways overflow while selecting .track rows`);

          await page.click('.selbar [data-sel="remove"]');
          await page.waitForFunction(() => document.querySelectorAll('#favsongs .track').length === 4, null, { timeout: 5000 });
          await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 3000 });
          check(deletedIds.length === 2 && deletedIds.includes(1) && deletedIds.includes(2), `${width}: Remove deleted tracks 1 and 2 (${deletedIds.join(',')})`);
          const toast = (await page.textContent('#toast')).trim();
          check(/Removed 2 songs from Bookmarks/.test(toast), `${width}: toast says "Removed 2 songs from Bookmarks" (${toast})`);
          check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }

    // Listener role: Remove stays visible and works on Bookmarks (listeners own their bookmarks)
    {
      let tracks = makeTracks().slice(0, 3);
      let favs = { uris: tracks.map((t) => `track:${t.id}`), albums: [], artists: [], tracks, other: [] };
      const deletedIds = [];
      const { page, context, state } = await fx.create(browser, 1280, { role: 'listener', tracks });
      await page.route('**/v1/favourites**', (r) => {
        const req = r.request();
        if (req.method() === 'DELETE') {
          const tid = Number(new URL(req.url()).searchParams.get('track_id'));
          deletedIds.push(tid);
          tracks = tracks.filter((t) => t.id !== tid);
          favs = { ...favs, uris: tracks.map((t) => `track:${t.id}`), tracks };
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: `track:${tid}`, on: false }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(favs) });
      });
      try {
        await fx.go(page, '/favourites');
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        const remVisible = await page.locator('.selbar [data-sel="remove"]').isVisible();
        check(remVisible, 'listener 1280: Remove button is visible on Bookmarks selection bar');
        await page.locator('#favsongs .track[data-i="0"] .dur').click();
        await page.click('.selbar [data-sel="remove"]');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track').length === 2, null, { timeout: 5000 });
        check(deletedIds.length === 1 && deletedIds[0] === 1, `listener 1280: Remove unbookmarked track 1 (${deletedIds.join(',')})`);
        check(!state.errors.length, `listener 1280: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
