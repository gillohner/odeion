// An empty collection leads to the songs, as empty Bookmarks do: its "This collection is empty" box
// says "Add songs from any ⋯ menu." and has Open Songs (Add music for an owner whose library has no
// songs yet; nothing for a listener then). It no longer says "or import a file": an import always
// makes a new collection. A collection with songs has no such box, and one whose songs are all on
// this node only keeps its hidden Songs card without a button to reach. When the library gets its
// first songs while the page is open, Add music turns into Open Songs. Phone mode (the app without a
// node) has no Add music and doesn't count the phone's songs in /v1/info: an empty collection and
// empty Bookmarks there have Search music, which opens Search as the tabs do (Bookmarks' Add music
// used to send a tap to Home); without search, no button.
// On a 360 x 740 phone the box's button is above the mini player on the first screen (it had 56 px of air above
// and below, as on a computer, and went under it).
// Real UI in Chromium against fixtures (no node), 1280, 1024 and 768 px, a 412 px phone, and phone
// mode at 360 and 412 px (also with the Android app's pmDesktop).
//   node tools/ui-empty-collection-way-on.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'empty-collection-way-on-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 12000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };

const local = { ...fx.track, id: 101, title: 'Unknown tape', mbid: null, canonical_uri: null };
const pfOf = (tracks) => ({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false,
  items: tracks.map((t, k) => ({ index: k, uri: t.canonical_uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) });
const listOf = (id, tracks, localTracks) => {
  const summary = { ...fx.summary, id, name: `List ${id}`, items: tracks.length + localTracks.length };
  return { summary, fixtures: {
    [`/playlists/${id}`]: { body: { summary, playlist: { ...summary, items: tracks.map((t) => ({ uri: t.canonical_uri })) }, tracks, entries: tracks.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: localTracks } },
    [`/playlists/${id}/play-from`]: { body: pfOf(tracks) },
  } };
};
const lists = [listOf('em', [], []), listOf('full', [fx.track], []), listOf('lo', [], [local])];
const fixtures = Object.assign({ '/playlists': { body: lists.map((c) => c.summary) } }, ...lists.map((c) => c.fixtures));

const look = () => {
  const vis = (el) => !!el && el.getClientRects().length > 0;
  const box = document.querySelector('#plsongs .empty');
  const btns = box ? [...box.querySelectorAll('button')].filter(vis) : [];
  const b = btns[0]; const r = b && b.getBoundingClientRect();
  return {
    shown: vis(box),
    title: box ? (box.querySelector('h3') || {}).textContent || '' : '',
    text: box ? (box.querySelector('p') || {}).textContent || '' : '',
    buttons: btns.map((x) => x.textContent.trim()),
    h: r ? r.height : 0,
    inside: r ? r.left >= 0 && r.right <= innerWidth : true,
    anyImport: /import a file/i.test(document.querySelector('#plsongs')?.innerText || ''),
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
};
const opened = async (page, id) => { await fx.go(page, `/playlist/${id}`); return until(() => page.evaluate(() => !!document.querySelector('#plsongs') && !document.querySelector('#plsongs .skeleton'))); };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, phone] of [[1280, false], [1024, false], [768, false], [412, true]]) {
      const dev = phone ? { mobile: true, touch: true } : {};
      // 1. The owner with songs in the library: Open Songs, which opens Songs
      {
        const tag = `${width} owner`;
        const { context, page, state } = await fx.create(browser, width, { role: 'owner', fixtures, tracks: [fx.track, fx.track2], collections: lists.map((c) => c.summary), ...dev });
        check(await opened(page, 'em'), `${tag}: the empty collection is drawn`);
        const s = await page.evaluate(look);
        check(s.shown && s.title === 'This collection is empty', `${tag}: "This collection is empty" shows (${s.title})`);
        check(s.text === 'Add songs from any ⋯ menu.', `${tag}: it says "Add songs from any ⋯ menu." (${s.text})`);
        check(!s.anyImport, `${tag}: no "import a file" (an import makes a new collection)`);
        check(s.buttons.length === 1 && s.buttons[0] === 'Open Songs', `${tag}: one button, Open Songs (${s.buttons.join(', ') || 'none'})`);
        if (phone) check(s.h >= 44, `${tag}: Open Songs is at least 44 px tall (${s.h})`);
        check(s.inside && !s.overflow, `${tag}: the button fits, no sideways scroll`);
        await page.screenshot({ path: path.join(SHOTS, `${width}-owner-empty.png`), fullPage: true });
        if (phone) await page.locator('#plsongs .empty button').tap();
        else { await page.locator('#plsongs .empty button').focus(); await page.keyboard.press('Enter'); }
        // (Songs' heading carries its count: "Songs" then "2")
        const toSongs = await until(() => page.evaluate(() => location.pathname === '/tracks' && /^Songs\s*\d/.test(document.querySelector('#main .page-head h2')?.textContent || '')));
        check(toSongs, `${tag}: ${phone ? 'a tap' : 'Enter'} on Open Songs opens Songs (${page.url()})`);
        // A collection with songs, and one whose songs are all on this node only: no button to reach
        check(await opened(page, 'full'), `${tag}: a collection with a song is drawn`);
        const f = await page.evaluate(look);
        check(!f.shown && !f.buttons.length, `${tag}: a collection with songs has no empty box`);
        check(await opened(page, 'lo'), `${tag}: a node-only collection is drawn`);
        const localDrawn = await until(() => page.evaluate(() => {
          const box = document.querySelector('#pllocal');
          return !!box && box.getClientRects().length > 0 && /Unknown tape/.test(box.textContent || '');
        }));
        check(localDrawn, `${tag}: node-only song row is visible in #pllocal`);
        const l = await page.evaluate(look);
        check(!l.shown && !l.buttons.length, `${tag}: a collection with songs on this node only shows no empty box or button`);
        check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join('; ')})` : ''}`);
        await context.close();
      }
      // 2. The owner with an empty library: Add music, which opens Add music
      {
        const tag = `${width} owner, no songs`;
        const { context, page, state } = await fx.create(browser, width, { role: 'owner', fixtures, tracks: [], collections: lists.map((c) => c.summary), ...dev });
        check(await opened(page, 'em'), `${tag}: the empty collection is drawn`);
        const s = await page.evaluate(look);
        check(s.buttons.length === 1 && s.buttons[0] === 'Add music', `${tag}: one button, Add music (${s.buttons.join(', ') || 'none'})`);
        await page.locator('#plsongs .empty button').click();
        // (Add music is on Your library, as from empty Bookmarks)
        check(await until(() => page.evaluate(() => location.pathname === '/library' && /Your library/.test(document.querySelector('#main .page-head h2')?.textContent || ''))), `${tag}: Add music opens Your library (${page.url()})`);
        check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join('; ')})` : ''}`);
        await context.close();
      }
      // 3. A listener: Open Songs while the node has songs; nothing to press while it has none
      for (const tracks of [[fx.track], []]) {
        const tag = `${width} listener${tracks.length ? '' : ', no songs'}`;
        const { context, page, state } = await fx.create(browser, width, { role: 'listener', token: 'fixture-listener', fixtures, tracks, collections: lists.map((c) => c.summary), ...dev });
        check(await opened(page, 'em'), `${tag}: the empty collection is drawn`);
        const s = await page.evaluate(look);
        check(s.shown && s.text === 'Add songs from any ⋯ menu.', `${tag}: it says "Add songs from any ⋯ menu." (${s.text})`);
        const want = tracks.length ? ['Open Songs'] : [];
        check(JSON.stringify(s.buttons) === JSON.stringify(want), `${tag}: buttons ${JSON.stringify(want)} (${JSON.stringify(s.buttons)})`);
        check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join('; ')})` : ''}`);
        await context.close();
      }
    }
    // 4. Songs come while an empty collection is open: Add music turns into Open Songs
    {
      const tag = '1280 first songs';
      const { context, page, state } = await fx.create(browser, 1280, { role: 'owner', fixtures, tracks: [], collections: lists.map((c) => c.summary) });
      let sock = null;
      await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); });
      check(await opened(page, 'em'), `${tag}: the empty collection is drawn`);
      check(await until(() => !!sock), `${tag}: the page listens for events`);
      sock.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
      const before = await page.evaluate(look);
      check(JSON.stringify(before.buttons) === '["Add music"]', `${tag}: Add music while the library is empty (${JSON.stringify(before.buttons)})`);
      state.tracks = [fx.track]; // (GET /info counts these)
      // (GET /info answers after the collection is drawn again: the new count alone must turn the button)
      const reads = () => state.hits.filter((h) => h.v === '/playlists/em' && h.m === 'GET').length;
      const readsBefore = reads();
      let infoAsked = false;
      await page.route('**/v1/info', async (r) => {
        infoAsked = true;
        await until(() => reads() > readsBefore, 12000);
        await sleep(500);
        return r.fallback();
      });
      sock.send(JSON.stringify({ type: 'library_changed' }));
      check(await until(() => reads() > readsBefore && infoAsked), `${tag}: the collection is read again and GET /info asked`);
      await sleep(300);
      const mid = await page.evaluate(look);
      check(JSON.stringify(mid.buttons) === '["Add music"]', `${tag}: drawn again before GET /info answers, still Add music (${JSON.stringify(mid.buttons)})`);
      const turned = await until(() => page.evaluate(() => [...document.querySelectorAll('#plsongs .empty button')].map((b) => b.textContent.trim()).join() === 'Open Songs'));
      check(turned, `${tag}: Open Songs once the library has songs (${JSON.stringify((await page.evaluate(look)).buttons)})`);
      check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join('; ')})` : ''}`);
      await context.close();
    }
    // 5. Phone mode: Search music on an empty collection and on empty Bookmarks (it has no Add music,
    // which sent a tap to Home, and its /v1/info doesn't count the phone's songs). A tap opens Search
    // as the tabs' Search does: the field takes the focus, except in the Android app (its WebView
    // shows no keyboard for a focus set by script). Without search, no button.
    const phoneCaps = ['search', 'items', 'sources', 'library', 'bookmarks', 'collections', 'tags', 'songs', 'home'];
    const phoneInfoOf = (caps) => ({ '/info': { body: { name: 'Phone', version: '0', mode: 'phone', capabilities: caps, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } } });
    const fav = { '/favourites': { body: { uris: [], albums: [], artists: [], tracks: [], other: [] } } };
    const favButtons = (page) => page.evaluate(() => [...document.querySelectorAll('#main .empty button')].filter((b) => b.getClientRects().length).map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), h: r.height, inside: r.left >= 0 && r.right <= innerWidth }; }));
    const favDrawn = (page) => until(() => page.evaluate(() => /No bookmarks yet/.test(document.querySelector('#main .empty')?.textContent || '')));
    const onSearch = (page) => until(() => page.evaluate(() => location.pathname.startsWith('/search') && !document.querySelector('#plsongs') && !/No bookmarks yet/.test(document.querySelector('#main')?.textContent || '')));
    const searchFocused = (page) => page.evaluate(() => document.activeElement === document.querySelector('#search'));
    // (in the app the focus still lands in the Search page, not on the body: a screen reader says where it is)
    const focusInPage = (page) => until(() => page.evaluate(() => { const a = document.activeElement; return !!a && a !== document.body && document.querySelector('#main').contains(a); }), 3000);
    for (const [width, android] of [[360, false], [412, false], [412, true]]) {
      const tag = `${width} phone mode${android ? ' (Android app)' : ''}`;
      const { context, page, state } = await fx.create(browser, width, { role: 'owner', fixtures: { ...fixtures, ...phoneInfoOf(phoneCaps), ...fav }, tracks: [], collections: lists.map((c) => c.summary), mobile: true, touch: true });
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      check(await opened(page, 'em'), `${tag}: the empty collection is drawn`);
      const s = await page.evaluate(look);
      check(s.shown && s.text === 'Add songs from any ⋯ menu.', `${tag}: it says "Add songs from any ⋯ menu." (${s.text})`);
      check(JSON.stringify(s.buttons) === '["Search music"]' && !s.anyImport, `${tag}: one button, Search music, no "import a file" (${JSON.stringify(s.buttons)})`);
      check(s.h >= 44 && s.inside, `${tag}: Search music is at least 44 px tall and on the screen (${s.h})`);
      check(!s.overflow, `${tag}: no sideways scroll`);
      await page.screenshot({ path: path.join(SHOTS, `${width}-phone-mode-empty${android ? '-android' : ''}.png`), fullPage: true });
      if (s.buttons.length) await page.locator('#plsongs .empty button').tap();
      check(await onSearch(page), `${tag}: a tap on Search music opens Search (${page.url()})`);
      const f1 = await searchFocused(page);
      check(android ? !f1 : f1, `${tag}: the search field ${android ? 'does not take' : 'takes'} the focus (${f1})`);
      if (android) check(await focusInPage(page), `${tag}: the focus is in the Search page (${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);
      await fx.go(page, '/favourites');
      check(await favDrawn(page), `${tag}: empty Bookmarks are drawn`);
      const fb = await favButtons(page);
      check(fb.length === 1 && fb[0].text === 'Search music' && fb[0].h >= 44 && fb[0].inside, `${tag}: empty Bookmarks have Search music, at least 44 px, on the screen (${JSON.stringify(fb)})`);
      check(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), `${tag}: empty Bookmarks: no sideways scroll`);
      await page.screenshot({ path: path.join(SHOTS, `${width}-phone-mode-bookmarks${android ? '-android' : ''}.png`), fullPage: true });
      if (fb.length) await page.locator('#main .empty button').tap();
      check(await onSearch(page), `${tag}: a tap on Bookmarks' Search music opens Search, not Home (${page.url()})`);
      const f2 = await searchFocused(page);
      check(android ? !f2 : f2, `${tag}: Bookmarks: the search field ${android ? 'does not take' : 'takes'} the focus (${f2})`);
      if (android) check(await focusInPage(page), `${tag}: Bookmarks: the focus is in the Search page (${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);
      check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join('; ')})` : ''}`);
      await context.close();
    }
    {
      const tag = '412 phone mode without search';
      const { context, page, state } = await fx.create(browser, 412, { role: 'owner', fixtures: { ...fixtures, ...phoneInfoOf(phoneCaps.filter((c) => c !== 'search')), ...fav }, tracks: [], collections: lists.map((c) => c.summary), mobile: true, touch: true });
      check(await opened(page, 'em'), `${tag}: the empty collection is drawn`);
      const s = await page.evaluate(look);
      check(!s.buttons.length, `${tag}: no button (${JSON.stringify(s.buttons)})`);
      await fx.go(page, '/favourites');
      check(await favDrawn(page), `${tag}: empty Bookmarks are drawn`);
      const fb = await favButtons(page);
      check(!fb.length, `${tag}: empty Bookmarks have no button (${JSON.stringify(fb)})`);
      check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join('; ')})` : ''}`);
      await context.close();
    }
    // 6. A 360 x 740 phone (the browser, the Android app, phone mode): the empty box's one button is on the
    // first screen, above the mini player, without scrolling. With the box's 56 px above and below (the
    // desktop's, kept there) Open Songs went 10 px under the mini player.
    const firstScreen = () => {
      const b = document.querySelector('#plsongs .empty button'); const p = document.querySelector('.player');
      const box = document.querySelector('#plsongs .empty');
      const top = p && p.getClientRects().length ? p.getBoundingClientRect().top : innerHeight;
      return { bottom: b ? Math.round(b.getBoundingClientRect().bottom) : null, playerTop: Math.round(top), scrollY, pad: box ? getComputedStyle(box).paddingTop : '' };
    };
    for (const [tag, android, mode] of [['360 x 740 phone', false, false], ['360 x 740 Android app', true, false], ['360 x 740 phone mode', true, true]]) {
      const { context, page, state } = await fx.create(browser, 360, { role: 'owner', fixtures: { ...fixtures, ...(mode ? { ...phoneInfoOf(phoneCaps), ...fav } : {}) }, tracks: mode ? [] : [fx.track], collections: lists.map((c) => c.summary), mobile: true, touch: true });
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      await page.setViewportSize({ width: 360, height: 740 });
      check(await opened(page, 'em'), `${tag}: the empty collection is drawn`);
      await sleep(300);
      const s = await page.evaluate(firstScreen);
      check(s.bottom != null && s.scrollY === 0 && s.bottom <= s.playerTop, `${tag}: the empty box's button ends above the mini player on the first screen (bottom ${s.bottom}, mini player at ${s.playerTop}, scrolled ${s.scrollY})`);
      await page.screenshot({ path: path.join(SHOTS, `360x740-${mode ? 'phone-mode' : android ? 'android' : 'phone'}-empty.png`) });
      check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join('; ')})` : ''}`);
      await context.close();
    }
    {
      const { context, page } = await fx.create(browser, 1280, { role: 'owner', fixtures, tracks: [fx.track], collections: lists.map((c) => c.summary) });
      check(await opened(page, 'em'), '1280: the empty collection is drawn');
      const s = await page.evaluate(firstScreen);
      check(s.pad === '56px', `1280: the empty box keeps its 56 px above and below (${s.pad})`);
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
