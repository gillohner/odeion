// A song's ⋯ menu reads the same wherever it opens: a row on Songs (trackMenu) and a song row on an
// album page (itemMenu) list the shared actions in the same order (Play next, Add to queue, Add to
// playlist…, Download, Add to favourites, Start radio, Go to song page, Go to artist, Go to album,
// the owner's Edit song info…, Copy link, then Remove from library last), the song page is "Go to song page" in
// both (before, "Song page" on Songs), and Copy link carries the copy icon (before, the compass, the
// same as the song page). A song not matched yet: "Which song is this?…" among the owner's fixes,
// above Copy link; a matched one: Wrong match?… there. Remove from library ends both menus.
// One item says "tag": Tag… (public tags). The file's title, artist and album are "Edit song info…"
// (before, "Edit tags…" stood beside Tag… and read as the same job).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-song-menus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/song-menus-shots');
fs.mkdirSync(shots, { recursive: true });

// A matched song (it has a canonical id: Wrong match?… on offer) and one not matched yet
const matched = { ...fx.track, canonical: [{ kind: 'recording', mbid: fx.track.mbid }] };
const unmatched = { ...fx.track, id: 2, title: 'Not matched yet', mbid: null, canonical_uri: null, canonical: [] };
const tracks = [matched, unmatched];
const albumPage = { kind: 'album', id: 'lib-7', uri: null, target: {}, title: 'Journey', artist: { name: 'Sefa', id: 'lib-11' }, album: null, year: 2020, image: null, source: 'library', source_id: '7', plays_from: { service: 'library', label: 'Your library' }, connect: [], reading: false, pending: false,
  songs: [
    { no: 1, title: fx.track.title, artist: 'Sefa', artist_id: 'lib-11', album_id: 'lib-7', duration_ms: 240000, uri: 'track:1', track_id: 1, id: `mb-${fx.track.mbid}`, page: null },
    { no: 2, title: 'Not matched yet', artist: 'Sefa', artist_id: 'lib-11', album_id: 'lib-7', duration_ms: 240000, uri: 'track:2', track_id: 2, id: 'lib-2', page: null },
  ], total_ms: 480000, albums: [], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library' };
const fixtures = {
  '/library/tracks': { body: { tracks, next: null } },
  '/library/tracks/1': { body: matched },
  '/library/tracks/2': { body: unmatched },
  '/library/tracks/1/edit': { body: { edit: { title: 'My title' }, file: { title: fx.track.title, artist: 'Sefa', album: 'Journey', album_artist: null } } },
  '/library/identify/fix': { body: { albums: [{ key: '/music/x', album: 'Journey', artist: 'Sefa', release: null, ready: 0, conflicts: 0, songs: [{ track: unmatched, options: [], status: 'none', pick: null, current: null }] }], next_after: null, songs: 1, total_albums: 1, offset: 0, next: null } },
  '/library/tracks/2/candidates': { body: { needs_contact: false, suggestions: [] } },
  '/item/song/lib-2': { body: fx.itemPage('song', 'lib-2', tracks) },
  '/item/song/lib-2/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
  '/item/album/lib-7': { body: albumPage },
  '/item/album/lib-7/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
};

const menu = (page) => page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => ({ label: b.textContent.trim(), icon: (b.querySelector('use')?.getAttribute('href') || '').replace('#i-', '') })));
const close = async (page) => { await page.keyboard.press('Escape'); await page.waitForSelector('.popover.menu:not([hidden])', { state: 'detached', timeout: 2000 }).catch(() => {}); await page.waitForTimeout(150); };
// The shared actions, in the order every song menu lists them
const ORDER = ['Play next', 'Add to queue', 'Add to collection…', 'Download', 'Add to Bookmarks', 'Start radio', 'Go to song page', 'Go to artist', 'Go to album', 'Edit song info…', 'Which song is this?…', 'Wrong match?…', 'Copy link', 'Remove from library'];
// Tag… is the one item that says "tag"; the owner's edit of the file's words is "Edit song info…"
const oneTagItem = (labels, where) => {
  assert.ok(labels.includes('Edit song info…'), `${where}: the owner's edit is "Edit song info…" (${labels.join(' · ')})`);
  assert.ok(labels.includes('Tag…'), `${where}: the menu has Tag… (${labels.join(' · ')})`);
  assert.deepEqual(labels.filter((l) => /\btag/i.test(l)), ['Tag…'], `${where}: only Tag… says "tag" (${labels.join(' · ')})`);
};
// ("Go to Sefa", "Go to Dr. Peacock": a song with two artists has one Go to per artist, in Go to artist's place)
const inOrder = (labels) => { const known = labels.map((l) => (/^Go to (?!song page$|album$)/.test(l) ? 'Go to artist' : l)).filter((l) => ORDER.includes(l)); return known.every((l, i) => i === 0 || ORDER.indexOf(known[i - 1]) < ORDER.indexOf(l) || (l === 'Go to artist' && known[i - 1] === l)); };

async function run(browser, width) {
  const { page, state } = await fx.create(browser, width, { fixtures });
  try {
    // 1. Songs: the row's ⋯
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    await page.locator('#tracklist .track').first().hover();
    await page.click('#tracklist .track:first-child [data-act="more"]', { force: true });
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
    const songs = await menu(page);
    await page.screenshot({ path: path.join(shots, `songs-row-${width}.png`) });
    const sl = songs.map((m) => m.label);
    assert.ok(sl.includes('Go to song page') && !sl.includes('Song page'), `${width}: Songs' menu says "Go to song page" (${sl.join(' · ')})`);
    assert.equal(songs.find((m) => m.label === 'Copy link')?.icon, 'copy', `${width}: Songs' Copy link has the copy icon`);
    assert.ok(inOrder(sl), `${width}: Songs' menu in the shared order (${sl.join(' · ')})`);
    oneTagItem(sl, `${width}: Songs' row ⋯`);
    assert.ok(sl.indexOf('Add to collection…') === 2, `${width}: Add to collection… third, after Add to queue (${sl.join(' · ')})`);
    assert.ok(sl.includes('Wrong match?…') && !sl.includes('Which song is this?…') && sl.indexOf('Wrong match?…') > sl.indexOf('Edit song info…') && sl.indexOf('Wrong match?…') < sl.indexOf('Copy link') && sl[sl.length - 1] === 'Remove from library', `${width}: a matched song: Wrong match?… after Edit song info…, before Copy link; Remove from library last (${sl.join(' · ')})`);
    // Go to song page opens it
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Go to song page' }).click();
    await page.waitForFunction(() => location.pathname.startsWith('/song/'));
    await page.goBack(); await page.waitForSelector('#tracklist .track');

    // 1b. Edit song info…: the dialog says so, and its reset goes back to the file's info
    await page.locator('#tracklist .track').first().hover();
    await page.click('#tracklist .track:first-child [data-act="more"]', { force: true });
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Edit song info…' }).click();
    await page.waitForSelector('dialog[open] [data-undo]');
    assert.equal((await page.locator('dialog[open] h2').textContent()).trim(), 'Edit song info', `${width}: the dialog is "Edit song info"`);
    assert.equal((await page.locator('dialog[open] [data-undo]').textContent()).trim(), 'Back to the file’s info', `${width}: its reset is "Back to the file’s info"`);
    const dels0 = state.hits.filter((h) => h.v === '/library/tracks/1/edit' && h.m === 'DELETE').length;
    await page.click('dialog[open] [data-undo]');
    const resetToast = await page.waitForFunction(() => {
      const t = [...document.querySelectorAll('#toast, .toast')].map((e) => e.textContent).join(' ');
      return /Back to the file’s info/.test(t) && !document.querySelector('dialog[open]');
    }, null, { timeout: 10000 }).then(() => true, () => false);
    const dels = state.hits.filter((h) => h.v === '/library/tracks/1/edit' && h.m === 'DELETE').length - dels0;
    assert.ok(resetToast && dels === 1, `${width}: the reset drops the node's edit once and says "Back to the file’s info" (${dels}, ${resetToast})`);

    // 2. A song not matched yet (owner): Which song is this?… with the fixes, above Copy link
    await page.locator('#tracklist .track').nth(1).hover();
    await page.click('#tracklist .track:nth-child(2) [data-act="more"]', { force: true });
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
    const um = (await menu(page)).map((m) => m.label);
    assert.ok(um.includes('Which song is this?…') && !um.includes('Wrong match?…') && inOrder(um), `${width}: unmatched song's menu in the shared order (${um.join(' · ')})`);
    assert.ok(um.indexOf('Which song is this?…') > um.indexOf('Edit song info…') && um.indexOf('Which song is this?…') < um.indexOf('Copy link') && um[um.length - 1] === 'Remove from library', `${width}: Which song is this?… after Edit song info…, before Copy link; Remove from library last (${um.join(' · ')})`);
    await close(page);

    // 3. An album page: a song row's ⋯ (itemMenu) in the same order and words
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#isongs [data-smore="0"]');
    await page.click('#isongs [data-smore="0"]', { force: true });
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
    const item = await menu(page);
    await page.screenshot({ path: path.join(shots, `album-row-${width}.png`) });
    const il = item.map((m) => m.label);
    assert.ok(il.includes('Go to song page') && inOrder(il), `${width}: the album row's menu in the shared order (${il.join(' · ')})`);
    oneTagItem(il, `${width}: album page song row ⋯`);
    assert.equal(item.find((m) => m.label === 'Copy link')?.icon, 'copy', `${width}: the album row's Copy link has the copy icon`);
    // The actions both menus offer come in the same order
    const both = sl.filter((l) => il.includes(l));
    assert.deepEqual(both, il.filter((l) => sl.includes(l)), `${width}: shared actions in the same order (${both.join(' · ')})`);
    assert.ok(both.length >= 8, `${width}: the two menus share most actions (${both.length})`);
    await close(page);

    // 3b. An album's unmatched song row ⋯ (itemMenu without o.kind) offers Which song is this?…, never Wrong match?…
    await page.click('#isongs [data-smore="1"]', { force: true });
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
    const ail = (await menu(page)).map((m) => m.label);
    assert.ok(ail.includes('Which song is this?…') && !ail.includes('Wrong match?…') && inOrder(ail), `${width}: album unmatched row ⋯ offers Which song is this?… without Wrong match?… (${ail.join(' · ')})`);
    await close(page);

    // 4. The album's own ⋯: Copy link has the copy icon too
    await page.click('#imore');
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
    assert.equal((await menu(page)).find((m) => m.label === 'Copy link')?.icon, 'copy', `${width}: the album's Copy link has the copy icon`);
    await close(page);

    // 4b. #imore redrawn while itemMenu reads /playlists opens at the new #imore with the new page's options
    {
      let holdPl = null;
      let itemReads = 0;
      const { page: p2, context: c2, state: s2 } = await fx.create(browser, width, {
        role: 'owner',
        tracks: [matched],
        collections: [],
        fixtures: { ...fixtures },
      });
      await c2.route('**/v1/item/album/lib-7', (r) => {
        itemReads++;
        const pg = fx.itemPage('album', 'lib-7', [matched]);
        return r.fulfill({ json: itemReads === 1 ? { ...pg, title: 'Journey', pending: true } : { ...pg, title: 'Journey Deluxe', pending: false } });
      });
      await c2.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'GET' && holdPl) await holdPl.wait;
        return r.fulfill({ json: [] });
      });
      await fx.go(p2, '/album/lib-7');
      await p2.waitForSelector('#imore');
      holdPl = fx.held();
      const plCount0 = () => s2.hits.filter((h) => h.v === '/playlists' && h.m === 'GET').length;
      const n0 = plCount0();
      await p2.evaluate(() => { window.__oldImore = document.querySelector('#imore'); });
      await p2.click('#imore');
      for (let i = 0; i < 100 && plCount0() === n0; i++) await p2.waitForTimeout(50);
      await p2.waitForFunction(() => !window.__oldImore.isConnected && !!document.querySelector('#imore') && document.querySelector('.hero h1')?.textContent.trim() === 'Journey Deluxe', null, { timeout: 10000 });
      const goPl = holdPl.go; holdPl = null;
      await fx.landed(p2, /\/v1\/playlists$/, goPl);
      await p2.waitForSelector('.popover.menu:not([hidden]) .pop-item', { timeout: 5000 });
      const titleGot = await p2.locator('.popover.menu:not([hidden]) .pop-title').first().textContent();
      assert.equal(titleGot.trim(), 'Journey Deluxe', `${width}: #imore redrawn during itemMenu reads uses the new page options (${JSON.stringify(titleGot)})`);
      await c2.close();
    }

    // 5. An unmatched library song's own page ⋯ (itemMenu) offers Which song is this?…, never Wrong match?…
    await fx.go(page, '/song/lib-2');
    await page.waitForSelector('#imore');
    await page.click('#imore');
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
    const ul = (await menu(page)).map((m) => m.label);
    assert.ok(ul.includes('Which song is this?…') && !ul.includes('Wrong match?…') && inOrder(ul), `${width}: unmatched song page ⋯ offers Which song is this?… without Wrong match?… (${ul.join(' · ')})`);
    oneTagItem(ul, `${width}: song page ⋯`);
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Which song is this?…' }).click();
    await page.waitForSelector('dialog[open]');
    assert.match(await page.locator('dialog[open] h2').textContent(), /Which song is this\?/, `${width}: itemMenu Which song is this?… opens lookup dialog`);
    // (MusicBrainz has nothing for it by its tags: the search by hand is one press away)
    await page.locator('dialog[open] .choice', { hasText: 'Search MusicBrainz…' }).click();
    await page.waitForFunction(() => location.pathname === '/identify', null, { timeout: 5000 });
    const form = await page.waitForSelector('[data-find="2"] input', { timeout: 5000 }).then(() => true, () => false);
    assert.ok(form, `${width}: Search MusicBrainz… opens the page with the search by hand for this song`);

    // 6. Track menu "Which song is this?…": navigating away while saving does not redraw the new page
    let letAccept; const holdAccept = new Promise((res) => { letAccept = res; });
    let sawAccept = false;
    await page.route('**/v1/library/tracks/2/candidates', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ needs_contact: false, suggestions: [{ id: 's1', recording_mbid: 'rec-2', title: 'Matched Title', artist: 'Sefa', release_title: 'Journey', score: 0.96 }] }) }));
    await page.route('**/v1/library/suggestions/s1/accept*', async (r) => {
      sawAccept = true;
      await holdAccept;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...unmatched, title: 'Matched Title', mbid: 'rec-2', canonical_uri: 'https://musicbrainz.org/recording/rec-2', canonical: [{ kind: 'recording', mbid: 'rec-2' }] }) });
    });
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track:nth-child(2) [data-act="more"]');
    await page.locator('#tracklist .track').nth(1).hover();
    await page.click('#tracklist .track:nth-child(2) [data-act="more"]', { force: true });
    await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Which song is this?…' }).click();
    await page.waitForSelector('dialog[open] .choice');
    await page.locator('dialog[open] .choice').first().click();
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    for (let i = 0; i < 100 && !sawAccept; i++) await page.waitForTimeout(50);
    assert.ok(sawAccept, `${width}: accept request started`);
    await page.locator('.nav-item[data-view="settings"]').first().click();
    await page.waitForFunction(() => location.pathname.startsWith('/settings') && !!document.querySelector('#settab-accounts') && !!document.querySelector('#main h2'), null, { timeout: 5000 });
    await page.evaluate(() => { document.querySelector('#main h2').dataset.stay = '1'; });
    letAccept();
    await page.waitForFunction(() => /Identified: Matched Title/.test((document.querySelector('#toast') || {}).textContent || ''), null, { timeout: 5000 });
    await page.waitForTimeout(150);
    const stayed = await page.evaluate(() => location.pathname.startsWith('/settings') && document.querySelector('#main h2')?.dataset.stay === '1');
    assert.ok(stayed, `${width}: late Which song is this?… answer does not redraw Settings after navigating away`);

    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
    console.log(`ok   ${width}: ${sl.join(' · ')}`);
  } finally {
    await page.context().close();
  }
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  try {
    for (const w of [1280, 1024, 768]) {
      try { await run(browser, w); } catch (e) { failed++; console.log(`FAIL ${w}: ${e.message}`); }
    }
  } finally { await browser.close(); }
  if (failed) { console.log(`${failed} width(s) failed`); process.exit(1); }
  console.log('song menus: all ok');
})();
