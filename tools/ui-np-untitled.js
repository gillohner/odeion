// A song with no title (a file without a title tag) is "Untitled" on its song row and its Queue row.
// Where it plays, it was its address instead: the player bar and Now playing's title said
// "track:2", Now playing's strip had an empty name, Up next's row said "track:3", the Zones card
// said "track:2", the dashboard's title was empty, the lock screen's (media session) title was
// "track:2", and its song page said "Untitled on Your library". Now each says "Untitled" (itemName:
// "Untitled on <service>" for a song from elsewhere), and a radio station with no name says
// "Live", not "Live · ". A cover drawn without a picture takes its letter from that name too.
// A song page also marks Songs as the current page for a screen reader (aria-current), as it
// highlights it; before, a song page opened directly kept Albums marked. 1280 and 768 px (desktop shell), 412 px (phone).
// The dashboard takes the details of a song queued without them from the library: after the library
// changed it asks again, shows the old ones until the new ones are there, and asks for a song that
// is gone once, not at every tick of the zone.
// Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-np-untitled.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'np-untitled-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
// Two library songs with no title in the Kitchen's queue; the first plays
const Q = [{ id: 1, uri: 'track:2', title: '', artist: 'Sefa', album: 'Journey', duration_ms: 60000 }, { id: 2, uri: 'track:3', title: '', artist: 'Sefa', album: 'Journey', duration_ms: 60000 }];
const npOf = (item, extra = {}) => ({ item, index: 0, position_ms: 1000, duration_ms: 60000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library' }, ...extra });
const zoneOf = (np, queue) => ({ id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: np });
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];
const untitled = { ...fx.track, id: 2, title: '' };

const open = async (browser, width, zones) => {
  const { context, page } = await fx.create(browser, width, { zone: 'kitchen', mobile: width < 600, tracks: [fx.track, untitled], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue }, '/library/tracks/2': { body: untitled } } });
  await context.addInitScript(() => { localStorage.setItem('pm.zone', 'kitchen'); });
  await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  return { context, page };
};
const text = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent.trim() : null; }, sel);
const page_current = (page) => page.evaluate(() => { const a = document.querySelector('.nav-item[aria-current="page"]'); const o = document.querySelector('.nav-item.on'); return { aria: a ? a.dataset.view : null, on: o ? o.dataset.view : null }; });
// The player bar's title once boot has drawn it: index.html's static "Nothing playing" comes first,
// and a slow runner can read it before the zone's song is drawn (or click the bar before Now playing can open)
const barTitle = (page) => until(async () => { const t = await text(page, '.player .np-title'); return t && t !== 'Nothing playing' ? t : null; });
const texts = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent.trim()), sel);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768, 412]) {
      const zones = [zoneOf(npOf(Q[0]), Q)];
      const { context, page } = await open(browser, w, zones);
      try {
        await fx.go(page, '/zones');
        // The player bar's title (the bar's song link, or its text on a phone's mini player)
        const bar = await barTitle(page);
        check(bar === 'Untitled', `${w}: the player bar names the song "Untitled" (${JSON.stringify(bar)})`);
        // The Zones card
        const card = await until(() => text(page, '#main .zone-card[data-zcard="kitchen"] .zc-text .name'));
        check(card === 'Untitled', `${w}: the Zones card names it "Untitled" (${JSON.stringify(card)})`);
        if (w !== 412) await page.screenshot({ path: path.join(SHOTS, `zones-bar-${w}.png`) });
        // Now playing: its title and its strip(s)
        await page.click('#np .np-art');
        await page.waitForSelector('#nowplaying:not([hidden]) h1', { timeout: 5000 }).catch(() => {});
        const h1 = await text(page, '#nowplaying h1');
        check(h1 === 'Untitled', `${w}: Now playing's title is "Untitled" (${JSON.stringify(h1)})`);
        const strips = await texts(page, '#nowplaying .np-strip .name');
        check(strips.length > 0 && strips.every((s) => s === 'Untitled'), `${w}: Now playing's strip names it "Untitled" (${JSON.stringify(strips)})`);
        // Up next: the second untitled song
        // (the first shown Up next tab or dock button, unless Up next is open already)
        await page.evaluate(() => { if (document.querySelector('#nowplaying .np-qitem')) return; const b = [...document.querySelectorAll('#nowplaying [data-npsheet="queue"]')].find((x) => x.getClientRects().length); if (b) b.click(); });
        const next = await until(async () => { const n = await texts(page, '#nowplaying .np-qitem .name'); return n.length ? n : null; });
        check(JSON.stringify(next) === '["Untitled"]', `${w}: Up next's row names the next song "Untitled" (${JSON.stringify(next)})`);
        // The cover's letter comes from the same name: "U", not "T" from its address
        const letters = await texts(page, '#nowplaying .np-art-main .art, #nowplaying .art');
        check(letters.length > 0 && letters.every((l) => l === 'U'), `${w}: Now playing's cover letter is "U" for Untitled (${JSON.stringify(letters)})`);
        const addr = await page.evaluate(() => /track:\d/.test(document.querySelector('#nowplaying').innerText + document.querySelector('.player').innerText));
        check(!addr, `${w}: no song address (track:N) is shown in Now playing or the player bar`);
        await page.screenshot({ path: path.join(SHOTS, `np-upnext-${w}.png`) });
      } finally { await context.close(); }

      // The dashboard (/now-playing)
      if (w === 1280) {
        const { context: c2, page: p2 } = await open(browser, w, [zoneOf(npOf(Q[0]), Q)]);
        try {
          await fx.go(p2, '/now-playing');
          const dash = await until(() => text(p2, '#dash h1'));
          check(dash === 'Untitled', `${w}: the dashboard's title is "Untitled" (${JSON.stringify(dash)})`);
        } finally { await c2.close(); }
      }

      // The dashboard after a library change
      if (w === 1280) {
        let ws = null; let asks = 0; let gone = false; let title = 'Old name'; let hold = null; let ended = 0; let rev = 0;
        const at = (ms) => [{ ...zoneOf(npOf(Q[0], { position_ms: ms }), Q), transport: 'paused' }];
        const { context: c4, page: p4 } = await fx.create(browser, w, { zone: 'kitchen', fixtures: { '/zones': { body: at(1000) }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: Q } } });
        await c4.addInitScript(() => { localStorage.setItem('pm.zone', 'kitchen'); });
        await c4.route('**/v1/library/tracks/2', async (r) => { asks++; const [g, t] = [gone, title]; if (hold) await hold; return r.fulfill(g ? { status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no such track' }) } : { contentType: 'application/json', body: JSON.stringify({ ...untitled, title: t }) }); });
        p4.on('requestfinished', (r) => { if (/\/v1\/library\/tracks\/2$/.test(new URL(r.url()).pathname)) ended++; });
        await c4.routeWebSocket(/\/v1\/events/, (s) => { ws = (m) => s.send(JSON.stringify(m)); s.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') s.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: rev, zones: at(1000) }); });
        // (the node counts each change in library_rev: a snapshot with the old number would be one more change)
        const changed = () => { rev++; ws({ type: 'library_changed' }); };
        // (a tick of the zone, on screen once its time is)
        let sec = 1; const tick = () => { sec++; ws({ type: 'snapshot', seq: sec, boot: 'fixture-boot', library_rev: rev, zones: at(sec * 1000) }); return until(async () => (await text(p4, '#dashpos')) === `0:${String(sec).padStart(2, '0')}`); };
        try {
          await fx.go(p4, '/now-playing');
          await until(async () => (await text(p4, '#dash h1')) === 'Old name');
          title = 'New name'; let go; hold = new Promise((r) => { go = r; }); const before = asks;
          changed();
          const t1 = await tick(); const asked = await until(() => asks > before, 3000); const t2 = await tick();
          const during = await text(p4, '#dash h1');
          check(t1 && asked && t2 && during === 'Old name', `${w}: the library changed: the dashboard asks for its song again and keeps the old name meanwhile (${asks - before} asked, ${JSON.stringify(during)})`);
          hold = null; go();
          const h = await until(async () => ((await text(p4, '#dash h1')) === 'New name' ? 'New name' : null), 4000);
          check(h === 'New name', `${w}: then the new name is there (${JSON.stringify(await text(p4, '#dash h1'))})`);
          gone = true; const [n0, e0] = [asks, ended];
          changed();
          let ticks = 0; for (let i = 0; i < 6; i++) { if (await tick() && await until(() => asks > n0 && ended - e0 >= asks - n0, 3000)) ticks++; }
          check(ticks === 6 && asks - n0 === 1 && (await text(p4, '#dash h1')) === 'New name', `${w}: a song gone from the library is asked for once, not at every tick (${asks - n0} asked in ${ticks} ticks), and keeps its name (${JSON.stringify(await text(p4, '#dash h1'))})`);

          // A 500 error backs off instead of re-asking on every tick
          gone = false; title = 'Recovered name';
          let fail500 = true;
          await c4.route('**/v1/library/tracks/2', async (r) => {
            if (!fail500) return r.fallback();
            asks++;
            return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) });
          });
          const [n1, e1] = [asks, ended];
          changed();
          let ticks500 = 0; for (let i = 0; i < 6; i++) { if (await tick() && await until(() => asks > n1 && ended - e1 >= asks - n1, 3000)) ticks500++; }
          check(ticks500 === 6 && asks - n1 === 1, `${w}: a 500 error on the dashboard backs off instead of asking on every tick (${asks - n1} asked in ${ticks500} ticks)`);
          fail500 = false;
          await c4.unroute('**/v1/library/tracks/2');
        } finally { await c4.close(); }

        // Out-of-order rememberTracks across two library changes: gen=0 resolving after gen=1 does not overwrite gen=1
        {
          let wsO = null; let revO = 0; let releasePl0 = null; let releaseGen2 = null;
          const atO = (ms) => [{ ...zoneOf(npOf(Q[0], { position_ms: ms }), Q), transport: 'paused' }];
          const { context: cO, page: pO } = await fx.create(browser, w, {
            zone: 'browser',
            collections: [{ ...fx.summary, id: 'c-gen0', name: 'Gen 0', items: 1 }],
            fixtures: {
              '/zones': { body: atO(1000) },
              '/outputs': { body: outputs },
              '/zones/kitchen/queue': { body: Q },
              '/playlists/c-gen0/play-from': { body: fx.pf2 },
              '/playlists/c-gen1': { body: { summary: { ...fx.summary, id: 'c-gen1', name: 'Gen 1', items: 1 }, playlist: { ...fx.summary, id: 'c-gen1', name: 'Gen 1', items: [{ uri: fx.SONG }] }, tracks: [{ ...untitled, title: 'Gen 1 fresh' }], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] } },
              '/playlists/c-gen1/play-from': { body: fx.pf2 },
            },
          });
          await cO.route('**/v1/playlists/c-gen0', async (r) => {
            await new Promise((res) => { releasePl0 = res; });
            return r.fulfill({ json: { summary: { ...fx.summary, id: 'c-gen0', name: 'Gen 0', items: 1 }, playlist: { ...fx.summary, id: 'c-gen0', name: 'Gen 0', items: [{ uri: fx.SONG }] }, tracks: [{ ...untitled, title: 'Gen 0 stale' }], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] } });
          });
          await cO.route('**/v1/library/tracks/2', async (r) => {
            await new Promise((res) => { releaseGen2 = res; });
            return r.fulfill({ json: { ...untitled, title: 'Gen 2 latest' } });
          });
          await cO.routeWebSocket(/\/v1\/events/, (s) => { wsO = (m) => s.send(JSON.stringify(m)); s.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') s.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* ignore */ } }); wsO({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: revO, zones: atO(1000) }); });
          let secO = 1; const tickO = () => { secO++; wsO({ type: 'snapshot', seq: secO, boot: 'fixture-boot', library_rev: revO, zones: atO(secO * 1000) }); return until(async () => (await text(pO, '#dashpos')) === `0:${String(secO).padStart(2, '0')}`); };
          try {
            await fx.go(pO, '/playlists');
            await pO.waitForSelector('[data-plplay="c-gen0"]');
            await until(() => !!wsO, 5000);
            await pO.click('[data-plplay="c-gen0"]');
            await until(() => !!releasePl0, 5000);
            revO++; wsO({ type: 'library_changed' });
            await pO.evaluate(() => { history.pushState({}, '', '/playlist/c-gen1'); dispatchEvent(new PopStateEvent('popstate')); });
            await pO.waitForSelector('#plplay', { timeout: 5000 });
            revO++; wsO({ type: 'library_changed' });
            await pO.evaluate(() => { history.pushState({}, '', '/now-playing?zone=kitchen'); dispatchEvent(new PopStateEvent('popstate')); });
            await until(async () => (await text(pO, '#dash h1')) === 'Gen 1 fresh', 5000);
            releasePl0();
            await pO.waitForTimeout(150);
            await tickO();
            const keptTitle = await text(pO, '#dash h1');
            check(keptTitle === 'Gen 1 fresh', `${w}: an older gen=0 read resolving after gen=1 does not overwrite newer kept metadata (${JSON.stringify(keptTitle)})`);
            if (releaseGen2) releaseGen2();
          } finally { if (releasePl0) releasePl0(); if (releaseGen2) releaseGen2(); await cO.close(); }
        }
      }

      // A radio station with no name: "Live", not "Live · "
      {
        const station = { id: 1, uri: 'radio:station', title: '', duration_ms: null };
        const { context: c3, page: p3 } = await open(browser, w, [zoneOf(npOf(station, { stream_title: 'Song On Air', duration_ms: null }), [station])]);
        try {
          await fx.go(p3, '/zones');
          await barTitle(p3);
          await p3.click('#np .np-art');
          await p3.waitForSelector('#nowplaying:not([hidden]) h1', { timeout: 5000 }).catch(() => {});
          const eyebrow = await text(p3, '#nowplaying .np-titles .eyebrow');
          check(eyebrow === 'Live', `${w}: a station with no name says "Live" over the song on air (${JSON.stringify(eyebrow)})`);
          const h1 = await text(p3, '#nowplaying h1');
          check(h1 === 'Song On Air', `${w}: the song on air is still the title (${JSON.stringify(h1)})`);
        } finally { await c3.close(); }
      }

      // The song's page
      {
        const { context: c4, page: p4 } = await open(browser, w, [zoneOf(npOf(Q[0]), Q)]);
        try {
          await fx.go(p4, '/song/lib-2');
          const hero = await until(() => text(p4, '#main .item-hero h1'));
          check(hero === 'Untitled', `${w}: the song page's title is "Untitled", not "Untitled on Your library" (${JSON.stringify(hero)})`);
          // (the page still marks its own section in the side menu: Songs, as the current page)
          const cur = await page_current(p4);
          check(cur.aria === 'library' && cur.on === 'library', `${w}: the side menu marks Library as the current page, highlight and aria-current alike (${JSON.stringify(cur)})`);
          if (w === 1280) await p4.screenshot({ path: path.join(SHOTS, `song-page-${w}.png`) });
        } finally { await c4.close(); }
      }
    }

    // The lock screen and media keys (this browser's player): the media session's title
    {
      const SAVED = JSON.stringify([{ id: 2, uri: 'track:2', track_id: 2, title: '', artist: 'Sefa', album: 'Journey', duration_ms: 60000 }]);
      const { page, context } = await fx.create(browser, 1280, { fixtures: { '/library/tracks/2': { body: untitled } } });
      await context.addInitScript((q) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 2, pos: 0 })); }, SAVED);
      try {
        await fx.go(page, '/queue');
        await until(() => page.evaluate(() => window.pmPlayer && pmPlayer.now().index === 0));
        const bar = await barTitle(page);
        check(bar === 'Untitled', `this browser's player bar names it "Untitled" (${JSON.stringify(bar)})`);
        await page.click('#toggle').catch(() => {});
        const ms = await until(() => page.evaluate(() => navigator.mediaSession && navigator.mediaSession.metadata ? navigator.mediaSession.metadata.title : null));
        check(ms === 'Untitled', `the media session (lock screen, media keys) names it "Untitled" (${JSON.stringify(ms)})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
