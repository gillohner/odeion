// On a phone a shared collection's and a smart collection's buttons look like an album's: Play, Follow and Shuffle
// 48 px tall, a shared collection's Duplicate and Copy link plain 48 px icons on the right (Duplicate was an
// outlined box beside a plain Copy link, both 44 px), a smart collection's Edit on the right. Where the row is
// short for its words (a 320 px phone, a larger font size) the album's steps keep it one line: Copy link wrapped
// alone onto a second line on every 320 px phone, and Edit at 130 %. Follow keeps the width of Following, so
// tapping it doesn't move Duplicate and Copy link (it grew 19 px and at 360 px and 130 % pushed Copy link down).
// Desktop is unchanged.
// Real UI in Chromium against fixtures (no node), phones at 320, 360 and 412 px (also with the Android app's
// pmDesktop), Android's font size as text zoom, and 1280 px.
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

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const w of [320, 360, 412]) for (const android of [false, true]) for (const k of [1, 1.3, 2]) {
      if (android && k === 2) continue;
      const at = `${w}${android ? '-android' : ''} at ${Math.round(k * 100)} %`;
      const { context, page, state } = await fx.create(browser, w, { mobile: true, tracks: [fx.track, fx.track2], fixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });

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
        // Tapping Follow: it says Following, and neither it nor the icons move or change size
        await page.click('#shfollow');
        await page.waitForSelector('#shfollow[aria-pressed="true"]', { timeout: 10000 });
        await page.waitForTimeout(150);
        const sh2 = await row(page, 'shplay');
        const f1 = byId(sh, 'shfollow'); const f2 = byId(sh2, 'shfollow');
        check(f1 && f2 && f1.w === f2.w && f1.h === f2.h, `${at}: Follow and Following are one size (${f1 && `${f1.w}×${f1.h}`} → ${f2 && `${f2.w}×${f2.h}`})`);
        check(sh2 && sh2.lines === sh.lines && ['shcopy', 'shlink'].every((id) => byId(sh, id).l === byId(sh2, id).l && Math.round(byId(sh, id).top) === Math.round(byId(sh2, id).top)), `${at}: Duplicate and Copy link stay where they were after Follow (${fmt(sh)} → ${sh2 && fmt(sh2)})`);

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

    // Desktop keeps its compact rows
    {
      const { context, page } = await fx.create(browser, 1280, { tracks: [fx.track, fx.track2], fixtures });
      try {
        await fx.go(page, SHARED); await page.waitForSelector('#shfollow.btn:not([disabled])', { timeout: 15000 });
        const sh = await row(page, 'shplay');
        check(sh && sh.boxes.every((b) => b.h < 44) && sh.lines === 1 && !byId(sh, 'shcopy').plain, `1280: the shared collection's row keeps its compact buttons (${sh && fmt(sh)})`);
        await fx.go(page, '/smart/sm-1'); await page.waitForSelector('#main .hero .actions > #smshuffle');
        const smr = await row(page, 'smplay');
        check(smr && smr.boxes.every((b) => b.h < 44) && smr.lines === 1, `1280: the smart collection's row keeps its compact buttons (${smr && fmt(smr)})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
