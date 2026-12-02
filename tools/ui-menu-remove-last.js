// What takes a thing out ends its ⋯ menu. Queue's own ⋯ ends with Clear queue and a homeserver
// file's ⋯ with Delete from my homeserver. A song's ⋯ had Remove
// from library in the middle instead: after Edit tags…, before Which song is this?… / Wrong
// match?…, Copy link and Copy to my homeserver (on Songs, on an album page, in search, on its page).
// A collection's ⋯ had Delete collection… before Copy link. Now each is its menu's last item.
// Checked at 360 and 412 px (phone, its menus are a sheet) and 1280 px: a matched and an unmatched
// song's ⋯ on Songs, a song row's ⋯ on an album page, and a collection's ⋯ (at 1280 px Delete is
// beside Play, not in that menu).
// Real candidate assets, isolated API fixtures; no node or network.
//   node tools/ui-menu-remove-last.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'menu-remove-last-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const KEY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const matched = { ...fx.track, canonical: [{ kind: 'recording', mbid: fx.track.mbid }] };
const unmatched = { ...fx.track, id: 2, title: 'Not matched yet', mbid: null, canonical_uri: null, canonical: [] };
// Signed in to Pubky: Copy to my homeserver is offered too (it was below Remove from library)
const fixtures = { '/pubky': { body: { user: 'pubky' + KEY, unsynced: 0, needs_resign: false, sync: null } } };

const OPEN = '.popover.menu:not([hidden])';
const labels = (page) => page.evaluate((sel) => [...document.querySelectorAll(`${sel} .pop-item`)].map((b) => b.textContent.trim()), OPEN);
const close = async (page) => { await page.keyboard.press('Escape'); await page.waitForSelector(OPEN, { state: 'detached', timeout: 2000 }).catch(() => {}); await page.waitForTimeout(150); };
const openMenu = async (page, sel) => { await page.click(sel, { force: true }); await page.waitForSelector(`${OPEN} .pop-item`); await page.waitForTimeout(100); return labels(page); };
const last = (l) => l[l.length - 1];

async function run(browser, w) {
  const { page, state } = await fx.create(browser, w, { tracks: [matched, unmatched], fixtures, ...(w < 600 ? { mobile: true } : {}) });
  try {
    // 1. Songs: a matched song's ⋯
    await fx.go(page, '/tracks');
    await page.waitForSelector('#tracklist .track');
    await page.waitForFunction(() => window.state ? !!state.pubkyUser : true).catch(() => {});
    const a = await openMenu(page, '#tracklist .track:first-child [data-act="more"]');
    await page.screenshot({ path: path.join(SHOTS, `songs-matched-${w}.png`) });
    check(a.includes('Copy link') && a.includes('Wrong match?…'), `${w}: Songs, matched song: the menu has Wrong match?… and Copy link (${a.join(' · ')})`);
    check(last(a) === 'Remove from library', `${w}: Songs, matched song: Remove from library is the last item (${a.join(' · ')})`);
    check(a.filter((l) => l === 'Remove from library').length === 1, `${w}: Songs, matched song: Remove from library once`);
    check(a.indexOf('Edit tags…') >= 0 && a.indexOf('Edit tags…') < a.indexOf('Copy link'), `${w}: Songs, matched song: Edit tags… keeps its place before Copy link`);
    await close(page);

    // 2. Songs: a song not matched yet (Which song is this?… was below Remove)
    const b = await openMenu(page, '#tracklist .track:nth-child(2) [data-act="more"]');
    check(b.includes('Which song is this?…'), `${w}: Songs, unmatched song: Which song is this?… offered (${b.join(' · ')})`);
    check(last(b) === 'Remove from library', `${w}: Songs, unmatched song: Remove from library is the last item (${b.join(' · ')})`);
    await close(page);

    // 3. An album page: a song row's ⋯ (itemMenu)
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#isongs [data-smore="0"]');
    const c = await openMenu(page, '#isongs [data-smore="0"]');
    if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `album-row-${w}.png`) });
    check(c.includes('Copy link') && c.includes('Edit tags…'), `${w}: album row: the menu has Edit tags… and Copy link (${c.join(' · ')})`);
    check(last(c) === 'Remove from library', `${w}: album row: Remove from library is the last item (${c.join(' · ')})`);
    await close(page);

    // 4. A collection's ⋯: Delete collection… last (a phone, or a desktop narrower than the
    // collection head's Delete); at 1280 px Delete is beside Play and not in the menu
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plmore');
    const pldel = await page.evaluate(() => { const d = document.querySelector('#pldel'); return !!(d && d.getClientRects().length); });
    const d = await openMenu(page, '#plmore');
    if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `collection-${w}.png`) });
    if (pldel) check(!d.includes('Delete collection…'), `${w}: collection: Delete is beside Play, not in the ⋯ (${d.join(' · ')})`);
    else {
      check(d.includes('Copy link') && d.includes('Rename…'), `${w}: collection: the ⋯ has Rename… and Copy link (${d.join(' · ')})`);
      check(last(d) === 'Delete collection…', `${w}: collection: Delete collection… is the last item (${d.join(' · ')})`);
    }
    if (w < 600) check(!pldel, `${w}: collection: a phone's Delete is in the ⋯`);
    await close(page);

    check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
  } finally { await page.context().close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      try { await run(browser, w); } catch (e) { failed++; console.log(`FAIL ${w}: ${e.message.split('\n')[0]}`); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
