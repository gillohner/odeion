// Play with nothing to play. On "This browser": songs queued while nothing played (Add to queue,
// Play next) start at the first one when Play is pressed (before, the button turned to Pause and
// nothing played); with an empty queue Play, Previous and Next say "The queue is empty" and offer
// Shuffle my music when the library has songs (before, nothing happened at all), without a word
// of it when it has none, nor offline. A node zone with an empty queue (the bar and its card on
// Zones) says the same instead of sending Play, unless its queue as fetched has songs; Shuffle my
// music then plays on that zone (a card's, This browser's), whichever zone is in use when it starts.
// A paused zone still takes Play; another zone's fetched queue doesn't count for the one in use, and
// with none fetched for the zone in use yet, or an older answer landing late, Play goes to the node.
// The note names the zone whenever there is more than one place to play.
// After a reload, Play, Next and Previous in This browser pressed before the node's events are in
// (or with the node out of reach) go on from the saved song and place, not song 1. The note's Shuffle
// my music checks again when pressed, and a queue change of this app's on its way (an Add, a radio
// station starting) counts as songs; the node's "queue is empty" to a Play pressed meanwhile is
// not said over the station's own wait. Shuffle my music pressed again while one for the same zone
// (This browser or a node zone) still reads the library (from the note or Get started) does nothing more,
// unless another change was asked for that zone after it (a song's Play): then it goes in its turn.
// Pressed while This browser's songs are still on their way (that shuffle's, or a shared collection's
// while they are read) it says so (before, it said nothing), and the collection's songs then play;
// once a song's Play has overtaken that collection (or This browser's own shuffle still reading the
// library), the press goes in its turn and the shuffle plays; the bar says "Starting on…" from the
// press (before, nothing showed while it waited behind those songs' reads), also when an album's Play
// overtook the collection. A song's Play pressed in the same clock tick as that shuffle keeps its own
// "Starting on…" until the song plays (before, the overtaken shuffle ended it).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-empty-queue.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/empty-queue-shots');
fs.mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tracks = [1, 2, 3].map((id) => ({ ...fx.track, id, title: `Song ${id}`, mbid: null, canonical_uri: null }));
const fixtures = { '/library/tracks': { body: { tracks, next: null } } };
for (const t of tracks) fixtures[`/library/tracks/${t.id}`] = { body: t };

const bar = (page) => page.evaluate(() => ({ toggle: document.querySelector('#toggle').getAttribute('aria-label'), src: document.querySelector('audio')?.getAttribute('src') || '' }));
const toastNow = (page) => page.evaluate(() => { const t = document.querySelector('#toast'); return { text: t.textContent.trim(), shown: t.classList.contains('show'), act: t.querySelector('.toast-act')?.textContent.trim() || null }; });
// (the bar's "Starting on…" wait, and the song the player has)
const barWait = (page) => page.evaluate(() => ({ wait: /Starting on/.test(document.querySelector('.player')?.textContent || ''), src: document.querySelector('audio')?.getAttribute('src') || '' }));
const hideToast = (page) => page.evaluate(() => { const t = document.querySelector('#toast'); t.classList.remove('show'); t.textContent = ''; });

async function browserZone(browser, width) {
  const { page, state } = await fx.create(browser, width, { fixtures });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    // 1. Empty queue: Play, Next and Previous each say so, with the shuffle on offer; nothing starts
    for (const id of ['#toggle', '#next', '#prev']) {
      await hideToast(page);
      await page.click(id);
      const t = await toastNow(page);
      assert.ok(t.shown && t.text.startsWith('The queue is empty'), `${width}: ${id} on an empty queue says so (${JSON.stringify(t)})`);
      assert.equal(t.act, 'Shuffle my music', `${width}: ${id} offers Shuffle my music`);
      const b = await bar(page);
      assert.equal(b.toggle, 'Play', `${width}: ${id} leaves Play as it was`);
      assert.equal(b.src, '', `${width}: ${id} starts nothing`);
    }
    await page.screenshot({ path: path.join(shots, `empty-queue-${width}.png`) });
    // 2. Shuffle my music in the note plays the library, shuffled
    const asked = state.hits.length;
    await page.click('#toast .toast-act');
    await page.waitForFunction(() => document.querySelector('audio')?.getAttribute('src'));
    assert.ok(state.hits.slice(asked).some((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)), `${width}: Shuffle my music asks for the library's songs`);
    const after = await bar(page);
    assert.match(after.src, /\/v1\/library\/tracks\/[123]\//, `${width}: a library song is playing (${after.src})`);
    assert.equal(await page.evaluate(() => document.querySelector('#shufflebtn').getAttribute('aria-pressed')), 'true', `${width}: shuffle is on`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await page.context().close(); }
}

async function queuedThenPlay(browser, width) {
  const { page, state } = await fx.create(browser, width, { fixtures });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    // 3. Add to queue (and Play next) with nothing playing, then Play: the first queued song plays
    const row = (i) => page.locator('#tracklist .track').nth(i);
    await row(1).hover(); await row(1).locator('[data-act="add"]').click();
    await row(2).hover(); await row(2).locator('[data-act="next"]').click();
    await sleep(300);
    const before = await bar(page);
    assert.equal(before.src, '', `${width}: queueing alone starts nothing`);
    await hideToast(page);
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('audio')?.getAttribute('src'));
    const b = await bar(page);
    // (Play next put Song 3 first, then Song 2)
    assert.match(b.src, /\/v1\/library\/tracks\/3\//, `${width}: Play starts the queue at its first song (${b.src})`);
    const t = await toastNow(page);
    assert.ok(!/queue is empty/.test(t.text), `${width}: no empty-queue note while songs are queued`);
    await page.screenshot({ path: path.join(shots, `queued-then-play-${width}.png`) });
    // Next goes on to the other queued song
    await page.click('#next');
    await page.waitForFunction(() => /\/tracks\/2\//.test(document.querySelector('audio')?.getAttribute('src') || ''));
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await page.context().close(); }
}

async function noSongs(browser, width) {
  // 4. A library with no songs: the note says what to do, with no shuffle on offer
  const { page } = await fx.create(browser, width, { tracks: [], fixtures: { '/library/tracks': { body: { tracks: [], next: null } } } });
  try {
    await fx.go(page, '/queue');
    await page.waitForSelector('#toggle');
    await page.waitForFunction(() => /0 songs/.test(document.body.textContent));
    await page.click('#toggle');
    const t = await toastNow(page);
    assert.equal(t.text, 'The queue is empty: search for something to play', `${width}: no songs, no shuffle (${JSON.stringify(t)})`);
    assert.equal(t.act, null, `${width}: no button`);
  } finally { await page.context().close(); }
}

async function nodeZone(browser, width) {
  // 5. A node zone with an empty queue: the same note, no Play sent for the zone to refuse
  const Z = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
  const zf = { ...fixtures, '/zones': { body: [Z] }, '/zones/z1': { body: Z }, '/zones/z1/queue': { body: [] }, '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] } };
  const { page, context, state } = await fx.create(browser, width, { fixtures: zf, zone: 'z1' });
  try {
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] })); });
    await fx.go(page, '/queue');
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    for (const id of ['#toggle', '#next', '#prev']) {
      await hideToast(page);
      await page.click(id);
      const t = await toastNow(page);
      assert.equal(t.text.replace(t.act || '', '').trim(), 'The queue is empty on Kitchen', `${width}: ${id} on an empty node zone says so (${JSON.stringify(t)})`);
      assert.equal(t.act, 'Shuffle my music', `${width}: ${id} offers Shuffle my music`);
    }
    // The zone's card on Zones: the same
    await fx.go(page, '/zones');
    const card = page.locator('[data-zcard="z1"]');
    await card.waitFor();
    for (const zt of ['toggle', 'next', 'previous']) {
      await hideToast(page);
      await card.locator(`[data-zt="${zt}"]`).click();
      const t = await toastNow(page);
      assert.ok(t.shown && t.text.startsWith('The queue is empty'), `${width}: the Zones card's ${zt} says so (${JSON.stringify(t)})`);
    }
    await sleep(300);
    assert.equal(state.hits.filter((h) => h.m === 'POST' && /\/zones\/z1\/transport/.test(h.v)).length, 0, `${width}: no transport sent to the empty zone`);
  } finally { await context.close(); }
}

async function nodeZoneLateEvent(browser, width) {
  // 6. The zone's event still says empty, but its queue as fetched has a song (an Add whose event
  // is late): Play goes to the node
  const Z = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
  const zf = { ...fixtures, '/zones': { body: [Z] }, '/zones/z1': { body: Z }, '/zones/z1/queue': { body: [{ id: 1, uri: 'track:1', title: 'Song 1' }] }, '/zones/z1/transport': { body: Z }, '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] } };
  const { page, context, state } = await fx.create(browser, width, { fixtures: zf, zone: 'z1' });
  try {
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] })); });
    await fx.go(page, '/queue');
    await page.waitForFunction(() => /Song 1/.test(document.querySelector('main')?.textContent || ''));
    await hideToast(page);
    await page.click('#toggle');
    await sleep(500);
    const posts = state.hits.filter((h) => h.m === 'POST' && /\/zones\/z1\/transport/.test(h.v));
    assert.equal(posts.length, 1, `${width}: Play is sent (${posts.length})`);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note`);
  } finally { await context.close(); }
}

// Two node zones and This browser for 8-10: Kitchen, the zone in use, has a song queued (stopped);
// Study has nothing; Hall is paused with nothing in its queue and nothing playing
const zoneBase = { transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
const Z1 = { ...zoneBase, id: 'z1', name: 'Kitchen', output: 'upnp:k', queue: [{ id: 1, uri: 'track:1', title: 'Song 1' }], queue_index: 0 };
const Z2 = { ...zoneBase, id: 'z2', name: 'Study', output: 'upnp:s' };
const Z3 = { ...zoneBase, id: 'z3', name: 'Hall', output: 'upnp:h', transport: 'paused' };
const twoZones = async (browser, width, zones, extra = {}) => {
  const zf = { ...fixtures, '/zones': { body: zones }, '/outputs': { body: zones.map((z) => ({ id: z.output, name: z.name, kind: 'upnp', caps: { hw_volume: 'percent' } })) } };
  for (const z of zones) Object.assign(zf, { [`/zones/${z.id}`]: { body: z }, [`/zones/${z.id}/queue`]: { body: z.queue }, [`/zones/${z.id}/load`]: { body: { ...z, transport: 'playing' } }, [`/zones/${z.id}/transport`]: { body: z } });
  const run = await fx.create(browser, width, { fixtures: { ...zf, ...extra }, zone: 'z1' });
  await run.context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  return run;
};
const zonePosts = (state, zid, from = 0) => state.hits.slice(from).filter((h) => h.m === 'POST' && h.v.startsWith(`/zones/${zid}/`)).map((h) => h.v);

async function shuffleOnTheCardsZone(browser, width) {
  // 8. Zones, a card that is not the zone in use: its Play on an empty queue, then Shuffle my music,
  // plays on that card's zone; the zone in use keeps its queue. The same for This browser's card.
  const { page, context, state } = await twoZones(browser, width, [Z1, Z2]);
  try {
    await fx.go(page, '/zones');
    await page.locator('[data-zcard="z2"]').waitFor();
    await hideToast(page);
    await page.locator('[data-zcard="z2"] [data-zt="toggle"]').click();
    let t = await toastNow(page);
    assert.equal(t.act, 'Shuffle my music', `${width}: Study's Play on an empty queue offers Shuffle my music (${JSON.stringify(t)})`);
    await page.screenshot({ path: path.join(shots, `card-note-${width}.png`) });
    await page.click('#toast .toast-act');
    for (let i = 0; i < 40 && !zonePosts(state, 'z2').length; i++) await sleep(50);
    assert.deepEqual(zonePosts(state, 'z2'), ['/zones/z2/load'], `${width}: Shuffle my music loads Study`);
    assert.deepEqual(zonePosts(state, 'z1'), [], `${width}: Kitchen, the zone in use, is left as it was`);
    assert.ok(t.text.startsWith('The queue is empty on Study'), `${width}: the note names Study, not the zone in use (${JSON.stringify(t)})`);
    await page.screenshot({ path: path.join(shots, `card-shuffle-${width}.png`) });
    // This browser's card while Kitchen is in use: the shuffle plays here, in this browser
    const from = state.hits.length;
    await hideToast(page);
    await page.locator('[data-zcard="browser"] [data-zt="toggle"]').click();
    t = await toastNow(page);
    assert.equal(t.act, 'Shuffle my music', `${width}: This browser's Play on an empty queue offers Shuffle my music (${JSON.stringify(t)})`);
    assert.ok(t.text.startsWith('The queue is empty on This browser'), `${width}: the note names This browser (${JSON.stringify(t)})`);
    await page.click('#toast .toast-act');
    await page.waitForFunction(() => document.querySelector('audio')?.getAttribute('src'));
    await sleep(300);
    assert.deepEqual(zonePosts(state, 'z1', from), [], `${width}: This browser's shuffle leaves Kitchen as it was`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function shuffleKeepsItsZone(browser, width) {
  // 9. Shuffle my music for Study, and Kitchen chosen while the library's songs are still being
  // read: the songs go to Study, the zone it was offered for
  const { page, context, state } = await twoZones(browser, width, [Z1, Z2]);
  try {
    await fx.go(page, '/zones');
    await page.locator('[data-zcard="z2"] [data-zsel="z2"]').click();
    await page.waitForFunction(() => /Study/.test(document.querySelector('#zonebtn')?.textContent || ''));
    await sleep(300);
    await hideToast(page);
    await page.click('#toggle');
    assert.equal((await toastNow(page)).act, 'Shuffle my music', `${width}: Study's Play on the bar offers Shuffle my music`);
    state.delay = (v) => (v === '/library/tracks' ? 1500 : 0);
    await page.click('#toast .toast-act');
    await page.locator('[data-zcard="z1"] [data-zsel="z1"]').click();
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
    for (let i = 0; i < 100 && !zonePosts(state, 'z2').length; i++) await sleep(50);
    assert.deepEqual(zonePosts(state, 'z2'), ['/zones/z2/load'], `${width}: the songs go to Study`);
    assert.deepEqual(zonePosts(state, 'z1'), [], `${width}: Kitchen, chosen meanwhile, is left as it was`);
  } finally { await context.close(); }
}

async function pausedAndSwitched(browser, width) {
  // 10. A paused zone with nothing in its queue still takes Play/Pause (sent, no note); after a switch
  // to Study, Kitchen's fetched queue does not count for it: while Study's own is on its way Play goes
  // to the node (no note to tempt a shuffle); once it is in, empty, Play says so
  const late = { ...Z1, queue: [] }; // (Kitchen's event says empty; its fetched queue has Song 1)
  const { page, context, state } = await twoZones(browser, width, [late, Z2, Z3], { '/zones/z1/queue': { body: [{ id: 1, uri: 'track:1', title: 'Song 1' }] } });
  try {
    await fx.go(page, '/zones');
    await page.locator('[data-zcard="z3"]').waitFor();
    await hideToast(page);
    await page.locator('[data-zcard="z3"] [data-zt="toggle"]').click();
    for (let i = 0; i < 40 && !zonePosts(state, 'z3').length; i++) await sleep(50);
    assert.equal(zonePosts(state, 'z3').filter((v) => v === '/zones/z3/transport').length, 1, `${width}: the paused zone's Play is sent`);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note for a paused zone`);
    // (Kitchen's queue, Song 1, is fetched when the page opens: Kitchen is the zone in use)
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    state.delay = (v) => (v === '/zones/z2/queue' ? 1500 : 0);
    await fx.go(page, '/zones');
    await page.locator('[data-zcard="z2"] [data-zsel="z2"]').click();
    await page.waitForFunction(() => /Study/.test(document.querySelector('#zonebtn')?.textContent || ''));
    await hideToast(page);
    await page.click('#toggle');
    for (let i = 0; i < 40 && !zonePosts(state, 'z2').length; i++) await sleep(50);
    assert.deepEqual(zonePosts(state, 'z2'), ['/zones/z2/transport'], `${width}: Study's Play, its queue not yet in, is sent`);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note before Study's queue is in`);
    state.delay = 0;
    await sleep(1700);
    await hideToast(page);
    await page.click('#toggle');
    const t = await toastNow(page);
    assert.ok(t.text.startsWith('The queue is empty on Study'), `${width}: Study's Play says its queue is empty, Kitchen's songs aside (${JSON.stringify(t)})`);
    await sleep(300);
    assert.deepEqual(zonePosts(state, 'z2'), ['/zones/z2/transport'], `${width}: nothing more sent to Study`);
  } finally { await context.close(); }
}

async function lateQueueAnswer(browser, width) {
  // 11. Kitchen's queue answer held back and landing after a newer one: it is dropped. (a) Switched to
  // Study (stopped, its event late: empty; its fetched queue has a song): Play on Study is sent, no
  // note. (b) Back to Kitchen, whose newer fetch has a song: the held, older, empty answer landing
  // last doesn't make Play say "empty" and offer a shuffle that would replace Kitchen's song.
  const song = [{ id: 1, uri: 'track:1', title: 'Song 1' }];
  const k = { ...Z1, queue: [], queue_index: null }; // (both zones' events late: empty)
  const { page, context, state } = await twoZones(browser, width, [k, Z2], { '/zones/z2/queue': { body: song } });
  let held = 0, heldSent = 0;
  // (waits until the held answer has reached the page, so Play is pressed after it, not on a clock)
  const heldLanded = async (n) => { for (let i = 0; i < 200 && heldSent < n; i++) await sleep(50); assert.equal(heldSent, n, `${width}: the held answer was sent`); await sleep(300); };
  await page.route('**/v1/zones/z1/queue', async (r) => {
    // The first of Kitchen's fetches answers 2.5 s late with an old, empty queue; later ones at once
    if (held++ === 0) { await sleep(2500); await r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }).catch(() => {}); heldSent++; return; }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(song) });
  });
  try {
    await fx.go(page, '/zones');
    await page.locator('[data-zcard="z2"] [data-zsel="z2"]').click();
    await page.waitForFunction(() => /Study/.test(document.querySelector('#zonebtn')?.textContent || ''));
    await heldLanded(1);
    await hideToast(page);
    await page.click('#toggle');
    for (let i = 0; i < 40 && !zonePosts(state, 'z2').length; i++) await sleep(50);
    assert.deepEqual(zonePosts(state, 'z2'), ['/zones/z2/transport'], `${width}: Study's Play is sent, Kitchen's late answer aside`);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note on Study`);
    // (b) Reloaded on Kitchen (its fetch held), to Study and back: a newer fetch has the song
    held = 0;
    await fx.go(page, '/zones');
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
    await page.locator('[data-zcard="z2"] [data-zsel="z2"]').click();
    await page.waitForFunction(() => /Study/.test(document.querySelector('#zonebtn')?.textContent || ''));
    await page.locator('[data-zcard="z1"] [data-zsel="z1"]').click();
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
    assert.ok(held >= 2, `${width}: Kitchen's queue was asked for again while the first answer was held (${held})`);
    await heldLanded(2);
    await hideToast(page);
    await page.click('#toggle');
    for (let i = 0; i < 40 && !zonePosts(state, 'z1').length; i++) await sleep(50);
    assert.deepEqual(zonePosts(state, 'z1'), ['/zones/z1/transport'], `${width}: Kitchen's Play is sent, its older empty answer dropped`);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note on Kitchen`);
    await page.screenshot({ path: path.join(shots, `late-queue-answer-${width}.png`) });
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

// A 60 s mono WAV (16 kHz), served with ranges, so the saved place can be seeked to and played
const WAV = (() => { const rate = 16000, n = rate * 60, b = Buffer.alloc(44 + n * 2); b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; })();
const serveWav = (r) => {
  const m = /bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
  const a = m ? Number(m[1]) : 0, z = m && m[2] ? Math.min(Number(m[2]), WAV.length - 1) : WAV.length - 1;
  return r.fulfill({ status: m ? 206 : 200, contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes', 'content-length': String(z - a + 1), ...(m ? { 'content-range': `bytes ${a}-${z}/${WAV.length}` } : {}) }, body: WAV.subarray(a, z + 1) });
};

async function playAfterReload(browser, width, button) {
  // 12. A reload with a saved queue in This browser (Song 3 at 0:30) and Play (or Next) pressed
  // before the node's events connect: Play goes on with Song 3 from 0:30 and the saved place still
  // names it; Next goes to the song after it; Previous (past 0:03) starts it again from the top.
  // (Before, all three started Song 1 and the saver kept that.)
  const { page, context, state } = await fx.create(browser, width, { fixtures, realAudio: true });
  const saved = tracks.map((t) => ({ id: t.id, uri: `track:${t.id}`, track_id: t.id, title: t.title, artist: 'Sefa', album: 'Journey', duration_ms: 60000 }));
  await context.addInitScript(([q]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 2, pos: 30 })); }, [JSON.stringify(saved)]);
  if (button === '#next') await context.addInitScript(([q]) => { localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, pos: 30 })); }, [null]);
  // (the event connection opens and stays silent: no snapshot, so nothing is restored by it)
  await context.routeWebSocket(/\/v1\/events/, () => {});
  await page.route(/\/v1\/library\/tracks\/\d+\/file/, serveWav);
  try {
    await fx.go(page, '/queue');
    await page.waitForSelector('#toggle');
    await sleep(500);
    assert.equal(await page.evaluate(() => pmPlayer.now().index), -1, `${width}: nothing restored yet (the events are not in)`);
    await hideToast(page);
    await page.click(button);
    const want = button === '#next' ? 2 : 3;
    for (let i = 0; i < 100; i++) { const n = await page.evaluate(() => pmPlayer.now()); if (!n.paused && n.time > 0) break; await sleep(50); }
    const now = await page.evaluate(() => pmPlayer.now());
    assert.match(now.src, new RegExp(`/v1/library/tracks/${want}/file`), `${width}: ${button} plays Song ${want} (${now.src})`);
    assert.equal(now.paused, false, `${width}: ${button}: it plays`);
    if (button === '#toggle') assert.ok(now.time >= 29 && now.time < 40, `${width}: Play goes on from 0:30 (${now.time})`);
    if (button === '#prev') assert.ok(now.time < 10, `${width}: Previous starts Song 3 from the top (${now.time})`);
    await sleep(2500); // (the saver writes every 2 s)
    const at = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserAt') || 'null'));
    assert.equal(at && at.index, want - 1, `${width}: the saved place names Song ${want} (${JSON.stringify(at)})`);
    if (button === '#toggle') assert.ok(at.pos >= 30, `${width}: the saved position is 0:30 or later (${JSON.stringify(at)})`);
    if (button === '#toggle') assert.ok(!state.hits.some((h) => h.v === '/library/history'), `${width}: the saved song, counted when it first started, is not counted again`);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note`);
    if (button === '#toggle') await page.screenshot({ path: path.join(shots, `play-after-reload-${width}.png`) });
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function playAfterReloadNoNode(browser, width) {
  // 12b. The same with the node out of reach (the song's file can't be read): Play says the song
  // did not start, and the saved place still names Song 3 at 0:30 (not 0:00)
  const { page, context, state } = await fx.create(browser, width, { fixtures, realAudio: true });
  const saved = tracks.map((t) => ({ id: t.id, uri: `track:${t.id}`, track_id: t.id, title: t.title, artist: 'Sefa', album: 'Journey', duration_ms: 60000 }));
  await context.addInitScript(([q]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 2, pos: 30 })); }, [JSON.stringify(saved)]);
  await context.routeWebSocket(/\/v1\/events/, () => {});
  await page.route(/\/v1\/library\/tracks\/\d+\/file/, (r) => r.abort());
  try {
    await fx.go(page, '/queue');
    await page.waitForSelector('#toggle');
    await sleep(500);
    await hideToast(page);
    await page.click('#toggle');
    for (let i = 0; i < 60 && !/did not start|can.t play/.test((await toastNow(page)).text); i++) await sleep(50);
    assert.match((await toastNow(page)).text, /Song 3. did not start/, `${width}: Play says Song 3 did not start (${JSON.stringify(await toastNow(page))})`);
    await sleep(4500); // (two saver ticks and the one retry)
    const at = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserAt') || 'null'));
    assert.deepEqual(at, { index: 2, id: 3, pos: 30 }, `${width}: the saved place is kept, naming Song 3 (${JSON.stringify(at)})`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function shuffleRechecked(browser, width) {
  // 13. The empty-queue note stays a while: a song queued on the zone meanwhile (from another device)
  // is not replaced by the note's Shuffle my music, which says the queue has songs now instead
  const Z = { ...zoneBase, id: 'z1', name: 'Kitchen', output: 'upnp:k' };
  const song = { id: 1, uri: 'track:1', title: 'Song 1' };
  const zf = { ...fixtures, '/zones': { body: [Z] }, '/zones/z1': { body: Z }, '/zones/z1/queue': { body: [] }, '/zones/z1/load': { body: Z }, '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] } };
  const { page, context, state } = await fx.create(browser, width, { fixtures: zf, zone: 'z1' });
  let sock = null;
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] })); });
  try {
    await fx.go(page, '/queue');
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    await hideToast(page);
    await page.click('#toggle');
    assert.equal((await toastNow(page)).act, 'Shuffle my music', `${width}: the note offers Shuffle my music`);
    // (another device adds a song while the note is up)
    zf['/zones/z1/queue'].body = [song];
    sock.send(JSON.stringify({ type: 'zone', seq: 1, state: { ...Z, queue: [song], queue_index: 0, queue_version: 2 } }));
    await page.waitForFunction(() => /Song 1/.test(document.querySelector('main')?.textContent || ''));
    const asked = state.hits.length;
    await page.click('#toast .toast-act');
    await sleep(400);
    assert.ok(!state.hits.slice(asked).some((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)), `${width}: no shuffle asked for`);
    assert.deepEqual(zonePosts(state, 'z1', asked), [], `${width}: Kitchen's queue is not replaced`);
    assert.equal((await toastNow(page)).text, 'The queue has songs now on Kitchen: press Play', `${width}: says the queue has songs now`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function pendingAdd(browser, width) {
  // 14. A node zone with an empty queue and this app's Add to queue still on its way: Play is sent
  // to the node (no note offering a shuffle that would replace the song being added)
  const Z = { ...zoneBase, id: 'z2', name: 'Study', output: 'upnp:s' };
  const { page, context, state } = await twoZones(browser, width, [{ ...Z, id: 'z1', name: 'Kitchen', output: 'upnp:k' }], { '/zones/z1/queue': { body: [] } });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    const onWay = fx.held(); state.delay = (v, m) => (v === '/zones/z1/queue' && m === 'POST' ? onWay.wait : 0);
    const row = page.locator('#tracklist .track').nth(0);
    await row.hover(); await row.locator('[data-act="add"]').click();
    await sleep(200);
    await hideToast(page);
    await page.click('#toggle');
    await sleep(200);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note while the Add is on its way`);
    assert.equal(zonePosts(state, 'z1').filter((v) => v === '/zones/z1/transport').length, 1, `${width}: Play is sent (${JSON.stringify(zonePosts(state, 'z1'))})`);
    state.delay = 0; onWay.go();
    await sleep(400);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function radioOnItsWay(browser, width) {
  // 15. A node zone with an empty queue and a radio station starting on it (its request still on its
  // way): Play is sent to the node, with no note offering a shuffle that would replace the station
  const Z = { ...zoneBase, id: 'z1', name: 'Kitchen', output: 'upnp:k' };
  const station = { id: 'st1', name: 'Fixture FM', url: 'https://radio.example/stream', country: 'CH', tags: ['jazz'] };
  const { page, context, state } = await twoZones(browser, width, [Z], { '/radio/stations': { body: { stations: [station] } }, '/radio/play': { body: { ...Z, radio: true } } });
  try {
    await fx.go(page, '/radio');
    await page.locator('[data-st-play="st1"]').waitFor();
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    const onWay = fx.held(); state.delay = (v, m) => (v === '/radio/play' && m === 'POST' ? onWay.wait : 0);
    await page.click('[data-st-play="st1"]');
    await sleep(200);
    await hideToast(page);
    await page.click('#toggle');
    await sleep(200);
    assert.ok(!/queue is empty/.test((await toastNow(page)).text), `${width}: no empty-queue note while the station is on its way (${JSON.stringify(await toastNow(page))})`);
    assert.equal(zonePosts(state, 'z1').filter((v) => v === '/zones/z1/transport').length, 1, `${width}: Play is sent (${JSON.stringify(zonePosts(state, 'z1'))})`);
    state.delay = 0; onWay.go();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.trim() === 'Tuning to Fixture FM', null, { timeout: 10000 }).catch(() => {});
    assert.equal(state.hits.filter((h) => h.v === '/radio/play' && h.m === 'POST').length, 1, `${width}: the station is asked for once`);
    assert.equal((await toastNow(page)).text, 'Tuning to Fixture FM', `${width}: then says it is tuning`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function radioPlayRefused(browser, width) {
  // 15b. The same, with the node answering that Play "queue is empty" (the station isn't in yet):
  // the bar keeps saying the station is starting and no error is shown; then it tunes (before, the
  // answer ended the wait and said the queue was empty)
  const Z = { ...zoneBase, id: 'z1', name: 'Kitchen', output: 'upnp:k' };
  const station = { id: 'st1', name: 'Fixture FM', url: 'https://radio.example/stream', country: 'CH', tags: ['jazz'] };
  const { page, context, state } = await twoZones(browser, width, [Z], { '/radio/stations': { body: { stations: [station] } }, '/radio/play': { body: { ...Z, radio: true } }, '/zones/z1/transport': { status: 400, body: { error: 'queue is empty' } } });
  try {
    await fx.go(page, '/radio');
    await page.locator('[data-st-play="st1"]').waitFor();
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    const onWay = fx.held(); state.delay = (v, m) => (v === '/radio/play' && m === 'POST' ? onWay.wait : 0);
    await page.click('[data-st-play="st1"]');
    await sleep(200);
    await hideToast(page);
    await page.click('#toggle');
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/transport'); i++) await sleep(50);
    await sleep(300);
    assert.equal(zonePosts(state, 'z1').filter((v) => v === '/zones/z1/transport').length, 1, `${width}: Play is sent (${JSON.stringify(zonePosts(state, 'z1'))})`);
    const t = await toastNow(page);
    assert.ok(!(t.shown && /queue is empty/i.test(t.text)), `${width}: no "queue is empty" error while the station is on its way (${JSON.stringify(t)})`);
    const wait = await page.evaluate(() => (document.querySelector('#np .np-wait') || {}).textContent || '');
    assert.match(wait, /Starting on/, `${width}: the bar still says the station is starting (${wait})`);
    await page.screenshot({ path: path.join(shots, `radio-play-refused-${width}.png`) });
    state.delay = 0; onWay.go();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.trim() === 'Tuning to Fixture FM', null, { timeout: 10000 }).catch(() => {});
    assert.equal((await toastNow(page)).text, 'Tuning to Fixture FM', `${width}: then says it is tuning`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function playErrorWhileBusy(browser, width) {
  // 15c. A paused zone with songs queued and this app's Add still on its way: an error the node gives
  // Play is still said (only an empty queue's Play waits on what is on its way)
  const item = { id: 1, uri: 'track:1', title: 'Song 1', artist: 'Sefa', album: 'Journey', duration_ms: 60000 };
  const Z = { ...zoneBase, id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'paused', now_playing: { item, position_ms: 1000, duration_ms: 60000 }, queue: [item], queue_index: 0 };
  const { page, context, state } = await twoZones(browser, width, [Z], { '/zones/z1/transport': { status: 503, body: { error: 'node busy' } } });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    const onWay = fx.held(); state.delay = (v, m) => (v === '/zones/z1/queue' && m === 'POST' ? onWay.wait : 0);
    const row = page.locator('#tracklist .track').nth(1);
    await row.hover(); await row.locator('[data-act="add"]').click();
    await sleep(200);
    await hideToast(page);
    await page.click('#toggle');
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/transport'); i++) await sleep(50);
    await sleep(300);
    const t = await toastNow(page);
    assert.ok(t.shown && /node busy/i.test(t.text), `${width}: the node's answer to Play is said (${JSON.stringify(t)})`);
    state.delay = 0; onWay.go();
    await sleep(400);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function setupShuffleTwice(browser, width) {
  // 16. The empty-queue note's Shuffle my music in This browser, then Get started's while the first
  // still reads the library: the library is read once, so the song that starts is not replaced by a
  // second shuffle. (The same button pressed twice was already dropped: a press in progress is busy.)
  const firstSteps = { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] };
  const { page, context, state } = await fx.create(browser, width, { fixtures: { ...fixtures, '/me/first-steps': { body: firstSteps } } });
  try {
    await fx.go(page, '/');
    await page.locator('#setupplay').waitFor();
    state.delay = (v, m) => (v === '/library/tracks' && m === 'GET' ? 1000 : 0);
    const asked = state.hits.length;
    await hideToast(page);
    await page.click('#toggle');
    assert.equal((await toastNow(page)).act, 'Shuffle my music', `${width}: the note offers Shuffle my music`);
    await page.click('#toast .toast-act');
    await sleep(150);
    await page.click('#setupplay');
    const said = await toastNow(page);
    assert.ok(said.shown && /^Songs are on their way( on This browser)?$/.test(said.text), `${width}: the second press says the songs are on their way (${JSON.stringify(said)})`);
    await page.waitForFunction(() => document.querySelector('audio')?.getAttribute('src'));
    await sleep(1500);
    const reads = state.hits.slice(asked).filter((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)).length;
    assert.equal(reads, 1, `${width}: the library is read once (${reads})`);
    assert.equal(state.hits.slice(asked).filter((h) => h.v === '/library/history').length, 1, `${width}: one song started`);
    assert.match((await bar(page)).src, /\/v1\/library\/tracks\/[123]\//, `${width}: a library song is playing`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function setupShuffleTwiceNode(browser, width) {
  // 17. The same on a node zone: the note's Shuffle my music, then Get started's while the first
  // still reads the library: the library is read once and the zone loaded once (before, the second
  // waited its turn and then replaced the songs the first had started)
  const firstSteps = { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] };
  const Z = { ...zoneBase, id: 'z1', name: 'Kitchen', output: 'upnp:k' };
  const { page, context, state } = await twoZones(browser, width, [Z], { '/me/first-steps': { body: firstSteps } });
  try {
    await fx.go(page, '/');
    await page.locator('#setupplay').waitFor();
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await sleep(200);
    state.delay = (v, m) => (v === '/library/tracks' && m === 'GET' ? 1000 : 0);
    const asked = state.hits.length;
    await hideToast(page);
    await page.click('#toggle');
    assert.equal((await toastNow(page)).act, 'Shuffle my music', `${width}: the note offers Shuffle my music`);
    await page.click('#toast .toast-act');
    await sleep(150);
    await page.click('#setupplay');
    const said = await toastNow(page);
    assert.ok(said.shown && said.text === 'Songs are on their way on Kitchen', `${width}: the second press says Kitchen's songs are on their way (${JSON.stringify(said)})`);
    for (let i = 0; i < 60 && !zonePosts(state, 'z1', asked).length; i++) await sleep(50);
    await sleep(1800);
    const reads = state.hits.slice(asked).filter((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)).length;
    assert.equal(reads, 1, `${width}: the library is read once (${reads})`);
    assert.deepEqual(zonePosts(state, 'z1', asked), ['/zones/z1/load'], `${width}: Kitchen is loaded once`);
    // Once that one is done, Get started shuffles again (a press of its own, not dropped)
    state.delay = 0;
    const later = state.hits.length;
    assert.equal(await page.locator('#setupplay').count(), 1, `${width}: Get started is still shown`);
    await page.click('#setupplay');
    for (let i = 0; i < 40 && !zonePosts(state, 'z1', later).length; i++) await sleep(50);
    assert.deepEqual(zonePosts(state, 'z1', later), ['/zones/z1/load'], `${width}: a later Shuffle my music still plays`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function shuffleAfterAnotherPlay(browser, width) {
  // 18. On a node zone, Get started's Shuffle my music, then a song's Play from Songs while the
  // shuffle is still on its way, then Get started's again: the last press is the last word, so the
  // zone ends on a new shuffle (before, it was dropped and the song's Play played last)
  const firstSteps = { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] };
  const Z = { ...zoneBase, id: 'z1', name: 'Kitchen', output: 'upnp:k' };
  const { page, context, state } = await twoZones(browser, width, [Z], { ...fixtures, '/me/first-steps': { body: firstSteps } });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
    for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/zones/z1/queue'); i++) await sleep(50);
    await page.click('.sidebar .nav-item[data-view="home"]');
    await page.locator('#setupplay').waitFor();
    await sleep(200);
    state.delay = (v, m) => (v === '/zones/z1/load' && m === 'POST' ? 6000 : 0);
    const asked = state.hits.length;
    await page.click('#setupplay');
    await sleep(150);
    await page.goBack();
    await page.waitForSelector('#tracklist .track');
    const row = page.locator('#tracklist .track').nth(1);
    await row.hover(); await row.locator('[data-act="play"]').click();
    await page.goForward();
    await page.locator('#setupplay').waitFor();
    assert.ok(zonePosts(state, 'z1', asked).length < 2, `${width}: the first shuffle is still on its way (${JSON.stringify(zonePosts(state, 'z1', asked))})`);
    await page.click('#setupplay');
    for (let i = 0; i < 240 && zonePosts(state, 'z1', asked).length < 3; i++) await sleep(50);
    await sleep(300);
    const reads = state.hits.slice(asked).filter((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)).length;
    assert.equal(reads, 2, `${width}: the library is read for each shuffle (${reads})`);
    assert.deepEqual(zonePosts(state, 'z1', asked), ['/zones/z1/load', '/zones/z1/queue', '/zones/z1/load'], `${width}: shuffle, the song's Play, then the new shuffle, in the order pressed`);
    await page.screenshot({ path: path.join(shots, `shuffle-after-play-${width}.png`) });
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function shuffleWhileSharedRead(browser, width) {
  // 19. On This browser, a shared collection's Play (its library songs not read yet are read first,
  // 6 s here), then Get started's Shuffle my music while they are read: the press says the songs are on
  // their way and reads no library (before, it did nothing and said nothing); the collection's songs
  // then play
  const KEY = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o'; const ID = '0035WKVKQDHSM';
  const uri = (t) => `https://example.com/song/${t.id}`;
  const firstSteps = { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] };
  const shared = { [`/shared/${KEY}/playlists/${ID}`]: { body: {
    summary: { id: ID, name: 'Night drives', items: tracks.length, link: 'https://example.com/night-drives', description: '' },
    entries: tracks.map((t) => ({ kind: 'track', uri: uri(t) })),
    play_from: { order: { order: ['library'], services: [] }, own_order: false, items: tracks.map((t, i) => ({ index: i, uri: uri(t), title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) },
  } } };
  const { page, context, state } = await fx.create(browser, width, { fixtures: { ...fixtures, ...shared, '/me/first-steps': { body: firstSteps } } });
  try {
    // (from the start: the rows' own reads of each song, for its artists, are slow too; one answered
    // before the Play would make its songs known, and the Play would start at once with nothing read)
    state.delay = (v, m) => (/^\/library\/tracks\/\d+$/.test(v) && m === 'GET' ? 6000 : 0);
    await fx.go(page, `/shared/${KEY}/${ID}`);
    await page.locator('#shplay').waitFor();
    const asked = state.hits.length;
    await page.click('#shplay');
    await page.click('.sidebar .nav-item[data-view="home"]');
    await page.locator('#setupplay').waitFor();
    await hideToast(page);
    // (the bar's wait: the collection's songs are still read)
    const waiting = await page.waitForFunction(() => /Starting on/.test(document.querySelector('.player')?.textContent || '') && !document.querySelector('audio')?.getAttribute('src'), null, { timeout: 2500 }).then(() => true, () => false);
    await page.click('#setupplay');
    const said = await toastNow(page);
    assert.ok(waiting, `${width}: Get started is pressed while the collection's songs are read (the bar says it is starting)`);
    await page.screenshot({ path: path.join(shots, `shared-read-shuffle-${width}.png`) });
    assert.ok(said.shown && /^Songs are on their way( on This browser)?$/.test(said.text), `${width}: Shuffle my music says the songs are on their way (${JSON.stringify(said)})`);
    await page.waitForFunction(() => document.querySelector('audio')?.getAttribute('src'), null, { timeout: 15000 });
    assert.equal(state.hits.slice(asked).filter((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)).length, 0, `${width}: no library shuffle is read`);
    assert.match((await bar(page)).src, /\/v1\/library\/tracks\/1\//, `${width}: the collection's first song plays`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function shuffleAfterSharedOvertaken(browser, width, by = 'song') {
  // 20. The same shared collection's Play on This browser, then a song's Play from Songs while its
  // songs are still read (that one starts at once), then Get started's Shuffle my music: the
  // collection will start nothing now, so the press is not dropped (before, it said the songs were on
  // their way and did nothing): it goes in its turn, reads the library and the shuffle plays. While
  // it waits behind the collection's reads the bar says "Starting on…" (before, nothing showed).
  // 22. The same with an album's Play (its page, from the song's album link) instead of the song's.
  const KEY = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o'; const ID = '0035WKVKQDHSM';
  const uri = (t) => `https://example.com/song/${t.id}`;
  const firstSteps = { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] };
  const shared = { [`/shared/${KEY}/playlists/${ID}`]: { body: {
    summary: { id: ID, name: 'Night drives', items: tracks.length, link: 'https://example.com/night-drives', description: '' },
    entries: tracks.map((t) => ({ kind: 'track', uri: uri(t) })),
    play_from: { order: { order: ['library'], services: [] }, own_order: false, items: tracks.map((t, i) => ({ index: i, uri: uri(t), title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) },
  } } };
  const { page, context, state } = await fx.create(browser, width, { fixtures: { ...fixtures, ...shared, '/me/first-steps': { body: firstSteps } } });
  try {
    state.tracks = tracks; // (the album's songs)
    state.delay = (v, m) => (/^\/library\/tracks\/\d+$/.test(v) && m === 'GET' ? 6000 : 0);
    await fx.go(page, `/shared/${KEY}/${ID}`);
    await page.locator('#shplay').waitFor();
    await page.click('#shplay');
    const pressed = Date.now();
    const waiting = await page.waitForFunction(() => /Starting on/.test(document.querySelector('.player')?.textContent || '') && !document.querySelector('audio')?.getAttribute('src'), null, { timeout: 2500 }).then(() => true, () => false);
    assert.ok(waiting, `${width}: the collection's songs are still read (the bar says it is starting)`);
    await page.click('.sidebar .nav-item[data-view="library"]');
    await page.click('#main .libnav [data-libnav="tracks"]');
    await page.waitForSelector('#tracklist .track');
    let playing;
    if (by === 'album') {
      // (the album's songs are known from the list: its Play starts at once, song 1)
      await page.locator('#tracklist .track a[href="/album/lib-7"]:visible').first().click();
      await page.locator('#iplay').waitFor();
      await page.click('#iplay'); playing = /\/v1\/library\/tracks\/1\//;
    } else {
      const row = page.locator('#tracklist .track').nth(1);
      await row.hover(); await row.locator('[data-act="play"]').click(); playing = /\/v1\/library\/tracks\/2\//;
    }
    await page.waitForFunction((re) => new RegExp(re).test(document.querySelector('audio')?.getAttribute('src') || ''), playing.source, { timeout: 2500 });
    // (that song plays: its own start is done)
    await page.evaluate(() => document.querySelector('audio').dispatchEvent(new Event('playing')));
    assert.ok(!(await barWait(page)).wait, `${width}: the ${by}'s Play has started (no wait on the bar)`);
    await page.click('.sidebar .nav-item[data-view="home"]');
    await page.locator('#setupplay').waitFor();
    await hideToast(page);
    const asked = state.hits.length;
    await page.click('#setupplay');
    // (the collection's songs, 6 s, still read at the press: else nothing would be on its way to drop it)
    assert.ok(Date.now() - pressed < 5000, `${width}: Get started is pressed while the collection's songs are read (${Date.now() - pressed} ms)`);
    const said = await toastNow(page);
    const w = await barWait(page);
    await page.screenshot({ path: path.join(shots, `shared-overtaken-${by}-press-${width}.png`) });
    assert.ok(!/on their way/.test(said.text), `${width}: the press is not dropped as songs on their way (${JSON.stringify(said)})`);
    // (it waits behind the collection's reads: the bar says so at once, the ${by} plays on meanwhile)
    assert.ok(w.wait && playing.test(w.src), `${width}: the bar says it is starting while the shuffle waits (${JSON.stringify(w)})`);
    // (the song playing meanwhile pausing or going on doesn't end it: the shuffle is still to come)
    await page.evaluate(() => { const a = document.querySelector('audio'); a.dispatchEvent(new Event('pause')); a.dispatchEvent(new Event('playing')); });
    assert.ok((await barWait(page)).wait, `${width}: the wait stays while the song plays on`);
    // (in its turn, after the collection's songs are read: up to 6 s)
    for (let i = 0; i < 200 && !state.hits.slice(asked).some((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)); i++) await sleep(50);
    assert.equal(state.hits.slice(asked).filter((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)).length, 1, `${width}: the library is read for the shuffle`);
    await page.waitForFunction(() => document.querySelector('#shufflebtn')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
    await sleep(500);
    assert.match((await bar(page)).src, /\/v1\/library\/tracks\/[123]\//, `${width}: a library song is playing`);
    assert.equal(await page.evaluate(() => document.querySelector('#shufflebtn').getAttribute('aria-pressed')), 'true', `${width}: the shuffle is the last word (the collection's late songs did not replace it)`);
    // (its song plays: the wait ends)
    await page.evaluate(() => document.querySelector('audio').dispatchEvent(new Event('playing')));
    assert.ok(!(await barWait(page)).wait, `${width}: the wait ends once the shuffle plays`);
    await page.screenshot({ path: path.join(shots, `shared-overtaken-${by}-shuffle-${width}.png`) });
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function shuffleAfterBrowserShuffleOvertaken(browser, width, fail = false) {
  // 21. On This browser, the note's Shuffle my music while the library is read (held), then a song's
  // Play from Songs (it starts at once), then Get started's Shuffle my music: the first shuffle will
  // start nothing now, so the second is not dropped (before, it said the songs were on their way and
  // did nothing): the library is read again and the new shuffle plays. While it waits behind the
  // first one's read the bar says "Starting on…" (before, nothing showed).
  // 23. The same, the new shuffle's read of the library failing: the wait ends and says why
  const firstSteps = { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] };
  const { page, context, state } = await fx.create(browser, width, { fixtures: { ...fixtures, '/me/first-steps': { body: firstSteps } } });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    const first = fx.held(); state.delay = (v, m) => (v === '/library/tracks' && m === 'GET' ? first.wait : 0);
    const asked = state.hits.length;
    await hideToast(page);
    await page.click('#toggle');
    assert.equal((await toastNow(page)).act, 'Shuffle my music', `${width}: the note offers Shuffle my music`);
    await page.click('#toast .toast-act');
    const row = page.locator('#tracklist .track').nth(1);
    await row.hover(); await row.locator('[data-act="play"]').click();
    await page.waitForFunction(() => /\/v1\/library\/tracks\/2\//.test(document.querySelector('audio')?.getAttribute('src') || ''), null, { timeout: 2000 });
    await page.evaluate(() => document.querySelector('audio').dispatchEvent(new Event('playing')));
    assert.ok(!(await barWait(page)).wait, `${width}: the song's Play has started (no wait on the bar)`);
    await page.click('.sidebar .nav-item[data-view="home"]');
    await page.locator('#setupplay').waitFor();
    await hideToast(page);
    // (the first shuffle's read is already on its way: only the new one's fails)
    if (fail) await page.route(/\/v1\/library\/tracks\?limit=200/, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The library could not be read' }) }));
    await page.click('#setupplay');
    const said = await toastNow(page);
    const w = await barWait(page);
    await page.screenshot({ path: path.join(shots, `shuffle-overtaken-press-${width}.png`) });
    assert.ok(!/on their way/.test(said.text), `${width}: the press is not dropped as songs on their way (${JSON.stringify(said)})`);
    assert.ok(w.wait && /\/v1\/library\/tracks\/2\//.test(w.src), `${width}: the bar says it is starting while the shuffle waits (${JSON.stringify(w)})`);
    // (the song playing meanwhile pausing or going on doesn't end it: the shuffle is still to come)
    await page.evaluate(() => { const a = document.querySelector('audio'); a.dispatchEvent(new Event('pause')); a.dispatchEvent(new Event('playing')); });
    assert.ok((await barWait(page)).wait, `${width}: the wait stays while the song plays on`);
    first.go();
    if (fail) {
      await page.waitForFunction(() => /Couldn.t start/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 6000 });
      const b = await barWait(page); const t = await toastNow(page);
      await page.screenshot({ path: path.join(shots, `shuffle-overtaken-failed-${width}.png`) });
      assert.ok(!b.wait && /\/v1\/library\/tracks\/2\//.test(b.src), `${width}: the wait ends, the song plays on (${JSON.stringify(b)})`);
      assert.ok(t.shown && /could not be read/.test(t.text), `${width}: the failure is said (${JSON.stringify(t)})`);
      assert.deepEqual(state.errors, [], `${width}: no page errors`);
      return;
    }
    const reads = () => state.hits.slice(asked).filter((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)).length;
    for (let i = 0; i < 200 && reads() < 2; i++) await sleep(50);
    assert.equal(reads(), 2, `${width}: the library is read for each shuffle`);
    await page.waitForFunction(() => document.querySelector('#shufflebtn')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
    await sleep(500);
    assert.match((await bar(page)).src, /\/v1\/library\/tracks\/[123]\//, `${width}: a library song is playing`);
    assert.equal(await page.evaluate(() => document.querySelector('#shufflebtn').getAttribute('aria-pressed')), 'true', `${width}: the new shuffle is the last word`);
    await page.evaluate(() => document.querySelector('audio').dispatchEvent(new Event('playing')));
    assert.ok(!(await barWait(page)).wait, `${width}: the wait ends once the shuffle plays`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function shuffleThenSongSameTick(browser, width) {
  // 24. As in 21, but a song's Play (Songs) follows Get started's Shuffle my music before the page's
  // clock moves on (a browser that rounds time to 100 ms or more gives two quick presses the same
  // time): the song's "Starting on…" is its own and stays until the song plays. The shuffle, now
  // overtaken, starts nothing when its read answers and leaves the song's wait alone (before, both
  // waits had the same mark, so that shuffle took the song's wait for its own and ended it while
  // the song had not started yet; now each wait's mark is one past the last one's)
  const firstSteps = { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] };
  const { page, context, state } = await fx.create(browser, width, { fixtures: { ...fixtures, '/me/first-steps': { body: firstSteps } } });
  // (window.__tick, when set: the time the page's clock says)
  await context.addInitScript(() => { const real = Date.now.bind(Date); Date.now = () => (window.__tick != null ? window.__tick : real()); });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    // (each shuffle's read is held until the press it must still be out for, whatever the machine's speed:
    // the first until Get started's Shuffle, the new one's until song 3's Play)
    let go1; let go2; const holds = [new Promise((r) => { go1 = r; }), new Promise((r) => { go2 = r; })]; let sent = 0;
    await page.route(/\/v1\/library\/tracks\?limit=200/, async (r) => { await holds[sent++]; await r.fallback(); });
    const asked = state.hits.length;
    const reads = () => state.hits.slice(asked).filter((h) => h.v === '/library/tracks' && /limit=200/.test(h.q)).length;
    let answered = 0; page.on('requestfinished', (q) => { if (/\/v1\/library\/tracks\?limit=200/.test(q.url())) answered++; });
    await hideToast(page);
    await page.click('#toggle');
    await page.click('#toast .toast-act');
    const row = (n) => page.locator('#tracklist .track').nth(n);
    await row(1).hover(); await row(1).locator('[data-act="play"]').click();
    await page.waitForFunction(() => /\/v1\/library\/tracks\/2\//.test(document.querySelector('audio')?.getAttribute('src') || ''), null, { timeout: 2000 });
    await page.evaluate(() => document.querySelector('audio').dispatchEvent(new Event('playing')));
    await page.click('.sidebar .nav-item[data-view="home"]');
    await page.locator('#setupplay').waitFor();
    await hideToast(page);
    assert.equal(sent, 1, `${width}: Get started is pressed while the first shuffle still reads the library`);
    // ---- Two presses in one tick: Get started's Shuffle my music, then song 3's Play ----
    await page.evaluate(() => { window.__tick = Date.now(); });
    await page.click('#setupplay');
    assert.ok((await barWait(page)).wait, `${width}: the shuffle's wait shows`);
    go1();
    await page.click('.sidebar .nav-item[data-view="library"]');
    await page.click('#main .libnav [data-libnav="tracks"]');
    await page.waitForSelector('#tracklist .track');
    assert.ok((await barWait(page)).wait, `${width}: the shuffle still waits as song 3 is pressed`);
    await row(2).hover(); await row(2).locator('[data-act="play"]').click();
    assert.ok(answered < 2, `${width}: song 3 is pressed while the new shuffle still reads the library (${answered} answered)`);
    await page.evaluate(() => { window.__tick = null; });
    await page.waitForFunction(() => /\/v1\/library\/tracks\/3\//.test(document.querySelector('audio')?.getAttribute('src') || ''), null, { timeout: 2000 });
    assert.ok((await barWait(page)).wait, `${width}: song 3's Play says it is starting`);
    go2();
    // (the first shuffle's read, then the new one's, answer: the new one starts nothing)
    for (let i = 0; i < 200 && (reads() < 2 || answered < 2); i++) await sleep(50);
    assert.equal(reads(), 2, `${width}: the library is read for each shuffle`);
    assert.equal(answered, 2, `${width}: both reads have answered`);
    // (the bar sampled for a while after the answer: the shuffle's end must not take the wait)
    let gone = null;
    for (let i = 0; i < 10 && !gone; i++) { await sleep(100); const b = await barWait(page); if (!b.wait) gone = b; }
    const w = gone || await barWait(page);
    await page.screenshot({ path: path.join(shots, `shuffle-same-tick-${width}.png`) });
    assert.ok(/\/v1\/library\/tracks\/3\//.test(w.src), `${width}: song 3 is the song in hand, the overtaken shuffle started nothing (${JSON.stringify(w)})`);
    assert.ok(w.wait, `${width}: after the shuffle's read answered, the bar still says song 3 is starting (${JSON.stringify(w)})`);
    await page.evaluate(() => document.querySelector('audio').dispatchEvent(new Event('playing')));
    assert.ok(!(await barWait(page)).wait, `${width}: the wait ends once song 3 plays`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

async function knownBrowserAdd(browser, width) {
  // 8. An add on This browser whose songs are all cached stays on This browser across the readTracks microtask when another zone is picked
  const { page, context, state } = await twoZones(browser, width, [Z1]);
  try {
    state.tracks = tracks;
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    await page.click('#zonebtn');
    await page.click('#zonepop [data-zone="browser"]');
    await page.waitForFunction(() => /This browser/.test(document.querySelector('#zonebtn')?.textContent || ''));
    await page.locator('#tracklist .track a[href="/album/lib-7"]:visible').first().click();
    await page.waitForSelector('#isongs [data-srow="0"] [data-smore]');
    await page.click('#isongs [data-srow="0"] [data-smore]');
    await page.waitForSelector('.menu:not([hidden]) .pop-item');
    await page.evaluate(() => {
      const add = [...document.querySelectorAll('.menu [data-mi]')].find((b) => /Add to queue/.test(b.textContent || ''));
      add.click();
      document.querySelector('#zonebtn').click();
      document.querySelector('#zonepop [data-zone="z1"]').click();
    });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length === 1 || false, null, { timeout: 3000 }).catch(() => {});
    await sleep(300);
    const zPosts = state.hits.filter((h) => h.m === 'POST' && /\/zones\/z1\/queue/.test(h.v));
    const bq = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((q) => q.title));
    assert.equal(zPosts.length, 0, `${width}: known browser add does not queue on switched zone z1 (${zPosts.length})`);
    assert.deepEqual(bq, ['Song 1'], `${width}: known browser add stays on This browser (${JSON.stringify(bq)})`);
  } finally { await context.close(); }
}

async function offline(browser, width) {
  // 7. Offline (the Android app with no node): no Shuffle my music, the downloads have no song list
  const { page } = await fx.create(browser, width, { offline: true, fixtures });
  try {
    await fx.go(page, '/queue');
    await page.waitForSelector('#toggle');
    await page.waitForFunction(() => document.querySelector('main')?.textContent.trim());
    await hideToast(page);
    await page.click('#toggle');
    const t = await toastNow(page);
    assert.equal(t.text, 'The queue is empty: play one of your downloads', `${width}: offline note (${JSON.stringify(t)})`);
    assert.equal(t.act, null, `${width}: offline, no button`);
  } finally { await page.context().close(); }
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  try {
    for (const width of (process.env.UI_WIDTHS ? process.env.UI_WIDTHS.split(',').map(Number) : [1280, 1024, 768])) {
      for (const [name, fn] of [['empty browser queue', browserZone], ['queued then Play', queuedThenPlay], ['no songs', noSongs], ['empty node zone', nodeZone], ['node zone, late event', nodeZoneLateEvent], ['shuffle on the card\'s zone', shuffleOnTheCardsZone], ['shuffle keeps its zone', shuffleKeepsItsZone], ['paused zone, switched zone', pausedAndSwitched], ['late queue answer', lateQueueAnswer], ['Play after a reload', (b, w) => playAfterReload(b, w, '#toggle')], ['Next after a reload', (b, w) => playAfterReload(b, w, '#next')], ['Previous after a reload', (b, w) => playAfterReload(b, w, '#prev')], ['Play after a reload, node out of reach', playAfterReloadNoNode], ['Shuffle checked again', shuffleRechecked], ['Add on its way', pendingAdd], ['Radio on its way', radioOnItsWay], ['Radio on its way, Play refused', radioPlayRefused], ['Play error while a change is on its way', playErrorWhileBusy], ['Shuffle from the note, then Get started', setupShuffleTwice], ['On a node zone, Shuffle from the note, then Get started', setupShuffleTwiceNode], ['On a node zone, Shuffle, a song\'s Play, Shuffle again', shuffleAfterAnotherPlay], ['Shuffle while a shared collection is read', shuffleWhileSharedRead], ['Shuffle after a song overtook a shared collection', shuffleAfterSharedOvertaken], ['Shuffle after an album overtook a shared collection', (b, w) => shuffleAfterSharedOvertaken(b, w, 'album')], ['Shuffle after a song overtook a shuffle', shuffleAfterBrowserShuffleOvertaken], ['Shuffle after a song overtook a shuffle, its read failing', (b, w) => shuffleAfterBrowserShuffleOvertaken(b, w, true)], ['Shuffle and a song\'s Play in one clock tick', shuffleThenSongSameTick], ['known add stays on This browser', knownBrowserAdd], ['offline', offline]]) {
        try { await fn(browser, width); console.log(`PASS ${width} ${name}`); } catch (e) { failed++; console.log(`FAIL ${width} ${name}: ${e.message}`); }
      }
    }
  } finally { await browser.close(); }
  if (failed) { console.log(`${failed} failed`); process.exit(1); }
  console.log('all passed');
})();
