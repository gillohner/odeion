// On a phone, Search's Top result has its Play under its words, as an item page's top has. Beside
// the words, Play left the title 100-120 px at 360 px: a three-word song ("Journey Through Time")
// took three lines, a long title pushed Play out past the card's right edge, and one long word
// (no space to break at) ran off the screen. Now the title and
// its line have the card's width beside the cover. At 360 and 412 px (also in the Android app) and
// 1280 px, for a short, a three-word, a long title and one long word:
//   * phone: Play is under the words, lined up with them, inside the card, a 44 px target, still
//     the button named Play; the title has the whole width beside the 88 px cover (190 px or more
//     at 360); the three-word title takes at most two lines at 360 px and one at 412 px;
//   * phone: the cover stays an 88 px square, in the middle of the card's height; the long word
//     breaks inside the card;
//   * 1280 px: unchanged, Play beside the words on the cover's line;
//   * a tap (a click at 1280) on Play starts the song; no sideways scroll, no page errors.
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

const TITLES = { short: 'Journey', three: 'Journey Through Time', long: 'Bohemian Rhapsody (Remastered 2011) [Live at Wembley]', word: 'Supercalifragilisticexpialidocious' };

const read = (page) => page.evaluate(() => {
  const card = document.querySelector('#stop .toprow');
  if (!card) return null;
  const box = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
  const name = card.querySelector('.name.big'); const words = card.querySelector(':scope > .grow');
  const play = card.querySelector('[data-splaytop]'); const art = card.querySelector(':scope > .art');
  const cs = getComputedStyle(card);
  const lh = parseFloat(getComputedStyle(name).lineHeight);
  return {
    card: box(card), pad: [parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth), parseFloat(cs.paddingRight) + parseFloat(cs.borderRightWidth)], name: box(name), words: box(words), play: box(play), art: box(art),
    lines: Math.round(name.getBoundingClientRect().height / lh), nameScroll: name.scrollWidth,
    playName: play.textContent.trim(), playTag: play.tagName,
    over: document.documentElement.scrollWidth - innerWidth,
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const phone = w < 600;
      for (const [k, title] of Object.entries(TITLES)) {
        const at = `${w}${android ? ' android' : ''} ${k} title`;
        const track = { ...fx.track, title };
        const searchHits = [{ kind: 'song', id: 'lib-1', track_id: 1, title, subtitle: 'Sefa, Dr. Peacock', album: 'Journey', keys: ['track:1'], exact: true, sources: ['library'] }];
        const run = await fx.create(browser, w, { ...(phone ? { mobile: true, touch: true } : {}), tracks: [track], searchHits });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        const { page, context, state } = run;
        try {
          await fx.go(page, `/search?q=${encodeURIComponent(title)}`);
          await page.waitForSelector('#stop .toprow [data-splaytop]', { timeout: 6000 });
          await page.waitForTimeout(200);
          const r = await read(page);
          if (!r) { check(false, `${at}: the Top result is drawn`); continue; }
          await page.locator('#stop').screenshot({ path: path.join(SHOTS, `top-${k}-${w}${android ? '-android' : ''}.png`) });
          const px = (n) => Math.round(n);
          check(r.play.r <= r.card.r - r.pad[1] + 0.5 && r.play.l >= r.card.l, `${at}: Play is inside the card (Play ends at ${px(r.play.r)}, the card's inside ends at ${px(r.card.r - r.pad[1])})`);
          check(r.playTag === 'BUTTON' && r.playName === 'Play', `${at}: Play is still the button named Play (${r.playTag} ${JSON.stringify(r.playName)})`);
          if (phone) {
            check(r.play.t >= r.words.b - 0.5, `${at}: Play is under the words (Play's top ${px(r.play.t)}, the words end at ${px(r.words.b)})`);
            check(Math.abs(r.play.l - r.words.l) <= 0.5, `${at}: Play lines up with the words (${px(r.play.l)} vs ${px(r.words.l)})`);
            check(r.play.h >= 44 && r.play.w >= 44, `${at}: Play is a 44 px target (${px(r.play.w)}x${px(r.play.h)})`);
            const room = r.card.w - r.pad[0] - r.pad[1] - r.art.w - 16;
            check(r.name.w >= room - 1 && (w !== 360 || r.name.w >= 190), `${at}: the title has the width beside the cover (${px(r.name.w)} px of ${px(room)})`);
            if (k === 'three') check(r.lines <= (w === 360 ? 2 : 1), `${at}: "${title}" takes ${r.lines} line(s) (at most ${w === 360 ? 2 : 1})`);
            check(px(r.art.w) === 88 && px(r.art.h) === 88, `${at}: the cover is an 88 px square (${px(r.art.w)}x${px(r.art.h)})`);
            check(Math.abs((r.art.t + r.art.b) / 2 - (r.card.t + r.card.b) / 2) <= 1, `${at}: the cover sits in the middle of the card's height`);
            check(r.name.r <= r.card.r - r.pad[1] + 0.5 && r.nameScroll <= r.name.w + 0.5, `${at}: the title stays inside the card (its text ${px(r.nameScroll)} px wide in ${px(r.name.w)} px)`);
          } else {
            check(r.play.l >= r.words.r - 0.5 && r.play.t < r.art.b && r.play.b > r.art.t, `${at}: Play is beside the words, on the cover's line, as before`);
            check(px(r.card.h) <= 120, `${at}: the card stays one cover tall (${px(r.card.h)} px)`);
          }
          check(r.over <= 0, `${at}: no sideways scroll (${r.over})`);
          // Play starts the song
          if (phone) await page.locator('#stop [data-splaytop]').tap(); else await page.locator('#stop [data-splaytop]').click();
          const queued = () => page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((q) => q.title));
          for (let i = 0; i < 30 && !(await queued()).includes(title); i++) await page.waitForTimeout(100);
          check((await queued()).includes(title), `${at}: Play starts the song (${JSON.stringify(await queued())})`);
          check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
        } catch (e) { check(false, `${at}: ${String(e.message || e).split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
