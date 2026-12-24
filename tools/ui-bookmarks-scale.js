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

// The song ids in This browser's queue (the fixture plays there; pagehide saves it at once)
const queue = (page) => page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); return JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((x) => x.track_id).join(','); });
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 40)); } };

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

          // A row plays the shown songs from it on, not the ones the filter hides: a click on it, and its play button
          await page.locator('#favsongs .track[data-i="0"] .dur').click();
          await until(async () => (await queue(page)) === '1,3,5');
          const q1 = await queue(page);
          await page.evaluate(() => document.querySelector('#favsongs .track[data-i="2"] [data-act="play"]').click());
          await until(async () => (await queue(page)) === '3,5');
          const q2 = await queue(page);
          await page.click('#favplay');
          await until(async () => (await queue(page)) === '1,3,5');
          const q3 = await queue(page);
          check(q1 === '1,3,5' && q2 === '3,5' && q3 === '1,3,5', `${width}: with a filter, a row and Play songs queue only the songs shown (row ${q1}; play button ${q2}; Play songs ${q3})`);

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

          // Escape in the filter empties it and leaves the selection; its tick stays
          await f.click(); await page.keyboard.press('Escape');
          const esc1 = await page.evaluate(() => ({ val: document.querySelector('#filter').value, sel: document.querySelector('.selbar .selcount')?.textContent.trim() || '', rows: document.querySelectorAll('#favsongs .track:not(.filtered)').length }));
          check(esc1.val === '' && esc1.sel === '1 song selected' && esc1.rows === 6, `${width}: Escape in the filter empties it and keeps the selection (${JSON.stringify(esc1)})`);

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
          const qBefore = await queue(page); const asked = state.hits.length;
          await r0.locator('.dur').click();
          await r1.locator('.dur').click();
          await page.waitForTimeout(150);
          const plays = state.hits.slice(asked).filter((h) => h.m !== 'GET').map((h) => `${h.m} ${h.v}`);
          check((await page.textContent('.selbar .selcount')).trim() === '2 songs selected' && qBefore === '1,3,5' && (await queue(page)) === qBefore && !plays.length, `${width}: clicking 2 rows while selecting ticks them without playing (queue ${qBefore} → ${await queue(page)}; sent ${plays.join(', ') || 'nothing'})`);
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

    // From other services described late (the node asks each service): the filter says what it found so far and never
    // "No bookmark matches"; Remove doesn't wait for it; its rows are filtered once they come
    for (const width of [1280, 360]) {
      let tracks = makeTracks();
      let favs = { uris: [], albums: ALBUMS, artists: ARTISTS.slice(0, 1), tracks, other: OTHER };
      const { page, context, state } = await fx.create(browser, width, { tracks, mobile: width < 600 });
      let hold = null;
      await page.route('**/v1/discover/describe', async (r) => { if (hold) await hold; return r.fulfill({ contentType: 'application/json', body: JSON.stringify(DESCRIBED) }); });
      await page.route('**/v1/favourites**', (r) => {
        if (r.request().method() === 'DELETE') { const id = Number(new URL(r.request().url()).searchParams.get('track_id')); tracks = tracks.filter((t) => t.id !== id); favs = { ...favs, tracks }; return r.fulfill({ contentType: 'application/json', body: '{}' }); }
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify(favs) });
      });
      const say = () => page.evaluate(() => ({ count: document.querySelector('.page-head .count')?.dataset.filtered || '', none: document.querySelector('#main .filter-none')?.textContent || '', other: document.querySelectorAll('#favother .list-row:not([hidden])').length, sec: !document.querySelector('#favothersec').hidden, box: !!document.querySelector('#filter') }));
      try {
        let go; hold = new Promise((r) => { go = r; });
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs .track');
        await page.fill('#filter', 'midnight'); await page.waitForTimeout(400);
        const w1 = await say();
        await page.fill('#filter', 'ambient');
        const w2 = await say();
        check(w1.count === '' && w1.none === '' && w1.sec && w2.count === '4 shown…', `${width} late: before the other services' are read, no "0 shown" and no "No bookmark matches" (${JSON.stringify(w1)}, "${w2.count}")`);
        go(); hold = null;
        await page.waitForSelector('#favother .list-row');
        const w3 = await say();
        await page.fill('#filter', 'midnight'); await page.waitForTimeout(400);
        const w4 = await say();
        check(w3.count === '5 shown' && w3.other === 1 && w4.count === '1 shown' && w4.none === '' && w4.other === 1, `${width} late: …then they are filtered and counted (${JSON.stringify([w3, w4])})`);
        // 13 bookmarks, one removed with the filter on and the other services' answer held: the list is free again at once,
        // and at 12 the filter is gone and every kept row shows
        hold = new Promise((r) => { go = r; });
        await page.fill('#filter', 'ambient');
        await page.click('#favsongs [data-selstart]');
        await page.locator('#favsongs .track[data-i="0"] .dur').click();
        await page.click('.selbar [data-sel="remove"]');
        const freed = await until(() => page.evaluate(() => document.querySelectorAll('#favsongs .track').length === 5 && !document.querySelector('.selbar') && !document.querySelector('#favsongs').inert), 3000);
        const w5 = await say();
        check(freed && !w5.box && w5.sec && w5.other === 2, `${width} late: Remove ends without waiting for the other services, whose rows all show once the filter is gone (${freed}, ${JSON.stringify(w5)})`);
        go(); hold = null;
        check(!state.errors.length, `${width} late: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // The last bookmark from another service gone since the page was drawn: the page drawn again has no such section
    // (it broke off with an error page)
    {
      let tracks = makeTracks().slice(0, 3);
      let favs = { uris: [], albums: [], artists: [], tracks, other: OTHER.slice(0, 1) };
      const { page, context, state } = await fx.create(browser, 1280, { tracks, fixtures: { '/discover/describe': { body: DESCRIBED.slice(0, 1) } } });
      await page.route('**/v1/favourites**', (r) => {
        if (r.request().method() === 'DELETE') { tracks = tracks.slice(1); favs = { ...favs, tracks, other: [] }; return r.fulfill({ contentType: 'application/json', body: '{}' }); }
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify(favs) });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother .list-row');
        await page.click('#favsongs [data-selstart]');
        await page.locator('#favsongs .track[data-i="0"] .dur').click();
        await page.click('.selbar [data-sel="remove"]');
        const ok = await until(() => page.evaluate(() => document.querySelectorAll('#favsongs .track').length === 2 && !document.querySelector('#favothersec') && !document.querySelector('#main [data-retry]') && !document.querySelector('.selbar')));
        check(ok, `the last bookmark from another service gone at a redraw: the page is drawn without that section (${(await page.textContent('#main')).replace(/\s+/g, ' ').slice(0, 120)})`);
        check(!state.errors.length, `last other gone: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
    // Back to Bookmarks returns to the place in a long From other services, once it is read again
    {
      const many = Array.from({ length: 40 }, (_, i) => `https://archive.org/details/tape-${i}`);
      const favs = { uris: [], albums: [], artists: [], tracks: makeTracks().slice(0, 2), other: many };
      const { page, context, state } = await fx.create(browser, 1280, { fixtures: { '/favourites': { body: favs } } });
      await page.route('**/v1/discover/describe', async (r) => { await new Promise((res) => setTimeout(res, 500)); return r.fulfill({ contentType: 'application/json', body: JSON.stringify(many.map((u, i) => ({ uri: u, page: u, title: `Tape ${i}`, artist: 'Dub Unit', site: 'archive.org', also_on: [], kind: 'track' }))) }); });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother .list-row');
        const at = await page.evaluate(async () => { const m = document.querySelector('#main'); m.style.scrollBehavior = 'auto'; m.scrollTop = 1200; await new Promise((r) => setTimeout(r, 300)); return Math.round(m.scrollTop); });
        await page.evaluate(() => document.querySelector('#main .libnav [data-libnav="artists"]').click());
        await page.waitForFunction(() => location.pathname === '/artists' && !document.querySelector('#favother'));
        await page.goBack();
        await page.waitForSelector('#favother .list-row');
        const back = () => page.evaluate(() => Math.round(document.querySelector('#main').scrollTop));
        await until(async () => Math.abs(await back() - at) <= 2, 3000);
        check(at >= 1000 && Math.abs(await back() - at) <= 2, `Back to Bookmarks returns to the place in From other services (${at} → ${await back()})`);
        check(!state.errors.length, `Back to Bookmarks: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // Back to Bookmarks redrawn while From other services is still loading: waits for the newer read too
    {
      const many = Array.from({ length: 40 }, (_, i) => `https://archive.org/details/tape-${i}`);
      const many2 = [...many, 'https://archive.org/details/tape-extra'];
      const favs = { uris: [], albums: [], artists: [], tracks: makeTracks().slice(0, 2), other: many };
      let currentFavs = favs;
      const { page, context, state } = await fx.create(browser, 1280);
      let sock = null;
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        sock = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      });
      await page.route('**/v1/favourites**', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(currentFavs) }));
      let descCount = 0;
      const holds = [];
      await page.route('**/v1/discover/describe', async (r) => {
        const n = ++descCount;
        const list = n >= 3 ? many2 : many;
        if (n >= 2) await new Promise((res) => { holds.push(res); });
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list.map((u, i) => ({ uri: u, page: u, title: `Tape ${i}`, artist: 'Dub Unit', site: 'archive.org', also_on: [], kind: 'track' }))) });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother .list-row');
        await until(() => !!sock, 3000);
        sock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        const at = await page.evaluate(async () => { const m = document.querySelector('#main'); m.style.scrollBehavior = 'auto'; m.scrollTop = 1200; await new Promise((r) => setTimeout(r, 300)); return Math.round(m.scrollTop); });
        await page.evaluate(() => document.querySelector('#main .libnav [data-libnav="artists"]').click());
        await page.waitForFunction(() => location.pathname === '/artists' && !document.querySelector('#favother'));
        await page.goBack();
        await until(() => holds.length >= 1, 3000);
        // Trigger a redraw of Bookmarks with an updated list while describe #2 is still in flight -> queues describe #3
        currentFavs = { ...favs, other: many2 };
        const favReadsBefore = state.hits.filter((h) => h.v === '/favourites' && h.m === 'GET').length;
        await page.evaluate(() => { document.querySelector('#favsongs').dataset.before = ''; });
        sock.send(JSON.stringify({ type: 'library_changed' }));
        await until(() => state.hits.filter((h) => h.v === '/favourites' && h.m === 'GET').length > favReadsBefore, 3000);
        await page.waitForSelector('#favsongs:not([data-before])'); // (drawn again)
        // Resolve describe #2 first, then wait for describe #3 to arrive and resolve it
        holds[0]();
        await until(() => holds.length >= 2, 3000);
        await new Promise((r) => setTimeout(r, 200));
        holds[1]();
        await page.waitForSelector('#favother [data-ditem="40"]');
        await new Promise((r) => setTimeout(r, 200));
        const back = await page.evaluate(() => Math.round(document.querySelector('#main').scrollTop));
        check(at >= 1000 && Math.abs(back - at) <= 2, `Back to Bookmarks redrawn while loading: waits for newer From other services read (${at} → ${back})`);
        check(!state.errors.length, `Back to Bookmarks redrawn: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // Late From other services answering while Add to queue is in flight must not replace the selection bar buttons
    {
      const tracks = makeTracks();
      const favs = { uris: tracks.map((t) => `track:${t.id}`), albums: ALBUMS, artists: ARTISTS, tracks, other: OTHER };
      const zone = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'stopped', queue: [], queue_index: 0, volume: { percent: 40 } };
      const { page, context, state } = await fx.create(browser, 1280, {
        tracks,
        zone: 'z1',
        fixtures: {
          '/favourites': { body: favs },
          '/zones': { body: [zone] },
          '/zones/z1': { body: zone },
          '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: {} }] },
        },
      });
      let releaseDesc = null; let releaseQueue = null; let queuePosts = 0;
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] }));
      });
      await page.route('**/v1/discover/describe', (r) => new Promise((res) => { releaseDesc = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify(DESCRIBED) })); }));
      await page.route('**/v1/zones/z1/queue**', (r) => {
        if (r.request().method() === 'POST') {
          queuePosts++;
          return new Promise((res) => { releaseQueue = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...zone, queue: [{ uri: 'track:1', title: 'Ambient Dawn' }] }) })); });
        }
        return r.fulfill({ contentType: 'application/json', body: '[]' });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs [data-selstart]');
        await page.click('#favsongs [data-selstart]');
        await page.locator('#favsongs .track[data-i="0"] .dur').click();
        await page.evaluate(() => { window.__qBtn = document.querySelector('.selbar [data-sel="queue"]'); });
        await page.click('.selbar [data-sel="queue"]');
        await until(() => queuePosts === 1, 3000);
        const busyBefore = await page.evaluate(() => ({ busy: window.__qBtn?.getAttribute('aria-busy'), dis: window.__qBtn?.getAttribute('aria-disabled') }));
        releaseDesc();
        await page.waitForSelector('#favother .list-row');
        const afterDesc = await page.evaluate(() => {
          const b = document.querySelector('.selbar [data-sel="queue"]');
          return { sameEl: b === window.__qBtn, busy: b?.getAttribute('aria-busy'), dis: b?.getAttribute('aria-disabled') };
        });
        await page.locator('.selbar [data-sel="queue"]').click({ force: true });
        await new Promise((r) => setTimeout(r, 100));
        check(busyBefore.busy === 'true' && afterDesc.sameEl && afterDesc.busy === 'true' && afterDesc.dis === 'true' && queuePosts === 1, `late From other services keeps selection bar Add to queue busy and unreplaced (${JSON.stringify({ before: busyBefore, after: afterDesc, queuePosts })})`);
        releaseQueue();
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 3000 });
        check(!state.errors.length, `late From other services during queue: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // Remove's re-read (loadFavourites) failing still draws the page instead of leaving removed songs on screen
    {
      let tracks = makeTracks().slice(0, 3);
      let favs = { uris: tracks.map((t) => `track:${t.id}`), albums: [], artists: [], tracks, other: [] };
      let failFavGet = false;
      const { page, context, state } = await fx.create(browser, 1280, { tracks });
      await page.route('**/v1/favourites**', (r) => {
        if (r.request().method() === 'DELETE') {
          const tid = Number(new URL(r.request().url()).searchParams.get('track_id'));
          tracks = tracks.filter((t) => t.id !== tid);
          favs = { ...favs, uris: tracks.map((t) => `track:${t.id}`), tracks };
          failFavGet = true;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: `track:${tid}`, on: false }) });
        }
        if (failFavGet) return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(favs) });
      });
      try {
        await fx.go(page, '/favourites');
        await page.click('#favsongs [data-selstart]');
        await page.locator('#favsongs .track[data-i="0"] .dur').click();
        await page.click('.selbar [data-sel="remove"]');
        const redrawn = await until(() => page.evaluate(() => document.querySelectorAll('#favsongs .track').length === 0 && !!document.querySelector('#main [data-failed] [data-retry]')), 3000);
        check(redrawn, 'Remove re-read failing redraws Bookmarks (error state shown instead of leaving removed songs on screen)');
        check(!state.errors.length, `Remove re-read fail: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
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

    // Keyboard Select -> Remove focus recovery on Bookmarks across 1280, 1024, 768 px:
    // fail -> Select, user click-away -> not stolen, partial -> Select, 1 left -> row ⋯,
    // last song gone -> next section (Albums) -> empty page heading
    for (const width of [1280, 1024, 768]) {
      let tracks = makeTracks().slice(0, 3);
      let albums = [...ALBUMS.slice(0, 1)];
      let failDel = true; let holdDel = null;
      const favs = () => ({ uris: tracks.map((t) => `track:${t.id}`), albums, artists: [], tracks, other: [] });
      const { page, context, state } = await fx.create(browser, width, { tracks, albums });
      await page.route('**/v1/favourites**', async (r) => {
        const req = r.request();
        if (req.method() === 'DELETE') {
          if (holdDel) await holdDel;
          if (failDel) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) });
          const tid = Number(new URL(req.url()).searchParams.get('track_id'));
          tracks = tracks.filter((t) => t.id !== tid);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: `track:${tid}`, on: false }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(favs()) });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs [data-selstart]');
        // 1. Failed first delete returns focus to Select
        await page.focus('#favsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#favsongs .selbox input');
        await page.locator('#favsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const failFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#favsongs [data-selstart]'));
        check(failFocus, `${width} Bookmarks Remove fail: focus returns to Select (${failFocus})`);

        // 2. Partial remove (3 -> 2) moves focus to redrawn Select
        failDel = false;
        await page.keyboard.press('Enter');
        await page.waitForSelector('#favsongs .selbox input');
        await page.locator('#favsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && document.querySelectorAll('#favsongs .track').length === 2, null, { timeout: 5000 });
        const partialFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#favsongs [data-selstart]:not(.selone)'));
        check(partialFocus, `${width} Bookmarks Remove partial (3→2): focus moves to Select (${partialFocus})`);

        // 3. Remove leaving 1 song (.selone hides Select): focus moves to remaining song's ⋯
        await page.keyboard.press('Enter');
        await page.waitForSelector('#favsongs .selbox input');
        await page.locator('#favsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && document.querySelectorAll('#favsongs .track').length === 1, null, { timeout: 5000 });
        const oneLeftFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#favsongs [data-act="more"]'));
        check(oneLeftFocus, `${width} Bookmarks Remove to 1 song: focus moves to song ⋯ instead of hidden Select (${oneLeftFocus})`);

        // 4. User click-away while delete is in flight does not steal focus
        tracks = makeTracks().slice(0, 2);
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs [data-selstart]');
        let relDel; holdDel = new Promise((res) => { relDel = res; });
        await page.focus('#favsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#favsongs .selbox input');
        await page.locator('#favsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await new Promise((r) => setTimeout(r, 80));
        const pt = await page.locator('#search').evaluate((el) => { const r = el.parentElement.getBoundingClientRect(); return { x: r.right + 20, y: r.top + 4 }; });
        await page.mouse.click(pt.x, pt.y); // click empty topbar space outside .selbar, searchbox, and #main
        relDel(); holdDel = null;
        await page.waitForFunction(() => !document.querySelector('.selbar') && document.querySelectorAll('#favsongs .track').length === 1, null, { timeout: 5000 });
        const awayFocus = await page.evaluate(() => document.activeElement === document.body);
        check(awayFocus, `${width} Bookmarks Remove click-away: focus is not stolen back (${awayFocus})`);

        // 5. Removing all remaining songs moves focus to next visible section (Albums tile), and empty -> heading
        tracks = makeTracks().slice(0, 2);
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs [data-selstart]');
        await page.focus('#favsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.selbar [data-sel="all"]');
        await page.focus('.selbar [data-sel="all"]');
        await page.keyboard.press('Enter');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && !document.querySelector('#favsongs'), null, { timeout: 5000 });
        const albumFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#favalbums [data-album]'));
        check(albumFocus, `${width} Bookmarks Remove all songs: focus moves to Albums tile (${albumFocus})`);

        tracks = makeTracks().slice(0, 2); albums = [];
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs [data-selstart]');
        await page.focus('#favsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.selbar [data-sel="all"]');
        await page.focus('.selbar [data-sel="all"]');
        await page.keyboard.press('Enter');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && !!document.querySelector('#main .empty'), null, { timeout: 5000 });
        const emptyFocus = await page.evaluate(() => {
          const a = document.activeElement;
          return !!a && (a.matches('.empty > .btn, .page-head h2'));
        });
        check(emptyFocus, `${width} Bookmarks Remove to empty: focus moves to empty action or heading (${emptyFocus})`);
        check(!state.errors.length, `${width} Bookmarks Remove focus: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // > 12 bookmarks with a filter typed: removing a From other services row via keyboard keeps focus on a shown control after favOther settles
    for (const width of [1280, 360]) {
      const tracks = makeTracks(); // 6 songs -> total > 12 with 4 albums + 3 artists + 3 other
      const other3 = [
        'https://audius.co/solaris/ambient-waves',
        'https://audius.co/solaris/ambient-drift',
        'https://archive.org/details/midnight-dub',
      ];
      let described = [
        { uri: other3[0], page: other3[0], title: 'Ambient Waves', artist: 'Solaris', site: 'audius.co', also_on: [], kind: 'track' },
        { uri: other3[1], page: other3[1], title: 'Ambient Drift', artist: 'Solaris', site: 'audius.co', also_on: [], kind: 'track' },
        { uri: other3[2], page: other3[2], title: 'Midnight Dub', artist: 'Dub Unit', site: 'archive.org', also_on: [], kind: 'track' },
      ];
      let favs = { uris: [...tracks.map((t) => `track:${t.id}`), ...other3], albums: ALBUMS, artists: ARTISTS, tracks, other: [...other3] };
      let releaseDesc = null;
      const { page, context, state } = await fx.create(browser, width, { tracks, mobile: width < 600 });
      await page.route('**/v1/discover/describe', (r) => {
        const snap = described.map((d) => ({ ...d }));
        if (releaseDesc === 'hold') return new Promise((res) => { releaseDesc = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify(snap) })); });
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify(snap) });
      });
      await page.route('**/v1/favourites**', (r) => {
        if (r.request().method() === 'DELETE') {
          const uri = new URL(r.request().url()).searchParams.get('uri');
          described = described.filter((d) => d.uri !== uri);
          favs = { ...favs, uris: favs.uris.filter((u) => u !== uri), other: favs.other.filter((u) => u !== uri) };
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri, on: false }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(favs) });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore]');
        await page.fill('#filter', 'ambient');
        await until(() => page.evaluate(() => document.querySelectorAll('#favother .list-row:not(.filtered)').length === 2));
        // Hold the next /discover/describe so favOther settles asynchronously after render(), and remove the 2nd visible row (leaving row 0 shown, row 1 hidden)
        releaseDesc = 'hold';
        await page.locator('#favother [data-ditem="1"] [data-dmore]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        for (let i = 0; i < 20; i++) {
          const cur = await page.evaluate(() => (document.activeElement?.closest('.popover.menu') ? document.activeElement.textContent.trim() : ''));
          if (cur === 'Remove from Bookmarks') { await page.keyboard.press('Enter'); break; }
          await page.keyboard.press('ArrowDown');
        }
        await until(() => typeof releaseDesc === 'function', 3000);
        releaseDesc();
        await until(() => page.evaluate(() => document.querySelectorAll('#favother .list-row').length === 2), 4000);
        await page.waitForTimeout(150);
        const at = await page.evaluate(() => {
          const a = document.activeElement;
          return {
            tag: a ? a.tagName.toLowerCase() : null,
            inMain: !!(a && document.getElementById('main')?.contains(a) && a !== document.getElementById('main')),
            shown: !!(a && a.getClientRects().length > 0),
            uri: a?.closest('[data-uri]')?.dataset.uri || null,
          };
        });
        check(at.inMain && at.shown && at.uri === other3[0], `${width} filter + Remove from other services: focus moves to shown control (${JSON.stringify(at)})`);
        check(!state.errors.length, `${width} filter + Remove from other services: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
