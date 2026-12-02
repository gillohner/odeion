// A song's ⋯ › Add to collection… when your collections could not be read (GET /playlists failed):
// the picker took the empty list for "no collection yet", so it said "Name the new collection" and
// offered New collection: “<song title>”, as if you had none; the only way to see them was to close
// it and open the menu again. Now it says they didn't load, with a Try again in the dialog:
//   * read failed: the field is "Find a collection", a plain New collection, the line "Your
//     collections didn’t load." with Try again (>= 44 px on a phone), nothing listed;
//   * Try again while it still fails: the line stays, the button is usable again and has the focus;
//   * Try again once it answers: the line goes, the collection is listed and has the focus;
//   * Try again answering with none: the field becomes "Name the new collection", the row says the
//     name it makes, focus on it;
//   * opened again after a read that worked: no line;
// at 360 and 412 px (phone shell, in the Android app) and 1280 px. Real candidate assets on the
// fixture origin (ui-fixture.js).
//   node tools/ui-picker-unread.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'picker-unread-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };
const FAIL = { status: 503, body: { error: 'The node is busy' } };

async function openPicker(page, phone) {
  await fx.go(page, '/tracks');
  await page.waitForSelector('#main .track');
  const more = page.locator('#main .track [data-act="more"]').first();
  if (phone) await more.tap(); else await more.click();
  const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).first();
  await item.waitFor();
  if (phone) await item.tap(); else await item.click();
  await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
  return read(page);
}
const read = (page) => page.evaluate(() => {
  const d = document.querySelector('dialog[open]'); if (!d) return null;
  const q = d.querySelector('#ppq'); const line = d.querySelector('#ppfail'); const btn = line && line.querySelector('[data-ppretry]');
  const shown = !!line && line.getClientRects().length > 0;
  const a = document.activeElement;
  return {
    placeholder: q.placeholder, label: q.getAttribute('aria-label'), row: d.querySelector('[data-ppnew]').textContent.trim(), listed: d.querySelectorAll('[data-ppi]').length,
    line: shown ? line.textContent.replace(/\s+/g, ' ').trim() : null, btnH: shown && btn ? btn.getBoundingClientRect().height : 0, btnOn: !!btn && !btn.disabled,
    focus: a === d.querySelector('[data-ppi]') ? 'collection' : a === d.querySelector('[data-ppnew]') ? 'new' : a === btn ? 'retry' : (a && (a.id || a.tagName)),
    wide: d.scrollWidth - d.clientWidth,
  };
});
const gets = (state) => state.hits.filter((h) => h.m === 'GET' && h.v === '/playlists').length;

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone });
      if (phone) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      const tap = (sel) => (phone ? page.locator(sel).tap() : page.locator(sel).click());
      const retry = async () => { const n = gets(state); await tap('dialog[open] [data-ppretry]'); const asked = await until(() => gets(state) > n); await until(async () => { const p = await read(page); return p && p.btnOn; }, 3000); return asked; };
      try {
        // 1. the read fails: not taken for "none yet"
        state.collections = [fx.summary]; state.fixtures = { '/playlists': FAIL };
        let p = await openPicker(page, phone);
        check(p.placeholder === 'Find a collection' && p.label === 'Find a collection', `${at} read failed: the field is "Find a collection" (placeholder "${p.placeholder}", name "${p.label}")`);
        check(p.row === 'New collection' && p.listed === 0, `${at} read failed: a plain New collection, nothing listed ("${p.row}", ${p.listed} listed)`);
        check(p.line === 'Your collections didn’t load. Try again', `${at} read failed: the picker says so ("${p.line}")`);
        if (phone) check(p.btnH >= 44, `${at} read failed: Try again is a 44 px target (${p.btnH} px)`);
        check(p.wide <= 0, `${at} read failed: nothing wider than the dialog (${p.wide} px)`);
        await page.screenshot({ path: path.join(SHOTS, `picker-unread-${width}.png`) });

        // 2. Try again while it still fails: the line stays
        let asked = await retry(); p = await read(page);
        check(asked && p.line === 'Your collections didn’t load. Try again' && p.btnOn && p.listed === 0, `${at} still failing: asked again, the line stays, Try again usable (asked ${asked}, "${p.line}", on ${p.btnOn})`);
        check(p.focus === 'retry', `${at} still failing: the focus is back on Try again (${p.focus})`);

        // 3. Try again once it answers: the collection is listed and takes the focus
        state.fixtures = {};
        asked = await retry(); p = await read(page);
        check(asked && p.line === null, `${at} answered: the line goes (asked ${asked}, "${p.line}")`);
        check(p.listed === 1 && p.placeholder === 'Find a collection' && p.row === 'New collection', `${at} answered: the collection listed, "Find a collection" ("${p.placeholder}", "${p.row}", ${p.listed} listed)`);
        check(p.focus === 'collection', `${at} answered: the focus is on the collection (${p.focus})`);
        await page.screenshot({ path: path.join(SHOTS, `picker-retried-${width}.png`) });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 4. Try again answering with none: it becomes the "none yet" picker
        state.collections = []; state.fixtures = { '/playlists': FAIL };
        p = await openPicker(page, phone);
        check(p.line !== null && p.placeholder === 'Find a collection', `${at} none, read failed: the line, "Find a collection" ("${p.line}", "${p.placeholder}")`);
        state.fixtures = {};
        asked = await retry(); p = await read(page);
        check(asked && p.line === null && p.placeholder === 'Name the new collection' && p.label === 'Name the new collection', `${at} none, answered: "Name the new collection" ("${p.line}", "${p.placeholder}", "${p.label}")`);
        check(p.row === `New collection: “${fx.track.title}”` && p.focus === 'new', `${at} none, answered: the row says the name it makes, focus on it ("${p.row}", ${p.focus})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 5. a read that works: no line
        state.collections = [fx.summary];
        p = await openPicker(page, phone);
        check(p.line === null && p.listed === 1, `${at} read worked: no line, the collection listed ("${p.line}", ${p.listed})`);
        await page.keyboard.press('Escape');
        await fx.cleanCopy(page);
        check(!state.errors.length, `${at} no page errors (${state.errors.join(' | ')})`);
      } catch (e) {
        check(false, `${at}: ${e.message.split('\n')[0]}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
