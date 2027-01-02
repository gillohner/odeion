// Playlists drawn again where it stands. Before, a library change (a scan, an import, an edit)
// drew Playlists from the start: a half-typed new playlist name or a pasted shared link was gone,
// the keyboard dropped to the page and the list jumped to the top. A playlist file imported while
// the person stayed on Playlists (typing a name, a menu open) didn't show up in the list until the
// next visit. Now the page is drawn in place (redrawing/keepPlace): the boxes keep what is typed
// and the caret, focus and scroll stay, and a finished import puts its row in the list at once.
// Create empties the name box and leaves the keyboard in it for the next one (Enter or a mouse
// click; a tap on a touch screen doesn't pull the on-screen keyboard up: the focus goes to the new
// playlist's row instead, not lost on the page). The keyboard on a playlist's row stays there when the
// list is drawn again. At 1280, 1024, 768 px.
//   node tools/ui-playlists-redraw.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'playlists-redraw-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };
const pl = (i) => ({ ...fx.summary, id: `p${i}`, name: `Mix ${String(i).padStart(2, '0')}`, items: i });
const FILE = { name: 'trip.m3u', mimeType: 'audio/x-mpegurl', buffer: Buffer.from('#EXTM3U\n/music/a.flac\n') };
const IMPORTED = { ...fx.summary, id: 'imp1', name: 'Road trip', items: 1 };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768]) {
      const { page, context, state } = await fx.create(browser, width, {});
      state.collections = Array.from({ length: 30 }, (_, i) => pl(i + 1));
      let socket = null;
      await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
      const changed = () => socket.send(JSON.stringify({ type: 'library_changed' }));
      // `gets`: how the next lists answer ({ ms, status }), each with the list as it was when asked
      const gets = [];
      await page.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'GET') {
          const g = gets.shift(); if (!g) return r.fallback();
          const then = JSON.stringify(state.collections); await sleep(g.ms);
          return r.fulfill({ status: g.status || 200, contentType: 'application/json', body: g.status ? JSON.stringify({ error: 'The node did not answer' }) : then });
        }
        if (r.request().method() !== 'POST') return r.fallback();
        const name = JSON.parse(r.request().postData() || '{}').name;
        state.collections = [...state.collections, { ...fx.summary, id: 'new1', name, items: 0 }];
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, id: 'new1', name } }) });
      });
      await page.route('**/v1/playlists/import/file*', async (r) => { await sleep(900); state.collections = [...state.collections, IMPORTED]; await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'imp1', name: 'Road trip', parsed: 1, imported: 1, kept: 0, unresolved: [] }) }); });
      const rows = () => page.locator('#main [data-pl]').count();
      // A new list grid: the redraw is done
      const mark = () => page.evaluate(() => { document.querySelector('#pllist').dataset.old = '1'; });
      const redrawn = () => until(() => page.evaluate(() => { const l = document.querySelector('#pllist'); return !!l && !l.dataset.old; }));
      const look = () => page.evaluate(() => { const f = document.querySelector('#filter'); const a = document.activeElement; return { filter: f ? f.value : '', focus: a && (a.id || a.dataset.plplay || a.tagName), caret: f ? [f.selectionStart, f.selectionEnd] : null, top: document.querySelector('#main').scrollTop, skeleton: !!window.__skeleton }; });
      try {
        await fx.go(page, '/playlists');
        await page.waitForSelector('#main [data-pl]');
        for (let i = 0; i < 50 && !socket; i++) await sleep(100);
        check(!!socket, `${width}: events connected`);
        await page.evaluate(() => { window.__skeleton = false; new MutationObserver(() => { if (document.querySelector('#main .sk-grid, #main .navskel')) window.__skeleton = true; }).observe(document.querySelector('#main'), { childList: true, subtree: true }); });

        // 1. Filter text half typed: a library change keeps it, its caret, and the focus.
        await page.fill('#filter', 'Mix 0');
        await page.locator('#filter').press('ArrowLeft'); await page.locator('#filter').press('ArrowLeft');
        state.collections = [...state.collections, pl(31)];
        await mark(); changed(); await redrawn();
        await until(async () => (await rows()) === 31, 2000);
        let l = await look();
        check((await rows()) === 31, `${width}: a library change draws the new tile (${await rows()} tiles)`);
        check(l.filter === 'Mix 0', `${width}: the typed filter stays ("${l.filter}")`);
        check(l.focus === 'filter' && l.caret && l.caret[0] === 3 && l.caret[1] === 3, `${width}: the keyboard stays in Filter collections, caret where it was (${l.focus}, ${JSON.stringify(l.caret)})`);
        await page.keyboard.type('1');
        check((await page.locator('#filter').inputValue()) === 'Mix1 0', `${width}: typing goes on at the caret`);
        await page.screenshot({ path: path.join(SHOTS, `typed-kept-${width}.png`) });

        // 2. Scrolled down, keyboard on a tile's Play: both stay.
        await page.fill('#filter', ''); await page.locator('#filter').dispatchEvent('input');
        const play = page.locator('#main [data-plplay="p25"]');
        await play.focus(); await play.scrollIntoViewIfNeeded();
        const before = await look();
        state.collections = [...state.collections, pl(32)];
        await mark(); changed(); await redrawn(); await sleep(150);
        l = await look();
        check(before.top > 0 && Math.abs(l.top - before.top) <= 1, `${width}: the scroll stays (${before.top} → ${l.top})`);
        check(l.focus === 'p25', `${width}: the keyboard stays on the tile's Play (${l.focus})`);
        check(!l.skeleton, `${width}: no skeleton while drawn again`);
        await page.screenshot({ path: path.join(SHOTS, `scroll-kept-${width}.png`) });

        // 3. An import that finishes while the person types in Filter: they stay, the new tile is there.
        await page.evaluate(() => document.querySelector('#main').scrollTo({ top: 0, behavior: 'instant' }));
        await page.locator('#plimport').setInputFiles(FILE); await sleep(150);
        await page.locator('#filter').fill('Mix');
        const shown = await until(() => page.evaluate(() => !!document.querySelector('#main [data-pl="imp1"]')), 4000);
        l = await look();
        const open = await page.evaluate(() => [...document.querySelectorAll('#toast .toast-act')].map((b) => b.textContent));
        check(shown, `${width}: the imported collection shows in the grid while the person stays on Collections`);
        check(new URL(page.url()).pathname === '/playlists' && l.filter === 'Mix' && l.focus === 'filter', `${width}: they stay, typing (${new URL(page.url()).pathname}, "${l.filter}", focus ${l.focus})`);
        check(open.includes('Open collection'), `${width}: the toast still offers ${JSON.stringify(open)}`);
        await page.screenshot({ path: path.join(SHOTS, `import-shown-${width}.png`) });

        // 3b. The keyboard on a collection's tile: a library change keeps it on that tile
        await page.fill('#filter', ''); await page.locator('#filter').dispatchEvent('input');
        await page.focus('#main [data-pl="p5"]'); await mark(); changed();
        const kept = await redrawn(); await sleep(150);
        const on = await page.evaluate(() => { const a = document.activeElement; return a && (a.dataset.pl || a.id || a.tagName); });
        check(kept && on === 'p5', `${width}: the keyboard on a collection's tile stays on it when the grid is drawn again (redrawn ${kept}, ${on})`);
        await page.screenshot({ path: path.join(SHOTS, `keyboard-kept-${width}.png`) });

        // 4. New -> Empty collection creates and opens the new collection (no redundant Open collection on toast)
        await page.locator('#plnew').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
        await page.locator('dialog.dialog input').fill('Sunday');
        await page.locator('dialog.dialog button.primary').click();
        const made = await until(() => page.evaluate(() => location.pathname === '/playlist/new1'), 3000);
        const sundayToastSeen = await until(() => page.evaluate(() => {
          const t = document.querySelector('#toast.show');
          return !!(t && /Created “Sunday”/.test(t.textContent));
        }), 5000);
        const toastActOnOpen = sundayToastSeen ? await page.evaluate(() => document.querySelector('#toast .toast-act')?.textContent?.trim() || null) : 'missing-toast';
        check(made && toastActOnOpen === null, `${width}: New -> Empty collection creates & opens the new collection without redundant Open collection (${toastActOnOpen})`);

        // 4b. Share on Pubky: dialog Share button stays open & busy until PUT /visibility finishes (no duplicate dialog or PUT)
        let releaseVis; let visCalls = 0;
        await page.route('**/v1/pubky', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: 'pk-user-1' }) }));
        await page.route('**/v1/playlists/c1/visibility', async (r) => { visCalls++; await new Promise((res) => { releaseVis = res; }); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: { ...fx.summary, visibility: 'public', synced: false } }) }); });
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plshare');
        await page.click('#plshare');
        await page.locator('dialog[open] .choice.primary').click();
        await sleep(100);
        const visBusy = await page.evaluate(() => { const b = document.querySelector('dialog[open] .choice.primary'); return b ? { busy: b.getAttribute('aria-busy'), off: b.getAttribute('aria-disabled') } : null; });
        await page.locator('#plshare').click({ force: true });
        await sleep(100);
        const dlgCount = await page.locator('dialog[open]').count();
        check(visCalls === 1 && visBusy?.busy === 'true' && visBusy?.off === 'true' && dlgCount === 1, `${width}: Share dialog stays open & busy until PUT /visibility settles (${JSON.stringify(visBusy)}, calls=${visCalls}, dialogs=${dlgCount})`);
        if (releaseVis) releaseVis();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 4000 }).catch(() => {});
        await sleep(150);
        while (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
        await page.unroute('**/v1/pubky'); await page.unroute('**/v1/playlists/c1/visibility');
        await fx.go(page, '/playlists'); await page.waitForSelector('#main [data-pl]');

        // 5. Opened again from main nav: drawn from the start, at the top, nothing typed carried over.
        const plNav = width < 600 ? '#bottomnav [data-bnav="playlists"]' : '.sidebar .nav-item[data-view="playlists"]';
        const libNav = width < 600 ? '#bottomnav [data-bnav="library"]' : '.sidebar .nav-item[data-view="library"]';
        await page.fill('#filter', 'Mix'); await page.evaluate(() => document.querySelector('#main').scrollTo({ top: 400, behavior: 'instant' }));
        await page.click(libNav); await until(() => page.evaluate(() => location.pathname === '/library'));
        await page.click(plNav); await page.waitForSelector('#main [data-pl]');
        await sleep(200); l = await look();
        check(l.filter === '' && l.top === 0, `${width}: opened again it starts fresh ("${l.filter}", top ${l.top})`);

        // 6. Opened while the library changes: the first answer is drawn while the newer one comes,
        // and an older answer (or its error) that comes after a newer one was drawn doesn't replace it.
        let extra = 40;
        const open2 = async (waits) => {
          await page.click(libNav); await until(() => page.evaluate(() => location.pathname === '/library'));
          await page.waitForSelector('#main [data-pl]', { state: 'detached' });
          gets.push(...waits); await page.click(plNav); await sleep(100);
          state.collections = [...state.collections, pl(++extra)]; changed();
        };
        await open2([{ ms: 300 }, { ms: 2500 }]);
        const early = await until(() => page.evaluate(() => location.pathname === '/playlists' && !!document.querySelector('#main [data-pl]')), 1500);
        check(early, `${width}: Collections is drawn from its first answer while a newer one is still coming`);
        await until(() => page.evaluate(() => !!document.querySelector('#main [data-pl="p41"]')), 4000);
        check(await page.evaluate(() => !!document.querySelector('#main [data-pl="p41"]')), `${width}: then the newer answer's row is drawn too`);
        for (const old of [{ ms: 1500 }, { ms: 1500, status: 500 }]) {
          await open2([old, { ms: 100 }]);
          const newest = state.collections[state.collections.length - 1].id;
          await until(() => page.evaluate((x) => !!document.querySelector(`#main [data-pl="${x}"]`), newest), 2000);
          await sleep(1700);
          const end = await page.evaluate((x) => ({ row: !!document.querySelector(`#main [data-pl="${x}"]`), notice: document.querySelector('#main .notice.warn')?.textContent || '' }), newest);
          check(end.row && !end.notice, `${width}: an older ${old.status ? 'error' : 'answer'} after the newer list doesn't replace it (row ${end.row}, notice "${end.notice}")`);
        }
        check(!state.errors.length, `${width}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Keyboard focus on a collection tile across in-place redraw on touch screens (1024 and 768 px tablets)
    for (const width of [1024, 768]) {
      const { page, context, state } = await fx.create(browser, width, { touch: true });
      state.collections = Array.from({ length: 30 }, (_, i) => pl(i + 1));
      let socket = null;
      await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
      const look = () => page.evaluate(() => { const a = document.activeElement; const r = a && a.closest('[data-pl]'); return { focus: a && (a.id || (r && r.dataset.pl) || a.tagName), row: !!r && r === a, top: document.querySelector('#main').scrollTop }; });
      try {
        await fx.go(page, '/playlists');
        await page.waitForSelector('#main [data-pl]');
        for (let i = 0; i < 50 && !socket; i++) await sleep(100);
        await page.focus('#main [data-pl="p25"]');
        await page.evaluate(() => { document.querySelector('#pllist').dataset.old = '1'; });
        state.collections = [...state.collections, pl(31)];
        socket.send(JSON.stringify({ type: 'library_changed' }));
        const again = await until(() => page.evaluate(() => { const x = document.querySelector('#pllist'); return !!x && !x.dataset.old; }));
        await sleep(150);
        const l = await look();
        check(again && l.focus === 'p25' && l.row, `${width} touch: library_changed keeps focus on the collection tile (${l.focus})`);
        check(!state.errors.length, `${width} touch: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Dismissing New -> Empty collection or New -> From the queue while saving stays put and offers Open collection
    for (const [width, mobile] of [[1280, false], [360, true]]) {
      const at = `${width}${mobile ? '-phone' : ''}`;
      const { page, context, state } = await fx.create(browser, width, { mobile, tracks: [fx.track] });
      let releaseEmpty = null; let releaseQueue = null;
      try {
        await page.addInitScript(() => {
          localStorage.setItem('pm.browserQueue', JSON.stringify([{ uri: 'track:1', title: 'Journey Through Time', artist: 'Sefa, Dr. Peacock', duration_ms: 240000 }]));
        });
        await page.route('**/v1/playlists', async (r) => {
          if (r.request().method() !== 'POST') return r.fallback();
          const name = JSON.parse(r.request().postData() || '{}').name || 'Empty';
          await new Promise((res) => { releaseEmpty = res; });
          const sum = { ...fx.summary, id: 'stay-empty', name, items: 0 };
          state.collections = [...state.collections, sum];
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.detail, summary: sum, playlist: { ...sum, items: [] }, tracks: [], entries: [] }) });
        });
        await page.route('**/v1/playlists/from-queue', async (r) => {
          const name = JSON.parse(r.request().postData() || '{}').name || 'Queue';
          await new Promise((res) => { releaseQueue = res; });
          const sum = { ...fx.summary, id: 'stay-queue', name, items: 1 };
          state.collections = [...state.collections, sum];
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ playlist: { summary: sum, playlist: { ...sum, items: [{ uri: fx.SONG }] } }, skipped: [] }) });
        });

        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        await page.locator('#plnew').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
        await page.locator('dialog.dialog input').fill('Later Empty');
        await page.locator('dialog.dialog button.primary').click();
        await until(() => !!releaseEmpty, 4000);
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !document.querySelector('dialog[open]')), 3000);
        releaseEmpty();
        const emptySeen = await until(() => page.evaluate(() => {
          const t = document.querySelector('#toast.show');
          return !!(t && /Created “Later Empty”/.test(t.textContent));
        }), 4000);
        const emptyAct = emptySeen ? await page.evaluate(() => document.querySelector('#toast .toast-act')?.textContent?.trim() || null) : null;
        check(emptyAct === 'Open collection', `${at}: closed Empty collection dialog shows Open collection on toast (${emptyAct})`);
        if (emptyAct === 'Open collection') {
          await page.screenshot({ path: path.join(SHOTS, `empty-stay-toast-${width}.png`) });
          await page.locator('#toast .toast-act', { hasText: 'Open collection' }).click();
          const opened = await until(() => page.evaluate(() => location.pathname === '/playlist/stay-empty'), 4000);
          check(opened, `${at}: Open collection from Empty collection toast opens /playlist/stay-empty`);
        }

        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        await page.locator('#plnew').click();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'From the queue' }).click();
        await page.locator('dialog.dialog input').fill('Later Queue');
        await page.locator('dialog.dialog button.primary').click();
        await until(() => !!releaseQueue, 4000);
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !document.querySelector('dialog[open]')), 3000);
        releaseQueue();
        const queueSeen = await until(() => page.evaluate(() => {
          const t = document.querySelector('#toast.show');
          return !!(t && /Created “Later Queue”/.test(t.textContent));
        }), 4000);
        const queueAct = queueSeen ? await page.evaluate(() => document.querySelector('#toast .toast-act')?.textContent?.trim() || null) : null;
        check(queueAct === 'Open collection', `${at}: closed From the queue dialog shows Open collection on toast (${queueAct})`);
        if (queueAct === 'Open collection') {
          await page.screenshot({ path: path.join(SHOTS, `queue-stay-toast-${width}.png`) });
          await page.locator('#toast .toast-act', { hasText: 'Open collection' }).click();
          const opened = await until(() => page.evaluate(() => location.pathname === '/playlist/stay-queue'), 4000);
          check(opened, `${at}: Open collection from From the queue toast opens /playlist/stay-queue`);
        }
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
