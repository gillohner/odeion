// The phone's tabs (Home, Discover, Collections, Library, Zones) under Android's larger font sizes (the
// WebView's text zoom). At 115 % and 130 % on a 360 px phone, and 150 % on a 412 px one, "Collections"
// was cut to "Collect…" (and "Discover" at 150 %) while the other tabs had room to spare. Now:
// - every tab's word shows whole while the five words fit in the bar;
// - at the normal size the tabs are as wide as each other;
// - under very large text (180 %, 200 %) the tabs go back to equal widths with "…", and nothing runs past
//   the screen;
// - every tab stays at least 44 px wide;
// - a browser that doesn't know the lh unit (Chrome before 109) keeps the equal tabs at every size.
// At 360 px (the Android app and a browser) and 412 px (the app), in 100 % to 200 %.
//   node tools/ui-phone-tabs-text-zoom.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-tabs-text-zoom-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// Android's font size as the app's WebView applies it (text zoom; as ui-text-zoom-fit.js)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const setZoom = (page, k) => page.evaluate((k) => {
  let s = document.getElementById('test-text-zoom');
  if (!s) { s = document.createElement('style'); s.id = 'test-text-zoom'; document.head.append(s); }
  s.textContent = `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }`;
}, k);
const ZOOMS = [1, 1.15, 1.3, 1.5, 1.8, 2];
// The largest text zoom at which every word still fits, with the test fonts (after-tabs.log)
const WHOLE_UP_TO = { 360: 1.3, 412: 1.5 };

const bar = (page) => page.evaluate(() => {
  const nav = document.querySelector('.bottomnav');
  const tabs = [...nav.querySelectorAll('.bnav')].filter((e) => e.getClientRects().length).map((e) => {
    const s = e.querySelector('span'); const r = e.getBoundingClientRect();
    return { word: s.textContent.trim(), cut: s.scrollWidth > s.clientWidth + 0.5, w: r.width, right: r.right, fs: parseFloat(getComputedStyle(s).fontSize) };
  });
  return { tabs, page: document.documentElement.scrollWidth - innerWidth, nav: nav.scrollWidth - nav.clientWidth, iw: innerWidth };
});

async function run(browser, width, android) {
  const tag = `${width}${android ? '-android' : '-browser'}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: true, touch: true, tracks: [fx.track] });
  try {
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await page.setViewportSize({ width, height: 740 });
    await fx.go(page, '/playlists');
    await page.waitForSelector('.bottomnav .bnav', { timeout: 10000 });
    for (const k of ZOOMS) {
      const at = `${tag} at ${Math.round(k * 100)} %`;
      await setZoom(page, k);
      await page.waitForTimeout(250);
      const b = await bar(page);
      check(b.tabs.length === 5 && b.tabs.every((t) => Math.abs(t.fs - 12 * k) < 0.6), `${at}: five tabs, the text zoom applies (${b.tabs.map((t) => `${t.word} ${t.fs} px`).join(', ')})`);
      const right = Math.max(...b.tabs.map((t) => t.right));
      check(b.page <= 0 && b.nav <= 0 && right <= b.iw + 0.5, `${at}: the tabs stay inside the screen (page +${b.page}, bar +${b.nav}, last tab ends at ${right.toFixed(0)} of ${b.iw})`);
      check(b.tabs.every((t) => t.w >= 43.5), `${at}: every tab is at least 44 px wide (${b.tabs.map((t) => t.w.toFixed(0)).join(' ')})`);
      if (k <= WHOLE_UP_TO[width] + 0.01) {
        const cut = b.tabs.filter((t) => t.cut).map((t) => t.word);
        check(!cut.length, `${at}: every tab's word shows whole${cut.length ? ` (cut: ${cut.join(', ')})` : ''}`);
      }
      if (k === 1 || k >= 1.8) {
        const ws = b.tabs.map((t) => t.w);
        check(Math.max(...ws) - Math.min(...ws) <= 1, `${at}: the tabs are as wide as each other (${ws.map((w) => w.toFixed(0)).join(' ')})`);
      }
      if (k === 1.3 || k === 2) await page.locator('.bottomnav').screenshot({ path: path.join(SHOTS, `tabs-${tag}-${Math.round(k * 100)}.png`) });
    }
    // Such a browser drops the whole @container rule, so take it out of the page's styles
    const dropped = await page.evaluate(() => {
      let n = 0;
      for (const sheet of document.styleSheets) for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
        if (sheet.cssRules[i].containerName === 'bnav') { sheet.deleteRule(i); n++; }
      }
      return n;
    });
    await page.waitForTimeout(250);
    const old = await bar(page);
    const ows = old.tabs.map((t) => t.w);
    check(dropped > 0 && old.page <= 0 && old.nav <= 0 && Math.max(...old.tabs.map((t) => t.right)) <= old.iw + 0.5 && Math.max(...ows) - Math.min(...ows) <= 1,
      `${tag} at 200 % without lh: equal tabs inside the screen (rules taken out ${dropped}, page +${old.page}, bar +${old.nav}, widths ${ows.map((w) => w.toFixed(0)).join(' ')})`);
    check(!state.errors.length, `${tag}: no page errors${state.errors.length ? ` (${state.errors.join(' | ')})` : ''}`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await run(browser, 360, true);
    await run(browser, 360, false);
    await run(browser, 412, true);
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
