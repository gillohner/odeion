// A collection's ⋯ Play next and Add to queue put the same songs in the queue as its Play:
//   1. the owner's: the synced songs and those On this node only (before: only the synced ones),
//      on a speaker (POST /zones/<id>/queue) and on This browser (its toast counts them);
//   2. a listener's: an album in it as that album's songs (before: "Nothing here plays…"), and what
//      the library hasn't said in the same toast as what was added;
//   3. an add leaves the speaker's Shuffle as it is while it is sent (it asks for no shuffle mode).
// At 1280, 768 and 360 (a phone's viewport).
// Real candidate assets, isolated responses: node tools/ui-collection-menu-queue.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-menu-queue-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const Z = (id, name) => ({ id, name, output: `upnp:${id}`, transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 40, muted: false }, now_playing: null });
const zones = [{ ...Z('kitchen', 'Kitchen'), shuffle: true }];
const outputs = zones.map((z) => ({ id: z.output, name: z.name, kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }));
// A song the node has but couldn't name: it stays in the collection on this node only
const tape = { id: 3, title: 'Untitled Tape', artists: [{ id: 33, name: 'Unknown' }], album: { id: 9, title: 'Tapes' }, duration_ms: 180000 };
const ownerCol = {
  ...fx.detail,
  summary: { ...fx.summary, items: 1 },
  playlist: { ...fx.summary, items: [{ uri: fx.SONG }] },
  tracks: [fx.track],
  entries: [{ kind: 'track', uri: fx.SONG }],
  local_tracks: [tape],
};
const ownerPf = { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] };
const RG = 'https://musicbrainz.org/release-group/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const listenerCol = {
  summary: { ...fx.summary, name: 'Listener Mix', items: 1 },
  playlist: { name: 'Listener Mix', items: [{ uri: RG, added_at: 1 }, { uri: fx.SONG2, added_at: 2 }], created_at: 1, updated_at: 2 },
  tracks: [null, null],
  entries: [{ index: 0, uri: RG, kind: 'album', album: { id: 7, title: 'Journey' }, added_at: 1 }, { index: 1, uri: fx.SONG2, kind: 'track', added_at: 2 }],
  local_tracks: [],
};
const albumTracks = [fx.track, fx.track2];

async function open(browser, width, role, zone) {
  const { page, context, state } = await fx.create(browser, width, {
    role, zone, mobile: width < 600, tracks: [fx.track, fx.track2, tape],
    fixtures: {
      '/zones': { body: zone ? zones : [] }, '/outputs': { body: zone ? outputs : [] },
      '/playlists': { body: [role === 'listener' ? listenerCol.summary : ownerCol.summary] },
      '/playlists/c1': { body: role === 'listener' ? listenerCol : ownerCol },
      '/playlists/c1/play-from': { body: ownerPf },
      '/library/tracks/2': { body: fx.track2 }, '/library/tracks/3': { body: tape },
      '/library/albums/7/tracks': { body: { tracks: albumTracks } },
    },
  });
  await context.routeWebSocket(/\/v1\/events/, (w) => {
    w.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: zone ? zones : [] }));
  });
  const queued = [];
  const gate = { hold: null };
  await context.route('**/v1/zones/*/queue', async (r) => {
    if (r.request().method() === 'POST') queued.push(JSON.parse(r.request().postData() || '{}'));
    if (gate.hold) await gate.hold.wait;
    return r.fulfill({ json: zones[0] });
  });
  await fx.go(page, '/playlist/c1');
  await page.locator('#plmore').waitFor();
  return { page, context, state, queued, gate };
}
const pick = async (page, label) => {
  await page.locator('#plmore').click();
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: label }).click();
};
const toastSays = (page, re, ms = 8000) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('#toast')?.textContent || ''), re.source, { timeout: ms }).then(() => true, () => false);
const waitQueued = async (queued, n, what) => {
  const t0 = Date.now();
  while (queued.length < n) { if (Date.now() - t0 > 10000) throw new Error(`no POST /zones/kitchen/queue for ${what} in 10000 ms`); await new Promise((r) => setTimeout(r, 50)); }
  return queued[n - 1];
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 360]) {
      // 1. The owner's collection on a speaker
      {
        const { page, context, state, queued, gate } = await open(browser, width, 'owner', 'kitchen');
        try {
          check(await page.locator('#pllocal').isVisible(), `${width}: owner collection shows a song On this node only`);
          const shuffleOn = () => page.locator('#shufflebtn').getAttribute('aria-pressed');
          check(await shuffleOn() === 'true', `${width}: Kitchen's Shuffle is on before the add`);
          gate.hold = fx.held();
          await pick(page, 'Add to queue');
          const end = await waitQueued(queued, 1, 'Add to queue');
          const during = await shuffleOn();
          gate.hold.go(); gate.hold = null;
          check(during === 'true', `${width}: Kitchen's Shuffle stays on while the add is sent (aria-pressed ${during})`);
          check(JSON.stringify(end.track_ids) === '[1,3]' && end.at === 'end' && !end.replace, `${width}: ⋯ Add to queue sends both songs to the end of Kitchen's queue (${JSON.stringify(end)})`);
          await pick(page, 'Play next');
          const next = await waitQueued(queued, 2, 'Play next');
          check(JSON.stringify(next.track_ids) === '[1,3]' && next.at === 'next', `${width}: ⋯ Play next sends both songs next (${JSON.stringify(next)})`);
          if (width === 1280) await page.screenshot({ path: path.join(SHOTS, `owner-zone-${width}.png`) });
          check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
        } catch (e) { check(false, `${width} owner on a speaker: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // 1b. The owner's collection on This browser
      {
        const { page, context, state } = await open(browser, width, 'owner', null);
        try {
          await pick(page, 'Add to queue');
          check(await toastSays(page, /2 songs added/), `${width}: on This browser ⋯ Add to queue adds both songs (toast: ${await page.locator('#toast').textContent().catch(() => '')})`);
          check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
        } catch (e) { check(false, `${width} owner on This browser: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // 2. A listener's collection of one album, on a speaker
      {
        const { page, context, state, queued } = await open(browser, width, 'listener', 'kitchen');
        try {
          await pick(page, 'Add to queue');
          const end = await waitQueued(queued, 1, 'listener Add to queue');
          check(JSON.stringify(end.track_ids) === '[1,2]' && end.at === 'end', `${width}: listener ⋯ Add to queue sends the album's songs (${JSON.stringify(end)})`);
          check(await toastSays(page, /2 songs added \(1 item not in this library left out\)/), `${width}: listener's toast says what was added and what was left out, once (${await page.locator('#toast').textContent().catch(() => '')})`);
          if (width === 1280) await page.screenshot({ path: path.join(SHOTS, `listener-zone-${width}.png`) });
          check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
        } catch (e) { check(false, `${width} listener on a speaker: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
