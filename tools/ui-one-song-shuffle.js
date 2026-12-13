// Shuffle shows from two songs, as Bookmarks and a genre already have it: an album, an artist or a
// collection with one song had a Shuffle that played the same as Play, one more button on a phone's
// hero row. At 360 and 412 px (also in the Android app) and 1280 px:
//   * an album and an artist with one song: Play, no Shuffle; Play still starts the song; the row has
//     Play, Play on, the heart and ⋯ (each a 44 px tap on a phone), nothing wider than the screen;
//   * an album and an artist with two songs: Play and Shuffle, as before;
//   * an album page whose songs are still on their way (pending), and a service's album with none
//     listed (Play and Shuffle start the album found on the service): Shuffle stays; drawn again with
//     the one song a slow service sent later, it stays too and ⋯ doesn't move;
//   * a collection with one song and a link: no Shuffle, Play still starts the song; with two songs and
//     a link: Shuffle; a listener's collection with one song: none; with one library album: Shuffle
//     (it plays as the album's songs), and so does your own collection with one album;
//   * no page errors.
// Real candidate assets, isolated responses: node tools/ui-one-song-shuffle.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'one-song-shuffle-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ALBUM_URI = 'https://musicbrainz.org/release-group/1a5b6a49-4c4f-4d18-9e3d-1c4d1b0a7a3e';
const base = { source: 'Deezer', source_id: 'deezer', uri: ALBUM_URI, song_uri: null, link: null, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null, artist: { id: null, name: 'Sefa' }, year: 2024, section: 'albums', target: { uri: ALBUM_URI } };
const SERVICE = { '/item/album/mb-svc': { body: { ...base, kind: 'album', id: 'mb-svc', title: 'Far Away', songs: [] } } };
const PENDING = { '/item/album/mb-pend': { body: { ...base, kind: 'album', id: 'mb-pend', title: 'On Its Way', pending: true, songs: [{ id: 'lib-1', track_id: 1, title: 'Journey Through Time', artist: 'Sefa', duration_ms: 240000, no: 1 }] } } };
// A listener's collection: one library album as its only entry (a card that plays as its songs), or one song
const LALBUM = { summary: { ...fx.summary, items: 1 }, playlist: { ...fx.summary, items: [{ uri: 'pm:album:7' }] }, tracks: [null], entries: [{ kind: 'album', uri: 'pm:album:7', album: { id: 7, title: 'Journey', album_artist: 'Sefa' } }], local_tracks: [] };
const LSONG = { summary: { ...fx.summary, items: 1 }, playlist: { ...fx.summary, items: [{ uri: fx.SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] };

const hero = (page) => page.evaluate(() => {
  const row = document.querySelector('#main > .hero .actions');
  const bs = [...row.querySelectorAll(':scope > .btn')].filter((b) => b.getClientRects().length);
  return {
    ids: bs.map((b) => b.id), small: bs.filter((b) => { const r = b.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).map((b) => b.id),
    shuffle: !!document.querySelector('#ishuffle, #plshuffle'), over: document.documentElement.scrollWidth - innerWidth,
  };
});
// (this browser zone never starts here, the fixture's audio does not play: a started Play spins while it waits)
const pressPlay = (page, sel) => page.click(sel).then(() => page.waitForFunction((s) => document.querySelector(s).classList.contains('starting'), sel, { timeout: 3000 })).then(() => true, () => false);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const phone = w < 600; const at0 = `${w}${android ? ' android' : ''}`;
      const open = async (opts, url, wait) => {
        const c = await fx.create(browser, w, { mobile: phone, collections: [fx.summary], ...opts });
        if (android) await c.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(c.page, url); await c.page.waitForSelector(wait); await c.page.waitForTimeout(300);
        return c;
      };
      // An album and an artist: one song, then two
      for (const [kind, url] of [['album', '/album/lib-7'], ['artist', '/artist/lib-11']]) {
        for (const two of [false, true]) {
          const at = `${at0} ${kind} with ${two ? 'two songs' : 'one song'}`;
          const { page, context, state } = await open(two ? { tracks: [fx.track, fx.track2], fixtures: { '/library/tracks/2': { body: fx.track2 } } } : {}, url, '#iplay');
          const h = await hero(page);
          if (two) check(h.shuffle && h.ids.slice(0, 2).join() === 'iplay,ishuffle', `${at}: Play and Shuffle (${h.ids.join(' ')})`);
          else {
            check(!h.shuffle && h.ids[0] === 'iplay', `${at}: Play, no Shuffle (${h.ids.join(' ')})`);
            check(['izone', 'ifav', 'imore'].every((id) => h.ids.includes(id)), `${at}: Play on, the heart and ⋯ stay (${h.ids.join(' ')})`);
            if (phone) check(h.small.length === 0, `${at}: every button a 44 px tap (${h.small.join(' ') || 'all'})`);
            check(h.over <= 0, `${at}: nothing wider than the screen (${h.over})`);
            if (kind === 'album') await page.screenshot({ path: path.join(SHOTS, `after-album-one-song-${at0.replace(' ', '-')}.png`) });
            check(await pressPlay(page, '#iplay'), `${at}: Play starts the song`);
          }
          check(state.errors.length === 0, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
          await context.close();
        }
      }
      // Shuffle stays where the songs are on their way, and where none are listed (a service's album)
      for (const [what, fixtures, url] of [['songs on their way', PENDING, '/album/mb-pend'], ['a service\'s album with none listed', SERVICE, '/album/mb-svc']]) {
        const { page, context, state } = await open({ fixtures }, url, '#iplay');
        const h = await hero(page);
        check(h.shuffle, `${at0} ${what}: Shuffle stays (${h.ids.join(' ')})`);
        check(state.errors.length === 0, `${at0} ${what}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
        await context.close();
      }
      // A slow service: the page comes first with its songs on the way and none listed (Shuffle drawn),
      // then drawn again with one song: Shuffle stays and the row doesn't move
      {
        const at = `${at0} a service's album whose one song comes later`;
        const slow = { ...base, kind: 'album', id: 'mb-slow', title: 'Slow Single', pending: true, songs: [] };
        const { page, context, state } = await open({ fixtures: { '/item/album/mb-slow': { body: slow } } }, '/album/mb-slow', '#iplay');
        const ids0 = (await hero(page)).ids; const x0 = await page.evaluate(() => document.getElementById('imore').getBoundingClientRect().left);
        state.fixtures['/item/album/mb-slow'] = { body: { ...slow, pending: false, songs: [{ id: 'lib-1', track_id: 1, title: 'Journey Through Time', artist: 'Sefa', duration_ms: 240000, no: 1 }] } };
        const came = await page.waitForSelector('#isongs .srow', { timeout: 8000 }).then(() => true, () => false);
        await page.waitForTimeout(300);
        const h = await hero(page); const x1 = await page.evaluate(() => document.getElementById('imore').getBoundingClientRect().left);
        check(came && ids0.includes('ishuffle') && h.shuffle && Math.abs(x1 - x0) < 1, `${at}: Shuffle stays, ⋯ where it was (${ids0.join(' ')} → ${h.ids.join(' ')}; ⋯ ${x0.toFixed(0)} → ${x1.toFixed(0)} px${came ? '' : '; the song never came'})`);
        check(state.errors.length === 0, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
        await context.close();
      }
      // A collection: one song and a link, then two songs and a link
      for (const two of [false, true]) {
        const at = `${at0} collection with ${two ? 'two songs' : 'one song'} and a link`;
        const { page, context, state } = await open(two ? { tracks: [fx.track, fx.track2], fixtures: { ...fx.twoSongs } } : {}, '/playlist/c1', '#plsongs .srow');
        const h = await hero(page);
        if (two) check(h.shuffle && h.ids.slice(0, 2).join() === 'plplay,plshuffle', `${at}: Play and Shuffle (${h.ids.join(' ')})`);
        else {
          check(!h.shuffle && h.ids[0] === 'plplay' && h.ids.includes('plzone') && h.ids.includes('plmore'), `${at}: Play, no Shuffle; Play on and ⋯ stay (${h.ids.join(' ')})`);
          if (phone) check(h.small.length === 0, `${at}: every button a 44 px tap (${h.small.join(' ') || 'all'})`);
          check(h.over <= 0, `${at}: nothing wider than the screen (${h.over})`);
          await page.screenshot({ path: path.join(SHOTS, `after-collection-one-song-${at0.replace(' ', '-')}.png`) });
          check(await pressPlay(page, '#plplay'), `${at}: Play starts the song`);
        }
        check(state.errors.length === 0, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
        await context.close();
      }
      // A listener's collection: one song (no Shuffle), one library album (Shuffle: it plays as its songs); yours with one album too
      for (const [role, what, d, wait, want] of [['listener', 'one song', LSONG, '#plsongs .srow', false], ['listener', 'one library album', LALBUM, '#plsongs .card-row', true], ['owner', 'one album', LALBUM, '#plsongs .srow', true]]) {
        const at = `${at0} ${role === 'owner' ? 'your' : 'a listener\'s'} collection with ${what}`;
        const fixtures = { '/playlists/c1': { body: d }, '/library/albums/7/tracks': { body: { tracks: [fx.track, fx.track2] } }, ...(role === 'owner' ? { '/playlists/c1/play-from': { body: { order: { order: ['library'], services: [] }, own_order: false, items: [] } } } : {}) };
        const { page, context, state } = await open({ role, fixtures }, '/playlist/c1', wait);
        const h = await hero(page);
        check(h.shuffle === want, `${at}: ${want ? 'Shuffle' : 'no Shuffle'} (${h.ids.join(' ')})`);
        check(state.errors.length === 0, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
