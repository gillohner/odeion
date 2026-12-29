// Phone touch targets on tag chips (.ptag, .chiplink, .chipx Remove/Move, .tagfaces, +N more on item
// pages, Genres, and /tag/...): drawn 32 px high, a press reaches them on 44 px of height (and 44 px of
// width, the narrow × and move icon on their own); >= 44 px comment/reply buttons (.comment, .comment-form),
// plus singular "1 reply" in commentRow (03-dialogs.js), keeping desktop compact and .ptag-add at
// 36×32 drawn with 44×44 reach.
// Real candidate assets, isolated responses: node tools/ui-phone-tags-comments.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-tags-comments-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); ok ? passed++ : failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, pct) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${pct}%; text-size-adjust: ${pct}%; }` });

const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const LINK = 'https://tidal.com/album/199574241';
const ME = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const THEM = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
const P = Array.from({ length: 6 }, (_, i) => `pppp${String.fromCharCode(97 + i)}`.padEnd(52, 'y'));

const fixtures = {
  '/item/album/lib-7': {
    body: {
      source: 'Your library', source_id: 'library', kind: 'album', id: 'lib-7', title: 'Journey', section: 'albums',
      target: { album_id: 7 }, uri: null, song_uri: SONG, link: LINK,
      plays_from: { service: 'library', label: 'Your library' },
      songs: [1, 2].map((n) => ({ id: `lib-${n}`, track_id: n, title: `Song ${n}`, artist: 'Sefa', duration_ms: 200000, no: n })),
      artist: { id: 'lib-11', name: 'Sefa' }, year: 2024, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null,
    },
  },
  '/item/album/lib-7/extras': { body: {} },
  '/reviews': { body: { reviews: [] } },
  '/tags': {
    body: {
      uri: SONG,
      tags: [
        { label: 'a', synced: true },
        { label: 'abcdefghijklmnopqrst', synced: true },
        { label: 'frenchcore', synced: true },
        { label: 'melodic', synced: false },
      ],
    },
  },
  '/discover/uri': {
    body: {
      uri: SONG, indexed: true, taggers: 9,
      tags: [['a', 3], ['abcdefghijklmnopqrst', 2], ['frenchcore', 7], ['hardcore', 5], ['melodic', 3], ['uptempo', 2], ['classical', 2], ['dutch', 1], ['trance', 1], ['techno', 1], ['ambient', 1], ['house', 1], ['breakbeat', 1], ['jungle', 1]],
      faces: { abcdefghijklmnopqrst: P.slice(0, 5), a: [P[0]], frenchcore: P.slice(0, 5), hardcore: [P[1]], melodic: P.slice(2, 4) },
    },
  },
  '/home/tag': {
    body: {
      items: [{ kind: 'other', title: 'Journey Through Time', name: 'Journey Through Time', description: 'A fixture page', site: 'example.com', uri: 'https://example.com/journey' }],
      tags: [['x', 4], ['electronic', 3]],
    },
  },
  '/profiles': { body: [] },
  '/comments': {
    body: {
      indexed: true,
      comments: [
        { post: `pubky://${ME}/pub/social/v1/posts/001`, id: '001', author: ME, name: 'Owner', content: 'One reply test', at: Date.now() - 60000, replies: 1, mine: true },
        { post: `pubky://${THEM}/pub/social/v1/posts/002`, id: '002', author: THEM, name: 'Ann', content: 'Many replies test', at: Date.now() - 120000, replies: 1000, mine: false },
      ],
    },
  },
};

const measureEls = (page, sel) => page.evaluate((s) => {
  return [...document.querySelectorAll(s)].filter((e) => !e.hidden && e.getClientRects().length).map((e) => {
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const b = e.getBoundingClientRect();
    const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
    const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === e || e.contains(h)); };
    const out = (sx, sy) => { let d = 0; while (d < 60 && on(cx + sx * (d + 0.25), cy + sy * (d + 0.25))) d += 0.25; return d; };
    const pts = [[b.left + 1, cy], [b.right - 1, cy], [cx, b.top + 1], [cx, b.bottom - 1], [cx, cy]];
    const clean = pts.every(([x, y]) => on(x, y));
    return {
      cls: e.className,
      txt: (e.getAttribute('aria-label') || e.textContent || e.className).replace(/\s+/g, ' ').trim().slice(0, 35),
      w: b.width, h: b.height,
      rw: out(-1, 0) + out(1, 0), rh: out(0, -1) + out(0, 1),
      clean,
    };
  });
}, sel);

// A chip or a part of it: no higher than 32 px as drawn, its whole box its own, and a press reaches it on
// 44 px of height and of width (× and move: the 28 px they are drawn, between their neighbours)
const tagOk = (p) => p.h <= 32.5 && p.rh >= 43.5 && p.rw >= (/\bchipx\b/.test(p.cls) ? 27.5 : 43.5) && p.clean;
const tagSays = (list) => list.filter((p) => !tagOk(p)).map((p) => `${p.txt}:${p.w.toFixed(1)}x${p.h.toFixed(1)}/${p.rw.toFixed(1)}x${p.rh.toFixed(1)}:clean=${p.clean}`).join('; ') || `${list.length} ok`;

async function checkAlbumTagsAndComments(browser, { width, android = false, touch = true, zoom = false, layoutPhone = false }) {
  const at = `${android ? 'android' : layoutPhone ? 'layout-phone' : 'browser'}-${width}${zoom ? '-zoom170' : ''}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: touch, touch, fixtures });
  try {
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    if (layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
    const topComments = [
      { post: `pubky://${ME}/pub/social/v1/posts/001`, id: '001', author: ME, name: 'Owner', content: 'One reply test', at: Date.now() - 60000, replies: 1, mine: true },
      { post: `pubky://${THEM}/pub/social/v1/posts/002`, id: '002', author: THEM, name: 'Ann', content: 'Many replies test', at: Date.now() - 120000, replies: 1000, mine: false },
    ];
    let replies001 = [
      { post: `pubky://${ME}/pub/social/v1/posts/r1`, id: 'r1', author: ME, name: 'Owner', content: 'First reply', at: Date.now() - 30000, replies: 0, mine: true },
    ];
    let nextReply = 2;
    await page.route(/\/v1\/comments(\?.*)?$/, async (route) => {
      const req = route.request();
      const m = req.method();
      const u = new URL(req.url());
      if (m === 'GET') {
        const post = u.searchParams.get('post');
        if (post === topComments[0].post) return route.fulfill({ json: { indexed: true, comments: replies001 } });
        if (post === topComments[1].post) return route.fulfill({ json: { indexed: true, comments: [
          { post: `pubky://${ME}/pub/social/v1/posts/r201`, id: 'r201', author: ME, name: 'Owner', content: 'Reply A', at: Date.now() - 20000, replies: 0, mine: true },
          { post: `pubky://${THEM}/pub/social/v1/posts/r202`, id: 'r202', author: THEM, name: 'Ann', content: 'Reply B', at: Date.now() - 10000, replies: 0, mine: false },
        ] } });
        return route.fulfill({ json: { indexed: true, comments: topComments } });
      }
      if (m === 'POST') {
        const body = req.postDataJSON();
        const id = `r${nextReply++}`;
        const item = { post: `pubky://${ME}/pub/social/v1/posts/${id}`, id, author: ME, name: 'Owner', content: body.content, at: Date.now(), replies: 0, mine: true };
        if (body.reply_to === topComments[0].post) replies001 = [...replies001, item];
        return route.fulfill({ json: item });
      }
      if (m === 'DELETE') {
        const post = u.searchParams.get('post');
        replies001 = replies001.filter((c) => c.post !== post);
        return route.fulfill({ json: { ok: true } });
      }
      return route.fallback();
    });
    await page.setViewportSize({ width, height: 640 });
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#htags .ptag');
    await page.waitForSelector('#icomments .comment');
    // (the public tags and their faces are read after your own)
    await page.waitForFunction(() => !document.querySelector('#htags .tag-skel') && document.querySelector('#htags .ptag[data-htag-chip]'), null, { timeout: 6000 });
    if (zoom) { await textZoom(page, 170); await page.waitForTimeout(100); }

    const more = page.locator('#htags [data-htag-more]').first();
    const hasMore = await more.count() && await more.isVisible();
    check(hasMore, `${at} album +N is shown (${hasMore})`);
    if (hasMore) {
      const mBoxes = await measureEls(page, '#htags [data-htag-more]');
      check(mBoxes.length > 0 && mBoxes.every(tagOk), `${at} album +N reaches 44 px and is clean (${tagSays(mBoxes)})`);
    }

    const parts = await measureEls(page, '#htags button.ptag:not(.ptag-add)');
    check(parts.length > 0 && parts.every((p) => tagOk(p)),
      `${at} album small-view tag chips reach 44 px (${tagSays(parts)})`);

    const plus = await measureEls(page, '#htags .ptag-add');
    check(plus.length === 1 && plus.every((p) => Math.abs(p.w - 38) < 0.6 && Math.abs(p.h - 32) < 0.6 && p.rw >= 43.5 && p.rh >= 43.5),
      `${at} album .ptag-add stays 38x32 drawn with >= 44 reach (${plus.map((p) => `${p.w.toFixed(1)}x${p.h.toFixed(1)}->${p.rw.toFixed(1)}x${p.rh.toFixed(1)}`).join(', ')})`);

    if (hasMore) {
      await more.click();
      await page.waitForSelector('dialog.tagsheet[open] .tagfaces');
      const sheetKinds = await page.evaluate(() => ['[data-tsheet-open]', '[data-tsheet-del]', '[data-tsheet-move]', '.tagfaces'].filter((s) => ![...document.querySelectorAll(`dialog.tagsheet ${s}`)].some((e) => e.getClientRects().length)));
      check(!sheetKinds.length, `${at} album Tag sheet: every kind of control present (missing: ${sheetKinds.join(', ') || 'none'})`);
      const sheetBtns = await measureEls(page, 'dialog.tagsheet :is(.tsheet-acts button, .faces.tagfaces)');
      check(sheetBtns.length > 0 && sheetBtns.every((b) => b.h >= 43.5 && b.w >= 43.5 && b.clean), `${at} album Tag sheet buttons & faces >= 44 px (${sheetBtns.filter((b) => b.h < 43.5 || b.w < 43.5 || !b.clean).map((b) => `${b.txt}:${b.w.toFixed(1)}x${b.h.toFixed(1)}`).join('; ') || `${sheetBtns.length} ok`})`);
      const sheetChips = await measureEls(page, 'dialog.tagsheet .tsheet-row .ptag');
      check(sheetChips.length > 0 && sheetChips.every((b) => b.rh >= 43.5 && b.rw >= 43.5 && b.clean), `${at} album Tag sheet .ptag chips reach >= 44 px cleanly (${sheetChips.filter((b) => b.rh < 43.5 || b.rw < 43.5 || !b.clean).map((b) => `${b.txt}:${b.rw.toFixed(1)}x${b.rh.toFixed(1)}:clean=${b.clean}`).join('; ') || `${sheetChips.length} ok`})`);
      const spill = await page.evaluate(() => [...document.querySelectorAll('dialog.tagsheet .tagfaces')].filter((f) => f.getClientRects().length).map((f) => { const b = f.getBoundingClientRect(); return Math.max(0, ...[...f.children].map((c) => { const r = c.getBoundingClientRect(); return Math.max(b.left - r.left, r.right - b.right); })); }));
      check(spill.every((x) => x < 1), `${at} album Tag sheet: faces stay inside their button (${spill.map((x) => x.toFixed(1)).join(', ')})`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog.tagsheet[open]'));
    }

    // Comment reply count singular/plural + button tap targets
    const replyLabels = await page.locator('#icomments [data-creplies]').allTextContents();
    check(replyLabels[0]?.trim() === '1 reply' && replyLabels[1]?.trim() === '1,000 replies',
      `${at} comment replies labels ("${replyLabels.join('", "')}")`);

    await page.locator('#icomments [data-creply]').first().click();
    await page.waitForSelector('#icomments .comment-sub form.comment-form button');
    const cBtns = await measureEls(page, '#icomments :is(.comment, .comment-form) .btn.sm');
    check(cBtns.length >= 5 && cBtns.every((b) => b.w >= 44 && b.h >= 44 && b.rw >= 44 && b.rh >= 44 && b.clean),
      `${at} comment and form buttons >= 44 px (${cBtns.filter((b) => b.w < 44 || b.h < 44 || b.rw < 44 || b.rh < 44 || !b.clean).map((b) => `${b.txt}:${b.w.toFixed(1)}x${b.h.toFixed(1)}/${b.rw.toFixed(1)}x${b.rh.toFixed(1)}`).join('; ') || `${cBtns.length} ok`})`);

    // Opened, the count is that of the replies listed; adding and deleting replies updates it down to 0
    const firstComment = page.locator('#icomments .comment').first();
    await firstComment.locator('[data-creplies]').click();
    const repliesListed = await page.waitForFunction(() => document.querySelectorAll('#icomments .comment .comment-sub .comment').length === 1, null, { timeout: 4000 }).then(() => true, () => false);
    check(repliesListed && (await firstComment.locator('[data-creplies]').textContent()).trim() === '1 reply', `${at} opening 1-reply thread keeps count at 1 reply`);
    await firstComment.locator(':scope > .comment-sub > form.comment-form textarea').fill('Added reply');
    await firstComment.locator(':scope > .comment-sub > form.comment-form button').click();
    const addedOk = await page.waitForFunction(() => {
      const c = document.querySelector('#icomments .comment');
      return c && c.querySelectorAll(':scope > .comment-sub .comment').length === 2 && c.querySelector('[data-creplies]')?.textContent.trim() === '2 replies';
    }, null, { timeout: 4000 }).then(() => true, () => false);
    check(addedOk, `${at} posting a reply adds it and updates count to 2 replies`);
    for (const wantCount of ['1 reply', null]) {
      await firstComment.locator(':scope > .comment-sub .comment [data-cdel]').first().click();
      await page.locator('dialog.dialog[open] .choice.danger').click();
      const delOk = await page.waitForFunction((want) => {
        const c = document.querySelector('#icomments .comment');
        const b = c && c.querySelector(':scope > .toolbar [data-creplies]');
        return want ? b && b.textContent.trim() === want : !b;
      }, wantCount, { timeout: 4000 }).then(() => true, () => false);
      check(delOk, `${at} deleting a reply updates count (${wantCount || 'hidden at 0'})`);
    }
    const opened = await page.evaluate(() => { const li = [...document.querySelectorAll('#icomments .comment')].filter((c) => !c.closest('.comment-sub'))[1]; li.dataset.long = ''; li.querySelector(':scope > .toolbar [data-creplies]').click(); return li.dataset.cpost; });
    await page.waitForFunction(() => document.querySelectorAll('#icomments [data-long] > .comment-sub .comment').length === 2, null, { timeout: 4000 });
    check(/002$/.test(opened), `${at} the long thread is the one opened (${opened})`);
    check(await page.evaluate(() => [...document.querySelectorAll('#icomments [data-creplies]')].filter((b) => !b.closest('.comment-sub')).map((b) => b.textContent.trim()).join()) === '1,000 replies', `${at} a thread longer than what is listed keeps its count`);
    const overAlbum = await page.evaluate(() => { const m = document.querySelector('#main'); const d = document.documentElement; return Math.max(m.scrollWidth - m.clientWidth, d.scrollWidth - d.clientWidth); });
    check(overAlbum <= 0, `${at} album no horizontal overflow (${overAlbum})`);
    if (layoutPhone) {
      // (a phone held sideways: every side as upright, 24 px over 720 px and 14 px below; with a notch, here
      // 47 px put in for the safe area, the frame's parts keep clear of it and the sticky heading still
      // reaches both edges. The heading shows only after a scroll, so it is shown here to be measured)
      const was = page.viewportSize();
      const sides = () => page.evaluate(() => {
        const m = document.querySelector('#main'); const d = document.documentElement; const head = m.querySelector(':scope > .stickyhead');
        const pad = (e) => { const c = getComputedStyle(e); return `${parseFloat(c.paddingLeft)}/${parseFloat(c.paddingRight)}`; };
        const was = head.hidden; head.hidden = false; head.style.setProperty('display', 'flex', 'important');
        const q = head.getBoundingClientRect(); const b = m.getBoundingClientRect();
        const o = [`main ${pad(m)}`, `head ${Math.round(q.left - b.left)}..${Math.round(q.right - b.left - m.clientWidth)} ${pad(head)}`, `top ${pad(document.querySelector('.topbar'))}`, `bar ${pad(document.querySelector('.player'))}`, `nav ${pad(document.querySelector('.bottomnav'))}`, `over ${Math.max(m.scrollWidth - m.clientWidth, d.scrollWidth - d.clientWidth)}`];
        head.hidden = was; head.style.removeProperty('display');
        document.body.classList.add('kiosk'); o.push(`full ${pad(m)}`); document.body.classList.remove('kiosk');
        return o.join(', ');
      });
      for (const notch of [0, 47]) {
        if (notch) await page.evaluate(async (n) => { const s = new CSSStyleSheet(); s.replaceSync((await (await fetch('/app.css')).text()).replace(/env\(safe-area-inset-(left|right)(, 0px)?\)/g, `${n}px`)); document.adoptedStyleSheets = [s]; }, notch);
        for (const [w, h, x] of [[844, 390, 24], [667, 375, 14]]) {
          await page.setViewportSize({ width: w, height: h }); await page.waitForFunction((n) => innerWidth === n, w);
          const at2 = (l, r) => `${Math.max(l, notch)}/${Math.max(r, notch)}`;
          const want = `main ${at2(x, x)}, head 0..0 ${at2(x, x)}, top ${at2(14, 6)}, bar ${at2(12, 4)}, nav ${at2(4, 4)}, over 0, full 0/0`;
          const got = await sides();
          check(got === want, `${at} held sideways at ${w}${notch ? ' with a notch' : ''} (${got}${got === want ? '' : `; want ${want}`})`);
        }
      }
      await page.evaluate(() => { document.adoptedStyleSheets = []; });
      await page.setViewportSize(was);
    }
    if (width === 360 && !android && !zoom) {
      await page.locator('#htags').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `album-tags-${at}.png`) });
      await page.locator('#icomments').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `album-comments-${at}.png`) });
    }

    // Genres + /tag/a
    await fx.go(page, '/genres');
    await page.waitForSelector('[data-mytag]');
    if (zoom) { await textZoom(page, 170); await page.waitForTimeout(100); }
    const gTags = await measureEls(page, '[data-mytag]');
    check(gTags.length >= 4 && gTags.every(tagOk),
      `${at} /genres .ptag reaches 44 px (${tagSays(gTags)})`);
    if (width === 360 && !android && !zoom) await page.screenshot({ path: path.join(SHOTS, `genres-${at}.png`) });

    await fx.go(page, '/tag/a,electronic');
    await page.waitForSelector('#tagpicked .ptag');
    await page.waitForSelector('#tagcotags .ptag');
    if (zoom) { await textZoom(page, 170); await page.waitForTimeout(100); }
    const tTags = await measureEls(page, '#tagpicked :is(.chiplink, .chipx), #tagcotags .ptag');
    check(tTags.length >= 4 && tTags.every(tagOk),
      `${at} /tag/a,electronic tags reach 44 px (${tagSays(tTags)})`);

    const overTag = await page.evaluate(() => { const m = document.querySelector('#main'); const d = document.documentElement; return Math.max(m.scrollWidth - m.clientWidth, d.scrollWidth - d.clientWidth); });
    check(overTag <= 0, `${at} /tag/a,electronic no horizontal overflow (${overTag})`);
    check(!state.errors.length, `${at} no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function checkDesktopCompact(browser) {
  const { page, context, state } = await fx.create(browser, 1280, { fixtures });
  try {
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#htags .ptag');
    await page.waitForSelector('#icomments .comment');
    const replyLabels = await page.locator('#icomments [data-creplies]').allTextContents();
    check(replyLabels[0]?.trim() === '1 reply', `desktop 1280 comment reply singular ("${replyLabels[0]}")`);
    const tagH = await page.locator('#htags .ptag').first().evaluate((e) => e.getBoundingClientRect().height);
    const btnH = await page.locator('#icomments .comment .btn.sm').first().evaluate((e) => e.getBoundingClientRect().height);
    check(tagH < 40 && btnH < 40, `desktop 1280 keeps compact tags (${tagH.toFixed(1)}) and comment buttons (${btnH.toFixed(1)})`);
    check(!state.errors.length, `desktop 1280 no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await checkAlbumTagsAndComments(browser, { width: 320 });
    await checkAlbumTagsAndComments(browser, { width: 360 });
    await checkAlbumTagsAndComments(browser, { width: 360, android: true });
    await checkAlbumTagsAndComments(browser, { width: 412 });
    await checkAlbumTagsAndComments(browser, { width: 360, zoom: true });
    await checkAlbumTagsAndComments(browser, { width: 800, touch: false, layoutPhone: true });
    await checkDesktopCompact(browser);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
