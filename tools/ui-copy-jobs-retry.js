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

  await page.route('**/v1/pubky', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY, unsynced: 0, needs_resign: false, sync: null }) }));
  await page.route('**/v1/storage', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ homeserver: { mode: 'external', user: KEY, quota_mb: 'unlimited' }, saving: { state: 'saved', pending: 0 } }) }));
  await page.route('**/v1/me/music*', async (r) => {
    const u = new URL(r.request().url());
    const off = Number(u.searchParams.get('offset') || 0);
    const lim = Number(u.searchParams.get('limit') || 200);
    if (off > 0 && stateCfg.musicMoreFail) {
      return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database busy' }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: files.slice(off, off + lim), count: files.length, bytes: files.length * 30e6 }) });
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
      await sleep(500);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [fx.track] }) });
    }
    if (stateCfg.artistTracksMode === 'fail500') {
      return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database busy' }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [fx.track] }) });
  });
  await page.route('**/v1/library/albums*', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([{ id: 7, title: 'Journey', album_artist: 'Sefa' }]),
  }));
  await page.route('**/v1/pubky/files/upload', (r) => {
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
    if (stateCfg.pauseFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'pause failed' }) });
    stateCfg.job.state = 'paused';
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.route('**/v1/pubky/files/jobs', (r) => {
    if (stateCfg.jobsFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'jobs busy' }) });
    stateCfg.job.done = Math.min(19, stateCfg.job.done + 1);
    stateCfg.job.bytes_done = stateCfg.job.done * 30e6;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ current: stateCfg.job, queued: [], last: null }) });
  });

  try {
    // 1. My music Show more failure preserves loaded rows and lets Try again succeed
    await fx.go(page, '/library');
    await page.waitForSelector('#mmlist .mrow', { timeout: 5000 });
    check(await page.locator('#mmlist .mrow').count() === 200, `${tag} My music loads 200 rows`);
    await page.locator('[data-mmmore]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-mmretry]', { timeout: 5000 });
    check(await page.locator('#mmlist .mrow').count() === 200, `${tag} My music Show more fail keeps all 200 loaded rows`);
    check(await page.evaluate(() => document.activeElement?.hasAttribute('data-mmretry')), `${tag} My music Try again gets keyboard focus`);
    stateCfg.musicMoreFail = false;
    await page.keyboard.press('Enter');
    check(await until(async () => (await page.locator('#mmlist .mrow').count()) === 210), `${tag} My music Try again appends the remaining 10 rows`);
    check(await page.evaluate(() => document.activeElement?.closest('[data-mrow]')?.dataset?.mrow === '200'), `${tag} My music focus moves to newly loaded row 200 after final Try again`);

    // 2. Job popover preserves focus and error scroll across 2s poll redraws, overlapping failed action + jobs error, and Pause -> Resume transition
    await page.waitForSelector('#jobchip:not([hidden])', { timeout: 5000 });
    await page.click('#jobchip');
    await page.waitForSelector('#jobpop [data-jerrs]', { timeout: 3000 });
    await page.click('#jobpop [data-jerrs]');
    await page.waitForSelector('#jobpop .joberr', { timeout: 3000 });
    const popScrolled = await page.evaluate(() => { const el = document.querySelector('#jobpop .joberr'); el.scrollTop = 60; return el.scrollTop; });
    await page.locator('#jobpop [data-jact="pause"]').focus();
    const beforeDone = await page.locator('#jobpop').innerText();
    await until(async () => (await page.locator('#jobpop').innerText()) !== beforeDone, 4000);
    check(await page.evaluate(() => document.activeElement?.dataset?.jact === 'pause' && !!document.activeElement.closest('#jobpop')), `${tag} Job popover keeps focus on Pause across 2s poll redraw`);
    check(popScrolled > 0 && await page.evaluate(() => document.querySelector('#jobpop .joberr').scrollTop > 0), `${tag} Job popover keeps .joberr scroll across 2s poll redraw`);
    stateCfg.pauseFail = true; stateCfg.jobsFail = true; stateCfg.pauseDelayMs = 2300;
    await page.keyboard.press('Enter');
    check(await until(async () => page.evaluate(() => { const b = document.querySelector('#jobpop [data-jact="pause"]'); return !!b && !b.disabled && document.activeElement === b; }), 5000), `${tag} Job popover re-enables and keeps focus on Pause when overlapping poll + fail + /jobs error occur`);
    stateCfg.pauseFail = false; stateCfg.jobsFail = false;
    await page.keyboard.press('Enter');
    check(await until(async () => (await page.evaluate(() => document.activeElement?.dataset?.jact)) === 'resume', 5000), `${tag} Job popover moves focus from Pause to Resume even when a 2s poll lands mid-action`);
    stateCfg.pauseDelayMs = 0;
    await page.keyboard.press('Escape');

    // 3. Downloads job card keeps focus and error scroll across 2s poll redraws
    await fx.go(page, '/downloads');
    await page.waitForSelector('#dljob [data-jerrs]', { timeout: 5000 });
    await page.click('#dljob [data-jerrs]');
    await page.waitForSelector('#dljob .joberr', { timeout: 5000 });
    const dlScrolled = await page.evaluate(() => { const el = document.querySelector('#dljob .joberr'); el.scrollTop = 60; return el.scrollTop; });
    await page.locator('#dljob [data-jact="cancel"]').focus();
    const dlBefore = await page.locator('#dljob').innerText();
    await until(async () => (await page.locator('#dljob').innerText()) !== dlBefore, 4000);
    check(await page.evaluate(() => document.activeElement?.dataset?.jact === 'cancel' && !!document.activeElement.closest('#dljob')), `${tag} Downloads job card keeps focus on Cancel across 2s poll redraw`);
    check(dlScrolled > 0 && await page.evaluate(() => document.querySelector('#dljob .joberr').scrollTop > 0), `${tag} Downloads job card keeps .joberr scroll across 2s poll redraw`);

    // 4. Copy dialog: tree Show more 502 error message & retry preserves page 1 + focus
    await fx.go(page, '/library');
    await page.waitForSelector('#pkcopyall', { timeout: 5000 });
    await page.click('#pkcopyall');
    await page.waitForSelector('.ctrow[data-cpath="/music"]', { timeout: 5000 });
    await page.click('.ctrow[data-cpath="/music"] [data-ccaret]');
    await page.waitForSelector('[data-cmore="/music"]', { timeout: 5000 });
    await page.locator('[data-cmore="/music"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-cretry="/music"]', { timeout: 5000 });
    const treeErr = await page.locator('.ctwait.retry').innerText();
    check(/The node answered 502/.test(treeErr) && !/HTTP 502/.test(treeErr), `${tag} Tree 502 HTML renders plain message (${treeErr.trim()})`);
    check(await page.evaluate(() => document.activeElement?.dataset?.cretry === '/music'), `${tag} Tree Show more fail moves focus to Try again`);
    stateCfg.treePage2Fail = false;
    await page.keyboard.press('Enter');
    check(await until(async () => (await page.locator('.ctrow[data-cpath="/music/A201"]').count()) === 1), `${tag} Tree Try again loads page 2`);
    check(await page.locator('.ctrow[data-cpath="/music/A001"]').count() === 1 && treeQueries.some((q) => /after=A200/.test(q)), `${tag} Tree Try again preserves page 1 and requests after=A200`);
    check(await page.evaluate(() => document.activeElement?.dataset?.cpath === '/music'), `${tag} Tree focus returns to /music row when Show more finishes`);

    // 5. Copy dialog totals 502 HTML shows plain message + Try again, keeps focus on repeated fail, recovers to Copy (or Cancel on 507)
    stateCfg.totalsFail502 = 2;
    await page.click('[data-cpick="all"]');
    await page.waitForSelector('#copyretot', { timeout: 5000 });
    const tot502 = await page.locator('#copytotals').innerText();
    check(/The node answered 502/.test(tot502) && !/HTTP 502/.test(tot502) && await page.isDisabled('#copygo'), `${tag} Copy totals 502 shows plain message, Try again, and disables Copy`);
    await page.locator('#copyretot').focus();
    await page.keyboard.press('Enter');
    await sleep(300);
    check(await page.evaluate(() => document.activeElement?.id === 'copyretot'), `${tag} Copy totals keeps keyboard focus on Try again across a second failure`);
    await page.keyboard.press('Enter');
    check(await until(async () => !(await page.isDisabled('#copygo')) && (await page.evaluate(() => document.activeElement?.id === 'copygo'))), `${tag} Copy totals Try again recovers and moves focus to Copy`);

    // 5b. Copy totals Try again falling on 507 moves focus to Cancel instead of body
    stateCfg.totalsFail502 = 1; stateCfg.totalsFull507 = true;
    await page.click('[data-cpick="album"]');
    await page.waitForSelector('[data-cpid="7"]', { timeout: 5000 });
    await page.locator('[data-cpid="7"]').focus();
    await page.keyboard.press('Enter');
    check(await page.evaluate(() => document.activeElement?.dataset?.cpid === '7'), `${tag} Album selection keeps keyboard focus on [data-cpid="7"]`);
    await page.waitForSelector('#copyretot', { timeout: 5000 });
    await page.locator('#copyretot').focus();
    await page.keyboard.press('Enter');
    check(await until(async () => /Not enough room/.test(await page.locator('#copytotals').innerText()) && await page.isDisabled('#copygo') && (await page.evaluate(() => document.activeElement?.hasAttribute('data-cclose')))), `${tag} Copy totals Try again landing on 507 moves focus to Cancel`);
    stateCfg.totalsFull507 = false;
    await page.click('[data-cpick="all"]');
    await until(async () => !(await page.isDisabled('#copygo')));

    // 6. Artist selection keeps focus, shows warn-text + Try again on track fetch failure, guards stale failure, and handles empty artist
    await page.click('[data-cpick="artist"]');
    await page.waitForSelector('[data-cpid="11"]', { timeout: 5000 });
    await page.locator('[data-cpid="11"]').focus();
    await page.keyboard.press('Enter');
    check(await page.evaluate(() => document.activeElement?.dataset?.cpid === '11'), `${tag} Artist selection keeps keyboard focus on [data-cpid="11"]`);
    await page.waitForSelector('#copyretot', { timeout: 5000 });
    check(await page.locator('#copytotals .warn-text').count() === 1 && /database busy/.test(await page.locator('#copytotals').innerText()), `${tag} Artist tracks failure shows warn-text + Try again`);
    stateCfg.artistTracksMode = 'slowOk';
    stateCfg.artistTracksAsks = 0;
    await page.locator('#copyretot').focus();
    await page.keyboard.press('Enter');
    check(await page.locator('#copytotals .spin').count() === 1 && !(await page.locator('#copyretot').count()) && stateCfg.artistTracksAsks === 1, `${tag} Artist tracks Try again shows Counting spinner immediately and removes Try again`);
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
    await page.waitForSelector('[data-cpid="11"]', { timeout: 5000 });
    await page.click('[data-cpid="11"]');
    await sleep(450); // past 400ms debounce so slowFail request is in flight
    await page.click('[data-cpick="all"]');
    await sleep(1400);
    check(!(await page.isDisabled('#copygo')) && /10 files/.test(await page.locator('#copytotals').innerText()), `${tag} Stale slow artist-tracks failure does not overwrite current totals`);

    if (width === 1280) {
      await page.screenshot({ path: path.join(SHOTS, `copy-retry-steady-${tag}.png`) });
    }
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${tag} no horizontal overflow`);
    check(state.errors.length === 0, `${tag} no page errors (${state.errors.join('; ') || 'none'})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 1024, 768, 360]) {
      await runWidth(browser, w);
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
