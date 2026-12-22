// On a phone, a toast stays clear of an open selection bar (.selbar):
//   * raised while selecting (with the node connected), it sits 8 px above the selection bar
//     instead of over its buttons;
//   * raised first, then selecting starts: the toast on screen moves up to 8 px above the bar;
//   * Stop selecting while a toast is on screen: the toast moves back down, 8 px above the mini player.
// Tested at 360 and 412 px (and 360 px as Android).
//   node tools/ui-phone-select-toast.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-select-toast-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(40); } };
const near = (a, b, tol = 2.5) => Math.abs(a - b) <= tol;
const r0 = (n) => (n == null ? null : Math.round(n));

const LINK = 'https://example.com/liner-notes';
const detail = {
  summary: { ...fx.summary, items: 2 },
  playlist: { ...fx.summary, items: [{ uri: LINK }, { uri: fx.SONG }] },
  tracks: [null, fx.track],
  entries: [{ kind: 'link', uri: LINK }, { kind: 'track', uri: fx.SONG }],
  local_tracks: [],
};
const fixtures = { '/playlists/c1': { body: detail } };
const measure = (page) => page.evaluate(() => {
  const t = document.querySelector('#toast');
  const sb = document.querySelector('.selbar');
  const pl = document.querySelector('.player');
  return {
    toast: t && t.classList.contains('show') ? { t: t.getBoundingClientRect().top, b: t.getBoundingClientRect().bottom } : null,
    selbar: sb && sb.getClientRects().length ? { t: sb.getBoundingClientRect().top, b: sb.getBoundingClientRect().bottom } : null,
    player: pl && pl.getClientRects().length ? { t: pl.getBoundingClientRect().top } : null,
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[360, false], [412, false], [360, true]]) {
      const at = `${width}${android ? ' Android' : ''}`;
      const { context, page, state } = await fx.create(browser, width, { mobile: true, fixtures, collections: [fx.summary] });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        // 1. Toast raised while selecting: picking only the link and tapping Play raises a toast
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('#plsongs .selbox input').first().click();
        await page.click('.selbar [data-sel="play"]');
        const m1 = await until(async () => { const m = await measure(page); return m.toast && m.selbar ? m : null; });
        check(!!m1 && near(m1.toast.b, m1.selbar.t - 8), `${at}: toast raised while selecting sits 8 px above the selection bar (toast bottom ${r0(m1?.toast?.b)}, selbar top ${r0(m1?.selbar?.t)})`);
        await page.screenshot({ path: path.join(SHOTS, `select-toast-${width}${android ? '-android' : ''}.png`) });
        // 2. Closing selection while the toast is still on screen moves the toast down above the mini player
        await page.keyboard.press('Escape');
        const m2 = await until(async () => { const m = await measure(page); return m.toast && !m.selbar && m.player && near(m.toast.b, m.player.t - 8) ? m : null; }, 1500);
        const raw2 = await measure(page);
        check(!!m2, `${at}: Stop selecting moves the toast down, 8 px above the mini player (toast bottom ${r0(raw2.toast?.b)}, player top ${r0(raw2.player?.t)})`);
        // 3. Toast already on screen when Select opens moves up above the selection bar
        await page.evaluate(() => document.querySelector('#toast').classList.remove('show'));
        await page.click('#plsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('#plsongs .selbox input').first().click();
        await page.click('.selbar [data-sel="play"]');
        await until(async () => { const m = await measure(page); return m.toast ? m : null; });
        await page.keyboard.press('Escape');
        await until(async () => { const m = await measure(page); return m.toast && !m.selbar && near(m.toast.b, m.player.t - 8) ? m : null; }, 1500);
        await page.click('#plsongs [data-selstart]');
        const m3 = await until(async () => { const m = await measure(page); return m.toast && m.selbar && near(m.toast.b, m.selbar.t - 8) ? m : null; }, 1500);
        const raw3 = await measure(page);
        check(!!m3, `${at}: opening Select moves a visible toast up 8 px above the selection bar (toast bottom ${r0(raw3.toast?.b)}, selbar top ${r0(raw3.selbar?.t)})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
