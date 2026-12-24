// A playlist with a source chip on ("3 Your library") shows only that source's songs. Remove from
// playlist chosen from the keyboard (the ⋯ menu on phones, the × on a desktop) sent the focus on to
// the next song in the whole playlist; when that song was another source's, hidden by the chip, the
// focus fell to the page and the next Tab started at the top. Now it goes on to the next song that
// shows (the shown one before when none shows after it). And removing the chip's last song left an
// empty list with no chip on: now the whole playlist shows again with "N songs" on, and the focus
// goes on to the next song. A play-from answer that fails (after a removal) kept no chip either: now
// the chip chosen stays, the rows show unfiltered with "Try again", and the chip is on again once an
// answer comes. At 360 (browser and the Android app), 412 and 1280 px.
//   node tools/ui-playlist-filter-remove-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'playlist-filter-remove-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };

const song = (id, title) => ({ ...fx.track, id, title, canonical_uri: `https://musicbrainz.org/recording/0000000${id}-0000-4000-8000-000000000000`, mbid: null });
// Alpha and Charlie play from the library, Bravo and Delta from TIDAL
const SONGS = { A: song(1, 'Alpha'), B: song(2, 'Bravo'), C: song(3, 'Charlie'), D: song(4, 'Delta') };
const FROM = { A: 'library', B: 'tidal', C: 'library', D: 'tidal' };
const NAMES = { f1: 'Next shown', f2: 'Last shown', f3: 'Chip emptied', f4: 'Failed answer', f5: 'Retry navigation', f6: 'Local left after retry', f7: 'Error during retry', f8: 'Deleted during retry', f9: 'Slow failed play-from' };
const sum = (id, n) => ({ ...fx.summary, id, name: NAMES[id], items: n });
const LOCAL = { L: { ...fx.track, id: 91, title: 'Lima', canonical_uri: null, mbid: null } };
const detailOf = (id, keys, local = []) => ({ summary: sum(id, keys.length + local.length), playlist: { ...sum(id, keys.length + local.length), items: keys.map((k) => ({ uri: SONGS[k].canonical_uri })) }, tracks: keys.map((k) => (FROM[k] === 'library' ? SONGS[k] : null)), entries: keys.map((k) => ({ kind: 'track', uri: SONGS[k].canonical_uri })), local_tracks: local.map((k) => LOCAL[k]) });
const pfOf = (keys) => ({ order: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] }, own_order: false, items: keys.map((k, i) => ({ index: i, uri: SONGS[k].canonical_uri, title: SONGS[k].title, artist: 'Sefa', duration_ms: 240000, track_id: FROM[k] === 'library' ? SONGS[k].id : null, stream_uri: FROM[k] === 'tidal' ? `tidal:track:${SONGS[k].id}` : null, plays_from: { service: FROM[k], label: FROM[k] === 'library' ? 'Your library' : 'TIDAL' }, sources: [] })) });
const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

async function run(browser, width, android) {
  const tag = `${width}${android ? '-android' : ''}`; const phone = width < 600;
  const { page, context } = await fx.create(browser, width, { mobile: phone });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
  const lists = { f1: ['A', 'B', 'C', 'D'], f2: ['A', 'B', 'C', 'D'], f3: ['A', 'B', 'C'], f4: ['A', 'B', 'C', 'D'], f5: ['A', 'B', 'C', 'D'], f6: ['B'], f7: ['A', 'B'], f8: ['A', 'B'], f9: ['A', 'B'] };
  const locals = { f6: ['L'] };
  const gone = new Set();
  const writes = []; let pfFails = false; let pfHold = null; let pfOnce = null; let detailHold = null; let detOnce = null; let sock = null;
  // (the answer waits until it is let go, however slow the machine is)
  const hold = () => { let go; pfHold = new Promise((r) => { go = r; }); return () => { pfHold = null; go(); }; };
  const holdDetail = () => { let go; detailHold = new Promise((r) => { go = r; }); return () => { detailHold = null; go(); }; };
  const holdNextPf = (fail = false) => { let go, saw; const p = new Promise((r) => { go = r; }); const seen = Promise.race([new Promise((r) => { saw = r; }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout waiting for play-from')), 15000))]); pfOnce = { p, fail, saw }; return { seen, release: () => go() }; };
  const holdNextDetail = () => { let go, saw; const p = new Promise((r) => { go = r; }); const seen = Promise.race([new Promise((r) => { saw = r; }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout waiting for playlist detail')), 15000))]); detOnce = { p, saw }; return { seen, release: () => go() }; };
  await page.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
  await page.route('**/v1/pubky', (r) => json(r, { user: null, sync: { running: false } }));
  await page.route('**/v1/storage', (r) => json(r, { homeserver: { mode: 'none' }, saving: { state: 'saved' } }));
  let playOrder = ['library', 'tidal'];
  await page.route('**/v1/play-order', (r) => { if (r.request().method() === 'PUT') { playOrder = JSON.parse(r.request().postData() || '{}').order || playOrder; } return json(r, { order: playOrder, services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] }); });
  await page.route(/\/v1\/playlists\/(f\d+)(\/.*)?$/, async (r) => {
    const u = new URL(r.request().url()); const m = r.request().method();
    const [, , , id, ...rest] = u.pathname.split('/'); const sub = rest.join('/');
    if (m === 'DELETE' && sub.startsWith('items/')) { const k = Number(sub.split('/')[1]); writes.push(`${id} DELETE ${k}`); lists[id].splice(k, 1); return json(r, {}); }
    if (m !== 'GET') return r.fallback();
    if (sub === 'play-from') { const o = pfOnce; if (o) { pfOnce = null; o.saw(); await o.p; if (o.fail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'down' }) }); } if (pfHold) await pfHold; return pfFails ? r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'down' }) }) : json(r, pfOf(lists[id])); }
    if (!sub) { const d1 = detOnce; const wasGone = gone.has(id); if (d1) { detOnce = null; d1.saw(); await d1.p; } if (detailHold) await detailHold; if (d1 ? wasGone : gone.has(id)) return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no playlist' }) }); return json(r, detailOf(id, lists[id], locals[id] || [])); }
    return r.fallback();
  });
  await page.route('**/v1/playlists', (r) => (r.request().method() === 'GET' ? json(r, Object.keys(NAMES).map((id) => sum(id, lists[id].length))) : r.fallback()));
  // The songs that show (a chip hides the other sources' rows)
  const shown = () => page.evaluate(() => [...document.querySelectorAll('#plsongs .srow')].filter((row) => row.getClientRects().length).map((row) => { const n = row.querySelector('.name'); return (n ? n.textContent : row.textContent).trim().split(/\s/)[0]; }).filter(Boolean).join(','));
  const all = () => page.evaluate(() => [...document.querySelectorAll('#plsongs .srow')].map((row) => { const n = row.querySelector('.name'); return (n ? n.textContent : row.textContent).trim().split(/\s/)[0]; }).filter(Boolean).join(','));
  const chipOn = () => page.evaluate(() => { const c = document.querySelector('#plsongs [data-pfilter][aria-pressed="true"]'); return c ? c.textContent.trim() : 'none'; });
  const focused = () => page.evaluate(() => { const a = document.activeElement; const row = a && a.closest && a.closest('#plsongs .srow'); if (!row) return a ? `${a.tagName.toLowerCase()}${a.id ? '#' + a.id : ''}` : 'none'; const n = row.querySelector('.name'); const kind = a.dataset.smore != null ? 'smore' : a.dataset.rm != null ? 'rm' : a.tagName.toLowerCase(); return `${n.textContent.trim().split(/\s/)[0]}:${kind}`; });
  const ctl = (name, sel) => page.locator('#plsongs .srow', { hasText: name }).first().locator(sel);
  const kind = phone ? 'smore' : 'rm';
  const open = async (id, want, chip) => {
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, id);
    if (!(await until(async () => (await all()) === want && !!(await page.$(`#plsongs [data-pfilter="${chip}"]`)), 5000))) return false;
    await page.click(`#plsongs [data-pfilter="${chip}"]`);
    return until(async () => (await page.getAttribute(`#plsongs [data-pfilter="${chip}"]`, 'aria-pressed')) === 'true', 3000);
  };
  // This collection's own rows are on screen (the one before it can have the same songs)
  const drawn = (id, want) => until(async () => (await page.evaluate(() => (document.querySelector('#main .hero h1') || {}).textContent || '')).trim() === NAMES[id] && (await all()) === want, 5000);
  // A held answer let go, once it is in the page and the page has drawn since
  const through = async (o, id, sub, status) => {
    const got = page.waitForResponse((x) => new URL(x.url()).pathname === `/v1/playlists/${id}${sub}` && x.status() === status);
    o.release(); await (await got).finished();
    await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(() => setTimeout(res, 50)), 0))));
  };
  const menuOpen = () => page.locator('.popover.menu:not([hidden]) .pop-item').first().isVisible().catch(() => false);
  // From the keyboard: phones Enter on the song's ⋯, the arrows down to Remove from playlist, Enter;
  // a desktop Enter on its ×
  const keyRemove = async (name) => {
    if (!phone) { await ctl(name, '[data-rm]').focus(); await page.keyboard.press('Enter'); return true; }
    await ctl(name, '[data-smore]').focus();
    await page.keyboard.press('Enter');
    if (!(await until(menuOpen, 3000))) return false;
    for (let i = 0; i < 30; i++) {
      const at = await page.evaluate(() => (document.activeElement && document.activeElement.closest('.popover.menu') ? document.activeElement.textContent.trim() : ''));
      if (at === 'Remove from collection') { await page.keyboard.press('Enter'); return true; }
      await page.keyboard.press('ArrowDown');
    }
    await page.keyboard.press('Escape');
    return false;
  };
  try {
    await fx.go(page, '/playlists');
    // 1. Library chip on (Alpha, Charlie show): Alpha removed, the focus goes on to Charlie, not to the hidden Bravo
    check(await open('f1', 'Alpha,Bravo,Charlie,Delta', 'library'), `${tag}: the Library chip shows ${await shown()}`);
    check(await keyRemove('Alpha'), `${tag}: Alpha's Remove from collection from the keyboard`);
    await until(async () => (await all()) === 'Bravo,Charlie,Delta', 4000);
    await until(async () => (await focused()) === `Charlie:${kind}`, 2000);
    check(writes.join() === 'f1 DELETE 0' && (await shown()) === 'Charlie', `${tag}: Alpha is removed, the chip still on (${writes}; shows ${await shown()})`);
    check((await focused()) === `Charlie:${kind}`, `${tag}: the focus goes on to the next song that shows, Charlie (${await focused()})`);
    await page.screenshot({ path: path.join(SHOTS, `after-next-shown-${tag}.png`) });

    // 2. The last song that shows (Delta after it is hidden): the focus goes to the shown one before it
    check(await open('f2', 'Alpha,Bravo,Charlie,Delta', 'library'), `${tag}: the second collection's Library chip shows ${await shown()}`);
    check(await keyRemove('Charlie'), `${tag}: Charlie's Remove from collection from the keyboard`);
    await until(async () => (await all()) === 'Alpha,Bravo,Delta', 4000);
    await until(async () => (await focused()) === `Alpha:${kind}`, 2000);
    check((await focused()) === `Alpha:${kind}`, `${tag}: the last shown song removed: the focus goes to the shown one before it, Alpha (${await focused()})`);

    // 3. The chip's only song removed: the whole playlist shows again, "N songs" on, focus on the next song
    check(await open('f3', 'Alpha,Bravo,Charlie', 'tidal'), `${tag}: the TIDAL chip shows ${await shown()}`);
    check((await shown()) === 'Bravo', `${tag}: only Bravo shows under the TIDAL chip (${await shown()})`);
    check(await keyRemove('Bravo'), `${tag}: Bravo's Remove from collection from the keyboard`);
    await until(async () => (await all()) === 'Alpha,Charlie', 4000);
    await until(async () => (await shown()) === 'Alpha,Charlie' && (await focused()) === `Charlie:${kind}`, 2000);
    check((await shown()) === 'Alpha,Charlie', `${tag}: with no TIDAL song left the whole collection shows (${await shown()})`);
    check(/^2 songs/.test(await chipOn()), `${tag}: "2 songs" is the chip on (${await chipOn()})`);
    check((await focused()) === `Charlie:${kind}`, `${tag}: the focus goes on to the next song, Charlie (${await focused()})`);
    await page.screenshot({ path: path.join(SHOTS, `after-chip-emptied-${tag}.png`) });

    // 4. The TIDAL chip on (Bravo, Delta show), Bravo removed while the play-from answer fails: the rows
    // show unfiltered with "Try again", and once an answer comes the TIDAL chip is on again (Delta)
    check(await open('f4', 'Alpha,Bravo,Charlie,Delta', 'tidal'), `${tag}: the fourth playlist's TIDAL chip shows ${await shown()}`);
    pfFails = true;
    check(await keyRemove('Bravo'), `${tag}: Bravo's Remove from playlist with the play-from answer failing`);
    const retry = () => page.locator('#pfretry').isVisible().catch(() => false);
    // (Delta, a TIDAL song the library doesn't have, has no name while there is no answer)
    check(await until(async () => (await all()) === 'Alpha,Charlie,Untitled' && (await retry()), 5000), `${tag}: the failed answer shows "Try again" (${await all()})`);
    check((await shown()) === 'Alpha,Charlie,Untitled', `${tag}: with no answer the rows show unfiltered (${await shown()})`);
    check((await chipOn()) === 'none', `${tag}: and no chip shows on while there is no answer (${await chipOn()})`);
    await page.screenshot({ path: path.join(SHOTS, `after-failed-answer-${tag}.png`) });
    // Retry via keyboard while still failing (> 1.2 s so #pfretry disappears into the skeleton): focus returns to #pfretry
    let release = hold();
    await page.focus('#pfretry');
    await page.keyboard.press('Enter');
    check(await until(async () => !(await retry()), 8000), `${tag}: Try again starts a slow retry`);
    release();
    check(await until(async () => (await retry()) && (await focused()) === 'button#pfretry', 4000), `${tag}: failing again keeps keyboard focus on Try again (${await focused()})`);
    // Retry via keyboard when it succeeds (> 1.2 s): focus moves to the source filter chips, not body
    pfFails = false; release = hold();
    await page.focus('#pfretry');
    await page.keyboard.press('Enter');
    check(await until(async () => !(await retry()), 8000), `${tag}: the retry that will succeed starts`);
    release();
    check(await until(async () => (await chipOn()) !== 'none' && (await shown()) === 'Delta', 5000), `${tag}: once an answer comes the TIDAL chip is on again (${await chipOn()}; shows ${await shown()})`);
    check(/TIDAL/.test(await chipOn()), `${tag}: the chip on is TIDAL, as chosen (${await chipOn()})`);
    check(await until(async () => (await page.evaluate(() => !!document.activeElement?.closest?.('#plsongs .plsummary [data-pfilter]'))), 2000), `${tag}: Try again success moves keyboard focus to the filter chips (${await focused()})`);
    // If the user clicks empty page space while a slow Try again is in flight (leaving focus on main/body,
    // i.e. nowhere()), completing does not steal focus onto the filter chips
    pfFails = true;
    await keyRemove('Delta');
    check(await until(retry, 4000), `${tag}: failing again shows Try again`);
    pfFails = false; release = hold();
    await page.focus('#pfretry');
    await page.keyboard.press('Enter');
    check(await until(async () => !(await retry()), 8000) && (await chipOn()) === 'none', `${tag}: second slow retry starts`);
    await page.click('.hero .sub');
    const midFocus = await focused();
    check(midFocus === 'main#main' || midFocus === 'body', `${tag}: clicking hero sub leaves focus off controls (${midFocus})`);
    release();
    check(await until(async () => (await chipOn()) !== 'none', 5000), `${tag}: second retry completes`);
    const endFocus = await focused();
    check(endFocus === 'main#main' || endFocus === 'body', `${tag}: after user clicked away during retry, focus stays off chips (${endFocus})`);
    // Navigating away during a slow Try again and returning via Back/Forward does not steal focus
    pfFails = false;
    check(await open('f5', 'Alpha,Bravo,Charlie,Delta', 'tidal'), `${tag}: the fifth collection opens (${await shown()})`);
    pfFails = true;
    await keyRemove('Bravo');
    check(await until(retry, 4000), `${tag}: fifth collection shows Try again`);
    pfFails = false; release = hold();
    await page.focus('#pfretry');
    await page.keyboard.press('Enter');
    check(await until(async () => !(await retry()), 3000), `${tag}: third slow retry starts`);
    check((await chipOn()) === 'none', `${tag}: and its answer isn't there yet`);
    await page.click('[data-back="playlists"]');
    check(await until(async () => /\/playlists$/.test(page.url()), 3000), `${tag}: navigated back to Collections`);
    release();
    await page.goBack();
    check(await until(async () => /\/playlist\/f5$/.test(page.url()) && (await chipOn()) !== 'none', 5000), `${tag}: returned to collection after navigation`);
    check(!(await page.evaluate(() => !!document.activeElement?.closest?.('#plsongs .plsummary [data-pfilter]'))), `${tag}: returning after navigation does not steal focus onto filter chips (${await focused()})`);
    await page.screenshot({ path: path.join(SHOTS, `after-try-again-${tag}.png`) });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tag}: no sideways overflow after Try again`);

    // 6. Local-only songs left when another device removes the last synced song during #pfretry:
    // #plsongs is hidden, so focus falls back to the first local song's ⋯ instead of document.body
    pfFails = true;
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, 'f6');
    check(await until(retry, 5000), `${tag}: f6 shows Try again while Bravo is still there`);
    pfFails = false;
    lists.f6 = []; // another device removed Bravo while Lima remains local-only
    release = holdDetail();
    await page.focus('#pfretry');
    await page.keyboard.press('Enter');
    await sleep(100);
    release();
    check(await until(async () => (await page.evaluate(() => !document.querySelector('#plsongs')?.getClientRects().length && !!document.querySelector('#pllocal [data-smore]'))), 4000), `${tag}: f6 hides empty #plsongs and keeps #pllocal`);
    await sleep(100);
    const f6At = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName.toLowerCase()}${a.dataset.smore != null ? ':lsmore' : a.id ? '#' + a.id : ''}` : 'none'; });
    check(f6At === 'button:lsmore', `${tag}: f6 Try again with only local songs left focuses local song's ⋯ (${f6At})`);

    // 7. Slow (> 1.2 s) #pfretry already replaced #pfretry with skeleton, then a failing 500 read
    // focuses #navretry instead of dropping to body
    pfFails = true;
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, 'f7');
    check(await until(retry, 5000), `${tag}: f7 shows Try again`);
    pfFails = false;
    release = hold();
    await page.focus('#pfretry');
    await page.keyboard.press('Enter');
    check(await until(async () => !(await retry()), 8000), `${tag}: f7 slow retry hides #pfretry into skeleton`);
    await page.route('**/v1/playlists/f7', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'server error' }) }));
    sock.send(JSON.stringify({ type: 'library_changed' }));
    check(await until(async () => !!(await page.$('#navretry')), 4000), `${tag}: f7 shows #navretry on 500`);
    const f7ErrAt = await page.evaluate(() => document.activeElement?.id || null);
    check(f7ErrAt === 'navretry', `${tag}: f7 500 during slow Try again focuses #navretry (${f7ErrAt})`);
    await page.unroute('**/v1/playlists/f7');
    release();

    // 8. Slow (> 1.2 s) #pfretry already replaced #pfretry with skeleton, then collection is deleted (404)
    // across overlapping redraws: [data-back] gets focus instead of dropping to body
    pfFails = true;
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, 'f8');
    check(await until(retry, 5000), `${tag}: f8 shows Try again`);
    pfFails = false;
    release = hold();
    await page.focus('#pfretry');
    await page.keyboard.press('Enter');
    check(await until(async () => !(await retry()), 8000), `${tag}: f8 slow retry hides #pfretry into skeleton`);
    gone.add('f8');
    sock.send(JSON.stringify({ type: 'library_changed' }));
    check(await until(async () => !!(await page.$('[data-gone]')), 4000), `${tag}: f8 shows deleted notice`);
    const f8At = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName.toLowerCase()}${a.dataset.back ? '[data-back]' : a.id ? '#' + a.id : ''}` : 'none'; });
    check(f8At === 'button[data-back]', `${tag}: f8 deleted during slow Try again focuses Back (${f8At})`);
    release(); // (only now: an answer before it would draw the songs and put the focus among them)

    // Hold an older 404 read of f8 until a newer live draw has begun: drawStale() prevents the stale 404 from clobbering it
    gone.delete('f8');
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, 'f8');
    check(await drawn('f8', 'Alpha,Bravo'), `${tag}: f8 itself is on screen`);
    const det = holdNextDetail();
    gone.add('f8');
    sock.send(JSON.stringify({ type: 'library_changed' }));
    await det.seen;
    gone.delete('f8');
    await page.evaluate(() => { document.querySelectorAll('#plsongs .srow').forEach((r) => { r.dataset.before = ''; }); });
    sock.send(JSON.stringify({ type: 'library_changed' }));
    await page.waitForSelector('#plsongs .srow:not([data-before])', { state: 'attached', timeout: 5000 });
    await through(det, 'f8', '', 404);
    check(!(await page.$('[data-gone]')) && (await all()) === 'Alpha,Bravo', `${tag}: f8 older 404 after newer draw began leaves live collection (${await all()})`);

    // 9. Slow failing play-from after a newer one answered keeps the good answer instead of caching failure for 30s
    const pf1 = holdNextPf(true);
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, 'f9');
    await pf1.seen;
    check(await drawn('f9', 'Alpha,Loading…'), `${tag}: f9 itself is on screen, where Bravo plays still held back (${await all()})`);
    sock.send(JSON.stringify({ type: 'library_changed' }));
    check(await until(async () => !!(await page.$('#plsongs [data-pfilter="tidal"]')), 4000), `${tag}: f9 newer play-from draws TIDAL chip`);
    await through(pf1, 'f9', '/play-from', 500);
    await page.evaluate(() => { document.querySelectorAll('#plsongs .srow').forEach((r) => { r.dataset.before = ''; }); });
    sock.send(JSON.stringify({ type: 'library_changed' }));
    await page.waitForSelector('#plsongs .srow:not([data-before])', { state: 'attached', timeout: 5000 });
    check(!(await retry()) && !!(await page.$('#plsongs [data-pfilter="tidal"]')), `${tag}: f9 stale failed play-from does not overwrite good answer with Try again`);

    // Also when a newer askPf() is in flight (before it answers) or clearPlPf() runs (Settings > Play from),
    // an older failing play-from must not cache failure or overwrite the newer draw with Try again
    const pfOld = holdNextPf(true);
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, 'f8');
    await pfOld.seen;
    check(await drawn('f8', 'Alpha,Loading…'), `${tag}: f8 itself is on screen, where Bravo plays still held back (${await all()})`);
    const detMid = holdNextDetail();
    const pfNew = holdNextPf(false);
    sock.send(JSON.stringify({ type: 'library_changed' }));
    await pfNew.seen;
    await detMid.seen;
    await through(pfOld, 'f8', '/play-from', 500);
    check(!(await retry()), `${tag}: f8 the older failure alone shows no Try again`);
    // (nor is it kept for the next draw)
    await page.evaluate(() => { document.querySelectorAll('#plsongs .srow').forEach((r) => { r.dataset.before = ''; }); });
    sock.send(JSON.stringify({ type: 'library_changed' }));
    await page.waitForSelector('#plsongs .srow:not([data-before])', { state: 'attached', timeout: 5000 });
    check(!(await retry()), `${tag}: f8 the older failure isn't kept for the next draw`);
    detMid.release();
    pfNew.release();
    check(await until(async () => (await all()) === 'Alpha,Bravo' && !!(await page.$('#plsongs [data-pfilter="tidal"]')), 5000), `${tag}: f8 older failure while newer askPf is pending does not show Try again`);

    const pfPreRm = holdNextPf(true);
    await page.evaluate((x) => { const st = { v: 'playlist', arg: x }; history.pushState(st, '', `/playlist/${x}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); }, 'f9');
    await pfPreRm.seen;
    check(await drawn('f9', 'Alpha,Loading…'), `${tag}: f9 itself is on screen, where Bravo plays still held back (${await all()})`);
    const detAfterRm = holdNextDetail();
    await keyRemove('Alpha');
    await detAfterRm.seen;
    await through(pfPreRm, 'f9', '/play-from', 500);
    detAfterRm.release();
    check(await until(async () => (await all()) === 'Bravo' && !!(await page.$('#plsongs [data-pfilter="tidal"]')) && !(await retry()), 5000), `${tag}: f9 clearPlPf on in-page remove prevents earlier failure from caching Try again`);

    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tag}: no sideways overflow`);
  } catch (e) { check(false, `${tag}: ${e.message}`); }
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[360, false], [360, true], [412, false], [1280, false]]) await run(browser, width, android);
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAILED` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
