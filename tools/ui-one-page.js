// One page per artist and album (docs/api.md, item pages: `joined`). At 412 px (a phone) and 1280 px:
//   * Search for an artist four sources have: one card with a name, a picture, "Artist" and Play, no
//     row of source badges; a song row has one badge at most; the Artists head says "more on Pubky"
//     without a second number; the artist named exactly so is the card and the first tile (not
//     "Mahotella Queens"), one that only came with the search the last;
//   * the card opens the library's page: "Artist", no "Also on", his albums first (In your library),
//     then the services' beyond them by type, each with the badge of its source;
//   * the album: "Available in" with each source and its quality, the one that plays marked; a press
//     on another one asks the node for that source's songs, plays them and marks it;
//   * opened by a service's id, the page's own (library) id is what its menus and extras use;
//   * an album one source has draws no "Available in"; no sideways scroll, no page errors.
// Real candidate assets, isolated API fixtures; no node or network.
//   node tools/ui-one-page.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'one-page-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) passed++; else failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };

const Q = [{ id: 628, name: 'Queen' }];
const TITLES = ['Death on Two Legs', 'Lazing on a Sunday Afternoon', 'You’re My Best Friend', 'Bohemian Rhapsody'];
const tracks = TITLES.map((title, i) => ({ ...fx.track, id: i + 1, title, artists: Q, album: { id: 7, title: 'A Night at the Opera', year: 1975 }, track_no: i + 1, duration_ms: 200000 + i * 9000 }));
const base = { uri: null, target: {}, year: null, image: null, connect: [], reading: false, pending: false, songs: [], total_ms: 0, albums: [], versions: [], also_on: [], open_on: [], song_uri: null, link: null, about: [] };
const row = (t) => ({ no: t.track_no, title: t.title, artist: 'Queen', track_id: t.id, uri: null, duration_ms: t.duration_ms, artist_id: 'lib-628', album: t.album.title, album_id: 'lib-7', id: `lib-${t.id}` });
const far = (svc, n, title) => ({ no: null, title, artist: 'Queen', track_id: null, uri: `${svc}:track:${n}`, duration_ms: 215000, page: `https://tidal.com/track/${n}`, id: `${svc}-${n}` });
const v = (source, page, label, url) => ({ source, id: page, label, url: url || '', page });
const from = (service, kind, id) => ({ service, kind, id, label: service, mode: 'full' });
const rel = (id, title, year, type) => ({ id, title, year, image: null, page: '', release_type: type });
const artist = {
  ...base, kind: 'artist', id: 'lib-628', title: 'Queen', source: 'Your library', source_id: 'library', section: 'artists', target: { artist_id: 628 },
  songs: [...tracks.map(row), far('tidal', 902, 'Under Pressure'), far('tidal', 903, 'Don’t Stop Me Now')], total_ms: 1230000, plays_from: from('library', 'artist', '628'),
  albums: [rel('lib-7', 'A Night at the Opera', 1975), rel('lib-8', 'Innuendo', 1991), rel('tidal-53', 'Jazz', 1978, 'album'), rel('qobuz-59', 'The Miracle', 1989, 'album'), rel('tidal-56', 'A Night at the Opera (Deluxe Edition)', 2011, 'album')],
  joined: [v('library', 'lib-628', 'Your library'), v('tidal', 'tidal-8992', 'TIDAL', 'https://tidal.com/artist/8992'), v('qobuz', 'qobuz-43821', 'Qobuz', 'https://open.qobuz.com/artist/43821')],
};
const album = {
  ...base, kind: 'album', id: 'lib-7', title: 'A Night at the Opera', year: 1975, source: 'Your library', source_id: 'library', section: 'albums', target: { album_id: 7 }, artist: { id: 'lib-628', name: 'Queen' },
  songs: tracks.map(row), total_ms: 854000, plays_from: from('library', 'album', '7'), song_uri: 'https://musicbrainz.org/release-group/6b47c9a0-b9e1-3df9-a5e8-50a6ce0dbdbd',
  joined: [v('library', 'lib-7', 'Your library · FLAC 16/44.1'), v('tidal', 'tidal-55', 'TIDAL · FLAC 16/44.1', 'https://tidal.com/album/55'), v('qobuz', 'qobuz-q55', 'Qobuz · FLAC 24/96', 'https://open.qobuz.com/album/q55')],
};
const onQobuz = { ...album, plays_from: from('qobuz', 'album', 'q55'), songs: TITLES.map((t, i) => ({ ...far('qobuz', 700 + i, t), no: i + 1 })) };
const alone = { ...base, kind: 'album', id: 'tidal-53', title: 'Jazz', year: 1978, source: 'TIDAL', source_id: 'tidal', section: 'albums', link: 'https://tidal.com/album/53', artist: { id: 'tidal-8992', name: 'Queen' }, songs: [far('tidal', 531, 'Mustapha')], plays_from: from('tidal', 'album', '53') };
const mbFav = { ...alone, id: 'mb-99', uri: null, target: { uri: 'https://musicbrainz.org/release-group/mb-fav' } };
const fixtures = {
  '/item/artist/lib-628': { body: artist }, '/item/artist/tidal-8992': { body: { ...artist, opened_as: 'tidal-8992' } },
  '/item/album/tidal-53': { body: alone },
  '/item/album/mb-99': { body: mbFav },
  '/sources': { body: ['tidal', 'qobuz'].map((id) => ({ id, name: id === 'tidal' ? 'TIDAL' : 'Qobuz', enabled: true, healthy: true })) },
  '/play-order': { body: { order: ['library', 'tidal', 'qobuz'], services: ['library', 'tidal', 'qobuz'].map((id) => ({ id, connected: true })) } },
  ...Object.fromEntries(tracks.map((t) => [`/library/tracks/${t.id}`, { body: t }])),
};
const a = (id, title) => ({ kind: 'artist', id, title, subtitle: '', keys: [] });
const s = (id, title, keys, more = {}) => ({ kind: 'song', id, title, subtitle: 'Queen', keys, ...more });
const LINES = [
  { source: 'pubky', hits: [a('mb-0383dadf', 'Queen'), s('mb-1', 'Bohemian Rhapsody', ['k:1'])], counts: [['artist', 31]] },
  { source: 'qobuz', hits: [a('qobuz-43821', 'Queen'), a('qobuz-2', 'Queen Latifah'), s('qobuz-1', 'Bohemian Rhapsody', ['k:1'])], counts: [] },
  { source: 'tidal', hits: [a('tidal-8992', 'Queen'), s('tidal-1', 'Bohemian Rhapsody', ['k:1'])], counts: [] },
  { source: 'library', hits: [a('lib-1685', 'Mahotella Queens'), a('lib-5', 'Guns N’ Roses'), { ...a('lib-628', 'Queen'), subtitle: '20 albums · your library' }, s('lib-4', 'Bohemian Rhapsody', ['k:1'], { track_id: 4 })], counts: [] },
].map((l) => ({ status: 'ok', ...l }));

const searching = (context) => context.addInitScript((lines) => {
  const real = window.fetch;
  window.fetch = (u, o) => (String(u).includes('/v1/search?')
    ? Promise.resolve(new Response(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson', 'x-pm-sources': lines.map((l) => l.source).join(',') } })) : real(u, o));
}, LINES);
const words = (page, sel) => page.locator(sel).allTextContents().then((l) => l.map((t) => t.replace(/\s+/g, ' ').trim()));

(async () => {
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
  try {
    for (const w of [412, 1280]) {
      const { context, page, state } = await fx.create(browser, w, { mobile: w < 600, tracks, fixtures, favs: ['https://musicbrainz.org/release-group/mb-fav'] });
      await searching(context);
      let failTidal = false;
      let pending90 = 0;
      // The album answers by the source asked for (`from`)
      await context.route((u) => ['/v1/item/album/lib-7', '/v1/item/album/tidal-55'].includes(u.pathname), (r) => { const q = new URL(r.request().url()).searchParams.get('from'); state.hits.push({ v: '/item/album/lib-7', q }); if (q === 'tidal' && failTidal) return r.fulfill({ contentType: 'application/json', body: JSON.stringify(album) }); return r.fulfill({ contentType: 'application/json', body: JSON.stringify(q === 'qobuz' ? onQobuz : album) }); });
      await context.route((u) => u.pathname === '/v1/item/album/tidal-90', (r) => { pending90 += 1; return r.fulfill({ contentType: 'application/json', body: JSON.stringify(pending90 === 1 ? { ...alone, id: 'tidal-90', about_pending: true, joined: [] } : { ...album, id: 'lib-7', opened_as: 'tidal-90', about_pending: true }) }); });
      const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}-${w}.png`) });
      const flat = async (what) => { const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth); check(over <= 0, `${w} ${what}: no sideways scroll (${over})`); };

      await fx.go(page, '/search?q=Queen');
      await page.waitForSelector('#stop [data-sopen="top"]'); await page.waitForTimeout(400); await shot('search');
      check(await page.locator('#stop .src-badge').count() === 0, `${w} search: the card has no source badges (${await page.locator('#stop .src-badge').count()})`);
      check((await words(page, '#stop .sub')).join() === 'Artist', `${w} search: the card says Artist (${await words(page, '#stop .sub')})`);
      const badges = await page.locator('[data-skind="song"] .srow').evaluateAll((rows) => rows.map((r) => r.querySelectorAll('.src-badges .src-badge').length));
      check(badges.length === 1 && badges[0] === 1, `${w} search: one song row, one badge (${badges})`);
      const tiles = await words(page, '[data-skind="artist"] .tile .t');
      check(tiles.join() === 'Queen,Mahotella Queens,Queen Latifah,Guns N’ Roses', `${w} search: artists named so first (${tiles})`);
      const head = (await words(page, '[data-skind="artist"] .section-head')).join();
      check(/4 · more on Pubky/.test(head) && !/31/.test(head), `${w} search: the Artists head (${head})`);
      await flat('search');

      await page.click('#stop [data-sopen="top"]');
      await page.waitForSelector('#ialbums .tile').catch(() => {}); await page.waitForTimeout(400); await shot('artist');
      check(/\/artist\/lib-628$/.test(new URL(page.url()).pathname), `${w} artist: the card opens the library's page (${page.url()})`);
      check((await words(page, '.item-hero .eyebrow')).join() === 'Artist', `${w} artist: over the name (${await words(page, '.item-hero .eyebrow')})`);
      check(await page.locator('.item-hero .also-icons, #ialso, #iavail, #iglobal').count() === 0, `${w} artist: no sources in the head`);
      const rels = await page.locator('#ialbums .tile').evaluateAll((l) => l.map((t) => `${t.querySelector('.t').textContent.trim()}|${(t.querySelector('.sr-only') || {}).textContent || ''}`));
      check(rels.length === 5 && rels.includes('A Night at the Opera|, from your library') && rels.includes('Jazz|, from TIDAL') && rels.includes('The Miracle|, from Qobuz'), `${w} artist: his albums and the services', each with its source (${rels.join(' / ')})`);
      const secs = await page.locator('#ialbums .relsec').evaluateAll((l) => l.map((x) => `${x.querySelector('h3').textContent.trim()} ${x.querySelectorAll('.tile').length}`));
      check(secs.join() === 'In your library 2,Albums 3', `${w} artist: his first, then the services' (${secs})`);
      check(await page.locator('#isongs .list-row').count() === 6, `${w} artist: his songs and TIDAL's in one list (${await page.locator('#isongs .list-row').count()})`);
      await flat('artist');

      state.hits.length = 0;
      await fx.go(page, '/album/tidal-55');
      await page.waitForSelector('#iavail').catch(() => {}); await page.waitForTimeout(400); await shot('album');
      const chips = () => page.locator('#iavail [data-avail]').evaluateAll((l) => l.map((b) => `${b.textContent.trim()}${b.getAttribute('aria-pressed') === 'true' ? ' *' : ''}`));
      check((await chips()).join() === 'Your library · FLAC 16/44.1 *,TIDAL · FLAC 16/44.1,Qobuz · FLAC 24/96', `${w} album: Available in, the one that plays marked (${await chips()})`);
      check((await words(page, '.item-hero .eyebrow')).join() === 'Album' && await page.locator('#iglobal').count() === 0, `${w} album: over the title (${await words(page, '.item-hero .eyebrow')})`);
      check(state.hits.some((h) => h.v === '/item/album/lib-7/extras'), `${w} album opened as TIDAL's: the extras are the page's own`);
      if (w < 600) { const low = await page.locator('#iavail [data-avail]').evaluateAll((l) => Math.min(...l.map((b) => { const r = b.getBoundingClientRect(); const mid = r.left + r.width / 2; let n = 0; for (let y = r.top - 12; y <= r.bottom + 12; y++) if (document.elementFromPoint(mid, y)?.closest('[data-avail]') === b) n++; return n; }))); check(low >= 40, `${w} album: a source is easy to press (${low} px)`); }
      await flat('album');
      await page.locator('#iavail [data-avail]', { hasText: 'Qobuz' }).click().catch(() => {});
      await page.waitForFunction(() => /Qobuz/.test((document.querySelector('#iavail [aria-pressed="true"]') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
      check((await chips()).filter((c) => c.endsWith('*')).join() === 'Qobuz · FLAC 24/96 *', `${w} album: Qobuz marked after a press (${await chips()})`);
      check(state.hits.filter((h) => h.v === '/item/album/lib-7' && h.q === 'qobuz').length === 1, `${w} album: Qobuz's songs were asked once (${state.hits.filter((h) => h.v === '/item/album/lib-7' && h.q === 'qobuz').length})`);
      const queued = () => page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((q) => q.uri));
      for (let i = 0; i < 50 && (await queued()).length !== 4; i++) await page.waitForTimeout(100);
      check((await queued()).length === 4 && (await queued()).every((u) => String(u).startsWith('qobuz:track:')), `${w} album: and they play (${await queued()})`);

      // Canonical id in #imore menu ('Rename album…' requires /album/lib-<n>)
      await page.click('#imore');
      await page.waitForSelector('.menu .pop-item, [role="menuitem"]').catch(() => {});
      const menuItems = await words(page, '.menu .pop-item, [role="menuitem"]');
      check(menuItems.some((m) => m.includes('Rename album')), `${w} album #imore: uses canonical lib-7 (${menuItems.join(' | ')})`);
      await page.keyboard.press('Escape');
      await page.locator('.menu .pop-item, [role="menuitem"]').first().waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});

      // Failed ?from= switch keeps Qobuz pressed and queue intact
      failTidal = true;
      await page.locator('#iavail [data-avail]', { hasText: 'TIDAL' }).click().catch(() => {});
      await page.waitForTimeout(400);
      check((await chips()).filter((c) => c.endsWith('*')).join() === 'Qobuz · FLAC 24/96 *', `${w} album: failed ?from=tidal keeps Qobuz selected (${await chips()})`);
      check((await queued()).every((u) => String(u).startsWith('qobuz:track:')), `${w} album: failed ?from=tidal keeps queue`);

      // Progressive about_pending redraw brings #iavail even while about_pending stays true
      await fx.go(page, '/album/tidal-90');
      await page.waitForSelector('#iavail [data-avail]', { timeout: 5000 }).catch(() => {});
      check(await page.locator('#iavail [data-avail]').count() === 3, `${w} about_pending: redraws when joined arrives before about finishes`);

      // #ifav checks target.uri when pg.uri is null
      await fx.go(page, '/album/mb-99');
      await page.waitForSelector('#ifav').catch(() => {});
      check((await page.locator('#ifav').getAttribute('aria-pressed')) === 'true' && !(await page.locator('#ifav').isDisabled()), `${w} #ifav: enabled and matches bookmarked target.uri`);

      await fx.go(page, '/album/tidal-53');
      await page.waitForSelector('#isongs .list-row').catch(() => {});
      check(await page.locator('#iavail').count() === 0 && /^Album on TIDAL/.test((await words(page, '.item-hero .eyebrow')).join()), `${w} an album only TIDAL has: no Available in`);
      check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // Try again ([data-songsretry] in phone mode and #irelretry) resets aboutTries after hitting the 24-poll cap
    const phoneInfo = { name: 'This phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'listens', 'songs', 'add-songs', 'service-library', 'home', 'service-downloads'], library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } };
    for (const [btnSel, wRetry, retryFixtures, failField] of [
      ['[data-songsretry]', 412, { ...fixtures, '/info': { body: phoneInfo } }, { songs_failed: true }],
      ['#irelretry', 1280, fixtures, { catalogue: { source: 'tidal', error: '502 Bad Gateway', complete: false } }],
    ]) {
      const { context, page, state } = await fx.create(browser, wRetry, { mobile: wRetry < 600, tracks, fixtures: retryFixtures });
      await page.clock.install();
      let step = 0;
      let refreshed = false;
      let postRefreshPolls = 0;
      const artistRetryBase = {
        ...base, kind: 'artist', id: 'tidal-899', title: 'Pending Artist', source: 'TIDAL', source_id: 'tidal', section: 'artists',
        target: { uri: 'https://tidal.com/artist/899' },
        plays_from: from('tidal', 'artist', '899'),
        about_pending: true,
      };
      await context.route((u) => u.pathname === '/v1/item/artist/tidal-899', (r) => {
        const q = new URL(r.request().url()).searchParams;
        if (q.has('refresh')) {
          refreshed = true;
          return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...artistRetryBase, ...failField, about_pending: true }) });
        }
        if (refreshed) {
          postRefreshPolls += 1;
          return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...artistRetryBase, ...failField, about_pending: false, about_text: { text: 'Refreshed artist bio', lang: 'en', source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Pending_Artist' } }) });
        }
        step += 1;
        const rev = Math.floor(step / 13);
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...artistRetryBase, ...failField, also_on: rev ? [v('qobuz', `qobuz-${rev}`, 'Qobuz', `https://open.qobuz.com/artist/${rev}`)] : [] }) });
      });
      await fx.go(page, '/artist/tidal-899');
      let ready = false;
      for (let i = 0; i < 150 && !ready; i++) {
        await page.clock.fastForward(50);
        ready = await page.evaluate((sel) => !!document.querySelector(sel), btnSel);
        if (!ready) await new Promise((r) => setTimeout(r, 40));
      }
      check(ready, `aboutTries ${btnSel}: initial artist page rendered`);
      while (step < 27) {
        const before = step;
        await page.clock.fastForward(3100);
        for (let j = 0; j < 200 && step === before; j++) await new Promise((r) => setTimeout(r, 20));
        if (step === 13 || step === 26) {
          const redrawTarget = step + 1;
          for (let j = 0; j < 200 && step < redrawTarget; j++) await new Promise((r) => setTimeout(r, 20));
        }
        await page.clock.fastForward(10);
      }
      const beforeRetry = step;
      await page.clock.fastForward(4000);
      await new Promise((r) => setTimeout(r, 40));
      check(step === beforeRetry && beforeRetry === 27, `aboutTries ${btnSel}: polling stopped at 24 (${beforeRetry} -> ${step})`);
      await page.evaluate((sel) => document.querySelector(sel)?.click(), btnSel);
      for (let i = 0; i < 100 && !refreshed; i++) {
        await page.clock.fastForward(50);
        if (!refreshed) await new Promise((r) => setTimeout(r, 40));
      }
      await page.clock.fastForward(3500);
      let blurb = '';
      for (let i = 0; i < 50 && !blurb; i++) {
        await page.clock.fastForward(50);
        blurb = await page.evaluate(() => document.querySelector('#iblurb')?.textContent || '');
        if (!blurb) await new Promise((r) => setTimeout(r, 40));
      }
      check(refreshed && postRefreshPolls >= 1 && /Refreshed artist bio/.test(blurb), `aboutTries ${btnSel}: Try again resets aboutTries and resumes about_pending poll (refreshed=${refreshed}, polls=${postRefreshPolls}, blurb=${JSON.stringify(blurb)})`);
      check(!state.errors.length, `aboutTries ${btnSel}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
