// A song of the library that is not matched yet, on a tag page (the node lists it by `track:<id>`, as
// discover.rs does for a library song with no address on the web): its row is the library song lib-<id>.
// Its ⋯ offers "Which song is this?…" (before, "Wrong match?…", as for a matched song), and its
// "Go to song page" opens the library song (before, an empty "u-…" page the node can't name).
// At 360 and 412 px (phone shell, touch) and 1280 px.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-tag-page-unmatched-row.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'tag-page-unmatched-row-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const unmatched = { ...fx.track, id: 2, title: 'Not matched yet', mbid: null, canonical_uri: null, canonical: [] };
// discover.rs suggested_discover_items: a library song with no publishable address
const row = {
  uri: 'track:2', title: unmatched.title, artist: 'Sefa, Dr. Peacock', image: null, in_library: unmatched, kind: 'track', site: 'Your library',
  plays_from: { service: 'library', kind: 'track', id: '2', label: 'Your library', url: null, mode: 'full' }, suggested: '#chill',
};
const svcRow = {
  uri: 'https://open.qobuz.com/track/201', page: 'https://open.qobuz.com/track/201', title: 'Stream Song', artist: 'Sefa, Dr. Peacock',
  album: 'Complete Album', image: null, duration_ms: 200000, in_library: unmatched, kind: 'track', site: 'Qobuz',
  plays_from: { service: 'qobuz', kind: 'track', id: '201', label: 'Qobuz', url: 'https://open.qobuz.com/track/201', mode: 'full' },
};
const fixtures = {
  '/home/tag': { body: { items: [row, svcRow], tags: [] } },
  '/library/tracks': { body: { tracks: [fx.track, unmatched], next: null } },
  '/library/tracks/2': { body: unmatched },
};
const labels = (page) => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.textContent.trim()));

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      const { page, context, state } = await fx.create(browser, w, { touch: w < 600, tracks: [fx.track, unmatched], fixtures });
      try {
        await fx.go(page, '/tag/chill');
        await page.waitForSelector('#tagbody [data-smore="0"]', { timeout: 15000 });
        const shell = await page.evaluate(() => document.documentElement.dataset.shell || '');
        check(w >= 600 || shell === 'phone', `${w}: phone shell below 600 px (${shell})`);
        const rowInfo = await page.evaluate(() => {
          const r = document.querySelector('#tagbody .srow');
          const spans = [...r.querySelectorAll(':scope > span.muted.small')];
          const dur = spans.length ? spans[spans.length - 1].textContent.trim() : '';
          const sub = r.querySelector('.sub')?.textContent.trim() || '';
          const alb = r.querySelector('[data-salbum]')?.getAttribute('href') || '';
          return { dur, sub, alb };
        });
        check(rowInfo.dur === '4:00', `${w}: the library row shows its song length from in_library (${JSON.stringify(rowInfo.dur)})`);
        check(rowInfo.sub.includes('Journey') && rowInfo.alb === '/album/lib-7', `${w}: the library row shows its album and album link from in_library (${JSON.stringify(rowInfo)})`);
        const svcInfo = await page.evaluate(() => {
          const r = document.querySelectorAll('#tagbody .srow')[1];
          return { sub: r?.querySelector('.sub')?.textContent.trim() || '', alb: r?.querySelector('[data-salbum]')?.getAttribute('href') || '' };
        });
        check(svcInfo.sub.includes('Complete Album') && !svcInfo.alb, `${w}: a row with its own album name never links to in_library's album (${JSON.stringify(svcInfo)})`);
        const tagWide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(tagWide <= 0, `${w}: the tag page is no wider than the screen (${tagWide})`);
        await page.locator('#tagbody .srow').first().hover().catch(() => {}); // (the ⋯ shows on hover with a mouse)
        await page.click('#tagbody [data-smore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 10000 });
        const l = await labels(page);
        await page.screenshot({ path: path.join(SHOTS, `tag-unmatched-menu-${w}.png`) });
        check(l.includes('Which song is this?…') && !l.includes('Wrong match?…'), `${w}: the unmatched row's ⋯ offers Which song is this?…, not Wrong match?… (${l.join(' · ')})`);
        const go = await page.$('.popover.menu:not([hidden]) .pop-item:has-text("Go to song page")');
        check(!!go, `${w}: the row's ⋯ has Go to song page`);
        if (go) {
          await go.click();
          await page.waitForFunction(() => /^\/song\//.test(location.pathname), null, { timeout: 10000 }).catch(() => {});
          const where = await page.evaluate(() => decodeURIComponent(location.pathname));
          const head = await page.waitForFunction(() => { const h = document.querySelector('#main h1'); return h && h.textContent.trim(); }, null, { timeout: 10000 }).then((h) => h.jsonValue(), () => '');
          await page.screenshot({ path: path.join(SHOTS, `tag-unmatched-songpage-${w}.png`) });
          check(where === '/song/lib-2' && head === 'Not matched yet', `${w}: Go to song page opens the library song (${where}, "${head}")`);
        }
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(wide <= 0, `${w}: the song page is no wider than the screen (${wide})`);
        check(!state.errors.length, `${w}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
