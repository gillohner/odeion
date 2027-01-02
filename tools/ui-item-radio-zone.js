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
  // Mixed library + Spotify-only page (album ⋯ > Play next / Add to queue): adds library songs and says how many Spotify-only songs were left out, in one toast only
  for (const add of ['Play next', 'Add to queue']) {
    const m = state.hits.length;
    await page.evaluate(() => {
      const t = document.querySelector('#toast'); t.textContent = '';
      window.__toasts1362 = [];
      if (!window.__toastObs1362) {
        window.__toastObs1362 = new MutationObserver(() => {
          const on = t.classList.contains('show');
          const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim();
          if (s && on && window.__toasts1362[window.__toasts1362.length - 1] !== s) window.__toasts1362.push(s);
        });
        window.__toastObs1362.observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      }
    });
    await page.click('#imore', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: add }).click();
    const told = await page.waitForFunction(() => /left out|can’t join this queue/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
    await page.waitForTimeout(150);
    const toastsList = await page.evaluate(() => window.__toasts1362);
    const sentMix = state.hits.slice(m).filter((h) => h.m !== 'GET' || /spotify/.test(h.v));
    const queued = sentMix.find((h) => h.m === 'POST' && h.v === '/zones/z1/queue');
    check(!!queued && JSON.parse(queued.body).track_ids.join(',') === '1' && !sentMix.some((h) => /spotify/.test(h.v)) && /1 song only on Spotify left out/.test(told) && toastsList.length === 1, `${tag}: ${add} on mixed page queues library song and emits one toast (${JSON.stringify(toastsList)}; ${sentMix.map((h) => h.v).join(', ')})`);
  }
  check(state.errors.length === 0, `${tag}: no page errors ${state.errors.join('; ')}`);
  await context.close();
}

// A menu's entry in the history is popped once its item is done: a page opened before that Back lands would be left again
const menuGone = (page) => page.waitForFunction(() => !(history.state && history.state.transient), null, { timeout: 5000 });
// Spotify Connect playSongs edge cases: pressed song without an address, and Shuffle over several artists
async function connectEdges(browser, width) {
  const tag = `${width}, Spotify Connect playSongs`;
  const multi = [
    ['Artist A', 'sp-a1'], ['Artist A', 'sp-a2'],
    ['Artist B', 'sp-b1'], ['Artist B', 'sp-b2'],
    ['Artist C', 'sp-c1'], ['Artist C', 'sp-c2'],
    ['Artist D', 'sp-d1'], ['Artist D', 'sp-d2'],
  ].map(([artist, id], i) => ({ ...song, no: i + 1, title: `Track ${i + 1}`, artist, track_id: null, id, page: null, uri: `spotify:track:${id}` }));
  const edgeFixtures = {
    ...connectFixtures,
    '/library/tracks/2': { body: fx.track2 },
    '/zones/z1/load': { body: z1 },
    '/item/album/lib-8': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-8', songs: [{ no: 1, title: 'No address', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'u-1', page: null, uri: null }] } },
    '/item/album/lib-8/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-9': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-9', songs: [{ no: 1, title: 'No address', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'u-1', page: null, uri: null }, { ...song, no: 2, title: 'Spotify 2', track_id: null, id: 'sp-2', page: null, uri: 'spotify:track:sp2' }] } },
    '/item/album/lib-9/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-10': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-10', songs: multi } },
    '/item/album/lib-10/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-11': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-11', songs: [{ no: 1, title: 'Page only', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'u-2', page: 'https://example.com/t1', uri: null }, { ...song, no: 2, title: 'Spotify 2', track_id: null, id: 'sp-2', page: null, uri: 'spotify:track:sp2' }] } },
    '/item/album/lib-11/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-12': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-12', songs: [{ ...song, no: 1, title: 'Library only', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }, { ...song, no: 2, title: 'Spotify 2', track_id: null, id: 'sp-2', page: null, uri: 'spotify:track:sp2' }] } },
    '/item/album/lib-12/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-13': { body: { ...albumPage, id: 'lib-13', songs: [{ no: 1, title: 'Page only', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'u-2', page: 'https://example.com/t1', uri: null }, { ...song, no: 2, title: 'Library 2', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }] } },
    '/item/album/lib-13/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-14': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-14', songs: [{ no: 1, title: 'No address', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'u-1', page: null, uri: null }, { ...song, no: 2, title: 'Library 2', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }, { ...song, no: 3, title: 'Spotify 3', track_id: null, id: 'sp-3', page: null, uri: 'spotify:track:sp3' }] } },
    '/item/album/lib-14/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/song/tidal-9': { body: { ...connectFixtures['/item/album/lib-7'].body, kind: 'song', id: 'tidal-9', title: 'Tidal Track', plays_from: { service: 'spotify', kind: 'track', id: 'track:sp1', label: 'Spotify · plays on a Connect device', mode: 'connect' }, songs: [{ no: 1, title: 'Tidal Track', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'tidal-9', page: 'https://tidal.com/track/9', uri: 'tidal:track:9' }] } },
    '/item/song/tidal-9/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/discover/play': { body: { plays_from: { service: 'spotify', kind: 'track', id: 'track:found9', label: 'Spotify', mode: 'connect' }, items: [], track_ids: [], spotify_uris: ['spotify:track:found9'], connect: [] } },
    '/item/album/lib-15': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-15', songs: [{ ...song, uri: 'spotify:track:sp1', versions: [{ source: 'library', format: 'FLAC', track_id: 1, best: true }, { source: 'library', format: 'MP3', track_id: 2, best: false }] }] } },
    '/item/album/lib-15/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-16': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-16', songs: [{ no: 1, title: 'Tidal Track', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'tidal-1', page: 'https://tidal.com/track/1', uri: 'tidal:track:1' }, { ...song, no: 2, title: 'Spotify 2', track_id: null, id: 'sp-2', page: null, uri: 'spotify:track:sp2' }] } },
    '/item/album/lib-16/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-17': { body: { ...albumPage, id: 'lib-17', plays_from: { service: 'tidal', label: 'TIDAL', mode: 'full' }, songs: [{ no: 1, title: 'YT Track', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'yt-1', page: null, uri: 'youtube:video:dQw4w9WgXcQ' }, { no: 2, title: 'Tidal 2', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'tidal-2', page: null, uri: 'tidal:track:2' }, { no: 3, title: 'Page only', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'u-2', page: 'https://example.com/t1', uri: null }] } },
    '/item/album/lib-17/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-18': { body: { ...albumPage, id: 'lib-18', songs: [{ ...song, no: 1, title: 'Library 1', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }, { ...song, no: 2, title: 'Gone 22', track_id: 22, id: 'lib-22', page: 'lib-22', uri: null }, { no: 3, title: 'Page only', artist: 'Sefa', duration_ms: 180000, track_id: null, id: 'u-2', page: 'https://example.com/t1', uri: null }] } },
    '/item/album/lib-18/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-19': { body: { ...connectFixtures['/item/album/lib-7'].body, id: 'lib-19', artist: { name: 'Sefa', id: 'lib-78' }, songs: [{ ...song, no: 1, title: 'Library only', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }, { ...song, no: 2, title: 'Spotify 2', track_id: null, id: 'sp-2', page: null, uri: 'spotify:track:sp2' }] } },
    '/item/album/lib-19/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/artist/lib-78': { body: { kind: 'artist', id: 'lib-78', uri: null, target: {}, title: 'Sefa', artist: null, album: null, year: null, image: null, source: 'library', source_id: '11', plays_from: { service: 'library', label: 'Your library' }, connect: [], reading: false, pending: false, songs: [{ ...song, no: 1, title: 'Library only', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }], total_ms: 240000, albums: [], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library' } },
    '/item/artist/lib-78/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-20': { body: { ...albumPage, id: 'lib-20', artist: { name: 'Sefa', id: 'lib-78' }, songs: [{ ...song, no: 1, title: 'Gone 22', track_id: 22, id: 'lib-22', page: 'lib-22', uri: null }, { ...song, no: 2, title: 'Gone 23', track_id: 23, id: 'lib-23', page: 'lib-23', uri: null }] } },
    '/item/album/lib-20/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-21': { body: { ...albumPage, id: 'lib-21', songs: [{ ...song, no: 1, title: 'Gone 22', track_id: 22, id: 'lib-22', page: 'lib-22', uri: null }, { ...song, no: 2, title: 'Library 2', track_id: 2, id: 'lib-2', page: 'lib-2', uri: null }, { ...song, no: 3, title: 'Gone 23', track_id: 23, id: 'lib-23', page: 'lib-23', uri: null }, { ...song, no: 4, title: 'Library 1', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }] } },
    '/item/album/lib-21/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/item/album/lib-22': { body: { ...albumPage, id: 'lib-22', songs: [{ ...song, no: 1, title: 'Library 1', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }, { ...song, no: 2, title: 'Not read 24', track_id: 24, id: 'lib-24', page: 'lib-24', uri: null }] } },
    '/item/album/lib-22/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
    '/library/tracks/24': { status: 500, body: { error: 'the library is busy' } },
    '/library/tracks/22': { status: 404, body: { error: 'no track 22' } },
    '/library/tracks/23': { status: 404, body: { error: 'no track 23' } },
    '/item/artist/lib-77': { body: { kind: 'artist', id: 'lib-77', uri: null, target: {}, title: 'Sefa', artist: null, album: null, year: null, image: null, source: 'library', source_id: '11', plays_from: null, connect: [], reading: false, pending: false, songs: [], total_ms: 0, albums: [{ id: 'lib-11', title: 'Page-only mixed', year: 2020, image: null, page: '' }], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library' } },
    '/item/artist/lib-77/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
  };
  const { context, page, state } = await fx.create(browser, width, { fixtures: edgeFixtures, zone: 'z1', tracks: [fx.track, fx.track2] });
  await context.routeWebSocket(/\/v1\/events/, (w) => { w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); }); w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1, z2] })); });

  // 1. Baseline coverage: pressed song without an address (only song on page) -> refuses cleanly, sends nothing
  await fx.go(page, '/album/lib-8');
  await page.waitForSelector('#isongs [data-srow="0"]');
  let m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#isongs [data-splay="0"]', { force: true });
  const noPlay = await page.waitForFunction(() => /Nothing here plays/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  check(/Nothing here plays/.test(noPlay) && !state.hits.slice(m).some((h) => h.m === 'POST'), `${tag}: unaddressed-only song says Nothing here plays and sends nothing (${noPlay})`);

  // 2. Album Play on unaddressed row followed by Spotify Connect track -> plays on Spotify Connect, never leaks spotify: URI to zone queue;
  // pressing Play on the unaddressed row itself says it doesn't play and starts nothing
  await fx.go(page, '/album/lib-9');
  await page.waitForSelector('#isongs [data-srow="0"]');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#iplay');
  await page.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
  const sent2 = state.hits.slice(m).filter((h) => h.m === 'POST');
  const spPlay2 = sent2.find((h) => h.v === '/sources/spotify/play');
  check(!!spPlay2 && JSON.parse(spPlay2.body).uris.join(',') === 'spotify:track:sp2' && !sent2.some((h) => /\/zones\//.test(h.v)), `${tag}: album Play with unaddressed row before Spotify song plays on Spotify Connect without leaking to zone queue (${sent2.map((h) => h.v).join(', ')})`);
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#isongs [data-splay="0"]', { force: true });
  const rowNoPlay = await page.waitForFunction(() => /doesn’t play on your services/.test(document.querySelector('#toast').textContent), null, { timeout: 3000 }).then(() => page.textContent('#toast'), () => '');
  check(/doesn’t play on your services/.test(rowNoPlay) && !state.hits.slice(m).some((h) => h.m === 'POST'), `${tag}: row Play on unaddressed row says it plays nowhere and starts no next song (${rowNoPlay})`);

  // 3. Baseline coverage: Shuffle over several artists -> sends all URIs to Spotify Connect with artists spread out
  await fx.go(page, '/album/lib-10');
  await page.waitForSelector('#ishuffle');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#ishuffle');
  await page.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
  const spShuf = state.hits.slice(m).find((h) => h.m === 'POST' && h.v === '/sources/spotify/play');
  const uris = spShuf ? JSON.parse(spShuf.body).uris : [];
  const artistOf = Object.fromEntries(multi.map((t) => [t.uri, t.artist]));
  const earlyRepeat = uris.slice(1, 7).some((u, i) => artistOf[u] === artistOf[uris[i]]);
  check(uris.length === multi.length && new Set(uris).size === multi.length && !earlyRepeat, `${tag}: Shuffle over several artists sends ${uris.length} distinct URIs spread across artists (earlyRepeat=${earlyRepeat})`);

  // 4. Baseline coverage: Album Play on mixed lib-7 (row 0 has track_id + uri, row 1 is Spotify-only) -> plays both URIs on Spotify Connect
  await fx.go(page, '/album/lib-7');
  await page.waitForSelector('#iplay');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#iplay');
  await page.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
  const sent3b = state.hits.slice(m).filter((h) => h.m === 'POST');
  const spPlay3b = sent3b.find((h) => h.v === '/sources/spotify/play');
  check(!!spPlay3b && JSON.parse(spPlay3b.body).uris.join(',') === 'spotify:track:sp1,spotify:track:sp2' && !sent3b.some((h) => /\/zones\//.test(h.v)), `${tag}: album Play on lib-7 plays all Spotify URIs on Spotify Connect (${sent3b.map((h) => h.v).join(', ')})`);

  // 5. Album Play, Shuffle, and artist album-tile Play with page-only first track before Spotify track -> plays on Spotify Connect, never leaks to zone queue
  for (const [label, path, sel] of [['album Play', '/album/lib-11', '#iplay'], ['album Shuffle', '/album/lib-11', '#ishuffle'], ['tile Play', '/artist/lib-77', '[data-tileplay="0"]']]) {
    await fx.go(page, path);
    await page.waitForSelector(sel);
    m = state.hits.length;
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.click(sel);
    await page.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
    const sent5a = state.hits.slice(m).filter((h) => h.m === 'POST');
    const spPlay5a = sent5a.find((h) => h.v === '/sources/spotify/play');
    check(!!spPlay5a && JSON.parse(spPlay5a.body).uris.join(',') === 'spotify:track:sp2' && !sent5a.some((h) => /\/zones\//.test(h.v)), `${tag}: ${label} with page-only first row plays on Spotify Connect without leaking to zone queue (${sent5a.map((h) => h.v).join(', ')})`);
  }

  // 6. Album Play, Shuffle, and row Play with library-only first track (uri: null) before Spotify track -> queues only library track 1 and notes 1 left out
  for (const [label, sel] of [['album Play', '#iplay'], ['album Shuffle', '#ishuffle'], ['row Play', '#isongs [data-splay="0"]']]) {
    await fx.go(page, '/album/lib-12');
    await page.waitForSelector('#isongs [data-srow="0"]');
    m = state.hits.length;
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.click(sel, sel.includes('data-splay') ? { force: true } : {});
    for (let i = 0; i < 60 && !state.hits.slice(m).some((h) => h.m === 'POST' && /^\/zones\/z1\/(queue|load)$/.test(h.v)); i++) await page.waitForTimeout(50);
    const told6 = await page.waitForFunction(() => /only on Spotify left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
    const sent5 = state.hits.slice(m).filter((h) => h.m === 'POST');
    const q5 = sent5.find((h) => /^\/zones\/z1\/(queue|load)$/.test(h.v));
    const b5 = q5 ? JSON.parse(q5.body) : {};
    const onlyTrack1 = q5 && q5.v.endsWith('/load') ? Array.isArray(b5.items) && b5.items.map((x) => x.uri).join(',') === 'track:1' : Array.isArray(b5.track_ids) && b5.track_ids.join(',') === '1' && !b5.items;
    check(onlyTrack1 && !sent5.some((h) => /spotify/.test(h.v)) && /1 song only on Spotify left out/.test(told6), `${tag}: ${label} with library-only first row queues only track 1 and notes left out (${told6}; ${q5 ? `${q5.v} ${q5.body}` : 'none'})`);
  }

  // 7. Row Play on a song only known by its page (lib-11, first row): that song is looked up, not the next one played
  await fx.go(page, '/album/lib-11');
  await page.waitForSelector('#isongs [data-srow="0"]');
  m = state.hits.length;
  await page.click('#isongs [data-splay="0"]', { force: true });
  for (let i = 0; i < 100 && !state.hits.slice(m).some((h) => h.v === '/sources/spotify/play'); i++) await page.waitForTimeout(50);
  const sent7 = state.hits.slice(m).filter((h) => /^\/(discover|sources\/spotify)\/play$/.test(h.v));
  check(sent7.map((h) => (h.m === 'GET' ? new URLSearchParams(h.q).get('uri') : JSON.parse(h.body).uris.join())).join(' | ') === 'https://example.com/t1 | spotify:track:found9', `${tag}: row Play on a page-only song looks that song up (${sent7.map((h) => `${h.v} ${h.q || h.body || ''}`).join(', ') || 'none'})`);

  // 8. Non-Connect page-only + library album (lib-13): Add to queue, Play next, and Select Play/Queue note the page-only song left out in a single toast
  await fx.go(page, '/album/lib-13');
  await page.waitForSelector('#isongs [data-srow="0"]');
  for (const add of ['Play next', 'Add to queue']) {
    m = state.hits.length;
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.click('#imore', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: add }).click();
    const told8 = await page.waitForFunction(() => /that can’t join this queue left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
    const q8 = state.hits.slice(m).find((h) => h.m === 'POST' && h.v === '/zones/z1/queue');
    check(!!q8 && JSON.parse(q8.body).track_ids.join(',') === '1' && told8.startsWith(add === 'Play next' ? 'Playing next' : 'Added to queue') && /1 song that can’t join this queue left out/.test(told8), `${tag}: non-Connect ${add} with page-only first row queues track 1 and notes left out (${told8})`);
  }
  for (const act of ['play', 'queue']) {
    await page.click('#isongs [data-selstart]');
    await page.click('.selbar [data-sel="all"]');
    m = state.hits.length;
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.click(`.selbar [data-sel="${act}"]`);
    const toldSel = await page.waitForFunction(() => /that can’t join this queue left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
    await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 }).catch(() => {});
    const sentSel = state.hits.slice(m).find((h) => h.m === 'POST' && /^\/zones\/z1\/(queue|load)$/.test(h.v));
    check(!!sentSel && /1 song that can’t join this queue left out/.test(toldSel) && (act === 'play' || /Added to queue/.test(toldSel)), `${tag}: non-Connect Select ${act} with page-only first row queues track 1 and notes left out (${toldSel})`);
  }

  // 9. Spotify Connect with unplayable first row before library row before Spotify row (lib-14): decides by library row, does not skip it for Spotify
  await fx.go(page, '/album/lib-14');
  await page.waitForSelector('#iplay');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#iplay');
  const told9 = await page.waitForFunction(() => /only on Spotify.*left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  const sent9 = state.hits.slice(m).filter((h) => h.m === 'POST' || /spotify/.test(h.v));
  const q9 = sent9.find((h) => h.m === 'POST' && /^\/zones\/z1\/(queue|load)$/.test(h.v));
  check(!!q9 && !sent9.some((h) => /spotify/.test(h.v)) && /1 song only on Spotify, 1 song that can’t join this queue left out/.test(told9), `${tag}: Connect Play with unplayable then library then Spotify queues library track instead of skipping to Spotify (${told9}; ${sent9.map((h) => h.v).join(', ')})`);

  // 10. TIDAL song page with TIDAL disconnected and Spotify Connect fallback (tidal-9): Play has the song looked up and plays what is found
  // on Spotify; the tidal: address is never sent there
  await fx.go(page, '/song/tidal-9');
  await page.waitForSelector('#iplay');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#iplay');
  await page.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
  const asked10 = state.hits.slice(m).filter((h) => h.v === '/discover/play').map((h) => new URLSearchParams(h.q).get('uri'));
  const sent10 = state.hits.slice(m).filter((h) => h.m === 'POST');
  check(asked10.join() === 'https://tidal.com/track/9' && sent10.length === 1 && sent10[0].v === '/sources/spotify/play' && JSON.parse(sent10[0].body).uris.join() === 'spotify:track:found9', `${tag}: TIDAL song with Spotify fallback is looked up and plays on Spotify (${asked10.join()}; ${sent10.map((h) => `${h.v} ${h.body || ''}`).join(', ')})`);

  // (into a queue it can't go, wherever it is found: refused at once, not looked up first)
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#imore', { force: true });
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
  const told10 = await page.waitForFunction(() => /can’t join this queue$/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  await menuGone(page);
  const sent10b = state.hits.slice(m).filter((h) => h.m === 'POST' || h.v === '/discover/play');
  check(!!told10 && !sent10b.length, `${tag}: Add to queue of that song says it can't be queued, nothing looked up (${told10 || 'nothing said'}; ${sent10b.map((h) => h.v).join(', ') || 'nothing asked'})`);

  // 11. Song row versions menu on Spotify Connect row (lib-15): picking a library version clears uri so it plays the library track in the zone
  await fx.go(page, '/album/lib-15');
  await page.waitForSelector('#isongs [data-sver="0"]');
  m = state.hits.length;
  await page.click('#isongs [data-sver="0"]');
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: /MP3/ }).click();
  for (let i = 0; i < 60 && !state.hits.slice(m).some((h) => h.m === 'POST' && /^\/zones\/z1\/(queue|load)$/.test(h.v)); i++) await page.waitForTimeout(50);
  await menuGone(page);
  const sent11 = state.hits.slice(m).filter((h) => h.m === 'POST' || /spotify/.test(h.v));
  const q11 = sent11.find((h) => h.m === 'POST' && /^\/zones\/z1\/(queue|load)$/.test(h.v));
  const b11 = q11 ? JSON.parse(q11.body) : {};
  const played2 = q11 && (q11.v.endsWith('/load') ? Array.isArray(b11.items) && b11.items[0]?.uri === 'track:2' : Array.isArray(b11.track_ids) && b11.track_ids[0] === 2);
  check(!!played2 && !sent11.some((h) => /spotify/.test(h.v)), `${tag}: picking library version on Connect row clears uri and plays track 2 in zone (${sent11.map((h) => `${h.v} ${h.body || ''}`).join(', ')})`);

  // 12. Connect album with non-Spotify URI before Spotify URI (lib-16): skips non-Spotify row and plays Spotify row on Spotify Connect
  await fx.go(page, '/album/lib-16');
  await page.waitForSelector('#iplay');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#iplay');
  await page.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
  const sent12 = state.hits.slice(m).filter((h) => h.m === 'POST');
  const sp12 = sent12.find((h) => h.v === '/sources/spotify/play');
  check(!!sp12 && JSON.parse(sp12.body).uris.join(',') === 'spotify:track:sp2', `${tag}: Connect Play with non-Spotify URI before Spotify URI plays Spotify URI (${sent12.map((h) => h.v).join(', ')})`);

  // 12b. The first row's own Play there (another service's address): that song is looked up, not the next one played
  m = state.hits.length;
  await page.click('#isongs [data-splay="0"]', { force: true });
  for (let i = 0; i < 100 && !state.hits.slice(m).some((h) => h.v === '/sources/spotify/play'); i++) await page.waitForTimeout(50);
  const row12 = state.hits.slice(m).filter((h) => /^\/(discover|sources\/spotify)\/play$/.test(h.v));
  check(row12.map((h) => (h.m === 'GET' ? new URLSearchParams(h.q).get('uri') : JSON.parse(h.body).uris.join())).join(' | ') === 'https://tidal.com/track/1 | spotify:track:found9', `${tag}: row Play on another service's song looks that song up (${row12.map((h) => `${h.v} ${h.q || h.body || ''}`).join(', ') || 'none'})`);

  // 13. Mixed YouTube + streaming + page-only album Add to queue on node zone (lib-17): strips YouTube item and emits one toast with both left-out counts
  await fx.go(page, '/album/lib-17');
  await page.waitForSelector('#imore');
  m = state.hits.length;
  await page.evaluate(() => {
    const t = document.querySelector('#toast'); t.textContent = '';
    window.__toasts17 = [];
    const obs = new MutationObserver(() => {
      const on = t.classList.contains('show');
      const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim();
      if (s && on && window.__toasts17[window.__toasts17.length - 1] !== s) window.__toasts17.push(s);
    });
    obs.observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await page.click('#imore', { force: true });
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
  const told13 = await page.waitForFunction(() => /YouTube.*left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  await page.waitForTimeout(150);
  const toasts13 = await page.evaluate(() => window.__toasts17);
  const q13 = state.hits.slice(m).find((h) => h.m === 'POST' && h.v === '/zones/z1/queue');
  const b13 = q13 ? JSON.parse(q13.body) : {};
  check(Array.isArray(b13.items) && b13.items.map((x) => x.uri).join(',') === 'tidal:track:2' && toasts13.length === 1 && /^Added to queue \(/.test(told13) && /1 song that can’t join this queue/.test(told13) && /1 YouTube item only/.test(told13), `${tag}: Add to queue on YouTube + stream + page-only album sends only stream and emits one toast (${JSON.stringify(toasts13)})`);

  await menuGone(page);

  // 14. The same on This browser (library songs only, and a mixed album, where YouTube plays too): one toast with the count, nothing sent to a zone
  for (const [id, want] of [['lib-13', 'Added to queue (1 song that can’t join this queue left out)'], ['lib-17', '2 songs added (1 song that can’t join this queue left out)']]) {
    await fx.go(page, `/album/${id}`);
    await page.waitForSelector('#imore');
    await page.click('#zonebtn');
    await page.click('.popover:not([hidden]) [data-zone="browser"]');
    await page.waitForFunction(() => /This browser/.test((document.querySelector('#zonebtn') || {}).textContent || ''));
    m = state.hits.length;
    await page.evaluate(() => {
      const t = document.querySelector('#toast'); t.textContent = '';
      window.__toasts14 = [];
      new MutationObserver(() => {
        const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim();
        if (s && t.classList.contains('show') && window.__toasts14[window.__toasts14.length - 1] !== s) window.__toasts14.push(s);
      }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    });
    await page.click('#imore', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
    await page.waitForFunction(() => /left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
    const toasts14 = await page.evaluate(() => window.__toasts14);
    const sent14 = state.hits.slice(m).filter((h) => h.m === 'POST' && /^\/zones\//.test(h.v));
    check(toasts14.join(' | ') === want && !sent14.length, `${tag}: Add to queue on This browser (${id}) says it once, with the song left out (${JSON.stringify(toasts14)}; ${sent14.map((h) => h.v).join(', ') || 'no zone asked'})`);
    await menuGone(page);
  }

  // 15. A song only Spotify has is refused at once: also while a Play still waits for the zone, which goes on
  await page.evaluate(() => localStorage.removeItem('pm.zonePicked')); // (case 14 picked This browser, which is remembered)
  await fx.go(page, '/album/lib-14');
  await page.waitForSelector('#isongs [data-smore="2"]');
  let letPlay; const playHeld = new Promise((r) => { letPlay = r; }); let playAsked = 0;
  const holdPlay = async (r) => { if (r.request().method() === 'GET') return r.fallback(); playAsked++; await playHeld; return r.fallback(); };
  await page.route(/\/v1\/zones\/z1\/(queue|load)$/, holdPlay);
  await page.click('#isongs [data-splay="1"]', { force: true });
  for (let i = 0; i < 100 && !playAsked; i++) await page.waitForTimeout(50);
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#isongs [data-smore="2"]', { force: true });
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
  const told15 = await page.waitForFunction(() => /can’t join this queue$/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  check(playAsked === 1 && !!told15, `${tag}: Add to queue of a Spotify song says it can't be queued while a Play is still on its way (${told15 || 'nothing said'}, ${playAsked} asked)`);
  letPlay(); await menuGone(page); await page.unroute(/\/v1\/zones\/z1\/(queue|load)$/, holdPlay);

  // (on This browser, while the Play's songs are still being read: it isn't called off)
  await fx.go(page, '/album/lib-14');
  await page.waitForSelector('#isongs [data-smore="2"]');
  await page.click('#zonebtn');
  await page.click('.popover:not([hidden]) [data-zone="browser"]');
  await page.waitForFunction(() => /This browser/.test((document.querySelector('#zonebtn') || {}).textContent || ''));
  let letRead; const readHeld = new Promise((r) => { letRead = r; }); let readAsked = 0;
  const holdRead = async (r) => { readAsked++; await readHeld; return r.fallback(); };
  await page.route(/\/v1\/library\/tracks\/1(\?|$)/, holdRead);
  await page.click('#isongs [data-splay="1"]', { force: true });
  for (let i = 0; i < 100 && !readAsked; i++) await page.waitForTimeout(50);
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#isongs [data-smore="2"]', { force: true });
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
  const told15b = await page.waitForFunction(() => /can’t join this queue$/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  const playing = () => page.evaluate((t) => document.querySelector('.player').textContent.includes(t), fx.track.title); // (its own title, once the song is in; the row's before)
  const before15 = await playing();
  letRead(); await menuGone(page);
  let after15 = false; for (let i = 0; i < 100 && !(after15 = await playing()); i++) await page.waitForTimeout(50);
  check(readAsked > 0 && !!told15b && !before15 && after15, `${tag}: on This browser a refused add calls off no Play whose songs are still being read (${told15b || 'nothing said'}; ${readAsked} read, ${before15} → ${after15})`);
  await page.unroute(/\/v1\/library\/tracks\/1(\?|$)/, holdRead);

  // 16. A collection's links and posts are no songs: its menu's Add to queue counts them not as left out
  await fx.go(page, '/playlist/c1');
  await page.waitForSelector('#plmore');
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#plmore');
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
  const told16 = await page.waitForFunction(() => /queue|added/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  check(told16 === 'Added to queue', `${tag}: a collection's link isn't counted as a song left out (${told16})`);
  await menuGone(page);

  await page.evaluate(() => localStorage.removeItem('pm.zonePicked')); // (15 ended on This browser, which is remembered)
  // (every toast from now on, in window.__told)
  const watchToasts = () => page.evaluate(() => {
    const t = document.querySelector('#toast'); t.textContent = ''; window.__told = []; window.__toldObs?.disconnect();
    window.__toldObs = new MutationObserver(() => { const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim(); if (s && t.classList.contains('show') && window.__told[window.__told.length - 1] !== s) window.__told.push(s); });
    window.__toldObs.observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  // 17. On a node zone, an older Play's "left out" toast does not appear after a newer Play already waits for that zone
  await fx.go(page, '/album/lib-19');
  await page.waitForSelector('#iplay');
  let letFirstQueue; const firstQueueHeld = new Promise((r) => { letFirstQueue = r; });
  let queueCalls = 0;
  const holdFirstQueue = async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    queueCalls++;
    if (queueCalls === 1) await firstQueueHeld;
    return r.fallback();
  };
  await page.route(/\/v1\/zones\/z1\/(queue|load)$/, holdFirstQueue);
  await page.evaluate(() => {
    const t = document.querySelector('#toast'); t.textContent = '';
    window.__toasts17b = [];
    window.__obs17b = new MutationObserver(() => {
      const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim();
      if (s && t.classList.contains('show') && window.__toasts17b[window.__toasts17b.length - 1] !== s) window.__toasts17b.push(s);
    });
    window.__obs17b.observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await page.click('#iplay');
  for (let i = 0; i < 100 && queueCalls < 1; i++) await page.waitForTimeout(50);
  await page.click('#iartist');
  await page.waitForFunction(() => location.pathname === '/artist/lib-78' && !!document.querySelector('#iplay'));
  await page.click('#iplay');
  letFirstQueue();
  for (let i = 0; i < 100 && queueCalls < 2; i++) await page.waitForTimeout(50);
  await page.waitForTimeout(150);
  const toasts17b = await page.evaluate(() => { window.__obs17b?.disconnect(); return window.__toasts17b || []; });
  check(queueCalls === 2 && !toasts17b.some((s) => /only on Spotify left out/.test(s)), `${tag}: overtaken node-zone Play does not flash stale left-out toast (${JSON.stringify(toasts17b)}, calls=${queueCalls})`);
  await page.unroute(/\/v1\/zones\/z1\/(queue|load)$/, holdFirstQueue);

  // 18. Add to queue counts only valid tracks still in the library when reporting "N songs added (... left out)"
  await fx.go(page, '/album/lib-18');
  await page.waitForSelector('#imore');
  m = state.hits.length;
  await watchToasts();
  await page.click('#imore', { force: true });
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
  const told18 = await page.waitForFunction(() => /left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  const toasts18 = await page.evaluate(() => window.__told);
  const q18 = state.hits.slice(m).find((h) => h.m === 'POST' && h.v === '/zones/z1/queue');
  const ids18 = q18 ? JSON.parse(q18.body).track_ids : [];
  check(ids18.join(',') === '1' && told18 === 'Added to queue (1 song that can’t join this queue, 1 song no longer in the library left out)' && toasts18.length === 1, `${tag}: Add to queue counts only valid library tracks in toast, said once (${JSON.stringify(toasts18)}; ids=${ids18.join(',')})`);
  await menuGone(page);

  // (when none of the library tracks remain, show an error toast and queue nothing)
  await fx.go(page, '/album/lib-20');
  await page.waitForSelector('#iplay');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#iplay');
  const told20 = await page.waitForFunction(() => /None of these songs/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  const sent20 = state.hits.slice(m).filter((h) => h.m === 'POST' && /^\/zones\//.test(h.v));
  const spin20 = await page.evaluate(() => document.querySelector('#iplay')?.classList.contains('starting'));
  check(told20 === 'None of these songs is in the library any more' && !sent20.length && !spin20, `${tag}: Play when no library tracks remain says so and clears spinner (${told20}; sent=${sent20.length}, spin=${spin20})`);

  // 19. Songs removed from the library among others: Play loads the rest in the page's order and says how many are gone;
  // a removed song's own row starts nothing (not the next song); a song that can't be read (500) still stops the Play
  const toastGone = () => page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  const said = (re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector('#toast').textContent), re.source, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  const loads = () => state.hits.slice(m).filter((h) => h.m === 'POST' && /^\/zones\/z1\/(queue|load)$/.test(h.v)).map((h) => { const b = JSON.parse(h.body); return (b.track_ids || (b.items || b.tracks || []).map((x) => String(x.uri).replace('track:', ''))).join(','); });
  await fx.go(page, '/album/lib-21');
  await page.waitForSelector('#isongs [data-srow="3"]');
  m = state.hits.length; await toastGone();
  await page.click('#iplay');
  const told21 = await said(/left out/);
  check(told21 === '2 songs no longer in the library left out' && loads().join('|') === '2,1', `${tag}: Play passes over removed songs, keeps the order and says how many (${told21}; ${loads().join('|')})`);
  m = state.hits.length; await toastGone();
  await page.click('#isongs [data-splay="0"]', { force: true });
  const told21b = await said(/library any more/);
  check(told21b === 'This song isn’t in the library any more' && !loads().length, `${tag}: Play on a removed song's row says so and starts no other song (${told21b}; ${loads().join('|')})`);
  m = state.hits.length; await toastGone();
  await page.click('#isongs [data-splay="1"]', { force: true });
  const told21c = await said(/left out/);
  check(told21c === '1 song no longer in the library left out' && loads().join('|') === '2,1', `${tag}: Play on a row passes over a removed song after it (${told21c}; ${loads().join('|')})`);
  await fx.go(page, '/album/lib-22');
  await page.waitForSelector('#iplay');
  m = state.hits.length; await toastGone();
  await page.click('#iplay');
  const told22 = await said(/busy/);
  check(told22 === 'the library is busy' && !loads().length, `${tag}: a song the node could not read stops the Play and says why (${told22}; ${loads().join('|')})`);

  // 20. An add behind a Play doesn't call it off, so the Play's own words still come: what it left out, and that all its songs are gone
  const read1 = /\/v1\/library\/tracks\/(1|22)(\?|$)/;
  for (const [id, sel, re, want] of [['lib-19', '[data-smore="0"]', /only on Spotify left out/, '1 song only on Spotify left out'], ['lib-20', null, /None of these songs/, 'None of these songs is in the library any more']]) {
    await fx.go(page, `/album/${id}`);
    await page.waitForSelector('#iplay');
    let go20; const held20 = new Promise((r) => { go20 = r; }); let reads20 = 0;
    const hold20 = async (r) => { reads20++; await held20; return r.fallback(); };
    await page.route(read1, hold20);
    await watchToasts();
    await page.click('#iplay');
    for (let i = 0; i < 100 && !reads20; i++) await page.waitForTimeout(50);
    if (!sel) { await page.click('#iartist'); await page.waitForFunction(() => location.pathname === '/artist/lib-78' && !!document.querySelector('#imore')); } // (its own songs are all gone: add another page's)
    await page.click(sel ? `#isongs ${sel}` : '#imore', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
    await page.waitForTimeout(100);
    go20();
    const came = await page.waitForFunction((s) => window.__told.some((x) => new RegExp(s).test(x)), re.source, { timeout: 5000 }).then(() => true, () => false);
    const list20 = await page.evaluate(() => window.__told);
    check(reads20 > 0 && came && list20.includes(want), `${tag}: with a song added behind it, the Play of ${id} still says its own words (${JSON.stringify(list20)})`);
    await menuGone(page); await page.unroute(read1, hold20);
  }
  // (a newer Play does: the older one, whose songs turn out to be gone, says nothing over it)
  await fx.go(page, '/album/lib-20');
  await page.waitForSelector('#iplay');
  let go21; const held21 = new Promise((r) => { go21 = r; }); let reads21 = 0; const read22 = /\/v1\/library\/tracks\/22(\?|$)/;
  const hold21 = async (r) => { reads21++; await held21; return r.fallback(); };
  await page.route(read22, hold21);
  await page.click('#iplay');
  for (let i = 0; i < 100 && !reads21; i++) await page.waitForTimeout(50);
  await page.click('#iartist');
  await page.waitForFunction(() => location.pathname === '/artist/lib-78' && !!document.querySelector('#iplay'));
  m = state.hits.length; await watchToasts();
  await page.click('#iplay');
  await page.waitForTimeout(100); go21();
  for (let i = 0; i < 100 && !loads().length; i++) await page.waitForTimeout(50);
  await page.waitForTimeout(150);
  const list21 = await page.evaluate(() => window.__told);
  check(reads21 === 1 && loads().join('|') === '1' && !list21.some((s) => /library any more/.test(s)), `${tag}: a Play whose songs are all gone says nothing once a newer Play is asked (${JSON.stringify(list21)}; ${loads().join('|')})`);
  await page.unroute(read22, hold21);
  // (nor does the older one, whose read fails)
  await page.route('**/v1/item/album/lib-24', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...edgeFixtures['/item/album/lib-20'].body, id: 'lib-24', songs: [{ ...song, no: 1, title: 'Not read 24', track_id: 24, id: 'lib-24', page: 'lib-24', uri: null }] }) }));
  await page.route('**/v1/item/album/lib-24/extras', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ collections: [], related: [], concerts: [], similar: [] }) }));
  await fx.go(page, '/album/lib-24');
  await page.waitForSelector('#iplay');
  let go24; const held24 = new Promise((r) => { go24 = r; }); let reads24 = 0; const read24 = /\/v1\/library\/tracks\/24(\?|$)/;
  const hold24 = async (r) => { reads24++; await held24; return r.fallback(); };
  await page.route(read24, hold24);
  await page.click('#iplay');
  for (let i = 0; i < 100 && !reads24; i++) await page.waitForTimeout(50);
  await page.click('#iartist'); // (by a link of the page: a page load would end the older Play)
  await page.waitForFunction(() => location.pathname === '/artist/lib-78' && !!document.querySelector('#iplay'));
  m = state.hits.length; await watchToasts();
  await page.click('#iplay');
  await page.waitForTimeout(100);
  await fx.landed(page, read24, go24);
  for (let i = 0; i < 100 && !loads().length; i++) await page.waitForTimeout(50);
  const list24 = await page.evaluate(() => window.__told);
  check(reads24 === 1 && loads().join('|') === '1' && !list24.some((s) => /library is busy/.test(s)), `${tag}: a Play whose read fails says nothing once a newer Play is asked (reads24=${reads24}; ${JSON.stringify(list24)}; ${loads().join('|')})`);
  await page.unroute(read24, hold24);
  // (on This browser an add calls the Play off as well: its songs gone aren't said over the add)
  await fx.go(page, '/album/lib-20');
  await page.waitForSelector('#iplay');
  await page.click('#zonebtn');
  await page.click('.popover:not([hidden]) [data-zone="browser"]');
  await page.waitForFunction(() => /This browser/.test((document.querySelector('#zonebtn') || {}).textContent || ''));
  let go23; const held23 = new Promise((r) => { go23 = r; }); let reads23 = 0;
  const hold23 = async (r) => { reads23++; await held23; return r.fallback(); };
  await page.route(read22, hold23);
  await page.click('#iplay');
  for (let i = 0; i < 100 && !reads23; i++) await page.waitForTimeout(50);
  await page.click('#iartist');
  await page.waitForFunction(() => location.pathname === '/artist/lib-78' && !!document.querySelector('#imore'));
  await watchToasts();
  await page.click('#imore', { force: true });
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
  await page.waitForFunction(() => window.__told.includes('Added to queue'), null, { timeout: 5000 }).catch(() => {});
  await fx.landed(page, /\/library\/tracks\/22$/, go23);
  const list23 = await page.evaluate(() => window.__told);
  check(reads23 === 1 && list23.join('|') === 'Added to queue', `${tag}: on This browser a Play called off by an add says nothing more (${JSON.stringify(list23)})`);
  await menuGone(page); await page.unroute(read22, hold23);

  // 21. Gone library song beside Spotify-only song: page Play and Add to queue start nothing and say both reasons;
  // and needZone refusal does not cancel an in-flight Spotify Connect play
  await page.route('**/v1/item/album/lib-23', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...connectFixtures['/item/album/lib-7'].body, id: 'lib-23', artist: { name: 'Sefa', id: 'lib-78' }, songs: [{ ...song, no: 1, title: 'Gone 22', track_id: 22, id: 'lib-22', page: 'lib-22', uri: null }, { ...song, no: 2, title: 'Spotify 2', track_id: null, id: 'sp-2', page: null, uri: 'spotify:track:sp2' }] }) }));
  await page.route('**/v1/item/album/lib-23/extras', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ collections: [], related: [], concerts: [], similar: [] }) }));
  await fx.go(page, '/album/lib-23');
  await page.waitForSelector('#iplay');
  await watchToasts();
  await page.click('#iplay');
  const toldMixGone = await page.waitForFunction(() => /library/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  check(toldMixGone === 'Nothing to play: 1 song only on Spotify, 1 song no longer in the library', `${tag}: page Play with 1 gone library song beside Spotify-only song says both reasons (${toldMixGone})`);
  {
    m = state.hits.length;
    await watchToasts();
    await page.click('#imore', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
    await page.waitForFunction(() => window.__told.some((s) => /library/.test(s)), null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(150);
    const toldAddGone = await page.evaluate(() => window.__told);
    const sentAdd = state.hits.slice(m).filter((h) => h.m === 'POST' && (/^\/zones\//.test(h.v) || h.v === '/sources/spotify/play'));
    check(toldAddGone.join('|') === 'Nothing added: 1 song only on Spotify, 1 song no longer in the library' && !sentAdd.length, `${tag}: Add to queue with 1 gone library song beside Spotify-only song adds nothing and says both reasons, once (${JSON.stringify(toldAddGone)}; sent=${sentAdd.length})`);
    await page.screenshot({ path: path.join(SHOTS, `nothing-added-${width}.png`) });
    await menuGone(page);
  }

  {
    const lib7Artist = { ...edgeFixtures['/item/album/lib-7'].body, artist: { name: 'Sefa', id: 'lib-78' } };
    const mixed = edgeFixtures['/item/artist/lib-78'].body; // (one song of the library, one of TIDAL)
    const mixedArtist = { ...mixed, songs: [mixed.songs[0], { ...song, no: 2, title: 'Tidal 5', track_id: null, id: 'tidal-5', page: null, uri: 'tidal:track:5' }] };
    const { context: c2, page: p2, state: s2 } = await fx.create(browser, width, { fixtures: { ...edgeFixtures, '/item/album/lib-7': { body: lib7Artist }, '/item/artist/lib-78': { body: mixedArtist }, '/zones': { body: [] }, '/zones/z1': { status: 404, body: { error: 'gone' } } }, zone: 'z1', tracks: [fx.track, fx.track2] });
    await c2.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
    await c2.routeWebSocket(/\/v1\/events/, (w) => { w.onMessage((m0) => { let j; try { j = JSON.parse(m0); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); }); w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
    let relSp; const holdSp = new Promise((r) => { relSp = r; }); let spAsked = 0;
    await c2.route('**/v1/sources/spotify/devices', async (r) => { spAsked++; await holdSp; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'sp-phone', name: 'Phone', type: 'Smartphone', is_active: true }]) }); });
    await fx.go(p2, '/album/lib-7');
    await p2.waitForSelector('#iplay');
    await p2.click('#iplay');
    for (let i = 0; i < 100 && !spAsked; i++) await p2.waitForTimeout(40);
    await p2.click('#iartist');
    await p2.waitForFunction(() => location.pathname === '/artist/lib-78' && !!document.querySelector('#iplay'));
    await p2.click('#iplay');
    const popShown = await p2.waitForSelector('#zonepop:not([hidden])', { timeout: 3000 }).then(() => true, () => false);
    // Dismiss zone picker and trigger Home Shuffle my music too (also refused before askQueue)
    await p2.keyboard.press('Escape');
    await p2.click('[data-bnav="home"]');
    await p2.waitForSelector('#hshufmine');
    await p2.click('#hshufmine');
    const popHome = await p2.waitForSelector('#zonepop:not([hidden])', { timeout: 3000 }).then(() => true, () => false);
    // Get started's Shuffle my music while the speaker is gone also checks needZone before askQueue
    let ws2b = null;
    const { context: c2b, page: p2b, state: s2b } = await fx.create(browser, width, {
      fixtures: {
        ...edgeFixtures,
        '/me/first-steps': { body: { show: true, steps: [{ id: 'music', done: true }, { id: 'play', done: false, optional: false }] } },
        '/zones': { body: [z1] },
        '/zones/z1': { body: z1 },
      },
      zone: 'z1',
      tracks: [fx.track, fx.track2],
    });
    await c2b.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
    await c2b.routeWebSocket(/\/v1\/events/, (w) => { ws2b = (m) => w.send(JSON.stringify(m)); w.onMessage((m0) => { let j; try { j = JSON.parse(m0); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); }); w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1] })); });
    let relSp2; const holdSp2 = new Promise((r) => { relSp2 = r; }); let spAsked2 = 0;
    await c2b.route('**/v1/sources/spotify/devices', async (r) => { spAsked2++; await Promise.race([holdSp2, new Promise((res) => setTimeout(res, 10000))]); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'sp-phone', name: 'Phone', type: 'Smartphone', is_active: true }]) }); });
    await fx.go(p2b, '/album/lib-7');
    await p2b.waitForSelector('#iplay');
    await p2b.click('#iplay');
    for (let i = 0; i < 100 && !spAsked2; i++) await p2b.waitForTimeout(40);
    await p2b.click('[data-bnav="home"]');
    await p2b.waitForSelector('#setupplay');
    ws2b({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 0, zones: [] });
    await p2b.waitForFunction(() => /Pick a zone first|that zone|unavailable/i.test(document.querySelector('#h-setup')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
    await p2b.click('#setupplay');
    const popSetup = await p2b.waitForSelector('#zonepop:not([hidden])', { timeout: 3000 }).then(() => true, () => false);
    const m2b = s2b.hits.length;
    relSp2();
    await p2b.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const spSent2 = s2b.hits.slice(m2b).some((h) => h.m === 'POST' && h.v === '/sources/spotify/play');
    const dbg2 = popSetup && spSent2 ? '' : await p2b.evaluate(() => ({ zone: localStorage.getItem('pm.zone'), btn: document.querySelector('#zonebtn')?.textContent, toast: document.querySelector('#toast')?.textContent }));
    check(popSetup && spSent2, `${tag}: Get started Shuffle my music when no speaker is ready does not cancel an in-flight Spotify Connect play (popSetup=${popSetup}, spSent=${spSent2}${dbg2 ? ', dbg=' + JSON.stringify(dbg2) : ''})`);
    await c2b.close();
    // Songs' Play all (every song is on the page: playTracks at once) and songs of a service (playSourceItems)
    await p2.keyboard.press('Escape');
    await p2.waitForSelector('#zonepop[hidden]', { state: 'attached' });
    await p2.click('[data-bnav="library"]');
    await p2.click('[data-libnav="tracks"]');
    await p2.waitForFunction(() => location.pathname === '/tracks' && !!document.querySelector('#shuffle'));
    await p2.click('#shuffle');
    const popSongs = await p2.waitForSelector('#zonepop:not([hidden])', { timeout: 3000 }).then(() => true, () => false);
    await p2.keyboard.press('Escape');
    await p2.waitForSelector('#zonepop[hidden]', { state: 'attached' });
    const svcPlay = await p2.evaluate(() => window.pmPlayer.play([{ uri: 'tidal:track:9', title: 'Tidal 9' }]));
    const popSvc = await p2.waitForSelector('#zonepop:not([hidden])', { timeout: 3000 }).then(() => true, () => false);
    const m2 = s2.hits.length;
    relSp();
    await p2.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const spSent = s2.hits.slice(m2).some((h) => h.m === 'POST' && h.v === '/sources/spotify/play');
    check(popShown && popHome && popSongs && popSvc && svcPlay === false && spSent, `${tag}: refused Play, Shuffle my music, Songs' Play all and a service's songs when no speaker is ready do not cancel an in-flight Spotify Connect play (pop=${popShown}, popHome=${popHome}, popSongs=${popSongs}, popSvc=${popSvc}, spSent=${spSent})`);
    await c2.close();
  }

  // 22. rememberTracks: a track read started before library_changed and answered after it stays marked old
  {
    let wsSend = null;
    let relT1; const holdT1 = new Promise((r) => { relT1 = r; });
    let holdOld = true;
    let t1Calls = 0;
    let curTitle = 'Old Track Title';
    // (the page has the change once it asks for /info: it forgets what it kept right before)
    const changedNow = async (rev) => { const n = () => s3.hits.filter((h) => h.m === 'GET' && h.v === '/info').length; const was = n(); wsSend({ type: 'library_changed', library_rev: rev }); for (let i = 0; i < 250 && n() === was; i++) await p3.waitForTimeout(20); return n() > was; };
    const firstIn = (k, name) => p3.waitForFunction(([i, t]) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[i] || {}).title === t, [k, name], { timeout: 10000 }).then(() => true, () => false);
    const { context: c3, page: p3, state: s3 } = await fx.create(browser, width, {
      fixtures: {
        '/item/album/lib-7': { body: { ...edgeFixtures['/item/album/lib-7'].body, songs: [{ ...song, title: 'Row Title', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null }] } },
        '/item/album/lib-7/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
      },
      zone: 'browser',
    });
    await c3.routeWebSocket(/\/v1\/events/, (w) => {
      wsSend = (m) => w.send(JSON.stringify(m));
      w.onMessage((m0) => { let j; try { j = JSON.parse(m0); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); });
      w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
    });
    await c3.route('**/v1/library/tracks/1', async (r) => {
      t1Calls++;
      const titleSnap = curTitle;
      if (holdOld) await Promise.race([holdT1, new Promise((res) => setTimeout(res, 10000))]);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.track, id: 1, title: titleSnap }) });
    });
    await fx.go(p3, '/album/lib-7');
    await p3.waitForSelector('#iplay');
    await p3.click('#iplay');
    for (let i = 0; i < 60 && t1Calls < 1; i++) await p3.waitForTimeout(30);
    curTitle = 'Renamed Track Title';
    const told = await changedNow(2);
    const callsBeforeRel = t1Calls;
    holdOld = false;
    relT1();
    const first = await firstIn(0, 'Old Track Title');
    await p3.click('#iplay');
    await p3.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0] || {}).title === 'Renamed Track Title', null, { timeout: 5000 }).catch(() => {});
    const finalTitle = await p3.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0] || {}).title || '');
    check(told && first && t1Calls > callsBeforeRel && finalTitle === 'Renamed Track Title', `${tag}: track asked before library_changed and answered after is not treated as fresh (told=${told}, first=${first}, calls=${t1Calls}, beforeRel=${callsBeforeRel}, finalTitle="${finalTitle}")`);
    // Mixed cached (track 1 from /tracks list) + uncached (track 2) readTracks when library_changed fires while track 2 loads
    let t2Calls = 0; let relT2; const holdT2 = new Promise((r) => { relT2 = r; }); let hold2 = true;
    await c3.route('**/v1/library/tracks/2', async (r) => {
      t2Calls++;
      if (hold2) await Promise.race([holdT2, new Promise((res) => setTimeout(res, 10000))]);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.track2, id: 2, title: 'Track Two' }) });
    });
    await c3.route('**/v1/item/album/lib-77', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...edgeFixtures['/item/album/lib-7'].body,
        id: 'lib-77',
        songs: [
          { ...song, no: 1, title: 'Cached One', track_id: 1, id: 'lib-1', page: 'lib-1', uri: null },
          { ...song, no: 2, title: 'Uncached Two', track_id: 2, id: 'lib-2', page: 'lib-2', uri: null },
        ],
      }),
    }));
    await c3.route('**/v1/item/album/lib-77/extras', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ collections: [], related: [], concerts: [], similar: [] }) }));
    await fx.go(p3, '/tracks');
    await p3.waitForSelector('#tracklist .track');
    // (inside the app: a page load would forget the list's song)
    await p3.evaluate(() => { history.pushState(null, '', '/album/lib-77'); dispatchEvent(new PopStateEvent('popstate')); });
    await p3.waitForFunction(() => /Uncached Two/.test(document.querySelector('#main')?.textContent || ''), null, { timeout: 10000 });
    const kept1 = t1Calls;
    await p3.waitForSelector('#iplay');
    await p3.click('#iplay');
    for (let i = 0; i < 60 && t2Calls < 1; i++) await p3.waitForTimeout(30);
    curTitle = 'Renamed After Mixed';
    const cached = t1Calls === kept1; const told2 = await changedNow(3);
    const beforeMixRel = t1Calls;
    hold2 = false; relT2();
    const first2 = await firstIn(1, 'Track Two');
    await p3.click('#iplay');
    await p3.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0] || {}).title === 'Renamed After Mixed', null, { timeout: 5000 }).catch(() => {});
    const mixedTitle = await p3.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0] || {}).title || '');
    check(cached && told2 && first2 && t1Calls > beforeMixRel && mixedTitle === 'Renamed After Mixed', `${tag}: mixed cached+uncached readTracks stays old after library_changed (cached=${cached}, told=${told2}, first=${first2}, calls=${t1Calls}, before=${beforeMixRel}, title="${mixedTitle}")`);
    check(!s3.errors.length, `${tag}: no page errors in rememberTracks check`);
    await c3.close();
  }

  check(state.errors.length === 0, `${tag}: no page errors ${state.errors.join('; ')}`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try { for (const w of [1280, 1024, 768]) { await run(browser, w, false); await run(browser, w, true); await run(browser, w, false, 'songs'); await run(browser, w, false, 'album'); await run(browser, w, false, 'connect'); await connectEdges(browser, w); } } finally { await browser.close(); }
  console.log(`${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
