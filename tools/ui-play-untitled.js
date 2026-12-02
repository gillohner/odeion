// A song with no title (a file without a title tag) is "Untitled" on its Queue row. When it did not
// start here, the messages called it “This song” instead: "“This song” did not start: … Trying
// again…" and "“This song” can't play here: …" (this browser's player and the Android app's), and a
// zone's untitled song that only the node's zones can play was "“This song” plays on the node’s
// zones only" when moved here. Now each names it as its Queue row does (itemName: “Untitled”, or
// “Untitled on <service>” for a song from elsewhere). This browser's messages and the move are run at
// 360 and 412 px (phone) and 1280 px; the Android app's (nativeRetry) are checked from app.js's text.
// Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-play-untitled.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const REPO = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'play-untitled-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// Every message the page shows, in order (a toast's text may be replaced in place)
const said = (page) => page.evaluate(() => { if (!window.saidLog) { window.saidLog = []; const t = document.querySelector('#toast'); new MutationObserver(() => { const x = t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.textContent : t.textContent; if (x) window.saidLog.push(x); }).observe(t, { childList: true, characterData: true, subtree: true }); } return window.saidLog.slice(); });
const queueNames = (page) => page.evaluate(() => [...document.querySelectorAll('.queue [data-qrow] .name')].map((x) => x.textContent.trim()));

const untitled = { ...fx.track, id: 2, title: '' };
const fixtures = { '/library/tracks/2': { body: untitled } };
// This browser's saved queue: the untitled library song, at 0:00 (restoreBrowserQueue puts it in the bar)
const SAVED = JSON.stringify([{ id: 2, uri: 'track:2', track_id: 2, title: '', artist: 'Sefa', album: 'Journey', duration_ms: 60000 }]);

(async () => {
  // 0. From app.js's own text: no play or move message falls back to “This song” any more
  const src = require('node:child_process').execFileSync('node', [path.join(REPO, 'tools/ui-src.js')], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20 });
  const left = src.split('\n').map((l, k) => [k + 1, l]).filter(([, l]) => /\|\| 'This song'/.test(l) && /did not start|can't play here|zones only/.test(l));
  check(!left.length, `app.js: no play or move message names a song “This song” when it has no title (${left.map(([k]) => `line ${k}`).join(', ') || 'none'})`);

  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      // 1. This browser's player: the node answers 503 for the file, so the start fails, is tried
      // once more, then can't play
      {
        const { page, context, state } = await fx.create(browser, w, { fixtures, realAudio: true, ...(w < 600 ? { mobile: true } : {}) });
        await context.addInitScript((q) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, id: 2, pos: 0 })); }, SAVED);
        await page.route(/\/v1\/library\/tracks\/\d+\/file/, (r) => r.fulfill({ status: 503, contentType: 'text/plain', body: 'busy' }));
        try {
          await fx.go(page, '/queue');
          await until(() => page.evaluate(() => pmPlayer.now().index === 0 && !!document.querySelector('#browser').error));
          await said(page);
          const rows = await until(async () => { const n = await queueNames(page); return n.length ? n : null; });
          check(JSON.stringify(rows) === '["Untitled"]', `${w}: the Queue row names the song "Untitled" (${JSON.stringify(rows)})`);
          await page.click('#toggle');
          const retry = await until(async () => (await said(page)).find((x) => /did not start/.test(x)));
          check(!!retry && /^“Untitled” did not start: .*Trying again/.test(retry), `${w}: the first failed start names it “Untitled”, as its row (${retry})`);
          if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `did-not-start-${w}.png`) });
          await page.click('#toggle');
          const cant = await until(async () => (await said(page)).find((x) => /can't play here/.test(x)), 9000);
          check(!!cant && /^“Untitled” can't play here: /.test(cant), `${w}: "can't play here" names it “Untitled” (${cant})`);
          if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `cant-play-here-${w}.png`) });
          const all = (await said(page)).filter((x) => /This song/.test(x));
          check(!all.length, `${w}: no message says “This song” (${JSON.stringify(all)})`);
          check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
      // 2. Move here from a zone playing an untitled song only the node's zones can play (a
      // Spotify Connect song): refused, the zone keeps it, and the message names it as its row
      {
        const q = [{ uri: 'spotify:track:abc', title: '', artist: 'Sefa', album: 'Journey', duration_ms: 60000 }];
        const Z = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'playing', now_playing: { item: q[0], index: 0, position_ms: 30000, duration_ms: 60000 }, queue: q, queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
        const zf = { '/zones': { body: [Z] }, '/zones/z1': { body: Z }, '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] } };
        const { page, context, state } = await fx.create(browser, w, { fixtures: { ...fixtures, ...zf }, ...(w < 600 ? { mobile: true } : {}) });
        await context.addInitScript(() => localStorage.setItem('pm.zone', 'z1'));
        await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] })); });
        let emptied = 0;
        await page.route(/\/v1\/zones\/z1\/queue(\?|$)/, (r) => { if (r.request().method() === 'DELETE') emptied++; return r.fulfill({ contentType: 'application/json', body: JSON.stringify(r.request().method() === 'DELETE' ? {} : q) }); });
        try {
          await fx.go(page, '/queue');
          await until(() => page.evaluate(() => document.querySelector('#zonename').textContent === 'Kitchen'));
          const rows = await until(async () => { const n = await queueNames(page); return n.length ? n : null; });
          const name = rows && rows[0];
          check(name === 'Untitled on another service', `${w}: Kitchen's Queue row names the song (${JSON.stringify(rows)})`);
          await said(page);
          let msg;
          // (a desktop's way: the zone menu's Move here, which says it in the menu; a phone's: the
          // Queue page's ⋯ › Move to, which says it in a toast)
          if (w >= 600) {
            await page.click('#zonebtn'); await page.locator('#zonepop [data-move="browser"]').click();
            msg = await until(() => page.evaluate(() => { const p = document.querySelector('#zonepop'); const t = p && !p.hidden ? p.innerText : ''; return /zones only/.test(t) ? t.split('\n').find((l) => /zones only/.test(l)).trim() : null; }));
          } else {
            await page.waitForSelector('#qmenu'); await page.click('#qmenu');
            await page.locator('.popover.menu:not([hidden]) .pop-item[data-mi]', { hasText: /this|browser/i }).first().click();
            msg = await until(async () => (await said(page)).find((x) => /zones only/.test(x)));
          }
          check(!!msg && msg.startsWith(`“${name}” plays on the node’s zones only; it stays on Kitchen`), `${w}: the refused move names the song as its row (${msg})`);
          check(emptied === 0, `${w}: Kitchen keeps its queue (${emptied} empties)`);
          if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `zones-only-${w}.png`) });
          else await page.screenshot({ path: path.join(SHOTS, 'zones-only-1280.png') });
          check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
