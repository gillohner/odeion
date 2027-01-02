// A collection whose songs are all "on this node only" (not identified yet, so not on the
// homeserver) lists them in its "On this node only" section; the Songs card above them must not
// say "This collection is empty" under a head that counts those same songs. A collection with no songs
// at all still says it is empty, and one with both kinds keeps its Songs card.
// All that is said about a homeserver only when there is one (the node signed in to Pubky): without
// one nothing is synced, so the songs not identified yet are simply the collection's Songs (or "Not
// identified yet" under identified ones), with no sync paragraph, and the sentence under the buttons
// and the Delete dialog don't name a homeserver either.
// Real UI in Chromium against fixtures (no node), 1280, 1024 and 768 px, plus a 412 px phone, signed in
// to Pubky; 1280 px and a 360 px phone without.
//   node tools/ui-playlist-local-only.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'playlist-local-only-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const local = [1, 2, 3].map((k) => ({ ...fx.track, id: 100 + k, title: `Unknown tape ${k}`, mbid: null, canonical_uri: null, duration_ms: 180000 }));
const pfOf = (tracks) => ({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false,
  items: tracks.map((t, k) => ({ index: k, uri: t.canonical_uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) });
const listOf = (id, tracks, localTracks) => {
  const summary = { ...fx.summary, id, name: `List ${id}`, items: tracks.length + localTracks.length };
  return { summary, fixtures: {
    [`/playlists/${id}`]: { body: { summary, playlist: { ...summary, items: tracks.map((t) => ({ uri: t.canonical_uri })) }, tracks, entries: tracks.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: localTracks } },
    [`/playlists/${id}/play-from`]: { body: pfOf(tracks) },
  } };
};
const cases = [
  { id: 'lo', want: 'local', ...listOf('lo', [], local) },
  { id: 'mx', want: 'both', ...listOf('mx', [fx.track], local) },
  { id: 'em', want: 'empty', ...listOf('em', [], []) },
];
const fixtures = Object.assign({ '/playlists': { body: cases.map((c) => c.summary) } }, ...cases.map((c) => c.fixtures));

const look = () => {
  const vis = (el) => !!el && el.getClientRects().length > 0;
  const songs = document.querySelector('#plsongs'); const lo = document.querySelector('#pllocal');
  const loHead = lo && lo.querySelector('.section-head');
  const loH3 = loHead && loHead.querySelector('h3');
  const loCount = loHead && loHead.querySelector('h3 + .muted');
  const loSel = loHead && loHead.querySelector('[data-selstart]');
  return {
    sub: (document.querySelector('.hero .sub') || {}).textContent || '',
    songsShown: vis(songs),
    emptyShown: [...document.querySelectorAll('main .empty, main [class*="empty"]')].some((e) => vis(e) && /collection is empty/i.test(e.textContent)),
    emptyAnywhere: /This collection is empty/.test(document.querySelector('main').innerText),
    songRows: songs ? [...songs.querySelectorAll('.srow')].filter(vis).length : 0,
    localShown: vis(lo),
    localRows: lo ? [...lo.querySelectorAll('.srow')].filter(vis).length : 0,
    localHead: loH3 ? loH3.textContent.trim() : '',
    localCount: loCount ? loCount.textContent.trim() : '',
    localSelect: vis(loSel) && !loSel.classList.contains('selone') && /Select/.test(loSel.textContent),
    localNote: lo ? !!lo.querySelector(':scope > p') : false,
    syncNote: ((document.querySelector('#plsyncnote') || {}).textContent || '').trim(),
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };
const REC1 = '11111111-1111-4111-8111-111111111111';
const REC_URI = `https://musicbrainz.org/recording/${REC1}`;
const menuLabels = (page) => page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
const openMenuByKey = async (page, sel) => {
  await page.locator(sel).focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
};
const pickWhichSongMenu = async (page) => {
  const idx = await page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].findIndex((b) => /Which song is this/.test(b.textContent)));
  if (idx < 0) return false;
  for (let i = 0; i < idx; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  return true;
};

async function checkLocalMenuAndIdentify(browser) {
  for (const [width, phone] of [[1280, false], [412, true]]) {
    const tag = `${width} menu`;
    // 1. Owner menu labels on #pllocal vs listener exclusion
    for (const role of ['owner', 'listener']) {
      const { context, page } = await fx.create(browser, width, { role, fixtures, collections: cases.map((c) => c.summary), ...(phone ? { mobile: true, touch: true } : {}) });
      const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
      await fx.go(page, '/playlist/mx');
      await page.waitForSelector('#pllocal [data-smore="0"]');
      await page.click('#pllocal [data-smore="0"]', { force: true });
      await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
      const labels = await menuLabels(page);
      if (role === 'owner') {
        const w = labels.indexOf('Which song is this?…');
        const ed = labels.indexOf('Edit song info…');
        const cp = labels.indexOf('Copy link');
        check(w > ed && w < cp, `${tag} (${role}): #pllocal offers Which song is this?… between Edit song info… and Copy link (${labels.join(' | ')})`);
        check(!labels.includes('Wrong match?…'), `${tag} (${role}): #pllocal omits Wrong match?…`);
      } else {
        check(!labels.includes('Which song is this?…') && !labels.includes('Wrong match?…'), `${tag} (${role}): listener sees neither match item (${labels.join(' | ')})`);
      }
      check(!errors.length, `${tag} (${role}): no page errors`);
      await context.close();
    }

    // 2. Keyboard cancel keeps focus on #pllocal [data-smore="0"]; identify promotes to #plsongs and focuses promoted song
    let promoted = false;
    let holdPlaylist = null; let openPlaylist = () => {}; let held = 0;
    const holdReads = (ctx) => ctx.route(/\/v1\/playlists\/lo(\?|$)/, async (r) => { if (holdPlaylist) { held++; await holdPlaylist; } return r.fallback(); });
    const promotedTrack = { ...local[0], title: 'Matched Tape 1', mbid: REC1, canonical_uri: REC_URI };
    const dynFixtures = {
      ...fixtures,
      '/library/tracks/101/candidates': { body: { track: local[0], needs_contact: false, found: [], suggestions: [{ id: 1, recording_mbid: REC1, title: 'Matched Tape 1', artist: 'Sefa', release_title: 'Journey', score: 0.96 }] } },
      '/library/suggestions/1/accept': { body: { ...promotedTrack, canonical: [{ kind: 'recording', mbid: REC1 }] } },
      '/playlists/lo': { get body() { return promoted ? listOf('lo', [promotedTrack], local.slice(1)).fixtures['/playlists/lo'].body : fixtures['/playlists/lo'].body; } },
      '/playlists/lo/play-from': { get body() { return pfOf(promoted ? [promotedTrack] : []); } },
    };
    const { context, page, state } = await fx.create(browser, width, { fixtures: dynFixtures, collections: [cases[0].summary], ...(phone ? { mobile: true, touch: true } : {}) });
    await holdReads(context);
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await fx.go(page, '/playlist/lo');
    await page.waitForSelector('#pllocal [data-smore="0"]');

    // Cancel via Escape restores focus to #pllocal [data-smore="0"]
    await openMenuByKey(page, '#pllocal [data-smore="0"]');
    check(await pickWhichSongMenu(page), `${tag}: keyboard opens Which song is this?…`);
    await page.waitForSelector('dialog[open]');
    await page.keyboard.press('Escape');
    check(await until(() => page.evaluate(() => !document.querySelector('dialog[open]') && document.activeElement?.matches('#pllocal [data-smore="0"]'))), `${tag}: cancelling Which song is this?… restores focus to #pllocal More`);

    // Accept suggestion promotes track 101 to #plsongs and moves focus onto it
    await openMenuByKey(page, '#pllocal [data-smore="0"]');
    check(await pickWhichSongMenu(page), `${tag}: keyboard re-opens Which song is this?…`);
    await page.waitForSelector('dialog[open] .choice.primary');
    promoted = true; holdPlaylist = new Promise((res) => { openPlaylist = res; });
    await page.keyboard.press('Enter');
    const acceptHit = await until(() => state.hits.some((h) => h.v === '/library/suggestions/1/accept' && h.m === 'POST'));
    check(acceptHit, `${tag}: accepting suggestion calls POST /library/suggestions/1/accept`);
    // The node moves the song at its next read, so the places below it shift: no Remove by place until the new list is here
    const still = await until(() => held > 0 && page.evaluate(() => document.querySelector('#pllocal').inert && document.querySelectorAll('#pllocal .srow').length === 3));
    check(still, `${tag}: the rows take no press while the collection is read again`);
    await page.evaluate(() => { const b = document.querySelector('#pllocal [data-lrm="0"]'); const r = b.getBoundingClientRect(); const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); if (at && b.contains(at)) b.click(); });
    check(!state.hits.some((h) => h.m === 'DELETE'), `${tag}: Remove on a row there removes nothing`);
    holdPlaylist = null; openPlaylist();
    const promotedFocus = await until(() => page.evaluate(() => {
      const a = document.activeElement;
      const row = document.querySelector('#plsongs [data-tid="101"]');
      if (!a || !row || !row.contains(a)) return false;
      return a.matches('[data-smore]');
    }));
    check(promotedFocus, `${tag}: focus moves onto promoted row 101 in #plsongs ([data-smore])`);
    const postCounts = await page.evaluate(() => ({ songs: document.querySelectorAll('#plsongs .srow').length, local: document.querySelectorAll('#pllocal .srow').length }));
    check(postCounts.songs === 1 && postCounts.local === 2, `${tag}: track 101 moved from On this node only (${postCounts.local}) to Songs (${postCounts.songs})`);
    check(!errors.length, `${tag}: no page errors during identify`);
    await context.close();

    // 3. User-acted-elsewhere guard during slow playlist re-render after identify
    promoted = false; held = 0;
    const { context: c2, page: p2 } = await fx.create(browser, width, { fixtures: dynFixtures, collections: [cases[0].summary], ...(phone ? { mobile: true, touch: true } : {}) });
    await holdReads(c2);
    await fx.go(p2, '/playlist/lo');
    await p2.waitForSelector('#pllocal [data-smore="0"]');
    await openMenuByKey(p2, '#pllocal [data-smore="0"]');
    await pickWhichSongMenu(p2);
    await p2.waitForSelector('dialog[open] .choice.primary');
    promoted = true; holdPlaylist = new Promise((res) => { openPlaylist = res; });
    await p2.keyboard.press('Enter');
    await until(() => held > 0);
    await p2.locator('#plmore').focus();
    await p2.keyboard.press('Shift');
    check(await p2.evaluate(() => document.querySelectorAll('#plsongs .srow').length === 0), `${tag}: the collection is still being read`);
    holdPlaylist = null; openPlaylist();
    check(await until(() => p2.evaluate(() => document.querySelectorAll('#plsongs .srow').length === 1 && !document.querySelector('#pllocal').inert)), `${tag}: the song is in Songs, and the rows take presses again`);
    await sleep(80);
    const stayedOnMore = await p2.evaluate(() => document.activeElement?.id === 'plmore');
    check(stayedOnMore, `${tag}: focus stays on #plmore when user acted during slow redraw`);
    await c2.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    const HOME = 'q' + 'k'.repeat(51); // (a Pubky key's shape, no one's)
    for (const [width, phone, home] of [[1280, false, true], [1024, false, true], [768, false, true], [412, true, true], [1280, false, false], [360, true, false]]) {
      const { context, page } = await fx.create(browser, width, { fixtures: { ...fixtures, '/pubky': { body: { user: home ? HOME : null } } }, collections: cases.map((c) => c.summary), ...(phone ? { mobile: true, touch: true } : {}) });
      const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
      for (const c of cases) {
        await fx.go(page, `/playlist/${c.id}`);
        await page.waitForFunction((id) => (document.querySelector('main h1') || {}).textContent === `List ${id}`, c.id, { timeout: 7000 }).catch(() => {});
        await page.waitForFunction(() => !document.querySelector('#plsongs .skeleton, #plsongs .chip-sk'), null, { timeout: 4000 }).catch(() => {});
        const tag = `${width} ${c.want}${home ? '' : ' (no homeserver)'}`; const s = await page.evaluate(look);
        if (!home) {
          check(s.syncNote === 'Private on this node.', `${tag}: the sentence under the buttons names no homeserver ("${s.syncNote}")`);
          check(!s.localNote, `${tag}: no paragraph about syncing`);
          if (c.want === 'local') {
            check(!s.songsShown && s.localShown && s.localRows === 3 && s.localHead === 'Songs' && !s.localCount, `${tag}: the 3 songs are the collection's Songs, head "${s.localHead}"`);
            check(s.localSelect, `${tag}: Songs offers Select`);
            check(!s.emptyAnywhere, `${tag}: nothing says empty`);
            // ⋯ › Delete collection…: the dialog says where it goes from, without a homeserver
            await page.click('#plmore');
            await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Delete collection…' }).click();
            await page.waitForSelector('dialog[open]', { timeout: 5000 });
            const said = (await page.locator('dialog[open]').innerText()).replace(/\s+/g, ' ');
            check(/goes from this node\. The songs stay where they are\./.test(said) && !/homeserver/.test(said), `${tag}: Delete names no homeserver ("${said.slice(0, 120)}")`);
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
            await page.screenshot({ path: path.join(SHOTS, `${width}-local-only-no-homeserver.png`), fullPage: true });
          } else if (c.want === 'both') {
            check(s.songsShown && s.songRows === 1 && s.localShown && s.localRows === 3, `${tag}: Songs lists the identified song, the other 3 below (${s.songRows}, ${s.localRows})`);
            check(s.localHead === 'Not identified yet' && /3 songs/.test(s.localCount), `${tag}: the other 3 under "Not identified yet" with their count ("${s.localHead} ${s.localCount}")`);
            check(s.localSelect, `${tag}: Not identified yet offers Select`);
          } else {
            check(s.songsShown && s.emptyShown && !s.localShown, `${tag}: a collection with no songs still says "This collection is empty"`);
          }
        } else if (c.want === 'local') {
          check(s.localHead === 'On this node only' && /3 songs/.test(s.localCount) && /saved to your homeserver on the next sync/.test(s.syncNote), `${tag}: with a homeserver, "On this node only" and the next sync are said ("${s.localHead} ${s.localCount}" / "${s.syncNote}")`);
          check(s.localSelect, `${tag}: On this node only offers Select`);
          check(/3 songs/.test(s.sub), `${tag}: the head counts the 3 songs ("${s.sub.trim()}")`);
          check(!s.emptyAnywhere, `${tag}: no "This collection is empty" over the songs on this node`);
          check(!s.songsShown, `${tag}: no empty Songs card above "On this node only"`);
          check(s.localShown && s.localRows === 3, `${tag}: "On this node only" lists the 3 songs (${s.localRows})`);
          const note = await page.locator('#pllocal > p').textContent();
          check(note.includes('⋯ › Which song is this?…') && !note.includes('the ?'), `${tag}: "On this node only" points to ⋯ › Which song is this?… without stale (the ?) (${note})`);
          await page.screenshot({ path: path.join(SHOTS, `${width}-local-only.png`), fullPage: true });
        } else if (c.want === 'both') {
          check(s.songsShown && s.songRows === 1, `${tag}: the Songs card lists the identified song (${s.songRows})`);
          check(s.localShown && s.localRows === 3 && s.localSelect, `${tag}: "On this node only" lists the other 3 with Select (${s.localRows})`);
          check(!s.emptyAnywhere, `${tag}: nothing says empty`);
        } else {
          check(s.songsShown && s.emptyShown, `${tag}: a collection with no songs still says "This collection is empty"`);
          check(!s.localShown, `${tag}: no "On this node only" section`);
        }
        check(!s.overflow, `${tag}: no sideways scroll`);
      }
      check(!errors.length, `${width}: no page errors${errors.length ? ` (${errors.join('; ')})` : ''}`);
      await context.close();
    }
    await checkLocalMenuAndIdentify(browser);
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
