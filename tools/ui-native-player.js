// The Android app's own player behind "This phone" (crates/pm-app-player, src/native.rs): the page
// inside the app (window.pmDesktop with nativePlayer, Tauri's invoke stood in for by a fake that
// plays like the app does and sends `pmdesktop:native` events). Real candidate assets on the
// fixture origin (tools/ui-fixture.js):
//   * in the app, a library song goes to the app's player (native_load with the page's absolute
//     URL), never to <audio>; the next song is handed ahead; the bar, pause, play, seek and the
//     page's Media Session follow the app's events;
//   * at the end of a song the app already plays the one handed ahead: the page moves on without
//     opening it again (gapless), and hands the next; repeat one hands the same song;
//   * Now playing › Details › Output reads the phone zone's words ("Bit-perfect · FiiO KA17 ·
//     44.1 kHz / 16 bit"), and the Sound panel's path is the app's;
//   * a stream the app refuses plays in <audio>, and Details says Android mixer for it;
//   * the node takes the phone's output: paused, and the bar says why;
//   * the phone's own zone is not a second entry in the phone's picker;
//   * a plain browser, and the app without the player, keep <audio> and call nothing.
//   node tools/ui-native-player.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const MIRROR = fs.readFileSync(path.join(path.resolve(process.argv[2] || '.'), 'crates/pm-desktop/src/media.rs'), 'utf8').match(/pub const BRIDGE_JS: &str = r#"([\s\S]*?)"#;/)[1];
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'native-player-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Close Now playing whole: on a phone, Escape first closes its open sheet (More, Up next), then the page
const closeNp = async (page) => { for (let i = 0; i < 4 && await page.$('#nowplaying:not([hidden])'); i++) { await page.keyboard.press('Escape'); await sleep(300); } };

const f16 = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const tracks = [1, 2, 3].map((id) => ({ ...fx.track, id, title: `Song ${id}`, duration_ms: 240000 }));
const OUT = 'net:192.168.1.20:7790/cpal:Speaker or headphones';
const KA17 = { name: 'FiiO KA17', kind: 'usb_dac', summary: 'FiiO KA17', rates: [44100, 48000, 96000], bits: [16, 24, 32], max_rate: 96000, max_bits: 32, channels: 2, hardware_volume: false, mode: 'bit_perfect', modes: ['shared', 'bit_perfect'], confirmed: true, format: f16 };
const ownZone = { id: 'pixel-8-net', name: 'Pixel 8 · Speaker or headphones', output: OUT, transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: null, now_playing: null };

// The app's side, in the page: invoke() as Tauri's, a player that plays like the app's (each song
// `len` ms, faster than life), its status sent as the app sends it
const FAKE_APP = ({ nativePlayer, len, slow, nolen, platform, noPlaybackLog }) => {
  const plat = platform || 'android';
  window.pmDesktop = { version: '0.2.2', platform: plat, ...(nativePlayer ? { nativePlayer: true } : {}), ...(plat === 'android' && !noPlaybackLog ? { playbackLog: true } : {}), outputs: ['net:192.168.1.20:7790/cpal:Speaker or headphones'], output: 'net:192.168.1.20:7790/cpal:Speaker or headphones' };
  const calls = window.__calls = []; window.__audioPlays = [];
  const play0 = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { window.__audioPlays.push(this.src); return play0.call(this); };
  const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
  const s = window.__app = { url: null, transport: 'stopped', position_ms: 0, duration_ms: null, ended: 0, advanced: 0, error: null, missed_seeks: 0, refused: null, taken: false, broke: false, now_playing: null, output: 'cpal:Speaker or headphones', device: null, ahead: null };
  const send = () => { const { ahead, ...st } = s; window.dispatchEvent(new CustomEvent('pmdesktop:native', { detail: JSON.parse(JSON.stringify(st)) })); };
  window.__send = send;
  const path = { stages: [{ name: 'decode', in_format: fmt, out_format: fmt, quality: 'bit_perfect', note: null }, { name: 'output', in_format: fmt, out_format: fmt, quality: 'bit_perfect', note: null }] };
  const start = (url, at) => { Object.assign(s, { url, transport: 'playing', position_ms: at, duration_ms: nolen || /radio/.test(url) ? null : len, error: null, refused: null, taken: false, now_playing: { source_format: fmt, output_format: fmt, signal_path: path, format: { codec: 'FLAC', lossless: true, service: 'stream' /* (as the app's player says of every http address) */, preview: false } } }); send(); };
  setInterval(() => {
    if (s.transport !== 'playing') return;
    if (!window.__stay) s.position_ms += 100; // (__stay: the song plays on without coming to its end)
    if (s.position_ms >= len) {
      s.ended += 1;
      if (s.ahead) { const a = s.ahead; s.ahead = null; s.url = a; s.position_ms = 0; s.advanced += 1; } else { s.transport = 'stopped'; s.position_ms = 0; s.now_playing = null; }
    }
    send();
  }, 100);
  const invoke = async (cmd, args) => {
    calls.push([cmd, args || {}]);
    if (cmd === 'native_load') {
      if (/refuse/.test(args.url)) throw { refused: true, message: "the app can't play this itself: unsupported codec" };
      if (/busy/.test(args.url)) throw { refused: false, message: 'HTTP 503' };
      const gen = s.gen = (s.gen || 0) + 1;
      s.loading = true;
      if (slow) await new Promise((r) => setTimeout(r, slow));
      // (__holdLoad: the answer waits until the test has made its presses)
      while (window.__holdLoad && gen === s.gen) await new Promise((r) => setTimeout(r, 20));
      if (gen === s.gen) s.loading = false;
      // A later load overtook this one (as the app's generation does)
      if (gen !== s.gen) throw { refused: false, overtaken: true, message: 'another song or a stop came first' };
      if (window.__failLoad) { Object.assign(s, { url: null }); send(); throw { refused: false, overtaken: false, message: 'the node did not answer' }; }
      s.ahead = args.ahead || null; start(args.url, args.atMs || 0); return null;
    }
    if (cmd === 'native_ahead') { s.ahead = args.url || null; return null; }
    if (cmd === 'native_play') { if (s.loading) return null; if (window.__failPlay) throw { refused: false, overtaken: false, message: 'HTTP 503' }; if (s.transport !== 'playing') { s.transport = 'playing'; s.taken = false; s.broke = false; s.error = null; send(); } return null; }
    if (cmd === 'native_pause') { if (s.transport === 'playing') { s.transport = 'paused'; send(); } return null; }
    // (__missSeek: the server refuses it; the song goes on from where it was)
    if (cmd === 'native_seek') { if (window.__missSeek) s.missed_seeks += 1; else s.position_ms = args.ms; send(); return null; }
    if (cmd === 'native_stop') { Object.assign(s, { url: null, transport: 'stopped', position_ms: 0, now_playing: null, ahead: null }); send(); return null; }
    if (cmd === 'playback_log') { if (window.__failLog) throw new Error('Command playback_log not allowed'); return 'Odeion 0.2.2 (android) playback log\n2026-12-23 00:00:00.000 UTC [service] started (app)'; }
    if (cmd === 'playback_share') return null;
    throw `no command ${cmd}`;
  };
  window.__TAURI_INTERNALS__ = { invoke };
};

async function open(browser, w, app) {
  const run = await fx.create(browser, w, { tracks, fixtures: { '/zones': { body: [ownZone] }, '/outputs': { body: [{ id: OUT, name: ownZone.name, protocol: 'net', caps: { pcm_rates: [44100, 48000] } }] } } });
  if (app) await run.context.addInitScript(FAKE_APP, app);
  else await run.context.addInitScript(() => { window.__calls = []; window.__audioPlays = []; const p0 = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { window.__audioPlays.push(this.src); return p0.call(this); }; });
  if (app && app.mirror) {
    // Android's WebView: no Media Session API at all (the bridge puts in its own)
    if (app.mirror === 'webview') await run.context.addInitScript(() => { delete Navigator.prototype.mediaSession; delete window.MediaSession; delete window.MediaMetadata; });
    await run.context.addInitScript(() => { window.__media = []; window.OdeionAndroidPort = { postMessage: (m) => window.__media.push(JSON.parse(m)) }; });
    await run.context.addInitScript(MIRROR);
  }
  await fx.go(run.page, '/');
  await run.page.waitForFunction(() => !!window.pmPlayer);
  await sleep(400);
  return run;
}
const calls = (page, cmd) => page.evaluate((c) => window.__calls.filter((x) => !c || x[0] === c), cmd);
const now = (page) => page.evaluate(() => window.pmPlayer.now());
// Until no command reached the app for `quiet` ms, at most `ms`: an earlier step's retry (2 s after
// its failure) or pause has landed before the next step starts (a slow runner runs them late)
const settled = async (page, quiet = 2500, ms = 12000) => {
  const end = Date.now() + ms; let n = -1; let since = Date.now();
  for (;;) {
    const m = (await calls(page)).length;
    if (m !== n) { n = m; since = Date.now(); }
    if (Date.now() - since >= quiet || Date.now() > end) return;
    await sleep(100);
  }
};
// Until fn() is true, at most `ms` (polled: the page's CSP rules out waitForFunction)
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(100); }
};
// Every toast the page shows from now on: a toast already gone when the check looks is still seen
// (a slow runner can take longer than a toast's 3.8 s between the failure and the check)
const watchToasts = (page) => page.evaluate(() => {
  window.__toastsSeen = []; window.__toastsShown = 0; const t = document.querySelector('#toast');
  if (window.__toastObs) window.__toastObs.disconnect();
  // (with whether the player was paused as the toast came: a later retry pausing it doesn't count)
  window.__toastObs = new MutationObserver(() => { const x = t.textContent; if (x) window.__toastsShown += 1; const last = window.__toastsSeen[window.__toastsSeen.length - 1]; if (x && (!last || last.text !== x)) window.__toastsSeen.push({ text: x, paused: window.pmPlayer.now().paused }); });
  window.__toastObs.observe(t, { childList: true, characterData: true, subtree: true });
});
// The last toast's words are gone (the same ones again would be no change to see)
const noToast = (page) => page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
// Until a toast since watchToasts said `re` with the page's player paused as it came, at most `ms`;
// the player must still be paused then (polled: the page's CSP rules out waitForFunction)
const saidAndPaused = async (page, re, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const { toasts, paused } = await page.evaluate(() => ({ toasts: window.__toastsSeen || [], paused: window.pmPlayer.now().paused }));
    const hit = toasts.find((x) => re.test(x.text));
    if (hit || Date.now() > end) {
      return { ok: !!hit && hit.paused && paused, seen: toasts.map((x) => `${x.text}${x.paused ? '' : ' [playing]'}`).join(' | '), paused };
    }
    await sleep(100);
  }
};
const queue = (n) => tracks.slice(0, n).map((t) => ({ uri: `track:${t.id}`, track_id: t.id, title: t.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 }));
// Now playing › Details › Output (the Details tab on wide screens; in More on phones)
const detailsOutput = async (page) => {
  await page.click('#npart'); await page.waitForSelector('#nowplaying:not([hidden])', { timeout: 5000 }); await sleep(400);
  if (await page.evaluate(() => { const b = !document.querySelector('#nowplaying .np-output') && document.querySelector('#nowplaying .np-tabs [data-npsheet="details"], #nowplaying .np-dock [data-npsheet="more"]'); if (b) b.click(); return !!b; })) await sleep(400);
  return page.evaluate(() => { const d = document.querySelector('#nowplaying .np-output'); return d ? d.textContent : null; });
};
// Until the app was told that the song is past its start (some 100 ms; later on a machine under load)
const moving = (page) => page.waitForFunction(() => { const m = window.__media.filter((x) => x.t === 'session').at(-1); return !!m && m.pos > 0; }, null, { timeout: 5000 }).catch(() => {});
const fileUrl = (id) => `${fx.ORIGIN}/v1/library/tracks/${id}/file?token=fixture-owner`;

(async () => {
  const browser = await chromium.launch();
  for (const w of [390, 1280]) {
    const at = `${w}px`;
    {
      // As in Android's WebView (no Media Session API): the song's title and the native timing
      // still reach the app, and its buttons the page
      const r = await open(browser, w, { nativePlayer: true, len: 60000, mirror: 'webview' });
      const p = r.page;
      check(await p.evaluate(() => !(typeof MediaSession === 'function') && 'mediaSession' in navigator && typeof MediaMetadata === 'function'), `${at}: without a Media Session API the bridge puts in its own`);
      await p.evaluate((q) => window.pmPlayer.play(q), queue(3)); await moving(p);
      const mirror = await p.evaluate(() => window.__media.filter((m) => m.t === 'session').at(-1));
      check(mirror && mirror.meta && mirror.meta.title === 'Song 1' && mirror.native && mirror.state === 'playing' && mirror.pos > 0 && mirror.dur === 60 && mirror.handlers.includes('nexttrack'), `${at}: without a Media Session API the bridge still mirrors the song and native timing (${JSON.stringify(mirror)})`);
      await p.evaluate(() => window.dispatchEvent(new CustomEvent('pmdesktop:media', { detail: { action: 'pause' } }))); await sleep(200);
      check((await calls(p, 'native_pause')).length > 0, `${at}: without a Media Session API the session's pause reaches the engine`);
      await r.context.close();
    }
    {
      // Where a song comes from: the app's player only says "stream", its address says TIDAL or the library
      const r = await open(browser, w, { nativePlayer: true, len: 60000 });
      const p = r.page;
      const from = async (item) => {
        await p.evaluate((q) => window.pmPlayer.play(q), [item]); await sleep(500);
        if (await p.evaluate(() => document.querySelector('#nowplaying').hidden)) await detailsOutput(p);
        return p.evaluate(() => { const o = document.querySelector('#nowplaying'); const b = o.querySelector('.np-big .src-badge'); const d = o.querySelector('[data-npfrom]'); return { pill: (o.querySelector('#npquality') || {}).textContent, badge: b && b.title, details: d && d.textContent }; });
      };
      const tidal = await from({ uri: 'tidal:track:42', title: 'Drift', artist: 'Rival Consoles', duration_ms: 190000 });
      const mini = await p.evaluate(() => { const b = document.querySelector('.player .np-art .src-badge'); return b && { title: b.title, shown: getComputedStyle(b).display !== 'none' }; });
      check(!!mini && mini.title === 'From TIDAL' && mini.shown, `${at}: and on the small player's cover (${JSON.stringify(mini)})`);
      check(/ · TIDAL$/.test(tidal.pill || '') && tidal.badge === 'From TIDAL' && tidal.details === 'TIDAL', `${at}: a TIDAL song in the app says TIDAL on its cover, its quality and in Details (${JSON.stringify(tidal)})`);
      check(!r.state.errors.length, `${at}: where from: no page errors (${r.state.errors.join(' | ')})`);
      await r.context.close();
      const r2 = await open(browser, w, { nativePlayer: true, len: 60000 });
      await r2.page.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(500); await detailsOutput(r2.page);
      const own = await r2.page.evaluate(() => { const o = document.querySelector('#nowplaying'); return { pill: (o.querySelector('#npquality') || {}).textContent, details: (o.querySelector('[data-npfrom]') || {}).textContent }; });
      // (the app's player streams a library song from the node: "your library", before "local file")
      check(/ · your library$/.test(own.pill || '') && own.details === 'Your library', `${at}: a library song says so (${JSON.stringify(own)})`);
      await r2.context.close();
    }
    {
      const r = await open(browser, w, { nativePlayer: true, len: 60000, mirror: true });
      const p = r.page;
      await p.evaluate((q) => window.pmPlayer.play(q), queue(3)); await moving(p);
      let mirror = await p.evaluate(() => window.__media.filter((m) => m.t === 'session').at(-1));
      check(await p.evaluate(() => document.querySelector('#browser').paused) && mirror && !mirror.paused && mirror.native && mirror.state === 'playing' && mirror.pos > 0 && mirror.dur === 60, `${at}: the actual bridge mirrors native timing while DOM audio stays paused (${JSON.stringify(mirror)})`);
      await p.evaluate(() => window.dispatchEvent(new CustomEvent('pmdesktop:media', { detail: { action: 'seekto', seekTime: 12 } }))); await sleep(200);
      check((await calls(p, 'native_seek')).some((c) => c[1].ms === 12000), `${at}: the session seek reaches the native engine`);
      await p.evaluate(() => window.dispatchEvent(new CustomEvent('pmdesktop:media', { detail: { action: 'pause' } }))); await sleep(200);
      mirror = await p.evaluate(() => window.__media.filter((m) => m.t === 'session').at(-1));
      check(mirror.paused && mirror.state === 'paused' && (await calls(p, 'native_pause')).length > 0, `${at}: session pause reaches the engine and mirror`);
      await p.evaluate(() => window.dispatchEvent(new CustomEvent('pmdesktop:media', { detail: { action: 'nexttrack' } }))); await sleep(300);
      check((await now(p)).index === 1 && (await calls(p, 'native_load')).at(-1)[1].url === fileUrl(2), `${at}: session Next retains the page queue and native decoder`);
      await p.evaluate(() => document.querySelector('#toggle').click()); await sleep(150);
      r.state.fixtures['/outputs'] = { body: [{ id: OUT, name: ownZone.name, protocol: 'net', caps: { pcm_rates: [44100,48000] }, device: KA17 }] };
      await p.evaluate(() => window.dispatchEvent(new Event('pmdesktop:output'))); await sleep(400);
      check(await p.evaluate(() => (localStorage.getItem('pm.zone') || 'browser') === 'browser'), `${at}: paused native DAC arrival keeps This phone selected`);
      await p.evaluate(() => { window.pmDesktop.phoneVolume = { kind: 'db', min: -60, max: 0, step: 1, value: -24, muted: false }; window.dispatchEvent(new Event('pmdesktop:mediavolume')); });
      const volume = await p.evaluate(() => { const s = document.querySelector('#vol'); return { min: +s.min, max: +s.max, value: +s.value }; });
      check(volume.min === -60 && volume.max === 0 && volume.value === -24, `${at}: native slider reads the DAC dB level (${JSON.stringify(volume)})`);
      // Mute (a phone's in Now playing, from 1280 px the bar's) shows at once: two taps before the
      // app answers mute and unmute, not mute twice
      if (w < 600) { await p.locator('#np .np-art').click(); await waitFor(() => p.evaluate(() => !!document.querySelector('#nowplaying:not([hidden]) #npmute'))); }
      const muteSel = w < 600 ? '#npmute' : '#barmute';
      // (the fake app never answers a mute, so both taps come before its answer)
      const pressed = () => p.evaluate((sel) => { const b = document.querySelector(sel); return b && b.getAttribute('aria-pressed'); }, muteSel);
      let mutes = null;
      if (await pressed()) {
        await p.click(muteSel); const one = await pressed();
        await p.click(muteSel); const two = await pressed();
        mutes = { one, two, sent: await p.evaluate(() => window.__media.filter((m) => m.t === 'volume' && 'mute' in m).map((m) => m.mute)) };
      }
      check(!!mutes && mutes.one === 'true' && mutes.two === 'false' && JSON.stringify(mutes.sent) === '[true,false]', `${at}: native Mute shows at once, a quick second tap unmutes (${JSON.stringify(mutes)})`);
      // The app's answer wins: a tap shows Mute pressed, then the app says it didn't mute (its read-back
      // of the DAC, `pmdesktop:mediavolume`): the button is let go again
      let back = null;
      if (mutes) {
        await p.click(muteSel); const one = await pressed();
        await p.evaluate(() => { window.pmDesktop.phoneVolume = { ...window.pmDesktop.phoneVolume, muted: false }; window.dispatchEvent(new Event('pmdesktop:mediavolume')); });
        back = { one, answered: (await waitFor(async () => (await pressed()) === 'false', 3000)) ? 'false' : await pressed() };
      }
      check(!!back && back.one === 'true' && back.answered === 'false', `${at}: native Mute follows the app's answer when it didn't mute (${JSON.stringify(back)})`);
      if (w < 600) { await p.click('#npclose'); await sleep(300); }
      await p.evaluate(() => { const s = document.querySelector('#vol'); s.value = '-30'; s.dispatchEvent(new Event('change', { bubbles: true })); });
      check(await p.evaluate(() => window.__media.some((m) => m.t === 'volume' && m.native && m.db === -30) && document.querySelector('#browser').volume === 1), `${at}: native slider sends actual DAC volume, with no PCM gain`);
      await p.evaluate(() => { window.pmDesktop.phoneVolume = null; window.dispatchEvent(new Event('pmdesktop:mediavolume')); });
      check(await p.evaluate(() => document.querySelector('.player').classList.contains('novol')), `${at}: fixed native output has no ineffective STREAM_MUSIC slider`);
      check(!r.state.hits.some((h) => /\/zones\/.*\/volume/.test(h.v || '')), `${at}: native volume does not set a node zone`);
      const beforeRetry = (await calls(p, 'native_load')).length;
      await p.evaluate((url) => {
        window.dispatchEvent(new CustomEvent('pmdesktop:native-command', { detail: { id: 1, action: 'play' } }));
        Object.assign(window.__app, { url: null, transport: 'stopped' }); window.__send();
        window.dispatchEvent(new CustomEvent('pmdesktop:native-failed', { detail: { id: 1, url, at: 12, error: { refused: false, overtaken: false, message: 'fixture reopen failed' } } }));
      }, fileUrl(2));
      await sleep(2400);
      const retry = (await calls(p, 'native_load')).at(-1);
      check((await calls(p, 'native_load')).length === beforeRetry + 1 && retry[1].atMs === 12000, `${at}: failed direct session Play reaches the existing one-retry path at its saved position`);
      const afterRetry = (await calls(p, 'native_load')).length;
      await p.evaluate((url) => {
        window.dispatchEvent(new CustomEvent('pmdesktop:native-command', { detail: { id: 2, action: 'play' } }));
        Object.assign(window.__app, { url: null, transport: 'stopped' }); window.__send();
        window.dispatchEvent(new CustomEvent('pmdesktop:native-command', { detail: { id: 3, action: 'pause' } }));
        window.dispatchEvent(new CustomEvent('pmdesktop:native-failed', { detail: { id: 2, url, at: 12, error: { refused: true, overtaken: false, message: 'late refusal' } } }));
      }, fileUrl(2));
      await sleep(2200);
      check((await calls(p, 'native_load')).length === afterRetry && await p.evaluate(() => window.__audioPlays.length === 0) && (await now(p)).paused, `${at}: a later system pause cancels stale retry and refused-stream fallback`);
      await p.click('#toggle'); await sleep(250);
      check((await calls(p, 'native_load')).at(-1)[1].atMs >= 12000, `${at}: Play after a cancelled reopen failure keeps its saved position`);
      const beforeMidRetry = (await calls(p, 'native_load')).length;
      await p.evaluate(() => {
        Object.assign(window.__app, { transport: 'paused', position_ms: 12000, broke: true, error: 'fixture stream broke' }); window.__send();
        window.dispatchEvent(new CustomEvent('pmdesktop:native-command', { detail: { id: 4, action: 'pause' } }));
      });
      await sleep(1800);
      check((await calls(p, 'native_load')).length === beforeMidRetry && (await now(p)).paused, `${at}: system Pause or noisy interruption cancels an already scheduled mid-song retry`);
      check(!r.state.errors.length, `${at}: combined media/native bridge has no page errors (${r.state.errors.join(' | ')})`);
      await p.screenshot({ path: path.join(SHOTS, `native-media-${w}.png`) });
      await r.context.close();
    }
    {
      // A stream that doesn't say its length (TIDAL's): the lock screen gets the page's own, so it can
      // move in the song; a radio station has none. A seek that didn't work is said once, the song
      // plays on, and a pause later shows no reason
      const r = await open(browser, w, { nativePlayer: true, len: 60000, nolen: true, mirror: w < 600 ? 'webview' : true });
      const p = r.page;
      const mirrored = () => p.evaluate(() => window.__media.filter((m) => m.t === 'session').at(-1));
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1));
      const got = await waitFor(async () => { const m = await mirrored(); return !!m && m.native && m.dur === 240; }, 3000);
      await sleep(300);
      const afterMirror = await mirrored();
      const wipedDur = await p.evaluate(() => window.__media.some((m) => m.t === 'session' && m.meta && m.meta.title === 'Song 1' && m.dur === 0));
      check(got && !wipedDur && afterMirror && afterMirror.dur === 240, `${at}: a song whose stream says no length keeps the page's length on the lock screen (${JSON.stringify(afterMirror)}, wiped=${wipedDur})`);
      await watchToasts(p);
      await p.evaluate(() => { window.__missSeek = true; window.dispatchEvent(new CustomEvent('pmdesktop:media', { detail: { action: 'seekto', seekTime: 100 } })); });
      await sleep(900);
      const toasts = await p.evaluate(() => window.__toastsSeen.map((x) => x.text));
      const n1 = await now(p);
      check((await calls(p, 'native_seek')).length === 1 && toasts.length === 1 && /Couldn’t move to that place/.test(toasts[0]), `${at}: a seek that didn't work is said once (${JSON.stringify(toasts)})`);
      check(!n1.paused && n1.time < 30, `${at}: and the song plays on from where it was (${JSON.stringify(n1)})`);
      await p.click('#toggle'); await sleep(300);
      const words = await p.evaluate(() => document.querySelector('#np').innerText);
      check((await now(p)).paused && !/seek|move/i.test(words), `${at}: a pause after it shows no reason (${JSON.stringify(words)})`);
      // One that is refused only once Play is pressed, before the app answers that
      await sleep(300); await noToast(p); await watchToasts(p);
      await p.evaluate(() => { const invoke = window.__TAURI_INTERNALS__.invoke; window.__TAURI_INTERNALS__.invoke = async (cmd, args) => { if (cmd === 'native_play') { window.__app.missed_seeks += 1; window.__send(); await new Promise((f) => setTimeout(f, 100)); } return invoke(cmd, args); }; });
      await p.click('#toggle'); await sleep(700);
      const refused = await p.evaluate(() => window.__toastsSeen.map((x) => x.text));
      check(refused.length === 1 && /Couldn’t move to that place/.test(refused[0]) && !(await now(p)).paused, `${at}: a seek refused as Play is pressed is said too (${JSON.stringify(refused)})`);
      // (from here on a song says where it stands for a while before its load is answered, as a slow one does)
      await p.evaluate(() => { const invoke = window.__TAURI_INTERNALS__.invoke; window.__TAURI_INTERNALS__.invoke = async (cmd, args) => { if (cmd === 'native_load') { Object.assign(window.__app, { url: args.url, transport: 'playing' }); for (let i = 0; i < 3; i++) { window.__send(); await new Promise((f) => setTimeout(f, 100)); } } return invoke(cmd, args); }; });
      await p.evaluate(() => window.pmPlayer.play([{ uri: 'http://odeion-fixture.test/v1/sources/x/stream/radio', title: 'A station' }]));
      await waitFor(async () => { const m = await mirrored(); return !!m && !!m.meta && m.meta.title === 'A station' && m.state === 'playing'; }, 3000);
      // (from its first word on: not the song's for a moment)
      const station = await p.evaluate(() => window.__media.filter((m) => m.t === 'session' && m.meta && m.meta.title === 'A station').map((m) => m.dur));
      check(station.length > 0 && station.every((d) => d === 0), `${at}: a station has no length there (${JSON.stringify(station)})`);
      // The song tapped again while a seek in it is still on its way: the old copy's miss isn't said
      await p.evaluate((q) => { window.__missSeek = false; return window.pmPlayer.play(q); }, queue(1)); await sleep(900);
      await noToast(p); await watchToasts(p);
      await p.evaluate((q) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => { if (cmd === 'native_load') { Object.assign(window.__app, { url: args.url, transport: 'playing' }); window.__send(); window.__app.missed_seeks += 1; window.__send(); await new Promise((f) => setTimeout(f, 200)); } return invoke(cmd, args); };
        return window.pmPlayer.play(q);
      }, queue(1));
      await sleep(900);
      const late = await p.evaluate(() => window.__toastsSeen.map((x) => x.text));
      check(late.length === 0 && !(await now(p)).paused, `${at}: a miss of the copy before it isn't said for a song opened again (${JSON.stringify(late)})`);
      // Another song, opened mid-way: its move refused before its load is answered is its own, and said
      await noToast(p); await watchToasts(p);
      await p.evaluate((q) => window.pmPlayer.play(q), queue(2).slice(1));
      await waitFor(() => p.evaluate(() => window.__toastsSeen.length > 0), 3000); await sleep(300);
      const other = await p.evaluate(() => window.__toastsSeen.map((x) => x.text));
      const shown = await p.evaluate(() => window.__toastsShown);
      check(other.length === 1 && shown === 1 && /Couldn’t move to that place/.test(other[0]) && !(await now(p)).paused, `${at}: a move refused while another song still opens is said once (${JSON.stringify(other)}, ${shown} shown)`);
      // The song paused and played on, with such a pause before that is answered: nothing was missed since
      await noToast(p); await watchToasts(p);
      await p.evaluate(() => {
        const invoke = window.__TAURI_INTERNALS__.invoke; let once = false; window.__app.transport = 'paused'; window.__send();
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => { if (cmd !== 'native_play' || once) return invoke(cmd, args); once = true; window.__cutPlay = true; window.dispatchEvent(new CustomEvent('pmdesktop:native-command', { detail: { id: 999, action: 'pause' } })); };
      });
      await waitFor(async () => (await now(p)).paused, 3000);
      await p.click('#toggle'); await waitFor(() => p.evaluate(() => window.__cutPlay === true), 3000); await sleep(300);
      const again = await p.evaluate(() => ({ cut: !!window.__cutPlay, said: window.__toastsSeen.map((x) => x.text) }));
      check(again.cut && again.said.length === 0, `${at}: an older miss isn't said again as the song plays on (${JSON.stringify(again)})`);
      // … also when a pause from the lock screen comes before that answer
      await noToast(p); await watchToasts(p);
      await p.evaluate((q) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => { if (cmd !== 'native_load') return invoke(cmd, args); setTimeout(() => window.dispatchEvent(new CustomEvent('pmdesktop:native-command', { detail: { id: 1000, action: 'pause' } })), 50); const v = await invoke(cmd, args); window.__app.transport = 'paused'; window.__send(); window.__cutLoad = true; return v; };
        return window.pmPlayer.play(q);
      }, queue(3).slice(2));
      // (until the app has answered: it plays on up to then)
      await waitFor(() => p.evaluate(() => window.__toastsSeen.length > 0 && window.__cutLoad === true), 5000); await sleep(400);
      const cut = await p.evaluate(() => ({ said: window.__toastsSeen.map((x) => x.text), shown: window.__toastsShown }));
      check(cut.said.length === 1 && cut.shown === 1 && /Couldn’t move to that place/.test(cut.said[0]) && (await now(p)).paused, `${at}: … and with a pause from the lock screen before that answer (${JSON.stringify(cut)})`);
      check(!r.state.errors.length, `${at}: no page errors (${r.state.errors.join(' | ')})`);
      await r.context.close();
    }
    {
      // The lengths go to the lock screen by song: the next one's too, for the time the page sleeps
      // while the app goes on to it, and none for a station, also right after a song that says its own
      const r = await open(browser, w, { nativePlayer: true, len: 60000, mirror: w < 600 ? 'webview' : true });
      const p = r.page;
      const mirrored = () => p.evaluate(() => window.__media.filter((m) => m.t === 'session').at(-1));
      const lengthsOf = (m) => (m && m.lengths) || {};
      await p.evaluate((q) => window.pmPlayer.play(q), queue(2).map((t, i) => ({ ...t, duration_ms: 240000 - i * 60000 })));
      const both = await waitFor(async () => { const l = lengthsOf(await mirrored()); return l[fileUrl(1)] === 60 && l[fileUrl(2)] === 180; }, 5000);
      check(both, `${at}: the lock screen gets this song's length and the next one's (${JSON.stringify(await mirrored())})`);
      // … and the names and covers, so that it never shows the song before while the next one plays
      const named = ((await mirrored()) || {}).songs || {}; const first = named[fileUrl(1)] || {}; const next = named[fileUrl(2)] || {};
      check(first.title === 'Song 1' && next.title === 'Song 2' && next.artist === 'Sefa' && next.album === 'Journey' && Object.keys(named).length === 2, `${at}: … and both songs' names (${JSON.stringify(named)})`);
      const radio = 'http://odeion-fixture.test/v1/sources/x/stream/radio';
      await p.evaluate((uri) => window.pmPlayer.play([{ uri, title: 'A station', image: 'https://covers.test/a.jpg' }]), radio);
      await waitFor(async () => { const m = await mirrored(); return !!m && !!m.meta && m.meta.title === 'A station' && m.dur === 0; }, 5000);
      const station = (((await mirrored()) || {}).songs || {})[radio] || {};
      check(station.title === 'A station' && station.art === 'https://covers.test/a.jpg', `${at}: … and a station's name and cover (${JSON.stringify(station)})`);
      const said = await p.evaluate(() => window.__media.filter((m) => m.t === 'session' && m.meta && m.meta.title === 'A station').map((m) => m.lengths));
      check(said.length > 0 && said.every((l) => l && Object.keys(l).length === 0) && (await mirrored()).dur === 0, `${at}: a station after a song that says its length has none (${JSON.stringify(said)})`);
      // Next on the lock screen goes on from the song it shows: the app went on to Song 2 by itself and
      // the button comes before the page has done anything about it
      await p.evaluate((q) => window.pmPlayer.play(q), queue(3));
      await waitFor(async () => { const m = await mirrored(); return !!m && !!m.songs && !!m.songs[fileUrl(2)]; }, 5000);
      await p.evaluate(() => {
        const s = window.__app; Object.assign(s, { ended: s.ended + 1, advanced: s.advanced + 1, url: s.ahead, ahead: null, position_ms: 0 }); window.__send();
        window.dispatchEvent(new CustomEvent('pmdesktop:media', { detail: { action: 'nexttrack' } }));
      });
      const third = await waitFor(async () => (await calls(p, 'native_load')).at(-1)[1].url === fileUrl(3), 5000);
      check(third, `${at}: Next right after the app went on by itself plays the song after that one (${JSON.stringify((await calls(p, 'native_load')).at(-1)[1].url)})`);
      check(!r.state.errors.length, `${at}: lengths: no page errors (${r.state.errors.join(' | ')})`);
      // The bridge alone, as a page uses it. The names go out without a timer (a page out of sight
      // may get none), and an older page's, without `songs`, say how far the app was when it gave them
      const b = await r.context.newPage(); await b.goto('about:blank');
      const sent = await b.evaluate(async () => {
        const last = () => window.__media.filter((m) => m.t === 'session').at(-1) || {}; const wait = () => new Promise((f) => setTimeout(f, 200));
        const app = (url, advanced) => window.dispatchEvent(new CustomEvent('pmdesktop:native', { detail: { url, advanced, transport: 'playing', position_ms: 0, duration_ms: null } }));
        const say = (title) => { navigator.mediaSession.metadata = new MediaMetadata({ title }); navigator.mediaSession.setPositionState({ duration: 100, lengths: { '/a': 100, '/b': 90 } }); };
        say('A'); app('/a', 3); await wait(); const at = last();
        app('/b', 4); await wait(); const asleep = last();
        say('B'); await wait(); const awake = last();
        navigator.mediaSession.setPositionState({ duration: 100, lengths: {}, songs: { '/c': { title: 'C' } } }); const now = last();
        return { old: [at, asleep, awake].map((m) => [m.meta && m.meta.title, m.advanced, m.songs]), now: now.songs };
      });
      check(JSON.stringify(sent) === JSON.stringify({ old: [['A', 3, null], ['A', 3, null], ['B', 4, null]], now: { '/c': { title: 'C' } } }), `${at}: the bridge says at once what songs are called, and how far the app was for an older page (${JSON.stringify(sent)})`);
      await r.context.close();
    }
    // The app with its player; each song lasts 1.5 s here
    const run = await open(browser, w, { nativePlayer: true, len: 1500 });
    const { page, state } = run;
    await page.evaluate((q) => window.pmPlayer.play(q), queue(3));
    await sleep(400);
    const loads = await calls(page, 'native_load');
    check(loads.length === 1 && loads[0][1].url === fileUrl(1), `${at}: the app's player opens the page's absolute URL (${JSON.stringify(loads[0] && loads[0][1].url)})`);
    check(loads[0] && loads[0][1].ahead === fileUrl(2), `${at}: and the next song is handed ahead (${JSON.stringify(loads[0] && loads[0][1].ahead)})`);
    check((await page.evaluate(() => window.__audioPlays.length)) === 0 && !(await page.evaluate(() => document.querySelector('#browser').getAttribute('src'))), `${at}: <audio> plays nothing`);
    let n = await now(page);
    check(!n.paused && n.index === 0, `${at}: the bar says it plays (${JSON.stringify(n)})`);
    const ms = await page.evaluate(() => navigator.mediaSession && navigator.mediaSession.playbackState);
    check(ms === 'playing', `${at}: the Media Session says playing (${ms})`);
    // Pause and play: the app's commands; the bar follows its events
    await page.click('#toggle'); await sleep(300);
    n = await now(page);
    check(n.paused && (await calls(page, 'native_pause')).length === 1, `${at}: pause reaches the app (${JSON.stringify(n)})`);
    check((await page.evaluate(() => navigator.mediaSession.playbackState)) === 'paused', `${at}: and the Media Session says paused`);
    await page.click('#toggle'); await sleep(300);
    check(!(await now(page)).paused && (await calls(page, 'native_play')).length === 1, `${at}: play goes on in the app (no new load)`);
    // The end of song 1: the app already plays song 2; the page moves on without opening it
    await page.waitForFunction(() => window.pmPlayer.now().index === 1, null, { timeout: 5000 }).catch(() => {});
    n = await now(page);
    check(n.index === 1 && !n.paused, `${at}: at the end the page is on song 2 (${JSON.stringify(n)})`);
    check((await calls(page, 'native_load')).length === 1, `${at}: gapless: song 2 was not opened again (${(await calls(page, 'native_load')).length} loads)`);
    await sleep(700);
    const aheads = await calls(page, 'native_ahead');
    check(aheads.some((a) => a[1].url === fileUrl(3)), `${at}: and song 3 is handed ahead (${JSON.stringify(aheads.map((a) => a[1].url))})`);
    // Details › Output: the phone zone's words for what the app plays to
    await page.evaluate((d) => { window.__app.device = d; window.__send(); }, KA17); await sleep(300);
    const outLine = await detailsOutput(page);
    check(outLine === 'Bit-perfect · FiiO KA17 · 44.1 kHz / 16 bit', `${at}: Details › Output reads the DAC line ("${outLine}")`);
    await page.screenshot({ path: path.join(SHOTS, `details-native-${w}.png`) });
    await closeNp(page);
    // Repeat one: the same song is handed ahead
    // (songs started afresh: under load the queue may have ended by now. What the app was handed since,
    // read together with what plays, until it is that song)
    await page.evaluate((q) => window.pmPlayer.play(q), queue(3));
    await page.waitForFunction(() => { const n = window.pmPlayer.now(); return !n.paused && n.time > 0; }, null, { timeout: 5000 }).catch(() => {});
    const since = await page.evaluate(() => { localStorage.setItem('pm.repeat', 'one'); return window.__calls.length; });
    const one = () => page.evaluate((n) => { const last = window.__calls.slice(n).filter((c) => c[0] === 'native_ahead' || c[0] === 'native_load').pop(); return { ahead: last && (last[0] === 'native_load' ? last[1].ahead : last[1].url), cur: window.pmPlayer.now().src }; }, since);
    let rep = await one(); for (let i = 0; i < 50 && !(rep.ahead && rep.ahead === rep.cur); i++) { await sleep(100); rep = await one(); }
    check(rep.ahead && rep.ahead === rep.cur, `${at}: repeat one hands the same song ahead (${JSON.stringify(rep.ahead)}, playing ${rep.cur})`);
    await page.evaluate(() => localStorage.setItem('pm.repeat', 'off'));
    // The node takes the phone's output: paused here, saying why
    await page.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(400);
    await page.evaluate(() => { Object.assign(window.__app, { transport: 'paused', taken: true, error: "the node plays on this device's zone now" }); window.__send(); }); await sleep(500);
    n = await now(page);
    const bar = await page.evaluate(() => document.querySelector('#np').innerText);
    check(n.paused && /the node plays on this device/.test(bar), `${at}: taken by the node: paused, and the bar says why`);
    // Node takes the output while B loads: button shows Play (not Pause), bar says why, no retry, and Play starts B
    {
      const rTake = await open(browser, w, { nativePlayer: true, len: 60000, slow: 400 });
      const pTake = rTake.page;
      await pTake.evaluate((q) => window.pmPlayer.play(q.slice(0, 1)), queue(2));
      await waitFor(async () => (await now(pTake)).time > 0, 5000);
      await pTake.evaluate(() => { window.__takeWhileLoading = true; });
      await pTake.evaluate((q) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
          if (cmd === 'native_load' && /tracks\/2\//.test(args.url || '') && window.__takeWhileLoading) {
            window.__takeWhileLoading = false;
            window.__app.gen = (window.__app.gen || 0) + 1;
            window.__calls.push([cmd, args || {}]);
            await new Promise((r) => setTimeout(r, 150));
            Object.assign(window.__app, {
              url: args.url,
              transport: 'paused',
              position_ms: args.atMs || 0,
              taken: true,
              error: "the node plays on this device's zone now",
              now_playing: null,
            });
            window.__send();
            throw { refused: false, overtaken: false, taken: true, message: "the node plays on this device's zone now" };
          }
          return invoke(cmd, args);
        };
        return window.pmPlayer.play(q.slice(1, 2));
      }, queue(2));
      await sleep(500);
      const loadsAfterTake = (await calls(pTake, 'native_load')).length;
      const nTake = await now(pTake);
      const btnLabel = await pTake.getAttribute('#toggle', 'aria-label');
      const barTake = await pTake.evaluate(() => document.querySelector('#np').innerText);
      check(nTake.paused && btnLabel === 'Play' && /the node plays on this device/.test(barTake), `${at}: taken while loading shows Play (not Pause) and says why (${JSON.stringify({ paused: nTake.paused, btnLabel, bar: barTake.slice(0, 80) })})`);
      await sleep(2300);
      check((await calls(pTake, 'native_load')).length === loadsAfterTake, `${at}: taken while loading triggers no retry (${loadsAfterTake} -> ${(await calls(pTake, 'native_load')).length})`);
      const playsBefore = (await calls(pTake, 'native_play')).length;
      await pTake.click('#toggle');
      const startedB = await waitFor(async () => {
        const n2 = await now(pTake);
        const app = await pTake.evaluate(() => ({ url: window.__app.url, transport: window.__app.transport }));
        const playsNow = (await calls(pTake, 'native_play')).length;
        return !n2.paused && playsNow > playsBefore && app.transport === 'playing' && app.url === fileUrl(2);
      }, 3000);
      const afterB = await pTake.evaluate(() => ({
        now: window.pmPlayer.now(),
        app: { url: window.__app.url, transport: window.__app.transport },
        calls: window.__calls.map((x) => x[0]),
      }));
      check(startedB, `${at}: pressing Play after taken while loading calls native_play and starts B (${playsBefore} -> ${afterB.calls.filter((c) => c === 'native_play').length}, ${JSON.stringify(afterB)})`);
      await rTake.context.close();
    }
    // The phone's own zone is not a second entry
    await page.$eval('#zonebtn', (b) => b.click()); await sleep(300);
    const entries = await page.evaluate(() => [...document.querySelectorAll('#zonepop [data-zone]')].map((b) => b.dataset.zone));
    check(entries.includes('browser') && !entries.includes(ownZone.id), `${at}: the phone's picker has one This phone (${entries.join(', ')})`);
    await page.keyboard.press('Escape'); await sleep(200);
    // A stream the app can't play: <audio> plays it, and Details says Android mixer
    await page.evaluate(() => window.pmPlayer.play([{ uri: 'http://odeion-fixture.test/v1/sources/x/stream/refuse', title: 'A collection stream' }]));
    await sleep(800);
    const plays = await page.evaluate(() => window.__audioPlays);
    check(plays.some((u) => /refuse/.test(u)), `${at}: refused by the app, <audio> plays it (${JSON.stringify(plays)})`);
    // (the fixture's <audio> plays nothing: it says it does)
    await page.evaluate(() => document.querySelector('#browser').dispatchEvent(new Event('playing'))); await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, `refused-${w}.png`) });
    const outLine2 = await detailsOutput(page).catch((e) => `(${e.message.split('\n')[0]})`);
    check(!!outLine2 && /^Android mixer/.test(outLine2) && /can’t play this stream itself/.test(outLine2), `${at}: Details says Android mixer for it ("${outLine2}")`);
    await closeNp(page);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
    await run.context.close();

    // A DAC-refused resume may be reported before or after the command reply. It stays paused
    // with a Play button and never retries onto the speaker or the WebView.
    for (const order of ['before', 'after']) {
      const r = await open(browser, w, { nativePlayer: true, len: 60000 });
      const p = r.page;
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(500);
      await p.click('#toggle'); await sleep(200);
      const loads = (await calls(p, 'native_load')).length;
      await p.evaluate((order) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
          if (cmd !== 'native_play') return invoke(cmd, args);
          window.__calls.push([cmd, args || {}]);
          const pause = () => { Object.assign(window.__app, { transport: 'paused', error: 'FiiO KA17 is no longer where this phone plays: paused', taken: false, broke: false }); window.__send(); };
          if (order === 'before') pause(); else setTimeout(pause, 30);
          return null;
        };
      }, order);
      await p.click('#toggle'); await sleep(2200);
      check((await now(p)).paused && await p.getAttribute('#toggle', 'aria-label') === 'Play', `${at}: refused resume ${order} reply leaves the page paused with Play`);
      check(await p.evaluate(() => navigator.mediaSession.playbackState === 'paused' && /no longer where/.test(document.querySelector('#np').innerText)), `${at}: refused resume ${order} reply reports the reason and paused media state`);
      check((await calls(p, 'native_load')).length === loads && await p.evaluate(() => window.__audioPlays.length === 0 && window.__app.transport === 'paused'), `${at}: refused resume ${order} reply never retries on another output`);
      await r.context.close();
    }

    // Review round 1: a busy node isn't a refusal; a restored position is where it opens; a pause
    // while it opens holds; repeat one goes on without opening the song again
    {
      const r = await open(browser, w, { nativePlayer: true, len: 1500, slow: 400 });
      const p = r.page;
      await p.evaluate(() => window.pmPlayer.play([{ uri: 'http://odeion-fixture.test/v1/sources/x/stream/busy', title: 'Busy' }]));
      await sleep(1200);
      const ap = await p.evaluate(() => window.__audioPlays);
      const nn = await p.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').some((x) => x.nativeNo));
      check(ap.length === 0 && !nn, `${at}: a busy node is no refusal: still the app's, nothing marked (${JSON.stringify(ap)})`);
      await sleep(2200);
      const tries = (await calls(p, 'native_load')).filter((c) => /busy/.test(c[1].url)).length;
      const said = await p.evaluate(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' | '));
      check(tries === 2 && /can't play here: HTTP 503/.test(said), `${at}: it is tried once more, then said (${tries} loads; ${said})`);
      // Play pressed twice while a song opens: the page still hears the app, and pause stops it
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(60);
      await p.evaluate(() => document.querySelector('#toggle').click()); await sleep(30);
      await p.evaluate(() => document.querySelector('#toggle').click()); await sleep(1200);
      const n2 = await now(p);
      check(!n2.paused && n2.time > 0, `${at}: play pressed twice while it opens: the bar follows the app (${JSON.stringify(n2)})`);
      await p.evaluate(() => document.querySelector('#toggle').click()); await sleep(400);
      check((await p.evaluate(() => window.__app.transport)) === 'paused', `${at}: and pause reaches the app`);
      // Pause pressed while the song opens
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(80);
      await p.evaluate(() => document.querySelector('#toggle').click()); await sleep(900);
      const pauses = (await calls(p, 'native_pause')).length;
      check(pauses >= 1 && (await now(p)).paused, `${at}: a pause while it opens holds (${pauses} pauses)`);
      // Repeat one: the app goes on with the same song; the page doesn't open it again
      await p.evaluate(() => localStorage.setItem('pm.repeat', 'one'));
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1));
      await sleep(700);
      const loads0 = (await calls(p, 'native_load')).length;
      const ah = (await calls(p, 'native_load')).pop();
      check(ah && ah[1].ahead === fileUrl(1), `${at}: repeat one hands the same song ahead at once (${JSON.stringify(ah && ah[1].ahead)})`);
      // (three times round: the app uses up what it was handed at each end)
      const ends0 = await p.evaluate(() => window.__app.ended - window.__app.advanced);
      const from = await p.evaluate(() => window.__app.ended);
      await waitFor(() => p.evaluate((n) => window.__app.ended >= n + 3, from), 15000);
      const ends = await p.evaluate(() => ({ ended: window.__app.ended, advanced: window.__app.advanced }));
      check(ends.ended >= from + 3 && ends.ended - ends.advanced === ends0 && (await calls(p, 'native_load')).length === loads0 && !(await now(p)).paused, `${at}: and goes on with it three times without opening it again (${JSON.stringify(ends)}, ${(await calls(p, 'native_load')).length - loads0} more loads)`);
      // A break at the very start: the song's one retry (a new load)
      await p.evaluate(() => localStorage.setItem('pm.repeat', 'off'));
      const h0 = r.state.hits.filter((h) => h.v === '/library/history').length;
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(700);
      let b0 = (await calls(p, 'native_load')).length;
      await p.evaluate(() => { Object.assign(window.__app, { transport: 'paused', broke: true, position_ms: 0, error: 'decode: the stream broke off' }); window.__send(); }); await sleep(2600);
      check((await calls(p, 'native_load')).length > b0, `${at}: a break at the very start is tried once more`);
      // (the retry is the same play: counted once)
      // (a second post would land shortly after the retry's load: given time to, on a slow runner)
      await waitFor(async () => r.state.hits.filter((h) => h.v === '/library/history').length - h0 > 1, 1500);
      const h1 = r.state.hits.filter((h) => h.v === '/library/history').length;
      check(h1 - h0 === 1, `${at}: the song and its retry are counted once (${h1 - h0} history posts)`);
      await p.evaluate(() => { Object.assign(window.__app, { broke: false, error: null }); });
      // The same song reopened, pause and play while it opens, and the open fails: said, and the
      // bar doesn't stay "playing"
      await p.evaluate(() => localStorage.setItem('pm.repeat', 'off'));
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1)); await settled(p);
      await watchToasts(p);
      const opens = (await calls(p, 'native_load')).length;
      await p.evaluate(() => { window.__failLoad = true; window.__holdLoad = true; });
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1));
      const opening = await waitFor(async () => (await calls(p, 'native_load')).length > opens);
      const pressMark1 = (await calls(p)).length;
      await p.evaluate(() => document.querySelector('#toggle').click()); await sleep(120);
      // (the open fails after both presses: before the second one, that would rightly start it anew)
      await p.evaluate(() => { document.querySelector('#toggle').click(); window.__holdLoad = false; });
      const said1 = await saidAndPaused(p, /the node did not answer/); const fl = said1.seen;
      const pressed1 = (await calls(p)).slice(pressMark1).filter((c) => c[0] === 'native_pause' || c[0] === 'native_play').map((c) => c[0]);
      check(opening && said1.ok && pressed1[0] === 'native_pause' && pressed1[1] === 'native_play', `${at}: a reopen that fails after pause and play is said, not left "playing" (${opening ? '' : 'it never opened; '}${fl}; ${JSON.stringify(await now(p))}; ${JSON.stringify(pressed1)}; ${JSON.stringify((await calls(p)).slice(-6).map((c) => c[0]))}; ${JSON.stringify(r.state.errors)})`);
      await p.evaluate(() => { window.__failLoad = false; }); await settled(p);

      await p.evaluate(() => localStorage.setItem('pm.repeat', 'off'));
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(700);
      let before = (await calls(p, 'native_load')).length;
      await p.evaluate(() => { Object.assign(window.__app, { transport: 'paused', error: 'FiiO KA17 was unplugged: paused' }); window.__send(); }); await sleep(2200);
      const bar1 = await p.evaluate(() => document.querySelector('#np').innerText);
      const after = (await calls(p, 'native_load')).length;
      check(after === before && /unplugged/.test(bar1), `${at}: a DAC gone: paused with the reason, not reopened (${before} -> ${after} loads; ${JSON.stringify(bar1.slice(0, 120))})`);
      // A break mid-song: opened again where it broke (the page's mid-song retry)
      await p.evaluate((q) => window.pmPlayer.play(q), queue(1)); await sleep(700);
      await p.evaluate(() => { Object.assign(window.__app, { transport: 'playing', position_ms: 800 }); window.__send(); }); await sleep(150);
      // (the zone's stop reaches the page first, then the break: still the mid-song retry)
      await p.evaluate(() => { Object.assign(window.__app, { transport: 'stopped', position_ms: 0 }); window.__send(); }); await sleep(100);
      await p.evaluate(() => { Object.assign(window.__app, { transport: 'paused', broke: true, position_ms: 800, error: 'decode: the stream broke off' }); window.__send(); }); await sleep(2200);
      const again = (await calls(p, 'native_load')).pop();
      check(again && again[1].atMs >= 700, `${at}: a break mid-song is opened again where it broke (${JSON.stringify(again && again[1].atMs)}; ${JSON.stringify((await calls(p)).slice(-8).map((c) => c[0] + (c[1].atMs != null ? ':' + c[1].atMs : '')))})`);
      // Play after the node took the output, the node out of reach: said, and tried once more
      await p.evaluate(() => { Object.assign(window.__app, { transport: 'paused', taken: true, broke: false, error: "the node plays on this device's zone now" }); window.__send(); }); await sleep(300);
      before = (await calls(p, 'native_load')).length;
      await p.evaluate(() => { window.__failPlay = true; document.querySelector('#toggle').click(); }); await sleep(500);
      const t2 = await p.evaluate(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' | '));
      check(/did not start: HTTP 503/.test(t2) && (await now(p)).paused, `${at}: play failing after the node took it: said, not shown playing (${t2})`);
      await p.evaluate(() => { window.__failPlay = false; }); await sleep(2200);
      check((await calls(p, 'native_load')).length > before, `${at}: and tried once more`);
      // A mid-song break whose retry fails after pause and play: said too (not only browserPlay's)
      await p.evaluate(() => { window.__failLoad = false; window.__stay = true; });
      await settled(p);
      await p.evaluate((q) => window.pmPlayer.play(q), queue(2)); await sleep(100); await p.evaluate(() => document.querySelector('#next').click());
      // The second song playing, the page not holding it paused, before its break
      const second = await waitFor(async () => {
        const c = await calls(p); const i = c.map((x) => x[0] === 'native_load' && /\/tracks\/2\//.test(x[1].url || '')).lastIndexOf(true);
        return i >= 0 && !c.slice(i + 1).some((x) => x[0] === 'native_pause') && (await p.evaluate(() => window.__app.transport === 'playing' && /\/tracks\/2\//.test(window.__app.url || ''))) && !(await now(p)).paused;
      });
      await settled(p, 500);
      await p.evaluate(() => { Object.assign(window.__app, { transport: 'playing', position_ms: 900 }); window.__send(); }); await sleep(150);
      await watchToasts(p);
      const mark = (await calls(p)).length;
      await p.evaluate(() => { window.__failLoad = true; window.__holdLoad = true; Object.assign(window.__app, { transport: 'paused', broke: true, position_ms: 900, error: 'decode: the stream broke off' }); window.__send(); });
      // Pause and play once the page's mid-song retry is opening (not before: a pause first would hold it)
      const reopened = await waitFor(async () => (await calls(p)).slice(mark).some((c) => c[0] === 'native_load' && /\/tracks\/2\//.test(c[1].url || '') && (c[1].atMs || 0) >= 800));
      // (both presses while the retry opens: it fails only after them)
      const pressMark2 = (await calls(p)).length;
      const bar2 = await p.evaluate(async () => { const t = document.querySelector('#toggle'); const says = t.getAttribute('aria-label'); t.click(); await new Promise((r) => setTimeout(r, 120)); t.click(); window.__holdLoad = false; return says; });
      const said2 = await saidAndPaused(p, /the node did not answer/);
      const pressed2 = (await calls(p)).slice(pressMark2).filter((c) => c[0] === 'native_pause' || c[0] === 'native_play').map((c) => c[0]);
      check(second && reopened && said2.ok && bar2 === 'Pause' && pressed2[0] === 'native_pause' && pressed2[1] === 'native_play', `${at}: a failed mid-song retry after pause and play is said, not left "playing" (${second ? '' : 'the second song never played; '}${reopened ? '' : 'the mid-song retry never opened; '}${said2.seen}; paused ${said2.paused}; bar ${bar2}; ${JSON.stringify(pressed2)})`);
      await p.evaluate(() => { window.__failLoad = false; window.__holdLoad = false; window.__stay = false; Object.assign(window.__app, { broke: false, error: null }); }); await sleep(2500);
      check(!r.state.errors.length, `${at}: review checks: no page errors (${r.state.errors.join(' | ')})`);
      await r.context.close();
      // A restored song opens where it was
      const r2 = await fx.create(browser, w, { tracks });
      await r2.context.addInitScript(FAKE_APP, { nativePlayer: true, len: 60000 });
      await r2.context.addInitScript((u) => { localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 1, uri: 'track:1', track_id: 1, title: 'Song 1' }])); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, pos: 42 })); }, null);
      await fx.go(r2.page, '/'); await r2.page.waitForFunction(() => !!window.pmPlayer); await sleep(700);
      await r2.page.evaluate(() => document.querySelector('#toggle').click()); await sleep(600);
      const l = (await calls(r2.page, 'native_load')).pop();
      check(l && l[1].atMs === 42000, `${at}: a restored song opens where it was (${JSON.stringify(l && l[1].atMs)})`);
      await r2.context.close();
    }

    // A plain browser, and the app without the player: <audio>, nothing called
    for (const [what, app] of [['a plain browser', null], ['the app without its player', { nativePlayer: false, len: 1500 }]]) {
      const r = await open(browser, w, app);
      await r.page.evaluate((q) => window.pmPlayer.play(q), queue(2)); await sleep(500);
      const c = await calls(r.page);
      const ap = await r.page.evaluate(() => window.__audioPlays);
      check(c.length === 0 && ap.length === 1 && /\/v1\/library\/tracks\/1\/file/.test(ap[0]), `${at}: ${what} plays in <audio> and calls nothing (${c.length} calls, ${JSON.stringify(ap)})`);
      if (!app) {
        await fx.go(r.page, '/settings/device');
        await r.page.waitForFunction(() => !!document.querySelector('#set-device:not([hidden]) .themeswitch'));
        check(!await r.page.$('#pmdlogcopy') && !await r.page.$('#pmdlogshare'), `${at}: plain browser Settings hides Playback log`);
      }
      check(!r.state.errors.length, `${at}: ${what}: no page errors (${r.state.errors.join(' | ')})`);
      await r.context.close();
    }

    // Settings › Playback log in Android (Copy + Share, focus retained), hidden on desktop and older Android apps
    {
      const r = await open(browser, w, { nativePlayer: true, len: 60000 });
      await r.context.addInitScript(() => {
        window.__copied = [];
        try {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied.push(t); } } });
        } catch {
          if (navigator.clipboard) navigator.clipboard.writeText = async (t) => { window.__copied.push(t); };
        }
      });
      await fx.go(r.page, '/settings/device');
      await r.page.waitForSelector('#pmdlogcopy');
      await r.page.focus('#pmdlogcopy');
      await r.page.click('#pmdlogcopy');
      await waitFor(async () => (await r.page.evaluate(() => window.__copied.length)) > 0);
      const copied = await r.page.evaluate(() => window.__copied[0]);
      const focusedAfterCopy = await r.page.evaluate(() => document.activeElement && document.activeElement.id);
      await r.page.click('#pmdlogshare');
      await waitFor(async () => (await calls(r.page, 'playback_share')).length > 0);
      const cLog = await calls(r.page, 'playback_log');
      const cShare = await calls(r.page, 'playback_share');
      check(cLog.length === 1 && cShare.length === 1 && focusedAfterCopy === 'pmdlogcopy' && /\[service\] started \(app\)/.test(copied), `${at}: Android Settings Playback log copies (retaining focus) and shares (${JSON.stringify({ cLog: cLog.length, cShare: cShare.length, focusedAfterCopy })})`);
      // On an older/restricted app that rejects playback_log, Settings shows a friendly update hint.
      await r.page.evaluate(() => { window.__failLog = true; });
      await noToast(r.page); await watchToasts(r.page);
      await r.page.click('#pmdlogcopy');
      await waitFor(() => r.page.evaluate(() => (window.__toastsSeen || []).length > 0), 3000);
      const errToasts = await r.page.evaluate(() => window.__toastsSeen.map((x) => x.text));
      await r.page.evaluate(() => { window.__failLog = false; });
      check(errToasts.some((t) => /Update the Odeion app/.test(t)) && !errToasts.some((t) => /not allowed/.test(t)), `${at}: disallowed playback_log shows friendly update message (${JSON.stringify(errToasts)})`);
      check(!r.state.errors.length, `${at}: Settings Playback log: no page errors (${r.state.errors.join(' | ')})`);
      await r.context.close();

      // Desktop hides the Playback log row altogether (no native playback log on desktop)
      const rDesk = await open(browser, w, { nativePlayer: false, len: 60000, platform: 'linux' });
      await fx.go(rDesk.page, '/settings/device');
      await rDesk.page.waitForFunction(() => !!document.querySelector('#set-device:not([hidden]) .themeswitch'));
      check(!await rDesk.page.$('#pmdlogcopy') && !await rDesk.page.$('#pmdlogshare'), `${at}: Desktop Settings hides Playback log`);
      check(!rDesk.state.errors.length, `${at}: Desktop Settings Playback log: no page errors (${rDesk.state.errors.join(' | ')})`);
      await rDesk.context.close();

      // Older Android app without playbackLog flag hides Playback log instead of failing with raw error
      const rOld = await open(browser, w, { nativePlayer: true, len: 60000, noPlaybackLog: true });
      await fx.go(rOld.page, '/settings/device');
      await rOld.page.waitForFunction(() => !!document.querySelector('#set-device:not([hidden]) .themeswitch'));
      check(!await rOld.page.$('#pmdlogcopy') && !await rOld.page.$('#pmdlogshare'), `${at}: older Android app without playbackLog hides Playback log`);
      check(!rOld.state.errors.length, `${at}: older Android app Settings: no page errors (${rOld.state.errors.join(' | ')})`);
      await rOld.context.close();
    }
  }
  await browser.close();
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('the app’s own player drives This phone');
})();
