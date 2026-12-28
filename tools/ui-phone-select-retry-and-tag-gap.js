// On a phone, Select (.section-head > .btn.selstart) keeps its 50 px height without an extra
// -8 px ::before reach spilling over Song 1's ⋯ in Bookmarks or #pfretry ("Try again") in a
// Collection, and .pfnote keeps room below a visible Select so both targets stay 44 px clear.
// Mixed result groups in #tagbody and .hbody (songs, album/artist tiles, links) keep 16 px apart.
// Real candidate assets, isolated responses: node tools/ui-phone-select-retry-and-tag-gap.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-select-retry-and-tag-gap-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, pct) => page.addStyleTag({ content: `html { text-size-adjust: ${pct}% !important; -webkit-text-size-adjust: ${pct}% !important; }` });

const fixtures = {
  '/playlists/c1': { body: fx.detail2 },
  '/playlists/c1/play-from': { status: 500, body: { error: 'Sources unavailable' } },
  '/library/tracks/2': { body: fx.track2 },
  '/favourites': { body: { uris: [fx.SONG, fx.SONG2], tracks: [fx.track, fx.track2], albums: [], artists: [], other: [] } },
  '/discover/explore/trending-songs': {
    body: {
      section: 'trending-songs',
      items: [
        { kind: 'track', title: 'Fresh Dub Song', artist: 'Sefa', uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111199' },
        { kind: 'album', title: 'Journey', artist: 'Sefa', page: '/album/lib-7' },
        { kind: 'other', title: 'Liner notes', site: 'example.com', uri: fx.LINK },
      ],
      tags: [],
    },
  },
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    const configs = [
      { label: '320-browser', width: 320, mobile: true, touch: true, android: false, zoom: 100 },
      { label: '360-browser', width: 360, mobile: true, touch: true, android: false, zoom: 100 },
      { label: '412-android', width: 412, mobile: true, touch: true, android: true, zoom: 100 },
      { label: '360-zoom170', width: 360, mobile: true, touch: true, android: true, zoom: 170 },
      { label: '800-layout-phone', width: 800, mobile: false, touch: false, android: false, forcePhone: true, zoom: 100 },
      { label: '1280-desktop', width: 1280, mobile: false, touch: false, android: false, zoom: 100 },
    ];
    for (const cfg of configs) {
      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, tracks: [fx.track, fx.track2], fixtures });
      try {
        if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (cfg.forcePhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await context.route('**/v1/home/tag?*', (r) => r.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({
            items: [
              { kind: 'track', title: fx.track.title, artist: 'Sefa', uri: fx.SONG, in_library: fx.track },
              { kind: 'album', title: 'Journey', artist: 'Sefa', page: '/album/lib-7' },
              { kind: 'other', title: 'Liner notes', site: 'example.com', uri: fx.LINK },
            ],
            tags: [['live', 4], ['ambient', 3]],
          }),
        }));

        // 1. Collection page: Select vs #pfretry
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#pfretry');
        if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
        await page.waitForTimeout(150);
        const pl = await page.evaluate(() => {
          const sel = document.querySelector('#plsongs [data-selstart]');
          const pfr = document.querySelector('#pfretry');
          const sr = sel.getBoundingClientRect();
          const pr = pfr.getBoundingClientRect();
          const cx = pr.left + pr.width / 2;
          const cy = pr.top + pr.height / 2;
          const pts = [[-21.5, 0], [21.5, 0], [0, -21.5], [0, 21.5]].map(([dx, dy]) => {
            const h = document.elementFromPoint(cx + dx, cy + dy);
            return !!h && (h === pfr || pfr.contains(h));
          });
          return {
            selW: sr.width, selH: sr.height, selBottom: sr.bottom, pfrTop: pr.top,
            gap: pr.top - sr.bottom, pts, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        if (cfg.width < 1280) {
          check(pl.selH >= 44 && pl.selW >= 44, `${cfg.label} /playlist/c1: Select stays >= 44x44 px (${pl.selW.toFixed(0)}x${pl.selH.toFixed(0)})`);
          check(pl.gap >= 8, `${cfg.label} /playlist/c1: .pfnote keeps gap below Select (${pl.gap.toFixed(1)} px)`);
          check(pl.pts.every(Boolean), `${cfg.label} /playlist/c1: all 4 edges of #pfretry 44x44 tap target hit #pfretry (${pl.pts.join(',')})`);
        } else {
          check(pl.selH < 40, `${cfg.label} /playlist/c1: desktop Select stays compact (${pl.selH.toFixed(0)} px)`);
        }
        check(pl.overflow <= 0, `${cfg.label} /playlist/c1: no horizontal overflow (${pl.overflow})`);
        await page.screenshot({ path: path.join(SHOTS, `${cfg.label}-playlist-pfretry.png`) });

        // 2. Bookmarks: Select does not steal Song 1's row or ⋯ top reach on phone
        if (cfg.width < 1280) {
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favsongs .track [data-act="more"]');
          if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
          await page.waitForTimeout(150);
          const fav = await page.evaluate(() => {
            const sel = document.querySelector('#favsongs [data-selstart]');
            const row = document.querySelector('#favsongs .track');
            const more = row.querySelector('[data-act="more"]');
            const sr = sel.getBoundingClientRect();
            const rr = row.getBoundingClientRect();
            const mr = more.getBoundingClientRect();
            const hitRow = document.elementFromPoint(mr.left + mr.width / 2, rr.top + 1.5);
            const hitMoreTop = document.elementFromPoint(mr.left + mr.width / 2, mr.top - 5);
            return {
              selH: sr.height,
              rowClear: row.contains(hitRow),
              moreTopHit: more.contains(hitMoreTop),
            };
          });
          check(fav.selH >= 44 && fav.rowClear && (!cfg.touch || fav.moreTopHit), `${cfg.label} /favourites: Select keeps >=44px and never steals Song 1 row or More top reach (${JSON.stringify(fav)})`);
        }

        // 3. Tag page and Home Discover: mixed groups keep >= 14 px vertical gap
        await fx.go(page, '/tag/electronic');
        await page.waitForSelector('#tagbody [data-hgrid] + .list');
        if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
        await page.waitForTimeout(150);
        const tagGap = await page.evaluate(() => {
          const l1 = document.querySelector('#tagbody > .list');
          const g = document.querySelector('#tagbody > [data-hgrid]');
          const l2 = document.querySelector('#tagbody > [data-hgrid] + .list');
          return {
            g1: g.getBoundingClientRect().top - l1.getBoundingClientRect().bottom,
            g2: l2.getBoundingClientRect().top - g.getBoundingClientRect().bottom,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        check(tagGap.g1 >= 14 && tagGap.g2 >= 14, `${cfg.label} /tag/electronic: mixed result groups keep vertical gap (${tagGap.g1.toFixed(0)} px, ${tagGap.g2.toFixed(0)} px)`);
        check(tagGap.overflow <= 0, `${cfg.label} /tag/electronic: no horizontal overflow`);
        await page.screenshot({ path: path.join(SHOTS, `${cfg.label}-tag-gap.png`) });

        await fx.go(page, '/search');
        await page.waitForSelector('#ex-trending-songs .hbody [data-hgrid] + .list');
        if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
        const homeGap = await page.evaluate(() => {
          const l1 = document.querySelector('#ex-trending-songs .hbody > .list');
          const g = document.querySelector('#ex-trending-songs .hbody > [data-hgrid]');
          const l2 = document.querySelector('#ex-trending-songs .hbody > [data-hgrid] + .list');
          return {
            g1: g.getBoundingClientRect().top - l1.getBoundingClientRect().bottom,
            g2: l2.getBoundingClientRect().top - g.getBoundingClientRect().bottom,
          };
        });
        check(homeGap.g1 >= 14 && homeGap.g2 >= 14, `${cfg.label} / Discover: mixed Discover groups keep vertical gap (${homeGap.g1.toFixed(0)} px, ${homeGap.g2.toFixed(0)} px)`);

        await fx.go(page, '/home/trending-songs');
        await page.waitForSelector('#hsfull [data-hgrid] + .list');
        if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
        await page.waitForTimeout(100);
        const fullGap = await page.evaluate(() => {
          const l1 = document.querySelector('#hsfull > .list');
          const g = document.querySelector('#hsfull > [data-hgrid]');
          const l2 = document.querySelector('#hsfull > [data-hgrid] + .list');
          return {
            g1: g.getBoundingClientRect().top - l1.getBoundingClientRect().bottom,
            g2: l2.getBoundingClientRect().top - g.getBoundingClientRect().bottom,
          };
        });
        check(fullGap.g1 >= 14 && fullGap.g2 >= 14, `${cfg.label} /home/trending-songs: mixed See all groups keep vertical gap (${fullGap.g1.toFixed(0)} px, ${fullGap.g2.toFixed(0)} px)`);

        check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
