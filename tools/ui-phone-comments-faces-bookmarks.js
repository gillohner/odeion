// Phone and keyboard regressions for item comments/replies, Bookmarks other-services cover
// fallbacks, Tag/Home external rows, and item-page tagger avatar fallbacks:
//   * Opening Reply and typing a draft, then tapping "N replies", keeps the reply form and draft
//     intact inside .comment-sub while loading replies into .comment-replies; tapping "N replies"
//     again toggles collapse/expand via aria-expanded without re-fetching; deleting a comment moves
//     keyboard focus to the next comment (or previous / comment box) rather than document.body;
//   * Bookmarks › From other services (#favother) wraps row artwork in .thumbwrap with a .thumb.mono
//     initials fallback and data-err="remove" so 404 covers never leave broken images or blank holes;
//   * Tag and Home external rows ([data-hopen]) have tabindex="0" and role="link" at draw time and
//     open on Enter;
//   * Item-page tagger faces (.tagfaces) and peopleMenu wrap avatar images in .facewrap with
//     .face-bg.mono + data-err="remove" so 404 avatars keep initials without changing .face counts.
// Real candidate assets, isolated responses: node tools/ui-phone-comments-faces-bookmarks.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-comments-faces-bookmarks-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const P1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const P2 = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ng1';
const P3 = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ng2';
const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#4f6"/></svg>';

const baseFixtures = {
  '/broken-avatar.png': { status: 404, body: '' },
  '/broken-cover.png': { status: 404, body: '' },
  '/me': { body: { role: 'owner', key: P1, zones: null } },
  '/pubky': { body: { user: P1 } },
  '/item/song/lib-1/extras': {
    body: {
      related: [],
      similar: [],
      concerts: [{ title: 'Song Concert', description: 'Fri Jun 1', site: 'example.com', page: 'https://example.com/concert' }],
    },
  },
  '/discover/explore/concerts': {
    body: {
      section: 'concerts',
      items: [{ kind: 'concert', uri: 'https://example.com/home-concert', title: 'Home Concert', description: 'Sat Jun 2', site: 'example.com' }],
      tags: [],
    },
  },
  '/tags': { body: { uri: fx.SONG, tags: [{ label: 'ambient', synced: true }] } },
  '/discover/uri': {
    body: {
      uri: fx.SONG,
      indexed: true,
      taggers: 3,
      tags: [['ambient', 3]],
      faces: { ambient: [P1, P2, P3] },
    },
  },
  '/profiles': {
    body: [
      { id: P1, name: 'Alice', avatar: '/v1/broken-avatar.png', known: true },
      { id: P2, name: 'Bob', avatar: '/v1/valid-avatar.svg', known: true },
      { id: P3, name: 'Cara', avatar: null, known: true },
    ],
  },
  '/favourites': {
    body: {
      uris: [fx.SONG, fx.LINK, 'https://example.com/mix'],
      tracks: [fx.track],
      albums: [],
      artists: [],
      other: [
        { uri: fx.LINK, title: 'Liner notes' },
        { uri: 'https://example.com/mix', title: 'Midnight Set' },
      ],
    },
  },
  '/discover/describe': {
    body: [
      { uri: fx.LINK, page: fx.LINK, title: 'Liner notes', artist: 'Sefa', site: 'example.com', kind: 'track', image: '/v1/broken-cover.png', also_on: [] },
      { uri: 'https://example.com/mix', page: 'https://example.com/mix', title: 'Midnight Set', artist: 'Dr. Peacock', site: 'example.com', kind: 'album', image: '/v1/valid-cover.svg', also_on: [] },
    ],
  },
  ...fx.twoSongs,
};

async function setupRoutes(context, commentState) {
  await context.route('**/v1/valid-avatar.svg*', (r) => r.fulfill({ status: 200, contentType: 'image/svg+xml', body: VALID_SVG }));
  await context.route('**/v1/valid-cover.svg*', (r) => r.fulfill({ status: 200, contentType: 'image/svg+xml', body: VALID_SVG }));
  await context.route('**/v1/home/tag?*', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      items: [
        { kind: 'other', uri: fx.LINK, title: 'Ambient Liner Notes', description: 'Studio breakdown', site: 'example.com' },
      ],
      tags: [],
    }),
  }));
  await context.route('**/v1/comments*', async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    const m = req.method();
    if (m === 'GET' && u.searchParams.has('post')) {
      commentState.replyFetches++;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ indexed: true, comments: commentState.replies }),
      });
    }
    if (m === 'GET' && u.searchParams.has('uri')) {
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ indexed: true, comments: commentState.top }),
      });
    }
    if (m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      if (body.reply_to) {
        commentState.replies.push({ post: 'r3', author: P1, name: 'Alice', content: body.content, at: 1700000300000, replies: 0, mine: true });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ post: 'r3' }) });
    }
    if (m === 'DELETE') {
      const p = u.searchParams.get('post');
      commentState.top = commentState.top.filter((c) => c.post !== p);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
    }
    return r.continue();
  });
}

async function testPhone(browser, label, width, { android = false, zoom = 1 } = {}) {
  const commentState = {
    replyFetches: 0,
    top: [
      { post: 'p1', author: P1, name: 'Alice', content: 'First comment.', at: 1700000000000, replies: 2, mine: true },
      { post: 'p2', author: P2, name: 'Bob', content: 'Second comment.', at: 1700000100000, replies: 0, mine: false },
    ],
    replies: [
      { post: 'r1', author: P2, name: 'Bob', content: 'Reply one.', at: 1700000050000, replies: 0, mine: false },
      { post: 'r2', author: P3, name: 'Cara', content: 'Reply two.', at: 1700000060000, replies: 0, mine: false },
    ],
  };
  const { page, context, state } = await fx.create(browser, width, {
    mobile: width < 600,
    tracks: [fx.track],
    favs: [fx.SONG],
    fixtures: baseFixtures,
  });
  try {
    await context.addInitScript((isAndroid) => {
      if (isAndroid) window.pmDesktop = { platform: 'android', version: 'fixture' };
      window.__openedUrls = [];
      window.open = (url) => { window.__openedUrls.push(String(url)); return null; };
    }, android);
    await setupRoutes(context, commentState);

    // 1. Song page: #me avatar sizing, tagger faces fallback, iconcert role, and comments/replies
    await fx.go(page, '/song/lib-1');
    if (zoom > 1) await textZoom(page, zoom);
    await page.waitForSelector('.tagfaces .facewrap, .tagfaces .face');
    await page.waitForSelector('li.comment[data-cpost="p1"]');
    await page.waitForSelector('#iconcerts [data-iconcert="0"]');
    await page.waitForSelector('#me .facewrap');
    // Give broken avatar 404 a moment to fire error handler
    await page.waitForFunction(() => document.querySelectorAll('img[src*="broken-avatar"]').length === 0);
    await page.waitForFunction(() => [...document.querySelectorAll('.tagfaces img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 5000 }).catch(() => {});

    const meBox = await page.evaluate(() => {
      const btn = document.getElementById('me');
      const fw = btn?.querySelector('.facewrap');
      const br = btn?.getBoundingClientRect();
      const fr = fw?.getBoundingClientRect();
      return br && fr ? { bw: Math.round(br.width), bh: Math.round(br.height), fw: Math.round(fr.width), fh: Math.round(fr.height), text: fw.textContent.trim() } : null;
    });
    check(meBox && meBox.fw === meBox.bw && meBox.fh === meBox.bh && meBox.text === 'A',
      `${label}: #me .facewrap fills #me button (${JSON.stringify(meBox)})`);

    const iconcert = await page.evaluate(() => {
      const el = document.querySelector('#iconcerts [data-iconcert="0"]');
      return { tabindex: el.getAttribute('tabindex'), role: el.getAttribute('role') };
    });
    await page.locator('#iconcerts [data-iconcert="0"]').focus();
    await page.keyboard.press('Enter');
    const concertOpened = await page.evaluate(() => window.__openedUrls.slice());
    check(iconcert.tabindex === '0' && iconcert.role === 'link' && concertOpened.includes('https://example.com/concert'),
      `${label}: item page [data-iconcert] has tabindex="0" role="link" and opens on Enter (${JSON.stringify({ ...iconcert, concertOpened })})`);

    const faces = await page.evaluate(() => {
      const tf = document.querySelector('.tagfaces');
      const items = [...tf.children];
      const imgs = [...tf.querySelectorAll('img')];
      const wraps = [...tf.querySelectorAll('.facewrap')];
      const bgs = [...tf.querySelectorAll('.face-bg')];
      const monoOnly = tf.querySelectorAll(':scope > .face.mono');
      const broken = imgs.filter((i) => i.complete && i.naturalWidth === 0).length;
      const bgBoxes = bgs.map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height) }; });
      return {
        items: items.length,
        wraps: wraps.length,
        bgs: bgs.length,
        monoOnly: monoOnly.length,
        broken,
        bgBoxes,
        validImgOk: imgs.some((i) => i.complete && i.naturalWidth > 0 && i.classList.contains('loaded')),
        overlap: items.length >= 2 ? getComputedStyle(items[1]).marginLeft : '',
        lastOnTop: (() => { const r = items[2].getBoundingClientRect(); const e = document.elementFromPoint(r.left + 3, r.top + r.height / 2); return !!e && items[2].contains(e); })(),
      };
    });
    check(faces.items === 3 && faces.wraps === 2 && faces.bgs === 2 && faces.monoOnly === 1 && faces.broken === 0 && faces.validImgOk,
      `${label}: tagfaces renders 2 .facewrap (404 removed -> .face-bg, valid img loaded) + 1 .face.mono (${JSON.stringify(faces)})`);
    check(faces.lastOnTop, `${label}: a face without a picture lies over the one before it, as the others do`);
    check(faces.bgBoxes.length === 2 && faces.bgBoxes.every((b) => b.text.length >= 1 && b.w === 28 && b.h === 28) && faces.overlap === '-8px',
      `${label}: 404 tagger avatar keeps 28x28 initials circle with -8px overlap (${JSON.stringify(faces.bgBoxes)}, overlap=${faces.overlap})`);

    // Open peopleMenu and verify 404 avatar fallback inside menu
    await page.locator('.tagfaces').first().click();
    await page.waitForSelector('.popover.menu .pop-item');
    await page.waitForFunction(() => document.querySelectorAll('.popover.menu img[src*="broken-avatar"]').length === 0);
    const menuFaces = await page.evaluate(() => {
      const m = document.querySelector('.popover.menu');
      const bgs = [...m.querySelectorAll('.facewrap .face-bg')].map((el) => ({ text: el.textContent.trim(), w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) }));
      const broken = [...m.querySelectorAll('img')].filter((i) => i.complete && i.naturalWidth === 0).length;
      const hidden = [...m.querySelectorAll('img')].filter((i) => getComputedStyle(i).visibility === 'hidden').length;
      return { bgs, broken, hidden };
    });
    check(menuFaces.bgs.some((b) => b.text === 'A' && b.w === 22 && b.h === 22) && menuFaces.broken === 0 && menuFaces.hidden === 0,
      `${label}: peopleMenu shows 22x22 initials for 404 avatar without broken/hidden img (${JSON.stringify(menuFaces)})`);
    await page.keyboard.press('Escape');

    // Comments: check initial aria-expanded="false", open Reply, type draft, then expand/collapse/re-expand 2 replies
    const p1 = page.locator('li.comment[data-cpost="p1"]');
    check(await p1.locator('[data-creplies="p1"]').getAttribute('aria-expanded') === 'false',
      `${label}: [data-creplies] starts with aria-expanded="false"`);
    await p1.locator('[data-creply="p1"]').click();
    const replyBox = p1.locator('.comment-sub > form.comment-form textarea');
    await replyBox.fill('Draft reply kept');
    await p1.locator('[data-creplies="p1"]').click();
    await p1.locator('.comment-replies .comment').first().waitFor();
    const afterExpand = await page.evaluate(() => {
      const li = document.querySelector('li.comment[data-cpost="p1"]');
      const ta = li.querySelector(':scope > .comment-sub > form.comment-form textarea');
      const btn = li.querySelector('[data-creplies="p1"]');
      const rep = li.querySelector(':scope > .comment-sub > .comment-replies');
      return {
        draft: ta ? ta.value : null,
        expanded: btn.getAttribute('aria-expanded'),
        repHidden: rep ? rep.hidden : null,
        repCount: rep ? rep.querySelectorAll('li.comment').length : 0,
      };
    });
    check(afterExpand.draft === 'Draft reply kept' && afterExpand.expanded === 'true' && afterExpand.repHidden === false && afterExpand.repCount === 2,
      `${label}: expanding replies keeps open Reply draft and shows 2 replies (${JSON.stringify(afterExpand)})`);

    const fetchesAfterExpand = commentState.replyFetches;
    await p1.locator('[data-creplies="p1"]').click();
    const afterCollapse = await page.evaluate(() => ({
      expanded: document.querySelector('[data-creplies="p1"]').getAttribute('aria-expanded'),
      repHidden: document.querySelector('li.comment[data-cpost="p1"] .comment-replies').hidden,
    }));
    check(afterCollapse.expanded === 'false' && afterCollapse.repHidden === true && commentState.replyFetches === fetchesAfterExpand,
      `${label}: tapping 2 replies again collapses without re-fetching (${JSON.stringify(afterCollapse)}, fetches=${commentState.replyFetches})`);

    await p1.locator('[data-creplies="p1"]').click();
    const afterReopen = await page.evaluate(() => ({
      expanded: document.querySelector('[data-creplies="p1"]').getAttribute('aria-expanded'),
      repHidden: document.querySelector('li.comment[data-cpost="p1"] .comment-replies').hidden,
    }));
    check(afterReopen.expanded === 'true' && afterReopen.repHidden === false && commentState.replyFetches === fetchesAfterExpand,
      `${label}: tapping 2 replies a third time re-opens cached replies (${JSON.stringify(afterReopen)}, fetches=${commentState.replyFetches})`);

    // Post the reply via keyboard -> form closes, replies list refreshes with 3 replies, focus moves to [data-creplies="p1"]
    await p1.locator('.comment-sub > form.comment-form button.primary').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('li.comment[data-cpost="p1"] .comment-replies li.comment').length === 3);
    const afterPost = await page.evaluate(() => ({
      formGone: !document.querySelector('li.comment[data-cpost="p1"] > .comment-sub > form.comment-form'),
      count: document.querySelectorAll('li.comment[data-cpost="p1"] .comment-replies li.comment').length,
      expanded: document.querySelector('[data-creplies="p1"]').getAttribute('aria-expanded'),
      focusOnRepliesBtn: document.activeElement === document.querySelector('[data-creplies="p1"]'),
    }));
    check(afterPost.formGone && afterPost.count === 3 && afterPost.expanded === 'true' && afterPost.focusOnRepliesBtn,
      `${label}: posting reply via keyboard closes form, shows 3 replies, and focuses [data-creplies] (${JSON.stringify(afterPost)})`);
    await page.screenshot({ path: path.join(SHOTS, `after-song-comments-${label}.png`) });

    // Delete p1 with keyboard -> focus moves to p2 (not document.body)
    await p1.locator('[data-cdel="p1"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('dialog[open]');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('li.comment[data-cpost="p1"]'));
    const focusAfterDel = await page.evaluate(() => {
      const a = document.activeElement;
      const p2 = document.querySelector('li.comment[data-cpost="p2"]');
      return !!(a && p2 && p2.contains(a) && a.tagName === 'BUTTON');
    });
    check(focusAfterDel, `${label}: deleting comment via keyboard moves focus to next comment's button`);

    // 2. Bookmarks › From other services (#favother) broken cover fallback
    await fx.go(page, '/favourites');
    if (zoom > 1) await textZoom(page, zoom);
    await page.waitForSelector('#favother .list-row');
    await page.waitForFunction(() => document.querySelectorAll('#favother img[src*="broken-cover"]').length === 0);
    await page.waitForFunction(() => [...document.querySelectorAll('#favother img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 5000 }).catch(() => {});
    const favOther = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#favother .list-row')];
      const wraps = rows.map((r) => !!r.querySelector('.thumbwrap > .thumb.mono'));
      const broken = [...document.querySelectorAll('#favother img')].filter((i) => i.complete && i.naturalWidth === 0).length;
      const validOk = [...document.querySelectorAll('#favother img')].some((i) => i.complete && i.naturalWidth > 0);
      const ov = Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth);
      return { wraps, broken, validOk, ov };
    });
    check(favOther.wraps.length === 2 && favOther.wraps.every(Boolean) && favOther.broken === 0 && favOther.validOk && favOther.ov <= 0,
      `${label}: Bookmarks #favother falls back to .thumb.mono on 404 cover with no overflow (${JSON.stringify(favOther)})`);
    await page.screenshot({ path: path.join(SHOTS, `after-favother-${label}.png`) });

    // 3. Tag page & Home external rows ([data-hopen]) keyboard accessibility + Enter opens URL
    await fx.go(page, '/tag/ambient');
    if (zoom > 1) await textZoom(page, zoom);
    await page.waitForSelector('#tagbody [data-hopen="0"]');
    const hopenTag = await page.evaluate(() => {
      const el = document.querySelector('#tagbody [data-hopen="0"]');
      return {
        tabindex: el.getAttribute('tabindex'),
        role: el.getAttribute('role'),
        ov: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth),
      };
    });
    await page.locator('#tagbody [data-hopen="0"]').focus();
    await page.keyboard.press('Enter');
    const tagOpened = await page.evaluate(() => window.__openedUrls.slice());
    check(hopenTag.tabindex === '0' && hopenTag.role === 'link' && hopenTag.ov <= 0 && tagOpened.includes(fx.LINK),
      `${label}: Tag page [data-hopen] has tabindex="0" role="link", opens on Enter, and has no overflow (${JSON.stringify({ ...hopenTag, tagOpened })})`);
    await page.screenshot({ path: path.join(SHOTS, `after-tag-${label}.png`) });

    await fx.go(page, '/discover');
    if (zoom > 1) await textZoom(page, zoom);
    await page.waitForSelector('#sexplore [data-hopen="0"]');
    const hopenHome = await page.evaluate(() => {
      const el = document.querySelector('#sexplore [data-hopen="0"]');
      return { tabindex: el.getAttribute('tabindex'), role: el.getAttribute('role') };
    });
    await page.locator('#sexplore [data-hopen="0"]').focus();
    await page.keyboard.press('Enter');
    const homeOpened = await page.evaluate(() => window.__openedUrls.slice());
    check(hopenHome.tabindex === '0' && hopenHome.role === 'link' && homeOpened.includes('https://example.com/home-concert'),
      `${label}: Discover [data-hopen] has tabindex="0" role="link" and opens on Enter (${JSON.stringify({ ...hopenHome, homeOpened })})`);

    check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ZOOM_ARGS });
  try {
    await testPhone(browser, '360-android', 360, { android: true });
    await testPhone(browser, '412-phone', 412);
    await testPhone(browser, '360-z200', 360, { zoom: 2 });
    await testPhone(browser, '1280-desktop', 1280);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
