// On a phone a collection's song row has no room for Move up / Move down / Remove: its ⋯ offers them.
// They came after the song's own items (queue, collection, tag, bookmark, its page, each artist, album),
// so with two artists Remove from collection was the 11th item, under the fold of a 360 × 740 sheet.
// Now they come first, right under the song's name, as a Queue row's ⋯ has its own; a web page row's ⋯
// too. At 360 (browser and the Android app) and 412 px; at 1280 px the row keeps its buttons and its ⋯
// has none of them (unchanged).
//   node tools/ui-phone-collection-row-menu.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-collection-row-menu-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Matched songs (the node's shape), so each row's ⋯ is a matched song's: the longest one
const matched = (t) => ({ ...t, canonical: [{ kind: 'recording', mbid: t.mbid }, 'high'] });
const tracks = [matched(fx.track), matched(fx.track2)];
const detail = { ...fx.detail2, tracks: [tracks[0], tracks[1], null] };
const MENU = '.popover.menu:not([hidden])';
const OWN = ['Move up', 'Move down', 'Remove from collection'];

const readMenu = (page) => page.$$eval(`${MENU} .pop-item`, (els) => els.map((e) => {
  const r = e.getBoundingClientRect();
  return { t: e.textContent.trim(), bottom: Math.round(r.bottom), vh: innerHeight };
}));
const close = async (page) => {
  await page.keyboard.press('Escape');
  await page.waitForSelector(MENU, { state: 'detached', timeout: 3000 }).catch(() => {});
  await sleep(200);
};

async function run(browser, width, height, android) {
  const tag = `${width}${android ? '-android' : ''}`; const phone = width < 600;
  const { page, context, state } = await fx.create(browser, width, {
    mobile: phone, touch: phone, tracks, collections: [{ ...fx.summary, items: 3 }],
    fixtures: { '/playlists/c1': { body: detail }, '/playlists/c1/play-from': { body: fx.pf2 }, '/library/tracks/2': { body: tracks[1] } },
  });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android' }; });
  await page.setViewportSize({ width, height });
  try {
    await fx.go(page, '/playlist/c1');
    await page.locator('#plsongs [data-smore="1"]').waitFor({ timeout: 10000 });
    await sleep(300);
    // Row 2 of 3: it can move both ways, so all three are there
    await page.locator('#plsongs [data-smore="1"]').click();
    await page.waitForSelector(`${MENU} .pop-item`, { timeout: 5000 });
    await sleep(300);
    const items = await readMenu(page);
    const names = items.map((i) => i.t);
    await page.screenshot({ path: path.join(SHOTS, `row-menu-${tag}.png`) });
    if (phone) {
      check(OWN.every((t, k) => names[k] === t), `${tag}: a song row's ⋯ starts with Move up, Move down, Remove from collection (${JSON.stringify(names.slice(0, 5))})`);
      check(names.length > 8, `${tag}: the song's own items follow (${names.length} items)`);
      const rm = items.find((i) => i.t === 'Remove from collection');
      check(!!rm && rm.bottom <= rm.vh, `${tag}: Remove from collection is in view without a scroll (bottom ${rm && rm.bottom}, screen ${rm && rm.vh})`);
      check(names.indexOf('Play next') === OWN.length, `${tag}: Play next comes right after them (${names.indexOf('Play next')})`);
      check(names.filter((t) => t === 'Remove from collection').length === 1, `${tag}: Remove from collection is there once`);
      await close(page);
      // First song: no Move up; the row's own items still lead
      await page.locator('#plsongs [data-smore="0"]').click();
      await page.waitForSelector(`${MENU} .pop-item`, { timeout: 5000 });
      const first = (await readMenu(page)).map((i) => i.t);
      check(first[0] === 'Move down' && first[1] === 'Remove from collection' && !first.includes('Move up'), `${tag}: the first song's ⋯ starts with Move down, Remove from collection (${JSON.stringify(first.slice(0, 3))})`);
      await close(page);
      // The web page row (a card): its moves lead too
      await page.locator('#plsongs [data-cmore="2"]').click();
      await page.waitForSelector(`${MENU} .pop-item`, { timeout: 5000 });
      const card = (await readMenu(page)).map((i) => i.t);
      check(card[0] === 'Move up' && card[1] === 'Remove from collection' && card.includes('Copy link'), `${tag}: the web page row's ⋯ starts with Move up, Remove from collection (${JSON.stringify(card)})`);
      await close(page);
      // Remove from collection, picked there, takes out that row
      await page.locator('#plsongs [data-smore="1"]').click();
      await page.waitForSelector(`${MENU} .pop-item`, { timeout: 5000 });
      await page.locator(`${MENU} .pop-item`, { hasText: 'Remove from collection' }).click();
      const end = Date.now() + 10000;
      while (Date.now() < end && !state.hits.some((h) => h.m === 'DELETE' && /^\/playlists\/c1\/items\/1$/.test(h.v))) await sleep(50);
      check(state.hits.some((h) => h.m === 'DELETE' && /^\/playlists\/c1\/items\/1$/.test(h.v)), `${tag}: Remove from collection there asks to take out item 1 (${JSON.stringify(state.hits.filter((h) => h.m !== 'GET').map((h) => `${h.m} ${h.v}`))})`);
    } else {
      check(!names.some((t) => OWN.includes(t)), `${tag}: the row keeps its own buttons, its ⋯ has none of them (${JSON.stringify(names)})`);
      check(names[0] === 'Play next', `${tag}: the ⋯ starts with Play next, as before (${names[0]})`);
      await close(page);
    }
    check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await run(browser, 360, 740, false);
    await run(browser, 360, 740, true);
    await run(browser, 412, 915, false);
    await run(browser, 1280, 900, false);
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
