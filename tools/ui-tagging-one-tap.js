// Phase 2: Tagging in one tap (suggestions ordered mine -> following -> genre, D1 first-tag public
// notice, delete on homeserver, song/album/artist menu + multi-select, Listener own tags, and /tags
// Your tags page with rename/merge/remove + atomic error preservation).
//   node tools/ui-tagging-one-tap.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tagging-one-tap-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const npItem = { id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 };
const npState = { item: npItem, index: 0, position_ms: 30000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const zones = [{ id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: [npItem], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: npState }];
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Desktop (1280px) & Phone (360px): Now playing 1-tap tagging, D1 notice once, ordered suggestions,
    // remove via X, song/album/artist Tag..., multi-select Tag..., and /tags page rename/merge/remove + error keep.
    for (const [width, phone] of [[1280, false], [360, true]]) {
      const at = `${width}px`;
      let tags = [
        { id: 't-late', uri: 'https://musicbrainz.org/recording/other', label: 'late night', created_at: 10, synced_at: 10 },
        { id: 't-acid', uri: 'https://musicbrainz.org/recording/other2', label: 'acid', created_at: 11, synced_at: 11 },
      ];
      let writeLog = [];
      let failNextRename = false;
      const suggestions = {
        mine: [{ label: 'late night', origin: 'mine', count: 3, by: [] }],
        following: [{ label: 'hypnotic', origin: 'following', count: 2, by: ['abc123def456'] }],
        genres: [{ label: 'hardcore', origin: 'genre', count: 0, by: [] }],
      };
      const fixtures = {
        '/zones': { body: zones },
        '/outputs': { body: outputs },
        '/zones/kitchen/queue': { body: zones[0].queue },
        '/library/genres': { body: [{ id: 1, name: 'Hardcore', albums: 1, tracks: 2 }] },
        '/library/albums': { body: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2024, tracks: 2 }] },
        '/library/artists': { body: [{ id: 11, name: 'Sefa', albums: 1, tracks: 2 }] },
      };
      const tracks = [fx.track, fx.track2];
      const { context, page } = await fx.create(browser, width, { mobile: phone, zone: 'kitchen', tracks, fixtures });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      await page.route('**/v1/tags/suggestions**', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mine: suggestions.mine.filter((s) => !tags.some((t) => t.uri === fx.SONG && t.label === s.label)),
          following: suggestions.following.filter((s) => !tags.some((t) => t.uri === fx.SONG && t.label === s.label)),
          genres: suggestions.genres.filter((s) => !tags.some((t) => t.uri === fx.SONG && t.label === s.label)),
        }),
      }));
      await page.route('**/v1/tags/rename', (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        writeLog.push({ op: 'rename', ...body });
        if (failNextRename) {
          failNextRename = false;
          return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver write failed' }) });
        }
        const from = String(body.from || '').toLowerCase();
        const to = String(body.to || '').toLowerCase();
        let updated = 0;
        tags = tags.map((t) => { if (t.label === from) { updated++; return { ...t, label: to }; } return t; });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ to, updated, added: 1, removed: updated }) });
      });
      await page.route('**/v1/tags/merge', (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        writeLog.push({ op: 'merge', ...body });
        const sources = new Set((body.sources || []).map((x) => String(x).toLowerCase()));
        const to = String(body.to || '').toLowerCase();
        let removed = 0;
        tags = tags.map((t) => { if (sources.has(t.label)) { removed++; return { ...t, label: to }; } return t; });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ to, updated: removed, added: 1, removed }) });
      });
      await page.route('**/v1/tags/bulk', (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        const label = String(body.label || '').toLowerCase();
        writeLog.push({ op: 'bulk', label, count: (body.track_ids || []).length });
        for (const id of (body.track_ids || [])) {
          tags.push({ id: `b-${id}-${label}`, uri: `https://musicbrainz.org/recording/${id}`, label, created_at: 20, synced_at: 20 });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label, added: (body.track_ids || []).length, already: 0, pending: 0, skipped_no_identity: 0 }) });
      });
      await page.route('**/v1/tags**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname !== '/v1/tags') return route.fallback();
        const m = route.request().method();
        if (m === 'GET') {
          const trackId = url.searchParams.get('track_id');
          const albumId = url.searchParams.get('album_id');
          const artistId = url.searchParams.get('artist_id');
          const uri = url.searchParams.get('uri');
          const wantUri = trackId ? fx.SONG : albumId ? 'album:7' : artistId ? 'artist:11' : uri;
          const out = wantUri ? tags.filter((t) => t.uri === wantUri) : tags;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: wantUri, tags: out, homeserver: null }) });
        }
        if (m === 'PUT') {
          const body = JSON.parse(route.request().postData() || '{}');
          const label = String(body.label || '').toLowerCase();
          const wantUri = body.track_id ? fx.SONG : body.album_id ? 'album:7' : body.artist_id ? 'artist:11' : body.uri;
          writeLog.push({ op: 'put', label, uri: wantUri });
          tags.push({ id: `t-${tags.length + 1}`, uri: wantUri, label, created_at: 30, synced_at: 30 });
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: wantUri, label, tagged: true, synced: true, pending: false }) });
        }
        if (m === 'DELETE') {
          const lbl = String(url.searchParams.get('label') || '').toLowerCase();
          const trackId = url.searchParams.get('track_id');
          const wantUri = trackId ? fx.SONG : url.searchParams.get('uri');
          writeLog.push({ op: 'del', label: lbl, uri: wantUri });
          tags = tags.filter((t) => !(t.label === lbl && (!wantUri || t.uri === wantUri)));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: wantUri || '', label: lbl, tagged: false }) });
        }
        return route.fallback();
      });

      // Open Now playing -> Tags sheet; verify D1 notice shown BEFORE first tag AND zero writes until tap
      await fx.go(page, '/genres');
      await page.waitForSelector('#np .np-art');
      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await page.evaluate((m) => {
        const btn = document.querySelector(m ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]') || document.querySelector('[data-npsheet="tags"]') || document.querySelector('[data-npsheet="more"]');
        if (btn) btn.click();
      }, phone);
      await page.waitForSelector('#nptagsugg .tag-sugg');

      check(writeLog.length === 0, `${at}: nothing tagged without a tap`);
      check(await page.$('.tag-d1') !== null, `${at}: D1 first-tag public notice visible before first tag`);
      const order = await page.$$eval('#nptagsugg .tag-sugg-group', (gs) => gs.map((g) => g.dataset.torigin));
      check(order.join(',') === 'mine,following,genre', `${at}: suggestion order mine -> following -> genre (${order.join(',')})`);
      if (phone) {
        const box = await page.locator('#nptagsugg .tag-sugg').first().boundingBox();
        check(box && box.height >= 40, `${at}: suggestion chip tap height >= 40px (${box && box.height})`);
      }

      // One tap on "hypnotic" adds it immediately and hides D1 notice afterwards
      await page.click('#nptagsugg [data-tsugg="hypnotic"]');
      await page.waitForSelector('[data-np-tag="hypnotic"]');
      check(writeLog.some((w) => w.op === 'put' && w.label === 'hypnotic'), `${at}: one tap wrote tag #hypnotic`);
      check(await page.$('.tag-d1') === null, `${at}: D1 public notice shows once and hides after first tag`);

      // Remove tag with X button in Now playing
      await page.click('[data-nptagrm="hypnotic"]');
      await page.waitForFunction(() => !document.querySelector('[data-np-tag="hypnotic"]'));
      check(writeLog.some((w) => w.op === 'del' && w.label === 'hypnotic'), `${at}: X button removed tag via DELETE /tags`);
      await page.keyboard.press('Escape');

      // Song row menu -> Tag… -> one-tap suggestion
      await fx.go(page, '/tracks');
      await page.waitForSelector('#tracklist .track');
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, `${at}: song row menu offers Tag…`);
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-tsugg="late night"]');
      await page.click('.tagdialog [data-tsugg="late night"]');
      await page.waitForSelector('.tagdialog [data-tdopen="late night"]');
      await page.click('#tdclose');

      // Album page #imore -> Tag…
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('#imore');
      await page.click('#imore');
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, `${at}: album #imore offers Tag…`);
      await page.keyboard.press('Escape');

      // Artist page #imore -> Tag…
      await fx.go(page, '/artist/lib-11');
      await page.waitForSelector('#imore');
      await page.click('#imore');
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, `${at}: artist #imore offers Tag…`);
      await page.keyboard.press('Escape');

      // Multi-select several songs (on album /album/lib-7 with 2 songs) -> Tag… dialog
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('[data-selstart]');
      await page.click('[data-selstart]');
      await page.click('.selbar [data-sel="all"]');
      await page.click('.selbar [data-sel="tag"]');
      await page.waitForSelector('.tagdialog #tdinput');
      await page.fill('#tdinput', 'warm');
      await page.click('#tdadd');
      await page.waitForFunction(() => !document.querySelector('.tagdialog') && !document.querySelector('.selbar'));
      check(writeLog.some((w) => w.op === 'bulk' && w.label === 'warm' && w.count === 2), `${at}: multi-select bulk tagged 2 songs`);

      // Genres -> Manage tags -> /tags page: failed rename preserves old tag; succeeding rename + merge + remove work
      await fx.go(page, '/genres');
      await page.waitForSelector('#openmytags');
      await page.click('#openmytags');
      await page.waitForSelector('#yourtags [data-ytrow="acid"]');

      failNextRename = true;
      await page.click('[data-ytrename="acid"]');
      await page.waitForSelector('dialog .input');
      await page.fill('dialog .input', 'acid-2');
      await page.click('dialog .btn.primary');
      await page.waitForTimeout(200);
      check(await page.$('[data-ytrow="acid"]') !== null, `${at}: failed rename leaves old tag untouched on /tags`);

      // Merge "acid" + "warm" -> "rave"
      await page.check('[data-ytpick="acid"]');
      await page.check('[data-ytpick="warm"]');
      await page.click('#ytmerge');
      await page.waitForSelector('dialog .input');
      await page.fill('dialog .input', 'rave');
      await page.click('dialog .btn.primary');
      await page.waitForSelector('[data-ytrow="rave"]');
      check(await page.$('[data-ytrow="acid"]') === null && await page.$('[data-ytrow="warm"]') === null, `${at}: merged tags replaced by #rave`);

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(!overflow, `${at}: no horizontal overflow on /tags`);

      // Remove #rave
      await page.click('[data-ytdel="rave"]');
      await page.waitForSelector('dialog .btn.danger');
      await page.click('dialog .btn.danger');
      await page.waitForFunction(() => !document.querySelector('[data-ytrow="rave"]'));

      await context.close();
    }

    // 2. Listener: sees Tag… in song menu + Now playing Tags + /tags homeserver tags without touching owner
    {
      let hsPut = 0;
      const { context, page } = await fx.create(browser, 1280, {
        role: 'listener',
        zone: 'kitchen',
        tracks: [fx.track],
        fixtures: {
          '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null } },
          '/zones': { body: zones },
          '/outputs': { body: outputs },
          '/zones/kitchen/queue': { body: zones[0].queue },
          '/tags/suggestions': { body: { mine: [{ label: 'my-vibe', origin: 'mine', count: 1, by: [] }], following: [], genres: [] } },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      await page.route('**/v1/tags**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/v1/tags/suggestions') return route.fallback();
        const m = route.request().method();
        if (m === 'PUT') {
          hsPut++;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, label: 'my-vibe', tagged: true, synced: true, pending: false }) });
        }
        if (m === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: null, tags: hsPut ? [{ id: 'l1', uri: fx.SONG, label: 'my-vibe', created_at: 1, synced_at: 1 }] : [], homeserver: { connected: true, lost: false, pending: 0, stale: false } }) });
        }
        return route.fallback();
      });

      await fx.go(page, '/tracks');
      await page.waitForSelector('#tracklist .track');
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, 'listener: song row menu offers Tag…');
      await page.keyboard.press('Escape');

      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await page.click('.np-sheet-tabs [data-npsheet="tags"]');
      await page.waitForSelector('#nptagsugg [data-tsugg="my-vibe"]');
      await page.click('#nptagsugg [data-tsugg="my-vibe"]');
      await page.waitForSelector('[data-np-tag="my-vibe"]');
      check(hsPut === 1, 'listener: one-tap in Now playing tags on own homeserver');

      await fx.go(page, '/tags');
      await page.waitForSelector('[data-ytrow="my-vibe"]');
      await page.click('[data-ytopen="my-vibe"]');
      await page.waitForFunction(() => location.pathname === '/tag/my-vibe');
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : 'All Phase 2 tagging-one-tap checks passed');
  process.exit(failed ? 1 : 0);
})();
