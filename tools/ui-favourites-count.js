// Favourites' count line names only what you have, in the order of the page's sections.
// Before, it always read "N albums · N songs · N artists": "0 albums · 1 song · 0 artists" for one
// hearted song, in a different order from the sections below it (Albums, Artists, Songs), and the
// "From other services" items were not counted at all, so a page holding only those read
// "0 albums · 0 songs · 0 artists" above them. Now: "1 song"; "1 album · 2 artists · 3 songs";
// "2 from other services"; and an empty page shows no count (its empty state says it).
// A page of one kind only has no section heading under that count (as a tag page): before, one bookmarked
// song read "Bookmarks · 1 song" and then "Songs" over it. Two or more songs keep Select, at the head's end.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-favourites-count.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/favourites-count-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

const album = { id: 7, title: 'Journey', album_artist: 'Sefa', year: 2020 };
const song = (id) => ({ ...fx.track, id, title: `Song ${id}` });
const OTHER = ['https://audius.co/sefa/one', 'https://archive.org/details/two'];
const fav = (o) => ({ uris: [], albums: [], artists: [], tracks: [], other: [], ...o });
const cases = [
  { name: 'one-song', f: fav({ tracks: [song(1)] }), want: '1 song', heads: [] },
  { name: 'two-songs', f: fav({ tracks: [song(1), song(2)] }), want: '2 songs', heads: [] },
  { name: 'albums-only', f: fav({ albums: [album] }), want: '1 album', heads: [] },
  { name: 'all-kinds', f: fav({ albums: [album], artists: [{ id: 11, name: 'Sefa' }, { id: 22, name: 'Dr. Peacock' }], tracks: [song(1), song(2), song(3)] }), want: '1 album · 2 artists · 3 songs', heads: ['Albums', 'Artists', 'Songs'] },
  { name: 'albums-and-songs', f: fav({ albums: [album], tracks: [song(1)] }), want: '1 album · 1 song', heads: ['Albums', 'Songs'] },
  { name: 'other-only', f: fav({ other: OTHER }), want: '2 from other services', heads: [] },
  { name: 'songs-and-other', f: fav({ tracks: [song(1)], other: OTHER.slice(0, 1) }), want: '1 song · 1 from other services', heads: ['Songs', 'From other services'] },
  { name: 'empty', f: fav({}), want: null, heads: [] },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 1024, 768]) {
      for (const c of cases) {
        const described = c.f.other.map((u, i) => ({ uri: u, page: u, title: `Other ${i + 1}`, site: new URL(u).hostname, also_on: [], kind: 'track' }));
        const { page, context, state } = await fx.create(browser, w, { fixtures: { '/favourites': { body: c.f }, '/discover/describe': { body: described } } });
        try {
          await fx.go(page, '/favourites');
          await page.waitForFunction(() => /Bookmarks/.test((document.querySelector('#main .page-head h2') || {}).textContent || ''));
          if (c.f.other.length) await page.waitForSelector('#favother .list-row');
          const got = await page.evaluate(() => {
            const n = document.querySelector('#main .page-head h2 .count');
            return { count: n ? n.textContent : null, heads: [...document.querySelectorAll('#main .section-head h3')].map((h) => h.textContent), empty: !!document.querySelector('#main .empty') };
          });
          check(got.count === c.want, `${w} ${c.name}: count ${JSON.stringify(got.count)} (want ${JSON.stringify(c.want)})`);
          check(JSON.stringify(got.heads) === JSON.stringify(c.heads), `${w} ${c.name}: sections ${got.heads.join(', ') || 'none'} in the count's order`);
          check(!/\b0 (albums|songs|artists)\b/.test(got.count || ''), `${w} ${c.name}: no "0 …" in the count`);
          if (c.name === 'empty') check(got.empty, `${w} empty: the empty state says there is nothing yet`);
          if (c.name === 'one-song') check(await page.evaluate(() => !document.querySelector('#favsongs > .section-head')), `${w} one-song: no empty head over the one song (Select has nothing to pick)`);
          if (c.name === 'two-songs' || c.name === 'all-kinds') {
            const sel = await page.evaluate(() => {
              const b = document.querySelector('#favsongs > .section-head > [data-selstart]');
              const sec = document.querySelector('#favsongs');
              if (!b || !sec) return null;
              const r = b.getBoundingClientRect(); const s = sec.getBoundingClientRect();
              return { shown: getComputedStyle(b).visibility === 'visible' && r.width > 0, gap: Math.round(s.right - r.right) };
            });
            check(!!sel && sel.shown && Math.abs(sel.gap) <= 2, `${w} ${c.name}: Select is there, at the end of the songs' head (${JSON.stringify(sel)})`);
          }
          await fx.cleanCopy(page);
          check(!state.errors.length, `${w} ${c.name}: no page errors ${state.errors.join('; ')}`);
          await page.screenshot({ path: path.join(shots, `favourites-${c.name}-${w}.png`) });
        } catch (e) { failed++; console.log(`FAIL ${w} ${c.name}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
    // Two songs, Select on, one taken out. Elsewhere, the page drawn again by a library change: the other's tick and
    // the bar stay, as in a collection. By the bar's Remove: Select ends, and no empty head is left over the one song
    for (const by of ['elsewhere', 'by the bar']) {
      let left = [song(1), song(2)]; let socket = null;
      const at = `1280 two songs, one removed ${by}`;
      const { page, context, state } = await fx.create(browser, 1280, {});
      try {
        await context.route('**/v1/favourites*', (r) => {
          if (r.request().method() === 'DELETE') left = [song(2)];
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(r.request().method() === 'DELETE' ? { ok: true } : fav({ tracks: left })) });
        });
        await context.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
        await fx.go(page, '/favourites');
        await page.click('#favsongs [data-selstart]', { timeout: 5000 });
        await page.click(`#favsongs .selbox input[data-k="${by === 'elsewhere' ? 1 : 0}"]`, { timeout: 5000 });
        if (by === 'elsewhere') { left = [song(2)]; socket.send(JSON.stringify({ type: 'library_changed' })); }
        else await page.click('.selbar [data-sel="remove"]', { timeout: 5000 });
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track').length === 1, null, { timeout: 5000 });
        await page.waitForTimeout(400);
        const got = await page.evaluate(() => ({
          bar: document.querySelector('.selbar .selcount')?.textContent.trim() || null,
          ticked: document.querySelectorAll('#favsongs .selbox input:checked').length,
          pressed: document.querySelector('#favsongs [data-selstart]')?.getAttribute('aria-pressed') || null,
          head: !!document.querySelector('#favsongs > .section-head'),
        }));
        if (by === 'elsewhere') check(got.bar === '1 song selected' && got.ticked === 1 && got.pressed === 'true', `${at}: the other stays ticked, with the bar and Select (${JSON.stringify(got)})`);
        else check(!got.bar && !got.ticked && !got.head, `${at}: Select ended, no empty head left (${JSON.stringify(got)})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join('; ')}`);
      } catch (e) { failed++; console.log(`FAIL ${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // From other services: Add to collection… and Remove from Bookmarks in ⋯, keeping keyboard focus
    {
      let otherFavs = [...OTHER];
      let addedBody = null;
      const { page, context, state } = await fx.create(browser, 1280, { collections: [fx.summary] });
      try {
        await context.route('**/v1/favourites*', async (r) => {
          const req = r.request();
          if (req.method() === 'DELETE') {
            const u = new URL(req.url()).searchParams.get('uri');
            otherFavs = otherFavs.filter((x) => x !== u);
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uris: otherFavs, tracks: [], albums: [], artists: [], other: otherFavs }) });
        });
        await context.route('**/v1/discover/describe', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(otherFavs.map((u, i) => ({ uri: u, page: u, title: `Other ${i + 1}`, site: new URL(u).hostname, also_on: [], kind: 'track' }))),
        }));
        await context.route('**/v1/playlists/c1/items', (r) => {
          addedBody = JSON.parse(r.request().postData() || '{}');
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fx.detail) });
        });
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore]');
        await page.focus('#favother [data-dmore]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        const labels = await page.$$eval('.popover.menu .pop-item', (bs) => bs.map((b) => b.textContent.trim()));
        check(labels.includes('Add to collection…') && labels.includes('Remove from Bookmarks'), `1280 other ⋯ offers Add to collection… and Remove from Bookmarks (${labels.join(', ')})`);
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection…' }).click();
        await page.waitForSelector('dialog[open] [data-ppi]');
        await page.locator('dialog[open] [data-ppi]').first().click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(!!addedBody && Array.isArray(addedBody.uris) && addedBody.uris[0] === OTHER[0], `1280 other ⋯ Add to collection… adds ${OTHER[0]} (${JSON.stringify(addedBody)})`);
        const pickMenu = async (label) => {
          const i = await page.$$eval('.popover.menu .pop-item', (bs, want) => bs.findIndex((b) => b.textContent.trim() === want), label);
          for (let k = 0; k < i; k++) await page.keyboard.press('ArrowDown');
          await page.keyboard.press('Enter');
        };
        await page.focus('#favother [data-dmore]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        await pickMenu('Remove from Bookmarks');
        await page.waitForFunction(() => document.querySelectorAll('#favother [data-ditem]').length === 1);
        await new Promise((r) => setTimeout(r, 150));
        const remFocus1 = await page.evaluate(() => !!document.activeElement && document.activeElement.matches('#favother [data-dmore]'));
        check(remFocus1, '1280 other ⋯ Remove from Bookmarks keeps keyboard focus on the remaining row');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        await pickMenu('Remove from Bookmarks');
        await page.waitForSelector('#main .empty .btn');
        const remFocus2 = await page.evaluate(() => !!document.activeElement && document.activeElement.matches('#main .empty .btn'));
        check(remFocus2, '1280 other ⋯ Remove last bookmark moves focus to the empty-state button');
        check(!state.errors.length, `1280 other actions: no page errors ${state.errors.join('; ')}`);
      } catch (e) { failed++; console.log(`FAIL 1280 other actions: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Removing the last From other services bookmark while an album bookmark remains focuses the album tile
    {
      let otherFavs = [OTHER[0]];
      const { page, context, state } = await fx.create(browser, 1280, {});
      try {
        await context.route('**/v1/favourites*', async (r) => {
          if (r.request().method() === 'DELETE') {
            otherFavs = [];
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uris: otherFavs, tracks: [], albums: [album], artists: [], other: otherFavs }) });
        });
        await context.route('**/v1/discover/describe', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(otherFavs.map((u, i) => ({ uri: u, page: u, title: `Other ${i + 1}`, site: new URL(u).hostname, also_on: [], kind: 'track' }))),
        }));
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dmore]');
        await page.focus('#favother [data-dmore]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        const i = await page.$$eval('.popover.menu .pop-item', (bs) => bs.findIndex((b) => b.textContent.trim() === 'Remove from Bookmarks'));
        for (let k = 0; k < i; k++) await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('#favothersec'));
        const albFocus = await page.evaluate(() => !!document.activeElement && document.activeElement.matches('#favalbums [data-album]'));
        check(albFocus, '1280 other ⋯ Remove last bookmark with album left moves focus to #favalbums [data-album]');
        check(!state.errors.length, `1280 other + album focus: no page errors ${state.errors.join('; ')}`);
      } catch (e) { failed++; console.log(`FAIL 1280 other + album focus: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Phone (360 px): 1,000+ other-service bookmarks format with fmtCount ("1,000 from other services")
    {
      const manyOther = Array.from({ length: 1000 }, (_, i) => `https://audius.co/sefa/track-${i + 1}`);
      const { page, context, state } = await fx.create(browser, 360, {
        mobile: true,
        fixtures: {
          '/favourites': { body: fav({ other: manyOther }) },
        },
      });
      await page.route('**/v1/discover/describe', (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        const reqUris = body.uris || [];
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(reqUris.map((u, i) => ({
            uri: u,
            page: u,
            title: body.cached_only ? null : `Other ${i + 1}`,
            site: 'audius.co',
            also_on: [],
            kind: 'track',
          }))),
        });
      });
      try {
        await fx.go(page, '/favourites');
        await page.waitForFunction(() => /Bookmarks/.test((document.querySelector('#main .page-head h2') || {}).textContent || '') && document.querySelectorAll('#favother .list-row').length === 1000, null, { timeout: 10000 });
        const count = await page.evaluate(() => document.querySelector('#main .page-head h2 .count')?.textContent || null);
        check(count === '1,000 from other services', `360 phone 1000-other: count ${JSON.stringify(count)} (want "1,000 from other services")`);
        check(!state.errors.length, `360 phone 1000-other: no page errors ${state.errors.join('; ')}`);
      } catch (e) { failed++; console.log(`FAIL 360 phone 1000-other: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
