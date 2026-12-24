// Phone UX checks on Person, Shared collection, and Item "In collections" pages:
//   1. Person page: Copy the whole key (.icon-btn.sm) keeps its 28 px look while reaching >= 44 px
//      to tap on phones (both touch screens and Layout > Phone), without overlapping other buttons;
//      desktop keeps its compact 28 px hit box.
//   2. Shared collection: the author's short Pubky key (.eyebrow code) stays on one line instead of
//      splitting mid-key at 320 px or under 200% Android text zoom.
//   3. Item page "In collections" (#icollections): a long collection name truncates with an ellipsis
//      while keeping the "Yours" pill inside the row and viewport, the author's short key stays on
//      one line, and the heading wraps cleanly under 200% text zoom.
// Real candidate assets, isolated responses: node tools/ui-phone-social-collections.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-social-collections-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const LINK = 'https://example.com/liner-notes';
const PK1 = 'pk' + 'a'.repeat(50);
const PK2 = 'pb' + 'o'.repeat(50);
const SHID = '0000000000001';

const fixtures = {
  '/pubky': { body: { user: { pubky: PK1, name: 'Alice' } } },
  '/profiles': { body: [{ pubky: PK1, name: 'Alice' }, { pubky: PK2, name: 'Bob Listener' }] },
  [`/profiles/${PK2}`]: {
    body: {
      pubky: PK2,
      name: 'Bob Listener',
      bio: 'Crate digger and playlist curator',
      status: 'Listening to Journey',
      known: true,
      following: false,
      followed_by: true,
      followers: 12,
      following_count: 5,
      profile_url: `https://pubky.app/profile/${PK2}`,
      links: [],
      tags: [['ambient', 9]],
      tagged: [{ id: 'lib-1', kind: 'song', title: fx.track.title, subtitle: 'Sefa, Dr. Peacock', image: null }],
    },
  },
  [`/shared/${PK2}/playlists`]: { body: [{ id: SHID, name: 'Shared Night Drive', items: 2 }] },
  [`/shared/${PK2}/playlists/${SHID}`]: {
    body: {
      summary: { id: SHID, name: 'Shared Night Drive', description: 'Curated night tracks', link: `pubky://${PK2}/pub/social/v1/posts/${SHID}` },
      entries: [{ kind: 'track', uri: SONG }, { kind: 'link', uri: LINK }],
      play_from: {
        items: [
          { index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' } },
          { index: 1, uri: LINK, plays_from: null },
        ],
      },
    },
  },
  '/item/song/lib-1/extras': {
    body: {
      related: [],
      concerts: [],
      similar: [],
      collections: {
        count: 5,
        items: [
          { id: SHID, author: PK1, name: 'My Public Ambient Mix With A Very Long Title', mine: true },
          { id: SHID, author: PK2, name: 'Late Night Synth & Hardcore Selection', mine: false },
        ],
      },
    },
  },
  '/tags': { body: { uri: SONG, tags: [] } },
  '/discover/uri': { body: { uri: SONG, indexed: true, taggers: 0, tags: [], faces: {} } },
  '/comments': { body: { indexed: true, comments: [] } },
  '/reviews': { body: { reviews: [] } },
};

const reach = (page, sel) => page.locator(sel).first().evaluate((el) => {
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const b = el.getBoundingClientRect();
  const cx = b.left + b.width / 2;
  const cy = b.top + b.height / 2;
  const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
  const out = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
  return {
    w: b.width,
    h: b.height,
    hitW: out(-1, 0) + out(1, 0),
    hitH: out(0, -1) + out(0, 1),
    cx,
    cy,
    top: cy - out(0, -1),
    bottom: cy + out(0, 1),
    right: cx + out(1, 0),
  };
});

async function checkPerson(browser, width, opts, label) {
  const { page, context, state } = await fx.create(browser, width, { ...opts, fixtures });
  try {
    if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    if (opts.phoneShell) {
      await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
    }
    await fx.go(page, `/person/${PK2}`);
    await page.waitForSelector('[data-copykey]');
    await sleep(250);
    const r = await reach(page, '[data-copykey]');
    check(Math.abs(r.w - 28) < 1 && Math.abs(r.h - 28) < 1, `${label}: Copy key button stays visually 28x28 px (${r.w.toFixed(1)}x${r.h.toFixed(1)})`);
    if (opts.expect44) {
      check(r.hitW >= 43.5 && r.hitH >= 43.5, `${label}: Copy key hit area >= 44x44 px (${r.hitW.toFixed(1)}x${r.hitH.toFixed(1)})`);
      // Tap 20.1 px right of center (outside both 28 px and 40 px hit boxes, inside 44 px even under :active scale)
      check(r.right - r.cx >= 21.5, `${label}: Copy key reaches >= 21.5 px right of center (${(r.right - r.cx).toFixed(1)} px)`);
      await page.mouse.click(r.cx + 20.1, r.cy);
      const toasted = await page.waitForFunction(() => /Key copied|pb/.test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 3000 }).then(() => true, () => false);
      check(toasted, `${label}: tapping outside the 28 px icon inside its 44 px reach copies the key`);
    } else {
      check(r.hitW <= 30 && r.hitH <= 30, `${label}: desktop Copy key keeps its compact 28 px hit box (${r.hitW.toFixed(1)}x${r.hitH.toFixed(1)})`);
    }
    if (opts.expect44 && width === 360) {
      await textZoom(page, 2);
      await page.evaluate(() => { document.querySelector('.pkey code').textContent = '12345678901234567890'; });
      await sleep(150);
      const sq = await reach(page, '[data-copykey]');
      const okFit = await page.evaluate(() => Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)) <= 0);
      check(Math.abs(sq.w - 28) < 1 && sq.hitW >= 43.5 && okFit, `${label} z200: Copy key keeps 28 px width and >= 44 px reach beside a wide key (${sq.w.toFixed(1)} px, hit=${sq.hitW.toFixed(1)} px)`);
    }
    check(!state.errors.length, `${label}: no page errors`);
  } finally { await context.close(); }
}

async function checkSharedAndItem(browser, width, zoom, label, mobile = true) {
  const { page, context, state } = await fx.create(browser, width, { mobile, fixtures });
  try {
    if (mobile) await page.setViewportSize({ width, height: 780 });
    await fx.go(page, `/shared/${PK2}/${SHID}`);
    await page.waitForSelector('.eyebrow code');
    if (zoom > 1) { await textZoom(page, zoom); await sleep(250); }
    const eb = await page.evaluate(() => {
      const c = document.querySelector('.eyebrow code');
      const r = c.getBoundingClientRect();
      return {
        rects: c.getClientRects().length,
        w: r.width,
        h: r.height,
        right: r.right,
        // (the page scrolls inside #main, and a phone's innerWidth grows with a page too wide)
        innerW: document.documentElement.clientWidth,
        docOverflow: Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)) > 0,
      };
    });
    check(eb.rects === 1 && eb.right <= eb.innerW + 0.5 && !eb.docOverflow, `${label} Shared: author key stays on one line inside viewport (rects=${eb.rects}, right=${eb.right.toFixed(1)}/${eb.innerW})`);
    await page.screenshot({ path: path.join(SHOTS, `shared-${label}.png`) });
    if (width <= 360) {
      const longKey = await page.evaluate(() => {
        const c = document.querySelector('.eyebrow code');
        c.textContent = 'unshortenedkeyexample12345678901234567890';
        const r = c.getBoundingClientRect();
        return {
          rects: c.getClientRects().length,
          clipped: c.scrollWidth > c.clientWidth,
          overflow: Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)) > 0,
          right: r.right,
          innerW: document.documentElement.clientWidth,
        };
      });
      check(longKey.rects === 1 && longKey.clipped && !longKey.overflow && longKey.right <= longKey.innerW + 0.5, `${label} Shared: long key truncates on 1 line inside hero without overflowing (rects=${longKey.rects}, clipped=${longKey.clipped}, ${longKey.right.toFixed(1)}/${longKey.innerW})`);
    }

    await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#icollections [data-icoll]');
    if (zoom > 1) { await textZoom(page, zoom); await sleep(250); }
    await page.locator('#icollections').scrollIntoViewIfNeeded();
    await sleep(150);
    const ic = await page.evaluate(() => {
      const sec = document.querySelector('#icollections');
      const h3 = sec.querySelector('.section-head h3');
      const note = sec.querySelector('.section-head .muted');
      const row0 = sec.querySelector('[data-icoll="0"]');
      const row1 = sec.querySelector('[data-icoll="1"]');
      const name0 = row0.querySelector('.name');
      const pill = row0.querySelector('.pill.ok');
      const chev = row0.querySelector('.ic.right');
      const key1 = row1.querySelector('.sub .nowrap');
      const r0 = row0.getBoundingClientRect();
      const rp = pill.getBoundingClientRect();
      const rc = chev.getBoundingClientRect();
      const rh = h3.getBoundingClientRect();
      const rn = note.getBoundingClientRect();
      const h3Lh = parseFloat(getComputedStyle(h3).lineHeight) || rh.height;
      return {
        nameText: name0.textContent.trim(),
        pillInside: rp.right <= r0.right + 0.5 && rp.right <= rc.left + 0.5 && rp.right <= document.documentElement.clientWidth + 0.5 && rp.width >= 24,
        pillRect: { l: rp.left, r: rp.right, w: rp.width },
        rowRight: r0.right,
        chevLeft: rc.left,
        h3Lines: Math.round(rh.height / h3Lh),
        noteBelowOrBeside: rn.top >= rh.bottom - 1 ? Math.abs(rn.left - rh.left) < 2 : rn.left >= rh.right,
        key1Rects: key1 ? key1.getClientRects().length : 0,
        key1Inside: key1 ? key1.getBoundingClientRect().right <= row1.getBoundingClientRect().right + 0.5 : false,
        docOverflow: Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)) > 0,
      };
    });
    check(/^My Public Ambient Mix With A Very Long Title\s*Yours$/.test(ic.nameText), `${label} In collections: row name keeps text and Yours label`);
    check(ic.pillInside, `${label} In collections: Yours pill stays visible inside row before chevron (${JSON.stringify(ic.pillRect)}, chevLeft=${ic.chevLeft.toFixed(1)}, rowRight=${ic.rowRight.toFixed(1)})`);
    check(ic.h3Lines === 1 && ic.noteBelowOrBeside, `${label} In collections: heading stays 1 line with aligned count (lines=${ic.h3Lines}, ok=${ic.noteBelowOrBeside})`);
    check(ic.key1Rects === 1 && ic.key1Inside, `${label} In collections: author key stays intact on 1 line inside row (rects=${ic.key1Rects})`);
    check(!ic.docOverflow, `${label} In collections: no horizontal overflow`);
    await page.screenshot({ path: path.join(SHOTS, `in-collections-${label}.png`) });

    await page.locator('#icollections [data-icoll="0"] > .ic:last-child').click();
    const moved = await page.waitForFunction((u) => location.pathname === u, `/shared/${PK1}/${SHID}`, { timeout: 4000 }).then(() => true, () => false);
    check(moved, `${label} In collections: tapping row chevron opens shared collection`);
    check(!state.errors.length, `${label}: no page errors`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await checkPerson(browser, 360, { mobile: true, expect44: true }, '360-phone');
    await checkPerson(browser, 412, { mobile: true, android: true, expect44: true }, '412-android');
    await checkPerson(browser, 800, { mobile: false, touch: false, phoneShell: true, expect44: true }, '800-layout-phone');
    await checkPerson(browser, 1280, { mobile: false, touch: false, expect44: false }, '1280-desktop');

    await checkSharedAndItem(browser, 320, 1, '320-z100', true);
    await checkSharedAndItem(browser, 360, 2, '360-z200', true);
    await checkSharedAndItem(browser, 412, 1, '412-z100', true);
    await checkSharedAndItem(browser, 1280, 1, '1280-desktop', false);
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
