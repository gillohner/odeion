// Lyrics in Now playing (TASK-lyrics-1225):
//   * fetched only when the Lyrics sheet is opened (never on Queue or phone main Now playing);
//   * sends the full artist name without cutting at commas or `&`;
//   * distinguishes found lyrics, Instrumental, "No lyrics found for this song.", and
//     "Lyrics couldn't be loaded" with Try again (errors are never remembered as "none");
//   * backward/forward compatibility: older phone mode without `lyrics` capability hides the
//     Lyrics sheet and never hits 503; older node 404s render as "No lyrics found for this song.".
//   node tools/ui-lyrics.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'lyrics-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PHONE_INFO = {
  mode: 'phone',
  capabilities: ['search', 'items', 'sources', 'songs', 'lyrics'],
  name: 'This phone',
  api: 'v1',
  version: '0.2.4',
  offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 },
  zones: 0,
  outputs: 0,
  scanning: false,
};

const SONG_TYLER = {
  id: 101,
  uri: 'tidal:track:101',
  title: 'See You Again',
  artist: 'Tyler, The Creator',
  album: 'Flower Boy',
  duration_ms: 180000,
};
const SONG_INST = {
  id: 102,
  uri: 'tidal:track:102',
  title: 'Trip to Ireland',
  artist: 'Dr. Peacock',
  album: 'Frenchcore',
  duration_ms: 220000,
};
const SONG_NONE = {
  id: 103,
  uri: 'tidal:track:103',
  title: 'Trip to the Middle Ages',
  artist: 'Dr. Peacock',
  album: 'Frenchcore',
  duration_ms: 210000,
};
const SONG_ERR = {
  id: 104,
  uri: 'tidal:track:104',
  title: 'Flaky Song',
  artist: 'Earth, Wind & Fire',
  album: 'Greatest',
  duration_ms: 195234.7,
};

async function setupPhonePage(browser, info, lyricsHandler) {
  const queue = [SONG_TYLER, SONG_INST, SONG_NONE, SONG_ERR];
  const run = await fx.create(browser, 412, { mobile: true });
  await run.page.setViewportSize({ width: 412, height: 915 });
  run.lyricsCalls = [];
  await run.context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const v = u.pathname.slice(3);
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (v === '/info') return json(info);
    if (v === '/me') return json({ role: 'owner', zones: [] });
    if (v === '/zones') return json([]);
    if (v === '/sources') return json([]);
    if (v === '/play-order') return json({ order: ['tidal', 'qobuz'], services: [] });
    if (v === '/offline') return json({ offline: false, device_id: null, synced_at: null, bytes: 0, queued: 0, tracks: [], albums: [], playlists: [], favourites: { track_ids: [] } });
    if (v === '/lyrics') {
      run.lyricsCalls.push(u.search);
      return lyricsHandler(u, json);
    }
    if (/^\/sources\/tidal\/stream\//.test(v)) {
      return route.fulfill({ status: 200, contentType: 'audio/wav', body: Buffer.from('UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=', 'base64') });
    }
    if (v === '/search') return route.fulfill({ contentType: 'application/x-ndjson', body: '' });
    return json({ error: 'not available' }, 503);
  });
  await run.context.addInitScript(() => {
    localStorage.setItem('pm.zone', 'browser');
    window.pmDesktop = { platform: 'android', version: '0.2.4' };
  });
  run.queue = queue;
  return run;
}

const playQueue = async (page, queue) => {
  await page.evaluate((q) => window.pmPlayer.play(q), queue);
  await sleep(200);
};

(async () => {
  const browser = await chromium.launch();

  // 1. Phone mode: on-demand loading, full artist name, found / instrumental / none / error + retry
  {
    let errAttempts = 0;
    const run = await setupPhonePage(browser, PHONE_INFO, (u, json) => {
      const title = u.searchParams.get('title');
      if (title === 'See You Again') {
        return json({
          track_id: 0,
          source: 'lrclib',
          synced: true,
          text: '[00:01.00]Okay, okay, okay, okay\n[00:03.00]You live in my dream state',
          lines: [
            { ms: 1000, text: 'Okay, okay, okay, okay' },
            { ms: 3000, text: 'You live in my dream state' },
          ],
        });
      }
      if (title === 'Trip to Ireland') {
        return json({ error: 'Instrumental', instrumental: true, source: 'lrclib' }, 404);
      }
      if (title === 'Trip to the Middle Ages') {
        return json({ error: 'No lyrics found for this song' }, 404);
      }
      if (title === 'Flaky Song') {
        errAttempts += 1;
        if (errAttempts <= 2) {
          return json({ error: 'LRCLIB unavailable' }, 502);
        }
        return json({
          track_id: 0,
          source: 'lrclib',
          synced: false,
          text: 'Do you remember\nThe 21st night',
          lines: [
            { text: 'Do you remember' },
            { text: 'The 21st night' },
          ],
        });
      }
      return json({ error: 'No lyrics found for this song' }, 404);
    });

    const p = run.page;
    await fx.go(p, '/');
    await p.waitForSelector('#np');
    await sleep(400);
    await playQueue(p, run.queue);

    // Open Now playing on phone (no sheet open): must NOT fetch lyrics yet
    await p.click('#np');
    await p.waitForSelector('#nowplaying:not([hidden]) .np-dock [data-npsheet="lyrics"]');
    await sleep(300);
    check(run.lyricsCalls.length === 0, `412 phone: Now playing main screen fetches 0 lyrics (got ${run.lyricsCalls.length})`);

    // Open Lyrics sheet -> fetches once with full artist "Tyler, The Creator"
    await p.click('.np-dock [data-npsheet="lyrics"]');
    await p.waitForSelector('.np-bsheet:not([hidden]) #nplyrics:not([hidden]) .lyric-line');
    await sleep(300);
    const firstQuery = new URLSearchParams(run.lyricsCalls[0] || '');
    check(
      run.lyricsCalls.length === 1 &&
        firstQuery.get('artist') === 'Tyler, The Creator' &&
        firstQuery.get('title') === 'See You Again' &&
        firstQuery.get('album') === 'Flower Boy' &&
        firstQuery.get('duration_ms') === '180000',
      `412 phone: Lyrics sheet sends full artist and metadata (${run.lyricsCalls[0]})`,
    );
    const foundText = await p.locator('#nplyrics').innerText();
    check(/LRCLIB/.test(foundText) && /dream state/.test(foundText), '412 phone: found lyrics show text and LRCLIB credit');
    await p.screenshot({ path: path.join(SHOTS, 'found.png') });
    await fx.cleanCopy(p);

    // Next -> Instrumental
    await p.click('.np-bsheet .np-strip [data-npt="toggle"]').catch(() => {});
    await p.click('#npgrab');
    await sleep(300);
    await p.click('.np-transport [data-npt="next"]');
    await sleep(300);
    await p.click('.np-dock [data-npsheet="lyrics"]');
    await p.waitForSelector('#nplyricsinst:not([hidden])');
    const instText = (await p.locator('#nplyricsinst').innerText()).trim();
    check(instText === 'Instrumental', `412 phone: instrumental shows "Instrumental" (${JSON.stringify(instText)})`);
    check(await p.$eval('#nplyricsnone', (e) => e.hidden), '412 phone: #nplyricsnone hidden when instrumental');
    await p.screenshot({ path: path.join(SHOTS, 'instrumental.png') });

    // Next -> Not found ("none")
    await p.click('#npgrab');
    await sleep(300);
    await p.click('.np-transport [data-npt="next"]');
    await sleep(300);
    await p.click('.np-dock [data-npsheet="lyrics"]');
    await p.waitForSelector('#nplyricsnone:not([hidden])');
    const noneText = (await p.locator('#nplyricsnone').innerText()).trim();
    check(noneText === 'No lyrics found for this song.', `412 phone: not found shows "No lyrics found for this song." (${JSON.stringify(noneText)})`);
    const callsBeforeRepeat = run.lyricsCalls.length;
    await p.click('.np-stabs [data-npsheet="queue"]');
    await sleep(150);
    await p.click('.np-stabs [data-npsheet="lyrics"]');
    await p.waitForSelector('#nplyricsnone:not([hidden])');
    check(run.lyricsCalls.length === callsBeforeRepeat, '412 phone: "none" is remembered for the song');
    await p.screenshot({ path: path.join(SHOTS, 'none.png') });

    // Next -> Error ("Lyrics couldn't be loaded" + Try again), NOT remembered as none
    await p.click('#npgrab');
    await sleep(300);
    await p.click('.np-transport [data-npt="next"]');
    await sleep(300);
    await p.click('.np-dock [data-npsheet="lyrics"]');
    await p.waitForSelector('#nplyricsfail:not([hidden]) #nplyricsretry');
    const failBox = await p.locator('#nplyricsfail').innerText();
    const retryBox = await p.locator('#nplyricsretry').boundingBox();
    check(/Lyrics couldn't be loaded/.test(failBox) && retryBox && retryBox.height >= 44, `412 phone: error shows message and >=44px Try again (${JSON.stringify(failBox)}, h=${retryBox && retryBox.height})`);
    const errQuery = new URLSearchParams(run.lyricsCalls[run.lyricsCalls.length - 1] || '');
    check(errQuery.get('artist') === 'Earth, Wind & Fire' && errQuery.get('duration_ms') === '195235', `412 phone: full artist sent with & and integer duration_ms (${errQuery.get('artist')}, ${errQuery.get('duration_ms')})`);
    await p.screenshot({ path: path.join(SHOTS, 'error.png') });

    // A redraw (Play/Pause in sheet strip) while showing error keeps error and focus without re-fetching
    const callsOnErr = run.lyricsCalls.length;
    await p.click('.np-bsheet .np-strip [data-npt="toggle"]');
    await sleep(250);
    await p.waitForSelector('#nplyricsfail:not([hidden]) #nplyricsretry');
    check(run.lyricsCalls.length === callsOnErr, `412 phone: redraw on error makes 0 extra requests (${run.lyricsCalls.length} vs ${callsOnErr})`);

    // First Try again fails again -> stays on error, keeps focus on Try again, not cached as none
    await p.click('#nplyricsretry');
    await p.waitForSelector('#nplyricsfail:not([hidden]) #nplyricsretry');
    await sleep(200);
    check(
      await p.evaluate(() => document.activeElement && document.activeElement.id === 'nplyricsretry'),
      '412 phone: failed Try again keeps focus on #nplyricsretry',
    );

    // Second Try again succeeds -> lyrics appear
    await p.click('#nplyricsretry');
    await p.waitForSelector('#nplyrics:not([hidden]) .lyric-line');
    const recovered = await p.locator('#nplyrics').innerText();
    check(/21st night/.test(recovered), '412 phone: Try again recovers and renders lyrics');
    check(!run.state.errors.length, `412 phone: no page errors (${run.state.errors.join('; ')})`);
    await run.context.close();
  }

  // 1b. A lookup nobody answers ends in Try again (after 30 s; the page's own timer is made short here), and
  // Try again asks anew: a request that never ends doesn't keep "Looking for lyrics…" for good
  {
    let hang = true;
    const run = await setupPhonePage(browser, PHONE_INFO, (_u, json) => (hang ? new Promise(() => {}) : json({ track_id: 0, source: 'lrclib', synced: false, text: 'Found after all', lines: [{ text: 'Found after all' }] })));
    await run.context.addInitScript(() => { const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => { if (ms === 30000) { window.__cut = (window.__cut || 0) + 1; return st(f, 2500, ...a); } return st(f, ms, ...a); }; });
    const p = run.page;
    await fx.go(p, '/');
    await p.waitForSelector('#np');
    await sleep(400);
    await playQueue(p, run.queue);
    await p.click('#np');
    await p.click('.np-dock [data-npsheet="lyrics"]');
    await p.waitForSelector('#nplyricsload:not([hidden])');
    const cut = await p.waitForSelector('#nplyricsfail:not([hidden]) #nplyricsretry', { timeout: 6000 }).then(() => true, () => false);
    check(cut && await p.$eval('#nplyricsload', (e) => e.hidden), `412 phone: a lookup nobody answers ends in Try again (${cut}, cut ${await p.evaluate(() => window.__cut || 0)})`);
    hang = false;
    const again = cut && await p.click('#nplyricsretry').then(() => p.waitForSelector('#nplyrics:not([hidden]) .lyric-line', { timeout: 6000 })).then(() => true, () => false);
    check(again && run.lyricsCalls.length === 2, `412 phone: Try again asks anew and shows the lyrics (${again}, ${run.lyricsCalls.length} requests)`);
    check(!run.state.errors.length, `412 phone, no answer: no page errors (${run.state.errors.join('; ')})`);
    await run.context.close();
  }

  // 2. Older phone backend (no `lyrics` capability): Lyrics tab/dock button hidden, 0 requests
  {
    const oldInfo = { ...PHONE_INFO, capabilities: ['search', 'items', 'sources'] };
    const run = await setupPhonePage(browser, oldInfo, (_u, json) => json({ error: 'should not be called' }, 503));
    const p = run.page;
    await fx.go(p, '/');
    await p.waitForSelector('#np');
    await sleep(400);
    await playQueue(p, run.queue);
    await p.click('#np');
    await p.waitForSelector('#nowplaying:not([hidden]) .np-dock');
    await sleep(300);
    const hasLyricsBtn = await p.locator('#nowplaying [data-npsheet="lyrics"]').count();
    check(hasLyricsBtn === 0, `older phone: Lyrics button omitted without capability (count=${hasLyricsBtn})`);
    check(run.lyricsCalls.length === 0, 'older phone: zero /v1/lyrics requests');
    await run.context.close();
  }

  // 3. Desktop node: Now playing opens on Queue -> no lyrics request until Lyrics tab is clicked;
  //    older node 404 without `instrumental` shows "No lyrics found for this song."
  {
    let calls = 0;
    const zone = {
      id: 'z1',
      name: 'Desk',
      output: 'upnp:desk',
      transport: 'playing',
      queue: [{ id: 1, uri: 'track:1', title: 'Song 1', artist: 'Band' }],
      queue_index: 0,
      queue_version: 1,
      repeat: 'off',
      radio: false,
      error: null,
      acked: 1,
      sync: 'single',
      crossfade_ms: 0,
      volume: { percent: 30, muted: false },
      now_playing: { item: { id: 1, uri: 'track:1', title: 'Song 1', artist: 'Band', duration_ms: 150000 }, index: 0, position_ms: 1000, duration_ms: 150000 },
    };
    const { page, context, state } = await fx.create(browser, 1280, {
      fixtures: {
        '/zones': { body: [zone] },
        '/outputs': { body: [{ id: 'upnp:desk', name: 'Desk', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/z1/queue': { body: zone.queue },
      },
    });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => {
        let j; try { j = JSON.parse(m); } catch { return; }
        if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
      });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] }));
    });
    await page.route('**/v1/library/tracks/1/lyrics', (r) => {
      calls += 1;
      return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no lyrics for track 1' }) });
    });
    await context.addInitScript(() => localStorage.setItem('pm.zone', 'z1'));
    await fx.go(page, '/albums');
    await page.waitForSelector('#npart');
    await sleep(300);
    await page.click('#npart');
    await page.waitForSelector('#nowplaying:not([hidden]) .np-sheet-tabs');
    await sleep(300);
    check(calls === 0, `1280 node: Queue tab makes 0 lyrics requests (got ${calls})`);
    await page.click('#nowplaying .np-sheet-tabs [data-npsheet="lyrics"]');
    await page.waitForSelector('#nplyricsnone:not([hidden])');
    check(calls === 1, `1280 node: Lyrics tab makes 1 request and renders older 404 as none (got ${calls})`);
    check(!state.errors.length, `1280 node: no page errors (${state.errors.join('; ')})`);
    await context.close();
  }

  await browser.close();
  if (failed) {
    console.error(`${failed} check(s) failed`);
    process.exit(1);
  }
  console.log(`all passed; screenshots in ${SHOTS}`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
