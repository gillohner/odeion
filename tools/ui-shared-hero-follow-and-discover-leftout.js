// Shared collection hero Follow button & rowDiscover single left-out toast:
//   1. On /shared/:user/:id, Play (#shplay) is the hero's only primary button; Follow (#shfollow) is a
//      secondary button (never .btn.primary) before following, while following, after unfollowing, and
//      even when Play is disabled.
//   2. In Select -> Add to queue when the playable song resolves via /discover/play (rowDiscover) and
//      an unplayable song is left out, playSongs passes quiet: true so only one toast is shown
//      ("Added to queue (1 song left out)") instead of two ("Added to queue" + "Added to queue (1 song left out)"),
//      and Select -> Play reports "1 song that can’t join this queue left out".
// At 1280, 768, and 412 (phone).
// Isolated fixtures: node tools/ui-shared-hero-follow-and-discover-leftout.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'shared-hero-follow-and-discover-leftout-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK = 'pk' + 'b'.repeat(50);
const SH_ID = '0035WKVKQDHSM';
const SH_EMPTY_ID = '0035WKVKQDHSE';
const SH_URI = `pubky://${PK}/pub/social/v1/posts/${SH_ID}`;
const SH_EMPTY_URI = `pubky://${PK}/pub/social/v1/posts/${SH_EMPTY_ID}`;
const TIDAL_URI = 'https://tidal.com/track/42';
const UNAVAIL_URI = 'https://tidal.com/track/99';

const sharedDetail = (id, link, playable) => ({
  summary: { id, name: playable ? 'Late night mix' : 'Elsewhere mix', description: 'Shared notes', items: 1, tracks_only: true, visibility: 'public', synced: true, link },
  entries: [{ kind: 'track', uri: playable ? fx.SONG : TIDAL_URI }],
  play_from: {
    items: [
      playable
        ? { index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }
        : { index: 0, uri: TIDAL_URI, title: 'Stream Song', artist: 'Sefa', duration_ms: 180000, plays_from: null, reason: 'TIDAL not connected' },
    ],
  },
});

const colBody = {
  summary: { ...fx.summary, id: 'c1', name: 'Mixed queue', items: 2 },
  playlist: { ...fx.summary, id: 'c1', name: 'Mixed queue', items: [{ uri: TIDAL_URI }, { uri: UNAVAIL_URI }] },
  tracks: [null, null],
  entries: [{ kind: 'track', uri: TIDAL_URI }, { kind: 'track', uri: UNAVAIL_URI }],
  local_tracks: [],
};

const colPf = {
  order: { order: ['tidal'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }] },
  own_order: false,
  items: [
    { index: 0, uri: TIDAL_URI, title: 'Discover Tune', artist: 'Sefa', duration_ms: 200000, stream_uri: null, page: TIDAL_URI, plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
    { index: 1, uri: UNAVAIL_URI, title: 'Unavailable Tune', artist: 'Sefa', duration_ms: 190000, stream_uri: null, page: UNAVAIL_URI, plays_from: null, reason: 'Not on your connected services', sources: [] },
  ],
};

const installToastLog = (page) => page.evaluate(() => {
  window.__toasts = [];
  if (window.__toastObs) return;
  let last = '';
  window.__toastObs = new MutationObserver(() => {
    const t = document.getElementById('toast');
    if (!t || !t.classList.contains('show')) { last = ''; return; }
    const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim();
    if (s && s !== last) { window.__toasts.push(s); last = s; }
  });
  window.__toastObs.observe(document.body, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[1280, false], [768, false], [412, true]]) {
      const at = `${w}px`;
      let posts = [];
      const { context, page, state } = await fx.create(browser, w, {
        mobile,
        role: 'owner',
        tracks: [fx.track],
        collections: [colBody.summary],
        fixtures: {
          '/profiles': { body: [{ id: PK, name: 'Bob', known: true }] },
          [`/shared/${PK}/playlists/${SH_ID}`]: { body: sharedDetail(SH_ID, SH_URI, true) },
          [`/shared/${PK}/playlists/${SH_EMPTY_ID}`]: { body: sharedDetail(SH_EMPTY_ID, SH_EMPTY_URI, false) },
          '/playlists/c1': { body: colBody },
          '/playlists/c1/play-from': { body: colPf },
          '/discover/play': {
            body: {
              plays_from: { service: 'tidal', label: 'TIDAL' },
              items: [{ uri: 'tidal:track:42', title: 'Discover Tune', artist: 'Sefa', album: 'Mix', duration_ms: 200000 }],
            },
          },
          '/sources/tidal/stream': { body: { url: '/v1/library/tracks/1/stream' } },
        },
      });
      await page.route(/\/v1\/bookmarks(\?|$)/, async (r) => {
        const m = r.request().method();
        if (m === 'GET') return r.fulfill({ json: { uris: [], posts, albums: [], artists: [], tracks: [], other: [] } });
        if (m === 'PUT') {
          const b = r.request().postDataJSON();
          if (b && b.uri && !posts.includes(b.uri)) posts.push(b.uri);
          return r.fulfill({ json: { ok: true } });
        }
        if (m === 'DELETE') {
          const u = new URL(r.request().url()).searchParams.get('uri');
          posts = posts.filter((x) => x !== u);
          return r.fulfill({ json: { ok: true } });
        }
        return r.fallback();
      });

      // 1. Shared collection hero: only Play is .btn.primary; Follow is secondary before & after clicking
      await fx.go(page, `/shared/${PK}/${SH_ID}`);
      await page.waitForSelector('#shfollow[aria-pressed="false"]', { timeout: 10000 });
      const before = await page.evaluate(() => ({
        primaries: [...document.querySelectorAll('#main .hero .actions .btn.primary')].map((b) => b.id),
        followCls: document.querySelector('#shfollow')?.className || '',
        followPressed: document.querySelector('#shfollow')?.getAttribute('aria-pressed'),
      }));
      check(
        JSON.stringify(before.primaries) === JSON.stringify(['shplay']) && !before.followCls.split(/\s+/).includes('primary') && before.followPressed === 'false',
        `${at}: shared hero has only #shplay primary, #shfollow secondary before Follow (${JSON.stringify(before)})`,
      );
      await page.screenshot({ path: path.join(SHOTS, `shared-follow-${w}.png`) });

      await page.click('#shfollow');
      await page.waitForSelector('#shfollow[aria-pressed="true"]', { timeout: 10000 });
      const afterFol = await page.evaluate(() => ({
        primaries: [...document.querySelectorAll('#main .hero .actions .btn.primary')].map((b) => b.id),
        followCls: document.querySelector('#shfollow')?.className || '',
        followText: document.querySelector('#shfollow')?.textContent.trim(),
      }));
      check(
        JSON.stringify(afterFol.primaries) === JSON.stringify(['shplay']) && !afterFol.followCls.split(/\s+/).includes('primary') && afterFol.followText === 'Following',
        `${at}: #shfollow stays secondary after following (${JSON.stringify(afterFol)})`,
      );

      await page.click('#shfollow');
      await page.waitForSelector('#shfollow[aria-pressed="false"]', { timeout: 10000 });
      const afterUnfol = await page.evaluate(() => ({
        primaries: [...document.querySelectorAll('#main .hero .actions .btn.primary')].map((b) => b.id),
        followCls: document.querySelector('#shfollow')?.className || '',
        followText: document.querySelector('#shfollow')?.textContent.trim(),
      }));
      check(
        JSON.stringify(afterUnfol.primaries) === JSON.stringify(['shplay']) && !afterUnfol.followCls.split(/\s+/).includes('primary') && afterUnfol.followText === 'Follow',
        `${at}: #shfollow stays secondary after unfollowing (${JSON.stringify(afterUnfol)})`,
      );

      // Even when Play is disabled (no playable tracks), Follow stays secondary
      await fx.go(page, `/shared/${PK}/${SH_EMPTY_ID}`);
      await page.waitForSelector('#shfollow[aria-pressed="false"]', { timeout: 10000 });
      const emptyHero = await page.evaluate(() => ({
        playDisabled: !!document.querySelector('#shplay')?.disabled,
        primaries: [...document.querySelectorAll('#main .hero .actions .btn.primary')].map((b) => b.id),
        followCls: document.querySelector('#shfollow')?.className || '',
      }));
      check(
        emptyHero.playDisabled && JSON.stringify(emptyHero.primaries) === JSON.stringify(['shplay']) && !emptyHero.followCls.split(/\s+/).includes('primary'),
        `${at}: #shfollow stays secondary when #shplay is disabled (${JSON.stringify(emptyHero)})`,
      );

      // 2. Select -> Add to queue / Play with rowDiscover + 1 left-out song
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#plsongs [data-selstart]', { timeout: 10000 });
      await installToastLog(page);
      await page.click('#plsongs [data-selstart]');
      await page.waitForSelector('.selbar [data-sel="all"]', { timeout: 10000 });
      await page.click('.selbar [data-sel="all"]');
      await page.click('.selbar [data-sel="queue"]');
      await page.waitForFunction(() => (window.__toasts || []).some((m) => /Added to queue \(1 song left out\)/.test(m)), null, { timeout: 10000 });
      await page.waitForTimeout(200);
      const addToasts = await page.evaluate(() => window.__toasts.slice());
      check(
        addToasts.length === 1 && addToasts[0] === 'Added to queue (1 song left out)',
        `${at}: rowDiscover Select Add to queue shows one toast (${JSON.stringify(addToasts)})`,
      );

      await page.evaluate(() => { window.__toasts = []; });
      await page.click('#plsongs [data-selstart]');
      await page.waitForSelector('.selbar [data-sel="all"]', { timeout: 10000 });
      await page.click('.selbar [data-sel="all"]');
      await page.click('.selbar [data-sel="play"]');
      await page.waitForFunction(() => (window.__toasts || []).some((m) => /1 song that can’t join this queue left out/.test(m)), null, { timeout: 10000 });
      await page.waitForTimeout(200);
      const playToasts = await page.evaluate(() => window.__toasts.slice());
      check(
        playToasts.includes('1 song that can’t join this queue left out'),
        `${at}: rowDiscover Select Play reports left-out song (${JSON.stringify(playToasts)})`,
      );

      await fx.cleanCopy(page).then(() => check(true, `${at}: clean copy, no overflow`), (e) => check(false, `${at}: ${e.message}`));
      check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : `All ${passed} checks passed`);
  process.exit(failed ? 1 : 0);
})();
