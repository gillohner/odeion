// The top search result's name and an item page's artist, album, "All about this song" and version
// names are real links, like song names in lists: Tab reaches them, Enter or a click opens the page
// inside the app, and Ctrl+click opens it in a new tab while this page stays put. So is "Connect
// TIDAL" for something none of your services has (an album page, a Favourites row), to TIDAL's tab.
// An item page's breadcrumb and a song list's album column, too (a middle click also opens a tab).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-item-links.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/item-links-shots');
fs.mkdirSync(shots, { recursive: true });
const WIDTHS = [1280, 1024, 768];

// A library song page with an artist, an album, a link to its page across every source, and a version
const songPage = {
  kind: 'song', id: 'lib-1', title: 'Journey Through Time', source_id: 'library', source: 'Your library',
  uri: fx.SONG, song_uri: fx.SONG, target: { track_id: 1 }, artist: { id: 'lib-11', name: 'Sefa' }, album: { id: 'lib-7', name: 'Journey' }, year: 2020,
  songs: [{ title: 'Journey Through Time', artist: 'Sefa', track_id: 1, uri: 'track:1', duration_ms: 240000 }],
  versions: [{ source: 'library', label: 'Journey Through Time (Live) · Sefa · 2021', page: 'lib-2', id: 2, uri: 'track:2' }],
  albums: [], releases: [], links: [], also_on: [], tags: [], connect: [], open_on: [],
};
// The same song where only the artist's name is known: the name searches for it
const nameOnly = { ...songPage, id: 'lib-3', artist: { name: 'Dr. Peacock' }, album: null, versions: [] };
// The pages the links lead to, so a new tab opened on their address can draw them
const plain = (kind, id, title) => ({ ...songPage, kind, id, title, target: kind === 'album' ? { album_id: 7 } : { artist_id: 11 }, artist: null, album: null, versions: [], song_uri: null });
const fixtures = {
  '/item/song/lib-1': { body: songPage },
  '/item/song/lib-3': { body: nameOnly },
  '/item/album/lib-7': { body: plain('album', 'lib-7', 'Journey') },
  '/item/artist/lib-11': { body: plain('artist', 'lib-11', 'Sefa') },
};
// An album that none of the connected services has: its songs section offers Connect TIDAL
const NOWHERE = 'https://musicbrainz.org/release-group/5b11f4ce-a62d-471e-81fc-a69a8278c7da';
fixtures['/item/album/mb-nowhere'] = { body: { ...plain('album', 'mb-nowhere', 'Nowhere Yet'), source_id: 'musicbrainz', source: 'MusicBrainz', uri: NOWHERE, target: { uri: NOWHERE }, plays_from: null, songs: [], connect: ['tidal'] } };
// Favourites › From other services: a song no connected service has, with the same Connect link in its row
const OTHER = 'https://tidal.com/browse/track/77';
fixtures['/favourites'] = { body: { uris: [OTHER], tracks: [], albums: [], artists: [], other: [OTHER] } };
fixtures['/discover/describe'] = { body: [{ uri: OTHER, page: OTHER, title: 'Far Away Song', artist: 'Someone Else', kind: 'track', site: null, also_on: [], connect: ['tidal'] }] };
const searchHits = [{ kind: 'artist', id: 'lib-11', title: 'Sefa', sources: ['library'] }];

const path0 = (page) => new URL(page.url()).pathname + new URL(page.url()).search;
// The page is marked before a plain click or Enter; a full reload would lose the mark
const mark = (page) => page.evaluate(() => { window.__stayed = true; });
const inApp = async (page, where) => assert.equal(await page.evaluate(() => window.__stayed === true), true, `${where}: the page opens inside the app, without reloading`);
const focused = (page, sel) => page.locator(sel).evaluate((el) => el === document.activeElement);

// Tab from the element before the link: one press lands on it (a link without an address is skipped)
async function tabOnto(page, sel, where) {
  await page.locator(sel).evaluate((el) => {
    const all = [...document.querySelectorAll('a[href], button, input, [tabindex]')].filter((x) => x.tabIndex >= 0 && x.getClientRects().length && !x.disabled);
    const before = all.filter((x) => x !== el && (x.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)).pop();
    (before || document.body).focus();
    // (for a failure's message: what was focused first, and what the page redrew before the key came)
    const name = (a) => (a ? `${a.tagName.toLowerCase()}${a.id ? `#${a.id}` : ''}${typeof a.className === 'string' && a.className.trim() ? `.${a.className.trim().split(/\s+/).join('.')}` : ''}` : 'nothing');
    const seen = { from: name(before), had: document.activeElement === before, redrawn: [] };
    if (window.__tabWatch) window.__tabWatch.disconnect();
    window.__tabWatch = new MutationObserver((recs) => { for (const r of recs) if (r.addedNodes.length || r.removedNodes.length) seen.redrawn.push(name(r.target)); });
    window.__tabWatch.observe(document.body, { childList: true, subtree: true });
    window.__tabSeen = seen; window.__tabName = name;
  });
  await page.keyboard.press('Tab');
  if (await focused(page, sel)) return;
  const got = await page.evaluate(() => { const s = window.__tabSeen || {}; const a = document.activeElement; return `focus is on ${window.__tabName ? window.__tabName(a) : '?'} "${((a && (a.getAttribute('aria-label') || a.textContent)) || '').trim().slice(0, 40)}"; Tab was pressed from ${s.from}${s.had ? '' : ' (which did not take the focus)'}; redrawn meanwhile: ${[...new Set(s.redrawn || [])].slice(0, 8).join(', ') || 'nothing'}`; });
  await page.screenshot({ path: path.join(shots, `tab-missed-${where.replace(/[^a-z0-9]+/gi, '-')}.png`) }).catch(() => {});
  assert.fail(`${where}: Tab reaches ${sel} (${got})`);
}
// Enter on the focused link opens `want` inside the app; Back returns to `from`
async function enterOpens(page, sel, want, from, ready, where) {
  await tabOnto(page, sel, where);
  await mark(page);
  await page.keyboard.press('Enter');
  await page.waitForFunction((w) => location.pathname + location.search === w, want, { timeout: 5000 })
    .catch(() => assert.fail(`${where}: Enter on ${sel} opens ${want} (at ${path0(page)})`));
  await inApp(page, where);
  await page.goBack();
  await page.waitForFunction(([f, r]) => location.pathname + location.search === f && document.querySelector(r), [from, ready]);
}
// Ctrl+click (Cmd on a Mac) opens the address in a new tab; this tab does not navigate
const readyFor = (w) => (w.startsWith('/search') ? '#sresults, #stop' : w.startsWith('/settings/services') ? '.set-tab[aria-selected="true"]' : '#iplay');
async function newTab(run, sel, want, from, where) {
  const opened = run.context.waitForEvent('page', { timeout: 3000 }).catch(() => null);
  await run.page.locator(sel).click({ modifiers: ['ControlOrMeta'] });
  const tab = await opened;
  assert.ok(tab, `${where}: Ctrl+click on ${sel} opens a new tab`);
  // The app has started in the new tab and drawn that page (an address it can't open falls back to Home)
  await tab.waitForFunction(([w, r]) => location.pathname === w && document.querySelector(r), [want, readyFor(want)], { timeout: 7000 }).catch(() => {});
  assert.equal(new URL(tab.url()).pathname, want, `${where}: the new tab shows the same page (${tab.url()})`);
  assert.equal(await tab.locator(readyFor(want)).count() > 0, true, `${where}: the new tab draws ${want}`);
  await tab.close();
  await run.page.waitForTimeout(150);
  assert.equal(path0(run.page), from, `${where}: Ctrl+click leaves this tab where it was`);
}

async function topResult(browser, width) {
  const run = await fx.create(browser, width, { searchHits, fixtures });
  const { page, state } = run;
  const where = `search ${width}`; const from = '/search?q=sefa'; const sel = '[data-sopen="top"]';
  try {
    await fx.go(page, from);
    await page.locator(sel).waitFor();
    assert.equal(await page.locator(sel).getAttribute('href'), '/artist/lib-11', `${where}: the top result's name has its page's address`);
    await tabOnto(page, sel, where);
    if (width === 1280) await page.screenshot({ path: path.join(shots, `search-top-focus-${width}.png`) });
    await enterOpens(page, sel, '/artist/lib-11', from, sel, where);
    // A plain click is still one click to the page, inside the app
    await mark(page);
    await page.locator(sel).click();
    await page.waitForFunction(() => location.pathname === '/artist/lib-11');
    await inApp(page, `${where} click`);
    await page.goBack();
    await page.locator(sel).waitFor();
    await newTab(run, sel, '/artist/lib-11', from, where);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

async function songLinks(browser, width) {
  const run = await fx.create(browser, width, { fixtures });
  const { page, state } = run;
  const where = `song page ${width}`; const from = '/song/lib-1';
  const links = [
    ['#iartist', '/artist/lib-11'],
    ['#ialbum', '/album/lib-7'],
    ['#iglobal', `/song/mb-${fx.SONG.split('/').pop()}`],
    ['[data-vpage="0"]', '/song/lib-2'],
  ];
  try {
    await fx.go(page, from);
    await page.locator('#iartist').waitFor();
    for (const [sel, want] of links) {
      assert.equal(await page.locator(sel).getAttribute('href'), want, `${where}: ${sel} has its page's address`);
    }
    await tabOnto(page, '#iartist', where);
    if (width === 1280) await page.screenshot({ path: path.join(shots, `song-artist-focus-${width}.png`) });
    for (const [sel, want] of links) await enterOpens(page, sel, want, from, sel, `${where} ${sel}`);
    await newTab(run, '#ialbum', '/album/lib-7', from, where);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

// Only the artist's name is known: the name is a link to a search for it, and Enter runs that search
async function nameSearch(browser, width) {
  const run = await fx.create(browser, width, { fixtures });
  const { page, state } = run;
  const where = `artist name ${width}`; const from = '/song/lib-3';
  try {
    await fx.go(page, from);
    await page.locator('#iartistq').waitFor();
    assert.equal(await page.locator('#iartistq').getAttribute('href'), '/search?q=Dr.%20Peacock', `${where}: the name has the search's address`);
    await enterOpens(page, '#iartistq', '/search?q=Dr.%20Peacock', from, '#iartistq', where);
    // The link searches everywhere, as its address says, also after a search was narrowed to Library
    // (inside the app: Enter, Library, Back to this page)
    await mark(page);
    await page.locator('#iartistq').focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-scope-in="library"]').click();
    await page.waitForFunction(() => location.search.includes('in=library'));
    await page.goBack();
    await page.waitForFunction((f) => location.pathname === f && document.querySelector('#iartistq'), from);
    await inApp(page, `${where} Library search and back`);
    await enterOpens(page, '#iartistq', '/search?q=Dr.%20Peacock', from, '#iartistq', `${where} after a Library search`);
    await newTab(run, '#iartistq', '/search', from, where);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

// "Connect TIDAL" for something none of your services has is a real link to Sources: Tab reaches it,
// Enter or a click opens it inside the app, Ctrl+click opens it in a new tab. With one service
// named it opens that service's tab (/sources/tidal), with more ("TIDAL or Spotify") the Sources
// page. In a Favourites row a click on it opens Sources only, not also the row's page; the row's
// Play menu offers the same Connect TIDAL, also to TIDAL's tab.
const EITHER = 'https://musicbrainz.org/release-group/0c4a7a3c-5d44-4b8c-9c6e-3a3c1a1d2e01';
const connectFixtures = {
  ...fixtures,
  '/item/album/mb-either': { body: { ...plain('album', 'mb-either', 'Either Way'), source_id: 'musicbrainz', source: 'MusicBrainz', uri: EITHER, target: { uri: EITHER }, plays_from: null, songs: [], connect: ['tidal', 'spotify'] } },
  '/sources': { body: [
    { id: 'tidal', name: 'TIDAL', description: '', status: 'ready', enabled: true },
    { id: 'spotify', name: 'Spotify', description: '', status: 'ready', enabled: true },
  ] },
  '/discover/play': { body: { uri: OTHER, plays_from: null, items: [], track_ids: [], connect: ['tidal'], reason: 'Not on your connected services' } },
};
// On Settings, the tab that is open
const openTab = (page) => page.locator('.set-tab[aria-selected="true"]').getAttribute('id');
async function connectLinks(browser, width) {
  const run = await fx.create(browser, width, { fixtures: connectFixtures });
  const { page, state } = run;
  try {
    // A clickable row is reachable by keyboard in the step it is drawn in (it was a frame later, and
    // Tab pressed in that frame went past it): looked at as each row arrives, after the page's own
    // observers have run
    await page.addInitScript(() => { window.__lateRows = []; document.addEventListener('DOMContentLoaded', () => { new MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) { if (n.nodeType !== 1) continue; for (const el of [n, ...n.querySelectorAll('.clickable')]) if (el.matches('.clickable:not(button):not(a)') && el.tabIndex < 0) window.__lateRows.push(el.className); } }).observe(document.body, { childList: true, subtree: true }); }); });
    for (const [from, box, label, want, where] of [
      ['/album/mb-nowhere', '#isongs', 'Connect TIDAL', '/settings/services?source=tidal', `album page Connect ${width}`],
      ['/favourites', '#favother', 'Connect TIDAL', '/settings/services?source=tidal', `Bookmarks row Connect ${width}`],
      ['/album/mb-either', '#isongs', 'Connect TIDAL or Spotify', '/settings/services', `album page Connect two ${width}`],
    ]) {
      const linkHref = want.startsWith('/settings/services?source=') ? `/sources/${want.split('source=')[1]}` : '/sources';
      const sel = `${box} a[href="${linkHref}"]`;
      const wantPath = want.split('?')[0];
      await fx.go(page, from);
      await page.locator(box).getByText(label).waitFor();
      const link = page.locator(box).getByText(label);
      assert.equal(await link.count(), 1, `${where}: the ${label} link is shown`);
      assert.equal(await link.getAttribute('href'), linkHref, `${where}: ${label} has the address ${linkHref}`);
      assert.deepEqual(await page.evaluate(() => window.__lateRows), [], `${where}: every clickable row could be reached by keyboard when it was drawn`);
      await tabOnto(page, sel, where);
      if (width === 1280) await page.screenshot({ path: path.join(shots, `connect-focus-${from.split('/').pop()}-${width}.png`) });
      await enterOpens(page, sel, want, from, sel, where);
      await mark(page);
      await page.locator(sel).click();
      await page.waitForFunction((w) => location.pathname + location.search === w && document.querySelector('.set-tab[aria-selected="true"]'), want);
      await inApp(page, `${where} click`);
      if (want.includes('source=tidal')) {
        assert.equal(await openTab(page), 'settab-services', `${where}: Music services opens`);
        assert.equal(await page.locator('#servicesbox details[data-svc="tidal"]').evaluate((d) => d.open), true, `${where}: TIDAL is expanded`);
        if (width === 1280 && box === '#isongs') await page.screenshot({ path: path.join(shots, `connect-opens-tidal-${width}.png`) });
      }
      await page.goBack();
      await page.waitForFunction((f) => location.pathname === f, from);
      await page.locator(sel).waitFor();
      await newTab(run, sel, wantPath, from, where);
    }
    // The Favourites row's Play, for a song no connected service has: its menu's Connect TIDAL opens Music services at TIDAL
    await fx.go(page, '/favourites');
    await page.locator('#favother [data-dplay]').first().click();
    const item = page.locator('.pop-item', { hasText: 'Connect TIDAL' });
    await item.waitFor();
    await mark(page);
    await item.click();
    await page.waitForFunction(() => location.pathname + location.search === '/settings/services?source=tidal' && document.querySelector('.set-tab[aria-selected="true"]'))
      .catch(() => assert.fail(`Play menu Connect ${width}: opens /settings/services?source=tidal (at ${path0(page)})`));
    await inApp(page, `Play menu Connect ${width}`);
    assert.equal(await openTab(page), 'settab-services', `Play menu Connect ${width}: Music services opens`);
    assert.equal(await page.locator('#servicesbox details[data-svc="tidal"]').evaluate((d) => d.open), true, `Play menu Connect ${width}: TIDAL is expanded`);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `Connect ${width}: no page errors`);
  } finally { await run.context.close(); }
}

// An address that names a service this node doesn't list (an old link or bookmark, /sources/deezer)
// opens Music services and the address becomes plain /settings/services, as the page shown is: a reload stays there
// and a copied link doesn't name it. A listed service keeps its address even when it is turned off,
// and so does any address while the list of services can't be loaded (it may just be slow).
const offFixtures = { ...connectFixtures, '/sources': { body: [...connectFixtures['/sources'].body, { id: 'qobuz', name: 'Qobuz', description: '', status: 'ready', enabled: false }] } };
const sourcesDrawn = (page, want) => page.waitForFunction((w) => document.querySelector('#servicesbox #svc-list, #servicesbox [data-failed]') && location.pathname + location.search === w, want, { timeout: 5000 })
  .then(() => true, () => false);
async function unknownSource(browser, width, mobile) {
  const where = `unknown service ${width}`;
  let run = await fx.create(browser, width, { fixtures: offFixtures, mobile });
  try {
    const { page, state } = run;
    await fx.go(page, '/album/mb-nowhere');
    await page.locator('#isongs').getByText('Connect TIDAL').waitFor();
    await fx.go(page, '/sources/deezer');
    assert.ok(await sourcesDrawn(page, '/settings/services'), `${where}: /sources/deezer becomes /settings/services (at ${path0(page)})`);
    assert.deepEqual(await page.evaluate(() => [history.state && history.state.v, history.state && history.state.arg, history.length]), ['settings', 'services', 3], `${where}: the same history entry (no new one), Music services, names no service`);
    assert.equal(await page.locator('#servicesbox details[data-svc][open]').count(), 0, `${where}: no unknown service expanded`);
    if (width === 1280 || mobile) await page.screenshot({ path: path.join(shots, `unknown-source-${width}.png`) });
    await page.reload();
    assert.ok(await sourcesDrawn(page, '/settings/services'), `${where}: a reload stays on /settings/services (at ${path0(page)})`);
    // Back goes to the page before (no extra entry was pushed), not to the address with the unknown service
    await page.goBack();
    await page.waitForFunction(() => location.pathname === '/album/mb-nowhere' && document.querySelector('#isongs'))
      .catch(() => assert.fail(`${where}: Back returns to the album (at ${path0(page)})`));
    // A listed service that is turned off keeps its address and expands its details
    await fx.go(page, '/sources/qobuz');
    assert.ok(await sourcesDrawn(page, '/settings/services?source=qobuz'), `${where}: /sources/qobuz (turned off) opens /settings/services?source=qobuz (at ${path0(page)})`);
    assert.equal(await page.locator('#servicesbox details[data-svc="qobuz"]').evaluate((d) => d.open), true, `${where}: Qobuz is expanded`);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
  // The list of services doesn't load: the address is kept
  run = await fx.create(browser, width, { fixtures: { ...offFixtures, '/sources': { status: 500, body: { error: 'busy' } } }, mobile });
  try {
    await fx.go(run.page, '/sources/tidal');
    await run.page.locator('#servicesbox [data-failed]').waitFor();
    assert.equal(path0(run.page), '/settings/services?source=tidal', `${where}: with no list of services the address is kept`);
    assert.deepEqual(run.state.errors, [], `${where}: no page errors without the list`);
  } finally { await run.context.close(); }
}

// An item page's breadcrumb (Sefa › Journey › the song) and a song list's album column are real
// links too: Enter or a click opens the page inside the app, Ctrl+click or a middle click opens it
// in a new tab while this page stays put (they were buttons: neither opened a tab). A crumb that
// stands in for Back still goes back on a plain click.
const crumbFixtures = { ...fixtures, '/item/album/lib-7': { body: { ...plain('album', 'lib-7', 'Journey'), songs: [{ ...songPage.songs[0], id: 'lib-1' }] } } };
async function crumbLinks(browser, width) {
  const run = await fx.create(browser, width, { fixtures: crumbFixtures });
  const { page, state } = run;
  const where = `breadcrumb ${width}`; const from = '/song/lib-1';
  const crumbs = [['.crumbs [data-crumb-kind="artist"]', '/artist/lib-11'], ['.crumbs [data-crumb-kind="album"]', '/album/lib-7']];
  try {
    await fx.go(page, from);
    await page.locator(crumbs[1][0]).waitFor();
    for (const [sel, want] of crumbs) {
      assert.equal(await page.locator(sel).evaluate((el) => el.tagName), 'A', `${where}: ${sel} is a link`);
      assert.equal(await page.locator(sel).getAttribute('href'), want, `${where}: ${sel} has its page's address`);
      await enterOpens(page, sel, want, from, sel, `${where} ${sel}`);
      await newTab(run, sel, want, from, `${where} ${sel}`);
    }
    if (width === 1280) await page.screenshot({ path: path.join(shots, `crumbs-${width}.png`) });
    // Opened from its album, the album's crumb stands in for Back: a plain click goes back (the song
    // is still forward), Ctrl+click opens the album in a new tab and this page stays
    await fx.go(page, '/album/lib-7');
    await page.locator('[data-ssong="0"]').click();
    await page.waitForFunction((f) => location.pathname === f && document.querySelector('.crumbs [data-crumb-kind="album"]'), from);
    const crumb = crumbs[1][0];
    assert.equal(await page.locator(crumb).getAttribute('data-as-back'), '1', `${where}: the album's crumb stands in for Back`);
    await newTab(run, crumb, '/album/lib-7', from, `${where} as Back`);
    await mark(page);
    await page.locator(crumb).click();
    await page.waitForFunction(() => location.pathname === '/album/lib-7' && document.querySelector('#iplay'));
    await inApp(page, `${where} as Back`);
    await page.goForward();
    await page.waitForFunction((f) => location.pathname === f, from, { timeout: 5000 })
      .catch(() => assert.fail(`${where}: the crumb went back, so Forward returns to the song (at ${path0(page)})`));
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}
// Songs: the album a row shows (its own column from 900 px, in the artist line below) is a link;
// right-click there opens the row's menu, as on the song's name
async function albumColumn(browser, width) {
  const run = await fx.create(browser, width, { fixtures });
  const { page, state } = run;
  const where = `Songs album ${width}`; const from = '/tracks'; const want = '/album/lib-7';
  const sel = width > 900 ? '#main .track .album-col [data-act="album"]' : '#main .track .by-album [data-act="album"]';
  try {
    await fx.go(page, from);
    await page.locator(sel).first().waitFor();
    const shown = await page.locator('#main .track').first().evaluate((r) => [...r.querySelectorAll('[data-act="album"]')].filter((a) => a.getClientRects().length).map((a) => [a.tagName, a.getAttribute('href'), a.tabIndex]));
    assert.deepEqual(shown, [['A', want, 0]], `${where}: the row shows one album, a link with its address that Tab reaches`);
    await enterOpens(page, sel, want, from, sel, where);
    await mark(page);
    await page.locator(sel).first().click();
    await page.waitForFunction((w) => location.pathname === w && document.querySelector('#iplay'), want);
    await inApp(page, `${where} click`);
    await page.goBack();
    await page.locator(sel).first().waitFor();
    await newTab(run, `${sel} >> nth=0`, want, from, where);
    // A middle click opens it in a new tab as well
    const opened = run.context.waitForEvent('page', { timeout: 3000 }).catch(() => null);
    await page.locator(sel).first().click({ button: 'middle' });
    const tab = await opened;
    assert.ok(tab, `${where}: a middle click opens a new tab`);
    await tab.waitForURL((u) => u.pathname === want, { timeout: 7000 }).catch(() => {});
    assert.equal(new URL(tab.url()).pathname, want, `${where}: the middle click's tab shows the album (${tab.url()})`);
    await tab.close();
    assert.equal(path0(page), from, `${where}: a middle click leaves this tab where it was`);
    // Right-click on it is still the row's menu, as on the song's name (not the browser's link menu)
    await page.locator(sel).first().click({ button: 'right' });
    await page.locator('.popover.menu:not([hidden])').waitFor({ timeout: 3000 }).catch(() => assert.fail(`${where}: right-click on the album opens the row's menu`));
    await page.keyboard.press('Escape');
    await page.locator('.popover.menu').waitFor({ state: 'hidden' });
    if (width === 1280) await page.screenshot({ path: path.join(shots, `songs-album-${width}.png`) });
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

// Songs drawn in the phone shell, then the window widens past 900 px without a redraw: the album
// column's link is in the Tab order again, as the song's name is
async function albumColumnWidened(browser) {
  const run = await fx.create(browser, 390, { fixtures });
  const { page, state } = run;
  const where = 'Songs album 390 → 1280'; const sel = '#main .track .album-col [data-act="album"]';
  try {
    await fx.go(page, '/tracks');
    await page.locator(sel).first().waitFor({ state: 'attached' });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.shell), 'phone', `${where}: drawn in the phone shell`);
    assert.equal(await page.locator(sel).first().getAttribute('tabindex'), '-1', `${where}: drawn in the phone shell, the album link is out of the Tab order`);
    await page.locator(sel).first().evaluate((a) => { a.closest('.track').dataset.drawnAtPhone = '1'; });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop');
    await page.locator(sel).first().waitFor();
    assert.equal(await page.locator(sel).first().evaluate((a) => a.closest('.track').dataset.drawnAtPhone), '1', `${where}: the list was not redrawn (the check needs the phone-drawn row)`);
    assert.equal(await page.locator(sel).first().getAttribute('tabindex'), null, `${where}: the album link has no tabindex left from the phone shell`);
    await tabOnto(page, `${sel} >> nth=0`, where);
    await page.screenshot({ path: path.join(shots, 'songs-album-widened-1280.png') });
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

async function concertAndSourceMore(browser, width) {
  const artistExtra = {
    related: [], similar: [], collections: null,
    concerts: [{ title: 'Live at Paradiso', description: 'Amsterdam', site: 'ra.co', page: 'https://ra.co/events/99' }],
  };
  const songUnhealthy = {
    ...songPage, id: 'lib-1',
    link: 'https://example.com/song-1',
    also_on: [{ source: 'bandcamp', label: 'Bandcamp', page: null, url: null, uri: null }],
  };
  const run = await fx.create(browser, width, {
    fixtures: {
      ...fixtures,
      '/item/artist/lib-11': { body: plain('artist', 'lib-11', 'Sefa') },
      '/item/artist/lib-11/extras': { body: artistExtra },
      '/item/song/lib-1': { body: songUnhealthy },
      '/play-order': { body: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] } },
    },
  });
  const { page, state } = run;
  const where = `concert & srcmore ${width}`;
  try {
    await page.addInitScript(() => {
      window.__openedUrls = [];
      window.open = (u) => { window.__openedUrls.push(u); return null; };
    });
    await fx.go(page, '/artist/lib-11');
    const row = page.locator('[data-iconcert="0"]');
    await row.waitFor();
    const attrs = await row.evaluate((el) => ({ tabIndex: el.tabIndex, role: el.getAttribute('role') }));
    assert.deepEqual(attrs, { tabIndex: 0, role: 'link' }, `${where}: concert row has role="link" and tabindex="0"`);
    await tabOnto(page, '[data-iconcert="0"]', where);
    await page.keyboard.press('Enter');
    const opened = await page.evaluate(() => window.__openedUrls);
    assert.deepEqual(opened, ['https://ra.co/events/99'], `${where}: Enter on concert row opens concert URL`);

    await fx.go(page, '/song/lib-1');
    const smore = page.locator('[data-srcmore]');
    await smore.waitFor();
    await smore.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('[data-srcmore]'), null, { timeout: 3000 });
    const afterFocus = await page.evaluate(() => {
      const a = document.activeElement;
      return { id: a && a.id, isBody: !a || a === document.body, inMain: !!(document.querySelector('#main')?.contains(a)) };
    });
    assert.equal(afterFocus.isBody, false, `${where}: expanding more sources without inner links does not drop focus to body`);
    assert.equal(afterFocus.id, 'iglobal', `${where}: expanding more sources moves focus forward to #iglobal instead of backwards (${JSON.stringify(afterFocus)})`);

    await fx.go(page, '/song/lib-1');
    await smore.waitFor();
    const restHiddenBefore = await page.locator('#ialso .srcrest').evaluate((el) => el.hidden);
    assert.equal(restHiddenBefore, true, `${where}: extra sources start hidden before mouse click`);
    await smore.click();
    await page.waitForFunction(() => !document.querySelector('[data-srcmore]'), null, { timeout: 3000 });
    const restAfterClick = await page.locator('#ialso .srcrest').evaluate((el) => ({ hidden: el.hidden, text: el.textContent.trim() }));
    assert.equal(restAfterClick.hidden, false, `${where}: mouse click on more reveals .srcrest`);
    assert.match(restAfterClick.text, /Bandcamp/, `${where}: mouse click reveals Bandcamp in .srcrest`);

    // When #iglobal is absent and #iplay is disabled (unavailable), focus lands on #izone instead of skipping to #imore
    await page.route('**/v1/item/song/lib-1', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...songUnhealthy, song_uri: null, link: null, unavailable: 'Not available' }),
    }));
    await fx.go(page, '/song/lib-1');
    await smore.waitFor();
    await smore.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('[data-srcmore]'), null, { timeout: 3000 });
    const unavailFocus = await page.evaluate(() => document.activeElement?.id || '');
    assert.equal(unavailFocus, 'izone', `${where}: unavailable song moves focus forward to #izone instead of skipping to #imore (${unavailFocus})`);
    assert.equal(await page.locator('.stickyhead').count(), 0, `${where}: unavailable song renders no sticky Play bar`);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0; let passed = 0;
  const run = async (label, fn) => {
    try { await fn(); passed++; console.log(`PASS ${label}`); }
    catch (e) { failed++; console.log(`FAIL ${label}: ${e.message.split('\n')[0]}`); }
  };
  try {
    for (const width of WIDTHS) {
      await run(`${width}: top search result`, () => topResult(browser, width));
      await run(`${width}: song page links`, () => songLinks(browser, width));
      await run(`${width}: artist name search`, () => nameSearch(browser, width));
      await run(`${width}: Connect a service`, () => connectLinks(browser, width));
      await run(`${width}: unknown service address`, () => unknownSource(browser, width, false));
      await run(`${width}: breadcrumb links`, () => crumbLinks(browser, width));
      await run(`${width}: Songs album link`, () => albumColumn(browser, width));
      await run(`${width}: concert row & more sources focus`, () => concertAndSourceMore(browser, width));
    }
    await run('390 → 1280: Songs album link after widening', () => albumColumnWidened(browser));
    for (const width of [360, 412]) await run(`${width} phone: unknown service address`, () => unknownSource(browser, width, true));
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
