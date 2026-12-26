// The Collections page's filter. Songs, Albums, Artists and Genres have a filter in their head
// once the list is longer than a dozen; Collections had none, so a library with dozens of
// collections meant scrolling the list for one. Now past 12 collections the head has "Filter
// collections" (on a phone, "Filter"): typing shows only the collections whose name or description
// has the text (any case, spaces around it ignored), the head's count says how many show, a line
// says when none does, Escape empties it, and a row found that way opens its collection; smart
// collections below stay as they are. With 12 collections or fewer there is no filter.
// At 1280, 1024, 768, 412 and 360 px.
//   node tools/ui-collections-filter.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'collections-filter-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const ITEMS = [
  { id: 'c1', name: 'Ambient Mornings', description: 'Soft synths and piano', items: 8 },
  { id: 'c2', name: 'Deep Techno', description: 'Late night warehouse', items: 14 },
  { id: 'c3', name: 'Jazz Classics', description: '', items: 22 },
  { id: 'c4', name: 'Morning Run', description: 'Upbeat ambient electronics', items: 19 },
  { id: 'c5', name: 'Sunday Folk', description: 'Acoustic picks', items: 11 },
  { id: 'c6', name: 'Dub Essentials', description: '', items: 16 },
  { id: 'c7', name: 'Classical Piano', description: 'Nocturnes', items: 9 },
  { id: 'c8', name: 'Road Trip', description: 'Long drive favourites', items: 31 },
  { id: 'c9', name: 'Vinyl Rips', description: '', items: 7 },
  { id: 'c10', name: 'Hip Hop 90s', description: 'Golden era beats', items: 25 },
  { id: 'c11', name: 'Bossa Nova', description: 'Rio afternoons', items: 12 },
  { id: 'c12', name: 'Synthwave', description: 'Neon drive', items: 15 },
  { id: 'c13', name: 'Indie Picks', description: 'New releases', items: 6 },
];
const pls = (n) => ITEMS.slice(0, n).map((p) => ({ ...p, covers: [], visibility: 'private', synced: false, layout: 'list' }));
const shown = (page) => page.$$eval('#pllist [data-pl]', (els) => els.filter((e) => e.offsetParent).map((e) => e.querySelector('.t, .name').textContent));
const head = (page) => page.evaluate(() => { const c = document.querySelector('.page-head .count'); const sc = document.querySelector('#plhead .count'); return { count: c && c.textContent, filtered: c && (c.dataset.filtered || ''), secFiltered: sc && (sc.dataset.filtered || '') }; });
const smart = (page) => page.$$eval('.main [data-smart]', (els) => els.filter((e) => e.offsetParent).length);
const noneLine = (page) => page.evaluate(() => document.querySelector('.main .filter-none')?.textContent || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(40); } return false; };
const IMPORT_FILE = { name: 'trip.m3u', mimeType: 'audio/x-mpegurl', buffer: Buffer.from('#EXTM3U\n/music/a.flac\n') };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360, 320]) {
      const phone = width < 600;
      // 12 collections: no filter
      {
        const list = pls(12);
        const { page, context, state } = await fx.create(browser, width, { collections: list, fixtures: { '/playlists': { body: list } }, ...(phone ? { mobile: true } : {}) });
        try {
          await fx.go(page, '/playlists');
          await page.waitForSelector('.main [data-pl]', { timeout: 8000 });
          check(await page.locator('#filter').count() === 0, `${width}: with 12 collections there is no filter`);
          check(!state.errors.length, `${width} 12: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      // 13 collections: filter present and functional
      const list = pls(13);
      const { page, context, state } = await fx.create(browser, width, { collections: list, fixtures: { '/playlists/c3': { body: fx.detail }, '/playlists/c3/play-from': { body: { order: { order: ['library'], services: [] }, own_order: false, items: [] } }, '/smart': { body: [{ id: 's1', name: 'Loud songs', rules: [] }] } }, ...(phone ? { mobile: true } : {}) });
      let socket = null; let postHold = null;
      await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
      await page.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'POST') {
          if (postHold) await postHold;
          const b = JSON.parse(r.request().postData() || '{}');
          const made = { id: `c${list.length + 1}`, name: b.name || 'New', description: '', items: 0, covers: [], visibility: 'private', synced: false, layout: 'list' };
          list.push(made);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: made, playlist: { ...made, items: [] }, tracks: [], entries: [], local_tracks: [] }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
      });
      await page.route('**/v1/playlists/import/file*', (r) => {
        const made = { id: 'imp1', name: 'Ambient Road', description: '', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' };
        if (!list.some((x) => x.id === 'imp1')) list.push(made);
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'imp1', name: 'Ambient Road', parsed: 1, imported: 1, kept: 0, unresolved: [] }) });
      });
      try {
        await fx.go(page, '/playlists');
        await page.waitForSelector('.main [data-pl]', { timeout: 8000 });
        for (let i = 0; i < 40 && !socket; i++) await sleep(50);
        const f = page.locator('#plhead #filter');
        check(await f.count() === 1 && await page.locator('.page-head #filter').count() === 0, `${width}: with 13 collections the list head has the filter`);
        if (!await f.count()) continue;
        const named = await page.getByRole('searchbox', { name: 'Filter collections', exact: true }).count();
        const ph = await f.getAttribute('placeholder');
        check(named === 1 && ph === (phone ? 'Filter' : 'Filter collections'), `${width}: it is named "Filter collections" (${named}), placeholder "${ph}"`);
        check((await shown(page)).length === 13, `${width}: all 13 collections show before typing`);
        if (phone) {
          const near = await page.evaluate(() => { const fb = document.querySelector('#plhead #filter').getBoundingClientRect(); const lr = document.querySelector('#pllist').getBoundingClientRect(); return lr.top - fb.bottom; });
          check(near >= 0 && near < 64, `${width}: on a phone the filter sits right above #pllist (${Math.round(near)} px)`);
        }
        // Match across name and description, case-insensitive and trimmed
        await f.click(); await page.keyboard.type('  AMBIENT ');
        let s = await shown(page); let h = await head(page);
        check(JSON.stringify(s) === JSON.stringify(['Ambient Mornings', 'Morning Run']), `${width}: "  AMBIENT " shows the two ambient collections (${s.join(', ')})`);
        check(h.filtered === '2 shown' && h.secFiltered === '2 shown' && h.count === '13', `${width}: the head and section say 2 shown of 13 (${h.count}, "${h.filtered}", "${h.secFiltered}")`);
        if (phone) {
          const row = await page.evaluate(() => { const h3 = document.querySelector('#plhead h3').getBoundingClientRect(); const fb = document.querySelector('#plhead #filter').getBoundingClientRect(); return { beside: fb.top < h3.bottom, w: Math.round(fb.width) }; });
          check(row.beside, `${width}: while typing, #filter stays beside "Your collections" (${row.w} px)`);
        }
        check(await smart(page) === 1, `${width}: the smart collection below stays, and is not counted (${await smart(page)})`);
        // In-place redraw (library_changed adding a matching collection while filtering) keeps filter text and applies it to the updated list
        list.push({ id: `c${list.length + 1}`, name: 'Ambient Rain', description: '', items: 0, covers: [], visibility: 'private', synced: false, layout: 'list' });
        socket.send(JSON.stringify({ type: 'library_changed' }));
        await page.waitForFunction(() => document.querySelectorAll('#pllist [data-pl]').length === 14);
        check((await f.inputValue()).trim() === 'AMBIENT' && JSON.stringify(await shown(page)) === JSON.stringify(['Ambient Mornings', 'Morning Run', 'Ambient Rain']), `${width}: in-place redraw keeps filter and includes matching new collection`);
        check((await head(page)).filtered === '3 shown', `${width}: filtered count updates to 3 shown after redraw`);
        // Creating a collection via #plnew -> Empty collection… creates & opens it
        await page.locator('#plnew').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
        await page.locator('dialog.dialog input').fill('Rock Classics');
        await page.locator('dialog.dialog button.primary').click();
        await page.waitForFunction(() => document.querySelector('#plplay') || location.pathname.startsWith('/playlist/'));
        await fx.go(page, '/playlists');
        await page.waitForFunction(() => document.querySelectorAll('#pllist [data-pl]').length === 15);
        await f.fill('ambient');
        // Importing a file while #filter has text (the focus not in it: a field being typed in stays anyway) keeps the user on /playlists with the filter and offers "Open collection"
        if (!phone) {
          await page.evaluate(() => document.activeElement.blur());
          await page.locator('#plimport').setInputFiles(IMPORT_FILE);
          const stayed = await until(() => page.evaluate(() => [...document.querySelectorAll('#toast .toast-act')].some((b) => b.textContent === 'Open collection')));
          check(stayed && new URL(page.url()).pathname === '/playlists' && (await f.inputValue()).trim() === 'ambient', `${width}: import while filtering stays on /playlists with filter intact`);
          await page.waitForFunction(() => document.querySelectorAll('#pllist [data-pl]').length === 16);
        }
        await fx.cleanCopy(page).then(() => check(true, `${width}: clean copy and no overflow while filtering`), (e) => check(false, `${width}: ${e.message}`));
        await page.screenshot({ path: path.join(SHOTS, `ambient-${width}.png`) });
        // Nothing matches: list hidden, line says so; in-place library_changed redraw keeps focus, caret and "No collection matches" line
        await f.fill('zydeco');
        await page.waitForTimeout(400);
        s = await shown(page); h = await head(page); const line = await noneLine(page);
        const listHidden = await page.evaluate(() => document.getElementById('pllist')?.hidden === true);
        check(s.length === 0 && listHidden && h.filtered === '0 shown' && line === 'No collection matches “zydeco”.', `${width}: "zydeco" hides list and says so (${s.length}, hidden=${listHidden}, "${h.filtered}", "${line}")`);
        check(await smart(page) === 1, `${width}: …the smart collection below still stays (${await smart(page)})`);
        await f.focus();
        await page.evaluate(() => { const el = document.getElementById('filter'); el.setSelectionRange(2, 2); document.querySelector('#pllist').dataset.old = '1'; });
        socket.send(JSON.stringify({ type: 'library_changed' }));
        const redrawn = await until(() => page.evaluate(() => { const l = document.querySelector('#pllist'); return !!l && !l.dataset.old; }));
        await sleep(100);
        const kept = await page.evaluate(() => { const el = document.getElementById('filter'); return { id: document.activeElement?.id, val: el?.value, sel: el ? [el.selectionStart, el.selectionEnd] : null, none: document.querySelector('.main .filter-none')?.textContent || '', hidden: document.getElementById('pllist')?.hidden === true }; });
        check(redrawn && kept.id === 'filter' && kept.val === 'zydeco' && kept.sel?.[0] === 2 && kept.sel?.[1] === 2 && kept.none === 'No collection matches “zydeco”.' && kept.hidden, `${width}: redraw keeps focus, caret and no-match line (${JSON.stringify(kept)})`);
        await page.screenshot({ path: path.join(SHOTS, `none-${width}.png`) });
        // Escape empties it: every collection back, no count, no line
        await f.focus(); await page.keyboard.press('Escape');
        s = await shown(page); h = await head(page);
        check(s.length === (phone ? 15 : 16) && h.filtered === '' && await noneLine(page) === '' && await f.inputValue() === '', `${width}: Escape empties the filter and every collection shows (${s.length}, "${h.filtered}")`);
        // A row found by the filter opens its collection
        await f.fill('jazz');
        s = await shown(page);
        check(JSON.stringify(s) === '["Jazz Classics"]', `${width}: "jazz" shows Jazz Classics (${s.join(', ')})`);
        await page.locator('#pllist [data-pl]:visible').first().click();
        await page.waitForURL((u) => u.pathname === '/playlist/c3', { timeout: 5000 }).catch(() => {});
        check(new URL(page.url()).pathname === '/playlist/c3', `${width}: the row found opens its collection (${new URL(page.url()).pathname})`);
        check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
    // Artists opened while the new collection is still being made: its filter keeps its text
    {
      const list = pls(13); const artists = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, name: `Jazz Trio ${i + 1}`, albums: 1, tracks: 3 }));
      const { page, context, state } = await fx.create(browser, 1280, { collections: list, fixtures: { '/library/artists': { body: artists } } });
      try {
        let go; const held = new Promise((r) => { go = r; });
        let postHit; const postStarted = new Promise((r) => { postHit = r; });
        await page.route('**/v1/playlists', async (r) => { if (r.request().method() !== 'POST') return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) }); postHit(); await held; return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ summary: { ...list[0], id: 'c14', name: 'Slow Waves' }, playlist: { items: [] }, tracks: [], entries: [], local_tracks: [] }) }); });
        await fx.go(page, '/playlists');
        await page.fill('#plhead #filter', 'jazz');
        await page.locator('#plnew').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
        await page.locator('dialog.dialog input').fill('Slow Waves');
        await page.locator('dialog.dialog button.primary').click();
        await Promise.race([postStarted, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /playlists did not start')), 10000))]);
        await page.locator('dialog.dialog button[data-ci="-1"]').click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
        await page.click('.nav-item[data-view="library"]');
        await page.waitForSelector('#main .libnav [data-libnav="artists"]');
        await page.click('#main .libnav [data-libnav="artists"]');
        await page.waitForFunction(() => location.pathname === '/artists' && !!document.querySelector('.page-head #filter'));
        await page.fill('.page-head #filter', 'jazz'); go();
        const said = await until(() => page.evaluate(() => /Created “Slow Waves”/.test(document.querySelector('#toast')?.textContent || '')));
        await sleep(300);
        const v = await page.evaluate(() => [location.pathname, document.querySelector('.page-head #filter')?.value]);
        check(said && v[0] === '/artists' && v[1] === 'jazz', `1280: Artists opened while a collection is being made keeps its own filter's text (${JSON.stringify(v)})`);
        check(!state.errors.length, `1280 create, then Artists: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
    // Narrow tablet widths (600, 650, 700, 768 px) with expanded sidebar: typing in #filter keeps #filter
    // on the first row beside "Your collections" instead of .count pushing it to a second row
    for (const width of [600, 650, 700, 768]) {
      const list = pls(13);
      const { page, context, state } = await fx.create(browser, width, { collections: list, fixtures: { '/playlists': { body: list } } });
      try {
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plhead #filter', { timeout: 8000 });
        await page.evaluate(() => document.querySelector('.shell')?.classList.add('expanded'));
        const before = await page.evaluate(() => { const h3 = document.querySelector('#plhead h3').getBoundingClientRect(); const fb = document.querySelector('#plhead #filter').getBoundingClientRect(); return { beside: fb.top < h3.bottom, top: Math.round(fb.top) }; });
        await page.fill('#plhead #filter', 'ambient');
        await page.waitForTimeout(100);
        const after = await page.evaluate(() => { const h3 = document.querySelector('#plhead h3').getBoundingClientRect(); const fb = document.querySelector('#plhead #filter').getBoundingClientRect(); const sc = document.querySelector('#plhead .count'); return { beside: fb.top < h3.bottom, top: Math.round(fb.top), count: sc && sc.dataset.filtered }; });
        check(before.beside && after.beside && Math.abs(before.top - after.top) <= 2 && after.count === '2 shown', `${width} expanded: #plhead #filter stays on first row while typing (${JSON.stringify({ before, after })})`);
        check(!state.errors.length, `${width} expanded: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAILED` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
