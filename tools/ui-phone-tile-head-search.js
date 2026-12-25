// Phone UI regressions for tile Play in Layout > Phone, wrapping section heads at narrow/zoomed
// widths, and Search People/Collections rows:
//   * Layout > Phone (800 px fine pointer) and phones (360 px): album/item tile Play buttons are
//     visible (opacity 1) at >= 44x44 px and start playback on tap/click; Desktop 1280 px keeps them
//     hidden until hover at 40x40 px;
//   * 320/360 px at 200 % text zoom: descriptive .section-head subtitles wrap cleanly below their
//     <h3> flush with its left edge instead of squeezing <h3> into narrow multi-line columns, while
//     normal-size phone heads stay single-line and Select heads stay unaffected;
//   * Search People & Collections rows: a broken person avatar falls back to its round initials
//     monogram inside .thumbwrap (no blank 44x44 hole), and [data-sother] rows are keyboard
//     reachable (tabindex="0", role="button": they open a page of the app) and open on Enter.
// Real candidate assets, isolated responses: node tools/ui-phone-tile-head-search.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-tile-head-search-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const PERSON = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const SHARED_ID = '01ABCDEFGHIJK';

const fixtures = {
  '/library/albums': { body: [{ id: 7, title: 'Journey', artists: fx.artists, year: 2024, track_count: 2 }] },
  '/library/albums/7/tracks': { body: { tracks: [fx.track, fx.track2] } },
  '/library/genres': { body: [{ id: 1, name: 'Ambient', albums: 1, tracks: 2 }] },
  '/tags': { body: { tags: [{ label: 'ambient', uri: fx.SONG }] } },
  [`/profiles/${PERSON}`]: {
    body: {
      user: PERSON, name: 'Alice', bio: 'Listening to ambient.', followers: 12, following_count: 4,
      known: true, profile_url: `https://pubky.app/profile/${PERSON}`, links: [],
      tags: [['ambient', 5]], tagged: [],
    },
  },
  [`/shared/${PERSON}/playlists`]: { body: [] },
  [`/shared/${PERSON}/playlists/${SHARED_ID}`]: {
    body: {
      summary: { id: SHARED_ID, name: 'Night Drive', author: PERSON, link: `pubky://${PERSON}/pub/pubky.app/playlists/${SHARED_ID}` },
      entries: [{ kind: 'track', uri: fx.SONG }],
      play_from: { items: [{ uri: fx.SONG, title: 'Journey Through Time', artist: 'Sefa, Dr. Peacock', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', label: 'Your library' } }] },
    },
  },
  '/broken-avatar.png': { status: 404, body: '' },
  ...fx.twoSongs,
};

const searchNdjson = JSON.stringify({
  source: 'library',
  status: 'ok',
  counts: [['playlist', 1], ['person', 1]],
  hits: [
    { kind: 'playlist', id: 'c1', title: 'Music and notes', subtitle: 'Your collection', sources: ['library'] },
    { kind: 'person', id: PERSON, title: 'Alice', subtitle: 'Spinning ambient tapes', image: '/v1/broken-avatar.png', sources: ['pubky'] },
  ],
}) + '\n';

async function checkTilePlay(browser, label, width, { mobile = false, layoutPhone = false } = {}) {
  const { page, context, state } = await fx.create(browser, width, {
    mobile,
    tracks: [fx.track, fx.track2],
    favs: [fx.SONG],
    fixtures,
  });
  try {
    if (layoutPhone) await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
    await fx.go(page, '/albums');
    await page.waitForSelector('#albumgrid .tile [data-tileplay]');
    const info = await page.evaluate(() => {
      const tp = document.querySelector('#albumgrid .tile .tile-play');
      const art = tp.closest('.art').getBoundingClientRect();
      const r = tp.getBoundingClientRect();
      return {
        shell: document.documentElement.dataset.shell,
        opacity: Number(getComputedStyle(tp).opacity),
        w: r.width,
        h: r.height,
        inside: r.left >= art.left - 0.5 && r.right <= art.right + 0.5 && r.top >= art.top - 0.5 && r.bottom <= art.bottom + 0.5,
      };
    });
    if (mobile || layoutPhone) {
      check(info.shell === 'phone' && info.opacity === 1 && info.w >= 44 && info.h >= 44 && info.inside,
        `${label}: .tile-play is visible (opacity ${info.opacity}) and >= 44x44 px (${info.w.toFixed(0)}x${info.h.toFixed(0)}) inside cover`);
      const n0 = state.hits.length;
      const box = await page.locator('#albumgrid .tile .tile-play').first().boundingBox();
      if (mobile) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 20 && !state.hits.slice(n0).some((h) => h.v === '/library/albums/7/tracks'); i++) await page.waitForTimeout(100);
      check(state.hits.slice(n0).some((h) => h.v === '/library/albums/7/tracks'), `${label}: tapping/clicking .tile-play starts album playback`);
    } else {
      check(info.shell === 'desktop' && info.opacity === 0 && info.w === 40 && info.h === 40,
        `${label}: desktop .tile-play stays hidden until hover at 40x40 px (opacity ${info.opacity}, ${info.w.toFixed(0)}x${info.h.toFixed(0)})`);
    }
    await page.screenshot({ path: path.join(SHOTS, `tile-play-${label}.png`) });
    check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function checkSectionHeads(browser, label, width, { android = false, zoom = 1 } = {}) {
  const { page, context, state } = await fx.create(browser, width, {
    mobile: true,
    tracks: [fx.track, fx.track2],
    collections: [fx.summary],
    fixtures,
  });
  try {
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    const pages = [
      ['genres', '/genres', '#mytags'],
      ['person', `/person/${PERSON}`, '[data-ptag]'],
      ['shared', `/shared/${PERSON}/${SHARED_ID}`, '#shsongs .srow'],
      ['song', '/song/lib-1', '#main .list-row'],
    ];
    for (const [pgName, url, waitSel] of pages) {
      await fx.go(page, url);
      if (zoom !== 1) await textZoom(page, zoom);
      await page.waitForSelector(waitSel);
      await page.waitForTimeout(200);
      const data = await page.evaluate(() => {
        const m = document.querySelector('#main');
        const heads = [...document.querySelectorAll('#main .section-head')].map((sh) => {
          const h3 = sh.querySelector(':scope > h3');
          const mu = sh.querySelector(':scope > h3 + .muted');
          if (!h3 || !mu || !mu.innerText.trim()) return null;
          const hr = h3.getBoundingClientRect();
          const mr = mu.getBoundingClientRect();
          const lh = parseFloat(getComputedStyle(h3).lineHeight) || parseFloat(getComputedStyle(h3).fontSize) * 1.25;
          return {
            title: h3.innerText.trim(),
            hLines: Math.round(hr.height / lh),
            wrapped: mr.top >= hr.bottom - 2,
            flushLeft: Math.abs(mr.left - hr.left) <= 1.5,
            rightClear: mr.right <= innerWidth - 10,
            hLeft: hr.left,
            mLeft: mr.left,
          };
        }).filter(Boolean);
        return {
          sw: document.documentElement.scrollWidth,
          vw: innerWidth,
          msw: m.scrollWidth,
          mcw: m.clientWidth,
          heads,
        };
      });
      check(data.sw <= data.vw && data.msw <= data.mcw, `${label} ${pgName}: no horizontal overflow (${data.sw}/${data.vw}, main ${data.msw}/${data.mcw})`);
      if (pgName === 'song' || pgName === 'genres') check(data.heads.length > 0, `${label} ${pgName}: has a heading with a note (${data.heads.length})`);
      if (pgName === 'song' && zoom >= 2) check(data.heads.some((h) => h.wrapped && h.flushLeft), `${label} song: a long note goes under its heading (${JSON.stringify(data.heads.map((h) => [h.title, h.wrapped]))})`);
      for (const h of data.heads) {
        if (zoom >= 2) {
          check(h.hLines <= 2 && (!h.wrapped || h.flushLeft) && h.rightClear,
            `${label} ${pgName} "${h.title}": wraps cleanly (lines=${h.hLines}, wrapped=${h.wrapped}, flushLeft=${h.flushLeft})`);
        } else {
          check(h.hLines === 1 && h.rightClear && (!h.wrapped || h.flushLeft),
            `${label} ${pgName} "${h.title}": clean heading layout (lines=${h.hLines}, wrapped=${h.wrapped})`);
        }
      }
      if (pgName === 'genres' || pgName === 'song') {
        if (pgName === 'genres') {
          const mt = await page.evaluate(() => {
            const b = document.getElementById('openmytags');
            if (!b) return null;
            const cs = getComputedStyle(b);
            return { ghost: b.classList.contains('ghost'), bw: parseFloat(cs.borderTopWidth) || 0, bc: cs.borderTopColor };
          });
          check(!!mt && !mt.ghost && mt.bw > 0 && mt.bc !== 'rgba(0, 0, 0, 0)', `${label} genres: Manage tags is a bordered button (${JSON.stringify(mt)})`);
        }
        await page.evaluate(() => { const sh = document.querySelector('#main .section-head'); if (sh) sh.scrollIntoView(); });
        await page.screenshot({ path: path.join(SHOTS, `heads-${label}-${pgName}.png`) });
      }
    }
    // Check Select head on album page stays clear of Song 1
    await fx.go(page, '/album/lib-7');
    if (zoom !== 1) await textZoom(page, zoom);
    await page.waitForSelector('#isongs .selstart');
    const selOk = await page.evaluate(() => {
      const sel = document.querySelector('#isongs .selstart')?.getBoundingClientRect();
      const row = document.querySelector('#isongs .srow')?.getBoundingClientRect();
      return !!sel && !!row && sel.bottom <= row.top + 1;
    });
    check(selOk, `${label} album: Select stays clear of Song 1`);
    await fx.cleanCopy(page);
    check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function checkSearchOther(browser, label, width, { mobile = false, layoutPhone = false, android = false } = {}) {
  const { page, context, state } = await fx.create(browser, width, {
    mobile,
    tracks: [fx.track, fx.track2],
    fixtures,
  });
  try {
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    if (layoutPhone) await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
    await context.route('**/v1/search*', (r) => r.fulfill({ contentType: 'application/x-ndjson', body: searchNdjson }));
    await fx.go(page, '/search?q=ambient');
    await page.waitForSelector('#sresults [data-sother="person:0"]');
    await page.waitForFunction(() => !document.querySelector('#sresults [data-sother="person:0"] img'), null, { timeout: 5000 }).catch(() => {});

    const rowInfo = await page.evaluate(() => {
      const p = document.querySelector('#sresults [data-sother="person:0"]');
      const pl = document.querySelector('#sresults [data-sother="playlist:0"]');
      const wrap = p?.querySelector('.thumbwrap');
      const mono = wrap?.querySelector('.thumb.round.mono');
      const img = wrap?.querySelector('img.thumb.round');
      const mr = mono?.getBoundingClientRect();
      const mcs = mono ? getComputedStyle(mono) : null;
      return {
        pTab: p?.getAttribute('tabindex'),
        pRole: p?.getAttribute('role'),
        plTab: pl?.getAttribute('tabindex'),
        plRole: pl?.getAttribute('role'),
        hasWrap: !!wrap,
        monoText: mono?.innerText.trim(),
        monoVisible: !!mono && mcs.visibility !== 'hidden' && mcs.display !== 'none',
        monoW: mr ? Math.round(mr.width) : 0,
        monoH: mr ? Math.round(mr.height) : 0,
        imgLeft: !!img,
      };
    });
    check(rowInfo.hasWrap && rowInfo.monoText === 'A' && rowInfo.monoVisible && rowInfo.monoW === 44 && rowInfo.monoH === 44 && !rowInfo.imgLeft,
      `${label} Search person: 404 avatar falls back to 44x44 initials monogram (${JSON.stringify(rowInfo)})`);
    check(rowInfo.pTab === '0' && rowInfo.pRole === 'button' && rowInfo.plTab === '0' && rowInfo.plRole === 'button',
      `${label} Search [data-sother]: People and Collections rows have tabindex="0" and role="button"`);

    await page.locator('#sresults [data-sother="person:0"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForURL((u) => u.pathname === `/person/${PERSON}`, { timeout: 5000 }).catch(() => {});
    check(new URL(page.url()).pathname === `/person/${PERSON}`, `${label} Search person: Enter on focused row opens ${new URL(page.url()).pathname}`);
    await fx.go(page, '/search?q=ambient');
    await page.waitForSelector('#sresults [data-sother="playlist:0"]');
    await page.locator('#sresults [data-sother="playlist:0"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForURL((u) => u.pathname === '/playlist/c1', { timeout: 5000 }).catch(() => {});
    check(new URL(page.url()).pathname === '/playlist/c1', `${label} Search collection: Enter on focused row opens ${new URL(page.url()).pathname}`);
    await page.screenshot({ path: path.join(SHOTS, `search-person-${label}.png`) });
    await fx.cleanCopy(page);
    check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await checkTilePlay(browser, '800-layout-phone', 800, { mobile: false, layoutPhone: true });
    await checkTilePlay(browser, '360-android', 360, { mobile: true });
    await checkTilePlay(browser, '1280-desktop', 1280, { mobile: false });

    await checkSectionHeads(browser, '360-android', 360, { android: true });
    await checkSectionHeads(browser, '412', 412);

    await checkSearchOther(browser, '360-android', 360, { mobile: true, android: true });
    await checkSearchOther(browser, '800-layout-phone', 800, { layoutPhone: true });
    await checkSearchOther(browser, '1280-desktop', 1280);
  } finally {
    await browser.close();
  }
  const zoomBrowser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await checkSectionHeads(zoomBrowser, '320-z200', 320, { zoom: 2 });
    await checkSectionHeads(zoomBrowser, '360-z200', 360, { zoom: 2 });
  } finally {
    await zoomBrowser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
