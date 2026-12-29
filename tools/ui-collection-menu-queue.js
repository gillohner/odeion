// A collection's ⋯ Play next and Add to queue put the same songs in the queue as its Play:
//   1. the owner's: the synced songs and those On this node only (before: only the synced ones),
//      on a speaker (POST /zones/<id>/queue) and on This browser (its toast counts them);
//   2. a listener's: an album in it as that album's songs (before: "Nothing here plays…"), and what
//      the library hasn't said in the same toast as what was added;
//   3. an add leaves the speaker's Shuffle as it is while it is sent (it asks for no shuffle mode).
//   4. on desktop too (1280, 768), Play, row Play, row ⋯ Add to queue, and collection ⋯ Add to queue
//      wait for slow /play-from (>1.2 s) so streaming songs aren't left out as "only elsewhere",
//      keep playing on This browser after leaving (giving way to a newer press), release speaker
//      zoneOp immediately on navigation without caching a false error, and time out cleanly after 15 s if /play-from stalls;
//   5. an owner's collection with a library album shows it as a card and queues its library songs
//      on Play, Shuffle, ⋯ Add to queue, and Collections tile Play (matching POST /playlists/:id/play).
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

async function open(browser, width, role, zone, { col, pf, extra = {}, beforeGo = null } = {}) {
  const theCol = col || (role === 'listener' ? listenerCol : ownerCol);
  const { page, context, state } = await fx.create(browser, width, {
    role, zone, mobile: width < 600, tracks: [fx.track, fx.track2, tape],
    fixtures: {
      '/zones': { body: zone ? zones : [] }, '/outputs': { body: zone ? outputs : [] },
      '/playlists': { body: [theCol.summary] },
      '/playlists/c1': { body: theCol },
      '/playlists/c1/play-from': { body: pf || ownerPf },
      '/library/tracks/2': { body: fx.track2 }, '/library/tracks/3': { body: tape },
      '/library/albums/7/tracks': { body: { tracks: albumTracks } },
      ...extra,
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
  if (beforeGo) await beforeGo(page, context);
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
      // 3. Owner collection with a library album + a song: card row + Play / ⋯ Add to queue expand album tracks
      {
        const ownerAlbCol = {
          summary: { ...fx.summary, items: 2 },
          playlist: { ...fx.summary, items: [{ uri: RG, added_at: 1 }, { uri: fx.SONG2, added_at: 2 }] },
          tracks: [null, fx.track2],
          entries: [{ index: 0, uri: RG, kind: 'album', album: { id: 7, title: 'Journey', album_artist: 'Sefa' }, added_at: 1 }, { index: 1, uri: fx.SONG2, kind: 'track', added_at: 2 }],
          local_tracks: [],
        };
        const ownerAlbPf = {
          order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
          own_order: false,
          items: [
            { index: 0, uri: RG, plays_from: null, sources: [] },
            { index: 1, uri: fx.SONG2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', track_id: 2, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
          ],
        };
        // 3a. On This browser: Play, Shuffle, ⋯ Add to queue, and Collections tile Play expand album [1, 2] before song 2
        {
          const { page, context, state } = await open(browser, width, 'owner', null, { col: ownerAlbCol, pf: ownerAlbPf });
          try {
            const albCard = page.locator('#plsongs [data-albumcard="7"]');
            await albCard.waitFor({ timeout: 5000 });
            const albText = await albCard.innerText();
            const unavail = await page.locator('#plsongs .srcchip.none').count();
            check(unavail === 0 && /Journey/.test(albText) && /Album · Sefa/.test(albText) && !/Reading the page|Liner notes/.test(albText), `${width}: owner collection album entry renders its own album title and subtitle (${JSON.stringify(albText)})`);
            const sumAll = await page.locator('#plsongs [data-pfilter=""]').innerText();
            check(/2 items/.test(sumAll), `${width}: filter bar all-items chip counts album + song as 2 items (${sumAll})`);
            if (width < 600) {
              const box = await page.evaluate(() => {
                const card = document.querySelector('#plsongs [data-albumcard="7"]');
                const link = card.querySelector('a[data-calbum]');
                const more = card.querySelector('[data-cmore]');
                const grow = card.querySelector('.grow');
                const lr = link.getBoundingClientRect(); const mr = more.getBoundingClientRect(); const gr = grow.getBoundingClientRect();
                return { over: document.documentElement.scrollWidth > window.innerWidth, linkH: lr.height, below: lr.top >= gr.bottom - 1, noHit: lr.top >= mr.bottom - 1 || lr.right <= mr.left };
              });
              check(!box.over && box.linkH >= 44 && box.below && box.noHit, `${width}: phone album card wraps Open album cleanly (${JSON.stringify(box)})`);
              await page.screenshot({ path: path.join(SHOTS, `owner-album-phone-${width}.png`) });
            }
            // Row 1 (after album card 0) ⋯ Add to queue with resolved /play-from queues song 1, not card 0
            await page.locator('#plsongs [data-smore="1"]').click();
            await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
            const rowOneOk = await page.waitForFunction(() => {
              const q = window.pmPlayer ? window.pmPlayer.queue() : [];
              return q.length === 1 && q[0].uri === 'track:2';
            }, null, { timeout: 6000 }).then(() => true, () => false);
            check(rowOneOk, `${width}: row after album card ⋯ Add to queue queues that song, not the card`);
            await page.locator('#plplay').click();
            const qOk = await page.waitForFunction(() => {
              const q = window.pmPlayer ? window.pmPlayer.queue() : [];
              return q.length === 3 && q.map((x) => x.uri).join(',') === 'track:1,track:2,track:2';
            }, null, { timeout: 8000 }).then(() => true, () => false);
            check(qOk, `${width}: owner collection Play on This browser expands album tracks in order`);
            await page.locator('#plshuffle').click();
            const shOk = await page.waitForFunction(() => {
              const q = window.pmPlayer ? window.pmPlayer.queue() : [];
              return q.length === 3 && q.map((x) => x.uri).sort().join(',') === 'track:1,track:2,track:2';
            }, null, { timeout: 8000 }).then(() => true, () => false);
            check(shOk, `${width}: owner collection Shuffle on This browser expands album tracks`);
            await pick(page, 'Add to queue');
            check(await toastSays(page, /3 songs added/), `${width}: owner collection ⋯ Add to queue on This browser adds all 3 songs`);
            await fx.go(page, '/playlists');
            await page.locator('[data-plplay="c1"]').waitFor({ timeout: 5000 });
            await page.locator('[data-plplay="c1"]').click();
            const tileOk = await page.waitForFunction(() => {
              const q = window.pmPlayer ? window.pmPlayer.queue() : [];
              return q.length === 3 && q.map((x) => x.uri).join(',') === 'track:1,track:2,track:2';
            }, null, { timeout: 8000 }).then(() => true, () => false);
            check(tileOk, `${width}: owner collection Collections tile Play on This browser expands album tracks in order`);
            check(!state.errors.length, `${width}: owner album browser no page errors (${state.errors.join(' | ')})`);
          } catch (e) { check(false, `${width} owner album browser: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
        }
        // 3b. On a speaker: ⋯ Add to queue expands album tracks [1, 2, 2]
        {
          const { page, context, state, queued } = await open(browser, width, 'owner', 'kitchen', { col: ownerAlbCol, pf: ownerAlbPf });
          try {
            await pick(page, 'Add to queue');
            const end = await waitQueued(queued, 1, 'owner album Add to queue');
            check(JSON.stringify(end.track_ids) === '[1,2,2]' && end.at === 'end', `${width}: owner collection ⋯ Add to queue on speaker sends album songs + track (${JSON.stringify(end)})`);
            check(!state.errors.length, `${width}: owner album speaker no page errors (${state.errors.join(' | ')})`);
          } catch (e) { check(false, `${width} owner album speaker: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
        }
        // 3c. Leaving during a held album read on a speaker releases zoneOp at once
        {
          let relAlb; const heldAlb = new Promise((r) => { relAlb = r; });
          let albSeen; const seenAlb = new Promise((r) => { albSeen = r; });
          let albHeld = true;
          const { page, context, state, queued } = await open(browser, width, 'owner', 'kitchen', {
            col: ownerAlbCol, pf: ownerAlbPf,
            beforeGo: async (p) => {
              await p.route('**/v1/library/albums/7/tracks', async (r) => {
                if (albHeld) {
                  albHeld = false;
                  albSeen();
                  await Promise.race([heldAlb, new Promise((res) => setTimeout(res, 25000))]);
                }
                return r.fulfill({ json: { tracks: albumTracks } }).catch(() => {});
              });
            },
          });
          try {
            await page.locator('#plshuffle').click();
            await Promise.race([seenAlb, new Promise((_, rej) => setTimeout(() => rej(new Error('album read not sent')), 5000))]);
            if (width >= 600) {
              await page.click('.sidebar .nav-item[data-view="library"]');
              await page.locator('.libnav [data-libnav="tracks"]').waitFor({ timeout: 5000 });
              await page.locator('.libnav [data-libnav="tracks"]').click();
              await page.locator('[data-list="all"] [data-act="add"]').first().waitFor({ timeout: 5000 });
              await page.locator('[data-list="all"] [data-act="add"]').first().click();
            } else {
              await page.click('#bottomnav [data-bnav="library"]');
              await page.locator('.libnav [data-libnav="tracks"]').waitFor({ timeout: 5000 });
              await page.locator('.libnav [data-libnav="tracks"]').click();
              await page.locator('[data-list="all"] [data-act="more"]').first().waitFor({ timeout: 5000 });
              await page.locator('[data-list="all"] [data-act="more"]').first().click();
              await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
            }
            const immediate = await waitQueued(queued, 1, 'Kitchen after leaving held album read');
            check(JSON.stringify(immediate.track_ids) === '[1]' && immediate.at === 'end', `${width}: leaving speaker album read releases zoneOp at once (${JSON.stringify(immediate)})`);
            relAlb();
            await new Promise((r) => setTimeout(r, 80));
            const toastText = await page.locator('#toast').textContent().catch(() => '');
            check(!/60 seconds|None of its songs/i.test(toastText), `${width}: abandoned album read shows no stale error (${toastText})`);
            check(!state.errors.length, `${width}: leave album read no page errors (${state.errors.join(' | ')})`);
          } catch (e) { check(false, `${width} leave album read: ${e.message.split('\n')[0]}`); } finally { relAlb(); await context.close(); }
        }
        // 3d. Album read 503 fails loudly without creating a partial queue (mixed & album-only, including tile Play); 404 still says not in library
        {
          const { page, context, state } = await open(browser, width, 'owner', null, {
            col: ownerAlbCol, pf: ownerAlbPf,
            extra: { '/library/albums/7/tracks': { status: 503, body: { error: 'node answered 503' } } },
          });
          try {
            await page.locator('#plplay').click();
            const errShown = await toastSays(page, /isn’t answering|503|try again/i);
            const qLen = await page.evaluate(() => (window.pmPlayer ? window.pmPlayer.queue() : []).length);
            check(errShown && qLen === 0, `${width}: mixed album+song 503 fails loudly without partial queue (err=${errShown}, qLen=${qLen})`);
            await fx.go(page, '/playlists');
            await page.locator('[data-plplay="c1"]').waitFor({ timeout: 5000 });
            await page.locator('[data-plplay="c1"]').click();
            const tileErr = await toastSays(page, /isn’t answering|503|try again/i);
            const tileQLen = await page.evaluate(() => (window.pmPlayer ? window.pmPlayer.queue() : []).length);
            check(tileErr && tileQLen === 0, `${width}: Collections tile Play on 503 fails loudly without partial queue (err=${tileErr}, qLen=${tileQLen})`);
            check(!state.errors.length, `${width}: mixed album 503 no page errors (${state.errors.join(' | ')})`);
          } catch (e) { check(false, `${width} mixed album 503: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
        }
        {
          const onlyAlbCol = {
            summary: { ...fx.summary, items: 1 },
            playlist: { ...fx.summary, items: [{ uri: RG, added_at: 1 }] },
            tracks: [null],
            entries: [{ index: 0, uri: RG, kind: 'album', album: { id: 7, title: 'Journey', album_artist: 'Sefa' }, added_at: 1 }],
            local_tracks: [],
          };
          const onlyAlbPf = {
            order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
            own_order: false,
            items: [{ index: 0, uri: RG, plays_from: null, sources: [] }],
          };
          const { page, context, state } = await open(browser, width, 'owner', null, {
            col: onlyAlbCol, pf: onlyAlbPf,
            extra: { '/library/albums/7/tracks': { status: 503, body: { error: 'node answered 503' } } },
          });
          try {
            await page.locator('#plplay').click();
            const errShown = await toastSays(page, /isn’t answering|503|try again/i);
            const notFalseMissing = !(await page.locator('#toast').textContent().catch(() => '')).match(/None of its songs is in this library/);
            check(errShown && notFalseMissing, `${width}: album-only 503 reports error instead of "None of its songs is in this library"`);
            check(!state.errors.length, `${width}: album-only 503 no page errors (${state.errors.join(' | ')})`);
          } catch (e) { check(false, `${width} album-only 503: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
        }
      }
      // 4. Desktop slow /play-from (>1.2 s -> pfPending): Play, row Play, row ⋯ Add to queue, ⋯ Add to queue wait for /play-from; leaving stops cleanly; >15 s times out
      if (width >= 600) {
        const STREAM_URI = 'https://tidal.com/browse/track/99999';
        const streamCol = {
          summary: { ...fx.summary, items: 2 },
          playlist: { ...fx.summary, items: [{ uri: STREAM_URI, added_at: 1 }, { uri: fx.SONG2, added_at: 2 }] },
          tracks: [null, fx.track2],
          entries: [{ index: 0, uri: STREAM_URI, kind: 'track', added_at: 1 }, { index: 1, uri: fx.SONG2, kind: 'track', added_at: 2 }],
          local_tracks: [],
        };
        const streamPf = {
          order: { order: ['tidal', 'library'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }, { id: 'library', name: 'Your library', connected: true }] },
          own_order: false,
          items: [
            { index: 0, uri: STREAM_URI, title: 'Tidal Stream', artist: 'Artist', stream_uri: 'tidal:track:99999', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
            { index: 1, uri: fx.SONG2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', track_id: 2, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
          ],
        };
        for (const action of ['play', 'add', 'row', 'row-add', 'leave', 'leave-overtaken', 'leave-zone', 'timeout']) {
          let relPf; const heldPf = new Promise((r) => { relPf = r; });
          let pfGate = true;
          let failStalePf = false;
          const { page, context, state, queued } = await open(browser, width, 'owner', action === 'leave-zone' ? 'kitchen' : null, {
            col: streamCol, pf: streamPf,
            extra: { '/playlists/c1/play-from': { body: streamPf }, '/library/tracks/2': { body: fx.track2 } },
            beforeGo: async (p) => {
              if (action === 'timeout') await p.clock.install();
              await p.route('**/v1/playlists/c1/play-from', async (r) => {
                if (pfGate) {
                  pfGate = false;
                  await Promise.race([heldPf, new Promise((res) => setTimeout(res, 25000))]);
                  if (failStalePf) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'stale pf error' }) }).catch(() => {});
                }
                return r.fulfill({ json: streamPf }).catch(() => {});
              });
              await p.route('**/v1/sources/tidal/stream/*', (r) => r.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' }));
            },
          });
          try {
            if (action === 'timeout') {
              await page.clock.fastForward(1500);
              await page.waitForFunction(() => /Still finding where these songs play/.test(document.querySelector('#plsongs')?.textContent || ''), null, { timeout: 6000 });
              await page.click('#plplay');
              await page.clock.fastForward(16000);
              const settled = await page.waitForFunction(() => {
                const b = document.querySelector('#plplay');
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return b && !b.classList.contains('is-busy') && q.length === 1 && q[0].uri === 'track:2';
              }, null, { timeout: 6000 }).then(() => true, () => false);
              check(settled, `${width}: desktop pfPending stalled /play-from times out cleanly after 15 s (${settled})`);
              check(!state.errors.length, `${width} (${action}): no page errors (${state.errors.join(' | ')})`);
              continue;
            }
            await page.waitForFunction(() => /Still finding where these songs play/.test(document.querySelector('#plsongs')?.textContent || ''), null, { timeout: 6000 });
            if (action === 'play') {
              await page.click('#plplay');
              await new Promise((r) => setTimeout(r, 100));
              const noEarlyErr = !(await page.locator('#toast').textContent().catch(() => '')).match(/only elsewhere|Nothing here/);
              relPf();
              const queuedStream = await page.waitForFunction(() => {
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return q.length === 2 && q[0].uri === 'tidal:track:99999' && q[1].uri === 'track:2';
              }, null, { timeout: 6000 }).then(() => true, () => false);
              check(noEarlyErr && queuedStream, `${width}: desktop pfPending Play waits for /play-from and plays streaming + library songs (${noEarlyErr}, ${queuedStream})`);
            } else if (action === 'add') {
              await pick(page, 'Add to queue');
              await new Promise((r) => setTimeout(r, 100));
              const noEarlyErr = !(await page.locator('#toast').textContent().catch(() => '')).match(/only elsewhere|Nothing here/);
              relPf();
              const queuedStream = await page.waitForFunction(() => {
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return q.length === 2 && q[0].uri === 'tidal:track:99999' && q[1].uri === 'track:2';
              }, null, { timeout: 6000 }).then(() => true, () => false);
              check(noEarlyErr && queuedStream, `${width}: desktop pfPending ⋯ Add to queue waits for /play-from and queues streaming + library songs (${noEarlyErr}, ${queuedStream})`);
            } else if (action === 'row') {
              await page.click('#plsongs [data-splay="0"]');
              await new Promise((r) => setTimeout(r, 100));
              const noEarlyErr = !(await page.locator('#toast').textContent().catch(() => '')).match(/doesn’t play|Nothing here/);
              relPf();
              const queuedStream = await page.waitForFunction(() => {
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return q.length === 2 && q[0].uri === 'tidal:track:99999';
              }, null, { timeout: 6000 }).then(() => true, () => false);
              check(noEarlyErr && queuedStream, `${width}: desktop pfPending row Play waits for /play-from and plays streaming song (${noEarlyErr}, ${queuedStream})`);
            } else if (action === 'row-add') {
              await page.click('#plsongs [data-smore="0"]');
              await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
              await new Promise((r) => setTimeout(r, 100));
              const noEarlyErr = !(await page.locator('#toast').textContent().catch(() => '')).match(/doesn’t play|Nothing here/);
              relPf();
              const queuedStream = await page.waitForFunction(() => {
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return q.length === 1 && q[0].uri === 'tidal:track:99999';
              }, null, { timeout: 6000 }).then(() => true, () => false);
              check(noEarlyErr && queuedStream, `${width}: desktop pfPending row ⋯ Add to queue waits for /play-from and queues only that song (${noEarlyErr}, ${queuedStream})`);
            } else if (action === 'leave-zone') {
              await pick(page, 'Add to queue');
              await page.click('.sidebar .nav-item[data-view="playlists"]');
              await page.waitForFunction(() => location.pathname === '/playlists', null, { timeout: 5000 });
              // Fail the cancelled first /play-from after leaving so askPf().catch runs under drawStale()
              failStalePf = true;
              relPf();
              await new Promise((r) => setTimeout(r, 80));
              // Another speaker queue action works at once (zoneOp is not blocked by the cancelled /play-from)
              await fx.go(page, '/tracks');
              await page.locator('[data-list="all"] [data-act="add"]').first().click();
              const immediate = await waitQueued(queued, 1, 'Kitchen after leaving slow collection');
              check(JSON.stringify(immediate.track_ids) === '[1]' && immediate.at === 'end', `${width}: leaving speaker pfPending wait releases zoneOp at once (${JSON.stringify(immediate)})`);
              // Reopening the collection still asks /play-from instead of caching a false failure
              await fx.go(page, '/playlist/c1');
              await page.waitForFunction(() => document.querySelectorAll('#plsongs .srcchip').length === 2, null, { timeout: 6000 });
              check(await page.locator('#plsongs .pfnote').count() === 0, `${width}: leaving slow collection does not cache a failed /play-from`);
            } else if (action === 'leave-overtaken') {
              await page.click('#plplay');
              await page.click('.sidebar .nav-item[data-view="library"]');
              await page.locator('.libnav [data-libnav="tracks"]').waitFor({ timeout: 5000 });
              await page.locator('.libnav [data-libnav="tracks"]').click();
              await page.locator('[data-list="all"] [data-act="play"]').first().click();
              await page.waitForFunction(() => {
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return q.length === 3 && q[0].uri === 'track:1';
              }, null, { timeout: 6000 });
              relPf();
              await new Promise((r) => setTimeout(r, 250));
              const keptNewer = await page.evaluate(() => {
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return { q: q.map((x) => x.uri), toast: document.querySelector('#toast')?.textContent || '' };
              });
              check(
                JSON.stringify(keptNewer.q) === '["track:1","track:2","track:3"]' && !/only elsewhere|Nothing here/.test(keptNewer.toast),
                `${width}: desktop pfPending Play after leaving gives way to a newer Play (${JSON.stringify(keptNewer)})`,
              );
            } else {
              await page.click('#plplay');
              await page.click('.sidebar .nav-item[data-view="playlists"]');
              await page.waitForFunction(() => location.pathname === '/playlists', null, { timeout: 5000 });
              await new Promise((r) => setTimeout(r, 100));
              const noEarlyErr = !(await page.locator('#toast').textContent().catch(() => '')).match(/only elsewhere|Nothing here/);
              relPf();
              const playedAfterLeave = await page.waitForFunction(() => {
                const q = window.pmPlayer ? window.pmPlayer.queue() : [];
                return q.length === 2 && q[0].uri === 'tidal:track:99999' && q[1].uri === 'track:2';
              }, null, { timeout: 6000 }).then(() => true, () => false);
              check(noEarlyErr && playedAfterLeave, `${width}: desktop pfPending Play plays after leaving the page without false error (${noEarlyErr}, ${playedAfterLeave})`);
            }
            check(!state.errors.length, `${width} (${action}): no page errors (${state.errors.join(' | ')})`);
          } catch (e) { check(false, `${width} desktop pfPending (${action}): ${e.message.split('\n')[0]}`); } finally { relPf(); await context.close(); }
        }
      }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
