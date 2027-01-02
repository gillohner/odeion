// On a phone a shared collection's and a smart collection's buttons look like an album's: Play, Follow and Shuffle
// 48 px tall, a shared collection's Duplicate and Copy link plain 48 px icons on the right (Duplicate was an
// outlined box beside a plain Copy link, both 44 px), a smart collection's Edit on the right. Where the row is
// short for its words (a 320 px phone, a larger font size) the album's steps keep it one line: Copy link wrapped
// alone onto a second line on every 320 px phone, and Edit at 130 %. Follow keeps the width of Following at both
// phone and desktop widths (before, tapping Follow or loading an already-followed collection on desktop shifted
// Duplicate and Copy link 19 px right; and while spinning with its icon hidden on narrow/zoomed phones, Follow
// or Following widened and pushed Duplicate/Copy link onto a second row, fixed by centering the spinner over
// hidden words, including forced colours).
// Real UI in Chromium against fixtures (no node), phones at 320, 360 and 412 px (also with the Android app's
// pmDesktop and Android's font size as text zoom), forced colours, and desktop/tablet 600–1280 px.
//   node tools/ui-shared-smart-hero-size.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'shared-smart-hero-size-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
// Android's font size as the app's WebView applies it (text zoom; as ui-text-zoom-fit.js)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const PK = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o'; const SH = '0035WKVKQDHSM';
const LINK = `pubky://${PK}/pub/social/v1/posts/${SH}`;
const SHARED = `/shared/${PK}/${SH}`;
const lib = { service: 'library', label: 'Your library' };
const item = (i, t, uri) => ({ index: i, uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: lib, sources: [] });
const sm = { id: 'sm-1', name: 'Evening Smart', reach: 'me', tags: ['ambient'], rules: [], matches: 'all', sort: 'random', limit: 100 };
const smItem = (t) => ({ uri: t.canonical_uri, track: t, track_id: t.id, plays_from: lib, sources: [] });
const fixtures = {
  ...fx.twoSongs,
  [`/shared/${PK}/playlists/${SH}`]: { body: { summary: { id: SH, name: 'Night Tapes', link: LINK }, entries: [{ kind: 'track', uri: fx.SONG }, { kind: 'track', uri: fx.SONG2 }], play_from: { items: [item(0, fx.track, fx.SONG), item(1, fx.track2, fx.SONG2)] } } },
  '/smart': { body: [sm] },
  '/smart/sm-1/tracks': { body: { playlist: sm, matched: 2, tracks: [fx.track, fx.track2], items: [smItem(fx.track), smItem(fx.track2)] } },
};

// The hero's button row: each shown button's id, size, left edge, whether it is plain (no border, no fill),
// how many lines it takes, and sideways scroll
const row = (page, play) => page.evaluate((play) => {
  const el = document.querySelector(`#main .hero .actions:has(> #${play})`);
  if (!el) return null;
  const er = el.getBoundingClientRect();
  const boxes = [...el.children].filter((e) => e.getClientRects().length).map((e) => {
    const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    return { id: e.id, w: Math.round(r.width), h: Math.round(r.height), l: Math.round(r.left), right: Math.round(er.right - r.right), top: r.top, bottom: r.bottom, plain: cs.borderTopWidth === '0px' && cs.backgroundColor === 'rgba(0, 0, 0, 0)' };
  });
  let lines = 0; let bottom = -1e9;
  for (const b of [...boxes].sort((a, c) => a.top - c.top)) { if (b.top >= bottom - 1) { lines++; bottom = b.bottom; } else bottom = Math.max(bottom, b.bottom); }
  return { boxes, lines, overflow: document.documentElement.scrollWidth - innerWidth };
}, play);
const fmt = (r) => r.boxes.map((b) => `${b.id}:${b.w}×${b.h}@${b.l}`).join(' ');
const byId = (r, id) => r && r.boxes.find((b) => b.id === id);
const until = async (fn, ms = 10000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await new Promise((r) => setTimeout(r, 30)); } };
const spinState = (page, id) => page.evaluate((id) => {
  const e = document.getElementById(id);
  if (!e) return null;
  const cs = getComputedStyle(e);
  return {
    icon: !!e.querySelector('.ic')?.getClientRects().length,
    spins: e.classList.contains('is-spinning') || e.classList.contains('starting'),
    busy: e.getAttribute('aria-busy') === 'true',
    fill: cs.webkitTextFillColor,
    own: cs.forcedColorAdjust === 'none',
    over: getComputedStyle(e, '::after').position === 'absolute',
  };
}, id);
const attachBookmarks = async (page, initial = []) => {
  let posts = [...initial];
  let held = null;
  let getHold = null;
  const hold = () => { let go; const p = new Promise((r) => { go = r; }); const t = setTimeout(go, 10000); held = { p, go: () => { clearTimeout(t); go(); } }; return held; };
  const holdGet = () => { let go; const p = new Promise((r) => { go = r; }); const t = setTimeout(go, 10000); getHold = { p, go: () => { clearTimeout(t); go(); } }; return getHold; };
  await page.route(/\/v1\/bookmarks(\?|$)/, async (r) => {
    const m = r.request().method();
    const json = (body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (m === 'GET') {
      if (getHold) { const g = getHold; getHold = null; await g.p; }
      return json({ uris: [], posts: [...posts], tracks: [], albums: [], artists: [], other: [] });
    }
    if (held) { const h = held; held = null; await h.p; }
    if (m === 'PUT') {
      const b = r.request().postDataJSON();
      if (b && b.uri && !posts.includes(b.uri)) posts.push(b.uri);
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      const u = new URL(r.request().url()).searchParams.get('uri');
      posts = posts.filter((x) => x !== u);
      return json({ ok: true });
    }
    return r.fallback();
  });
  return { hold, holdGet };
};
const checkFollowRoundTrip = async (page, at, baseSh, bm, { forced = false, checkOverlay = true } = {}) => {
  const f1 = byId(baseSh, 'shfollow');
  const toggleAndCheck = async (targetPressed, what) => {
    const wasState = await spinState(page, 'shfollow');
    const h = bm.hold();
    let spinSh = null;
    let spinInfo = null;
    try {
      await page.click('#shfollow');
      await page.mouse.move(1, 1);
      const spun = await until(async () => {
        const s = await spinState(page, 'shfollow');
        return s && s.spins ? s : null;
      });
      if (spun) {
        spinInfo = spun;
        spinSh = await row(page, 'shplay');
      }
      check(!!spun, `${at}: ${what} spins while waiting`);
    } finally { h.go(); }
    if (spinSh && spinInfo) {
      const sf = byId(spinSh, 'shfollow');
      check(f1 && sf && f1.w === sf.w && f1.h === sf.h, `${at}: ${what}'s spinner keeps Follow size (${f1 && `${f1.w}×${f1.h}`} → ${sf && `${sf.w}×${sf.h}`})`);
      check(spinSh.lines === baseSh.lines && ['shcopy', 'shlink'].every((id) => byId(baseSh, id).l === byId(spinSh, id).l && Math.round(byId(baseSh, id).top) === Math.round(byId(spinSh, id).top)), `${at}: ${what}'s spinner keeps Duplicate and Copy link in place (${fmt(baseSh)} → ${fmt(spinSh)})`);
      if (checkOverlay && wasState && !wasState.icon) {
        check(spinInfo.over && spinInfo.fill === 'rgba(0, 0, 0, 0)' && (!forced || spinInfo.own), `${at}: ${what}'s spinner centers over hidden words (${JSON.stringify(spinInfo)})`);
      }
    }
    await page.waitForSelector(`#shfollow[aria-pressed="${targetPressed}"]:not(.is-busy)`, { timeout: 10000 });
    await page.waitForTimeout(100);
    const settledSh = await row(page, 'shplay');
    const sf2 = byId(settledSh, 'shfollow');
    check(f1 && sf2 && f1.w === sf2.w && f1.h === sf2.h, `${at}: ${what} settled keeps Follow size (${f1 && `${f1.w}×${f1.h}`} → ${sf2 && `${sf2.w}×${sf2.h}`})`);
    check(settledSh && settledSh.lines === baseSh.lines && ['shcopy', 'shlink'].every((id) => byId(baseSh, id).l === byId(settledSh, id).l && Math.round(byId(baseSh, id).top) === Math.round(byId(settledSh, id).top)), `${at}: ${what} settled keeps Duplicate and Copy link in place (${fmt(baseSh)} → ${fmt(settledSh)})`);
    check(settledSh && settledSh.overflow <= 0, `${at}: ${what} settled has no sideways scroll (${settledSh && settledSh.overflow})`);
    return settledSh;
  };
  const followingSh = await toggleAndCheck('true', 'Follow');
  await toggleAndCheck('false', 'Following');
  return followingSh;
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const w of [320, 360, 412]) for (const android of [false, true]) for (const k of [1, 1.3, 2]) {
      if (android && k === 2) continue;
      const at = `${w}${android ? '-android' : ''} at ${Math.round(k * 100)} %`;
      const { context, page, state } = await fx.create(browser, w, { mobile: true, tracks: [fx.track, fx.track2], fixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        const bm = await attachBookmarks(page);

        // Shared collection: Play, Follow, Duplicate, Copy link
        await fx.go(page, SHARED); await page.waitForSelector('#main .hero .actions > #shplay');
        await page.waitForSelector('#shfollow.btn:not([disabled])', { timeout: 15000 });
        if (k !== 1) await textZoom(page, k);
        await page.waitForTimeout(300);
        const sh = await row(page, 'shplay');
        check(sh && sh.boxes.map((b) => b.id).join(' ') === 'shplay shfollow shcopy shlink', `${at}: the shared collection's row is Play, Follow, Duplicate, Copy link (${sh && fmt(sh)})`);
        check(sh && sh.boxes.slice(0, 2).every((b) => b.h === 48), `${at}: shared Play and Follow are 48 px tall (${sh && fmt(sh)})`);
        const icons = sh ? sh.boxes.slice(2) : [];
        const want = w >= 360 && k === 1 ? [48] : [44, 48];
        check(icons.length === 2 && icons.every((b) => b.w === b.h && want.includes(b.w) && b.w === icons[0].w && b.plain), `${at}: Duplicate and Copy link are plain ${want.join(' or ')} px icons of one size (${sh && fmt(sh)})`);
        const one = !(w === 320 && k === 2);
        check(sh && (one ? sh.lines === 1 : sh.lines <= 2), `${at}: the shared row takes ${one ? 'one line' : 'at most two lines, as an album does'} (${sh && sh.lines})`);
        if (one) check(sh && Math.abs(byId(sh, 'shlink').right) <= 1, `${at}: Copy link ends the row on the right (${sh && byId(sh, 'shlink').right} px from the end)`);
        check(sh && sh.overflow <= 0, `${at}: nothing scrolls sideways on the shared collection (${sh && sh.overflow})`);
        if (k !== 2) await page.locator('#main .hero').screenshot({ path: path.join(SHOTS, `shared-${w}${android ? '-android' : ''}-${Math.round(k * 100)}.png`) });
        // Tapping Follow and Following (including while spinning): neither button nor the icons move or change size
        await checkFollowRoundTrip(page, at, sh, bm);

        // Smart collection: Play, Shuffle, Edit
        await fx.go(page, '/smart/sm-1'); await page.waitForSelector('#main .hero .actions > #smshuffle');
        if (k !== 1) await textZoom(page, k);
        await page.waitForTimeout(300);
        const smr = await row(page, 'smplay');
        check(smr && smr.boxes.map((b) => b.id).join(' ') === 'smplay smshuffle smedit', `${at}: the smart collection's row is Play, Shuffle, Edit (${smr && fmt(smr)})`);
        check(smr && smr.boxes.every((b) => b.h === 48), `${at}: smart Play, Shuffle and Edit are 48 px tall (${smr && fmt(smr)})`);
        check(smr && smr.lines === 1, `${at}: the smart row takes one line (${smr && smr.lines})`);
        check(smr && Math.abs(byId(smr, 'smedit').right) <= 1, `${at}: Edit ends the row on the right (${smr && byId(smr, 'smedit').right} px from the end)`);
        check(smr && smr.overflow <= 0, `${at}: nothing scrolls sideways on the smart collection (${smr && smr.overflow})`);
        if (k !== 2) await page.locator('#main .hero').screenshot({ path: path.join(SHOTS, `smart-${w}${android ? '-android' : ''}-${Math.round(k * 100)}.png`) });
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // Follow can't be read (its line is a note with Try again): the note keeps its own size
    {
      const { context, page } = await fx.create(browser, 360, { mobile: true, tracks: [fx.track, fx.track2], fixtures: { ...fixtures, '/bookmarks': { status: 500, body: { error: 'down' } } } });
      try {
        await fx.go(page, SHARED); await page.waitForSelector('#main .hero .actions > #shplay');
        await page.waitForSelector('span#shfollow', { timeout: 15000 });
        const r = await page.evaluate(() => { const s = document.querySelector('span#shfollow'); const cs = getComputedStyle(s); return { minW: cs.minWidth, minH: cs.minHeight }; });
        check(r.minW === 'auto' || r.minW === '0px', `360, Follow unavailable: the note has no button width (${r.minW})`);
        check(r.minH === 'auto' || r.minH === '0px', `360, Follow unavailable: the note has no button height (${r.minH})`);
        const sh = await row(page, 'shplay');
        check(sh && sh.overflow <= 0, `360, Follow unavailable: nothing scrolls sideways (${sh && sh.overflow})`);
      } finally { await context.close(); }
    }

    // Forced colours on a narrow/zoomed phone (360 at 200 %): Follow and Play spinners keep their own words unseen
    {
      const at = '360 at 200 % forced colours';
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, tracks: [fx.track, fx.track2], fixtures });
      try {
        await page.emulateMedia({ forcedColors: 'active' });
        const bm = await attachBookmarks(page);
        await fx.go(page, SHARED); await page.waitForSelector('#shfollow.btn:not([disabled])', { timeout: 15000 });
        await textZoom(page, 2);
        await page.waitForTimeout(300);
        const sh = await row(page, 'shplay');
        await checkFollowRoundTrip(page, at, sh, bm, { forced: true });
        await page.click('#shplay');
        const pSpin = await until(async () => { const s = await spinState(page, 'shplay'); return s && s.spins ? s : null; });
        check(!!pSpin && pSpin.over && pSpin.fill === 'rgba(0, 0, 0, 0)' && pSpin.own, `${at}: Play spinner keeps its word unseen in forced colours (${JSON.stringify(pSpin)})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // Desktop and tablet (600–1280 px): Follow keeps Following's width so Duplicate and Copy link stay put, and row keeps compact desktop sizing
    for (const w of [1280, 1024, 920, 768, 600]) {
      const at = `${w}`;
      const { context, page, state } = await fx.create(browser, w, { tracks: [fx.track, fx.track2], fixtures });
      try {
        const bm = await attachBookmarks(page);
        await fx.go(page, SHARED); await page.waitForSelector('#shfollow.btn:not([disabled])', { timeout: 15000 });
        const sh = await row(page, 'shplay');
        check(sh && sh.boxes.map((b) => b.id).join(' ') === 'shplay shfollow shcopy shlink' && sh.lines === 1, `${at}: shared collection hero buttons on one row (${sh && fmt(sh)})`);
        check(sh && sh.boxes.every((b) => b.h < 44), `${at}: shared collection's row keeps compact buttons (${sh && fmt(sh)})`);
        if (w > 900) check(sh && !byId(sh, 'shcopy').plain, `${at}: Duplicate keeps its worded pill above 900 px (${sh && fmt(sh)})`);
        await page.locator('#main .hero').screenshot({ path: path.join(SHOTS, `shared-${w}-follow.png`) });
        await checkFollowRoundTrip(page, at, sh, bm, { checkOverlay: false });
        if (w === 1280) {
          await fx.go(page, '/smart/sm-1'); await page.waitForSelector('#main .hero .actions > #smshuffle');
          const smr = await row(page, 'smplay');
          check(smr && smr.boxes.every((b) => b.h < 44) && smr.lines === 1, `1280: the smart collection's row keeps its compact buttons (${smr && fmt(smr)})`);
        }
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // Already followed when /bookmarks answers at 1280 px: hidden placeholder matches Following width so icons don't shift on load
    {
      const at = '1280-pre-followed';
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [fx.track, fx.track2], fixtures });
      try {
        const bm = await attachBookmarks(page, [LINK]);
        const h = bm.holdGet();
        try {
          await fx.go(page, SHARED);
          await page.waitForSelector('#shcopy');
          const beforeLoad = await row(page, 'shplay');
          h.go();
          await page.waitForSelector('#shfollow[aria-pressed="true"]:not([disabled])', { timeout: 10000 });
          const afterLoad = await row(page, 'shplay');
          check(['shcopy', 'shlink'].every((id) => byId(beforeLoad, id).l === byId(afterLoad, id).l && Math.round(byId(beforeLoad, id).top) === Math.round(byId(afterLoad, id).top)), `${at}: Duplicate and Copy link stay put when /bookmarks resolves to Following (${fmt(beforeLoad)} → ${fmt(afterLoad)})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
        } finally { h.go(); }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
