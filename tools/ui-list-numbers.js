// Album track numbers appear only on album pages; playlists, mixes, and radios show no album track
// numbers and instead show each song's own cover, album name, and album link across rows, the queue,
// Now playing, MediaSession metadata, and collection saves (node and phone mode, 412 px and 1280 px).
// Two-disc albums keep their per-disc track numbers and omit row covers.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-list-numbers.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'list-numbers-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let ok = 0; let fail = 0;
const check = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (cond) ok++; else fail++; };

const svgData = (bg, label) => `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="${bg}"/><text x="64" y="76" font-family="sans-serif" font-size="36" font-weight="bold" fill="#fff" text-anchor="middle">${label}</text></svg>`)}`;
const listImg = svgData('#4a3c6b', 'MIX');
const cov1 = svgData('#b84539', '90125');
const cov2 = svgData('#2d6a4f', 'BiA');
const qbCov = svgData('#1d4ed8', 'QB');

const WAV = (() => {
  const rate = 8000, n = rate * 10, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  return b;
})();
const serveWav = (r) => {
  const m = /bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
  const a = m ? Number(m[1]) : 0, z = m && m[2] ? Math.min(Number(m[2]), WAV.length - 1) : WAV.length - 1;
  return r.fulfill({ status: m ? 206 : 200, contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes', 'content-length': String(z - a + 1), ...(m ? { 'content-range': `bytes ${a}-${z}/${WAV.length}` } : {}) }, body: WAV.subarray(a, z + 1) });
};

const playlist = {
  source: 'tidal',
  id: 'playlist:pl-rock-1',
  title: 'Audiophile Rock',
  creator: 'TIDAL',
  image: listImg,
  url: 'https://tidal.com/browse/playlist/pl-rock-1',
  tracks: [
    { title: 'Owner of a Lonely Heart', track_no: 12, duration_ms: 267000, format: 'FLAC', url: 'tidal:track:101', artist: 'Yes', image: cov1, album: '90125', album_url: 'https://tidal.com/browse/album/901' },
    { title: 'Money for Nothing', track_no: 6, duration_ms: 245000, format: 'FLAC', url: 'tidal:track:102', artist: 'Dire Straits', image: cov2, album: 'Brothers in Arms', album_url: 'https://tidal.com/browse/album/902' },
    { title: 'Take Five', track_no: 5, duration_ms: 324000, format: 'FLAC', url: 'tidal:track:103', artist: 'The Dave Brubeck Quartet', image: null, album: 'Time Out', album_url: 'https://tidal.com/browse/album/903' },
  ],
};
const tidalMix = {
  source: 'tidal',
  id: 'mix:m-1',
  title: 'Daily Mix 1',
  creator: 'TIDAL',
  image: listImg,
  url: 'https://tidal.com/mix/m-1',
  tracks: [
    { title: 'Money for Nothing', track_no: 6, duration_ms: 245000, format: 'FLAC', url: 'tidal:track:102', artist: 'Dire Straits', image: cov2, album: 'Brothers in Arms', album_url: 'https://tidal.com/browse/album/902' },
  ],
};
const qbPlaylist = {
  source: 'qobuz',
  id: 'playlist:qb-1',
  title: 'Late Night Jazz',
  creator: 'Qobuz',
  image: listImg,
  url: 'https://open.qobuz.com/playlist/qb-1',
  tracks: [
    { title: 'So What', track_no: 9, duration_ms: 562000, format: 'FLAC', url: 'qobuz:track:551', artist: 'Miles Davis', image: qbCov, album: 'Kind of Blue', album_url: 'https://open.qobuz.com/album/00602537' },
  ],
};
const discAlbumTracks = [
  { ...fx.track, id: 1, title: 'Opening Theme', track_no: 1, disc_no: 1, album: { id: 7, title: 'Double Journey', year: 2020 }, canonical_uri: `${fx.SONG}?d=1` },
  { ...fx.track, id: 2, title: 'First Horizon', track_no: 2, disc_no: 1, album: { id: 7, title: 'Double Journey', year: 2020 }, canonical_uri: `${fx.SONG}?d=2` },
  { ...fx.track, id: 3, title: 'Disc Two Prelude', track_no: 1, disc_no: 2, album: { id: 7, title: 'Double Journey', year: 2020 }, canonical_uri: `${fx.SONG}?d=3` },
  { ...fx.track, id: 4, title: 'Finale', track_no: 2, disc_no: 2, album: { id: 7, title: 'Double Journey', year: 2020 }, canonical_uri: `${fx.SONG}?d=4` },
];
const discAlbumApi = {
  source: 'qobuz',
  id: 'album:qb-2disc',
  title: 'Double Journey',
  creator: 'Sefa',
  year: 2020,
  image: cov1,
  url: 'https://open.qobuz.com/album/qb-2disc',
  tracks: [
    { title: 'Opening Theme', track_no: 1, disc_no: 1, duration_ms: 180000, format: 'FLAC', url: 'qobuz:track:201', artist: 'Sefa', image: cov1, album: 'Double Journey', album_url: 'https://open.qobuz.com/album/qb-2disc' },
    { title: 'First Horizon', track_no: 2, disc_no: 1, duration_ms: 190000, format: 'FLAC', url: 'qobuz:track:202', artist: 'Sefa', image: cov1, album: 'Double Journey', album_url: 'https://open.qobuz.com/album/qb-2disc' },
    { title: 'Disc Two Prelude', track_no: 1, disc_no: 2, duration_ms: 200000, format: 'FLAC', url: 'qobuz:track:203', artist: 'Sefa', image: cov1, album: 'Double Journey', album_url: 'https://open.qobuz.com/album/qb-2disc' },
    { title: 'Finale', track_no: 2, disc_no: 2, duration_ms: 210000, format: 'FLAC', url: 'qobuz:track:204', artist: 'Sefa', image: cov1, album: 'Double Journey', album_url: 'https://open.qobuz.com/album/qb-2disc' },
  ],
};

function makeFixtures() {
  const plColl = { id: 'p1', name: 'Saved Mix', items: 0, covers: [], visibility: 'private', synced: false, layout: 'list', tracks_only: true };
  return {
    '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['pubky', 'collections', 'service-library'], library: { tracks: 4, albums: 1, artists: 1, files: 4, missing_files: 0 } } },
    '/sources': { body: [{ id: 'tidal', name: 'TIDAL', enabled: true, status: 'ready' }, { id: 'qobuz', name: 'Qobuz', enabled: true, status: 'ready' }, { id: 'radio', name: 'Internet radio', enabled: true, status: 'ready' }] },
    '/sources/tidal/library/playlists': { body: { source: 'tidal', items: [
      { id: 'playlist:pl-rock-1', title: 'Audiophile Rock', creator: 'TIDAL', image: listImg, kind: 'playlist', url: playlist.url },
      { id: 'mix:m-1', title: 'Daily Mix 1', creator: 'TIDAL', image: listImg, kind: 'mix', url: tidalMix.url },
    ] } },
    '/sources/qobuz/library/playlists': { body: { source: 'qobuz', items: [{ id: 'playlist:qb-1', title: 'Late Night Jazz', creator: 'Qobuz', image: listImg, kind: 'playlist', url: qbPlaylist.url }] } },
    '/sources/tidal/library/tracks': { body: { source: 'tidal', items: [] } },
    '/sources/tidal/library/albums': { body: { source: 'tidal', items: [] } },
    '/sources/tidal/library/artists': { body: { source: 'tidal', items: [] } },
    '/sources/tidal/library/new': { body: { source: 'tidal', items: [] } },
    '/sources/qobuz/library/tracks': { body: { source: 'qobuz', items: [] } },
    '/sources/qobuz/library/albums': { body: { source: 'qobuz', items: [] } },
    '/sources/qobuz/library/artists': { body: { source: 'qobuz', items: [] } },
    '/sources/qobuz/library/new': { body: { source: 'qobuz', items: [{ id: 'album:qb-2disc', title: 'Double Journey', creator: 'Sefa', year: 2020, image: cov1, kind: 'album', url: 'https://open.qobuz.com/album/qb-2disc' }] } },
    '/sources/tidal/discover': {
      body: {
        source: 'tidal',
        items: [{ id: 'track:101', title: 'Owner of a Lonely Heart', creator: 'Yes', album: '90125', album_url: 'https://tidal.com/browse/album/901', image: cov1, kind: 'track', duration_ms: 267000, uri: 'tidal:track:101', url: 'https://tidal.com/browse/track/101' }],
        reasons: ['Because you saved “Roundabout”'],
      },
    },
    '/sources/tidal/items/playlist:pl-rock-1': { body: playlist },
    '/sources/tidal/items/playlist%3Apl-rock-1': { body: playlist },
    '/sources/tidal/items/mix:m-1': { body: tidalMix },
    '/sources/tidal/items/mix%3Am-1': { body: tidalMix },
    '/radio/stations': { body: { stations: [{ id: 'st-1', name: 'Groove Salad', country: 'US', tags: ['ambient'], codec: 'MP3', bitrate: 256, url: `${fx.ORIGIN}/audio/radio.wav` }] } },
    '/sources/qobuz/items/playlist:qb-1': { body: qbPlaylist },
    '/sources/qobuz/items/playlist%3Aqb-1': { body: qbPlaylist },
    '/sources/qobuz/items/album:qb-2disc': { body: discAlbumApi },
    '/sources/qobuz/items/album%3Aqb-2disc': { body: discAlbumApi },
    '/sources/tidal/stream/101': { redirect: `${fx.ORIGIN}/audio/101.wav` },
    '/sources/tidal/stream/102': { redirect: `${fx.ORIGIN}/audio/102.wav` },
    '/sources/tidal/stream/103': { redirect: `${fx.ORIGIN}/audio/103.wav` },
    '/sources/qobuz/stream/551': { redirect: `${fx.ORIGIN}/audio/551.wav` },
    '/sources/audius/items/W0NJ0': { body: { source: 'audius', id: 'W0NJ0', title: 'Lone Track', creator: 'Ann', image: cov1, url: 'https://audius.co/ann/lone-track', tracks: [{ title: 'Lone Track', track_no: 1, duration_ms: 180000, format: 'MP3', url: `${fx.ORIGIN}/audio/audius-1.wav`, artist: 'Ann', image: cov1 }] } },
    '/podcasts/shows/show-1': { body: { source: 'podcasts', id: 'show-1', title: 'Night Talks', creator: 'Bob', image: cov2, url: 'https://pod.example/night-talks', tracks: [{ title: 'Episode 1', duration_ms: 180000, format: 'audio', url: `${fx.ORIGIN}/audio/podcasts-1.wav`, artist: 'Bob', image: cov2, album: 'Night Talks' }] } },
    '/sources/podcasts/items/show-1': { body: { source: 'podcasts', id: 'show-1', title: 'Night Talks', creator: 'Bob', image: cov2, url: 'https://pod.example/night-talks', tracks: [{ title: 'Episode 1', duration_ms: 180000, format: 'audio', url: `${fx.ORIGIN}/audio/podcasts-1.wav`, artist: 'Bob', image: cov2, album: 'Night Talks' }] } },
    '/playlists': { body: [plColl] },
    '/playlists/p1/items': { body: { summary: { ...plColl, items: 1 } } },
    '/playlists/from-queue': { body: { playlist: { summary: { ...plColl, id: 'p2', name: 'Queue · This browser', items: 3 } }, skipped: [] } },
    '/favourites': { body: { uris: [], tracks: [], albums: [], artists: [], other: [] } },
  };
}

async function runCase(browser, width, { mobile, android }) {
  const tag = `${width}px${mobile ? ' phone' : ''}${android ? ' android' : ''}`;
  const run = await fx.create(browser, width, { mobile, realAudio: true, tracks: discAlbumTracks, fixtures: makeFixtures() });
  const { page, context, state } = run;
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
  await page.route('**/audio/*.wav', serveWav);
  await page.route('**/v1/sources/*/stream/*', (r) => serveWav(r));
  const press = (loc) => (mobile ? loc.tap() : loc.click());

  try {
    // 1. Discover mix + Your collections on TIDAL and Qobuz on Home
    await fx.go(page, '/search');
    await page.locator('#ex-svc-discover .srow').waitFor();
    const mixRow = await page.$eval('#ex-svc-discover .srow', (r) => ({
      num: r.querySelector('.num') && r.querySelector('.num').getClientRects().length ? r.querySelector('.num').textContent.trim() : null,
      img: r.querySelector('.thumbwrap img.thumb') ? r.querySelector('.thumbwrap img.thumb').getAttribute('src') : null,
      albumLink: r.querySelector('[data-salbum]') ? r.querySelector('[data-salbum]').textContent.trim() : null,
    }));
    check(mixRow.img === cov1 && mixRow.albumLink === '90125' && (mobile ? mixRow.num === null : true), `${tag} Discover mix has song cover and album link (${JSON.stringify(mixRow)})`);

    // Play directly from playlist tile (playSvcItem) must NOT use playlist title/image as song album/cover
    await fx.go(page, '/home');
    await page.locator('[data-svcid="tidal:playlist:pl-rock-1"]').waitFor();
    await press(page.locator('[data-svcid="tidal:playlist:pl-rock-1"] [data-tileplay]'));
    await page.waitForFunction(() => (document.querySelector('.player .np-title') || {}).textContent.includes('Owner of a Lonely Heart'), { timeout: 4000 });
    const tileBar = await page.$eval('.player', (p) => ({
      sub: (p.querySelector('.np-sub') || {}).textContent || '',
      img: (p.querySelector('.art img') || {}).getAttribute ? p.querySelector('.art img')?.getAttribute('src') : null,
    }));
    check(!tileBar.sub.includes('Audiophile Rock') && tileBar.sub.includes('90125') && tileBar.img === cov1, `${tag} tile Play uses song own album and cover (${JSON.stringify(tileBar)})`);

    // 2. Open TIDAL playlist page
    await press(page.locator('[data-svcid="tidal:playlist:pl-rock-1"]'));
    await page.waitForSelector('#main .srow');
    await page.waitForTimeout(200);
    const listRows = await page.$$eval('#main .srow', (rs) => rs.map((r) => {
      const n = r.querySelector('.num');
      const img = r.querySelector('.thumbwrap img.thumb');
      const al = r.querySelector('[data-salbum]');
      return {
        num: n && n.getClientRects().length ? n.textContent.trim() : null,
        img: img ? img.getAttribute('src') : null,
        sub: (r.querySelector('.sub') || {}).textContent || '',
        albumText: al ? al.textContent.trim() : null,
        albumHref: al ? al.getAttribute('href') : null,
      };
    }));
    check(listRows.length === 3, `${tag} TIDAL playlist renders as song rows (${listRows.length})`);
    check(!listRows.some((r) => r.num === '12' || r.num === '6' || r.num === '5'), `${tag} TIDAL playlist shows no album track numbers (${JSON.stringify(listRows.map((r) => r.num))})`);
    if (mobile) check(listRows.every((r) => r.num === null), `${tag} phone playlist shows no numbers (${JSON.stringify(listRows.map((r) => r.num))})`);
    check(listRows[0].img === cov1 && listRows[1].img === cov2 && listRows[2].img === listImg, `${tag} playlist rows use per-song cover and list fallback (${JSON.stringify(listRows.map((r) => !!r.img))})`);
    check(listRows[0].albumText === '90125' && /tidal-901/.test(listRows[0].albumHref || '') && !listRows.some((r) => r.sub.includes('Audiophile Rock')), `${tag} playlist rows link to own album, never playlist title (${JSON.stringify(listRows)})`);

    // Tap first row -> check player bar, Now playing, MediaSession, and Queue
    await press(page.locator('#main .srow').first());
    await page.waitForFunction(() => navigator.mediaSession && navigator.mediaSession.metadata && navigator.mediaSession.metadata.title === 'Owner of a Lonely Heart', { timeout: 4000 });
    const ms = await page.evaluate(() => {
      const m = navigator.mediaSession && navigator.mediaSession.metadata;
      return m ? { title: m.title, artist: m.artist, album: m.album, art: (m.artwork || []).map((a) => a.src) } : null;
    });
    check(ms && ms.album === '90125' && ms.art[0] === cov1, `${tag} MediaSession metadata has song album and cover (${JSON.stringify(ms)})`);

    await page.waitForFunction(() => !document.querySelector('.player .np-wait') && (document.querySelector('.player .np-title') || {}).textContent.includes('Owner of a Lonely Heart'), { timeout: 6000 });
    const barInfo = await page.$eval('.player', (p) => ({
      sub: (p.querySelector('.np-sub') || {}).textContent || '',
      img: p.querySelector('.art img')?.getAttribute('src') || null,
      albLink: p.querySelector('[data-np-album]')?.dataset.npAlbum || null,
    }));
    check(barInfo.sub.includes('90125') && !barInfo.sub.includes('Audiophile Rock') && barInfo.img === cov1 && (mobile || barInfo.albLink === 'tidal-901'), `${tag} player bar shows own album and cover (${JSON.stringify(barInfo)})`);

    // Open Now playing
    await press(page.locator(mobile ? '.player' : '#npart'));
    await page.waitForSelector('#nowplaying .np-titlerow');
    const npInfo = await page.$eval('#nowplaying', (el) => ({
      albLink: el.querySelector('[data-np-album]')?.dataset.npAlbum || null,
      sub: (el.querySelector('.np-titles .artist') || {}).textContent || '',
      img: el.querySelector('.np-big img')?.getAttribute('src') || null,
    }));
    check(npInfo.albLink === 'tidal-901' && npInfo.sub.includes('90125') && !npInfo.sub.includes('Audiophile Rock') && npInfo.img === cov1, `${tag} Now playing links to own album with own cover (${JSON.stringify(npInfo)})`);
    // Also check Details sheet album link inside Now playing
    if (mobile) await press(page.locator('.np-dockbtn[data-npsheet="more"]'));
    else await press(page.locator('#nowplaying [data-npsheet="details"]:visible').first());
    await page.waitForSelector('#nowplaying [data-np-detail-album]');
    const detAlb = await page.$eval('#nowplaying [data-np-detail-album]', (a) => ({ text: a.textContent.trim(), id: a.dataset.npDetailAlbum }));
    check(detAlb.text === '90125' && detAlb.id === 'tidal-901', `${tag} Now playing Details links own album (${JSON.stringify(detAlb)})`);
    if (mobile) await press(page.locator('#npgrab'));
    await press(page.locator('#npclose'));

    // Save to collection from playlist row menu
    const saveHitsBefore = state.hits.length;
    await press(page.locator('#main .srow [data-smore="0"]'));
    await press(page.locator('.menu .pop-item', { hasText: 'Add to collection…' }));
    await page.locator('dialog[open] [data-ppi]').first().waitFor();
    await press(page.locator('dialog[open] [data-ppi]').first());
    await page.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 0, { timeout: 4000 });
    const saveHit = state.hits.slice(saveHitsBefore).reverse().find((h) => h.v === '/playlists/p1/items' && h.m === 'POST');
    const saveBody = saveHit ? JSON.parse(saveHit.body || '{}') : null;
    check(saveBody && Array.isArray(saveBody.uris) && /^https:\/\/tidal\.com\/.*track\/101/.test(saveBody.uris[0] || ''), `${tag} Add to collection sends canonical song URL (${JSON.stringify(saveBody)})`);

    // Queue page: check own album link, stored queue cover/album_id, Go to album in row menu, and Save as collection
    await fx.go(page, '/queue');
    await page.waitForSelector('[data-qrow]');
    const qInfo = await page.evaluate(() => {
      const r = document.querySelector('[data-qrow="0"]');
      const bq = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0] || {};
      return {
        sub: (r.querySelector('.sub') || {}).textContent || '',
        albHref: r.querySelector('[data-qalbum]')?.getAttribute('href') || '',
        img: bq.image || null,
        albId: bq.album_id || null,
        album: bq.album || null,
      };
    });
    check(qInfo.sub.includes('90125') && !qInfo.sub.includes('Audiophile Rock') && /tidal-901/.test(qInfo.albHref) && qInfo.img === cov1 && qInfo.albId === 'tidal-901' && qInfo.album === '90125', `${tag} Queue row links own album and keeps own cover (${JSON.stringify(qInfo)})`);
    await press(page.locator('[data-qmore="0"]'));
    await page.locator('.menu').waitFor();
    const hasGoAlbum = await page.locator('.menu .pop-item', { hasText: 'Go to album' }).count();
    check(hasGoAlbum === 1, `${tag} Queue row ⋯ menu offers Go to album`);
    await page.keyboard.press('Escape');
    const qSaveBefore = state.hits.length;
    const qSaveResp = page.waitForResponse((r) => r.url().includes('/playlists/from-queue') && r.request().method() === 'POST', { timeout: 4000 });
    if (mobile) {
      await press(page.locator('#qmenu'));
      await page.locator('.menu .pop-item', { hasText: 'Save as collection' }).waitFor();
      await press(page.locator('.menu .pop-item', { hasText: 'Save as collection' }));
    } else {
      await press(page.locator('#qsave'));
    }
    // (named first, as from Collections › New › From the queue)
    await press(page.locator('dialog[open] .choice.primary'));
    await qSaveResp;
    await page.waitForFunction(() => (document.querySelector('.toast')?.textContent || '').includes('Saved'), { timeout: 4000 });
    const qSaveHit = state.hits.slice(qSaveBefore).reverse().find((h) => h.v === '/playlists/from-queue' && h.m === 'POST');
    const qSaveBody = qSaveHit ? JSON.parse(qSaveHit.body || '{}') : null;
    check(qSaveBody && Array.isArray(qSaveBody.uris) && qSaveBody.uris[0] === 'tidal:track:101', `${tag} Queue Save as collection posts track URIs (${JSON.stringify(qSaveBody)})`);

    // Qobuz playlist row opens song page / links own album
    await fx.go(page, '/home');
    await press(page.locator('[data-svcid="qobuz:playlist:qb-1"]'));
    await page.waitForSelector('#main .srow [data-salbum]');
    const qbRow = await page.$eval('#main .srow', (r) => ({
      num: r.querySelector('.num') && r.querySelector('.num').getClientRects().length ? r.querySelector('.num').textContent.trim() : null,
      img: r.querySelector('.thumbwrap img.thumb')?.getAttribute('src') || null,
      alb: r.querySelector('[data-salbum]')?.textContent.trim() || null,
      songHref: r.querySelector('[data-ssong]')?.getAttribute('href') || null,
    }));
    check(!mobile || qbRow.num === null, `${tag} Qobuz playlist phone hides numbers`);
    check(qbRow.img === qbCov && qbRow.alb === 'Kind of Blue' && qbRow.num !== '9', `${tag} Qobuz playlist shows own cover and album, not track 9 (${JSON.stringify(qbRow)})`);

    // 3. Album with TWO discs keeps track numbers (1, 2, 1, 2) and no row covers
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#main .srow');
    const albumRows = await page.$$eval('#main .srow', (rs) => rs.map((r) => ({
      num: r.querySelector('.num') && r.querySelector('.num').getClientRects().length ? r.querySelector('.num').textContent.trim() : null,
      img: !!r.querySelector('.thumbwrap'),
    })));
    check(JSON.stringify(albumRows.map((r) => r.num)) === '["1","2","1","2"]' && albumRows.every((r) => !r.img), `${tag} two-disc library album keeps disc track numbers 1,2,1,2 and omits row covers (${JSON.stringify(albumRows)})`);

    // 3b. Service two-disc album (Qobuz) keeps per-disc track numbers (1, 2, 1, 2) and no row covers
    await fx.go(page, '/home');
    await page.locator('[data-svcid="qobuz:album:qb-2disc"]').waitFor();
    await press(page.locator('[data-svcid="qobuz:album:qb-2disc"]'));
    await page.waitForSelector('#main .src-tracks .track');
    const svcAlbumRows = await page.$$eval('#main .src-tracks .track', (rs) => rs.map((r) => ({
      num: (r.querySelector('.num') || {}).textContent ? r.querySelector('.num').textContent.trim() : null,
      img: !!r.querySelector('.thumbwrap'),
    })));
    check(JSON.stringify(svcAlbumRows.map((r) => r.num)) === '["1","2","1","2"]' && svcAlbumRows.every((r) => !r.img), `${tag} service two-disc album keeps disc track numbers 1,2,1,2 and omits row covers (${JSON.stringify(svcAlbumRows)})`);

    // 3c. An Audius item is one song: its title is no album's name; a podcast's episodes keep the show's name without an album link
    const openSource = async (source, id) => {
      await fx.go(page, '/search');
      await page.waitForTimeout(600); // (Search has drawn: its own address is set by then, as in ui-phone-mode.js)
      await page.evaluate(([s, i]) => {
        history.pushState({ v: 'source-item', arg: { source: s, id: i }, depth: 1 }, '', '/search');
        history.pushState({ v: 'search', depth: 2 }, '', '/search');
      }, [source, id]);
      await page.goBack();
      await page.waitForSelector('#main #aplay');
      await press(page.locator('#main #aplay'));
      return page.waitForFunction((u) => { const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0]; return q && q.uri.includes(u) ? { album: q.album || '', album_id: q.album_id || null } : null; }, `${source}-1`, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
    };
    const au = await openSource('audius', 'W0NJ0');
    check(au && au.album === '' && au.album_id === null, `${tag} an Audius song gets no album of its own name (${JSON.stringify(au)})`);
    const pod = await openSource('podcasts', 'show-1');
    check(pod && pod.album === 'Night Talks' && pod.album_id === null, `${tag} a podcast episode keeps the show's name without an album link (${JSON.stringify(pod)})`);

    // 3d. A library song added to an empty queue, then the page loaded again: the saved queue still knows the album and its cover
    await page.evaluate(() => localStorage.removeItem('pm.browserQueue'));
    await fx.go(page, '/tracks');
    await page.waitForSelector('.track[data-tid="1"]');
    await press(page.locator('.track[data-tid="1"] [data-act="more"]'));
    await press(page.locator('.menu .pop-item', { hasText: 'Add to queue' }));
    const libQ = await page.waitForFunction(() => { const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').find((x) => x.track_id === 1); return q ? { album_id: q.album_id || null } : null; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
    check(libQ && libQ.album_id === 'lib-7', `${tag} a library song in the saved queue keeps its album (${JSON.stringify(libQ)})`);
    // (the song in the bar when the page was closed: an added song alone isn't in the bar yet)
    await page.evaluate(() => localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 1, pos: 0 })));
    const coverAsked = page.waitForRequest((r) => new URL(r.url()).pathname === '/v1/library/albums/7/cover', { timeout: 8000 }).then(() => true, () => false);
    await fx.go(page, '/queue');
    await page.waitForSelector('[data-qrow="0"]');
    check(await coverAsked, `${tag} the player bar asks for the saved song's cover after the page is loaded again`);

    // 4. TIDAL Mix omits track 6 and shows own cover + own album link
    await fx.go(page, '/home');
    await press(page.locator('[data-svcid="tidal:mix:m-1"]'));
    await page.waitForSelector('#main .srow [data-salbum]');
    const mixPageRow = await page.$eval('#main .srow', (r) => ({
      num: r.querySelector('.num') && r.querySelector('.num').getClientRects().length ? r.querySelector('.num').textContent.trim() : null,
      img: r.querySelector('.thumbwrap img.thumb')?.getAttribute('src') || null,
      alb: r.querySelector('[data-salbum]')?.textContent.trim() || null,
    }));
    check(mixPageRow.img === cov2 && mixPageRow.alb === 'Brothers in Arms' && mixPageRow.num !== '6' && (!mobile || mixPageRow.num === null), `${tag} TIDAL mix omits track 6 and keeps song cover/album (${JSON.stringify(mixPageRow)})`);

    // 5. Radio station plays as Internet radio without station title as album or track number
    await fx.go(page, '/radio');
    await page.waitForSelector('[data-st-play="st-1"]');
    await press(page.locator('[data-st-play="st-1"]'));
    await page.waitForFunction(() => (document.querySelector('.player .np-title') || {}).textContent.includes('Groove Salad'), { timeout: 4000 });
    const radioBar = await page.$eval('.player .np-sub', (el) => el.textContent || '');
    check(radioBar.includes('Internet radio') && !radioBar.includes('Groove Salad'), `${tag} Radio player shows Internet radio album (${radioBar})`);
    check(!state.errors.length, `${tag}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function runPhoneMode(browser) {
  const albId = 'u-aHR0cHM6Ly9vcGVuLnFvYnV6LmNvbS9hbGJ1bS9xYi0yZGlzYw';
  const fixtures = makeFixtures();
  fixtures['/info'] = { body: { name: 'This phone', offline: false, capabilities: ['pubky', 'offline-library', 'service-library', 'collections'], library: { tracks: 4, albums: 1, artists: 1, files: 4, missing_files: 0 } } };
  fixtures['/playlists/p1'] = {
    body: {
      summary: { id: 'p1', name: 'Saved Mix', items: 1, covers: [cov1], visibility: 'private', synced: false, layout: 'list', tracks_only: true },
      playlist: { name: 'Saved Mix', items: [{ uri: 'https://tidal.com/track/101', added_at: 1 }] },
      tracks: [null],
      local_tracks: [],
    },
  };
  fixtures['/playlists/p1/play-from'] = {
    body: {
      items: [{ index: 0, uri: 'https://tidal.com/track/101', title: 'Owner of a Lonely Heart', artist: 'Yes', album: '90125', album_id: 'tidal-901', image: cov1, duration_ms: 267000, stream_uri: 'tidal:track:101', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] }],
    },
  };
  fixtures[`/item/album/${albId}`] = {
    body: {
      kind: 'album',
      id: albId,
      title: 'Double Album',
      subtitle: 'Sefa',
      image: cov1,
      uri: 'https://open.qobuz.com/album/qb-2disc',
      songs: discAlbumTracks.map((t, i) => ({
        no: t.track_no,
        title: t.title,
        artist: 'Sefa',
        album: 'Double Album',
        album_id: albId,
        image: cov1,
        duration_ms: 180000 + i * 10000,
        uri: `qobuz:track:${201 + i}`,
        page: `https://open.qobuz.com/track/${201 + i}`,
      })),
    },
  };
  const run = await fx.create(browser, 412, { mobile: true, tracks: discAlbumTracks, fixtures });
  const { page, context, state } = run;
  await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
  try {
    // 1. Offline Android app opening a service playlist from Home
    await fx.go(page, '/home');
    await page.locator('[data-svcid="tidal:playlist:pl-rock-1"]').waitFor();
    await page.locator('[data-svcid="tidal:playlist:pl-rock-1"]').tap();
    await page.waitForSelector('#main .srow');
    const plRows = await page.$$eval('#main .srow', (rs) => rs.map((r) => ({
      num: r.querySelector('.num') && r.querySelector('.num').getClientRects().length ? r.querySelector('.num').textContent.trim() : null,
      img: r.querySelector('.thumbwrap img.thumb')?.getAttribute('src') || null,
      alb: r.querySelector('[data-salbum]')?.textContent.trim() || null,
      sub: (r.querySelector('.sub') || {}).textContent || '',
    })));
    check(plRows.length === 3 && plRows.every((r) => r.num === null) && plRows[0].img === cov1 && plRows[2].img === listImg && plRows[0].alb === '90125' && !plRows.some((r) => r.sub.includes('Audiophile Rock')), `phone mode Home playlist omits numbers and keeps own cover/album (${JSON.stringify(plRows)})`);

    // 2. Offline Android app saved collection shows own song cover/album link
    await fx.go(page, '/playlist/p1');
    await page.waitForSelector('#main .srow [data-salbum]');
    const colRow = await page.$eval('#main .srow', (r) => ({
      num: r.querySelector('.num') && r.querySelector('.num').getClientRects().length ? r.querySelector('.num').textContent.trim() : null,
      img: r.querySelector('.thumbwrap img.thumb')?.getAttribute('src') || null,
      alb: r.querySelector('[data-salbum]')?.textContent.trim() || null,
    }));
    check(colRow.num === null && colRow.img === cov1 && colRow.alb === '90125', `phone mode collection shows own song cover/album and no track number (${JSON.stringify(colRow)})`);

    // 2b. Play on the collection's tile: the song in the queue keeps its album
    await fx.go(page, '/playlists');
    await page.locator('[data-plplay="p1"]').waitFor();
    await page.locator('[data-plplay="p1"]').tap();
    const colQ = await page.waitForFunction(() => { const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0]; return q && q.uri === 'tidal:track:101' ? { album: q.album, album_id: q.album_id || null, image: q.image } : null; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
    check(colQ && colQ.album === '90125' && colQ.album_id === 'tidal-901' && colQ.image === cov1, `phone mode Play on a collection's tile keeps the song's album (${JSON.stringify(colQ)})`);

    // 3. Offline Android app two-disc item album page keeps disc track numbers
    await fx.go(page, `/album/${albId}`);
    await page.waitForSelector('#main .srow');
    const alRows = await page.$$eval('#main .srow', (rs) => rs.map((r) => ({
      num: r.querySelector('.num') && r.querySelector('.num').getClientRects().length ? r.querySelector('.num').textContent.trim() : null,
      img: !!r.querySelector('.thumbwrap'),
    })));
    check(JSON.stringify(alRows.map((r) => r.num)) === '["1","2","1","2"]' && alRows.every((r) => !r.img), `phone mode two-disc album keeps disc track numbers 1,2,1,2 and omits row covers (${JSON.stringify(alRows)})`);
    check(!state.errors.length, `phone mode: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await runCase(browser, 412, { mobile: true, android: true });
    await runCase(browser, 1280, { mobile: false, android: false });
    await runPhoneMode(browser);
  } finally {
    await browser.close();
  }
  console.log(`${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
