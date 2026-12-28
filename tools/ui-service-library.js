// Your music on TIDAL and Qobuz in Library, read live (PLAN-home-library-discovery phase 1).
// GET /v1/sources/{svc}/library/{kind} answers the songs, albums, artists and playlists the person
// saved on the service; phone mode (My songs) and the node (Your library › My music) show them as
// "Your TIDAL" with covers, playable at once. At 360, 412 and 1280 px:
//   * phone, no songs added, TIDAL connected: "Your TIDAL" with its song, album and collection
//     (covers on every tile), and no "No songs on this phone yet";
//   * Qobuz not connected (412): no Qobuz section at all, no empty or greyed one;
//   * a song plays from TIDAL (its stream), a collection opens its own page with its songs;
//   * drawn again with TIDAL answering nothing: the kept section shows at once, and when TIDAL then
//     says it is not connected the section goes and "No songs on this phone yet" shows;
//   * node, its owner: My music has "Your TIDAL" too (a listener's page asks for none).
//   * a Play whose list is still on its way when a newer Play goes starts nothing once it comes
//     (a Your TIDAL collection's Play, a Home album tile's Play, Shuffle my music; the press numbers
//     of every other Play), and Shuffle my music's button stops spinning;
//   * Home (phase 2): "New from artists you like" and "Your collections on TIDAL" on top, on the
//     node and in phone mode; phone mode opens on Home, with the Pinakes rows the phone serves
//     (a trending song plays from TIDAL; a row with nothing is not shown).
//   node tools/ui-service-library.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'service-library-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PHONE_INFO = { mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'service-downloads'], name: 'This phone', api: 'v1', version: '0.2.4', offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false };
const NODE_INFO = { name: 'Fixture node', api: 'v1', version: '0.2.4', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false };
const EMPTY = { offline: false, device_id: null, synced_at: null, bytes: 0, queued: 0, tracks: [], albums: [], playlists: [], favourites: { track_ids: [] } };
const IMG = (n) => `https://resources.tidal.com/images/ab12/cd3${n}/640x640.jpg`;
const PAGES = {
  tracks: [{ id: 'track:2', title: 'Fixture Song', creator: 'Fixture Band', kind: 'track', duration_ms: 61000, image: IMG(1), uri: 'tidal:track:2', url: 'https://tidal.com/browse/track/2' }],
  albums: [{ id: 'album:1', title: 'Fixture Album', creator: 'Fixture Band', year: 2026, kind: 'album', image: IMG(2), url: 'https://tidal.com/browse/album/1' }],
  artists: [],
  new: [{ id: 'album:5', title: 'Brand New', creator: 'Fixture Band', year: 2026, kind: 'album', image: IMG(4), url: 'https://tidal.com/browse/album/5' }],
  playlists: [{ id: 'playlist:abcd-1234', title: 'Evening', creator: 'Fixture Person', downloads: 1, kind: 'playlist', image: IMG(3), url: 'https://tidal.com/browse/playlist/abcd-1234' }],
};
const PLAYLIST = { source: 'tidal', id: 'playlist:abcd-1234', title: 'Evening', creator: 'Fixture Person', image: IMG(3), url: 'https://tidal.com/browse/playlist/abcd-1234',
  tracks: [{ title: 'Fixture Song', duration_ms: 61000, format: 'FLAC (TIDAL)', url: 'tidal:track:2', artist: 'Fixture Band' }] };

const run = async (browser, w, info, role) => {
  const r = await fx.create(browser, w, { mobile: w < 600 });
  r.reqs = []; r.tidal = 'ok';
  await r.context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
    const req = route.request(); const u = new URL(req.url()); const v = u.pathname.slice(3);
    r.reqs.push(`${req.method()} ${decodeURIComponent(v)}${u.search}`);
    // (a list held until the test lets it go, its songs then other ones: track 9)
    const late = r.late && r.late.re.test(decodeURIComponent(v) + u.search) ? r.late : null;
    if (late) { late.asked++; await late.wait; }
    const json = async (body, status = 200) => { await route.fulfill({ status, contentType: 'application/json', body: late ? JSON.stringify(body).replace(/tidal:track:[23]\b/g, 'tidal:track:9') : JSON.stringify(body) }); if (late) late.served++; };
    if (v === '/info') return json(info);
    if (v === '/me') return json({ role, key: 'k-fixture', zones: [] });
    if (v === '/zones') return json([]);
    if (v === '/sources') return json([]);
    if (v === '/play-order') return json({ order: [], services: [] });
    if (v === '/offline') return json(EMPTY);
    if (v === '/discover/explore/trending-songs' && r.tidal === 'ok') return json({ section: 'trending-songs', items: [{ uri: 'https://tidal.com/browse/track/22', page: 'https://tidal.com/browse/track/22', title: 'Trending Song', artist: 'Someone', kind: 'track', playable: 'tidal:track:22', image: IMG(5), also_on: [] }] });
    if (v === '/discover/explore/trending-albums' && r.tidal === 'ok') return json({ section: 'trending-albums', items: [{ uri: 'https://tidal.com/browse/album/9', page: 'https://tidal.com/browse/album/9', title: 'Trend Album', artist: 'Someone', kind: 'album', image: IMG(6), also_on: [] }] });
    if (v === '/discover/explore/trending-artists' && r.tidal === 'ok') return json({ section: 'trending-artists', items: [{ uri: 'https://tidal.com/browse/artist/8', page: 'https://tidal.com/browse/artist/8', title: 'Trend Artist', kind: 'artist', image: IMG(7), also_on: [] }] });
    if (v === '/sources/tidal/discover' && r.tidal === 'ok') return json({ source: 'tidal', items: [{ id: 'track:7', title: 'Near Song', creator: 'Other Band', kind: 'track', duration_ms: 61000, image: IMG(8), uri: 'tidal:track:7', url: 'https://tidal.com/browse/track/7' }], reasons: ['Because you saved “Fixture Song”'] });
    if (v.startsWith('/home/') || v.startsWith('/discover/explore/')) return json({ section: v.split('/').pop(), items: [] });
    if (v.startsWith('/item/artist/')) return json({ kind: 'artist', title: 'Trend Artist', source: 'TIDAL', image: IMG(7), songs: u.searchParams.has('play') ? [{ title: 'Artist Song', artist: 'Trend Artist', uri: 'tidal:track:4', duration_ms: 61000 }] : [], plays_from: { service: 'tidal', label: 'TIDAL' } });
    if (v.startsWith('/item/album/')) return json({ kind: 'album', title: 'Trend Album', image: IMG(6), songs: [{ title: 'Album Song', artist: 'Someone', uri: 'tidal:track:3', duration_ms: 61000 }], plays_from: { service: 'tidal', label: 'TIDAL' } });
    const lib = v.match(/^\/sources\/(tidal|qobuz)\/library\/(tracks|albums|artists|playlists|new)$/);
    if (lib) {
      if (lib[1] === 'qobuz') return json({ error: 'Sign in to Qobuz first' }, 412);
      if (r.tidal === 'hold') return; // (never answers: the kept section is what shows)
      if (r.tidal === 'off') return json({ error: 'Sign in to TIDAL first' }, 412);
      if (r.slow && lib[2] === 'new') await sleep(r.slow);
      if (r.holdTracks && lib[2] === 'tracks') await r.holdTracks;
      return json({ source: 'tidal', kind: lib[2], items: PAGES[lib[2]], total: PAGES[lib[2]].length });
    }
    if (decodeURIComponent(v) === '/sources/tidal/items/playlist:abcd-1234') return json(PLAYLIST);
    // Downloads: a job, then done at the next look
    if (v === '/sources/tidal/downloads' && req.method() === 'POST') { r.dlAsked = JSON.parse(req.postData() || '{}'); r.dlLooks = 0; return json({ id: 'j1', source: 'tidal', item: r.dlAsked.id, title: 'Evening', total: 1, done: 0, failed: 0, state: 'queued' }, 202); }
    if (v === '/sources/downloads' && req.method() === 'GET') { r.dlLooks = (r.dlLooks || 0) + 1; const old = r.dlOld ? [{ id: 'j0', source: 'tidal', item: 'album:9', title: 'Earlier', total: 1, done: 1, failed: 0, state: 'done' }] : []; return json(r.dlAsked ? [...old, { id: 'j1', source: 'tidal', item: r.dlAsked.id, title: 'Evening', total: 3, done: r.dlLooks > 1 ? 3 : Math.max(0, r.dlLooks + 5) % 3, failed: 0, state: r.dlLooks > 1 ? 'done' : 'running', current: `Song ${r.dlLooks}` }] : old); }
    if (v.startsWith('/sources/tidal/stream/')) return route.fulfill({ status: 200, contentType: 'audio/flac', body: Buffer.alloc(8) });
    return json({ error: 'Not available here' }, 503);
  });
  // The covers (TIDAL's image host, here a 1x1 picture)
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await r.context.route((u) => u.hostname === 'resources.tidal.com', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await r.context.addInitScript(() => {
    window.__audioPlays = [];
    const play0 = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { window.__audioPlays.push(this.src); return play0.call(this).catch(() => {}); };
  });
  return r;
};
const shown = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return !!el && getComputedStyle(el).display !== 'none' && !el.closest('[hidden]'); }, sel);
const tilesHaveCovers = (page) => page.evaluate(() => { const t = [...document.querySelectorAll('[data-svclib="tidal"] .tile')]; return t.length > 0 && t.every((x) => x.querySelector('img[src]')); });

(async () => {
  const browser = await chromium.launch();
  for (const w of [360, 412, 1280]) {
    const at = `${w}px`;
    // ---- phone mode, no songs added ----
    let r = await run(browser, w, PHONE_INFO, 'owner'); let p = r.page;
    await fx.go(p, '/downloads');
    await p.waitForSelector('[data-svclib="tidal"] h3', { timeout: 5000 }).catch(() => {});
    check(await shown(p, '[data-svclib="tidal"]'), `${at} phone: "Your TIDAL" shows`);
    const words = await p.$eval('[data-svclib="tidal"]', (e) => e.textContent).catch(() => '');
    check(words.includes('Your TIDAL') && words.includes('Fixture Song') && words.includes('Fixture Album') && words.includes('Evening') && words.includes('Collections'), `${at} phone: its song, album and collection (${words.slice(0, 140)})`);
    check(!words.includes('Artists'), `${at} phone: no Artists part with no artists saved`);
    check(await tilesHaveCovers(p), `${at} phone: a cover on every tile`);
    check(!(await shown(p, '[data-svclib="qobuz"]')), `${at} phone: no Qobuz section while Qobuz isn't connected`);
    check(!(await shown(p, '#dlnothing')), `${at} phone: no "No songs on this phone yet" with music on TIDAL`);
    await p.screenshot({ path: path.join(SHOTS, `phone-library-${w}.png`), fullPage: true });
    // A song plays from TIDAL
    await p.click('[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]').catch(() => {});
    await sleep(600);
    const plays = await p.evaluate(() => window.__audioPlays);
    check(plays.some((x) => x.includes('/v1/sources/tidal/stream/2')), `${at} phone: the song plays from TIDAL (${plays.join(', ')})`);
    // A collection opens its own page with its songs
    await fx.go(p, '/downloads');
    await p.waitForSelector('[data-svckind="playlists"] [data-tile]', { timeout: 5000 }).catch(() => {});
    await p.click('[data-svckind="playlists"] [data-tile]').catch(() => {});
    await sleep(600);
    check(r.reqs.some((x) => x === 'GET /sources/tidal/items/playlist:abcd-1234'), `${at} phone: the collection opens its page`);
    const page = await p.evaluate(() => document.querySelector('main') && document.querySelector('main').textContent).catch(() => '');
    check(page.includes('Evening') && page.includes('Fixture Song'), `${at} phone: with its songs`);
    // A collection tile's Play plays its songs at once
    await fx.go(p, '/downloads');
    await p.waitForSelector('[data-svckind="playlists"] [data-tileplay]', { timeout: 5000 }).catch(() => {});
    await p.evaluate(() => { window.__audioPlays = []; });
    await p.click('[data-svckind="playlists"] [data-tileplay]').catch(() => {});
    await sleep(800);
    const tilePlays = await p.evaluate(() => window.__audioPlays);
    check(tilePlays.some((x) => x.includes('/v1/sources/tidal/stream/2')), `${at} phone: a collection's Play plays its song (${tilePlays.join(', ')})`);
    // Download a collection to the phone from its page's ⋯: the phone is asked, the list says so,
    // and when it is done a toast says it
    await fx.go(p, '/downloads');
    await p.waitForSelector('[data-svckind="playlists"] [data-tile]', { timeout: 5000 }).catch(() => {});
    await p.click('[data-svckind="playlists"] [data-tile]').catch(() => {});
    await p.waitForSelector('#amenu', { timeout: 5000 }).catch(() => {});
    await p.click('#amenu').catch(() => {});
    await sleep(300);
    const items = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map((x) => x.textContent.trim()));
    check(items.includes('Download to this phone'), `${at} phone: a collection's ⋯ has Download to this phone (${items.join(' | ')})`);
    await p.evaluate(() => { const b = [...document.querySelectorAll('[role="menuitem"]')].find((x) => x.textContent.trim() === 'Download to this phone'); if (b) b.click(); });
    await sleep(500);
    check(r.dlAsked && r.dlAsked.id === 'playlist:abcd-1234', `${at} phone: it asks the phone to download that collection (${JSON.stringify(r.dlAsked)})`);
    await p.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => /Downloaded/.test(t.textContent)), null, { timeout: 8000 }).catch(() => {});
    check(await p.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Downloaded “Evening”/.test(t.textContent))), `${at} phone: a toast says when it is downloaded`);
    // While it runs, My songs lists it with a named Cancel that keeps the focus as songs go by
    // (with one that ended before: its message is not said again)
    r.dlAsked = { id: 'playlist:abcd-1234' }; r.dlLooks = -1000; r.dlOld = true;
    await fx.go(p, '/downloads');
    await p.waitForSelector('[data-svcdlcancel]', { timeout: 5000 }).catch(() => {});
    const label = await p.$eval('[data-svcdlcancel]', (b) => b.getAttribute('aria-label')).catch(() => '');
    check(label === 'Cancel the download of “Evening”', `${at} phone: the Cancel names its download (${label})`);
    await p.focus('[data-svcdlcancel]').catch(() => {});
    await sleep(2500);
    check(await p.evaluate(() => !!document.activeElement && document.activeElement.matches('[data-svcdlcancel]')), `${at} phone: the Cancel keeps the focus while the download goes on`);
    check(!(await p.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Earlier/.test(t.textContent)))), `${at} phone: a download that ended before is not said again`);
    r.dlAsked = null; r.dlOld = false;
    // Kept from last time: shown at once while TIDAL is slow
    r.tidal = 'hold';
    await fx.go(p, '/queue'); await sleep(150); await fx.go(p, '/downloads'); await sleep(300);
    check(await shown(p, '[data-svclib="tidal"]'), `${at} phone: the last answer shows at once while TIDAL is slow`);
    // TIDAL signed out: the section goes, "nothing yet" shows
    r.tidal = 'off';
    await fx.go(p, '/queue'); await sleep(150); await fx.go(p, '/downloads');
    await p.waitForFunction(() => { const n = document.querySelector('#dlnothing'); return n && !n.hidden; }, null, { timeout: 5000 }).catch(() => {});
    check(!(await shown(p, '[data-svclib="tidal"]')), `${at} phone: signed out of TIDAL, no TIDAL section`);
    check(await shown(p, '#dlnothing'), `${at} phone: and "No songs on this phone yet" shows`);
    check(!r.state.errors.length, `${at} phone: no page errors (${r.state.errors.join(' | ')})`);
    await r.context.close();
    // ---- node, its owner ----
    r = await run(browser, w, NODE_INFO, 'owner'); p = r.page;
    await fx.go(p, '/library');
    await p.waitForSelector('[data-svclib="tidal"] h3', { timeout: 5000 }).catch(() => {});
    check(await shown(p, '[data-svclib="tidal"]'), `${at} node owner: My music has "Your TIDAL"`);
    check(await tilesHaveCovers(p), `${at} node owner: a cover on every tile`);
    await p.screenshot({ path: path.join(SHOTS, `node-library-${w}.png`), fullPage: true });
    // Opening the page again in the app (not a redraw of it) reads the services afresh: a sign-in
    // made on another page shows at once
    if (w >= 600) {
      const reads = () => r.reqs.filter((x) => x.startsWith('GET /sources/tidal/library/tracks')).length;
      const before = reads();
      await p.click('.nav-item[data-view="zones"]').catch(() => {});
      await sleep(300);
      await p.click('.nav-item[data-view="library"]').catch(() => {});
      await sleep(800);
      check(reads() > before, `${at} node owner: opening My music again reads TIDAL afresh (${before} -> ${reads()})`);
    }
    check(!r.state.errors.length, `${at} node owner: no page errors (${r.state.errors.join(' | ')})`);
    await r.context.close();
    // ---- node, a listener: the node's service pages are the owner's; nothing asked ----
    r = await run(browser, w, NODE_INFO, 'listener'); p = r.page;
    await fx.go(p, '/library'); await sleep(800);
    check(!r.reqs.some((x) => x.includes('/library/tracks') && x.includes('/sources/')), `${at} node listener: no service library asked for`);
    check(!(await shown(p, '[data-svclib="tidal"]')), `${at} node listener: no TIDAL section`);
    await r.context.close();
  }
  // ---- Home ----
  for (const w of [360, 412, 1280]) {
    const at = `${w}px`;
    let r = await run(browser, w, PHONE_INFO, 'owner'); let p = r.page;
    await fx.go(p, '/');
    await p.waitForSelector('#h-svc-new:not([hidden]) .tile', { timeout: 5000 }).catch(() => {});
    check(await shown(p, '#h-svc-new'), `${at} phone Home: "New from artists you like" shows`);
    const order = await p.evaluate(() => [...document.querySelectorAll('main section.section:not([hidden]) h3')].map((h) => h.textContent));
    check(order.includes('Your collections on TIDAL') && order.includes('New from artists you like'), `${at} phone Home: your services' rows show (${order.join(' | ')})`);
    check(await p.evaluate(() => [...document.querySelectorAll('#h-svc-new .tile, #h-svc-lists .tile')].every((t) => t.querySelector('img[src]'))), `${at} phone Home: a cover on every tile`);
    check(await p.evaluate(() => { const t = [...document.querySelectorAll('#h-svc-new .tile, #h-svc-lists .tile')]; return t.length > 0 && t.every((x) => { const b = x.querySelector('.art .src-badge'); return !!b && b.title === 'From TIDAL' && b.getBoundingClientRect().width > 0 && /, from TIDAL$/.test(x.textContent); }); }), `${at} phone Home: every service cover says it is from TIDAL`);
    const newLine = await p.locator('#h-svc-new .tile .a').first().innerText();
    check(newLine === 'Fixture Band · 2026', `${at} phone Home: a new album names its artist (${newLine})`);
    await p.screenshot({ path: path.join(SHOTS, `phone-home-${w}.png`), fullPage: true });
    // Phone Discover (/search): Trending & Suggested on TIDAL
    await fx.go(p, '/search');
    await p.waitForSelector('#ex-trending-songs:not([hidden]) [data-srow]', { timeout: 5000 }).catch(() => {});
    check(await shown(p, '#ex-trending-songs'), `${at} phone Discover: Trending songs from Pinakes`);
    await p.waitForSelector('#ex-svc-discover:not([hidden]) [data-srow]', { timeout: 5000 }).catch(() => {});
    const discHead = await p.$eval('#ex-svc-discover h3', (e) => e.textContent.trim()).catch(() => '');
    check(discHead === 'Suggested on TIDAL', `${at} phone Discover: TIDAL suggestions row is titled "Suggested on TIDAL", not "Discover" (${discHead})`);
    const disc = await p.$eval('#ex-svc-discover', (e) => e.textContent).catch(() => '');
    check(disc.includes('Near Song') && disc.includes('Because you saved “Fixture Song”'), `${at} phone Discover: Suggested on TIDAL, each song with why (${disc.slice(0, 120)})`);
    check(!(await shown(p, '#ex-new')), `${at} phone Discover: a row with nothing is not shown`);
    const why = await p.evaluate(() => { const r = document.querySelector('#ex-svc-discover [data-srow]'); if (!r) return null; const subs = [...r.querySelectorAll('.grow .sub')].map((e) => e.textContent); const a = r.querySelector('.grow a.lnk'); return { subs, href: a && a.getAttribute('href'), outside: [...r.children].filter((c) => !c.classList.contains('grow')).some((c) => /Because you saved/.test(c.textContent)) }; });
    check(!!why && why.subs.length >= 2 && /Because you saved/.test(why.subs[why.subs.length - 1]) && !/Because you saved/.test(why.subs[0]) && !why.outside, `${at} phone Discover: Discover's reason is its own line under the song (${JSON.stringify(why)})`);
    check(!!why && /^\/song\/tidal/.test(why.href || ''), `${at} phone Discover: a Discover song opens its TIDAL song page (${why && why.href})`);
    await p.click('#ex-trending-songs [data-srow]').catch(() => {});
    await sleep(600);
    const plays = await p.evaluate(() => window.__audioPlays);
    check(plays.some((x) => x.includes('/v1/sources/tidal/stream/22')), `${at} phone Discover: a trending song plays from TIDAL (${plays.join(', ')})`);
    // An album tile's Play plays it from its page (the phone has no /discover/play)
    await fx.go(p, '/search');
    await p.waitForSelector('#ex-trending-albums:not([hidden]) [data-tileplay]', { timeout: 5000 }).catch(() => {});
    await p.evaluate(() => { window.__audioPlays = []; });
    await p.click('#ex-trending-albums [data-tileplay]').catch(() => {});
    await sleep(800);
    const albumPlays = await p.evaluate(() => window.__audioPlays);
    check(albumPlays.some((x) => x.includes('/v1/sources/tidal/stream/3')), `${at} phone Discover: an album tile's Play plays its songs (${albumPlays.join(', ')})`);
    // An artist tile's Play plays their songs, and the page stays Discover
    await p.evaluate(() => { window.__audioPlays = []; });
    await p.waitForSelector('#ex-trending-artists:not([hidden]) [data-tileplay]', { timeout: 5000 }).catch(() => {});
    await p.click('#ex-trending-artists [data-tileplay]').catch(() => {});
    await sleep(800);
    const artistPlays = await p.evaluate(() => ({ at: location.pathname, plays: window.__audioPlays }));
    check(artistPlays.at === '/search' && artistPlays.plays.some((x) => x.includes('/v1/sources/tidal/stream/4')) && !r.reqs.some((x) => x.startsWith('GET /discover/play')), `${at} phone Discover: an artist tile's Play plays their songs, asking nothing the phone lacks (${artistPlays.at}, ${artistPlays.plays.join(', ')})`);
    // The fresh answer equal to the kept row leaves it as it is: a focused tile keeps the focus
    r.slow = 600;
    await fx.go(p, '/');
    await p.waitForSelector('#h-svc-new:not([hidden]) .tile', { timeout: 5000 }).catch(() => {});
    await p.focus('#h-svc-new .tile').catch(() => {});
    await sleep(1200);
    check(await p.evaluate(() => { const a = document.activeElement; return !!a && a.isConnected && !!a.closest('#h-svc-new'); }), `${at} phone Home: a focused tile keeps the focus when the same answer comes`);
    r.slow = 0;
    check(!r.state.errors.length, `${at} phone Home: no page errors (${r.state.errors.join(' | ')})`);
    // Shuffle my music: your songs and the songs you saved on your services, shuffled
    await fx.go(p, '/');
    await p.waitForSelector('#hshufmine', { timeout: 5000 }).catch(() => {});
    await p.evaluate(() => { window.__audioPlays = []; });
    // (pressed twice: one shuffle; the saved songs are held: the button says it is at work from the press on, until
    // they come. The spinner is read as it is drawn, whichever class draws it, and never after a fixed time)
    let giveTracks; r.holdTracks = new Promise((ok) => { giveTracks = ok; });
    const atWork = (press) => p.evaluate((go) => { const b = document.querySelector('#hshufmine'); if (go) { b.click(); b.click(); } const c = getComputedStyle(b, '::after'); return { busy: b.getAttribute('aria-busy'), spin: c.content !== 'none' && c.display !== 'none' && c.visibility === 'visible' && Number(c.opacity) > 0 && c.borderTopStyle === 'solid' && parseFloat(c.width) > 0 && parseFloat(c.height) > 0 }; }, press);
    const pressed = await atWork(true);
    check(pressed.busy === 'true' && pressed.spin, `${at} phone Home: Shuffle my music shows it is at work at once (${JSON.stringify(pressed)})`);
    for (let k = 0; k < 200 && !r.reqs.includes('GET /sources/tidal/library/tracks'); k++) await sleep(50);
    await sleep(400);
    const working = await atWork(false);
    check(working.busy === 'true' && working.spin, `${at} phone Home: and still while your saved songs are on their way (${JSON.stringify(working)})`);
    giveTracks(); r.holdTracks = null;
    await p.waitForFunction(() => window.__audioPlays.some((x) => x.includes('/v1/sources/tidal/stream/2')), null, { timeout: 10000 }).catch(() => {});
    const rested = await p.waitForFunction(() => { const b = document.querySelector('#hshufmine'); return b.getAttribute('aria-busy') !== 'true'; }, null, { timeout: 10000 }).then(() => true, () => false);
    // (its spinner turns on until the music starts, which the fake's empty stream never does)
    check(rested, `${at} phone Home: Shuffle my music can be pressed again once they are in`);
    check(r.reqs.filter((x) => x === 'GET /sources/tidal/library/tracks?limit=50').length === 1, `${at} phone Home: Shuffle my music pressed twice gathers once`);
    check(r.reqs.includes('GET /sources/tidal/library/tracks?limit=50'), `${at} phone Home: Shuffle my music reads your saved songs`);
    const shufPlays = await p.evaluate(() => window.__audioPlays);
    check(shufPlays.some((x) => x.includes('/v1/sources/tidal/stream/2')), `${at} phone Home: and plays them (${shufPlays.join(', ')})`);
    // No service signed in: one line says how to fill Home, never an empty page
    r.tidal = 'off';
    await fx.go(p, '/queue'); await sleep(150); await fx.go(p, '/');
    await p.waitForFunction(() => { const n = document.querySelector('#h-none'); return n && !n.hidden; }, null, { timeout: 5000 }).catch(() => {});
    check(await shown(p, '#h-none'), `${at} phone Home: with no service, it says how to fill it`);
    check(!(await shown(p, 'main section.section:not(#h-none)')), `${at} phone Home: and shows no empty row`);
    await r.context.close();
    r = await run(browser, w, NODE_INFO, 'owner'); p = r.page;
    await fx.go(p, '/home');
    await p.waitForSelector('#h-svc-new:not([hidden]) .tile', { timeout: 5000 }).catch(() => {});
    const nodeOrder = await p.evaluate(() => [...document.querySelectorAll('main section.section:not([hidden]) h3')].map((h) => h.textContent));
    check(nodeOrder.includes('Your collections on TIDAL') && nodeOrder.includes('New from artists you like'), `${at} node Home: your services' rows present (${nodeOrder.slice(0, 3).join(' | ')})`);
    await p.screenshot({ path: path.join(SHOTS, `node-home-${w}.png`) });
    await r.context.close();
  }
  // ---- A late answer starts nothing over a newer Play (phone mode: This browser) ----
  {
    const w = 412;
    const cases = [
      ["a Your TIDAL collection tile's Play", '/downloads', '[data-svckind="playlists"] [data-tileplay]', /^\/sources\/tidal\/items\//, '[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]'],
      ["a Discover album tile's Play", '/search', '#ex-trending-albums [data-tileplay]', /^\/item\/album\//, '#ex-trending-songs [data-srow]'],
      ['Shuffle my music', '/', '#hshufmine', /^\/sources\/tidal\/library\/tracks\?limit=50$/, '#h-svc-lists [data-tileplay]'],
    ];
    for (const [what, where, first, re, newer] of cases) {
      const at = `${w}px phone, ${what} answering after a newer Play`;
      const r = await run(browser, w, PHONE_INFO, 'owner'); const p = r.page;
      try {
        await fx.go(p, where);
        const there = await p.waitForSelector(first, { timeout: 5000 }).then(() => true, () => false) && await p.waitForSelector(newer, { timeout: 5000 }).then(() => true, () => false);
        check(there, `${at}: both Plays are there`);
        if (!there) continue;
        await sleep(300);
        let release = null; r.late = { re, wait: new Promise((ok) => { release = ok; }), asked: 0, served: 0 };
        await p.evaluate(() => { window.__audioPlays = []; });
        await p.click(first);
        for (let k = 0; k < 60 && !r.late.asked; k++) await sleep(50);
        await p.click(newer);
        await sleep(800);
        const mid = await p.evaluate(() => window.__audioPlays.slice());
        check(r.late.asked > 0 && mid.some((x) => x.includes('/v1/sources/tidal/stream/2')), `${at}: the newer song plays at once while the first list is held (${r.late.asked} held; ${mid.join(', ')})`);
        release();
        for (let k = 0; k < 60 && !r.late.served; k++) await sleep(50);
        await sleep(1500);
        const all = await p.evaluate(() => window.__audioPlays.slice());
        check(r.late.served > 0 && !all.some((x) => x.includes('/v1/sources/tidal/stream/9')), `${at}: once it answers it starts nothing (${r.late.served} answered; ${all.join(', ')})`);
        if (first === '#hshufmine') {
          const b = await p.evaluate(() => { const x = document.querySelector('#hshufmine'); return x && { busy: x.getAttribute('aria-busy'), spin: x.classList.contains('is-spinning') }; });
          check(!!b && b.busy !== 'true' && !b.spin, `${at}: its button stops spinning (${JSON.stringify(b)})`);
          // Pressed, then a newer Play, then Home opened again in the app (its button drawn afresh)
          // and pressed again while the first still gathers: the last press is the shuffle (it was
          // the first gathering again, whose songs then started nothing)
          let again = null; r.late = { re, wait: new Promise((ok) => { again = ok; }), asked: 0, served: 0 };
          await p.evaluate(() => { window.__audioPlays = []; });
          await p.click(first);
          for (let k = 0; k < 60 && !r.late.asked; k++) await sleep(50);
          await p.click(newer); await sleep(500);
          await p.evaluate(() => document.querySelector('.nav-item[data-view="zones"]').click()); await sleep(300);
          await p.evaluate(() => document.querySelector('.nav-item[data-view="home"]').click());
          const free = await p.waitForSelector(`${first}:not([disabled])`, { timeout: 5000 }).then(() => true, () => false);
          check(free, `${at}: Home opened again, Shuffle my music can be pressed again while the first one gathers`);
          if (free) await p.click(first);
          for (let k = 0; k < 60 && r.late.asked < 2; k++) await sleep(50);
          again();
          for (let k = 0; k < 60 && r.late.served < 2; k++) await sleep(50);
          await sleep(1500);
          const last = await p.evaluate(() => window.__audioPlays.slice());
          check(r.late.asked === 2 && last.length > 0 && last[last.length - 1].includes('/v1/sources/tidal/stream/9'), `${at}: pressed again after the newer Play, the shuffle plays (${r.late.asked} gathered; ${last.join(', ')})`);
        }
        check(!r.state.errors.length, `${at}: no page errors (${r.state.errors.join(' | ')})`);
      } finally { await r.context.close(); }
    }
  }
  // ---- Stream pmp/pms (#1307): each browser start raises pms, while a retry of the same address keeps it ----
  {
    const WAV = (() => { const rate = 16000, n = rate * 10, b = Buffer.alloc(44 + n * 2); b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; })();
    const serveWav = (route) => {
      const m = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || '');
      const a = m ? Number(m[1]) : 0; const z = m && m[2] ? Math.min(Number(m[2]), WAV.length - 1) : WAV.length - 1;
      return route.fulfill({ status: m ? 206 : 200, contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes', 'content-length': String(z - a + 1), ...(m ? { 'content-range': `bytes ${a}-${z}/${WAV.length}` } : {}) }, body: WAV.subarray(a, z + 1) });
    };
    const r = await fx.create(browser, 1280, { realAudio: true });
    const streamReqs = [];
    await r.context.addInitScript(() => {
      const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
      window.__streamSrcs = [];
      Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, get() { return d.get.call(this); }, set(v) { window.__streamSrcs.push(String(v)); d.set.call(this, v); } });
    });
    await r.context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
      const u = new URL(route.request().url()); const v = u.pathname.slice(3);
      if (v === '/info') return route.fulfill({ json: NODE_INFO });
      if (v === '/me') return route.fulfill({ json: { role: 'owner', key: 'k-fixture', zones: [] } });
      if (v === '/zones' || v === '/sources' || v === '/playlists' || v === '/sources/downloads' || v === '/jobs' || v === '/health') return route.fulfill({ json: [] });
      if (v === '/play-order') return route.fulfill({ json: { order: [], services: [] } });
      if (v === '/library/tracks') return route.fulfill({ json: { tracks: [], next: null } });
      if (v === '/library/home') return route.fulfill({ json: { played: [], added: [], forgotten: [] } });
      if (v.startsWith('/sources/tidal/library/')) {
        const kind = v.split('/').pop();
        return route.fulfill({ json: { source: 'tidal', kind, items: PAGES[kind] || [], total: (PAGES[kind] || []).length } });
      }
      if (v.startsWith('/sources/tidal/stream/')) {
        streamReqs.push({ pmp: u.searchParams.get('pmp'), pms: Number(u.searchParams.get('pms')) });
        return serveWav(route);
      }
      return route.fallback();
    });
    try {
      await fx.go(r.page, '/library');
      await r.page.waitForSelector('[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]', { timeout: 5000 });
      await r.page.click('[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]');
      for (let k = 0; k < 100; k++) {
        const t = await r.page.evaluate(() => document.querySelector('#browser').currentTime);
        if (t > 0.2) break;
        await sleep(50);
      }
      const srcs1 = await r.page.evaluate(() => window.__streamSrcs.slice());
      const u1 = new URL(srcs1[0], fx.ORIGIN);
      const pmp1 = u1.searchParams.get('pmp'); const pms1 = Number(u1.searchParams.get('pms'));
      // Break off mid-song: retry of the same address keeps pmp and pms
      await r.page.evaluate(() => document.querySelector('#browser').dispatchEvent(new Event('error')));
      for (let k = 0; k < 60; k++) {
        const n = await r.page.evaluate(() => window.__streamSrcs.length);
        if (n >= 2) break;
        await sleep(100);
      }
      const srcs2 = await r.page.evaluate(() => window.__streamSrcs.slice());
      const u2 = new URL(srcs2[1], fx.ORIGIN);
      check(!!pmp1 && u2.searchParams.get('pmp') === pmp1 && Number(u2.searchParams.get('pms')) === pms1, `stream retry keeps pmp and pms (${srcs1[0]} -> ${srcs2[1]})`);
      // Starting the song again raises pms with the same pmp
      await r.page.click('[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]');
      for (let k = 0; k < 60; k++) {
        const n = await r.page.evaluate(() => window.__streamSrcs.length);
        if (n >= 3) break;
        await sleep(50);
      }
      const srcs3 = await r.page.evaluate(() => window.__streamSrcs.slice());
      const u3 = new URL(srcs3[2], fx.ORIGIN);
      check(u3.searchParams.get('pmp') === pmp1 && Number(u3.searchParams.get('pms')) > pms1, `new start raises pms (${pms1} -> ${u3.searchParams.get('pms')}, same pmp=${pmp1})`);
      check(!r.state.errors.length, `stream pmp/pms: no page errors (${r.state.errors.join(' | ')})`);
    } finally { await r.context.close(); }
  }
  await browser.close();
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('your TIDAL and Qobuz music in Library: live, playable, hidden when not connected');
})();
