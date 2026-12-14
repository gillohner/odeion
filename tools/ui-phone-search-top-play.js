// On a phone, Search's Top result has its Play under its words, as an item page's top has. Beside
// the words, Play left the title 100-120 px at 360 px: a three-word song ("Journey Through Time")
// took three lines, a long title pushed Play out past the card's right edge, and one long word
// (no space to break at) ran off the screen. Now the title and
// its line have the card's width beside the cover. At 320, 360 and 412 px (also in the Android app, and at
// 200 % Android text size), the Desktop layout picked on a 500 px window and 1280 px, for a song, an album
// and an artist (the album and artist with an "Also on …" line under their words), each with a short, a
// three-word, a long title and one long word:
//   * phone: Play is under the words, lined up with them, inside the card, a 44 px target, still
//     the button named Play; the title has the whole width beside the 88 px cover (190 px or more
//     at 360); the three-word title takes at most two lines at 360 px and one at 412 px;
//   * phone: the cover stays an 88 px square, in the middle of the card's height; the long word
//     breaks inside the card;
//   * every layout: the "Also on …" line stays inside the card, under the words;
//   * Desktop layout (500 and 1280 px): Play beside the words on the cover's line, inside the card even
//     for one long word on a 500 px window (it pushed Play past the card's edge); at 1280 the card stays
//     one cover tall;
//   * a tap (a click on the Desktop layout) on Play starts the song, the album or the artist's songs;
//     no sideways scroll, no page errors.
// Real candidate assets, isolated responses: node tools/ui-phone-search-top-play.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-search-top-play-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const ALSO = ['Spotify', 'TIDAL', 'Deezer', 'YouTube'];
const TITLES = { short: 'Journey', three: 'Journey Through Time', long: 'Bohemian Rhapsody (Remastered 2011) [Live at Wembley]', word: 'Supercalifragilisticexpialidocious' };

const read = (page) => page.evaluate(() => {
  const card = document.querySelector('#stop .toprow');
  if (!card) return null;
  const box = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
  const name = card.querySelector('.name.big'); const words = card.querySelector(':scope > .grow');
  const play = card.querySelector('[data-splaytop]'); const art = card.querySelector(':scope > .art'); const also = card.querySelector('#stopalso');
  const cs = getComputedStyle(card);
  const lh = parseFloat(getComputedStyle(name).lineHeight);
  return {
    also: also && { ...box(also), text: also.textContent.trim(), scroll: also.scrollWidth },
    card: box(card), pad: [parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth), parseFloat(cs.paddingRight) + parseFloat(cs.borderRightWidth)], name: box(name), words: box(words), play: box(play), art: box(art),
    lines: Math.round(name.getBoundingClientRect().height / lh), nameScroll: name.scrollWidth, fs: parseFloat(getComputedStyle(name).fontSize),
    playName: play.textContent.trim(), playTag: play.tagName,
    over: document.documentElement.scrollWidth - innerWidth,
  };
});

(async () => {
  const browser = await chromium.launch();
  const zoomed = await chromium.launch({ args: ZOOM_ARGS });
  const baseFs = {}; // (the title's font size at 412 px, for the 200 % text size run there)
  try {
    // [width, Android app, Desktop layout picked in Settings, Android text size]
    for (const [w, android, desktopLayout, zoom] of [[320, false], [360, false], [412, false], [360, true], [412, true, false, 2], [500, false, true], [1280, false]]) {
      const phone = w < 600 && !desktopLayout;
      for (const kind of ['song', 'album', 'artist']) for (const [k, title] of Object.entries(TITLES)) {
        const tag = `${w}${android ? '-android' : ''}${desktopLayout ? '-desktop' : ''}${zoom ? `-zoom${zoom * 100}` : ''}`;
        const at = `${tag.replace(/-/g, ' ')} ${kind} ${k} title`;
        // (an album or artist hit names the album or the artist; Play plays its songs, here the one song)
        const track = { ...fx.track, ...(kind === 'song' ? { title } : kind === 'album' ? { album: { ...fx.track.album, title } } : { artists: [{ ...fx.artists[0], name: title }, ...fx.artists.slice(1)] }) };
        const hit = {
          song: { kind: 'song', id: 'lib-1', track_id: 1, title, subtitle: 'Sefa, Dr. Peacock', album: 'Journey', keys: ['track:1'] },
          album: { kind: 'album', id: `lib-${fx.track.album.id}`, title, subtitle: 'Sefa', keys: [`album:${fx.track.album.id}`], also: ALSO },
          artist: { kind: 'artist', id: `lib-${fx.artists[0].id}`, title, subtitle: '', keys: [`artist:${fx.artists[0].id}`], also: ALSO },
        }[kind];
        const searchHits = [{ ...hit, exact: true, sources: ['library'] }];
        const run = await fx.create(zoom ? zoomed : browser, w, { ...(phone ? { mobile: true, touch: true } : {}), tracks: [track], searchHits });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        if (desktopLayout) await run.context.addInitScript(() => { localStorage.setItem('pm.layout', 'desktop'); });
        const { page, context, state } = run;
        try {
          await fx.go(page, `/search?q=${encodeURIComponent(title)}`);
          if (zoom) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${zoom * 100}%; text-size-adjust: ${zoom * 100}%; }` });
          await page.waitForSelector('#stop .toprow [data-splaytop]', { timeout: 6000 });
          await page.waitForTimeout(200);
          const r = await read(page);
          if (!r) { check(false, `${at}: the Top result is drawn`); continue; }
          const shell = await page.evaluate(() => document.documentElement.dataset.shell);
          if (shell !== (phone ? 'phone' : 'desktop')) { check(false, `${at}: the ${phone ? 'phone' : 'desktop'} layout is drawn (${shell})`); continue; }
          await page.locator('#stop').screenshot({ path: path.join(SHOTS, `top-${kind}-${k}-${tag}.png`) });
          const px = (n) => Math.round(n);
          if (w === 412 && !zoom) baseFs[`${kind} ${k}`] = r.fs;
          if (zoom) check(r.fs >= baseFs[`${kind} ${k}`] * zoom * 0.95, `${at}: the larger text size is in effect (title ${r.fs} px, ${baseFs[`${kind} ${k}`]} px at 100 %)`);
          check(r.play.r <= r.card.r - r.pad[1] + 0.5 && r.play.l >= r.card.l, `${at}: Play is inside the card (Play ends at ${px(r.play.r)}, the card's inside ends at ${px(r.card.r - r.pad[1])})`);
          check(r.playTag === 'BUTTON' && r.playName === 'Play', `${at}: Play is still the button named Play (${r.playTag} ${JSON.stringify(r.playName)})`);
          if (phone) {
            check(r.play.t >= r.words.b - 0.5, `${at}: Play is under the words (Play's top ${px(r.play.t)}, the words end at ${px(r.words.b)})`);
            check(Math.abs(r.play.l - r.words.l) <= 0.5, `${at}: Play lines up with the words (${px(r.play.l)} vs ${px(r.words.l)})`);
            check(r.play.h >= 44 && r.play.w >= 44, `${at}: Play is a 44 px target (${px(r.play.w)}x${px(r.play.h)})`);
            const room = r.card.w - r.pad[0] - r.pad[1] - r.art.w - 16;
            check(r.name.w >= room - 1 && (w !== 360 || r.name.w >= 190), `${at}: the title has the width beside the cover (${px(r.name.w)} px of ${px(room)})`);
            if (k === 'three' && !zoom) check(r.lines <= (w < 412 ? 2 : 1), `${at}: "${title}" takes ${r.lines} line(s) (at most ${w < 412 ? 2 : 1})`);
            check(px(r.art.w) === 88 && px(r.art.h) === 88, `${at}: the cover is an 88 px square (${px(r.art.w)}x${px(r.art.h)})`);
            check(Math.abs((r.art.t + r.art.b) / 2 - (r.card.t + r.card.b) / 2) <= 1, `${at}: the cover sits in the middle of the card's height`);
            check(r.name.r <= r.card.r - r.pad[1] + 0.5 && r.nameScroll <= r.name.w + 0.5, `${at}: the title stays inside the card (its text ${px(r.nameScroll)} px wide in ${px(r.name.w)} px)`);
          } else {
            check(r.play.l >= r.words.r - 0.5 && r.play.t < r.art.b && r.play.b > r.art.t, `${at}: Play is beside the words, on the cover's line, as before`);
            if (w >= 1280) check(px(r.card.h) <= 120, `${at}: the card stays one cover tall (${px(r.card.h)} px)`);
            check(r.name.r <= r.play.l + 0.5 && r.nameScroll <= r.name.w + 0.5, `${at}: the title stays beside Play, inside its place (its text ${px(r.nameScroll)} px wide in ${px(r.name.w)} px)`);
          }
          if (kind !== 'song') {
            check(!!r.also && r.also.text === `Also on ${ALSO.join(' · ')}`, `${at}: the "Also on" line shows (${r.also && JSON.stringify(r.also.text)})`);
            if (r.also) check(r.also.t >= r.name.b - 0.5 && r.also.l >= r.card.l + r.pad[0] - 0.5 && r.also.r <= r.card.r - r.pad[1] + 0.5 && r.also.scroll <= r.also.w + 0.5 && (phone ? r.also.b <= r.play.t + 0.5 : r.also.r <= r.play.l + 0.5), `${at}: the "Also on" line stays inside the card, under the title, clear of Play (${px(r.also.l)}-${px(r.also.r)} of ${px(r.card.l)}-${px(r.card.r)}, text ${px(r.also.scroll)} in ${px(r.also.w)})`);
          }
          check(r.over <= 0, `${at}: no sideways scroll (${r.over})`);
          // Play starts the song
          if (phone) await page.locator('#stop [data-splaytop]').tap(); else await page.locator('#stop [data-splaytop]').click();
          const queued = () => page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((q) => q.title));
          const song = track.title;
          for (let i = 0; i < 30 && !(await queued()).includes(song); i++) await page.waitForTimeout(100);
          check((await queued()).includes(song), `${at}: Play starts ${kind === 'song' ? 'the song' : `the ${kind}'s songs`} (${JSON.stringify(await queued())})`);
          check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
        } catch (e) { check(false, `${at}: ${String(e.message || e).split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); await zoomed.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
