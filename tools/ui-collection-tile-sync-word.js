// A collection that isn't on the homeserver yet says so on its Collections tile as "not synced yet",
// the word its page uses ("saved to your homeserver on the next sync"), not a bare "waiting" that
// didn't say for what. Only when there is a homeserver to sync with: the owner signed in with Pubky,
// or a listener (theirs is their own). Whole on the tile at desktop, tablet and phone widths.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-collection-tile-sync-word.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/collection-tile-sync-word-shots');
fs.mkdirSync(shots, { recursive: true });
const KEY = 'o1234567890abcdefghijklmnopqrstuvwxyz1234567890abcde'.slice(0, 52);
const pl = (id, name, items, synced, extra = {}) => ({ id, name, items, covers: [], visibility: 'private', synced, layout: 'list', tracks_only: false, created_at: 1, updated_at: 10, ...extra });
const cols = [pl('u1', 'Not there yet', 3, false), pl('s1', 'On the homeserver', 2, true), pl('d1', 'With notes', 1, false, { description: 'Notes here' })];
let ok = 0; let failed = 0;
const check = (cond, what) => { if (cond) ok++; else { failed++; console.error('FAIL', what); } };
const tiles = (page) => page.$$eval('#pllist [data-pl]', (ts) => Object.fromEntries(ts.map((t) => {
  const a = t.querySelector('.a');
  return [t.dataset.pl, { sub: a.textContent.trim(), aria: t.getAttribute('aria-label') || '', whole: a.scrollWidth <= a.clientWidth + 1 }];
})));
const timed = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms))]);
(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [1024, false], [768, false], [412, true], [360, true]]) {
      for (const who of ['owner signed in', 'owner signed out', 'listener']) {
        const at = `${width}px ${who}`;
        const listener = who === 'listener';
        const fixtures = {
          '/shared/following': { body: [] },
          ...(listener ? { '/me/homeserver': { body: { connected: true, lost: false, pending: 0, stale: false } } } : {}),
        };
        const { page, context, state } = await fx.create(browser, width, { mobile, role: listener ? 'listener' : 'owner', collections: cols, fixtures });
        try {
          await context.route('**/v1/pubky', (r) => r.fulfill({ json: { user: who === 'owner signed out' ? null : KEY, sync: { running: false } } }));
          await fx.go(page, '/playlists');
          await timed(page.locator('#pllist [data-pl="u1"]').waitFor(), 15000, `${at}: #pllist tile u1`);
          if (who !== 'owner signed out') await timed(page.locator('#pllist [data-pl="u1"] .a', { hasText: 'not synced yet' }).waitFor(), 15000, `${at}: "not synced yet" on tile u1`);
          else await page.waitForTimeout(300);
          const t = await tiles(page);
          const said = who !== 'owner signed out';
          check(!Object.values(t).some((x) => /waiting/.test(x.sub) || /waiting/.test(x.aria)), `${at}: no tile says "waiting" (${JSON.stringify(t)})`);
          if (said) {
            check(t.u1.sub === '3 items · not synced yet', `${at}: unsynced tile reads "3 items · not synced yet" (${t.u1.sub})`);
            check(t.u1.aria.includes('not synced yet'), `${at}: its name for screen readers says it too (${t.u1.aria})`);
            check(t.u1.whole, `${at}: the line fits the tile, not cut off`);
            check(/^1 item · not synced yet · Notes here$/.test(t.d1.sub), `${at}: before the description (${t.d1.sub})`);
          } else {
            check(t.u1.sub === '3 items' && t.d1.sub === '1 item · Notes here', `${at}: nothing to sync with, nothing said (${t.u1.sub} / ${t.d1.sub})`);
          }
          check(t.s1.sub === '2 items', `${at}: a synced collection says only its size (${t.s1.sub})`);
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          check(over <= 0, `${at}: no horizontal overflow (${over})`);
          check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
          await page.screenshot({ path: path.join(shots, `${width}-${who.replace(/ /g, '-')}.png`) });
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  if (failed) { console.error(`ui-collection-tile-sync-word: ${failed} FAIL, ${ok} ok`); process.exit(1); }
  console.log(`ui-collection-tile-sync-word: ${ok} ok`);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
