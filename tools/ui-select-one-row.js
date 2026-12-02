// A song list of one row has no Select. On a one-song album, an artist with one top song or a
// collection of one, Select's bar could only Play, Add to queue, Add to collection…, Tag or Remove
// that one song, all in the row's own ⋯; the button was one more control in the section's head.
//   * 360 (Android stub) and 412 px phones, 1280 px desktop;
//   * a one-song album and an artist's one top song: no Select; on a phone a long press on the row
//     opens its ⋯ (as in a list without Select), not a selection of one;
//   * the same album with two songs: Select is there, the first song where it was with one (the
//     head keeps Select's place, so a second song coming or going moves nothing), and a long press
//     on a phone selects that row;
//   * a collection of two, Select on with the 2nd song ticked, the 1st taken out by its row's own
//     Remove: the list of one drawn again keeps Select pressed, its tick and the bar; Cancel ends it
//     and the button stays where it was (not taken away from under the keyboard focus).
// Real candidate assets, isolated responses: node tools/ui-select-one-row.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'select-one-row-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const uri = (n) => `https://musicbrainz.org/recording/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const two = { ...fx.track, id: 2, title: 'Journey Home', mbid: uri(2).split('/').pop(), canonical_uri: uri(2) };
const albumOfTwo = { '/item/album/lib-7': { body: fx.itemPage('album', 'lib-7', [fx.track, two]) } };

// The list's head and rows, as drawn
const look = (page, sec) => page.evaluate((s) => {
  const box = document.querySelector(s); const b = box && box.querySelector('.section-head [data-selstart]');
  const bar = document.querySelector('.selbar');
  return {
    rows: box ? box.querySelectorAll('[data-srow]').length : -1,
    select: !!b && b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden', pressed: b ? b.getAttribute('aria-pressed') : null,
    selecting: !!box && box.classList.contains('selecting'), boxes: box ? box.querySelectorAll('.selbox input').length : -1,
    ticked: box ? [...box.querySelectorAll('.selbox input')].filter((c) => c.checked).length : -1,
    bar: !!bar, count: bar ? bar.querySelector('.selcount').textContent.trim() : null,
    menu: [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((e) => e.textContent.trim()),
    rowTop: box && box.querySelector('[data-srow]') ? Math.round(box.querySelector('[data-srow]').getBoundingClientRect().top * 10) / 10 : null,
    head: box && box.querySelector('.section-head') ? box.querySelector('.section-head').innerText.replace(/\s+/g, ' ').trim() : null,
    over: document.documentElement.scrollWidth - innerWidth,
  };
}, sec);
// A long press on a phone's row (Android sends contextmenu for it)
const longPress = (page, sec) => page.evaluate((s) => { document.querySelector(`${s} .srow`).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); }, sec);
const closeMenu = async (page) => { await page.keyboard.press('Escape'); await page.waitForSelector('.popover.menu:not([hidden])', { state: 'detached', timeout: 3000 }).catch(() => {}); await page.waitForTimeout(150); };

async function run(browser, width) {
  const phone = width < 600; const android = width === 360; const at = `${width}${android ? ' Android' : ''}`;
  const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures: {} });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  try {
    // 1. A one-song album, then an artist's one top song: no Select
    let oneTop = null;
    for (const [where, url] of [['a one-song album', '/album/lib-7'], ["an artist's one top song", '/artist/lib-11']]) {
      await fx.go(page, url); await page.waitForSelector('#isongs .srow'); await page.waitForTimeout(300);
      const l = await look(page, '#isongs');
      check(l.rows === 1 && !l.select, `${at} ${where}: no Select (${l.rows} row, head "${l.head}")`);
      check(/1 song/.test(l.head || ''), `${at} ${where}: the head still says how much (${l.head})`);
      check(l.over <= 0, `${at} ${where}: no horizontal overflow (${l.over})`);
      if (url === '/album/lib-7') oneTop = l.rowTop;
      if (url === '/album/lib-7') await page.screenshot({ path: path.join(SHOTS, `album-one-${width}.png`) });
      if (phone) {
        await longPress(page, '#isongs'); await page.waitForTimeout(300);
        const p = await look(page, '#isongs');
        check(p.menu.includes('Play next') && !p.selecting && !p.bar && p.boxes === 0, `${at} ${where}: a long press opens the row's ⋯, no selection of one (menu ${JSON.stringify(p.menu.slice(0, 3))}, selecting ${p.selecting}, bar ${p.bar})`);
        await closeMenu(page);
      }
    }

    // 2. The same album with two songs: Select, and a long press selects
    Object.assign(state.fixtures, albumOfTwo);
    await fx.go(page, '/album/lib-7'); await page.waitForSelector('#isongs .srow:nth-child(2)'); await page.waitForTimeout(300);
    let l = await look(page, '#isongs');
    check(l.rows === 2 && l.select && l.pressed === 'false', `${at} a two-song album: Select is there (${l.rows} rows, head "${l.head}")`);
    check(oneTop != null && l.rowTop === oneTop, `${at} the first song sits where it does with one song: Select's place is kept, nothing moves (${oneTop} → ${l.rowTop})`);
    await page.screenshot({ path: path.join(SHOTS, `album-two-${width}.png`) });
    if (phone) {
      await longPress(page, '#isongs'); await page.waitForTimeout(300);
      l = await look(page, '#isongs');
      check(l.selecting && l.ticked === 1 && l.bar && !l.menu.length, `${at} a two-song album: a long press selects that row (selecting ${l.selecting}, ${l.ticked} ticked, menu ${JSON.stringify(l.menu)})`);
    } else {
      await page.click('#isongs [data-selstart]'); l = await look(page, '#isongs');
      check(l.selecting && l.boxes === 2, `${at} a two-song album: Select puts a box on each row (${l.boxes})`);
    }
    await page.evaluate(() => document.querySelector('.selbar [data-sel="cancel"]').click());
    delete state.fixtures['/item/album/lib-7'];

    // 3. A collection of two, Select on, the 2nd ticked, the 1st taken out by its row's Remove
    let list = [fx.track, two];
    const summary = { ...fx.summary, items: 2 };
    const body = () => ({ summary: { ...summary, items: list.length }, playlist: { ...summary, items: list.map((t) => ({ uri: t.canonical_uri })) }, tracks: list, entries: list.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: [] });
    const lib = { service: 'library', name: 'Your library', label: 'Your library', available: true, chosen: true };
    await context.route('**/v1/playlists/c1/play-from', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: list.map((t, k) => ({ index: k, uri: t.canonical_uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [lib] })) }) }));
    await context.route('**/v1/playlists/c1', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(body()) }));
    await context.route('**/v1/playlists/c1/items/*', (r) => { if (r.request().method() !== 'DELETE') return r.fallback(); list.splice(Number(new URL(r.request().url()).pathname.split('/').pop()), 1); return r.fulfill({ contentType: 'application/json', body: '{}' }); });
    state.collections = [summary];
    await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plsongs [data-psrc]', { state: 'attached' }); await page.waitForTimeout(300);
    l = await look(page, '#plsongs');
    check(l.rows === 2 && l.select, `${at} a collection of two: Select is there (${l.rows} rows)`);
    await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
    await page.evaluate(() => document.querySelector('#plsongs .selbox input[data-k="1"]').click());
    await page.evaluate(() => document.querySelector('#plsongs [data-rm="0"]').click());
    await page.waitForFunction(() => document.querySelectorAll('#plsongs .srow').length === 1, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
    l = await look(page, '#plsongs');
    await page.screenshot({ path: path.join(SHOTS, `collection-carried-${width}.png`) });
    check(l.rows === 1 && l.select && l.pressed === 'true' && l.selecting && l.ticked === 1 && l.count === '1 song selected', `${at} the collection drawn again with one row: Select stays pressed, its tick and the bar too (${l.rows} row, Select ${l.select} ${l.pressed}, ${l.ticked} ticked, "${l.count}")`);
    await page.focus('#plsongs [data-selstart]'); await page.keyboard.press('Enter'); await page.waitForTimeout(200);
    l = await look(page, '#plsongs');
    const focus = await page.evaluate(() => document.activeElement && document.activeElement.matches('[data-selstart]'));
    check(!l.selecting && !l.bar && l.select && l.pressed === 'false' && focus, `${at} Select pressed again ends it; the button stays, with the focus (selecting ${l.selecting}, bar ${l.bar}, Select ${l.select}, focus ${focus})`);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
  } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try { for (const w of [360, 412, 1280]) await run(browser, w); } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
