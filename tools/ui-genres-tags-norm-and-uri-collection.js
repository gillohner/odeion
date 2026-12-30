// Checks two improvements:
// 1. Library › Genres ("Your Pubky tags"): normalizes and deduplicates tag chips via cleanTag
//    (counting distinct URIs per normalized label), opens normalized /tag/<label>, and guides
//    to "⋯ › Tag… on a song, album or artist, or + Tag… on a collection page." when empty.
// 2. uriMenu ("Add to collection… › New collection" on Discover/external URIs): routes through
//    createCollectionWith so the confirmation toast shows the node's saved summary name.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-genres-tags-norm-and-uri-collection.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const shots = path.resolve(process.argv[3] || '/tmp/genres-tags-norm-uri-collection-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) return v;
    await sleep(40);
  }
};

const EXT_SONG = 'https://tidal.com/track/424242';
const TAGS_MIXED = {
  body: {
    tags: [
      { uri: 'track:1', label: 'Ambient', created_at: 1, synced: true, pending: false },
      { uri: 'track:1', label: '#ambient', created_at: 2, synced: true, pending: false },
      { uri: 'track:2', label: 'ambient', created_at: 3, synced: true, pending: false },
      { uri: 'album:7', label: ' #Chill ', created_at: 4, synced: false, pending: false },
      { uri: 'track:1', label: '   ', created_at: 5, synced: true, pending: false },
    ],
  },
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768, 360]) {
      const mobile = w < 600;

      // 1. /genres: mixed-case / #-prefixed tags deduplicate via cleanTag and open normalized /tag/<label>
      {
        const what = `${w} genres-norm`;
        const { page, context, state } = await fx.create(browser, w, {
          mobile,
          fixtures: {
            '/library/genres': { body: [{ id: 1, name: 'Ambient', albums: 1, tracks: 2 }] },
            '/tags': TAGS_MIXED,
            '/home/tag': { body: { tag: 'ambient', tags: [], items: [] } },
          },
        });
        try {
          await fx.go(page, '/genres');
          const chips = await until(async () => {
            const list = await page.$$eval('#mytags [data-mytag]', (els) => els.map((e) => ({
              label: e.dataset.mytag,
              name: (e.querySelector('.ptag-l')?.textContent || '').trim(),
              count: (e.querySelector('.ptag-n')?.textContent || '').trim(),
            })));
            return list.length ? list : null;
          });
          check(Array.isArray(chips) && chips.length === 2, `${what}: only 2 normalized chips shown (${JSON.stringify(chips)})`);
          check(chips?.[0]?.label === 'ambient' && chips?.[0]?.name === 'ambient' && chips?.[0]?.count === '2', `${what}: ambient deduplicated across cases/# and same URI (${JSON.stringify(chips?.[0])})`);
          check(chips?.[1]?.label === 'chill' && chips?.[1]?.name === 'chill' && chips?.[1]?.count === '1', `${what}: #Chill normalized to chill (${JSON.stringify(chips?.[1])})`);
          if (w === 1280 || w === 360) await page.screenshot({ path: path.join(shots, `genres-norm-${w}.png`), fullPage: true });
          await page.locator('#mytags [data-mytag="ambient"]').click();
          const onTag = await until(() => page.evaluate(() => location.pathname === '/tag/ambient'));
          check(!!onTag, `${what}: clicking normalized chip opens /tag/ambient`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); }
        finally { await context.close(); }
      }

      // 2. /genres empty tags: guides to ⋯ › Tag… and + Tag… on a collection page
      {
        const what = `${w} genres-empty`;
        const { page, context, state } = await fx.create(browser, w, {
          mobile,
          fixtures: {
            '/library/genres': { body: [{ id: 1, name: 'Ambient', albums: 1, tracks: 2 }] },
            '/tags': { body: { tags: [] } },
          },
        });
        try {
          await fx.go(page, '/genres');
          const txt = await until(() => page.evaluate(() => document.querySelector('#mytags')?.innerText?.replace(/\s+/g, ' ').trim() || null));
          check(/No tags yet\./.test(txt || '') && /⋯ › Tag…/.test(txt || '') && /\+ Tag… on a collection page/.test(txt || ''), `${what}: empty guidance points to ⋯ › Tag… and + Tag… (${JSON.stringify(txt)})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); }
        finally { await context.close(); }
      }

      // 3. uriMenu (Bookmarks > From other services ⋯ › Add to collection… › New collection) uses createCollectionWith summary name
      {
        const what = `${w} urimenu-newcol`;
        let cols = [{ ...fx.summary }];
        const posts = [];
        const { page, context, state } = await fx.create(browser, w, {
          mobile,
          fixtures: {
            '/favourites': { body: { uris: [EXT_SONG], albums: [], artists: [], tracks: [], other: [EXT_SONG], homeserver: { connected: true, lost: false, pending: 0, stale: false } } },
            '/bookmarks': { body: { uris: [EXT_SONG], albums: [], artists: [], tracks: [], other: [EXT_SONG], homeserver: { connected: true, lost: false, pending: 0, stale: false } } },
            '/discover/describe': { body: [{ uri: EXT_SONG, page: EXT_SONG, kind: 'track', title: 'Horizon', artist: 'Kiasmos', site: 'tidal.com', playable: 'tidal:track:424242', also_on: [] }] },
          },
        });
        await context.route('**/v1/playlists**', async (r) => {
          const url = new URL(r.request().url());
          if (url.pathname !== '/v1/playlists') return r.continue();
          if (r.request().method() === 'POST') {
            const b = JSON.parse(r.request().postData() || '{}');
            posts.push(b);
            const summary = { ...fx.summary, id: 'c-uri-1', name: `${b.name} (saved)`, items: 1, tracks_only: true };
            cols = [summary, ...cols];
            return r.fulfill({ json: { summary, playlist: { ...summary, items: (b.uris || []).map((u) => ({ uri: u })) }, tracks: [], entries: [], local_tracks: [] } });
          }
          return r.fulfill({ json: cols });
        });
        try {
          await fx.go(page, '/bookmarks');
          const more = await until(() => page.locator('#favother [data-dmore]').first().isVisible().then((ok) => (ok ? true : null)));
          check(!!more, `${what}: Bookmarks other row ⋯ appeared`);
          await page.locator('#favother [data-dmore]').first().click();
          const addCol = page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to collection' });
          await addCol.waitFor({ state: 'visible', timeout: 4000 });
          await addCol.click();
          await page.locator('dialog[open] #ppq').waitFor({ state: 'visible', timeout: 4000 });
          await page.locator('dialog[open] #ppq').fill('Night Drive');
          await page.locator('dialog[open] [data-ppnew]').click();
          const toastText = await until(() => page.evaluate(() => {
            const t = document.querySelector('#toast')?.textContent?.trim() || '';
            return t.includes('Created') ? t : null;
          }));
          check(posts.length === 1 && posts[0].name === 'Night Drive' && JSON.stringify(posts[0].uris) === JSON.stringify([EXT_SONG]), `${what}: POST /playlists received name and uri (${JSON.stringify(posts)})`);
          check(/Created “Night Drive \(saved\)”/.test(toastText || ''), `${what}: toast uses saved summary name from createCollectionWith (${JSON.stringify(toastText)})`);
          if (w === 1280 || w === 360) await page.screenshot({ path: path.join(shots, `urimenu-toast-${w}.png`), fullPage: true });
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); }
        finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
