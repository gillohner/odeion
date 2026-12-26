// A Smart collection's Play and Shuffle, and a shared collection's Play, spin while the music
// starts, as every page's Play does. Before, they were missing from the presses the player bar
// watches (12-player-bar.js), so on those pages nothing showed the press was taken until the music
// came (the bar's "Starting on This browser…" alone), while Bookmarks, a genre, an album or a
// collection spun the button pressed.
//   * a Smart collection of six songs: Play spins, and Shuffle spins;
//   * someone's shared collection of six songs in your library: Play spins (it has no Shuffle);
//   * Bookmarks and a genre, the same (they already did: kept as the same check);
//   * the press spins only the button pressed (not its neighbour).
//   * a shared collection whose library songs are read one by one before they play (a big one, a
//     slow node: past the 1.5 s a press lasts), on a node zone and on This browser: Play spins at
//     once while they are read, and still after the start goes; a read that fails ends the spin
//     (the error said, nothing queued, the bar not left "Starting"), and one never answered on This
//     browser ends in 20 s. Before, nothing spun.
//   * a song read after the wait ended starts nothing (before, the songs replaced the queue after the 20 s
//     had said it failed), and a switch of zone while This browser's songs are read leaves them on
//     This browser (before, they went to the zone switched to); reads that keep coming in for more than
//     20 s together are not cut.
//   * the bar says "Starting" right after the press (not only once the start went), and a read never
//     answered keeps the wait on at 15 s, ended by about 20 s;
//   * on This browser, the old queue's next song starting by itself while the songs are read (its
//     song ended) leaves Play spinning and the bar "Starting", and the press carries over to the
//     start (before, that song's start ended the wait: nothing spun from then on);
//   * Shuffle on a page whose songs are read first (an album's) names no song under "Starting on…" (a
//     random one starts; before, the first song's name), then the one that starts. A collection's page
//     knows its library songs: Shuffle asks for none of them and names the one that starts at once.
// At 1280, 1024 and 768 px, and the phone shell at 412 and 360 px. Isolated API fixtures; no node needed.
//   node tools/ui-head-play-spins.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'head-play-spins-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
// A mono WAV (8 kHz) of `sec` seconds, for This browser's real audio
const wav = (sec) => { const rate = 8000, n = Math.round(rate * sec), b = Buffer.alloc(44 + n * 2); b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; };

const tracks = Array.from({ length: 6 }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, canonical: `https://example.com/song/${i + 1}` }));
const smart = (ts) => ({ '/smart/s1/tracks': { body: { playlist: { id: 's1', name: 'Mix', rules: [], matches: 'all' }, tracks: ts, matched: ts.length } } });
const favs = (ts) => ({ '/favourites': { body: { uris: ts.map((t) => `track:${t.id}`), tracks: ts, albums: [], artists: [], other: [] } } });
const KEY = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o'; const ID = '0035WKVKQDHSM';
const shared = (ts) => ({
  [`/shared/${KEY}/playlists/${ID}`]: { body: {
    summary: { id: ID, name: 'Night drives', items: ts.length, link: 'https://example.com/night-drives', description: '' },
    entries: ts.map((t) => ({ kind: 'track', uri: t.canonical })),
    play_from: { order: { order: ['library'], services: [] }, own_order: false, items: ts.map((t, i) => ({ index: i, uri: t.canonical, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) },
  } },
  // (its library songs are read one by one before they play)
  ...Object.fromEntries(ts.map((t) => [`/library/tracks/${t.id}`, { body: t }])),
});
const genre = (ts) => ({ '/library/genres/5': { body: { genre: { id: 5, name: 'Jazz', albums: 1, tracks: ts.length }, albums: [], tracks: ts } } });

const PAGES = [
  ['the Smart collection', '/smart/s1', '#smplay', '#smshuffle', smart],
  ['Bookmarks', '/favourites', '#favplay', '#favshuffle', favs],
  ['the genre', '/genre/5', '#gplay', '#gshuffle', genre],
  ['the shared collection', `/shared/${KEY}/${ID}`, '#shplay', null, shared],
];

// Every element that took the `starting` class, by id, from the page's first paint (a start can
// be quick: polling could miss it)
const watchSpins = () => {
  window.__spins = [];
  const start = () => new MutationObserver((ms) => {
    for (const m of ms) if (m.target.classList && m.target.classList.contains('starting') && !(m.oldValue || '').split(/\s+/).includes('starting')) window.__spins.push(m.target.id || m.target.getAttribute('aria-label') || m.target.className);
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360]) {
      for (const [what, route, play, shuffle, fixtures] of PAGES) {
        for (const pressed of [play, shuffle].filter(Boolean)) {
          const other = pressed === play ? shuffle : play;
          const at = `${width} ${what} ${pressed === play ? 'Play' : 'Shuffle'}`;
          const { page, context, state } = await fx.create(browser, width, { tracks, mobile: width < 600, fixtures: fixtures(tracks) });
          try {
            await page.addInitScript(watchSpins);
            await fx.go(page, route);
            const found = await page.locator(pressed).waitFor({ timeout: 5000 }).then(() => true, () => false);
            check(found, `${at}: the button is there`);
            if (!found) continue;
            await page.evaluate(() => { window.__spins = []; });
            await page.click(pressed);
            const spun = await page.waitForFunction((id) => window.__spins.includes(id), pressed.slice(1), { timeout: 2000 }).then(() => true, () => false);
            if (width === 1280 && pressed === play) await page.screenshot({ path: path.join(SHOTS, `${what.replace(/\W+/g, '-')}-${width}.png`) });
            check(spun, `${at}: it spins while the music starts (${JSON.stringify(await page.evaluate(() => window.__spins))})`);
            if (other) check(!(await page.evaluate((id) => window.__spins.includes(id), other.slice(1))), `${at}: only the button pressed spins, not ${other}`);
            await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length > 0, null, { timeout: 3000 }).catch(() => {});
            const n = await page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length; } catch { return -1; } });
            check(n === tracks.length, `${at}: the ${tracks.length} songs are queued (${n})`);
            check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
      }
    }
    // The shared collection's songs read slowly (900 ms each, four at a time: about 1.8 s for six)
    const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
    const kitchenOut = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];
    for (const width of [1280, 768, 412]) {
      for (const [where, zone, failing] of [['a node zone', 'kitchen', false], ['This browser', 'browser', false], ['a node zone', 'kitchen', true], ['This browser', 'browser', true]]) {
        const at = `${width} slow reads, ${where}${failing ? ', one read fails' : ''}`;
        const fixtures = shared(tracks);
        if (failing) fixtures['/library/tracks/4'] = { status: 500, body: { error: 'The library is busy' } };
        if (zone === 'kitchen') Object.assign(fixtures, { '/zones': { body: [kitchen] }, '/outputs': { body: kitchenOut }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } } });
        const { page, context, state } = await fx.create(browser, width, { tracks, mobile: width < 600, zone, fixtures, delay: (v) => (/^\/library\/tracks\/\d+$/.test(v) ? 900 : 0) });
        // (the node's events name the zone too, or the app falls back to This browser)
        if (zone === 'kitchen') await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] })); });
        try {
          await page.addInitScript(watchSpins);
          await fx.go(page, `/shared/${KEY}/${ID}`);
          const found = await page.locator('#shplay').waitFor({ timeout: 5000 }).then(() => true, () => false);
          check(found, `${at}: Play is there`);
          if (!found) continue;
          if (zone === 'kitchen') await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          await page.evaluate(() => { window.__spins = []; });
          const t0 = Date.now(); const reads = () => state.hits.filter((h) => /^\/library\/tracks\/\d+$/.test(h.v) && h.at >= t0).length;
          const queued = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/queue' && h.at >= t0);
          await page.click('#shplay');
          const early = await page.waitForFunction(() => window.__spins.includes('shplay'), null, { timeout: 700 }).then(() => true, () => false);
          check(early && reads() > 0 && !queued().length, `${at}: Play spins at once, while its songs are read (${Date.now() - t0} ms, ${reads()} read, ${queued().length} queued)`);
          check(await page.locator('.player .np-wait').count() === 1 && !queued().length, `${at}: the bar says it is starting while the songs are read`);
          if (width === 1280 && !failing) await page.screenshot({ path: path.join(SHOTS, `slow-reads-${zone}-${width}.png`) });
          if (failing) {
            const toast = await page.locator('.toast', { hasText: 'The library is busy' }).first().waitFor({ timeout: 4000 }).then(() => true, () => false);
            check(toast, `${at}: the error is said`);
            await page.waitForTimeout(2200); // every read answered
            check(!(await page.locator('#shplay').evaluate((b) => b.classList.contains('starting'))), `${at}: the spin ends`);
            check(!queued().length && !(await page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length; } catch { return 0; } })), `${at}: nothing is queued`);
            check(!(await page.locator('.player .np-wait').count()), `${at}: the bar is not left "Starting"`);
          } else {
            const went = zone === 'kitchen'
              ? await (async () => { for (let k = 0; k < 80 && !queued().length; k++) await page.waitForTimeout(50); return queued().length > 0; })()
              : await page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, tracks.length, { timeout: 4000 }).then(() => true, () => false);
            check(went && Date.now() - t0 > 1500, `${at}: the start goes once the songs are in (${Date.now() - t0} ms)`);
            if (zone === 'kitchen') { const ids = (() => { try { return JSON.parse(queued()[0].body).track_ids; } catch { return null; } })(); check(Array.isArray(ids) && ids.length === tracks.length, `${at}: the six songs are sent (${JSON.stringify(ids)})`); }
            await page.waitForTimeout(150);
            check(await page.locator('#shplay').evaluate((b) => b.classList.contains('starting')), `${at}: Play still spins after the start goes, past the press's 1.5 s`);
            check(await page.locator('.player .np-wait').count() === 1, `${at}: the bar says it is starting`);
          }
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
    }
    // This browser, one song's read never answered: the wait doesn't spin on for good, it ends in its 20 s
    {
      const at = '1280 This browser, a read never answered';
      const { page, context, state } = await fx.create(browser, 1280, { tracks, zone: 'browser', fixtures: shared(tracks), delay: (v) => (v === '/library/tracks/3' ? 40000 : /^\/library\/tracks\/\d+$/.test(v) ? 300 : 0) });
      try {
        await page.addInitScript(watchSpins);
        await fx.go(page, `/shared/${KEY}/${ID}`);
        await page.locator('#shplay').waitFor({ timeout: 5000 });
        await page.click('#shplay');
        const t0 = Date.now();
        check(await page.waitForFunction(() => window.__spins.includes('shplay'), null, { timeout: 700 }).then(() => true, () => false), `${at}: Play spins while its songs are read`);
        await page.waitForTimeout(Math.max(0, 15000 - (Date.now() - t0)));
        const on = await page.evaluate(() => ({ spin: document.querySelector('#shplay').classList.contains('starting'), wait: !!document.querySelector('.player .np-wait') }));
        check(on.spin && on.wait, `${at}: at 15 s Play still spins and the bar still says "Starting" (${JSON.stringify(on)})`);
        const ended = await page.waitForFunction(() => !document.querySelector('#shplay').classList.contains('starting') && !document.querySelector('.player .np-wait'), null, { timeout: Math.max(1000, 23000 - (Date.now() - t0)) }).then(() => true, () => false);
        check(ended, `${at}: the spin and "Starting" end within about 20 s (${Date.now() - t0} ms)`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // This browser, one read answers only at 25 s (the others at once): the wait ends when none has
    // answered for 20 s, and that song, in at 25 s, starts nothing
    {
      const at = '1280 This browser, a read answers at 25 s';
      const { page, context, state } = await fx.create(browser, 1280, { tracks, zone: 'browser', fixtures: shared(tracks), delay: (v) => (v === '/library/tracks/3' ? 25000 : /^\/library\/tracks\/\d+$/.test(v) ? 300 : 0) });
      try {
        await fx.go(page, `/shared/${KEY}/${ID}`);
        await page.locator('#shplay').waitFor({ timeout: 5000 });
        const t0 = Date.now();
        await page.click('#shplay');
        const ended = await page.waitForFunction(() => !document.querySelector('#shplay').classList.contains('starting') && !document.querySelector('.player .np-wait'), null, { timeout: 24000 }).then(() => true, () => false);
        check(ended && Date.now() - t0 >= 19000, `${at}: the spin and "Starting" end about 20 s after the last answer (${Date.now() - t0} ms)`);
        await page.waitForTimeout(Math.max(0, 28500 - (Date.now() - t0)));
        const late = await page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length; } catch { return -1; } });
        check(late === 0, `${at}: the song read after the wait ended starts nothing (${late} queued)`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // This browser, a collection whose reads keep coming in but take longer than 20 s together (8 s
    // each, four at a time: in at 8, 16 and 24 s): it is not cut, the songs play once all are in
    {
      const at = '1280 This browser, the reads take 24 s, each in within 8 s';
      const ten = Array.from({ length: 10 }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, canonical: `https://example.com/song/${i + 1}` }));
      const { page, context, state } = await fx.create(browser, 1280, { tracks: ten, zone: 'browser', fixtures: shared(ten), delay: (v) => (/^\/library\/tracks\/\d+$/.test(v) ? 8000 : 0) });
      try {
        await fx.go(page, `/shared/${KEY}/${ID}`);
        await page.locator('#shplay').waitFor({ timeout: 5000 });
        const t0 = Date.now();
        await page.click('#shplay');
        const went = await page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, ten.length, { timeout: 32000 }).then(() => true, () => false);
        check(went && Date.now() - t0 >= 23000, `${at}: all ten songs are queued once read (${Date.now() - t0} ms)`);
        check(!(await page.locator('.toast', { hasText: 'did not' }).count()), `${at}: no "did not load / start" said`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // This browser, the zone switched to Kitchen while the songs are read: they still play here
    {
      const at = '1280 This browser, switched to Kitchen during the reads';
      const fixtures = { ...shared(tracks), '/zones': { body: [kitchen] }, '/outputs': { body: kitchenOut }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } } };
      const { page, context, state } = await fx.create(browser, 1280, { tracks, zone: 'browser', fixtures, delay: (v) => (/^\/library\/tracks\/\d+$/.test(v) ? 900 : 0) });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] })); });
      try {
        await fx.go(page, `/shared/${KEY}/${ID}`);
        await page.locator('#shplay').waitFor({ timeout: 5000 });
        const t0 = Date.now();
        await page.click('#shplay');
        await page.click('#zonebtn'); await page.locator('#zonepop [data-zone="kitchen"]').click({ timeout: 3000 });
        const switched = await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'kitchen', null, { timeout: 2000 }).then(() => true, () => false);
        check(switched && Date.now() - t0 < 1500, `${at}: Kitchen picked while the songs are read (${Date.now() - t0} ms)`);
        const here = await page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, tracks.length, { timeout: 5000 }).then(() => true, () => false);
        await page.waitForTimeout(300);
        const sent = state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).length;
        check(here && !sent, `${at}: the six songs play on This browser, none sent to Kitchen (${sent} sent)`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // This browser playing an old queue (a 1 s song, then a long one) when the shared collection's
    // Play is pressed; its songs are read slowly (1.5 s each: about 3 s for six), so the old queue's
    // next song starts by itself meanwhile. The wait stays: Play spins on and the bar says "Starting"
    // with the collection's first song, and once the songs are in the start's own wait spins the same
    // Play (the collection's file is held until that is checked, so its start shows)
    for (const width of [1280, 768]) {
      for (let n = 1; ; n++) {
        const at = `${width} This browser, the old queue's next song starts during the reads`;
        const old = [101, 102].map((id) => ({ ...fx.track, id, title: `Old ${id - 100}`, canonical: `https://example.com/old/${id}` }));
        const fixtures = { ...shared(tracks), ...Object.fromEntries(old.map((t) => [`/library/tracks/${t.id}`, { body: t }])) };
        const { page, context, state } = await fx.create(browser, width, { tracks: [...tracks, ...old], zone: 'browser', fixtures, realAudio: true, delay: (v) => (/^\/library\/tracks\/[1-6]$/.test(v) ? 1500 : 0) });
        const short = wav(1); const long = wav(20);
        // (the collection's files are held until the checks of its start are done: `release`)
        let release = () => {}; const held = new Promise((res) => { release = res; }); let asked = 0;
        await page.route(/\/v1\/library\/tracks\/\d+\/file/, async (r) => {
          const id = Number(/tracks\/(\d+)\/file/.exec(r.request().url())[1]);
          if (id <= 6) { asked++; await held; }
          const b = id === 101 ? short : long;
          return r.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'content-length': String(b.length) }, body: b }).catch(() => {});
        });
        let again = false;
        try {
          await page.addInitScript(watchSpins);
          await fx.go(page, `/shared/${KEY}/${ID}`);
          await page.locator('#shplay').waitFor({ timeout: 5000 });
          await page.evaluate(() => pmPlayer.play([{ uri: 'track:101', title: 'Old 1' }, { uri: 'track:102', title: 'Old 2' }]));
          await page.waitForFunction(() => !document.querySelector('audio').paused && document.querySelector('audio').currentTime > 0, null, { timeout: 5000 });
          await page.evaluate(() => { window.__spins = []; });
          const t0 = Date.now(); const reads = () => state.hits.filter((h) => /^\/library\/tracks\/[1-6]$/.test(h.v) && h.at >= t0).length;
          await page.click('#shplay');
          // (Old 2 playing, before the reads are all in: a slow runner whose Old 1 ended late tries again.
          // Its place in the old queue says so, not its address: a song read ahead plays from a blob:)
          const old2 = await page.waitForFunction(() => pmPlayer.now().index === 1 && pmPlayer.queue()[1].uri === 'track:102' && /\/tracks\/102\/file|^blob:/.test(document.querySelector('audio').getAttribute('src') || '') && !document.querySelector('audio').paused && document.querySelector('audio').currentTime > 0, null, { timeout: 4000 }).then(() => true, () => false);
          const mid = await page.evaluate(() => ({ spin: document.querySelector('#shplay').classList.contains('starting'), wait: document.querySelector('.player .np-wait')?.textContent.trim() || null, sub: document.querySelector('#np .np-sub')?.textContent.trim() || '' }));
          const early = !asked;
          if (!old2 || !early) { if (n < 3) { again = true; continue; } }
          check(old2 && early, `${at}: Old 2 plays while the songs are still read (${Date.now() - t0} ms, ${reads()} read, collection ${early ? 'not started yet' : 'started'})`);
          if (width === 1280) await page.screenshot({ path: path.join(SHOTS, `old-queue-next-${width}.png`) });
          check(mid.spin, `${at}: Play still spins once Old 2 started by itself (${JSON.stringify(mid)})`);
          check(/^Starting on This browser/.test(mid.wait || '') && mid.sub === tracks[0].title, `${at}: the bar still says it is starting the collection (${JSON.stringify(mid)})`);
          // (the start went: the collection's first file is asked for)
          let went = false; for (let k = 0; k < 120 && !went; k++) { went = asked > 0; if (!went) await page.waitForTimeout(50); }
          check(went, `${at}: the collection starts once its songs are read (${Date.now() - t0} ms)`);
          await page.waitForTimeout(300);
          const after = await page.evaluate(() => ({ spin: document.querySelector('#shplay').classList.contains('starting'), wait: !!document.querySelector('.player .np-wait'), src: document.querySelector('audio').getAttribute('src') || '' }));
          check(after.spin && after.wait && /\/tracks\/1\/file/.test(after.src), `${at}: the start's own wait spins the same Play (${JSON.stringify(after)})`);
          release();
          const done = await page.waitForFunction(() => !document.querySelector('#shplay').classList.contains('starting') && !document.querySelector('.player .np-wait') && /\/tracks\/1\/file/.test(document.querySelector('audio').getAttribute('src') || ''), null, { timeout: 8000 }).then(() => true, () => false);
          check(done, `${at}: the spin and "Starting" end once the collection plays`);
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
        } finally { release(); await context.close(); }
        if (!again) break;
      }
    }
    // Shuffle on an album's page whose songs are read before they play (its rows carry no artists, so the page
    // doesn't know its songs yet; the answers wait for the checks): the bar names no song under "Starting on…",
    // then the one that starts. A collection's page knows its library songs: Shuffle asks for none of them, and the
    // bar names the song that starts at once. (The random number is set so that the second song starts: the first
    // of the list named in its place shows)
    const songRead = /\/v1\/library\/tracks\/\d+(\?|$)/;
    for (const known of [false, true]) {
      for (const [where, zone] of [['This browser', 'browser'], ['a node zone', 'kitchen']]) {
        const at = `1280 Shuffle, the songs ${known ? 'known' : 'read first'}, ${where}`;
        const load = fx.held(); const answers = fx.held(); const button = known ? '#plshuffle' : '#ishuffle';
        const fixtures = { ...fx.twoSongs };
        if (zone === 'kitchen') Object.assign(fixtures, { '/zones': { body: [kitchen] }, '/outputs': { body: kitchenOut }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } }, '/zones/kitchen/load': { body: kitchen } });
        const { page, context, state } = await fx.create(browser, 1280, { tracks: [fx.track, fx.track2], zone, fixtures, delay: (v) => (v === '/zones/kitchen/load' ? load.wait : 0) });
        if (zone === 'kitchen') await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] })); });
        // (an album's page asks once for each song by itself, for its artists' names: a 404 ends that, and the song stays unknown)
        let pressed = false; let own = 0; const asked = [];
        await context.route(songRead, async (r) => {
          const id = Number(/tracks\/(\d+)/.exec(r.request().url())[1]);
          if (!pressed) return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `no track ${id}` }) });
          asked.push(id); if (!known) await answers.wait;
          return r.fulfill({ contentType: 'application/json', body: JSON.stringify(id === 2 ? fx.track2 : fx.track) }).catch(() => {});
        });
        page.on('requestfinished', (q) => { if (songRead.test(q.url())) own++; });
        const until = async (f) => { for (let k = 0; k < 100; k++) { if (await f()) return true; await page.waitForTimeout(50); } return false; };
        const bar = () => page.evaluate(() => ({ wait: document.querySelector('#np .np-wait')?.textContent.trim() || null, sub: document.querySelector('#np .np-sub')?.textContent.trim() || '' }));
        // The song that starts, once the start went: the first of This browser's queue, or the one the zone is told
        const starts = async () => {
          if (zone === 'browser') return page.evaluate(() => (pmPlayer.queue().length === 2 ? pmPlayer.queue()[0].title : null));
          const sent = state.hits.find((h) => h.m === 'POST' && h.v === '/zones/kitchen/load'); if (!sent) return null;
          const q = JSON.parse(sent.body); return q.items.length === 2 && q.shuffle === true ? q.items[q.index].title : null;
        };
        try {
          await fx.go(page, known ? '/playlist/c1' : '/album/lib-7');
          const found = await page.locator(button).waitFor({ timeout: 5000 }).then(() => true, () => false);
          check(found, `${at}: Shuffle is there`);
          if (!found) continue;
          if (zone === 'kitchen') check(await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false), `${at}: the player bar is on Kitchen before Shuffle`);
          if (!known) await until(async () => own >= 2);
          await page.evaluate((n) => { Math.random = () => n; }, zone === 'browser' ? 0.1 : 0.9);
          pressed = true;
          await page.click(button);
          if (!known) {
            const reading = await until(async () => asked.length >= 2 && (await bar()).wait);
            const b = await bar();
            check(reading && !(await starts()), `${at}: the songs are read first and the bar says it is starting (${asked.length} asked, ${JSON.stringify(b)})`);
            check(b.wait && b.sub === '', `${at}: no song named under it while they are read (${JSON.stringify(b)})`);
            // (the start is on the zone the shuffle was pressed for)
            check((zone === 'kitchen' ? /^Starting on Kitchen/ : /^Starting on This browser/).test(b.wait || ''), `${at}: the bar says where it starts (${JSON.stringify(b.wait)})`);
            answers.go();
          }
          const went = await until(starts); const song = await starts();
          await until(async () => (await bar()).sub);
          const b = await bar();
          if (known) check(went && !asked.length, `${at}: it starts and asks for none of the page's songs (${asked.length} asked)`);
          check(went && song === fx.track2.title && b.sub === song && (zone === 'kitchen' ? /^Starting on Kitchen/ : /^Starting on This browser/).test(b.wait || ''), `${at}: the bar says where it starts and names the song that does (${song}; ${JSON.stringify(b)})`);
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
        } finally { answers.go(); load.go(); await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
