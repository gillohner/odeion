// Dialog submit preservation (Post about this, Edit tags, Rename album, Add a folder) and
// Search keyboard navigation (ArrowUp from box, blur/Escape reset, IME composition safety).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-dialog-submit-and-search-keys.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || '/tmp/dialog-submit-search-keys-shots');
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(40); } };
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[1280, false], [1024, false], [768, false], [360, true]]) {
      const at = `${w}${mobile ? '-phone' : ''}`;
      let postStatus = 502;
      let postCalls = 0;
      let postGate = null;
      let trackEditStatus = 500;
      let trackEditCalls = 0;
      let trackGate = null;
      let albumEditStatus = 500;
      let albumEditCalls = 0;
      let folderStatus = 400;
      let folderCalls = 0;
      let folderGate = null;
      let webdavStatus = 500;
      let webdavGate = null;
      let plStatus = 500;
      let plCalls = 0; let plGate = null;
      let plName = 'Music and notes';
      let plDesc = null;
      let albumTitle = 'Journey';
      let songTitle = fx.track.title;
      let mineDelay = 0;

      const { page, context, state } = await fx.create(browser, w, {
        mobile,
        tracks: [fx.track, fx.track2],
        collections: [fx.summary],
        fixtures: {
          '/pubky': { body: { user: PK, sync: { running: false } } },
          '/storage': { body: { homeserver: { mode: 'bundled' }, saving: { state: 'saved' } } },
          '/node/settings': { body: { contact: 'me@example.com', discovery: true } },
          '/library/tracks/1/edit': { body: { file: { title: fx.track.title, artist: 'Sefa', album: 'Journey', album_artist: 'Sefa' }, edit: {} } },
        },
      });

      await page.route(/\/v1\/posts$/, async (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        postCalls++;
        if (postGate) await postGate;
        if (postStatus !== 200) return json(r, { error: 'Homeserver unavailable' }, postStatus);
        return json(r, { post: `pubky://${PK}/pub/social/v1/posts/001`, id: '001' });
      });
      await page.route(/\/v1\/library\/tracks\/1\/edit$/, async (r) => {
        if (r.request().method() !== 'PUT') return r.fallback();
        trackEditCalls++;
        const b = r.request().postDataJSON();
        if (trackGate) await trackGate;
        if (trackEditStatus !== 200) return json(r, { error: 'Disk busy' }, trackEditStatus);
        if (b && b.title) songTitle = b.title;
        return json(r, { ok: true });
      });
      await page.route(/\/v1\/item\/song\/(1|lib-1)$/, async (r) => {
        const pg = fx.itemPage('song', 'lib-1', [fx.track, fx.track2]);
        pg.title = songTitle;
        return json(r, pg);
      });
      await page.route(/\/v1\/me\/music(\?.*)?$/, async (r) => {
        if (mineDelay) await sleep(mineDelay);
        return json(r, {
          files: [{ path: '/a.flac', name: 'a.flac', size: 1024, song: { id: 1, title: songTitle, artist: 'Sefa', album: 'Journey', album_id: 7, duration_ms: 240000, edited: true } }],
          count: 1,
          bytes: 1024,
        });
      });
      await page.route(/\/v1\/library\/albums\/7\/edit$/, async (r) => {
        if (r.request().method() !== 'PUT') return r.fallback();
        albumEditCalls++;
        const b = r.request().postDataJSON();
        if (albumEditStatus !== 200) return json(r, { error: 'Save failed' }, albumEditStatus);
        albumTitle = b.title;
        return json(r, { ok: true });
      });
      await page.route(/\/v1\/item\/album\/7|\/v1\/item\/album\/lib-7$/, async (r) => {
        const pg = fx.itemPage('album', 'lib-7', [fx.track, fx.track2]);
        pg.title = albumTitle;
        return json(r, pg);
      });
      await page.route(/\/v1\/library\/folders$/, async (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        folderCalls++;
        if (folderGate) await folderGate;
        if (folderStatus !== 200) return json(r, { error: 'Folder not found' }, folderStatus);
        return json(r, { scan_started: false });
      });
      await page.route(/\/v1\/library\/webdav$/, async (r) => {
        if (r.request().method() !== 'POST') return r.fallback();
        if (webdavGate) await webdavGate;
        if (webdavStatus !== 200) return json(r, { error: 'Share unreachable' }, webdavStatus);
        return json(r, { id: 'wd1', name: 'NAS' });
      });
      await page.route(/\/v1\/playlists\/c1$/, async (r) => {
        if (r.request().method() === 'GET') {
          return json(r, { ...fx.detail, summary: { ...fx.summary, name: plName }, playlist: { ...fx.detail.playlist, name: plName, ...(plDesc ? { description: plDesc } : {}) } });
        }
        if (r.request().method() !== 'PUT') return r.fallback();
        plCalls++;
        const b = r.request().postDataJSON(); if (plGate) await plGate;
        if (plStatus !== 200) return json(r, { error: 'Collection save failed' }, plStatus);
        if (typeof b.name === 'string') plName = b.name;
        if (typeof b.description === 'string') plDesc = b.description;
        return json(r, { ok: true });
      });

      // 1. Post about this: empty stays open + focuses field; POST failure preserves draft; duplicate while in flight is dropped; success closes
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#imore');
      await page.click('#imore');
      await page.locator('.popover.menu .pop-item').filter({ hasText: 'Post about this' }).click();
      await page.waitForSelector('dialog[open] [data-field]');

      await page.locator('dialog[open] .choice').filter({ hasText: 'Post' }).click();
      await sleep(100);
      const emptyPost = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        toast: (document.querySelector('#toast') || {}).textContent || '',
        focused: document.activeElement && document.activeElement.matches('dialog[open] [data-field]'),
      }));
      check(emptyPost.open && /Write something to post/.test(emptyPost.toast) && emptyPost.focused && postCalls === 0,
        `${at} Post about this: empty submit keeps dialog open, focuses field, sends no POST (${JSON.stringify(emptyPost)}, calls=${postCalls})`);

      await page.locator('dialog[open] [data-field]').fill('Great live set');
      await page.locator('dialog[open] .choice').filter({ hasText: 'Post' }).click();
      await until(() => page.evaluate(() => /Homeserver unavailable/.test((document.querySelector('#toast') || {}).textContent || '')));
      const failPost = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        val: (document.querySelector('dialog[open] [data-field]') || {}).value || '',
      }));
      check(failPost.open && failPost.val === 'Great live set' && postCalls === 1,
        `${at} Post about this: POST failure keeps dialog open and preserves text (${JSON.stringify(failPost)})`);

      let releasePost; postGate = new Promise((res) => { releasePost = res; });
      postStatus = 200;
      await page.locator('dialog[open] .choice').filter({ hasText: 'Post' }).click();
      await page.locator('dialog[open] .choice').filter({ hasText: 'Post' }).click({ force: true });
      await page.locator('dialog[open] [data-field]').press('Enter');
      await until(async () => postCalls >= 2); await sleep(180);
      const busyPost = await page.evaluate(() => {
        const b = [...document.querySelectorAll('dialog[open] .choice')].find((x) => /Post/.test(x.textContent));
        return { busy: b && b.getAttribute('aria-busy'), disabled: b && b.getAttribute('aria-disabled'), ro: document.querySelector('dialog[open] [data-field]')?.readOnly };
      });
      check(busyPost.busy === 'true' && busyPost.disabled === 'true' && busyPost.ro === true && postCalls === 2,
        `${at} Post about this: in-flight marks busy/readOnly and drops duplicate click (${JSON.stringify(busyPost)}, calls=${postCalls})`);
      releasePost(); postGate = null;
      await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && /Posted/.test((document.querySelector('#toast') || {}).textContent || '')));
      check(await page.evaluate(() => !document.querySelector('dialog[open]')), `${at} Post about this: closes once POST succeeds`);

      // 2. Edit tags…: PUT failure preserves all 4 fields; in-flight blocks duplicate Save; success closes
      await page.click('#imore');
      await page.locator('.popover.menu .pop-item').filter({ hasText: 'Edit tags' }).click();
      await page.waitForSelector('dialog[open] [data-k="title"]');
      await page.fill('dialog[open] [data-k="title"]', 'New Title');
      await page.fill('dialog[open] [data-k="artist"]', 'New Artist');
      await page.fill('dialog[open] [data-k="album"]', 'New Album');
      await page.fill('dialog[open] [data-k="album_artist"]', 'New AA');
      await page.click('dialog[open] [data-save]');
      await until(() => page.evaluate(() => /Disk busy/.test((document.querySelector('#toast') || {}).textContent || '')));
      const failTags = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        vals: [...document.querySelectorAll('dialog[open] [data-k]')].map((i) => [i.dataset.k, i.value]),
      }));
      check(failTags.open && failTags.vals.every(([, v]) => v.startsWith('New ')) && trackEditCalls === 1,
        `${at} Edit tags: PUT error keeps dialog open with all 4 edits (${JSON.stringify(failTags)})`);

      // (Enter held on Save: one request, not one after each error)
      { const n0 = trackEditCalls; await page.focus('dialog[open] [data-save]'); await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        await page.keyboard.down('Enter'); await until(() => page.evaluate(() => /Disk busy/.test(document.querySelector('#toast').textContent)));
        for (let k = 0; k < 6; k++) { await page.keyboard.down('Enter'); await sleep(40); }
        await page.keyboard.up('Enter'); check(trackEditCalls === n0 + 1, `${at} Edit tags: Enter held on Save sends once (${trackEditCalls - n0})`); trackEditCalls = 1; }

      let releaseTrack; trackGate = new Promise((res) => { releaseTrack = res; });
      trackEditStatus = 200;
      await page.click('dialog[open] [data-save]');
      await page.click('dialog[open] [data-save]', { force: true });
      await until(async () => trackEditCalls >= 2); await sleep(100);
      check(trackEditCalls === 2, `${at} Edit tags: duplicate Save while in flight is dropped (${trackEditCalls})`);
      releaseTrack(); trackGate = null;
      await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && /Saved on this node/.test((document.querySelector('#toast') || {}).textContent || '')));
      check(await page.evaluate(() => !document.querySelector('dialog[open]') && document.querySelector('#main h1')?.textContent.trim() === 'New Title'), `${at} Edit tags: closes once PUT succeeds and updates song page heading via libraryRedraw`);

      // 2b. Edit tags on My music: cancelled while saving keeps keyboard focus on row More after My music reloads
      await fx.go(page, '/library');
      await page.waitForSelector('#mmfiles [data-mmore="0"]');
      await page.focus('#mmfiles [data-mmore="0"]');
      await page.keyboard.press('Enter');
      await page.locator('.popover.menu .pop-item').filter({ hasText: 'Edit tags' }).focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] [data-k="title"]');
      await page.fill('dialog[open] [data-k="title"]', 'Late My Music Title');
      let relMineEdit; trackGate = new Promise((res) => { relMineEdit = res; });
      const mineCalls0 = trackEditCalls;
      await page.focus('dialog[open] [data-save]');
      await page.keyboard.press('Enter');
      await until(async () => trackEditCalls === mineCalls0 + 1);
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && document.activeElement?.matches('#mmfiles [data-mmore="0"]')));
      // Hold /me/music past keepPlace()'s 6 s MutationObserver so only editTrackTags's loadP wait restores row focus
      mineDelay = 6500;
      relMineEdit(); trackGate = null;
      const mineRestored = await until(() => page.evaluate(() => document.querySelector('#mmfiles .mrow .name')?.textContent.includes('Late My Music Title') && document.activeElement?.matches('#mmfiles [data-mmore="0"]')), 12000);
      mineDelay = 0;
      check(!!mineRestored, `${at} Edit tags on My music: cancelled while saving restores focus to row ⋯ after slow reload`);

      // 3. Rename album…: blank keeps open + focuses field; PUT failure preserves typed title; keyboard success restores focus to #imore
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('#imore');
      await page.focus('#imore');
      await page.keyboard.press('Enter');
      for (let i = 0; i < 12; i++) {
        if (await page.evaluate(() => document.activeElement && /Rename album/.test(document.activeElement.textContent || ''))) break;
        await page.keyboard.press('ArrowDown');
      }
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] [data-field]');
      await page.fill('dialog[open] [data-field]', '   ');
      await page.locator('dialog[open] .choice').filter({ hasText: 'Save' }).click();
      await sleep(100);
      const blankAlbum = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        focused: document.activeElement && document.activeElement.matches('dialog[open] [data-field]'),
        toast: (document.querySelector('#toast') || {}).textContent || '',
      }));
      check(blankAlbum.open && blankAlbum.focused && /Give the album a name/.test(blankAlbum.toast) && albumEditCalls === 0,
        `${at} Rename album: blank stays open and focuses field (${JSON.stringify(blankAlbum)})`);

      await page.fill('dialog[open] [data-field]', 'Journey Deluxe');
      await page.locator('dialog[open] [data-field]').press('Enter');
      await until(() => page.evaluate(() => /Save failed/.test((document.querySelector('#toast') || {}).textContent || '')));
      check(await page.evaluate(() => !!document.querySelector('dialog[open]') && document.querySelector('dialog[open] [data-field]').value === 'Journey Deluxe'),
        `${at} Rename album: PUT error preserves typed name`);

      albumEditStatus = 200;
      await page.locator('dialog[open] [data-field]').press('Enter');
      await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && document.querySelector('#main h1')?.textContent.trim() === 'Journey Deluxe'));
      const afterRename = await page.evaluate(() => ({ id: document.activeElement && document.activeElement.id, tag: document.activeElement && document.activeElement.tagName }));
      check(afterRename.id === 'imore', `${at} Rename album: keyboard save redraws and restores focus to #imore (${JSON.stringify(afterRename)})`);

      // 3b. Rename collection (editField): blank keeps open + focuses field; PUT error preserves typed name; mouse open + Enter save restores focus to #plmore
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#plmore');
      await page.click('#plmore');
      await page.locator('.popover.menu .pop-item').filter({ hasText: 'Rename' }).click();
      await page.waitForSelector('dialog[open] [data-field]');
      await page.fill('dialog[open] [data-field]', '   ');
      await page.locator('dialog[open] .choice').filter({ hasText: 'Save' }).click();
      await sleep(100);
      const blankPl = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        focused: document.activeElement && document.activeElement.matches('dialog[open] [data-field]'),
        toast: (document.querySelector('#toast') || {}).textContent || '',
      }));
      check(blankPl.open && blankPl.focused && /Give the collection a name/.test(blankPl.toast) && plCalls === 0,
        `${at} Rename collection: blank stays open and focuses field (${JSON.stringify(blankPl)})`);

      await page.fill('dialog[open] [data-field]', 'Night Mix');
      await page.locator('dialog[open] [data-field]').press('Enter');
      await until(() => page.evaluate(() => /Collection save failed/.test((document.querySelector('#toast') || {}).textContent || '')));
      check(await page.evaluate(() => !!document.querySelector('dialog[open]') && document.querySelector('dialog[open] [data-field]').value === 'Night Mix'),
        `${at} Rename collection: PUT error preserves typed name`);

      plStatus = 200;
      await page.locator('dialog[open] [data-field]').press('Enter');
      await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && document.querySelector('#main h1')?.textContent.trim() === 'Night Mix'));
      const afterPl = await page.evaluate(() => document.activeElement && document.activeElement.id);
      check(afterPl === 'plmore', `${at} Rename collection: Enter submit after mouse open restores focus to #plmore (${afterPl})`);

      // 3b-late. Rename saved after Cancel: the page shows it, and the keyboard is on the collection's ⋯
      { let relPl; plGate = new Promise((res) => { relPl = res; }); const n0 = plCalls;
        await page.focus('#plmore'); await page.keyboard.press('Enter');
        await page.locator('.popover.menu .pop-item').filter({ hasText: 'Rename' }).focus(); await page.keyboard.press('Enter');
        await page.fill('dialog[open] [data-field]', 'Late Mix'); await page.locator('dialog[open] [data-field]').press('Enter');
        await until(async () => plCalls === n0 + 1); await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !document.querySelector('dialog[open]'))); plGate = null; relPl();
        const late = await until(() => page.evaluate(() => document.querySelector('#main h1')?.textContent.trim() === 'Late Mix' && document.activeElement?.id === 'plmore'));
        check(!!late, `${at} Rename collection: saved after Cancel, the page shows the name and the focus is on ⋯`); }

      // 3c. Collection description: PUT error preserves typed description; success draws Description section
      plStatus = 500;
      await page.click('#plmore');
      await page.locator('.popover.menu .pop-item').filter({ hasText: 'Add a description' }).click();
      await page.waitForSelector('dialog[open] [data-field]');
      await page.fill('dialog[open] [data-field]', 'Late night ambient mix');
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); // (the rename's error may still be there: errors stay 2.5 s)
      await page.locator('dialog[open] .choice').filter({ hasText: 'Save' }).click();
      await until(() => page.evaluate(() => /Collection save failed/.test((document.querySelector('#toast') || {}).textContent || '')));
      check(await page.evaluate(() => !!document.querySelector('dialog[open]') && document.querySelector('dialog[open] [data-field]').value === 'Late night ambient mix'),
        `${at} Collection description: PUT error preserves typed description`);
      plStatus = 200;
      await page.locator('dialog[open] .choice').filter({ hasText: 'Save' }).click();
      await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && /Late night ambient mix/.test(document.querySelector('#main')?.textContent || '')));
      check(await page.evaluate(() => !document.querySelector('dialog[open]') && /Late night ambient mix/.test(document.querySelector('#main')?.textContent || '')),
        `${at} Collection description: saves and draws Description section`);

      // 4. Add a folder: empty stays open + focuses field; error keeps typed path; cancel in flight does not navigate to Node library
      await fx.go(page, '/tracks');
      await page.waitForSelector('[data-addmusic]');
      await page.click('[data-addmusic]');
      await page.waitForSelector('dialog[open] .choice');
      await page.locator('dialog[open] .choice').filter({ hasText: 'Add a folder or network share' }).click();
      await page.waitForSelector('dialog[open] .choice');
      await page.locator('dialog[open] .choice').filter({ hasText: 'A folder on the node’s machine' }).click();
      await page.waitForSelector('dialog[open] [data-field]');
      await page.locator('dialog[open] .choice').filter({ hasText: 'Add folder' }).click();
      await sleep(100);
      const emptyFolder = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open]'),
        focused: document.activeElement && document.activeElement.matches('dialog[open] [data-field]'),
        toast: (document.querySelector('#toast') || {}).textContent || '',
      }));
      check(emptyFolder.open && emptyFolder.focused && /Enter a folder path/.test(emptyFolder.toast) && folderCalls === 0,
        `${at} Add folder: empty submit stays open, focuses field, sends no POST (${JSON.stringify(emptyFolder)})`);
      await page.fill('dialog[open] [data-field]', '/tmp/missing-music');
      await page.locator('dialog[open] .choice').filter({ hasText: 'Add folder' }).click();
      await until(() => page.evaluate(() => /Folder not found/.test((document.querySelector('#toast') || {}).textContent || '')));
      check(await page.evaluate(() => !!document.querySelector('dialog[open]') && document.querySelector('dialog[open] [data-field]').value === '/tmp/missing-music'),
        `${at} Add folder: POST error keeps dialog open with typed path`);

      await sleep(2600); // (an error toast keeps its place for 2.5 s, and only the newest of the words behind it is said)
      let releaseFolder; folderGate = new Promise((res) => { releaseFolder = res; });
      folderStatus = 200; const foldersAsked = folderCalls;
      await page.locator('dialog[open] .choice').filter({ hasText: 'Add folder' }).click();
      check(!!(await until(async () => folderCalls === foldersAsked + 1)), `${at} Add folder: the request is out before Cancel`);
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !document.querySelector('dialog[open]')), 1500);
      releaseFolder(); folderGate = null;
      check(!!(await until(() => page.evaluate(() => /^Folder added/.test((document.querySelector('#toast') || {}).textContent || '')))), `${at} Add folder: a folder added after Cancel is still said`);
      await sleep(150);
      const afterFolderCancel = await page.evaluate(() => ({
        path: location.pathname,
        mineSelected: document.querySelector('#libtab-mine')?.getAttribute('aria-selected'),
        nodeSelected: document.querySelector('#libtab-node')?.getAttribute('aria-selected'),
        open: !!document.querySelector('dialog[open]'),
      }));
      check(afterFolderCancel.path === '/library' && afterFolderCancel.mineSelected === 'true' && afterFolderCancel.nodeSelected !== 'true' && !afterFolderCancel.open,
        `${at} Add folder: cancelling in flight does not switch to Node library when POST settles (${JSON.stringify(afterFolderCancel)})`);

      // (an error after Cancel is said too)
      { let relF; folderGate = new Promise((res) => { relF = res; }); folderStatus = 400; const n0 = folderCalls;
        await page.click('#libadd'); await page.locator('dialog[open] .choice').filter({ hasText: 'Add a folder or network share' }).click();
        await page.locator('dialog[open] .choice').filter({ hasText: 'A folder on the node’s machine' }).click();
        await page.fill('dialog[open] [data-field]', '/tmp/gone'); await page.locator('dialog[open] [data-field]').press('Enter');
        await until(async () => folderCalls === n0 + 1); await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !document.querySelector('dialog[open]'))); await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        folderGate = null; relF();
        check(!!(await until(() => page.evaluate(() => /Folder not found/.test(document.querySelector('#toast').textContent)))), `${at} Add folder: an error after Cancel is said`); }

      // 4b. Add a WebDAV share: busy uses readOnly + aria-disabled without disabling button, error keeps inputs
      await page.click('#libadd');
      await page.waitForSelector('dialog[open] .choice');
      await page.locator('dialog[open] .choice').filter({ hasText: 'Add a folder or network share' }).click();
      await page.waitForSelector('dialog[open] .choice');
      await page.locator('dialog[open] .choice').filter({ hasText: 'A WebDAV share' }).click();
      await page.waitForSelector('dialog[open] #wdurl');
      await page.fill('dialog[open] #wdurl', 'https://nas.test/dav/Music');
      await page.fill('dialog[open] #wduser', 'alice');
      await page.fill('dialog[open] #wdpass', 'secret');
      let releaseWd; webdavGate = new Promise((res) => { releaseWd = res; });
      await page.focus('dialog[open] #wdadd');
      await page.keyboard.press('Enter');
      await sleep(80);
      const wdBusy = await page.evaluate(() => {
        const b = document.querySelector('dialog[open] #wdadd');
        return { disabled: b && b.disabled, ariaDisabled: b && b.getAttribute('aria-disabled'), ro: document.querySelector('dialog[open] #wdurl')?.readOnly, focusOnBtn: document.activeElement === b };
      });
      check(wdBusy.disabled === false && wdBusy.ariaDisabled === 'true' && wdBusy.ro === true && wdBusy.focusOnBtn,
        `${at} WebDAV dialog: in-flight keeps focus on #wdadd with readOnly and aria-disabled (${JSON.stringify(wdBusy)})`);
      releaseWd(); webdavGate = null;
      await until(() => page.evaluate(() => /Share unreachable/.test((document.querySelector('#wdmsg') || {}).textContent || '')));
      check(await page.evaluate(() => !!document.querySelector('dialog[open]') && document.querySelector('#wdurl').value === 'https://nas.test/dav/Music' && document.querySelector('#wduser').value === 'alice' && document.activeElement === document.querySelector('dialog[open] #wdadd')),
        `${at} WebDAV dialog: error keeps dialog open, preserves fields, and keeps focus on #wdadd`);
      await page.keyboard.press('Escape');

      // 5. Search keyboard navigation: ArrowUp from box jumps to last item, IME Enter/ArrowDown ignored, blur/Escape clears .kfocus & aria-activedescendant
      await context.addInitScript(({ l1, l2 }) => {
        const real = window.fetch;
        window.fetch = (u, o) => {
          if (!String(u).includes('/v1/search?')) return real(u, o);
          const enc = new TextEncoder();
          const body = new ReadableStream({
            start(c) {
              c.enqueue(enc.encode(l1 + '\n'));
              window.pmSendLateSearch = () => { c.enqueue(enc.encode(l2 + '\n')); c.close(); };
            },
          });
          return Promise.resolve(new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'x-pm-sources': 'library,pubky' } }));
        };
      }, {
        l1: JSON.stringify({ source: 'library', status: 'ok', hits: [
          { kind: 'song', title: 'Journey Through Time', subtitle: 'Sefa', id: 'lib-1', track_id: 1, keys: ['s1'] },
          { kind: 'song', title: 'Road Home', subtitle: 'Sefa', id: 'lib-2', track_id: 2, keys: ['s2'] },
        ], counts: [] }),
        l2: JSON.stringify({ source: 'pubky', status: 'ok', hits: [
          { kind: 'person', title: 'Listener One', id: PK, keys: ['p1'] },
        ], counts: [] }),
      });
      await fx.go(page, '/search?q=journey');
      await page.waitForSelector('#sresults .srow');
      await page.focus('#search');

      // IME composition events should not navigate, open results, or close Search on Escape
      await page.evaluate(() => {
        const s = document.querySelector('#search');
        s.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
        s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
      });
      await sleep(100);
      check(await page.evaluate(() => location.pathname === '/search' && document.querySelectorAll('#sresults .kfocus').length === 0 && document.querySelector('#search').value === 'journey'),
        `${at} Search keys: IME ArrowDown and Escape stay in #search`);

      await page.keyboard.press('ArrowDown');
      const atFirst = await page.evaluate(() => !!document.querySelector('#sresults .toprow.kfocus'));
      check(atFirst, `${at} Search keys: ArrowDown highlights first result`);
      await page.evaluate(() => {
        const s = document.querySelector('#search');
        s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
      });
      await sleep(100);
      check(await page.evaluate(() => location.pathname === '/search'), `${at} Search keys: IME Enter does not open highlighted result`);

      // Tab away from #search clears .kfocus and aria-activedescendant, even when late source arrives
      await page.keyboard.press('Tab');
      const afterTab = await page.evaluate(() => ({
        focusId: document.activeElement && document.activeElement.id,
        kfocus: document.querySelectorAll('#sresults .kfocus').length,
        ad: document.querySelector('#search').getAttribute('aria-activedescendant'),
      }));
      check(afterTab.focusId !== 'search' && afterTab.kfocus === 0 && afterTab.ad === null,
        `${at} Search keys: Tab out of #search clears .kfocus and aria-activedescendant (${JSON.stringify(afterTab)})`);

      // Phone hiding its soft keyboard (blur with relatedTarget=null and document.hasFocus()=false) keeps .kfocus
      await page.focus('#search');
      await page.keyboard.press('ArrowDown');
      const keptKbHide = await page.evaluate(() => {
        const real = document.hasFocus;
        document.hasFocus = () => false;
        try {
          document.querySelector('#search').blur();
          return {
            kfocus: document.querySelectorAll('#sresults .kfocus').length,
            ad: document.querySelector('#search').getAttribute('aria-activedescendant'),
          };
        } finally {
          document.hasFocus = real;
        }
      });
      check(keptKbHide.kfocus === 1 && !!keptKbHide.ad, `${at} Search keys: blurring #search when hiding phone keyboard keeps .kfocus (${JSON.stringify(keptKbHide)})`);

      // Clicking a result / inside page (blur with document.hasFocus()=true) clears .kfocus and aria-activedescendant
      await page.focus('#search');
      await page.keyboard.press('ArrowDown');
      await page.locator('#sresults .section-head h3').first().click();
      const clearedClick = await page.evaluate(() => ({
        kfocus: document.querySelectorAll('#sresults .kfocus').length,
        ad: document.querySelector('#search').getAttribute('aria-activedescendant'),
      }));
      check(clearedClick.kfocus === 0 && clearedClick.ad === null, `${at} Search keys: clicking result area clears .kfocus and aria-activedescendant (${JSON.stringify(clearedClick)})`);

      await page.evaluate(() => window.pmSendLateSearch && window.pmSendLateSearch());
      await page.waitForSelector('#sresults [data-sother="person:0"]');
      await sleep(100);
      check(await page.evaluate(() => document.querySelectorAll('#sresults .kfocus').length === 0 && !document.querySelector('#search').hasAttribute('aria-activedescendant')),
        `${at} Search keys: late streaming answer does not re-apply .kfocus when #search is blurred`);

      // ArrowUp from #search jumps directly to last result (Person)
      await page.focus('#search');
      await page.keyboard.press('ArrowUp');
      const upLast = await page.evaluate(() => {
        const kf = document.querySelector('#sresults .kfocus');
        return { sother: kf && kf.dataset.sother, ad: document.querySelector('#search').getAttribute('aria-activedescendant') };
      });
      check(upLast.sother === 'person:0' && !!upLast.ad, `${at} Search keys: ArrowUp from #search highlights last result (${JSON.stringify(upLast)})`);

      await page.screenshot({ path: path.join(SHOTS, `after-${at}-search-up.png`) });
      await fx.cleanCopy(page).then(() => check(true, `${at}: clean copy and no overflow`), (e) => check(false, `${at}: ${e.message}`));
      check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
