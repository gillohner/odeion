// Bookmarks › Albums and Artists right-click / keyboard context menus (Add/Remove from Bookmarks,
// plus focus preservation across Bookmarks and Library › Albums Bookmarks filter redraws) and
// single-target Tag dialog empty wording when no tag suggestions exist.
// Real candidate assets, isolated API fixtures; no node or network required.
//   node tools/ui-bookmarks-card-menu-and-tag-empty.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'bookmarks-card-menu-and-tag-empty-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000, label = 'condition') => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await wait(40);
  }
};

const MB_ALBUM_10 = '10101010-1010-1010-1010-101010101010';
const MB_ALBUM_11 = '11111111-1111-1111-1111-111111111111';
const MB_RG_11 = '12121212-1212-1212-1212-121212121212';
const MB_ARTIST_20 = '20202020-2020-2020-2020-202020202020';
const MB_ARTIST_21 = '21212121-2121-2121-2121-212121212121';
const PK1 = 'pk' + 'a'.repeat(50);

const ALL_ALBUMS = [
  { id: 10, title: 'First Album', album_artist: 'Sefa', year: 2024, release_mbid: MB_ALBUM_10 },
  { id: 11, title: 'Second Album', album_artist: 'Dr. Peacock', year: 2023, release_mbid: MB_ALBUM_11, release_group_mbid: MB_RG_11 },
  { id: 12, title: 'Third Album', album_artist: 'Other', year: 2022, release_mbid: null },
];
const ALL_ARTISTS = [
  { id: 20, name: 'Sefa', mbid: MB_ARTIST_20, albums: 1, tracks: 4 },
  { id: 21, name: 'Dr. Peacock', mbid: MB_ARTIST_21, albums: 1, tracks: 2 },
  { id: 22, name: 'Unbookmarked Artist', mbid: null, albums: 1, tracks: 1 },
];

const openMenuLabels = async (page) => {
  await until(() => page.evaluate(() => {
    const m = document.querySelector('.popover.menu:not([hidden])');
    return !!m && m.getClientRects().length > 0;
  }), 5000, 'popover menu open');
  return page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts();
};

const closeMenuEsc = async (page) => {
  await page.keyboard.press('Escape');
  await until(() => page.evaluate(() => !document.querySelector('.popover.menu:not([hidden])')), 5000, 'popover menu closed');
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { width: 1280, mobile: false, touch: false },
      { width: 768, mobile: false, touch: false },
      { width: 412, mobile: true, touch: true },
      { width: 360, mobile: true, touch: true },
    ]) {
      const T = `${cfg.width}${cfg.mobile ? ' phone' : ''}:`;
      let favAlbumIds = new Set([10, 11]);
      let favRgUris = new Set();
      let favArtistIds = new Set([20, 21]);
      let failFavOnce = false;
      let tagsCan = true;
      let phoneModeFlag = false;
      let suggBody = { tags: [], suggested: [] };
      let tagList = [];
      let delaySugg = null;
      const deletedReqs = [];
      const putReqs = [];

      const buildFavBody = () => {
        const albums = ALL_ALBUMS.filter((a) => favAlbumIds.has(a.id));
        const artists = ALL_ARTISTS.filter((a) => favArtistIds.has(a.id));
        const uris = [
          ...albums.map((a) => (a.release_mbid ? `https://musicbrainz.org/release/${a.release_mbid}` : `album:${a.id}`)),
          ...favRgUris,
          ...artists.map((a) => (a.mbid ? `https://musicbrainz.org/artist/${a.mbid}` : `artist:${a.id}`)),
        ];
        return { uris, albums, artists, tracks: [], other: [] };
      };

      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: cfg.mobile,
        touch: cfg.touch,
        role: 'owner',
        tracks: [fx.track],
        collections: [fx.summary],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1 } },
          '/library/albums': { body: ALL_ALBUMS },
          '/library/albums/10/tracks': { body: { album: ALL_ALBUMS[0], tracks: [fx.track] } },
          '/library/albums/formats': { body: [] },
          '/library/artists': { body: ALL_ARTISTS },
          '/library/stats': { body: { tracks: 1, albums: 3, artists: 3 } },
          '/favourites': { body: buildFavBody() },
          '/bookmarks': { body: buildFavBody() },
          '/tags/suggestions': { body: suggBody },
          '/tags': { body: { tags: tagList } },
        },
      });

      let ws = null;
      await context.routeWebSocket(/\/v1\/events/, (w) => {
        ws = w;
        w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); });
        w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
      });

      await page.route('**/v1/**', async (route, req) => {
        const u = new URL(req.url());
        const p = u.pathname.replace(/^\/v1/, '');
        if (p === '/info' && req.method() === 'GET') {
          if (tagsCan && !phoneModeFlag) return route.fallback();
          const caps = tagsCan
            ? ['library', 'library-admin', 'sources', 'bookmarks', 'collections', 'pubky', 'discover', 'tags']
            : ['library', 'library-admin', 'sources', 'bookmarks', 'collections', 'pubky', 'discover'];
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: phoneModeFlag ? 'Phone' : 'Fixture node', ...(phoneModeFlag ? { mode: 'phone' } : {}), capabilities: caps, library: { tracks: 1, albums: 3, artists: 3, files: 1, missing_files: 0 } }) });
        }
        if ((p === '/favourites' || p === '/bookmarks') && req.method() === 'GET') {
          if (failFavOnce) {
            failFavOnce = false;
            return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'temporary failure' }) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(buildFavBody()) });
        }
        if ((p === '/favourites' || p === '/bookmarks') && req.method() === 'PUT') {
          const body = JSON.parse(req.postData() || '{}');
          putReqs.push(body);
          if (body.album_id != null) favAlbumIds.add(Number(body.album_id));
          if (body.artist_id != null) favArtistIds.add(Number(body.artist_id));
          if (body.uri != null && body.uri === `https://musicbrainz.org/release-group/${MB_RG_11}`) favRgUris.add(body.uri);
          const outUri = body.uri || (body.album_id != null ? `album:${body.album_id}` : `artist:${body.artist_id}`);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: outUri }) });
        }
        if ((p === '/favourites' || p === '/bookmarks') && req.method() === 'DELETE') {
          const aid = u.searchParams.get('album_id');
          const arid = u.searchParams.get('artist_id');
          const uri = u.searchParams.get('uri');
          deletedReqs.push({ album_id: aid, artist_id: arid, uri });
          if (aid != null) favAlbumIds.delete(Number(aid));
          if (arid != null) favArtistIds.delete(Number(arid));
          if (uri != null) favRgUris.delete(uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        if (p === '/tags/suggestions' && req.method() === 'GET') {
          if (delaySugg) await delaySugg;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(suggBody) });
        }
        if (p === '/tags' && req.method() === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: tagList }) });
        }
        if (p === '/tags' && req.method() === 'DELETE') {
          const lbl = u.searchParams.get('label');
          tagList = tagList.filter((t) => t.label !== lbl);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, label: lbl, tagged: false }) });
        }
        return route.fallback();
      });

      try {
        // 1. Bookmarks › Albums & Artists: right-click menu offers Remove from Bookmarks
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favalbums [data-album="10"]');
        await page.waitForSelector('#favartists [data-artist="20"]');
        await fx.cleanCopy(page);

        await page.locator('#favalbums [data-album="10"]').dispatchEvent('contextmenu');
        const albLabels = await openMenuLabels(page);
        check(
          albLabels.includes('Go to album') && albLabels.includes('Add to collection…') && albLabels.includes('Remove from Bookmarks') && albLabels.includes('Tag…'),
          `${T} #favalbums context menu shows Go to album, Add to collection…, Remove from Bookmarks, Tag… (${JSON.stringify(albLabels)})`
        );
        if (cfg.width === 1280) await page.screenshot({ path: path.join(SHOTS, 'after-favalbums-menu-1280.png') });
        await closeMenuEsc(page);

        await page.locator('#favartists [data-artist="20"]').dispatchEvent('contextmenu');
        const artLabels = await openMenuLabels(page);
        check(
          artLabels.includes('Go to artist') && artLabels.includes('Remove from Bookmarks') && artLabels.includes('Tag…'),
          `${T} #favartists context menu shows Go to artist, Remove from Bookmarks, Tag… (${JSON.stringify(artLabels)})`
        );
        await closeMenuEsc(page);

        // 2. Desktop keyboard (Shift+F10) removal keeps focus across redraws from album -> next album -> artist -> next artist -> empty state
        const pickMenuKey = async (label) => {
          const labels = await openMenuLabels(page);
          const idx = labels.indexOf(label);
          if (idx < 0) throw new Error(`Menu item not found: ${label} in ${JSON.stringify(labels)}`);
          // Menu opens focused on item 0 when opened from keyboard; ArrowDown to target item and press Enter
          for (let i = 0; i < idx; i++) await page.keyboard.press('ArrowDown');
          await page.keyboard.press('Enter');
        };
        if (!cfg.mobile) {
          await page.locator('#favalbums [data-album="10"]').focus();
          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Remove from Bookmarks');
          await until(() => page.evaluate(() => !document.querySelector('#favalbums [data-album="10"]')), 5000, 'album 10 removed');
          const focusAfterAlb10 = await until(() => page.evaluate(() => document.activeElement?.dataset?.album || null), 5000, 'focus on album 11');
          check(focusAfterAlb10 === '11', `${T} removing first album moves focus to album 11 (${focusAfterAlb10})`);

          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Remove from Bookmarks');
          await until(() => page.evaluate(() => !document.querySelector('#favalbums')), 5000, '#favalbums gone');
          const focusAfterLastAlb = await until(() => page.evaluate(() => document.activeElement?.dataset?.artist || null), 5000, 'focus on artist 20');
          check(focusAfterLastAlb === '20', `${T} removing last album moves focus to artist 20 (${focusAfterLastAlb})`);

          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Remove from Bookmarks');
          await until(() => page.evaluate(() => !document.querySelector('#favartists [data-artist="20"]')), 5000, 'artist 20 removed');
          const focusAfterArt20 = await until(() => page.evaluate(() => document.activeElement?.dataset?.artist || null), 5000, 'focus on artist 21');
          check(focusAfterArt20 === '21', `${T} removing first artist moves focus to artist 21 (${focusAfterArt20})`);

          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Remove from Bookmarks');
          await until(() => page.evaluate(() => !document.querySelector('#favartists')), 5000, '#favartists gone');
          const focusAfterLastArt = await until(() => page.evaluate(() => document.activeElement?.closest('.empty') ? 'empty' : null), 5000, 'focus on empty state button');
          check(focusAfterLastArt === 'empty', `${T} removing last artist moves focus to empty state button`);
        } else {
          // On phone widths, verify tapping Remove from Bookmarks works in 1 sheet tap and cleans the section
          await page.locator('#favalbums [data-album="10"]').dispatchEvent('contextmenu');
          await openMenuLabels(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
          await until(() => page.evaluate(() => !document.querySelector('#favalbums [data-album="10"]')), 5000, 'phone album 10 removed');
          await page.locator('#favartists [data-artist="20"]').dispatchEvent('contextmenu');
          await openMenuLabels(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
          await until(() => page.evaluate(() => !document.querySelector('#favartists [data-artist="20"]')), 5000, 'phone artist 20 removed');
          check(deletedReqs.some((d) => d.album_id === '10') && deletedReqs.some((d) => d.artist_id === '20'), `${T} phone sheet Remove from Bookmarks sends album and artist DELETE`);
        }

        // 3. Library › Albums: Bookmarks toggle works with release_mbid & release_group_mbid matching and Bookmarks chip active
        favAlbumIds = new Set([10]);
        favRgUris = new Set([`https://musicbrainz.org/release-group/${MB_RG_11}`]);
        failFavOnce = true;
        await fx.go(page, '/albums');
        await page.waitForSelector('#albumgrid [data-album="12"]');
        await page.locator('#albumgrid [data-album="12"]').dispatchEvent('contextmenu');
        const libAlb12Labels = await openMenuLabels(page);
        check(libAlb12Labels.includes('Add to Bookmarks'), `${T} Library › Albums shows Add to Bookmarks for unbookmarked album`);
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to Bookmarks' }).click();
        await until(() => putReqs.some((r) => r.album_id === 12), 5000, 'PUT /favourites album 12');

        await page.locator('#albumgrid [data-album="10"]').dispatchEvent('contextmenu');
        const libAlb10Labels = await openMenuLabels(page);
        check(libAlb10Labels.includes('Remove from Bookmarks'), `${T} Library › Albums recognises release_mbid bookmark and shows Remove from Bookmarks`);
        await closeMenuEsc(page);

        await page.locator('#albumgrid [data-album="11"]').dispatchEvent('contextmenu');
        const libAlb11Labels = await openMenuLabels(page);
        check(libAlb11Labels.includes('Remove from Bookmarks'), `${T} Library › Albums recognises release_group_mbid bookmark after initial favLoad failure`);
        await closeMenuEsc(page);

        // Turn on Bookmarks filter chip on Library › Albums and remove album 10 and release-group album 11: grid updates cleanly
        await page.click('[data-lfav]');
        await until(() => page.evaluate(() => document.querySelectorAll('#albumgrid [data-album]').length === 3), 5000, 'Bookmarks chip shows 3 albums');
        await page.locator('#albumgrid [data-album="10"]').dispatchEvent('contextmenu');
        await openMenuLabels(page);
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(() => page.evaluate(() => !document.querySelector('#albumgrid [data-album="10"]') && !!document.querySelector('#albumgrid [data-album="11"]')), 5000, 'filtered album 10 removed');
        await page.locator('#albumgrid [data-album="11"]').dispatchEvent('contextmenu');
        await openMenuLabels(page);
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        await until(() => page.evaluate(() => !document.querySelector('#albumgrid [data-album="11"]') && !!document.querySelector('#albumgrid [data-album="12"]')), 5000, 'filtered release-group album 11 removed');
        check(deletedReqs.some((d) => d.uri === `https://musicbrainz.org/release-group/${MB_RG_11}`), `${T} removing release-group-bookmarked album sends DELETE ?uri=release-group and updates #albumgrid`);

        // 3b. Library › Albums: context menu Add to collection… adds the album's songs and returns keyboard focus to the replaced tile across a live grid redraw
        await page.click('[data-lfav]');
        await page.waitForSelector('#albumgrid [data-album="10"]');
        const addHitCount = state.hits.filter((h) => h.m === 'POST' && h.v === '/playlists/c1/items').length;
        if (!cfg.mobile) {
          await page.locator('#albumgrid [data-album="10"]').focus();
          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Add to collection…');
        } else {
          await page.locator('#albumgrid [data-album="10"]').dispatchEvent('contextmenu');
          await openMenuLabels(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }).click();
        }
        await page.waitForSelector('dialog[open] [data-ppi="0"]');
        if (!cfg.mobile && ws) {
          await page.evaluate(() => { window.__oldAlb10 = document.querySelector('#albumgrid [data-album="10"]'); });
          ws.send(JSON.stringify({ type: 'library_changed', seq: 1, rev: 1 }));
          await until(() => page.evaluate(() => window.__oldAlb10 && !window.__oldAlb10.isConnected && !!document.querySelector('#albumgrid [data-album="10"]')), 5000, 'albumgrid redrawn while picker open');
          await page.locator('dialog[open] [data-ppi="0"]').focus();
          await page.keyboard.press('Enter');
        } else {
          await page.locator('dialog[open] [data-ppi="0"]').click();
        }
        await until(() => page.evaluate(() => !document.querySelector('dialog[open]')), 5000, 'collection picker closed');
        const albAddHit = await until(() => state.hits.slice(addHitCount).find((h) => h.m === 'POST' && h.v === '/playlists/c1/items'), 5000, 'POST /playlists/c1/items');
        check(albAddHit && JSON.parse(albAddHit.body).track_ids?.join(',') === '1', `${T} Library › Albums Add to collection… sends track_ids [1] (${albAddHit && albAddHit.body})`);
        if (!cfg.mobile) {
          const focusAfterCol = await until(() => page.evaluate(() => document.activeElement?.dataset?.album || null), 5000, 'focus returned to album 10');
          check(focusAfterCol === '10', `${T} keyboard Add to collection… returns focus to redrawn #albumgrid [data-album="10"] (${focusAfterCol})`);
          // Also cancel the picker with Escape after a grid redraw while dialog is open
          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Add to collection…');
          await page.waitForSelector('dialog[open] [data-ppi="0"]');
          if (ws) {
            await page.evaluate(() => { window.__oldAlb10Esc = document.querySelector('#albumgrid [data-album="10"]'); });
            await page.waitForTimeout(1100);
            ws.send(JSON.stringify({ type: 'library_changed', seq: 2, rev: 2 }));
            await until(() => page.evaluate(() => window.__oldAlb10Esc && !window.__oldAlb10Esc.isConnected && !!document.querySelector('#albumgrid [data-album="10"]')), 5000, 'albumgrid redrawn before Escape cancel');
          }
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog[open]')), 5000, 'collection picker closed on Escape');
          const focusAfterEsc = await until(() => page.evaluate(() => document.activeElement?.dataset?.album || null), 5000, 'focus returned to album 10 after Escape');
          check(focusAfterEsc === '10', `${T} Escape on collection picker after redraw returns focus to #albumgrid [data-album="10"] (${focusAfterEsc})`);
        }

        // Reset albums list pref for subsequent viewport runs
        await page.evaluate(() => localStorage.removeItem('pm.list.albums'));

        // 4. Library › Artists: context menu still opens for Bookmarks even when tags capability is off
        tagsCan = false;
        favArtistIds = new Set([]);
        await fx.go(page, '/artists');
        await page.waitForSelector('#artistlist [data-artist="22"]');
        await page.locator('#artistlist [data-artist="22"]').dispatchEvent('contextmenu');
        const noTagArtLabels = await openMenuLabels(page);
        check(
          noTagArtLabels.includes('Go to artist') && noTagArtLabels.includes('Add to Bookmarks') && !noTagArtLabels.includes('Tag…'),
          `${T} Library › Artists opens menu without tags capability (${JSON.stringify(noTagArtLabels)})`
        );
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to Bookmarks' }).click();
        await until(() => putReqs.some((r) => r.artist_id === 22), 5000, 'PUT /favourites artist 22');
        await until(() => page.evaluate(() => /Added to Bookmarks/.test(document.querySelector('#toast')?.textContent || '')), 5000, 'Added to Bookmarks toast');
        tagsCan = true;

        // 5. Single-target Tag dialog: omit "Pick one below or type your own." when #tdsugg is empty
        suggBody = { tags: [], suggested: [] };
        tagList = [];
        let relSugg;
        delaySugg = new Promise((r) => { relSugg = r; });
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#imore');
        await page.click('#imore');
        await openMenuLabels(page);
        const suggLanded = page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/tags/suggestions', { timeout: 5000 });
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Tag' }).click();
        await until(() => page.evaluate(() => {
          const b = document.querySelector('.tagdialog #tdbody');
          return !!b && /No tags on this yet/.test(b.textContent || '');
        }), 5000, 'tdbody loaded');
        relSugg();
        await suggLanded;
        await wait(30);
        const emptyBodyText = await page.locator('.tagdialog #tdbody').innerText();
        check(emptyBodyText.trim() === 'No tags on this yet.', `${T} empty #tdsugg omits "Pick one below" (${JSON.stringify(emptyBodyText)})`);
        if (cfg.width === 1280 || cfg.width === 412) await page.screenshot({ path: path.join(SHOTS, `after-tagdlg-empty-${cfg.width}.png`) });
        await page.click('#tdclose');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), 5000, 'tagdialog closed');

        // When suggestions arrive, the full prompt appears; when the last tag is removed with suggestions present, it keeps it
        delaySugg = null;
        suggBody = { tags: [], ranked: [{ label: 'ambient' }] };
        tagList = [{ label: 'ambient', uri: fx.SONG }];
        await page.click('#imore');
        await openMenuLabels(page);
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Tag' }).click();
        await until(() => page.evaluate(() => !!document.querySelector('.tagdialog [data-tdrm="ambient"]')), 5000, 'applied ambient chip');
        // Since 'ambient' is the only suggestion and already applied, #tdsugg is empty; removing 'ambient' leaves suggestions empty unless loadSugg refreshes it
        suggBody = { tags: [], ranked: [{ label: 'chill' }] };
        await page.click('.tagdialog [data-tdrm="ambient"]');
        await until(() => page.evaluate(() => !!document.querySelector('.tagdialog [data-tsugg="chill"]')), 5000, 'chill suggestion loaded');
        const withSuggText = await page.locator('.tagdialog #tdbody').innerText();
        check(/Pick one below or type your own/.test(withSuggText), `${T} non-empty #tdsugg shows "Pick one below or type your own." (${JSON.stringify(withSuggText)})`);
        if (cfg.width === 1280) await page.screenshot({ path: path.join(SHOTS, 'after-tagdlg-sugg-1280.png') });
        await page.click('#tdclose');

        // 6. Undo after removing compound (release + release-group) album & artist on Bookmarks, and filtered release-group album on Library › Albums
        favAlbumIds = new Set([10, 11]);
        favRgUris = new Set([`https://musicbrainz.org/release-group/${MB_RG_11}`]);
        favArtistIds = new Set([20]);
        deletedReqs.length = 0;
        putReqs.length = 0;
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favalbums [data-album="11"]');
        await page.waitForSelector('#favartists [data-artist="20"]');
        if (!cfg.mobile) {
          await page.locator('#favalbums [data-album="11"]').focus();
          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Remove from Bookmarks');
        } else {
          await page.locator('#favalbums [data-album="11"]').dispatchEvent('contextmenu');
          await openMenuLabels(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        }
        await until(() => page.evaluate(() => !document.querySelector('#favalbums [data-album="11"]')), 5000, 'compound album 11 removed');
        await until(() => page.evaluate(() => /Removed from Bookmarks/.test(document.querySelector('#toast')?.textContent || '') && !!document.querySelector('#toast .toast-act')), 5000, 'album 11 Undo toast shown');
        check(
          deletedReqs.some((d) => d.album_id === '11') && deletedReqs.some((d) => d.uri === `https://musicbrainz.org/release-group/${MB_RG_11}`),
          `${T} removing compound album 11 deletes both album_id and release-group URI`
        );
        if (!cfg.mobile) {
          await page.locator('#toast .toast-act').focus();
          await page.keyboard.press('Enter');
        } else {
          await page.click('#toast .toast-act');
        }
        await until(() => page.evaluate(() => !!document.querySelector('#favalbums [data-album="11"]')), 5000, 'compound album 11 restored by Undo');
        check(
          putReqs.some((r) => r.album_id === 11) && putReqs.some((r) => r.uri === `https://musicbrainz.org/release-group/${MB_RG_11}`),
          `${T} Undo restores both album_id=11 and release-group URI (${JSON.stringify(putReqs)})`
        );
        if (!cfg.mobile) {
          const undoFocusAlb = await until(() => page.evaluate(() => document.activeElement?.dataset?.album || null), 5000, 'focus restored to album 11');
          check(undoFocusAlb === '11', `${T} keyboard Undo returns focus to #favalbums [data-album="11"] (${undoFocusAlb})`);
        }

        // Artist Undo on Bookmarks
        putReqs.length = 0;
        if (!cfg.mobile) {
          await page.locator('#favartists [data-artist="20"]').focus();
          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Remove from Bookmarks');
        } else {
          await page.locator('#favartists [data-artist="20"]').dispatchEvent('contextmenu');
          await openMenuLabels(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        }
        await until(() => page.evaluate(() => !document.querySelector('#favartists [data-artist="20"]')), 5000, 'artist 20 removed');
        await until(() => page.evaluate(() => !!document.querySelector('#toast .toast-act')), 5000, 'artist Undo toast shown');
        if (!cfg.mobile) {
          await page.locator('#toast .toast-act').focus();
          await page.keyboard.press('Enter');
        } else {
          await page.click('#toast .toast-act');
        }
        await until(() => page.evaluate(() => !!document.querySelector('#favartists [data-artist="20"]')), 5000, 'artist 20 restored by Undo');
        check(putReqs.some((r) => r.artist_id === 20), `${T} Undo restores artist_id=20 (${JSON.stringify(putReqs)})`);
        if (!cfg.mobile) {
          const undoFocusArt = await until(() => page.evaluate(() => ({ id: document.activeElement?.dataset?.artist || null, tab: document.activeElement?.getAttribute('tabindex') })), 5000, 'focus restored to artist 20');
          check(undoFocusArt.id === '20' && undoFocusArt.tab === '0', `${T} keyboard Undo returns focus to focusable #favartists [data-artist="20"] (${JSON.stringify(undoFocusArt)})`);
        }

        // Library › Albums with Bookmarks chip on: removing release-group-only album 11 and pressing Undo brings it back into #albumgrid with focus (and metadata in phone mode)
        favAlbumIds = new Set([10]);
        favRgUris = new Set([`https://musicbrainz.org/release-group/${MB_RG_11}`]);
        favArtistIds = new Set([]);
        putReqs.length = 0;
        if (cfg.mobile) {
          phoneModeFlag = true;
          await fx.go(page, '/albums');
        } else {
          await fx.go(page, '/albums');
        }
        await page.waitForSelector('#albumgrid [data-album="11"]');
        await page.click('[data-lfav]');
        await until(() => page.evaluate(() => document.querySelectorAll('#albumgrid [data-album]').length === 2), 5000, 'Bookmarks chip shows 2 albums');
        if (!cfg.mobile) {
          await page.locator('#albumgrid [data-album="11"]').focus();
          await page.keyboard.press('Shift+F10');
          await pickMenuKey('Remove from Bookmarks');
        } else {
          await page.locator('#albumgrid [data-album="11"]').dispatchEvent('contextmenu');
          await openMenuLabels(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).click();
        }
        await until(() => page.evaluate(() => !document.querySelector('#albumgrid [data-album="11"]')), 5000, 'filtered album 11 removed from #albumgrid');
        await until(() => page.evaluate(() => !!document.querySelector('#toast .toast-act')), 5000, 'album 11 Undo toast shown on /albums');
        if (!cfg.mobile) {
          await page.locator('#toast .toast-act').focus();
          await page.keyboard.press('Enter');
        } else {
          await page.click('#toast .toast-act');
        }
        await until(() => page.evaluate(() => !!document.querySelector('#albumgrid [data-album="11"]')), 5000, 'Undo brings release-group album 11 back into filtered #albumgrid');
        if (cfg.mobile) {
          const rgPut = putReqs.find((r) => r.uri === `https://musicbrainz.org/release-group/${MB_RG_11}`);
          check(
            !!(rgPut && rgPut.title === 'Second Album' && rgPut.artist === 'Dr. Peacock' && rgPut.kind === 'album' && rgPut.image === '/v1/library/albums/11/cover'),
            `${T} phone mode Undo on /albums preserves release-group album metadata (${JSON.stringify(rgPut)})`
          );
          phoneModeFlag = false;
        } else {
          const albGridFocus = await until(() => page.evaluate(() => document.activeElement?.closest('#albumgrid')?.querySelector('[data-album="11"]') === document.activeElement), 5000, 'focus restored to #albumgrid [data-album="11"]');
          check(albGridFocus, `${T} keyboard Undo on /albums returns focus to #albumgrid [data-album="11"]`);
        }
        await page.evaluate(() => localStorage.removeItem('pm.list.albums'));

        check(state.errors.length === 0, `${T} zero page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 4. Stale album-tracks response cannot open A's picker over B's newer menu; missing collections/library permissions hide Add to collection… / Bookmarks
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [fx.track],
        collections: [fx.summary],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1 } },
          '/library/albums': { body: ALL_ALBUMS },
          '/library/albums/formats': { body: [] },
          '/library/artists': { body: ALL_ARTISTS },
          '/library/stats': { body: { tracks: 1, albums: 3, artists: 3 } },
          '/library/albums/11/tracks': { body: { album: ALL_ALBUMS[1], tracks: [fx.track] } },
          '/favourites': { body: { uris: [], albums: [], artists: [], tracks: [], other: [] } },
          '/bookmarks': { body: { uris: [], albums: [], artists: [], tracks: [], other: [] } },
        },
      });
      let releaseAlb10;
      let seenAlb10Resolve;
      const seenAlb10 = new Promise((r) => { seenAlb10Resolve = r; });
      await page.route('**/v1/library/albums/10/tracks', async (route) => {
        seenAlb10Resolve();
        await new Promise((r) => { releaseAlb10 = r; });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ album: ALL_ALBUMS[0], tracks: [fx.track] }) });
      });
      try {
        await fx.go(page, '/albums');
        await page.waitForSelector('#albumgrid [data-album="11"]');
        await page.locator('#albumgrid [data-album="10"]').dispatchEvent('contextmenu');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }).click();
        await seenAlb10;
        await page.locator('#albumgrid [data-album="11"]').dispatchEvent('contextmenu');
        await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor();
        releaseAlb10();
        await page.waitForTimeout(200);
        const raceState = await page.evaluate(() => ({
          dialogOpen: !!document.querySelector('dialog[open]'),
          menuOpen: !document.querySelector('.popover.menu')?.hidden,
          menuTitle: document.querySelector('.popover.menu .pop-title')?.textContent?.trim() || '',
        }));
        check(!raceState.dialogOpen && raceState.menuOpen && raceState.menuTitle === 'Second Album',
          `1280 race A->B: late album 10 tracks do not open picker over album 11 menu (${JSON.stringify(raceState)})`);
        await closeMenuEsc(page);
        check(state.errors.length === 0, `1280 race A->B: zero page errors`);
      } finally {
        if (releaseAlb10) releaseAlb10();
        await context.close();
      }
    }

    {
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'listener',
        tracks: [fx.track],
        collections: [fx.summary],
        fixtures: {
          '/info': { body: { name: 'Fixture node', offline: false, capabilities: ['library', 'sources', 'bookmarks', 'collections', 'pubky', 'discover', 'tags'], library: { tracks: 1, albums: 3, artists: 3, files: 1, missing_files: 0 } } },
          '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null, can: ['session', 'library', 'zone_list', 'zone_use', 'own'] } },
          '/pubky': { body: { user: PK1 } },
          '/library/albums': { body: ALL_ALBUMS },
          '/library/albums/formats': { body: [] },
          '/library/artists': { body: ALL_ARTISTS },
          '/library/stats': { body: { tracks: 1, albums: 3, artists: 3 } },
        },
      });
      try {
        await fx.go(page, '/albums');
        await page.waitForSelector('#albumgrid [data-album="10"]');
        await page.locator('#albumgrid [data-album="10"]').dispatchEvent('contextmenu');
        const labels = await openMenuLabels(page);
        check(!labels.includes('Add to collection…') && !labels.includes('Add to Bookmarks') && !labels.includes('Remove from Bookmarks'),
          `1280 listener without collections cap: album tile menu hides Add to collection… and Bookmarks (${JSON.stringify(labels)})`);
        await closeMenuEsc(page);
        check(state.errors.length === 0, `1280 listener without collections cap: zero page errors`);
      } finally {
        await context.close();
      }
    }

    // 5. Without library capability (e.g. phone mode), an album tile on Bookmarks does not offer Add to collection…
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [fx.track],
        collections: [fx.summary],
        fixtures: {
          '/info': { body: { name: 'Phone', mode: 'phone', offline: false, capabilities: ['sources', 'bookmarks', 'collections', 'pubky', 'discover', 'tags'], library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/pubky': { body: { user: PK1 } },
          '/favourites': { body: { uris: ['album:10'], albums: [ALL_ALBUMS[0]], artists: [], tracks: [], other: [] } },
          '/bookmarks': { body: { uris: ['album:10'], albums: [ALL_ALBUMS[0]], artists: [], tracks: [], other: [] } },
        },
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favalbums [data-album="10"]');
        await page.locator('#favalbums [data-album="10"]').dispatchEvent('contextmenu');
        const labels = await openMenuLabels(page);
        check(!labels.includes('Add to collection…') && labels.includes('Remove from Bookmarks'),
          `1280 without library cap: album tile menu hides Add to collection… while keeping Remove from Bookmarks (${JSON.stringify(labels)})`);
        await closeMenuEsc(page);
        check(state.errors.length === 0, `1280 without library cap: zero page errors`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
