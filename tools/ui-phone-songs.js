// Phone mode's own songs ("My songs"): with the `songs` and `add-songs` capabilities the phone's
// backend lists the songs added to it (/v1/offline, the offline page's shape) and takes new ones
// through the node's upload routes (/v1/library/uploads). At 360 and 1280 px:
//   * the Library tab (phone) or the sidebar's My songs opens "My songs", with the phone's song and
//     an "Add songs" button; nothing says Downloads, also with an album open;
//   * files picked in the system's picker (the page's file input) go up with the node's upload
//     protocol (POST, then PUT from offset 0), each once, and the list is read again after;
//   * Shuffle plays the phone's file (/v1/library/tracks/<id>/file);
//   * a song's heart bookmarks it by its canonical URL, shows it when drawn again, and removes it;
//   * Settings has "Keep added songs on my homeserver" (off where the homeserver is not the node's
//     own), and turning it on tells the phone (PUT /v1/phone/storage); a record of copies the
//     phone can't read is said there, never counted as songs still to copy.
//   node tools/ui-phone-songs.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-songs-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const INFO = { mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'songs', 'add-songs', 'homeserver-files'], name: 'This phone', api: 'v1', version: '0.2.4', offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false };
const SONG = { id: 1, title: 'Pocket Song', artists: [{ id: 7, name: 'Phone Band' }], album: { id: 9, title: 'Phone Album', year: 2026 }, duration_ms: 61000, track_no: 1, disc_no: 1,
  file: { container: 'flac', format: { kind: 'pcm', bits: 16, rate_hz: 44100, channels: 2 } }, offline: { bytes: 1234, format: 'original' },
  canonical: { url: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69' } };
const SONG_NULL = { ...SONG, id: 2, title: 'Unknown Length Song', duration_ms: null, track_no: 2 };
// (two credited artists: its ⋯ searches each of them)
const SONG_ZERO = { ...SONG, id: 3, title: 'Zero Length Song', duration_ms: 0, track_no: 3, artists: [{ id: 7, name: 'Phone Band' }, { id: 8, name: 'Pocket Duo' }] };
const LIST = { offline: false, device_id: null, synced_at: null, bytes: 1234, queued: 0, tracks: [SONG, SONG_NULL, SONG_ZERO], albums: [{ id: 9, title: 'Phone Album', year: 2026, track_ids: [1, 2, 3], cover: false }], playlists: [], favourites: { track_ids: [] } };

const run = async (browser, w) => {
  const r = await fx.create(browser, w, { mobile: w < 600 });
  r.reqs = []; r.offline = 0; r.favs = new Set(); r.failUpload = 0;
  await r.context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
    const req = route.request(); const u = new URL(req.url()); const v = u.pathname.slice(3);
    r.reqs.push(`${req.method()} ${v}${u.search}`);
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (v === '/info') return json(INFO);
    if (v === '/me') return json({ role: 'owner', zones: [] });
    if (v === '/zones') return json([]);
    if (v === '/sources') return json([]);
    if (v === '/play-order') return json({ order: [], services: [] });
    // (r.pending: the phone still works out the length of song 2)
    if (v === '/offline') { r.offline++; return json(r.pending ? { ...LIST, lengths_pending: r.pending > 1, tracks: [SONG, r.pending > 1 ? SONG_NULL : { ...SONG_NULL, duration_ms: 125000 }, SONG_ZERO] } : LIST); }
    // A search finds the phone's song (a library hit with its track id)
    if (v === '/search') return route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'library' },
      body: JSON.stringify({ source: 'library', status: 'ok', ms: 0, counts: [], hits: [{ kind: 'song', id: 'lib-1', title: 'Pocket Song', subtitle: 'Phone Band', track_id: 1, album: 'Phone Album', duration_ms: 61000 }] }) + '\n' });
    // Bookmarks by the song's canonical URL, as the phone keeps them
    if (v === '/favourites' && req.method() === 'GET') return json({ tracks: [], albums: [], artists: [], posts: [], other: [...r.favs], uris: [...r.favs] });
    if (v === '/favourites' && req.method() === 'PUT') { r.favs.add(SONG.canonical.url); return json({ uri: SONG.canonical.url, favourite: true, pending: true }); }
    if (v === '/favourites' && req.method() === 'DELETE') { r.favs.delete(SONG.canonical.url); return json({ uri: SONG.canonical.url, favourite: false, pending: true }); }
    if (v === '/phone/storage') {
      // (r.unreadable: what the phone copied can't be read there, so it isn't counted)
      if (r.unreadable) return json({ on: true, chosen: true, bundled: false, uploaded: null, cant: null, total: 1, unreadable: true });
      const on = req.method() === 'PUT' ? JSON.parse(req.postData() || '{}').on : false; return json({ on: !!on, chosen: req.method() === 'PUT' ? on : null, bundled: false, uploaded: 0, total: 1 });
    }
    if (v === '/library/uploads' && req.method() === 'POST') return json({ id: 'up1', offset: 0, chunk_size: 4194304, already: false });
    if (v === '/library/uploads/up1' && req.method() === 'PUT') {
      if (r.failUpload === 1) { r.failUpload = 2; return json({ error: 'Temporary failure' }, 500); }
      if (r.failUpload === 2) { r.failUpload = 0; await r.held; }
      return json({ offset: Number(req.headers()['content-length'] || 4), state: 'stored' });
    }
    if (/^\/library\/tracks\/\d+\/file/.test(v)) return route.fulfill({ status: 404, body: '' });
    return json({ error: 'Not available on this phone' }, 503);
  });
  await r.context.addInitScript(() => {
    window.__TAURI__ = { core: { invoke: () => new Promise(() => {}) } };
    window.__audioPlays = [];
    const play0 = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { window.__audioPlays.push(this.src); return play0.call(this).catch(() => {}); };
  });
  return r;
};
const shown = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return !!el && getComputedStyle(el).display !== 'none' && !el.closest('[hidden]'); }, sel);

(async () => {
  const browser = await chromium.launch();
  for (const w of [360, 1280]) {
    const at = `${w}px`;
    const r = await run(browser, w); const p = r.page;
    await fx.go(p, '/');
    await p.waitForFunction(() => document.body.classList.contains('phone'), null, { timeout: 5000 }).catch(() => {});
    await sleep(500);
    if (w < 600) {
      check(await shown(p, '[data-bnav="library"]'), `${at}: the Library tab is offered (the phone's songs)`);
      await p.click('[data-bnav="library"]');
    } else {
      check(await shown(p, '.nav-item.nav-offline'), `${at}: "My songs" is in the sidebar`);
      check((await p.locator('.nav-item.nav-offline').innerText()).trim() === 'My songs', `${at}: it is called My songs`);
      await p.click('.nav-item.nav-offline');
    }
    await p.waitForFunction(() => /Pocket Song/.test((document.querySelector('#main') || {}).innerText || ''), null, { timeout: 5000 }).catch(() => {});
    const main = await p.locator('#main').innerText();
    check(/My songs/.test(main) && /Pocket Song/.test(main), `${at}: My songs lists the phone's song`);
    check(!/Downloads|Offline:/.test(main), `${at}: nothing says Downloads or Offline`);
    const durs = await p.evaluate(() => [...document.querySelectorAll('#main .track')].map((r) => [r.dataset.tid, (r.querySelector('.dur') || {}).textContent.trim()]));
    check(durs.some(([id, d]) => id === '1' && d === '1:01'), `${at}: known length shows 1:01 (${JSON.stringify(durs)})`);
    check(durs.some(([id, d]) => id === '2' && d === '') && durs.some(([id, d]) => id === '3' && d === '') && !durs.some(([, d]) => d === '0:00'), `${at}: rows with no known length never show 0:00 (${JSON.stringify(durs)})`);
    check(await shown(p, '#phoneadd'), `${at}: "Add songs" is there`);
    await p.screenshot({ path: path.join(SHOTS, `my-songs-${w}.png`) });
    // Lengths worked out after an update come into their rows by themselves, the page not drawn again
    r.pending = 2;
    await fx.go(p, '/queue'); await fx.go(p, '/downloads');
    await p.waitForFunction(() => document.querySelector('#main .track[data-tid="2"]'), null, { timeout: 5000 }).catch(() => {});
    await p.evaluate(() => { document.querySelector('#main .track[data-tid="2"]').dataset.before = ''; });
    r.pending = 1;
    const came = await p.waitForFunction(() => document.querySelector('#main .track[data-tid="2"][data-before] .dur')?.textContent.trim() === '2:05', null, { timeout: 7000 }).then(() => true, () => false);
    check(came, `${at}: a length worked out meanwhile comes into its row`);
    const quiet = r.offline; await sleep(2600);
    check(r.offline === quiet, `${at}: and nothing asks again after the last one (${r.offline - quiet})`);
    r.pending = 0;
    // An album of the phone's songs: its way back says My songs too
    await p.click('[data-dlalbum="9"]').catch(() => {});
    await p.waitForSelector('[data-dlclose]', { timeout: 3000 }).catch(() => {});
    const back = (await p.locator('[data-dlclose]').innerText().catch(() => '')).trim();
    check(back === 'All my songs', `${at}: an open album's way back says All my songs (${back})`);
    await p.click('[data-dlclose]').catch(() => {});
    await p.waitForSelector('#phoneadd', { timeout: 3000 }).catch(() => {});
    // Picked in the system's picker: sent with the node's upload protocol, once
    const before = r.offline;
    await p.setInputFiles('#phoneaddin', { name: 'New Song.flac', mimeType: 'audio/flac', buffer: Buffer.from('fLaCdata') });
    await p.waitForFunction(() => /added/i.test(document.body.innerText), null, { timeout: 5000 }).catch(() => {});
    await sleep(500);
    const ups = r.reqs.filter((x) => x.includes('/library/uploads'));
    check(ups.filter((x) => x.startsWith('POST /library/uploads')).length === 1, `${at}: the picked file starts one upload (${ups.join(', ')})`);
    check(ups.some((x) => x.startsWith('PUT /library/uploads/up1?offset=0')), `${at}: and its bytes go up from the start`);
    check(r.offline > before, `${at}: the list is read again after`);
    // Held Enter on Retry failed moves focus to #phoneadd without opening the file chooser on repeats
    if (w < 600) {
      // (the page is drawn again after each upload: the one there now is marked)
      const mark = () => p.evaluate(() => { document.querySelector('#phoneadd').dataset.old = '1'; });
      const drawn = (q) => p.waitForFunction((q) => { const b = document.querySelector('#phoneadd'); return !!b && !b.dataset.old && !!document.querySelector(q); }, q, { timeout: 10000 }).then(() => true, () => false);
      let release; r.held = new Promise((ok) => { release = ok; });
      r.failUpload = 1; await mark();
      await p.setInputFiles('#phoneaddin', { name: 'Retry Song.flac', mimeType: 'audio/flac', buffer: Buffer.from('fLaCdata') });
      check(await drawn('#upretry'), `${at}: a failed upload offers Retry failed`);
      await p.evaluate(() => {
        window.__pickerClicks = 0;
        if (!window.__pickerHooked) {
          window.__pickerHooked = true;
          document.addEventListener('click', (e) => { if (e.target && e.target.id === 'phoneaddin') { window.__pickerClicks++; e.preventDefault(); } }, true);
        }
      });
      await p.focus('#upretry');
      await p.keyboard.down('Enter');
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        await sleep(50);
        await p.keyboard.down('Enter');
        if (await p.evaluate(() => document.activeElement && document.activeElement.id === 'phoneadd')) break;
      }
      for (let i = 0; i < 10; i++) { await sleep(50); await p.keyboard.down('Enter'); }
      await p.keyboard.up('Enter');
      const afterHold = await p.evaluate(() => ({ clicks: window.__pickerClicks, focused: document.activeElement && document.activeElement.id }));
      check(afterHold.focused === 'phoneadd' && afterHold.clicks === 0, `${at}: holding Enter on Retry failed lands on #phoneadd with 0 file-chooser clicks (${JSON.stringify(afterHold)})`);
      await mark(); release();
      check(await drawn('#upclear') && await p.evaluate(() => !document.querySelector('#upretry')), `${at}: and the file goes up at the second try`);
      await p.focus('#phoneadd');
      await p.keyboard.press('Enter');
      await sleep(100);
      const afterPress = await p.evaluate(() => window.__pickerClicks);
      check(afterPress === 1, `${at}: a fresh Enter on #phoneadd opens the file chooser (${afterPress})`);
    }
    // Shuffle plays the phone's own file
    await p.click('[data-dlplay="all"]').catch(() => {});
    await sleep(800);
    const plays = await p.evaluate(() => window.__audioPlays);
    check(plays.some((u) => /\/v1\/library\/tracks\/\d+\/file/.test(u)), `${at}: Shuffle plays the phone's file (${plays.join(', ')})`);
    // Its links stay on the phone: no artist page, no Match, the album opens the phone's album page
    const links = await p.evaluate(() => { const row = document.querySelector('#main .track'); return row ? { artist: !!row.querySelector('.by [data-artist-credit]'), match: !!row.querySelector('[data-act="identify"]'), by: (row.querySelector('.by') || {}).innerText || '' } : null; });
    check(links && !links.artist && !links.match && /Phone Band/.test(links.by), `${at}: a phone song names its artist without a link, and has no Match (${JSON.stringify(links)})`);
    // Its ⋯ menu: no artist page to go to on a phone, a search for the artist instead
    await p.click('#main .track [data-act="more"]').catch(() => {}); await sleep(400);
    const menu = await p.evaluate(() => [...document.querySelectorAll('[role="menu"] [role="menuitem"], .menu button, .sheet button')].map((b) => b.innerText.trim()).filter(Boolean));
    check(menu.length > 0 && !menu.some((t) => /^Go to artist/.test(t)) && menu.some((t) => /Search .Phone Band/.test(t)), `${at}: the ⋯ menu searches for the artist instead of an artist page (${menu.join(' | ')})`);
    await p.keyboard.press('Escape'); await sleep(300);
    // A song with two artists: one search per artist, as a song row's ⋯ elsewhere (before: the first one only)
    await p.locator('#main .track', { hasText: 'Zero Length Song' }).locator('[data-act="more"]').click({ timeout: 5000 }).catch(() => {});
    await p.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 }).catch(() => {});
    const duo = await p.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.innerText.trim()).filter((t) => /^Search “|^Go to (?!song page|album)/.test(t)));
    check(duo.join('|') === 'Search “Phone Band”|Search “Pocket Duo”', `${at}: two artists, the ⋯ searches each of them (${duo.join(' | ')})`);
    await p.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Search “Pocket Duo”' }).click({ timeout: 5000 }).catch(() => {});
    const searched = await p.waitForFunction(() => new URL(location.href).searchParams.get('q') === 'Pocket Duo', null, { timeout: 5000 }).then(() => true, () => false);
    check(searched, `${at}: Search “Pocket Duo” searches for the second artist (${p.url()})`);
    if (w < 600) await p.click('[data-bnav="library"]').catch(() => {}); else await p.click('.nav-item.nav-offline').catch(() => {});
    await p.waitForSelector('#main .track', { timeout: 5000 }).catch(() => {});
    // Found by a search: its artist is a search there, not an artist page the phone doesn't have
    await p.fill('#search', 'pocket'); await p.press('#search', 'Enter');
    await p.waitForSelector('#sresults [data-skind="song"] .srow', { timeout: 5000 }).catch(() => {});
    const credits = await p.evaluate(() => [...document.querySelectorAll('#sresults [data-artist-credit]')].map((a) => [a.dataset.artistCredit, a.dataset.creditId || '']));
    check(credits.length > 0 && credits.every(([, id]) => !id), `${at}: a search hit's artist link is a search (${JSON.stringify(credits)})`);
    if (w < 600) await p.click('[data-bnav="library"]').catch(() => {}); else await p.click('.nav-item.nav-offline').catch(() => {});
    await p.waitForSelector('#main .track', { timeout: 5000 }).catch(() => {});
    // The heart of a phone song (rows show it from tablet widths; phones use the ⋯ menu): on once
    // bookmarked, also after the list is drawn again, and off again
    const heart = '#main .track [data-act="fav"]';
    if (w >= 600) {
      await p.click(heart).catch(() => {}); await sleep(400);
      check(r.reqs.some((x) => x === 'PUT /favourites'), `${at}: the heart bookmarks the song`);
      await fx.go(p, '/queue'); await sleep(300);
      if (w < 600) await p.click('[data-bnav="library"]').catch(() => {}); else await p.click('.nav-item.nav-offline').catch(() => {});
      await p.waitForSelector(heart, { timeout: 5000 }).catch(() => {});
      check(await p.evaluate((s) => !!document.querySelector(s) && document.querySelector(s).classList.contains('on'), heart), `${at}: drawn again, the heart shows the Bookmark`);
      await p.click(heart).catch(() => {}); await sleep(400);
      check(r.reqs.some((x) => x.startsWith('DELETE /favourites')), `${at}: and pressing it again removes it (${r.reqs.filter((x) => /favourites/.test(x)).join(', ')})`);
    }
    // Settings: keep added songs on the homeserver, a switch that says what it does
    await fx.go(p, '/settings/accounts');
    await p.waitForSelector('#psfiles', { timeout: 5000 }).catch(() => {});
    check(!!(await p.$('#psfiles')), `${at}: Settings has "Keep added songs on my homeserver"`);
    check(!(await p.isChecked('#psfiles').catch(() => true)), `${at}: off by default where the homeserver isn't the node's own`);
    await p.click('#psfiles').catch(() => {}); await sleep(400);
    check(r.reqs.some((x) => x === 'PUT /phone/storage'), `${at}: turning it on tells the phone`);
    check(await p.isChecked('#psfiles').catch(() => false), `${at}: and it shows on`);
    // What the phone copied can't be read there: said, never counted as songs still to copy
    r.unreadable = true;
    await fx.go(p, '/queue'); await sleep(200); await fx.go(p, '/settings/accounts');
    await p.waitForSelector('#psfiles', { timeout: 5000 }).catch(() => {});
    const said = await p.$eval('#phonestore', (e) => e.textContent).catch(() => '');
    check(said.includes('can’t be read here') && !said.includes('still to copy'), `${at}: a record of copies that can't be read is said, not counted (${said})`);
    check(!r.state.errors.length, `${at}: no page errors (${r.state.errors.join(' | ')})`);
    await r.context.close();
  }
  await browser.close();
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('my songs on the phone: listed, added through the upload routes, played from the phone');
})();
