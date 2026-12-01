// A song's ⋯ on Songs (and Bookmarks' songs, a genre's songs, Downloads: trackMenu) is headed by the song's title, as the same song's ⋯ is on an
// album page, in Search or in a collection (itemMenu). Before, Songs' menu had no heading: on a
// phone its sheet covers the rows, so nothing said which song Remove from library or Add to
// collection… was for. At 360 and 412 px (a phone, inside the Android app) and 1280 px:
//   * the menu's first line is the song's title, one heading only, and it names the menu;
//   * on a phone the heading is on the screen, above the first item of the sheet;
//   * the album page's ⋯ for the same song has the same heading;
//   * a song with no title is headed "Untitled", on Songs and on the album page alike (the album
//     page's ⋯, itemMenu, said "Item");
//   * a title with <, & and quotes is the heading's text as it is, not markup;
//   * a Queue row's ⋯ keeps its own one heading (not two);
//   * the rows say "Untitled" for a song with no title too: on Songs and the album page its row had
//     no name at all (only the artists), and a Queue row said "Untitled on another service" for a
//     song of your own library; a title with <, & and quotes is the row's text as it is.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-song-menu-title.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/song-menu-title-shots');
fs.mkdirSync(shots, { recursive: true });

let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };

const named = { ...fx.track, title: 'Journey Through Time' };
const untitled = { ...fx.track, id: 2, title: '', mbid: null, canonical_uri: null };
const marked = { ...fx.track, id: 3, title: `A <b>&"x'`, mbid: null, canonical_uri: null };
const tracks = [named, untitled, marked];
const albumPage = { ...fx.itemPage('album', 'lib-7', tracks) };
const fixtures = {
  '/library/tracks': { body: { tracks, next: null } },
  '/library/tracks/1': { body: named },
  '/library/tracks/2': { body: untitled },
  '/library/tracks/3': { body: marked },
  '/item/album/lib-7': { body: albumPage },
};
const saved = [{ id: 1, uri: 'track:1', track_id: 1, title: named.title, artist: 'Sefa', album: 'Journey', duration_ms: 60000 },
  { id: 2, uri: 'track:2', track_id: 2, title: '', artist: 'Sefa', album: 'Journey', duration_ms: 60000 }];
// The rows' names, in order (the name's own text: not a Match or downloaded mark beside it)
const names = (page, sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));

// The open menu: its headings, its name, its first item, and where the first heading and item are
const open = (page) => page.evaluate(() => {
  const m = document.querySelector('.popover.menu:not([hidden])'); if (!m) return null;
  const titles = [...m.querySelectorAll('.pop-title')];
  const first = m.querySelector('.pop-item');
  const r = (e) => e && e.getBoundingClientRect();
  const t = r(titles[0]); const f = r(first);
  return { titles: titles.map((e) => e.textContent.trim()), raw: titles[0] && titles[0].textContent, markup: titles.some((e) => e.children.length > 0), name: m.getAttribute('aria-label'), first: first && first.textContent.trim(), h: innerHeight,
    hasAdd: [...m.querySelectorAll('.pop-item')].some((e) => e.textContent.trim() === 'Add to queue'),
    titleTop: t && t.top, titleBottom: t && t.bottom, firstTop: f && f.top, firstIsAfter: !!(titles[0] && first && (titles[0].compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING)) };
});
const waitMenu = (page) => page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
const close = async (page) => { await page.keyboard.press('Escape'); await page.waitForSelector('.popover.menu:not([hidden])', { state: 'detached', timeout: 2000 }).catch(() => {}); await page.waitForTimeout(150); };
const press = async (page, sel, phone) => { const b = page.locator(sel).first(); if (phone) await b.tap({ force: true }); else { await b.locator('xpath=ancestor::*[contains(@class,"track")][1]').hover().catch(() => {}); await b.click({ force: true }); } };

async function run(browser, width) {
  const phone = width < 600;
  const { context, page, state } = await fx.create(browser, width, { fixtures, tracks, collections: [fx.summary], ...(phone ? { mobile: true } : {}) });
  try {
    if (phone) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await context.addInitScript(([q, a]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', a); }, [JSON.stringify(saved), JSON.stringify({ index: 0, id: 1, pos: 0 })]);

    // 1. Songs: the named song's ⋯
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    await press(page, '#tracklist .track:nth-child(1) [data-act="more"]', phone);
    await waitMenu(page);
    const songs = await open(page);
    const songNames = await names(page, '#tracklist .track .title > a.lnk');
    check(JSON.stringify(songNames) === JSON.stringify([named.title, 'Untitled', marked.title]), `${width}: Songs' rows are named, a song with no title "Untitled", markup as text (${JSON.stringify(songNames)})`);
    await page.screenshot({ path: path.join(shots, `songs-menu-${width}.png`) });
    check(songs.titles.length === 1 && songs.titles[0] === named.title, `${width}: Songs' ⋯ is headed by the song's title, once (${JSON.stringify(songs.titles)})`);
    check(songs.name === named.title, `${width}: the heading names the menu (${songs.name})`);
    check(songs.firstIsAfter && songs.first === 'Play next', `${width}: the heading comes before Play next (${songs.first})`);
    if (phone) check(songs.titleTop >= 0 && songs.titleBottom <= songs.firstTop + 1 && songs.titleBottom <= songs.h, `${width}: on the phone's sheet the heading is on the screen, above the first item (${Math.round(songs.titleTop)}-${Math.round(songs.titleBottom)}, first ${Math.round(songs.firstTop)})`);
    await close(page);

    // 2. The song with no title
    await press(page, '#tracklist .track:nth-child(2) [data-act="more"]', phone);
    await waitMenu(page);
    const un = await open(page);
    check(un.titles.length === 1 && un.titles[0] === 'Untitled', `${width}: a song with no title is headed "Untitled" (${JSON.stringify(un.titles)})`);
    await close(page);

    // 2b. A title with <, & and quotes: the heading's text is the title as it is, no markup in it
    await press(page, '#tracklist .track:nth-child(3) [data-act="more"]', phone);
    await waitMenu(page);
    const mk = await open(page);
    check(mk.titles.length === 1 && mk.raw === marked.title && !mk.markup, `${width}: a title with <, & and quotes is the heading's text as it is (${JSON.stringify(mk.raw)}, markup ${mk.markup})`);
    await close(page);

    // 3. The album page's ⋯ for the same song (itemMenu): the same heading
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#isongs [data-smore="0"]');
    const albumNames = await names(page, '#isongs .srow .name');
    check(JSON.stringify(albumNames) === JSON.stringify([named.title, 'Untitled', marked.title]), `${width}: the album page's rows are named, a song with no title "Untitled" (${JSON.stringify(albumNames)})`);
    await press(page, '#isongs [data-smore="0"]', phone);
    await waitMenu(page);
    const album = await open(page);
    check(album.titles[0] === songs.titles[0], `${width}: the album row's ⋯ has the same heading (${JSON.stringify(album.titles)})`);
    await close(page);
    // the album page's untitled song: "Untitled" as on Songs (it said "Item")
    await press(page, '#isongs [data-smore="1"]', phone);
    await waitMenu(page);
    const albumUn = await open(page);
    check(albumUn.titles.length === 1 && albumUn.titles[0] === 'Untitled', `${width}: the album row's ⋯ for a song with no title is headed "Untitled", as on Songs (${JSON.stringify(albumUn.titles)})`);
    if (width === 360) await page.screenshot({ path: path.join(shots, `album-untitled-menu-${width}.png`) });
    await close(page);
    await press(page, '#isongs [data-smore="2"]', phone);
    await waitMenu(page);
    const albumMk = await open(page);
    check(albumMk.titles.length === 1 && albumMk.raw === marked.title && !albumMk.markup, `${width}: the album row's ⋯ heading is a title with <, & and quotes as it is (${JSON.stringify(albumMk.raw)}, markup ${albumMk.markup})`);
    await close(page);

    // 4. Queue: its row's ⋯ keeps its own heading, once
    await fx.go(page, '/queue');
    await page.waitForSelector('.list.queue .list-row [data-qmore]');
    const queueNames = await names(page, '.list.queue .list-row .name');
    check(JSON.stringify(queueNames) === JSON.stringify([named.title, 'Untitled']), `${width}: a Queue row of your library's song with no title says "Untitled" (${JSON.stringify(queueNames)})`);
    if (width === 360) await page.screenshot({ path: path.join(shots, `queue-untitled-${width}.png`) });
    const q = page.locator('.list.queue .list-row').first().locator('[data-qmore]');
    if (phone) await q.tap(); else { await page.locator('.list.queue .list-row').first().hover(); await q.click(); }
    await waitMenu(page);
    // (its song's own items come once the node answers for the song: wait for Add to queue, so the
    // menu is the song's own (trackMenu with the queue's head), not the quick fallback without it)
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).waitFor({ timeout: 5000 }).catch(() => {});
    const queue = await open(page);
    check(queue.hasAdd, `${width}: the Queue row's ⋯ is the song's own menu (it has Add to queue)`);
    check(queue.titles.length === 1 && queue.titles[0] === named.title, `${width}: a Queue row's ⋯ has one heading, the song's (${JSON.stringify(queue.titles)})`);
    await close(page);

    check(state.errors.length === 0, `${width}: no page errors (${state.errors.join(' | ')})`);
  } catch (e) {
    fail++; console.log(`FAIL ${width}: ${e.message.split('\n')[0]}`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try { for (const w of [360, 412, 1280]) await run(browser, w); } finally { await browser.close(); }
  console.log(`${ok} ok, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
