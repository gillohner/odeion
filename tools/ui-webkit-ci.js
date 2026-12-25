// Part 3 WebKit CI verification suite (runs Part A + sign-in, Home, search, album, Settings, library FLAC).
// Uses a real local HTTP+WS stand-in server so media elements (<audio>) make real Range requests.
//   node tools/ui-webkit-ci.js [--engine webkit|chromium]
const pw = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ui = require('./ui-src');

const args = process.argv.slice(2);
const engineIdx = args.indexOf('--engine');
const ENGINE = engineIdx >= 0 ? args[engineIdx + 1] : (process.env.PM_PW_ENGINE || 'webkit');
const REPO = path.join(__dirname, '..');
const STATIC = path.join(REPO, 'crates/pm-web/static');
const FLAC_PATH = path.join(REPO, 'crates/pm-library/tests/fixtures/ietf-60-mono-audio.flac');
const flacBuf = fs.readFileSync(FLAC_PATH);

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() <= end) {
    const v = await fn();
    if (v) return v;
    await sleep(50);
  }
  return null;
};

function wsFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload]);
  if (len < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

function startStandInServer() {
  const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 1 };
  const artist = { id: 1, name: 'Test Artist', bio: 'Bio', albums: [] };
  const album = { id: 7, title: 'Conformance Album', year: 2024, album_artist: 'Test Artist', cover: null };
  const track = {
    id: 1, title: 'Conformance FLAC', track_no: 1, disc_no: 1, duration_ms: 2000,
    artist_id: 1, album_id: 7, format: fmt, codec: 'FLAC', lossless: true,
    artists: [{ id: 1, name: 'Test Artist', join_phrase: '' }],
    album: { id: 7, title: 'Conformance Album', year: 2024 },
  };
  const zones = [{
    id: 'living', name: 'Living Room', output: 'upnp:living', transport: 'stopped',
    queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false,
    error: null, acked: 1, sync: 'single', crossfade_ms: 0,
    volume: { percent: 30, muted: false }, now_playing: null,
  }];
  const outputs = [{ id: 'upnp:living', name: 'Living Room', kind: 'upnp', caps: { hw_volume: 'percent' } }];
  const flacRequests = [];
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    if (!p.startsWith('/v1/')) {
      const f = path.join(STATIC, p === '/' || !path.extname(p) ? 'index.html' : p.slice(1));
      const base = path.basename(f);
      if (ui.has(STATIC, base) && (fs.existsSync(f) || p === '/app.js')) {
        const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' }[path.extname(f)] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(ui.read(STATIC, base));
      } else {
        res.writeHead(404);
        res.end('');
      }
      return;
    }

    const v = p.slice(3);
    if (v === '/library/tracks/1/file') {
      const range = req.headers.range;
      flacRequests.push({ range: range || null });
      const total = flacBuf.length;
      if (range && /^bytes=(\d+)-(\d*)$/.test(range)) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
        res.writeHead(206, {
          'Content-Type': 'audio/flac',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(end - start + 1),
        });
        res.end(flacBuf.subarray(start, end + 1));
      } else {
        res.writeHead(200, {
          'Content-Type': 'audio/flac',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(total),
        });
        res.end(flacBuf);
      }
      return;
    }

    const auth = req.headers.authorization || '';
    const json = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (v === '/info') return json({ name: 'WebKit Test Node', offline: false, library: { tracks: 1, albums: 1, artists: 1, files: 1, missing_files: 0 } });
    if (v === '/me') {
      if (auth !== 'Bearer valid-ci-token') return json({ error: 'missing or wrong bearer token' }, 401);
      return json({ role: 'owner', key: null, zones: null });
    }
    if (v === '/pubky') return json({ user: null });
    if (v === '/auth/pubky/status') return json({ configured: false });
    if (v === '/outputs') return json(outputs);
    if (v === '/zones') return json(zones);
    if (v === '/sources') return json([]);
    if (v === '/presence' || v === '/smart' || v === '/playlists') return json([]);
    if (v === '/bookmarks' || v === '/favourites') return json({ uris: [], tracks: [], albums: [], artists: [], other: [] });
    if (v === '/library/home') return json({ recently_played: [album], recently_added: [album], forgotten: [] });
    if (v === '/library/albums') return json({ albums: [album], next: null });
    if (v === '/library/artists') return json({ artists: [artist], next: null });
    if (v === '/library/tracks') return json({ tracks: [track], next: null });
    if (v === '/library/tracks/1') return json(track);
    if (v === '/library/albums/7') return json({ ...album, tracks: [track], artists: [artist] });
    if (v.startsWith('/item/album/')) {
      const cover = `/v1/library/albums/${album.id}/cover`;
      return json({
        kind: 'album', id: 'lib-7', source: 'Your library', source_id: 'library',
        connect: [], reading: false, pending: false, versions: [], also_on: [], open_on: [],
        related: [], concerts: [], albums: [], about: [],
        target: { album_id: album.id }, title: album.title,
        artist: { name: artist.name, id: 'lib-1' }, album: null, year: album.year,
        image: cover, plays_from: { service: 'library', kind: 'album', id: '7', label: 'Your library', url: null, mode: 'full' },
        total_ms: track.duration_ms, section: 'albums',
        songs: [{
          no: 1, title: track.title, artist: artist.name, duration_ms: track.duration_ms,
          uri: null, track_id: 1, page: null, image: cover, id: 'lib-1',
          artist_id: 'lib-1', album: album.title, album_id: 'lib-7', versions: [],
        }],
      });
    }
    if (v === '/library/genres') return json([]);
    if (v === '/library/folders' || v === '/library/webdav' || v === '/library/hidden') return json([]);
    if (v === '/library/drives') return json({ providers: [], roots: [] });
    if (v === '/node/settings') return json({ contact: '', discovery: false, token_replaceable: true });
    if (v === '/me/prefs') return json({});
    if (v === '/play-order') return json({ order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] });
    if (v === '/storage') return json({ homeserver: { mode: 'none' } });
    if (v === '/tags') return json({ tags: [] });
    if (v === '/discover/home' || v === '/discover/recent') return json({ sections: [] });
    if (v === '/search') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'x-pm-sources': 'library' });
      res.end(JSON.stringify({
        source: 'library', status: 'ok',
        hits: [{ kind: 'song', id: 'lib-1', title: 'Conformance FLAC', subtitle: 'Test Artist', track_id: 1, keys: ['track:1'] }],
        counts: [], ms: 1,
      }) + '\n');
      return;
    }
    json({ error: 'not found' }, 404);
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '', '',
    ].join('\r\n'));
    sockets.add(socket);
    socket.write(wsFrame(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'ci-webkit', library_rev: 0, zones })));
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  return {
    server,
    flacRequests,
    close: () => new Promise((r) => { sockets.forEach((s) => s.destroy()); server.close(r); }),
  };
}

(async () => {
  const standIn = startStandInServer();
  await new Promise((r) => standIn.server.listen(0, '127.0.0.1', r));
  const port = standIn.server.address().port;
  const ORIGIN = `http://127.0.0.1:${port}`;
  const isWebkit = ENGINE === 'webkit';
  const browser = await (pw[ENGINE] || pw.webkit).launch();

  try {
    for (const vp of [{ name: 'iphone', w: 390, h: 844, touch: true }, { name: 'desktop', w: 1280, h: 800, touch: false }]) {
      const ctx = await browser.newContext({
        viewport: { width: vp.w, height: vp.h },
        locale: 'en-US',
        hasTouch: vp.touch,
      });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));

      // 1) Sign-in with token
      await page.goto(ORIGIN + '/');
      await page.waitForSelector('#loginpage:not([hidden]) #logintoken');
      await page.click('#logintoken summary');
      await page.fill('#tok', 'valid-ci-token');
      await page.click('#tokform button[type="submit"]');
      await page.waitForSelector('#loginpage', { state: 'hidden' });
      const tokSaved = await page.evaluate(() => localStorage.getItem('pm.token'));
      check(tokSaved === 'valid-ci-token', `${ENGINE} [${vp.name}]: API token sign-in succeeds`);

      // 2) Home renders albums cleanly
      await page.waitForSelector('#main .tile');
      const homeTile = await page.locator('#main .tile').first().textContent();
      check(/Conformance Album/.test(homeTile || ''), `${ENGINE} [${vp.name}]: Home renders albums (${(homeTile || '').trim()})`);

      // 3) Search flow
      await page.fill('#search', 'Conformance');
      await page.press('#search', 'Enter');
      const searchHit = await until(() => page.evaluate(() => /Conformance FLAC/.test(document.querySelector('#sresults')?.textContent || '')), 4000);
      check(!!searchHit, `${ENGINE} [${vp.name}]: Search shows library results`);

      // 4) Album page navigation + track display
      await page.goto(ORIGIN + '/album/lib-7');
      await page.waitForSelector('#main .srow, #main .track');
      const albumOk = await page.evaluate(() => /Conformance FLAC/.test(document.querySelector('#main')?.textContent || ''));
      check(albumOk, `${ENGINE} [${vp.name}]: Album page displays tracks`);

      // 5) Settings view opens cleanly
      await page.goto(ORIGIN + '/settings');
      await page.waitForSelector('#main h1, #main h2, #main .set-nav');
      const settingsOk = await page.evaluate(() => /Settings|Playback|Accounts|Library/i.test(document.querySelector('#main')?.textContent || ''));
      check(settingsOk, `${ENGINE} [${vp.name}]: Settings view renders`);

      // 6) Play library FLAC on This browser (via zone picker -> This browser) + probe codec support
      await page.evaluate(() => { localStorage.setItem('pm.zone', 'browser'); localStorage.setItem('pm.zonePicked', 'browser'); });
      await page.goto(ORIGIN + '/album/lib-7');
      await page.waitForSelector('#main .srow, #main .track');
      const codecs = await page.evaluate(() => {
        const a = document.createElement('audio');
        return {
          flac: a.canPlayType('audio/flac'),
          mp3: a.canPlayType('audio/mpeg'),
          aac: a.canPlayType('audio/mp4; codecs="mp4a.40.2"'),
          wav: a.canPlayType('audio/wav'),
        };
      });
      console.log(`format matrix [${ENGINE} ${vp.name}]:`, JSON.stringify(codecs));

      const flacBefore = standIn.flacRequests.length;
      await page.click('#iplay, #aplay, [data-act="play"]');
      const mediaResult = await until(async () => {
        return await page.evaluate(() => {
          const a = document.querySelector('#browser');
          if (!a || !a.src) return null;
          if (a.error) return { err: a.error.code, ready: a.readyState };
          if (a.readyState >= 1 || a.currentTime > 0) return { ready: a.readyState, time: a.currentTime, dur: a.duration || 0, paused: a.paused };
          return null;
        });
      }, 4000);
      const flacAdded = standIn.flacRequests.slice(flacBefore);
      console.log(`library FLAC playback [${ENGINE} ${vp.name}]:`, JSON.stringify(mediaResult), `requests=${flacAdded.length}`);
      check(flacAdded.length >= 1, `${ENGINE} [${vp.name}]: library FLAC requested over HTTP (count=${flacAdded.length}, range=${flacAdded[0]?.range})`);
      if (isWebkit) {
        check(!!codecs.flac, `${ENGINE} [${vp.name}]: WebKit reports FLAC codec support (canPlayType=${JSON.stringify(codecs.flac)})`);
      }
      if (codecs.flac) {
        check(!!mediaResult && !mediaResult.err && mediaResult.ready >= 1, `${ENGINE} [${vp.name}]: library FLAC loaded/decoded cleanly (${JSON.stringify(mediaResult)})`);
      } else if (!isWebkit) {
        console.log(`skip ${ENGINE} [${vp.name}]: canPlayType('audio/flac') is empty in this headless runtime`);
      }

      check(pageErrors.length === 0, `${ENGINE} [${vp.name}]: zero uncaught page errors (${pageErrors.join('; ')})`);
      check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${ENGINE} [${vp.name}]: zero horizontal overflow`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    await standIn.close();
  }

  // 7) Also execute Part A UI suite under the target engine
  console.log(`\nRunning ui-safari-remote.js under ${ENGINE}...`);
  const sub = spawnSync(process.execPath, [path.join(__dirname, 'ui-safari-remote.js'), REPO, path.join(process.env.TMPDIR || '/tmp', `safari-remote-${ENGINE}-shots`), '--engine', ENGINE], {
    stdio: 'inherit',
    env: { ...process.env, PM_PW_ENGINE: ENGINE },
  });
  if (sub.status !== 0) failed++;

  console.log(`\nWebKit CI total: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
