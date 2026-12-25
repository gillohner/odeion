// Confirm matches and the Identify card on the page's real assets, without a node: a loopback
// server serves crates/pm-web/static as the node does and answers /v1 itself (synthetic data,
// delays on demand). Checks, on a phone (390), a tablet (834) and a desktop (1440):
//   - a loading state at once, the first albums when they come (a slow answer);
//   - the owner's choices kept across "Show more albums", and the exact choices sent;
//   - confirm and "Not this" update the album where it is, with no new load of the page;
//   - answers that come after leaving the view (first page, more albums, a confirm), also after
//     leaving and coming back, draw nothing;
//   - what Confirm does to the files, as "Write IDs into my files" is set (on, off, unknown), and
//     files the IDs couldn't be written to are said;
//   - more than 500 chosen songs: the first 500 confirmed, the rest stay;
//   - "Not this" and "Which song is this?" send the song and recording they show;
//   - review is optional: the card's wording, Skip all unsure with Undo, Leave as is per album; the
//     focus goes to the Undo when the pressed button is gone; an answer after the page was left still
//     shows the toast and its Undo; one change at a time per album (the others wait); an Undo says
//     at once that it works and the review page gives the focus back; an album's Undo says it brings
//     back that album's skipped songs; "Bring back N skipped" asks a second press; no Skip all on the
//     card while a run goes;
//   - Node library's top line says the unsure songs with a Review button, on the first screen.
// Any request outside the loopback server fails the run.
//   node tools/ui-identify-fixture.js [static dir] [screenshot dir]
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const STATIC = process.argv[2] || path.join(__dirname, '..', 'crates', 'pm-web', 'static');
const ui = require('./ui-src'); // app.js is joined from its parts, as the node's build does
const SHOTS = process.argv[3] || '';
const problems = [];
let checks = 0;
const check = (ok, what) => { checks++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) problems.push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };

const REL = '1a5b6a49-4c4f-4d18-9e3d-1c4d1b0a7a3e';
const rec = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const track = (id, no, title, folder) => ({ id, title, artists: [{ name: 'Band' }], track_no: no, disc_no: null, duration_ms: (200 + no) * 1000, file: { path: `/music/${folder}/${String(no).padStart(2, '0')} ${title}.flac` } });
const opt = (id, trackId, recording, source, score, release, title) => ({ id, track_id: trackId, recording_mbid: recording, release_mbid: release, title, artist: 'Band', release_title: release ? 'Album' : null, score, source });
const albumA = () => ({
  key: '/music/Band/Album', album: 'Album', artist: 'Band', release: { mbid: REL, title: 'Album', songs: 3 }, ready: 2, conflicts: 1,
  songs: [
    { track: track(11, 1, 'Song 1', 'Band/Album'), options: [opt(101, 11, rec(1), 'album', 0.95, REL, 'Song 1')], status: 'single', pick: 101 },
    { track: track(12, 2, 'Song 2', 'Band/Album'), options: [opt(102, 12, rec(2), 'fingerprint', 0.93, REL, 'Song 2')], status: 'single', pick: 102 },
    { track: track(13, 3, 'Song 3', 'Band/Album'), options: [opt(104, 13, rec(9), 'fingerprint', 0.96, null, 'Song 3 (Live)'), opt(103, 13, rec(3), 'album', 0.95, REL, 'Song 3')], status: 'conflict', pick: null },
    { track: track(14, 4, 'Song 4', 'Band/Album'), options: [opt(105, 14, rec(4), 'search', 0.6, null, 'Song 4')], status: 'single', pick: null, hold: 'search' },
  ],
});
const albumB = () => ({ key: '/music/Other/Single', album: 'Single', artist: 'Other', release: null, ready: 1, conflicts: 0, songs: [{ track: track(21, 1, 'Lone', 'Other/Single'), options: [opt(201, 21, rec(21), 'fingerprint', 0.97, null, 'Lone')], status: 'single', pick: 201 }] });
const albumC = () => ({ key: '/music/Third/Later', album: 'Later', artist: 'Third', release: null, ready: 1, conflicts: 0, songs: [{ track: track(31, 1, 'After', 'Third/Later'), options: [opt(301, 31, rec(31), 'album', 0.9, null, 'After')], status: 'single', pick: 301 }] });
const big = () => ({ key: '/music/Box/Set', album: 'Box Set', artist: 'Band', release: null, ready: 520, conflicts: 0, songs: Array.from({ length: 520 }, (_, k) => ({ track: track(1000 + k, k + 1, `Part ${k + 1}`, 'Box/Set'), options: [opt(5000 + k, 1000 + k, rec(1000 + k), 'album', 0.95, null, `Part ${k + 1}`)], status: 'single', pick: 5000 + k })) });
const status = (o) => ({ phase: 'needs_review', progress: { running: false, total: 30, done: 30, identified: 20, suggested: 6, unknown: 4, errors: 0, finished_at: 1 }, counts: { total: 120, identified: 90, suggested: 6, unknown: 4, unchecked: 0, by: { tags: 10, album: 60, fingerprint: 8, you: 2, title_artist: 10 } }, acoustid: true, acoustid_own: true, acoustid_state: 'ok', write_ids: false, ...o });

// The server: the static assets as the node serves them, and /v1 from `fx` (per run)
let fx = null;
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/v1/')) {
    const p = u.pathname.slice(3);
    let body = '';
    for await (const c of req) body += c;
    const send = (st, json) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(json === undefined ? '' : JSON.stringify(json)); };
    fx.log.push({ method: req.method, path: p, query: u.search, body: body ? JSON.parse(body) : null, at: Date.now() });
    const h = fx.routes[`${req.method} ${p}`] || fx.routes[`${req.method} ${p.replace(/\/\d+(\/|$)/, '/:id$1')}`];
    if (h) { const [st, json, delay] = await h(u, body ? JSON.parse(body) : null); if (delay) await sleep(delay); return send(st, json); }
    const lists = { '/favourites': [], '/sources': [], '/zones': [], '/library/folders': [], '/library/webdav': [], '/library/hidden': [], '/presence': [] };
    if (p === '/info') return send(200, { id: 'n', name: 'Test node', version: '0', api: 'v1', library: { tracks: 120, albums: 10, artists: 3, files: 120, missing_files: 0, total_duration_ms: 1 }, zones: 0, outputs: 0, scanning: false });
    if (p === '/me') return send(200, { role: 'owner' });
    if (p === '/library/drives') return send(200, { roots: [], providers: [] });
    if (p in lists) return send(200, lists[p]);
    return send(200, {});
  }
  // A file of the static folder by its name (app.js, pwa.js, icons…), else the page itself
  const name = u.pathname.slice(1);
  const file = /^[\w.-]+$/.test(name) && name !== 'index.html' && ui.has(STATIC, name) ? name : 'index.html';
  const ext = path.extname(file);
  const type = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8' }[ext] || 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
  res.end(ui.read(STATIC, file));
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const BASE = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    for (const [name, w, h] of [['phone', 390, 844], ['tablet', 834, 1194], ['desktop', 1440, 900]]) {
      const W = `${name}:`;
      // No service worker: its cache would answer instead of this server
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, reducedMotion: 'reduce', hasTouch: name !== 'desktop', serviceWorkers: 'block' });
      await ctx.addInitScript(() => { localStorage.setItem('pm.token', 't'); localStorage.setItem('pm.zone', 'browser'); });
      const outside = [];
      await ctx.route((url) => url.origin !== BASE && !/^(data|blob):/.test(url.protocol), (r) => { outside.push(r.request().url()); return r.abort(); });
      // connectToServer first (as ui-unskip-limit.js): otherwise Playwright opens the routed socket
      // after this handler outside any await, and a reconnect landing while the context closes
      // rejects with a TargetClosedError nobody catches (exit 1 after every check passed)
      await ctx.routeWebSocket(/\/v1\/events/, (ws) => { ws.connectToServer(); return ws.close(); });
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(e.message));
      const shot = async (what) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${what}.png` }); };
      const nav = async (v) => page.evaluate((v) => { history.pushState({ v }, '', `/${v}`); window.dispatchEvent(new PopStateEvent('popstate', { state: { v } })); }, v);
      const main = page.locator('#main');
      const asked = (m, p) => fx.log.filter((x) => x.method === m && x.path === p);
      const base = (o = {}) => ({
        log: [],
        routes: {
          'GET /library/identify': async () => [200, status(o.status || {})],
          'GET /library/suggestions/albums': async (u) => { const off = Number(u.searchParams.get('offset') || 0); return off === 0 ? [200, { albums: [albumA(), albumB()], songs: 7, total_albums: 3, offset: 0, next: 2 }, o.firstDelay || 0] : [200, { albums: [albumC()], songs: 7, total_albums: 3, offset: 2, next: null }, o.moreDelay || 0]; },
          'POST /library/suggestions/confirm': async (_, b) => [200, o.confirm ? o.confirm(b) : { confirmed: b.choices.map((c) => c.track_id), count: b.choices.length }, o.confirmDelay || 0],
          'DELETE /library/suggestions/:id': async () => [204],
          ...(o.routes || {}),
        },
      });
      const open = async (o) => { fx = base(o); await page.goto(`${BASE}/identify`); };
      const section = (k) => page.locator('section.idalbum').nth(k);

      // 1. A loading state at once; the first albums when they come
      await open({ firstDelay: 1500 });
      const t0 = Date.now();
      check(await until(async () => (await page.locator('.idloading').count()) === 1, 3000), `${W} a loading state shows at once`);
      const shownAt = Date.now() - t0;
      check(shownAt < 1000, `${W} … within a second of opening (${shownAt} ms)`);
      await shot('loading');
      check(await until(async () => (await page.locator('section.idalbum').count()) === 2, 6000), `${W} the first albums show when they come`);
      check(await page.locator('.idloading').count() === 0, `${W} and the loading state is gone`);

      // 2. Choices kept across "Show more albums"; the exact choices sent; the album updated in place
      await open({ moreDelay: 600 });
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await section(0).locator('input[name="pick-11"][value=""]').check();
      await section(0).locator('input[name="pick-13"][value="103"]').check();
      await page.locator('#idmore').click();
      check(await until(async () => (await page.locator('section.idalbum').count()) === 3), `${W} more albums are added`);
      check(await section(0).locator('input[name="pick-11"][value=""]').isChecked(), `${W} "Leave for later" on a pre-ticked song is kept after Show more`);
      check(await section(0).locator('input[name="pick-13"][value="103"]').isChecked(), `${W} the conflict's choice is kept after Show more`);
      check(await section(0).locator('input[name="pick-12"][value="102"]').isChecked(), `${W} untouched songs keep what is offered`);
      const loadsBefore = asked('GET', '/library/suggestions/albums').length;
      await section(0).locator('[data-confirm]').click();
      check(await until(async () => asked('POST', '/library/suggestions/confirm').length === 1), `${W} confirm sent`);
      const sent = asked('POST', '/library/suggestions/confirm')[0].body;
      check(JSON.stringify(sent) === JSON.stringify({ choices: [{ track_id: 12, suggestion_id: 102, recording_mbid: rec(2) }, { track_id: 13, suggestion_id: 103, recording_mbid: rec(3) }] }), `${W} exactly the chosen songs, suggestions and recordings are sent: ${JSON.stringify(sent)}`);
      check(await until(async () => (await section(0).locator('.idrow').count()) === 2), `${W} the confirmed songs leave the album`);
      check(await section(0).locator('.idrow[data-track="11"]').count() === 1 && await section(0).locator('.idrow[data-track="14"]').count() === 1, `${W} the songs left for later stay`);
      check(await section(0).locator('input[name="pick-11"][value=""]').isChecked(), `${W} … with the owner's choice`);
      check(asked('GET', '/library/suggestions/albums').length === loadsBefore, `${W} the page isn't loaded again after a confirm`);
      check((await page.locator('.page-head .count').textContent()).trim() === '5', `${W} the head's count goes down by the songs confirmed`);
      check(await page.locator('section.idalbum').count() === 3, `${W} the other albums stay`);
      // "Not this": names the song and recording, removes that option where it is
      await section(0).locator('[data-reject="105"]').click();
      check(await until(async () => asked('DELETE', '/library/suggestions/105').length === 1), `${W} "Not this" sent`);
      check(asked('DELETE', '/library/suggestions/105')[0].query === `?track_id=14&recording_mbid=${encodeURIComponent(rec(4))}`, `${W} … with the song and recording it shows (${asked('DELETE', '/library/suggestions/105')[0].query})`);
      check(await until(async () => (await section(0).locator('.idrow[data-track="14"]').count()) === 0), `${W} a song with no option left leaves the album`);
      check(asked('GET', '/library/suggestions/albums').length === loadsBefore, `${W} the page isn't loaded again after "Not this"`);
      check(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 0, `${W} the review fits the width`);
      const box = await section(0).locator('[data-confirm]').boundingBox();
      check(box && box.height >= (name === 'desktop' ? 28 : 32), `${W} Confirm is big enough to tap (${box && Math.round(box.height)} px)`);
      await shot('after-confirm');

      // 3. Late answers after leaving the view draw nothing (first page; more; confirm), also
      // after leaving and coming back
      await open({ firstDelay: 1200 });
      await sleep(100);
      await nav('albums');
      await sleep(1600);
      check(await page.locator('section.idalbum').count() === 0 && await page.locator('.idloading').count() === 0, `${W} a first page that comes after leaving draws nothing`);
      await open({ moreDelay: 1200 });
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await page.locator('#idmore').click();
      await nav('albums');
      await sleep(1600);
      check(await page.locator('section.idalbum').count() === 0, `${W} more albums that come after leaving draw nothing`);
      await open({ moreDelay: 1200 });
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await page.locator('#idmore').click();
      await nav('albums');
      await nav('identify');
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await sleep(1600);
      check(await page.locator('section.idalbum').count() === 2, `${W} leaving and coming back: the old "Show more" answer adds nothing`);
      await open({ confirmDelay: 1200 });
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await section(0).locator('[data-confirm]').click();
      await nav('albums');
      await sleep(1600);
      check(await page.locator('section.idalbum').count() === 0, `${W} a confirm answer that comes after leaving draws nothing`);

      // 4. What Confirm does to the files, as the setting is
      const intro = async () => { await until(async () => (await page.locator('.idintro').count()) === 1); return (await page.locator('.idintro').textContent()) || ''; };
      await open({ status: { write_ids: false } });
      check(/your files stay as they are \("Write IDs into my files" is off\)/.test(await intro()), `${W} Write IDs off: files stay as they are`);
      await open({ status: { write_ids: true } });
      const on = await intro();
      check(/is on, so its MusicBrainz IDs are also written into the file/.test(on) && !/stay as they are/.test(on), `${W} Write IDs on: says the IDs are written into the file`);
      await shot('write-ids-on');
      await open({ routes: { 'GET /library/identify': async () => [500, { error: 'busy' }] } });
      const unknown = await intro();
      check(/With "Write IDs into my files" on/.test(unknown) && !/stay as they are/.test(unknown), `${W} setting unknown: no promise either way`);
      // Files the IDs couldn't be written to are said
      await open({ status: { write_ids: true }, confirm: (b) => ({ confirmed: b.choices.map((c) => c.track_id), count: b.choices.length, files: { written: 1, skipped: [{ track_id: 12, path: '/music/Band/Album/02 Song 2.flac', reason: 'read-only share' }] } }) });
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await section(0).locator('[data-confirm]').click();
      check(await until(async () => /IDs not written into 1 file \(read-only share\)/.test(await page.locator('#toast').textContent())), `${W} a file the IDs couldn't be written to is said`);

      // 5. More than 500 chosen: the first 500 confirmed, the rest stay
      fx = base({ routes: { 'GET /library/suggestions/albums': async () => [200, { albums: [big()], songs: 520, total_albums: 1, offset: 0, next: null }] } });
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 1, 8000);
      const bigBtn = page.locator('section.idalbum [data-confirm]');
      check((await bigBtn.textContent()).trim() === 'Confirm the first 500 of 520', `${W} over 500: says the first 500 go (${(await bigBtn.textContent()).trim()})`);
      await bigBtn.click();
      check(await until(async () => asked('POST', '/library/suggestions/confirm').length === 1), `${W} one batch sent`);
      check(asked('POST', '/library/suggestions/confirm')[0].body.choices.length === 500, `${W} … of 500 songs`);
      check(await until(async () => (await page.locator('section.idalbum .idrow').count()) === 20, 8000), `${W} the 20 others stay`);
      check((await bigBtn.textContent()).trim() === 'Confirm 20 songs', `${W} … and can be confirmed next`);

      // 6. "Which song is this?" sends the song and recording picked
      const loose = { id: 77, title: 'Loose Song', artists: [{ id: 1, name: 'Band' }], album: null, track_no: 1, disc_no: null, duration_ms: 200000, canonical: null, genres: [], file: { path: '/music/x/Loose Song.flac', container: 'flac', format: { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 }, duration_ms: 200000, size_bytes: 1, mtime_unix: 0 } };
      fx = base({ routes: {
        'GET /library/tracks': async () => [200, { tracks: [loose] }],
        'GET /library/stats': async () => [200, { tracks: 1, albums: 0, artists: 1, files: 1, missing_files: 0, total_duration_ms: 200000 }],
        'GET /library/tracks/:id/candidates': async () => [200, { track: loose, needs_contact: false, suggestions: [opt(901, 77, rec(77), 'search', 0.9, null, 'Loose Song'), opt(902, 77, rec(78), 'search', 0.8, null, 'Loose Song')] }],
        'POST /library/suggestions/:id/accept': async () => [200, { ...loose, canonical: [{ recording: { mbid: rec(78) } }, { source: 'confirmed_by_user' }] }],
      } });
      await page.goto(`${BASE}/tracks`);
      const match = page.locator('[data-act="identify"]').first();
      // The Match button shows where there is room for it (phones reach "Which song is this?"
      // through the song's menu instead: not driven here)
      // (with a mouse, Match shows and takes its room only with the row under the mouse, as a user finds
      // it, and a moment after the mouse arrives)
      if (await until(async () => (await match.count()) > 0, 8000)) { await page.locator('.track').first().hover(); await until(() => match.isVisible(), 1500); }
      // (only a phone hides it: a tablet or desktop whose Match never shows under the mouse fails here,
      // it doesn't skip "Which song is this?" quietly)
      if ((await match.count()) > 0 && !(await match.isVisible())) {
        if (name === 'phone') console.log(`note ${W} the Match button is hidden at this width by design; "Which song is this?" checked at the wider ones`);
        else check(false, `${W} Match shows with the row under the mouse (it stayed hidden)`);
      } else if (await match.count()) {
        await match.click();
        const second = page.locator('dialog [data-ci="1"]');
        await until(async () => (await second.count()) > 0);
        await second.click();
        check(await until(async () => asked('POST', '/library/suggestions/902/accept').length === 1), `${W} "Which song is this?" accepts the one picked`);
        const q = (asked('POST', '/library/suggestions/902/accept')[0] || {}).query;
        check(q === `?track_id=77&recording_mbid=${encodeURIComponent(rec(78))}`, `${W} … naming its song and recording (${q})`);
      } else {
        check(false, `${W} the tracks view shows a Match button for an unmatched song`);
      }

      // 7. PR #250 review: paging by folder, not by position. The node's list of albums shrinks as
      // songs are confirmed; "Show more" asks for the albums after the last one shown, so none is
      // skipped, and an album shown already isn't shown twice.
      const live = { albums: [albumA(), albumB(), albumC()] };
      const keyOf = (a) => a.key;
      const pageOf = (u) => {
        const now = live.albums.filter((a) => a.songs.length).sort((x, y) => (keyOf(x) < keyOf(y) ? -1 : 1));
        const after = u.searchParams.get('after'); const off = Number(u.searchParams.get('offset') || 0);
        const from = after != null ? now.filter((a) => keyOf(a) > after) : now.slice(off);
        const first = (after == null && off === 0) ? from.slice(0, 2) : from.slice(0, 2);
        const more = from.length > first.length;
        const songs = now.reduce((n, a) => n + a.songs.length, 0);
        return { albums: first, songs, total_albums: now.length, offset: off, next: more ? off + first.length : null, next_after: more ? keyOf(first[first.length - 1]) : null };
      };
      fx = base({ routes: {
        'GET /library/suggestions/albums': async (u) => [200, pageOf(u)],
        'POST /library/suggestions/confirm': async (_, b) => { const done = new Set(b.choices.map((c) => c.track_id)); live.albums.forEach((a) => { a.songs = a.songs.filter((g) => !done.has(g.track.id)); }); return [200, { confirmed: [...done], count: done.size }]; },
      } });
      // Keys sort: /music/Band/Album < /music/Other/Single < /music/Third/Later
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      // The whole second album is confirmed before more albums load
      await page.locator('section.idalbum').nth(1).locator('[data-confirm]').click();
      await until(async () => asked('POST', '/library/suggestions/confirm').length === 1);
      await until(async () => (await page.locator('section.idalbum').count()) === 1);
      await page.locator('#idmore').click();
      check(await until(async () => (await page.locator('section.idalbum').count()) === 2), `${W} after a whole album is confirmed, Show more still brings the next album`);
      const moreQ = asked('GET', '/library/suggestions/albums').slice(-1)[0].query;
      check(/after=%2Fmusic%2FOther%2FSingle/.test(moreQ), `${W} Show more asks for the albums after the last one shown (${moreQ})`);
      check(await page.locator('section.idalbum h3', { hasText: 'Later' }).count() === 1, `${W} … the third album`);
      // An album the next page repeats (a run added to it meanwhile) is shown once
      fx.routes['GET /library/suggestions/albums'] = async (u) => (u.searchParams.get('after') ? [200, { albums: [albumA(), albumC()], songs: 6, total_albums: 3, offset: 2, next: null, next_after: null }] : [200, { albums: [albumA(), albumB()], songs: 6, total_albums: 3, offset: 0, next: 2, next_after: '/music/Other/Single' }]);
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await page.locator('#idmore').click();
      await until(async () => (await page.locator('section.idalbum h3', { hasText: 'Later' }).count()) === 1);
      check(await page.locator('input[name="pick-11"]').count() === 2, `${W} a repeated album is shown once (one set of radios per song)`);
      // Counts follow "Not this": song 3's conflict ends when one of its two options goes
      fx = base();
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      const headA = page.locator('section.idalbum').first().locator('.section-head');
      check(/1 needs your pick/.test(await headA.textContent()), `${W} the album says a song needs your pick`);
      await page.locator('[data-reject="104"]').click();
      await until(async () => asked('DELETE', '/library/suggestions/104').length === 1);
      check(await until(async () => !/needs your pick/.test(await page.locator('section.idalbum').first().locator('.section-head').textContent())), `${W} … and stops saying so once its options agree`);
      // The radios' names are the options, not the buttons and links next to them
      check(await page.locator('.idopt label a, .idopt label button').count() === 0, `${W} no link or button inside an option's label`);
      const named = await page.locator('input[name="pick-12"]').first().evaluate((el) => [...el.labels].map((l) => l.textContent).join(' ') || (el.getAttribute('aria-labelledby') || '').split(' ').map((id) => (document.getElementById(id) || {}).textContent || '').join(' '));
      check(/Song 2/.test(named) && !/Not this|MusicBrainz/.test(named), `${W} an option's radio is named by the option only ("${named.trim().slice(0, 60)}")`);
      // The last song confirmed: "Nothing to confirm"
      fx = base({ routes: { 'GET /library/suggestions/albums': async () => [200, { albums: [albumB()], songs: 1, total_albums: 1, offset: 0, next: null, next_after: null }] } });
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 1);
      await page.locator('section.idalbum [data-confirm]').click();
      check(await until(async () => /Nothing to confirm/.test(await page.locator('#main').textContent())), `${W} after the last song is confirmed the page says there is nothing to confirm`);

      // 8. Review is optional (TASK-identify-less-review-1106): the card says Finished with the unsure
      // songs as a secondary line, Identify stays the main button; "Skip all unsure" marks them
      // reviewed without an identity (undoable); on the review page "Leave as is" does it per album
      const skipRoutes = () => ({
        // (the count answered is the album's only when its key was sent: the toast then proves the key)
        // (counts.skipped is the node's total after the skip: the page knows of 3 skipped before, two more
        // were left as they are elsewhere since, so 11 after all 6: the label must come from this count)
        'POST /library/suggestions/skip': async (_, b) => [200, { skipped: b.all ? 6 : (b.albums || []).includes('/music/Band/Album') ? 4 : 0, counts: { skipped: b.all ? 11 : 7 } }],
        'POST /library/suggestions/unskip': async (_, b) => [200, { restored: b.all ? 11 : (b.albums || []).includes('/music/Band/Album') ? 4 : 0, counts: { skipped: 0 } }],
      });
      fx = base({ status: { counts: { total: 120, identified: 90, suggested: 6, skipped: 3, outdated: 2, unknown: 4, unchecked: 0, by: { tags: 10, album: 70, fingerprint: 8, you: 2 } } }, routes: skipRoutes() });
      await page.goto(`${BASE}/library/node`);
      check(await until(async () => (await page.locator('#idbox .idbar').count()) === 1), `${W} the Identify card draws`);
      const card = await page.evaluate(() => { const q = (s) => document.querySelector(s); const legend = q('#idbox .idlegend') ? q('#idbox .idlegend').textContent.replace(/\s+/g, ' ') : ''; return { phase: q('#idphase') && q('#idphase').textContent.trim(), warn: !!(q('#idphase') && q('#idphase').classList.contains('warn-text')), unsure: q('#idunsure') && q('#idunsure').textContent.trim(), review: (() => { const b = q('#idbox .actions [data-view="identify"]'); return b ? { text: b.textContent.trim(), primary: b.classList.contains('primary') } : null; })(), runPrimary: !!(q('#idrun') && q('#idrun').classList.contains('primary')), legend, skipAll: !!q('#idskipall'), unskip: q('#idunskip') && q('#idunskip').textContent.trim() }; });
      check(card.phase === 'Finished' && !card.warn, `${W} the card says "Finished" with no warning tone (${card.phase})`);
      check(/^6 songs unsure \(optional\): songs play and show as usual, identified or not\./.test(card.unsure || ''), `${W} the unsure songs are a secondary line: "${card.unsure}"`);
      check(card.review && /^Review 6 unsure$/.test(card.review.text) && !card.review.primary && card.runPrimary, `${W} Identify stays the main button; "${card.review && card.review.text}" is a plain one`);
      check(/6 unsure \(2 to re-check\)/.test(card.legend) && /3 left as they are/.test(card.legend) && !/^.*\b2 to re-check\b(?!\))/.test(card.legend.replace(/\(2 to re-check\)/, '')), `${W} the legend counts unsure (with those to re-check among them, not again) and left as they are (${card.legend.slice(0, 120)})`);
      check(card.skipAll && card.unskip === 'Bring back 3 skipped', `${W} "Skip all unsure" and "Bring back 3 skipped" are offered`);
      // The legend's "6 unsure" opens the review: a button keys and screen readers reach (before, an
      // <a> with no href), named for what it does; on a phone a 44 px tap that moves nothing
      const key = await page.evaluate((phone) => {
        const b = document.querySelector('#idbox .idlegend [data-view="identify"]'); if (!b) return null;
        b.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = b.getBoundingClientRect(); const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
        const hit = (y) => { const e = document.elementFromPoint(cx, y); return !!e && (e === b || b.contains(e)); };
        return { tag: b.tagName, type: b.type, label: b.getAttribute('aria-label'), text: b.textContent.trim(), h: Math.round(r.height), underline: getComputedStyle(b).textDecorationLine, tap: phone ? hit(cy - 20) && hit(cy + 20) : null, at: phone ? [cy - 20, cy + 20].map((y) => { const e = document.elementFromPoint(cx, y); return e ? e.tagName + (e.id ? '#' + e.id : '') + '.' + e.className : null; }) : null, pos: getComputedStyle(b).position, shell: document.documentElement.dataset.shell };
      }, name === 'phone');
      check(!!key && key.tag === 'BUTTON' && key.type === 'button' && key.text === '6 unsure (2 to re-check)' && key.label === 'Review 6 unsure (2 to re-check)' && /underline/.test(key.underline), `${W} the legend's unsure count is a button named "Review …" that reads as a link (${JSON.stringify(key)})`);
      if (name === 'phone') check(!!key && key.shell === 'phone' && key.tap === true, `${W} …a 44 px tap on a phone: 20 px above and below its middle still press it (${key && key.h} px line)`);
      // "Bring back 3 skipped" undoes every Leave as is: a second press to confirm
      await page.locator('#idunskip').dblclick(); await sleep(300);
      check(asked('POST', '/library/suggestions/unskip').length === 0 && /Press again/.test(await page.locator('#idunskip').textContent()), `${W} "Bring back" asks a second press first, a double-click being one (${await page.locator('#idunskip').textContent()})`);
      check(/Press again to bring back all 3/.test(await page.locator('#toast').textContent()), `${W} …and says so where a screen reader hears it (the toast)`);
      await sleep(300); // (a press a moment later, not part of the double-click)
      await page.locator('#idunskip').click();
      check(await until(async () => asked('POST', '/library/suggestions/unskip').length === 1), `${W} …and the second press brings them back`);
      check(await until(async () => page.evaluate(() => !!document.activeElement && document.activeElement.matches('.set-block .set-name') && !!document.activeElement.closest('.set-block').querySelector('#idcard'))), `${W} …then the focus is on the card's title, which a held Enter can't press (${await page.evaluate(() => (document.activeElement && (document.activeElement.className || document.activeElement.tagName)) || '')})`);
      fx = base({ status: { counts: { total: 120, identified: 90, suggested: 6, skipped: 3, outdated: 2, unknown: 4, unchecked: 0, by: { tags: 10, album: 70, fingerprint: 8, you: 2 } } }, routes: skipRoutes() });
      fx.log.length = 0;
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idbox .idbar').count()) === 1);
      await page.locator('#idskipall').click();
      check(await until(async () => asked('POST', '/library/suggestions/skip').length === 1), `${W} Skip all unsure asks the node to skip all`);
      const skipBody = asked('POST', '/library/suggestions/skip')[0].body;
      check(skipBody && skipBody.all === true && Object.keys(skipBody).length === 1, `${W} …with exactly {all: true} (${JSON.stringify(skipBody)})`);
      check(await until(async () => /6 songs left as they are/.test(await page.locator('#toast').textContent()) && (await page.locator('#toast .toast-act').count()) === 1), `${W} a toast says 6 songs were left as they are, with Undo`);
      check(await until(async () => await page.evaluate(() => !!document.activeElement && document.activeElement.matches('#toast .toast-act'))), `${W} …and the focus is on its Undo (the pressed button is gone: not on the page, out of a keyboard's reach)`);
      check(/^Undo \(brings back all 11 skipped\)$/.test((await page.locator('#toast .toast-act').textContent()).trim()), `${W} …and the Undo says it brings back the earlier skips too, from the node's count (11, not the page's 3 + 6)`);
      // (the toast waits while its Undo has the focus: past its 8 s, the Undo and the focus are still there)
      await sleep(9000);
      check(await page.evaluate(() => document.querySelector('#toast').classList.contains('show') && !!document.activeElement && document.activeElement.matches('#toast .toast-act')), `${W} …and the toast waits while its Undo has the focus (still there after 9 s)`);
      if ((await page.locator('#toast .toast-act').count()) === 1) await page.locator('#toast .toast-act').click();
      check(await until(async () => asked('POST', '/library/suggestions/unskip').length === 1 && asked('POST', '/library/suggestions/unskip')[0].body.all === true), `${W} Undo asks the node to bring them all back`);
      check(await until(async () => /11 songs back for review/.test(await page.locator('#toast').textContent())), `${W} …and the toast says how many came back`);
      check(await until(async () => await page.evaluate(() => !!document.activeElement && document.activeElement.matches('.set-block .set-name') && !!document.activeElement.closest('.set-block').querySelector('#idcard'))), `${W} the focus is back on the card after Undo, on its title (a held Enter can't press it)`);
      // The card's Undo with a slow unskip: a focus the user moves meanwhile stays where they put it
      { const slow = skipRoutes(); const un0 = slow['POST /library/suggestions/unskip'];
        slow['POST /library/suggestions/unskip'] = async (u, b) => [...(await un0(u, b)).slice(0, 2), 700];
        fx = base({ status: { counts: { total: 120, identified: 90, suggested: 6, skipped: 3, outdated: 2, unknown: 4, unchecked: 0, by: { tags: 10, album: 70, fingerprint: 8, you: 2 } } }, routes: slow }); }
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idskipall').count()) === 1);
      await page.locator('#idskipall').click();
      await until(async () => (await page.locator('#toast .toast-act').count()) === 1);
      await page.locator('#toast .toast-act').click();
      const movedTo = await page.evaluate(() => { const b = [...document.querySelectorAll('.nav-item, .bnav')].find((x) => x.getClientRects().length); if (!b) return ''; b.focus(); return b.dataset.view || b.dataset.bnav || ''; });
      check(await until(async () => /back for review/.test(await page.locator('#toast').textContent()), 4000), `${W} …the card's slow Undo is answered`); await sleep(400);
      check(await page.evaluate((v) => !!document.activeElement && (document.activeElement.dataset.view === v || document.activeElement.dataset.bnav === v), movedTo), `${W} the card's Undo leaves a focus moved meanwhile where it was put (${movedTo}; now ${await page.evaluate(() => (document.activeElement && (document.activeElement.dataset.view || document.activeElement.dataset.bnav || document.activeElement.id || document.activeElement.tagName)) || '')})`);
      // A node without the route (405: the path is another method's route there) says to update it
      fx = base({ status: { counts: { total: 120, identified: 90, suggested: 6, skipped: 0, outdated: 0, unknown: 4, unchecked: 0, by: { tags: 10, album: 70, fingerprint: 8, you: 2 } } }, routes: { 'POST /library/suggestions/skip': async () => [405, {}] } });
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idskipall').count()) === 1);
      await page.locator('#idskipall').click();
      check(await until(async () => /doesn’t offer that yet: update it first/.test(await page.locator('#toast').textContent())), `${W} on an older node Skip all says to update it (405)`);
      check((await page.locator('#toast .toast-act').count()) === 0, `${W} …with no Undo`);
      // While a run goes the card is drawn again every 1.5 s: no Skip all there (a press would be taken
      // twice, its Undo replaced)
      fx = base({ status: { phase: 'running', progress: { running: true, total: 30, done: 10, identified: 5, suggested: 6, unknown: 0, errors: 0 }, counts: { total: 120, identified: 90, suggested: 6, skipped: 0, outdated: 0, unknown: 4, unchecked: 20, by: { tags: 10, album: 70, fingerprint: 8, you: 2 } } }, routes: skipRoutes() });
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idbox .idbar').count()) === 1);
      check((await page.locator('#idskipall').count()) === 0 && (await page.locator('#idbox [data-view="identify"]').count()) > 0, `${W} while a run goes the card offers the review but no Skip all`);
      // The review page: Skip all unsure, then Leave as is on one album (the unskip answers slowly, so
      // the Undo's word at once is surely before its answer)
      const slowUnskip = skipRoutes(); const unskip0 = slowUnskip['POST /library/suggestions/unskip'];
      slowUnskip['POST /library/suggestions/unskip'] = async (u, b) => [...(await unskip0(u, b)).slice(0, 2), 700];
      fx = base({ routes: slowUnskip });
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await page.locator('#idskipall').click();
      check(await until(async () => /6 songs left as they are/.test(await page.locator('#toast').textContent()) && /^Undo \(brings back all 11 skipped\)$/.test((await page.locator('#toast .toast-act').textContent()).trim())), `${W} on the review page Skip all says what its Undo brings back (from the node's count)`);
      check(await until(async () => /Nothing to confirm/.test(await page.locator('#main').textContent())), `${W} …and the page empties`);
      check(await until(async () => await page.evaluate(() => !!document.activeElement && document.activeElement.matches('#toast .toast-act'))), `${W} …and the focus is on its Undo (the pressed button is gone: not on the page, out of a keyboard's reach)`);
      await page.locator('#toast .toast-act').click();
      check(await until(async () => /Bringing the songs back/.test(await page.locator('#toast').textContent()), 600), `${W} …the Undo says at once that it is bringing the songs back`);
      // (a focus the user moves while the songs come back stays where they put it)
      const moved = await page.evaluate(() => { const b = [...document.querySelectorAll('.nav-item, .bnav')].find((x) => x.getClientRects().length); if (!b) return ''; b.focus(); return b.dataset.view || b.dataset.bnav || ''; });
      check(await until(async () => asked('POST', '/library/suggestions/unskip').length === 1 && (await page.locator('section.idalbum').count()) === 2), `${W} Undo brings the albums back on the page`);
      await sleep(400);
      check(await page.evaluate((v) => !!document.activeElement && (document.activeElement.dataset.view === v || document.activeElement.dataset.bnav === v), moved), `${W} …a focus moved meanwhile stays where it was put (${moved}; now ${await page.evaluate(() => (document.activeElement && (document.activeElement.dataset.view || document.activeElement.dataset.bnav || document.activeElement.id || document.activeElement.tagName)) || '')})`);
      // (left on the page, it goes to the heading after the next Undo)
      await page.locator('#idskipall').click();
      await until(async () => (await page.locator('#toast .toast-act').count()) === 1);
      await page.locator('#toast .toast-act').click();
      check(await until(async () => page.evaluate(() => !!document.activeElement && document.activeElement.matches('#main .page-head h2'))), `${W} …and left on the page, the focus is on the page's heading again, not its body (${await page.evaluate(() => (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || '')})`);
      fx = base({ routes: skipRoutes() });
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      const loads0 = asked('GET', '/library/suggestions/albums').length;
      check((await page.locator('#idskipall').count()) === 1, `${W} the review page offers Skip all unsure`);
      await section(0).locator('[data-skip]').click();
      check(await until(async () => asked('POST', '/library/suggestions/skip').length === 1), `${W} Leave as is asks the node to skip the album`);
      const leave = asked('POST', '/library/suggestions/skip')[0].body;
      check(leave && Array.isArray(leave.albums) && leave.albums.length === 1 && leave.albums[0] === '/music/Band/Album', `${W} …by its key (${JSON.stringify(leave)})`);
      check(await until(async () => (await page.locator('section.idalbum').count()) === 1), `${W} the album leaves the page`);
      check(asked('GET', '/library/suggestions/albums').length === loads0, `${W} the page isn't loaded again after Leave as is`);
      check(await until(async () => /4 songs left as they are/.test(await page.locator('#toast').textContent())), `${W} the toast says 4 songs were left as they are`);
      check(/this album/.test(await page.locator('#toast .toast-act').textContent()), `${W} …and its Undo says it brings back this album's skipped songs (${await page.locator('#toast .toast-act').textContent()})`);
      check(await until(async () => await page.evaluate(() => !!document.activeElement && document.activeElement.matches('#toast .toast-act'))), `${W} …and the focus is on its Undo (the pressed button is gone: not on the page, out of a keyboard's reach)`);
      await page.locator('#toast .toast-act').click();
      check(await until(async () => asked('POST', '/library/suggestions/unskip').length === 1 && JSON.stringify(asked('POST', '/library/suggestions/unskip')[0].body) === JSON.stringify({ albums: ['/music/Band/Album'] })), `${W} Undo asks the node to bring that album back`);
      check(await until(async () => asked('GET', '/library/suggestions/albums').length > loads0 && (await page.locator('section.idalbum').count()) === 2), `${W} …and the page is loaded again with it`);
      // A skip answered after the page was left (Back, from the card) still says so with its Undo: the
      // songs are skipped all the same. It doesn't take the focus on the other page
      for (const which of ['Leave as is', 'Skip all unsure']) {
        const late = skipRoutes(); const skip = late['POST /library/suggestions/skip'];
        late['POST /library/suggestions/skip'] = async (u, b) => [...(await skip(u, b)).slice(0, 2), 1500];
        fx = base({ routes: late });
        await page.goto(`${BASE}/library/node`);
        await until(async () => (await page.locator('#idbox [data-view="identify"]').count()) > 0);
        await page.locator('#idbox [data-view="identify"]').first().click();
        await until(async () => (await page.locator('section.idalbum').count()) === 2);
        await (which === 'Skip all unsure' ? page.locator('#idskipall') : section(0).locator('[data-skip]')).click();
        await until(async () => asked('POST', '/library/suggestions/skip').length === 1);
        await page.evaluate(() => history.back());
        check(await until(async () => (await page.locator('#idbox').count()) === 1 && (await page.locator('section.idalbum').count()) === 0) && !/left as they are/.test(await page.locator('#toast').textContent()), `${W} ${which}: the page is left before the node answers`);
        check(await until(async () => /left as they are/.test(await page.locator('#toast').textContent()) && (await page.locator('#toast .toast-act').count()) === 1), `${W} …the answer still shows its toast, with Undo`);
        check(await page.evaluate(() => !document.activeElement || !document.activeElement.matches('#toast .toast-act')), `${W} …without taking the focus`);
        if ((await page.locator('#toast .toast-act').count()) === 1) await page.locator('#toast .toast-act').click();
        check(await until(async () => asked('POST', '/library/suggestions/unskip').length === 1), `${W} …and its Undo brings the songs back`);
      }
      // A toast whose Undo had the focus goes 4 s after the focus left (not at its 8 s)
      fx = base({ routes: skipRoutes() });
      await page.goto(`${BASE}/identify`);
      await until(async () => (await page.locator('section.idalbum').count()) === 2);
      await page.locator('#idskipall').click();
      await until(async () => await page.evaluate(() => !!document.activeElement && document.activeElement.matches('#toast .toast-act')));
      await page.evaluate(() => document.activeElement.blur());
      const left = Date.now();
      check(await until(async () => !(await page.evaluate(() => document.querySelector('#toast').classList.contains('show'))), 7000) && Date.now() - left > 3500 && Date.now() - left < 6000, `${W} …it goes about 4 s after the focus left its Undo (${Date.now() - left} ms)`);
      // One change at a time per album: while Leave as is (or Confirm) is on its way, the album's other
      // changes and Skip all wait, so the songs come off the count once and a later toast can't replace
      // the Undo. (The presses are a script's clicks: a disabled button takes none.)
      for (const first of ['Leave as is', 'Confirm']) {
        const slow = skipRoutes(); const skip = slow['POST /library/suggestions/skip'];
        if (first === 'Leave as is') slow['POST /library/suggestions/skip'] = async (u, b) => [...(await skip(u, b)).slice(0, 2), 1200];
        fx = base({ routes: slow, confirmDelay: first === 'Confirm' ? 1200 : 0 });
        await page.goto(`${BASE}/identify`);
        await until(async () => (await page.locator('section.idalbum').count()) === 2);
        const before = await page.evaluate(() => ({ count: Number(document.querySelector('.page-head .count').textContent), rows: document.querySelectorAll('[data-album="0"] .idrow').length }));
        await section(0).locator(first === 'Leave as is' ? '[data-skip]' : '[data-confirm]').click();
        await until(async () => asked('POST', first === 'Leave as is' ? '/library/suggestions/skip' : '/library/suggestions/confirm').length === 1);
        const waiting = await page.evaluate(() => { const q = (s) => document.querySelector(s); const others = ['[data-album="0"] [data-confirm]', '[data-album="0"] [data-skip]', '[data-album="0"] [data-reject]', '#idskipall'].map(q).filter(Boolean); others.forEach((b) => b.click()); return others.filter((b) => b.disabled).length; });
        await sleep(1600);
        const sent = { skip: asked('POST', '/library/suggestions/skip').length, confirm: asked('POST', '/library/suggestions/confirm').length, reject: fx.log.filter((x) => x.method === 'DELETE').length };
        check(sent.skip === (first === 'Leave as is' ? 1 : 0) && sent.confirm === (first === 'Confirm' ? 1 : 0) && sent.reject === 0, `${W} ${first} on its way: the album's other changes and Skip all wait (${JSON.stringify(sent)}; ${waiting} buttons disabled)`);
        const confirmed = first === 'Confirm' ? asked('POST', '/library/suggestions/confirm')[0].body.choices.length : before.rows;
        check(await until(async () => Number(await page.locator('.page-head .count').textContent()) === before.count - confirmed), `${W} …the songs come off the count once (${before.count} - ${confirmed})`);
        if (first === 'Leave as is') check(/left as they are/.test(await page.locator('#toast').textContent()) && (await page.locator('#toast .toast-act').count()) === 1, `${W} …and the toast keeps its Undo`);
        check(await until(async () => await page.evaluate(() => [...document.querySelectorAll('[data-album] [data-skip], [data-album] [data-reject], #idskipall')].every((b) => !b.disabled))), `${W} …and the buttons take presses again after the answer`);
      }

      // Node library's top line says the unsure songs too, with the review one press away and no
      // scroll (the card is pages down on a phone); nothing there when none wait or while a run goes,
      // and a redraw of the card keeps the same button and its focus
      const topLine = () => page.evaluate(() => { const b = document.querySelector('#libreview'); const r = b && b.getBoundingClientRect(); return { text: b ? b.textContent : null, inStatus: !!(b && b.closest('.libstatus')), visible: !!r && r.width > 0 && r.top >= 0 && r.bottom <= innerHeight, scrolled: document.querySelector('#main').scrollTop, line: (document.querySelector('.libstatus') || {}).textContent || '' }; });
      // (the identify answer comes late: the line is drawn with it, not grown after it showed)
      fx = base({ routes: { 'PUT /library/identify/settings': async () => [200, {}], 'GET /library/identify': async () => [200, status({}), 600] } });
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('.libstatus').count()) === 1);
      const drawnWith = (await page.locator('.libstatus #libreview').count()) === 1;
      check(await until(async () => (await page.locator('#libreview').count()) === 1), `${W} Node library's top line offers the review`);
      check(drawnWith, `${W} …drawn with the line, not added after it showed`);
      let tl = await topLine(); await shot('top-line-unsure');
      check(tl.text === 'Review 6 unsure' && tl.inStatus && /120 songs in the library\s*· Review 6 unsure/.test(tl.line), `${W} …"${tl.line}"`);
      check(tl.visible && tl.scrolled === 0, `${W} …on the first screen, no scroll (scrollTop ${tl.scrolled})`);
      // The card drawn again (a setting changed) with the same count, then with 5 and with none: the
      // same button keeps the focus while there are unsure songs (waits for the card's own redraw: the
      // old card's mark gone), and the line drops the review at 0
      const redraw = async (suggested) => {
        fx.routes['GET /library/identify'] = async () => [200, status({ counts: { total: 120, identified: 90, suggested, unknown: 4, unchecked: 0, by: { tags: 10, album: 80 } } })];
        await page.evaluate(() => { document.querySelector('#idphase').dataset.old = '1'; const a = document.querySelector('#idauto'); a.checked = !a.checked; a.dispatchEvent(new Event('change')); });
        return until(async () => page.evaluate(() => !!document.querySelector('#idphase') && !document.querySelector('#idphase').dataset.old));
      };
      await page.locator('#libreview').focus();
      await page.evaluate(() => { document.querySelector('#libreview').dataset.mark = 'first'; });
      const same = () => page.evaluate(() => { const b = document.activeElement; return { focused: !!b && b.id === 'libreview' && b.dataset.mark === 'first', text: b && b.textContent }; });
      check(await redraw(6) && (await same()).focused, `${W} …a redraw of the card with the same count keeps the button and its focus`);
      const five = (await redraw(5)) && await same();
      check(five && five.focused && five.text === 'Review 5 unsure', `${W} …a new count goes into the same button, focus kept ("${five && five.text}")`);
      check(await redraw(0) && (await page.locator('#libreview').count()) === 0 && !/unsure/.test(await page.locator('.libstatus').textContent()), `${W} …and with none left the line drops the review`);
      check(await page.evaluate(() => !!document.activeElement && document.activeElement.matches('.set-block .set-name') && !!document.activeElement.closest('.set-block').querySelector('#idcard')), `${W} …its focus going to the Identify card's title`);
      fx = base({});
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#libreview').count()) === 1);
      await page.locator('#libreview').focus();
      await page.keyboard.press('Enter');
      check(await until(async () => page.evaluate(() => location.pathname === '/identify')), `${W} …Enter on it opens the review (${await page.evaluate(() => location.pathname)})`);
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#libreview').count()) === 1);
      await page.locator('#libreview').click();
      check(await until(async () => page.evaluate(() => location.pathname === '/identify')), `${W} …and a click opens it`);
      fx = base({ status: { phase: 'ready', counts: { total: 120, identified: 116, suggested: 0, unknown: 4, unchecked: 0, by: { tags: 10, album: 106 } } } });
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idbox .idbar').count()) === 1);
      tl = await topLine();
      check(tl.text === null && !/unsure/.test(tl.line), `${W} with nothing unsure the top line says no review ("${tl.line}")`);
      fx = base({ status: { phase: 'running', progress: { running: true, total: 30, done: 10, identified: 5, suggested: 6, unknown: 0, errors: 0 }, counts: { total: 120, identified: 90, suggested: 6, unknown: 4, unchecked: 20, by: { tags: 10, album: 70 } } } });
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idbox .idbar').count()) === 1);
      check((await page.locator('#libreview').count()) === 0, `${W} while a run goes the top line offers no review (the card does)`);
      // The identify answer failing: asked once (the card uses the page's answer), the card says so
      fx = base({ routes: { 'GET /library/identify': async () => [500, { error: 'identify broke' }] } });
      await page.goto(`${BASE}/library/node`);
      check(await until(async () => /identify broke/.test(await page.locator('#idbox').textContent())) && (await sleep(500), asked('GET', '/library/identify').length === 1) && (await page.locator('#libreview').count()) === 0, `${W} a failed identify answer is asked once and the card says it (${asked('GET', '/library/identify').length} asks)`);

      // Keys: the legend's unsure count takes the focus (in the Tab order) and Enter opens the review
      fx = base({ status: { counts: { total: 120, identified: 90, suggested: 6, unknown: 4, unchecked: 0, by: { tags: 10, album: 70, fingerprint: 8, you: 2 } } }, routes: skipRoutes() });
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idbox .idlegend [data-view="identify"]').count()) === 1);
      const reachable = await page.evaluate(() => { const b = document.querySelector('#idbox .idlegend [data-view="identify"]'); b.focus(); return document.activeElement === b && b.tabIndex >= 0; });
      await page.evaluate(() => document.querySelector('#idbox .idlegend').scrollIntoView({ block: 'center', behavior: 'instant' })); await shot('legend-focused');
      await page.keyboard.press('Enter');
      check(reachable && await until(async () => page.evaluate(() => location.pathname === '/identify')), `${W} the legend's unsure count takes the focus and Enter opens the review (${await page.evaluate(() => location.pathname)})`);
      // Write now (#idwritenow): stays focusable via aria-busy/aria-disabled (not disabled) while writing,
      // including across 1.5 s Identify-run card redraws
      let relWrite; const writeGate = new Promise((res) => { relWrite = res; });
      fx = base({ status: { write_ids: true, phase: 'running', progress: { running: true, total: 30, done: 10, identified: 5, suggested: 0, unknown: 0, errors: 0 }, counts: { total: 120, identified: 90, suggested: 0, unknown: 4, unchecked: 26, by: { tags: 10, album: 80 } } }, routes: { 'POST /library/identify/write': async () => { await writeGate; return [200, { written: 4, skipped: [] }]; } } });
      await page.goto(`${BASE}/library/node`);
      await until(async () => (await page.locator('#idwritenow').count()) === 1);
      await page.evaluate(() => { window.__wn0 = document.querySelector('#idwritenow'); });
      await page.locator('#idwritenow').focus();
      await page.keyboard.press('Enter');
      check(await until(async () => asked('POST', '/library/identify/write').length === 1), `${W} Write now asks the node to write IDs`);
      const midWrite = await page.evaluate(() => { const b = document.querySelector('#idwritenow'); return b ? { active: document.activeElement?.id, dis: b.disabled, busy: b.getAttribute('aria-busy'), ariaDis: b.getAttribute('aria-disabled') } : null; });
      check(!!midWrite && midWrite.active === 'idwritenow' && !midWrite.dis && midWrite.busy === 'true' && midWrite.ariaDis === 'true', `${W} Write now keeps focus via aria-busy/aria-disabled without disabling (${JSON.stringify(midWrite)})`);
      // Wait for the 1.5 s running poll to replace #idbox while Write now is still in flight
      const redrawnWrite = await until(async () => page.evaluate(() => { const b = document.querySelector('#idwritenow'); return !!b && b !== window.__wn0; }), 4000);
      const midRedrawn = await page.evaluate(() => { const b = document.querySelector('#idwritenow'); return b ? { active: document.activeElement?.id, dis: b.disabled, busy: b.getAttribute('aria-busy'), ariaDis: b.getAttribute('aria-disabled') } : null; });
      check(redrawnWrite && !!midRedrawn && midRedrawn.active === 'idwritenow' && !midRedrawn.dis && midRedrawn.busy === 'true' && midRedrawn.ariaDis === 'true', `${W} Write now keeps focus and busy across running-card redraw (${JSON.stringify(midRedrawn)})`);
      await page.evaluate(() => {
        window.__writeToasts = 0;
        const t = document.querySelector('#toast');
        if (t) new MutationObserver(() => { if (/files updated/.test(t.textContent || '')) window.__writeToasts++; }).observe(t, { childList: true });
      });
      await page.keyboard.press('Enter');
      await sleep(100);
      check(asked('POST', '/library/identify/write').length === 1, `${W} duplicate Enter on redrawn busy Write now sends nothing (${asked('POST', '/library/identify/write').length})`);
      relWrite();
      check(await until(async () => /4 files updated/.test(await page.locator('#toast').textContent())), `${W} Write now shows how many files updated`);
      await sleep(50);
      const toastWrites = await page.evaluate(() => window.__writeToasts);
      check(toastWrites === 1, `${W} duplicate Enter on redrawn busy Write now says one result, not two (${toastWrites})`);
      const afterWrite = await page.evaluate(() => { const b = document.querySelector('#idwritenow'); return b ? { active: document.activeElement?.id, busy: b.getAttribute('aria-busy'), ariaDis: b.getAttribute('aria-disabled') } : null; });
      check(!!afterWrite && afterWrite.active === 'idwritenow' && !afterWrite.busy && !afterWrite.ariaDis, `${W} Write now keeps focus and clears busy after answer (${JSON.stringify(afterWrite)})`);
      check(!errors.length, `${W} no page errors ${errors.slice(0, 3).join(' | ')}`);
      check(!outside.length, `${W} nothing asked outside the loopback server ${outside.slice(0, 3).join(' ')}`);
      await ctx.close();
    }
    // Redraws of Write now during an active write must not keep refreshing pressing++ in usage insights
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
      await ctx.addInitScript(() => {
        localStorage.setItem('pm.token', 't'); localStorage.setItem('pm.zone', 'browser');
        window.__usageApis = [];
        window.PM_USAGE = { mount() {}, end() {}, nav() {}, loaded() {}, shortcut() {}, renderPersonal() {}, renderNode() {}, on() { return false; }, apiDone(m, p) { window.__usageApis.push(`${m} ${p}`); } };
      });
      const page = await ctx.newPage();
      let relWrite; const writeGate = new Promise((res) => { relWrite = res; });
      let idReads = 0;
      fx = {
        log: [],
        routes: {
          'GET /library/identify': async () => { idReads++; return [200, status({ write_ids: true, phase: 'running', progress: { running: true, total: 30, done: 10, identified: 5, suggested: 0, unknown: 0, errors: 0 }, counts: { total: 120, identified: 90, suggested: 0, unknown: 4, unchecked: 26, by: { tags: 10, album: 80 } } })]; },
          'POST /library/identify/write': async () => { await writeGate; return [200, { written: 2, skipped: [] }]; },
        },
      };
      await page.clock.install();
      await page.goto(`${BASE}/library/node`);
      await page.waitForSelector('#idwritenow', { timeout: 6000 });
      await page.locator('#idwritenow').focus();
      await page.keyboard.press('Enter');
      await until(async () => fx.log.some((x) => x.method === 'POST' && x.path === '/library/identify/write'));
      for (let t = 0; t < 10500; t += 1500) await page.clock.fastForward(1500);
      const readsBefore = idReads;
      await page.evaluate(() => { window.__usageApis = []; });
      await page.clock.fastForward(2000);
      await until(async () => idReads > readsBefore);
      const usageAfter = await page.evaluate(() => window.__usageApis.filter((x) => x === 'GET /library/identify'));
      check(idReads > readsBefore && usageAfter.length === 0, `Write now redraws do not count later polling reads in usage insights (reads ${readsBefore}->${idReads}, usage=${JSON.stringify(usageAfter)})`);
      relWrite();
      await ctx.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${checks} checks, ${problems.length} problem(s)`);
  process.exit(problems.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
