// In phone mode the page is served by the phone itself (http://127.0.0.1:<port>, its /v1 only with the
// app's key), so a menu's Copy link gave a link to this phone's page that opens nowhere else. A song's,
// album's and collection's ⋯, a Bookmarks song row's ⋯ and a Bookmarks service song's ⋯ offered it all the same.
// Now phone mode has no Copy link for its own pages (a public collection keeps Copy Pubky link, a card
// row its web page's Copy link); a node's page keeps them all, and they copy the node's address.
// A public collection's Pubky link has one place, the Share button's menu: its ⋯ listed Copy Pubky link too,
// beside the node page's Copy link with the same icon (the same job twice to a person).
// At 360 px (browser and the Android app) and 412 px in phone mode, and 360, 768, 1024 and 1280 px on a node.
//   node tools/ui-phone-mode-copy-link.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-mode-copy-link-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const KEY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const TIDAL_TRACK = 'https://tidal.com/browse/track/9911';
const DESCR = [{ uri: TIDAL_TRACK, page: TIDAL_TRACK, title: 'Midnight Drift', artist: 'Orbital', site: 'tidal.com', playable: 'tidal:track:9911', also_on: [], kind: 'track' }];
// What phone mode's GET /v1/info says (crates/pm-offline/src/phone/mod.rs `info`, CAPABILITIES)
const PHONE_CAPS = ['search', 'items', 'sources', 'radio', 'podcasts', 'bookmarks', 'collections', 'tags', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'collection-undo'];
const phoneInfo = { id: null, name: 'This phone', api: 'v1', mode: 'phone', capabilities: PHONE_CAPS, offline: false, sync_pending: 0, sync_error: null, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } };
const pubCollection = { ...fx.detail, summary: { ...fx.summary, visibility: 'public', synced: true } };

const OPEN = '.popover.menu:not([hidden])';
const labels = (page) => page.$$eval(`${OPEN} .pop-item`, (els) => els.map((e) => e.textContent.trim()));
const close = async (page) => { await page.keyboard.press('Escape'); await page.waitForSelector(OPEN, { state: 'detached', timeout: 3000 }).catch(() => {}); await page.waitForTimeout(150); };
const openMenu = async (page, sel) => {
  await page.locator(sel).first().waitFor({ timeout: 10000 });
  await page.locator(sel).first().click();
  await page.waitForSelector(`${OPEN} .pop-item`, { timeout: 5000 });
  await page.waitForTimeout(150);
  return labels(page);
};

async function run(browser, width, { phoneMode, android }) {
  const tag = `${width}${android ? '-android' : ''}${phoneMode ? '-phonemode' : '-node'}`;
  const phone = width < 600;
  const { page, context, state } = await fx.create(browser, width, {
    mobile: phone, touch: phone, collections: [{ ...fx.summary, visibility: 'public' }],
    fixtures: {
      // (phone mode's GET /v1/me: role, zones and the person's Pubky key, as `me` answers)
      ...(phoneMode ? { '/info': { body: phoneInfo }, '/me': { body: { role: 'owner', zones: [], pubky: KEY } } } : {}),
      '/pubky': { body: { user: KEY, unsynced: 0, needs_resign: false, sync: null } },
      '/playlists/c1': { body: pubCollection },
      '/favourites': { body: { uris: [fx.SONG, TIDAL_TRACK], albums: [], artists: [], tracks: [fx.track], other: [TIDAL_TRACK], homeserver: { connected: true, lost: false, pending: 0, stale: false } } },
      '/discover/describe': { body: DESCR },
    },
  });
  await context.addInitScript(() => { try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__copied = t; } } }); } catch { /* read-only */ } });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
  try {
    // 1. A song's page: its ⋯
    await fx.go(page, '/song/lib-1');
    const song = await openMenu(page, '#imore');
    if (phoneMode) await page.screenshot({ path: path.join(SHOTS, `song-menu-${tag}.png`) });
    await close(page);
    // 3. A public collection's ⋯ (signed in: its Pubky link is under Share, not in ⋯)
    await fx.go(page, '/playlist/c1');
    await page.waitForFunction(() => window.state ? !!state.pubkyUser : true, null, { timeout: 10000 }).catch(() => {});
    const col = await openMenu(page, '#plmore');
    await page.screenshot({ path: path.join(SHOTS, `collection-menu-${tag}.png`) });
    await close(page);
    const share = await openMenu(page, '#plshare');
    await page.screenshot({ path: path.join(SHOTS, `collection-share-${tag}.png`) });
    await page.evaluate(() => { window.__copied = ''; });
    await page.locator(`${OPEN} .pop-item`, { hasText: 'Copy Pubky link' }).click({ timeout: 5000 }).catch(() => {});
    const pubCopied = await page.waitForFunction(() => window.__copied, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
    await close(page);
    // 4. Bookmarks › a song row's ⋯ (trackMenu) and a service song's ⋯
    await fx.go(page, '/favourites');
    const row = await openMenu(page, '#main .track [data-act="more"]');
    await close(page);
    const fav = await openMenu(page, '#favother [data-dmore="0"]');
    await close(page);
    // 5. The collection's link row (a web page): its ⋯ keeps the page's own Copy link
    await fx.go(page, '/playlist/c1');
    const card = await openMenu(page, '#plsongs [data-cmore]');
    await close(page);

    const all = { song, row, col, fav };
    const sizes = Object.fromEntries(Object.entries(all).map(([k, l]) => [k, l.length]));
    if (phoneMode) {
      for (const [k, l] of Object.entries(all)) check(!l.includes('Copy link'), `${tag}: ${k} ⋯ has no Copy link to this phone's page (${l.join(' · ')})`);
      check(song.includes('Add to collection…') && row.includes('Play next') && col.includes('Rename…') && fav.includes('Add to collection…'), `${tag}: the menus keep their other items (${JSON.stringify(sizes)})`);
    } else {
      for (const [k, l] of Object.entries(all)) check(l.includes('Copy link'), `${tag}: ${k} ⋯ keeps Copy link on a node (${l.join(' · ')})`);
      // The song page's Copy link copies the node's address for it
      await fx.go(page, '/song/lib-1');
      await openMenu(page, '#imore');
      await page.locator(`${OPEN} .pop-item`, { hasText: 'Copy link' }).click();
      const copied = await page.waitForFunction(() => window.__copied, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
      check(copied === 'http://odeion-fixture.test/song/lib-1', `${tag}: Copy link copies the node's page (${copied})`);
    }
    check(card.includes('Copy link'), `${tag}: a web page row's ⋯ keeps its page's Copy link (${card.join(' · ')})`);
    check(!col.includes('Copy Pubky link') && col.filter((l) => /^Copy .*link$/.test(l)).length <= 1, `${tag}: a public collection's ⋯ has no Copy Pubky link, at most one copy item (${col.join(' · ')})`);
    check(share.includes('Copy Pubky link') && share.includes('Make private'), `${tag}: Share's menu has Copy Pubky link (${share.join(' · ')})`);
    check(pubCopied === `pubky://${KEY}/pub/social/v1/posts/c1`, `${tag}: Share › Copy Pubky link copies the collection's pubky:// link (${pubCopied})`);
    check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await run(browser, 360, { phoneMode: true, android: false });
    await run(browser, 360, { phoneMode: true, android: true });
    await run(browser, 412, { phoneMode: true, android: true });
    await run(browser, 360, { phoneMode: false, android: false });
    await run(browser, 768, { phoneMode: false, android: false });
    await run(browser, 1024, { phoneMode: false, android: false });
    await run(browser, 1280, { phoneMode: false, android: false });
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
