// What takes a thing out ends its ⋯ menu. Queue's own ⋯ ends with Clear queue and a homeserver
// file's ⋯ with Delete from my homeserver. A song's ⋯ had Remove
// from library in the middle instead: after Edit tags…, before Which song is this?… / Wrong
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
    check(a.indexOf('Edit tags…') >= 0 && a.indexOf('Edit tags…') < a.indexOf('Copy link'), `${w}: Songs, matched song: Edit tags… keeps its place before Copy link`);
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
    check(c.includes('Copy link') && c.includes('Edit tags…'), `${w}: album row: the menu has Edit tags… and Copy link (${c.join(' · ')})`);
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
    let visStatus = 500;
    let delStatus = 500;
    let visGate = null;
    let delGate = null;
    let visSeen = null;
    let delSeen = null;
    let sock = null;
    await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
    await context.route('**/v1/playlists/c1', async (r) => {
      if (r.request().method() === 'DELETE') {
        if (delSeen) delSeen();
        if (delGate) await delGate;
        if (delStatus >= 400) return r.fulfill({ status: delStatus, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver offline' }) });
        return r.fulfill({ status: 204, body: '' });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, visibility: pub ? 'public' : 'private', synced: true } }),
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
        body: JSON.stringify({ ...fx.detail, summary: { ...fx.summary, visibility: pub ? 'public' : 'private', synced: true } }),
      });
    });
    await context.route('**/v1/tags**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: `pubky://${KEY}/pub/social/v1/posts/c1`, tags: [] }) }));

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
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));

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
    check(!state.errors.length, `360 collection dialog retry: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      try { await run(browser, w); } catch (e) { failed++; console.log(`FAIL ${w}: ${e.message.split('\n')[0]}`); }
    }
    try { await runCollectionDialogRetry(browser); } catch (e) { failed++; console.log(`FAIL retry: ${e.message.split('\n')[0]}`); }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
