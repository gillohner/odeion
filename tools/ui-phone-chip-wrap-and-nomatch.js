// Phone wrapped chips & Search #snomatch spacing regression check:
//   * On phone widths and Layout > Phone (320, 360, 412 Android, 360 at 200% text zoom,
//     800 Layout > Phone), a long unbroken artist row in Bookmarks (#favartists), Person external links,
//     and Search site facets wrap inside #main without widening #main or clipping past the viewport,
//     while horizontal chip strips (.libnav, #scopechips) stay single-line.
//   * In Search results, #snomatch ("No exact match. The closest results are below.") keeps >= 14 px
//     above the first result section on every shell and clears phone Select's negative top margin.
// Real candidate assets, isolated responses: node tools/ui-phone-chip-wrap-and-nomatch.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-chip-wrap-and-nomatch-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (ok) passed++; else failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, pct) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${pct}%; text-size-adjust: ${pct}%; }` });

const SONG1 = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const PUBKEY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const LONG_HOST = 'averylongunbrokendomainnameexampleforsomeone.example.org';
const LONG_SITE2 = 'anotherverylongunbrokensitenameexample.example.net';
const track1 = { ...fx.track, id: 1, title: 'Journey Through Time', canonical_uri: SONG1 };
const track2 = { ...fx.track, id: 2, title: 'Ambient Drift', canonical_uri: 'https://musicbrainz.org/recording/0d4a6c1e-5b0f-4e9a-9f3c-2a7e8b1c6d55' };

const configs = [
  { name: '320-phone', w: 320, h: 640, mobile: true, touch: true, android: false, layoutPhone: false, zoom: 100 },
  { name: '360-phone', w: 360, h: 800, mobile: true, touch: true, android: false, layoutPhone: false, zoom: 100 },
  { name: '412-android', w: 412, h: 915, mobile: true, touch: true, android: true, layoutPhone: false, zoom: 100 },
  { name: '360-zoom200', w: 360, h: 800, mobile: true, touch: true, android: false, layoutPhone: false, zoom: 200 },
  { name: '800-layout-phone', w: 800, h: 900, mobile: false, touch: false, android: false, layoutPhone: true, zoom: 100 },
  { name: '1280-desktop', w: 1280, h: 900, mobile: false, touch: false, android: false, layoutPhone: false, zoom: 100 },
];

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const cfg of configs) {
      const phone = cfg.w < 600 || cfg.layoutPhone;
      const { page, context, state } = await fx.create(browser, cfg.w, {
        mobile: cfg.mobile,
        touch: cfg.touch,
        tracks: [track1, track2],
        fixtures: {
          '/favourites': { body: { uris: [], albums: [], artists: [{ id: 11, name: LONG_HOST }], tracks: [], other: [] } },
          [`/profiles/${PUBKEY}`]: {
            body: {
              key: PUBKEY, name: 'Elena Vance', bio: 'Bio', followers: 1, following_count: 1,
              profile_url: `https://pubky.app/profile/${PUBKEY}`,
              links: [{ title: LONG_HOST, url: `https://${LONG_HOST}` }],
              tags: [['ambient', 9]], tagged: [],
            },
          },
          [`/shared/${PUBKEY}/playlists`]: { body: [] },
        },
      });
      if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      if (cfg.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
      await page.setViewportSize({ width: cfg.w, height: cfg.h });
      await context.route(/\/v1\/search\?/, (r) => {
        const answers = [
          {
            source: 'library', status: 'ok', ms: 2,
            hits: [
              { kind: 'song', id: 'lib-1', title: 'Midnight Echoes', subtitle: 'Sefa', keys: ['track:1'], track_id: 1 },
              { kind: 'song', id: 'lib-2', title: 'Ambient Drift', subtitle: 'Sefa', keys: ['track:2'], track_id: 2 },
            ],
          },
          {
            source: 'pubky', status: 'ok', ms: 10,
            hits: [
              { kind: 'concert', id: 'c-1', title: 'Live Set', subtitle: 'Amsterdam', keys: [], site: LONG_HOST, page: `https://${LONG_HOST}/1` },
              ...Array.from({ length: 11 }, (_, i) => ({ kind: 'concert', id: `m-${i}`, title: `Live Set ${i + 2}`, subtitle: 'Amsterdam', keys: [], site: LONG_HOST, page: `https://${LONG_HOST}/m${i}` })), // (its count has two digits)
              { kind: 'concert', id: 'c-2', title: 'Club Night', subtitle: 'Berlin', keys: [], site: LONG_SITE2, page: `https://${LONG_SITE2}/2` },
            ],
          },
        ];
        return r.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'library,pubky' }, body: answers.map((a) => JSON.stringify(a)).join('\n') + '\n' });
      });

      try {
        // 1. A long Bookmarks artist row (phone / Layout > Phone)
        if (phone) {
          await fx.go(page, '/favourites');
          if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
          await page.waitForSelector('#favartists [data-artist]');
          await page.waitForTimeout(200);
          const fav = await page.evaluate(() => {
            const m = document.querySelector('#main');
            const c = document.querySelector('#favartists [data-artist]');
            const mb = m.getBoundingClientRect();
            const cb = c.getBoundingClientRect();
            const libChip = [...document.querySelectorAll('.libnav .chip')]
              .find((el) => /Your library|Collections/i.test(el.textContent))
              || document.querySelector('.libnav .chip');
            let libLines = 0;
            let libWrap = '';
            if (libChip) {
              const r = document.createRange();
              r.selectNodeContents(libChip);
              libLines = r.getClientRects().length;
              libWrap = getComputedStyle(libChip).overflowWrap;
            }
            return {
              docOv: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              mainOv: m.scrollWidth - m.clientWidth,
              fitsMain: cb.right <= mb.right - parseFloat(getComputedStyle(m).paddingRight) + 1,
              h: Math.round(cb.height),
              textH: (() => { const r = document.createRange(); r.selectNodeContents(c.querySelector('.name')); return Math.round(r.getClientRects()[0].height); })(),
              libLines,
              libWrap,
            };
          });
          check(fav.docOv <= 0 && fav.mainOv <= 0 && fav.fitsMain, `${cfg.name} Bookmarks long artist row fits inside #main (doc=${fav.docOv}, main=${fav.mainOv}, fits=${fav.fitsMain}, h=${fav.h})`);
          check(cfg.zoom === 100 ? fav.textH < 22 : fav.textH >= 24, `${cfg.name} the text is ${cfg.zoom === 100 ? 'at its own size' : 'enlarged'} (${fav.textH} px high)`);
          check(fav.libLines === 1 && fav.libWrap === 'normal', `${cfg.name} .libnav chip stays single-line (lines=${fav.libLines}, wrap=${fav.libWrap})`);
          if (cfg.name === '320-phone' || cfg.name === '360-zoom200') await page.screenshot({ path: path.join(SHOTS, `bookmarks-chip-${cfg.name}.png`) });

          // 2. Person external link chip wrapping
          await fx.go(page, `/person/${PUBKEY}`);
          if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
          await page.waitForSelector('.hero.person .chips .chip');
          await page.waitForTimeout(200);
          const per = await page.evaluate(() => {
            const m = document.querySelector('#main');
            const c = document.querySelector('.hero.person .chips .chip');
            const mb = m.getBoundingClientRect();
            const cb = c.getBoundingClientRect();
            return {
              docOv: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              mainOv: m.scrollWidth - m.clientWidth,
              fitsMain: cb.right <= mb.right - parseFloat(getComputedStyle(m).paddingRight) + 1,
              h: Math.round(cb.height),
            };
          });
          check(per.docOv <= 0 && per.mainOv <= 0 && per.fitsMain, `${cfg.name} Person long link chip fits inside #main (doc=${per.docOv}, main=${per.mainOv}, fits=${per.fitsMain}, h=${per.h})`);
          if (cfg.name === '320-phone' || cfg.name === '360-zoom200') await page.screenshot({ path: path.join(SHOTS, `person-chip-${cfg.name}.png`) });
        }

        // 3. Search site facet chip wrapping & #snomatch -> .section vertical gap
        await fx.go(page, '/search?q=noexactmatchquery');
        if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
        await page.waitForSelector('#snomatch');
        if (phone) {
          await page.waitForSelector('[data-sfilters]');
          await page.click('[data-sfilters]');
          await page.waitForSelector('#sfacets:not([hidden]) .chip');
        }
        await page.waitForTimeout(200);
        const srch = await page.evaluate(() => {
          const m = document.querySelector('#main');
          const mb = m.getBoundingClientRect();
          const siteChip = [...document.querySelectorAll('#sresults .facets .chip')].find((e) => e.textContent.includes('averylong'));
          const sb = siteChip ? siteChip.getBoundingClientRect() : null;
          const nm = document.querySelector('#snomatch');
          const sec = nm && nm.nextElementSibling;
          const nb = nm ? nm.getBoundingClientRect() : null;
          const secb = sec ? sec.getBoundingClientRect() : null;
          const sel = sec ? sec.querySelector('.selstart') : null;
          if (nm) nm.scrollIntoView({ block: 'center' });
          const nbc = nm ? nm.getBoundingClientRect() : null;
          const hitOnText = nbc ? document.elementFromPoint(nbc.left + nbc.width - 10, nbc.bottom - 2) : null;
          return {
            docOv: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            mainOv: m.scrollWidth - m.clientWidth,
            countText: siteChip ? siteChip.querySelector('.muted').textContent.trim() : '',
            countLines: siteChip ? (() => { const n = siteChip.querySelector('.muted'); const r = document.createRange(); r.selectNodeContents(n); return r.getClientRects().length; })() : 0,
            siteFits: sb ? sb.right <= mb.right - parseFloat(getComputedStyle(m).paddingRight) + 1 : false,
            nmGap: nb && secb ? Math.round(secb.top - nb.bottom) : null,
            textHitSelect: !!(hitOnText && sel && (hitOnText === sel || sel.contains(hitOnText))),
          };
        });
        check(srch.docOv <= 0 && srch.mainOv <= 0 && srch.siteFits, `${cfg.name} Search long site chip fits inside #main (doc=${srch.docOv}, main=${srch.mainOv}, fits=${srch.siteFits})`);
        check(srch.countLines === 1 && srch.countText === '12', `${cfg.name} Search site chip's count stays in one piece (${srch.countText}, ${srch.countLines})`);
        check(srch.nmGap != null && srch.nmGap >= 24 && !srch.textHitSelect, `${cfg.name} Search #snomatch keeps >= 24 px above first section and clear of Select (gap=${srch.nmGap}, hitSel=${srch.textHitSelect})`);
        if (cfg.name === '320-phone' || cfg.name === '360-phone' || cfg.name === '1280-desktop') {
          await page.screenshot({ path: path.join(SHOTS, `search-nomatch-${cfg.name}.png`) });
        }
        check(!state.errors.length, `${cfg.name} no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
