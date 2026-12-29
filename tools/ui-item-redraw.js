// An item page drawn again where it stands keeps its place: a service artist still "Getting the songs
// and albums" asks again every 3 s, a heart redraws the page, and its View all page does the same.
// The page stays on screen meanwhile (no skeleton), at the same scroll (also down in Similar, which
// comes a moment after the page), and the control that had focus has it again. A second press on the
// heart before the redraw undoes the first. Opening a page (here: the same page from a link) still
// starts at the top.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-item-redraw.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/item-redraw-shots');
fs.mkdirSync(shots, { recursive: true });
const WIDTHS = [1280, 1024, 768];
const ID = 'tidal-5';
const ITEM = `/item/artist/${ID}`;
const MB = 'https://musicbrainz.org/artist/11111111-1111-1111-1111-111111111111';

// A TIDAL artist whose songs and albums are still coming (pending: the page asks again in 3 s)
const songs = Array.from({ length: 40 }, (_, i) => ({ title: `Song ${i + 1}`, artist: 'Sefa', artist_id: ID, uri: `tidal:track:${i + 1}`, ...(i === 12 ? { page: 'https://tidal.com/track/13' } : {}), duration_ms: 200000 }));
const albums = Array.from({ length: 60 }, (_, i) => ({ id: `tidal-${700 + i}`, title: `Album ${i + 1}`, year: 2024 - (i % 20), release_type: 'album', page: `https://tidal.com/album/${700 + i}` }));
const artist = (pending) => ({
  kind: 'artist', id: ID, title: 'Sefa', source: 'TIDAL', source_id: 'tidal', section: 'artists', pending, plays_from: { service: 'tidal' },
  uri: fx.SONG, target: { uri: MB }, // (the fixture node's favourites hold fx.SONG once hearted)
  songs, albums, versions: [], also_on: [], tags: [], connect: [], open_on: [], about: [], releases: [], links: [],
});

// Similar, drawn after the page from its extras (a row of artists from the library)
const similar = Array.from({ length: 12 }, (_, i) => ({ id: `lib-${90 + i}`, kind: 'artist', title: `Neighbour ${i + 1}`, subtitle: '', image: null }));
const asks = (state) => state.hits.filter((h) => h.v === ITEM && h.m === 'GET').length;
const active = (page) => page.evaluate(() => { const a = document.activeElement; return a ? (a.id ? `#${a.id}` : a.outerHTML.slice(0, 60)) : 'none'; });
const top = (page) => page.evaluate(() => document.querySelector('#main').scrollTop);
// Records a skeleton drawn into the page from now on
const watchSkeleton = (page) => page.evaluate(() => {
  window.__skel = 0;
  new MutationObserver(() => { if (document.querySelector('#main .sk-grid, #main > .skeleton')) window.__skel++; }).observe(document.querySelector('#main'), { childList: true, subtree: true });
});
const scrollTo = async (page, y) => {
  await page.evaluate((v) => { document.querySelector('#main').scrollTo({ top: v, behavior: 'instant' }); }, y);
  await page.waitForFunction((v) => Math.abs(document.querySelector('#main').scrollTop - v) < 2, y);
};
// The page's next ask (its answer comes LATE ms late) and the page drawn again from it: the old
// page stays on screen while the answer is on its way, and is then replaced (not just left there)
const LATE = 400;
const late = (v) => (v === ITEM ? LATE : v === `${ITEM}/extras` ? 2 * LATE : 0);
async function nextRedraw(page, state, where) {
  await page.evaluate(() => { window.__old = document.querySelector('#main > *'); });
  const n = asks(state);
  const t = Date.now();
  while (asks(state) < n + 1) { if (Date.now() - t > 6000) assert.fail(`${where}: the page asks again`); await page.waitForTimeout(50); }
  assert.equal(await page.evaluate(() => window.__old.isConnected), true, `${where}: the page stays on screen while it is asked again`);
  await page.waitForFunction(() => !window.__old.isConnected && document.querySelector('#iplay, .pager'), null, { timeout: 6000 })
    .catch(() => assert.fail(`${where}: the page is drawn again`));
  await page.waitForTimeout(100);
}

async function artistPage(browser, width) {
  const fixtures = { [ITEM]: { body: artist(true) }, [`${ITEM}/extras`]: { body: { collections: [], related: [], concerts: [], similar } } };
  const run = await fx.create(browser, width, { fixtures, delay: 0 });
  const { page, state } = run;
  const where = `artist ${width}`;
  try {
    await fx.go(page, `/artist/${ID}`);
    await page.locator('[data-splay="12"]').waitFor();
    await page.waitForTimeout(300);
    state.delay = late; // the page's next asks answer late, so a skeleton would show
    await watchSkeleton(page);
    // Scrolled down to the 13th song and its Play from here focused, as Tab leaves it
    await scrollTo(page, 600);
    await page.locator('[data-splay="12"]').focus({ preventScroll: true });
    await nextRedraw(page, state, where);
    assert.equal(await page.evaluate(() => window.__skel), 0, `${where}: no skeleton while the page is asked again`);
    assert.ok(Math.abs(await top(page) - 600) < 2, `${where}: the page stays scrolled where it was (${await top(page)})`);
    assert.equal(await page.locator('[data-splay="12"]').evaluate((el) => el === document.activeElement), true, `${where}: the same song's Play has focus again (${await active(page)})`);
    if (width === 1280) await page.screenshot({ path: path.join(shots, `artist-redraw-focus-${width}.png`) });
    // At the foot of the page, in Similar: Similar comes again after the page, and the place holds
    await page.locator('#isimilar [data-tile], #isimilar a, #isimilar button').first().waitFor();
    const foot = await page.evaluate(() => { const m = document.querySelector('#main'); return m.scrollHeight - m.clientHeight; });
    await scrollTo(page, foot);
    await nextRedraw(page, state, `${where} foot`);
    assert.equal(await page.locator('#isimilar').count(), 0, `${where} foot: drawn again before Similar is back (the case this checks)`);
    assert.ok(Math.abs(await top(page) - foot) < 2, `${where} foot: the page holds its place while Similar is on its way (${await top(page)} of ${foot})`);
    await page.locator('#isimilar').waitFor();
    await page.waitForTimeout(150);
    assert.ok(Math.abs(await top(page) - foot) < 2, `${where} foot: still there once Similar is back (${await top(page)} of ${foot})`);
    assert.equal(await page.evaluate(() => document.querySelector('#main').hasAttribute('data-hold')), false, `${where} foot: the page's own height once Similar is back`);
    // The songs are all in: a song added above row 12 moves Song 13 down to index 13, and keepPlace
    // follows Song 13 by its address (both data-splay and Select checkbox data-k) instead of staying
    // on index 12; then the page stops asking
    const prepended = [{ title: 'Song 0', artist: 'Sefa', artist_id: ID, uri: 'tidal:track:999', duration_ms: 180000 }, ...songs];
    await scrollTo(page, 600);
    await page.locator('[data-splay="12"]').focus({ preventScroll: true });
    fixtures[ITEM].body = { ...artist(true), songs: prepended };
    await nextRedraw(page, state, `${where} shifted`);
    assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-srow]')?.dataset.suri), 'tidal:track:13', `${where}: focus stays on Song 13 when a song is added above (${await active(page)})`);
    await page.click('#isongs [data-selstart]');
    await page.waitForSelector('#isongs .selbox input[data-k="13"]');
    await page.locator('#isongs .selbox input[data-k="13"]').focus({ preventScroll: true });
    fixtures[ITEM].body = { ...artist(false), songs: [{ title: 'Song -1', artist: 'Sefa', artist_id: ID, uri: 'tidal:track:998', duration_ms: 180000 }, ...prepended] };
    await nextRedraw(page, state, `${where} last`);
    assert.equal(await page.evaluate(() => document.activeElement?.matches('.selbox input') && document.activeElement?.closest('[data-srow]')?.dataset.suri), 'tidal:track:13', `${where}: Select checkbox focus stays on Song 13 on the last redraw (${await active(page)})`);
    await page.click('.selbar [data-sel="cancel"]');
    const settled = asks(state); await page.waitForTimeout(3400);
    assert.equal(asks(state), settled, `${where}: the page stops asking once everything is in`);
    // The heart redraws the page: it keeps focus (one Enter, no Tab back from the top). It shows
    // the new state at once, and a second press before the redraw undoes the first
    await scrollTo(page, 0);
    await page.locator('#ifav').focus();
    assert.equal(await page.locator('#ifav').getAttribute('aria-pressed'), 'false', `${where}: the heart is a toggle, off, to a screen reader too`);
    assert.equal(await page.locator('#ifav').getAttribute('aria-label'), 'Add Sefa to Bookmarks', `${where}: the heart names the item when unbookmarked`);
    await page.evaluate(() => { window.__old = document.querySelector('#main > *'); });
    const asked = asks(state);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__old.isConnected && document.querySelector('#ifav').title === 'Remove from Bookmarks', null, { timeout: 3000 })
      .catch(() => assert.fail(`${where}: the heart shows it is on at once`));
    assert.equal(await page.locator('#ifav').getAttribute('aria-pressed'), 'true', `${where}: and says it is pressed at once`);
    assert.equal(await page.locator('#ifav').getAttribute('aria-label'), 'Remove Sefa from Bookmarks', `${where}: and names the item when bookmarked`);
    await page.keyboard.press('Enter');
    for (let t = 0; !state.hits.some((h) => h.v === '/favourites' && h.m === 'DELETE') && t < 60; t++) await page.waitForTimeout(50);
    assert.deepEqual(state.hits.filter((h) => h.v === '/favourites' && h.m !== 'GET').map((h) => h.m), ['PUT', 'DELETE'], `${where}: the second press takes the bookmark off`);
    assert.ok(asks(state) > asked, `${where}: the heart draws the page again`);
    await page.waitForFunction(() => !window.__old.isConnected, null, { timeout: 6000 });
    await page.waitForTimeout(LATE + 300);
    assert.equal(await page.locator('#ifav').getAttribute('title'), 'Add to Bookmarks', `${where}: the heart is off after both presses`);
    assert.equal(await page.locator('#ifav').getAttribute('aria-pressed'), 'false', `${where}: and not pressed`);
    assert.equal(await page.locator('#ifav').getAttribute('aria-label'), 'Add Sefa to Bookmarks', `${where}: and still names the item after its redraw`);
    assert.equal(await page.locator('#ifav').evaluate((el) => el === document.activeElement), true, `${where}: the heart keeps focus after its redraw (${await active(page)})`);
    assert.equal(await page.evaluate(() => window.__skel), 0, `${where}: no skeleton after the heart`);
    // Opening a page is unchanged: the same page opened again starts at the top. (Its own songs
    // don't name it on their rows, so from the 13th song's ⋯ › Go to artist: the same setView an
    // artist link takes)
    fixtures[ITEM].body = artist(true);
    await fx.go(page, `/artist/${ID}`);
    await page.locator('[data-smore="12"]').waitFor();
    state.delay = late;
    await scrollTo(page, 600);
    await page.locator('[data-smore="12"]').focus({ preventScroll: true });
    await page.keyboard.press('Enter');
    await page.locator('.popover.menu:not([hidden])').waitFor();
    await nextRedraw(page, state, `${where} open menu`);
    assert.equal(await page.locator('[data-smore="12"]').getAttribute('aria-expanded'), 'true', `${where}: redrawn opener keeps aria-expanded=true while menu is open`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.popover.menu').hidden, null, { timeout: 3000 });
    assert.equal(await page.locator('[data-smore="12"]').getAttribute('aria-expanded'), 'false', `${where}: closing menu resets redrawn opener aria-expanded=false`);
    assert.equal(await page.locator('[data-smore="12"]').evaluate((el) => el === document.activeElement), true, `${where}: closing redrawn menu returns focus to new opener (${await active(page)})`);
    // Activating Add to Bookmarks via keyboard on an open menu redrawn in place keeps focus on the redrawn row
    await page.keyboard.press('Enter');
    await page.locator('.popover.menu:not([hidden])').waitFor();
    await nextRedraw(page, state, `${where} open menu action`);
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to Bookmarks' }).focus();
    await page.evaluate(() => { window.__beforeBm = document.querySelector('#main > *'); });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !window.__beforeBm.isConnected && document.querySelector('[data-smore="12"]'), null, { timeout: 6000 });
    await page.waitForTimeout(150);
    assert.equal(await page.locator('[data-smore="12"]').evaluate((el) => el === document.activeElement), true, `${where}: keyboard action on redrawn open menu returns focus to new row (${await active(page)})`);
    // A dialog opened from a redrawn menu, and the page drawn again under it: the ⋯ that had the focus is gone,
    // so closing the dialog puts the keyboard on the same row's new ⋯, not on the page's heading
    await page.keyboard.press('Enter');
    await page.locator('.popover.menu:not([hidden])').waitFor();
    await nextRedraw(page, state, `${where} open menu, then a dialog`);
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).focus();
    await page.keyboard.press('Enter');
    await page.locator('dialog[open] #ppq').waitFor();
    await nextRedraw(page, state, `${where} under the dialog`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && document.activeElement !== document.body, null, { timeout: 5000 }).catch(() => {});
    assert.equal(await page.locator('[data-smore="12"]').evaluate((el) => el === document.activeElement), true, `${where}: a dialog from a redrawn menu, closed after one more redraw, returns focus to the row (${await active(page)})`);
    state.delay = 0;
    await page.locator('[data-smore="12"]').click();
    await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Go to artist' }).click();
    await page.waitForTimeout(600);
    await page.locator('#iplay').waitFor();
    assert.ok(await top(page) < 2, `${where}: a page opened from a link starts at the top (${await top(page)})`);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

async function releasesPage(browser, width) {
  const fixtures = { [ITEM]: { body: artist(true) } };
  const run = await fx.create(browser, width, { fixtures, delay: 0 });
  const { page, state } = run;
  const where = `releases ${width}`;
  try {
    await fx.go(page, `/artist/${ID}/releases/albums`);
    await page.locator('[data-relpage="next"]').waitFor();
    await page.waitForTimeout(300);
    state.delay = late;
    await watchSkeleton(page);
    const bottom = await page.evaluate(() => { const m = document.querySelector('#main'); return m.scrollHeight - m.clientHeight; });
    await scrollTo(page, bottom);
    await page.locator('[data-relpage="next"]').focus({ preventScroll: true });
    await nextRedraw(page, state, where);
    assert.equal(await page.evaluate(() => window.__skel), 0, `${where}: no skeleton while the page is asked again`);
    assert.ok(Math.abs(await top(page) - bottom) < 2, `${where}: the page stays scrolled where it was (${await top(page)} of ${bottom})`);
    assert.equal(await page.locator('[data-relpage="next"]').evaluate((el) => el === document.activeElement), true, `${where}: Next has focus again (${await active(page)})`);
    // Next still pages from the start of the page
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /Page 2 of/.test((document.querySelector('.pageinfo') || {}).textContent || ''));
    assert.ok(await top(page) < 2, `${where}: the next page starts at the top (${await top(page)})`);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

// The parts drawn after the page (Similar here) when they are slow or focused: a place at the foot
// holds across two redraws while Similar takes longer than the next ask; focus on a Similar tile
// goes back once Similar is drawn again; an error drawn instead of the page ends the hold; a heart
// saved after another page opened leaves that page's heart alone.
const B = 'lib-90';
const other = { kind: 'artist', id: B, title: 'Neighbour 1', source: 'library', section: 'artists', uri: 'https://musicbrainz.org/artist/22222222-2222-2222-2222-222222222222', target: { uri: 'https://musicbrainz.org/artist/22222222-2222-2222-2222-222222222222' }, songs: [], albums: [], versions: [], also_on: [], tags: [], connect: [], open_on: [], about: [], releases: [], links: [] };
async function laterParts(browser, width) {
  const fixtures = { [ITEM]: { body: artist(true) }, [`${ITEM}/extras`]: { body: { collections: [], related: [], concerts: [], similar } }, [`/item/artist/${B}`]: { body: other }, [`/item/artist/${B}/extras`]: { body: { collections: [], related: [], concerts: [], similar: [] } } };
  const run = await fx.create(browser, width, { fixtures, delay: 0 });
  const { page, state } = run;
  const where = `later parts ${width}`;
  try {
    await fx.go(page, `/artist/${ID}`);
    await page.locator('#isimilar [data-tile="2"]').waitFor();
    await page.waitForTimeout(300);
    // Focus on the third Similar tile: back on it once Similar is drawn again
    state.delay = late;
    await page.locator('#isimilar [data-tile="2"]').focus();
    await nextRedraw(page, state, `${where} focus`);
    await page.locator('#isimilar [data-tile="2"]').waitFor();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#isimilar [data-tile="2"]').evaluate((el) => el === document.activeElement), true, `${where}: the Similar tile has focus again once Similar is back (${await active(page)})`);
    // The next answer brings singles too (a release section more above Similar): focus still waits
    // for the Similar tile, not the same tile in the new section
    fixtures[ITEM].body = { ...artist(true), albums: [...albums, ...Array.from({ length: 4 }, (_, k) => ({ id: `tidal-${800 + k}`, title: `Single ${k + 1}`, year: 2024, release_type: 'single', page: `https://tidal.com/album/${800 + k}` }))] };
    await page.locator('#isimilar [data-tile="2"]').focus();
    await nextRedraw(page, state, `${where} new section`);
    assert.ok(await page.locator('#ialbums [data-tile="2"]').count() >= 2, `${where}: a release section more (the case this checks)`);
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('#ialbums')), false, `${where}: focus isn't put on a release tile (${await active(page)})`);
    await page.locator('#isimilar [data-tile="2"]').waitFor();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#isimilar [data-tile="2"]').evaluate((el) => el === document.activeElement), true, `${where}: the Similar tile has focus once Similar is back (${await active(page)})`);
    fixtures[ITEM].body = artist(true);
    await nextRedraw(page, state, `${where} section gone`);
    await page.locator('#isimilar [data-tile="2"]').waitFor();
    // Similar slower than the next ask: the foot of the page holds across both redraws
    state.delay = (v) => (v === ITEM ? LATE : v === `${ITEM}/extras` ? 4500 : 0);
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    const foot = await page.evaluate(() => { const m = document.querySelector('#main'); return m.scrollHeight - m.clientHeight; });
    await scrollTo(page, foot);
    await nextRedraw(page, state, `${where} slow 1`);
    assert.equal(await page.locator('#isimilar').count(), 0, `${where}: drawn again before Similar is back (the case this checks)`);
    await nextRedraw(page, state, `${where} slow 2`);
    assert.equal(await page.locator('#isimilar').count(), 0, `${where}: Similar still on its way at the second redraw (the case this checks)`);
    assert.ok(Math.abs(await top(page) - foot) < 2, `${where}: the place at the foot holds across a second redraw (${await top(page)} of ${foot})`);
    // Focus on a Similar tile while Similar is slower than the next ask: still wanted after a second
    // redraw, and back on the tile when Similar comes with the last one
    state.delay = 0;
    await fx.go(page, `/artist/${ID}`);
    await page.locator('#isimilar [data-tile="2"]').waitFor();
    await page.waitForTimeout(300);
    state.delay = (v) => (v === ITEM ? LATE : v === `${ITEM}/extras` ? 4500 : 0);
    await page.locator('#isimilar [data-tile="2"]').focus();
    await nextRedraw(page, state, `${where} slow focus 1`);
    await nextRedraw(page, state, `${where} slow focus 2`);
    assert.equal(await page.locator('#isimilar').count(), 0, `${where}: Similar still on its way at the second redraw (the case this checks)`);
    fixtures[ITEM].body = artist(false);
    await nextRedraw(page, state, `${where} slow focus 3`);
    await page.locator('#isimilar [data-tile="2"]').waitFor({ timeout: 6000 });
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#isimilar [data-tile="2"]').evaluate((el) => el === document.activeElement), true, `${where}: the Similar tile has focus again after two slow redraws (${await active(page)})`);
    // A page that keeps asking while Similar never comes back in time: the hold still ends 20 s after
    // it began (each redraw used to start its 6 s again, so blank space could stay ~40 s)
    if (width === WIDTHS[0]) {
      fixtures[ITEM].body = artist(true);
      state.delay = 0;
      await fx.go(page, `/artist/${ID}`);
      await page.locator('#isimilar [data-tile="2"]').waitFor();
      await page.waitForTimeout(300);
      state.delay = (v) => (v === ITEM ? LATE : v === `${ITEM}/extras` ? 4500 : 0);
      // (when the hold first ended is kept: a re-ask answered after that end can start a fresh hold
      // of its own, so the page can be held again by the time this looks. A redraw ends its hold and
      // starts the next in one go, so it is never seen as an end here)
      await page.evaluate(() => { const m = document.querySelector('#main'); window.__held = 0; window.__freed = 0; new MutationObserver(() => { const on = m.hasAttribute('data-hold'); if (!window.__held && on) window.__held = Date.now(); else if (window.__held && !window.__freed && !on) window.__freed = Date.now(); }).observe(m, { attributes: true, attributeFilter: ['data-hold'] }); });
      await scrollTo(page, await page.evaluate(() => { const m = document.querySelector('#main'); return m.scrollHeight - m.clientHeight; }));
      await page.waitForFunction(() => window.__held, null, { timeout: 8000 }).catch(() => assert.fail(`${where}: held while Similar is on its way (the case this checks)`));
      const began = await page.evaluate(() => window.__held);
      await page.waitForFunction((b) => Date.now() > b + 22100, began, { timeout: 27000, polling: 200 });
      const late = state.hits.filter((h) => h.v === ITEM && h.m === 'GET' && h.at > began + 15000).length;
      assert.ok(late >= 1, `${where}: the page was asked again past 15 s (the case this checks)`);
      assert.equal(await page.locator('#isimilar').count(), 0, `${where}: Similar still on its way after 20 s (the case this checks)`);
      const freed = await page.evaluate(() => window.__freed);
      assert.ok(!freed || freed > began + 6500, `${where}: held across a redraw, past one redraw's 6 s (the case this checks; ended after ${freed - began} ms)`);
      assert.ok(freed && freed <= began + 21500, `${where}: the hold ends 20 s after it began, however often the page is asked again (${freed ? `ended after ${freed - began} ms` : 'still held'})`);
      state.delay = 0;
    }
    // An error drawn instead of the page ends the hold: no blank space held under the notice
    fixtures[ITEM].body = artist(true);
    state.delay = 0;
    await fx.go(page, `/artist/${ID}`);
    await page.locator('#isimilar [data-tile="2"]').waitFor();
    await page.waitForTimeout(300);
    state.delay = (v) => (v === ITEM ? LATE : v === `${ITEM}/extras` ? 4500 : 0);
    await scrollTo(page, await page.evaluate(() => { const m = document.querySelector('#main'); return m.scrollHeight - m.clientHeight; }));
    await nextRedraw(page, state, `${where} before the error`);
    assert.equal(await page.evaluate(() => document.querySelector('#main').hasAttribute('data-hold')), true, `${where}: held while Similar is on its way (the case this checks)`);
    fixtures[ITEM] = { status: 502, body: { error: 'The service did not answer' } };
    state.delay = 0;
    await page.waitForFunction(() => document.querySelector('#main .notice') && !document.querySelector('#iplay'), null, { timeout: 6000 })
      .catch(() => assert.fail(`${where}: the error is drawn`));
    assert.equal(await page.evaluate(() => document.querySelector('#main').hasAttribute('data-hold')), false, `${where}: the error notice ends the hold`);
    // A heart saved after another page opened: that page keeps its own heart and isn't drawn again
    fixtures[ITEM] = { body: artist(false) };
    await fx.go(page, `/artist/${ID}`);
    await page.locator('#isimilar [data-tile="0"]').waitFor();
    state.delay = (v, m) => (v === '/favourites' && m === 'PUT' ? 1500 : 0);
    await page.locator('#ifav').click();
    await page.waitForTimeout(100);
    await page.locator('#isimilar [data-tile="0"]').click();
    await page.waitForFunction((t) => document.querySelector('.item-hero h1')?.textContent.includes(t), other.title, { timeout: 5000 });
    const bAsks = state.hits.filter((h) => h.v === `/item/artist/${B}` && h.m === 'GET').length;
    for (let t = 0; !state.hits.some((h) => h.v === '/favourites' && h.m === 'PUT') && t < 60; t++) await page.waitForTimeout(50);
    await page.waitForTimeout(1500 + 600);
    assert.equal(await page.locator('#ifav').getAttribute('title'), 'Add to Bookmarks', `${where}: the other page's heart stays its own`);
    assert.equal(state.hits.filter((h) => h.v === `/item/artist/${B}` && h.m === 'GET').length, bAsks, `${where}: the other page isn't drawn again by the earlier heart`);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally { await run.context.close(); }
}

async function collectionMenuRedraw(browser, width) {
  const pl = { ...fx.detail, tracks: [fx.track], playlist: { ...fx.summary, items: [{ uri: fx.SONG }] }, entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [fx.track] };
  const pf = { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] };
  const fixtures = { '/playlists/c1': { body: pl }, '/playlists/c1/play-from': { body: pf } };
  let pfGate = fx.held();
  let plsGate = fx.held();
  let holdPf = true;
  let holdPls = false;
  const run = await fx.create(browser, width, {
    mobile: width < 600,
    touch: width < 600,
    fixtures,
    collections: [fx.summary],
    delay: (v, m) => (v === '/playlists/c1/play-from' && holdPf ? pfGate.wait : v === '/playlists' && m === 'GET' && holdPls ? plsGate.wait : 0),
  });
  const { page, state } = run;
  const where = `collection menu redraw ${width}`;
  const plsReads = () => state.hits.filter((h) => h.v === '/playlists' && h.m === 'GET').length;
  const smoreState = (sec) => page.evaluate((s) => {
    const b = document.querySelector(`${s} [data-smore="0"]`);
    return b ? { busy: b.getAttribute('aria-busy'), dis: b.getAttribute('aria-disabled'), hasBusy: b.classList.contains('is-busy'), spin: b.classList.contains('is-spinning') } : null;
  }, sec);
  const waitSpin = (sec, msg) => page.waitForFunction((s) => {
    const b = document.querySelector(`${s} [data-smore="0"]`);
    return !!b && b.getAttribute('aria-busy') === 'true' && b.getAttribute('aria-disabled') === 'true' && b.classList.contains('is-busy') && b.classList.contains('is-spinning');
  }, sec, { timeout: 3000 }).catch(async () => assert.fail(`${where}: ${msg} (${JSON.stringify(await smoreState(sec))})`));
  // A row's ⋯ pressed, and its menu's read of the collections on its way (held)
  const menuAsks = async (sec) => {
    const before = plsReads();
    await page.locator(`${sec} [data-smore="0"]`).click();
    for (let t = 0; plsReads() === before; t++) { assert.ok(t < 200, `${where}: the ⋯ of ${sec} reads the collections`); await page.waitForTimeout(50); }
  };
  try {
    await fx.go(page, '/playlist/c1');
    await page.locator('#plsongs [data-smore="0"]').waitFor();
    await page.waitForTimeout(100);
    // 1. Open row menu before play-from arrives, then let play-from redraw the list before /playlists answers:
    // the menu opens with Go to artist and Go to album from the redrawn row, not Search “artist”.
    holdPls = true;
    await page.evaluate(() => { window.__oldRow0 = document.querySelector('#plsongs [data-srow="0"]'); });
    await menuAsks('#plsongs');
    await waitSpin('#plsongs', 'pressed [data-smore] marks busy and spins while /playlists waits');
    const readsBeforeDup = plsReads();
    await page.locator('#plsongs [data-smore="0"]').click({ force: true });
    await page.waitForTimeout(50);
    assert.equal(plsReads(), readsBeforeDup, `${where}: second click while [data-smore] is busy is ignored`);
    holdPf = false;
    await fx.landed(page, /\/playlists\/c1\/play-from$/, pfGate.go);
    await page.waitForFunction(() => !window.__oldRow0.isConnected && !!document.querySelector('#plsongs [data-salbum]'), null, { timeout: 6000 });
    await waitSpin('#plsongs', 'redrawn [data-smore] keeps busy and spins while /playlists still waits');
    await page.locator('#plsongs [data-smore="0"]').click({ force: true });
    await page.waitForTimeout(50);
    assert.equal(plsReads(), readsBeforeDup, `${where}: second click on redrawn [data-smore] while still busy is ignored`);
    holdPls = false;
    await fx.landed(page, /\/playlists$/, plsGate.go);
    await page.locator('.popover.menu:not([hidden])').waitFor();
    const settled = await smoreState('#plsongs');
    assert.deepEqual(settled, { busy: null, dis: null, hasBusy: false, spin: false }, `${where}: [data-smore] clears busy state once menu opens (${JSON.stringify(settled)})`);
    const menuItems = await page.locator('.popover.menu:not([hidden]) .pop-item').allTextContents();
    const hasArtistGo = width < 600 ? (menuItems.some((t) => t.trim() === 'Go to Sefa') && menuItems.some((t) => t.trim() === 'Go to Dr. Peacock')) : menuItems.some((t) => t.trim() === 'Go to artist');
    assert.ok(hasArtistGo && menuItems.some((t) => t.trim() === 'Go to album'), `${where}: menu refreshed after play-from offers artist and Go to album (${menuItems.join(' | ')})`);
    assert.ok(!menuItems.some((t) => /^Search “/.test(t.trim())), `${where}: stale Search “artist” is gone (${menuItems.join(' | ')})`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.popover.menu').hidden, null, { timeout: 3000 });

    // 2. With the same song (track_id=1) in both #plsongs and #pllocal, open #pllocal's ⋯ while
    // play-from and /playlists are held, let play-from redraw the page, then release /playlists:
    // the menu opens on #pllocal's opener, not #plsongs' copy of the same song.
    pfGate = fx.held();
    plsGate = fx.held();
    holdPf = true;
    holdPls = true;
    await fx.go(page, '/playlist/c1');
    await page.locator('#pllocal [data-smore="0"]').waitFor();
    await page.evaluate(() => { window.__oldLocal0 = document.querySelector('#pllocal [data-srow="0"]'); });
    await menuAsks('#pllocal');
    await waitSpin('#pllocal', 'pressed #pllocal [data-smore] marks busy and spins while /playlists waits');
    holdPf = false;
    await fx.landed(page, /\/playlists\/c1\/play-from$/, pfGate.go);
    await page.waitForFunction(() => !window.__oldLocal0.isConnected && document.querySelectorAll('#pllocal [data-smore="0"]').length === 1, null, { timeout: 6000 });
    await waitSpin('#pllocal', 'redrawn #pllocal [data-smore] keeps busy and spins while /playlists still waits');
    holdPls = false;
    await fx.landed(page, /\/playlists$/, plsGate.go);
    await page.locator('.popover.menu:not([hidden])').waitFor();
    assert.equal(await page.locator('#pllocal [data-smore="0"]').getAttribute('aria-expanded'), 'true', `${where}: menu opens on #pllocal opener, not #plsongs copy`);
    assert.equal(await page.locator('#plsongs [data-smore="0"]').getAttribute('aria-expanded'), 'false', `${where}: #plsongs copy stays aria-expanded=false`);
    await fx.cleanCopy(page);
    assert.deepEqual(state.errors, [], `${where}: no page errors`);
  } finally {
    pfGate.go();
    plsGate.go();
    await run.context.close();
  }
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
      await run(`${width}: artist page asked again keeps scroll and focus; the heart keeps focus`, () => artistPage(browser, width));
      await run(`${width}: collection row menu keeps section and updates after play-from redraw`, () => collectionMenuRedraw(browser, width));
      await run(`${width}: View all asked again keeps scroll and focus`, () => releasesPage(browser, width));
      await run(`${width}: slow or focused Similar, an error and a late heart`, () => laterParts(browser, width));
    }
    await run('360: collection row menu keeps busy and section across play-from redraw on phone', () => collectionMenuRedraw(browser, 360));
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
