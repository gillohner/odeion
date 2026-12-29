// Importing a playlist file (M3U, CSV or a Roon playlist export) from Your library › Import's Choose
// a playlist file or Playlists' Import. Before, nothing on the Playlists page showed the upload was
// under way, Your library › Import said only "Importing…" in a small line, and once it was in, the new
// playlist was one or two more clicks away (Open Playlists, then its row). Now the button itself says
// Importing… (busy, no second file meanwhile), and the new playlist opens with what matched in a
// toast. Someone who went to another page or is typing meanwhile stays there (toast with Open playlist),
// and so does someone who left a name in Playlists' box or started a Move from Roon check meanwhile;
// a page drawn again meanwhile still shows the import under way, and the busy button opens no picker
// and takes no second file (on the button drawn again either). A
// failed import says why (in the line under the button on Your library › Import, in a toast on
// Playlists) and the button can be used again at once, for the same file too. At 1280, 1024, 768 px.
//   node tools/ui-playlist-file-import.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'playlist-file-import-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const FILE = { name: 'trip.m3u', mimeType: 'audio/x-mpegurl', buffer: Buffer.from('#EXTM3U\n/music/a.flac\n/music/b.flac\nhttps://example.com/x\n') };
const ANSWER = { id: 'c1', name: 'Music and notes', parsed: 3, imported: 1, kept: 1, unresolved: [{ title: 'Lost song' }] };
const PLACES = [{ at: '/library/import', input: '#libplimport', word: 'Choose a playlist file' }, { at: '/playlists', input: '#plimport', word: 'Import M3U, CSV or Roon export' }];
// (a held answer comes when the test says so, however slow the machine: hold() before the choice, then answer())
const gate = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768]) {
      for (const pl of PLACES) {
        const tag = `${width} ${pl.at}`;
        const { page, context, state } = await fx.create(browser, width, {});
        const net = { status: 200, wait: 900, body: ANSWER }; let sent = 0; const ids = [];
        const hold = () => { net.held = gate(); }; const answer = () => { net.held.go(); net.held = null; };
        const offered = () => until(() => page.evaluate(() => [...document.querySelectorAll('#toast .toast-act')].some((b) => b.textContent === 'Open collection')));
        let roon = 0;
        await page.route('**/v1/import/roon*', async (r) => { roon++; await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ kind: 'tracks', name: null, rows: 3, matched: 2, unmatched: 1, not_identified: 0, favourites: 0, tags_added: 0, playlist: null, tags_found: [], misses: [], dry: true }) }); });
        await page.route('**/v1/playlists/import/file*', async (r) => {
          sent++; ids.push(new URL(r.request().url()).searchParams.get('import_id')); await (net.held ? net.held.p : sleep(net.wait));
          if (net.abort) return r.abort('failed');
          if (net.status === 200) state.collections = [fx.summary];
          await r.fulfill(typeof net.body === 'string' ? { status: net.status, contentType: 'text/html', body: net.body } : { status: net.status, contentType: 'application/json', body: JSON.stringify(net.body) });
        });
        try {
          await fx.go(page, pl.at);
          await page.waitForSelector(pl.input, { state: 'attached', timeout: 8000 });
          const lab = page.locator(`label.file-btn:has(${pl.input})`);
          const labCount = await lab.count();
          // 1. Choosing a file: the button says Importing… until the node answers, and takes no other file.
          hold();
          if (labCount) await page.focus(pl.input);
          const busyLook = (q) => page.evaluate((x) => { const i = document.querySelector(x); const b = i && (i.closest('label') || (x === '#plimport' ? document.querySelector('#plnew') : null)); const o = document.querySelector(x === '#plimport' ? '#plimportout' : '#libplout'); return { hasBtn: !!b, text: b ? b.textContent.trim() : '', busy: b ? b.getAttribute('aria-busy') : null, off: i ? i.getAttribute('aria-disabled') : null, spin: b ? b.classList.contains('is-spinning') : false, focus: document.activeElement === i, said: o ? o.textContent : '' }; }, q);
          await page.locator(pl.input).setInputFiles(FILE);
          await until(async () => { const m = await busyLook(pl.input); return !!(m && m.hasBtn && /^Importing…$/.test(m.text) && m.busy === 'true' && m.off === 'true' && m.spin); }, 5000);
          const mid = await busyLook(pl.input);
          check(mid && mid.hasBtn && /^Importing…$/.test(mid.text) && mid.busy === 'true' && mid.off === 'true' && mid.spin, `${tag}: while it imports the button says "${mid && mid.text}" (busy ${mid && mid.busy}, aria-disabled ${mid && mid.off}, spinner ${mid && mid.spin})`);
          check(mid && mid.said === 'Importing trip.m3u…' && (!labCount || mid.focus), `${tag}: screen reader hears "${mid && mid.said}"${labCount ? ` and keyboard stays (${mid && mid.focus})` : ''}`);
          if (labCount) {
            const picker = await Promise.all([page.waitForEvent('filechooser', { timeout: 700 }).then(() => true, () => false), lab.click({ force: true }), page.keyboard.press('Enter')]).then(([x]) => x);
            check(!picker, `${tag}: a click on the busy button opens no file picker`);
          } else {
            await page.evaluate(() => document.querySelector('#plimport')?.click());
            await sleep(100);
            check(/Still importing trip\.m3u…/.test(await page.evaluate(() => document.querySelector('#toast')?.textContent || '')), `${tag}: a second Import press toasts "Still importing trip.m3u…"`);
          }
          // A second file given to the busy button is dropped, and the button is emptied again.
          await page.locator(pl.input).setInputFiles(FILE); await sleep(150);
          const second = await page.evaluate((q) => document.querySelector(q).value, pl.input);
          check(sent === 1 && second === '', `${tag}: a second file on the busy button is not sent (${sent} requests, input "${second}")`);
          await page.screenshot({ path: path.join(SHOTS, `importing-${pl.at.replace(/\//g, '_')}-${width}.png`) });
          // The page drawn again meanwhile (to Home and Back) still shows the import under way.
          await page.click('.sidebar .nav-item[data-view="home"], [data-bnav="home"]'); await until(() => page.evaluate(() => location.pathname === '/'), 2000);
          await page.goBack(); await page.waitForSelector(pl.input, { state: 'attached' }); await sleep(200);
          const again = await busyLook(pl.input);
          check(again && again.hasBtn && /^Importing…$/.test(again.text) && again.busy === 'true' && again.off === 'true', `${tag}: the page drawn again meanwhile still says "${again && again.text}" (busy ${again && again.busy})`);
          await page.locator(pl.input).setInputFiles(FILE); await sleep(150);
          const third = await page.evaluate((q) => document.querySelector(q).value, pl.input);
          check(sent === 1 && third === '', `${tag}: a file on the button drawn again is not sent either (${sent} requests, input "${third}")`);
          answer();
          // 2. The new playlist opens, with what matched said once in a toast. One click: the choice itself.
          const opened = await until(() => page.evaluate(() => location.pathname === '/playlist/c1' && /Music and notes/.test(document.querySelector('#main h1')?.textContent || '')), 7000);
          const t = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
          check(opened, `${tag}: the new collection opens once it is imported (now ${new URL(page.url()).pathname})`);
          check(/Imported “Music and notes”: 1 of 3 matched · 1 kept as link · not matched: Lost song/.test(t), `${tag}: a toast says what matched ("${t}")`);
          check(sent === 1, `${tag}: the file is sent once (${sent})`);
          await page.screenshot({ path: path.join(SHOTS, `opened-${pl.at.replace(/\//g, '_')}-${width}.png`) });
          // 3. A failed import says why; the button is back and takes the same file again.
          await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
          // (Playlists gets a proxy's HTML 502: the message says what the node answered)
          const WHY = pl.at === '/playlists' ? 'The node answered 502. Collections shows whether it is in.' : 'That is not a playlist file';
          net.status = pl.at === '/playlists' ? 502 : 400; net.body = pl.at === '/playlists' ? '<html>Bad gateway</html>' : { error: WHY }; net.wait = 300;
          // (a file on disk: chosen again it has the same name, size and time)
          const SAME = path.join(SHOTS, `again-${width}.m3u`); fs.writeFileSync(SAME, FILE.buffer);
          await page.focus(pl.input);
          await page.locator(pl.input).setInputFiles(SAME);
          const said = await until(() => page.evaluate(({ at, why }) => (at === '/library/import' ? document.querySelector('#libplout')?.textContent : document.querySelector('#toast')?.textContent || '').includes(why), { at: pl.at, why: WHY }));
          await sleep(100);
          const after = await page.evaluate((q) => { const i = document.querySelector(q); const l = i.closest('label'); const btn = q === '#plimport' ? document.getElementById('plnew') : null; return { hasLabel: !!l, text: l ? l.textContent.trim() : '', busy: l ? l.getAttribute('aria-busy') : null, btnText: btn ? btn.textContent.trim() : '', btnBusy: btn ? btn.getAttribute('aria-busy') : null, off: i.getAttribute('aria-disabled'), value: i.value, path: location.pathname, focus: document.activeElement === i }; }, pl.input);
          check(said && after.path === pl.at, `${tag}: a failed import says why and stays on the page (${after.path})`);
          check((!after.hasLabel || (after.text === pl.word && after.busy == null && after.focus)) && (pl.input !== '#plimport' || (after.btnText === 'New' && after.btnBusy == null)) && after.off == null && after.value === '', `${tag}: after a failure import resets cleanly (off ${after.off}, value "${after.value}", btn "${after.btnText}")`);
          await page.screenshot({ path: path.join(SHOTS, `failed-${pl.at.replace(/\//g, '_')}-${width}.png`) });
          const was = sent; await page.locator(pl.input).setInputFiles(SAME);
          check(await until(() => sent === was + 1, 3000), `${tag}: the same file can be chosen again right after a failure`);
          // (sent again it has the id it had, so the node makes no second collection if the first got there; once answered, a new one)
          check(ids.length === was + 1 && ids.every((x) => /^[0-9a-f]{32}$/.test(x || '')) && ids[was] === ids[was - 1], `${tag}: a file sent again after a failure keeps its import's id (${ids.join(' ')})`);
          await until(() => page.evaluate((q) => { const i = document.querySelector(q); const l = i?.closest('label'); return !!i && (l ? l.getAttribute('aria-busy') == null : i.getAttribute('aria-disabled') == null); }, pl.input));
          // (the same file, now answered, then chosen once more in the same visit: wanted twice)
          net.status = 200; net.body = ANSWER; net.wait = 100;
          await page.locator(pl.input).setInputFiles(SAME);
          const isIn = await until(() => page.evaluate(() => location.pathname === '/playlist/c1'));
          await page.goBack(); await page.waitForSelector(pl.input, { state: 'attached' });
          await page.locator(pl.input).setInputFiles(SAME);
          check(isIn && await until(() => sent === was + 3) && ids[was + 1] === ids[was] && ids[was + 2] !== ids[was], `${tag}: a file that is in, chosen again, is a new import (${ids.slice(was).join(' ')})`);
          await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
          await until(() => page.evaluate((q) => { const i = document.querySelector(q); const l = i?.closest('label'); return !!i && (l ? l.getAttribute('aria-busy') == null : i.getAttribute('aria-disabled') == null); }, pl.input));
          // 3b. A network drop says "Can’t reach the node." instead of a raw browser error and stays ready.
          net.abort = true; hold();
          await page.locator(pl.input).setInputFiles(FILE);
          const toastNow = () => page.evaluate(() => { const t = document.querySelector('#toast'); return t && t.classList.contains('show') ? `${t.textContent}${t.classList.contains('wait') ? ' (waits)' : ''}` : ''; });
          await page.evaluate((q) => document.querySelector(q).click(), pl.input);
          const still = await until(async () => /^Still importing trip\.m3u… \(waits\)$/.test(await toastNow()), 3000);
          check(still, `${tag}: a press while it imports says so for as long as it does (${await toastNow()})`);
          answer();
          const netMsg = await until(() => page.evaluate((at) => /Can’t reach the node\. Collections shows whether it is in\./.test((at === '/library/import' ? document.querySelector('#libplout')?.textContent : document.querySelector('#toast')?.textContent) || ''), pl.at), 4000);
          check(netMsg, `${tag}: network drop shows "Can’t reach the node."`);
          check(await until(async () => !/Still importing/.test(await toastNow()), 2000), `${tag}: "Still importing" goes with the import's end (${await toastNow()})`);
          net.abort = false;
          // 3c. A file moved or deleted since it was chosen can't be read: said as such, and nothing is sent.
          if (pl.at === '/library/import') {
            await until(() => page.evaluate((q) => { const l = document.querySelector(q)?.closest('label'); return !!l && l.getAttribute('aria-busy') == null; }, pl.input));
            const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'plfile-')); const p = path.join(dir, 'gone.m3u'); fs.writeFileSync(p, '#EXTM3U');
            const before = sent;
            // (gone between the choice and the page's read of it: the page's own handler is held back until then)
            await page.evaluate((q) => { window.__hold = new Promise((r) => { window.__go = r; }); const was = File.prototype.arrayBuffer; File.prototype.arrayBuffer = async function () { File.prototype.arrayBuffer = was; await window.__hold; return was.call(this); }; }, pl.input);
            await page.locator(pl.input).setInputFiles(p);
            fs.rmSync(p);
            await page.evaluate(() => window.__go());
            const unread = await until(() => page.evaluate(() => { const t = document.querySelector('#libplout')?.textContent || ''; return /can’t be read any more/.test(t) && t; }), 4000);
            check(!!unread && sent === before, `${tag}: a file that can't be read any more is said as such (${unread}, ${sent - before} sent)`);
            fs.rmSync(dir, { recursive: true, force: true });
          }
          // 4. Gone to another page meanwhile: stay there; the toast offers Open.
          await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
          net.status = 200; net.body = ANSWER; hold();
          await page.locator(pl.input).setInputFiles(FILE);
          await sleep(200);
          await page.evaluate(() => document.querySelector('.sidebar .nav-item[data-view="home"], [data-bnav="home"]')?.click());
          await until(() => page.evaluate(() => location.pathname === '/'), 2000);
          answer(); await offered(); await sleep(100);
          const away = await page.evaluate(() => ({ path: location.pathname, toast: document.querySelector('#toast')?.textContent || '', open: [...document.querySelectorAll('#toast .toast-act')].map((b) => b.textContent) }));
          check(away.path === '/' && /Imported “Music and notes”/.test(away.toast) && away.open.includes('Open collection'), `${tag}: someone who moved on stays on ${away.path}; the toast says it is in, with ${JSON.stringify(away.open)}`);
          if (away.open.includes('Open collection')) {
            await page.click('#toast .toast-act');
            check(await until(() => page.evaluate(() => location.pathname === '/playlist/c1')), `${tag}: the toast's Open opens the new collection`);
          }
          // 5. Typing in the page meanwhile (Playlists' name box): stay; the toast offers Open playlist.
          if (pl.at === '/playlists') {
            await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
            // 5. Someone opening a dialog on Collections meanwhile: stay, and the toast offers Open collection.
            await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
            hold(); await page.locator(pl.input).setInputFiles(FILE); await sleep(200);
            await page.locator('#plnew').click();
            await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
            answer(); await offered(); await sleep(100);
            const typing = await page.evaluate(() => ({ path: location.pathname, open: [...document.querySelectorAll('#toast .toast-act')].map((b) => b.textContent) }));
            check(typing.path === '/playlists' && typing.open.includes('Open collection'), `${tag}: import while creating another stays (${typing.path}), with ${JSON.stringify(typing.open)}`);
            await page.keyboard.press('Escape');
            // 6. Opening another view meanwhile keeps them there; with nothing else open it opens the collection
            await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
            hold(); await page.locator(pl.input).setInputFiles(FILE); await sleep(100);
            await page.evaluate(() => document.activeElement && document.activeElement.blur());
            answer();
            check(await until(() => page.evaluate(() => location.pathname === '/playlist/c1')), `${tag}: with nothing else started, the new collection opens`);
          } else {
            // 6. A Move from Roon check started meanwhile: stay, with its results; the toast offers Open playlist.
            await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
            hold(); await page.locator(pl.input).setInputFiles(FILE); await sleep(200);
            const r0 = roon; await page.locator('#roonfiles').setInputFiles({ name: 'roon-tracks.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from('PK fixture') });
            await page.evaluate(() => document.activeElement && document.activeElement.blur());
            await until(() => page.evaluate(() => /matched this library/.test(document.querySelector('#roonout')?.textContent || '')));
            answer(); await offered(); await sleep(100);
            const moved = await page.evaluate(() => ({ path: location.pathname, roon: document.querySelector('#roonout')?.textContent || '', open: [...document.querySelectorAll('#toast .toast-act')].map((b) => b.textContent) }));
            check(roon === r0 + 1 && moved.path === pl.at && /2 of 3 matched this library/.test(moved.roon) && moved.open.includes('Open collection'), `${tag}: a Move from Roon check started meanwhile keeps them there with its results (${moved.path}, ${roon - r0} checks), with ${JSON.stringify(moved.open)}`);
            // 7. Nothing else done, the keyboard on the page's body: the new playlist still opens.
            await fx.go(page, pl.at); await page.waitForSelector(pl.input, { state: 'attached' });
            hold(); await page.locator(pl.input).setInputFiles(FILE); await sleep(100);
            await page.evaluate(() => document.activeElement && document.activeElement.blur());
            answer();
            check(await until(() => page.evaluate(() => location.pathname === '/playlist/c1')), `${tag}: with nothing else started, the new collection opens`);
            // 8. When GET /v1/playlists fails after the import, Add to collection still keeps the made collection first.
            state.collections = [{ ...fx.summary, updated_at: Date.now() * 1000 - 60000000 }];
            await fx.go(page, '/playlists');
            await page.waitForSelector('#pllist [data-pl="c1"]');
            await page.click('.sidebar .nav-item[data-view="library"]');
            await page.waitForSelector('#libtab-import');
            await page.click('#libtab-import');
            await page.waitForSelector(pl.input, { state: 'attached' });
            const offlinePl = { id: 'c-imp-fail', name: 'Offline list', items: 2, covers: [], visibility: 'private', synced: false, layout: 'list', tracks_only: true };
            const failList = async (r) => (r.request().method() === 'GET' ? r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'The node is busy' }) }) : r.fallback());
            const okFailPl = async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: offlinePl, playlist: { ...offlinePl, items: [{ uri: fx.SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] }) });
            const okFailPf = async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ order: { order: ['library'], services: [] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] }) });
            await page.route('**/v1/playlists', failList);
            await page.route('**/v1/playlists/c-imp-fail', okFailPl);
            await page.route('**/v1/playlists/c-imp-fail/play-from', okFailPf);
            net.status = 200; net.wait = 50; net.body = { id: 'c-imp-fail', name: 'Offline list', parsed: 2, imported: 2, kept: 0, unresolved: [] };
            await page.locator(pl.input).setInputFiles(FILE);
            await until(() => page.evaluate(() => location.pathname === '/playlist/c-imp-fail'));
            await page.click('.sidebar .nav-item[data-view="library"]');
            await page.waitForSelector('#main .libnav [data-libnav="tracks"]');
            await page.click('#main .libnav [data-libnav="tracks"]');
            await page.waitForSelector('#tracklist .track [data-act="more"]', { state: 'attached' });
            await page.click('#tracklist .track [data-act="more"]', { force: true });
            await page.locator('[data-mi]:has-text("Add to collection")').click();
            await page.waitForSelector('dialog[open] #pplist');
            const pickerNames = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
            check(pickerNames[0] === 'Offline list' && pickerNames.includes('Music and notes'), `${tag}: Add to collection lists the imported collection first even when GET /playlists fails (${JSON.stringify(pickerNames)})`);
            await page.keyboard.press('Escape');
            await page.waitForSelector('dialog[open]', { state: 'detached' });
            await page.unroute('**/v1/playlists', failList);
            await page.unroute('**/v1/playlists/c-imp-fail', okFailPl);
            await page.unroute('**/v1/playlists/c-imp-fail/play-from', okFailPf);
          }
          check(!state.errors.length, `${tag}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
