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
const unmatched3 = { ...unmatched, id: 3, title: 'Library Bare Card' };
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
const svcBareRow = {
  uri: 'https://open.qobuz.com/track/202', page: 'https://open.qobuz.com/track/202', title: 'Stream Without Meta', artist: null,
  album: null, image: null, duration_ms: null, in_library: unmatched, kind: 'track', site: 'Qobuz',
  plays_from: { service: 'qobuz', kind: 'track', id: '202', label: 'Qobuz', url: 'https://open.qobuz.com/track/202', mode: 'full' },
  sources: [
    { service: 'qobuz', name: 'Qobuz', url: 'https://open.qobuz.com/track/202', stream_uri: 'qobuz:track:202', label: 'Qobuz', mode: 'full', available: true, duration_ms: null },
    { service: 'tidal', name: 'TIDAL', url: 'https://tidal.com/track/102', stream_uri: 'tidal:track:102', label: 'TIDAL', mode: 'full', available: true, artist: 'Other Artist', album: 'Other Album', duration_ms: 300000 },
  ],
};
const svcNoLibDurRow = {
  uri: 'https://open.qobuz.com/track/203', page: 'https://open.qobuz.com/track/203', title: 'Stream No Dur', artist: 'Stream Artist',
  album: null, image: null, duration_ms: null, in_library: null, kind: 'track', site: 'Qobuz',
  plays_from: { service: 'qobuz', kind: 'track', id: '203', label: 'Qobuz', url: 'https://open.qobuz.com/track/203', mode: 'full' },
  sources: [
    { service: 'qobuz', name: 'Qobuz', url: 'https://open.qobuz.com/track/203', stream_uri: 'qobuz:track:203', label: 'Qobuz', mode: 'full', available: true, duration_ms: null },
    { service: 'tidal', name: 'TIDAL', url: 'https://tidal.com/track/103', stream_uri: 'tidal:track:103', label: 'TIDAL', mode: 'full', available: true, duration_ms: 300000 },
  ],
};
const svcWinDurRow = {
  uri: 'https://open.qobuz.com/track/204', page: 'https://open.qobuz.com/track/204', title: 'Stream Winner Dur', artist: 'Stream Artist',
  album: null, image: null, duration_ms: null, in_library: unmatched, kind: 'track', site: 'Qobuz',
  plays_from: { service: 'qobuz', kind: 'track', id: '204', label: 'Qobuz', url: 'https://open.qobuz.com/track/204', mode: 'full' },
  sources: [
    { service: 'qobuz', name: 'Qobuz', url: 'https://open.qobuz.com/track/204', stream_uri: 'qobuz:track:204', label: 'Qobuz', mode: 'full', available: true, duration_ms: 195000 },
    { service: 'tidal', name: 'TIDAL', url: 'https://tidal.com/track/104', stream_uri: 'tidal:track:104', label: 'TIDAL', mode: 'full', available: true, duration_ms: 300000 },
  ],
};
const libBareRow = {
  uri: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69', page: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69',
  title: unmatched3.title, artist: null, album: null, image: null, duration_ms: null, in_library: unmatched3, kind: 'track', site: 'Your library',
  plays_from: { service: 'library', kind: 'track', id: '3', label: 'Your library', url: null, mode: 'full' },
  sources: [
    { service: 'tidal', name: 'TIDAL', url: 'https://tidal.com/track/105', stream_uri: 'tidal:track:105', label: 'TIDAL', mode: 'full', available: true, duration_ms: 300000 },
  ],
};
const fixtures = {
  '/home/tag': { body: { items: [row, svcRow, svcBareRow, svcNoLibDurRow, svcWinDurRow, libBareRow], tags: [] } },
  '/library/tracks': { body: { tracks: [fx.track, unmatched, unmatched3], next: null } },
  '/library/tracks/2': { body: unmatched },
  '/library/tracks/3': { body: unmatched3 },
};
const labels = (page) => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.textContent.trim()));

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      const { page, context, state } = await fx.create(browser, w, { touch: w < 600, tracks: [fx.track, unmatched, unmatched3], fixtures });
      try {
        await fx.go(page, '/tag/chill');
        await page.waitForSelector('#tagbody [data-smore="0"]', { timeout: 15000 });
        const shell = await page.evaluate(() => document.documentElement.dataset.shell || '');
        check(w >= 600 || shell === 'phone', `${w}: phone shell below 600 px (${shell})`);
        const rowAt = (idx) => page.evaluate((i) => {
          const r = document.querySelectorAll('#tagbody .srow')[i];
          const spans = [...(r ? r.querySelectorAll(':scope > span.muted.small') : [])];
          const dur = spans.length ? spans[spans.length - 1].textContent.trim() : '';
          const sub = r?.querySelector('.sub')?.textContent.trim() || '';
          const alb = r?.querySelector('[data-salbum]')?.getAttribute('href') || '';
          return { dur, sub, alb };
        }, idx);
        const rowInfo = await rowAt(0);
        check(rowInfo.dur === '4:00', `${w}: the library row shows its song length from in_library (${JSON.stringify(rowInfo.dur)})`);
        check(rowInfo.sub.includes('Journey') && rowInfo.alb === '/album/lib-7', `${w}: the library row shows its album and album link from in_library (${JSON.stringify(rowInfo)})`);
        const svcInfo = await rowAt(1);
        check(svcInfo.sub.includes('Complete Album') && !svcInfo.alb, `${w}: a row with its own album name never links to in_library's album (${JSON.stringify(svcInfo)})`);
        const svcBare = await rowAt(2);
        check(!svcBare.sub && !svcBare.alb && !svcBare.dur, `${w}: a streaming-winner row with no artist, album or length leaves them empty instead of reading in_library or another source (${JSON.stringify(svcBare)})`);
        const svcNoLibDur = await rowAt(3);
        check(!svcNoLibDur.dur, `${w}: a streaming-winner row without length never takes a second source's duration (${JSON.stringify(svcNoLibDur)})`);
        const svcWinDur = await rowAt(4);
        check(svcWinDur.dur === '3:15' && !svcWinDur.alb && !svcWinDur.sub.includes('Journey'), `${w}: a streaming-winner row takes its winning source's duration without in_library's album (${JSON.stringify(svcWinDur)})`);
        const libBare = await rowAt(5);
        check(libBare.sub.includes('Sefa, Dr. Peacock') && libBare.sub.includes('Journey') && libBare.alb === '/album/lib-7' && libBare.dur === '4:00', `${w}: a library-winner row with empty card fields uses in_library artists, album and length (${JSON.stringify(libBare)})`);
        await page.screenshot({ path: path.join(SHOTS, `tag-unmatched-rows-${w}.png`) });
        await page.locator('#tagbody .srow').nth(2).hover().catch(() => {});
        await page.click('#tagbody [data-smore="2"]');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 10000 });
        const bareMenu = await labels(page);
        check(!bareMenu.includes('Go to album') && !bareMenu.some((x) => /Sefa|Dr\. Peacock/.test(x)), `${w}: streaming-winner menu omits in_library album and artists (${bareMenu.join(' · ')})`);
        await page.keyboard.press('Escape');
        await page.waitForSelector('.popover.menu[hidden]', { state: 'attached', timeout: 5000 }).catch(() => {});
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
