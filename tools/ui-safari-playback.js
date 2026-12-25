// Safari / mobile browser gapless next-song preload, single-<audio> swap, memory limits, and
// Media Session state checks (Part 2). Served from a real local Node HTTP server (no mocked
// audio routes) so progressive streaming, chunked aborts, Content-Type/empty-body guards, and
// history posts run over real HTTP.
//   node tools/ui-safari-playback.js [repo] [shots] [--engine chromium|webkit]
const pw = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const ui = require('./ui-src');

const args = process.argv.slice(2);
const engineIdx = args.indexOf('--engine');
const ENGINE = engineIdx >= 0 ? args.splice(engineIdx, 2)[1] : (process.env.PM_PW_ENGINE || 'chromium');
const ROOT = path.resolve(args[0] || path.join(__dirname, '..'));
const STATIC = path.join(ROOT, 'crates/pm-web/static');
const SHOTS = path.resolve(args[1] || path.join(process.env.TMPDIR || '.', 'safari-playback-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() <= end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* ignore */ }
    await sleep(40);
  }
  return null;
};

function makeWav(sec = 0.8, freq = 220, padBytes = 0, rate = 8000) {
  const n = Math.round(rate * sec);
  const dataBytes = n * 2 + padBytes;
  const b = Buffer.alloc(44 + dataBytes);
  b.write('RIFF', 0);
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * freq) / rate) * 1200), 44 + i * 2);
  return b;
}

const wavShort = makeWav(0.8, 220);
const wavNext = makeWav(0.8, 330);
const wavHoldLong = makeWav(5.0, 220, 0, 44100);
const wavLong = makeWav(5.0, 440);

const tracks = [
  { id: 1, title: 'Track One', artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey' }, duration_ms: 800 },
  { id: 2, title: 'Track Two', artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey' }, duration_ms: 800 },
  { id: 3, title: 'Track Three Huge', artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey' }, duration_ms: 800 },
  { id: 4, title: 'Track Four Long', artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey' }, duration_ms: 5000 },
];

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const zone1 = { id: 'z1', name: 'Kitchen', output: 'squeeze:1', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: null, now_playing: null };

function createLocalNode() {
  const state = {
    hits: [],
    historyPosts: [],
    holdTrack1Tail: false,
    releaseTrack1Tail: null,
    oversizedT3: false,
    oversizedT3Aborted: false,
    t3BytesSent: 0,
    stream5Aborted: false,
    stream5BytesSent: 0,
    head15mAborted: false,
    head15mBytesSent: 0,
    holdHttpTrack8: false,
    releaseHttpTrack8: null,
    holdLiveTrack2: false,
    releaseLiveTrack2: null,
    corruptHttpStarted: false,
    abortedPreloads: [],
    aheadMode: new Map(), // trackId -> 'html' | 'empty' | 'corrupt' | 'head15m' | 'wav20m' | 'slow'
  };
  const sendJson = (res, status, body) => {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
    res.end(data);
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    if (!p.startsWith('/v1/')) {
      const target = p === '/' || !path.extname(p) ? 'index.html' : p.slice(1);
      const base = path.basename(target);
      const f = path.join(STATIC, target);
      if (ui.has(STATIC, base) && (fs.existsSync(f) || p === '/app.js')) {
        const body = ui.read(STATIC, base);
        res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'content-length': body.length });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end('');
      return;
    }
    const v = p.slice(3);
    if (v === '/library/history' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        state.historyPosts.push({ at: Date.now(), body: parsed });
        sendJson(res, 200, { ok: true });
      });
      return;
    }
    if (v === '/info') return sendJson(res, 200, { name: 'Fixture node', offline: false, library: { tracks: tracks.length, albums: 1, artists: 1, files: 1, missing_files: 0 } });
    if (v === '/me') return sendJson(res, 200, { role: 'owner', key: null, zones: null });
    if (v === '/zones') return sendJson(res, 200, [zone1]);
    if (v === '/zones/z1') return sendJson(res, 200, zone1);
    if (['/outputs', '/sources', '/presence', '/smart', '/library/albums', '/library/artists', '/library/genres', '/playlists', '/library/folders', '/library/webdav', '/library/hidden'].includes(v)) return sendJson(res, 200, []);
    if (v === '/library/tracks') return sendJson(res, 200, { tracks, next: null });
    if (v === '/bookmarks' || v === '/favourites') return sendJson(res, 200, { uris: [], tracks: [], albums: [], artists: [], other: [] });
    if (v === '/node/settings') return sendJson(res, 200, { contact: '', discovery: false, token_replaceable: true });
    if (v === '/me/prefs') return sendJson(res, 200, {});
    if (v === '/play-order') return sendJson(res, 200, { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] });
    if (v === '/storage') return sendJson(res, 200, { homeserver: { mode: 'none' } });
    if (v === '/pubky') return sendJson(res, 200, { user: null });

    const mTrack = /^\/library\/tracks\/(\d+)\/file$/.exec(v);
    const mTidal = /^\/sources\/tidal\/stream\/(\d+)$/.exec(v);
    if (mTrack || mTidal) {
      const ahead = req.headers['x-pm-ahead'] || null;
      const player = req.headers['x-pm-player'] || null;
      state.hits.push({
        path: p,
        ahead,
        player,
        range: req.headers.range || null,
        pmp: u.searchParams.get('pmp') || null,
        pms: u.searchParams.get('pms') || null,
      });
      const tid = mTrack ? Number(mTrack[1]) : (mTidal && mTidal[1] === '444' ? 4 : 999);

      // Progressive track 1 stream: stream 44.1 kHz 5 s WAV in 24 KiB chunks/15 ms up to EOF-1 KiB (holding back last ~1 KiB)
      // so buffered reaches the end check while networkState stays continuously 2 in both Chromium and WebKit
      if (tid === 1 && state.holdTrack1Tail) {
        const buf = wavHoldLong;
        let pos = 0;
        const cap = buf.length - 1024;
        const cap2 = buf.length - 512;
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(buf.length), 'accept-ranges': 'none' });
        const drip = setInterval(() => {
          if (res.destroyed || res.writableEnded) { clearInterval(drip); return; }
          if (pos < cap) {
            const n = Math.min(24576, cap - pos);
            res.write(buf.subarray(pos, pos + n));
            pos += n;
          } else if (pos < cap2) {
            const n = Math.min(32, cap2 - pos);
            res.write(buf.subarray(pos, pos + n));
            pos += n;
          } else {
            clearInterval(drip);
          }
        }, 15);
        const stopDrip = () => clearInterval(drip);
        req.on('close', stopDrip);
        res.on('close', stopDrip);
        state.releaseTrack1Tail = () => {
          clearInterval(drip);
          state.releaseTrack1Tail = null;
          if (!res.destroyed && !res.writableEnded) {
            res.write(buf.subarray(pos));
            res.end();
          }
        };
        return;
      }

      if (tid === 5 && ahead === '1') {
        // Real Transfer-Encoding: chunked without Content-Length (>32 MiB): fast up to 33 MiB,
        // then slower past the 32 MiB cap so TCP buffering doesn't reach 48 MiB before abort completes
        res.writeHead(200, { 'content-type': 'audio/wav' });
        const chunk = Buffer.alloc(1024 * 1024);
        const totalCap = 48 * 1024 * 1024;
        let sent = 0;
        let stopped = false;
        const onStop = () => {
          if (stopped) return;
          stopped = true;
          if (!res.writableEnded && sent < totalCap) state.stream5Aborted = true;
          state.stream5BytesSent = sent;
        };
        req.on('close', onStop);
        res.on('close', onStop);
        const pump = () => {
          if (stopped || res.destroyed || res.writableEnded || sent >= totalCap) {
            if (!res.writableEnded && !res.destroyed) res.end();
            state.stream5BytesSent = sent;
            return;
          }
          sent += chunk.length;
          state.stream5BytesSent = sent;
          res.write(chunk, () => {
            if (!stopped && !res.destroyed) setTimeout(pump, sent >= 33 * 1024 * 1024 ? 100 : 15);
          });
        };
        pump();
        return;
      }

      const mode = ahead === '1' ? state.aheadMode.get(tid) : null;
      if (mode === 'slow') {
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wavLong.length) });
        res.write(wavLong.subarray(0, 4096));
        let endedSlow = false;
        const onAbort = () => {
          if (endedSlow) return;
          endedSlow = true;
          if (!res.writableEnded) state.abortedPreloads.push(tid);
        };
        req.on('close', onAbort);
        res.on('close', onAbort);
        return;
      }
      if (tid === 2 && ahead !== '1' && state.holdLiveTrack2) {
        state.releaseLiveTrack2 = () => {
          state.releaseLiveTrack2 = null;
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'private, no-store', 'content-length': String(wavNext.length) });
            res.end(wavNext);
          }
        };
        return;
      }
      if (tid === 8 && ahead !== '1' && state.holdHttpTrack8) {
        state.corruptHttpStarted = true;
        state.releaseHttpTrack8 = () => {
          state.releaseHttpTrack8 = null;
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wavShort.length) });
            res.end(wavShort);
          }
        };
        return;
      }
      if (mode === 'html') {
        const html = Buffer.from('<html><body>Proxy login</body></html>');
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(html.length) });
        res.end(html);
        return;
      }
      if (mode === 'empty') {
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': '0' });
        res.end();
        return;
      }
      if (mode === 'corrupt') {
        const bad = Buffer.from('not-a-valid-wav-payload');
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(bad.length) });
        res.end(bad);
        return;
      }
      if (mode === 'head15m') {
        const total11 = 15 * 1024 * 1024;
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(total11) });
        const chunk11 = Buffer.alloc(512 * 1024);
        let sent11 = 0;
        let stopped11 = false;
        const stop11 = () => {
          if (stopped11) return;
          stopped11 = true;
          if (!res.writableEnded && sent11 < total11) state.head15mAborted = true;
          state.head15mBytesSent = sent11;
        };
        req.on('close', stop11);
        res.on('close', stop11);
        const pump11 = () => {
          if (stopped11 || res.destroyed || res.writableEnded || sent11 >= total11) {
            if (!res.writableEnded && !res.destroyed) res.end();
            state.head15mBytesSent = sent11;
            return;
          }
          const n = Math.min(chunk11.length, total11 - sent11);
          sent11 += n;
          state.head15mBytesSent = sent11;
          res.write(chunk11.subarray(0, n), () => {
            if (!stopped11 && !res.destroyed) setTimeout(pump11, 10);
          });
        };
        pump11();
        return;
      }
      if (mode === 'wav20m') {
        // 20 MiB playable WAV (~5 s audio + padded data) so active playback won't end before landscape cap assertions
        const bigWav = makeWav(5.0, 330, 20 * 1024 * 1024);
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(bigWav.length) });
        res.end(bigWav);
        return;
      }
      if (tid === 3 && ahead === '1' && state.oversizedT3) {
        const total3 = 40 * 1024 * 1024;
        res.writeHead(200, { 'content-type': 'audio/flac', 'content-length': String(total3) });
        const chunk3 = Buffer.alloc(512 * 1024);
        let sent3 = 0;
        let stopped3 = false;
        const stop3 = () => {
          if (stopped3) return;
          stopped3 = true;
          if (!res.writableEnded && sent3 < total3) state.oversizedT3Aborted = true;
          state.t3BytesSent = sent3;
        };
        req.on('close', stop3);
        res.on('close', stop3);
        const pump3 = () => {
          if (stopped3 || res.destroyed || res.writableEnded || sent3 >= total3) {
            if (!res.writableEnded && !res.destroyed) res.end();
            state.t3BytesSent = sent3;
            return;
          }
          const n = Math.min(chunk3.length, total3 - sent3);
          sent3 += n;
          state.t3BytesSent = sent3;
          res.write(chunk3.subarray(0, n), () => {
            if (!stopped3 && !res.destroyed) setTimeout(pump3, 15);
          });
        };
        pump3();
        return;
      }

      const body = tid === 4 ? wavLong : (tid === 2 || tid === 999 ? wavNext : wavShort);
      const rm = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
      if (rm && Number(rm[1]) > 0) {
        const start = Number(rm[1]);
        const end = rm[2] ? Math.min(Number(rm[2]), body.length - 1) : body.length - 1;
        if (start >= body.length || start > end) {
          res.writeHead(416, { 'content-range': `bytes */${body.length}` });
          res.end();
          return;
        }
        const slice = body.subarray(start, end + 1);
        res.writeHead(206, {
          'content-type': 'audio/wav',
          'accept-ranges': 'bytes',
          'cache-control': 'private, no-store',
          'content-range': `bytes ${start}-${end}/${body.length}`,
          'content-length': String(slice.length),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'private, no-store', 'content-length': String(body.length) });
      res.end(body);
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  });
  return { server, state };
}

(async () => {
  const browserType = pw[ENGINE] || pw.chromium;
  const browser = await browserType.launch();
  const { server, state: srv } = createLocalNode();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const ORIGIN = `http://127.0.0.1:${server.address().port}`;

  const openPage = async (width, height, opts = {}) => {
    const isWebkit = browser.browserType && browser.browserType().name() === 'webkit';
    const context = await browser.newContext({
      viewport: { width, height },
      locale: 'en-US',
      reducedMotion: 'reduce',
      hasTouch: !!opts.mobile,
      ...(opts.mobile ? { ...(isWebkit ? {} : { isMobile: true }), deviceScaleFactor: 2.625 } : {}),
    });
    await context.addInitScript(() => {
      localStorage.setItem('pm.token', 'fixture-owner');
      localStorage.setItem('pm.zone', 'browser');
      window.__playEvents = [];
      document.addEventListener('play', (e) => {
        if (e.target instanceof HTMLMediaElement) {
          e.target.muted = true;
          e.target.volume = 0;
          window.__playEvents.push({ src: e.target.getAttribute('src') || e.target.src || '', time: e.target.currentTime, at: Date.now() });
        }
      }, true);
      window.__blobUrlsCreated = [];
      window.__blobUrlsRevoked = [];
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (b) => {
        const u = origCreate(b);
        window.__blobUrlsCreated.push({ u, size: b ? b.size : 0 });
        return u;
      };
      URL.revokeObjectURL = (u) => {
        window.__blobUrlsRevoked.push(u);
        return origRevoke(u);
      };
      window.__extraAudioCount = 0;
      const OrigAudio = window.Audio;
      if (OrigAudio) {
        window.Audio = function (...a) { window.__extraAudioCount++; return new OrigAudio(...a); };
        window.Audio.prototype = OrigAudio.prototype;
      }
      const origCreateEl = document.createElement.bind(document);
      document.createElement = function (tag, ...rest) {
        if (String(tag).toLowerCase() === 'audio') window.__extraAudioCount++;
        return origCreateEl(tag, ...rest);
      };
      window.__msUpdates = [];
      window.__audioCtxCreated = false;
      const origAC = window.AudioContext || window.webkitAudioContext;
      if (origAC) {
        const Wrap = function (...a) { window.__audioCtxCreated = true; return new origAC(...a); };
        window.AudioContext = Wrap;
        window.webkitAudioContext = Wrap;
      }
      if (navigator.mediaSession) {
        const origSetPos = navigator.mediaSession.setPositionState?.bind(navigator.mediaSession);
        navigator.mediaSession.setPositionState = (s) => {
          window.__msUpdates.push({ t: Date.now(), arg: s || null });
          if (origSetPos) return origSetPos(s);
        };
      }
      window.__toastsSeen = [];
      window.addEventListener('DOMContentLoaded', () => {
        const t = document.querySelector('#toast');
        if (t) new MutationObserver(() => { if (t.textContent) window.__toastsSeen.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true });
      });
    });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone1] }));
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(15000);
    return { context, page, errors };
  };

  try {
    // 1) Progressive Track 1 gating (real progress while networkState === 2) -> preload -> sync swap -> valid Media Session -> end-of-queue -> caps -> c3 -> repeat-one -> invalidations -> TIDAL
    {
      const { context, page, errors } = await openPage(390, 844, { mobile: true });
      await page.goto(`${ORIGIN}/tracks`);
      await page.waitForSelector('#zonename', { state: 'attached' });

      // c4 #1 + d2: Hold back only last 1 KiB of 5 s Track 1 so buffered passes end check and networkState === 2 alone blocks preload
      srv.holdTrack1Tail = true;
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        window.__t1ProgressSeen = false;
        window.__t1NetStateAtProgress = null;
        window.__swapInSameEndedTurn = null;
        const noteProg = () => {
          if (window.pmPlayer.now().index === 0) {
            const dur = a.duration;
            const bufReady = Number.isFinite(dur) && dur > 1 && a.buffered && a.buffered.length && a.buffered.end(a.buffered.length - 1) >= dur - 0.5;
            if (bufReady && a.networkState === 2) {
              window.__t1ProgressSeen = true;
              window.__t1NetStateAtProgress = a.networkState;
            }
          }
        };
        a.addEventListener('progress', noteProg);
        a.addEventListener('canplaythrough', noteProg);
        a.addEventListener('timeupdate', noteProg);
        // Listener registered after app's own ended handler records only the first same-turn sync swap
        a.addEventListener('ended', () => {
          if (!window.__swapInSameEndedTurn && window.pmPlayer.now().index === 1) {
            window.__swapInSameEndedTurn = { src: a.src, paused: a.paused };
          }
        });
      });
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      const progSeen = await until(() => page.evaluate(() => window.__t1ProgressSeen && window.__t1NetStateAtProgress === 2), 4000);
      await sleep(150);
      const t1NetState = await page.evaluate(() => window.__t1NetStateAtProgress);
      const t2WhileDownloading = srv.hits.filter((h) => h.path === '/v1/library/tracks/2/file');
      check(!!progSeen && t1NetState === 2 && t2WhileDownloading.length === 0,
        `Part 2 [${ENGINE}]: next track NOT preloaded while networkState === 2 (state=${t1NetState}, t2Hits=${t2WhileDownloading.length})`);

      // Finish Track 1 stream -> Track 2 preloads automatically with x-pm-ahead: 1 & x-pm-player
      srv.holdTrack1Tail = false;
      if (srv.releaseTrack1Tail) srv.releaseTrack1Tail();
      const preloadedBlob = await until(async () => page.evaluate(() => window.__blobUrlsCreated.length > 0), 5000);
      const t2HitsBeforeEnd = srv.hits.filter((h) => h.path === '/v1/library/tracks/2/file');
      check(!!preloadedBlob && t2HitsBeforeEnd.length === 1 && t2HitsBeforeEnd[0].ahead === '1' && !!t2HitsBeforeEnd[0].player,
        `Part 2 [${ENGINE}]: next track preloaded with x-pm-ahead: 1 and x-pm-player once Track 1 finished fetching (${t2HitsBeforeEnd.length} fetch)`);

      // Wait for natural ended -> swaps single <audio> synchronously onto preloaded blob: URL in the same ended turn
      const swappedToTrack2 = await until(async () => page.evaluate(() => {
        const n = window.pmPlayer.now();
        const ev = window.__playEvents.find((e) => e.src.startsWith('blob:'));
        return n.index === 1 && window.__swapInSameEndedTurn && ev ? ev.src : null;
      }), 8000);
      const swapSameTurn = await page.evaluate(() => window.__swapInSameEndedTurn);
      const t2HitsAfterEnd = srv.hits.filter((h) => h.path === '/v1/library/tracks/2/file');
      const domAudioStats = await page.evaluate(() => {
        const validPos = window.__msUpdates
          .map((u) => u.arg)
          .filter((s) => s && typeof s.duration === 'number' && Number.isFinite(s.duration) && s.duration > 0 && typeof s.position === 'number' && s.position >= 0 && s.position <= s.duration);
        return {
          count: document.querySelectorAll('audio').length,
          extraAudio: window.__extraAudioCount,
          noWebAudio: !window.__audioCtxCreated,
          msTitle: navigator.mediaSession?.metadata?.title || '',
          validPos,
        };
      });
      check(!!swappedToTrack2 && t2HitsAfterEnd.length === 1 && !!swapSameTurn?.src?.startsWith('blob:') && swapSameTurn?.paused === false,
        `Part 2 [${ENGINE}]: ended swaps single <audio> to preloaded blob: synchronously in ended turn without 2nd fetch (fetches=${t2HitsAfterEnd.length}, sameTurn=${JSON.stringify(swapSameTurn)})`);
      check(domAudioStats.count === 1 && domAudioStats.extraAudio === 0 && domAudioStats.noWebAudio,
        `Part 2 [${ENGINE}]: strictly 1 <audio> element (${domAudioStats.count}, extra=${domAudioStats.extraAudio}) and no Web Audio API (${domAudioStats.noWebAudio})`);
      // c4 #4: Verify non-empty valid setPositionState with expected Track 2 duration (~0.8s)
      const hasValidT2Pos = await until(() => page.evaluate(() => {
        const validPos = window.__msUpdates
          .map((u) => u.arg)
          .filter((s) => s && typeof s.duration === 'number' && Number.isFinite(s.duration) && s.duration > 0 && typeof s.position === 'number' && s.position >= 0 && s.position <= s.duration);
        return validPos.some((s) => Math.abs(s.duration - 0.8) < 0.15 && s.position <= s.duration) ? validPos.length : 0;
      }), 3000);
      check(domAudioStats.msTitle === 'Track Two' && !!hasValidT2Pos,
        `Part 2 [${ENGINE}]: Media Session metadata ("${domAudioStats.msTitle}") and valid Track 2 setPositionState (${hasValidT2Pos} valid updates) active`);

      // c4: End-of-queue revokes active blob and removes <audio src>
      const endRevoked = await until(async () => page.evaluate((bUrl) => {
        const a = document.querySelector('#browser');
        return !a.getAttribute('src') && window.__blobUrlsRevoked.includes(bUrl);
      }, swappedToTrack2), 4000);
      check(!!endRevoked, `Part 2 [${ENGINE}]: end-of-queue revokes last preloaded blob: and clears <audio src>`);

      // FIX9 #5 (c4 09:42): seek after preloaded queue end (empty src) must NOT leak into next fresh song's start time
      // (counted before "Fresh Start", whose own history post may come late)
      const histBeforeT401Play = srv.historyPosts.filter((h) => h.body?.track_id === 4).length;
      const srcBeforeEmptySeek = await page.evaluate(() => document.querySelector('#browser').getAttribute('src'));
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        window.__playEvents = [];
        a.currentTime = 2.0;
        window.pmPlayer.play([{ id: 4, uri: 'track:4', track_id: 4, title: 'Fresh Start', duration_ms: 5000 }]);
      });
      const freshPlayEvt = await until(() => page.evaluate(() => window.__playEvents.find((e) => /\/v1\/library\/tracks\/4\/file/.test(e.src)) || null), 4000);
      check(srcBeforeEmptySeek === null && !!freshPlayEvt && freshPlayEvt.time < 0.5,
        `Part 2 c4 [${ENGINE}]: seek after queue end (src=${srcBeforeEmptySeek}) does not carry into next song start (startAt=${freshPlayEvt?.time})`);

      // Play after end-of-queue replays via HTTP without extra history, and (FIX9 #3) seek on empty src after blob end keeps seek target on Play
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 401, uri: 'track:4', track_id: 4, title: 'Track Four Blob End', duration_ms: 5000 },
      ]);
      const t401Swapped = await until(() => page.evaluate(() => window.pmPlayer.now().index === 1 && String(document.querySelector('#browser').getAttribute('src') || '').startsWith('blob:')), 8000);
      await page.evaluate(() => { const a = document.querySelector('#browser'); a.dispatchEvent(new Event('ended')); });
      const end401Revoked = await until(() => page.evaluate(() => !document.querySelector('#browser').getAttribute('src')), 4000);
      await until(() => srv.historyPosts.filter((h) => h.body?.track_id === 4).length >= histBeforeT401Play + 3, 4000);
      const histBeforeBlobEndReplay = srv.historyPosts.filter((h) => h.body?.track_id === 4).length;
      await page.evaluate(() => {
        window.__playEvents = [];
        document.querySelector('#browser').currentTime = 2.0;
      });
      await page.click('#toggle');
      const replayedAfterEnd = await until(async () => page.evaluate(() => {
        const ev = window.__playEvents.find((e) => /\/v1\/library\/tracks\/4\/file/.test(e.src));
        return ev && ev.time >= 1.5 ? ev.time : null;
      }), 4000);
      await sleep(100);
      const histAfterBlobEndReplay = srv.historyPosts.filter((h) => h.body?.track_id === 4).length;
      check(!!t401Swapped && !!end401Revoked && replayedAfterEnd >= 1.5 && histAfterBlobEndReplay === histBeforeBlobEndReplay,
        `Part 2 [${ENGINE}]: seek after preloaded end-of-queue + Play replays at ${replayedAfterEnd}s via HTTP without extra history count (${histBeforeBlobEndReplay}->${histAfterBlobEndReplay})`);

      // Case B1 (c1 + d3/d4): Oversized Content-Length (>32 MiB on phone) rejected on headers before streaming body, plays via HTTP (real play event)
      srv.oversizedT3 = true;
      srv.oversizedT3Aborted = false;
      srv.t3BytesSent = 0;
      const blobsBeforeHuge = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate(() => { window.__playEvents = []; });
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 3, uri: 'track:3', track_id: 3, title: 'Track Three Huge', duration_ms: 800 },
      ]);
      const t3Aborted = await until(() => srv.oversizedT3Aborted, 4000);
      await sleep(100);
      const blobsAfterHuge = await page.evaluate(() => window.__blobUrlsCreated.length);
      check(!!t3Aborted && blobsAfterHuge === blobsBeforeHuge && srv.t3BytesSent <= 16 * 1024 * 1024,
        `Part 2 [${ENGINE}]: >32 MiB Content-Length on phone aborted on headers (aborted=${!!t3Aborted}, bytes=${srv.t3BytesSent}, blobs ${blobsBeforeHuge} -> ${blobsAfterHuge})`);
      const fellBackToHttp = await until(async () => page.evaluate(() => {
        const n = window.pmPlayer.now();
        return n.index === 1 && !n.src.startsWith('blob:') && window.__playEvents.some((e) => /\/v1\/library\/tracks\/3\/file/.test(e.src));
      }), 8000);
      check(!!fellBackToHttp, `Part 2 [${ENGINE}]: oversized unpreloaded track plays via HTTP fallback with real play event on ended`);

      // Case B2 (c1 + c4 #3): Real Transfer-Encoding: chunked >32 MiB while long track 4 plays -> ~32 MiB transferred and server sees abort!
      srv.stream5Aborted = false;
      srv.stream5BytesSent = 0;
      const blobsBeforeStreamCap = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 5, uri: 'track:5', track_id: 5, title: 'Track Five Streamed Huge', duration_ms: 800 },
      ]);
      const t5Aborted = await until(() => srv.stream5Aborted, 7000);
      await sleep(100);
      const blobsAfterStreamCap = await page.evaluate(() => window.__blobUrlsCreated.length);
      check(!!t5Aborted && srv.stream5Aborted && srv.stream5BytesSent >= 32 * 1024 * 1024 && srv.stream5BytesSent < 48 * 1024 * 1024 && blobsAfterStreamCap === blobsBeforeStreamCap,
        `Part 2 [${ENGINE}]: chunked >32 MiB stream without Content-Length aborted on server (aborted=${srv.stream5Aborted}, bytes=${srv.stream5BytesSent}, blobs=${blobsBeforeStreamCap}->${blobsAfterStreamCap})`);

      // Case B3 (c1 + c2 + c6): Use 5 s Track 4 while 20 MiB Track 10 preloads; active playing blob counts toward 32 MiB phone cap in landscape (844x390), and server sees Track 11 aborted
      await page.setViewportSize({ width: 844, height: 390 });
      srv.aheadMode.set(10, 'wav20m');
      srv.aheadMode.set(11, 'head15m');
      srv.head15mAborted = false;
      srv.head15mBytesSent = 0;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 10, uri: 'track:10', track_id: 10, title: 'Track Ten 20M', duration_ms: 5000 },
        { id: 11, uri: 'track:11', track_id: 11, title: 'Track Eleven 15M', duration_ms: 800 },
      ]);
      const t10Swapped = await until(() => page.evaluate(() => {
        const a = document.querySelector('#browser');
        return window.pmPlayer.now().index === 1 && a && a.src.startsWith('blob:');
      }), 12000);
      const blobsAtT10Swap = await page.evaluate(() => window.__blobUrlsCreated.length);
      const t11Asked = await until(() => srv.hits.some((h) => h.path === '/v1/library/tracks/11/file' && h.ahead === '1'), 4000);
      const t11Aborted = await until(() => srv.head15mAborted, 4000);
      const blobsAfterT11 = await page.evaluate(() => window.__blobUrlsCreated.length);
      check(!!t10Swapped && !!t11Asked && !!t11Aborted && blobsAfterT11 === blobsAtT10Swap,
        `Part 2 [${ENGINE}]: 20 MiB active blob + 15 MiB next track aborts on phone cap in landscape (swapped=${!!t10Swapped}, asked=${!!t11Asked}, aborted=${!!t11Aborted}, bytes11=${srv.head15mBytesSent}, blobs=${blobsAtT10Swap}->${blobsAfterT11})`);
      await page.setViewportSize({ width: 390, height: 844 });

      // Case C3 (c1 + d4): Bad 200 preload responses (use 5 s Track 4 first so preload is never raced by short track end)
      srv.aheadMode.set(6, 'html');
      const blobsBeforeHtml = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 6, uri: 'track:6', track_id: 6, title: 'Track Six HTML', duration_ms: 800 },
      ]);
      const t6Asked = await until(() => srv.hits.some((h) => h.path === '/v1/library/tracks/6/file' && h.ahead === '1'), 4000);
      await sleep(120);
      const blobsAfterHtml = await page.evaluate(() => window.__blobUrlsCreated.length);
      check(!!t6Asked && blobsAfterHtml === blobsBeforeHtml, `Part 2 [${ENGINE}]: text/html 200 preload rejected without creating blob (asked=${!!t6Asked})`);

      srv.aheadMode.set(7, 'empty');
      const blobsBeforeEmpty = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 7, uri: 'track:7', track_id: 7, title: 'Track Seven Empty', duration_ms: 800 },
      ]);
      const t7Asked = await until(() => srv.hits.some((h) => h.path === '/v1/library/tracks/7/file' && h.ahead === '1'), 4000);
      await sleep(120);
      const blobsAfterEmpty = await page.evaluate(() => window.__blobUrlsCreated.length);
      check(!!t7Asked && blobsAfterEmpty === blobsBeforeEmpty, `Part 2 [${ENGINE}]: 0-byte empty 200 preload rejected without creating blob (asked=${!!t7Asked})`);

      // d1 + FIX9 #7/#8 unplayable corrupt blob: put 5 s Track 4 first so Track 8 preloads cleanly; wrap blob play() to reject 300 ms AFTER first history POST answered
      srv.aheadMode.set(8, 'corrupt');
      const blobsBeforeCorrupt = await page.evaluate(() => window.__blobUrlsCreated.length);
      const histBeforeCorrupt = srv.historyPosts.length;
      await page.evaluate(() => {
        window.__toastsSeen = [];
        window.__corruptSrcs = [];
        window.__playEvents = [];
        const a = document.querySelector('#browser');
        window.__corruptListener = () => window.__corruptSrcs.push(a.getAttribute('src') || '');
        a.addEventListener('play', window.__corruptListener);
        window.__origAudioPlayCorrupt = a.play.bind(a);
        let delayedOnce = true;
        a.play = () => {
          const curSrc = a.getAttribute('src') || '';
          if (delayedOnce && curSrc.startsWith('blob:')) {
            delayedOnce = false;
            window.__corruptSrcs.push(curSrc);
            return new Promise((_, rej) => setTimeout(() => rej(new DOMException('corrupt blob', 'NotSupportedError')), 300));
          }
          return window.__origAudioPlayCorrupt();
        };
      });
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 8, uri: 'track:8', track_id: 8, title: 'Track Eight Corrupt Blob', duration_ms: 800 },
      ]);
      const t8HttpFallback = await until(async () => page.evaluate(() => {
        const a = document.querySelector('#browser');
        const n = window.pmPlayer.now();
        return n.index === 1 && a && /\/v1\/library\/tracks\/8\/file/.test(a.getAttribute('src') || '') && window.__playEvents.some((e) => /\/v1\/library\/tracks\/8\/file/.test(e.src));
      }), 15000);
      await sleep(150);
      const corruptInfo = await page.evaluate(() => {
        const a = document.querySelector('#browser');
        if (window.__corruptListener) a.removeEventListener('play', window.__corruptListener);
        if (window.__origAudioPlayCorrupt) { a.play = window.__origAudioPlayCorrupt; window.__origAudioPlayCorrupt = null; }
        return {
          toasts: window.__toastsSeen,
          blobsCreated: window.__blobUrlsCreated.length,
          blobTried: window.__corruptSrcs.some((s) => s.startsWith('blob:')),
        };
      });
      const histForCorrupt = srv.historyPosts.slice(histBeforeCorrupt).filter((h) => h.body?.track_id === 8).length;
      check(!!t8HttpFallback && corruptInfo.blobsCreated > blobsBeforeCorrupt && corruptInfo.blobTried && !corruptInfo.toasts.some((t) => /did not start/i.test(t)) && histForCorrupt === 1,
        `Part 2 [${ENGINE}]: unplayable preloaded blob created/tried (${corruptInfo.blobsCreated > blobsBeforeCorrupt}/${corruptInfo.blobTried}) and fell back to HTTP without toast or double history (hist=${histForCorrupt})`);

      // c2 (FIX7 #5 + FIX9 #8): put 5 s Track 4 first; pause via loadstart before decode error, remove listener cleanly; Play resumes over HTTP
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        window.__pauseOnCorruptLoad = () => {
          if (window.pmPlayer.now().index === 1 && String(a.getAttribute('src') || '').startsWith('blob:')) {
            a.removeEventListener('loadstart', window.__pauseOnCorruptLoad);
            window.__pauseOnCorruptLoad = null;
            document.querySelector('#toggle').click();
          }
        };
        a.addEventListener('loadstart', window.__pauseOnCorruptLoad);
      });
      let readyWithError = false;
      let resumedHttpAfterPause = false;
      try {
        await page.evaluate((q) => window.pmPlayer.play(q), [
          { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
          { id: 8, uri: 'track:8', track_id: 8, title: 'Track Eight Pause Race', duration_ms: 800 },
        ]);
        readyWithError = await until(() => page.evaluate(() => {
          const a = document.querySelector('#browser');
          return a && a.paused && !!a.error && String(a.getAttribute('src') || '').startsWith('blob:');
        }), 8000);
        await page.evaluate(() => { window.__playEvents = []; });
        await page.click('#toggle');
        resumedHttpAfterPause = await until(() => page.evaluate(() => {
          const a = document.querySelector('#browser');
          return a && /\/v1\/library\/tracks\/8\/file/.test(a.getAttribute('src') || '') && window.__playEvents.some((e) => /\/v1\/library\/tracks\/8\/file/.test(e.src));
        }), 4000);
      } finally {
        await page.evaluate(() => {
          const a = document.querySelector('#browser');
          if (window.__pauseOnCorruptLoad) { a.removeEventListener('loadstart', window.__pauseOnCorruptLoad); window.__pauseOnCorruptLoad = null; }
        });
      }
      check(!!readyWithError && !!resumedHttpAfterPause,
        `Part 2 c2 [${ENGINE}]: Play after pause on unplayable preloaded blob resumes over HTTP instead of staying silent`);

      // FIX9 #4 (09:375): if Play is pressed on a broken blob before audio.error is reported, NotSupportedError in browserResume falls back to HTTP
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 403, uri: 'track:4', track_id: 4, title: 'Track Four Early Play', duration_ms: 5000 },
      ]);
      const blobReadyForEarly = await until(() => page.evaluate(() => window.pmPlayer.now().index === 1 && String(document.querySelector('#browser').getAttribute('src') || '').startsWith('blob:')), 8000);
      await page.click('#toggle'); // Pause on active blob
      let earlyErrHttp = null;
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        window.__origAudioPlayEarly = a.play.bind(a);
        window.__playEvents = [];
        let rejectOnce = true;
        a.play = () => {
          if (rejectOnce && String(a.getAttribute('src') || '').startsWith('blob:')) {
            rejectOnce = false;
            return Promise.reject(new DOMException('cannot decode yet', 'NotSupportedError'));
          }
          return window.__origAudioPlayEarly();
        };
      });
      try {
        await page.click('#toggle'); // Resume while a.error is still null -> NotSupportedError catch falls back to HTTP
        earlyErrHttp = await until(() => page.evaluate(() => {
          const a = document.querySelector('#browser');
          return a && /\/v1\/library\/tracks\/4\/file/.test(a.getAttribute('src') || '') && window.__playEvents.some((e) => /\/v1\/library\/tracks\/4\/file/.test(e.src));
        }), 4000);
      } finally {
        await page.evaluate(() => {
          const a = document.querySelector('#browser');
          if (window.__origAudioPlayEarly) { a.play = window.__origAudioPlayEarly; window.__origAudioPlayEarly = null; }
        });
      }
      check(!!blobReadyForEarly && !!earlyErrHttp,
        `Part 2 [${ENGINE}]: Play on broken blob before audio.error populates falls back to HTTP on NotSupportedError (blob=${!!blobReadyForEarly}, http=${!!earlyErrHttp})`);

      // Pause-race in browserResume: if Pause runs between play() rejecting with NotSupportedError and catch running, stay paused
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 404, uri: 'track:4', track_id: 4, title: 'Track Four Pause Race', duration_ms: 5000 },
      ]);
      const blobReadyResumeRace = await until(() => page.evaluate(() => window.pmPlayer.now().index === 1 && String(document.querySelector('#browser').getAttribute('src') || '').startsWith('blob:')), 8000);
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) [data-npt="toggle"]');
      await page.click('#nowplaying [data-npt="toggle"]'); // Pause on active blob
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        window.__origAudioPlayRace = a.play.bind(a);
        window.__playEvents = [];
        let raceOnce = true;
        a.play = () => {
          if (raceOnce && String(a.getAttribute('src') || '').startsWith('blob:')) {
            raceOnce = false;
            Object.defineProperty(a, 'paused', { get: () => false, configurable: true });
            queueMicrotask(() => {
              document.querySelector('#toggle')?.click();
              delete a.paused;
              a.dispatchEvent(new Event('pause'));
            });
            return Promise.reject(new DOMException('cannot decode yet', 'NotSupportedError'));
          }
          return window.__origAudioPlayRace();
        };
      });
      let resumeRaceStayedPaused = false;
      try {
        await page.click('#nowplaying [data-npt="toggle"]');
        await sleep(180);
        resumeRaceStayedPaused = await page.evaluate(() => {
          const a = document.querySelector('#browser');
          delete a.paused;
          return !!(a && a.paused && String(a.getAttribute('src') || '').startsWith('blob:') && !window.__playEvents.some((e) => /\/v1\/library\/tracks\/4\/file/.test(e.src)));
        });
      } finally {
        await page.evaluate(() => {
          const a = document.querySelector('#browser');
          delete a.paused;
          if (window.__origAudioPlayRace) { a.play = window.__origAudioPlayRace; window.__origAudioPlayRace = null; }
        });
        await page.keyboard.press('Escape');
        await page.waitForSelector('#nowplaying', { state: 'hidden' });
      }
      check(!!blobReadyResumeRace && resumeRaceStayedPaused,
        `Part 2 [${ENGINE}]: Pause between NotSupportedError and browserResume catch stays paused without HTTP fallback (blob=${!!blobReadyResumeRace}, stayedPaused=${resumeRaceStayedPaused})`);

      // Pause-race in browserPlay (usedBlob): if Pause runs between blob play() rejecting with NotSupportedError and catch running, stay paused
      const blobsBeforeUsedRace = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Pause Race', duration_ms: 800 },
      ]);
      const usedBlobReady = await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, blobsBeforeUsedRace), 5000);
      const t2HitsBeforeUsedRace = srv.hits.filter((h) => h.path === '/v1/library/tracks/2/file' && h.ahead !== '1').length;
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        window.__origAudioPlayUsedRace = a.play.bind(a);
        window.__playEvents = [];
        let raceOnce = true;
        a.play = () => {
          if (raceOnce && String(a.getAttribute('src') || '').startsWith('blob:')) {
            raceOnce = false;
            Object.defineProperty(a, 'paused', { get: () => false, configurable: true });
            queueMicrotask(() => {
              document.querySelector('#toggle')?.click();
              delete a.paused;
              a.dispatchEvent(new Event('pause'));
            });
            return Promise.reject(new DOMException('cannot decode blob', 'NotSupportedError'));
          }
          return window.__origAudioPlayUsedRace();
        };
        a.dispatchEvent(new Event('ended'));
      });
      let usedRaceStayedPaused = false;
      try {
        await sleep(180);
        usedRaceStayedPaused = await page.evaluate(() => {
          const a = document.querySelector('#browser');
          delete a.paused;
          return !!(a && a.paused && window.pmPlayer.now().index === 1 && !document.querySelector('#playspin') && !window.__playEvents.some((e) => /\/v1\/library\/tracks\/2\/file/.test(e.src)));
        });
      } finally {
        await page.evaluate(() => {
          const a = document.querySelector('#browser');
          if (window.__origAudioPlayUsedRace) { a.play = window.__origAudioPlayUsedRace; window.__origAudioPlayUsedRace = null; }
        });
      }
      const t2HitsAfterUsedRace = srv.hits.filter((h) => h.path === '/v1/library/tracks/2/file' && h.ahead !== '1').length;
      check(!!usedBlobReady && usedRaceStayedPaused && t2HitsAfterUsedRace === t2HitsBeforeUsedRace,
        `Part 2 [${ENGINE}]: Pause between NotSupportedError and browserPlay usedBlob catch stays paused without HTTP fallback (blob=${!!usedBlobReady}, stayedPaused=${usedRaceStayedPaused}, liveHits=${t2HitsBeforeUsedRace}->${t2HitsAfterUsedRace})`);

      // Pause while playing, then immediately resume on active blob before queued 'pause' event fires -> NotSupportedError still falls back to HTTP
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two PauseThenPlay', duration_ms: 800 },
      ]);
      const ptpBlobReady = await until(() => page.evaluate(() => window.pmPlayer.now().index === 1 && String(document.querySelector('#browser').getAttribute('src') || '').startsWith('blob:') && !document.querySelector('#browser').paused), 8000);
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) [data-npt="toggle"]');
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        const origPlay = a.play.bind(a);
        window.__origAudioPlayPtp = origPlay;
        window.__playEvents = [];
        let rejectOnce = true;
        // Pause via Now playing while playing (queues async 'pause' task), then immediately Play via bar #toggle (browserResume)
        document.querySelector('#nowplaying [data-npt="toggle"]')?.click();
        a.play = () => {
          if (rejectOnce && String(a.getAttribute('src') || '').startsWith('blob:')) {
            rejectOnce = false;
            return new Promise((_, rej) => setTimeout(() => rej(new DOMException('cannot decode blob', 'NotSupportedError')), 60));
          }
          return origPlay();
        };
        document.querySelector('#toggle')?.click();
      });
      const ptpRecoveredHttp = await until(() => page.evaluate(() => {
        const a = document.querySelector('#browser');
        return !!(a && /\/v1\/library\/tracks\/2\/file/.test(a.getAttribute('src') || '') && window.__playEvents.some((e) => /\/v1\/library\/tracks\/2\/file/.test(e.src)));
      }), 4000);
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        if (window.__origAudioPlayPtp) { a.play = window.__origAudioPlayPtp; window.__origAudioPlayPtp = null; }
      });
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      check(!!ptpBlobReady && !!ptpRecoveredHttp,
        `Part 2 [${ENGINE}]: Pause then immediate Play before async pause event still falls back to HTTP on NotSupportedError (blob=${!!ptpBlobReady}, http=${!!ptpRecoveredHttp})`);

      // c3 + d4: 5 s Track 4 first -> preloaded 5 s Track 4 (id: 402) breaks mid-song -> picks up from HTTP URL, and browserSeek during due pickup also switches off blob: to HTTP URL
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 402, uri: 'track:4', track_id: 4, title: 'Track Four Blob Break', duration_ms: 5000 },
      ]);
      const t4BlobForErr = await until(() => page.evaluate(() => {
        const a = document.querySelector('#browser');
        return window.pmPlayer.now().index === 1 && a && a.src.startsWith('blob:') && !a.paused && a.readyState >= 1 ? a.src : null;
      }), 8000);
      const t4HitsBeforeErr = srv.hits.filter((h) => h.path === '/v1/library/tracks/4/file').length;
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npseek');
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        try { a.currentTime = 0.2; } catch {}
        a.dispatchEvent(new Event('error'));
      });
      // Immediately seek while midRetry pickup is pending -> browserSeek switches off blob: to HTTP URL
      const seekBox = await page.locator('#npseek').boundingBox();
      await page.mouse.click(seekBox.x + seekBox.width * 0.3, seekBox.y + seekBox.height / 2);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      const errRecoveredHttp = await until(() => page.evaluate(() => {
        const a = document.querySelector('#browser');
        return a && !a.src.startsWith('blob:') && /\/v1\/library\/tracks\/4\/file/.test(a.getAttribute('src') || '');
      }), 10000);
      const t4HitsAfterErr = await until(() => srv.hits.filter((h) => h.path === '/v1/library/tracks/4/file').length > t4HitsBeforeErr, 8000);
      check(!!t4BlobForErr && !!errRecoveredHttp && !!t4HitsAfterErr,
        `Part 2 [${ENGINE}]: mid-song error + seek on preloaded blob retries via HTTP URL (${t4BlobForErr ? 'had-blob' : 'no-blob'}, http=${!!errRecoveredHttp})`);

      // Case C: Invalidations (queue remove, shuffle, repeat-one + history + fallback, zone switch)
      const blobsBeforeQEdit = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
      ]);
      const qEditBlobReady = await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, blobsBeforeQEdit), 4000);
      await page.click('#np');
      await page.waitForSelector('.np-dockbtn[data-npsheet="queue"]');
      await page.click('.np-dockbtn[data-npsheet="queue"]');
      await page.waitForSelector('#npqfull');
      await page.click('#npqfull');
      await page.waitForSelector('.list.queue [data-qrow="1"]');
      const revokedBeforeQEdit = await page.evaluate(() => window.__blobUrlsRevoked.length);
      await page.click('[data-qmore="1"]');
      await page.waitForSelector('.popover.menu:not([hidden])');
      await page.click('.popover.menu .pop-item:has-text("Remove")');
      const t1PreloadedAfterRemove = await until(() => srv.hits.some((h) => h.path === '/v1/library/tracks/1/file' && h.ahead === '1'), 4000);
      const revokedAfterQEdit = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(!!qEditBlobReady && !!t1PreloadedAfterRemove && revokedAfterQEdit > revokedBeforeQEdit,
        `Part 2 [${ENGINE}]: queue remove revokes stale preload (${revokedBeforeQEdit} -> ${revokedAfterQEdit}) and preloads new next track`);

      // Toggle shuffle -> revokes preload
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) [data-npt="shuffle"]');
      const createdBeforeShuf = await page.evaluate((q) => {
        const n = window.__blobUrlsCreated.length;
        window.pmPlayer.play(q);
        return n;
      }, [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
      ]);
      const shufBlobReady = await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, createdBeforeShuf), 4000);
      const revokedBeforeShuffle = await page.evaluate(() => window.__blobUrlsRevoked.length);
      await page.click('#nowplaying [data-npt="shuffle"]');
      await sleep(120);
      const revokedAfterShuffle = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(!!shufBlobReady && revokedAfterShuffle > revokedBeforeShuffle,
        `Part 2 [${ENGINE}]: toggling shuffle revokes stale preloaded blob (${revokedBeforeShuffle} -> ${revokedAfterShuffle})`);
      await page.click('#nowplaying [data-npt="shuffle"]'); // restore shuffle=off for subsequent ordered queue checks

      // Cycle repeat to 'one' -> c2 + c4 #2: observe actual second play event AND /library/history post
      await page.click('#nowplaying [data-npt="repeat"]'); // all
      await page.click('#nowplaying [data-npt="repeat"]'); // one
      const histBeforeRepeat = srv.historyPosts.length;
      const hitsBeforeRepeatOne = srv.hits.filter((h) => h.path === '/v1/library/tracks/2/file').length;
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        window.__repeatPlays = 0;
        window.__repeatEnds = 0;
        a.addEventListener('play', () => { window.__repeatPlays++; });
        a.addEventListener('ended', () => { window.__repeatEnds++; });
      });
      const t1BeforePlay = srv.hits.filter((h) => h.path === '/v1/library/tracks/1/file').length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      const t1StartedRepeat = await until(() => srv.hits.filter((h) => h.path === '/v1/library/tracks/1/file').length > t1BeforePlay, 2000);
      const t1HitsAtStart = srv.hits.filter((h) => h.path === '/v1/library/tracks/1/file').length;
      const repeated = await until(() => page.evaluate(() => window.__repeatEnds >= 1 && window.__repeatPlays >= 2), 4000);
      await sleep(100);
      const hitsAfterRepeatOne = srv.hits.filter((h) => h.path === '/v1/library/tracks/2/file').length;
      const t1HitsAfterRepeat = srv.hits.filter((h) => h.path === '/v1/library/tracks/1/file').length;
      const repeatHistoryCount = srv.historyPosts.slice(histBeforeRepeat).filter((h) => h.body?.track_id === 1).length;
      const stayedOnTrack0 = await page.evaluate(() => window.pmPlayer.now().index === 0);
      check(!!t1StartedRepeat && !!repeated && stayedOnTrack0 && hitsAfterRepeatOne === hitsBeforeRepeatOne && t1HitsAfterRepeat === t1HitsAtStart && repeatHistoryCount >= 2,
        `Part 2 [${ENGINE}]: repeat-one replays Track 1 from buffer via ended->play (${repeatHistoryCount} history posts, t1=${t1HitsAtStart}->${t1HitsAfterRepeat}) without fetching Track 2`);

      // c2 + d1 + d4: if audio.play() rejects ~300 ms AFTER first history post answered, wait networkState !== 2 first; falls back without double history count
      const t4BeforeRefused = srv.hits.filter((h) => h.path === '/v1/library/tracks/4/file').length;
      const histBeforeRefusedRep = srv.historyPosts.length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      const t4Started = await until(() => srv.hits.filter((h) => h.path === '/v1/library/tracks/4/file').length > t4BeforeRefused, 3000);
      const canPlayLong = await until(() => page.evaluate(() => {
        const a = document.querySelector('#browser');
        const dur = a && a.duration;
        return a && !a.paused && a.networkState !== 2 && Number.isFinite(dur) && dur > 1 && a.buffered && a.buffered.length && a.buffered.end(a.buffered.length - 1) >= dur - 0.5;
      }), 4000);
      await until(() => srv.historyPosts.slice(histBeforeRefusedRep).some((h) => h.body?.track_id === 4), 2000);
      await sleep(100);
      const histBeforeRefusedEnd = srv.historyPosts.length;
      const hitsBeforeRefusedRep = srv.hits.filter((h) => h.path === '/v1/library/tracks/4/file').length;
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        const origPlay = a.play.bind(a);
        let once = true;
        a.play = () => {
          if (once) {
            once = false;
            return new Promise((_, rej) => setTimeout(() => rej(new DOMException('blocked', 'NotAllowedError')), 300));
          }
          return origPlay();
        };
        a.dispatchEvent(new Event('ended'));
      });
      const fallbackFetched = await until(() => srv.hits.filter((h) => h.path === '/v1/library/tracks/4/file').length > hitsBeforeRefusedRep, 4000);
      await sleep(150);
      const histAfterRefusedRep = srv.historyPosts.slice(histBeforeRefusedEnd).filter((h) => h.body?.track_id === 4).length;
      const fallbackPlaying = await page.evaluate(() => !document.querySelector('#browser').paused);
      check(!!t4Started && !!canPlayLong && !!fallbackFetched && fallbackPlaying && histAfterRefusedRep === 1,
        `Part 2 [${ENGINE}]: repeat-one play() delayed rejection falls back to browserPlay with single history count (fetched=${!!fallbackFetched}, playing=${fallbackPlaying}, hist=${histAfterRefusedRep})`);

      await page.click('#nowplaying [data-npt="repeat"]'); // off
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });

      // Clear on pause + mid-preload reader cancel/abort checks (FIX7 #4 & #11): skip, pause, and zone change during in-flight slow preload
      srv.aheadMode.set(2, 'slow');
      // 1) Pause mid-preload
      srv.abortedPreloads.length = 0;
      const hitsBeforePauseAbort = srv.hits.length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Slow', duration_ms: 800 },
      ]);
      const midPauseAsked = await until(() => srv.hits.slice(hitsBeforePauseAbort).some((h) => h.path === '/v1/library/tracks/2/file' && h.ahead === '1'), 4000);
      const pausedBeforeToggle = await page.evaluate(() => document.querySelector('#browser')?.paused);
      await page.click('#toggle'); // Pause mid-preload
      const abortedOnPause = await until(() => srv.abortedPreloads.includes(2), 3000);
      check(!!midPauseAsked && !!abortedOnPause, `Part 2 [${ENGINE}]: Pause mid-preload cancels reader/request on server (asked=${!!midPauseAsked}, aborted=${!!abortedOnPause}, pausedBefore=${pausedBeforeToggle})`);

      // 2) FIX9 #6 (09:39): #next / [data-npt="next"] mid-preload cancels Track 2's slow preload and sends 1 non-ahead request for Track 2; tapping 3rd song row cancels Track 2 preload too
      srv.abortedPreloads.length = 0;
      const hitsBeforeNextSkip = srv.hits.length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Slow', duration_ms: 800 },
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One Third', duration_ms: 800 },
      ]);
      await until(() => srv.hits.slice(hitsBeforeNextSkip).some((h) => h.path === '/v1/library/tracks/2/file' && h.ahead === '1'), 4000);
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) [data-npt="next"]');
      srv.holdLiveTrack2 = true;
      let abortedOnNext = null;
      let t2LiveAfterNext = null;
      try {
        await page.click('#nowplaying [data-npt="next"]');
        // Preload must cancel immediately on skip even while Track 2 live HTTP headers are still held (networkState === 2)
        abortedOnNext = await until(() => srv.abortedPreloads.includes(2), 2500);
        t2LiveAfterNext = await until(() => {
          const arr = srv.hits.slice(hitsBeforeNextSkip).filter((h) => h.path === '/v1/library/tracks/2/file' && h.ahead !== '1');
          return arr.length >= 1 ? arr : null;
        }, 3000);
      } finally {
        srv.holdLiveTrack2 = false;
        if (srv.releaseLiveTrack2) srv.releaseLiveTrack2();
      }
      await sleep(80);
      const t2LiveCount = srv.hits.slice(hitsBeforeNextSkip).filter((h) => h.path === '/v1/library/tracks/2/file' && h.ahead !== '1').length;
      check(!!abortedOnNext && !!t2LiveAfterNext && t2LiveCount === 1,
        `Part 2 [${ENGINE}]: Next mid-preload cancels slow preload (${!!abortedOnNext}) and starts 1 live Track 2 request (${t2LiveCount})`);

      // Pause 0.8 s Track 2 before opening Queue so WebKit ended-swap doesn't race opening the queue sheet or the next pmPlayer.play([4, 2, 8])
      await page.evaluate(() => { const a = document.querySelector('#browser'); if (a && !a.paused) document.querySelector('#nowplaying [data-npt="toggle"]')?.click(); });
      srv.abortedPreloads.length = 0;
      await page.waitForSelector('.np-dockbtn[data-npsheet="queue"]');
      await page.click('.np-dockbtn[data-npsheet="queue"]');
      await page.waitForSelector('#npqfull');
      await page.click('#npqfull');
      await page.waitForSelector('.list.queue [data-qi="2"]');
      const hitsBeforeRowSkip = srv.hits.length;
      srv.holdHttpTrack8 = true;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Slow', duration_ms: 800 },
        { id: 8, uri: 'track:8', track_id: 8, title: 'Track Eight Held', duration_ms: 800 },
      ]);
      await page.waitForSelector('.list.queue [data-qi="2"]');
      const rowPreAsked = await until(() => srv.hits.slice(hitsBeforeRowSkip).some((h) => h.path === '/v1/library/tracks/2/file' && h.ahead === '1'), 5000);
      await page.click('.list.queue [data-qi="2"]');
      // Preload must cancel immediately on skip even while Track 8 HTTP headers are still held (networkState === 2)
      const abortedOnRow = await until(() => srv.abortedPreloads.includes(2), 2000);
      srv.holdHttpTrack8 = false;
      if (srv.releaseHttpTrack8) srv.releaseHttpTrack8();
      const rowSwitched = await until(() => page.evaluate(() => window.pmPlayer.now().index === 2 && /\/v1\/library\/tracks\/8\/file/.test(window.pmPlayer.now().src)), 3000);
      await sleep(80);
      const t8LiveCount = srv.hits.slice(hitsBeforeRowSkip).filter((h) => h.path === '/v1/library/tracks/8/file' && h.ahead !== '1').length;
      check(!!rowPreAsked && !!abortedOnRow && !!rowSwitched && t8LiveCount === 1, `Part 2 [${ENGINE}]: tapping 3rd song row mid-preload cancels slow preload (${!!abortedOnRow}, asked=${!!rowPreAsked}) and plays 3rd song (${t8LiveCount} live req)`);

      // FIX9 #1 (browserSeek): partway-buffered song [2.0..5.0] keeps preload on seek inside [2.0..5.0], cancels preload on seek before buffered range
      srv.abortedPreloads.length = 0;
      const hitsBeforeSeekClear = srv.hits.length;
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        Object.defineProperty(a, 'buffered', { get: () => ({ length: 1, start: () => 2.0, end: () => 5.0 }), configurable: true });
      });
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Partway', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Slow', duration_ms: 800 },
      ]);
      await until(() => srv.hits.slice(hitsBeforeSeekClear).some((h) => h.path === '/v1/library/tracks/2/file' && h.ahead === '1'), 4000);
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npseek');
      const seekBoxPartway = await page.locator('#npseek').boundingBox();
      await page.mouse.click(seekBoxPartway.x + seekBoxPartway.width * 0.6, seekBoxPartway.y + seekBoxPartway.height / 2); // ~3.0 s (inside [2.0..5.0])
      await sleep(120);
      const abortedInsideBuf = srv.abortedPreloads.includes(2);
      await page.mouse.click(seekBoxPartway.x + seekBoxPartway.width * 0.1, seekBoxPartway.y + seekBoxPartway.height / 2); // ~0.5 s (outside [2.0..5.0])
      const abortedOutsideBuf = await until(() => srv.abortedPreloads.includes(2), 3000);
      const t2AheadCountSeek = srv.hits.slice(hitsBeforeSeekClear).filter((h) => h.path === '/v1/library/tracks/2/file' && h.ahead === '1').length;
      // Pause and remove faked buffered before closing so no extra Track 2 preload can bleed into the Zone change step
      await page.click('#nowplaying [data-npt="toggle"]');
      await page.waitForFunction(() => document.querySelector('#browser')?.paused === true);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      await page.evaluate(() => { delete document.querySelector('#browser').buffered; });
      await sleep(80);
      check(!abortedInsideBuf && !!abortedOutsideBuf && t2AheadCountSeek === 1,
        `Part 2 [${ENGINE}]: seek inside buffered [2..5s] keeps preload (aborted=${abortedInsideBuf}), seek before buffered cancels preload (aborted=${!!abortedOutsideBuf}, ahead=${t2AheadCountSeek})`);

      // Unified buffer tail check: buffered [0..4.55s] on 5s song reaches end target (4.5s) and preloads; seeking to 4.85s in the tail keeps preload instead of revoking it
      srv.abortedPreloads.length = 0;
      const hitsBeforeTailSeek = srv.hits.length;
      await page.evaluate(() => {
        const a = document.querySelector('#browser');
        Object.defineProperty(a, 'buffered', { get: () => ({ length: 1, start: () => 0.0, end: () => 4.55 }), configurable: true });
      });
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Tail', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Tail', duration_ms: 800 },
      ]);
      const tailAhead = await until(() => srv.hits.slice(hitsBeforeTailSeek).some((h) => h.path === '/v1/library/tracks/2/file' && h.ahead === '1'), 4000);
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) #npseek');
      // (this server gives no ranges, so the browser itself goes back to 0: what counts is that the seek was asked for)
      await page.evaluate(() => { window.__tail = {}; document.querySelector('#browser').addEventListener('seeking', () => { window.__tail.seeking = true; }, { once: true }); document.addEventListener('change', (e) => { if (e.target.id === 'npseek') window.__tail.at = Number(e.target.value); }, { capture: true, once: true }); });
      const seekBoxTail = await page.locator('#npseek').boundingBox();
      await page.locator('#npseek').click({ position: { x: seekBoxTail.width * 0.97, y: seekBoxTail.height / 2 } }); // ~4.85 s (in buffered tail)
      const tailAt = await until(() => page.evaluate(() => (window.__tail.seeking && window.__tail.at > 920 ? window.__tail.at : null)), 3000);
      await sleep(120);
      const abortedTailBuf = srv.abortedPreloads.includes(2);
      await page.click('#nowplaying [data-npt="toggle"]');
      await page.waitForFunction(() => document.querySelector('#browser')?.paused === true);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#nowplaying', { state: 'hidden' });
      await page.evaluate(() => { delete document.querySelector('#browser').buffered; });
      await sleep(80);
      check(!!tailAhead && !!tailAt && !abortedTailBuf,
        `Part 2 [${ENGINE}]: seek into buffered tail [4.85s when buffered 0..4.55s] keeps preload (ahead=${!!tailAhead}, at ${JSON.stringify(tailAt)}, aborted=${abortedTailBuf})`);

      // 3) Zone switch mid-preload (navigate to Zones first so clicking [data-zsel="z1"] hits directly without navigation delay)
      await page.click('.bnav[data-bnav="zones"]');
      await page.waitForSelector('[data-zsel="z1"]');
      const hitsBeforeZoneAbort = srv.hits.length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Slow', duration_ms: 800 },
      ]);
      const zonePreAsked = await until(() => srv.hits.slice(hitsBeforeZoneAbort).some((h) => h.path === '/v1/library/tracks/2/file' && h.ahead === '1'), 4000);
      srv.abortedPreloads.length = 0;
      const pickZoneCard = async (id) => {
        const picked = await until(() => page.evaluate((z) => {
          const b = document.querySelector(`[data-zsel="${z}"]`);
          if (b) { b.scrollIntoView({ block: 'center' }); b.click(); }
          return !document.querySelector(`[data-zsel="${z}"]`) && !!document.querySelector('[data-zsel]');
        }, id), 4000);
        if (!picked) throw new Error(`pickZoneCard(${id}) failed`);
      };
      await pickZoneCard('z1');
      const abortedOnZone = await until(() => srv.abortedPreloads.includes(2), 3000);
      check(!!zonePreAsked && !!abortedOnZone, `Part 2 [${ENGINE}]: Zone change mid-preload cancels reader/request on server (asked=${!!zonePreAsked}, aborted=${!!abortedOnZone})`);
      srv.aheadMode.delete(2);
      await pickZoneCard('browser');
      await sleep(100);

      // Pause clears already-ready preloaded blob too
      const createdBeforePause = await page.evaluate((q) => {
        const n = window.__blobUrlsCreated.length;
        window.pmPlayer.play(q);
        return n;
      }, [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      const pauseBlobReady = await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, createdBeforePause), 4000);
      const revokedBeforePause = await page.evaluate(() => window.__blobUrlsRevoked.length);
      await page.click('#toggle');
      await sleep(120);
      const revokedAfterPause = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(!!pauseBlobReady && revokedAfterPause > revokedBeforePause,
        `Part 2 [${ENGINE}]: Pause revokes ready preloaded blob (${revokedBeforePause} -> ${revokedAfterPause})`);

      // Switching zone away from "This browser" revokes ready preloaded blob
      const createdBeforeZone = await page.evaluate((q) => {
        const n = window.__blobUrlsCreated.length;
        window.pmPlayer.play(q);
        return n;
      }, [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      const zoneBlobReady = await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, createdBeforeZone), 4000);
      const revokedBeforeZone = await page.evaluate(() => window.__blobUrlsRevoked.length);
      await page.click('.bnav[data-bnav="zones"]');
      await pickZoneCard('z1');
      await sleep(120);
      const revokedAfterZone = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(!!zoneBlobReady && revokedAfterZone > revokedBeforeZone,
        `Part 2 [${ENGINE}]: switching zone away from browser clears/revokes preloaded blob (${revokedBeforeZone} -> ${revokedAfterZone})`);
      await pickZoneCard('browser');
      await sleep(100);

      // Identity check at ended (FIX7 #11): if next queue entry differs from the preloaded item, takePreloadedBlob rejects & revokes it and plays the current next item over HTTP
      const createdBeforeIdentity = await page.evaluate((q) => { const n = window.__blobUrlsCreated.length; window.pmPlayer.play(q); return n; }, [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Identity', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Prepared', duration_ms: 800 },
      ]);
      const idBlobReady = await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, createdBeforeIdentity), 4000);
      const revokedBeforeIdentity = await page.evaluate(() => window.__blobUrlsRevoked.length);
      const t1HitsBeforeIdentity = srv.hits.filter((h) => h.path === '/v1/library/tracks/1/file').length;
      await page.evaluate(() => {
        window.pmPlayer.queue()[1] = { id: 1, uri: 'track:1', track_id: 1, title: 'Track One Replaced', duration_ms: 800 };
        document.querySelector('#browser').dispatchEvent(new Event('ended'));
      });
      const idSwitchedHttp = await until(() => page.evaluate(() => {
        const a = document.querySelector('#browser');
        const src = String((a && a.getAttribute('src')) || '');
        return window.pmPlayer.now().index === 1 && !src.startsWith('blob:') && src.includes('/v1/library/tracks/1/file');
      }), 3000);
      const t1FetchedOnIdentity = await until(() => srv.hits.filter((h) => h.path === '/v1/library/tracks/1/file').length > t1HitsBeforeIdentity, 2000);
      const revokedAfterIdentity = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(!!idBlobReady && !!idSwitchedHttp && !!t1FetchedOnIdentity && revokedAfterIdentity > revokedBeforeIdentity,
        `Part 2 [${ENGINE}]: ended identity check rejects & revokes mismatched preloaded blob (${revokedBeforeIdentity} -> ${revokedAfterIdentity}) and plays HTTP replacement`);

      // Case D (FIX7 #4): TIDAL streaming track preload carries x-pm-ahead: 1 & x-pm-player matching webStreamUrl pmp, without pms
      const hitsBeforeTidal = srv.hits.length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'tidal:track:444', title: 'TIDAL Now', duration_ms: 5000 },
        { id: 99, uri: 'tidal:track:999', title: 'TIDAL Next', duration_ms: 800 },
      ]);
      const tidalActive = await until(() => srv.hits.slice(hitsBeforeTidal).find((h) => h.path === '/v1/sources/tidal/stream/444'), 4000);
      const tidalPreload = await until(() => srv.hits.slice(hitsBeforeTidal).find((h) => h.path === '/v1/sources/tidal/stream/999'), 6000);
      check(!!tidalActive && !!tidalPreload && tidalPreload.ahead === '1' && tidalPreload.player === tidalActive.pmp && tidalPreload.pms === null,
        `Part 2 [${ENGINE}]: streaming preload sends x-pm-ahead: 1 and x-pm-player matching webStreamUrl pmp without pms (${JSON.stringify(tidalPreload)})`);

      check(errors.length === 0, `Part 2 [${ENGINE}]: zero page errors (${errors.join('; ')})`);
      await page.screenshot({ path: path.join(SHOTS, 'safari-playback-end.png') });
      await context.close();
    }

    // 2) Restored paused browser queue after reload does not auto-play or preload next track (paused-while-buffered guard is tested right below)
    {
      const { context, page } = await openPage(390, 844, { mobile: true });
      const hitsBefore = srv.hits.length;
      await context.addInitScript(() => {
        localStorage.setItem('pm.browserQueue', JSON.stringify([
          { id: 10, uri: 'track:4', track_id: 4, title: 'Restored Track', duration_ms: 5000 },
          { id: 11, uri: 'track:2', track_id: 2, title: 'Next Unfetched', duration_ms: 800 },
        ]));
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 10, pos: 2 }));
      });
      await page.goto(`${ORIGIN}/`);
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Restored Track');
      await sleep(500);
      const restoredPaused = await page.evaluate(() => { const a = document.querySelector('#browser'); return a && a.paused; });
      const t2Prefetched = srv.hits.slice(hitsBefore).filter((h) => h.path === '/v1/library/tracks/2/file');
      check(!!restoredPaused && t2Prefetched.length === 0, `Part 2 [${ENGINE}]: paused/restored queue does NOT play or preload next track (paused=${!!restoredPaused}, fetches=${t2Prefetched.length})`);

      // Pause while buffered to end (with repeat one -> pause -> repeat off) must NOT preload next track (tests audioEl.paused guard directly)
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) [data-npt="repeat"]');
      await page.click('#nowplaying [data-npt="repeat"]'); // all
      await page.click('#nowplaying [data-npt="repeat"]'); // one
      const hitsBeforePausedBuf = srv.hits.length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Buffered', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two Wait', duration_ms: 800 },
      ]);
      const bufReady = await until(() => page.evaluate(() => {
        const a = document.querySelector('#browser');
        const dur = a && a.duration;
        return a && !a.paused && a.networkState !== 2 && Number.isFinite(dur) && dur > 1 && a.buffered && a.buffered.length && a.buffered.end(a.buffered.length - 1) >= dur - 0.5;
      }), 5000);
      await page.waitForFunction(() => document.querySelector('#nowplaying [data-npt="toggle"]')?.getAttribute('aria-label') === 'Pause');
      await page.click('#nowplaying [data-npt="toggle"]'); // Pause while fully buffered
      await page.waitForFunction(() => document.querySelector('#browser')?.paused === true);
      await page.click('#nowplaying [data-npt="repeat"]'); // off -> calls clearPreload(); maybePreloadNext() while paused & buffered
      await sleep(250);
      const t2WhilePausedBuf = srv.hits.slice(hitsBeforePausedBuf).filter((h) => h.path === '/v1/library/tracks/2/file');
      check(!!bufReady && t2WhilePausedBuf.length === 0,
        `Part 2 [${ENGINE}]: paused fully-buffered track does NOT preload next track (buffered=${!!bufReady}, fetches=${t2WhilePausedBuf.length})`);
      await page.close().catch(() => {});
      await context.close();
    }
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
