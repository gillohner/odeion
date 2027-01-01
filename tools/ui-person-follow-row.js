// On a phone a person's Follow row is sized as an album's Play row: Follow and the pubky.app link are 48 px tall,
// Follow is as wide as Following, so tapping it moves nothing (before, "Following" pushed the link down a row at
// 320 px), and the link reads only "pubky.app" (its name is still "Profile on pubky.app"), so both keep one row
// at 320, 360 and 412 px and with Android's larger font sizes (text zoom 130 %, and 200 % from 360 px, where both
// drop their icons). The desktop layout keeps the whole words.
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
// [width, text zoom, Android stub, phone layout]
const CASES = [
  [320, 1, true, true], [320, 1.3, true, true], [360, 1, true, true], [360, 1.3, false, true], [360, 2, false, true],
  [412, 1, false, true], [412, 1.3, true, true], [412, 2, false, true], [1280, 1, false, false],
];

const measure = (page) => page.evaluate(() => {
  const box = (e) => { if (!e || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return { top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), l: Math.round(r.left), r: Math.round(r.right) }; };
  const f = document.querySelector('#pfollow'); const l = document.querySelector('#pfollowArea .actions > a.btn');
  return { f: box(f), l: box(l), fText: f?.innerText.trim(), lText: l?.innerText.trim(), lName: l?.getAttribute('aria-label'), row: box(document.querySelector('#pfollowArea .actions')), ov: document.documentElement.scrollWidth - innerWidth };
});

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const [w, k, android, phone] of CASES) {
      const at = `${w}${android ? ' Android' : ''}${k !== 1 ? ` ${Math.round(k * 100)} %` : ''}`;
      let following = false; const sent = [];
      const { page, context, state } = await fx.create(browser, w, { ...(phone ? { mobile: true } : {}), fixtures: { [`/shared/${PK}/playlists`]: { body: [] } } });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await page.route((u) => u.pathname.startsWith(`/v1/profiles/${PK}`), (r) => {
          const m = r.request().method(); const p = new URL(r.request().url()).pathname;
          const json = (body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
          if (p.endsWith('/follow')) { sent.push(m); following = m === 'PUT'; return json({ following }); }
          return json(profile(following));
        });
        await fx.go(page, `/person/${PK}`);
        check(!!await until(() => page.evaluate(() => !!document.querySelector('#pfollow') && !!document.querySelector('#pfollowArea .actions > a.btn'))), `${at}: Follow and the pubky.app link are drawn`);
        if (k !== 1) await textZoom(page, k);
        await sleep(250);
        const a = await measure(page);
        if (phone) {
          check(a.f.h === 48 && a.l.h === 48, `${at}: Follow and the link are 48 px tall, as an album's Play (${a.f.h} / ${a.l.h})`);
          check(a.lText === 'pubky.app', `${at}: the link reads "pubky.app" (${JSON.stringify(a.lText)})`);
        } else {
          check(a.lText === 'Profile on pubky.app', `${at}: the desktop layout keeps "Profile on pubky.app" (${JSON.stringify(a.lText)})`);
        }
        check(a.lName === 'Profile on pubky.app', `${at}: the link's name is "Profile on pubky.app" (${JSON.stringify(a.lName)})`);
        check(a.f.top === a.l.top, `${at}: Follow and the link share one row (tops ${a.f.top} / ${a.l.top})`);
        check(a.ov <= 0, `${at}: no sideways scroll (${a.ov})`);
        await page.screenshot({ path: path.join(shots, `${at.replace(/[ %]+/g, '-').replace(/-$/, '')}-follow.png`) });

        await page.click('#pfollow');
        const b = await until(async () => { const v = await measure(page); return v.fText === 'Following' && v.f && v.l ? v : null; });
        check(!!b, `${at}: Follow becomes Following (${JSON.stringify(b && b.fText)})`);
        if (b) {
          check(JSON.stringify(sent) === '["PUT"]', `${at}: Follow is sent once (${JSON.stringify(sent)})`);
          check(b.f.top === b.l.top, `${at}: after Follow both still share one row (tops ${b.f.top} / ${b.l.top})`);
          if (phone) check(b.f.w === a.f.w && b.l.l === a.l.l, `${at}: Following is as wide as Follow and the link stays where it was (${a.f.w} → ${b.f.w}, left ${a.l.l} → ${b.l.l})`);
          await page.screenshot({ path: path.join(shots, `${at.replace(/[ %]+/g, '-').replace(/-$/, '')}-following.png`) });
        }
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
