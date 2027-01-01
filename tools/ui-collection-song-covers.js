// A collection's Suggested songs line up with its songs. Before, the suggestions had a cover column only
// when one of them had a picture, whatever the songs above did: on a smart collection (its library songs
// show their album's cover) a suggestion without a picture started 68 px left of the songs' titles, and on
// a collection whose songs show no covers a suggestion with a picture started 68 px right of them. Now the
// suggestions show a cover column exactly when the songs do, with a monogram for one without a picture.
// An album's card has its picture in Play's place, which is no cover column: a collection of only albums
// keeps its suggestions without covers, an album beside songs with covers changes nothing.
// Where song rows show covers: 1280 and 768 px, and a phone held sideways (740 x 360, the Android app's
// stub). A phone held upright (360 px) keeps the suggestions without covers, as before.
//   node tools/ui-collection-song-covers.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'collection-song-covers-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// A 1x1 PNG, so a picture the page asks for loads and stays (one that fails is removed)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const IMG = 'http://odeion-fixture.test/cover.png';
const tracks = [fx.track, fx.track2];
const sm = { id: 'sm-1', name: 'Evening Smart', reach: 'me', tags: ['ambient'], rules: [], matches: 'all', sort: 'random', limit: 100 };
const suggestion = (image) => ({ items: [{ uri: 'https://musicbrainz.org/recording/99990000-0000-4000-8000-000000000001', title: 'Suggested Tune', artist: 'Someone', duration_ms: 205000, plays_from: 'tidal', reason: 'Tagged #ambient by Ada', ...(image ? { image: IMG } : {}) }], total: 1, offset: 0, has_more: false });
// The collection's song played from a service, which gives it a cover (as in ui-card-row-align.js)
const served = { order: { order: ['jamendo', 'library'], services: [] }, own_order: false, items: [
  { index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', image: IMG, duration_ms: 240000, stream_uri: 'jamendo:track:1', page: 'https://www.jamendo.com/track/1', plays_from: { service: 'jamendo', label: 'Jamendo' }, sources: [] },
  { index: 1, uri: fx.LINK, plays_from: null, sources: [] },
] };
// An album of the library kept in the collection, alone and in front of the song a service plays
const RG = 'https://musicbrainz.org/release-group/99990000-0000-4000-8000-000000000007';
const card = { index: 0, uri: RG, kind: 'album', album: { id: 7, title: 'Journey', album_artist: 'Sefa' }, added_at: 1 };
const albumOnly = { ...fx.detail, summary: { ...fx.summary, items: 1 }, playlist: { ...fx.summary, items: [{ uri: RG }] }, tracks: [null], entries: [card] };
const albumFirst = { ...fx.detail, playlist: { ...fx.summary, items: [{ uri: RG }, { uri: fx.SONG }] }, tracks: [null, fx.track], entries: [card, { index: 1, kind: 'track', uri: fx.SONG }] };
const albumPf = { ...served, items: [{ index: 0, uri: RG, plays_from: { service: 'library', label: 'Your library' }, sources: [] }, { ...served.items[0], index: 1 }] };
// [name, page, the songs show covers, the suggestion has a picture, extra fixtures]
const PAGES = [
  ['smart collection, suggestion without a picture', '/smart/sm-1', true, false, {}],
  ['collection without covers, suggestion with a picture', `/playlist/${fx.summary.id}`, false, true, {}],
  ['collection with covers, suggestion without a picture', `/playlist/${fx.summary.id}`, true, false, { [`/playlists/${fx.summary.id}/play-from`]: { body: served } }],
  ['collection of one album, suggestion without a picture', `/playlist/${fx.summary.id}`, false, false, { [`/playlists/${fx.summary.id}`]: { body: albumOnly }, [`/playlists/${fx.summary.id}/play-from`]: { body: { ...albumPf, items: albumPf.items.slice(0, 1) } } }],
  ['collection of one album, suggestion with a picture', `/playlist/${fx.summary.id}`, false, true, { [`/playlists/${fx.summary.id}`]: { body: albumOnly }, [`/playlists/${fx.summary.id}/play-from`]: { body: { ...albumPf, items: albumPf.items.slice(0, 1) } } }],
  ['an album and a song with a cover, suggestion without a picture', `/playlist/${fx.summary.id}`, true, false, { [`/playlists/${fx.summary.id}`]: { body: albumFirst }, [`/playlists/${fx.summary.id}/play-from`]: { body: albumPf } }],
];

const look = (page) => page.evaluate(() => {
  const shown = (e) => !!(e && e.getClientRects().length);
  // a song's row, or the album's card where there is no song
  const s0 = document.querySelector('#plsongs .list > .srow:not(.card-row), #smsongs .list > .srow:not(.card-row)') || document.querySelector('#plsongs .list > .srow');
  const g0 = document.querySelector('#plsuggest .srow, #smsuggest .srow');
  const left = (r) => (r ? Math.round(r.querySelector('.name').getBoundingClientRect().left) : null);
  return {
    songCover: shown(s0 && s0.querySelector(s0.matches('.card-row') ? '.playslot + .thumbwrap' : '.thumbwrap')),
    sugCover: shown(g0 && g0.querySelector('.thumbwrap')),
    sugMono: shown(g0 && g0.querySelector('.thumbwrap > .thumb.mono')),
    songX: left(s0), sugX: left(g0),
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
});

(async () => {
  const browser = await chromium.launch();
  const stop = setTimeout(() => { console.log('FAIL timed out after 300 s'); process.exit(1); }, 300000);
  try {
    for (const [w, h, mobile, android] of [[1280, 900, false, false], [768, 900, false, false], [740, 360, true, true], [360, 740, true, false]]) {
      const at = `${w}x${h}${android ? ' Android' : ''}`;
      const wide = w > 600;
      for (const [name, route, songCovers, sugImage, extra] of PAGES) {
        const fixtures = {
          '/smart': { body: [sm] },
          '/smart/sm-1/tracks': { body: { playlist: sm, matched: 2, tracks, items: tracks.map((t) => ({ uri: t.canonical_uri, track: t, track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) } },
          '/smart/sm-1/suggestions': { body: suggestion(sugImage) },
          [`/playlists/${fx.summary.id}/suggestions`]: { body: suggestion(sugImage) },
          ...extra,
        };
        const { page, context, state } = await fx.create(browser, w, { mobile, touch: mobile, tracks, collections: [fx.summary], fixtures });
        try {
          if (android) await page.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
          await page.route('**/v1/library/albums/*/cover*', (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
          await page.route('**/cover.png', (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
          await page.setViewportSize({ width: w, height: h });
          await fx.go(page, route);
          await page.waitForSelector('#plsuggest .srow, #smsuggest .srow', { timeout: 10000 });
          // the songs redraw when where they play from answers (it gives the served song its cover)
          if (wide && songCovers) await page.waitForFunction(() => !!document.querySelector('#plsongs .list > .srow:not(.card-row) > .thumbwrap, #smsongs .list > .srow:not(.card-row) > .thumbwrap'), null, { timeout: 10000 }).catch(() => {});
          await page.waitForTimeout(300);
          const r = await look(page);
          if (wide) {
            check(r.songCover === songCovers, `${at} ${name}: the songs ${songCovers ? 'show' : 'show no'} covers (${r.songCover})`);
            check(r.sugCover === songCovers, `${at} ${name}: the suggestion ${songCovers ? 'shows a cover' : 'shows no cover'}, as the songs do (${r.sugCover})`);
            if (songCovers && !sugImage) check(r.sugMono, `${at} ${name}: the suggestion without a picture shows its monogram (${r.sugMono})`);
          } else {
            check(!r.sugCover, `${at} ${name}: an upright phone shows the suggestion without a cover, as before (${r.sugCover})`);
          }
          if (wide || !r.songCover) check(r.songX != null && r.songX === r.sugX, `${at} ${name}: the suggestion's title lines up with the songs' titles (${r.songX} vs ${r.sugX})`);
          check(r.overflow <= 0, `${at} ${name}: no sideways scroll (${r.overflow})`);
          check(!state.errors.length, `${at} ${name}: no page errors (${state.errors.join(' | ')})`);
          await page.locator('#plsuggest, #smsuggest').scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(SHOTS, `${w}${android ? '-android' : ''}-${PAGES.findIndex((p) => p[0] === name) + 1}.png`) });
        } finally { await context.close(); }
      }
    }
  } finally { clearTimeout(stop); await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
