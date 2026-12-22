// A song, album or artist page's address holds its id as one segment (encodeURIComponent, as the
// node's /v1/item/ ask does): an id with `/`, `../` or `%` in it keeps its own page for Reload,
// Back and a copied link (before, the browser resolved the `../` in /album/<id> and the address
// was another page's: Reload opened Collections). At 1280, 1024, 768 and 360 px (phone sheets):
//   * the Top result's link (an album whose id has `/../../` in it) points at /album/<the id, encoded>;
//   * opening it, the address is that one, and the page asks the node for that id;
//   * the page's ⋯ › Copy link copies that address;
//   * a song row on it (a song whose id has `/../` too): its title links to /song/<the id, encoded>,
//     and the row's ⋯ › Copy link copies that address (before, /song/<the id> as it is, whose `../`
//     the browser resolves to another page);
//   * on Songs, a library song row's ⋯ › Copy link copies the address its title links to (both
//     built the same way, through the page paths);
//   * Reload, and Back from another page, open the same album again (not Collections);
//   * every page path still round-trips (window.pmRoutes.check), with odd ids among them.
// Isolated API fixtures; no node needed.
//   node tools/ui-item-address.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const ui = require('./ui-src');
const STATIC = path.join(path.resolve(process.argv[2] || path.join(__dirname, '..')), 'crates/pm-web/static');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'item-address-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ID = 'mb-x/../../playlists';
const ENC = `/album/${encodeURIComponent(ID)}`;
// The album page the node answers for that id: the fixture's library album, under the odd id
const SONG_ID = 'mb-y/../../albums';
const SONG_ENC = `/song/${encodeURIComponent(SONG_ID)}`;
const PAGE0 = fx.itemPage('album', 'lib-7', [fx.track]);
const PAGE = { ...PAGE0, id: ID, source_id: 'global', title: 'Journey', songs: PAGE0.songs.map((t) => ({ ...t, id: SONG_ID })) };
const hit = { kind: 'album', id: ID, title: 'Journey', subtitle: 'Sefa', keys: [], also: [], exact: true, sources: ['library'] };
const heading = (page) => page.waitForFunction(() => /Journey/.test(document.querySelector('#main h1')?.textContent || ''), null, { timeout: 6000 }).then(() => true, () => false);
const asks = (state) => state.hits.filter((h) => h.m === 'GET' && h.v.startsWith('/item/album/') && !h.v.endsWith('/extras')).length;

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 1024, 768, 360]) {
      const at = `${w}px`;
      const run = await fx.create(browser, w, { ...(w < 600 ? { mobile: true } : {}), searchHits: [hit], fixtures: { [`/item/album/${encodeURIComponent(ID)}`]: { body: PAGE } } });
      const { page, state, context } = run;
      try {
        // (the fixture takes the `.` in that address for a file's: the page, as the node serves it for /album/{id})
        await context.route((u) => u.pathname === ENC, (r) => r.fulfill({ contentType: 'text/html', body: ui.read(STATIC, 'index.html') }));
        await context.addInitScript(() => { try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__copied = t; } } }); } catch { /* read-only */ } });
        await fx.go(page, `/search?q=${encodeURIComponent('Journey')}`);
        const link = page.locator('#stop [data-sopen="top"]');
        const there = await link.waitFor({ timeout: 6000 }).then(() => true, () => false);
        check(there, `${at}: Search shows the album as its Top result`);
        if (!there) continue;
        const href = await link.getAttribute('href');
        check(href === ENC, `${at}: the Top result's link is ${ENC} (${href})`);
        // ---- Opening it ----
        let n = asks(state);
        await link.click();
        const drawn = await heading(page);
        const where = await page.evaluate(() => location.pathname);
        check(drawn && where === ENC, `${at}: opened, the album is drawn and the address is its own (${where})`);
        check(asks(state) > n && state.hits.some((h) => h.v === `/item/album/${encodeURIComponent(ID)}`), `${at}: the page asked the node for that id`);
        if (w === 1280) await page.screenshot({ path: path.join(SHOTS, `album-${w}.png`) });
        // ---- ⋯ › Copy link ----
        await page.click('#imore'); await page.waitForSelector('.popover.menu:not([hidden]) [data-mi]');
        await page.locator('.popover.menu:not([hidden]) [data-mi]', { hasText: 'Copy link' }).click(); await sleep(300);
        const copied = await page.evaluate(() => window.__copied || '');
        check(copied === fx.ORIGIN + ENC, `${at}: Copy link copies ${ENC} (${copied})`);
        // ---- A song row: its title link and its ⋯ › Copy link ----
        const row = page.locator('#main .srow[data-srow="0"]');
        const songHref = await row.locator('[data-ssong]').getAttribute('href').catch(() => null);
        check(songHref === SONG_ENC, `${at}: the song row's title links to ${SONG_ENC} (${songHref})`);
        await page.evaluate(() => { window.__copied = ''; });
        await row.locator('[data-smore]').click(); await page.waitForSelector('.popover.menu:not([hidden]) [data-mi]');
        await page.locator('.popover.menu:not([hidden]) [data-mi]', { hasText: 'Copy link' }).click(); await sleep(300);
        const rowCopied = await page.evaluate(() => window.__copied || '');
        check(rowCopied === fx.ORIGIN + SONG_ENC, `${at}: the song row's ⋯ › Copy link copies ${SONG_ENC}, the same as its title link (${rowCopied})`);
        if (w === 1280) await page.screenshot({ path: path.join(SHOTS, `song-row-copied-${w}.png`) });
        // ---- Reload ----
        n = asks(state);
        await page.reload(); const again = await heading(page);
        const afterReload = await page.evaluate(() => location.pathname);
        check(again && afterReload === ENC && asks(state) > n, `${at}: Reload opens the same album (${afterReload})`);
        // ---- Back from another page ----
        await fx.go(page, '/albums'); await page.waitForFunction(() => location.pathname === '/albums');
        n = asks(state);
        await page.goBack(); const back = await heading(page);
        const afterBack = await page.evaluate(() => location.pathname);
        check(back && afterBack === ENC && asks(state) > n, `${at}: Back from Albums opens the same album, not another page (${afterBack})`);
        if (w === 1280) await page.screenshot({ path: path.join(SHOTS, `album-back-${w}.png`) });
        // ---- The route table ----
        const rt = await page.evaluate(() => window.pmRoutes && window.pmRoutes.check());
        check(Array.isArray(rt) && rt.length && rt.every((l) => l.startsWith('ok')), `${at}: every page path round-trips (${(rt || []).filter((l) => !l.startsWith('ok')).join(' | ') || `${(rt || []).length} ok`})`);
        check(Array.isArray(rt) && rt.some((l) => l.includes('%2F')), `${at}: odd ids are among them`);
        // ---- Songs: a library song row's ⋯ › Copy link copies what its title links to ----
        await fx.go(page, '/tracks'); await page.waitForSelector('#tracklist .track');
        const lib = page.locator('#tracklist .track').first();
        const libHref = await lib.locator('a[data-act="song"]').getAttribute('href');
        await page.evaluate(() => { window.__copied = ''; });
        if (w >= 600) await lib.hover();
        await lib.locator('[data-act="more"]').click(); await page.waitForSelector('.popover.menu:not([hidden]) [data-mi]');
        await page.locator('.popover.menu:not([hidden]) [data-mi]', { hasText: 'Copy link' }).click(); await sleep(300);
        const libCopied = await page.evaluate(() => window.__copied || '');
        check(!!libHref && libCopied === fx.ORIGIN + libHref, `${at}: on Songs, a row's ⋯ › Copy link copies its title's link ${libHref} (${libCopied})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
