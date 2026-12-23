// Safari / mobile browser gapless next-song preload, single-<audio> swap, memory limits, and
// Media Session state checks (Part 2). Real audio elements with WAV fixtures, zero node/network.
//   node tools/ui-safari-playback.js [repo] [shots] [--engine chromium|webkit]
const pw = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const args = process.argv.slice(2);
const engineIdx = args.indexOf('--engine');
const ENGINE = engineIdx >= 0 ? args.splice(engineIdx, 2)[1] : (process.env.PM_PW_ENGINE || 'chromium');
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
    await sleep(50);
  }
  return null;
};

function makeWav(sec = 0.8, freq = 220) {
  const rate = 8000;
  const n = Math.round(rate * sec);
  const b = Buffer.alloc(44 + n * 2);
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
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * freq) / rate) * 1200), 44 + i * 2);
  return b;
}

const wavShort = makeWav(0.8, 220);
const wavNext = makeWav(0.8, 330);
const wavLong = makeWav(5.0, 440);

const makeTracks = () => [
  { ...fx.track, id: 1, title: 'Track One', duration_ms: 800 },
  { ...fx.track, id: 2, title: 'Track Two', duration_ms: 800 },
  { ...fx.track, id: 3, title: 'Track Three Huge', duration_ms: 800 },
  { ...fx.track, id: 4, title: 'Track Four Long', duration_ms: 5000 },
];

(async () => {
  const browserType = pw[ENGINE] || pw.chromium;
  const browser = await browserType.launch();
  try {
    // 1) Preload gating while current track still fetching -> preload on completion -> single-<audio> synchronous swap on ended + Media Session + cap + invalidation
    {
      const tracks = makeTracks();
      const hits = [];
      let blockTrack1 = false;
      let releaseTrack1 = null;
      const oversizedHead = new Map();
      const { context, page, state } = await fx.create(browser, 390, {
        mobile: true,
        realAudio: true,
        zone: 'browser',
        tracks,
        fixtures: {
          '/zones': { body: [{ id: 'z1', name: 'Kitchen', output: 'squeeze:1', transport: 'stopped', queue: [] }] },
          '/zones/z1': { body: { id: 'z1', name: 'Kitchen', output: 'squeeze:1', transport: 'stopped', queue: [] } },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [{ id: 'z1', name: 'Kitchen', output: 'squeeze:1', transport: 'stopped', queue: [] }] }));
      });

      await context.addInitScript(() => {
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
            window.__msUpdates.push({ t: Date.now(), ...s });
            if (origSetPos) return origSetPos(s);
          };
        }
      });

      await context.route(/\/v1\/(?:library\/tracks\/\d+\/file|sources\/tidal\/stream\/\d+)/, async (r) => {
        const req = r.request();
        const u = new URL(req.url());
        const hdrs = req.headers();
        hits.push({
          path: u.pathname,
          ahead: hdrs['x-pm-ahead'] || null,
          range: hdrs.range || null,
          pms: u.searchParams.get('pms') || null,
        });
        if (u.pathname === '/v1/library/tracks/1/file') {
          if (blockTrack1) {
            await new Promise((res) => { releaseTrack1 = res; });
          }
          return r.fulfill({
            status: 200,
            contentType: 'audio/wav',
            headers: { 'content-length': String(wavShort.length) },
            body: wavShort,
          });
        }
        if (u.pathname === '/v1/library/tracks/2/file') {
          return r.fulfill({
            status: 200,
            contentType: 'audio/wav',
            headers: { 'content-length': String(wavNext.length) },
            body: wavNext,
          });
        }
        if (u.pathname === '/v1/library/tracks/3/file') {
          if (hdrs['x-pm-ahead'] === '1' && oversizedHead.get('t3')) {
            return r.fulfill({
              status: 200,
              contentType: 'audio/flac',
              headers: { 'content-length': String(40 * 1024 * 1024) },
              body: wavShort,
            });
          }
          return r.fulfill({
            status: 200,
            contentType: 'audio/wav',
            headers: { 'content-length': String(wavShort.length) },
            body: wavShort,
          });
        }
        if (u.pathname === '/v1/library/tracks/4/file') {
          return r.fulfill({
            status: 200,
            contentType: 'audio/wav',
            headers: { 'content-length': String(wavLong.length) },
            body: wavLong,
          });
        }
        if (u.pathname === '/v1/library/tracks/5/file') {
          if (hdrs['x-pm-ahead'] === '1') {
            return r.fulfill({
              status: 200,
              contentType: 'audio/wav',
              body: Buffer.alloc(33 * 1024 * 1024),
            });
          }
          return r.fulfill({
            status: 200,
            contentType: 'audio/wav',
            headers: { 'content-length': String(wavShort.length) },
            body: wavShort,
          });
        }
        return r.fulfill({
          status: 200,
          contentType: 'audio/wav',
          headers: { 'content-length': String(wavNext.length) },
          body: wavNext,
        });
      });

      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/tracks');
      await page.waitForSelector('#zonename', { state: 'attached' });

      // Case A: Track 1 still fetching (simulated incomplete range / held response) -> Track 2 MUST NOT preload yet
      blockTrack1 = true;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      await sleep(300);
      const t2WhileLoading = hits.filter((h) => h.path === '/v1/library/tracks/2/file');
      check(t2WhileLoading.length === 0, `Part 2 [${ENGINE}]: next track is NOT preloaded while current track is still fetching`);

      // Release Track 1 -> Track 1 buffers -> Track 2 preloads automatically with x-pm-ahead: 1 into a blob: URL
      blockTrack1 = false;
      if (releaseTrack1) releaseTrack1();
      const preloadedBlob = await until(async () => page.evaluate(() => window.__blobUrlsCreated.length > 0));
      const t2HitsBeforeEnd = hits.filter((h) => h.path === '/v1/library/tracks/2/file');
      check(!!preloadedBlob && t2HitsBeforeEnd.length === 1 && t2HitsBeforeEnd[0].ahead === '1',
        `Part 2 [${ENGINE}]: next track preloaded with x-pm-ahead: 1 once Track 1 finished fetching (${t2HitsBeforeEnd.length} fetch)`);

      // Wait for natural ended -> swaps single <audio> synchronously onto preloaded blob: URL and plays with 0 extra fetch!
      const swappedToTrack2 = await until(async () => page.evaluate(() => {
        const a = document.querySelector('#browser');
        const n = window.pmPlayer.now();
        return n.index === 1 && a && a.src.startsWith('blob:') && !a.paused ? a.src : null;
      }), 5000);
      const t2HitsAfterEnd = hits.filter((h) => h.path === '/v1/library/tracks/2/file');
      const domAudioStats = await page.evaluate(() => ({
        count: document.querySelectorAll('audio').length,
        noWebAudio: !window.__audioCtxCreated,
        msTitle: navigator.mediaSession?.metadata?.title || '',
        msPositions: window.__msUpdates.length,
      }));
      check(!!swappedToTrack2 && t2HitsAfterEnd.length === 1,
        `Part 2 [${ENGINE}]: ended swaps single <audio> to preloaded blob: (${swappedToTrack2 ? 'blob' : 'none'}) without 2nd fetch (fetches=${t2HitsAfterEnd.length})`);
      check(domAudioStats.count === 1 && domAudioStats.noWebAudio,
        `Part 2 [${ENGINE}]: strictly 1 <audio> element (${domAudioStats.count}) and no Web Audio API (${domAudioStats.noWebAudio})`);
      check(domAudioStats.msTitle === 'Track Two' && domAudioStats.msPositions >= 1,
        `Part 2 [${ENGINE}]: Media Session metadata ("${domAudioStats.msTitle}") and setPositionState (${domAudioStats.msPositions} updates) active`);

      // When the last track (playing from a preloaded blob:) ends, active blob: is revoked cleanly
      // and pressing Play afterward replays it over HTTP without erroring on a revoked blob: URL.
      const endRevoked = await until(async () => page.evaluate((bUrl) => {
        const a = document.querySelector('#browser');
        return !a.getAttribute('src') && window.__blobUrlsRevoked.includes(bUrl);
      }, swappedToTrack2), 4000);
      check(!!endRevoked, `Part 2 [${ENGINE}]: end-of-queue revokes last preloaded blob: and clears <audio src>`);
      await page.click('#toggle');
      const replayedAfterEnd = await until(async () => page.evaluate(() => {
        const a = document.querySelector('#browser');
        return !a.paused && /\/v1\/library\/tracks\/2\/file/.test(a.getAttribute('src') || '');
      }), 4000);
      check(!!replayedAfterEnd, `Part 2 [${ENGINE}]: Play after preloaded end-of-queue replays via HTTP cleanly`);

      // Case B: Oversized track (> 32 MiB on phone) rejects Content-Length AND streaming chunks without Content-Length
      oversizedHead.set('t3', true);
      const blobsBeforeHuge = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
        { id: 3, uri: 'track:3', track_id: 3, title: 'Track Three Huge', duration_ms: 800 },
      ]);
      await until(() => hits.some((h) => h.path === '/v1/library/tracks/3/file' && h.ahead === '1'), 3000);
      await sleep(150);
      const blobsAfterHuge = await page.evaluate(() => window.__blobUrlsCreated.length);
      check(blobsAfterHuge === blobsBeforeHuge,
        `Part 2 [${ENGINE}]: >32 MiB track on phone rejected from preload buffer (blobs ${blobsBeforeHuge} -> ${blobsAfterHuge})`);
      const fellBackToHttp = await until(async () => page.evaluate(() => {
        const n = window.pmPlayer.now();
        return n.index === 1 && !n.src.startsWith('blob:') && /\/v1\/library\/tracks\/3\/file/.test(n.src);
      }), 5000);
      check(!!fellBackToHttp, `Part 2 [${ENGINE}]: oversized unpreloaded track still plays seamlessly via HTTP fallback on ended`);

      const blobsBeforeStreamCap = await page.evaluate(() => window.__blobUrlsCreated.length);
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
        { id: 5, uri: 'track:5', track_id: 5, title: 'Track Five Streamed Huge', duration_ms: 800 },
      ]);
      await until(() => hits.some((h) => h.path === '/v1/library/tracks/5/file' && h.ahead === '1'), 4000);
      await sleep(250);
      const blobsAfterStreamCap = await page.evaluate(() => window.__blobUrlsCreated.length);
      check(blobsAfterStreamCap === blobsBeforeStreamCap,
        `Part 2 [${ENGINE}]: streaming >32 MiB chunks without Content-Length aborted (blobs ${blobsBeforeStreamCap} -> ${blobsAfterStreamCap})`);

      // Case C: Invalidations (shuffle, repeat-one, queue remove) clear/revoke preloaded blob
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
      ]);
      const createdForC = await until(async () => {
        const c = await page.evaluate(() => window.__blobUrlsCreated.length);
        return c > blobsAfterStreamCap ? c : null;
      }, 4000);
      check(!!createdForC, `Part 2 [${ENGINE}]: long queue preloaded next song cleanly`);
      // Queue edit (Remove row 1) revokes stale Track 2 blob and preloads Track 1 instead!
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
      await until(() => hits.some((h) => h.path === '/v1/library/tracks/1/file' && h.ahead === '1'), 4000);
      const revokedAfterQEdit = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(revokedAfterQEdit > revokedBeforeQEdit,
        `Part 2 [${ENGINE}]: queue remove revokes stale preload (${revokedBeforeQEdit} -> ${revokedAfterQEdit}) and preloads new next track`);

      // Toggle shuffle -> clears and revokes previously preloaded blob!
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden]) [data-npt="shuffle"]');
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
      ]);
      const createdBeforeShuf = await page.evaluate(() => window.__blobUrlsCreated.length);
      await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, createdBeforeShuf), 4000);
      const revokedBeforeShuffle = await page.evaluate(() => window.__blobUrlsRevoked.length);
      await page.click('#nowplaying [data-npt="shuffle"]');
      await sleep(120);
      const revokedAfterShuffle = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(revokedAfterShuffle > revokedBeforeShuffle,
        `Part 2 [${ENGINE}]: toggling shuffle revokes stale preloaded blob (${revokedBeforeShuffle} -> ${revokedAfterShuffle})`);

      // Cycle repeat to 'one' on track 1 -> clears preload and repeat-one replays cleanly
      await page.click('#nowplaying [data-npt="repeat"]'); // all
      await page.click('#nowplaying [data-npt="repeat"]'); // one
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      const hitsBeforeRepeatOne = hits.filter((h) => h.path === '/v1/library/tracks/2/file').length;
      await sleep(1300);
      const hitsAfterRepeatOne = hits.filter((h) => h.path === '/v1/library/tracks/2/file').length;
      const stayedOnTrack0 = await page.evaluate(() => window.pmPlayer.now().index === 0);
      check(stayedOnTrack0 && hitsAfterRepeatOne === hitsBeforeRepeatOne,
        `Part 2 [${ENGINE}]: repeat-one replays Track 1 without fetching or advancing to Track 2`);
      await page.click('#nowplaying [data-npt="repeat"]'); // off
      await page.keyboard.press('Escape');
      await sleep(150);
      // Switching zone away from "This browser" clears/revokes preloaded blob
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 4, uri: 'track:4', track_id: 4, title: 'Track Four Long', duration_ms: 5000 },
        { id: 2, uri: 'track:2', track_id: 2, title: 'Track Two', duration_ms: 800 },
      ]);
      const createdBeforeZone = await page.evaluate(() => window.__blobUrlsCreated.length);
      await until(() => page.evaluate((n) => window.__blobUrlsCreated.length > n, createdBeforeZone), 4000);
      const revokedBeforeZone = await page.evaluate(() => window.__blobUrlsRevoked.length);
      await page.click('.bnav[data-bnav="zones"]');
      await page.waitForSelector('[data-zsel="z1"]');
      await page.click('[data-zsel="z1"]');
      await sleep(120);
      const revokedAfterZone = await page.evaluate(() => window.__blobUrlsRevoked.length);
      check(revokedAfterZone > revokedBeforeZone,
        `Part 2 [${ENGINE}]: switching zone away from browser clears/revokes preloaded blob (${revokedBeforeZone} -> ${revokedAfterZone})`);
      await page.click('[data-zsel="browser"]');
      await sleep(100);

      // Case D: TIDAL streaming track preload carries x-pm-ahead: 1 without interactive pms bump
      const hitsBeforeTidal = hits.length;
      await page.evaluate((q) => window.pmPlayer.play(q), [
        { id: 1, uri: 'track:1', track_id: 1, title: 'Track One', duration_ms: 800 },
        { id: 99, uri: 'tidal:track:999', title: 'TIDAL Next', duration_ms: 800 },
      ]);
      const tidalPreload = await until(() => hits.slice(hitsBeforeTidal).find((h) => h.path === '/v1/sources/tidal/stream/999'), 4000);
      check(!!tidalPreload && tidalPreload.ahead === '1' && tidalPreload.pms === null,
        `Part 2 [${ENGINE}]: streaming preload sends x-pm-ahead: 1 without interactive pms sequence (${JSON.stringify(tidalPreload)})`);

      check(state.errors.length === 0, `Part 2 [${ENGINE}]: zero page errors (${state.errors.join('; ')})`);
      await page.screenshot({ path: path.join(SHOTS, 'safari-playback-end.png') });
      await context.close();
    }

    // 2) Restored paused browser queue after reload MUST NOT preload next track while paused
    {
      const tracks = makeTracks();
      const hits = [];
      const { context, page } = await fx.create(browser, 390, {
        mobile: true,
        realAudio: true,
        zone: 'browser',
        tracks,
      });
      await context.route(/\/v1\/library\/tracks\/\d+\/file/, (r) => {
        const u = new URL(r.request().url());
        hits.push(u.pathname);
        return r.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'content-length': String(wavLong.length) }, body: wavLong });
      });
      await context.addInitScript(() => {
        localStorage.setItem('pm.browserQueue', JSON.stringify([
          { id: 10, uri: 'track:4', track_id: 4, title: 'Restored Track', duration_ms: 5000 },
          { id: 11, uri: 'track:2', track_id: 2, title: 'Next Unfetched', duration_ms: 800 },
        ]));
        localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 10, pos: 2 }));
      });
      await fx.go(page, '/');
      await page.waitForFunction(() => document.querySelector('#np .np-title')?.textContent === 'Restored Track');
      await sleep(700);
      const t2Prefetched = hits.filter((p) => p === '/v1/library/tracks/2/file');
      check(t2Prefetched.length === 0, `Part 2 [${ENGINE}]: paused/restored queue does NOT preload next track (${t2Prefetched.length})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
