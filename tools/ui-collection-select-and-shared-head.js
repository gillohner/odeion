// Collection multi-select Play / Add to queue & shared collection Songs heading:
//   1. On /playlist/:id while /play-from is still loading (pfPending), multi-select Play and Add to
//      queue wait for /play-from and play/queue the resolved streaming song rather than failing or
//      ignoring it, keeping the selection and busy state across the redraw.
//   2. On /playlist/:id (both owner and listener), selecting a library album card (alone or mixed
//      with songs/links) expands its tracks on Play and Add to queue; a link alone still warns
//      "Nothing to play: links and posts open, they don’t play", and an empty/missing library album
//      reports cleanly.
//   3. On a shared collection (/shared/:user/:id), #shsongs has only the "Songs" heading (no
//      redundant "where each plays from on your node / this phone" note, both on initial draw and
//      after phone-mode play-from redraws).
// At 1280, 768, and 412 (phone).
// Real candidate assets, isolated responses: node tools/ui-collection-select-and-shared-head.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-select-and-shared-head-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK = 'pk' + 'b'.repeat(50);
const SH_ID = '0035WKVKQDHSM';
const SH_URI = `pubky://${PK}/pub/social/v1/posts/${SH_ID}`;
const STREAM_URI = 'https://tidal.com/track/42';
const STREAM_PLAY = 'tidal:track:42';
const RG = 'https://musicbrainz.org/release-group/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const RG_MISS = 'https://musicbrainz.org/release-group/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const streamCol = {
  summary: { ...fx.summary, items: 2 },
  playlist: { ...fx.summary, items: [{ uri: fx.SONG }, { uri: STREAM_URI }] },
  tracks: [fx.track, null],
  entries: [{ kind: 'track', uri: fx.SONG }, { kind: 'track', uri: STREAM_URI }],
  local_tracks: [],
};
const streamPf = {
  order: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
  own_order: false,
  items: [
    { index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
    { index: 1, uri: STREAM_URI, title: 'Stream Song', artist: 'Kiasmos', duration_ms: 190000, stream_uri: STREAM_PLAY, plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
  ],
};

const ownerAlbCol = {
  summary: { ...fx.summary, items: 3 },
  playlist: { ...fx.summary, items: [{ uri: RG, added_at: 1 }, { uri: fx.SONG2, added_at: 2 }, { uri: fx.LINK, added_at: 3 }] },
  tracks: [null, fx.track2, null],
  entries: [
    { index: 0, uri: RG, kind: 'album', album: { id: 7, title: 'Journey', album_artist: 'Sefa' }, added_at: 1 },
    { index: 1, uri: fx.SONG2, kind: 'track', added_at: 2 },
    { index: 2, uri: fx.LINK, kind: 'link', added_at: 3 },
  ],
  local_tracks: [],
};
const ownerAlbPf = {
  order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
  own_order: false,
  items: [
    { index: 0, uri: RG, plays_from: null, sources: [] },
    { index: 1, uri: fx.SONG2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', track_id: 2, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
    { index: 2, uri: fx.LINK, plays_from: null, sources: [] },
  ],
};

const missAlbCol = {
  summary: { ...fx.summary, items: 2 },
  playlist: { ...fx.summary, items: [{ uri: RG_MISS, added_at: 1 }, { uri: fx.SONG2, added_at: 2 }] },
  tracks: [null, fx.track2],
  entries: [
    { index: 0, uri: RG_MISS, kind: 'album', album: { id: 99, title: 'Missing Album', album_artist: 'Nobody' }, added_at: 1 },
    { index: 1, uri: fx.SONG2, kind: 'track', added_at: 2 },
  ],
  local_tracks: [],
};
const missAlbPf = {
  order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
  own_order: false,
  items: [
    { index: 0, uri: RG_MISS, plays_from: null, sources: [] },
    { index: 1, uri: fx.SONG2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', track_id: 2, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
  ],
};

const listenerAlbCol = {
  summary: { ...fx.summary, name: 'Listener Mix', items: 2 },
  playlist: { name: 'Listener Mix', items: [{ uri: RG, added_at: 1 }, { uri: fx.SONG2, added_at: 2 }], created_at: 1, updated_at: 2 },
  tracks: [null, null],
  entries: [
    { index: 0, uri: RG, kind: 'album', album: { id: 7, title: 'Journey' }, added_at: 1 },
    { index: 1, uri: fx.SONG2, kind: 'track', added_at: 2 },
  ],
  local_tracks: [],
};

const toastSays = (page, re, ms = 8000) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('#toast')?.textContent || ''), re.source, { timeout: ms }).then(() => true, () => false);
const queueIs = (page, want, ms = 8000) => page.waitForFunction((expected) => {
  const q = window.pmPlayer ? window.pmPlayer.queue() : [];
  return q.map((x) => x.uri).join(',') === expected;
}, want, { timeout: ms }).then(() => true, () => false);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 412]) {
      const mobile = width < 600;
      const at = `${width}px`;

      // 1. Multi-select Play and Add to queue while /play-from is still pending (pfPending = true)
      for (const action of ['play', 'queue']) {
        const pfGate = fx.held();
        const { page, context, state } = await fx.create(browser, width, {
          mobile,
          tracks: [fx.track, fx.track2],
          fixtures: {
            '/playlists': { body: [streamCol.summary] },
            '/playlists/c1': { body: streamCol },
            '/library/tracks/2': { body: fx.track2 },
          },
        });
        try {
          await context.route('**/v1/playlists/c1/play-from', async (r) => {
            await pfGate.wait;
            return r.fulfill({ json: streamPf });
          });
          await fx.go(page, '/playlist/c1');
          // Wait past the 1200ms pfPending threshold so the skeleton chip bar and pending rows draw.
          const pendingDrawn = await page.waitForSelector('#plsongs .chip-sk', { timeout: 6000 }).then(() => true, () => false);
          check(pendingDrawn, `${at} (${action}): /playlist/c1 renders pending state while /play-from is in flight`);
          await page.locator('#plsongs [data-selstart]').click();
          await page.locator('#plsongs .selbox input[data-k="1"]').click();
          await page.locator(`.selbar [data-sel="${action}"]`).click();
          // Verify it is busy waiting on /play-from and did NOT close Select or show an error toast yet.
          await page.waitForTimeout(100);
          const whilePending = await page.evaluate((act) => ({
            busy: document.querySelector(`.selbar [data-sel="${act}"]`)?.getAttribute('aria-busy'),
            selOpen: !!document.querySelector('.selbar'),
            toast: document.querySelector('#toast')?.textContent || '',
          }), action);
          check(whilePending.busy === 'true' && whilePending.selOpen && !/Nothing here plays/.test(whilePending.toast), `${at} (${action}): multi-select waits on pending /play-from without failing (${JSON.stringify(whilePending)})`);
          pfGate.go();
          const qOk = await queueIs(page, STREAM_PLAY);
          check(qOk, `${at} (${action}): after /play-from resolves, ${action} plays/queues resolved stream URI (${STREAM_PLAY})`);
          const closed = await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 6000 }).then(() => true, () => false);
          check(closed, `${at} (${action}): selection bar closes after ${action} completes`);
          check(!state.errors.length, `${at} (${action}): no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }

      // 2. Owner collection: selecting a library album card (alone, mixed with song + link, link alone)
      {
        const { page, context, state } = await fx.create(browser, width, {
          mobile,
          tracks: [fx.track, fx.track2],
          fixtures: {
            '/playlists': { body: [ownerAlbCol.summary] },
            '/playlists/c1': { body: ownerAlbCol },
            '/playlists/c1/play-from': { body: ownerAlbPf },
            '/library/tracks/2': { body: fx.track2 },
            '/library/albums/7/tracks': { body: { tracks: [fx.track, fx.track2] } },
          },
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.locator('#plsongs [data-albumcard="7"]').waitFor({ timeout: 6000 });
          await page.locator('#plsongs [data-selstart]').click();

          // 2a. Link card alone still warns and keeps Select open
          await page.locator('#plsongs .selbox input[data-k="2"]').click();
          await page.locator('.selbar [data-sel="play"]').click();
          check(await toastSays(page, /Nothing to play: links and posts open, they don’t play/), `${at}: selecting only a link card still says Nothing to play`);
          check(await page.locator('.selbar').isVisible(), `${at}: selection bar stays open after link-only Play`);
          await page.locator('#plsongs .selbox input[data-k="2"]').click(); // untick link

          // 2b. Album card alone expands its 2 library tracks on Play
          await page.locator('#plsongs .selbox input[data-k="0"]').click();
          await page.locator('.selbar [data-sel="play"]').click();
          check(await queueIs(page, 'track:1,track:2'), `${at}: selecting a library album card and pressing Play expands its tracks`);
          const closedAfterPlay = await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 6000 }).then(() => true, () => false);
          check(closedAfterPlay, `${at}: selection bar closes after album card Play`);

          // 2c. Album card + song + link on Add to queue appends [track:1, track:2, track:2]
          await page.locator('#plsongs [data-selstart]').click();
          await page.locator('#plsongs .selbox input[data-k="0"]').click();
          await page.locator('#plsongs .selbox input[data-k="1"]').click();
          await page.locator('#plsongs .selbox input[data-k="2"]').click();
          await page.locator('.selbar [data-sel="queue"]').click();
          check(await queueIs(page, 'track:1,track:2,track:1,track:2,track:2'), `${at}: selecting album + song + link and pressing Queue appends album tracks + song in order`);
          check(!state.errors.length, `${at} owner album select: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }

      // 3. Missing album in library + listener album card select
      {
        const { page, context, state } = await fx.create(browser, width, {
          mobile,
          tracks: [fx.track, fx.track2],
          fixtures: {
            '/playlists': { body: [missAlbCol.summary] },
            '/playlists/c1': { body: missAlbCol },
            '/playlists/c1/play-from': { body: missAlbPf },
            '/library/tracks/2': { body: fx.track2 },
            '/library/albums/99/tracks': { status: 404, body: { error: 'not found' } },
          },
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.locator('#plsongs [data-albumcard="99"]').waitFor({ timeout: 6000 });
          await page.locator('#plsongs [data-selstart]').click();
          await page.locator('#plsongs .selbox input[data-k="0"]').click();
          await page.locator('.selbar [data-sel="play"]').click();
          check(await toastSays(page, /None of its songs is in this library/), `${at}: missing album card alone says None of its songs is in this library`);
          await page.locator('#plsongs .selbox input[data-k="1"]').click();
          await page.locator('.selbar [data-sel="play"]').click();
          check(await queueIs(page, 'track:2'), `${at}: missing album + song still plays the song`);
          check(await toastSays(page, /1 album not in this library left out/), `${at}: missing album + song toast notes the missing album`);
          check(!state.errors.length, `${at} missing album: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }

      {
        const { page, context, state } = await fx.create(browser, width, {
          role: 'listener',
          mobile,
          tracks: [fx.track, fx.track2],
          fixtures: {
            '/playlists': { body: [listenerAlbCol.summary] },
            '/playlists/c1': { body: listenerAlbCol },
            '/library/tracks/2': { body: fx.track2 },
            '/library/albums/7/tracks': { body: { tracks: [fx.track, fx.track2] } },
          },
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.locator('#plsongs [data-albumcard="7"]').waitFor({ timeout: 6000 });
          await page.locator('#plsongs [data-selstart]').click();
          await page.locator('#plsongs .selbox input[data-k="0"]').click();
          await page.locator('.selbar [data-sel="play"]').click();
          check(await queueIs(page, 'track:1,track:2'), `${at}: listener selecting album card expands its tracks on Play`);
          check(!state.errors.length, `${at} listener album: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }

      // 4. Shared collection page: no redundant "where each plays from on ..." note in #shsongs heading
      {
        const shPfGate = mobile ? fx.held() : null;
        let shPfRequests = 0;
        let shPfAsked = null;
        const shPfAskedP = mobile ? new Promise((res) => { shPfAsked = res; }) : null;
        const { page, context, state } = await fx.create(browser, width, {
          mobile,
          fixtures: {
            '/profiles': { body: [{ id: PK, name: 'Bob', known: true }] },
            [`/shared/${PK}/playlists/${SH_ID}`]: {
              body: {
                summary: { id: SH_ID, name: 'Late night mix', description: 'Shared notes', items: 1, tracks_only: true, visibility: 'public', synced: true, link: SH_URI },
                entries: [{ kind: 'track', uri: fx.SONG }],
                play_from: { items: [{ index: 0, uri: fx.SONG, title: mobile ? null : fx.track.title, artist: mobile ? null : 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: mobile ? null : 1, plays_from: mobile ? null : { service: 'library', label: 'Your library' } }] },
              },
            },
            ...(mobile ? {
              '/info': { body: { name: 'Fixture phone', offline: false, mode: 'phone', library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
            } : {}),
          },
        });
        try {
          if (mobile) {
            await context.route(`**/v1/shared/${PK}/playlists/${SH_ID}/play-from`, async (r) => {
              shPfRequests += 1;
              if (shPfAsked) { shPfAsked(); shPfAsked = null; }
              await shPfGate.wait;
              return r.fulfill({ json: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: 1, plays_from: { service: 'tidal', label: 'TIDAL' } }] } });
            });
          }
          const readShHead = () => page.evaluate(() => {
            const head = document.querySelector('#shsongs .section-head');
            const h3 = head ? head.querySelector('h3')?.textContent.trim() : '';
            const extra = head ? [...head.querySelectorAll('span.muted.small')].map((el) => el.textContent.trim()) : [];
            return {
              h3,
              text: head ? head.textContent.replace(/\s+/g, ' ').trim() : '',
              extra,
              ov: document.documentElement.scrollWidth - innerWidth,
            };
          });
          await fx.go(page, `/shared/${PK}/${SH_ID}`);
          await page.locator('#shsongs .srow').waitFor({ timeout: 6000 });
          const initHead = await readShHead();
          check(initHead.h3 === 'Songs' && initHead.extra.length === 0 && !/where each plays from/i.test(initHead.text), `${at}: shared collection initial #shsongs heading has only "Songs" without explanation note (${JSON.stringify(initHead)})`);
          if (mobile) {
            const pfAsked = await Promise.race([shPfAskedP.then(() => true), new Promise((res) => setTimeout(() => res(false), 6000))]);
            check(pfAsked && shPfRequests > 0, `${at}: phone-mode shared collection requests /play-from (${shPfRequests})`);
            const chipBefore = await page.locator('#shsongs .srow .srcchip:not(.none)').count();
            shPfGate.go();
            const redrawn = await page.locator('#shsongs .srow .srcchip', { hasText: 'TIDAL' }).waitFor({ timeout: 6000 }).then(() => true, () => false);
            check(chipBefore === 0 && redrawn, `${at}: phone-mode applySharedPf redraws #shsongs with TIDAL chip (before=${chipBefore})`);
          }
          const headInfo = await readShHead();
          check(headInfo.h3 === 'Songs' && headInfo.extra.length === 0 && !/where each plays from/i.test(headInfo.text), `${at}: shared collection #shsongs heading has only "Songs" without explanation note (${JSON.stringify(headInfo)})`);
          check(headInfo.ov <= 0, `${at}: shared collection has no sideways scroll (${headInfo.ov})`);
          await page.screenshot({ path: path.join(SHOTS, `shared-col-${width}.png`), fullPage: true });
          check(!state.errors.length, `${at} shared collection: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
