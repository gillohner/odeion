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

const measureRow = (page, sel) => page.evaluate((sel) => {
  const row = document.querySelector(sel);
  if (!row) return null;
  const grow = row.querySelector('.grow');
  const name = row.querySelector('.name');
  const pill = row.querySelector('.pill');
  const play = row.querySelector('[data-plplay]');
  const rb = row.getBoundingClientRect();
  const gb = grow.getBoundingClientRect();
  const nb = name.getBoundingClientRect();
  const pb = pill ? pill.getBoundingClientRect() : null;
  const plb = play ? play.getBoundingClientRect() : null;
  const cs = getComputedStyle(name);
  return {
    row: { l: rb.left, r: rb.right, t: rb.top, b: rb.bottom },
    grow: { l: gb.left, r: gb.right, t: gb.top, b: gb.bottom, w: gb.width },
    name: { whiteSpace: cs.whiteSpace, scrollW: name.scrollWidth, clientW: name.clientWidth, lines: Math.round(nb.height / parseFloat(cs.lineHeight || '20')) },
    pill: pb ? { l: pb.left, r: pb.right, t: pb.top, b: pb.bottom } : null,
    play: plb ? { l: plb.left, r: plb.right, t: plb.top, b: plb.bottom } : null,
  };
}, sel);

const measurePlaceholder = (page, sel) => page.evaluate((sel) => {
  const el = document.querySelector(sel);
  const cs = getComputedStyle(el);
  const c = document.createElement('canvas').getContext('2d');
  c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const need = c.measureText(el.placeholder).width;
  const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const b = el.getBoundingClientRect();
  return { ph: el.placeholder, need, room, fits: need <= room + 1, box: { t: b.top, l: b.left, r: b.right, b: b.bottom } };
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
      const r = await measureRow(page, sel);
      check(!!r, `${at} /playlists: ${kind} rendered`);
      if (!r) continue;
      check(r.pill && r.pill.t >= r.grow.b - 1, `${at} /playlists: ${kind} pill sits below text (pill.t=${r.pill?.t.toFixed(0)} >= grow.b=${r.grow.b.toFixed(0)})`);
      check(r.name.whiteSpace === 'normal' && r.name.scrollW <= r.name.clientW + 1, `${at} /playlists: ${kind} title wraps instead of clipping (${r.name.whiteSpace}, ${r.name.scrollW}/${r.name.clientW})`);
      if (r.play) {
        check(r.play.l >= r.grow.r - 1 && r.play.l >= r.pill.r - 1 && r.play.r <= r.row.r + 1, `${at} /playlists: ${kind} play stays right of text and pill inside row`);
      }
    }

    const sh = await measurePlaceholder(page, '#plshared');
    const nm = await measurePlaceholder(page, '#plname');
    check(sh.ph.startsWith('Shared collection') && sh.fits, `${at} /playlists: #plshared placeholder fits ("${sh.ph}", need=${sh.need.toFixed(0)} <= room=${sh.room.toFixed(0)})`);
    check(nm.fits, `${at} /playlists: #plname placeholder fits ("${nm.ph}", need=${nm.need.toFixed(0)} <= room=${nm.room.toFixed(0)})`);

    const btnWrap = await page.evaluate(() => {
      const b = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { t: r.top, b: r.bottom }; };
      return {
        name: b('#plname'), create: b('#plcreate'),
        shared: b('#plshared'), open: b('#plopenshared'),
      };
    });
    if (zoom >= 1.7) {
      check(btnWrap.create.t >= btnWrap.name.b - 1 && btnWrap.open.t >= btnWrap.shared.b - 1, `${at} /playlists: Create and Open wrap under fields at ${Math.round(zoom * 100)}% zoom`);
    } else {
      check(Math.abs(btnWrap.create.t - btnWrap.name.t) < 2 && Math.abs(btnWrap.open.t - btnWrap.shared.t) < 2, `${at} /playlists: Create and Open stay beside fields at 100% zoom`);
    }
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
    const r = await measureRow(page, '[data-pl="c2"]');
    const ph = await measurePlaceholder(page, '#plshared');
    check(r.pill.t < r.grow.b && r.pill.l >= r.grow.r, `1280 desktop /playlists: pill stays beside text on one row`);
    check(ph.ph === 'Shared collection: paste its pubky:// link or a Pubky key', `1280 desktop /playlists: keeps full desktop placeholder`);
    await page.setViewportSize({ width: 360, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone');
    const phPhone = await page.locator('#plshared').getAttribute('placeholder');
    check(phPhone === 'Shared collection link', `1280->360 resize /playlists: #plshared placeholder switches to phone hint ("${phPhone}")`);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop');
    const phBack = await page.locator('#plshared').getAttribute('placeholder');
    check(phBack === 'Shared collection: paste its pubky:// link or a Pubky key', `360->1280 resize /playlists: #plshared placeholder restores desktop hint ("${phBack}")`);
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
