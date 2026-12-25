// Phone touch targets (>= 44 px) on idle Now playing's Queue button (#npq), Discover/Bookmarks
// row actions (.list-row > .row-actions:not(.q-actions)), and Layout › Phone fine-pointer
// controls across Home, Collections, Collection, Search, Bookmarks, Zones, Settings, and Now playing,
// while keeping desktop compact.
// Real candidate assets, isolated responses: node tools/ui-phone-action-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-action-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const SONG1 = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const SONG2 = 'https://musicbrainz.org/recording/0d4a6c1e-5b0f-4e9a-9f3c-2a7e8b1c6d55';
const LINK = 'https://example.com/liner-notes';
const track1 = { id: 1, title: 'Journey Through Time', artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey', year: 2024 }, duration_ms: 240000, mbid: SONG1.split('/').pop(), canonical_uri: SONG1, file: { container: 'flac', format: { kind: 'pcm', bits: 16, rate_hz: 44100, channels: 2 } } };
const track2 = { id: 2, title: 'Road Home', track_no: 2, artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey', year: 2024 }, duration_ms: 195000, mbid: SONG2.split('/').pop(), canonical_uri: SONG2 };
const summary = { id: 'c1', name: 'Music and notes', items: 3, covers: [], visibility: 'private', synced: false, layout: 'list' };
const detail = { summary, playlist: { ...summary, items: [{ uri: SONG1 }, { uri: SONG2 }, { uri: LINK }] }, tracks: [track1, track2, null], entries: [{ kind: 'track', uri: SONG1 }, { kind: 'track', uri: SONG2 }, { kind: 'link', uri: LINK }], local_tracks: [] };
const pf = {
  order: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
  own_order: false,
  items: [
    { index: 0, uri: SONG1, title: track1.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [{ service: 'library', label: 'Your library' }, { service: 'tidal', label: 'TIDAL' }] },
    { index: 1, uri: SONG2, title: track2.title, artist: 'Sefa', track_id: 2, plays_from: { service: 'library', label: 'Your library' }, sources: [{ service: 'library', label: 'Your library' }] },
    { index: 2, uri: LINK, plays_from: null, sources: [] },
  ],
};
const searchHits = [
  { kind: 'song', id: 'lib-1', title: 'Journey Through Time', subtitle: 'Sefa', keys: ['track:1'], track_id: 1 },
  { kind: 'song', id: 'lib-2', title: 'Road Home', subtitle: 'Sefa', keys: ['track:2'], track_id: 2 },
  { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'] },
];
const zonesList = [
  { id: 'browser', name: 'This browser', output: 'browser', kind: 'browser', transport: 'stopped', volume: { percent: 60, muted: false }, queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0 },
  { id: 'living', name: 'Living room', output: 'upnp:living', kind: 'upnp', transport: 'playing', volume: { percent: 45, muted: false }, now_playing: { item: { id: 1, uri: 'track:1', title: 'Journey Through Time', artist: 'Sefa', album: 'Journey', duration_ms: 240000 }, index: 0, position_ms: 15000, duration_ms: 240000, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } }, queue: [{ id: 1, uri: 'track:1', title: 'Journey Through Time' }], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0 },
];
const fixtures = {
  '/info': { body: { name: 'Fixture node', offline: false, library: { tracks: 2, albums: 1, artists: 1, files: 2, missing_files: 0 } } },
  '/playlists': { body: [summary] },
  '/playlists/c1': { body: detail },
  '/playlists/c1/play-from': { body: pf },
  '/smart': { body: [{ id: 's1', name: 'High energy', count: 2 }] },
  '/sources': { body: [{ id: 'library', name: 'Your library', enabled: true, status: 'connected', features: ['search'] }, { id: 'tidal', name: 'TIDAL', enabled: true, status: 'connected', features: ['search', 'library'] }] },
  '/zones': { body: zonesList },
  '/zones/living/queue': { body: [{ id: 1, uri: 'track:1', title: 'Journey Through Time', artist: 'Sefa', duration_ms: 240000 }] },
  '/outputs': { body: [{ id: 'upnp:living', name: 'Living room', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
  '/home/recently_played': { body: [] },
  '/library/albums': { body: [{ id: 7, title: 'Journey', artist: 'Sefa', year: 2024, tracks: 2 }] },
  '/library/home': { body: { recently_played: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2024 }], recently_added: [], forgotten: [] } },
};
const favBody = JSON.stringify({
  uris: [SONG1, LINK],
  tracks: [track1],
  albums: [{ id: 7, title: 'Journey', artist: 'Sefa', uri: 'https://musicbrainz.org/release-group/a1' }],
  artists: [],
  other: [LINK],
});

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

async function measureReach(page, selector, index = 0) {
  return page.evaluate(([sel, idx]) => {
    const el = [...document.querySelectorAll(sel)].filter((n) => n.getClientRects().length)[idx];
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const b = el.getBoundingClientRect();
    const cx = Math.min(innerWidth - 1, Math.max(1, b.left + b.width / 2));
    const cy = Math.min(innerHeight - 1, Math.max(1, b.top + b.height / 2));
    const on = (x, y) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const h = document.elementFromPoint(x, y);
      return !!h && (h === el || el.contains(h));
    };
    const run = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
    const topHit = document.elementFromPoint(cx, b.top + 2);
    const botHit = document.elementFromPoint(cx, b.bottom - 2);
    return {
      w: b.width,
      h: b.height,
      reachW: run(-1, 0) + run(1, 0),
      reachH: run(0, -1) + run(0, 1),
      midOk: on(cx, cy),
      topOk: !!topHit && (topHit === el || el.contains(topHit)),
      botOk: !!botHit && (botHit === el || el.contains(botHit)),
      // (the page scrolls inside #main or Now playing; a phone's innerWidth grows with a page too wide)
      overflow: Math.max(...[document.documentElement, document.getElementById('main'), document.getElementById('nowplaying')].filter((n) => n && n.clientWidth).map((n) => n.scrollWidth - n.clientWidth)),
    };
  }, [selector, index]);
}

const okReach = (m, label, minW = 43.5, minH = 43.5) => {
  check(!!m && m.midOk && m.topOk && m.botOk && m.reachW >= minW && m.reachH >= minH && m.overflow <= 0,
    `${label}: >= 44 px reach (${m ? `box ${m.w.toFixed(1)}x${m.h.toFixed(1)}, reach ${m.reachW.toFixed(1)}x${m.reachH.toFixed(1)}, over ${m.overflow}` : 'missing'})`);
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. Coarse-touch phones: 320, 360, 412, 360 Android stub, and 360 at 170% text zoom
    for (const [width, android, zoom] of [[320, false, 1], [360, false, 1], [412, false, 1], [360, true, 1], [360, false, 1.7]]) {
      const at = `${android ? 'android' : 'phone'}-${width}${zoom > 1 ? `-zoom${Math.round(zoom * 100)}` : ''}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true, touch: true, fixtures, tracks: [track1, track2] });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await page.route('**/v1/favourites*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: favBody }));
        await page.route('**/v1/tags?include_pending=1', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [{ label: 'ambient', count: 2, pending: 1 }], homeserver: { connected: true, stale: false, pending: 1, lost: false } }) }));
        await page.setViewportSize({ width, height: 740 });

        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dplay]');
        if (zoom > 1) { await textZoom(page, zoom); await page.waitForTimeout(100); }
        okReach(await measureReach(page, '#favother [data-dplay]'), `${at} Bookmarks discover Play`);
        if (width === 360 && !android && zoom === 1) await page.screenshot({ path: path.join(SHOTS, 'phone-360-favourites.png') });

        // Idle Now playing: Queue button (#npq)
        await page.locator('#np').click();
        await page.waitForSelector('#nowplaying:not([hidden]) #npq');
        okReach(await measureReach(page, '#npq'), `${at} idle Now playing Queue`);
        if (width === 360 && !android && zoom === 1) await page.screenshot({ path: path.join(SHOTS, 'phone-360-idle-np.png') });
        await page.locator('#npq').click();
        await page.waitForFunction(() => location.pathname === '/queue');
        check(await page.locator('#nowplaying').isHidden(), `${at}: tapping #npq opens /queue and closes Now playing`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // 2. Layout › Phone on fine-pointer screens (800 px and 650 px)
    for (const width of [800, 650]) {
      const at = `layout-phone-${width}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: false, touch: false, fixtures, searchHits, tracks: [track1, track2] });
      try {
        await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
        await context.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: zonesList }));
        });
        await page.route('**/v1/favourites*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: favBody }));
        await page.route('**/v1/tags?include_pending=1', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [{ label: 'ambient', count: 2, pending: 1 }], homeserver: { connected: true, stale: false, pending: 1, lost: false } }) }));
        await page.setViewportSize({ width, height: 740 });

        await fx.go(page, '/');
        await page.waitForSelector('#hedit');
        okReach(await measureReach(page, '#hedit'), `${at} Home Edit Home`);

        await fx.go(page, '/playlists');
        await page.waitForSelector('[data-plplay]');
        okReach(await measureReach(page, '[data-plplay]'), `${at} Collections Play`);
        okReach(await measureReach(page, '#smartnew'), `${at} Collections New smart collection`);

        await fx.go(page, '/tags');
        await page.waitForSelector('#ytagain');
        okReach(await measureReach(page, '#ytagain'), `${at} Your tags Look again`);

        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs .srcchip');
        okReach(await measureReach(page, '.plsummary .chip', 0), `${at} Collection summary All chip`);
        okReach(await measureReach(page, '.plsummary .chip', 1), `${at} Collection summary Library chip`);
        okReach(await measureReach(page, '#plsongs .srcchip', 0), `${at} Collection row source chip`);
        okReach(await measureReach(page, '#plsongs .card-row a.btn.sm'), `${at} Collection link-row Open`);
        if (width === 800) await page.screenshot({ path: path.join(SHOTS, 'layout-phone-800-playlist.png') });

        await fx.go(page, '/tracks');
        await page.waitForSelector('.track .row-actions [data-act="more"]');
        okReach(await measureReach(page, '.track .row-actions [data-act="more"]', 0), `${at} Songs row More`);
        const songsIdmark = await page.locator('.tracks .track .idmark').evaluateAll((els) => els.filter((e) => e.getClientRects().length).length);
        check(songsIdmark === 0, `${at} Songs hides small .idmark Match pill in Layout > Phone (${songsIdmark})`);

        await fx.go(page, '/albums');
        await page.waitForSelector('.listbar [data-lfav]');
        okReach(await measureReach(page, '.listbar [data-lfav]'), `${at} Albums Bookmarks chip`);

        await fx.go(page, '/search?q=journey');
        await page.waitForSelector('#sresults section');
        okReach(await measureReach(page, '#scopechips .chip', 0), `${at} Search Everywhere chip`);
        okReach(await measureReach(page, '#scopechips .chip', 1), `${at} Search Library chip`);
        okReach(await measureReach(page, '.sbar .sfilt'), `${at} Search Filters chip`);
        await page.locator('.sbar .sfilt').click();
        await page.waitForSelector('#sfacets:not([hidden]) [data-facet]');
        okReach(await measureReach(page, '#sfacets [data-facet]', 0), `${at} Search facet chip`);

        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dplay]');
        okReach(await measureReach(page, '#favother [data-dplay]'), `${at} Bookmarks discover Play`);
        okReach(await measureReach(page, '#favother [data-dmore]'), `${at} Bookmarks discover More`);
        const favIdmark = await page.locator('.tracks .track .idmark').evaluateAll((els) => els.filter((e) => e.getClientRects().length).length);
        check(favIdmark === 0, `${at} Bookmarks hides small .idmark Match pill in Layout > Phone (${favIdmark})`);
        if (width === 800) {
          const albPe = await page.locator('.tracks .track .album-col .lnk').first().evaluate((e) => getComputedStyle(e).pointerEvents);
          check(albPe === 'none', `${at} Bookmarks album-col link ignores taps in Layout > Phone (${albPe})`);
        }

        await fx.go(page, '/zones');
        await page.waitForSelector('.zone-card[data-zcard="living"]');
        okReach(await measureReach(page, '.zone-card[data-zcard="living"] [data-zsel="living"]'), `${at} Zones Play to`);
        okReach(await measureReach(page, '.zone-card[data-zcard="living"] [data-zt="previous"]'), `${at} Zones Previous`);
        okReach(await measureReach(page, '.zone-card[data-zcard="living"] [data-zt="toggle"]'), `${at} Zones Play/Pause`);
        okReach(await measureReach(page, '.zone-card[data-zcard="living"] [data-zt="next"]'), `${at} Zones Next`);
        okReach(await measureReach(page, '.zone-card[data-zcard="living"] .zc-mute'), `${at} Zones Mute`);
        const vol = await measureReach(page, '.zone-card[data-zcard="living"] input[type="range"]');
        check(!!vol && vol.midOk && vol.h >= 44 && vol.overflow <= 0, `${at} Zones Volume slider >= 44 px (${vol ? `${vol.w.toFixed(1)}x${vol.h.toFixed(1)}` : 'missing'})`);

        if (width === 800) {
          await fx.go(page, '/settings');
          await page.waitForSelector('.set-tab');
          okReach(await measureReach(page, '.set-tab', 0), `${at} Settings tab`);
        }

        await fx.go(page, '/settings/appearance');
        await page.waitForSelector('.layoutswitch .chip');
        okReach(await measureReach(page, '.layoutswitch .chip', 1), `${at} Display Phone chip`);

        // Idle Now playing Queue button (#npq) on Layout › Phone
        await fx.go(page, '/zones');
        await page.waitForSelector('#np');
        await page.locator('#np').click();
        await page.waitForSelector('#nowplaying:not([hidden]) #npq');
        okReach(await measureReach(page, '#npq'), `${at} idle Now playing Queue`);
        await page.locator('#npq').click();
        await page.waitForFunction(() => location.pathname === '/queue');
        check(await page.locator('#nowplaying').isHidden(), `${at}: clicking #npq opens /queue and closes Now playing`);

        await fx.go(page, '/zones');
        await page.waitForSelector('.zone-card[data-zcard="living"] [data-zsel="living"]');
        await page.locator('.zone-card[data-zcard="living"] [data-zsel="living"]').click();
        await page.locator('#np').click();
        await page.waitForSelector('#nowplaying:not([hidden]) .np-dock [data-npsheet="queue"]');
        // A low window: Play down to its bottom edge is Play's, not the volume slider's under it
        await page.setViewportSize({ width, height: 540 });
        await page.waitForTimeout(100);
        okReach(await measureReach(page, '.np-transport [data-npt="toggle"]'), `${at} Now playing Play, 540 px tall`);
        await page.setViewportSize({ width, height: 740 });
        await page.locator('.np-dock [data-npsheet="queue"]').click();
        await page.waitForSelector('#npqfull');
        await page.locator('#npqfull').click();
        await page.waitForSelector('.list.queue [data-qi]');
        okReach(await measureReach(page, '.list.queue [data-qi]', 0), `${at} Queue row Play`);
        okReach(await measureReach(page, '.list.queue .qmore', 0), `${at} Queue row More`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // Wide Layout › Phone (> 820 px, fine pointer and coarse tablet) keeps Collection reorder/remove >= 44 px
    for (const touch of [false, true]) {
      const tag = `layout-phone-900${touch ? '-touch' : ''}`;
      const { page, context, state } = await fx.create(browser, 900, { mobile: false, touch, fixtures, tracks: [track1, track2] });
      try {
        await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
        await page.route('**/v1/favourites*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: favBody }));
        await page.setViewportSize({ width: 900, height: 740 });
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs .q-actions [data-pdown]');
        okReach(await measureReach(page, '#plsongs .q-actions [data-pdown]', 0), `${tag} Collection Move down`);
        okReach(await measureReach(page, '#plsongs .q-actions [data-pup]', 1), `${tag} Collection Move up`);
        okReach(await measureReach(page, '#plsongs .q-actions [data-rm]', 0), `${tag} Collection Remove`);
        await fx.go(page, '/favourites');
        await page.waitForSelector('.tracks .track .row-actions [data-act="more"]');
        const wideIdmark = await page.locator('.tracks .track .idmark').evaluateAll((els) => els.filter((e) => e.getClientRects().length).length);
        const wideAlbPe = await page.locator('.tracks .track .album-col .lnk').first().evaluate((e) => getComputedStyle(e).pointerEvents);
        check(wideIdmark === 0 && wideAlbPe === 'none', `${tag} Bookmarks hides .idmark (${wideIdmark}) and disables album-col link taps (${wideAlbPe})`);
        const albBox = await page.locator('.tracks .track .album-col .lnk').first().boundingBox();
        check(!!albBox, `${tag} Bookmarks album-col link has layout box`);
        if (albBox) {
          await page.mouse.click(albBox.x + albBox.width / 2, albBox.y + albBox.height / 2);
          await page.waitForFunction(() => !!document.querySelector('.tracks .track.cur'), null, { timeout: 3000 }).catch(() => {});
        }
        const played = await page.evaluate(() => ({ path: location.pathname, cur: !!document.querySelector('.tracks .track.cur'), bar: document.querySelector('#np')?.textContent || '' }));
        check(played.path === '/favourites' && played.cur && played.bar.includes('Journey Through Time'), `${tag} clicking Bookmarks album-col link plays row instead of opening album (${JSON.stringify(played)})`);
        check(!state.errors.length, `${tag}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // 3. Desktop 1280 px keeps compact sizes
    {
      const { page, context, state } = await fx.create(browser, 1280, { mobile: false, touch: false, fixtures, tracks: [track1, track2] });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs .srcchip');
        const pl = await measureReach(page, '.plsummary .chip', 0);
        const sc = await measureReach(page, '#plsongs .srcchip', 0);
        const op = await measureReach(page, '#plsongs .card-row a.btn.sm');
        check(pl && pl.h < 44 && sc && sc.h < 44 && op && op.h < 44, `desktop-1280 Collection chips/Open stay compact (${pl?.h.toFixed(1)}, ${sc?.h.toFixed(1)}, ${op?.h.toFixed(1)})`);

        await fx.go(page, '/settings');
        await page.waitForSelector('.set-tab');
        const st = await measureReach(page, '.set-tab', 0);
        check(st && st.h < 44, `desktop-1280 Settings tab stays compact (${st?.h.toFixed(1)})`);
        await fx.go(page, '/tracks');
        await page.waitForSelector('.tracks .track .idmark', { state: 'attached' });
        const dskIdmark = await page.locator('.tracks .track .idmark').evaluateAll((els) => els.filter((e) => e.getClientRects().length).length);
        const dskAlbPe = await page.locator('.tracks .track .album-col .lnk').first().evaluate((e) => getComputedStyle(e).pointerEvents);
        check(dskIdmark > 0 && dskAlbPe !== 'none', `desktop-1280 keeps .idmark (${dskIdmark}) and album-col link taps (${dskAlbPe})`);
        check(!state.errors.length, `desktop-1280: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
