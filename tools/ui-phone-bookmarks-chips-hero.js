// Phone Bookmarks filter + Play/Shuffle layout, Bookmarks Artists rows, wrapped .chips touch separation (Person Tags,
// Display switches), and narrow/zoomed Person & Shared hero wrapping.
// Real candidate assets, isolated responses: node tools/ui-phone-bookmarks-chips-hero.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-bookmarks-chips-hero-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
const USER_KEY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const SH_ID = '0035WKVKQDHSM';

const tracks = Array.from({ length: 14 }, (_, i) => ({
  ...fx.track,
  id: i + 1,
  title: `Song ${i + 1}`,
  artists: [{ id: 10 + i, name: `Artist ${i + 1}` }],
  album: { id: 100 + i, title: `Album ${i + 1}`, year: 2024 },
  canonical_uri: `https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d${String(60 + i).padStart(2, '0')}`,
}));
const favs = {
  uris: tracks.map((t) => `track:${t.id}`),
  tracks,
  albums: [{ id: 100, title: 'Album 1', album_artist: 'Artist 1', year: 2024 }],
  artists: [{ id: 10, name: 'Artist 1' }, { id: 11, name: 'Artist 2' }, { id: 12, name: 'Artist 3' }, { id: 13, name: 'Artist 4' }, { id: 14, name: 'Artist 5' }, { id: 15, name: 'Artist 6' }],
  other: [],
};
const person = {
  name: 'Superlongusernamewithoutspacesorbreaksrepeatedforwidecolumnwrap',
  you: false,
  followed_by: true,
  following: false,
  known: true,
  followers: 12,
  following_count: 5,
  status: 'Superlongunspacedstatusmessagewithoutspacesorslashesthatwouldoverflowawideherocolumn',
  bio: 'Superlongunspacedbiotextwithoutspacesordashesorperiodsusedtoverifywrappingacrossnarrowandwidephoneherocolumns',
  profile_url: `https://pubky.app/profile/${USER_KEY}`,
  links: [{ title: 'Website', url: 'https://example.com' }],
  tags: [['ambient', 14], ['electronic', 11], ['techno', 5], ['minimal-techno', 4], ['deep-house', 3], ['breakbeat', 2]],
  tagged: [],
};
const sharedDetail = {
  summary: { id: SH_ID, name: 'Superlongcollectionnamewithoutspacesordashesthatwouldoverflowwideherocolumns', items: 1, covers: [], link: `pubky://${USER_KEY}/pub/social/v1/posts/${SH_ID}` },
  entries: [{ kind: 'track', uri: tracks[0].canonical_uri }],
  play_from: { items: [{ uri: tracks[0].canonical_uri, title: tracks[0].title, artist: 'Artist 1', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', label: 'Your library' } }] },
};

const fixtures = {
  '/pubky': { body: { user: USER_KEY } },
  '/favourites': { body: favs },
  '/bookmarks': { body: favs },
  [`/profiles/${USER_KEY}`]: { body: person },
  [`/shared/${USER_KEY}/playlists/${SH_ID}`]: { body: sharedDetail },
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. Bookmarks header + filter + wrapped chips + Person/Shared hero on phones
    for (const [width, android, zoom] of [[320, false, 1], [360, false, 1], [412, true, 1], [360, true, 1.7]]) {
      const at = `${android ? 'android' : 'phone'}-${width}${zoom > 1 ? `-zoom${Math.round(zoom * 100)}` : ''}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true, touch: true, tracks, fixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favplay');
        await page.waitForSelector('#favshuffle');
        await page.waitForSelector('#filter');
        if (zoom > 1) { await textZoom(page, zoom); await page.waitForTimeout(100); }
        await page.waitForTimeout(150);

        const bm = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const mcs = getComputedStyle(m);
          const mr = m.getBoundingClientRect();
          const innerW = mr.width - parseFloat(mcs.paddingLeft) - parseFloat(mcs.paddingRight);
          const p = document.querySelector('#favplay').getBoundingClientRect();
          const s = document.querySelector('#favshuffle').getBoundingClientRect();
          const f = document.querySelector('#filter').getBoundingClientRect();
          return {
            p: { left: p.left, right: p.right, top: p.top, bottom: p.bottom, cy: (p.top + p.bottom) / 2 },
            s: { left: s.left, right: s.right, top: s.top, bottom: s.bottom, cy: (s.top + s.bottom) / 2 },
            f: { left: f.left, right: f.right, top: f.top, bottom: f.bottom, w: f.width },
            innerW,
            overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth) > 0,
          };
        });
        check(!bm.overflow, `${at} Bookmarks: no sideways overflow`);
        check(bm.f.top >= bm.p.bottom - 1 && bm.f.w >= bm.innerW - 2, `${at} Bookmarks: filter spans full row below actions (filter ${bm.f.w.toFixed(0)}/${bm.innerW.toFixed(0)}, top ${bm.f.top.toFixed(0)} >= ${bm.p.bottom.toFixed(0)})`);
        check(bm.f.top >= bm.s.bottom - 1, `${at} Bookmarks: filter sits below Shuffle`);
        if (zoom === 1) {
          check(Math.abs(bm.p.cy - bm.s.cy) <= 2 && bm.s.left > bm.p.right, `${at} Bookmarks: Play songs and Shuffle share row 1 (${bm.p.cy.toFixed(0)} vs ${bm.s.cy.toFixed(0)})`);
        }
        if (width === 320 || (width === 360 && zoom === 1)) {
          await page.evaluate(() => document.querySelector('#main').scrollTo(0, 0));
          await page.screenshot({ path: path.join(SHOTS, `bookmarks-${at}.png`) });
        }
        // Bookmarks' artists are rows, as in Library › Artists: each a full-width target of 44 px or more,
        // one under the other, inside #main; a tap at a row's edge lands on that row
        const favArtists = await page.evaluate(() => {
          const rows = [...document.querySelectorAll('#favartists [data-artist]')];
          if (!rows.length) return { n: 0 };
          rows[0].scrollIntoView({ block: 'center', behavior: 'instant' });
          const m = document.querySelector('#main').getBoundingClientRect();
          const bs = rows.map((r) => r.getBoundingClientRect());
          const hitEdge = (r, b, y) => { const h = document.elementFromPoint(b.left + b.width / 2, y); return h === r || r.contains(h); };
          return {
            n: rows.length,
            minH: Math.min(...bs.map((b) => b.height)),
            stacked: bs.every((b, k) => !k || b.top >= bs[k - 1].bottom - 1),
            inside: bs.every((b) => b.left >= m.left - 1 && b.right <= m.right + 1),
            edges: hitEdge(rows[0], bs[0], bs[0].bottom - 1) && (!rows[1] || hitEdge(rows[1], bs[1], bs[1].top + 1)),
          };
        });
        check(favArtists.n === 6 && favArtists.minH >= 44 && favArtists.stacked && favArtists.inside && favArtists.edges, `${at} Bookmarks Artists: rows of 44 px or more, one under the other, inside #main (${JSON.stringify(favArtists)})`);

        // Wrapped .chips in Person › Tags they use: split 8 px gap evenly without stealing row 1 bottom edge
        await fx.go(page, `/person/${USER_KEY}`);
        await page.waitForSelector('[data-ptag]');
        if (zoom > 1) { await textZoom(page, zoom); await page.waitForTimeout(100); }
        await page.waitForTimeout(150);

        const personInfo = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const mcs = getComputedStyle(m);
          const maxRight = m.getBoundingClientRect().right - parseFloat(mcs.paddingRight);
          const h1 = document.querySelector('.hero h1');
          const ey = document.querySelector('.hero .eyebrow');
          const st = document.querySelector('.hero p.muted');
          const bio = document.querySelector('.hero p.blurb');
          const fitsIn = (el) => {
            const r = el.getBoundingClientRect();
            return r.right <= maxRight + 1 && el.scrollWidth <= el.clientWidth + 1;
          };
          const h1r = h1.getBoundingClientRect();
          const eyr = ey.getBoundingClientRect();

          const chips = [...document.querySelectorAll('[data-ptag]')];
          chips[0].scrollIntoView({ block: 'center', behavior: 'instant' });
          const c0 = chips[0].getBoundingClientRect();
          const row1 = chips.filter((c) => Math.abs(c.getBoundingClientRect().top - c0.top) < 2);
          const row2 = chips.filter((c) => c.getBoundingClientRect().top > c0.bottom + 1);
          const r1Last = row1[0];
          const r1b = r1Last.getBoundingClientRect();
          const r2First = row2[0];
          const r2b = r2First ? r2First.getBoundingClientRect() : null;
          const hitR1Edge = document.elementFromPoint(r1b.left + r1b.width / 2, r1b.bottom - 1);
          const hitR2Edge = r2b ? document.elementFromPoint(r2b.left + r2b.width / 2, r2b.top + 1) : null;
          const hitBelowR1 = document.elementFromPoint(r1b.left + r1b.width / 2, r1b.bottom + 2);
          const hitAboveR2 = r2b ? document.elementFromPoint(r2b.left + r2b.width / 2, r2b.top - 2) : null;
          const reach = chips.map((el) => {
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            const b = el.getBoundingClientRect();
            const cx = b.left + b.width / 2;
            const cy = b.top + b.height / 2;
            const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
            const run = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
            return { name: el.textContent.trim(), rw: run(-1, 0) + run(1, 0), rh: run(0, -1) + run(0, 1) };
          });
          return {
            overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth) > 0,
            h1Fits: fitsIn(h1),
            eyFits: fitsIn(ey),
            stFits: fitsIn(st),
            bioFits: fitsIn(bio),
            h1Right: h1r.right,
            eyRight: eyr.right,
            maxRight,
            hasRow2: !!r2First,
            r1BelowOk: !!r2First && (hitR1Edge === r1Last || r1Last.contains(hitR1Edge)) && (hitBelowR1 === r1Last || r1Last.contains(hitBelowR1) || (r2b.top - r1b.bottom >= 7.5 && hitBelowR1 !== r2First && !r2First.contains(hitBelowR1))),
            r2AboveOk: !r2First || ((hitR2Edge === r2First || r2First.contains(hitR2Edge)) && (hitAboveR2 === r2First || r2First.contains(hitAboveR2) || (r2b.top - r1b.bottom >= 7.5 && hitAboveR2 !== r1Last && !r1Last.contains(hitAboveR2)))),
            reach,
          };
        });
        check(!personInfo.overflow, `${at} Person: no sideways overflow`);
        check(personInfo.h1Fits && personInfo.eyFits && personInfo.stFits && personInfo.bioFits, `${at} Person: hero h1, eyebrow, status, and bio fit within #main without clipping (h1 ${personInfo.h1Right.toFixed(0)}/${personInfo.maxRight.toFixed(0)}, ey ${personInfo.eyRight.toFixed(0)}/${personInfo.maxRight.toFixed(0)}, st=${personInfo.stFits}, bio=${personInfo.bioFits})`);
        check(personInfo.hasRow2 && personInfo.r1BelowOk && personInfo.r2AboveOk, `${at} Person: wrapped tag chips split 8 px row-gap evenly (r1+2px=${personInfo.r1BelowOk}, r2-2px=${personInfo.r2AboveOk})`);
        check(personInfo.reach.every((r) => r.rw >= 43.5 && r.rh >= 43.5), `${at} Person: all tag chips have >= 44 px reach (${personInfo.reach.map((r) => `${r.name}:${r.rw.toFixed(0)}x${r.rh.toFixed(0)}`).join(', ')})`);
        if (width === 360 && zoom > 1) {
          await page.evaluate(() => document.querySelector('#main').scrollTo(0, 0));
          await page.screenshot({ path: path.join(SHOTS, `person-${at}.png`) });
        }

        // Shared collection with long unspaced title
        await fx.go(page, `/shared/${USER_KEY}/${SH_ID}`);
        await page.waitForSelector('.hero h1');
        if (zoom > 1) { await textZoom(page, zoom); await page.waitForTimeout(100); }
        await page.waitForTimeout(150);
        const sh = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const mcs = getComputedStyle(m);
          const maxRight = m.getBoundingClientRect().right - parseFloat(mcs.paddingRight);
          const h1 = document.querySelector('.hero h1');
          const r = h1.getBoundingClientRect();
          const code = document.querySelector('.hero .eyebrow :is(code, #shauthor > span)');
          const cr = code ? code.getBoundingClientRect() : null;
          return {
            overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth) > 0,
            fits: r.right <= maxRight + 1 && h1.scrollWidth <= h1.clientWidth + 1,
            right: r.right,
            maxRight,
            codeOk: !!code && code.getClientRects().length === 1 && cr.right <= maxRight + 1 && code.scrollWidth <= code.clientWidth + 1,
            codeRects: code ? code.getClientRects().length : 0,
            codeRight: cr ? cr.right : 0,
          };
        });
        check(!sh.overflow && sh.fits && sh.codeOk, `${at} Shared: unspaced collection title and author key fit on screen (title ${sh.right.toFixed(0)}/${sh.maxRight.toFixed(0)}, key rects=${sh.codeRects}, keyRight=${sh.codeRight.toFixed(0)}/${sh.maxRight.toFixed(0)})`);

        // Settings › Display (.layoutswitch / .themeswitch) 6 px gap: no overlap or midpoint capture
        await fx.go(page, '/settings/appearance');
        await page.waitForSelector('.layoutswitch .chip');
        if (zoom > 1) { await textZoom(page, zoom); await page.waitForTimeout(100); }
        await page.waitForTimeout(150);
        for (const cls of ['.layoutswitch', '.themeswitch']) {
          const disp = await page.evaluate((sel) => {
            const chips = [...document.querySelectorAll(`${sel} .chip`)];
            chips[0].scrollIntoView({ block: 'center', behavior: 'instant' });
            const b0 = chips[0].getBoundingClientRect();
            const b1 = chips[1].getBoundingClientRect();
            const sameRow = Math.abs(b0.top - b1.top) <= 2;
            const row2 = chips.find((c) => c.getBoundingClientRect().top > b0.bottom + 1);
            const hitRight0 = document.elementFromPoint(b0.right + 1.5, b0.top + b0.height / 2);
            const hitLeft1 = document.elementFromPoint(b1.left - 1.5, b1.top + b1.height / 2);
            const hitMidX = document.elementFromPoint(b0.right + 3, b0.top + b0.height / 2);
            const hitBelow0 = row2 ? document.elementFromPoint(b0.left + b0.width / 2, b0.bottom + 1.5) : null;
            const hitAbove2 = row2 ? document.elementFromPoint(row2.getBoundingClientRect().left + row2.getBoundingClientRect().width / 2, row2.getBoundingClientRect().top - 1.5) : null;
            const hitMidY = row2 ? document.elementFromPoint(b0.left + b0.width / 2, b0.bottom + 3) : null;
            const horizOk = !sameRow || ((hitRight0 === chips[0] || chips[0].contains(hitRight0)) && (hitLeft1 === chips[1] || chips[1].contains(hitLeft1)) && !(hitMidX === chips[1] || chips[1].contains(hitMidX)));
            const vertOk = !row2 || ((hitBelow0 === chips[0] || chips[0].contains(hitBelow0)) && (hitAbove2 === row2 || row2.contains(hitAbove2)) && !(hitMidY === row2 || row2.contains(hitMidY)));
            const on = (el, x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
            const cy0 = b0.top + b0.height / 2;
            const cx0 = b0.left + b0.width / 2;
            let dh = 0; while (dh < 40 && on(chips[0], cx0, cy0 - (dh + 0.5))) dh += 0.5;
            let dh2 = 0; while (dh2 < 40 && on(chips[0], cx0, cy0 + (dh2 + 0.5))) dh2 += 0.5;
            return { sameRow, hasRow2: !!row2, horizOk, vertOk, rh0: dh + dh2 };
          }, cls);
          check(disp.horizOk && disp.vertOk && disp.rh0 >= 43.5, `${at} Display ${cls}: chips reach >= 44 px and split 6 px gap without midpoint capture (sameRow=${disp.sameRow}, row2=${disp.hasRow2}, rh=${disp.rh0.toFixed(1)}, horiz=${disp.horizOk}, vert=${disp.vertOk})`);
        }

        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }

    // 2. Bookmarks without Play songs (> 12 albums, 0 songs) keeps filter beside heading
    {
      const manyAlbums = Array.from({ length: 14 }, (_, i) => ({ id: 100 + i, title: `Album ${i + 1}`, album_artist: 'Artist', year: 2024 }));
      const { page, context } = await fx.create(browser, 360, { mobile: true, touch: true, fixtures: { '/favourites': { body: { uris: [], tracks: [], albums: manyAlbums, artists: [], other: [] } }, '/bookmarks': { body: { uris: [], tracks: [], albums: manyAlbums, artists: [], other: [] } } } });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#filter');
        const res = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const h = document.querySelector('#main .page-head h2').getBoundingClientRect();
          const f = document.querySelector('#filter').getBoundingClientRect();
          return { beside: f.top < h.bottom, fits: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth) <= 0 };
        });
        check(res.beside && res.fits, `phone-360 Bookmarks (0 songs, >12 albums): filter stays beside heading`);
      } finally { await context.close(); }
    }

    // 3. Desktop 1280 px keeps Bookmarks filter, Play songs and Shuffle on one row
    {
      const { page, context, state } = await fx.create(browser, 1280, { tracks, fixtures });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favplay');
        await page.waitForSelector('#favshuffle');
        await page.waitForSelector('#filter');
        const res = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const f = document.querySelector('#filter').getBoundingClientRect();
          const p = document.querySelector('#favplay').getBoundingClientRect();
          const s = document.querySelector('#favshuffle').getBoundingClientRect();
          const cy = (r) => (r.top + r.bottom) / 2;
          return {
            sameRow: Math.abs(cy(f) - cy(p)) <= 2 && Math.abs(cy(p) - cy(s)) <= 2,
            order: f.right < p.left && p.right < s.left,
            fits: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth) <= 0,
          };
        });
        check(res.sameRow && res.order && res.fits, `desktop-1280 Bookmarks: filter, Play songs and Shuffle share one row`);
        check(!state.errors.length, `desktop-1280: no page errors`);
      } finally { await context.close(); }
    }

    // 4. Layout › Phone (800 px) wraps unspaced Person & Shared hero text inside #main
    {
      const { page, context, state } = await fx.create(browser, 800, { tracks, fixtures });
      try {
        await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
        await fx.go(page, `/person/${USER_KEY}`);
        await page.waitForSelector('.hero h1');
        const p = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const mcs = getComputedStyle(m);
          const maxRight = m.getBoundingClientRect().right - parseFloat(mcs.paddingRight);
          return ['.hero h1', '.hero .eyebrow', '.hero p.muted', '.hero p.blurb'].every((sel) => {
            const el = document.querySelector(sel);
            return el && el.getBoundingClientRect().right <= maxRight + 1 && el.scrollWidth <= el.clientWidth + 1;
          }) && Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth) <= 0;
        });
        check(p, `layout-phone-800 Person: unspaced hero text wraps cleanly inside #main`);
        await fx.go(page, `/shared/${USER_KEY}/${SH_ID}`);
        await page.waitForSelector('.hero h1');
        const sh8 = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const mcs = getComputedStyle(m);
          const maxRight = m.getBoundingClientRect().right - parseFloat(mcs.paddingRight);
          const h1 = document.querySelector('.hero h1');
          return h1 && h1.getBoundingClientRect().right <= maxRight + 1 && h1.scrollWidth <= h1.clientWidth + 1 && Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth) <= 0;
        });
        check(sh8, `layout-phone-800 Shared: unspaced hero title wraps cleanly inside #main`);
        check(!state.errors.length, `layout-phone-800: no page errors`);
      } finally { await context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
