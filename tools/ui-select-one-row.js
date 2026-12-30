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
//     and the button stays where it was (not taken away from under the keyboard focus);
//   * that list of one drawn again by the page itself (where its songs play answering late), the
//     keyboard still on Select: Select still shows and keeps the focus (it fell to the page);
//   * a collection of three whose source filter leaves one row on screen: no Select there (the row
//     doesn't move, a long press opens the ⋯); all three again: Select; selecting, the filter keeps
//     Select pressed so it can be ended.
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
  // (the node signed in to Pubky: collections go to a homeserver, so the toasts say which songs stay on this node;
  // each page opened directly, so a Select › Add to collection… asks for that itself)
  const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures: { '/pubky': { body: { user: 'q' + 'k'.repeat(51) } } } });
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
    // (held from the Remove on, until the test opens it: the answer for where the songs play comes late)
    const pfGate = { held: false, wait: [], open() { this.held = false; this.wait.splice(0).forEach((f) => f()); } };
    await context.route('**/v1/playlists/c1/play-from', async (r) => { if (pfGate.held) await new Promise((f) => pfGate.wait.push(f)); return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: list.map((t, k) => ({ index: k, uri: t.canonical_uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [lib] })) }) }); });
    await context.route('**/v1/playlists/c1', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(body()) }));
    await context.route('**/v1/playlists/c1/items/*', (r) => { if (r.request().method() !== 'DELETE') return r.fallback(); list.splice(Number(new URL(r.request().url()).pathname.split('/').pop()), 1); return r.fulfill({ contentType: 'application/json', body: '{}' }); });
    state.collections = [summary];
    await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plsongs [data-psrc]', { state: 'attached' }); await page.waitForTimeout(300);
    l = await look(page, '#plsongs');
    check(l.rows === 2 && l.select, `${at} a collection of two: Select is there (${l.rows} rows)`);
    await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
    await page.evaluate(() => document.querySelector('#plsongs .selbox input[data-k="1"]').click());
    pfGate.held = true;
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

    // 4. The list of one drawn again after that by the page itself (the answer for where its songs
    // play comes after Cancel): Select keeps its place shown while the keyboard is on it, and the focus
    await page.evaluate(() => { document.querySelector('#plsongs').dataset.was = '1'; });
    pfGate.open();
    await page.waitForFunction(() => { const s = document.querySelector('#plsongs'); return s && !s.dataset.was; }, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    l = await look(page, '#plsongs');
    const kept = await page.evaluate(() => { const a = document.activeElement; return a ? (a.matches('[data-selstart]') ? 'Select' : a === document.body ? 'the page' : a.tagName + (a.className ? '.' + a.className : '')) : 'none'; });
    const redrawn = await page.evaluate(() => !document.querySelector('#plsongs').dataset.was);
    check(redrawn && l.rows === 1 && l.select && kept === 'Select', `${at} a one-row collection drawn again while the keyboard is on Select: Select still shows and keeps the focus (redrawn ${redrawn}, Select ${l.select}, focus on ${kept})`);
    check(!l.selecting && !l.bar, `${at} …and it isn't selecting (selecting ${l.selecting}, bar ${l.bar})`);

    // 5. A collection of three, one from the library and two from Spotify: its source filter leaving
    // one row on screen shows no Select (its place kept: the row doesn't move); all three: Select again.
    // Selecting, the same filter keeps Select pressed, so it can be ended
    const three = [fx.track, two, { ...fx.track, id: 3, title: 'Third Song', mbid: uri(3).split('/').pop(), canonical_uri: uri(3) }];
    const svc = (t) => (t.id === 1 ? 'library' : 'spotify');
    const sum3 = { ...fx.summary, id: 'c3', name: 'Three', items: 3 };
    await context.route('**/v1/playlists/c3/play-from', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ order: { order: ['library', 'spotify'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'spotify', name: 'Spotify', connected: true }] }, own_order: false, items: three.map((t, k) => ({ index: k, uri: t.canonical_uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: svc(t), label: svc(t) }, sources: [{ ...lib, service: svc(t) }] })) }) }));
    await context.route('**/v1/playlists/c3', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ summary: sum3, playlist: { ...sum3, items: three.map((t) => ({ uri: t.canonical_uri })) }, tracks: three, entries: three.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: [] }) }));
    state.collections = [summary, sum3];
    await fx.go(page, '/playlist/c3'); await page.waitForSelector('#plsongs [data-pfilter="library"]', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(300);
    l = await look(page, '#plsongs');
    const top3 = l.rowTop;
    check(l.rows === 3 && l.select, `${at} a collection of three: Select is there (${l.rows} rows, Select ${l.select})`);
    const filterTo = async (key) => { await page.evaluate((k) => document.querySelector(`#plsongs [data-pfilter="${k}"]`).click(), key); await page.waitForFunction((k) => { const c = document.querySelector(`#plsongs [data-pfilter="${k}"]`); return c && c.getAttribute('aria-pressed') === 'true'; }, key, { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(200); };
    await filterTo('library');
    l = await look(page, '#plsongs');
    const onScreen = await page.evaluate(() => [...document.querySelectorAll('#plsongs [data-srow]')].filter((r) => r.getClientRects().length).length);
    await page.screenshot({ path: path.join(SHOTS, `collection-filtered-one-${width}.png`) });
    check(onScreen === 1 && !l.select, `${at} filtered to the library, one row on screen: no Select (${onScreen} shown of ${l.rows}, Select ${l.select})`);
    check(l.rowTop === top3, `${at} …and the first row doesn't move (${top3} → ${l.rowTop})`);
    if (phone) {
      await longPress(page, '#plsongs'); await page.waitForTimeout(300);
      const p = await look(page, '#plsongs');
      check(p.menu.includes('Play next') && !p.selecting && !p.bar, `${at} filtered to one row: a long press opens the row's ⋯, no selection of one (menu ${JSON.stringify(p.menu.slice(0, 3))}, selecting ${p.selecting})`);
      await closeMenu(page);
    }
    await filterTo('');
    l = await look(page, '#plsongs');
    check(l.select && l.pressed === 'false', `${at} all three again: Select is back (Select ${l.select})`);
    await page.evaluate(() => document.querySelector('#plsongs [data-selstart]').click());
    await filterTo('library');
    l = await look(page, '#plsongs');
    check(l.select && l.pressed === 'true' && l.selecting && l.bar, `${at} selecting, then filtered to one row: Select stays shown and pressed, so it can be ended (Select ${l.select} ${l.pressed}, bar ${l.bar})`);
    await page.evaluate(() => document.querySelector('.selbar [data-sel="cancel"]').click());
    if (width === 1280) {
      // Links in a collection can't be tagged: Tag… says so, and leaves them out of the count with songs
      const sum4 = { ...fx.summary, id: 'c4', name: 'Mixed', items: 3 };
      const u1 = 'https://example.com/liner-notes'; const u2 = 'https://example.com/review'; const u3 = 'track:local-only';
      const tagged = [];
      await context.route('**/v1/tags', (r) => {
        if (r.request().method() === 'PUT') { tagged.push(JSON.parse(r.request().postData() || '{}')); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); }
        return r.fallback();
      });
      await context.route('**/v1/playlists/c4/play-from', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: u1, plays_from: null, sources: [] }, { index: 1, uri: u2, plays_from: null, sources: [] }, { index: 2, uri: u3, title: 'Local Only', artist: 'Sefa', track_id: null, plays_from: null, sources: [] }] }) }));
      await context.route('**/v1/playlists/c4', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ summary: sum4, playlist: { ...sum4, items: [{ uri: u1 }, { uri: u2 }, { uri: u3 }] }, tracks: [null, null, null], entries: [{ kind: 'link', uri: u1 }, { kind: 'link', uri: u2 }, { kind: 'track', uri: u3 }], local_tracks: [] }) }));
      state.collections = [summary, sum3, sum4];
      await fx.go(page, '/playlist/c4');
      await page.waitForSelector('#plsongs [data-selstart]', { timeout: 5000 });
      await page.click('#plsongs [data-selstart]');
      await page.click('#plsongs [data-srow="0"] .selbox input');
      await page.click('#plsongs [data-srow="1"] .selbox input');
      await page.click('.selbar [data-sel="tag"]');
      await page.waitForFunction(() => /links and posts can’t be tagged/i.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 3000 });
      const cardsOnly = await page.evaluate(() => ({ dlg: !!document.querySelector('dialog[open]'), bar: !!document.querySelector('.selbar'), toast: document.querySelector('#toast')?.textContent?.trim() || '' }));
      check(!cardsOnly.dlg && cardsOnly.bar && tagged.length === 0, `${at} link-only Tag… refuses without calling /tags (${cardsOnly.toast})`);
      await page.click('#plsongs [data-srow="2"] .selbox input');
      await page.click('.selbar [data-sel="tag"]');
      await page.waitForSelector('#tdinput', { timeout: 3000 });
      const withSong = (await page.textContent('dialog[open] h2')).trim();
      check(withSong === 'Tag 1 song', `${at} two links and a song: Tag… is for the song (${withSong})`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 3000 });
      await page.click('.selbar [data-sel="cancel"]');

      tagged.length = 0;
      await context.route('**/v1/item/album/tidal-99', (r) => r.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          kind: 'album', id: 'tidal-99', source: 'TIDAL', source_id: 'tidal', target: { uri: 'https://tidal.com/album/99' },
          title: 'Partial Album', artist: { name: 'Sefa', id: null }, year: 2024, plays_from: { service: 'tidal', label: 'TIDAL' },
          songs: [
            { no: 1, title: 'With Link', artist: 'Sefa', duration_ms: 180000, uri: 'tidal:track:1', page: 'https://tidal.com/track/1', id: 'tidal-1', track_id: null, versions: [] },
            { no: 2, title: 'No Ref Yet', artist: 'Sefa', duration_ms: 180000, uri: null, page: null, id: 'local-only', track_id: null, versions: [] },
          ],
          versions: [], also_on: [], open_on: [], connect: [], albums: [], about: [],
        }),
      }));
      await fx.go(page, '/album/tidal-99');
      await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
      await page.click('#isongs [data-selstart]');
      await page.click('.selbar [data-sel="all"]');
      await page.click('.selbar [data-sel="tag"]');
      await page.waitForSelector('dialog[open] input', { timeout: 3000 });
      const mixedTitle = (await page.textContent('dialog[open] h2')).trim();
      await page.fill('dialog[open] input', 'notes');
      await page.click('dialog[open] .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('.selbar'), null, { timeout: 3000 });
      const mixedToast = (await page.textContent('#toast')).trim();
      check(mixedTitle === 'Tag 2 songs' && /Tagged 1 song #notes \(1 not matched yet\)/.test(mixedToast) && tagged.length === 1, `${at} a song without a link is counted apart (${mixedTitle} / ${mixedToast})`);
    }

    // At every width (360, 412, 1280): Select bar Add to collection… rejects unaddressed-only songs,
    // adds only addressable ones from a mixed pick, and itemMenu sends both track_ids and uris;
    // numeric library tracks without canonical identity on Genre keep the node-only notice.
    const tap = (sel) => (phone ? page.locator(sel).first().tap() : page.locator(sel).first().click());
    const plPosts = [];
    await context.route('**/v1/playlists', (r) => {
      if (r.request().method() === 'POST') {
        const body = JSON.parse(r.request().postData() || '{}');
        plPosts.push({ url: '/playlists', body });
        return r.fulfill({ json: { summary: { ...fx.summary, id: 'new-1', name: `${body.name || 'New collection'} (2)` } } });
      }
      return r.fallback();
    });
    await context.route('**/v1/playlists/*/items', (r) => {
      if (r.request().method() === 'POST') { plPosts.push({ url: new URL(r.request().url()).pathname, body: JSON.parse(r.request().postData() || '{}') }); return r.fulfill({ json: { ok: true } }); }
      return r.fallback();
    });
    await context.route('**/v1/item/album/tidal-99', (r) => r.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'album', id: 'tidal-99', source: 'TIDAL', source_id: 'tidal', target: { uri: 'https://tidal.com/album/99' },
        title: 'Partial Album', artist: { name: 'Sefa', id: null }, year: 2024, plays_from: { service: 'tidal', label: 'TIDAL' },
        songs: [
          { no: 1, title: 'With Link', artist: 'Sefa', duration_ms: 180000, uri: 'tidal:track:1', page: 'https://tidal.com/track/1', id: 'tidal-1', track_id: null, versions: [] },
          { no: 2, title: 'No Ref Yet', artist: 'Sefa', duration_ms: 180000, uri: null, page: null, id: 'local-only', track_id: null, versions: [] },
        ],
        versions: [], also_on: [], open_on: [], connect: [], albums: [], about: [],
      }),
    }));
    await fx.go(page, '/album/tidal-99');
    await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
    await tap('#isongs [data-selstart]');
    await page.locator('#isongs [data-srow="1"] .selbox input').check(); // only No Ref Yet
    await tap('.selbar [data-sel="playlist"]');
    await page.waitForFunction(() => /no address yet/i.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
    const noAddr = await page.evaluate(() => ({ dlg: !!document.querySelector('dialog[open]'), bar: !!document.querySelector('.selbar'), toast: document.querySelector('#toast')?.textContent?.trim() || '' }));
    check(!noAddr.dlg && noAddr.bar && plPosts.length === 0, `${at} unaddressed-only Add to collection… refuses without opening picker or posting (${JSON.stringify(noAddr)})`);

    await page.locator('#isongs [data-srow="0"] .selbox input').check(); // now With Link + No Ref Yet
    await tap('.selbar [data-sel="playlist"]');
    await page.waitForSelector('dialog[open] [data-ppi]', { timeout: 5000 });
    await tap('dialog[open] [data-ppi]');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('.selbar'), null, { timeout: 5000 });
    const mixAddToast = (await page.textContent('#toast')).trim();
    check(plPosts.length === 1 && JSON.stringify(plPosts[0].body) === JSON.stringify({ uris: ['https://tidal.com/track/1'] }) && /1 song added to .*1 song has no address yet and was left out/.test(mixAddToast), `${at} mixed Add to collection… adds only addressable song and notes left out (${mixAddToast}, ${JSON.stringify(plPosts)})`);

    plPosts.length = 0;
    await tap('#isongs [data-selstart]');
    await tap('.selbar [data-sel="all"]');
    await tap('.selbar [data-sel="playlist"]');
    await page.waitForSelector('dialog[open] [data-ppnew]', { timeout: 5000 });
    await tap('dialog[open] [data-ppnew]');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('.selbar'), null, { timeout: 5000 });
    // (the add's toast has Open collection, so a message after it waits up to 2.5 s for its turn)
    await page.waitForFunction(() => /Created “New collection \(2\)”/.test(document.querySelector('#toast').textContent), null, { timeout: 8000 }).catch(() => {});
    const mixNewToast = (await page.textContent('#toast')).trim();
    check(plPosts.length === 1 && JSON.stringify(plPosts[0].body) === JSON.stringify({ name: 'New collection', uris: ['https://tidal.com/track/1'] }) && /Created “New collection \(2\)”.*1 song has no address yet and was left out/.test(mixNewToast), `${at} mixed New collection sends only addressable song and uses saved summary.name (${mixNewToast}, ${JSON.stringify(plPosts)})`);

    plPosts.length = 0;
    await context.route('**/v1/item/album/tidal-98', (r) => r.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'album', id: 'tidal-98', source: 'Your library', source_id: 'library', target: { uri: 'https://tidal.com/album/98' },
        title: 'Mixed Album', artist: { name: 'Sefa', id: null }, year: 2024, plays_from: { service: 'library', label: 'Your library' },
        songs: [
          { no: 1, title: 'Unmatched Tape', artist: 'Sefa', duration_ms: 180000, uri: null, page: null, id: 'lib-5', track_id: 5, versions: [] },
          { no: 2, title: 'Streamed Hit', artist: 'Sefa', duration_ms: 180000, uri: 'tidal:track:1', page: 'https://tidal.com/track/1', id: 'tidal-1', track_id: null, versions: [] },
        ],
        versions: [], also_on: [], open_on: [], connect: [], albums: [], about: [],
      }),
    }));
    await fx.go(page, '/album/tidal-98');
    await page.waitForSelector('#imore', { timeout: 5000 });
    await tap('#imore');
    const mixMenuBtn = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' });
    if (phone) await mixMenuBtn.tap(); else await mixMenuBtn.click();
    await page.waitForSelector('dialog[open] [data-ppi]', { timeout: 5000 });
    await tap('dialog[open] [data-ppi]');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && /2 songs added to/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
    const mixMenuAddToast = (await page.textContent('#toast')).trim();
    check(plPosts.length === 1 && JSON.stringify(plPosts[0].body) === JSON.stringify({ track_ids: [5], uris: ['https://tidal.com/track/1'] }) && /1 stays on this node/.test(mixMenuAddToast), `${at} mixed itemMenu Add to collection… sends both track_ids and uris (${mixMenuAddToast}, ${JSON.stringify(plPosts)})`);

    plPosts.length = 0;
    await tap('#imore');
    const mixMenuBtn2 = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' });
    if (phone) await mixMenuBtn2.tap(); else await mixMenuBtn2.click();
    await page.waitForSelector('dialog[open] [data-ppnew]', { timeout: 5000 });
    await tap('dialog[open] [data-ppnew]');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && /Created “Mixed Album \(2\)”/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const mixMenuNewToast = (await page.textContent('#toast')).trim();
    check(plPosts.length === 1 && JSON.stringify(plPosts[0].body) === JSON.stringify({ name: 'Mixed Album', track_ids: [5], uris: ['https://tidal.com/track/1'] }) && /Created “Mixed Album \(2\)”.*1 stays on this node/.test(mixMenuNewToast), `${at} mixed itemMenu New collection sends both track_ids and uris and uses saved summary.name (${mixMenuNewToast}, ${JSON.stringify(plPosts)})`);

    // Matched library songs, a streamed one and an unmatched one: those with an address go by it in the album's
    // order (by their ids, the library's would go after the streamed ones), the unmatched one stays on this node
    const MB = 'https://musicbrainz.org/recording/11111111-2222-3333-4444-555555555555';
    await context.route('**/v1/item/album/tidal-97', (r) => r.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'album', id: 'tidal-97', source: 'Your library', source_id: 'library', target: { uri: 'https://tidal.com/album/97' },
        title: 'Ordered Album', artist: { name: 'Sefa', id: null }, year: 2024, plays_from: { service: 'library', label: 'Your library' },
        songs: [
          { no: 1, title: 'Matched Here', artist: 'Sefa', duration_ms: 180000, uri: null, page: null, id: 'mb-11111111-2222-3333-4444-555555555555', track_id: 8, versions: [] },
          { no: 2, title: 'Streamed Hit', artist: 'Sefa', duration_ms: 180000, uri: 'tidal:track:1', page: 'https://tidal.com/track/1', id: 'tidal-1', track_id: null, versions: [] },
          { no: 3, title: 'Unmatched Tape', artist: 'Sefa', duration_ms: 180000, uri: null, page: null, id: 'lib-5', track_id: 5, versions: [] },
          { no: 4, title: 'Here by its TIDAL link', artist: 'Sefa', duration_ms: 180000, uri: null, page: null, id: 'tidal-42', track_id: 9, versions: [] },
        ],
        versions: [], also_on: [], open_on: [], connect: [], albums: [], about: [],
      }),
    }));
    const albumOrder = JSON.stringify({ track_ids: [5], uris: [MB, 'https://tidal.com/track/1', 'https://tidal.com/track/42'] });
    const inOrder = JSON.stringify({ track_ids: [5], uris: [MB, 'https://tidal.com/track/1'] });
    for (const from of ['menu', 'Select']) {
      plPosts.length = 0;
      await fx.go(page, '/album/tidal-97');
      await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
      if (from === 'menu') { await tap('#imore'); const b = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }); if (phone) await b.tap(); else await b.click(); }
      else { await tap('#isongs [data-selstart]'); await tap('.selbar [data-sel="all"]'); await tap('.selbar [data-sel="playlist"]'); }
      await page.waitForSelector('dialog[open] [data-ppi]', { timeout: 5000 });
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await tap('dialog[open] [data-ppi]');
      const said = await page.waitForFunction(() => { const t = document.querySelector('#toast')?.textContent || ''; return /4 songs added to/.test(t) && t; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
      check(plPosts.length === 1 && JSON.stringify(plPosts[0].body) === albumOrder && /1 stays on this node/.test(said), `${at} ${from}: library and streamed songs go in the album's order (${said}, ${JSON.stringify(plPosts)})`);
    }

    // A smart collection's rows carry an address of their own: a library song still goes by its match, one
    // without a match by its id (its address there is the node's own, which the node refuses)
    const smart = { id: 'sm9', name: 'Mixed smart', tags: ['x'], match: 'any', reach: 'me', rules: [], matches: 'all', sort: 'random', limit: 100, seeds: [], exclude: {} };
    const libHere = { service: 'library', label: 'Your library' };
    const own8 = { ...fx.track, id: 8, title: 'Matched Here', mbid: '11111111-2222-3333-4444-555555555555', canonical_uri: MB, canonical: [{ kind: 'recording', mbid: '11111111-2222-3333-4444-555555555555' }] };
    const own5 = { ...fx.track, id: 5, title: 'Unmatched Tape', mbid: null, canonical_uri: null, canonical: [] };
    await context.route('**/v1/smart/sm9/tracks', (r) => r.fulfill({ json: { playlist: smart, matched: 3, tracks: [own8, own5], items: [
      { uri: MB, page: 'https://tidal.com/track/88', title: 'Matched Here', artist: 'Sefa', track: own8, plays_from: libHere },
      { uri: 'https://tidal.com/track/1', page: 'https://tidal.com/track/1', title: 'Streamed Hit', artist: 'Sefa', plays_from: { service: 'tidal', label: 'TIDAL' }, stream_uri: 'tidal:track:1' },
      { uri: 'library:track:5', page: 'library:track:5', title: 'Unmatched Tape', artist: 'Sefa', track: own5, plays_from: libHere },
    ] } }));
    plPosts.length = 0;
    await fx.go(page, '/smart/sm9');
    await page.waitForSelector('#smsongs [data-selstart]', { timeout: 5000 });
    await tap('#smsongs [data-selstart]'); await tap('.selbar [data-sel="all"]'); await tap('.selbar [data-sel="playlist"]');
    await page.waitForSelector('dialog[open] [data-ppi]', { timeout: 5000 });
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await tap('dialog[open] [data-ppi]');
    const smSaid = await page.waitForFunction(() => { const t = document.querySelector('#toast')?.textContent || ''; return /3 songs added to/.test(t) && t; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
    check(plPosts.length === 1 && JSON.stringify(plPosts[0].body) === inOrder && /1 stays on this node/.test(smSaid), `${at} a smart collection's mixed pick: matches by address, the unmatched one by its id (${smSaid}, ${JSON.stringify(plPosts)})`);

    plPosts.length = 0;
    await context.route('**/v1/library/genres/5', (r) => r.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        genre: { id: 5, name: 'Hardcore', albums: 1, tracks: 2 },
        albums: [],
        tracks: [
          { ...fx.track, id: 1, canonical: [{ kind: 'recording', mbid: fx.track.mbid }] },
          { ...fx.track, id: 2, title: 'Unmatched Genre Song', mbid: null, canonical_uri: null, canonical: [] },
        ],
      }),
    }));
    await fx.go(page, '/genre/5');
    await page.waitForSelector('#gsongs [data-selstart]', { timeout: 5000 });
    await tap('#gsongs [data-selstart]');
    await tap('.selbar [data-sel="all"]');
    await tap('.selbar [data-sel="playlist"]');
    await page.waitForSelector('dialog[open] [data-ppi]', { timeout: 5000 });
    await tap('dialog[open] [data-ppi]');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('.selbar'), null, { timeout: 5000 });
    const genreToast = (await page.textContent('#toast')).trim();
    check(plPosts.length === 1 && /2 songs added to .*1 stays on this node/.test(genreToast), `${at} genre Select Add to collection… notes unmatched numeric track (${genreToast})`);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
  } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
}

// Select Play/Queue with no/unavailable zone keeps selection open, opens #zonepop once, skips track reads,
// and keeps #zonepop open if already open; stale readAndPlay after navigating away does not pop #zonepop;
// Spotify Connect Select Play closes the selection once Spotify took it.
async function runZoneRefusalChecks(browser) {
  const z1 = { id: 'grp:1', name: 'Living room', output: 'group:grp:1', members: ['upnp:k', 'upnp:l'], sync: 'group', transport: 'stopped', now_playing: null, queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };
  let zonesNow = [z1];
  let wsSend = null;
  const { context, page, state } = await fx.create(browser, 412, {
    mobile: true,
    zone: 'grp:1',
    fixtures: {
      ...albumOfTwo,
      '/playlists': { body: [fx.summary] },
      '/sources/spotify/devices': { body: [] },
    },
    collections: [fx.summary],
  });
  await context.route('**/v1/zones', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zonesNow) }));
  await context.routeWebSocket(/\/v1\/events/, (ws) => {
    wsSend = (m) => ws.send(JSON.stringify(m));
    ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: zonesNow }));
  });
  let releaseAlbum = null;
  let releasePlay;
  let releaseDevs;
  try {
    let trackHits = 0;
    let holdTrack1 = false;
    let track1Seen = null;
    const track1SeenP = new Promise((res) => { track1Seen = res; });
    const track1Gate = new Promise((res) => { releaseAlbum = res; });
    await context.route('**/v1/library/tracks/*', async (r) => {
      trackHits++;
      if (holdTrack1 && /\/library\/tracks\/1$/.test(new URL(r.request().url()).pathname)) {
        if (track1Seen) { track1Seen(); track1Seen = null; }
        await track1Gate;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fx.track) });
      }
      return r.fallback();
    });
    await context.route('**/v1/item/album/lib-7', async (r) => {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(albumOfTwo['/item/album/lib-7'].body) });
    });

    // 1. Select + Play with unavailable/removed zone keeps Select open, opens #zonepop, and reads 0 tracks
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
    await page.waitForFunction(() => /Living room/.test(document.querySelector('#zonebtn')?.getAttribute('aria-label') || ''), null, { timeout: 5000 });
    zonesNow = [];
    wsSend({ type: 'zone_removed', seq: 1, zone: 'grp:1' });
    await page.waitForFunction(() => /No zone selected/.test(document.querySelector('#zonebtn')?.getAttribute('aria-label') || ''), null, { timeout: 5000 });
    await page.click('#isongs [data-selstart]');
    await page.waitForSelector('.selbar');
    await page.locator('#isongs .selbox input').first().check();
    trackHits = 0;
    await page.click('.selbar [data-sel="play"]');
    await page.waitForFunction(() => !document.querySelector('#zonepop')?.hidden, null, { timeout: 5000 });
    const afterPlay = await page.evaluate(() => ({
      bar: !!document.querySelector('.selbar'),
      ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
      zonePopOpen: !document.querySelector('#zonepop').hidden,
      toast: document.querySelector('#toast')?.textContent || '',
    }));
    check(afterPlay.bar && afterPlay.ticked === 1 && afterPlay.zonePopOpen && /isn’t available|Pick a zone/.test(afterPlay.toast), `Select Play with refused zone keeps selection open and opens #zonepop (${JSON.stringify(afterPlay)})`);
    check(trackHits === 0, `Select Play with refused zone skips /library/tracks fetches before needZone (${trackHits})`);

    // 2. Select + Queue with refused zone also keeps selection open and does not toggle an open #zonepop closed
    if (afterPlay.bar) {
      await page.evaluate(() => document.querySelector('.selbar [data-sel="queue"]').click());
      await page.waitForTimeout(150);
      const afterQueue = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
        zonePopOpen: !document.querySelector('#zonepop').hidden,
      }));
      check(afterQueue.bar && afterQueue.ticked === 1 && afterQueue.zonePopOpen, `Select Queue with refused zone keeps selection and already-open #zonepop open (${JSON.stringify(afterQueue)})`);
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('#zonepop').hidden, null, { timeout: 3000 });

    // 3. Stale menu Play next refusal after navigating away does not open #zonepop on the new page
    await page.evaluate(() => document.querySelector('.selbar [data-sel="cancel"]')?.click());
    zonesNow = [z1];
    await page.evaluate(() => { localStorage.setItem('pm.zone', 'grp:1'); localStorage.removeItem('pm.zoneGone'); });
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#isongs [data-smore]', { timeout: 5000 });
    await page.waitForFunction(() => /Living room/.test(document.querySelector('#zonebtn')?.getAttribute('aria-label') || ''), null, { timeout: 5000 });
    holdTrack1 = true;
    await page.click('#isongs [data-smore]');
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Play next' }).click();
    await Promise.race([track1SeenP, new Promise((_, rej) => setTimeout(() => rej(new Error('track 1 request not sent')), 10000))]);
    await page.evaluate(() => document.querySelector('#bottomnav [data-bnav="library"]').click());
    await page.waitForFunction(() => location.pathname !== '/album/lib-7', null, { timeout: 5000 });
    zonesNow = [];
    wsSend({ type: 'zone_removed', seq: 2, zone: 'grp:1' });
    await page.waitForFunction(() => /No zone selected/.test(document.querySelector('#zonebtn')?.getAttribute('aria-label') || ''), null, { timeout: 5000 });
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    releaseAlbum();
    await page.waitForFunction(() => /isn’t available/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
    await page.waitForTimeout(150);
    const staleOpen = await page.evaluate(() => !document.querySelector('#zonepop').hidden);
    check(!staleOpen, `stale menu Play next refusal after navigating away does not open #zonepop (${staleOpen})`);

    // 4. Spotify Connect Select Play waits until Spotify takes the play (and keeps Select open if no device is online)
    const spSong = { title: 'Connect Song 1', artist: 'Sefa', uri: 'spotify:track:123', duration_ms: 180000 };
    await context.route('**/v1/item/album/lib-7', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        kind: 'album', id: 'lib-7', title: 'Connect Album', source_id: 'spotify', source: 'Spotify',
        target: { album_id: 7 }, artist: { id: 'lib-11', name: 'Sefa' }, year: 2024,
        plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' },
        songs: [spSong, { title: 'Connect Song 2', artist: 'Sefa', uri: 'spotify:track:456', duration_ms: 180000 }],
        albums: [], releases: [], links: [], also_on: [], tags: [], connect: [], open_on: [], versions: [], about: [],
      }),
    }));
    let spDevices = [];
    let holdDevs = null;
    let devsSeen = null;
    let holdPlay = null;
    let playSeen = null;
    let playBody = null;
    await context.route('**/v1/sources/spotify/devices', async (r) => {
      if (devsSeen) { devsSeen(); devsSeen = null; }
      if (holdDevs) await holdDevs;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(spDevices) });
    });
    await context.route('**/v1/sources/spotify/play', async (r) => {
      playBody = r.request().postData();
      if (playSeen) { playSeen(); playSeen = null; }
      if (holdPlay) await holdPlay;
      return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await context.route('**/v1/discover/play*', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' },
          spotify_uris: ['spotify:track:99'], items: [], connect: [],
        }),
      }));
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
      await page.click('#isongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await page.locator('#isongs .selbox input').first().check();
      holdDevs = new Promise((res) => { releaseDevs = res; });
      const devsSeenP = new Promise((res) => { devsSeen = res; });
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('.selbar [data-sel="play"]');
      await Promise.race([devsSeenP, new Promise((_, rej) => setTimeout(() => rej(new Error('spotify devices request not sent')), 10000))]);
      const midDevs = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
        busy: document.querySelector('.selbar [data-sel="play"]')?.getAttribute('aria-busy'),
      }));
      check(midDevs.bar && midDevs.ticked === 1 && midDevs.busy === 'true', `Spotify Connect Select Play stays open and busy while checking devices (${JSON.stringify(midDevs)})`);
      releaseDevs();
      releaseDevs = undefined;
      holdDevs = null;
      await page.waitForFunction(() => /No Spotify device online/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
      const noDev = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
        toast: document.querySelector('#toast')?.textContent || '',
      }));
      check(noDev.bar && noDev.ticked === 1 && /No Spotify device online/.test(noDev.toast), `Spotify Connect Select Play with no device online keeps selection open with toast (${JSON.stringify(noDev)})`);

      if (!noDev.bar) {
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('#isongs .selbox input').first().check();
      }
      // Queue on Spotify Connect keeps Select open with toast
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('.selbar [data-sel="queue"]');
      await page.waitForFunction(() => /can’t join this queue/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
      const noQ = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
      }));
      check(noQ.bar && noQ.ticked === 1, `Spotify Connect Select Queue keeps selection open on refusal (${JSON.stringify(noQ)})`);

      if (!noQ.bar) {
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('#isongs .selbox input').first().check();
      }
      // Single active device succeeds after held /play
      spDevices = [{ id: 'sp-1', name: 'Speaker', type: 'Speaker', is_active: true }];
      holdPlay = new Promise((res) => { releasePlay = res; });
      const playSeenP = new Promise((res) => { playSeen = res; });
      await page.click('.selbar [data-sel="play"]');
      await Promise.race([playSeenP, new Promise((_, rej) => setTimeout(() => rej(new Error('spotify play request not sent')), 10000))]);
      const midPlay = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        busy: document.querySelector('.selbar [data-sel="play"]')?.getAttribute('aria-busy'),
      }));
      check(midPlay.bar && midPlay.busy === 'true', `Spotify Connect Select Play stays open and busy until /play answers (${JSON.stringify(midPlay)})`);
      check(playBody === JSON.stringify({ uris: ['spotify:track:123'], device_id: 'sp-1' }), `Spotify Connect Select Play sends Spotify the songs picked and the device (${playBody})`);
      releasePlay();
      releasePlay = undefined;
      holdPlay = null;
      await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
      check(!(await page.$('.selbar')), 'Spotify Connect Select Play closes selection once play is taken');

      // Failed /sources/spotify/play keeps Select open with error toast
      await context.route('**/v1/sources/spotify/play', (r) => r.fulfill({
        status: 502, contentType: 'application/json',
        body: JSON.stringify({ error: 'Spotify offline' }),
      }));
      await page.click('#isongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await page.locator('#isongs .selbox input').first().check();
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('.selbar [data-sel="play"]');
      await page.waitForFunction(() => /Spotify offline/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
      const failPlay = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
      }));
      check(failPlay.bar && failPlay.ticked === 1, `Spotify Connect Select Play keeps selection open when /play fails (${JSON.stringify(failPlay)})`);

      // Two devices open picker menu while keeping Select open, then picking a device closes Select
      let menuPlayFails = true;
      await context.route('**/v1/sources/spotify/play', (r) => r.fulfill(menuPlayFails
        ? { status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Speaker went away' }) }
        : { status: 200, contentType: 'application/json', body: '{}' }));
      spDevices = [
        { id: 'sp-1', name: 'Speaker', type: 'Speaker', is_active: false },
        { id: 'sp-2', name: 'Kitchen', type: 'Speaker', is_active: false },
      ];
      if (!failPlay.bar) {
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('#isongs .selbox input').first().check();
      }
      await page.click('.selbar [data-sel="play"]');
      await page.waitForSelector('.popover.menu:not([hidden]) [role="menuitem"]', { timeout: 5000 });
      const midMenu = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
        menu: document.querySelectorAll('.popover.menu:not([hidden]) [role="menuitem"]').length,
      }));
      check(midMenu.bar && midMenu.ticked === 1 && midMenu.menu === 2, `Spotify Connect Select Play keeps selection open while choosing a device (${JSON.stringify(midMenu)})`);
      // (the device chosen refuses: its words, the songs stay selected and Play can be pressed again)
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.locator('.popover.menu:not([hidden]) [role="menuitem"]').first().click();
      await page.waitForFunction(() => /Speaker went away/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
      const menuRefused = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
      }));
      check(menuRefused.bar && menuRefused.ticked === 1, `Spotify Connect Select Play keeps selection open when the chosen device refuses (${JSON.stringify(menuRefused)})`);
      menuPlayFails = false;
      await page.waitForFunction(() => { const b = document.querySelector('.selbar [data-sel="play"]'); return b && b.getAttribute('aria-busy') !== 'true' && !history.state?.transient; }, null, { timeout: 5000 });
      await page.click('.selbar [data-sel="play"]');
      await page.waitForSelector('.popover.menu:not([hidden]) [role="menuitem"]', { timeout: 5000 });
      await page.locator('.popover.menu:not([hidden]) [role="menuitem"]').first().click();
      await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 }).catch(() => {});
      check(!(await page.$('.selbar')), 'Spotify Connect Select Play closes selection after picking a device');

      // Discoverable link row in Select also awaits Spotify Connect when /discover/play resolves to connect
      await context.route('**/v1/item/album/lib-8', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          kind: 'album', id: 'lib-8', title: 'Discover Connect Album', source_id: 'tidal', source: 'TIDAL',
          artist: { id: 'lib-11', name: 'Sefa' }, year: 2024,
          plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' },
          songs: [
            { title: 'Link Song 1', artist: 'Sefa', page: 'https://tidal.com/track/99', duration_ms: 180000 },
            { title: 'Link Song 2', artist: 'Sefa', page: 'https://tidal.com/track/100', duration_ms: 180000 },
            { title: fx.track.title, artist: 'Sefa', track_id: 1, id: 'lib-1', duration_ms: 180000 },
          ],
          albums: [], releases: [], links: [], also_on: [], tags: [], connect: [], open_on: [], versions: [], about: [],
        }),
      }));
      // Selecting 2 discoverable link rows with 1 active Spotify device closes Select and reports left-out song without claiming it missed a queue
      spDevices = [{ id: 'sp-1', name: 'Speaker', type: 'Speaker', is_active: true }];
      await fx.go(page, '/album/lib-8');
      await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
      await page.click('#isongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await page.locator('#isongs .selbox input').nth(0).check();
      await page.locator('#isongs .selbox input').nth(1).check();
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('.selbar [data-sel="play"]');
      await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
      await page.waitForFunction(() => /Playing on Spotify \(1 song left out\)/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      const discMultiToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
      check(/Playing on Spotify \(1 song left out\)/.test(discMultiToast), `Discover Spotify Connect multi-select Play reports Spotify playback and left-out song (${JSON.stringify(discMultiToast)})`);

      spDevices = [];
      await page.click('#isongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await page.locator('#isongs .selbox input').first().check();
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('.selbar [data-sel="play"]');
      await page.waitForFunction(() => /No Spotify device online/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
      const discNoDev = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        ticked: document.querySelectorAll('#isongs .selbox input:checked').length,
      }));
      check(discNoDev.bar && discNoDev.ticked === 1, `Discover Spotify Connect Select Play with no device keeps selection open (${JSON.stringify(discNoDev)})`);

      // While Spotify is asked for its devices, the speaker in use goes on: a library song added to its queue meanwhile gets there
      spDevices = [{ id: 'sp-1', name: 'Speaker', type: 'Speaker', is_active: true }];
      zonesNow = [z1];
      await page.evaluate(() => { localStorage.setItem('pm.zone', 'grp:1'); localStorage.removeItem('pm.zoneGone'); });
      await fx.go(page, '/album/lib-8');
      await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
      await page.waitForFunction(() => /Living room/.test(document.querySelector('#zonebtn')?.getAttribute('aria-label') || ''), null, { timeout: 5000 });
      await page.click('#isongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await page.locator('#isongs .selbox input').nth(0).check();
      holdDevs = new Promise((res) => { releaseDevs = res; });
      const devsTurnP = new Promise((res) => { devsSeen = res; });
      await page.click('.selbar [data-sel="play"]');
      await Promise.race([devsTurnP, new Promise((_, rej) => setTimeout(() => rej(new Error('spotify devices request not sent')), 10000))]);
      await page.locator('#isongs .selbox input').nth(0).uncheck();
      await page.locator('#isongs .selbox input').nth(2).check();
      const queued = page.waitForRequest((q) => q.method() === 'POST' && /\/v1\/zones\/grp(:|%3A)1\/queue$/.test(new URL(q.url()).pathname), { timeout: 8000 }).then(() => true, () => false);
      await page.click('.selbar [data-sel="queue"]');
      check(await queued, 'Select Queue reaches the speaker while Spotify still looks for its devices');
      await fx.landed(page, /\/sources\/spotify\/devices$/, releaseDevs);
      releaseDevs = undefined;
      holdDevs = null;
      // Cancelling Select (even if immediately re-opened) while GET /sources/spotify/devices is in flight aborts starting or opening device menu
      spDevices = [{ id: 'sp-1', name: 'Speaker', type: 'Speaker', is_active: true }];
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
      await page.click('#isongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await page.locator('#isongs .selbox input').first().check();
      holdDevs = new Promise((res) => { releaseDevs = res; });
      const devsCancelP = new Promise((res) => { devsSeen = res; });
      let cancelPlayHits = 0;
      await context.route('**/v1/sources/spotify/play', (r) => { cancelPlayHits++; return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
      await page.click('.selbar [data-sel="play"]');
      await Promise.race([devsCancelP, new Promise((_, rej) => setTimeout(() => rej(new Error('spotify devices request not sent')), 10000))]);
      await page.click('.selbar [data-sel="cancel"]');
      await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
      await page.click('#isongs [data-selstart]');
      await page.waitForSelector('.selbar');
      await fx.landed(page, /\/sources\/spotify\/devices$/, releaseDevs);
      releaseDevs = undefined;
      holdDevs = null;
      const cancelState = await page.evaluate(() => ({
        bar: !!document.querySelector('.selbar'),
        menuOpen: !document.querySelector('.popover.menu')?.hidden,
      }));
      check(cancelPlayHits === 0 && !cancelState.menuOpen && cancelState.bar, `Cancelled and re-opened Select during Spotify Connect /devices does not start stale playback (hits=${cancelPlayHits}, ${JSON.stringify(cancelState)})`);

      // A Spotify that never answers ends after a minute (here 800 ms) with its words: the songs stay selected and Play is free
      await page.locator('#isongs .selbox input').first().check();
      holdDevs = new Promise((res) => { releaseDevs = res; });
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms === 60000 ? 800 : ms, ...a); });
      await page.click('.selbar [data-sel="play"]');
      const gaveUp = await page.waitForFunction(() => /Spotify didn’t answer in a minute/.test(document.querySelector('#toast')?.textContent || '') && document.querySelectorAll('#isongs .selbox input:checked').length === 1 && document.querySelector('.selbar [data-sel="play"]')?.getAttribute('aria-busy') !== 'true', null, { timeout: 6000 }).then(() => true, () => false);
      check(gaveUp, 'Spotify Connect Select Play that never gets an answer ends with its words and keeps the selection');
      releaseDevs();
      releaseDevs = undefined;
      holdDevs = null;

      check(!state.errors.length, `zone refusal checks: no page errors (${state.errors.join(' | ')})`);
    } finally {
      if (releaseDevs) releaseDevs();
      if (releasePlay) releasePlay();
      if (releaseAlbum) releaseAlbum();
      await context.close();
    }
  // Desktop 768 and 1280 px: when #zonepop opens over #scrim while .selbar is open, #scrim and #zonepop sit above .selbar
  for (const w of [768, 1280]) {
    const { context: dCtx, page: dPage, state: dState } = await fx.create(browser, w, {
      zone: 'browser',
      fixtures: { ...albumOfTwo, '/playlists': { body: [fx.summary] } },
      collections: [fx.summary],
    });
    try {
      await fx.go(dPage, '/album/lib-7');
      await dPage.waitForSelector('#isongs [data-selstart]', { timeout: 5000 });
      await dPage.click('#isongs [data-selstart]');
      await dPage.waitForSelector('.selbar');
      await dPage.locator('#isongs .selbox input').first().check();
      await dPage.click('#zonebtn');
      await dPage.waitForFunction(() => !document.querySelector('#zonepop')?.hidden, null, { timeout: 5000 });
      const stack = await dPage.evaluate(() => {
        const z = (el) => Number(getComputedStyle(el).zIndex);
        const sel = document.querySelector('.selbar');
        const scrim = document.querySelector('#scrim');
        const pop = document.querySelector('#zonepop');
        const sb = sel.getBoundingClientRect();
        const pb = pop.getBoundingClientRect();
        const ox0 = Math.max(sb.left, pb.left);
        const ox1 = Math.min(sb.right, pb.right);
        const oy0 = Math.max(sb.top, pb.top);
        const oy1 = Math.min(sb.bottom, pb.bottom);
        const overlap = ox1 > ox0 + 2 && oy1 > oy0 + 2;
        const hit = overlap ? document.elementFromPoint((ox0 + ox1) / 2, (oy0 + oy1) / 2) : null;
        return {
          selZ: z(sel), scrimZ: z(scrim), popZ: z(pop),
          overlap,
          popWins: !overlap || (!!hit && (hit === pop || pop.contains(hit))),
        };
      });
      check(stack.selZ < stack.scrimZ && stack.scrimZ < stack.popZ && stack.popWins, `${w}px desktop: #scrim and #zonepop sit above .selbar (${JSON.stringify(stack)})`);
      check(!dState.errors.length, `${w}px desktop .selbar stack: no page errors (${dState.errors.join(' | ')})`);
    } finally { await dCtx.close(); }
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) await run(browser, w);
    await runZoneRefusalChecks(browser);
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
