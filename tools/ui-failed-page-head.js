// A page whose first read failed (Songs, Albums, Artists, Genres, Collections, Radio, Confirm
// matches; a collection) drew only "<reason> Try again": no heading, no library chips, no way back,
// so nothing said which page it was. Now the page keeps its heading (and its library chips where it
// has them) above the notice, and a collection keeps its Back to Collections. Try again, once the
// node answers, draws the page itself.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-failed-page-head.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/failed-page-head-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const BUSY = { status: 500, body: { error: 'the node is busy' } };
// [path, the read that fails, the heading it keeps, its answer once the node answers again
// (none: the fixture's own)]
const PAGES = [
  ['/tracks', '/library/tracks', 'Songs'],
  ['/albums', '/library/albums', 'Albums'],
  ['/artists', '/library/artists', 'Artists'],
  ['/genres', '/library/genres', 'Genres'],
  ['/playlists', '/playlists', 'Collections'],
  ['/radio', '/radio/stations', 'Radio', { body: { stations: [] } }],
  ['/identify', '/library/suggestions/albums', 'Confirm matches', { body: { albums: [], next: null } }],
];

// What the page shows: its visible heading's words (no count), the failed notice, its Try again,
// and the visible library chips
const look = (page) => page.evaluate(() => {
  const m = document.querySelector('#main'); const vis = (e) => e && e.getClientRects().length > 0;
  const h = [...m.querySelectorAll('h1, .page-head h2')].find(vis);
  const n = m.querySelector('[data-failed]');
  return {
    h: h ? [...h.childNodes].filter((x) => x.nodeType === 3).map((x) => x.textContent).join('').trim() : null,
    failed: n ? n.textContent.replace(/\s+/g, ' ').trim() : null,
    retry: !!(n && vis(n.querySelector('[data-retry]'))),
    chips: [...m.querySelectorAll('.libnav [data-libnav]')].filter(vis).map((b) => b.textContent.trim()),
    current: (m.querySelector('.libnav [aria-current="page"]') || {}).textContent || null,
    back: vis(m.querySelector('[data-back]')) ? m.querySelector('[data-back]').textContent.trim() : null,
    ow: document.documentElement.scrollWidth - innerWidth,
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768, 360]) {
      for (const [route, ep, name, answer] of PAGES) {
        const what = `${w} ${route}`;
        const fixtures = { [ep]: BUSY };
        const { page, context, state } = await fx.create(browser, w, { fixtures });
        try {
          await fx.go(page, route);
          const s = await until(async () => { const l = await look(page); return l.failed ? l : null; });
          check(!!s, `${what}: the failed notice shows`);
          if (s) {
            check(s.h === name, `${what}: the page keeps its heading "${name}" (got ${JSON.stringify(s.h)})`);
            check(/the node is busy/.test(s.failed) && s.retry, `${what}: the notice says why and has Try again`);
            check(s.ow <= 0, `${what}: no sideways scroll (${s.ow})`);
            // On a phone a library page keeps its chips, so another part of the library is one tap away
            if (w === 360 && route !== '/identify' && route !== '/playlists') check(s.chips.length > 1 && s.current === name, `${what}: the library chips show, on this page (${s.chips.join('|')} / ${s.current})`);
            if (route === '/tracks' || route === '/identify') await page.screenshot({ path: path.join(shots, `failed${route.replace(/\W+/g, '-')}-${w}.png`) });
            // Try again while it still fails: the heading stays, the focus goes to the new Try again
            // (the old Try again is tagged: Collections and Radio draw no loader, so the old notice stays
            // until the second failure replaces it; only a new Try again counts)
            const reads = () => state.hits.filter((h) => h.v === ep && h.m === 'GET').length; const hits = reads();
            await page.evaluate(() => { document.querySelector('#main [data-failed] [data-retry]').dataset.old = '1'; });
            await page.locator('#main [data-failed] [data-retry]').focus();
            await page.keyboard.press('Enter');
            const again = await until(async () => { if (reads() <= hits) return null; const l = await look(page); const f = await page.evaluate(() => !!document.activeElement.closest('[data-failed]') && document.activeElement.matches('[data-retry]:not([data-old])')); return l.failed && f ? l : null; });
            check(!!again && again.h === name, `${what}: Try again that fails again keeps the heading and the focus on Try again`);
            // The node answers again: Try again draws the page itself
            if (answer) fixtures[ep] = answer; else delete fixtures[ep];
            await page.locator('#main [data-failed] [data-retry]').click();
            const ok = await until(async () => { const l = await look(page); return !l.failed && l.h === name ? l : null; });
            check(!!ok, `${what}: Try again once the node answers draws the page`);
          }
          await fx.cleanCopy(page);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- a collection that couldn't be read keeps its way back ----
      {
        const what = `${w} /playlist/c1`;
        const fixtures = { '/playlists/c1': BUSY };
        const { page, context, state } = await fx.create(browser, w, { fixtures });
        try {
          await fx.go(page, '/playlist/c1');
          const s = await until(async () => { const l = await look(page); return l.failed ? l : null; });
          check(!!s && s.retry, `${what}: the failed notice shows with Try again`);
          check(!!s && /Collections/.test(s.back || ''), `${what}: Back to Collections shows (got ${JSON.stringify(s && s.back)})`);
          if (s) {
            await page.screenshot({ path: path.join(shots, `failed-playlist-${w}.png`) });
            await page.locator('#main [data-back]').click();
            const back = await until(async () => { const l = await look(page); return l.h === 'Collections' && !l.failed ? l : null; });
            check(!!back, `${what}: Back opens Collections`);
          }
          await fx.cleanCopy(page);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
    // ---- a page that reads fine draws as before: one heading, no notice ----
    {
      const { page, context, state } = await fx.create(browser, 1280, {});
      try {
        await fx.go(page, '/tracks');
        const s = await until(async () => { const l = await look(page); return l.h === 'Songs' ? l : null; });
        check(!!s && !s.failed, '1280 /tracks read: Songs, no failed notice');
        check(await page.evaluate(() => document.querySelectorAll('#main .page-head').length) === 1, '1280 /tracks read: one page head');
        check(!state.errors.length, `1280 /tracks read: no page errors ${state.errors.join('; ')}`);
      } catch (e) { failed++; console.log(`FAIL 1280 read: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
