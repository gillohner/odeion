// A song's ⋯ › Add to collection… with no collection yet: the picker's field said "Find a
// collection" over an empty list, and New collection didn't say what it would be called (the
// song's title, when nothing is typed). Now, with none yet, the field is "Name the new collection"
// and the row says the name it makes; with a collection to pick, the field is "Find a collection"
// and New collection still says the name it makes (before, a plain New collection there made one
// named after the song without saying so).
//   * no collection: the field's placeholder and name are "Name the new collection", the row says
//     New collection: “<song title>”, and a tap on it makes one with that name;
//   * typing a name: the row says that name, and New collection makes it with that name;
//   * one collection: "Find a collection", New collection: “<song title>”, the collection listed,
//     and a tap on New collection makes one with that name;
//   * a collection already named after the song: New collection says and makes "<title> 2" (the
//     next free number), so a second tap doesn't make two collections of one name; a long title is
//     cut so that the number fits in the 100 characters of a name; a typed name is made as typed;
//   * the selection bar's Add to collection… (no one title to take): a plain New collection;
// at 360 and 412 px (phone shell, in the Android app) and 1280 px. Real candidate assets on the
// fixture origin (ui-fixture.js).
//   node tools/ui-collection-picker-first.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-picker-first-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

async function openPicker(page, phone) {
  await fx.go(page, '/tracks');
  await page.waitForSelector('#main .track');
  const more = page.locator('#main .track [data-act="more"]').first();
  if (phone) await more.tap(); else await more.click();
  const item = page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first();
  await item.waitFor();
  if (phone) await item.tap(); else await item.click();
  await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
  return page.evaluate(() => {
    const d = document.querySelector('dialog[open]'); const q = d.querySelector('#ppq');
    return { placeholder: q.placeholder, label: q.getAttribute('aria-label'), row: d.querySelector('[data-ppnew]').textContent.trim(), listed: d.querySelectorAll('[data-ppi]').length };
  });
}
// Presses (`press`) and waits until the page has said `words`
const says = async (page, words, press) => {
  await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
  await press();
  await page.waitForFunction((w) => (document.querySelector('#toast')?.textContent || '').includes(w), words, { timeout: 10000 });
};
const posts = (state, n0) => state.hits.slice(n0).filter((h) => h.m === 'POST' && h.v === '/playlists').map((h) => { try { return JSON.parse(h.body).name; } catch { return null; } });

(async () => {
  const browser = await chromium.launch({
    args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'],
  });
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      // (the album page has two songs: a list of one has no Select)
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, tracks: [fx.track, fx.track2], fixtures: { '/item/album/lib-7': { body: fx.itemPage('album', 'lib-7', [fx.track, { ...fx.track, id: 2, title: 'Journey Home', mbid: null, canonical_uri: null }]) } } });
      if (phone) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      const tap = (sel) => (phone ? page.locator(sel).first().tap() : page.locator(sel).first().click());
      try {
        // 1. no collection yet: the field names the new one; the row says the name it gets
        state.collections = [];
        let p = await openPicker(page, phone);
        check(p.placeholder === 'Name the new collection' && p.label === 'Name the new collection', `${at} no collection yet: the field is "Name the new collection" (placeholder "${p.placeholder}", name "${p.label}")`);
        check(p.row === `New collection: “${fx.track.title}”` && p.listed === 0, `${at} no collection yet: the row says the name it makes ("${p.row}", ${p.listed} listed)`);
        await page.screenshot({ path: path.join(SHOTS, `picker-none-${width}.png`) });
        let n0 = state.hits.length;
        await tap('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForTimeout(400);
        check(JSON.stringify(posts(state, n0)) === JSON.stringify([fx.track.title]), `${at} no collection yet: New collection makes one named after the song (${JSON.stringify(posts(state, n0))})`);

        // 2. no collection yet, a name typed: the row and the new collection take it
        state.collections = [];
        await openPicker(page, phone);
        await page.locator('dialog[open] #ppq').fill('Road trip');
        const typed = await page.evaluate(() => document.querySelector('dialog[open] [data-ppnew]').textContent.trim());
        check(typed === 'New collection: “Road trip”', `${at} a name typed: the row says it ("${typed}")`);
        const still = await page.evaluate(() => document.querySelector('dialog[open] #ppq').getAttribute('aria-label'));
        check(still === 'Name the new collection', `${at} a name typed: the field is still "Name the new collection" ("${still}")`);
        n0 = state.hits.length;
        await tap('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForTimeout(400);
        check(JSON.stringify(posts(state, n0)) === '["Road trip"]', `${at} a name typed: New collection makes "Road trip" (${JSON.stringify(posts(state, n0))})`);

        // 3. a collection to pick: the field finds one, New collection still says the name it makes
        state.collections = [fx.summary];
        p = await openPicker(page, phone);
        check(p.placeholder === 'Find a collection' && p.label === 'Find a collection', `${at} one collection: the field is "Find a collection" ("${p.placeholder}", "${p.label}")`);
        check(p.row === `New collection: “${fx.track.title}”` && p.listed === 1, `${at} one collection: New collection says the name it makes, the collection listed ("${p.row}", ${p.listed} listed)`);
        await page.screenshot({ path: path.join(SHOTS, `picker-one-${width}.png`) });
        n0 = state.hits.length;
        await tap('dialog[open] [data-ppnew]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForTimeout(400);
        check(JSON.stringify(posts(state, n0)) === JSON.stringify([fx.track.title]), `${at} one collection: New collection makes the one it said (${JSON.stringify(posts(state, n0))})`);

        // 3b. a collection already named after the song: New collection says and makes the next free
        // number, never a second collection of the same name (names compared without case)
        for (const [have, want] of [[[fx.track.title], `${fx.track.title} 2`], [[fx.track.title.toUpperCase(), `${fx.track.title.toLowerCase()} 2`], `${fx.track.title} 3`]]) {
          state.collections = have.map((name, k) => ({ ...fx.summary, id: `same${k}`, name }));
          p = await openPicker(page, phone);
          check(p.row === `New collection: “${want}”` && p.listed === have.length, `${at} ${JSON.stringify(have)} already there: New collection says “${want}” ("${p.row}", ${p.listed} listed)`);
          if (have.length === 1) await page.screenshot({ path: path.join(SHOTS, `picker-same-name-${width}.png`) });
          n0 = state.hits.length;
          await tap('dialog[open] [data-ppnew]');
          await page.waitForFunction(() => !document.querySelector('dialog[open]'));
          await page.waitForTimeout(400);
          check(JSON.stringify(posts(state, n0)) === JSON.stringify([want]), `${at} ${JSON.stringify(have)} already there: New collection makes “${want}” (${JSON.stringify(posts(state, n0))})`);
        }
        // (a name holds 100 characters: a long title is cut so that the number fits, counted as the
        // node counts, 𝄞 as one; otherwise the node refuses the name and the tap makes nothing)
        const long = [...`𝄞 ${'Long title '.repeat(12)}`].slice(0, 100).join(''); const cut = (n) => [...long].slice(0, n).join('');
        for (const [title, have, want] of [[long, [long], `${cut(98)} 2`], [long, [long, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${cut(98)} ${n}`)], `${cut(97)} 10`], [cut(98), [cut(98)], `${cut(98)} 2`]]) {
          const what = `${at} a title of ${[...title].length} characters, ${have.length} there`;
          state.tracks = [{ ...fx.track, title }, fx.track2];
          state.collections = have.map((name, k) => ({ ...fx.summary, id: `long${k}`, name }));
          p = await openPicker(page, phone);
          const sent = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/playlists'));
          await tap('dialog[open] [data-ppnew]');
          const { name } = (await sent).postDataJSON();
          check([...want].length <= 100 && name === want && p.row === `New collection: “${want}”`, `${what}: New collection says and makes one of ${[...want].length} ending in "${want.slice(-6)}" (${[...name].length}, "${name.slice(-6)}")`);
          await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        }
        state.tracks = [fx.track, fx.track2];
        // (a name typed is made as typed, even one you have: you asked for it)
        state.collections = [{ ...fx.summary, id: 'same0', name: fx.track.title }];
        await openPicker(page, phone);
        await page.locator('dialog[open] #ppq').fill(fx.track.title);
        const typedSame = await page.evaluate(() => document.querySelector('dialog[open] [data-ppnew]').textContent.trim());
        check(typedSame === `New collection: “${fx.track.title}”`, `${at} the same name typed: the row says it as typed ("${typedSame}")`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 4. the selection bar (songs picked on an album page): its default is the generic name, the
        // row stays a plain New collection (not New collection: “New collection”), and picking 1 song
        // marks collections that already hold it ("· already in it")
        state.collections = [fx.summary];
        await page.route('**/v1/playlists?*', (r) => {
          const u = new URL(r.request().url());
          if (u.searchParams.get('has_track_id') === '1') {
            return r.fulfill({ json: [{ ...fx.summary, already_has: true }] });
          }
          return r.fallback();
        });
        await fx.go(page, '/album/lib-7'); await page.waitForSelector('#isongs [data-selstart]');
        await tap('#isongs [data-selstart]');
        await page.locator('#isongs .selbox input').first().check();
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
        const bar = await page.evaluate(() => document.querySelector('dialog[open] [data-ppnew]').textContent.trim());
        check(bar === 'New collection', `${at} selection bar: a plain New collection ("${bar}")`);
        const hasMark = await page.waitForSelector('dialog[open] [data-ppi="0"] [data-pphas]', { timeout: 2500 }).then(() => true, () => false);
        check(hasMark, `${at} selection bar (1 song): marks collection already holding the song`);
        await page.unroute('**/v1/playlists?*');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        if (width === 1280) {
          // Selecting 1 raw-scheme streaming song on a Tag page sends canonical https:// has_uri
          let sawHasUri = null;
          state.fixtures['/home/tag'] = {
            body: {
              section: 'tag',
              items: [
                { kind: 'track', title: 'Scheme One', artist: 'Orbital', uri: 'tidal:track:9922', page: 'tidal:track:9922', playable: 'tidal:track:9922' },
                { kind: 'track', title: 'Scheme Two', artist: 'Orbital', uri: 'tidal:track:9923', page: 'tidal:track:9923', playable: 'tidal:track:9923' },
              ],
              tags: [],
            },
          };
          await page.route('**/v1/playlists?*', (r) => {
            const u = new URL(r.request().url());
            sawHasUri = u.searchParams.get('has_uri');
            if (sawHasUri === 'https://tidal.com/track/9922') {
              return r.fulfill({ json: [{ ...fx.summary, already_has: true }] });
            }
            return r.fallback();
          });
          await fx.go(page, '/tag/dub');
          await page.waitForSelector('#hsongs [data-selstart]');
          await tap('#hsongs [data-selstart]');
          await page.locator('#hsongs .selbox input').first().check();
          await tap('.selbar [data-sel="playlist"]');
          await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
          const schemeMark = await page.waitForSelector('dialog[open] [data-ppi="0"] [data-pphas]', { timeout: 2500 }).then(() => true, () => false);
          check(sawHasUri === 'https://tidal.com/track/9922' && schemeMark, `${at} selection bar (1 raw-scheme song): sends canonical has_uri and marks already-in collection (${sawHasUri})`);
          await page.unroute('**/v1/playlists?*');
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => !document.querySelector('dialog[open]'));

          // Selecting 1 raw-scheme song with an explicit https:// entry_uris prefers the explicit web URL in POST /playlists/{id}/items
          let sentExplicit = null;
          state.fixtures['/home/tag'] = {
            body: {
              section: 'tag',
              items: [
                { kind: 'track', title: 'Explicit Entry One', artist: 'Orbital', uri: 'tidal:track:9922', page: 'tidal:track:9922', entry_uris: ['https://tidal.com/browse/track/9922'], playable: 'tidal:track:9922' },
                { kind: 'track', title: 'Explicit Entry Two', artist: 'Orbital', uri: 'tidal:track:9923', page: 'tidal:track:9923', playable: 'tidal:track:9923' },
              ],
              tags: [],
            },
          };
          await page.route('**/v1/playlists/c1/items', (r) => {
            sentExplicit = r.request().postDataJSON();
            return r.fulfill({ json: { summary: { ...fx.summary, items: 3 }, added: 1, already: 0 } });
          });
          await fx.go(page, '/tag/dub2');
          await page.waitForSelector('#hsongs [data-selstart]');
          await tap('#hsongs [data-selstart]');
          await page.locator('#hsongs .selbox input').first().check();
          await tap('.selbar [data-sel="playlist"]');
          await page.waitForSelector('dialog[open] [data-ppi="0"]');
          await says(page, 'added to “Music and notes”', () => tap('dialog[open] [data-ppi="0"]'));
          check(!!sentExplicit && Array.isArray(sentExplicit.uris) && sentExplicit.uris[0] === 'https://tidal.com/browse/track/9922', `${at} selection bar (1 raw-scheme song with explicit entry_uris): sends explicit web URL (${JSON.stringify(sentExplicit)})`);
          await page.unroute('**/v1/playlists/c1/items');
        }

        // 5. adding to an existing collection updates state.playlists (count + recent order)
        const cOlder = { ...fx.summary, id: 'c1', name: 'Older mix', items: 2, updated_at: 100 };
        const cNewer = { ...fx.summary, id: 'c2', name: 'Newer mix', items: 5, updated_at: 200 };
        state.collections = [cOlder, cNewer];
        state.fixtures['/playlists/c1/items'] = { body: { summary: { ...cOlder, items: 3, updated_at: 300 } } };
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        // c2 ("Newer mix", updated_at 200) is first (ppi=0), c1 ("Older mix", updated_at 100) is second (ppi=1)
        await says(page, 'Added to “Older mix”', () => tap('dialog[open] [data-ppi="1"]'));
        // Reopen picker without navigating to /playlists: c1 should now be first with 3 items
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        const refreshed = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi]')].map((b) => ({ name: b.querySelector('.name').textContent.trim(), sub: b.querySelector('.sub').textContent.trim() })));
        check(refreshed.length === 2 && refreshed[0].name === 'Older mix' && /3 items/.test(refreshed[0].sub), `${at} add updates picker count and recent order (${JSON.stringify(refreshed)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 6. Select -> Add to collection... also updates state.playlists (count + recent order)
        state.fixtures['/playlists/c2/items'] = { body: { summary: { ...cNewer, items: 6, updated_at: 400 } } };
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        await tap('#isongs [data-selstart]');
        await page.locator('#isongs .selbox input').first().check();
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] [data-ppi]');
        const newerBtn = page.locator('dialog[open] [data-ppi]', { hasText: 'Newer mix' }).first();
        await says(page, 'added to “Newer mix”', () => (phone ? newerBtn.tap() : newerBtn.click()));
        await tap('#isongs [data-selstart]');
        await page.locator('#isongs .selbox input').first().check();
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] [data-ppi]');
        const selRefreshed = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi]')].map((b) => ({ name: b.querySelector('.name').textContent.trim(), sub: b.querySelector('.sub').textContent.trim() })));
        check(selRefreshed.length === 2 && selRefreshed[0].name === 'Newer mix' && /6 items/.test(selRefreshed[0].sub), `${at} Select add updates picker count and recent order (${JSON.stringify(selRefreshed)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 7. A mixed pick in Select -> Add to collection... is one request: refused, nothing of it is counted as added
        const mixedA = { ...fx.track, id: 1, title: 'Local Song', album: { id: 8, title: 'Mixed Album' }, mbid: null, canonical_uri: null };
        state.fixtures['/item/album/lib-8'] = {
          body: {
            ...fx.itemPage('album', 'lib-8', [mixedA]),
            songs: [
              { no: 1, title: 'Local Song', artist: 'Sefa', duration_ms: 240000, track_id: 1, id: 'lib-1', versions: [] },
              { no: 2, title: 'Stream Song', artist: 'Sefa', duration_ms: 240000, track_id: null, page: 'https://tidal.com/track/999', id: 'tidal-999', versions: [] },
            ],
          },
        };
        const sentC1 = [];
        await page.route('**/v1/playlists/c1/items', async (r) => {
          sentC1.push(r.request().postDataJSON());
          return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Failed uris' }) });
        });
        await fx.go(page, '/album/lib-8');
        await page.waitForSelector('#isongs [data-selstart]');
        await tap('#isongs [data-selstart]');
        await page.locator('#isongs .selbox input').nth(0).check();
        await page.locator('#isongs .selbox input').nth(1).check();
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] [data-ppi]');
        const beforeRefused = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi]')].map((b) => ({ name: b.querySelector('.name').textContent.trim(), sub: b.querySelector('.sub').textContent.trim() })));
        const olderBtn = page.locator('dialog[open] [data-ppi]', { hasText: 'Older mix' }).first();
        await says(page, 'Failed uris', () => (phone ? olderBtn.tap() : olderBtn.click()));
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] [data-ppi]');
        const partialRefreshed = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi]')].map((b) => ({ name: b.querySelector('.name').textContent.trim(), sub: b.querySelector('.sub').textContent.trim() })));
        check(JSON.stringify(sentC1) === JSON.stringify([{ track_ids: [1], uris: ['https://tidal.com/track/999'] }]), `${at} a mixed Select add is one request (${JSON.stringify(sentC1)})`);
        check(beforeRefused.length === 2 && JSON.stringify(partialRefreshed) === JSON.stringify(beforeRefused), `${at} a refused mixed Select add changes no count or order (${JSON.stringify(partialRefreshed)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 8. Fallback when POST .../items omits summary: postPlaylistItems awaits GET /playlists refresh
        state.collections = [{ ...cOlder, items: 4, updated_at: 500 }, { ...cNewer, items: 6, updated_at: 400 }];
        await page.route('**/v1/playlists/c2/items', async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) }));
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        state.collections = [{ ...cOlder, items: 4, updated_at: 500 }, { ...cNewer, items: 7, updated_at: 600 }];
        const fbBtn = page.locator('dialog[open] [data-ppi]', { hasText: 'Newer mix' }).first();
        await says(page, 'Added to “Newer mix”', () => (phone ? fbBtn.tap() : fbBtn.click()));
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        const fbRefreshed = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi]')].map((b) => ({ name: b.querySelector('.name').textContent.trim(), sub: b.querySelector('.sub').textContent.trim() })));
        check(fbRefreshed.length === 2 && fbRefreshed[0].name === 'Newer mix' && /7 items/.test(fbRefreshed[0].sub), `${at} summary-less POST awaits /playlists refresh (${JSON.stringify(fbRefreshed)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 9. a collection deleted while songs are being added to it: the add's late answer doesn't put it back
        let letAdd; const held = new Promise((res) => { letAdd = res; }); let asked = false;
        await page.unroute('**/v1/playlists/c1/items');
        await page.route('**/v1/playlists/c1/items', async (r) => { asked = true; await held; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: { ...cOlder, items: 9, updated_at: 900 } }) }); });
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        const gone = page.locator('dialog[open] [data-ppi]', { hasText: 'Older mix' }).first();
        await (phone ? gone.tap() : gone.click());
        for (let i = 0; i < 100 && !asked; i++) await page.waitForTimeout(50);
        state.collections = [{ ...cNewer, items: 7, updated_at: 600 }];
        await page.evaluate(() => { history.pushState({ v: 'playlists', depth: 1 }, '', '/playlists'); dispatchEvent(new PopStateEvent('popstate', { state: history.state })); });
        await page.waitForFunction(() => /Newer mix/.test(document.querySelector('#main').textContent) && !/Older mix/.test(document.querySelector('#main').textContent));
        await says(page, 'Added to “Older mix”', async () => letAdd());
        await page.evaluate(() => { history.pushState({ v: 'tracks', depth: 2 }, '', '/tracks'); dispatchEvent(new PopStateEvent('popstate', { state: history.state })); });
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        const after = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi] .name')].map((b) => b.textContent.trim()));
        check(asked && JSON.stringify(after) === '["Newer mix"]', `${at} a collection deleted while an add to it runs isn't offered again (${JSON.stringify(after)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 10. Add overtaken by a rename keeps the new name and updated count
        state.collections = [{ ...cOlder, description: 'Old desc', items: 4, updated_at: 400 }];
        let letRenAdd; const holdRenAdd = new Promise((res) => { letRenAdd = res; }); let sawRenAdd = false;
        await page.unroute('**/v1/playlists/c1/items');
        await page.route('**/v1/playlists/c1/items', async (r) => {
          sawRenAdd = true;
          await holdRenAdd;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: { ...cOlder, name: 'Older mix', description: 'Old desc', items: 5, updated_at: 500 } }) });
        });
        await page.route('**/v1/playlists/c1', async (r) => {
          if (r.request().method() === 'GET') {
            const cur = state.collections[0];
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: cur, playlist: { ...cur, items: [{ uri: fx.SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] }) });
          }
          if (r.request().method() === 'PUT') {
            const b = r.request().postDataJSON();
            const cur = state.collections[0];
            const next = { ...cur, ...b, updated_at: 450 };
            if (b.description === '') delete next.description;
            state.collections = [next];
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: next }) });
          }
          return r.fallback();
        });
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        await tap('dialog[open] [data-ppi="0"]');
        for (let i = 0; i < 300 && !sawRenAdd; i++) await page.waitForTimeout(50);
        check(sawRenAdd, `${at} the add is on its way when the collection is renamed`);
        await page.evaluate(() => { history.pushState({ v: 'playlist', arg: 'c1', depth: 1 }, '', '/playlist/c1'); dispatchEvent(new PopStateEvent('popstate', { state: history.state })); });
        await page.waitForSelector('#plmore');
        await tap('#plmore');
        await page.locator('.popover.menu .pop-item', { hasText: 'Rename' }).click();
        await page.waitForSelector('dialog[open] input');
        await page.locator('dialog[open] input').fill('Renamed mix');
        await tap('dialog[open] button.primary');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await says(page, 'Added to “Older mix”', async () => letRenAdd());
        await page.evaluate(() => { history.pushState({ v: 'tracks', depth: 2 }, '', '/tracks'); dispatchEvent(new PopStateEvent('popstate', { state: history.state })); });
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        const renList = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi]')].map((b) => ({ name: b.querySelector('.name').textContent.trim(), sub: b.querySelector('.sub').textContent.trim() })));
        check(renList.length === 1 && renList[0].name === 'Renamed mix' && /5 items/.test(renList[0].sub), `${at} add overtaken by rename keeps new name and count (${JSON.stringify(renList)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 11. New collection via createCollectionWith keeps the created collection in the picker if the follow-up GET /playlists fails
        state.collections = [{ ...cOlder, items: 1, updated_at: 100 }];
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        await tap('#isongs [data-selstart]');
        await page.locator('#isongs .selbox input').first().check();
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] [data-ppi]');
        let failPlaylists = true;
        await page.route('**/v1/playlists', async (r) => {
          if (r.request().method() === 'POST') {
            const { name } = r.request().postDataJSON();
            const summary = { ...fx.summary, id: 'c-new', name, items: 1, updated_at: 999 };
            state.collections = [summary, ...state.collections];
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary }) });
          }
          if (failPlaylists) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'playlists down' }) });
          return r.fallback();
        });
        await page.locator('dialog[open] #ppq').fill('Kept on fail');
        await says(page, 'Created “Kept on fail”', () => tap('dialog[open] [data-ppnew]'));
        await tap('#isongs [data-selstart]');
        await page.locator('#isongs .selbox input').first().check();
        await tap('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] [data-ppi]');
        const keptNames = await page.evaluate(() => [...document.querySelectorAll('dialog[open] [data-ppi] .name')].map((b) => b.textContent.trim()));
        check(keptNames.includes('Kept on fail'), `${at} New collection keeps new collection when /playlists refresh fails (${JSON.stringify(keptNames)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        // the same from a song row's ⋯ menu: made, said, and in the list, though the list can't be read again
        failPlaylists = false;
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        failPlaylists = true;
        await page.locator('dialog[open] #ppq').fill('From a row');
        await says(page, 'Created “From a row”', () => tap('dialog[open] [data-ppnew]'));
        check(!(await page.locator('#toast').innerText()).includes('down'), `${at} a row's New collection is said to be made, not to have failed, when the list can't be read again`);
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        const rowNames = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
        check(rowNames.includes('From a row'), `${at} and is in Add to collection (${rowNames.join(', ')})`);
        await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        // the first collection of all: the list was read and is empty, then can't be read
        failPlaylists = false; state.collections = [];
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track');
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] #ppq[placeholder="Name the new collection"]');
        failPlaylists = true;
        await page.locator('dialog[open] #ppq').fill('The first one');
        await says(page, 'Created “The first one”', () => tap('dialog[open] [data-ppnew]'));
        await tap('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] #ppq');
        const firstNames = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
        check(firstNames.join() === 'The first one', `${at} the first collection made is listed when the list can't be read again (${firstNames.join(', ')})`);
        await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        failPlaylists = false;
        await page.unroute('**/v1/playlists');
        await page.unroute('**/v1/playlists/c1/items');
        await page.unroute('**/v1/playlists/c1');

        await fx.cleanCopy(page);
        check(!state.errors.length, `${at} no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `${at}: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }

    // 12. Hung GET /playlists in askPlaylists times out in 15 s instead of waiting forever
    {
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
      await page.clock.install();
      let asks = 0;
      await page.route('**/v1/playlists', (r) => {
        if (r.request().method() === 'GET') { asks++; return; } // hang forever
        return r.fallback();
      });
      try {
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="more"]');
        await page.click('#main .track [data-act="more"]');
        for (let i = 0; i < 40 && asks === 0; i++) await page.clock.fastForward(100);
        await page.clock.fastForward(15500);
        const addItem = page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first();
        await addItem.waitFor({ timeout: 5000 });
        await addItem.click();
        await page.waitForSelector('dialog[open] #ppfail:not([hidden]) [data-ppretry]', { timeout: 5000 });
        const failText = await page.locator('dialog[open] #ppfail').innerText();
        check(asks === 1 && /didn’t load/i.test(failText), `1280px hung GET /playlists times out after 15 s (${failText.trim()})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(!state.errors.length, `1280px timeout: no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `1280px timeout: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }
    // 13. A long list on a slow line: its answer began, its end comes after 20 s. It isn't cut off at 15 s. One that stands still
    // is given up a minute after it began
    for (const ends of [true, false]) {
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
      await context.addInitScript((list) => {
        const own = window.fetch;
        window.fetch = (u, o) => (!/\/v1\/playlists$/.test(String(u)) || (o && o.method && o.method !== 'GET') ? own.call(window, u, o) : Promise.resolve(new Response(new ReadableStream({
          start(c) { window.__began = (window.__began || 0) + 1; window.__end = () => { c.enqueue(new TextEncoder().encode(JSON.stringify(list))); c.close(); }; if (o && o.signal) o.signal.addEventListener('abort', () => { window.__cut = true; c.error(o.signal.reason); }); },
        }), { status: 200, headers: { 'content-type': 'application/json' } })));
      }, [{ ...fx.summary, id: 'c1', name: 'Long list', items: 3, updated_at: 1 }]);
      await page.clock.install();
      try {
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="more"]');
        await page.click('#main .track [data-act="more"]');
        for (let i = 0; i < 100 && !(await page.evaluate(() => window.__began)); i++) await page.clock.runFor(100);
        await page.clock.runFor(20000);
        check(await page.evaluate(() => window.__began === 1 && !window.__cut), '1280px a list whose answer has begun is still waited for after 20 s');
        if (ends) await page.evaluate(() => window.__end());
        else { await page.clock.runFor(30000); check(await page.evaluate(() => !window.__cut), '1280px and after 50 s'); await page.clock.runFor(15000); }
        const addItem = page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first();
        await addItem.waitFor({ timeout: 10000 }); await addItem.click();
        if (!ends) {
          await page.waitForSelector('dialog[open] #ppfail:not([hidden]) [data-ppretry]', { timeout: 10000 });
          check(await page.evaluate(() => window.__cut === true), '1280px a list that stands still is given up a minute after it began, with Try again');
          check(!state.errors.length, `1280px a list that stands still: no page errors (${state.errors.join(' | ')})`);
          continue;
        }
        await page.waitForSelector('dialog[open] [data-ppi]', { timeout: 10000 });
        check(await page.locator('dialog[open] [data-ppi] .name').first().innerText() === 'Long list', '1280px and shown when it is in');
        check(!state.errors.length, `1280px slow list: no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `1280px slow list: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }

    // 14. askPlaylists discards late answer & skips retry after session ends (accountForgotten)
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [fx.track],
        fixtures: { '/pubky': { body: { user: 'pk123', homeserver: 'https://hs.example', sync: { running: false } } } },
      });
      await context.addInitScript(() => {
        const origGo = history.go.bind(history);
        history.go = (d) => (window.__delayBack ? setTimeout(() => origGo(d), 450) : origGo(d));
      });
      const heldPl = [];
      let logoutDone = false;
      let plReqsAfterLogout = 0;
      const waitCond = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 30)); } return false; };
      await page.route('**/v1/playlists', async (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        if (logoutDone) plReqsAfterLogout++;
        let resolve;
        const gate = new Promise((res) => { resolve = res; });
        heldPl.push({ resolve });
        await gate;
        return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }).catch(() => {});
      });
      await page.route('**/v1/playlists/from-queue', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ playlist: { summary: { id: 'c-q', name: 'Queue · test', items: 1 } }, skipped: [] }) }));
      await page.route(/\/v1\/(bookmarks|favourites)/, (r) => {
        if (r.request().method() !== 'PUT') return r.fallback();
        logoutDone = true;
        setTimeout(() => { if (heldPl[0]) heldPl[0].resolve(); }, 80);
        return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) });
      });
      await page.route((u) => logoutDone && (u.pathname === '/tracks' || u.pathname === '/queue' || u.pathname === '/'), async (r) => {
        while (heldPl.length) heldPl.pop().resolve();
        return r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>logged-out</title>' });
      });
      try {
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="add"]');
        await page.click('#main .track [data-act="add"]');
        await page.click('#main .track [data-act="more"]');
        const got1 = await waitCond(() => heldPl.length >= 1, 5000);
        await page.click('#np');
        await page.waitForSelector('#npq');
        await page.click('#npq');
        await page.waitForSelector('#qsave');
        await page.click('#qsave');
        await page.click('dialog[open] .choice.primary'); // (named first)
        const got2 = await waitCond(() => heldPl.length >= 2, 5000);
        await page.keyboard.press('Escape'); // (the dialog waits for that read: closed, the save goes on)
        await page.goBack();
        await page.waitForSelector('#main .track [data-act="fav"]');
        await page.click('#zonebtn');
        await page.waitForSelector('#zonepop:not([hidden])');
        await page.evaluate(() => { window.__delayBack = true; document.querySelector('#main .track [data-act="fav"]').click(); });
        await page.waitForFunction(() => document.title === 'logged-out', null, { timeout: 8000 });
        check(got1 && got2 && plReqsAfterLogout === 0 && !state.errors.length, `1280px askPlaylists after logout: ignores late answer without post-logout retry (got=${got1},${got2}, afterLogout=${plReqsAfterLogout}, errs=${state.errors.length})`);
      } catch (e) {
        check(false, `1280px askPlaylists after logout: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }

    // 14. An add answered after /playlists was read with a later removal keeps the newer count instead of putting the older count back
    {
      const cOlder = { ...fx.summary, id: 'c1', name: 'Older mix', items: 4, updated_at: 400 };
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track] });
      state.collections = [cOlder];
      let letStaleAdd; const holdStaleAdd = new Promise((res) => { letStaleAdd = res; });
      let sawStaleAdd = false;
      await page.route('**/v1/playlists/c1/items', async (r) => {
        sawStaleAdd = true;
        await holdStaleAdd;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: { ...cOlder, items: 5, updated_at: 500 } }) });
      });
      try {
        await fx.go(page, '/tracks');
        await page.waitForSelector('#main .track [data-act="more"]');
        await page.click('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        await page.click('dialog[open] [data-ppi="0"]');
        for (let i = 0; i < 100 && !sawStaleAdd; i++) await page.waitForTimeout(50);
        check(sawStaleAdd, '1280px stale-add: add request started');
        // A later removal happens on the node and Collections reads the updated list (3 items, updated_at: 600)
        state.collections = [{ ...cOlder, items: 3, updated_at: 600 }];
        await page.evaluate(() => { history.pushState({ v: 'playlists', depth: 1 }, '', '/playlists'); dispatchEvent(new PopStateEvent('popstate', { state: history.state })); });
        await page.waitForFunction(() => /3 items/.test((document.querySelector('[data-pl="c1"]') || {}).textContent || ''), null, { timeout: 5000 });
        await says(page, 'Added to “Older mix”', async () => letStaleAdd());
        await page.evaluate(() => { history.pushState({ v: 'tracks', depth: 2 }, '', '/tracks'); dispatchEvent(new PopStateEvent('popstate', { state: history.state })); });
        await page.waitForSelector('#main .track [data-act="more"]');
        await page.click('#main .track [data-act="more"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).first().click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        const after = await page.locator('dialog[open] [data-ppi="0"] .sub').innerText();
        check(/3 items/.test(after), `1280px stale-add after later removal keeps 3 items (got ${after})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(!state.errors.length, `1280px stale-add: no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `1280px stale-add: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }

    // 15. itemMenu and Discover Add to collection… on a single library song (Search row, Song page, Bookmarks other)
    //     check the node first: a deleted song (404) warns immediately without opening the picker or posting a new collection
    for (const [label, url, openMore] of [
      ['Search row', '/search?q=Journey', async (p) => { await p.waitForSelector('#sresults [data-smore="0"]'); await p.click('#sresults [data-smore="0"]'); }],
      ['Song page', '/song/lib-1', async (p) => { await p.waitForSelector('#imore'); await p.click('#imore'); }],
      ['Bookmarks other row', '/favourites', async (p) => { await p.waitForSelector('#favother [data-dmore="0"]'); await p.click('#favother [data-dmore="0"]'); }],
    ]) {
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [fx.track],
        fixtures: {
          '/playlists/c1/items': { body: { summary: { ...fx.summary, items: 3 } } },
          '/favourites': { body: { uris: [fx.LINK], tracks: [], albums: [], artists: [], other: [fx.LINK] } },
          '/bookmarks': { body: { uris: [fx.LINK], tracks: [], albums: [], artists: [], other: [fx.LINK] } },
          '/discover/describe': { body: [{ uri: fx.LINK, page: fx.LINK, title: 'Liner notes', artist: null, site: 'example.com', playable: null, also_on: [], kind: 'other', in_library: fx.track }] },
        },
        searchHits: [{ kind: 'song', id: 'lib-1', track_id: 1, title: fx.track.title, subtitle: 'Sefa, Dr. Peacock', keys: ['track:1'] }],
      });
      state.collections = [fx.summary];
      let trackStatus = 200;
      await page.route('**/v1/library/tracks/1', (r) => (trackStatus === 404
        ? r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no track 1' }) })
        : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fx.track) })));
      try {
        await fx.go(page, url);
        await openMore(page);
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] [data-ppi="0"]', { timeout: 5000 });
        await says(page, 'Added to “Music and notes”', () => page.click('dialog[open] [data-ppi="0"]'));
        check(state.hits.some((h) => h.m === 'POST' && h.v === '/playlists/c1/items'), `1280px ${label} itemMenu Add to collection… adds when song exists`);

        await openMore(page);
        trackStatus = 404;
        const postsBefore = state.hits.filter((h) => h.m === 'POST' && h.v.startsWith('/playlists')).length;
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection…' }).click();
        const msg = await page.waitForFunction(() => /isn’t in the library/.test(document.querySelector('#toast')?.textContent || '') && document.querySelector('#toast').textContent.trim(), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
        await page.waitForTimeout(200);
        const dlgOpen = await page.evaluate(() => !!document.querySelector('dialog[open]'));
        const plPosts = state.hits.filter((h) => h.m === 'POST' && h.v.startsWith('/playlists')).length - postsBefore;
        check(/isn’t in the library any more/.test(msg) && !dlgOpen && plPosts === 0, `1280px ${label} itemMenu Add to collection… catches deleted song 404 before opening picker (msg="${msg}", dlg=${dlgOpen}, posts=${plPosts})`);
        check(!state.errors.length, `1280px ${label} deleted Add to collection…: no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `1280px ${label} deleted Add to collection…: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }

    // 16. Phone picker layout at narrow/short viewports and enlarged text sizes (320x568 & 360x740 at 200%, 568x320 landscape):
    // uses phone dialog padding and full available dialog height instead of capping #pplist at 50dvh or clipping New collection.
    for (const cfg of [
      { label: '320x568-zoom200', width: 320, height: 568, zoom: 2 },
      { label: '360x740-zoom200', width: 360, height: 740, zoom: 2 },
      { label: '568x320-landscape', width: 568, height: 320, zoom: 1 },
    ]) {
      const longTrack = { ...fx.track, title: 'Journey Through Time (Extended Mix)' };
      const cols = [
        { ...fx.summary, id: 'c1', name: 'Music and notes', items: 2, updated_at: 400 },
        { ...fx.summary, id: 'c2', name: 'Weekend Chillout Mix', items: 5, updated_at: 300 },
        { ...fx.summary, id: 'c3', name: 'Late Night Drive', items: 12, updated_at: 200 },
        { ...fx.summary, id: 'c4', name: 'Hardcore Classics', items: 8, updated_at: 100 },
      ];
      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: true, tracks: [longTrack], collections: cols });
      try {
        await page.setViewportSize({ width: cfg.width, height: cfg.height });
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await fx.go(page, '/tracks');
        if (cfg.zoom > 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(cfg.zoom * 100)}%; text-size-adjust: ${Math.round(cfg.zoom * 100)}%; }` });
        await page.waitForSelector('#main .track [data-act="more"]');
        await page.locator('#main .track [data-act="more"]').first().tap();
        const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).first();
        await item.waitFor();
        await item.tap();
        await page.waitForSelector('dialog[open] #pplist [data-ppi="0"]');
        await page.waitForTimeout(150);
        if (cfg.zoom > 1) {
          const grown = await page.evaluate(() => { const h = document.querySelector('dialog[open] h2'); const high = () => { const r = document.createRange(); r.selectNodeContents(h.firstChild); return r.getClientRects()[0].height; }; const at200 = high(); const st = document.documentElement.style; st.setProperty('-webkit-text-size-adjust', '100%'); st.setProperty('text-size-adjust', '100%'); const at100 = high(); st.removeProperty('-webkit-text-size-adjust'); st.removeProperty('text-size-adjust'); return at200 / at100; });
          check(grown > 1.5, `${cfg.label}: picker text zoom applies (${grown.toFixed(2)}x)`);
        }
        const m = await page.evaluate(() => {
          const d = document.querySelector('dialog[open]');
          const dr = d.getBoundingClientRect();
          const dcs = getComputedStyle(d);
          const p = d.querySelector('#pplist');
          const pr = p.getBoundingClientRect();
          const r0El = p.querySelector('[data-ppnew]');
          const r0 = r0El.getBoundingClientRect();
          const rcs = getComputedStyle(r0El);
          const r1 = p.querySelector('[data-ppi="0"]').getBoundingClientRect();
          const cancel = d.querySelector('[data-ppclose]').getBoundingClientRect();
          return {
            wide: Math.max(document.documentElement.scrollWidth - innerWidth, d.scrollWidth - d.clientWidth),
            dlgH: Math.round(dr.height),
            dlgScrolls: d.scrollHeight > d.clientHeight + 1,
            cancelInView: cancel.bottom <= dr.bottom + 0.5 && cancel.bottom <= innerHeight + 0.5,
            dlgPad: [parseFloat(dcs.paddingLeft), parseFloat(dcs.paddingRight)],
            rowPad: [parseFloat(rcs.paddingTop), parseFloat(rcs.paddingBottom), parseFloat(rcs.paddingLeft), parseFloat(rcs.paddingRight)],
            rowGap: parseFloat(rcs.columnGap),
            pH: Math.round(pr.height),
            pScrolls: p.scrollHeight > p.clientHeight + 1,
            r0H: Math.round(r0.height),
            r1H: Math.round(r1.height),
            r0Fits: r0.top >= pr.top - 1 && r0.bottom <= pr.bottom + 1,
            r1Visible: r1.top < pr.bottom - 1,
            unused: Math.round((innerHeight - 24) - dr.height),
          };
        });
        check(m.wide <= 0 && !m.dlgScrolls && m.cancelInView, `${cfg.label}: picker dialog fits without outer scroll or horizontal overflow (${JSON.stringify(m)})`);
        check(m.dlgPad[0] === 16 && m.dlgPad[1] === 16, `${cfg.label}: picker dialog uses 16 px horizontal padding (${JSON.stringify(m.dlgPad)})`);
        check(JSON.stringify(m.rowPad) === '[10,10,12,12]' && m.rowGap === 10, `${cfg.label}: picker row uses 10x12 px padding and 10 px gap (${JSON.stringify({ rowPad: m.rowPad, rowGap: m.rowGap })})`);
        check(m.r0H >= 44 && m.r1H >= 44 && m.pH >= 52, `${cfg.label}: picker rows and list meet minimum sizes (${JSON.stringify(m)})`);
        if (cfg.label === '320x568-zoom200') {
          check(m.r0Fits && m.r1Visible, `${cfg.label}: New collection fits unclipped and first collection is visible (${JSON.stringify(m)})`);
        } else if (cfg.label === '360x740-zoom200') {
          check(!m.pScrolls || m.unused <= 8, `${cfg.label}: picker uses available dialog height instead of capping at 50dvh (${JSON.stringify(m)})`);
        } else {
          check(m.pScrolls && m.r0Fits, `${cfg.label}: landscape picker keeps New collection unclipped and scrolls list (${JSON.stringify(m)})`);
        }
        await page.screenshot({ path: path.join(SHOTS, `picker-zoom-${cfg.label}.png`) });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `${cfg.label}: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }

    // 17. Listener without `collections` capability hides Add to collection… in Select toolbar and itemMenu
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'listener',
        tracks: [fx.track, { ...fx.track, id: 2, title: 'Second Song' }],
        searchHits: [
          { kind: 'song', id: 'lib-1', track_id: 1, title: fx.track.title, subtitle: 'Sefa', keys: ['track:1'] },
          { kind: 'song', id: 'lib-2', track_id: 2, title: 'Second Song', subtitle: 'Sefa', keys: ['track:2'] },
        ],
        fixtures: {
          '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null, can: ['session', 'library', 'zone_list', 'zone_use', 'own'] } },
          '/item/album/lib-8': {
            body: {
              ...fx.itemPage('album', 'lib-8', [fx.track]),
              songs: [
                { no: 1, title: fx.track.title, artist: 'Sefa', duration_ms: 240000, track_id: 1, id: 'lib-1', versions: [] },
                { no: 2, title: 'Second Song', artist: 'Sefa', duration_ms: 240000, track_id: 2, id: 'lib-2', versions: [] },
              ],
            },
          },
        },
      });
      try {
        await fx.go(page, '/album/lib-8');
        await page.waitForSelector('#isongs [data-selstart]');
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        const hasSelPlaylist = await page.locator('.selbar [data-sel="playlist"]').count();
        check(hasSelPlaylist === 0, `1280 listener without collections: Select hides Add to collection… (count=${hasSelPlaylist})`);
        await page.click('.selbar [data-sel="cancel"]');
        await fx.go(page, '/search?q=Sefa');
        await page.waitForSelector('#sresults [data-smore="0"]');
        await page.click('#sresults [data-smore="0"]');
        await page.waitForSelector('.popover.menu:not([hidden])');
        const itemLabels = await page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts();
        check(!itemLabels.some((l) => /Add to collection|Bookmarks/i.test(l)), `1280 listener without collections: itemMenu hides Add to collection… and Bookmarks (${JSON.stringify(itemLabels)})`);
        await page.keyboard.press('Escape');
        check(!state.errors.length, `1280 listener without collections: no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `1280 listener without collections: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
