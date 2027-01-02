// When TIDAL or Qobuz stops or refuses playback because the account is playing on another device,
// the UI shows its plain-words reason and never retries around it or skips to the next song.
// Real candidate assets, isolated responses: node tools/ui-playing-elsewhere.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'playing-elsewhere-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(40); } return null; };

const runWidth = async (browser, width) => {
  const tag = `w${width}`;

  // 1. Browser <audio> 409 from TIDAL: no "Trying again", no skip to song 2, no delayed retry
  {
    const { context, page, state } = await fx.create(browser, width, {
      mobile: width < 600,
      realAudio: true,
      fixtures: {
        '/sources/tidal/stream/1': {
          status: 409,
          body: { error: 'TIDAL is playing on another device with this account' },
        },
        '/sources/qobuz/stream/2': {
          status: 200,
          body: {},
        },
      },
    });
    const tidalHits = () => state.hits.filter((h) => h.v === '/sources/tidal/stream/1').length;
    try {
      await fx.go(page, '/');
      await until(() => page.evaluate(() => !!window.pmPlayer));
      await page.evaluate(() => window.pmPlayer.play([
        { uri: 'tidal:track:1', title: 'Track One' },
        { uri: 'qobuz:track:2', title: 'Track Two' },
      ]));
      const msg = await until(() => page.evaluate(() => {
        const toasts = [...document.querySelectorAll('.toast')].map((x) => x.textContent.trim()).join(' | ');
        const bar = document.querySelector('#playerbar, #bar')?.textContent || '';
        return /TIDAL is playing on another device/i.test(toasts + ' ' + bar) ? { toasts, bar } : null;
      }), 5000);
      check(!!msg, `${tag}: browser shows TIDAL playing on another device (${JSON.stringify(msg)})`);
      check(!/Trying again/i.test(msg?.toasts || ''), `${tag}: browser does not say "Trying again" (${msg?.toasts})`);
      const hitsAfterShow = tidalHits();
      // (<audio> attempt + 1 probe fetch <= 2 requests total; delayed automatic retry would make >= 3)
      await sleep(2400);
      const hitsAfterWait = tidalHits();
      const now = await page.evaluate(() => window.pmPlayer.now());
      check(hitsAfterShow > 0 && hitsAfterWait === hitsAfterShow, `${tag}: no delayed automatic retry after 2.4s (${hitsAfterShow} -> ${hitsAfterWait})`);
      check(now.index === 0, `${tag}: browser stays on Track One without skipping (${JSON.stringify(now)})`);
      await page.screenshot({ path: path.join(SHOTS, `browser-elsewhere-${tag}.png`) });
    } finally {
      await context.close();
    }
  }

  // 2. Native Android app player: both load refusal AND mid-track stop from playing elsewhere
  {
    const { context, page } = await fx.create(browser, width, { mobile: width < 600 });
    await context.addInitScript(() => {
      window.pmDesktop = { platform: 'android', version: 'fixture', nativePlayer: true };
      window.__nativeLoads = [];
      window.__failNext = null;
      const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
      const st = {
        url: null, transport: 'stopped', position_ms: 0, duration_ms: 180000,
        ended: 0, advanced: 0, error: null, missed_seeks: 0, refused: null,
        taken: false, broke: false, now_playing: null,
      };
      window.__nativeEmit = (patch) => {
        Object.assign(st, patch);
        window.dispatchEvent(new CustomEvent('pmdesktop:native', { detail: JSON.parse(JSON.stringify(st)) }));
      };
      window.__TAURI__ = { core: { invoke: async (cmd, args) => {
        if (cmd === 'native_load') {
          window.__nativeLoads.push(args.url);
          if (window.__failNext === 'load') {
            throw { message: 'Qobuz is playing on another device with this account', refused: false, overtaken: false };
          }
          window.__nativeEmit({
            url: args.url, transport: 'playing', position_ms: 0, error: null, broke: false,
            now_playing: { source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'stream', preview: false } },
          });
          if (window.__failNext === 'mid' || window.__failNext === 'mid-broke') {
            const broke = window.__failNext === 'mid-broke';
            setTimeout(() => {
              window.__nativeEmit({
                url: args.url, transport: 'stopped', position_ms: 5000,
                error: broke ? 'Qobuz is playing on another device with this account' : 'TIDAL is playing on another device with this account',
                broke, now_playing: null,
              });
            }, 60);
          }
          return;
        }
        return null;
      } } };
    });
    try {
      await fx.go(page, '/');
      await until(() => page.evaluate(() => !!window.pmPlayer));

      // 2a. Refused on open
      await page.evaluate(() => { window.__failNext = 'load'; });
      await page.evaluate(() => window.pmPlayer.play([
        { uri: 'qobuz:track:2', title: 'Qobuz Track' },
        { uri: 'qobuz:track:3', title: 'Next Track' },
      ]));
      const qmsg = await until(() => page.evaluate(() => {
        const toasts = [...document.querySelectorAll('.toast')].map((x) => x.textContent.trim()).join(' | ');
        return /Qobuz is playing on another device/i.test(toasts) ? toasts : null;
      }), 4000);
      const qBarTitle = await page.evaluate(() => document.querySelector('#np .np-title')?.textContent?.trim() || '');
      const loadsBefore = await page.evaluate(() => window.__nativeLoads.length);
      await sleep(2400);
      const loadsAfter = await page.evaluate(() => window.__nativeLoads.length);
      const qnow = await page.evaluate(() => window.pmPlayer.now());
      check(!!qmsg && !/Trying again/i.test(qmsg), `${tag}: native load failure shows Qobuz playing elsewhere without retry (${qmsg})`);
      check(qBarTitle === 'Couldn\u2019t start', `${tag}: native initial refusal keeps "Couldn’t start" (${qBarTitle})`);
      check(loadsAfter === loadsBefore, `${tag}: native load failure does not retry (${loadsBefore} -> ${loadsAfter})`);
      check(qnow.index === 0, `${tag}: native load failure stays on Qobuz Track without skipping`);

      // 2b. Stopped mid-track (`position_ms: 5000`, `broke: false`)
      await page.evaluate(() => {
        document.querySelectorAll('.toast').forEach((e) => e.remove());
        window.__failNext = 'mid';
        window.pmPlayer.play([
          { uri: 'tidal:track:10', title: 'TIDAL Mid' },
          { uri: 'tidal:track:11', title: 'TIDAL After' },
        ]);
      });
      const mmsg = await until(() => page.evaluate(() => {
        const toasts = [...document.querySelectorAll('.toast')].map((x) => x.textContent.trim()).join(' | ');
        return /TIDAL is playing on another device/i.test(toasts) ? toasts : null;
      }), 4000);
      const mBarTitle = await page.evaluate(() => document.querySelector('#np .np-title')?.textContent?.trim() || '');
      const midBefore = await page.evaluate(() => window.__nativeLoads.length);
      await sleep(2400);
      const midAfter = await page.evaluate(() => window.__nativeLoads.length);
      const mnow = await page.evaluate(() => window.pmPlayer.now());
      check(!!mmsg && !/Trying again/i.test(mmsg), `${tag}: native mid-track stop shows TIDAL playing elsewhere without retry (${mmsg})`);
      check(mBarTitle === 'Stopped', `${tag}: native mid-track stop shows "Stopped" in player bar (${mBarTitle})`);
      check(midAfter === midBefore, `${tag}: native mid-track stop does not retry (${midBefore} -> ${midAfter})`);
      check(mnow.index === 0, `${tag}: native mid-track stop does not skip`);

      // 2c. Stopped mid-track (`position_ms: 5000`, `broke: true`)
      await page.evaluate(() => {
        document.querySelectorAll('.toast').forEach((e) => e.remove());
        window.__failNext = 'mid-broke';
        window.pmPlayer.play([
          { uri: 'qobuz:track:12', title: 'Qobuz Mid Broke' },
          { uri: 'qobuz:track:13', title: 'Qobuz After' },
        ]);
      });
      const bmsg = await until(() => page.evaluate(() => {
        const toasts = [...document.querySelectorAll('.toast')].map((x) => x.textContent.trim()).join(' | ');
        return /Qobuz is playing on another device/i.test(toasts) ? toasts : null;
      }), 4000);
      const bBarTitle = await page.evaluate(() => document.querySelector('#np .np-title')?.textContent?.trim() || '');
      const bBefore = await page.evaluate(() => window.__nativeLoads.length);
      await sleep(2400);
      const bAfter = await page.evaluate(() => window.__nativeLoads.length);
      const bnow = await page.evaluate(() => window.pmPlayer.now());
      check(!!bmsg && !/Trying again/i.test(bmsg), `${tag}: native broke stop shows Qobuz playing elsewhere without retry (${bmsg})`);
      check(bBarTitle === 'Stopped', `${tag}: native broke stop shows "Stopped" in player bar (${bBarTitle})`);
      check(bAfter === bBefore, `${tag}: native broke stop does not retry (${bBefore} -> ${bAfter})`);
      check(bnow.index === 0, `${tag}: native broke stop does not skip`);
      await page.screenshot({ path: path.join(SHOTS, `native-elsewhere-${tag}.png`) });
    } finally {
      await context.close();
    }
  }
};

(async () => {
  const b = await chromium.launch({ headless: true });
  try {
    await runWidth(b, 1280);
    await runWidth(b, 390);
  } finally {
    await b.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
