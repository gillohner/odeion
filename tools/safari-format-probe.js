// Real macOS Safari format & Odeion playback probe via W3C WebDriver (safaridriver).
// Falls back to Playwright WebKit if --playwright is passed.
//   node tools/safari-format-probe.js [--port 4444] [--playwright]
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const ui = require('./ui-src');

const REPO = path.join(__dirname, '..');
const STATIC = path.join(REPO, 'crates/pm-web/static');
const FLAC_BUF = fs.readFileSync(path.join(REPO, 'crates/pm-library/tests/fixtures/ietf-60-mono-audio.flac'));
const WD_PORT = process.argv.includes('--port') ? Number(process.argv[process.argv.indexOf('--port') + 1]) : 4444;
const USE_PW = process.argv.includes('--playwright');
const SELF_TEST = process.argv.includes('--self-test');

function buildTinyWav() {
  const sr = 8000; const samples = 4000; const dataLen = samples * 2;
  const b = Buffer.alloc(44 + dataLen);
  b.write('RIFF', 0); b.writeUInt32LE(36 + dataLen, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(dataLen, 40);
  return b;
}
const WAV_BUF = buildTinyWav();

function startMediaServer() {
  const rangeHits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    if (p === '/media/test.flac' || p === '/media/test.wav') {
      const buf = p.endsWith('.flac') ? FLAC_BUF : WAV_BUF;
      const mime = p.endsWith('.flac') ? 'audio/flac' : 'audio/wav';
      const range = req.headers.range;
      rangeHits.push({ p, range: range || null });
      if (range && /^bytes=(\d+)-(\d*)$/.test(range)) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
        res.writeHead(206, {
          'Content-Type': mime,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${buf.length}`,
          'Content-Length': String(end - start + 1),
        });
        res.end(buf.subarray(start, end + 1));
      } else {
        res.writeHead(200, { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(buf.length) });
        res.end(buf);
      }
      return;
    }
    if (!p.startsWith('/v1/')) {
      const f = path.join(STATIC, p === '/' || !path.extname(p) ? 'index.html' : p.slice(1));
      const base = path.basename(f);
      if (ui.has(STATIC, base) && (fs.existsSync(f) || p === '/app.js')) {
        const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(f)] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(ui.read(STATIC, base));
      } else { res.writeHead(404); res.end(''); }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (p === '/v1/info') return res.end(JSON.stringify({ name: 'Safari Probe Node', offline: false, library: { tracks: 1, albums: 1, artists: 1, files: 1, missing_files: 0 } }));
    if (p === '/v1/me') return res.end(JSON.stringify({ role: 'owner', key: null, zones: null }));
    if (p === '/v1/zones' || p === '/v1/outputs' || p === '/v1/sources') return res.end('[]');
    res.end('{}');
  });
  return { server, rangeHits };
}

async function wd(method, endpoint, body) {
  const res = await fetch(`http://127.0.0.1:${WD_PORT}${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${endpoint} -> ${res.status}: ${JSON.stringify(data)}`);
  return data.value;
}

async function probePage(runEval, origin) {
  const formats = [
    ['FLAC', 'audio/flac'],
    ['MP3', 'audio/mpeg'],
    ['AAC (MP4)', 'audio/mp4; codecs="mp4a.40.2"'],
    ['ALAC (MP4)', 'audio/mp4; codecs="alac"'],
    ['Opus (WebM)', 'audio/webm; codecs="opus"'],
    ['Opus (CAF/Ogg)', 'audio/ogg; codecs="opus"'],
    ['WAV (PCM)', 'audio/wav; codecs="1"'],
    ['HLS (m3u8)', 'application/vnd.apple.mpegurl'],
  ];
  const res = await runEval(async ({ origin, formats }) => {
    const a = document.createElement('audio');
    const canPlay = formats.map(([label, mime]) => ({ label, mime, canPlay: a.canPlayType(mime) || 'none' }));
    const load = (src) => new Promise((resolve) => {
      const el = document.createElement('audio');
      el.preload = 'metadata';
      const timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), 6000);
      el.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve({ ok: true, duration: el.duration, readyState: el.readyState }); }, { once: true });
      el.addEventListener('error', () => { clearTimeout(timer); resolve({ ok: false, code: el.error && el.error.code }); }, { once: true });
      el.src = src;
    });
    const flacLoad = await load(origin + '/media/test.flac');
    const wavLoad = await load(origin + '/media/test.wav');
    const volTest = (() => {
      const el = document.createElement('audio');
      el.volume = 0.5;
      return { set: 0.5, actual: el.volume };
    })();
    return { ua: navigator.userAgent, canPlay, flacLoad, wavLoad, volTest, shell: document.documentElement.dataset.shell };
  }, { origin, formats });
  return res;
}

function isSessionStartTimeout(err) {
  const m = String((err && err.message) || err || '');
  return /^POST \/session -> 500:/.test(m)
    && /session not created/i.test(m)
    && /timed out/i.test(m);
}

async function openSafariSession(callWd = wd, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const body = { capabilities: { alwaysMatch: { browserName: 'safari' } } };
  try {
    return await callWd('POST', '/session', body);
  } catch (e) {
    if (!isSessionStartTimeout(e)) throw e;
    console.error('safaridriver timed out starting Safari; retrying POST /session once');
    await wait(1000);
    return await callWd('POST', '/session', body);
  }
}

async function runSelfTest() {
  const assert = require('node:assert/strict');
  const attempt = async (errors) => {
    let calls = 0;
    const fakeWd = async (method, endpoint) => {
      assert.equal(method, 'POST');
      assert.equal(endpoint, '/session');
      calls += 1;
      if (calls <= errors.length) throw new Error(errors[calls - 1]);
      return { sessionId: 'sid-1' };
    };
    try {
      const res = await openSafariSession(fakeWd, async () => {});
      return { ok: true, res, calls };
    } catch (e) {
      return { ok: false, err: e.message, calls };
    }
  };
  const timeoutErr = 'POST /session -> 500: {"value":{"error":"session not created","message":"Could not create a session: The Safari instance timed out while starting."}}';
  const r1 = await attempt([timeoutErr]);
  assert.equal(r1.ok, true, `one timeout must retry once: ${JSON.stringify(r1)}`);
  assert.equal(r1.calls, 2);
  const r2 = await attempt([timeoutErr, timeoutErr]);
  assert.equal(r2.ok, false, 'a second timeout must fail');
  assert.equal(r2.calls, 2);
  const r3 = await attempt(['POST /session -> 500: {"value":{"error":"session not created","message":"Safari Technology Preview is not enabled"}}']);
  assert.equal(r3.ok, false, 'non-timeout session error must not retry');
  assert.equal(r3.calls, 1);
  const r4 = await attempt(['POST /session -> 400: {"value":{"error":"invalid argument","message":"timed out"}}']);
  assert.equal(r4.ok, false, 'non-500 error must not retry');
  assert.equal(r4.calls, 1);
  console.log('safari-format-probe self-test: ok');
}

(async () => {
  if (SELF_TEST) {
    await runSelfTest();
    return;
  }
  const { server, rangeHits } = startMediaServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    let report;
    if (USE_PW) {
      const pw = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
      const browser = await pw.webkit.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        await page.goto(origin + '/');
        await page.waitForSelector('.shell');
        report = await probePage((fn, arg) => page.evaluate(fn, arg), origin);
      } finally { await browser.close(); }
    } else {
      const session = await openSafariSession();
      const sid = session.sessionId;
      try {
        await wd('POST', `/session/${sid}/url`, { url: origin + '/' });
        await new Promise((r) => setTimeout(r, 800));
        report = await wd('POST', `/session/${sid}/execute/async`, {
          script: `
            const done = arguments[arguments.length - 1];
            const a = document.createElement('audio');
            const formats = ${JSON.stringify([
              ['FLAC', 'audio/flac'], ['MP3', 'audio/mpeg'], ['AAC (MP4)', 'audio/mp4; codecs="mp4a.40.2"'],
              ['ALAC (MP4)', 'audio/mp4; codecs="alac"'], ['Opus (WebM)', 'audio/webm; codecs="opus"'],
              ['Opus (Ogg)', 'audio/ogg; codecs="opus"'], ['WAV (PCM)', 'audio/wav; codecs="1"'],
              ['HLS (m3u8)', 'application/vnd.apple.mpegurl'],
            ])};
            const canPlay = formats.map(([label, mime]) => ({ label, mime, canPlay: a.canPlayType(mime) || 'none' }));
            const load = (src) => new Promise((resolve) => {
              const el = document.createElement('audio'); el.preload = 'metadata';
              const t = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), 6000);
              el.onloadedmetadata = () => { clearTimeout(t); resolve({ ok: true, duration: el.duration, readyState: el.readyState }); };
              el.onerror = () => { clearTimeout(t); resolve({ ok: false, code: el.error && el.error.code }); };
              el.src = src;
            });
            const volEl = document.createElement('audio'); volEl.volume = 0.5;
            const volTest = { set: 0.5, actual: volEl.volume };
            Promise.all([load('${origin}/media/test.flac'), load('${origin}/media/test.wav')]).then(([flacLoad, wavLoad]) => {
              done({ ua: navigator.userAgent, canPlay, flacLoad, wavLoad, volTest, shell: document.documentElement.dataset.shell });
            });
          `,
          args: [],
        });
      } finally {
        await wd('DELETE', `/session/${sid}`).catch(() => {});
      }
    }

    console.log('UA:', report.ua);
    console.log('| Format | MIME | canPlayType |');
    console.log('| --- | --- | --- |');
    for (const row of report.canPlay) console.log(`| ${row.label} | \`${row.mime}\` | ${row.canPlay} |`);
    console.log('Real FLAC metadata load:', JSON.stringify(report.flacLoad), 'rangeHits:', JSON.stringify(rangeHits.filter((r) => r.p === '/media/test.flac')));
    console.log('Real WAV metadata load:', JSON.stringify(report.wavLoad), 'rangeHits:', JSON.stringify(rangeHits.filter((r) => r.p === '/media/test.wav')));
    if (!report.flacLoad.ok || !report.wavLoad.ok) process.exit(1);
  } finally {
    await new Promise((r) => server.close(r));
  }
})().catch((e) => { console.error(e); process.exit(1); });
