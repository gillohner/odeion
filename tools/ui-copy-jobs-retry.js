// Copy to your homeserver, My music, and job progress cards: partial-failure preservation,
// Try again recovery, non-JSON HTTP error messages, and keyboard focus across redraws.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-copy-jobs-retry.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: ['/tmp/pw', process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || '/tmp/copy-jobs-retry-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const KEY = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';

let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(100); } };

// (an answer held until .go())
const hold = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

async function runWidth(browser, width) {
  const phone = width < 600;
  const tag = `${width}`;
  const files = Array.from({ length: 210 }, (_, i) => ({
    path: `/priv/pubky.music/files/${i}.flac`,
    name: `${i}.flac`,
    size: 30e6,
    song: { id: (i % 2) + 1, title: `Song ${i}`, artist: 'Sefa', album: 'Journey', album_id: 7 },
  }));

  const jobErrors = Array.from({ length: 20 }, (_, i) => ({ path: `/music/song-${i + 1}.flac`, reason: 'cannot read' }));
  const stateCfg = {
    musicMoreFail: true,
    treePage2Fail: true,
    totalsFail502: 0,
    totalsFull507: false,
    artistTracksMode: 'fail500', // 'fail500' | 'slowFail' | 'slowOk' | 'empty' | 'ok'
    artistTracksAsks: 0,
    musicHold: null,
    musicAsks: 0,
    searchHold: null,
    firstHold: null,
    firstAsks: 0,
    gone: new Set(),
    searchAsks: 0,
    startFail: false,
    startHold: null,
    editHold: null,
    editOk: null,
    firstFail: false,
    storageHold: null,
    storageAsks: 0,
    saving: false,
    albumsMode: 'ok', // 'fail' | 'pages' (1 000, then a last one that waits for albumsHold)
    albumsHold: null,
    copies: 0,
    pauseHold: null,
    artistHold: null,
    cancels: 0,
    pauseDelayMs: 0,
    pauseFail: false,
    jobsFail: false,
    job: { id: 'j1', kind: 'copy', state: 'running', total: 20, done: 5, failed: 20, skipped: 0, bytes_total: 600e6, bytes_done: 150e6, errors: jobErrors, errors_count: 20, current_folder: '/music', speed_bps: 2.0e6, eta_s: 200 },
  };
  const treeQueries = [];

  const { context, page, state } = await fx.create(browser, width, {
    mobile: phone,
    tracks: [fx.track, fx.track2],
  });
  page.setDefaultNavigationTimeout(20000);
  let lastWs = null; let wsCount = 0;
  if (width === 1280) {
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      wsCount++; lastWs = ws;
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
    });
  }

  await page.route('**/v1/pubky', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY, unsynced: 0, needs_resign: false, sync: null }) }));
  await page.route('**/v1/storage', async (r) => { stateCfg.storageAsks++; if (stateCfg.storageHold) await stateCfg.storageHold.p; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ homeserver: { mode: 'external', user: KEY, quota_mb: 'unlimited' }, saving: { state: stateCfg.saving ? 'saving' : 'saved', pending: stateCfg.saving ? 3 : 0 } }) }); });
  await page.route('**/v1/me/music*', async (r) => {
    const u = new URL(r.request().url());
    const off = Number(u.searchParams.get('offset') || 0);
    const lim = Number(u.searchParams.get('limit') || 200);
    const q = (u.searchParams.get('q') || '').toLowerCase();
    if (q) {
      stateCfg.searchAsks++; if (stateCfg.searchHold) await stateCfg.searchHold.p;
      const found = files.filter((f) => f.song.title.toLowerCase().includes(q));
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: found.slice(off, off + lim), count: found.length, bytes: found.length * 30e6 }) });
    }
    if (off > 0) stateCfg.musicAsks++;
    else { stateCfg.firstAsks++; if (stateCfg.firstHold) await stateCfg.firstHold.p; if (stateCfg.firstFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database busy' }) }); }
    const all = files.filter((f) => !stateCfg.gone.has(f.path));
    if (off > 0 && stateCfg.musicHold) await stateCfg.musicHold.p;
    if (off > 0 && stateCfg.musicMoreFail) {
      return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database busy' }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: all.slice(off, off + lim), count: all.length, bytes: all.length * 30e6 }) });
  });
  await page.route('**/v1/library/tree*', async (r) => {
    const u = new URL(r.request().url());
    const p = u.searchParams.get('path');
    const after = u.searchParams.get('after');
    treeQueries.push(u.search);
    if (!p) {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ children: [{ path: '/music', name: '/music', files: 400, bytes: 1e10, present: 0, leaf: false }], next: null }) });
    }
    if (after && stateCfg.treePage2Fail) {
      return r.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>502 Bad Gateway</body></html>' });
    }
    if (after) {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ children: [{ path: '/music/A201', name: 'A201', files: 10, bytes: 1e8, leaf: true }], next: null }) });
    }
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        children: Array.from({ length: 200 }, (_, i) => ({ path: `/music/A${String(i + 1).padStart(3, '0')}`, name: `A${String(i + 1).padStart(3, '0')}`, files: 2, bytes: 2e7, leaf: true })),
        next: 'A200',
      }),
    });
  });
  await page.route('**/v1/library/artists', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([{ id: 11, name: 'Sefa', track_count: 5 }, { id: 22, name: 'Dr. Peacock', track_count: 0 }]),
  }));
  await page.route('**/v1/library/artists/*/tracks', async (r) => {
    const id = Number(/artists\/(\d+)\/tracks/.exec(r.request().url())[1]);
    stateCfg.artistTracksAsks++;
    if (id === 22 || stateCfg.artistTracksMode === 'empty') {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [] }) });
    }
    if (stateCfg.artistTracksMode === 'slowFail') {
      await sleep(800);
      return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'late artist failure' }) });
    }
    if (stateCfg.artistTracksMode === 'slowOk') {
      await stateCfg.artistHold.p;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [fx.track] }) });
    }
    if (stateCfg.artistTracksMode === 'fail500') {
      return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database busy' }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [fx.track] }) });
  });
  await page.route('**/v1/library/albums*', async (r) => {
    if (stateCfg.albumsMode === 'fail') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database busy' }) });
    let body = [{ id: 7, title: 'Journey', album_artist: 'Sefa' }];
    if (stateCfg.albumsMode === 'pages') {
      if (new URL(r.request().url()).searchParams.get('after')) { await stateCfg.albumsHold.p; body = [{ id: 5000, title: 'Last album', album_artist: 'Sefa' }]; }
      else body = Array.from({ length: 1000 }, (_, i) => ({ id: 100 + i, title: `Album ${i}`, album_artist: 'Sefa' }));
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route('**/v1/library/tracks/*/edit', async (r) => {
    if (stateCfg.editHold) await stateCfg.editHold.p;
    if (stateCfg.editOk) { if (r.request().method() === 'PUT') stateCfg.editOk(JSON.parse(r.request().postData())); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ title: 'Song 0', artist: 'Sefa', album: 'Journey', edited: false }) }); }
    return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'edit unavailable' }) });
  });
  await page.route('**/v1/pubky/files/upload', async (r) => {
    if (!JSON.parse(r.request().postData() || '{}').dry_run) { stateCfg.copies++; if (stateCfg.startHold) await stateCfg.startHold.p; if (stateCfg.startFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database busy' }) }); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'j1', state: 'running' }) }); }
    if (stateCfg.totalsFail502 > 0) {
      stateCfg.totalsFail502--;
      return r.fulfill({ status: 502, contentType: 'text/html', body: '<html>502 Bad Gateway</html>' });
    }
    if (stateCfg.totalsFull507) {
      return r.fulfill({ status: 507, contentType: 'application/json', body: JSON.stringify({ error: 'Not enough room on your homeserver.', total: 10, bytes_total: 1e8, needed_bytes: 1e8, free_bytes: 1e6 }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ total: 10, bytes_total: 1e8, skipped: 0 }) });
  });
  await page.route('**/v1/pubky/files/upload/j1/pause', async (r) => {
    if (stateCfg.pauseDelayMs) await sleep(stateCfg.pauseDelayMs);
    if (stateCfg.pauseHold) await stateCfg.pauseHold.p;
    if (stateCfg.pauseFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'pause failed' }) });
    stateCfg.job.state = 'paused';
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.route('**/v1/pubky/files/upload/j1/resume', (r) => { stateCfg.job.state = 'running'; return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  await page.route('**/v1/pubky/files/jobs/j1/cancel', (r) => { stateCfg.cancels++; return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  await page.route('**/v1/pubky/files/jobs', (r) => {
    if (stateCfg.jobsFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'jobs busy' }) });
    stateCfg.job.done = stateCfg.job.done >= 19 ? 1 : stateCfg.job.done + 1; // (every answer draws the card again)
    stateCfg.job.bytes_done = stateCfg.job.done * 30e6;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ current: stateCfg.job, queued: [], last: null }) });
  });

  try {
    // 1. My music Show more failure preserves loaded rows and lets Try again succeed
    await fx.go(page, '/library');
    await page.waitForSelector('#mmlist .mrow', { timeout: 15000 });
    check(await page.locator('#mmlist .mrow').count() === 200, `${tag} My music loads 200 rows`);
    await page.locator('[data-mmmore]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-mmretry]', { timeout: 15000 });
    check(await page.locator('#mmlist .mrow').count() === 200, `${tag} My music Show more fail keeps all 200 loaded rows`);
    check(await page.evaluate(() => document.activeElement?.hasAttribute('data-mmretry')), `${tag} My music Try again gets keyboard focus`);
    stateCfg.musicMoreFail = false;
    await page.keyboard.down('Enter');
    check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 210), `${tag} My music Try again appends the remaining 10 rows`);
    check(await page.evaluate(() => document.activeElement?.closest('[data-mrow]')?.dataset?.mrow === '200'), `${tag} My music focus moves to newly loaded row 200 after final Try again`);
    // (Enter still held from Try again: it must not play that song)
    await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await sleep(250); await page.keyboard.up('Enter');
    check(await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length === 0) && !state.hits.some((h) => h.m === 'GET' && /^\/library\/tracks\/\d+$/.test(h.v)), `${tag} My music: an Enter still held from Try again plays nothing`);

    // 1b. The place the user moved to while the page loads stays theirs, whether it fails or comes
    await fx.go(page, '/library');
    await page.waitForSelector('[data-mmmore]', { timeout: 15000 });
    for (const [bad, what] of [[true, 'fails'], [false, 'comes']]) {
      stateCfg.musicMoreFail = bad; stateCfg.musicHold = hold();
      await page.locator(bad ? '#mmlist [data-mmmore]' : '#mmlist [data-mmretry]').focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Shift+Tab');
      check(await page.evaluate(() => document.activeElement?.closest('[data-mrow]')?.dataset?.mrow === '199'), `${tag} My music: Shift+Tab while the page loads is on the last song`);
      stateCfg.musicHold.go(); stateCfg.musicHold = null;
      check(await until(async () => (bad ? (await page.locator('[data-mmretry]:not([disabled])').count()) === 1 : (await page.locator('#mmlist .mrow').count()) === 210)), `${tag} My music: the page ${what}`);
      check(await page.evaluate(() => document.activeElement?.closest('[data-mrow]')?.dataset?.mrow === '199'), `${tag} My music: the keyboard stays on that song when the page ${what}`);
    }

    // 1c. While the node saves, the page is drawn again every 3 s: a Show more on its way goes on waiting in it
    if (width === 1280) {
      stateCfg.saving = true; stateCfg.musicHold = hold();
      await fx.go(page, '/library');
      await page.waitForSelector('[data-mmmore]:not([disabled])', { timeout: 15000 });
      await page.locator('[data-mmmore]').focus();
      stateCfg.musicAsks = 0;
      await page.keyboard.press('Enter');
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark && !!document.querySelector('[data-mmmore]'); })), `${tag} My music: the page is drawn again while saving`);
      check(await page.evaluate(() => { const b = document.querySelector('[data-mmmore]'); return b.disabled && b.classList.contains('is-spinning'); }), `${tag} My music: Show more still says it waits in the page drawn again`);
      stateCfg.musicHold.go(); stateCfg.musicHold = null;
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 210) && stateCfg.musicAsks === 1, `${tag} My music: its answer is used, asked once (${stateCfg.musicAsks})`);
      check(await page.evaluate(() => document.activeElement?.closest('[data-mrow]')?.dataset?.mrow === '200'), `${tag} My music: then the keyboard is on the first new song`);

      // A search asked while the page is drawn again, with an older Show more still waiting: its answer is shown
      await fx.go(page, '/library');
      await page.waitForSelector('[data-mmmore]:not([disabled])', { timeout: 15000 });
      stateCfg.musicHold = hold(); stateCfg.searchHold = hold();
      await page.click('[data-mmmore]');
      await page.fill('#mmq', 'Song 20');
      check(await until(async () => stateCfg.searchAsks > 0), `${tag} My music: the search is asked`);
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark; })), `${tag} My music: the page is drawn again while the search waits`);
      check(await page.isVisible('#mmq') && await page.evaluate(() => document.activeElement?.id === 'mmq') && await page.inputValue('#mmq') === 'Song 20' && await page.locator('#mmlist .mrow').count() === 0, `${tag} My music: the field, its words and the keyboard stay, and the old songs are not shown as matches`);
      await page.keyboard.type('9');
      check(await page.inputValue('#mmq') === 'Song 209' && await page.evaluate(() => document.querySelector('#nowplaying').hidden), `${tag} My music: the next letter goes into the field (${await page.inputValue('#mmq')})`);
      stateCfg.musicHold.go(); stateCfg.musicHold = null; stateCfg.searchHold.go(); stateCfg.searchHold = null;
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 1 && /\b1 match\b/.test(await page.locator('#mmlist').innerText())), `${tag} My music: the matches are shown, with their own count (${await page.locator('#mmlist .mrow').count()})`);

      // A Show more that failed still says so in the page drawn again (and keeps focus on Try again)
      await fx.go(page, '/library');
      await page.waitForSelector('[data-mmmore]:not([disabled])', { timeout: 15000 });
      stateCfg.musicMoreFail = true;
      await page.locator('[data-mmmore]').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-mmretry]', { timeout: 15000 });
      check(await page.evaluate(() => document.activeElement?.hasAttribute('data-mmretry')), `${tag} My music: failed Show more moves focus to Try again`);
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark && !!m.querySelector('.mrow'); })) && await page.locator('[data-mmretry]').count() === 1, `${tag} My music: a failed Show more keeps its message and Try again in the page drawn again`);
      check(await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-mmretry')), 2000), `${tag} My music: Try again keeps keyboard focus across the page redraw`);
      stateCfg.musicMoreFail = false;

      // A first read with no answer: the page drawn again waits for it, the page opened again asks anew
      stateCfg.firstHold = hold(); stateCfg.firstAsks = 0;
      await fx.go(page, '/library');
      check(await until(async () => stateCfg.firstAsks === 1), `${tag} My music: the first read is on its way`);
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark; })) && stateCfg.firstAsks === 1, `${tag} My music: the page drawn again waits for the same read (${stateCfg.firstAsks})`);
      stateCfg.firstHold = null;
      await page.locator('.nav-item[data-view="home"]').first().click();
      await until(() => page.evaluate(() => !document.querySelector('#mmfiles')));
      await page.goBack();
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 200) && stateCfg.firstAsks === 2, `${tag} My music: opened again it asks anew (${stateCfg.firstAsks})`);

      // A song deleted while the page is drawn again under the question goes from the list and the count
      await page.route('**/v1/pubky/files', (r) => { if (r.request().method() !== 'DELETE') return r.fallback(); for (const p of JSON.parse(r.request().postData()).paths) stateCfg.gone.add(p); return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }); });
      await fx.go(page, '/library');
      await page.waitForSelector('[data-mmmore="0"], [data-mrow="0"] [data-mmore]', { timeout: 15000 });
      await page.click('[data-mrow="0"] [data-mmore]');
      await page.locator('.popover.menu .pop-item', { hasText: 'Delete from my homeserver' }).click();
      const ask = page.locator('dialog[open]');
      await ask.waitFor();
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark && !!m.querySelector('.mrow'); })), `${tag} My music: the page is drawn again under the question`);
      await ask.locator('button', { hasText: 'Delete' }).click();
      check(await until(async () => /209 files/.test(await page.locator('#mmlist').innerText()) && !/Song 0\b/.test(await page.locator('#mmlist').innerText())), `${tag} My music: the deleted song and its count are gone (${(await page.locator('#mmlist').innerText()).slice(0, 60).replace(/\n/g, ' ')})`);
      stateCfg.gone.clear();

      // Delete's place on a "Being added" row when the next page comes
      const saved199 = files[199];
      files[199] = { path: '/priv/pubky.music/files/loose-199.flac', name: 'loose-199.flac', size: 12e6, song: null };
      stateCfg.musicHold = hold();
      await fx.go(page, '/library');
      await page.waitForSelector('[data-mdel="199"]', { timeout: 15000 });
      await page.click('[data-mmmore]');
      await page.locator('[data-mdel="199"]').focus();
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark && !!document.querySelector('[data-mdel="199"]'); })), `${tag} My music: Being added row stays drawn again while Show more loads`);
      stateCfg.musicHold.go(); stateCfg.musicHold = null;
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 210), `${tag} My music: next page arrives with Being added row`);
      check(await page.evaluate(() => document.activeElement?.dataset?.mdel === '199'), `${tag} My music: Delete keeps focus on Being added row when next page arrives`);
      files[199] = saved199;

      // The search field emptied, then a redraw before the answer
      await fx.go(page, '/library');
      await page.waitForSelector('#mmq', { timeout: 15000 });
      await page.fill('#mmq', 'Song 20');
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 11), `${tag} My music: search matches loaded before emptying`);
      stateCfg.firstHold = hold(); stateCfg.firstAsks = 0;
      await page.fill('#mmq', '');
      check(await until(async () => stateCfg.firstAsks === 1), `${tag} My music: emptied search asks full list`);
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark; })), `${tag} My music: page drawn again while emptied search waits`);
      check(await page.isVisible('#mmq') && (await page.inputValue('#mmq')) === '' && await page.evaluate(() => document.activeElement?.id === 'mmq'), `${tag} My music: emptied search field stays visible, empty, and focused across redraw`);
      stateCfg.firstHold.go(); stateCfg.firstHold = null;
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 200), `${tag} My music: full list returns after emptied search`);

      // A first read or search that never answers: when the connection comes back, My music asks once more,
      // beside the first; whichever answers first counts, and a connection that keeps dropping asks no more
      const linked = () => until(() => page.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected'));
      const drop = async () => { const n = wsCount; lastWs.close(); return until(async () => wsCount > n && await page.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected'), 8000); };
      const hFirst = hold(); stateCfg.firstHold = hFirst; stateCfg.firstAsks = 0;
      await fx.go(page, '/library');
      await linked();
      check(await until(async () => stateCfg.firstAsks === 1), `${tag} My music: hung first read starts`);
      stateCfg.firstHold = null;
      check(await drop() && await until(async () => stateCfg.firstAsks === 2), `${tag} My music: the connection back, the first read is asked once more (${stateCfg.firstAsks})`);
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 200), `${tag} My music: its answer draws the rows while the first still waits`);
      hFirst.go();

      // (a listing slower than the connection's drops: two drops ask once, and the first answer is used)
      const hSlow = hold(); const hLate = hold(); stateCfg.firstHold = hSlow; stateCfg.firstAsks = 0;
      await fx.go(page, '/library'); await linked();
      await until(async () => stateCfg.firstAsks === 1); stateCfg.firstHold = hLate; // (the second listing stays unanswered)
      check(await drop() && await until(async () => stateCfg.firstAsks === 2) && await drop(), `${tag} My music: the connection drops twice while the list is read`);
      await sleep(300);
      check(stateCfg.firstAsks === 2, `${tag} My music: a second drop asks for no third listing (${stateCfg.firstAsks})`);
      hSlow.go(); stateCfg.firstHold = null;
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 200) && stateCfg.firstAsks === 2, `${tag} My music: the answer asked before the drops is used (${stateCfg.firstAsks})`);
      hLate.go();

      // Show more over a dropped connection goes on: still spinning, its rows come, the keyboard on the first
      const hMore = hold(); stateCfg.musicHold = hMore; stateCfg.musicAsks = 0;
      await page.locator('[data-mmmore]').focus(); await page.keyboard.press('Enter');
      await until(async () => stateCfg.musicAsks === 1);
      check(await drop() && await until(async () => stateCfg.musicAsks === 2) && await until(() => page.evaluate(() => { const b = document.querySelector('[data-mmmore]'); return !!b && b.disabled && b.classList.contains('is-spinning'); })), `${tag} My music: Show more goes on waiting when the connection comes back (${stateCfg.musicAsks})`);
      hMore.go(); stateCfg.musicHold = null;
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 210) && await page.evaluate(() => document.activeElement?.closest('[data-mrow]')?.dataset?.mrow === '200'), `${tag} My music: Show more's rows come after the drop, the keyboard on the first (${await page.locator('#mmlist .mrow').count()})`);

      const hSearch = hold(); stateCfg.searchHold = hSearch; stateCfg.searchAsks = 0;
      await page.fill('#mmq', 'Song 209');
      check(await until(async () => stateCfg.searchAsks === 1), `${tag} My music: hung search starts`);
      stateCfg.searchHold = null;
      check(await drop() && await until(async () => stateCfg.searchAsks === 2), `${tag} My music: the connection back, the search is asked once more (${stateCfg.searchAsks})`);
      check((await page.inputValue('#mmq')) === 'Song 209' && await until(async () => (await page.locator('#mmlist .mrow').count()) === 1), `${tag} My music: reconnect search keeps words and shows match`);
      hSearch.go();

      // Hung first read, reconnect asks again and that retry fails -> Try again appears at once (not stuck on "Still loading…")
      stateCfg.saving = false; // (the page isn't drawn again every 3 s meanwhile)
      const hHung = hold(); stateCfg.firstHold = hHung; stateCfg.firstAsks = 0; stateCfg.firstFail = false;
      await fx.go(page, '/library'); await linked();
      check(await until(async () => stateCfg.firstAsks === 1), `${tag} My music: hung first read before failed reconnect starts`);
      stateCfg.firstHold = null; stateCfg.firstFail = true;
      check(await drop() && await until(async () => stateCfg.firstAsks === 2), `${tag} My music: reconnect sends second read (${stateCfg.firstAsks})`);
      check(await page.waitForSelector('[data-mmretry]', { timeout: 5000 }).then(() => true, () => false), `${tag} My music: failed reconnect retry shows Try again while first read is still hung`);
      stateCfg.firstFail = false;
      await page.click('[data-mmretry]');
      check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 200), `${tag} My music: Try again recovers after failed reconnect retry`);
      hHung.go();

      // A song's tags edited while Show more waits: its new title shows at once, also when that answer comes
      // while the page is about to be drawn anew (it reads /storage first)
      stateCfg.saving = false; await fx.go(page, '/library');
      await page.waitForSelector('[data-mrow="0"] [data-mmore]', { timeout: 15000 });
      const hEdit = hold(); stateCfg.musicHold = hEdit; stateCfg.musicAsks = 0;
      await page.click('[data-mmmore]'); await until(async () => stateCfg.musicAsks === 1);
      const was0 = files[0].song.title; stateCfg.editOk = (v) => { files[0] = { ...files[0], song: { ...files[0].song, title: v.title } }; };
      await page.click('[data-mrow="0"] [data-mmore]');
      await page.locator('.popover.menu .pop-item', { hasText: 'Edit song info…' }).click();
      const tagsDlg = page.locator('dialog[open]'); await tagsDlg.locator('[data-k="title"]').fill('Renamed song');
      const hSt = hold(); stateCfg.storageHold = hSt; stateCfg.storageAsks = 0;
      await tagsDlg.locator('[data-save]').click();
      check(await until(async () => stateCfg.storageAsks === 1), `${tag} My music: the page is drawn anew once the tags are saved (${stateCfg.storageAsks})`);
      hEdit.go(); stateCfg.musicHold = null; await sleep(400); hSt.go(); stateCfg.storageHold = null;
      check(await until(async () => /Renamed song/.test(await page.locator('[data-mrow="0"] .name').innerText().catch(() => '')), 2500), `${tag} My music: an edited song shows its new title (${await page.locator('[data-mrow="0"] .name').innerText()})`);
      await sleep(300);
      check(/Renamed song/.test(await page.locator('[data-mrow="0"] .name').innerText()) && await page.locator('#mmlist .mrow').count() === 200, `${tag} My music: Show more's older answer changes nothing (${await page.locator('#mmlist .mrow').count()} rows)`);
      files[0] = { ...files[0], song: { ...files[0].song, title: was0 } }; stateCfg.editOk = null;

      // A first list that failed with the keyboard on Try again: read again when the connection comes back, the keyboard on its first song
      stateCfg.firstFail = true; await fx.go(page, '/library'); await linked();
      await page.waitForSelector('[data-mmretry]', { timeout: 15000 }); await sleep(300);
      await page.keyboard.press('Tab'); await page.locator('[data-mmretry]').focus(); stateCfg.firstFail = false;
      check(await drop() && await until(async () => (await page.locator('#mmlist .mrow').count()) === 200), `${tag} My music: a failed list is read again when the connection comes back`);
      check(await until(() => page.evaluate(() => document.activeElement?.closest('[data-mrow]')?.dataset?.mrow === '0'), 2000), `${tag} My music: the keyboard is then on the first song (${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);
      // Open [data-mmore] via keyboard survives savePoll redraw of #mmlist (liveMore)
      stateCfg.saving = true;
      await fx.go(page, '/library');
      await page.waitForSelector('#mmlist [data-mmore="0"]', { timeout: 15000 });
      await page.locator('#mmlist [data-mmore="0"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
      await page.evaluate(() => { window.__oldMmore = document.querySelector('#mmlist [data-mmore="0"]'); });
      stateCfg.saving = false;
      const mRedrawn = await page.waitForFunction(() => !window.__oldMmore.isConnected && document.querySelector('#mmlist [data-mmore="0"]')?.getAttribute('aria-expanded') === 'true', null, { timeout: 8000 }).then(() => true, () => false);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !!document.querySelector('.popover.menu')?.hidden);
      const mFocus = await page.evaluate(() => !!document.activeElement?.matches('#mmlist [data-mmore="0"]'));
      check(mRedrawn && mFocus, `${tag} My music: open [data-mmore] menu tracks redrawn row and returns focus on Escape (${JSON.stringify({ mRedrawn, mFocus })})`);
      stateCfg.saving = false;
    }

    // Bring files here keeps the dialog open on blank or failed submit, preserves edited Folder,
    // and still handles the started job if cancelled while the request is in flight (all widths)
    {
      await fx.go(page, '/library');
      const mirrorSummary = page.locator('details.set-adv summary', { hasText: 'Copy between this node and your homeserver' });
      await mirrorSummary.waitFor({ timeout: 15000 });
      const mirrorCalls = [];
      let mirrorFailOnce = true;
      let slowMirrorHold = null;
      await page.route('**/v1/pubky/files/mirror', async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        if (body.dry_run) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ total: 2, bytes_total: 4000, skipped: 0, broken: 0, unchecked: 0, dest: '/music/from-pubky' }) });
        mirrorCalls.push(body);
        if (mirrorFailOnce) { mirrorFailOnce = false; return r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Cannot write to /bad/dir' }) }); }
        if (slowMirrorHold) { await slowMirrorHold.p; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'b2', kind: 'bring', finished: true, skipped: 2 }) }); }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'b1', kind: 'bring', state: 'running', total: 2, done: 1, failed: 0, skipped: 0, bytes_total: 4000, bytes_done: 2000 }) });
      });
      await mirrorSummary.click();
      await page.click('#pkmirror');
      const bringDlg = page.locator('dialog.dialog[open]');
      await bringDlg.waitFor();
      await bringDlg.locator('[data-field]').fill('   ');
      await bringDlg.locator('.choice.primary').click();
      await until(async () => /Enter a folder path/.test(await page.textContent('#toast').catch(() => '')));
      check(await bringDlg.isVisible() && mirrorCalls.length === 0 && await page.evaluate(() => document.activeElement === document.querySelector('dialog.dialog[open] [data-field]')), `${tag} bringFiles: blank Folder keeps dialog open, sends nothing, and focuses Folder (${mirrorCalls.length})`);
      await bringDlg.locator('[data-field]').fill('/bad/dir');
      await bringDlg.locator('.choice.primary').click();
      await until(async () => mirrorCalls.length === 1 && /Cannot write to \/bad\/dir/.test(await page.textContent('#toast').catch(() => '')));
      check(await bringDlg.isVisible() && mirrorCalls.length === 1 && await bringDlg.locator('[data-field]').inputValue() === '/bad/dir', `${tag} bringFiles: error keeps dialog open with typed Folder (${mirrorCalls.length})`);
      await bringDlg.locator('[data-field]').fill('/good/dir');
      await bringDlg.locator('.choice.primary').click();
      await bringDlg.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      check(!(await bringDlg.count()) && mirrorCalls.length === 2 && mirrorCalls[1].dest === '/good/dir', `${tag} bringFiles: fixed Folder submits and closes (${JSON.stringify(mirrorCalls)})`);

      // Cancel mid-flight still handles the resolved mirror job
      slowMirrorHold = hold();
      await page.click('#pkmirror');
      await bringDlg.waitFor();
      await bringDlg.locator('.choice.primary').click();
      await until(async () => mirrorCalls.length === 3);
      await bringDlg.locator('[data-ci="-1"]').click();
      await bringDlg.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      slowMirrorHold.go(); slowMirrorHold = null;
      check(await until(async () => /Nothing to bring: 2 files already here/.test(await page.textContent('#toast').catch(() => '')), 4000), `${tag} bringFiles: cancelling mid-flight still handles resolved mirror response`);
      await page.unroute('**/v1/pubky/files/mirror');
    }

    // 2. Job popover preserves focus and error scroll across 2s poll redraws, overlapping failed action + jobs error, and Pause -> Resume transition
    await page.waitForSelector('#jobchip:not([hidden])', { timeout: 15000 });
    await page.evaluate(() => {
      const c = document.querySelector('#jobchip');
      window.__jcMut = 0;
      window.__jcTextNode = c.querySelector('.jc-text')?.firstChild || null;
      window.__jcBar = c.querySelector('.jc-bar > span') || null;
      window.__jcBefore = c.querySelector('.jc-text')?.textContent || '';
      window.__jcWidth = window.__jcBar?.style.width || '';
      window.__jcMo = new MutationObserver((rs) => { window.__jcMut += rs.length; });
      window.__jcMo.observe(c, { childList: true, subtree: true });
    });
    await page.click('#jobchip');
    await page.waitForSelector('#jobpop [data-jerrs]', { timeout: 3000 });
    await page.click('#jobpop [data-jerrs]');
    await page.waitForSelector('#jobpop .joberr', { timeout: 3000 });
    const popScrolled = await page.evaluate(() => { const el = document.querySelector('#jobpop .joberr'); el.scrollTop = 60; return el.scrollTop; });
    await page.locator('#jobpop [data-jact="pause"]').focus();
    const beforeDone = await page.locator('#jobpop').innerText();
    check(await until(async () => (await page.locator('#jobpop').innerText()) !== beforeDone, 6000), `${tag} Job popover is drawn again by a poll`);
    check(await page.evaluate(() => { window.__jcMo.disconnect(); const c = document.querySelector('#jobchip'); return window.__jcMut === 0 && !!window.__jcTextNode && c.querySelector('.jc-text')?.firstChild === window.__jcTextNode && c.querySelector('.jc-bar > span') === window.__jcBar && c.querySelector('.jc-text')?.textContent !== window.__jcBefore && window.__jcBar.style.width !== window.__jcWidth && c.title === c.getAttribute('aria-label') && c.title.includes(`: ${c.querySelector('.jc-text').textContent.split('/')[0]} of `); }), `${tag} Job chip updates text and bar in place across poll redraws`);
    check(await page.evaluate(() => document.activeElement?.dataset?.jact === 'pause' && !!document.activeElement.closest('#jobpop')), `${tag} Job popover keeps focus on Pause across 2s poll redraw`);
    check(popScrolled > 0 && await page.evaluate(() => document.querySelector('#jobpop .joberr').scrollTop > 0), `${tag} Job popover keeps .joberr scroll across 2s poll redraw`);
    stateCfg.pauseFail = true; stateCfg.jobsFail = true; stateCfg.pauseDelayMs = 2300;
    await page.keyboard.press('Enter');
    check(await until(async () => page.evaluate(() => { const b = document.querySelector('#jobpop [data-jact="pause"]'); return !!b && !b.disabled && document.activeElement === b; }), 5000), `${tag} Job popover re-enables and keeps focus on Pause when overlapping poll + fail + /jobs error occur`);
    stateCfg.pauseFail = false; stateCfg.jobsFail = false; stateCfg.pauseDelayMs = 0;
    // (a poll that lands while the Pause waits draws the card again: Pause stays off, nothing takes the focus)
    stateCfg.pauseHold = hold();
    await page.keyboard.press('Enter'); const midText = await page.locator('#jobpop').innerText();
    check(await until(async () => (await page.locator('#jobpop').innerText()) !== midText, 8000), `${tag} Job popover is drawn again while a Pause waits`);
    check(await page.evaluate(() => { const b = document.querySelector('#jobpop [data-jact="pause"]'); return !!b && b.disabled && !document.querySelector('#jobpop [data-jact="cancel"]').disabled; }), `${tag} Job popover: Pause stays off, Cancel on, in the card drawn meanwhile`);
    stateCfg.pauseHold.go(); stateCfg.pauseHold = null;
    check(await until(async () => (await page.evaluate(() => document.activeElement?.dataset?.jact)) === 'resume', 5000), `${tag} Job popover moves focus from Pause to Resume even when a 2s poll lands mid-action`);
    await page.keyboard.press('Escape');

    // 3. Downloads job card keeps focus and error scroll across 2s poll redraws
    await fx.go(page, '/downloads');
    await page.waitForSelector('#dljob [data-jerrs]', { timeout: 15000 });
    await page.click('#dljob [data-jerrs]');
    await page.waitForSelector('#dljob .joberr', { timeout: 15000 });
    const dlScrolled = await page.evaluate(() => { const el = document.querySelector('#dljob .joberr'); el.scrollTop = 60; return el.scrollTop; });
    await page.locator('#dljob [data-jact="cancel"]').focus();
    const dlBefore = await page.locator('#dljob').innerText();
    check(await until(async () => (await page.locator('#dljob').innerText()) !== dlBefore, 8000), `${tag} Downloads job card is drawn again by a poll`);
    check(await page.evaluate(() => document.activeElement?.dataset?.jact === 'cancel' && !!document.activeElement.closest('#dljob')), `${tag} Downloads job card keeps focus on Cancel across 2s poll redraw`);
    check(dlScrolled > 0 && await page.evaluate(() => document.querySelector('#dljob .joberr').scrollTop > 0), `${tag} Downloads job card keeps .joberr scroll across 2s poll redraw`);

    // 3b. Cancel goes through while a Pause waits for its answer; a held key presses only once
    if (await page.locator('#dljob [data-jact="resume"]').count()) { await page.click('#dljob [data-jact="resume"]'); }
    await page.waitForSelector('#dljob [data-jact="pause"]:not([disabled])', { timeout: 20000 });
    stateCfg.pauseHold = hold();
    await page.click('#dljob [data-jact="pause"]');
    await page.locator('#dljob [data-jact="cancel"]').focus();
    await page.keyboard.down('Enter');
    check(await until(async () => stateCfg.cancels === 1, 3000), `${tag} Downloads: Cancel is sent while a Pause waits (${stateCfg.cancels})`);
    check(await until(() => page.evaluate(() => { const b = document.querySelector('#dljob [data-jact="cancel"]'); return !!b && !b.disabled && document.activeElement === b; })), `${tag} Downloads: Cancel has the keyboard again after its answer`);
    await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await sleep(250);
    await page.keyboard.up('Enter');
    check(stateCfg.cancels === 1, `${tag} Downloads: a held Enter on Cancel sends one (${stateCfg.cancels})`);
    stateCfg.pauseHold.go(); stateCfg.pauseHold = null;

    // 4. Copy dialog: tree Show more 502 error message & retry preserves page 1 + focus
    await fx.go(page, '/library');
    await page.waitForSelector('#pkcopyall', { timeout: 15000 });
    await page.click('#pkcopyall');
    await page.waitForSelector('.ctrow[data-cpath="/music"]', { timeout: 15000 });
    await page.click('.ctrow[data-cpath="/music"] [data-ccaret]');
    await page.waitForSelector('[data-cmore="/music"]', { timeout: 15000 });
    if (phone) {
      // 4a. A phone's folder rows and their caret are 44 px targets; a tap beside the chevron opens or
      // closes the folder (it used to be a 20 px caret, so the tap ticked the folder), and the caret spot
      // of a folder with no folders inside ticks it like the rest of its row
      const sizes = await page.evaluate(() => [...document.querySelectorAll('#ctree .ctrow')].slice(0, 3).map((r) => { const c = r.querySelector('[data-ccaret]').getBoundingClientRect(); return { row: r.getBoundingClientRect().height, cw: c.width, ch: c.height }; }));
      check(sizes.length === 3 && sizes.every((s) => s.row >= 44 && s.cw >= 44 && s.ch >= 44), `${tag} Tree rows and carets are 44 px on a phone (${JSON.stringify(sizes)})`);
      // (16 px left of the chevron's centre: off a 20 px caret, on a 44 px one)
      const edge = async (row, dx = -16) => { const b = await page.locator(`.ctrow[data-cpath="${row}"] [data-ccaret]`).boundingBox(); return { x: b.x + b.width / 2 + dx, y: b.y + b.height / 2 }; };
      let at = await edge('/music');
      await page.touchscreen.tap(at.x, at.y);
      check(await until(async () => (await page.getAttribute('.ctrow[data-cpath="/music"]', 'aria-expanded')) === 'false', 3000) && (await page.getAttribute('.ctrow[data-cpath="/music"]', 'aria-checked')) === 'false', `${tag} Tree: a tap 16 px left of the chevron closes the folder and ticks nothing`);
      at = await edge('/music');
      await page.touchscreen.tap(at.x, at.y);
      check(await until(async () => (await page.getAttribute('.ctrow[data-cpath="/music"]', 'aria-expanded')) === 'true', 3000), `${tag} Tree: the same tap opens it again`);
      await page.waitForSelector('[data-cmore="/music"]', { timeout: 15000 });
      at = await edge('/music/A001', 0);
      await page.touchscreen.tap(at.x, at.y);
      check(await until(async () => (await page.getAttribute('.ctrow[data-cpath="/music/A001"]', 'aria-checked')) === 'true', 3000), `${tag} Tree: a tap on the caret spot of a folder with no folders inside ticks it`);
      await page.touchscreen.tap(at.x, at.y);
      check(await until(async () => (await page.getAttribute('.ctrow[data-cpath="/music/A001"]', 'aria-checked')) === 'false', 3000), `${tag} Tree: a second tap there unticks it`);
      await page.screenshot({ path: path.join(SHOTS, `${tag}-copy-tree.png`) });
    }
    await page.locator('[data-cmore="/music"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-cretry="/music"]', { timeout: 15000 });
    const treeErr = await page.locator('.ctwait.retry').innerText();
    check(/The node answered 502/.test(treeErr) && !/HTTP 502/.test(treeErr), `${tag} Tree 502 HTML renders plain message (${treeErr.trim()})`);
    check(await page.evaluate(() => document.activeElement?.dataset?.cretry === '/music'), `${tag} Tree Show more fail moves focus to Try again`);
    stateCfg.treePage2Fail = false;
    await page.keyboard.down('Enter');
    check(await until(async () => (await page.locator('.ctrow[data-cpath="/music/A201"]').count()) === 1), `${tag} Tree Try again loads page 2`);
    check(await page.locator('.ctrow[data-cpath="/music/A001"]').count() === 1 && treeQueries.some((q) => /after=A200/.test(q)), `${tag} Tree Try again preserves page 1 and requests after=A200`);
    check(await page.evaluate(() => { const a = document.activeElement; const b = a.getBoundingClientRect(); const t = document.querySelector('#ctree').getBoundingClientRect(); return a.dataset.cpath === '/music/A201' && a.tabIndex === 0 && b.top >= t.top - 1 && b.bottom <= t.bottom + 1; }), `${tag} Tree focus goes to the first new folder, in sight, when Show more finishes`);

    await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
    check(await page.evaluate(() => document.activeElement?.dataset?.cpath === '/music/A201' && document.activeElement.getAttribute('aria-checked') === 'false'), `${tag} Tree: an Enter still held from Try again ticks nothing`);

    // 5. Copy dialog totals 502 HTML shows plain message + Try again, keeps focus on repeated fail, recovers to Copy (or Cancel on 507)
    stateCfg.totalsFail502 = 2;
    await page.click('[data-cpick="all"]');
    await page.waitForSelector('#copyretot', { timeout: 15000 });
    const tot502 = await page.locator('#copytotals').innerText();
    check(/The node answered 502/.test(tot502) && !/HTTP 502/.test(tot502) && await page.isDisabled('#copygo'), `${tag} Copy totals 502 shows plain message, Try again, and disables Copy`);
    await page.locator('#copyretot').focus();
    await page.keyboard.press('Enter');
    await until(async () => stateCfg.totalsFail502 === 0 && !(await page.locator('#copytotals .spin').count()));
    check(await page.evaluate(() => document.activeElement?.id === 'copyretot'), `${tag} Copy totals keeps keyboard focus on Try again across a second failure`);
    await page.keyboard.down('Enter');
    check(await until(async () => !(await page.isDisabled('#copygo')) && (await page.evaluate(() => document.activeElement?.id === 'copygo'))), `${tag} Copy totals Try again recovers and moves focus to Copy`);
    // (Enter still held from Try again: it must not start the copy)
    await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await sleep(250); await page.keyboard.up('Enter');
    check(stateCfg.copies === 0 && await page.locator('dialog.copydlg').count() === 1, `${tag} An Enter still held from Try again starts no copy (${stateCfg.copies})`);

    // (a start that fails says why, and Copy has the keyboard again)
    stateCfg.startFail = true;
    await page.keyboard.press('Enter');
    check(await until(async () => /database busy/.test(await page.locator('#copytotals').innerText())) && await page.evaluate(() => document.activeElement?.id === 'copygo' && !document.activeElement.disabled) && stateCfg.copies === 1, `${tag} A copy that can't start says why and keeps the keyboard on Copy`);
    stateCfg.startFail = false;

    // 5b. Copy totals Try again falling on 507 moves focus to Cancel instead of body
    stateCfg.totalsFail502 = 1; stateCfg.totalsFull507 = true;
    await page.click('[data-cpick="album"]');
    await page.waitForSelector('[data-cpid="7"]', { timeout: 15000 });
    await page.locator('[data-cpid="7"]').focus();
    await page.keyboard.press('Enter');
    check(await page.evaluate(() => document.activeElement?.dataset?.cpid === '7'), `${tag} Album selection keeps keyboard focus on [data-cpid="7"]`);
    await page.waitForSelector('#copyretot', { timeout: 15000 });
    await page.locator('#copyretot').focus();
    await page.keyboard.press('Enter');
    check(await until(async () => /Not enough room/.test(await page.locator('#copytotals').innerText()) && await page.isDisabled('#copygo') && (await page.evaluate(() => document.activeElement?.hasAttribute('data-cclose')))), `${tag} Copy totals Try again landing on 507 moves focus to Cancel`);
    stateCfg.totalsFull507 = false;
    await page.click('[data-cpick="all"]');
    await until(async () => !(await page.isDisabled('#copygo')));

    // 5c. Albums over 1 000: the place picked while the last page loads stays
    stateCfg.albumsMode = 'fail';
    await page.keyboard.press('Escape');
    await page.click('#pkcopyall');
    await page.click('[data-cpick="album"]');
    await page.waitForSelector('#cplretry', { timeout: 15000 });
    stateCfg.albumsMode = 'pages'; stateCfg.albumsHold = hold();
    await page.locator('#cplretry').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-cpid="104"]', { timeout: 15000 });
    check(await until(() => page.evaluate(() => document.activeElement?.dataset?.cpid === '100')), `${tag} Albums: keyboard retry focuses the first album row as soon as page 1 draws`);
    await page.locator('[data-cpid="104"]').focus();
    const drawn = await page.evaluate(() => { document.querySelector('#cplist').firstElementChild.dataset.mark = '1'; return true; });
    stateCfg.albumsHold.go();
    check(drawn && await until(() => page.evaluate(() => !document.querySelector('#cplist [data-mark]'))), `${tag} Albums: the list is drawn again with its last page`);
    check(await page.evaluate(() => document.activeElement?.dataset?.cpid === '104'), `${tag} Albums: the keyboard stays on the album picked meanwhile`);
    stateCfg.albumsMode = 'ok';

    // 6. Artist selection keeps focus, shows warn-text + Try again on track fetch failure, guards stale failure, and handles empty artist
    await page.click('[data-cpick="artist"]');
    await page.waitForSelector('[data-cpid="11"]', { timeout: 15000 });
    await page.locator('[data-cpid="11"]').focus();
    await page.keyboard.press('Enter');
    check(await page.evaluate(() => document.activeElement?.dataset?.cpid === '11'), `${tag} Artist selection keeps keyboard focus on [data-cpid="11"]`);
    await page.waitForSelector('#copyretot', { timeout: 15000 });
    check(await page.locator('#copytotals .warn-text').count() === 1 && /database busy/.test(await page.locator('#copytotals').innerText()), `${tag} Artist tracks failure shows warn-text + Try again`);
    stateCfg.artistTracksMode = 'slowOk'; stateCfg.artistHold = hold();
    stateCfg.artistTracksAsks = 0;
    await page.locator('#copyretot').focus();
    await page.keyboard.press('Enter');
    check(await until(async () => stateCfg.artistTracksAsks === 1) && await page.locator('#copytotals .spin').count() === 1 && !(await page.locator('#copyretot').count()), `${tag} Artist tracks Try again shows Counting spinner immediately and removes Try again`);
    stateCfg.artistHold.go();
    check(await until(async () => !(await page.isDisabled('#copygo')) && (await page.evaluate(() => document.activeElement?.id === 'copygo'))), `${tag} Artist tracks Try again recovers and moves focus to Copy`);
    stateCfg.artistTracksMode = 'ok';

    // Empty artist
    await page.click('[data-cpid="22"]');
    check(await until(async () => /This artist has no songs/.test(await page.locator('#copytotals').innerText())) && await page.isDisabled('#copygo'), `${tag} Artist with 0 songs says so and keeps Copy disabled`);

    // Stale slow failure from Artist 11 does not overwrite Everything
    stateCfg.artistTracksMode = 'slowFail';
    // Reset track_ids cache by reopening dialog
    await page.keyboard.press('Escape');
    await page.click('#pkcopyall');
    await page.click('[data-cpick="artist"]');
    await page.waitForSelector('[data-cpid="11"]', { timeout: 15000 });
    stateCfg.artistTracksAsks = 0;
    await page.click('[data-cpid="11"]');
    check(await until(async () => stateCfg.artistTracksAsks === 1), `${tag} the slow artist read is on its way`);
    await page.click('[data-cpick="all"]');
    await until(async () => /10 files/.test(await page.locator('#copytotals').innerText()));
    await sleep(1000); // (past the slow answer, 800 ms after its request)
    check(!(await page.isDisabled('#copygo')) && /10 files/.test(await page.locator('#copytotals').innerText()), `${tag} Stale slow artist-tracks failure does not overwrite current totals`);

    if (width === 1280) {
      // Failed start after another selection keeps Copy disabled until the new selection is counted
      stateCfg.startHold = hold(); stateCfg.startFail = true;
      await page.click('#copygo');
      await page.click('[data-cpick="album"]');
      await until(async () => /Pick what to copy/.test(await page.locator('#copytotals').innerText()));
      stateCfg.startHold.go(); stateCfg.startHold = null;
      check(await until(async () => /database busy/.test(await page.locator('#toast').innerText())), `${tag} Copy dialog: failed start after new selection toasts error`);
      check(await page.isDisabled('#copygo') && /Pick what to copy/.test(await page.locator('#copytotals').innerText()), `${tag} Copy dialog: failed start after new selection does not turn Copy on before its count`);
      stateCfg.startFail = false;

      // Cancel/Escape while start is on its way does not run done() twice (preserves history)
      await page.keyboard.press('Escape');
      await fx.go(page, '/albums');
      await page.locator('#main .libnav [data-libnav="library"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('#main .libnav [data-libnav="library"]').click();
      await page.waitForSelector('#pkcopyall', { timeout: 15000 });
      await page.click('#pkcopyall');
      await page.click('[data-cpick="all"]');
      await until(async () => !(await page.isDisabled('#copygo')));
      stateCfg.startHold = hold();
      await page.click('#copygo');
      await page.keyboard.press('Escape');
      await until(async () => (await page.locator('dialog.copydlg').count()) === 0 && await page.evaluate(() => !(history.state && history.state.transient)));
      stateCfg.editHold = hold();
      await page.click('[data-mrow="0"] [data-mmore]');
      await page.locator('.popover.menu .pop-item', { hasText: 'Edit song info…' }).click();
      await until(async () => page.evaluate(() => document.querySelector('.popover.menu')?.hidden && !!(history.state && history.state.transient)));
      stateCfg.startHold.go(); stateCfg.startHold = null;
      check(await until(async () => await page.isVisible('#jobchip')), `${tag} Copy dialog: Escape while start is in flight still watches started job`);
      await sleep(150);
      check(await page.evaluate(() => !!(history.state && history.state.transient)), `${tag} Copy dialog: Escape while start is in flight does not double-pop transient history`);
      stateCfg.editHold.go(); stateCfg.editHold = null;
      await until(async () => page.evaluate(() => !(history.state && history.state.transient)));
      await page.goBack();
      check(await until(async () => new URL(page.url()).pathname === '/albums'), `${tag} Copy dialog: Escape while start is in flight does not double-pop history (${new URL(page.url()).pathname})`);
      await fx.go(page, '/library');

      // My music [data-mplay]: shows Starting… immediately via readAndPlay, survives savePoll redraw, #mmq search redraw, and leaving/reopening the page, and ignores stale node-zone Play
      let trackHold = null;
      await page.route('**/v1/library/tracks/*', async (r) => {
        const id = Number(/\/library\/tracks\/(\d+)/.exec(r.request().url())[1]);
        if (id === 1 && trackHold) await Promise.race([trackHold.p, sleep(25000)]);
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.track, id, title: `Song ${id}` }) });
      });
      stateCfg.saving = true;
      trackHold = hold();
      await fx.go(page, '/library');
      await page.waitForSelector('[data-mrow="0"] [data-mplay]', { timeout: 15000 });
      await page.click('[data-mrow="0"] [data-mplay]');
      check(await until(() => page.evaluate(() => !!document.querySelector('[data-mrow="0"] [data-mplay].starting') && /Starting/.test(document.querySelector('#np .np-wait')?.textContent || ''))), `${tag} My music [data-mplay]: spins and shows "Starting…" while /library/tracks/1 loads`);
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      check(await until(() => page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark && !!document.querySelector('[data-mrow="0"] [data-mplay].starting'); }), 9000), `${tag} My music [data-mplay]: keeps .starting across savePoll redraw`);
      await page.click('#mmq');
      await page.fill('#mmq', 'Song 20');
      check(await until(() => page.evaluate(() => !document.querySelector('[data-mpath="/priv/pubky.music/files/0.flac"]'))), `${tag} My music [data-mplay]: #mmq filter redraw hides Song 0`);
      await page.fill('#mmq', '');
      await page.waitForSelector('[data-mpath="/priv/pubky.music/files/0.flac"]', { timeout: 5000 });
      check(await page.evaluate(() => !!document.querySelector('[data-mpath="/priv/pubky.music/files/0.flac"] [data-mplay].starting')), `${tag} My music [data-mplay]: keeps .starting after #mmq search redraw restores row`);
      await page.locator('.nav-item[data-view="home"]').first().click();
      await until(() => page.evaluate(() => !document.querySelector('#mmfiles')));
      await page.goBack();
      await page.waitForSelector('[data-mpath="/priv/pubky.music/files/0.flac"]', { timeout: 5000 });
      check(await page.evaluate(() => !!document.querySelector('[data-mpath="/priv/pubky.music/files/0.flac"] [data-mplay].starting')), `${tag} My music [data-mplay]: keeps .starting after leaving and reopening My music`);
      trackHold.go(); trackHold = null; stateCfg.saving = false;
      check(await until(() => page.evaluate(() => /\/library\/tracks\/1\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''))), `${tag} My music [data-mplay]: loads track 1 on This browser`);

      // Node zone stale [data-mplay]: slower track 1 read failing never toasts over newer track 2
      const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
      const kFiles = files.slice(0, 2);
      const qPosts = [];
      let kHold = hold(); let kAsked = () => {}; const kFirst = new Promise((res) => { kAsked = res; });
      const kCtx = await fx.create(browser, 1280, {
        zone: 'kitchen',
        tracks: [fx.track, fx.track2],
        fixtures: {
          '/pubky': { body: { user: KEY, unsynced: 0, needs_resign: false, sync: null } },
          '/storage': { body: { homeserver: { mode: 'external', user: KEY, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } } },
          '/me/music': { body: { files: kFiles, count: 2, bytes: 60e6 } },
          '/zones': { body: [kitchen] },
          '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
          '/zones/kitchen/queue': { body: [] },
        },
      });
      try {
        const kp = kCtx.page;
        await kCtx.context.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
        });
        await kp.route('**/v1/library/tracks/*', async (r) => {
          const id = Number(/\/library\/tracks\/(\d+)/.exec(r.request().url())[1]);
          if (id === 1) { kAsked(); await Promise.race([kHold.p, sleep(10000)]); return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'stale track err' }) }); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.track, id, title: `Song ${id}` }) });
        });
        await kp.route('**/v1/zones/kitchen/queue', (r) => {
          if (r.request().method() === 'POST') { qPosts.push(JSON.parse(r.request().postData()).track_ids); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
        });
        await fx.go(kp, '/library');
        await kp.waitForSelector('[data-mrow="1"] [data-mplay]', { timeout: 15000 });
        await until(() => kp.evaluate(() => /Kitchen/.test(document.querySelector('.player')?.textContent || '')));
        await kp.click('[data-mrow="0"] [data-mplay]');
        await kFirst;
        await kp.click('[data-mrow="1"] [data-mplay]');
        check(await until(async () => qPosts.length === 1 && JSON.stringify(qPosts[0]) === '[2]'), `${tag} My music [data-mplay] on Kitchen: newer track 2 queued (${JSON.stringify(qPosts)})`);
        await fx.landed(kp, /\/library\/tracks\/1$/, () => kHold.go());
        check(qPosts.length === 1 && !/stale track err/.test(await kp.locator('#toast').innerText()), `${tag} My music [data-mplay] on Kitchen: stale failing track 1 read stays silent and queues nothing`);

        // Leaving and reopening My music while track 1 loads, then resolving track 1 while queue POST waits: live row keeps .starting
        let k2Hold = hold(); let k2QHold = hold(); let k2Asked = () => {}; const k2First = new Promise((res) => { k2Asked = res; }); let k2QAsked = () => {}; const k2QFirst = new Promise((res) => { k2QAsked = res; });
        await kp.unroute('**/v1/library/tracks/*');
        await kp.route('**/v1/library/tracks/*', async (r) => {
          const id = Number(/\/library\/tracks\/(\d+)/.exec(r.request().url())[1]);
          if (id === 1) { k2Asked(); await Promise.race([k2Hold.p, sleep(25000)]); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.track, id, title: `Song ${id}` }) });
        });
        await kp.unroute('**/v1/zones/kitchen/queue');
        await kp.route('**/v1/zones/kitchen/queue', async (r) => {
          if (r.request().method() === 'POST') { k2QAsked(); await Promise.race([k2QHold.p, sleep(25000)]); qPosts.push(JSON.parse(r.request().postData()).track_ids); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
        });
        await kp.click('[data-mrow="0"] [data-mplay]');
        const asked = (p) => Promise.race([p.then(() => true), sleep(15000).then(() => false)]);
        check(await asked(k2First), `${tag} My music [data-mplay] on Kitchen: Play asks for the song`);
        await kp.locator('.nav-item[data-view="home"]').first().click();
        await until(() => kp.evaluate(() => !document.querySelector('#mmfiles')));
        await kp.goBack();
        await kp.waitForSelector('[data-mpath="/priv/pubky.music/files/0.flac"]', { timeout: 5000 });
        k2Hold.go();
        check(await asked(k2QFirst), `${tag} My music [data-mplay] on Kitchen: the song read, the queue is asked for`);
        check(await kp.evaluate(() => !!document.querySelector('[data-mpath="/priv/pubky.music/files/0.flac"] [data-mplay].starting')), `${tag} My music [data-mplay] on Kitchen: live row keeps .starting across track->queue transition after reopen`);
        k2QHold.go();
        check(await until(async () => qPosts.length === 2), `${tag} My music [data-mplay] on Kitchen: queued after reopen`);
      } finally { await kCtx.context.close(); }
    }

    if (width === 1280) {
      await page.screenshot({ path: path.join(SHOTS, `copy-retry-steady-${tag}.png`) });
    }
    check(await page.evaluate(() => { const de = document.documentElement; const m = document.querySelector('#main'); return de.scrollWidth <= de.clientWidth && m.scrollWidth <= m.clientWidth; }), `${tag} no horizontal overflow`);
    check(state.errors.length === 0, `${tag} no page errors (${state.errors.join('; ') || 'none'})`);
  } finally {
    await context.close();
  }
}

// The copy card: a node that never answers, and a next copy that takes the card over
async function runJobCases(browser) {
  const J = (id, total, more = {}) => ({ id, kind: 'copy', state: 'running', total, done: 1, failed: 0, skipped: 0, bytes_total: 6e8, bytes_done: 1e8, errors: [], errors_count: 0, speed_bps: 2e6, eta_s: 200, ...more });
  const cfg = { current: J('j1', 20), last: null, pauses: [], cancels: [], dismissed: 0, after: null, pauseOk: false, jobsHang: false };
  const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
  page.setDefaultNavigationTimeout(20000);
  const js = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/v1/pubky', (r) => js(r, { user: KEY, unsynced: 0, needs_resign: false, sync: null }));
  await page.route('**/v1/pubky/files/upload/*/pause', (r) => { cfg.pauses.push(r.request().url()); if (cfg.pauseOk) { cfg.current.state = 'paused'; return js(r, {}); } }); // (never answered unless pauseOk)
  await page.route('**/v1/pubky/files/jobs/*/cancel', (r) => { cfg.cancels.push(r.request().url()); if (cfg.after) cfg.after(); return js(r, {}); });
  await page.route('**/v1/pubky/files/jobs/last', (r) => { cfg.dismissed++; cfg.last = null; return js(r, {}); });
  await page.route('**/v1/pubky/files/jobs', (r) => { if (cfg.jobsHang) return; return js(r, { current: cfg.current, queued: [], last: cfg.last }); });
  await page.clock.install();
  const on = () => page.evaluate(() => { const a = document.activeElement; return { act: a.dataset.jact || (a.hasAttribute('data-jobclose') ? 'close' : ''), tag: a.tagName, off: !!a.disabled }; });
  const shows = (root, n) => until(() => page.evaluate(([q, t]) => (document.querySelector(q)?.textContent || '').includes(t), [root, `of ${n} files`]));
  try {
    await fx.go(page, '/downloads');
    check(await shows('#dljob', 20), 'copy card: Downloads shows the first copy');
    await page.locator('#dljob [data-jact="pause"]').focus();
    await page.keyboard.press('Enter');
    check(await until(async () => cfg.pauses.length === 1) && await page.locator('#dljob [data-jact="pause"]').isDisabled(), 'copy card: Pause is off while it waits');
    await page.clock.fastForward(16000);
    check(await until(async () => { const a = await on(); return a.act === 'pause' && !a.off; }), `copy card: with no answer Pause comes back with the keyboard (${JSON.stringify(await on())})`);
    check(/didn’t answer/.test(await page.locator('#toast').innerText()), 'copy card: and says the node didn’t answer');
    await page.keyboard.press('Enter');
    check(await until(async () => cfg.pauses.length === 2), `copy card: the next press is sent (${cfg.pauses.length})`);
    await page.clock.fastForward(16000);
    await until(async () => (await on()).act === 'pause');
    // (a click on a blank part while it waits: the place is theirs, the answer gives no focus)
    await page.keyboard.press('Enter');
    check(await until(async () => cfg.pauses.length === 3), 'copy card: the third press is sent');
    const blank = await page.evaluate(() => { const n = document.querySelector('.sidebar, #sidebar, nav')?.getBoundingClientRect(); for (let y = innerHeight - 160; y > 200; y -= 10) { const e = document.elementFromPoint(n ? n.left + n.width / 2 : 100, y); if (e && !e.closest('button, a, input, [tabindex]')) return { x: n ? n.left + n.width / 2 : 100, y }; } return null; });
    await page.mouse.click(blank.x, blank.y);
    check(await page.evaluate(() => document.activeElement === document.body), 'copy card: that click leaves the focus on the page');
    await page.clock.fastForward(16000);
    check(await until(async () => !(await page.locator('#dljob [data-jact="pause"]').isDisabled())) && (await on()).act !== 'pause', `copy card: after a click elsewhere the answer takes no focus (${JSON.stringify(await on())})`);

    // The first copy ends and the next one takes the card: an Enter meant for the first cancels nothing
    await page.locator('#dljob [data-jact="cancel"]').focus();
    cfg.current = J('j2', 33);
    check(await shows('#dljob', 33), 'copy card: Downloads shows the next copy');
    const dl = await on();
    check(!dl.act && dl.tag === 'H2', `copy card: the keyboard goes to the page's heading, not to the next copy's Cancel (${JSON.stringify(dl)})`);
    await page.keyboard.press('Enter');
    await page.click('#jobchip');
    await page.locator('#jobpop [data-jact="cancel"]').focus();
    cfg.current = J('j3', 44);
    check(await shows('#jobpop', 44), 'copy card: the popup shows the copy after that');
    check((await on()).act === 'close', `copy card: in the popup it goes to Hide (${JSON.stringify(await on())})`);
    check(cfg.cancels.length === 0, `copy card: no copy was cancelled (${cfg.cancels.join(' ')})`);
    // (Enter held on Hide: the popup stays closed)
    await page.keyboard.down('Enter');
    check(await until(() => page.evaluate(() => document.querySelector('#jobpop').hidden && document.activeElement.id === 'jobchip')), 'copy card: Hide closes the popup, the keyboard is on the chip');
    await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
    check(await page.evaluate(() => document.querySelector('#jobpop').hidden), 'copy card: Enter still held from Hide does not open it again');

    // A bring job after a copy changes the chip's icon from upload to download
    const beforeBring = await page.evaluate(() => {
      const c = document.querySelector('#jobchip');
      window.__jcSvgBefore = c.querySelector('svg');
      return { icon: c.dataset.jcIcon, hasSvg: !!window.__jcSvgBefore };
    });
    cfg.current = J('j4', 25, { kind: 'bring' });
    await page.clock.fastForward(2500);
    check(await until(async () => page.evaluate(() => {
      const c = document.querySelector('#jobchip');
      return c && !c.hidden && c.dataset.jcIcon === 'download' && c.querySelector('svg') !== window.__jcSvgBefore && /^Bringing/.test(c.title || '');
    })), `copy card: bring after copy updates #jobchip icon (${beforeBring.icon} -> download)`);
    cfg.current = J('j3', 44);
    await page.clock.fastForward(2500);
    await until(async () => page.evaluate(() => document.querySelector('#jobchip')?.dataset.jcIcon === 'upload'));

    // A copy that ends (by itself, or on your Cancel) leaves nobody on Dismiss, nor on the next copy's Cancel
    const done = (id) => J(id, 20, { state: 'finished', finished: true, done: 17, failed: 3, failed_retryable: 3 });
    const heading = async () => { const a = await on(); return !a.act && a.tag === 'H2'; };
    for (const [what, press, end] of [
      ['ends by itself', false, () => { cfg.current = null; cfg.last = done('j5'); }],
      ['ends on your Cancel', true, () => { cfg.current = null; cfg.last = done('j5'); }],
      ['gives way to the next on your Cancel', true, () => { cfg.current = J('j6', 55); cfg.last = done('j5'); }],
    ]) {
      cfg.current = J('j5', 20); cfg.last = null; cfg.cancels = []; cfg.dismissed = 0; cfg.after = press ? end : null;
      await fx.go(page, '/downloads');
      await shows('#dljob', 20);
      await page.locator('#dljob [data-jact="cancel"]').focus();
      await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
      check((await on()).act === 'cancel', `copy card, a copy that ${what}: the keyboard is on Cancel`);
      if (press) await page.keyboard.press('Enter'); else end();
      check(await until(() => page.evaluate((n) => (n ? /of 55 files/ : /Retry failed/).test(document.querySelector('#dljob').textContent), cfg.current ? 1 : 0)) && await until(heading), `copy card, a copy that ${what}: then on the heading (${JSON.stringify(await on())})`);
      await page.keyboard.press('Enter'); await sleep(150);
      check(cfg.dismissed === 0 && cfg.cancels.length === (press ? 1 : 0), `copy card, a copy that ${what}: one more Enter does nothing (dismissed ${cfg.dismissed}, cancelled ${cfg.cancels.length})`);
    }
    // The follow-up look after an action also times out after 15 s
    cfg.current = J('j7', 20); cfg.last = null; cfg.pauses = []; cfg.pauseOk = true;
    await fx.go(page, '/downloads');
    await shows('#dljob', 20);
    await page.locator('#dljob [data-jact="pause"]').focus();
    cfg.jobsHang = true;
    await page.keyboard.press('Enter');
    check(await until(async () => cfg.pauses.length === 1) && await page.locator('#dljob [data-jact="pause"]').isDisabled(), 'copy card: Pause sent while follow-up /jobs hangs');
    await page.clock.fastForward(16000);
    check(await until(async () => { const a = await on(); return a.act === 'pause' && !a.off; }), `copy card: follow-up /jobs look times out after 15 s and restores Pause (${JSON.stringify(await on())})`);
    cfg.jobsHang = false;
    // Dismiss while follow-up /jobs hangs clears the card and chip right away and restores focus
    cfg.current = null; cfg.last = done('j8'); cfg.dismissed = 0;
    await fx.go(page, '/downloads');
    await until(() => page.evaluate(() => !!document.querySelector('#dljob [data-jact="dismiss"]')));
    await page.locator('#dljob [data-jact="dismiss"]').focus();
    cfg.jobsHang = true;
    await page.keyboard.press('Enter');
    check(await until(async () => cfg.dismissed === 1 && await page.evaluate(() => !document.querySelector('#dljob .jobcard') && document.querySelector('#jobchip').hidden)) && await until(heading), 'copy card: Dismiss while /jobs hangs clears card and chip and restores heading focus');
    await page.clock.fastForward(16000);
    check(await page.evaluate(() => !document.querySelector('#dljob .jobcard') && document.querySelector('#jobchip').hidden), 'copy card: Dismiss stays clear after follow-up /jobs timeout');
    cfg.jobsHang = false;
    check(state.errors.length === 0, `copy card: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// Clocked checks: failing search > 15 s keeps its words; signing out stops /jobs polling
async function runClockCases(browser) {
  // 1. Failing search for > 15 s keeps its words across saving redraws
  {
    const files = Array.from({ length: 200 }, (_, i) => ({
      path: `/priv/pubky.music/files/${i}.flac`, name: `${i}.flac`, size: 30e6,
      song: { id: 1, title: `Song ${i}`, artist: 'Sefa', album: 'Journey', album_id: 7 },
    }));
    const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
    page.setDefaultNavigationTimeout(20000);
    await page.route('**/v1/pubky', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY, unsynced: 0, needs_resign: false, sync: null }) }));
    await page.route('**/v1/storage', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ homeserver: { mode: 'external', user: KEY, quota_mb: 'unlimited' }, saving: { state: 'saving', pending: 1 } }) }));
    await page.route('**/v1/me/music*', (r) => {
      const u = new URL(r.request().url());
      if (u.searchParams.get('q')) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'search busy' }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files, count: 210, bytes: 210 * 30e6 }) });
    });
    await page.clock.install();
    try {
      await fx.go(page, '/library');
      await page.waitForSelector('#mmlist .mrow', { timeout: 15000 });
      await page.fill('#mmq', 'Song 20');
      await page.clock.fastForward(400);
      await page.waitForSelector('[data-mmretry]', { timeout: 15000 });
      await page.evaluate(() => { document.querySelector('#mmfiles').dataset.mark = '1'; });
      await page.clock.fastForward(16000);
      const redrawn = await until(async () => { await page.clock.fastForward(500); return page.evaluate(() => { const m = document.querySelector('#mmfiles'); return !!m && !m.dataset.mark && !!m.querySelector('#mmq'); }); });
      check(redrawn, 'clock: the page is drawn again more than 15 s after the search failed');
      check((await page.inputValue('#mmq')) === 'Song 20', `clock: failing search keeps its words after > 15 s (${await page.inputValue('#mmq')})`);
      check(state.errors.length === 0, `clock search: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }

  // 1b. A list never answered, the connection dropping twice within a minute: asked once more at once, and again when the minute is over
  {
    let asks = 0; let ws = null; let wsN = 0;
    const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
    page.setDefaultNavigationTimeout(20000);
    await context.routeWebSocket(/\/v1\/events/, (w) => { wsN++; ws = w; w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); }); w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
    await page.route('**/v1/pubky', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY, unsynced: 0, needs_resign: false, sync: null }) }));
    await page.route('**/v1/storage', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ homeserver: { mode: 'external', user: KEY, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } }) }));
    await page.route('**/v1/me/music*', () => { asks++; }); // (never answered)
    await page.clock.install();
    const up = (n) => until(async () => { await page.clock.fastForward(300); return wsN >= n && page.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected'); });
    try {
      await fx.go(page, '/library');
      check(await up(1) && await until(async () => asks === 1), `clock: the list is asked (${asks})`);
      ws.close(); check(await up(2) && await until(async () => asks === 2), `clock: the connection back, it is asked once more (${asks})`);
      ws.close(); check(await up(3), 'clock: the connection is back a second time'); await sleep(300);
      check(asks === 2, `clock: not again within the minute (${asks})`);
      await page.clock.fastForward(61000);
      check(await until(async () => asks === 3), `clock: once more when the minute is over (${asks})`);
      check(state.errors.length === 0, `clock reconnect: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }

  // 2. Signing out while a copy runs stops /jobs polling on the Log in screen
  {
    let jobsCalls = 0; let refuseJobs = false;
    const job = { id: 'j1', kind: 'copy', state: 'running', total: 20, done: 1, failed: 0, skipped: 0, bytes_total: 6e8, bytes_done: 1e8, errors: [], errors_count: 0 };
    const { context, page, state } = await fx.create(browser, 1280, { token: '', tracks: [fx.track] });
    page.setDefaultNavigationTimeout(20000);
    await page.route('**/v1/auth/pubky/start', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'a1', url: 'pubkyring://x', owner: KEY, owner_face: { id: KEY, name: 'Owner' } }) }));
    await page.route('**/v1/auth/pubky/poll*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'pending' }) }));
    await page.route('**/v1/pubky/files/jobs', (r) => {
      jobsCalls++;
      if (refuseJobs) return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ current: job, queued: [], last: null }) });
    });
    await page.clock.install();
    try {
      await fx.go(page, '/library');
      await page.waitForSelector('#jobchip:not([hidden])', { timeout: 15000 });
      await page.click('#jobchip');
      await page.waitForSelector('#jobpop:not([hidden])', { timeout: 5000 });
      check(await page.evaluate(() => !!(history.state && history.state.transient)), 'clock signout: #jobpop pushes transient history state');
      refuseJobs = true;
      await page.clock.fastForward(2500);
      check(await until(async () => await page.isVisible('#loginpage')), 'clock signout: Log in screen opens');
      check(await until(async () => { await page.clock.fastForward(100); return page.evaluate(() => !(history.state && history.state.transient)); }), 'clock signout: stopJobs pops transient history state when hiding #jobpop');
      const atLogin = jobsCalls;
      for (let i = 0; i < 3; i++) { await page.clock.fastForward(4500); await page.waitForTimeout(50); }
      check(jobsCalls === atLogin, `clock signout: /jobs polling stops on Log in screen (${atLogin} -> ${jobsCalls})`);
      check(state.errors.length === 0, `clock signout: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }

  // 2b. Tokenized sessionEnded (401) awaits popPending before reloading when #jobpop is open
  {
    let refuseJobs = false;
    const job = { id: 'j1', kind: 'copy', state: 'running', total: 20, done: 1, failed: 0, skipped: 0, bytes_total: 6e8, bytes_done: 1e8, errors: [], errors_count: 0 };
    const { context, page, state } = await fx.create(browser, 1280, { token: '', tracks: [fx.track] });
    await context.addInitScript(() => { if (!sessionStorage.getItem('pm.loginWhy')) localStorage.setItem('pm.token', 'fixture-owner'); });
    page.setDefaultNavigationTimeout(20000);
    await page.route('**/v1/auth/pubky/start', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'a1', url: 'pubkyring://x', owner: KEY, owner_face: { id: KEY, name: 'Owner' } }) }));
    await page.route('**/v1/auth/pubky/poll*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'pending' }) }));
    await page.route('**/v1/pubky/files/jobs', (r) => {
      if (refuseJobs) return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ current: job, queued: [], last: null }) });
    });
    try {
      await fx.go(page, '/library');
      await page.waitForSelector('#jobchip:not([hidden])', { timeout: 15000 });
      const at = () => page.evaluate(() => navigation.currentEntry.index); const before = await at();
      await page.click('#np');
      await page.waitForSelector('#nowplaying:not([hidden])', { timeout: 5000 });
      await page.click('#jobchip');
      await page.waitForSelector('#jobpop:not([hidden])', { timeout: 5000 });
      check(await page.evaluate(() => !!(history.state && history.state.transient)), 'sessionEnded reload: #nowplaying + #jobpop push transient history state');
      refuseJobs = true;
      const reloaded = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.click('#jobpop [data-jact="pause"]');
      await reloaded;
      await page.waitForSelector('#loginpage:not([hidden])', { timeout: 15000 });
      check(await at() === before, `sessionEnded reload: the panels' step is taken back before the reload, so the first Back works (${before} -> ${await at()})`);
      check(/session ended/i.test(await page.textContent('#loginwhy')), `sessionEnded reload: Log in says why (${await page.textContent('#loginwhy')})`);
      check(state.errors.length === 0, `sessionEnded reload: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }

  // 3. Signing out while a 60 s My music reconnect repeat timer is pending stops that repeat
  {
    let asks = 0; let ws = null; let wsN = 0; let refuseJobs = false;
    const job = { id: 'j1', kind: 'copy', state: 'running', total: 20, done: 1, failed: 0, skipped: 0, bytes_total: 6e8, bytes_done: 1e8, errors: [], errors_count: 0 };
    const { context, page, state } = await fx.create(browser, 1280, { token: '', tracks: [fx.track] });
    page.setDefaultNavigationTimeout(20000);
    await context.routeWebSocket(/\/v1\/events/, (w) => { wsN++; ws = w; w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); }); w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
    await page.route('**/v1/auth/pubky/start', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'a1', url: 'pubkyring://x', owner: KEY, owner_face: { id: KEY, name: 'Owner' } }) }));
    await page.route('**/v1/auth/pubky/poll*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'pending' }) }));
    await page.route('**/v1/pubky', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY, unsynced: 0, needs_resign: false, sync: null }) }));
    await page.route('**/v1/storage', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ homeserver: { mode: 'external', user: KEY, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } }) }));
    await page.route('**/v1/pubky/files/jobs', (r) => {
      if (refuseJobs) return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ current: job, queued: [], last: null }) });
    });
    await page.route('**/v1/me/music*', () => { asks++; }); // (never answered)
    await page.clock.install();
    const up = (n) => until(async () => { await page.clock.fastForward(300); return wsN >= n && page.evaluate(() => document.querySelector('#conn')?.dataset.state === 'connected'); });
    try {
      await fx.go(page, '/library');
      check(await up(1) && await until(async () => asks === 1), `clock signout mine: first read asked (${asks})`);
      ws.close(); check(await up(2) && await until(async () => asks === 2), `clock signout mine: first reconnect asks once more (${asks})`);
      ws.close(); check(await up(3), 'clock signout mine: second reconnect schedules 60 s timer');
      refuseJobs = true;
      await page.clock.fastForward(2500);
      check(await until(async () => await page.isVisible('#loginpage')), 'clock signout mine: Log in screen opens');
      await page.clock.fastForward(62000);
      await sleep(100);
      check(asks === 2, `clock signout mine: 60 s My music repeat stops at sign-out (${asks})`);
      check(state.errors.length === 0, `clock signout mine: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await runJobCases(browser);
    await runClockCases(browser);
    for (const w of [1280, 1024, 768, 360]) {
      await runWidth(browser, w);
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
