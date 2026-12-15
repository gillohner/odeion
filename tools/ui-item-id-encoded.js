// Play on Search's Top result and on an album tile asks the node for that item by its id as one
// path segment (encodeURIComponent, as the item page does): an id from a music service with `/`
// or `../` in it never becomes another node path (the browser would resolve `../` in the
// address). At 390 and 1280 px:
//   * Play on the Top result (an album) asks `/v1/item/album/<the id, encoded>`, nothing else;
//   * Play on the second album's tile in the Albums row does the same for its id;
//   * no ask goes to another `/v1/item/` path (`../` resolved), no page errors.
//   node tools/ui-item-id-encoded.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'item-id-encoded-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOP = 'x-top/../../playlists';
const TILE = 'x-tile/../../me';
const album = (id, title, exact) => ({ kind: 'album', id, title, subtitle: 'Sefa', keys: [], also: [], exact, sources: ['library'] });

(async () => {
  const browser = await chromium.launch();
  for (const w of [390, 1280]) {
    const at = `${w}px`;
    const run = await fx.create(browser, w, { ...(w < 600 ? { mobile: true, touch: true } : {}), searchHits: [album(TOP, 'Journey', true), album(TILE, 'Journey Two', false)] });
    const { page, state } = run;
    await fx.go(page, `/search?q=${encodeURIComponent('Journey')}`);
    await page.waitForSelector('#stop [data-splaytop]', { timeout: 6000 }); await sleep(300);
    const itemAsks = () => state.hits.filter((h) => h.m === 'GET' && !['/search', '/info', '/me', '/zones', '/outputs', '/sources', '/presence', '/me/prefs', '/play-order', '/playlists', '/smart', '/pubky', '/favourites', '/bookmarks'].includes(h.v)).map((h) => h.v);
    const before = itemAsks().length;
    await page.click('#stop [data-splaytop]'); await sleep(700);
    const top = itemAsks().slice(before);
    check(top.includes(`/item/album/${encodeURIComponent(TOP)}`), `${at}: Play on the Top result asks for its id as one segment (${JSON.stringify(top)})`);
    const tile = page.locator('[data-skind="album"] [data-tileplay]').nth(1);
    const hasTile = await tile.count();
    check(hasTile > 0, `${at}: the Albums row shows the second album's tile`);
    if (hasTile) {
      const mark = itemAsks().length;
      await tile.click({ force: true }); await sleep(700);
      const asked = itemAsks().slice(mark);
      check(asked.includes(`/item/album/${encodeURIComponent(TILE)}`), `${at}: Play on its tile asks for its id as one segment (${JSON.stringify(asked)})`);
    }
    await page.screenshot({ path: path.join(SHOTS, `search-${w}.png`) });
    const resolved = itemAsks().filter((v) => v.startsWith('/item/') && !v.startsWith('/item/album/'));
    check(!resolved.length, `${at}: no ask went to another /v1/item/ path (${JSON.stringify(resolved)})`);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
    await run.context.close();
  }
  await browser.close();
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('item ids stay one path segment');
})();
