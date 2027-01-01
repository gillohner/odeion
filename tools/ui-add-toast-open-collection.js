// After ⋯ › Add to collection… the toast said "Added to “…”" and nothing more: seeing the collection took
// Collections › the collection (2 more taps, and a search among many). Now the toast has Open collection,
// which opens that collection's page; not when that page is the one open.
//   * a song's ⋯ on Songs › Add to collection… › a collection: the toast's Open collection opens it;
//   * the selection bar's Add to collection… (an album's songs): the same;
//   * New collection in that picker, for a library song and for a service song (Bookmarks): the same button;
//   * a song's ⋯ on the collection's own page, added to that same collection: no button;
//   * a song already in the collection (the node adds it again): the toast says "again", for one song,
//     for a selection all in it and for one with some in it;
//   * the button is at least 44 px tall on a phone, and the page has no sideways scroll;
// at 360 px (phone shell, Android app stub, touch), 412 px (phone shell, touch) and 1280 px.
//   node tools/ui-add-toast-open-collection.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'add-toast-open-collection-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const LIMIT = 10000;
const EXT = 'https://tidal.com/track/424242';

// Clears the toast, presses, and waits (at most LIMIT) until it says `words`; returns its text and button
const says = async (page, words, press) => {
  await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
  await press();
  await page.waitForFunction((w) => (document.querySelector('#toast.show')?.textContent || '').includes(w), words, { timeout: LIMIT })
    .catch(() => { throw new Error(`the toast never said "${words}"`); });
  return page.evaluate(() => {
    const t = document.querySelector('#toast'); const b = t.querySelector('.toast-act'); const r = b && b.getBoundingClientRect();
    return { text: t.textContent, button: b ? b.textContent.trim() : null, h: r ? Math.round(r.height) : 0 };
  });
};
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[360, true], [412, false], [1280, false]]) {
      const phone = width < 600; const at = `${width}px${android ? ' Android' : ''}`;
      const c1 = { ...fx.summary, id: 'c1', name: 'Music and notes', items: 2, updated_at: 200 }; // (also what the fixture's New collection makes)
      const c2 = { ...fx.summary, id: 'c2', name: 'Road trip', items: 4, updated_at: 100 };
      const { context, page, state } = await fx.create(browser, width, {
        mobile: phone, touch: phone, tracks: [fx.track, fx.track2],
        collections: [c1, c2],
        fixtures: {
          '/item/album/lib-7': { body: fx.itemPage('album', 'lib-7', [fx.track, fx.track2]) },
          '/playlists/c1/items': { body: { summary: { ...c1, items: 3, updated_at: 300 } } },
          // (a bookmarked TIDAL song: its ⋯ › Add to collection… goes by its address, uriMenu)
          '/bookmarks': { body: { uris: [EXT], albums: [], artists: [], tracks: [], other: [EXT] } },
          '/favourites': { body: { uris: [EXT], albums: [], artists: [], tracks: [], other: [EXT] } },
          '/discover/describe': { body: [{ uri: EXT, page: EXT, kind: 'track', title: 'Horizon', artist: 'Kiasmos', site: 'tidal.com', playable: 'tidal:track:424242', also_on: [] }] },
          '/playlists/c2/items': { body: { summary: { ...c2, items: 5, updated_at: 400 } } },
          // (Road trip's page: the fixture's collection under its own name)
          '/playlists/c2': { body: { ...fx.detail, summary: c2, playlist: { ...fx.detail.playlist, ...c2, items: fx.detail.playlist.items } } },
          '/playlists/c2/play-from': { body: { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }, { index: 1, uri: fx.LINK, plays_from: null, sources: [] }] } },
        },
      });
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      const press = (loc) => (phone ? loc.tap() : loc.click());
      const pick = async (name) => {
        const row = page.locator('dialog[open] [data-ppi]', { hasText: name }).first();
        await row.waitFor({ timeout: LIMIT });
        await press(row);
      };
      const songMenuAdd = async (more) => {
        await press(page.locator(more).first());
        await press(page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first());
      };
      try {
        // 1. Songs › ⋯ › Add to collection… › Road trip: Open collection opens Road trip
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track', { timeout: LIMIT });
        await songMenuAdd('#main .track [data-act="more"]');
        const t1 = await says(page, 'Added to “Road trip”', () => pick('Road trip'));
        check(t1.button === 'Open collection', `${at} Songs ⋯ add: the toast has Open collection (${JSON.stringify(t1)})`);
        if (phone) check(t1.h >= 44, `${at} Songs ⋯ add: Open collection is at least 44 px tall (${t1.h})`);
        check(await noSideways(page), `${at} Songs ⋯ add: no sideways scroll with the toast up`);
        await page.screenshot({ path: path.join(SHOTS, `toast-songs-${width}.png`) });
        if (t1.button) {
          await press(page.locator('#toast .toast-act'));
          const opened = await page.waitForFunction(() => /\/c2$/.test(location.pathname) && document.querySelector('#main h1')?.textContent.includes('Road trip'), null, { timeout: LIMIT }).then(() => true, () => false);
          check(opened, `${at} Open collection opens Road trip (${await page.evaluate(() => location.pathname)})`);
          check(await page.evaluate(() => !document.querySelector('#toast').classList.contains('show')), `${at} the toast goes once Open collection is pressed`);
          await page.screenshot({ path: path.join(SHOTS, `opened-${width}.png`) });
        }

        // 2. The selection bar's Add to collection… on an album: the same button, the same page
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]', { timeout: LIMIT });
        await press(page.locator('#isongs [data-selstart]'));
        await page.locator('#isongs .selbox input').first().check();
        await press(page.locator('.selbar [data-sel="playlist"]'));
        const t2 = await says(page, 'added to “Music and notes”', () => pick('Music and notes'));
        check(t2.button === 'Open collection', `${at} Select add: the toast has Open collection (${JSON.stringify(t2)})`);
        await page.screenshot({ path: path.join(SHOTS, `toast-select-${width}.png`) });
        if (t2.button) {
          await press(page.locator('#toast .toast-act'));
          const opened = await page.waitForFunction(() => /\/c1$/.test(location.pathname) && !!document.querySelector('#plsongs'), null, { timeout: LIMIT }).then(() => true, () => false);
          check(opened, `${at} Select add: Open collection opens Music and notes (${await page.evaluate(() => location.pathname)})`);
        }

        // 2b. New collection in the same picker: the made collection gets the same button
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track', { timeout: LIMIT });
        await songMenuAdd('#main .track [data-act="more"]');
        await page.waitForSelector('dialog[open] [data-ppnew]', { timeout: LIMIT });
        const t2b = await says(page, 'Created “', () => press(page.locator('dialog[open] [data-ppnew]')));
        check(t2b.button === 'Open collection', `${at} New collection: the toast has Open collection (${JSON.stringify(t2b)})`);
        if (t2b.button) {
          await press(page.locator('#toast .toast-act'));
          const opened = await page.waitForFunction(() => /\/c1$/.test(location.pathname) && !!document.querySelector('#plsongs'), null, { timeout: LIMIT }).then(() => true, () => false);
          check(opened, `${at} New collection: Open collection opens the new collection (${await page.evaluate(() => location.pathname)})`);
        }

        // 2c. A song from a service (Bookmarks › From other services ⋯), New collection: the same button
        await fx.go(page, '/bookmarks');
        await page.waitForSelector('#favother [data-dmore]', { timeout: LIMIT });
        await songMenuAdd('#favother [data-dmore]');
        await page.waitForSelector('dialog[open] [data-ppnew]', { timeout: LIMIT });
        const t2c = await says(page, 'Created “', () => press(page.locator('dialog[open] [data-ppnew]')));
        check(t2c.button === 'Open collection', `${at} service song, New collection: the toast has Open collection (${JSON.stringify(t2c)})`);
        check(JSON.stringify(JSON.parse(state.hits.filter((h) => h.m === 'POST' && h.v === '/playlists').pop()?.body || '{}').uris) === JSON.stringify([EXT]), `${at} service song, New collection: sent by its address`);
        if (t2c.button) {
          await press(page.locator('#toast .toast-act'));
          const opened = await page.waitForFunction(() => /\/c1$/.test(location.pathname) && !!document.querySelector('#plsongs'), null, { timeout: LIMIT }).then(() => true, () => false);
          check(opened, `${at} service song, New collection: Open collection opens it (${await page.evaluate(() => location.pathname)})`);
        }

        // 3. On Music and notes itself, a song added to it again: no button (its page is the one open)
        state.fixtures['/playlists/c1/items'] = { body: { summary: { ...c1, items: 3, updated_at: 500 }, already_in: 1 } };
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-smore="0"]', { timeout: LIMIT });
        await songMenuAdd('#plsongs [data-smore="0"]');
        const t3 = await says(page, '“Music and notes”', () => pick('Music and notes'));
        check(t3.button === null, `${at} on the collection's own page: no Open collection (${JSON.stringify(t3)})`);
        // (the node adds a song that is already in it a second time: the toast says "again", not
        // "(already in it)", which read as if nothing had been added)
        check(/Added to “Music and notes” again/.test(t3.text) && !/already in it/.test(t3.text), `${at} a song already in it: the toast says it was added again (${JSON.stringify(t3.text)})`);

        // 3b. The selection bar, both of an album's songs: both already in it, then one of them
        for (const [already, words] of [[2, '2 songs added to “Music and notes” again'], [1, '2 songs added to “Music and notes”, 1 of them again']]) {
          state.fixtures['/playlists/c1/items'] = { body: { summary: { ...c1, items: 4, updated_at: 600 + already }, already_in: already } };
          await fx.go(page, '/album/lib-7');
          await page.waitForSelector('#isongs [data-selstart]', { timeout: LIMIT });
          await press(page.locator('#isongs [data-selstart]'));
          for (const box of await page.locator('#isongs .selbox input').all()) await box.check();
          await press(page.locator('.selbar [data-sel="playlist"]'));
          const t = await says(page, 'added to “Music and notes”', () => pick('Music and notes'));
          check(t.text.includes(words) && !/already in it/.test(t.text), `${at} Select add, ${already} of 2 already in it: the toast says "${words}" (${JSON.stringify(t.text)})`);
          if (already === 1) await page.screenshot({ path: path.join(SHOTS, `toast-again-${width}.png`) });
        }
      } catch (e) {
        check(false, `${at}: ${e.message.split('\n')[0]}`);
        await page.screenshot({ path: path.join(SHOTS, `error-${width}.png`) }).catch(() => {});
      } finally {
        if (state.errors && state.errors.length) check(false, `${at} page errors: ${state.errors.slice(0, 3).join(' | ')}`);
        await context.close();
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
