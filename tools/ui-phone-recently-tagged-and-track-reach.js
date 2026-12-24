// Person Recently tagged fallback art & keyboard activation + Layout > Phone track row action reach:
//   1. Person page Recently tagged ([data-ptagged]): when an item's image fails to load (404), it
//      shows an initials monogram inside .thumbwrap (round for artists) rather than a 44x44 px blank
//      hole from data-err="hide"; loaded images show .loaded, missing images keep the Pubky badge,
//      and rows carry tabindex="0" role="button" and open on Enter.
//   2. Layout > Phone (fine pointer, 800/650 px) on Bookmarks and Songs: .track .row-actions
//      .icon-btn keeps its full 52x52 px (-6 px) ::before reach without being overridden to 44x48 px.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-recently-tagged-and-track-reach.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || '/tmp/phone-recently-tagged-and-track-reach-shots');
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
// (Android WebView's text zoom; the page has no rem sizes a root font size would change)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(40); } };

const PID = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const COVER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#3a6"/></svg>';

const personFixtures = {
  [`/profiles/${PID}`]: {
    body: {
      id: PID,
      name: 'Ada Lovelace',
      known: true,
      you: false,
      following: false,
      followed_by: false,
      followers: 14,
      following_count: 5,
      bio: 'Mathematician and music collector.',
      profile_url: `https://pubky.app/profile/${PID}`,
      links: [],
      tags: [['chill', 6]],
      tagged: [
        { kind: 'song', id: 'lib-1', title: 'Journey Through Time', subtitle: 'Sefa, Dr. Peacock', image: '/v1/library/albums/7/cover' },
        { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: null, image: '/v1/library/albums/99/cover' },
        { kind: 'album', id: 'lib-7', title: 'Loaded Album', subtitle: 'Sefa', image: '/v1/library/albums/77/cover' },
        { kind: 'song', id: 'lib-1', title: 'No Art Song', subtitle: 'Dr. Peacock', image: null },
      ],
    },
  },
  [`/shared/${PID}/playlists`]: { body: [] },
};

const track2 = {
  ...fx.track,
  id: 2,
  title: 'Road Home',
  track_no: 2,
  mbid: fx.SONG2.split('/').pop(),
  canonical_uri: fx.SONG2,
};

async function measureBtnReach(page, sel) {
  return page.evaluate((selector) => {
    const b = document.querySelector(selector);
    if (!b) return null;
    b.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = b.getBoundingClientRect();
    const bef = getComputedStyle(b, '::before');
    const bw = parseFloat(bef.width);
    const bh = parseFloat(bef.height);
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hit = (dx, dy) => {
      const el = document.elementFromPoint(cx + dx, cy + dy);
      return !!el && (el === b || b.contains(el));
    };
    return {
      rw: r.width,
      rh: r.height,
      bw,
      bh,
      inset: `${bef.top}/${bef.right}/${bef.bottom}/${bef.left}`,
      cornersOk: hit(-24, -24) && hit(24, -24) && hit(-24, 24) && hit(24, 24),
    };
  }, sel);
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. Person Recently tagged across phone widths, zoom, Android stub, Layout > Phone, and desktop
    const personCfgs = [
      { name: '320-phone', width: 320, mobile: true, zoom: 1, android: false, layoutPhone: false },
      { name: '360-phone', width: 360, mobile: true, zoom: 1, android: false, layoutPhone: false },
      { name: '360-z200', width: 360, mobile: true, zoom: 2, android: false, layoutPhone: false },
      { name: '412-android', width: 412, mobile: true, zoom: 1, android: true, layoutPhone: false },
      { name: '800-layout-phone', width: 800, mobile: false, zoom: 1, android: false, layoutPhone: true },
      { name: '1280-desktop', width: 1280, mobile: false, zoom: 1, android: false, layoutPhone: false },
    ];

    for (const cfg of personCfgs) {
      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: cfg.mobile,
        fixtures: personFixtures,
      });
      try {
        if (cfg.android) {
          await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '1.0.0' }; });
        }
        if (cfg.layoutPhone) {
          await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        }
        await page.route('**/v1/library/albums/77/cover*', (r) => r.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          body: COVER_SVG,
        }));

        await fx.go(page, `/person/${PID}`);
        await page.waitForSelector('[data-ptagged="0"]');
        if (cfg.zoom > 1) {
          const nameH = () => page.evaluate(() => document.querySelector('[data-ptagged="0"] .name').getBoundingClientRect().height);
          const h1 = await nameH();
          await textZoom(page, cfg.zoom);
          const grown = await until(async () => (await nameH()) >= h1 * 1.6, 3000);
          check(!!grown, `${cfg.name}: the text is really larger (${h1} -> ${await nameH()} px)`);
        }
        // Scroll Recently tagged into view so lazy images trigger and settle
        await page.locator('[data-ptagged="3"]').scrollIntoViewIfNeeded();
        await until(() => page.evaluate(() => {
          const r0 = document.querySelector('[data-ptagged="0"]');
          const r2 = document.querySelector('[data-ptagged="2"] img.thumb');
          const r1 = document.querySelector('[data-ptagged="1"]');
          return r0 && !r0.querySelector('img') && r1 && !r1.querySelector('img') && r2 && r2.classList.contains('loaded');
        }));

        const res = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const r0 = document.querySelector('[data-ptagged="0"]');
          const r1 = document.querySelector('[data-ptagged="1"]');
          const r2 = document.querySelector('[data-ptagged="2"]');
          const r3 = document.querySelector('[data-ptagged="3"]');
          const m0 = r0?.querySelector('.thumbwrap > .thumb.mono');
          const m1 = r1?.querySelector('.thumbwrap > .thumb.mono');
          const img2 = r2?.querySelector('.thumbwrap > img.thumb');
          const b3 = r3?.querySelector('.src-badge.ico');
          return {
            docOv: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            mainOv: m ? m.scrollWidth - m.clientWidth : 0,
            r0Tab: r0?.getAttribute('tabindex'),
            r0Role: r0?.getAttribute('role'),
            r0Img: !!r0?.querySelector('img'),
            m0Text: m0?.textContent?.trim(),
            m0Rect: m0 ? { w: Math.round(m0.getBoundingClientRect().width), h: Math.round(m0.getBoundingClientRect().height), vis: getComputedStyle(m0).visibility } : null,
            r1Img: !!r1?.querySelector('img'),
            m1Text: m1?.textContent?.trim(),
            m1Radius: m1 ? getComputedStyle(m1).borderRadius : null,
            img2Loaded: !!img2?.classList.contains('loaded'),
            img2Nw: img2?.naturalWidth || 0,
            b3Present: !!b3,
          };
        });

        check(res.docOv <= 0 && res.mainOv <= 0, `${cfg.name}: no horizontal overflow (doc ${res.docOv}, main ${res.mainOv})`);
        check(res.r0Tab === '0' && res.r0Role === 'button', `${cfg.name}: [data-ptagged] has tabindex="0" and role="button"`);
        check(!res.r0Img && res.m0Text === 'JT' && res.m0Rect && res.m0Rect.w === 44 && res.m0Rect.h === 44 && res.m0Rect.vis === 'visible',
          `${cfg.name}: broken song cover in Recently tagged falls back to 44x44 initials monogram (${JSON.stringify(res)})`);
        check(!res.r1Img && res.m1Text === 'S' && res.m1Radius === '50%',
          `${cfg.name}: broken artist cover falls back to round initials monogram (${res.m1Text}, ${res.m1Radius})`);
        check(res.img2Loaded && res.img2Nw > 0, `${cfg.name}: valid album cover loads inside thumbwrap (${res.img2Loaded}, nw=${res.img2Nw})`);
        check(res.b3Present, `${cfg.name}: item without image keeps Pubky badge`);

        if (cfg.name === '360-phone') {
          await page.screenshot({ path: path.join(SHOTS, 'after-360-person-recently-tagged.png') });
        }

        // Keyboard Enter on [data-ptagged="0"] opens /song/lib-1
        await page.focus('[data-ptagged="0"]');
        await page.keyboard.press('Enter');
        const navOk = await until(() => page.evaluate(() => location.pathname === '/song/lib-1'));
        check(!!navOk, `${cfg.name}: Enter on [data-ptagged] opens item page`);
        await fx.cleanCopy(page);
        check(!state.errors.length, `${cfg.name}: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 2. Layout > Phone (800, 650 fine pointer) & 360 coarse touch: .track .row-actions .icon-btn keeps 52x52 px (-6 px) reach
    for (const cfg of [
      { name: 'layout-phone-800', width: 800, mobile: false, layoutPhone: true },
      { name: 'layout-phone-650', width: 650, mobile: false, layoutPhone: true },
      { name: '360-phone', width: 360, mobile: true, layoutPhone: false },
    ]) {
      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: cfg.mobile,
        favs: [fx.SONG],
        tracks: [fx.track, track2],
      });
      try {
        if (cfg.layoutPhone) {
          await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        }
        await page.setViewportSize({ width: cfg.width, height: 740 });

        await fx.go(page, '/favourites');
        await page.waitForSelector('.tracks .track .row-actions [data-act="more"]');
        const favMore = await measureBtnReach(page, '.tracks .track .row-actions [data-act="more"]');
        check(!!favMore && favMore.bw >= 52 && favMore.bh >= 52 && favMore.cornersOk,
          `${cfg.name} Bookmarks More reach >= 52x52 (${JSON.stringify(favMore)})`);

        await fx.go(page, '/tracks');
        await page.waitForSelector('.tracks .track .row-actions [data-act="more"]');
        const trkMore = await measureBtnReach(page, '.tracks .track:nth-child(2) .row-actions [data-act="more"]');
        check(!!trkMore && trkMore.bw >= 52 && trkMore.bh >= 52 && trkMore.cornersOk,
          `${cfg.name} Songs More reach >= 52x52 (${JSON.stringify(trkMore)})`);

        check(!state.errors.length, `${cfg.name} tracks: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
