// A read of your services that failed once is not kept as "no services": the next page that needs
// them reads them again. Real candidate assets on the fixture origin (tools/ui-fixture.js); the
// node's GET /v1/sources answers 500 while Home (and its Get started card) or the Sources page is
// drawn, then works again:
//   * Search, opened from the search box afterwards, has the TIDAL and Qobuz chips (before: only
//     Everywhere, Library and Pubky until the page was reloaded);
//   * Sources says it couldn't read them, with Try again, as before (tools/ui-failed-reads.js).
//   node tools/ui-sources-read-heal.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'sources-read-heal-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };
const DOWN = { status: 500, body: { error: 'the node is busy' } };
const SOURCES = [['tidal', 'TIDAL'], ['qobuz', 'Qobuz']].map(([id, name]) => ({ id, name, description: '', enabled: true, status: 'signed in', features: ['search'] }));
// Home's Get started card, shown: its music step reads the services too when Home's read failed
const SETUP = { '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'music', done: false, optional: false }] } }, '/library/folders/suggest': { body: [] }, '/homeserver/bundled': { body: { configured: false, reachable: false } } };
const reads = (state) => state.hits.filter((h) => h.v === '/sources' && h.m === 'GET').length;
const chips = (page) => page.evaluate(() => [...document.querySelectorAll('#scopechips [data-scope-in]')].map((b) => b.dataset.scopeIn));
// From the search box, as a person would: the page is not loaded again
const searchFromBox = async (page) => {
  const box = page.locator('#search'); // (in the top bar at every web width)
  await box.fill('Journey'); await box.press('Enter');
  await page.waitForFunction(() => window.pmLastSearch && window.pmLastSearch.q === 'Journey', null, { timeout: 5000 }).catch(() => {});
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768]) {
      const at = `${width}px`;
      // ---- Home, with its Get started card -------------------------------------------------------
      {
        const { context, page, state } = await fx.create(browser, width, { fixtures: { '/sources': DOWN, ...SETUP } });
        await fx.go(page, '/');
        const drawn = await until(() => page.evaluate(() => { const b = document.querySelector('#h-setup'); return !!b && b.innerHTML.trim().length > 0; }));
        check(drawn, `${at} Home: the Get started card is drawn while the services can't be read`);
        await sleep(300);
        const before = reads(state);
        check(before >= 2, `${at} Home: the services were asked for and the read failed (${before} reads)`);
        await page.screenshot({ path: path.join(SHOTS, `home-failed-${width}.png`) });
        state.fixtures['/sources'] = { body: SOURCES };
        await searchFromBox(page);
        const ids = await until(async () => { const c = await chips(page); return c.includes('tidal') && c.includes('qobuz') && c; });
        check(!!ids, `${at} Home then Search: the TIDAL and Qobuz chips are there once the services answer (${(await chips(page)).join(',') || 'no chips'})`);
        check(reads(state) > before, `${at} Home then Search: Search asked for the services again (${reads(state)} reads)`);
        await page.screenshot({ path: path.join(SHOTS, `home-then-search-${width}.png`) });
        check(!state.errors.length, `${at} Home: no page error (${state.errors.join(' | ') || 'none'})`);
        await context.close();
      }
      // ---- Home while a scan runs: the card, drawn again every 1.5 s, doesn't ask --------------------
      // (only its Play from line needs the services, and that line isn't drawn while the files are read;
      // without the card's scan check every redraw asked again while the read kept failing)
      {
        const SCANNING = { body: { name: 'Fixture node', offline: false, scanning: true, library: { tracks: 3, albums: 1, artists: 1, files: 3, missing_files: 0 } } };
        const { context, page, state } = await fx.create(browser, width, { fixtures: { '/sources': DOWN, '/info': SCANNING, ...SETUP } });
        await fx.go(page, '/');
        const counting = await until(() => page.evaluate(() => /Reading your files/.test((document.querySelector('#h-setup') || {}).textContent || '')));
        check(counting, `${at} Home while scanning: the Get started card counts the files`);
        const cardDraws = () => state.hits.filter((h) => h.v === '/me/first-steps' && h.m === 'GET').length;
        await sleep(300);
        const before = reads(state); const drawsBefore = cardDraws();
        await sleep(4500); // two or three of the card's 1.5 s redraws
        const redrawn = cardDraws() - drawsBefore;
        check(redrawn >= 2, `${at} Home while scanning: the card was drawn again (${redrawn} times in 4.5 s)`);
        check(reads(state) === before, `${at} Home while scanning: the card's redraws don't ask for the services (${before} reads, then ${reads(state)})`);
        check(!state.errors.length, `${at} Home while scanning: no page error (${state.errors.join(' | ') || 'none'})`);
        await context.close();
      }
      // ---- Sources ---------------------------------------------------------------------------------
      {
        const { context, page, state } = await fx.create(browser, width, { fixtures: { '/sources': DOWN } });
        await fx.go(page, '/sources');
        const said = await until(() => page.evaluate(() => { const n = document.querySelector('#main [data-failed]'); return !!n && /Couldn.t read the services/.test(n.textContent) && !!n.querySelector('[data-retry]'); }));
        check(said, `${at} Sources: no list is said, with Try again`);
        const tabs = await page.evaluate(() => [...document.querySelectorAll('#main [data-srctab]')].map((b) => b.dataset.srctab).join());
        check(tabs === 'library', `${at} Sources: Your library only, no service drawn from a list not read (${tabs || 'no tabs'})`);
        await page.screenshot({ path: path.join(SHOTS, `sources-failed-${width}.png`) });
        const before = reads(state);
        state.fixtures['/sources'] = { body: SOURCES };
        await searchFromBox(page);
        const ids = await until(async () => { const c = await chips(page); return c.includes('tidal') && c.includes('qobuz') && c; });
        check(!!ids, `${at} Sources then Search: the TIDAL and Qobuz chips are there once the services answer (${(await chips(page)).join(',') || 'no chips'})`);
        check(reads(state) > before, `${at} Sources then Search: Search asked for the services again (${reads(state)} reads)`);
        await page.screenshot({ path: path.join(SHOTS, `sources-then-search-${width}.png`) });
        check(!state.errors.length, `${at} Sources: no page error (${state.errors.join(' | ') || 'none'})`);
        await context.close();
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
