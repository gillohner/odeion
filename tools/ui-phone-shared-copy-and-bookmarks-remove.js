// Shared collection Save-a-copy cache refresh, empty #shplay label & /shared/:user keyboard
// semantics, and Bookmarks Select -> Remove keyboard focus restoration across phone (360, 412
// Android) and desktop (1280):
//   1. Save a copy (#shcopy) invalidates cached playlists so Add to collection immediately lists
//      the copied collection without revisiting /playlists.
//   2. /shared/:user rows carry tabindex="0" role="button" and open by keyboard; empty shared
//      collections disable #shplay with "Nothing to play yet".
//   3. Bookmarks Select -> Remove via keyboard moves focus to the next remaining song (or
//      preceding song when removing the last, the clicked song on failure, or empty action /
//      heading when none remain), without stealing focus if the user acted elsewhere.
// Real candidate assets, isolated responses:
//   node tools/ui-phone-shared-copy-and-bookmarks-remove.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-shared-copy-bookmarks-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const PK1 = 'pk' + 'a'.repeat(50);
const PK2 = 'pb' + 'o'.repeat(50);
const SH1 = '0000000000001';
const SH2 = '0000000000002';
const SH3 = '0000000000003';
const SONG = fx.SONG;
const t2 = fx.track2;
const t3 = { ...fx.track, id: 3, title: 'Midnight Echoes', track_no: 3, mbid: '11111111-1111-4111-8111-111111111111', canonical_uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111' };

async function runWidth(browser, width, android) {
  const tag = `${width}${android ? '-android' : width < 600 ? '-phone' : '-desktop'}`;
  const { context, page, state } = await fx.create(browser, width, {
    mobile: width < 600,
    tracks: [fx.track, t2, t3],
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
  let favTracks = [fx.track, t2, t3];
  let failDelete = false;
  let releaseDel = null;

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
    if (p === `/shared/${PK2}/playlists/${SH1}/copy` && r.request().method() === 'POST') {
      if (!playlists.some((x) => x.id === copiedSummary.id)) playlists = [...playlists, copiedSummary];
      return json(r, copiedDetail);
    }
    return r.fallback();
  });
  await page.route(/\/v1\/(bookmarks|favourites)(\?|$)/, async (r) => {
    const req = r.request();
    if (req.method() === 'DELETE') {
      if (releaseDel) await new Promise((res) => { releaseDel = res; });
      if (failDelete) return json(r, { error: 'homeserver error' }, 503);
      const tid = Number(new URL(req.url()).searchParams.get('track_id'));
      favTracks = favTracks.filter((t) => t.id !== tid);
      return json(r, { uri: `track:${tid}`, on: false });
    }
    return json(r, {
      uris: favTracks.map((t) => t.canonical_uri),
      tracks: favTracks,
      albums: [],
      artists: [],
      other: [],
    });
  });

  try {
    // 1. In-app navigation from /playlists (primes state.playlists) -> open shared collection -> Save a copy
    await fx.go(page, '/playlists');
    await page.waitForSelector('#plshared');
    await page.fill('#plshared', `pubky://${PK2}/pub/social/v1/posts/${SH1}`);
    await page.click('#plopenshared');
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

    // 4. Bookmarks Select -> Remove keyboard focus restoration (3 tracks: track 1, 2, 3)
    await fx.go(page, '/favourites');
    await page.waitForSelector('#favsongs [data-selstart]');
    await page.locator('#favsongs [data-selstart]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.selbar');
    // Failed DELETE on middle row (data-i="1", tid 2) restores focus to track 2's More (not row 0 or body)
    failDelete = true;
    await page.locator('#favsongs .track[data-i="1"] .selbox input').focus();
    await page.keyboard.press('Space');
    await page.locator('.selbar [data-sel="remove"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.selbar', { state: 'detached' });
    await sleep(30);
    const failFocus = await page.evaluate(() => ({ tid: document.activeElement?.closest('.track')?.dataset?.tid || null, act: document.activeElement?.dataset?.act || null }));
    check(failFocus.tid === '2' && failFocus.act === 'more', `${tag}: Bookmarks failed Select -> Remove keeps focus on selected track (${JSON.stringify(failFocus)})`);

    // Removing middle row (data-i="1", tid 2) focuses next remaining song (tid 3), not row 0 (tid 1)
    failDelete = false;
    await page.locator('#favsongs [data-selstart]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.selbar');
    await page.locator('#favsongs .track[data-i="1"] .selbox input').focus();
    await page.keyboard.press('Space');
    await page.locator('.selbar [data-sel="remove"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('#favsongs .track').length === 2, null, { timeout: 4000 });
    await page.waitForSelector('.selbar', { state: 'detached' });
    await sleep(30);
    const nextFocus = await page.evaluate(() => ({ tid: document.activeElement?.closest('.track')?.dataset?.tid || null, act: document.activeElement?.dataset?.act || null }));
    check(nextFocus.tid === '3' && nextFocus.act === 'more', `${tag}: Bookmarks removing middle song focuses next remaining song (${JSON.stringify(nextFocus)})`);

    // Removing last remaining song (data-i="1", tid 3) focuses preceding remaining song (tid 1)
    await page.locator('#favsongs [data-selstart]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.selbar');
    await page.locator('#favsongs .track[data-i="1"] .selbox input').focus();
    await page.keyboard.press('Space');
    await page.locator('.selbar [data-sel="remove"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('#favsongs .track').length === 1, null, { timeout: 4000 });
    await page.waitForSelector('.selbar', { state: 'detached' });
    await sleep(30);
    const prevFocus = await page.evaluate(() => ({ tid: document.activeElement?.closest('.track')?.dataset?.tid || null, act: document.activeElement?.dataset?.act || null }));
    check(prevFocus.tid === '1' && prevFocus.act === 'more', `${tag}: Bookmarks removing last song focuses preceding song (${JSON.stringify(prevFocus)})`);

    // Acted elsewhere while DELETE is in flight does not steal focus
    favTracks = [fx.track, t2, t3];
    await fx.go(page, '/favourites');
    await page.waitForSelector('#favsongs [data-selstart]');
    await page.locator('#favsongs [data-selstart]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.selbar');
    await page.locator('#favsongs .track[data-i="1"] .selbox input').focus();
    await page.keyboard.press('Space');
    releaseDel = () => {};
    await page.locator('.selbar [data-sel="remove"]').focus();
    await page.keyboard.press('Enter');
    await page.locator('#search').focus();
    await page.keyboard.press('Shift');
    releaseDel();
    releaseDel = null;
    await page.waitForFunction(() => document.querySelectorAll('#favsongs .track').length === 2, null, { timeout: 4000 });
    await sleep(30);
    const actedId = await page.evaluate(() => document.activeElement?.id || null);
    check(actedId === 'search', `${tag}: Bookmarks Select -> Remove does not steal focus when user acted elsewhere (${actedId})`);

    // Removing all songs (via All -> Remove) lands on empty state's primary action
    await page.locator('#favsongs [data-selstart]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.selbar');
    await page.locator('.selbar [data-sel="all"]').focus();
    await page.keyboard.press('Enter');
    await page.locator('.selbar [data-sel="remove"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#main .empty');
    await page.waitForSelector('.selbar', { state: 'detached' });
    await sleep(30);
    const emptyFocus = await page.evaluate(() => ({ cls: document.activeElement?.className || '', emptyBtn: !!document.activeElement?.closest('.empty') }));
    check(emptyFocus.emptyBtn, `${tag}: Bookmarks removing all songs focuses empty action (${JSON.stringify(emptyFocus)})`);

    await page.screenshot({ path: path.join(SHOTS, `bookmarks-empty-${tag}.png`) });
    check(!state.errors.length, `${tag}: no page errors (${state.errors.join(' | ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, true], [1280, false]]) {
      await runWidth(browser, w, android);
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
