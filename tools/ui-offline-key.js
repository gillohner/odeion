// The offline page carries its server's key (crates/pm-offline/src/server.rs): pm-offline's local
// server answers `/v1` only with the key it made at its start, which the app hands to the page
// as `pm.token` (pm-desktop lib.rs token_sync_script). In a plain browser on the fixture origin:
//   * every `/v1` request of the Downloads view (its reads, a heart, a play noted) sends
//     `Authorization: Bearer <key>`;
//   * the covers (`<img>`) and the song played in this browser (`<audio>`) carry it as `?token=`,
//     the only places the server takes it in the address;
//   so the server would take every one of them.
//   node tools/ui-offline-key.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'offline-key-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
const tracks = [1, 2].map((id) => ({ ...fx.track, id, title: `Song ${id}`, track_no: id }));
// The local server's GET /v1/offline, with the album's cover kept
const offline = { offline: true, device_id: 'fixture-device', synced_at: null, bytes: 0, queued: 0, tracks, albums: [{ ...fx.track.album, track_ids: [1, 2], cover: true }], playlists: [], favourites: { track_ids: [] } };
// The server's rule: the key as a bearer token, or as ?token= on a song's file or a cover only
const byAddress = (v) => /^\/library\/tracks\/[^/]+\/file$/.test(v) || /^\/library\/albums\/[^/]+\/cover$/.test(v);
const taken = (h) => h.auth === `Bearer ${KEY}` || (byAddress(h.v) && new URLSearchParams(h.q).get('token') === KEY);

(async () => {
  const browser = await chromium.launch();
  for (const w of [390, 1280]) {
    const at = `${w}px`;
    const run = await fx.create(browser, w, { offline: true, token: KEY, tracks, fixtures: { '/offline': { body: offline } } });
    const p = run.page;
    await fx.go(p, '/downloads');
    await p.waitForFunction(() => !!window.pmPlayer); await sleep(900);
    await p.click('[data-dlplay="all"]').catch(() => {}); await sleep(800);
    const audio = await p.evaluate(() => [...document.querySelectorAll('audio')].map((a) => a.src).filter(Boolean));
    await p.screenshot({ path: path.join(SHOTS, `downloads-${w}.png`) });
    const hits = run.state.hits;
    const refused = hits.filter((h) => !taken(h)).map((h) => `${h.m} ${h.v}${h.q}`);
    check(hits.length > 2 && !refused.length, `${at}: every /v1 request of the offline page carries the key (${hits.length} requests; refused: ${JSON.stringify(refused)})`);
    check(hits.some((h) => h.v === '/offline' && h.auth === `Bearer ${KEY}`), `${at}: the Downloads view's read sends it as a bearer token`);
    const songSrc = audio.find((s) => /\/v1\/library\/tracks\/[12]\/file/.test(s));
    check(!!songSrc && new URL(songSrc).searchParams.get('token') === KEY, `${at}: the song played in this browser loads with ?token= (${JSON.stringify(audio)})`);
    const covers = hits.filter((h) => /^\/library\/albums\/\d+\/cover$/.test(h.v));
    check(covers.length > 0 && covers.every((h) => new URLSearchParams(h.q).get('token') === KEY), `${at}: the covers load with ?token= (${JSON.stringify(covers.map((h) => h.v + h.q.replace(KEY, '<key>')))})`);
    const inAddress = hits.filter((h) => !byAddress(h.v) && new URLSearchParams(h.q).has('token')).map((h) => h.v);
    check(!inAddress.length, `${at}: the key is in no other address (${JSON.stringify(inAddress)})`);
    check(!run.state.errors.length, `${at}: no page errors (${run.state.errors.join(' | ')})`);
    await run.context.close();
  }
  await browser.close();
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('the offline page carries its key');
})();
