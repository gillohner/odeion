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
  // Mixed library + Spotify-only page (album ⋯ > Play next / Add to queue): adds library songs and says how many Spotify-only songs were left out
  for (const add of ['Play next', 'Add to queue']) {
    const m = state.hits.length; await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.click('#imore', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: add }).click();
    const told = await page.waitForFunction(() => /left out|can’t join this queue/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
    const sentMix = state.hits.slice(m).filter((h) => h.m !== 'GET' || /spotify/.test(h.v));
    const queued = sentMix.find((h) => h.m === 'POST' && h.v === '/zones/z1/queue');
    check(!!queued && JSON.parse(queued.body).track_ids.join(',') === '1' && !sentMix.some((h) => /spotify/.test(h.v)) && /1 song only on Spotify left out/.test(told), `${tag}: ${add} on mixed page queues library song and says 1 Spotify song left out (${told}; ${sentMix.map((h) => h.v).join(', ')})`);
  }
  check(state.errors.length === 0, `${tag}: no page errors ${state.errors.join('; ')}`);
  await context.close();
}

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
    '/item/artist/lib-77': { body: { kind: 'artist', id: 'lib-77', uri: null, target: {}, title: 'Sefa', artist: null, album: null, year: null, image: null, source: 'library', source_id: '11', plays_from: null, connect: [], reading: false, pending: false, songs: [], total_ms: 0, albums: [{ id: 'lib-11', title: 'Page-only mixed', year: 2020, image: null, page: '' }], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library' } },
    '/item/artist/lib-77/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
  };
  const { context, page, state } = await fx.create(browser, width, { fixtures: edgeFixtures, zone: 'z1' });
  await context.routeWebSocket(/\/v1\/events/, (w) => { w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); }); w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1, z2] })); });

  // 1. Baseline coverage: pressed song without an address (only song on page) -> refuses cleanly, sends nothing
  await fx.go(page, '/album/lib-8');
  await page.waitForSelector('#isongs [data-srow="0"]');
  let m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#isongs [data-splay="0"]', { force: true });
  const noPlay = await page.waitForFunction(() => /Nothing here plays/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
  check(/Nothing here plays/.test(noPlay) && !state.hits.slice(m).some((h) => h.m === 'POST'), `${tag}: unaddressed-only song says Nothing here plays and sends nothing (${noPlay})`);

  // 2. Pressed song without an address followed by a Spotify Connect track -> plays on Spotify Connect, never leaks spotify: URI to zone queue
  await fx.go(page, '/album/lib-9');
  await page.waitForSelector('#isongs [data-srow="0"]');
  m = state.hits.length;
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.click('#isongs [data-splay="0"]', { force: true });
  await page.waitForFunction(() => /Playing on Spotify/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
  const sent2 = state.hits.slice(m).filter((h) => h.m === 'POST');
  const spPlay2 = sent2.find((h) => h.v === '/sources/spotify/play');
  check(!!spPlay2 && JSON.parse(spPlay2.body).uris.join(',') === 'spotify:track:sp2' && !sent2.some((h) => /\/zones\//.test(h.v)), `${tag}: unaddressed row before Spotify song plays on Spotify Connect without leaking to zone queue (${sent2.map((h) => h.v).join(', ')})`);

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
  for (let i = 0; i < 100 && !state.hits.slice(m).some((h) => /discover\/play|spotify\/play/.test(h.v)); i++) await page.waitForTimeout(50);
  const sent7 = state.hits.slice(m).filter((h) => /discover\/play|spotify\/play/.test(h.v));
  check(sent7.length === 1 && /discover\/play/.test(sent7[0].v), `${tag}: row Play on a page-only song looks that song up (${sent7.map((h) => h.v).join(', ') || 'none'})`);

  check(state.errors.length === 0, `${tag}: no page errors ${state.errors.join('; ')}`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try { for (const w of [1280, 1024, 768]) { await run(browser, w, false); await run(browser, w, true); await run(browser, w, false, 'songs'); await run(browser, w, false, 'album'); await run(browser, w, false, 'connect'); await connectEdges(browser, w); } } finally { await browser.close(); }
  console.log(`${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
