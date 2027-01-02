// Person Recently tagged fallback art & keyboard activation + Layout > Phone track row action reach:
//   1. Person page Recently tagged: when an item's image fails to load (404), it shows an initials
//      monogram inside .thumbwrap (round for artists) rather than a 44x44 px blank hole from
//      data-err="hide"; loaded images show .loaded. The songs are song rows ([data-srow], a song
//      without art gets its monogram as on any song row); the other rows ([data-ptagged]) show a
//      kind-appropriate fallback when they have no image (initials monogram for albums/artists,
//      no stray Pubky badge), carry tabindex="0" role="button" and open on Enter.
//   2. Layout > Phone (fine pointer, 800/650 px) on Bookmarks and Songs: .track .row-actions
//      .icon-btn keeps its full 52x52 px (-6 px) ::before reach without being overridden to 44x48 px.
//   3. Song page source line (.srcline): the · separator stays on the same line as [data-srcmore]
//      inside .srcmore-wrap instead of dangling alone on line 1 at 360 px, and expands .srcrest cleanly.
//   4. Person Recently tagged routes shared collections, uri/page songs (song rows whose titles link to
//      /song/mb-…), podcast/concert labels, and external links cleanly instead of /song/undefined;
//      Follow uses shortKey fallback.
//   5. Coarse-pointer tablet (>= 600 px) wrapped .chips keep inset: -4px reach without row overlap,
//      and .list .list-row.kfocus shares outline-offset: -2px and rounded end corners.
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
        { kind: 'album', id: 'lib-8', title: 'No Art Album', subtitle: 'Sefa', image: null },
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
        await page.waitForSelector('[data-ptagged="4"]');
        if (cfg.zoom > 1) {
          const nameH = () => page.evaluate(() => document.querySelector('[data-ptagged="1"] .name').getBoundingClientRect().height);
          const h1 = await nameH();
          await textZoom(page, cfg.zoom);
          const grown = await until(async () => (await nameH()) >= h1 * 1.6, 3000);
          check(!!grown, `${cfg.name}: the text is really larger (${h1} -> ${await nameH()} px)`);
        }
        // Scroll Recently tagged into view so lazy images trigger and settle
        await page.locator('[data-ptagged="4"]').scrollIntoViewIfNeeded();
        await until(() => page.evaluate(() => {
          const r0 = document.querySelector('#ptaggedSec [data-srow="0"]');
          const r2 = document.querySelector('[data-ptagged="2"] img.thumb');
          const r1 = document.querySelector('[data-ptagged="1"]');
          return r0 && !r0.querySelector('img') && r1 && !r1.querySelector('img') && r2 && r2.classList.contains('loaded');
        }));

        const res = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const r0 = document.querySelector('#ptaggedSec [data-srow="0"]');
          const r1 = document.querySelector('[data-ptagged="1"]');
          const r2 = document.querySelector('[data-ptagged="2"]');
          const r3 = document.querySelector('#ptaggedSec [data-srow="1"]');
          const r4 = document.querySelector('[data-ptagged="4"]');
          const m0 = r0?.querySelector('.thumbwrap > .thumb.mono');
          const m1 = r1?.querySelector('.thumbwrap > .thumb.mono');
          const img2 = r2?.querySelector('.thumbwrap > img.thumb');
          const m3 = r3?.querySelector('.thumbwrap > .thumb.mono');
          const m4 = r4?.querySelector('.thumbwrap > .thumb.mono');
          const b4 = r4?.querySelector('.src-badge.ico');
          return {
            docOv: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            mainOv: m ? m.scrollWidth - m.clientWidth : 0,
            r1Tab: r1?.getAttribute('tabindex'),
            r1Role: r1?.getAttribute('role'),
            r0Img: !!r0?.querySelector('img'),
            m0Text: m0?.textContent?.trim(),
            m0Rect: m0 ? { w: Math.round(m0.getBoundingClientRect().width), h: Math.round(m0.getBoundingClientRect().height), vis: getComputedStyle(m0).visibility } : null,
            r1Img: !!r1?.querySelector('img'),
            m1Text: m1?.textContent?.trim(),
            m1Radius: m1 ? getComputedStyle(m1).borderRadius : null,
            img2Loaded: !!img2?.classList.contains('loaded'),
            img2Nw: img2?.naturalWidth || 0,
            m3Text: m3?.textContent?.trim(),
            r3Img: !!r3?.querySelector('img'),
            r4Img: !!r4?.querySelector('img'),
            m4Text: m4?.textContent?.trim(),
            m4Rect: m4 ? { w: Math.round(m4.getBoundingClientRect().width), h: Math.round(m4.getBoundingClientRect().height), vis: getComputedStyle(m4).visibility } : null,
            m4Radius: m4 ? getComputedStyle(m4).borderRadius : null,
            b4Present: !!b4,
          };
        });

        check(res.docOv <= 0 && res.mainOv <= 0, `${cfg.name}: no horizontal overflow (doc ${res.docOv}, main ${res.mainOv})`);
        check(res.r1Tab === '0' && res.r1Role === 'button', `${cfg.name}: [data-ptagged] has tabindex="0" and role="button"`);
        check(!res.r0Img && res.m0Text === 'JT' && res.m0Rect && res.m0Rect.w >= 32 && res.m0Rect.w === res.m0Rect.h && res.m0Rect.vis === 'visible',
          `${cfg.name}: broken song cover in Recently tagged falls back to a square initials monogram, a song row's cover size (${JSON.stringify(res)})`);
        check(!res.r1Img && res.m1Text === 'S' && res.m1Radius === '50%',
          `${cfg.name}: broken artist cover falls back to round initials monogram (${res.m1Text}, ${res.m1Radius})`);
        check(res.img2Loaded && res.img2Nw > 0, `${cfg.name}: valid album cover loads inside thumbwrap (${res.img2Loaded}, nw=${res.img2Nw})`);
        check(!res.r3Img && res.m3Text === 'NA', `${cfg.name}: song row without art shows its initials monogram (${res.m3Text})`);
        check(!res.r4Img && !res.b4Present && res.m4Text === 'NA' && res.m4Rect && res.m4Rect.w >= 32 && res.m4Rect.w === res.m4Rect.h && res.m4Radius !== '50%' && res.m4Rect.vis === 'visible',
          `${cfg.name}: album without image shows square initials monogram without Pubky badge (${JSON.stringify({ r4Img: res.r4Img, b4Present: res.b4Present, m4Text: res.m4Text, m4Rect: res.m4Rect, m4Radius: res.m4Radius })})`);

        if (cfg.name === '360-phone') {
          await page.screenshot({ path: path.join(SHOTS, 'after-360-person-recently-tagged.png') });
        }

        // Keyboard Enter on [data-ptagged="2"] opens /album/lib-7
        await page.focus('[data-ptagged="2"]');
        await page.keyboard.press('Enter');
        const navOk = await until(() => page.evaluate(() => location.pathname === '/album/lib-7'));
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

    // 3. Song page source line .srcmore-wrap keeps middot with [data-srcmore] at 360 px
    {
      const srcFixtures = {
        '/sources': {
          body: [
            { id: 'tidal', name: 'TIDAL', connected: true, configured: true, healthy: false },
            { id: 'qobuz', name: 'Qobuz', connected: true, configured: true, healthy: false },
          ],
        },
        '/play-order': { body: { order: ['library', 'tidal', 'qobuz'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: false }, { id: 'qobuz', name: 'Qobuz', connected: false }] } },
        '/item/song/lib-1': {
          body: {
            ...fx.itemPage('song', 'lib-1', [fx.track]),
            also_on: [
              { source: 'tidal', id: 't-1', label: 'The Internet Archive — Live Music Archive', page: '/song/tidal-1', uri: fx.SONG, url: 'https://tidal.com/browse/track/1' },
              { source: 'qobuz', id: 'q-1', label: 'Qobuz', page: '/song/qobuz-1', url: 'https://play.qobuz.com/track/1' },
            ],
          },
        },
        '/item/song/lib-1/extras': { body: { related: [], concerts: [], similar: [], collections: { count: 0, items: [] } } },
        '/tags': { body: { tags: [], uri: fx.SONG } },
        '/discover/uri': { body: { uri: fx.SONG, indexed: true, taggers: 0, tags: [], faces: {} } },
        '/comments': { body: { comments: [], indexed: true } },
        '/reviews': { body: { reviews: [] } },
      };
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, fixtures: srcFixtures });
      try {
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#ialso .srcmore');
        const beforeExp = await page.evaluate(() => {
          const wrap = document.querySelector('#ialso .srcmore-wrap');
          const dot = wrap?.querySelector(':scope > .muted');
          const btn = wrap?.querySelector(':scope > [data-srcmore]');
          if (!wrap || !dot || !btn) return null;
          const dr = dot.getBoundingClientRect();
          const br = btn.getBoundingClientRect();
          return {
            sameLine: Math.abs((dr.top + dr.height / 2) - (br.top + br.height / 2)) <= 6,
            leftOfBtn: dr.right <= br.left + 1,
            bh: Math.round(br.height),
          };
        });
        check(!!beforeExp && beforeExp.sameLine && beforeExp.leftOfBtn,
          `360-phone .srcline: middot stays on same line as [data-srcmore] (${JSON.stringify(beforeExp)})`);
        await page.screenshot({ path: path.join(SHOTS, 'after-360-srcline-before.png') });
        await page.click('#ialso .srcmore');
        await page.waitForFunction(() => !document.querySelector('#ialso [data-srcmore]') && !document.querySelector('#ialso .srcrest')?.hidden);
        const afterExp = await page.evaluate(() => {
          const dot = document.querySelector('#ialso .srcrest .srcmore-wrap > .muted');
          const firstSrc = document.querySelector('#ialso .srcrest .src');
          const lead = firstSrc?.querySelector('.lnk, span');
          if (!dot || !firstSrc || !lead) return null;
          const dr = dot.getBoundingClientRect();
          const lr = lead.getBoundingClientRect();
          return {
            sameLine: Math.abs((dr.top + dr.height / 2) - (lr.top + lr.height / 2)) <= 8,
            leftOfSrc: dr.right <= lr.left + 1,
            alsoVisible: document.querySelectorAll('#ialso .srcrest .src').length,
            docOv: document.documentElement.scrollWidth - window.innerWidth,
            mainOv: (document.getElementById('main')?.scrollWidth || 0) - (document.getElementById('main')?.clientWidth || 0),
          };
        });
        check(!!afterExp && afterExp.sameLine && afterExp.leftOfSrc && afterExp.alsoVisible === 2 && afterExp.docOv <= 0 && afterExp.mainOv <= 0,
          `360-phone .srcline: expanded middot stays on same line without overflow (${JSON.stringify(afterExp)})`);
        await page.screenshot({ path: path.join(SHOTS, 'after-360-srcline-wrap.png') });
        await page.setViewportSize({ width: 320, height: 640 });
        await textZoom(page, 2);
        await sleep(60);
        const z200Ov = await page.evaluate(() => ({
          docOv: document.documentElement.scrollWidth - window.innerWidth,
          mainOv: (document.getElementById('main')?.scrollWidth || 0) - (document.getElementById('main')?.clientWidth || 0),
        }));
        check(z200Ov.docOv <= 0 && z200Ov.mainOv <= 0,
          `320-phone 200% zoom .srcline expanded long source has no horizontal overflow (${JSON.stringify(z200Ov)})`);
        check(!state.errors.length, `360-phone .srcline: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 4. Person Recently tagged routing (shared, uri/page song, external link) + Follow empty name fallback
    {
      const SHID = '0000000000001';
      const SHARED_LINK = `pubky://${PID}/pub/social/v1/posts/${SHID}`;
      let isFollowing = false;
      const pFixtures = {
        [`/profiles/${PID}`]: {
          body: {
            id: PID,
            name: '',
            known: true,
            you: false,
            following: false,
            followers: 2,
            following_count: 1,
            profile_url: `https://pubky.app/profile/${PID}`,
            links: [],
            tags: [],
            tagged: [
              { kind: 'Collection', title: 'Shared Picks', page: SHARED_LINK, image: null },
              { kind: 'other', title: 'Liner Notes', page: 'https://example.com/notes', image: null },
              { kind: 'song', title: 'URI Only Song', uri: fx.SONG, image: null },
              { kind: 'podcast', title: 'Music Hour', page: '', image: null },
              { kind: 'song', title: 'Page Only Song', page: `https://musicbrainz.org/recording/22222222-2222-2222-2222-222222222222`, image: null },
            ],
          },
        },
        [`/shared/${PID}/playlists`]: { body: [] },
        [`/shared/${PID}/playlists/${SHID}`]: {
          body: {
            summary: { id: SHID, name: 'Shared Picks', link: SHARED_LINK },
            entries: [],
            play_from: { items: [] },
          },
        },
      };
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, fixtures: pFixtures });
      try {
        await context.addInitScript(() => {
          window.__openedUrls = [];
          window.open = (u) => { window.__openedUrls.push(String(u)); return null; };
        });
        await page.route(`**/v1/profiles/${PID}`, async (r) => {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...pFixtures[`/profiles/${PID}`].body, following: isFollowing }) });
        });
        await page.route(`**/v1/profiles/${PID}/follow`, async (r) => {
          isFollowing = r.request().method() === 'PUT';
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ following: isFollowing }) });
        });

        await fx.go(page, `/person/${PID}`);
        await page.waitForSelector('[data-ptagged="3"]');
        const roles = await page.evaluate(() => [0, 1, 3].map((i) => ({
          role: document.querySelector(`[data-ptagged="${i}"]`)?.getAttribute('role'),
          ext: !!document.querySelector(`[data-ptagged="${i}"] svg`),
          sub: document.querySelector(`[data-ptagged="${i}"] .sub`)?.textContent,
        })));
        check(roles[0].role === 'button' && roles[1].role === 'link' && roles[2].role === 'button' && roles[2].sub === 'Podcast',
          `Person Recently tagged roles & labels match targets (${JSON.stringify(roles)})`);
        const songLinks = await page.$$eval('#ptaggedSec [data-srow]', (els) => els.map((r) => [r.querySelector('.name')?.textContent.trim(), r.querySelector('[data-ssong]')?.getAttribute('href') || null]));
        check(songLinks.length === 2 && songLinks[0][0] === 'URI Only Song' && /^\/song\/mb-/.test(songLinks[0][1] || '') && songLinks[1][0] === 'Page Only Song' && songLinks[1][1] === '/song/mb-22222222-2222-2222-2222-222222222222',
          `Person Recently tagged uri-only and page-only songs are song rows linking to /song/mb-... (${JSON.stringify(songLinks)})`);

        // Page-only song: its ⋯ › Go to song page opens /song/mb-... (a phone's row plays it)
        await page.locator('#ptaggedSec [data-srow="1"] [data-smore]').click();
        await page.getByRole('menuitem', { name: 'Go to song page' }).click({ timeout: 5000 });
        const wentPageSong = await until(() => page.evaluate(() => location.pathname === '/song/mb-22222222-2222-2222-2222-222222222222'));
        check(!!wentPageSong, `Person Recently tagged page-only song opens /song/mb-...`);
        await fx.go(page, `/person/${PID}`);
        await page.waitForSelector('[data-ptagged="1"]');

        // Clicking external 'other' item opens URL instead of /song/undefined
        await page.click('[data-ptagged="1"]');
        await sleep(50);
        const opened = await page.evaluate(() => ({ path: location.pathname, urls: window.__openedUrls }));
        check(opened.path === `/person/${PID}` && opened.urls.includes('https://example.com/notes'),
          `Person Recently tagged external link opens URL without 404 navigation (${JSON.stringify(opened)})`);

        // URI-only song: its ⋯ › Go to song page opens /song/mb-...
        await page.locator('#ptaggedSec [data-srow="0"] [data-smore]').click();
        await page.getByRole('menuitem', { name: 'Go to song page' }).click({ timeout: 5000 });
        const wentSong = await until(() => page.evaluate(() => location.pathname.startsWith('/song/mb-')));
        check(!!wentSong, `Person Recently tagged uri-only song opens /song/mb-...`);

        // Clicking shared collection opens /shared/...
        await fx.go(page, `/person/${PID}`);
        await page.waitForSelector('[data-ptagged="0"]');
        await page.click('[data-ptagged="0"]');
        const wentShared = await until(() => page.evaluate((u) => location.pathname === u, `/shared/${PID}/${SHID}`));
        check(!!wentShared, `Person Recently tagged shared collection opens /shared/...`);

        // Follow with empty name uses shortKey fallback while staying on page
        await fx.go(page, `/person/${PID}`);
        await page.waitForSelector('#pfollow');
        await page.click('#pfollow');
        const toastTxt = await until(() => page.evaluate(() => {
          const t = document.getElementById('toast');
          return t && t.classList.contains('show') ? t.textContent : '';
        }));
        check(!!toastTxt && toastTxt.includes('zswn') && !toastTxt.includes('null'),
          `Person Follow with empty name uses shortKey fallback (${JSON.stringify(toastTxt)})`);
        const followed = await until(() => page.evaluate(() => {
          const b = document.getElementById('pfollow');
          return b && b.getAttribute('aria-pressed') === 'true' && b.getAttribute('aria-busy') !== 'true';
        }));
        check(!!followed, `Person Follow updates button to Following after empty-name Follow`);
        check(!state.errors.length, `Person tagged/follow: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 5. Coarse-pointer tablet (>= 600 px) wrapped .chips reach trim & Search .list .list-row.kfocus outline-offset
    {
      const { context, page, state } = await fx.create(browser, 768, {
        touch: true,
        searchHits: [
          { kind: 'person', id: PID, title: 'Ada Lovelace', subtitle: 'Curator', sources: ['pubky'] },
          { kind: 'person', id: `${PID.slice(0, -1)}a`, title: 'Ada Two', subtitle: 'Curator', sources: ['pubky'] },
        ],
        // (a person's links: wrapped .chips of plain .chip; Bookmarks' artists are rows now)
        fixtures: {
          [`/profiles/${PID}`]: {
            body: {
              ...personFixtures[`/profiles/${PID}`].body,
              links: Array.from({ length: 10 }, (_, k) => ({ title: `Link ${k + 1} Long Name`, url: `https://example.com/link-${k + 1}` })),
            },
          },
        },
      });
      try {
        await fx.go(page, `/person/${PID}`);
        await page.waitForSelector('.hero.person .chips .chip');
        const chipInset = await page.evaluate(() => {
          const c = document.querySelector('.hero.person .chips .chip');
          const b = getComputedStyle(c, '::before');
          return { top: b.top, right: b.right, bottom: b.bottom, left: b.left };
        });
        check(chipInset.top === '-4px' && chipInset.bottom === '-4px',
          `768-touch wrapped .chips keep -4px vertical ::before reach (${JSON.stringify(chipInset)})`);
        const reachOf = (sel) => page.evaluate((s) => {
          const list = [...document.querySelectorAll(s)].map((c) => { const r = c.getBoundingClientRect(); const b = getComputedStyle(c, '::before'); return { top: r.top + parseFloat(b.top), bottom: r.bottom - parseFloat(b.bottom) }; });
          const tops = [...new Set(list.map((x) => Math.round(x.top)))].sort((a, b) => a - b);
          return { rows: tops.length, reach: Math.min(...list.map((x) => x.bottom - x.top)), over: Math.max(...tops.slice(1).map((t, i) => Math.max(...list.filter((x) => Math.round(x.top) === tops[i]).map((x) => x.bottom)) - t)) };
        }, sel);
        const rows = await reachOf('.hero.person .chips .chip');
        check(rows.rows >= 2 && rows.reach >= 44 && rows.over <= 0.5, `768-touch chips on ${rows.rows} rows: at least 44 px to tap, no row reaches into the next (${JSON.stringify(rows)})`);
        // Library's own sections (Bookmarks' tab row), on two lines on a narrower tablet
        await fx.go(page, '/favourites');
        await page.waitForSelector('.main > .libnav .chip');
        await page.setViewportSize({ width: 620, height: 900 });
        await page.addStyleTag({ content: '.main > .libnav { max-width: 400px; }' }); // (two lines in any font)
        await page.waitForFunction(() => new Set([...document.querySelectorAll('.main > .libnav .chip')].map((c) => Math.round(c.getBoundingClientRect().top))).size >= 2, null, { timeout: 5000 }).catch(() => {});
        const nav = await reachOf('.main > .libnav .chip'); const shell = await page.evaluate(() => document.documentElement.dataset.shell);
        check(shell === 'desktop' && nav.rows >= 2 && nav.reach >= 44 && nav.over <= 0.5, `620-touch Library's sections on ${nav.rows} rows: at least 44 px to tap, no row reaches into the next (${shell}, ${JSON.stringify(nav)})`);
        await page.setViewportSize({ width: 768, height: 900 });

        await page.fill('#search', 'Ada');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#sresults [data-sother="person:0"]');
        await page.focus('#search');
        // Press ArrowDown until the Person .list-row receives .kfocus
        let kStyle = null;
        for (let i = 0; i < 6; i++) {
          await page.keyboard.press('ArrowDown');
          kStyle = await page.evaluate(() => {
            const r = document.querySelector('#sresults .list .list-row.kfocus');
            if (!r) return null;
            const s = getComputedStyle(r);
            return { offset: s.outlineOffset, radiusTop: s.borderTopLeftRadius, radiusBottom: s.borderBottomLeftRadius };
          });
          if (kStyle) break;
        }
        check(kStyle && kStyle.offset === '-2px' && kStyle.radiusTop === '11px' && kStyle.radiusBottom === '0px',
          `Search .list .list-row.kfocus uses outline-offset: -2px and rounded outer/square inner corners (${JSON.stringify(kStyle)})`);
        check(!state.errors.length, `768-touch & kfocus: no page errors (${state.errors.join('; ')})`);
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
