// Library › Songs has Select, as every other list of songs (genre, Bookmarks, a collection, Search):
// pick several songs to add them to a collection, queue or tag them in one go. On a phone a long
// press on a song starts Select with that song ticked (owner, 2026-11-08), as in those lists; before,
// Songs had no Select and a long press opened the song's ⋯.
//   * 1280 desktop, 360 phone (touch) and 412 phone with the Android app's pmDesktop stub, with 320
//     songs (the page reads 300, the rest as the list scrolls):
//     - Select is on the title's line (at its end on a phone, where the filter's row is a line of its
//       own); pressing it gives every row a box and shows the bar;
//     - rows loaded as the list scrolls get their boxes too, and can be ticked;
//     - a filter's matches replace the rows: the ticked songs among them stay ticked, the others are
//       dropped (as a filter that hides rows does), and the matches have boxes; clearing the filter
//       brings the whole list back with the ticks of the songs still ticked;
//     - Add to collection… sends the ticked songs' library ids to the picked collection;
//     - phone: a long press on a song row starts Select with that row ticked, no ⋯ menu;
//     - a library with one song has no Select (its place is kept, .selone);
//     - no page errors, no horizontal overflow.
// Isolated API fixtures; no node needed: node tools/ui-songs-select.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: ['/tmp/pw', process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'songs-select-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
// Every wait has an end: a request the page never sends fails at its line
const within = (p, ms, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`timed out waiting for ${what}`)), ms))]);

const N = 320;
const tracks = Array.from({ length: N }, (_, i) => ({
  ...fx.track,
  id: i + 1,
  track_no: i + 1,
  title: `Song ${String(i + 1).padStart(3, '0')}`,
  canonical_uri: null,
  mbid: null,
}));

const run = async (browser, width, { android = false, songs = tracks } = {}) => {
  const phone = width < 600;
  const at = `${width}${android ? ' Android' : ''}${songs.length === 1 ? ' one song' : ''}`;
  const { page, context, state } = await fx.create(browser, width, { tracks: songs, mobile: phone, touch: phone, fixtures: { '/playlists': { body: [fx.summary] } } });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  const reads = [];
  await context.route(/\/v1\/library\/tracks(\?.*)?$/, (r) => {
    const u = new URL(r.request().url());
    const limit = Number(u.searchParams.get('limit') || 300); const after = Number(u.searchParams.get('after') || 0);
    reads.push(`${after}:${limit}`);
    const from = after ? songs.findIndex((t) => t.id === after) + 1 : 0;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: songs.slice(from, from + limit) }) });
  });
  await context.route('**/v1/library/stats', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: songs.length, albums: 1, artists: 2 }) }));
  await context.route('**/v1/library/search?*', (r) => {
    const q = (new URL(r.request().url()).searchParams.get('q') || '').toLowerCase();
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: songs.filter((t) => t.title.toLowerCase().includes(q)), albums: [], artists: [] }) });
  });
  let socket = null;
  await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
  let added = null; let addSeen;
  const addP = new Promise((ok) => { addSeen = ok; });
  await context.route('**/v1/playlists/c1/items', (r) => {
    added = JSON.parse(r.request().postData() || '{}'); addSeen();
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  const ticked = () => page.evaluate(() => [...document.querySelectorAll('#allsongs .track')].filter((x) => x.querySelector('.selbox input')?.checked).map((x) => x.querySelector('.title .lnk')?.textContent?.trim() || x.dataset.i));
  const tickedIds = () => page.evaluate(() => [...document.querySelectorAll('#allsongs .track')].filter((x) => x.querySelector('.selbox input')?.checked).map((x) => Number(x.dataset.i)));
  const count = () => page.evaluate(() => document.querySelector('.selbar .selcount')?.textContent?.trim() || '');
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track', { timeout: 10000 });
    const hasSel = await page.locator('#allsongs .section-head [data-selstart]').waitFor({ state: 'attached', timeout: 5000 }).then(() => true, () => false);
    if (songs.length === 1) {
      const one = await page.evaluate(() => { const b = document.querySelector('#allsongs [data-selstart]'); return { b: !!b, selone: !!b && b.classList.contains('selone'), hidden: !!b && getComputedStyle(b).visibility === 'hidden' }; });
      check(one.b && one.selone && one.hidden, `${at}: one song, no Select shown (its place kept) ${JSON.stringify(one)}`);
      check(!state.errors.length, `${at}: no page errors ${JSON.stringify(state.errors)}`);
      return;
    }
    check(hasSel, `${at}: Songs has Select in its list's head`);
    if (!hasSel) return;
    const vis = await page.evaluate(() => {
      const b = document.querySelector('#allsongs [data-selstart]'); const r = b.getBoundingClientRect(); const h = document.querySelector('#allsongs .page-head h2').getBoundingClientRect();
      const mid = (r.top + r.bottom) / 2;
      return { shown: r.width > 0 && getComputedStyle(b).visibility !== 'hidden', h: Math.round(r.height), right: Math.round(innerWidth - r.right), titleLine: mid > h.top && mid < h.bottom };
    });
    // (on the title's line, which the filter's row leaves free: the list stays straight under that row)
    // (a wide screen: on the same line, before the filter and Play all)
    check(vis.shown && vis.titleLine && (!phone || vis.right < 40), `${at}: Select is shown for ${songs.length} songs, on the title's line${phone ? ', at its end' : ''} ${JSON.stringify(vis)}`);
    await page.screenshot({ path: path.join(SHOTS, `${width}${android ? '-android' : ''}-songs.png`) });

    if (phone) {
      // A long press on a song: Select with that song ticked, not its ⋯ (Android sends contextmenu for it)
      await page.evaluate(() => { document.querySelector('#allsongs .track[data-i="2"] .by').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      await page.waitForTimeout(300);
      const lp = await page.evaluate(() => ({ selecting: document.querySelector('#allsongs').classList.contains('selecting'), bar: !!document.querySelector('.selbar'), menu: [...document.querySelectorAll('.popover.menu:not([hidden]) [role=menuitem], .fb-menu [role=menuitem]')].map((x) => x.textContent.trim()).slice(0, 3) }));
      const t = await tickedIds();
      check(lp.selecting && lp.bar && !lp.menu.length && t.join(',') === '2', `${at}: a long press on a song starts Select with it ticked (${JSON.stringify(lp)}, ticked ${t})`);
      await page.click('#allsongs .track[data-i="2"] .selbox input'); // (untick: the next steps start from none)
    } else {
      await page.click('#allsongs [data-selstart]');
    }
    await page.waitForSelector('.selbar', { timeout: 5000 });
    const boxes = await page.locator('#allsongs .selbox input').count();
    check(boxes === 300, `${at}: Select gives each of the 300 rows read a box (${boxes})`);
    await page.click('#allsongs .track[data-i="1"] .selbox input');
    await page.click('#allsongs .track[data-i="4"] .selbox input');
    check(await count() === '2 songs selected', `${at}: two ticked (${await count()})`);

    // The rest of the list as it scrolls: its rows have boxes too
    await page.evaluate(() => { const m = document.querySelector('#main'); m.scrollTop = m.scrollHeight; });
    const grew = await page.waitForFunction((n) => document.querySelectorAll('#allsongs .track').length >= n, N, { timeout: 10000 }).then(() => true, () => false);
    const late = await page.evaluate(() => [...document.querySelectorAll('#allsongs .track')].slice(300).map((x) => !!x.querySelector('.selbox input')));
    check(grew && late.length === N - 300 && late.every(Boolean), `${at}: the ${late.length} rows loaded as the list scrolled have boxes (${late.filter(Boolean).length}; reads ${reads.join(' ')})`);
    if (late.length) await page.click(`#allsongs .track[data-i="${N - 1}"] .selbox input`);
    check(await count() === '3 songs selected', `${at}: a late row ticks too (${await count()})`);
    await page.screenshot({ path: path.join(SHOTS, `${width}${android ? '-android' : ''}-selecting.png`) });

    // A filter's matches: the ticked songs among them stay ticked, the others are dropped
    await page.evaluate(() => { document.querySelector('#main').scrollTop = 0; });
    await page.fill('#filter', 'Song 00');
    const filtered = await page.waitForFunction(() => document.querySelectorAll('#allsongs .track').length === 9, null, { timeout: 8000 }).then(() => true, () => false);
    const fBoxes = await page.evaluate(() => [...document.querySelectorAll('#allsongs .track')].map((x) => !!x.querySelector('.selbox input')));
    const fTicked = await ticked();
    check(filtered && fBoxes.length === 9 && fBoxes.every(Boolean) && fTicked.join(',') === 'Song 002,Song 005' && await count() === '2 songs selected', `${at}: the filter's matches have boxes and keep their ticks (${fTicked}; ${await count()})`);
    await page.click('#allsongs .track[data-i="7"] .selbox input'); // Song 008
    check(await count() === '3 songs selected', `${at}: a match ticks (${await count()})`);
    // The filter cleared: the whole list, the ticks of the songs still ticked
    await page.fill('#filter', '');
    const back = await page.waitForFunction(() => document.querySelectorAll('#allsongs .track').length >= 300, null, { timeout: 8000 }).then(() => true, () => false);
    const bTicked = await ticked();
    check(back && bTicked.join(',') === 'Song 002,Song 005,Song 008' && await count() === '3 songs selected', `${at}: the filter cleared, the ticks stay on their songs (${bTicked}; ${await count()})`);

    // The library changes (a scan ended): Songs is drawn again in place, and Select goes on with
    // the same songs ticked
    for (let i = 0; i < 50 && !socket; i++) await page.waitForTimeout(100);
    const readsWere = reads.length;
    if (socket) socket.send(JSON.stringify({ type: 'library_changed' }));
    for (let i = 0; i < 100 && reads.length === readsWere; i++) await page.waitForTimeout(100);
    const reread = reads.length > readsWere;
    await page.waitForTimeout(400);
    const rTicked = await ticked();
    check(!!socket && reread && rTicked.join(',') === 'Song 002,Song 005,Song 008' && await count() === '3 songs selected' && !!(await page.$('.selbar')), `${at}: drawn again after a library change, Select goes on with the same ticks (${rTicked}; ${await count()})`);

    // Add to collection… with the ticked songs' library ids
    await page.click('.selbar [data-sel="playlist"]');
    const pick = page.locator('dialog[open]').getByText('Music and notes', { exact: false }).first();
    await pick.waitFor({ timeout: 8000 });
    await pick.click();
    await within(addP, 15000, 'POST /v1/playlists/c1/items');
    check(JSON.stringify(added && added.track_ids) === '[2,5,8]', `${at}: Add to collection… sends the ticked songs (${JSON.stringify(added)})`);
    await page.waitForTimeout(300);
    check(!(await page.$('.selbar')), `${at}: Select ends once they are added`);

    const ov = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(ov <= 0, `${at}: no horizontal overflow (${ov})`);
    check(!state.errors.length, `${at}: no page errors ${JSON.stringify(state.errors)}`);
  } finally {
    await context.close();
  }
};

(async () => {
  const browser = await chromium.launch();
  try {
    await run(browser, 1280);
    await run(browser, 360);
    await run(browser, 412, { android: true });
    await run(browser, 360, { songs: tracks.slice(0, 1) });
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
