// A person's shared collections, on their page (Collections they share) and on their Shared by list, are the
// same cover tiles with ▶ as on a tag page and Following: ▶ plays the collection in one tap without leaving the
// page, a tap on the tile (or Enter) opens it. Phone 360/412 (and the Android app), desktop 1280.
// Real candidate assets, isolated responses: node tools/ui-person-shared-tiles.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'person-shared-tiles-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const until = (page, fn, arg, ms = 5000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);

const PK = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const SH = '0035WKVKQDHSM';
const SH2 = '0035WKVKQDHSN';
const fixtures = {
  [`/profiles/${PK}`]: { body: { id: PK, name: 'Ada', avatar: null, you: false, following: false, follow_known: true, known: true, followers: 3, following_count: 2, links: [], tags: [], tagged: [] } },
  [`/shared/${PK}/playlists`]: { body: [
    { id: SH, name: 'Night Tapes', items: 1, description: 'Late night' },
    { id: SH2, name: 'Morning Walks With A Rather Long Name', items: 4 },
  ] },
  [`/shared/${PK}/playlists/${SH}`]: { body: { summary: { id: SH, name: 'Night Tapes', link: `pubky://${PK}/pub/social/v1/posts/${SH}` }, entries: [{ kind: 'track', uri: fx.SONG }], play_from: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] } } },
};

const PAGES = [
  { what: 'person page', url: `/person/${PK}`, attr: 'data-pshared', scope: '#pshared' },
  { what: 'Shared by list', url: `/shared/${PK}`, attr: 'data-shpl', scope: '#main' },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { at: '360', width: 360, height: 740, mobile: true },
      { at: '412-android', width: 412, height: 915, mobile: true, android: true },
      { at: '1280', width: 1280, height: 900, mobile: false },
    ]) {
      for (const pg of PAGES) {
        const tag = `${cfg.at} ${pg.what}`;
        const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.mobile, fixtures, tracks: [fx.track] });
        try {
          if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
          await page.setViewportSize({ width: cfg.width, height: cfg.height });
          await fx.go(page, pg.url);
          const drawn = await until(page, (s) => document.querySelectorAll(s).length === 2, `${pg.scope} [${pg.attr}]`, 10000);
          check(drawn, `${tag}: both shared collections are drawn`);
          if (!drawn) continue;
          const look = await page.evaluate(([scope, attr]) => {
            const tiles = [...document.querySelectorAll(`${scope} [${attr}]`)];
            const t = tiles[0]; const play = t.querySelector('[data-shtplay]');
            const pr = play ? play.getBoundingClientRect() : null;
            return {
              tiles: tiles.every((e) => e.classList.contains('tile') && !!e.closest('.grid')),
              art: tiles.every((e) => !!e.querySelector('.art')),
              name: t.querySelector('.t') ? t.querySelector('.t').textContent : null,
              label: t.getAttribute('aria-label'), tab: t.getAttribute('tabindex'), role: t.getAttribute('role'),
              play: !!play, playLabel: play && play.getAttribute('aria-label'), pw: pr ? pr.width : 0, ph: pr ? pr.height : 0,
              playVisible: !!play && getComputedStyle(play).opacity === '1',
              ov: document.documentElement.scrollWidth - innerWidth,
            };
          }, [pg.scope, pg.attr]);
          check(look.tiles && look.art, `${tag}: shared collections are cover tiles in a grid, as on a tag page and Following`);
          check(look.name === 'Night Tapes' && /^Night Tapes, 1 item · Late night$/.test(look.label || '') && look.tab === '0' && look.role === 'button', `${tag}: the tile names the collection and its count, and is a focusable button (${look.label})`);
          check(look.play && look.playLabel === 'Play Night Tapes', `${tag}: the tile has its own ▶ (${look.playLabel})`);
          if (cfg.mobile) check(look.pw >= 44 && look.ph >= 44 && look.playVisible, `${tag}: ▶ is a visible 44 px target on a phone (${look.pw}x${look.ph})`);
          check(look.ov <= 0, `${tag}: no sideways scroll (${look.ov})`);
          await page.screenshot({ path: path.join(SHOTS, `${cfg.at}-${pg.attr}.png`) });
          if (!look.play) continue; // (no ▶ to press: said above)

          // ▶ plays the collection here, without opening it
          const hits0 = state.hits.length;
          const play = page.locator(`${pg.scope} [${pg.attr}="${SH}"] [data-shtplay]`);
          if (cfg.mobile) await play.tap(); else { await page.locator(`${pg.scope} [${pg.attr}="${SH}"]`).hover(); await play.click(); }
          const playing = await until(page, (title) => (document.querySelector('#np')?.innerText || '').includes(title), fx.track.title);
          const fetched = state.hits.slice(hits0).some((h) => h.m === 'GET' && h.v === `/shared/${PK}/playlists/${SH}`);
          check(playing && fetched && new URL(page.url()).pathname === pg.url, `${tag}: ▶ plays the shared collection in one tap and stays on the page (playing=${playing}, read=${fetched}, at ${new URL(page.url()).pathname})`);

          // Enter on ▶ plays too; Enter on the tile opens it
          if (!cfg.mobile) {
            const hits1 = state.hits.length;
            await play.focus(); await page.keyboard.press('Enter');
            const read = () => state.hits.slice(hits1).some((h) => h.m === 'GET' && h.v === `/shared/${PK}/playlists/${SH}`);
            for (let i = 0; i < 50 && !read(); i++) await page.waitForTimeout(100);
            check(read() && new URL(page.url()).pathname === pg.url, `${tag}: Enter on ▶ plays without leaving the page`);
            await page.locator(`${pg.scope} [${pg.attr}="${SH}"]`).focus();
            await page.keyboard.press('Enter');
            check(await until(page, (u) => location.pathname === u, `/shared/${PK}/${SH}`), `${tag}: Enter on the tile opens the shared collection`);
          } else {
            await page.locator(`${pg.scope} [${pg.attr}="${SH}"] .t`).tap();
            check(await until(page, (u) => location.pathname === u, `/shared/${PK}/${SH}`), `${tag}: a tap on the tile opens the shared collection`);
          }
          check(!state.errors.length, `${tag}: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
