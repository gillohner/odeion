// Phone layout fixes in tag/search/bookmarks heads and .selecting .srow lists:
//   1. Selecting .srow rows (Tag page, Search) keep 12 px right padding when ⋯ hides so duration / tagged-by
//      never touch the list border.
//   2. Search [data-skind="song"] keeps short counts ("Songs 2") on one row beside Select at 320 px and
//      360 px 130 % zoom, while "N · more on Pubky" still wraps cleanly clear of Select.
//   3. pageHead and Bookmarks syncFavCount keep each "N noun" count segment together across wraps
//      (no orphaned "14" / "songs" at 320 px 200 % or "1" / "from other services" at 360 px).
//   4. Tag page head keeps Play songs, Shuffle, and + Collection on one row at 320 px up to 130 % text zoom.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-tag-search-select-head.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-tag-search-select-head-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const setZoom = (page, k) => page.evaluate((k) => {
  let s = document.getElementById('test-text-zoom');
  if (!s) { s = document.createElement('style'); s.id = 'test-text-zoom'; document.head.append(s); }
  s.textContent = `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; } * { font-size-adjust: ch-width 0.556 !important; }`;
}, k);

const PK1 = 'pk' + 'a'.repeat(50);
const PK2 = 'pk' + 'b'.repeat(50);
const SH_URI = `pubky://${PK2}/pub/social/v1/posts/0035WKVKQDHSM`;

const tracks = Array.from({ length: 14 }, (_, i) => ({
  ...fx.track,
  id: i + 1,
  title: i === 0 ? 'Journey Through Time With A Longer Name For Narrow Widths' : `Song ${i + 1}`,
  canonical: `https://example.com/song/${i + 1}`,
  canonical_uri: `https://musicbrainz.org/recording/00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
}));
const taggedSong = (t) => ({ kind: 'track', title: t.title, artist: 'Sefa', duration_ms: 240000, uri: t.canonical, page: t.canonical, in_library: { id: t.id, duration_ms: 240000 }, plays_from: { service: 'library' } });

const SEARCH_HITS = [
  { kind: 'song', id: 'u-t1', title: tracks[0].title, subtitle: 'Sefa', keys: ['t:1'], site: 'tidal', sources: ['library'], tagged: '#ambient', album: 'Journey' },
  { kind: 'song', id: 'u-t2', title: 'Horizon Pulse', subtitle: 'Nils Frahm', keys: ['t:2'], site: 'TIDAL', sources: ['pubky'], suggested: '#ambient' },
];

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. Selecting .srow right padding on Tag page and Search (360 px)
    {
      const { context, page } = await fx.create(browser, 360, {
        mobile: true, role: 'owner', tracks, searchHits: SEARCH_HITS,
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/home/tag': { body: { items: tracks.slice(0, 6).map(taggedSong), tags: [] } },
          ...Object.fromEntries(tracks.map((t) => [`/library/tracks/${t.id}`, { body: t }])),
        },
      });
      try {
        await fx.go(page, '/tag/ambient');
        await page.waitForSelector('#tagbody [data-selstart]', { timeout: 8000 });
        await page.click('#tagbody [data-selstart]');
        await page.waitForSelector('#tagbody .selecting .srow', { timeout: 5000 });
        const tagPad = await page.evaluate(() => {
          const row = document.querySelector('#tagbody .selecting .srow');
          const dur = [...row.children].filter((e) => e.getClientRects().length).pop();
          const rr = row.getBoundingClientRect(); const dr = dur.getBoundingClientRect();
          return { padR: parseFloat(getComputedStyle(row).paddingRight), gapR: Math.round(rr.right - dr.right), ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(tagPad.padR >= 10 && tagPad.gapR >= 10 && tagPad.ow <= 0, `360 tag selecting .srow keeps right padding (${JSON.stringify(tagPad)})`);
        await page.screenshot({ path: path.join(SHOTS, 'tag-select-360.png') });

        await fx.go(page, '/search?q=%23ambient');
        await page.waitForSelector('[data-skind="song"] [data-selstart]', { timeout: 8000 });
        await page.click('[data-skind="song"] [data-selstart]');
        await page.waitForSelector('[data-skind="song"].selecting .srow', { timeout: 5000 });
        const searchPad = await page.evaluate(() => {
          const row = document.querySelector('[data-skind="song"].selecting .srow');
          const tb = row.querySelector('.tagged-by');
          const rr = row.getBoundingClientRect(); const tr = tb.getBoundingClientRect();
          return { padR: parseFloat(getComputedStyle(row).paddingRight), gapR: Math.round(rr.right - tr.right), ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(searchPad.padR >= 10 && searchPad.gapR >= 10 && searchPad.ow <= 0, `360 search selecting .srow keeps right padding (${JSON.stringify(searchPad)})`);
        await page.screenshot({ path: path.join(SHOTS, 'search-select-360.png') });
      } finally { await context.close(); }
    }

    // 2. Search Songs head: short count stays on row 1 at 320 px and 360 px 130 %; "more on Pubky" wraps cleanly
    for (const [w, z] of [[320, 1], [360, 1.3]]) {
      const { context, page } = await fx.create(browser, w, {
        mobile: true, role: 'owner', searchHits: SEARCH_HITS,
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
        },
      });
      try {
        await fx.go(page, '/search?q=%23ambient');
        await page.waitForSelector('[data-skind="song"] [data-selstart]', { timeout: 8000 });
        if (z !== 1) { await setZoom(page, z); await page.waitForTimeout(200); }
        const shortHead = await page.evaluate(() => {
          const h3 = document.querySelector('[data-skind="song"] .section-head h3').getBoundingClientRect();
          const mut = document.querySelector('[data-skind="song"] .section-head .muted').getBoundingClientRect();
          const sel = document.querySelector('[data-skind="song"] .section-head .selstart').getBoundingClientRect();
          return { sameRow: Math.abs(mut.top - h3.top) < 12 && mut.right <= sel.left, ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(shortHead.sameRow && shortHead.ow <= 0, `${w}px z${Math.round(z * 100)} search short count stays on row 1 (${JSON.stringify(shortHead)})`);
        if (w === 320) await page.screenshot({ path: path.join(SHOTS, 'search-head-short-320.png') });
      } finally { await context.close(); }

      // With counts.song > 2 ("2 · more on Pubky"), it wraps cleanly below Select
      const { context: ctx2, page: pg2 } = await fx.create(browser, w, {
        mobile: true, role: 'owner',
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
        },
      });
      await pg2.route('**/v1/search**', (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/v1/search/tags') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mine: [], others: [] }) });
        return r.fulfill({ status: 200, contentType: 'application/x-ndjson', body: JSON.stringify({ source: 'pubky', status: 'ok', hits: SEARCH_HITS, counts: [['song', 12]] }) + '\n' });
      });
      try {
        await fx.go(pg2, '/search?q=%23ambient');
        await pg2.waitForSelector('[data-skind="song"] [data-selstart]', { timeout: 8000 });
        if (z !== 1) { await setZoom(pg2, z); await pg2.waitForTimeout(200); }
        const longHead = await pg2.evaluate(() => {
          const mut = document.querySelector('[data-skind="song"] .section-head .muted').getBoundingClientRect();
          const sel = document.querySelector('[data-skind="song"] .section-head .selstart').getBoundingClientRect();
          return { belowSel: mut.top >= sel.bottom - 2, ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(longHead.belowSel && longHead.ow <= 0, `${w}px z${Math.round(z * 100)} search "more on Pubky" wraps below Select (${JSON.stringify(longHead)})`);
      } finally { await ctx2.close(); }
    }

    // 3. pageHead and Bookmarks syncFavCount keep count segments intact across wraps
    {
      const { context, page } = await fx.create(browser, 320, {
        mobile: true, tracks,
        fixtures: { '/favourites': { body: { uris: tracks.map((t) => t.canonical_uri), tracks, albums: [], artists: [], other: [] } } },
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favplay', { timeout: 8000 });
        await setZoom(page, 2.0);
        await page.waitForTimeout(250);
        const parts320 = await page.evaluate(() => {
          const parts = [...document.querySelectorAll('.page-head .count .count-part')];
          return { count: parts.length, rects: parts.map((p) => p.getClientRects().length), ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(parts320.count === 1 && parts320.rects[0] === 1 && parts320.ow <= 0, `320px 200% Bookmarks keeps "14 songs" on one line (${JSON.stringify(parts320)})`);
        await page.screenshot({ path: path.join(SHOTS, 'bookmarks-count-320-z200.png') });
      } finally { await context.close(); }

      const { context: ctxM, page: pgM } = await fx.create(browser, 360, {
        mobile: true, tracks,
        fixtures: {
          '/favourites': {
            body: {
              uris: [tracks[0].canonical_uri, 'album:7', 'artist:11', SH_URI],
              tracks: tracks.slice(0, 13),
              albums: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2022 }],
              artists: [{ id: 11, name: 'Sefa', albums: 2, tracks: 14 }],
              other: [SH_URI],
            },
          },
          '/discover/describe': {
            body: [{ uri: SH_URI, page: SH_URI, title: 'Late Night Picks', artist: 'Ada', site: 'pubky.app', kind: 'collection' }],
          },
        },
      });
      try {
        await fx.go(pgM, '/favourites');
        await pgM.waitForSelector('#favother [data-ditem]', { timeout: 8000 });
        await pgM.waitForTimeout(200);
        const parts360 = await pgM.evaluate(() => {
          const parts = [...document.querySelectorAll('.page-head .count .count-part')];
          return { count: parts.length, text: document.querySelector('.page-head .count')?.textContent, rects: parts.map((p) => p.getClientRects().length), ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(parts360.count === 4 && parts360.rects.every((n) => n === 1) && parts360.ow <= 0, `360px mixed Bookmarks keeps every count segment unbroken after describe (${JSON.stringify(parts360)})`);
        await page?.screenshot?.({ path: path.join(SHOTS, 'bookmarks-mixed-360.png') }).catch(() => {});
        await pgM.screenshot({ path: path.join(SHOTS, 'bookmarks-mixed-360.png') });
      } finally { await ctxM.close(); }
    }

    // 4. Tag page head keeps Play songs, Shuffle, and + Collection on one row at 320 px 130 % zoom
    {
      const { context, page } = await fx.create(browser, 320, {
        mobile: true, tracks: tracks.slice(0, 6),
        fixtures: {
          '/home/tag': { body: { items: tracks.slice(0, 6).map(taggedSong), tags: [] } },
          ...Object.fromEntries(tracks.slice(0, 6).map((t) => [`/library/tracks/${t.id}`, { body: t }])),
        },
      });
      try {
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/tag/chill');
        await page.waitForFunction(() => !!document.querySelector('#tagshuffle:not([hidden])') && !!document.querySelector('#tagmkcol'), null, { timeout: 8000 });
        await setZoom(page, 1.3);
        await page.waitForTimeout(250);
        const th = await page.evaluate(() => {
          const btns = [...document.querySelector('#tagplay').closest('.actions').children].filter((e) => !e.hidden && e.getClientRects().length).map((e) => {
            const r = e.getBoundingClientRect();
            return { id: e.id, top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height), cut: e.scrollWidth > e.clientWidth + 1 };
          });
          let rows = 0; let bot = -1e9;
          for (const b of [...btns].sort((a, c) => a.top - c.top)) { if (b.top >= bot - 1) { rows++; bot = b.bottom; } else bot = Math.max(bot, b.bottom); }
          return { rows, btns, ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(th.rows === 1 && th.ow <= 0 && !th.btns.some((b) => b.cut), `320px 130% tag head keeps all 3 buttons on one row (${JSON.stringify(th)})`);
        await page.screenshot({ path: path.join(SHOTS, 'tag-head-320-z130.png') });
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
