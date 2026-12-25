// On phones, Collections and Smart collections rows put their status pill under the summary and let
// collection titles wrap so names aren't cut off to a few letters at 320 px or under Android text
// zoom; the shared-collection link hint stays readable, zoomed Create/Open toolbars wrap cleanly,
// Tag page "Also tagged:" centers against its chips, and Person external link chips drop underlines.
// Real candidate assets, isolated responses: node tools/ui-phone-collections-rows.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-collections-rows-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const PK1 = 'pk:o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const SHARED_ID = '0035WKVKQDHSM';

const PLAYLISTS = [
  { id: 'c1', name: 'Music and notes', description: 'Tracks and liner notes', items: 3, covers: [], visibility: 'private', synced: false, layout: 'list' },
  { id: 'c2', name: 'Public Ambient Mix with a Very Long Title', description: 'https://example.com/collections/ambient-mix-with-no-spaces-for-wrapping', items: 5, covers: [], visibility: 'public', synced: true, layout: 'list' },
];
const SMARTS = [
  { id: 's1', name: 'Late Night Ambient Collection', rules: [{ kind: 'tag', label: 'ambient', reach: 'following' }] },
];
const PERSON = {
  name: 'Ana Collector',
  bio: 'Ambient & dub collector',
  avatar: null,
  status: 'Listening',
  profile_url: `https://pubky.app/profile/${PK1.slice(3)}`,
  following: false,
  followed_by: false,
  followers: 12,
  following_count: 5,
  links: [{ title: '', url: 'https://example.com/users/ana-collector/ambient-and-dub-archive-notes' }],
  tags: [['ambient', 7]],
  tagged: [],
};
const SHARED_LISTS = [
  { id: SHARED_ID, name: 'Long Shared Ambient Collection Name', items: 4, description: 'Shared mix' },
];

const fixtures = {
  '/playlists': { body: PLAYLISTS },
  '/smart': { body: SMARTS },
  [`/profiles/${PK1.slice(3)}`]: { body: PERSON },
  [`/shared/${PK1.slice(3)}/playlists`]: { body: SHARED_LISTS },
};

const measureTile = (page, sel) => page.evaluate((sel) => {
  const tile = document.querySelector(sel);
  if (!tile) return null;
  const art = tile.querySelector('.art');
  const title = tile.querySelector('.t');
  const pill = tile.querySelector('.tile-pill');
  const play = tile.querySelector('.tile-play');
  const tb = tile.getBoundingClientRect();
  const ab = art.getBoundingClientRect();
  const nb = title.getBoundingClientRect();
  const pb = pill ? pill.getBoundingClientRect() : null;
  const plb = play ? play.getBoundingClientRect() : null;
  const cs = getComputedStyle(title);
  return {
    tile: { l: tb.left, r: tb.right, t: tb.top, b: tb.bottom },
    art: { l: ab.left, r: ab.right, t: ab.top, b: ab.bottom },
    name: { whiteSpace: cs.whiteSpace, overflow: cs.overflowX, textOverflow: cs.textOverflow, top: nb.top },
    pill: pb ? { l: pb.left, r: pb.right, t: pb.top, b: pb.bottom } : null,
    play: plb ? { l: plb.left, r: plb.right, t: plb.top, b: plb.bottom } : null,
  };
}, sel);

async function checkPhone(browser, { width, android = false, zoom = 1, layout = 'auto' }) {
  const at = `${width}${android ? '-android' : ''}${zoom !== 1 ? `-z${Math.round(zoom * 100)}` : ''}${layout === 'phone' ? '-layout-phone' : ''}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: width < 600, fixtures });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  if (layout === 'phone') await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
  await context.route('**/v1/home/tag?*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], tags: [['ambient', 5], ['live', 3]] }) }));
  try {
    await fx.go(page, '/playlists');
    await page.waitForSelector('[data-pl="c2"]');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    await page.waitForTimeout(80);

    const over = await page.evaluate(() => {
      const m = document.querySelector('#main');
      return { doc: document.documentElement.scrollWidth - innerWidth, main: m ? m.scrollWidth - m.clientWidth : 0 };
    });
    check(over.doc <= 0 && over.main <= 0, `${at} /playlists: no horizontal overflow (doc=${over.doc}, main=${over.main})`);

    for (const [sel, kind] of [['[data-pl="c1"]', 'collection c1'], ['[data-pl="c2"]', 'collection c2'], ['[data-smart="s1"]', 'smart s1']]) {
      const r = await measureTile(page, sel);
      check(!!r, `${at} /playlists: ${kind} rendered`);
      if (!r) continue;
      check(r.pill && r.pill.t >= r.art.t - 1 && r.pill.l >= r.art.l - 1 && r.pill.r <= r.art.r + 1, `${at} /playlists: ${kind} pill sits cleanly inside cover art`);
      check(r.name.overflow === 'hidden' && r.name.textOverflow === 'ellipsis' && r.name.top >= r.art.b - 1 && r.tile.r <= width + 1, `${at} /playlists: ${kind} title fits below art with clean ellipsis (${r.name.textOverflow}, tile right=${r.tile.r.toFixed(0)}/${width})`);
      if (r.play) {
        check(r.play.l >= r.art.l - 1 && r.play.r <= r.art.r + 1 && r.play.b <= r.art.b + 1, `${at} /playlists: ${kind} play stays inside cover art`);
      }
    }

    const nb = await page.locator('#plnew').boundingBox();
    check(!!nb && nb.x >= 0 && nb.x + nb.width <= width + 1, `${at} /playlists: #plnew button fits cleanly inside viewport`);
    await page.screenshot({ path: path.join(SHOTS, `${at}-playlists.png`) });

    // Person page: external link chip without underline + shared collection name wraps
    await fx.go(page, `/person/${PK1.slice(3)}`);
    await page.waitForSelector('[data-pshared]');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    const person = await page.evaluate(() => {
      const m = document.querySelector('#main');
      const linkChip = document.querySelector('.hero.person .chips a.chip');
      const rowName = document.querySelector('[data-pshared] .name');
      return {
        deco: linkChip ? getComputedStyle(linkChip).textDecorationLine : null,
        chipRight: linkChip ? linkChip.getBoundingClientRect().right : 0,
        vw: innerWidth,
        ws: rowName ? getComputedStyle(rowName).whiteSpace : null,
        scrollW: rowName ? rowName.scrollWidth : 0,
        clientW: rowName ? rowName.clientWidth : 0,
        overDoc: document.documentElement.scrollWidth - innerWidth,
        overMain: m ? m.scrollWidth - m.clientWidth : 0,
      };
    });
    check(person.deco === 'none' && person.chipRight <= person.vw + 1, `${at} /person: link chip has no underline and fits (${person.deco}, right=${person.chipRight.toFixed(0)}/${person.vw})`);
    check(person.ws === 'normal' && person.scrollW <= person.clientW + 1 && person.overDoc <= 0 && person.overMain <= 0, `${at} /person: shared collection title wraps cleanly (${person.ws}, ${person.scrollW}/${person.clientW}, doc=${person.overDoc}, main=${person.overMain})`);

    // Shared list page: long collection name wraps
    await fx.go(page, `/shared/${PK1.slice(3)}`);
    await page.waitForSelector('[data-shpl]');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    const shList = await page.evaluate(() => {
      const m = document.querySelector('#main');
      const n = document.querySelector('[data-shpl] .name');
      return { ws: getComputedStyle(n).whiteSpace, scrollW: n.scrollWidth, clientW: n.clientWidth, overDoc: document.documentElement.scrollWidth - innerWidth, overMain: m ? m.scrollWidth - m.clientWidth : 0 };
    });
    check(shList.ws === 'normal' && shList.scrollW <= shList.clientW + 1 && shList.overDoc <= 0 && shList.overMain <= 0, `${at} /shared: collection title wraps cleanly (${shList.ws}, ${shList.scrollW}/${shList.clientW}, doc=${shList.overDoc}, main=${shList.overMain})`);

    // Tag page: "Also tagged:" aligns vertically with chip (when on same row) and never overflows
    await fx.go(page, '/tag/ambient');
    await page.waitForSelector('#tagcotags .ptag');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    const tagAlign = await page.evaluate(() => {
      const m = document.querySelector('#main');
      const lbl = document.querySelector('#tagcotags .chips > .muted');
      const chip = document.querySelector('#tagcotags .chips > .ptag');
      const lb = lbl.getBoundingClientRect();
      const cb = chip.getBoundingClientRect();
      const sameRow = lb.bottom > cb.top && cb.bottom > lb.top;
      return { sameRow, dy: Math.abs((lb.top + lb.height / 2) - (cb.top + cb.height / 2)), align: getComputedStyle(document.querySelector('#tagcotags .chips')).alignItems, overDoc: document.documentElement.scrollWidth - innerWidth, overMain: m ? m.scrollWidth - m.clientWidth : 0 };
    });
    check(tagAlign.align === 'center' && (!tagAlign.sameRow || tagAlign.dy <= 2) && tagAlign.overDoc <= 0 && tagAlign.overMain <= 0, `${at} /tag/ambient: "Also tagged:" centered with chip (align=${tagAlign.align}, sameRow=${tagAlign.sameRow}, dy=${tagAlign.dy.toFixed(1)}, doc=${tagAlign.overDoc}, main=${tagAlign.overMain})`);

    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function checkDesktop(browser) {
  const { page, context, state } = await fx.create(browser, 1280, { fixtures });
  try {
    await fx.go(page, '/playlists');
    await page.waitForSelector('[data-pl="c2"]');
    const r = await measureTile(page, '[data-pl="c2"]');
    check(!!r && r.pill && r.pill.t >= r.art.t - 1, `1280 desktop /playlists: tile pill renders on cover art`);
    await page.setViewportSize({ width: 360, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone');
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `1280->360 resize /playlists: no horizontal overflow`);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop');
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `360->1280 resize /playlists: no horizontal overflow`);
    check(!state.errors.length, `1280 desktop: no page errors`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await checkPhone(browser, { width: 320 });
    await checkPhone(browser, { width: 320, zoom: 1.7 });
    await checkPhone(browser, { width: 360 });
    await checkPhone(browser, { width: 360, android: true });
    await checkPhone(browser, { width: 412 });
    await checkPhone(browser, { width: 360, zoom: 1.7 });
    await checkPhone(browser, { width: 800, layout: 'phone' });
    await checkDesktop(browser);
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
