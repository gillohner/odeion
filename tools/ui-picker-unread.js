// A song's ⋯ › Add to collection… when your collections could not be read (GET /playlists failed):
// the picker took the empty list for "no collection yet", so it said "Name the new collection" and
// offered New collection: “<song title>”, as if you had none; the only way to see them was to close
// it and open the menu again. Now it says they didn't load, with a Try again in the dialog:
//   * read failed: the field is "Find a collection", the line "Your collections didn’t load." with
//     Try again (>= 44 px on a phone), nothing listed, and no New collection until a name is typed
//     (it would make one named after the song, maybe a duplicate);
//   * Try again while it still fails: the line says it again ("still didn’t load", so a screen
//     reader hears it), the focus stays on Try again (busy while it reads, not disabled);
//   * Try again once it answers: the line goes, the collection is listed and has the focus;
//   * Try again answering while you type in the field: the focus and the text stay in the field
//     (before, the focus jumped to the first row and a Space added the song there); on New
//     collection, it stays on New collection;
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
  await page.waitForSelector('dialog[open] #ppq');
  return read(page);
}
const read = (page) => page.evaluate(() => {
  const d = document.querySelector('dialog[open]'); if (!d) return null;
  const q = d.querySelector('#ppq'); const line = d.querySelector('#ppfail'); const btn = line && line.querySelector('[data-ppretry]');
  const list = d.querySelector('#pplist');
  const shown = !!line && line.getClientRects().length > 0;
  const listRect = list ? list.getBoundingClientRect() : null;
  const a = document.activeElement;
  return {
    placeholder: q.placeholder, label: q.getAttribute('aria-label'), row: d.querySelector('[data-ppnew]') ? d.querySelector('[data-ppnew]').textContent.trim() : null, value: q.value, busy: !!btn && btn.getAttribute('aria-busy') === 'true', listed: d.querySelectorAll('[data-ppi]').length,
    listHidden: !list || list.getClientRects().length === 0 || listRect.height === 0,
    line: shown ? line.textContent.replace(/\s+/g, ' ').trim() : null, lineMarginBottom: shown ? parseFloat(getComputedStyle(line).marginBottom) : null, btnH: shown && btn ? btn.getBoundingClientRect().height : 0, btnOn: !!btn && !btn.disabled,
    focus: a === d.querySelector('[data-ppi]') ? 'collection' : a === d.querySelector('[data-ppnew]') ? 'new' : a === btn ? 'retry' : a === q ? 'field' : (a && (a.id || a.tagName)),
    wide: d.scrollWidth - d.clientWidth,
  };
});
const gets = (state) => state.hits.filter((h) => h.m === 'GET' && h.v === '/playlists').length;

(async () => {
  const browser = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone });
      if (phone) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      const tap = (sel) => (phone ? page.locator(sel).tap() : page.locator(sel).click());
      // (done once the press is no longer busy and, when it failed again, the line has said so)
      const retry = async (still) => { const n = gets(state); await tap('dialog[open] [data-ppretry]'); const asked = await until(() => gets(state) > n); await until(async () => { const p = await read(page); return p && !p.busy && (!still || (p.line || '').includes('still')); }, 3000); return asked; };
      try {
        // 1. the read fails: not taken for "none yet"
        state.collections = [fx.summary]; state.fixtures = { '/playlists': FAIL };
        let p = await openPicker(page, phone);
        check(p.placeholder === 'Find a collection' && p.label === 'Find a collection', `${at} read failed: the field is "Find a collection" (placeholder "${p.placeholder}", name "${p.label}")`);
        check(p.row === null && p.listed === 0, `${at} read failed: no New collection with nothing typed, nothing listed ("${p.row}", ${p.listed} listed)`);
        check(p.listHidden, `${at} read failed: empty #pplist is hidden with nothing typed`);
        check(p.line === 'Your collections didn’t load. Try again' && p.lineMarginBottom === 8, `${at} read failed: the picker says so with 8 px bottom gap ("${p.line}", mb=${p.lineMarginBottom})`);
        if (phone) check(p.btnH >= 44, `${at} read failed: Try again is a 44 px target (${p.btnH} px)`);
        check(p.wide <= 0, `${at} read failed: nothing wider than the dialog (${p.wide} px)`);
        await page.screenshot({ path: path.join(SHOTS, `picker-unread-${width}.png`) });
        await page.fill('dialog[open] #ppq', 'Road');
        p = await read(page);
        check(p.row === 'New collection: “Road”' && !p.listHidden, `${at} read failed: a typed name offers New collection with it ("${p.row}", hidden=${p.listHidden})`);
        await page.fill('dialog[open] #ppq', '');
        p = await read(page);
        check(p.row === null && p.listHidden, `${at} read failed: cleared, no New collection and empty #pplist hidden again ("${p.row}", hidden=${p.listHidden})`);

        // 2. Try again while it still fails: the line says so again
        let asked = await retry(true); p = await read(page);
        check(asked && p.line === 'Your collections still didn’t load. Try again' && p.btnOn && p.listed === 0 && p.row === null, `${at} still failing: asked again, the line says it again, Try again usable (asked ${asked}, "${p.line}", on ${p.btnOn}, row "${p.row}")`);
        check(p.focus === 'retry', `${at} still failing: the focus is on Try again (${p.focus})`);
        // the line is emptied and said again on each failure: a live region that keeps its text is not read out
        await page.evaluate(() => { const l = document.querySelector('dialog[open] #ppfail'); window.__said = []; new MutationObserver(() => window.__said.push(l.firstChild.data)).observe(l, { characterData: true, subtree: true }); });
        asked = await retry(true);
        const said = await page.evaluate(() => window.__said);
        check(asked && said.length >= 2 && said[0] === '' && said[said.length - 1].startsWith('Your collections still'), `${at} failing a third time: the line is emptied and said again (${JSON.stringify(said)})`);

        // 3. Try again once it answers: the collection is listed and takes the focus
        state.fixtures = {};
        asked = await retry(); p = await read(page);
        check(asked && p.line === null, `${at} answered: the line goes (asked ${asked}, "${p.line}")`);
        check(p.listed === 1 && p.placeholder === 'Find a collection' && p.row === `New collection: “${fx.track.title}”`, `${at} answered: the collection listed, "Find a collection", New collection says its name ("${p.placeholder}", "${p.row}", ${p.listed} listed)`);
        check(p.focus === 'collection', `${at} answered: the focus is on the collection (${p.focus})`);
        await page.screenshot({ path: path.join(SHOTS, `picker-retried-${width}.png`) });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 3b. Try again answering while you type in the field: the focus and the text stay there
        state.fixtures = { '/playlists': FAIL };
        p = await openPicker(page, phone);
        state.fixtures = {}; state.delay = (v, m) => (v === '/playlists' && m === 'GET' ? 1500 : 0);
        {
          const n = gets(state);
          await tap('dialog[open] [data-ppretry]');
          await until(() => gets(state) > n);
          await tap('dialog[open] #ppq');
          await page.keyboard.type('Mus');
          p = await read(page);
          check(p.busy && p.focus === 'field', `${at} typing while it reads: still reading, the focus in the field (busy ${p.busy}, ${p.focus})`);
          await until(async () => { const r = await read(page); return r && r.line === null; }, 4000);
        }
        state.delay = 0;
        p = await read(page);
        check(p.line === null && p.listed === 1, `${at} typing while it reads: answered, the matching collection listed ("${p.line}", ${p.listed})`);
        check(p.focus === 'field' && p.value === 'Mus', `${at} typing while it reads: the focus and the text stay in the field (${p.focus}, "${p.value}")`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 3c. on New collection (a typed name) when it answers: the focus stays on the redrawn one
        state.fixtures = { '/playlists': FAIL };
        p = await openPicker(page, phone);
        await page.fill('dialog[open] #ppq', 'Road');
        state.fixtures = {}; state.delay = (v, m) => (v === '/playlists' && m === 'GET' ? 1500 : 0);
        {
          const n = gets(state);
          await tap('dialog[open] [data-ppretry]');
          await until(() => gets(state) > n);
          await page.focus('dialog[open] [data-ppnew]');
          await until(async () => { const r = await read(page); return r && r.line === null; }, 4000);
        }
        state.delay = 0;
        p = await read(page);
        check(p.focus === 'new' && p.row === 'New collection: “Road”', `${at} on New collection while it reads: answered, the focus stays on New collection (${p.focus}, "${p.row}")`);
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

    // 6. Short and zoomed phone viewports (320x568 at 200% text size, 360x360 soft-keyboard):
    // empty #pplist stays hidden and #ppfail fits with Cancel inside the viewport without outer dialog scroll.
    // Smaller still (360x360 at 200%), and once a name is typed, Try again can still be brought into view and pressed
    for (const cfg of [
      { label: '320x568-zoom200', width: 320, height: 568, zoom: 2 },
      { label: '360x360-kbd', width: 360, height: 360, zoom: 1 },
      { label: '360x360-zoom200', width: 360, height: 360, zoom: 2, tight: true },
    ]) {
      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: true, collections: [fx.summary], fixtures: { '/playlists': FAIL } });
      try {
        await page.setViewportSize({ width: cfg.width, height: cfg.height });
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await fx.go(page, '/tracks');
        if (cfg.zoom > 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(cfg.zoom * 100)}%; text-size-adjust: ${Math.round(cfg.zoom * 100)}%; }` });
        await page.waitForSelector('#main .track');
        await page.locator('#main .track [data-act="more"]').first().tap();
        const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).first();
        await item.waitFor();
        await item.tap();
        await page.waitForSelector('dialog[open] #ppfail:not([hidden])');
        await page.waitForTimeout(150);
        const m = await page.evaluate(() => {
          const d = document.querySelector('dialog[open]'); const dr = d.getBoundingClientRect();
          const list = document.querySelector('dialog[open] #pplist');
          const fail = document.querySelector('dialog[open] #ppfail');
          const cancel = document.querySelector('dialog[open] [data-ppclose]').getBoundingClientRect();
          return {
            listHidden: !list || list.getClientRects().length === 0 || list.getBoundingClientRect().height === 0,
            failMb: parseFloat(getComputedStyle(fail).marginBottom),
            dlgScrolls: d.scrollHeight > d.clientHeight + 1,
            cancelInView: cancel.bottom <= dr.bottom + 0.5 && cancel.bottom <= innerHeight + 0.5,
          };
        });
        if (cfg.zoom > 1) {
          const grown = await page.evaluate(() => { const h = document.querySelector('dialog[open] h2'); const high = () => { const r = document.createRange(); r.selectNodeContents(h.firstChild); return r.getClientRects()[0].height; }; const at200 = high(); const st = document.documentElement.style; st.setProperty('-webkit-text-size-adjust', '100%'); st.setProperty('text-size-adjust', '100%'); const at100 = high(); st.removeProperty('-webkit-text-size-adjust'); st.removeProperty('text-size-adjust'); return at200 / at100; });
          check(grown > 1.5, `${cfg.label}: the dialog's text really is larger (${grown.toFixed(2)} times)`);
        }
        const reachTry = () => page.evaluate(() => { const b = document.querySelector('dialog[open] [data-ppretry]'); b.scrollIntoView({ block: 'nearest', behavior: 'instant' }); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { fail: Math.round(document.querySelector('dialog[open] #ppfail').getBoundingClientRect().height), hit: !!hit && b.contains(hit) }; });
        const r0 = await reachTry();
        check(r0.fail >= 44 && r0.hit, `${cfg.label} unread: Try again can be reached (message ${r0.fail} px, ${r0.hit ? 'pressable' : 'covered'})`);
        await page.focus('dialog[open] #ppq');
        await page.keyboard.press('Tab');
        const ring = await page.evaluate(() => {
          const f = document.querySelector('dialog[open] #ppfail');
          const b = f && f.querySelector('[data-ppretry]');
          if (!f || !b || document.activeElement !== b) return null;
          const cs = getComputedStyle(f); const bs = getComputedStyle(b);
          const fr = f.getBoundingClientRect(); const br = b.getBoundingClientRect();
          const pad = parseFloat(bs.outlineWidth || 0) + parseFloat(bs.outlineOffset || 0);
          return {
            pt: parseFloat(cs.paddingTop), pb: parseFloat(cs.paddingBottom), pl: parseFloat(cs.paddingLeft), pr: parseFloat(cs.paddingRight), pad,
            fits: br.left - pad >= fr.left - 0.5 && br.top - pad >= fr.top - 0.5 && br.right + pad <= fr.right + 0.5 && br.bottom + pad <= fr.bottom + 0.5,
          };
        });
        check(ring && ring.pt >= 4 && ring.pb >= 4 && ring.pl >= 4 && ring.pr >= 4 && ring.fits, `${cfg.label} unread: #ppfail pads Try again's focus ring (${JSON.stringify(ring)})`);
        if (cfg.tight) check(m.listHidden && m.failMb === 8, `${cfg.label} unread: empty #pplist hidden, #ppfail mb=${m.failMb}`);
        else check(m.listHidden && m.failMb === 8 && !m.dlgScrolls && m.cancelInView, `${cfg.label} unread: empty #pplist hidden, #ppfail mb=${m.failMb}, Cancel inside without scroll (${JSON.stringify(m)})`);
        await page.screenshot({ path: path.join(SHOTS, `picker-unread-${cfg.label}.png`) });
        await page.fill('dialog[open] #ppq', 'Road');
        const typed = await read(page);
        check(!typed.listHidden && typed.row === 'New collection: “Road”', `${cfg.label} unread typed: #pplist shows New collection (${JSON.stringify(typed)})`);
        const r1 = await reachTry();
        check(r1.fail >= 44 && r1.hit, `${cfg.label} unread typed: Try again can still be reached (message ${r1.fail} px, ${r1.hit ? 'pressable' : 'covered'})`);
        await page.keyboard.press('Escape');
        check(!state.errors.length, `${cfg.label} unread: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
