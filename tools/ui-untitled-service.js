// A song from a streaming service with no title, in a zone's queue, is named after the service it
// plays from. Queue items carry no site, so before every one was "Untitled on another service"
// (and its cover's letters "UA"), even when its address says tidal:… or open.spotify.com. Now the
// service comes from the item's id or address: "Untitled on TIDAL", "Untitled on Plex",
// "Untitled on Spotify"; an address we can't name still says "another service", a library song
// still says "Untitled". Checked on the Queue rows, a row's ⋯ heading, the player bar and a
// collection's rows (a bare host as site, "soundcloud.com", reads "SoundCloud"), at 360 and 412 px
// (phone) and 1280 px. A look-alike host (sound.cloud, you.tube) gets the plain note in an album's
// "Open in" icons, not the service's logo; a scheme-less look-alike address doesn't colour the player.
// Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-untitled-service.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'untitled-service-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

const song = (uri, more = {}) => ({ uri, title: '', artist: 'Sefa', album: 'Journey', duration_ms: 60000, ...more });
const q = [
  song('tidal:track:123'),
  song('plex:track:9'),
  song('https://open.spotify.com/track/abc'),
  song('https://icecast.example/live.aac'),
  song('qobuz:track:5', { site: 'Qobuz' }),
  song('track:2', { track_id: 2 }),
];
const WANT = ['Untitled on TIDAL', 'Untitled on Plex', 'Untitled on Spotify', 'Untitled on another service', 'Untitled on Qobuz', 'Untitled'];
const Z = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'playing', now_playing: { item: q[0], index: 0, position_ms: 30000, duration_ms: 60000 }, queue: q, queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
const fixtures = {
  '/library/tracks/2': { body: { ...fx.track, id: 2, title: '' } },
  '/zones': { body: [Z] }, '/zones/z1': { body: Z },
  '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      const { page, context, state } = await fx.create(browser, w, { fixtures, ...(w < 600 ? { mobile: true } : {}) });
      await context.addInitScript(() => localStorage.setItem('pm.zone', 'z1'));
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] })); });
      await page.route(/\/v1\/zones\/z1\/queue(\?|$)/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(q) }));
      try {
        await fx.go(page, '/queue');
        await until(() => page.evaluate(() => document.querySelector('#zonename').textContent === 'Kitchen'));
        const rows = await until(() => page.evaluate((n) => { const r = [...document.querySelectorAll('.queue [data-qrow] .name')].map((x) => x.textContent.trim()); return r.length >= n ? r : null; }, q.length));
        check(JSON.stringify(rows) === JSON.stringify(WANT), `${w}: the Queue rows name each untitled song by where it plays from (${JSON.stringify(rows)})`);
        // The bar's cover letters come from the same name: "UT" for TIDAL, not "UA"
        const letters = await until(() => page.evaluate(() => { const a = document.querySelector('#np .art > span'); return a && a.textContent.trim() !== '' ? a.textContent.trim() : null; }));
        check(letters === 'UT', `${w}: the player bar's cover letters come from "Untitled on TIDAL" (${letters})`);
        // The player bar's title (the zone's current song)
        const bar = await until(() => page.evaluate(() => { const t = document.querySelector('#np .np-title'); const s = t ? t.textContent.trim() : ''; return /^Untitled/.test(s) ? s : null; }));
        check(bar === 'Untitled on TIDAL', `${w}: the player bar names the playing song "Untitled on TIDAL" (${bar})`);
        // A row's ⋯ is headed by the same name
        const more = page.locator('.queue [data-qrow]').nth(1).locator('[data-qmore], .more, button[aria-label^="More"]').first();
        const hasMore = !!(await more.count()) && await more.isVisible();
        check(hasMore, `${w}: the Plex row has its ⋯`);
        if (hasMore) {
          await more.click();
          const head = await until(() => page.evaluate(() => { const m = document.querySelector('.popover.menu:not([hidden]) .pop-title'); return m && m.textContent.trim(); }), 3000);
          check(head === 'Untitled on Plex', `${w}: the Plex row's ⋯ is headed "Untitled on Plex" (${head})`);
          await page.keyboard.press('Escape');
        }
        const any = await page.evaluate(() => document.body.innerText.split('\n').filter((l) => /another service/.test(l)).length);
        check(any === 1, `${w}: only the address we can't name says "another service" (${any} lines)`);
        await page.screenshot({ path: path.join(SHOTS, `queue-untitled-${w}.png`) });
        check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
      // A collection's songs that have no title: named by the service in their address too, as
      // they will be in the Queue (before: "Untitled on another service"), and a bare host given as
      // the site ("soundcloud.com") reads as the service's name
      {
        const SPOT = 'https://open.spotify.com/track/abc'; const TID = 'https://tidal.com/browse/track/5'; const SC = 'https://soundcloud.com/someone/x';
        const summary = { id: 'c1', name: 'Untitled finds', items: 3, covers: [], visibility: 'private', synced: false, layout: 'list' };
        const detail = { summary, playlist: { ...summary, items: [{ uri: SPOT }, { uri: TID }, { uri: SC }] }, tracks: [null, null, null], entries: [{ kind: 'track', uri: SPOT }, { kind: 'track', uri: TID }, { kind: 'track', uri: SC }], local_tracks: [] };
        const pf = { order: { order: ['tidal'], services: [] }, own_order: false, items: [
          { index: 0, uri: SPOT, title: null, artist: 'Sefa', plays_from: null, sources: [] },
          { index: 1, uri: TID, title: null, artist: 'Sefa', stream_uri: 'tidal:track:5', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
          { index: 2, uri: SC, title: null, site: 'soundcloud.com', artist: 'Someone', plays_from: null, sources: [] },
        ] };
        const { page, context, state } = await fx.create(browser, w, { collections: [summary], fixtures: { '/playlists/c1': { body: detail }, '/playlists/c1/play-from': { body: pf } }, ...(w < 600 ? { mobile: true } : {}) });
        try {
          await fx.go(page, '/playlist/c1');
          const names = await until(() => page.evaluate(() => { const r = [...document.querySelectorAll('main .list-row .name')].map((x) => x.textContent.trim()).filter((x) => /^Untitled/.test(x)); return r.length >= 3 ? r : null; }));
          check(JSON.stringify(names) === JSON.stringify(['Untitled on Spotify', 'Untitled on TIDAL', 'Untitled on SoundCloud']), `${w}: a collection's untitled songs are named by their service (${JSON.stringify(names)})`);
          await page.screenshot({ path: path.join(SHOTS, `collection-untitled-${w}.png`) });
          check(!state.errors.length, `${w} collection: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
      // An address only counts as a service's when its domain is that service's own: a lookalike
      // (spotify-1.com, spotify.xyz, tidal2.net, open.spotify.com.evil.example) is "another
      // service" and a lookalike site keeps its host; the service's own addresses
      // (music.youtube.com, someone.bandcamp.com, *.plex.direct, spotify.link) still name it.
      // A data: address is "another service"; a pubky:// one is "Pubky".
      {
        const LOOK = [
          ['https://spotify-1.com/track/a', null, 'Untitled on another service'],
          ['https://spotify.xyz/track/b', null, 'Untitled on another service'],
          ['https://tidal2.net/track/c', null, 'Untitled on another service'],
          ['https://open.spotify.com.evil.example/track/d', null, 'Untitled on another service'],
          ['https://www.spotify-music.com/track/e', 'spotify-music.com', 'Untitled on spotify-music.com'],
          ['https://music.youtube.com/watch?v=f', null, 'Untitled on YouTube'],
          ['https://someone.bandcamp.com/track/g', null, 'Untitled on Bandcamp'],
          ['https://www.youtube.com/watch?v=h', 'www.youtube.com', 'Untitled on YouTube'],
          ['https://192-168-1-5.0123abcd.plex.direct:32400/library/parts/7/file.flac', null, 'Untitled on Plex'],
          ['https://spotify.link/i', null, 'Untitled on Spotify'],
          ['https://open.spotify.com/track/j', null, 'Untitled on Spotify'],
          ['data:audio/mpeg;base64,AAAA', null, 'Untitled on another service'],
          ['pubky://8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty/pub/music/x.mp3', null, 'Untitled on Pubky'],
        ];
        const summary = { id: 'c2', name: 'Lookalike finds', items: LOOK.length, covers: [], visibility: 'private', synced: false, layout: 'list' };
        const detail = { summary, playlist: { ...summary, items: LOOK.map(([uri]) => ({ uri })) }, tracks: LOOK.map(() => null), entries: LOOK.map(([uri]) => ({ kind: 'track', uri })), local_tracks: [] };
        const pf = { order: { order: ['tidal'], services: [] }, own_order: false, items: LOOK.map(([uri, site], index) => ({ index, uri, title: null, artist: 'Sefa', ...(site ? { site } : {}), image: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', plays_from: null, sources: [] })) };
        const { page, context, state } = await fx.create(browser, w, { collections: [summary], fixtures: { '/playlists/c2': { body: detail }, '/playlists/c2/play-from': { body: pf } }, ...(w < 600 ? { mobile: true } : {}) });
        try {
          await fx.go(page, '/playlist/c2');
          const names = await until(() => page.evaluate((n) => { const r = [...document.querySelectorAll('main .list-row .name')].map((x) => x.textContent.trim()).filter((x) => /^Untitled/.test(x)); return r.length >= n ? r : null; }, LOOK.length));
          const want = LOOK.map((x) => x[2]);
          check(JSON.stringify(names) === JSON.stringify(want), `${w}: lookalike hosts are not named as the service, its own subdomains are (${JSON.stringify(names)})`);
          await page.screenshot({ path: path.join(SHOTS, `collection-lookalike-${w}.png`), fullPage: true });
          check(!state.errors.length, `${w} lookalikes: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
      // An album's "Open in" icons: a dotted host that only looks like a service (sound.cloud,
      // you.tube) gets the plain note, not that service's logo (before: SoundCloud's and YouTube's);
      // the service's own host keeps its logo, with or without a port (open.spotify.com:443)
      {
        const OPEN = [['sound.cloud', 'https://sound.cloud/a/b', null], ['you.tube', 'https://you.tube/c', null], ['soundcloud.com', 'https://soundcloud.com/a/b', 'soundcloud'], ['open.spotify.com:443', 'https://open.spotify.com/album/5', 'spotify']];
        const base = { uri: null, target: { album_id: 7 }, year: 2021, image: null, plays_from: null, connect: [], reading: false, pending: false, songs: [], total_ms: 0, albums: [], releases: [], versions: [], open_on: [], links: [], tags: [], opened_as: null, plays_note: null, song_uri: null, link: null, about: [] };
        const pg = { ...base, kind: 'album', id: 'lib-7', title: 'Journey', source: 'Your library', source_id: 'library', section: 'albums', artist: { id: 'lib-11', name: 'Sefa' }, also_on: OPEN.map(([source, url]) => ({ source, label: `${source} · album`, url })) };
        const { page, context, state } = await fx.create(browser, w, { fixtures: { '/item/album/lib-7': { body: pg } }, ...(w < 600 ? { mobile: true } : {}) });
        try {
          await fx.go(page, '/album/lib-7');
          const got = await until(() => page.evaluate((n) => { const r = [...document.querySelectorAll('#main .also-icons.open-in .also-ico')].map((a) => (a.querySelector('svg') || {}).innerHTML || ''); return r.length >= n ? r : null; }, OPEN.length));
          const isNote = (got || []).map((x) => x.includes('M9 3v12.3'));
          check(JSON.stringify(isNote) === JSON.stringify(OPEN.map((x) => !x[2])), `${w}: an album's Open in icons: a look-alike host has the plain note, the service's own host its logo (${JSON.stringify(isNote)})`);
          // the two hosts the service owns show two different logos (SoundCloud's, Spotify's)
          check(!!got && got[2] !== got[3] && !isNote[2] && !isNote[3], `${w}: soundcloud.com and open.spotify.com:443 show their own logos`);
          await page.screenshot({ path: path.join(SHOTS, `album-open-in-${w}.png`) });
          check(!state.errors.length, `${w} album Open in: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
      // The player takes the colour of where the song plays from: open.spotify.com is Spotify's,
      // a lookalike host (spotify-1.com, spotify.xyz) gets none (before: Spotify's green)
      // A queue item's address without a scheme counts only as a service's id ('tidal-41'), not as a
      // lookalike host (spotify-1.com/track/a: before, Spotify's green)
      const hostOf = (u) => { try { return new URL(u).hostname; } catch { return u; } };
      // The bar's cover badge follows the same rule: Spotify's on open.spotify.com, none on a lookalike
      for (const [uri, want, badge] of [['https://open.spotify.com/track/abc', 'spotify', 'From Spotify'], ['https://spotify-1.com/track/a', null, null], ['https://spotify.xyz/track/b', null, null], ['spotify-1.com/track/a', null, null], ['tidal-41', 'tidal', undefined]]) {
        const it = song(uri); const Zc = { ...Z, now_playing: { item: it, index: 0, position_ms: 30000, duration_ms: 60000 }, queue: [it] };
        const { page, context, state } = await fx.create(browser, w, { fixtures: { ...fixtures, '/zones': { body: [Zc] }, '/zones/z1': { body: Zc } }, ...(w < 600 ? { mobile: true } : {}) });
        await context.addInitScript(() => localStorage.setItem('pm.zone', 'z1'));
        await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Zc] })); });
        await page.route(/\/v1\/zones\/z1\/queue(\?|$)/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify([it]) }));
        try {
          await fx.go(page, '/');
          const shown = await until(() => page.evaluate(() => { const t = document.querySelector('#np .np-title'); return t && /^Untitled/.test(t.textContent.trim()) ? t.textContent.trim() : null; }));
          await sleep(300);
          const src = await page.evaluate(() => document.documentElement.dataset.src || null);
          check(!!shown && src === want, `${w}: playing ${hostOf(uri)}, the player's colour is ${want || 'the app\'s own'} (${shown}; data-src ${src})`);
          const got = await page.evaluate(() => { const b = document.querySelector('#npart .src-badge.cover'); return b ? b.title : null; });
          if (badge !== undefined) check(got === badge, `${w}: playing ${hostOf(uri)}, the player's cover badge is ${badge || 'none'} (${got})`);
          check(!state.errors.length, `${w} colour ${hostOf(uri)}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
