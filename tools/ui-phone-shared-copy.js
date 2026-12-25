// Shared collections on phones (360, 412 Android) and desktop (1280):
//   1. Save a copy (#shcopy): Add to collection lists the copy at once, without a visit to Collections.
//   2. /shared/:user rows carry tabindex="0" role="button" and open by keyboard; an empty shared
//      collection disables Play with "Nothing to play yet".
// (Bookmarks: where the focus goes after Select, Remove is in ui-bookmarks-scale.js)
// Real candidate assets, isolated responses:
//   node tools/ui-phone-shared-copy.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-shared-copy-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const PK1 = 'pk' + 'a'.repeat(50);
const PK2 = 'pb' + 'o'.repeat(50);
const SH1 = '0000000000001';
const SH2 = '0000000000002';
const SH3 = '0000000000003';
const SONG = fx.SONG;

async function runWidth(browser, width, android) {
  const tag = `${width}${android ? '-android' : width < 600 ? '-phone' : '-desktop'}`;
  const { context, page, state } = await fx.create(browser, width, {
    mobile: width < 600,
    tracks: [fx.track, fx.track2],
  });
  if (android) {
    await page.addInitScript(() => {
      window.pmDesktop = { platform: 'android', openUrl() {}, setVolume() {} };
    });
  }
  await page.setViewportSize({ width, height: width === 360 ? 640 : 900 });

  let playlists = [
    { id: 'c1', name: 'Music and notes', items: 2, covers: [], visibility: 'private', synced: false, layout: 'list' },
  ];
  const copiedSummary = { id: 'c-copied', name: 'Shared Night Drive', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' };
  const copiedDetail = {
    summary: copiedSummary,
    playlist: { ...copiedSummary, items: [{ uri: SONG }] },
    tracks: [fx.track],
    entries: [{ kind: 'track', uri: SONG }],
    local_tracks: [],
  };

  await page.route(/\/v1\/pubky(\?|$)/, (r) => json(r, { user: PK1 }));
  await page.route(/\/v1\/playlists(\/|\?|$)/, (r) => {
    const u = new URL(r.request().url());
    const p = u.pathname.slice(3);
    if (p === '/playlists') return json(r, playlists);
    if (p === '/playlists/c1') return json(r, fx.detail2);
    if (p === '/playlists/c1/play-from') return json(r, fx.pf2);
    if (p === '/playlists/c-copied') return json(r, copiedDetail);
    if (p === '/playlists/c-copied/play-from') return json(r, { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] });
    return r.fallback();
  });
  await page.route(/\/v1\/shared\//, async (r) => {
    const p = new URL(r.request().url()).pathname.slice(3);
    if (p === `/shared/${PK2}/playlists`) return json(r, [{ id: SH1, name: 'Shared Night Drive', items: 1 }, { id: SH2, name: 'Empty Shared', items: 0 }]);
    if (p === '/shared/resolve') {
      const link = new URL(r.request().url()).searchParams.get('link') || '';
      if (link.includes(SH3)) return json(r, { user: PK2, id: SH3 });
      if (link.includes(SH2)) return json(r, { user: PK2, id: SH2 });
      return json(r, { user: PK2, id: SH1 });
    }
    if (p === `/shared/${PK2}/playlists/${SH1}`) {
      return json(r, {
        summary: { id: SH1, name: 'Shared Night Drive', description: '', link: `pubky://${PK2}/pub/social/v1/posts/${SH1}` },
        entries: [{ kind: 'track', uri: SONG }],
        play_from: { items: [{ index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
      });
    }
    if (p === `/shared/${PK2}/playlists/${SH2}`) {
      return json(r, {
        summary: { id: SH2, name: 'Empty Shared', description: '', link: `pubky://${PK2}/pub/social/v1/posts/${SH2}` },
        entries: [],
        play_from: { items: [] },
      });
    }
    if (p === `/shared/${PK2}/playlists/${SH3}`) {
      return json(r, {
        summary: { id: SH3, name: 'Unplayable Shared', description: '', link: `pubky://${PK2}/pub/social/v1/posts/${SH3}` },
        entries: [{ kind: 'track', uri: SONG }],
        play_from: { items: [{ index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', reason: 'Not on your services', plays_from: null }] },
      });
    }
    if (p === `/shared/${PK2}/collections/${SH1}/duplicate` && r.request().method() === 'POST') {
      if (!playlists.some((x) => x.id === copiedSummary.id)) playlists = [...playlists, copiedSummary];
      return json(r, copiedDetail);
    }
    return r.fallback();
  });
  try {
    // 1. In-app navigation from /playlists (primes state.playlists) -> open shared collection -> Save a copy
    await fx.go(page, '/playlists');
    await page.waitForSelector('#plnew');
    await page.click('#plnew');
    await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
    await page.locator('dialog.dialog input').waitFor();
    await page.fill('dialog.dialog input', `pubky://${PK2}/pub/social/v1/posts/${SH1}`);
    await page.click('dialog.dialog button.primary');
    await page.waitForSelector('#shcopy');
    await page.click('#shcopy');
    await page.waitForFunction(() => location.pathname === '/playlist/c-copied', null, { timeout: 5000 });
    await page.waitForSelector('#plsongs [data-smore="0"]');
    await page.click('#plsongs [data-smore="0"]');
    await page.waitForSelector('[data-mi]');
    await page.locator('[data-mi]:has-text("Add to collection")').click();
    await page.waitForSelector('dialog[open] #pplist');
    const pickerNames = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
    check(pickerNames.includes('Shared Night Drive'), `${tag}: Save a copy refreshes Add to collection picker (${JSON.stringify(pickerNames)})`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog[open]', { state: 'detached' });

    // 2. /shared/:user list rows have tabindex="0" role="button" and open by keyboard
    await fx.go(page, `/shared/${PK2}`);
    await page.waitForSelector('[data-shpl]');
    const shListAttrs = await page.locator('[data-shpl]').first().evaluate((el) => ({ ti: el.getAttribute('tabindex'), role: el.getAttribute('role') }));
    check(shListAttrs.ti === '0' && shListAttrs.role === 'button', `${tag}: /shared/:user row has tabindex="0" role="button"`);

    await page.locator('[data-shpl]').first().focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#shplay');
    check((await page.title()).startsWith('Shared Night Drive'), `${tag}: /shared/:user Enter opens shared collection`);

    // 3. Empty vs unplayable shared collection #shplay disabled title
    await fx.go(page, `/shared/${PK2}/${SH2}`);
    await page.waitForSelector('#shplay');
    const emptyPlay = await page.locator('#shplay').evaluate((b) => ({ disabled: b.disabled, title: b.title }));
    check(emptyPlay.disabled && emptyPlay.title === 'Nothing to play yet', `${tag}: empty shared collection #shplay title="${emptyPlay.title}"`);

    await fx.go(page, `/shared/${PK2}/${SH3}`);
    await page.waitForSelector('#shplay');
    const unavailPlay = await page.locator('#shplay').evaluate((b) => ({ disabled: b.disabled, title: b.title }));
    check(unavailPlay.disabled && unavailPlay.title === 'None of these songs is on your services', `${tag}: unplayable shared collection #shplay title="${unavailPlay.title}"`);

    await page.screenshot({ path: path.join(SHOTS, `shared-${tag}.png`) });
    check(!state.errors.length, `${tag}: no page errors (${state.errors.join(' | ')})`);
  } finally {
    await context.close();
  }
}

// Save a copy before any collection was read. 'race': the read asked before the copy is answered after the one asked
// behind it, and must not put the older list back. 'fails': the read behind the copy fails, so Add to collection reads
// again instead of listing the copy as the only collection.
async function runEmptyReadRace(browser, mode) {
  const tag = `360-empty-read-${mode}`;
  const { context, page, state } = await fx.create(browser, 360, {
    mobile: true,
    tracks: [fx.track, fx.track2],
  });
  await page.setViewportSize({ width: 360, height: 640 });
  const existing = { id: 'c1', name: 'Music and notes', items: 2, covers: [], visibility: 'private', synced: false, layout: 'list' };
  const copiedSummary = { id: 'c-copied', name: 'Shared Night Drive', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' };
  const copiedDetail = {
    summary: copiedSummary,
    playlist: { ...copiedSummary, items: [{ uri: SONG }] },
    tracks: [fx.track],
    entries: [{ kind: 'track', uri: SONG }],
    local_tracks: [],
  };
  let copiedOnServer = false;
  let plCalls = 0;
  let relFirstRead;
  const firstReadGate = new Promise((res) => { relFirstRead = res; });
  await page.route(/\/v1\/pubky(\?|$)/, (r) => json(r, { user: PK1 }));
  await page.route(/\/v1\/playlists(\/|\?|$)/, async (r) => {
    const p = new URL(r.request().url()).pathname.slice(3);
    if (p === '/playlists') {
      const n = ++plCalls;
      if (n === 1) {
        await firstReadGate;
        // Answered before the copy was stored: does not include copiedSummary
        return json(r, [existing]);
      }
      if (mode === 'fails' && n === 2) return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'The node is busy' }) });
      return json(r, copiedOnServer ? [existing, copiedSummary] : [existing]);
    }
    if (p === '/playlists/c-copied') return json(r, copiedDetail);
    if (p === '/playlists/c-copied/play-from') return json(r, { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] });
    return r.fallback();
  });
  await page.route(/\/v1\/shared\//, async (r) => {
    const p = new URL(r.request().url()).pathname.slice(3);
    if (p === `/shared/${PK2}/playlists/${SH1}`) {
      return json(r, {
        summary: { id: SH1, name: 'Shared Night Drive', description: '', link: `pubky://${PK2}/pub/social/v1/posts/${SH1}` },
        entries: [{ kind: 'track', uri: SONG }],
        play_from: { items: [{ index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
      });
    }
    if (p === `/shared/${PK2}/collections/${SH1}/duplicate` && r.request().method() === 'POST') {
      copiedOnServer = true;
      return json(r, copiedDetail);
    }
    return r.fallback();
  });
  try {
    // Open row menu on /tracks so the first GET /playlists is in flight while state.playlists is still empty
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track [data-act="more"]');
    await page.click('#tracklist .track [data-act="more"]', { force: true });
    const askedTimes = async (n) => { const end = Date.now() + 10000; while (plCalls < n && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); if (plCalls < n) throw new Error(`${tag}: read ${n} of /playlists never came`); };
    await askedTimes(1);
    await page.evaluate((u) => { history.pushState(null, '', u); dispatchEvent(new PopStateEvent('popstate')); }, `/shared/${PK2}/${SH1}`);
    await page.waitForSelector('#shcopy');
    const behind = fx.landed(page, /\/v1\/playlists$/, () => {});
    await page.click('#shcopy');
    await page.waitForFunction(() => location.pathname === '/playlist/c-copied', null, { timeout: 10000 });
    await behind; // (the read behind the copy is answered first)
    await askedTimes(2);
    if (mode === 'race') { // (the older answer comes last, and has reached the page)
      await fx.landed(page, /\/v1\/playlists$/, relFirstRead);
    }
    await page.waitForSelector('#plsongs [data-smore="0"]');
    await page.click('#plsongs [data-smore="0"]');
    await page.waitForSelector('[data-mi]');
    await page.locator('[data-mi]:has-text("Add to collection")').click();
    await page.waitForSelector('dialog[open] #pplist');
    const pickerNames = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
    check(plCalls === (mode === 'fails' ? 3 : 2) && pickerNames.includes('Shared Night Drive') && pickerNames.includes('Music and notes'), `${tag}: after Save a copy, Add to collection lists the copy and the collection there was (${plCalls} reads, ${JSON.stringify(pickerNames)})`);
    check(!state.errors.length, `${tag}: no page errors (${state.errors.join(' | ')})`);
  } finally {
    relFirstRead();
    await context.close();
  }
}

// No collection yet: New collection's own read of the list is slow, and Save a copy comes meanwhile. The slow answer,
// asked for before the copy, must not take the copy out of Add to collection again.
async function runOlderCreateRead(browser) {
  const tag = '360-older-create-read';
  const { context, page, state } = await fx.create(browser, 360, { mobile: true, tracks: [fx.track, fx.track2] });
  await page.setViewportSize({ width: 360, height: 640 });
  const mk = (id, name) => ({ id, name, items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' });
  const made = mk('c-made', 'Made first'); const copied = mk('c-copied', 'Shared Night Drive');
  const detail = (s) => ({ summary: s, playlist: { ...s, items: [{ uri: SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: SONG }], local_tracks: [] });
  const pf = { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] };
  let have = []; let reads = 0; let relSlow; const slow = new Promise((res) => { relSlow = res; });
  await page.route(/\/v1\/pubky(\?|$)/, (r) => json(r, { user: PK1 }));
  await page.route(/\/v1\/playlists(\/|\?|$)/, async (r) => {
    const p = new URL(r.request().url()).pathname.slice(3);
    if (p === '/playlists' && r.request().method() === 'POST') { have = [made]; return json(r, detail(made)); }
    if (p === '/playlists') { const n = ++reads; const now = have; if (n === 2) await slow; return json(r, now); }
    if (p === '/playlists/c-copied') return json(r, detail(copied));
    if (p === '/playlists/c-copied/play-from') return json(r, pf);
    return r.fallback();
  });
  await page.route(/\/v1\/shared\//, async (r) => {
    const p = new URL(r.request().url()).pathname.slice(3);
    if (p === `/shared/${PK2}/playlists/${SH1}`) return json(r, { summary: { id: SH1, name: copied.name, description: '', link: `pubky://${PK2}/pub/social/v1/posts/${SH1}` }, entries: [{ kind: 'track', uri: SONG }], play_from: { items: pf.items } });
    if (p === `/shared/${PK2}/collections/${SH1}/duplicate`) { have = [made, copied]; return json(r, detail(copied)); }
    return r.fallback();
  });
  const until = async (fn, what) => { const end = Date.now() + 10000; while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error(`${tag}: ${what}`); };
  try {
    await fx.go(page, '/tracks');
    await page.click('#tracklist .track [data-act="more"]', { force: true });
    await page.locator('[data-mi]:has-text("Add to collection")').click();
    await page.click('dialog[open] [data-ppnew]');
    await until(() => reads === 2, 'the read after New collection never came');
    await page.evaluate((u) => { history.pushState(null, '', u); dispatchEvent(new PopStateEvent('popstate')); }, `/shared/${PK2}/${SH1}`);
    await page.waitForSelector('#shcopy');
    await page.click('#shcopy');
    await page.waitForFunction(() => location.pathname === '/playlist/c-copied', null, { timeout: 10000 });
    // (the new collection is kept at once, so the copy sends no read of its own; the older answer lacks the copy: asked again)
    await fx.landed(page, /\/v1\/playlists$/, relSlow);
    await until(() => reads === 3, 'the older answer was not asked again');
    await page.click('#plsongs [data-smore="0"]');
    await page.locator('[data-mi]:has-text("Add to collection")').click();
    await page.waitForSelector('dialog[open] #pplist');
    const names = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
    check(reads === 3 && names.includes(copied.name) && names.includes(made.name), `${tag}: the older answer doesn't take the copy out of Add to collection (${reads} reads, ${JSON.stringify(names)})`);
    check(!state.errors.length, `${tag}: no page errors (${state.errors.join(' | ')})`);
  } finally { relSlow(); await context.close(); }
}

// With a collection there already: New collection's read is out, and a song is added to the other collection meanwhile.
// In the end both show: the new collection, and the other one with its new count.
async function runChangeDuringRead(browser) {
  const tag = '360-change-during-read';
  const { context, page, state } = await fx.create(browser, 360, { mobile: true, tracks: [fx.track, fx.track2] });
  await page.setViewportSize({ width: 360, height: 640 });
  const mk = (id, name, items) => ({ id, name, items, covers: [], visibility: 'private', synced: false, layout: 'list' });
  let have = [mk('c-old', 'Music and notes', 4)]; let reads = 0; let relSlow; const slow = new Promise((res) => { relSlow = res; });
  await page.route(/\/v1\/pubky(\?|$)/, (r) => json(r, { user: PK1 }));
  await page.route(/\/v1\/playlists(\/|\?|$)/, async (r) => {
    const p = new URL(r.request().url()).pathname.slice(3); const post = r.request().method() === 'POST';
    if (p === '/playlists' && post) { have = [...have, mk('c-made', 'Made first', 1)]; return json(r, { summary: have[1] }); }
    if (p === '/playlists/c-old/items' && post) { have = have.map((x) => (x.id === 'c-old' ? { ...x, items: 5 } : x)); return json(r, { summary: have[0] }); }
    if (p === '/playlists') { const n = ++reads; const now = have; if (n === 2) await slow; return json(r, now); }
    return r.fallback();
  });
  let ended = 0; page.on('requestfinished', (q) => { if (q.method() === 'GET' && new URL(q.url()).pathname === '/v1/playlists') ended++; });
  const until = async (fn, what) => { const end = Date.now() + 10000; while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error(`${tag}: ${what}`); };
  const picker = async () => {
    await page.click('#tracklist .track [data-act="more"]', { force: true });
    await page.locator('[data-mi]:has-text("Add to collection")').click();
    await page.waitForSelector('dialog[open] [data-ppi]');
  };
  try {
    await fx.go(page, '/tracks');
    await picker();
    await page.click('dialog[open] [data-ppnew]');
    await until(() => reads === 2, 'the read after New collection never came');
    await picker();
    await page.locator('dialog[open] [data-ppi]', { hasText: 'Music and notes' }).click(); // (the new one is listed already, first)
    await page.waitForFunction(() => /Added to/.test(document.querySelector('#toast').textContent), null, { timeout: 10000 });
    await fx.landed(page, /\/v1\/playlists$/, relSlow);
    await until(() => ended === 3, 'the list was not read again after the change'); // (its answer is in, not only asked for)
    await page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 100)), 50); }));
    await picker();
    const rows = (await page.locator('dialog[open] [data-ppi]').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
    check(rows.some((t) => /Made first/.test(t)) && rows.some((t) => /Music and notes/.test(t) && /\b5\b/.test(t)), `${tag}: Add to collection lists the new collection and the changed one (${reads} reads, ${JSON.stringify(rows)})`);
    check(!state.errors.length, `${tag}: no page errors (${state.errors.join(' | ')})`);
  } catch (e) { check(false, e.message); } finally { relSlow(); await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, true], [1280, false]]) {
      await runWidth(browser, w, android);
    }
    await runEmptyReadRace(browser, 'race');
    await runEmptyReadRace(browser, 'fails');
    await runOlderCreateRead(browser);
    await runChangeDuringRead(browser);
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
