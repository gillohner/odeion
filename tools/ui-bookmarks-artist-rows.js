// Bookmarked artists are the same rows as Library › Artists: initials, name, "N albums · N songs", the chevron.
// Before, Bookmarks drew them as plain name chips, the look of the library's tabs and of tags.
//   * #favartists has one row per artist, no chip, with the markup Library › Artists draws for that artist;
//   * a click on a row opens the artist's page; on the desktop the keyboard reaches the row and Enter opens it;
//   * a right click has Go to artist and Tag…, as in Library › Artists;
//   * the Bookmarks filter hides the artists it doesn't match, and the Artists section when none is left;
//   * the last song gone in a redraw while the keyboard was on it: the focus goes on to the first artist row;
//   * nothing wider than the screen; on the phone each row is at least 44 px high.
// At 1280, 1024 and 768 px, and the phone shell at 412 px. Isolated API fixtures; no node needed.
//   node tools/ui-bookmarks-artist-rows.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'bookmarks-artist-rows-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// The node's ArtistSummary (pm-library db.rs), as GET /v1/bookmarks and GET /v1/library/artists answer it
const artists = [
  { id: 11, name: 'Sefa', mbid: null, albums: 2, tracks: 14 },
  { id: 22, name: 'Dr. Peacock', mbid: null, albums: 1, tracks: 3 },
  { id: 33, name: 'Godspeed You! Black Emperor', mbid: null, albums: 0, tracks: 1 },
];
// More than 12 bookmarks: the page has its filter
const albums = Array.from({ length: 11 }, (_, i) => ({ id: 100 + i, title: `Album ${i + 1}`, album_artist: 'Sefa', year: 2000 + i }));
const bm = { uris: [fx.SONG], tracks: [fx.track], albums, artists, other: [] };
const fixtures = {
  '/me': { body: { role: 'owner', key: null, zones: null } },
  '/pubky': { body: { user: 'pb' + 'o'.repeat(50) } },
  '/favourites': { body: bm }, '/bookmarks': { body: bm },
  '/library/artists': { body: artists },
};
const rowsIn = (page, sel) => page.evaluate((sel) => [...document.querySelectorAll(`${sel} [data-artist]`)].filter((e) => !e.hidden && e.getClientRects().length).map((e) => {
  const r = e.getBoundingClientRect();
  return { id: e.dataset.artist, tag: e.tagName, cls: e.className, avatar: !!e.querySelector(':scope > .avatar'), name: e.querySelector('.name')?.textContent || '', sub: e.querySelector('.sub')?.textContent || '', chevron: !!e.querySelector(':scope > svg.ic.right'), h: r.height, right: r.right };
}), sel);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await wait(50); } };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412]) {
      const at = `${width}`; const phone = width < 600;
      const { page, context } = await fx.create(browser, width, { role: 'owner', tracks: [fx.track], mobile: phone, fixtures });
      try {
        // (the node's events: a library_changed is sent from here)
        let socket = null;
        await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
        // Library › Artists: the rows to match
        await fx.go(page, '/artists');
        await page.waitForSelector('#artistlist [data-artist]', { timeout: 10000 });
        const lib = await rowsIn(page, '#artistlist');
        await fx.go(page, '/favourites');
        const found = await page.waitForSelector('#favartists', { timeout: 10000 }).then(() => true, () => false);
        check(found, `${at}: Bookmarks has its Artists section`);
        if (!found) continue;
        await page.locator('#favartists').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `bookmarks-artists-${width}.png`) });
        const rows = await rowsIn(page, '#favartists');
        const chips = await page.locator('#favartists .chip').count();
        check(chips === 0, `${at}: no artist chips in Bookmarks (${chips})`);
        check(rows.length === 3, `${at}: one row per bookmarked artist (${rows.length})`);
        // (Library › Artists sorts by name: each artist's row is compared with its own)
        const libOf = new Map(lib.map((r) => [r.id, r]));
        const same = rows.length === lib.length && rows.every((r) => libOf.has(r.id) && JSON.stringify({ ...r, h: 0, right: 0 }) === JSON.stringify({ ...libOf.get(r.id), h: 0, right: 0 }));
        check(same, `${at}: each row is drawn as in Library › Artists (${JSON.stringify(rows.map((r) => r.sub))} / ${JSON.stringify(lib.map((r) => r.sub))})`);
        check(rows[0] && rows[0].avatar && rows[0].chevron && rows[0].name === 'Sefa' && rows[0].sub === '2 albums · 14 songs', `${at}: initials, name, "2 albums · 14 songs" and the chevron (${JSON.stringify(rows[0])})`);
        check(rows[2] && rows[2].sub === '1 song', `${at}: an artist with no album says its songs only (${rows[2] && rows[2].sub})`);
        if (phone) check(rows.every((r) => r.h >= 44), `${at}: each row is at least 44 px high (${rows.map((r) => Math.round(r.h)).join(', ')})`);
        const fit = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, main: (() => { const m = document.querySelector('#main'); return m ? m.scrollWidth - m.clientWidth : 0; })() }));
        check(fit.doc <= 0 && fit.main <= 0 && rows.every((r) => r.right <= width), `${at}: nothing wider than the screen (${JSON.stringify(fit)})`);

        // The filter: matching artists stay, the others hide, the section goes when none is left
        const filter = page.locator('#filter');
        check(await filter.count() === 1, `${at}: Bookmarks has its filter (13+ bookmarks)`);
        if (await filter.count()) {
          await filter.fill('peac');
          const left = await until(async () => { const r = await rowsIn(page, '#favartists'); return r.length === 1 ? r : null; });
          check(!!left && left[0].name === 'Dr. Peacock', `${at}: the filter leaves the matching artist only (${JSON.stringify(left && left.map((r) => r.name))})`);
          await filter.fill('zzz-nothing');
          const gone = await until(() => page.evaluate(() => document.querySelector('#favartists')?.hidden === true));
          check(gone, `${at}: no artist matches: the Artists section is hidden`);
          await filter.fill('');
          const back = await until(async () => (await rowsIn(page, '#favartists')).length === 3);
          check(back, `${at}: the filter emptied: all three rows again`);
        }

        // A right click: Go to artist and Tag…, as in Library › Artists
        if (!phone) {
          await page.locator('#favartists [data-artist="22"]').click({ button: 'right' });
          const items = await until(() => page.evaluate(() => { const m = [...document.querySelectorAll('.menu')].find((x) => !x.hidden && x.getClientRects().length); return m ? [...m.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent.trim()) : null; }));
          check(!!items && items.some((t) => /Go to artist/.test(t)) && items.some((t) => /^Tag…/.test(t)), `${at}: a right click has Go to artist and Tag… (${JSON.stringify(items)})`);
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => ![...document.querySelectorAll('.menu')].some((x) => !x.hidden && x.getClientRects().length)));
        }

        // The keyboard: the row is reachable and Enter opens the artist (desktop)
        if (!phone) {
          const focusable = await page.evaluate(() => { const r = document.querySelector('#favartists [data-artist="11"]'); return !!r && r.tabIndex === 0 && r.getAttribute('role') === 'button'; });
          check(focusable, `${at}: the row is in the Tab order as a button`);
          await page.locator('#favartists [data-artist="11"]').focus();
          await page.keyboard.press('Enter');
          const opened = await until(() => page.evaluate(() => location.pathname === '/artist/lib-11'));
          check(opened, `${at}: Enter on the row opens the artist (${await page.evaluate(() => location.pathname)})`);
          await page.goBack();
          await page.waitForSelector('#favartists [data-artist]', { timeout: 10000 });
        }

        // A click opens the artist
        await page.locator('#favartists [data-artist="22"]').click();
        const opened = await until(() => page.evaluate(() => location.pathname === '/artist/lib-22'));
        check(opened, `${at}: a click on the row opens the artist (${await page.evaluate(() => location.pathname)})`);

        // The last song leaves Bookmarks (another device: the node says the library changed) while the keyboard
        // is on its heart: the page draws again and the focus goes on to the first artist row, drawn in that same
        // step, not to the page's start
        if (!phone) {
          await fx.go(page, '/favourites');
          await page.waitForSelector('#favsongs .track [data-act="fav"]', { timeout: 10000 });
          await until(() => socket);
          fixtures['/favourites'].body = fixtures['/bookmarks'].body = { ...bm, uris: [], tracks: [] };
          try {
            await page.locator('#favsongs .track [data-act="fav"]').first().focus();
            socket.send(JSON.stringify({ type: 'library_changed' }));
            const gone = await until(() => page.evaluate(() => !document.querySelector('#favsongs')));
            check(gone, `${at}: the song that left Bookmarks is gone from the page`);
            const on = await until(() => page.evaluate(() => (document.activeElement?.matches('#favartists [data-artist]') ? document.activeElement.dataset.artist : null)));
            check(on === '11', `${at}: the focus goes on to the first artist row (${on || await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);
          } finally {
            fixtures['/favourites'].body = fixtures['/bookmarks'].body = bm;
          }
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
