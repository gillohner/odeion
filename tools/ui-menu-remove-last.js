// What takes a thing out ends its ⋯ menu. Queue's own ⋯ ends with Clear queue and a homeserver
// file's ⋯ with Delete from my homeserver. A song's ⋯ had Remove
// from library in the middle instead: after Edit song info…, before Which song is this?… / Wrong
// match?…, Copy link and Copy to my homeserver (on Songs, on an album page, in search, on its page).
// A collection's ⋯ had Delete collection… before Copy link. Now each is its menu's last item.
// Checked at 360 and 412 px (phone, its menus are a sheet) and 1280 px: a matched and an unmatched
// song's ⋯ on Songs, a song row's ⋯ on an album page, and a collection's ⋯ (at 1280 px Delete is
// beside Play, not in that menu).
// Real candidate assets, isolated API fixtures; no node or network.
//   node tools/ui-menu-remove-last.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'menu-remove-last-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const KEY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const matched = { ...fx.track, canonical: [{ kind: 'recording', mbid: fx.track.mbid }] };
const unmatched = { ...fx.track, id: 2, title: 'Not matched yet', mbid: null, canonical_uri: null, canonical: [] };
// Signed in to Pubky: Copy to my homeserver is offered too (it was below Remove from library)
const fixtures = { '/pubky': { body: { user: KEY, unsynced: 0, needs_resign: false, sync: null } } };

const OPEN = '.popover.menu:not([hidden])';
const labels = (page) => page.evaluate((sel) => [...document.querySelectorAll(`${sel} .pop-item`)].map((b) => b.textContent.trim()), OPEN);
const close = async (page) => { await page.keyboard.press('Escape'); await page.waitForSelector(OPEN, { state: 'detached', timeout: 2000 }).catch(() => {}); await page.waitForTimeout(150); };
const openMenu = async (page, sel) => { await page.click(sel, { force: true }); await page.waitForSelector(`${OPEN} .pop-item`); await page.waitForTimeout(100); return labels(page); };
const last = (l) => l[l.length - 1];

async function run(browser, w) {
  const { page, state } = await fx.create(browser, w, { tracks: [matched, unmatched], fixtures, ...(w < 600 ? { mobile: true } : {}) });
  try {
    // 1. Songs: a matched song's ⋯
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    await page.waitForFunction(() => window.state ? !!state.pubkyUser : true).catch(() => {});
    const a = await openMenu(page, '#tracklist .track:first-child [data-act="more"]');
    await page.screenshot({ path: path.join(SHOTS, `songs-matched-${w}.png`) });
    check(a.includes('Copy link') && a.includes('Wrong match?…'), `${w}: Songs, matched song: the menu has Wrong match?… and Copy link (${a.join(' · ')})`);
    check(last(a) === 'Remove from library', `${w}: Songs, matched song: Remove from library is the last item (${a.join(' · ')})`);
    check(a.filter((l) => l === 'Remove from library').length === 1, `${w}: Songs, matched song: Remove from library once`);
    check(a.indexOf('Edit song info…') >= 0 && a.indexOf('Edit song info…') < a.indexOf('Copy link'), `${w}: Songs, matched song: Edit song info… keeps its place before Copy link`);
    await close(page);

    // 2. Songs: a song not matched yet (Which song is this?… was below Remove)
    const b = await openMenu(page, '#tracklist .track:nth-child(2) [data-act="more"]');
    check(b.includes('Which song is this?…'), `${w}: Songs, unmatched song: Which song is this?… offered (${b.join(' · ')})`);
    check(last(b) === 'Remove from library', `${w}: Songs, unmatched song: Remove from library is the last item (${b.join(' · ')})`);
    await close(page);

    // 3. An album page: a song row's ⋯ (itemMenu)
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#isongs [data-smore="0"]');
    const c = await openMenu(page, '#isongs [data-smore="0"]');
    if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `album-row-${w}.png`) });
    check(c.includes('Copy link') && c.includes('Edit song info…'), `${w}: album row: the menu has Edit song info… and Copy link (${c.join(' · ')})`);
    check(last(c) === 'Remove from library', `${w}: album row: Remove from library is the last item (${c.join(' · ')})`);
    await close(page);

    // 4. A collection's ⋯: Delete collection… last (a phone, or a desktop narrower than the
    // collection head's Delete); at 1280 px Delete is beside Play and not in the menu
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plmore');
    const pldel = await page.evaluate(() => { const d = document.querySelector('#pldel'); return !!(d && d.getClientRects().length); });
    const d = await openMenu(page, '#plmore');
    if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `collection-${w}.png`) });
    if (pldel) check(!d.includes('Delete collection…'), `${w}: collection: Delete is beside Play, not in the ⋯ (${d.join(' · ')})`);
    else {
      check(d.includes('Copy link') && d.includes('Rename…'), `${w}: collection: the ⋯ has Rename… and Copy link (${d.join(' · ')})`);
      check(last(d) === 'Delete collection…', `${w}: collection: Delete collection… is the last item (${d.join(' · ')})`);
    }
    if (w < 600) check(!pldel, `${w}: collection: a phone's Delete is in the ⋯`);
    await close(page);

    check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
  } finally { await page.context().close(); }
}

async function runCollectionDialogRetry(browser) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { page, context, state } = await fx.create(browser, 360, {
    mobile: true,
    collections: [fx.summary],
    fixtures: { '/pubky': { body: { user: KEY, unsynced: 0, needs_resign: false, sync: null } } },
  });
  try {
    let pub = false;
    let visSynced = true;
    let phoneModeOn = false;
    let infoSyncErr = null;
    let infoReads = 0;
    let visStatus = 500;
    let delStatus = 500;
    let visGate = null;
    let delGate = null;
    let visSeen = null;
    let delSeen = null;
    let getPlGate = null;
    let getPlSeen = null;
    let putTagGate = null;
    let putTagSeen = null;
    let postTags = [];
    let sock = null;
    await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
    await context.route('**/v1/me', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ role: 'owner', key: KEY, ...(phoneModeOn ? { pubky: KEY } : {}), zones: null }),
    }));
    await context.route('**/v1/info', (r) => {
      infoReads++;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          name: 'Fixture node',
          ...(phoneModeOn ? { mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'collections', 'tags', 'bookmarks'], ...(infoSyncErr ? { sync_error: infoSyncErr } : {}) } : { offline: false }),
          library: { tracks: 1, albums: 1, artists: 1, files: 1, missing_files: 0 },
        }),
      });
    });
    await context.route('**/v1/playlists/c1', async (r) => {
      if (r.request().method() === 'DELETE') {
        if (delSeen) delSeen();
        if (delGate) await delGate;
        if (delStatus >= 400) return r.fulfill({ status: delStatus, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver offline' }) });
        return r.fulfill({ status: 204, body: '' });
      }
      if (getPlSeen) getPlSeen();
      if (getPlGate) await getPlGate;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, visibility: pub ? 'public' : 'private', synced: visSynced } }),
      });
    });
    await context.route('**/v1/playlists/c1/visibility', async (r) => {
      if (visSeen) visSeen();
      if (visGate) await visGate;
      if (visStatus >= 400) return r.fulfill({ status: visStatus, contentType: 'application/json', body: JSON.stringify({ error: 'visibility failed' }) });
      const b = JSON.parse(r.request().postData() || '{}');
      pub = !!b.public;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, visibility: pub ? 'public' : 'private', synced: visSynced } }),
      });
    });
    await context.route('**/v1/tags**', async (r) => {
      if (r.request().method() === 'PUT') {
        if (putTagSeen) putTagSeen();
        if (putTagGate) await putTagGate;
        const b = JSON.parse(r.request().postData() || '{}');
        if (b.label && !postTags.some((t) => t.label === b.label)) postTags.push({ label: b.label, mine: true, count: 1 });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: `pubky://${KEY}/pub/social/v1/posts/c1`, label: b.label }) });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: `pubky://${KEY}/pub/social/v1/posts/c1`, tags: postTags }) });
    });

    // 1. #plshare (Share): dialog stays open & busy during PUT /visibility and on error, then 1-tap retry marks Public
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plshare');
    await page.click('#plshare');
    await page.waitForSelector('dialog[open] button.primary');
    const shareHBefore = await page.locator('dialog[open] button.primary').evaluate((b) => b.getBoundingClientRect().height);
    let relVis;
    const visWait1 = new Promise((res) => { visSeen = res; });
    visGate = new Promise((res) => { relVis = res; });
    await page.click('dialog[open] button.primary');
    await Promise.race([visWait1, sleep(5000).then(() => { throw new Error('PUT /visibility not sent'); })]);
    await page.waitForFunction(() => document.querySelector('dialog[open] button.primary')?.classList.contains('is-spinning'));
    await page.screenshot({ path: path.join(SHOTS, 'share-spinning-360.png') });
    const midShare = await page.evaluate(() => {
      const b = document.querySelector('dialog[open] button.primary');
      return { open: !!b, busy: b?.getAttribute('aria-busy'), dis: b?.getAttribute('aria-disabled'), spin: !!b?.classList.contains('is-spinning'), h: b?.getBoundingClientRect().height };
    });
    check(midShare.open && midShare.busy === 'true' && midShare.dis === 'true' && midShare.spin && Math.abs(midShare.h - shareHBefore) < 1, `360 #plshare: Share dialog stays open, busy & same height while spinning (${JSON.stringify(midShare)}, before=${shareHBefore})`);
    relVis(); visGate = null;
    await page.waitForFunction(() => /visibility failed/.test(document.querySelector('#toast')?.textContent || ''));
    const failShare = await page.evaluate(() => ({
      open: !!document.querySelector('dialog[open] button.primary'),
      focused: document.activeElement?.matches('dialog[open] button.primary'),
    }));
    check(failShare.open && failShare.focused, `360 #plshare: failed Share keeps dialog open with Share focused (${JSON.stringify(failShare)})`);
    visStatus = 200;
    await page.click('dialog[open] button.primary');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');
    check(true, '360 #plshare: 1-tap retry succeeds and marks collection Public');

    // Share's dialog closed while the answer is still out: a press on Share sends nothing more, and the answer still marks it Public
    const makePrivate = async () => {
      await page.click('#plshare');
      await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Make private' }).click();
      await page.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'false');
    };
    await makePrivate();
    let visPuts = 0; const countPut = (r) => { if (r.method() === 'PUT' && /\/visibility$/.test(r.url())) visPuts++; }; page.on('request', countPut);
    const visWaitC = new Promise((res) => { visSeen = res; });
    visGate = new Promise((res) => { relVis = res; });
    await page.click('#plshare'); await page.click('dialog[open] button.primary');
    await Promise.race([visWaitC, sleep(5000).then(() => { throw new Error('PUT /visibility not sent'); })]);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !history.state?.transient);
    // (the page is drawn again meanwhile, as after any change of the library)
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; document.querySelector('#plshare').dataset.before = '1'; });
    sock.send(JSON.stringify({ type: 'library_changed' }));
    const anew = await page.waitForFunction(() => { const b = document.querySelector('#plshare'); return !!b && !b.dataset.before; }, null, { timeout: 8000 }).then(() => true, () => false);
    await page.click('#plshare');
    const pressed = await page.waitForFunction(() => (document.querySelector('dialog[open]') ? 'a second dialog' : /Still updating sharing/.test(document.querySelector('#toast').textContent) ? 'said' : null), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => 'nothing');
    check(anew && pressed === 'said' && visPuts === 1, `360 #plshare: pressed again while the closed dialog's Share is still out, on a page drawn anew, says so and sends nothing (${anew}, ${pressed}, ${visPuts} sent)`);
    if (await page.locator('dialog[open]').count()) { await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('dialog[open]')); }
    relVis(); visGate = null;
    const cameIn = await page.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 }).then(() => true, () => false);
    check(cameIn, '360 #plshare: a dialog closed while Share is out still ends with the collection Public');
    page.off('request', countPut);
    if (!cameIn) { await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plshare'); }

    // Reset back to private and test + Tag… (Share & tag)
    await makePrivate();

    visStatus = 500;
    await page.click('#pltag');
    await page.waitForSelector('dialog[open] button.primary');
    const visWait2 = new Promise((res) => { visSeen = res; });
    visGate = new Promise((res) => { relVis = res; });
    await page.click('dialog[open] button.primary');
    await Promise.race([visWait2, sleep(5000).then(() => { throw new Error('PUT /visibility not sent'); })]);
    const midTagShare = await page.evaluate(() => {
      const b = document.querySelector('dialog[open] button.primary');
      return { open: !!b, busy: b?.getAttribute('aria-busy'), dis: b?.getAttribute('aria-disabled') };
    });
    check(midTagShare.open && midTagShare.busy === 'true' && midTagShare.dis === 'true', `360 #pltag: Share & tag stays open & busy during PUT /visibility (${JSON.stringify(midTagShare)})`);
    relVis(); visGate = null;
    await page.waitForFunction(() => /visibility failed/.test(document.querySelector('#toast')?.textContent || ''));
    const failTagShare = await page.evaluate(() => ({
      open: !!document.querySelector('dialog[open] button.primary'),
      focused: document.activeElement?.matches('dialog[open] button.primary'),
    }));
    check(failTagShare.open && failTagShare.focused, `360 #pltag: failed Share & tag keeps dialog open with Share & tag focused (${JSON.stringify(failTagShare)})`);
    visStatus = 200;
    await page.click('dialog[open] button.primary');
    await page.waitForSelector('dialog.tagdialog #tdinput', { timeout: 5000 });
    check(true, '360 #pltag: 1-tap retry opens Tag dialog');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');

    // 1b. #pltag synced: true via keyboard restores focus to #pltag when closing Tag dialog after render
    await makePrivate();
    await page.focus('#pltag');
    await page.keyboard.press('Enter');
    await page.waitForSelector('dialog[open] button.primary');
    await page.click('dialog[open] button.primary');
    await page.waitForSelector('dialog.tagdialog #tdinput', { timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');
    const tagSyncedFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
    check(tagSyncedFocus === 'pltag', `360 #pltag: Escape from Tag dialog redraws Public and restores focus to #pltag (${tagSyncedFocus})`);

    // 1b2. #pltag on already-public collection: closing Tag dialog while PUT /tags is still in flight
    // renders the new tag later without stealing focus back from the user's later click elsewhere
    await page.focus('#pltag');
    await page.keyboard.press('Enter');
    await page.waitForSelector('dialog.tagdialog #tdinput', { timeout: 5000 });
    let relPutTag; putTagGate = new Promise((res) => { relPutTag = res; });
    const waitPutTag = new Promise((res) => { putTagSeen = res; });
    await page.fill('dialog.tagdialog #tdinput', 'ambient');
    await page.click('dialog.tagdialog #tdadd');
    await Promise.race([waitPutTag, sleep(5000).then(() => { throw new Error('PUT /tags not sent'); })]);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    await page.evaluate(() => {
      document.activeElement?.blur();
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    relPutTag(); putTagGate = null; putTagSeen = null;
    await page.waitForSelector('[data-pltag-open="ambient"]', { timeout: 5000 });
    const postTagFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
    check(postTagFocus !== 'pltag', `360 #pltag: post-close PUT /tags completion draws tag chip without stealing focus back to #pltag (${postTagFocus})`);
    postTags = [];

    // 1b3. Holding post-Tag-dialog render(): #pltag stays busy/disabled and neither #pltag nor #plshare opens a stale Share prompt
    await makePrivate();
    await page.click('#pltag');
    await page.waitForSelector('dialog[open] button.primary');
    await page.click('dialog[open] button.primary');
    await page.waitForSelector('dialog.tagdialog #tdinput', { timeout: 5000 });
    let relPl; getPlGate = new Promise((res) => { relPl = res; });
    const waitPlRead = new Promise((res) => { getPlSeen = res; });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    await Promise.race([waitPlRead, sleep(5000).then(() => { throw new Error('GET /playlists/c1 not sent'); })]);
    const busyTagMid = await page.evaluate(() => {
      const tb = document.querySelector('#pltag');
      return { busy: tb?.getAttribute('aria-busy'), dis: tb?.getAttribute('aria-disabled') };
    });
    await page.click('#pltag', { force: true });
    await page.click('#plshare', { force: true });
    const midDialogs = await page.evaluate(() => document.querySelectorAll('dialog[open]').length);
    check(busyTagMid.busy === 'true' && busyTagMid.dis === 'true' && midDialogs === 0, `360 #pltag: while post-dialog render waits, #pltag stays busy/disabled and neither #pltag nor #plshare opens Share (${JSON.stringify({ busyTagMid, midDialogs })})`);
    relPl(); getPlGate = null; getPlSeen = null;
    await page.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');

    // 1b4. Dismissing Share dialog early still holds vis lock during applyVis's post-PUT GET /playlists redraw
    await makePrivate();
    const visWaitHold = new Promise((res) => { visSeen = res; });
    visGate = new Promise((res) => { relVis = res; });
    let relPostVisPl; getPlGate = new Promise((res) => { relPostVisPl = res; });
    const waitPostVisPl = new Promise((res) => { getPlSeen = res; });
    await page.click('#plshare');
    await page.waitForSelector('dialog[open] button.primary');
    await page.click('dialog[open] button.primary');
    await Promise.race([visWaitHold, sleep(5000).then(() => { throw new Error('PUT /visibility not sent'); })]);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !history.state?.transient);
    relVis(); visGate = null;
    await Promise.race([waitPostVisPl, sleep(5000).then(() => { throw new Error('post-PUT GET /playlists/c1 not sent'); })]);
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.click('#plshare');
    const heldDuringApplyVis = await page.waitForFunction(() => (document.querySelector('dialog[open]') ? 'dialog' : /Still updating sharing/.test(document.querySelector('#toast')?.textContent || '') ? 'said' : null), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => 'none');
    check(heldDuringApplyVis === 'said', `360 #plshare: closed-dialog applyVis keeps vis lock during redraw (${heldDuringApplyVis})`);
    relPostVisPl(); getPlGate = null; getPlSeen = null;
    await page.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');

    // 1c. #pltag in phoneMode when synced=false goes through applyVis: re-reads /info, updates #plsyncnote, and restores focus to #pltag
    await makePrivate();
    phoneModeOn = true; visSynced = true; infoSyncErr = null;
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#pltag');
    visSynced = false; infoSyncErr = 'Sync timed out';
    const infoBefore = infoReads;
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.focus('#pltag');
    await page.keyboard.press('Enter');
    await page.waitForSelector('dialog[open] button.primary');
    await page.click('dialog[open] button.primary');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');
    const unsyncState = await page.evaluate((delta) => ({
      infoDelta: delta,
      syncNote: (document.querySelector('#plsyncnote')?.textContent || '').trim(),
      toastText: (document.querySelector('#toast')?.textContent || '').trim(),
      focusedId: document.activeElement?.id || document.activeElement?.tagName,
    }), infoReads - infoBefore);
    check(unsyncState.infoDelta >= 1 && /Sync timed out/.test(unsyncState.syncNote), `360 #pltag phoneMode !synced: refreshes GET /info and updates #plsyncnote (${JSON.stringify(unsyncState)})`);
    check(/Sharing on Pubky\. You can tag it once synced\./.test(unsyncState.toastText), `360 #pltag phoneMode !synced: toast explains sync pending (${unsyncState.toastText})`);
    check(unsyncState.focusedId === 'pltag', `360 #pltag phoneMode !synced: restores keyboard focus to #pltag (${unsyncState.focusedId})`);
    phoneModeOn = false; visSynced = true; infoSyncErr = null;
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plshare');

    // 1d. #plshare dialog closed mid-flight: watchAct stays active until PUT /visibility finishes so clicking elsewhere isn't stolen back
    await makePrivate();
    const visWaitAct = new Promise((res) => { visSeen = res; });
    visGate = new Promise((res) => { relVis = res; });
    await page.focus('#plshare');
    await page.keyboard.press('Enter');
    await page.waitForSelector('dialog[open] button.primary');
    await page.click('dialog[open] button.primary');
    await Promise.race([visWaitAct, sleep(5000).then(() => { throw new Error('PUT /visibility not sent'); })]);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !history.state?.transient);
    await page.mouse.click(2, 2);
    relVis(); visGate = null;
    await page.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');
    const keptOtherFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
    check(keptOtherFocus !== 'plshare', `360 #plshare: closed dialog still watches activity while PUT runs so focus isn’t stolen back to #plshare (${keptOtherFocus})`);

    // 1e. Leave collection and reopen it while PUT /visibility is in flight: still redraws to Public once PUT answers
    await makePrivate();
    const visWaitReopen = new Promise((res) => { visSeen = res; });
    visGate = new Promise((res) => { relVis = res; });
    await page.click('#plshare');
    await page.waitForSelector('dialog[open] button.primary');
    await page.click('dialog[open] button.primary');
    await Promise.race([visWaitReopen, sleep(5000).then(() => { throw new Error('PUT /visibility not sent'); })]);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !history.state?.transient);
    await page.click('[data-back]');
    await page.waitForSelector('[data-pl="c1"]');
    await page.click('[data-pl="c1"]');
    await page.waitForSelector('#plshare');
    relVis(); visGate = null;
    const redrawnOnReopen = await page.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 }).then(() => true, () => false);
    check(redrawnOnReopen, '360 #plshare: leaving and reopening the collection mid-PUT still updates it to Public');

    // 1f. Copy Pubky link in #plshare menu when clipboard is refused shows error toast without leaking pubky:// link
    if ((await page.getAttribute('#plshare', 'aria-pressed')) !== 'true') {
      await page.click('#plshare');
      await page.click('dialog[open] button.primary');
      await page.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true');
    }
    await page.evaluate(() => {
      document.querySelector('#toast').textContent = '';
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
      document.execCommand = () => false;
    });
    await page.click('#plshare');
    await page.locator(`${OPEN} .pop-item`, { hasText: 'Copy Pubky link' }).click();
    const copyFail = await page.waitForFunction(() => {
      const el = document.querySelector('#toast');
      const t = (el?.textContent || '').trim();
      return t ? { text: t, err: el.classList.contains('error') } : null;
    }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
    check(copyFail && copyFail.err && copyFail.text === 'Couldn’t copy to clipboard' && !/pubky:\/\//.test(copyFail.text), `360 Copy Pubky link: refused clipboard shows error toast without leaking URI (${JSON.stringify(copyFail)})`);

    // 2. ⋯ › Delete collection…: Delete dialog stays open & busy while DELETE runs and on error, then succeeds in 1 tap
    // Its dialog closed while the DELETE is out: chosen again it says so and opens no second dialog
    let relDelC; delGate = new Promise((res) => { relDelC = res; }); const delWaitC = new Promise((res) => { delSeen = res; });
    await openMenu(page, '#plmore'); await page.locator(`${OPEN} .pop-item`, { hasText: 'Delete collection…' }).click();
    await page.click('dialog[open] button.danger');
    await Promise.race([delWaitC, sleep(5000).then(() => { throw new Error('DELETE /playlists/c1 not sent'); })]);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !history.state?.transient);
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await openMenu(page, '#plmore'); await page.locator(`${OPEN} .pop-item`, { hasText: 'Delete collection…' }).click();
    const delAgain = await page.waitForFunction(() => (document.querySelector('dialog[open]') ? 'a second dialog' : /Still deleting this collection/.test(document.querySelector('#toast').textContent) ? 'said' : null), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => 'nothing');
    check(delAgain === 'said', `360 Delete collection: chosen again while its DELETE is out says so and asks nothing (${delAgain})`);
    if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && !history.state?.transient);
    relDelC(); delGate = null;
    await page.waitForFunction(() => /homeserver offline/.test(document.querySelector('#toast')?.textContent || ''));
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });

    const m = await openMenu(page, '#plmore');
    check(last(m) === 'Delete collection…', `360 #plmore still ends with Delete collection…`);
    await page.locator(`${OPEN} .pop-item`, { hasText: 'Delete collection…' }).click();
    await page.waitForSelector('dialog[open] button.danger');
    let relDel; delGate = new Promise((res) => { relDel = res; });
    const delWait1 = new Promise((res) => { delSeen = res; });
    await page.click('dialog[open] button.danger');
    await Promise.race([delWait1, sleep(5000).then(() => { throw new Error('DELETE /playlists/c1 not sent'); })]);
    const midDel = await page.evaluate(() => {
      const b = document.querySelector('dialog[open] button.danger');
      return { open: !!b, busy: b?.getAttribute('aria-busy'), dis: b?.getAttribute('aria-disabled') };
    });
    check(midDel.open && midDel.busy === 'true' && midDel.dis === 'true', `360 Delete collection: dialog stays open & busy during DELETE (${JSON.stringify(midDel)})`);
    relDel(); delGate = null;
    await page.waitForFunction(() => /homeserver offline/.test(document.querySelector('#toast')?.textContent || ''));
    const failDel = await page.evaluate(() => ({
      open: !!document.querySelector('dialog[open] button.danger'),
      focused: document.activeElement?.matches('dialog[open] button.danger'),
    }));
    check(failDel.open && failDel.focused, `360 Delete collection: failed DELETE keeps dialog open with Delete focused (${JSON.stringify(failDel)})`);
    delStatus = 204;
    await page.click('dialog[open] button.danger');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && location.pathname === '/playlists', null, { timeout: 5000 });
    check(true, '360 Delete collection: 1-tap retry deletes and returns to Collections');

    // 3. Cancelled startAskShare must not clear another visibility change's vis lock (phone-3141 review-3)
    // Open a fresh desktop context where GET /pubky takes >15 s on load so #plshare and #pltag both
    // render with state.pubkyUser === undefined, then start both before the second GET /pubky settles.
    {
      const c2 = await fx.create(browser, 1280, { collections: [fx.summary] });
      const p2 = c2.page;
      try {
        let pPub = false;
        let pubkyReqCount = 0;
        let relPubky1 = null;
        let relPubky2 = null;
        const pubkyGate1 = new Promise((r) => { relPubky1 = r; });
        const pubkyGate2 = new Promise((r) => { relPubky2 = r; });
        let relVis2 = null;
        let visSeen2 = null;
        const visGate2 = new Promise((r) => { relVis2 = r; });
        const visWait2 = new Promise((r) => { visSeen2 = r; });
        let visPuts2 = 0;

        await c2.context.route('**/v1/pubky', async (r) => {
          pubkyReqCount++;
          if (pubkyReqCount === 1) await pubkyGate1;
          else await pubkyGate2;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY, unsynced: 0, needs_resign: false, sync: null }) });
        });
        await c2.context.route('**/v1/playlists/c1', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, visibility: pPub ? 'public' : 'private', synced: true } }),
        }));
        await c2.context.route('**/v1/playlists/c1/visibility', async (r) => {
          visPuts2++;
          if (visSeen2) visSeen2();
          await visGate2;
          const b = JSON.parse(r.request().postData() || '{}');
          pPub = !!b.public;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, visibility: pPub ? 'public' : 'private', synced: true } }) });
        });

        await fx.go(p2, '/playlist/c1');
        await p2.waitForSelector('#plshare', { timeout: 25000 });
        await p2.click('#plshare');
        await p2.click('#pltag');
        relPubky2();
        await p2.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 2, null, { timeout: 5000 });
        // Confirm the top Share & tag dialog so vis:c1 is held during PUT /visibility
        await p2.locator('dialog[open]').last().locator('button.primary').click();
        await Promise.race([visWait2, sleep(5000).then(() => { throw new Error('PUT /visibility not sent'); })]);
        // Dismiss the top confirmed dialog (keeps vis lock) and then cancel the unconfirmed underlying dialog
        await p2.keyboard.press('Escape');
        await p2.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 1, null, { timeout: 5000 });
        await p2.keyboard.press('Escape');
        await p2.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 0, null, { timeout: 5000 });
        await p2.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
        await p2.click('#plshare');
        const lockHeld = await p2.waitForFunction(() => (document.querySelector('dialog[open]') ? 'dialog' : /Still updating sharing/.test(document.querySelector('#toast')?.textContent || '') ? 'said' : null), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => 'none');
        check(lockHeld === 'said' && visPuts2 === 1, `1280 #plshare: cancelled unconfirmed Share dialog keeps active vis lock (${lockHeld}, ${visPuts2} PUTs)`);
        relVis2();
        relPubky1();
        await p2.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });

        // 4. Failed Share followed by 1-tap retry and early Escape still holds vis lock until retry finishes
        pPub = false;
        let vis4Mode = 'fail';
        let relVis4 = null;
        let visSeen4 = null;
        const visGate4 = new Promise((r) => { relVis4 = r; });
        const visWait4 = new Promise((r) => { visSeen4 = r; });
        let visPuts4 = 0;
        await c2.context.unroute('**/v1/playlists/c1/visibility');
        await c2.context.route('**/v1/playlists/c1/visibility', async (r) => {
          visPuts4++;
          if (vis4Mode === 'fail') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'visibility failed' }) });
          if (visSeen4) visSeen4();
          await visGate4;
          const b = JSON.parse(r.request().postData() || '{}');
          pPub = !!b.public;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, visibility: pPub ? 'public' : 'private', synced: true } }) });
        });
        await fx.go(p2, '/playlist/c1');
        await p2.waitForSelector('#plshare');
        await p2.click('#plshare');
        await p2.waitForSelector('dialog[open] button.primary');
        await p2.click('dialog[open] button.primary');
        await p2.waitForFunction(() => /visibility failed/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
        vis4Mode = 'hold';
        await p2.click('dialog[open] button.primary');
        await Promise.race([visWait4, sleep(5000).then(() => { throw new Error('retry PUT /visibility not sent'); })]);
        await p2.keyboard.press('Escape');
        await p2.waitForFunction(() => !document.querySelector('dialog[open]') && !history.state?.transient, null, { timeout: 5000 });
        await p2.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
        await p2.click('#plshare');
        const retryLockHeld = await p2.waitForFunction(() => (document.querySelector('dialog[open]') ? 'dialog' : /Still updating sharing/.test(document.querySelector('#toast')?.textContent || '') ? 'said' : null), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => 'none');
        check(retryLockHeld === 'said' && visPuts4 === 2, `1280 #plshare: retry after failed Share dismissed early keeps active vis lock (${retryLockHeld}, ${visPuts4} PUTs)`);
        relVis4();
        await p2.waitForFunction(() => document.querySelector('#plshare')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
        check(!c2.state.errors.length, `1280 vis lock context: no page errors (${c2.state.errors.join('; ')})`);
      } finally { await c2.context.close(); }
    }
    check(!state.errors.length, `360 collection dialog retry: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      try { await run(browser, w); } catch (e) { failed++; console.log(`FAIL ${w}: ${e.message.split('\n')[0]}`); }
    }
    try { await runCollectionDialogRetry(browser); } catch (e) { failed++; console.log(`FAIL retry: ${e.message}`, e.stack || ''); }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
