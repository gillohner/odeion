// Song page Versions rows open on a tap anywhere on the row (outside Play), and Album/Artist
// "Also on" / "Open in" icon buttons keep 44 px tap targets without overlapping neighbors or Shuffle:
//   * Song /song/lib-1: tapping the middle/subtext of a version row with a page opens that version,
//     tapping Play plays it without navigating, and rows without a page stay non-clickable;
//   * Album /album/lib-7 and Artist /artist/lib-11: on phones (320/360/412, Android, 360 at 200 %
//     text zoom, and 800 px Layout > Phone) every .also-ico is >= 44 × 44 px with clear 8 px gaps
//     and zero overlap with adjacent .also-ico buttons or #ishuffle above; on 768 px touch tablets,
//     .also-ico reaches >= 44 × 44 px via ::before without overlapping its neighbor.
// Real candidate assets, isolated responses: node tools/ui-phone-versions-and-also.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-versions-also-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const songBody = {
  kind: 'song', id: 'lib-1', source: 'Your library', source_id: 'library',
  target: { track_id: 1 }, uri: fx.SONG, song_uri: fx.SONG, title: 'Journey Through Time',
  artist: { id: 'lib-11', name: 'Sefa' }, album: { id: 'lib-7', name: 'Journey' }, year: 2024,
  plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library', mode: 'full' },
  songs: [{ no: 1, title: 'Journey Through Time', artist: 'Sefa', duration_ms: 240000, uri: fx.SONG, track_id: 1, id: 'lib-1' }],
  albums: [{ id: 'lib-7', title: 'Journey', year: 2024, image: null }],
  versions: [
    { page: 'lib-2', source: 'library', id: '2', label: 'Your library · Live edit', url: '', uri: 'track:2' },
    { page: 'tidal-1', source: 'tidal', id: 't1', label: 'TIDAL · Studio', url: 'https://tidal.com/track/1', uri: 'https://tidal.com/track/1' },
    { page: null, source: 'deezer', id: 'd1', label: 'Deezer · Radio edit', url: '', uri: 'deezer:track:1' },
  ],
  also_on: [], open_on: [], related: [], concerts: [], about: [], connect: [],
};

const song2Body = {
  ...songBody, id: 'lib-2', target: { track_id: 2 }, title: 'Road Home',
  songs: [{ no: 1, title: 'Road Home', artist: 'Sefa', duration_ms: 200000, track_id: 2, id: 'lib-2' }],
  versions: [],
};

const albumBody = {
  kind: 'album', id: 'lib-7', source: 'Your library', source_id: 'library',
  target: { album_id: 7 }, uri: 'https://musicbrainz.org/release-group/abc',
  title: 'Journey', artist: { id: 'lib-11', name: 'Sefa' }, year: 2024,
  plays_from: { service: 'library', kind: 'album', id: '7', label: 'Your library', mode: 'full' },
  songs: [
    { no: 1, title: 'Journey Through Time', artist: 'Sefa', duration_ms: 240000, track_id: 1, id: 'lib-1' },
    { no: 2, title: 'Road Home', artist: 'Sefa', duration_ms: 200000, track_id: 2, id: 'lib-2' },
  ],
  also_on: [
    { page: 'tidal-7', source: 'tidal', id: '7', label: 'TIDAL', url: 'https://tidal.com/album/7' },
    { page: 'lib-9', source: 'library', id: '9', label: 'Your library', url: '' },
    { page: null, source: 'spotify', id: '7', label: 'Spotify', url: 'https://open.spotify.com/album/7' },
    { page: null, source: 'discogs', id: '7', label: 'Discogs', url: 'https://www.discogs.com/release/7' },
  ],
  open_on: [], related: [], concerts: [], about: [], connect: [],
};

const artistBody = {
  ...albumBody, kind: 'artist', id: 'lib-11', title: 'Sefa',
  target: { artist_id: 11 }, artist: null, year: null,
  plays_from: { service: 'library', kind: 'artist', id: '11', label: 'Your library', mode: 'full' },
};

const baseFixtures = {
  '/item/song/lib-1': { body: songBody },
  '/item/song/lib-2': { body: song2Body },
  '/item/album/lib-7': { body: albumBody },
  '/item/artist/lib-11': { body: artistBody },
  '/sources': { body: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
  '/play-order': { body: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] } },
};

async function checkVersions(browser, label, width, opts = {}) {
  const { page, context, state } = await fx.create(browser, width, { ...opts, tracks: [fx.track, fx.track2], fixtures: { ...baseFixtures } });
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  if (opts.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
  try {
    await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#iversions [data-vrow="0"]');
    const meta = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#iversions .list-row')];
      return rows.map((r) => ({ clickable: r.classList.contains('clickable'), vrow: r.dataset.vrow ?? null, hasLink: !!r.querySelector('[data-vpage]'), tab: r.getAttribute('tabindex'), role: r.getAttribute('role') }));
    });
    check(meta[0].hasLink && meta[0].tab === '-1' && !meta[0].role, `${label}: a version row is one stop for the keyboard, its link (${JSON.stringify(meta[0])})`);
    check(meta.length === 3 && meta[0].clickable && meta[0].vrow === '0' && meta[1].clickable && meta[1].vrow === '1' && !meta[2].clickable && meta[2].vrow === null,
      `${label}: version rows with a page are clickable, page-less row stays non-clickable`);

    // Play button still plays without navigating
    const playBox = await page.locator('#iversions [data-vplay="0"]').boundingBox();
    const hitsBefore = state.hits.length;
    await page.mouse.click(playBox.x + playBox.width / 2, playBox.y + playBox.height / 2);
    for (let i = 0; i < 100 && !state.hits.slice(hitsBefore).some((h) => h.v === '/library/tracks/2'); i++) await page.waitForTimeout(50);
    const played = state.hits.slice(hitsBefore).some((h) => h.v === '/library/tracks/2');
    check(played && new URL(page.url()).pathname === '/song/lib-1', `${label}: clicking Play on version row 0 plays without navigating`);

    // Clicking the empty space on the right side of the row text (outside the link & Play button) opens /song/lib-2
    const rowGeo = await page.evaluate(() => {
      const row = document.querySelector('#iversions [data-vrow="0"]');
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = row.getBoundingClientRect();
      const a = row.querySelector('[data-vpage]').getBoundingClientRect();
      const p = row.querySelector('[data-vplay]').getBoundingClientRect();
      return { x: Math.round((a.right + p.left) / 2), y: Math.round(r.top + r.height / 2), aRight: a.right, pLeft: p.left };
    });
    check(rowGeo.x > rowGeo.aRight + 10 && rowGeo.x < rowGeo.pLeft - 4, `${label}: target point (${rowGeo.x}, ${rowGeo.y}) is outside the text link and Play button`);
    // (words selected in the row, from it or up to it, don't open it: a click made by the page itself, as a mouse press would drop the selection first)
    for (const way of ['from', 'to']) {
      const stays = await page.evaluate(async (w) => { const row = document.querySelector('#iversions [data-vrow="0"]'); const t = row.querySelector('[data-vpage]').firstChild; const h = document.querySelector('#iversions h3').firstChild; const s = getSelection(); if (w === 'from') s.setBaseAndExtent(t, 0, h, 0); else s.setBaseAndExtent(h, 0, t, 3); const any = String(s).length; row.click(); await new Promise((r) => setTimeout(r, 150)); const p = location.pathname; s.removeAllRanges(); return any > 0 && p === '/song/lib-1'; }, way);
      check(stays, `${label}: a selection ${way} the version row's words doesn't open it`);
    }
    await page.mouse.click(rowGeo.x, rowGeo.y);
    await page.waitForFunction(() => location.pathname === '/song/lib-2', null, { timeout: 5000 });
    check(new URL(page.url()).pathname === '/song/lib-2', `${label}: clicking anywhere on version row opens /song/lib-2`);
    check(!state.errors.length, `${label}: no page errors`);
  } finally {
    await context.close();
  }
}

async function checkAlso(browser, label, width, opts = {}) {
  const { page, context, state } = await fx.create(browser, width, { ...opts, tracks: [fx.track, fx.track2], fixtures: { ...baseFixtures } });
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  if (opts.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
  try {
    for (const [kind, url] of [['album', '/album/lib-7'], ['artist', '/artist/lib-11']]) {
      await fx.go(page, url);
      await page.waitForSelector('.also-icons .also-ico');
      if (opts.zoom) await textZoom(page, opts.zoom);
      await page.waitForTimeout(200);
      const res = await page.evaluate(() => {
        const sh = document.getElementById('ishuffle');
        const shRect = sh ? sh.getBoundingClientRect() : null;
        const groups = [...document.querySelectorAll('.hero .also-icons')].map((g) => [...g.querySelectorAll('.also-ico')]);
        const icons = [...document.querySelectorAll('.hero .also-ico')];
        const sizes = icons.map((el) => {
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
          let l = 0, ri = 0, u = 0, d = 0;
          while (l < 30 && on(cx - l - 0.5, cy)) l += 0.5;
          while (ri < 30 && on(cx + ri + 0.5, cy)) ri += 0.5;
          while (u < 30 && on(cx, cy - u - 0.5)) u += 0.5;
          while (d < 30 && on(cx, cy + d + 0.5)) d += 0.5;
          return { aria: el.getAttribute('aria-label'), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, hw: Math.round((l + ri) * 10) / 10, hh: Math.round((u + d) * 10) / 10, top: r.top, bottom: r.bottom, left: r.left, right: r.right, hitTop: cy - u };
        });
        const adjBad = [];
        for (const g of groups) {
          for (let i = 0; i + 1 < g.length; i++) {
            const a = g[i].getBoundingClientRect();
            const b = g[i + 1].getBoundingClientRect();
            if (Math.abs(a.top - b.top) > 10) continue;
            const gap = b.left - a.right;
            const tA = document.elementFromPoint(a.right - 1, a.top + a.height / 2);
            const tB = document.elementFromPoint(b.left + 1, b.top + b.height / 2);
            if (!tA || !(tA === g[i] || g[i].contains(tA)) || !tB || !(tB === g[i + 1] || g[i + 1].contains(tB))) {
              adjBad.push(`${g[i].getAttribute('aria-label')} vs ${g[i + 1].getAttribute('aria-label')}`);
            }
            // Check 1 px past each button's inner edge does not steal the neighbor
            const nearA = document.elementFromPoint(a.right + 1, a.top + a.height / 2);
            const nearB = document.elementFromPoint(b.left - 1, b.top + b.height / 2);
            if (nearA && g[i + 1].contains(nearA)) adjBad.push(`neighbor stole right+1 of ${g[i].getAttribute('aria-label')}`);
            if (nearB && g[i].contains(nearB)) adjBad.push(`neighbor stole left-1 of ${g[i + 1].getAttribute('aria-label')}`);
            if (gap < 7.5) adjBad.push(`gap ${gap.toFixed(1)} < 8`);
          }
        }
        // Shuffle's bottom edge must still hit #ishuffle (not be stolen by .also-ico::before)
        let shSteal = null;
        if (shRect) {
          const hitSh = document.elementFromPoint(shRect.left + shRect.width / 2, shRect.bottom - 1);
          if (hitSh && hitSh !== sh && !sh.contains(hitSh)) shSteal = hitSh.getAttribute('aria-label') || hitSh.className;
        }
        const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        return { sizes, adjBad, shSteal, overflow };
      });
      check(res.sizes.length === 4 && res.sizes.every((s) => s.hw >= 43.5 && s.hh >= 43.5),
        `${label} ${kind}: all 4 Also on / Open in icons >= 44×44 px hit (${res.sizes.map((s) => `${s.hw}×${s.hh}`).join(', ')})`);
      check(!res.adjBad.length, `${label} ${kind}: 8 px gap and zero neighbor overlap (${res.adjBad.join('; ') || 'clean'})`);
      check(!res.shSteal, `${label} ${kind}: #ishuffle bottom edge keeps its own taps (${res.shSteal || 'clean'})`);
      check(res.overflow <= 0, `${label} ${kind}: no horizontal overflow (${res.overflow})`);
      if (label === '360' && kind === 'album') await page.screenshot({ path: path.join(SHOTS, 'after-360-album.png') });
      if (label === '360-z200' && kind === 'album') await page.screenshot({ path: path.join(SHOTS, 'after-360-z200-album.png') });
    }
    check(!state.errors.length, `${label}: no page errors`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await checkVersions(browser, '320', 320, { mobile: true });
    await checkVersions(browser, '360', 360, { mobile: true });
    await checkVersions(browser, '360-android', 360, { mobile: true, android: true });
    await checkVersions(browser, '412', 412, { mobile: true });
    await checkVersions(browser, '800-layout-phone', 800, { touch: false, layoutPhone: true });
    await checkVersions(browser, '1280-desktop', 1280, {});

    await checkAlso(browser, '320', 320, { mobile: true });
    await checkAlso(browser, '360', 360, { mobile: true });
    await checkAlso(browser, '360-android', 360, { mobile: true, android: true });
    await checkAlso(browser, '360-z200', 360, { mobile: true, android: true, zoom: 2 });
    await checkAlso(browser, '412', 412, { mobile: true });
    await checkAlso(browser, '800-layout-phone', 800, { touch: false, layoutPhone: true });
    await checkAlso(browser, '768-touch-tablet', 768, { touch: true });
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
