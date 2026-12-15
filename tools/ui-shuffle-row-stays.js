// A page's Play row stays put while its songs change under it. At 360 and 412 px (also in the Android
// app) and 1280 px:
//   * a collection with two songs, one taken away with ×: Shuffle stays, Play on… and ⋯ don't move,
//     and a focus on Shuffle stays on Shuffle (it went to the page when Shuffle was dropped);
//   * an album page first drawn while its link is still being read, with one song, drawn again with
//     its two songs: Shuffle is there from the start, so ⋯ doesn't move when the second song comes;
//   (where the buttons stay is the claim at 1280 px only: under 600 px the phone layout pins Play on… and
//   ⋯ to the right of the row, so those checks hold there with or without Shuffle; at phone widths
//   "Shuffle stays" is what they test)
//   * a Smart collection's Play and Shuffle spin while the music starts, as every other page's do;
//   * no page errors.
// Real candidate assets, isolated responses: node tools/ui-shuffle-row-stays.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'shuffle-row-stays-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ALBUM_URI = 'https://musicbrainz.org/release-group/1a5b6a49-4c4f-4d18-9e3d-1c4d1b0a7a3e';
const row = (n, title) => ({ id: `lib-${n}`, track_id: n, title, artist: 'Sefa', duration_ms: 240000, no: n });
const READING = { kind: 'album', id: 'mb-read', title: 'Read Slowly', source: 'Deezer', source_id: 'deezer', uri: ALBUM_URI, song_uri: null, link: null, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null, artist: { id: null, name: 'Sefa' }, year: 2024, section: 'albums', target: { uri: ALBUM_URI }, reading: true, pending: false, songs: [row(1, 'Journey Through Time')] };
const SMART = { playlist: { id: 's1', name: 'Mix', rules: [], matches: 'all' }, tracks: [fx.track, fx.track2], matched: 2 };

const ids = (page) => page.evaluate(() => [...document.querySelectorAll('#main > .hero .actions > .btn')].filter((b) => b.getClientRects().length).map((b) => b.id));
const leftOf = (page, id) => page.evaluate((i) => { const b = document.getElementById(i); return b ? b.getBoundingClientRect().left : null; }, id);
const spins = (page, sel) => page.click(sel).then(() => page.waitForFunction((s) => document.querySelector(s).classList.contains('starting'), sel, { timeout: 3000 })).then(() => true, () => false);
const noErrors = (state, at) => check(state.errors.length === 0, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const phone = w < 600; const at0 = `${w}${android ? ' android' : ''}`; const tag = at0.replace(' ', '-');
      const open = async (opts, url, wait) => {
        const c = await fx.create(browser, w, { mobile: phone, collections: [fx.summary], ...opts });
        if (android) await c.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(c.page, url); await c.page.waitForSelector(wait); await c.page.waitForTimeout(300);
        return c;
      };
      // A collection with two songs and a link; the second song taken away with ×
      {
        const at = `${at0} collection, one of its two songs taken away`;
        const { page, context, state } = await open({ tracks: [fx.track, fx.track2], fixtures: { ...fx.twoSongs, '/playlists/c1/items/1': { body: {} } } }, '/playlist/c1', '#plsongs .srow');
        const ids0 = await ids(page); const zone0 = await leftOf(page, 'plzone'); const more0 = await leftOf(page, 'plmore');
        await page.focus('#plshuffle');
        // (the node now has one song and the link: the read after the × says so)
        delete state.fixtures['/playlists/c1']; delete state.fixtures['/playlists/c1/play-from'];
        // (pressed from code: a phone's × is in the row's ⋯ menu, and a press there moves the focus; this
        // is the change another device makes while the focus is on Shuffle)
        await page.evaluate(() => document.querySelector('#plsongs [data-rm="1"]').click());
        // (the link's card is a row too: three rows, then two)
        const gone = await page.waitForFunction(() => document.querySelectorAll('#plsongs .srow').length === 2 && !document.querySelector('#plsongs [data-rm="2"]'), null, { timeout: 5000 }).then(() => true, () => false);
        await page.waitForTimeout(400);
        const ids1 = await ids(page); const zone1 = await leftOf(page, 'plzone'); const more1 = await leftOf(page, 'plmore');
        const focus = await page.evaluate(() => (document.activeElement && document.activeElement.id) || document.activeElement.tagName);
        check(gone, `${at}: the song goes (${gone ? 'one song left' : 'still two'})`);
        check(ids1.includes('plshuffle'), `${at}: Shuffle stays (${ids0.join(' ')} → ${ids1.join(' ')})`);
        check(zone1 != null && Math.abs(zone1 - zone0) < 1 && Math.abs(more1 - more0) < 1, `${at}: Play on… and ⋯ where they were (Play on ${zone0} → ${zone1}, ⋯ ${more0} → ${more1} px${phone ? '; pinned right on a phone, the 1280 px case tests this' : ''})`);
        check(focus === 'plshuffle', `${at}: the focus stays on Shuffle (${focus})`);
        await page.screenshot({ path: path.join(SHOTS, `after-collection-song-removed-${tag}.png`) });
        noErrors(state, at);
        await context.close();
      }
      // An album page drawn while its link is being read, with one song; its second song comes on the next read
      {
        const at = `${at0} album still being read, its second song comes later`;
        const { page, context, state } = await open({ fixtures: { '/item/album/mb-read': { body: READING } } }, '/album/mb-read', '#iplay');
        const ids0 = await ids(page); const more0 = await leftOf(page, 'imore');
        check(ids0.includes('ishuffle'), `${at}: Shuffle shows while it is being read (${ids0.join(' ')})`);
        state.fixtures['/item/album/mb-read'] = { body: { ...READING, reading: false, songs: [row(1, 'Journey Through Time'), row(2, 'Road Home')] } };
        const came = await page.waitForFunction(() => document.querySelectorAll('#isongs .srow').length === 2, null, { timeout: 9000 }).then(() => true, () => false);
        await page.waitForTimeout(300);
        const ids1 = await ids(page); const more1 = await leftOf(page, 'imore');
        check(came && ids1.includes('ishuffle') && Math.abs(more1 - more0) < 1, `${at}: Shuffle stays, ⋯ where it was (${ids0.join(' ')} → ${ids1.join(' ')}; ⋯ ${more0} → ${more1} px${came ? '' : '; the second song never came'}${phone ? '; ⋯ is pinned right on a phone, the 1280 px case tests where it is' : ''})`);
        if (phone) await page.screenshot({ path: path.join(SHOTS, `after-album-read-${tag}.png`) });
        noErrors(state, at);
        await context.close();
      }
      // A Smart collection's Play and Shuffle spin while the music starts
      for (const id of ['smplay', 'smshuffle']) {
        const at = `${at0} Smart collection ${id === 'smplay' ? 'Play' : 'Shuffle'}`;
        const { page, context, state } = await open({ tracks: [fx.track, fx.track2], fixtures: { '/smart/s1/tracks': { body: SMART }, '/library/tracks/2': { body: fx.track2 } } }, '/smart/s1', '#smplay');
        check(await spins(page, `#${id}`), `${at}: spins while the music starts`);
        if (id === 'smplay' && phone) await page.screenshot({ path: path.join(SHOTS, `after-smart-play-${tag}.png`) });
        noErrors(state, at);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
