// On a phone a person's Follow row is sized as an album's Play row: Follow and the pubky.app link are 48 px tall,
// Follow is as wide as Following, so tapping it moves nothing (before, "Following" pushed the link down a row at
// 320 px), and the link reads only "pubky.app" (its name is still "Profile on pubky.app"), so both keep one row
// at 320, 360 and 412 px and with Android's larger font sizes (text zoom 130 %, and 200 % from 360 px, where both
// drop their icons). While Follow or unfollow is on its way the spinner moves nothing either: it takes the icon's
// place, or stands over the word where the icon is dropped, which waits unseen (also in forced colours).
// The desktop layout keeps the whole words, and there too Follow is as wide as Following, so the link stays put.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-person-follow-row.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'person-follow-row-shots'));
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const profile = (following) => ({ id: PK, name: 'Ada', avatar: null, you: false, following, follow_known: true, known: true, followers: 3, following_count: 2, profile_url: `https://pubky.app/profile/${PK}`, links: [], tags: [['ambient', 4]], tagged: [], followed_by: false });
// Android's font size is text zoom in the WebView; Chromium shows it with these flags (ui-text-zoom-fit.js)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
// [width, text zoom, Android stub, phone layout, forced colours]
const CASES = [
  [320, 1, true, true], [320, 1.3, true, true], [360, 1, true, true], [360, 1.3, false, true], [360, 2, false, true],
  [412, 1, false, true], [412, 1.3, true, true], [412, 2, false, true], [360, 2, false, true, true], [1280, 1, false, false], [1024, 1, false, false], [768, 1, false, false],
];

const measure = (page) => page.evaluate(() => {
  const box = (e) => { if (!e || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return { top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), l: Math.round(r.left), r: Math.round(r.right) }; };
  const f = document.querySelector('#pfollow'); const l = document.querySelector('#pfollowArea .actions > a.btn');
  return { f: box(f), l: box(l), fText: f?.innerText.trim(), lText: l?.innerText.trim(), icon: !!f?.querySelector('.ic')?.getClientRects().length, spins: !!f?.classList.contains('is-spinning'), busy: f?.getAttribute('aria-busy') === 'true', fill: f && getComputedStyle(f).webkitTextFillColor, own: f && getComputedStyle(f).forcedColorAdjust === 'none', over: f && getComputedStyle(f, '::after').position === 'absolute', ov: document.documentElement.scrollWidth - innerWidth };
});

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const [w, k, android, phone, forced] of CASES) {
      const at = `${w}${android ? ' Android' : ''}${k !== 1 ? ` ${Math.round(k * 100)} %` : ''}${forced ? ' forced colours' : ''}`;
      let following = false; const sent = [];
      let held = null; // (the follow request waits for let go, 10 s at most)
      const hold = () => { let go; const p = new Promise((r) => { go = r; }); const t = setTimeout(go, 10000); held = { p, go: () => { clearTimeout(t); go(); } }; };
      const { page, context, state } = await fx.create(browser, w, { ...(phone ? { mobile: true } : {}), fixtures: { [`/shared/${PK}/playlists`]: { body: [] } } });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (forced) await page.emulateMedia({ forcedColors: 'active' });
        await page.route((u) => u.pathname.startsWith(`/v1/profiles/${PK}`), async (r) => {
          const m = r.request().method(); const p = new URL(r.request().url()).pathname;
          const json = (body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
          if (p.endsWith('/follow')) { sent.push(m); await held?.p; following = m === 'PUT'; return json({ following }); }
          return json(profile(following));
        });
        await fx.go(page, `/person/${PK}`);
        const drawn = !!await until(() => page.evaluate(() => !!document.querySelector('#pfollow') && !!document.querySelector('#pfollowArea .actions > a.btn')));
        check(drawn, `${at}: Follow and the pubky.app link are drawn`);
        if (!drawn) continue;
        if (k !== 1) await textZoom(page, k);
        await sleep(250);
        const a = await measure(page);
        if (phone) {
          check(a.f.h === 48 && a.l.h === 48, `${at}: Follow and the link are 48 px tall, as an album's Play (${a.f.h} / ${a.l.h})`);
          check(a.lText === 'pubky.app', `${at}: the link reads "pubky.app" (${JSON.stringify(a.lText)})`);
        } else {
          check(a.lText === 'Profile on pubky.app', `${at}: the desktop layout keeps "Profile on pubky.app" (${JSON.stringify(a.lText)})`);
        }
        check(await page.getByRole('link', { name: 'Profile on pubky.app', exact: true }).count() === 1, `${at}: the link's name is "Profile on pubky.app"`);
        check(a.f.top === a.l.top, `${at}: Follow and the link share one row (tops ${a.f.top} / ${a.l.top})`);
        check(a.ov <= 0, `${at}: no sideways scroll (${a.ov})`);
        await page.screenshot({ path: path.join(shots, `${at.replace(/[ %]+/g, '-').replace(/-$/, '')}-follow.png`) });

        // (pressed, with the request on its way: nothing moves, and the word is not under the spinner)
        const press = async (was, what) => {
          hold();
          try {
            await page.click('#pfollow'); await page.mouse.move(1, 1);
            const s = await until(async () => { const v = await measure(page); return v.spins && v.f && v.l ? v : null; });
            check(!!s, `${at}: ${what} spins while it is sent`);
            if (!s) return;
            check(s.f.w === was.f.w && s.f.h === was.f.h && s.l.l === was.l.l && s.l.top === was.l.top, `${at}: ${what}'s spinner moves nothing (${was.f.w}×${was.f.h} → ${s.f.w}×${s.f.h}, link ${was.l.l},${was.l.top} → ${s.l.l},${s.l.top})`);
            check(was.icon ? !s.over && s.fill !== 'rgba(0, 0, 0, 0)' : s.over && s.fill === 'rgba(0, 0, 0, 0)' && (!forced || s.own), `${at}: ${what}'s spinner ${was.icon ? 'takes the icon\'s place' : 'stands over the word, which waits unseen'} (${JSON.stringify({ over: s.over, fill: s.fill, own: s.own })})`);
            await page.screenshot({ path: path.join(shots, `${at.replace(/[ %]+/g, '-').replace(/-$/, '')}-${what.replace(/\W+/g, '-')}-sending.png`) });
          } finally { held.go(); held = null; }
        };
        await press(a, 'Follow');
        const b = await until(async () => { const v = await measure(page); return v.fText === 'Following' && v.f && v.l && !v.busy ? v : null; });
        check(!!b, `${at}: Follow becomes Following (${JSON.stringify(b && b.fText)})`);
        if (b) {
          check(JSON.stringify(sent) === '["PUT"]', `${at}: Follow is sent once (${JSON.stringify(sent)})`);
          check(b.f.top === b.l.top, `${at}: after Follow both still share one row (tops ${b.f.top} / ${b.l.top})`);
          check(b.f.w === a.f.w && b.l.l === a.l.l, `${at}: Following is as wide as Follow and the link stays where it was (${a.f.w} → ${b.f.w}, left ${a.l.l} → ${b.l.l})`);
          await page.screenshot({ path: path.join(shots, `${at.replace(/[ %]+/g, '-').replace(/-$/, '')}-following.png`) });
          await press(b, 'Following');
          const c = await until(async () => { const v = await measure(page); return v.fText === 'Follow' && v.f && v.l && !v.busy ? v : null; });
          check(!!c && JSON.stringify(sent) === '["PUT","DELETE"]', `${at}: Following becomes Follow again (${JSON.stringify(sent)})`);
          if (c) check(c.f.w === a.f.w && c.l.l === a.l.l && c.l.top === a.l.top, `${at}: and the row is as at the start (${a.f.w} → ${c.f.w}, left ${a.l.l} → ${c.l.l})`);
        }
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
