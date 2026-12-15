// A song played from a service says "Playing from <service>" only when it plays. On This browser, a
// Bookmarks row's Play for a song not in the library first asks where it plays from (1.5 s here);
// Bookmarks' Play pressed meanwhile is the last word, so the song found late starts nothing, and now
// it says nothing either (before: "Playing from TIDAL" while Bookmarks' songs played on). With no
// later press the song plays and the toast says so, as before.
// On Kitchen: a Bookmarks album's Play, then the row's Play, then the zone switched to This browser
// while the album is read: the row's song plays on Kitchen and says so, and the album, pressed before
// anything on This browser, still starts there once read (the row's Play on Kitchen gave This browser
// no number of its own, which would have made the album's songs count as late).
// At 1280, 1024 and 768 px. Real candidate assets, isolated API fixtures; no node needed.
//   node tools/ui-discover-late-toast.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'discover-late-toast-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ELSE = 'https://sefa.bandcamp.com/track/elsewhere';
const saved = [21, 22].map((id) => ({ ...fx.track, id, title: `Saved ${id}`, mbid: null, canonical_uri: null }));
const fixtures = {
  '/favourites': { body: { uris: [...saved.map((t) => `track:${t.id}`), ELSE], tracks: saved, albums: [], artists: [], other: [ELSE] } },
  '/discover/describe': { body: [{ uri: ELSE, page: ELSE, title: 'Elsewhere', artist: 'Sefa', kind: 'track', site: 'bandcamp', also_on: [], connect: [] }] },
  // (found on TIDAL: one song, not in the library)
  '/discover/play': { body: { uri: ELSE, plays_from: { service: 'tidal', label: 'TIDAL' }, items: [{ uri: 'tidal:track:55', title: 'Elsewhere', artist: 'Sefa', album: '', duration_ms: 200000, image: null }], track_ids: [], connect: [] } },
};
for (const t of saved) fixtures[`/library/tracks/${t.id}`] = { body: t };
// Every toast said, in order (a toast's text and its show class are two changes: one toast is one entry)
const logToasts = (page) => page.addInitScript(() => {
  window.__toasts = [];
  document.addEventListener('DOMContentLoaded', () => {
    const t = document.getElementById('toast'); if (!t) return;
    let shown = false; new MutationObserver(() => { const on = t.classList.contains('show'); const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim(); if (s && on && (!shown || s !== window.__toasts[window.__toasts.length - 1])) window.__toasts.push(s); shown = on && !!s; }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
});
const src = (page) => page.evaluate(() => (document.querySelector('audio') && document.querySelector('audio').getAttribute('src')) || '');

async function run(browser, width, later) {
  const at = `${width} ${later ? "Bookmarks' Play pressed while the row's song is found" : 'the row\'s Play alone'}`;
  const { page, context, state } = await fx.create(browser, width, { fixtures, zone: 'browser', delay: (v) => (v === '/discover/play' ? 1500 : 0) });
  await logToasts(page);
  let answered = 0; page.on('requestfinished', (r) => { if (new URL(r.url()).pathname === '/v1/discover/play') answered++; });
  try {
    await fx.go(page, '/favourites');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    const there = await play.waitFor({ timeout: 5000 }).then(() => true, () => false) && await page.locator('#favplay').waitFor({ timeout: 3000 }).then(() => true, () => false);
    check(there, `${at}: the row's Play and Bookmarks' Play are there`);
    if (!there) return;
    await page.waitForTimeout(300);
    const t0 = Date.now();
    await play.click();
    if (later) {
      await page.click('#favplay');
      const ms = Date.now() - t0;
      const first = await page.waitForFunction(() => /\/library\/tracks\/21\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 3000 }).then(() => true, () => false);
      check(first && ms < 1200, `${at}: Bookmarks' Play, ${ms} ms after the row's, plays Bookmarks' songs (${await src(page)})`);
    }
    for (let k = 0; k < 80 && !answered; k++) await page.waitForTimeout(50);
    check(answered === 1, `${at}: where the song plays from is answered (${answered})`);
    await page.waitForTimeout(800); // (what it starts, and says, once found)
    const said = await page.evaluate(() => window.__toasts);
    const now = await src(page);
    await page.screenshot({ path: path.join(SHOTS, `${later ? 'late' : 'alone'}-${width}.png`) });
    if (later) {
      check(/\/library\/tracks\/21\//.test(now), `${at}: once the song is found, Bookmarks' songs still play (${now})`);
      check(!said.some((s) => /^Playing from/.test(s)), `${at}: no "Playing from TIDAL" for the song that starts nothing (${JSON.stringify(said)})`);
    } else {
      check(/\/sources\/tidal\/stream\/55/.test(now), `${at}: the song plays from TIDAL (${now})`);
      check(said.includes('Playing from TIDAL'), `${at}: the toast says "Playing from TIDAL" (${JSON.stringify(said)})`);
    }
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
const kitchenFixtures = { '/zones': { body: [kitchen] }, '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }] }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } }, '/zones/kitchen/load': { body: kitchen } };
const kitchenEvents = (context) => context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] })); });

async function runKitchen(browser, width) {
  const at = `${width} Kitchen, a Bookmarks album's Play, the row's Play, then This browser`;
  const albumSongs = [31, 32, 33].map((id) => ({ ...fx.track, id, title: `Album song ${id}`, mbid: null, canonical_uri: null }));
  const album = { ...fx.track.album, id: 7, title: 'Album Seven', album_artist: 'Sefa', year: 2020, tracks: 3 };
  const kfix = { ...fixtures, ...kitchenFixtures, '/favourites': { body: { ...fixtures['/favourites'].body, uris: [...fixtures['/favourites'].body.uris, 'album:7'], albums: [album] } }, '/library/albums/7/tracks': { body: { tracks: albumSongs } } };
  for (const t of albumSongs) kfix[`/library/tracks/${t.id}`] = { body: t };
  const { page, context, state } = await fx.create(browser, width, { fixtures: kfix, zone: 'kitchen', delay: (v) => (v === '/library/albums/7/tracks' ? 3000 : 0) });
  await kitchenEvents(context);
  await logToasts(page);
  try {
    await fx.go(page, '/favourites');
    const tile = page.locator('.tile[data-album="7"] [data-tileplay]');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    const there = await tile.waitFor({ state: 'attached', timeout: 5000 }).then(() => true, () => false) && await play.waitFor({ timeout: 5000 }).then(() => true, () => false);
    check(there, `${at}: the album's Play and the row's Play are there`);
    if (!there) return;
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const t0 = Date.now();
    const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).length;
    await tile.click();
    await play.click();
    const toKitchen = await page.waitForFunction(() => (window.__toasts || []).includes('Playing from TIDAL'), null, { timeout: 2000 }).then(() => true, () => false);
    for (let k = 0; k < 20 && !sent(); k++) await page.waitForTimeout(50); // (the toast shows just before the queue is sent)
    check(toKitchen && sent() > 0, `${at}: the row's song is sent to Kitchen and says "Playing from TIDAL" (${sent()} sent, ${JSON.stringify(await page.evaluate(() => window.__toasts))})`);
    await page.click('#zonebtn');
    await page.click('#zonepop [data-zone="browser"]');
    const switched = await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'browser', null, { timeout: 2000 }).then(() => true, () => false);
    const ms = Date.now() - t0;
    check(switched && ms < 2800, `${at}: the zone is This browser before the album is read (${ms} ms)`);
    const started = await page.waitForFunction(() => /\/library\/tracks\/31\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 4000 }).then(() => true, () => false);
    await page.screenshot({ path: path.join(SHOTS, `kitchen-then-browser-${width}.png`) });
    check(started, `${at}: once read, the album plays on This browser (${await src(page)})`);
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of (process.env.UI_WIDTHS ? process.env.UI_WIDTHS.split(',').map(Number) : [1280, 1024, 768])) {
      for (const later of [true, false]) {
        try { await run(browser, width, later); } catch (e) { failed++; console.log(`FAIL ${width} ${later ? 'late' : 'alone'}: ${e.message}`); }
      }
      try { await runKitchen(browser, width); } catch (e) { failed++; console.log(`FAIL ${width} kitchen: ${e.message}`); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
