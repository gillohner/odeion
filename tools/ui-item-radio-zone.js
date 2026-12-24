// Start radio from a page's ⋯ (itemMenu: a song row on an album page, a song page's ⋯) goes on for
// the zone whose queue the song replaced, as a Songs row's Start radio (trackMenu) does. Switch to
// another zone while the song is on its way: before, the zone switched to got the radio and the one
// now playing the song had none, without a word. Now the first zone's radio goes on and the toast
// names it. Without a switch: that zone, and the same "Radio from “…”" toast as a Songs row.
// The song refused by the zone (its queue answers an error), from either menu: no radio goes on and
// no "Radio from …: similar music follows" shows, only the error. Before, both menus turned the radio
// on and said similar music follows a song that never started.
// A page that plays on a Spotify Connect device (plays_from mode 'connect': Spotify first in the play
// order, or picked for this album): its song's Start radio plays the song in the zone and turns that
// zone's radio on, as a Songs row does. Before, it sent the song to Spotify and turned the zone's
// radio on beside it ("similar music follows" a song the zone never got).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-item-radio-zone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'item-radio-zone-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };

const song = { no: 1, title: fx.track.title, artist: 'Sefa', artist_id: 'lib-11', album_id: 'lib-7', duration_ms: 240000, uri: 'track:1', track_id: 1, id: 'lib-1', page: 'lib-1' };
const albumPage = { kind: 'album', id: 'lib-7', uri: null, target: {}, title: 'Journey', artist: { name: 'Sefa', id: 'lib-11' }, album: null, year: 2020, image: null, source: 'library', source_id: '7', plays_from: { service: 'library', label: 'Your library' }, connect: [], reading: false, pending: false,
  songs: [song], total_ms: 240000, albums: [], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library' };
const Z = (id, name) => ({ id, name, output: 'upnp:' + id, transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } });
const z1 = Z('z1', 'Kitchen'); const z2 = Z('z2', 'Living room');
const fixtures = {
  '/item/album/lib-7': { body: albumPage },
  '/item/album/lib-7/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
  '/zones': { body: [z1, z2] }, '/zones/z1': { body: z1 }, '/zones/z2': { body: z2 }, '/zones/z1/queue': { body: [] }, '/zones/z2/queue': { body: [] },
  '/outputs': { body: [{ id: 'upnp:z1', name: 'Kitchen', kind: 'upnp', caps: {} }, { id: 'upnp:z2', name: 'Living room', kind: 'upnp', caps: {} }] },
};

// (Spotify Connect: one active device, so a Play there needs no device pick)
const connectFixtures = { ...fixtures,
  '/item/album/lib-7': { body: { ...albumPage, plays_from: { service: 'spotify', kind: 'album', id: 'album:sp7', label: 'Spotify · plays on a Connect device', url: 'https://open.spotify.com/album/sp7', mode: 'connect' }, connect: ['spotify'], songs: [{ ...song, uri: 'spotify:track:sp1' }, { ...song, no: 2, title: 'Spotify only', uri: 'spotify:track:sp2', track_id: null, id: 'sp-2', page: 'sp-2' }] } },
  '/sources/spotify/devices': { body: [{ id: 'sp-phone', name: 'Phone', type: 'Smartphone', is_active: true }] },
  '/sources/spotify/play': { body: {} } };

async function run(browser, width, switchZone, failFrom) {
  // (a matched song: a Songs row's ⋯ offers Start radio for those only)
  const { context, page, state } = await fx.create(browser, width, { fixtures: failFrom === 'connect' ? connectFixtures : fixtures, zone: 'z1', tracks: [{ ...fx.track, canonical: { kind: 'recording', mbid: fx.track.mbid } }] });
  await context.routeWebSocket(/\/v1\/events/, (w) => { w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); }); w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1, z2] })); });
  let go = null; const hold = { wait: new Promise((r) => { go = r; }) };
  await context.route(/\/v1\/zones\/z[12]\/(queue|radio|play|transport)$/, async (r) => {
    // (answered here, so noted here: the fixture's own log never sees them)
    const q = r.request(); if (q.method() === 'GET') return r.fallback();
    const v = new URL(q.url()).pathname.slice(3);
    state.hits.push({ v, m: q.method(), q: '', body: q.postData(), at: Date.now() });
    if (switchZone && q.method() === 'POST' && v === '/zones/z1/queue') await hold.wait;
    if (failFrom && failFrom !== 'connect' && q.method() === 'POST' && v === '/zones/z1/queue') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'the speaker refused the song' }) }).catch(() => {});
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
  });
  const tag = `${width}${switchZone ? ', switched' : ''}`;
  if (failFrom === 'connect') return connectCase(page, state, context, width);
  if (failFrom) return failCase(page, state, context, width, failFrom);
  await fx.go(page, '/album/lib-7');
  await page.waitForSelector('#isongs [data-smore="0"]');
  await page.waitForFunction(() => /Kitchen/.test((document.querySelector('#zonename, #zonebtn') || {}).textContent || ''));
  await page.click('#isongs [data-smore="0"]', { force: true });
  await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
  const n = state.hits.length;
  const sent = () => state.hits.slice(n).filter((h) => h.m !== 'GET').map((h) => `${h.m} ${h.v}${/\/radio$/.test(h.v) ? ' ' + h.body : ''}`);
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Start radio' }).click();
  if (switchZone) {
    for (let t = 0; t < 60 && !sent().includes('POST /zones/z1/queue'); t++) await page.waitForTimeout(50);
    check(sent().includes('POST /zones/z1/queue'), `${tag}: the song is on its way to the Kitchen (${sent().join(', ')})`);
    // the speaker switched to the Living room meanwhile, in the bar's zone picker
    await page.click('#zonebtn');
    await page.click('.popover:not([hidden]) [data-zone="z2"]');
    await page.waitForFunction(() => /Living room/.test((document.querySelector('#zonebtn') || {}).textContent || ''));
    go();
  }
  for (let t = 0; t < 40 && !sent().some((s) => /\/radio /.test(s)); t++) await page.waitForTimeout(50);
  const want = `Radio from “${fx.track.title}”${switchZone ? ' on Kitchen' : ''}: similar music follows`;
  await page.getByText(want, { exact: true }).first().waitFor({ timeout: 3000 }).catch(() => {});
  const radio = sent().filter((s) => /\/radio /.test(s));
  check(sent()[0] === 'POST /zones/z1/queue', `${tag}: Start radio replaces the Kitchen's queue (${sent().join(', ')})`);
  check(radio.join(',') === 'PUT /zones/z1/radio {"on":true}', `${tag}: and turns the Kitchen's radio on${switchZone ? ', not the Living room\'s' : ''} (${radio.join(', ')})`);
  const toasts = await page.$$eval('.toast, #toasts *', (els) => els.map((e) => e.textContent.trim()).filter(Boolean));
  check(await page.getByText(want, { exact: true }).count() > 0, `${tag}: the toast says "${want}" (${[...new Set(toasts)].join(' | ')})`);
  await page.screenshot({ path: path.join(SHOTS, `after-item-radio-${width}${switchZone ? '-switched' : ''}.png`) });
  check(state.errors.length === 0, `${tag}: no page errors ${state.errors.join('; ')}`);
  await context.close();
}

// The play refused: Start radio from a Songs row (trackMenu) or an album page's song row (itemMenu)
async function failCase(page, state, context, width, from) {
  const tag = `${width}, ${from}, play refused`;
  if (from === 'songs') {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    await page.locator('#tracklist .track').first().hover();
    await page.click('#tracklist .track:first-child [data-act="more"]', { force: true });
  } else {
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#isongs [data-smore="0"]');
    await page.click('#isongs [data-smore="0"]', { force: true });
  }
  await page.waitForFunction(() => /Kitchen/.test((document.querySelector('#zonename, #zonebtn') || {}).textContent || ''));
  await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
  const n = state.hits.length;
  const sent = () => state.hits.slice(n).filter((h) => h.m !== 'GET').map((h) => `${h.m} ${h.v}`);
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Start radio' }).click();
  await page.getByText('the speaker refused the song').first().waitFor({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400); // (time for a radio PUT that should not come)
  const toasts = await page.$$eval('.toast, #toasts *', (els) => [...new Set(els.map((e) => e.textContent.trim()).filter(Boolean))]);
  check(sent()[0] === 'POST /zones/z1/queue', `${tag}: Start radio sends the song to the Kitchen (${sent().join(', ')})`);
  check(!sent().some((s) => /\/radio$/.test(s)), `${tag}: no radio goes on (${sent().join(', ')})`);
  check(!toasts.some((t) => /similar music follows/.test(t)), `${tag}: no "similar music follows" (${toasts.join(' | ')})`);
  check(toasts.some((t) => /the speaker refused the song/.test(t)), `${tag}: the error shows (${toasts.join(' | ')})`);
  await page.screenshot({ path: path.join(SHOTS, `after-item-radio-${width}-${from}-refused.png`) });
  check(state.errors.length === 0, `${tag}: no page errors ${state.errors.join('; ')}`);
  await context.close();
}

// An album page that plays on Spotify Connect: its song's ⋯ › Start radio
async function connectCase(page, state, context, width) {
  const tag = `${width}, page plays on Spotify Connect`;
  await fx.go(page, '/album/lib-7');
  await page.waitForSelector('#isongs [data-smore="0"]');
  await page.waitForFunction(() => /Kitchen/.test((document.querySelector('#zonename, #zonebtn') || {}).textContent || ''));
  await page.click('#isongs [data-smore="0"]', { force: true });
  await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
  const n = state.hits.length;
  const sent = () => state.hits.slice(n).filter((h) => h.m !== 'GET' || /spotify/.test(h.v)).map((h) => `${h.m} ${h.v}${/\/radio$/.test(h.v) ? ' ' + h.body : ''}`);
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Start radio' }).click();
  const want = `Radio from “${fx.track.title}”: similar music follows`;
  await page.getByText(want, { exact: true }).first().waitFor({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(300); // (time for a Spotify play that should not come)
  const toasts = await page.$$eval('.toast, #toasts *', (els) => [...new Set(els.map((e) => e.textContent.trim()).filter(Boolean))]);
  check(sent()[0] === 'POST /zones/z1/queue', `${tag}: Start radio puts the song in the Kitchen's queue (${sent().join(', ')})`);
  check(sent().filter((s) => /\/radio /.test(s)).join(',') === 'PUT /zones/z1/radio {"on":true}', `${tag}: and turns the Kitchen's radio on (${sent().join(', ')})`);
  check(!sent().some((s) => /spotify/.test(s)), `${tag}: nothing goes to Spotify (${sent().join(', ')})`);
  check(!toasts.some((t) => /Playing on Spotify/.test(t)) && toasts.includes(want), `${tag}: the toast says "${want}" only (${toasts.join(' | ')})`);
  await page.screenshot({ path: path.join(SHOTS, `after-item-radio-${width}-connect.png`) });
  // Play next and Add to queue there: the library's own file goes into the queue, nothing starts on Spotify
  for (const add of ['Play next', 'Add to queue']) {
    const m = state.hits.length; const since = () => state.hits.slice(m).filter((h) => h.m !== 'GET' || /spotify/.test(h.v)).map((h) => `${h.m} ${h.v}`);
    await page.click('#isongs [data-smore="0"]', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: add }).click();
    for (let i = 0; i < 100 && !since().length; i++) await page.waitForTimeout(50);
    check(since()[0] === 'POST /zones/z1/queue' && !since().some((s) => /spotify/.test(s)), `${tag}: ${add} puts the library's song in the Kitchen's queue, nothing starts on Spotify (${since().join(', ')})`);
  }
  // (a song only Spotify has can't go into a queue: it says so)
  for (const add of ['Play next', 'Add to queue']) {
    const m = state.hits.length; await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.click('#isongs [data-smore="1"]', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: add }).click();
    const told = await page.waitForFunction(() => /can’t join this queue|Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
    check(/can’t join this queue/.test(told) && !state.hits.slice(m).some((h) => /spotify/.test(h.v) || (h.m !== 'GET' && /\/queue$/.test(h.v))), `${tag}: ${add} of a song only Spotify has says it can't be queued and starts nothing (${told})`);
  }
  check(state.errors.length === 0, `${tag}: no page errors ${state.errors.join('; ')}`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try { for (const w of [1280, 1024, 768]) { await run(browser, w, false); await run(browser, w, true); await run(browser, w, false, 'songs'); await run(browser, w, false, 'album'); await run(browser, w, false, 'connect'); } } finally { await browser.close(); }
  console.log(`${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
