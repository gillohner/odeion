// Add to collection on a phone: a long name was cut to one line with "…". New collection's own
// name ("New collection: “Journey Thro…”" at 360 px, the song's title it would get) and two
// collections whose names differ only at the end ("Songs for the long drive home…" twice) could
// not be told apart without opening them. Now a picker row's name wraps onto more lines, an unbroken
// name too, and the dialog never scrolls sideways.
//   * no collection yet: New collection: “<song title>” is whole;
//   * a long typed name: the row says it whole;
//   * two long collection names and one unbroken one: each whole, its count still below it;
//   * each row at least 44 px tall on a phone, no sideways scroll in the dialog or the page;
// at 360 and 412 px (phone shell, in the Android app) and 1280 px. Real candidate assets on the
// fixture origin (ui-fixture.js).
//   node tools/ui-picker-long-names.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'picker-long-names-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const LONG = 'Songs for the long drive home through the mountains';
const NAMES = [`${LONG} in winter`, `${LONG} in summer`, 'Mixtape'.repeat(8)];

async function openPicker(page, phone) {
  await fx.go(page, '/tracks');
  await page.waitForSelector('#main .track');
  const more = page.locator('#main .track [data-act="more"]').first();
  if (phone) await more.tap(); else await more.click();
  const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).first();
  await item.waitFor();
  if (phone) await item.tap(); else await item.click();
  await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
}
// each row of the open picker: its name's text, whether the name is drawn whole (no clip, no "…"),
// its height, and whether its count line is below the name
const rows = (page) => page.evaluate(() => {
  const d = document.querySelector('dialog[open]');
  return {
    rows: [...d.querySelectorAll('#pplist .list-row')].map((r) => {
      const n = r.querySelector('.name'); const s = r.querySelector('.sub'); const cs = getComputedStyle(n);
      const nb = n.getBoundingClientRect(); const rb = r.getBoundingClientRect();
      const whole = n.scrollWidth <= n.clientWidth + 1 && !(cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap' && n.scrollWidth > n.clientWidth) && nb.right <= rb.right + 0.5;
      return { text: n.textContent.trim(), whole, h: Math.round(rb.height), lines: Math.round(nb.height / parseFloat(cs.lineHeight || '20') || 1), subBelow: s ? s.getBoundingClientRect().top >= nb.bottom - 0.5 : null };
    }),
    dialogSide: d.scrollWidth - d.clientWidth,
    listSide: d.querySelector('#pplist').scrollWidth - d.querySelector('#pplist').clientWidth,
    pageSide: document.documentElement.scrollWidth - window.innerWidth,
  };
});
const closePicker = async (page) => { await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('dialog[open]')); };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone });
      if (phone) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      const tall = (r) => !phone || r.h >= 44;
      const flat = (r) => r.dialogSide <= 0 && r.listSide <= 0 && r.pageSide <= 0;
      try {
        // 1. no collection yet: New collection says the song's title whole
        state.collections = [];
        await openPicker(page, phone);
        let r = await rows(page);
        const want = `New collection: “${fx.track.title}”`;
        check(r.rows[0].text === want && r.rows[0].whole && tall(r.rows[0]), `${at} no collection yet: New collection's name is whole ("${r.rows[0].text}", whole ${r.rows[0].whole}, ${r.rows[0].h} px)`);
        check(flat(r), `${at} no collection yet: nothing scrolls sideways (dialog ${r.dialogSide}, list ${r.listSide}, page ${r.pageSide})`);
        await page.screenshot({ path: path.join(SHOTS, `picker-first-${width}.png`) });

        // 2. a long name typed: the row says it whole
        await page.locator('dialog[open] #ppq').fill(NAMES[0]);
        await page.waitForFunction((n) => document.querySelector('dialog[open] [data-ppnew]').textContent.includes(n), NAMES[0]);
        r = await rows(page);
        check(r.rows[0].text === `New collection: “${NAMES[0]}”` && r.rows[0].whole && tall(r.rows[0]), `${at} a long name typed: New collection says it whole (whole ${r.rows[0].whole}, ${r.rows[0].lines} lines, ${r.rows[0].h} px)`);
        check(flat(r), `${at} a long name typed: nothing scrolls sideways (dialog ${r.dialogSide}, list ${r.listSide}, page ${r.pageSide})`);
        await page.screenshot({ path: path.join(SHOTS, `picker-typed-${width}.png`) });
        await closePicker(page);

        // 3. long collection names, two differing only at the end and one with no space: each whole
        state.collections = NAMES.map((name, k) => ({ id: `c${k + 1}`, name, items: k + 2, covers: [], visibility: 'private', synced: false, layout: 'list', updated_at: 100 - k }));
        await openPicker(page, phone);
        r = await rows(page);
        const listed = r.rows.slice(1);
        check(JSON.stringify(listed.map((x) => x.text)) === JSON.stringify(NAMES), `${at} long names: the three collections are listed (${JSON.stringify(listed.map((x) => x.text))})`);
        listed.forEach((x, k) => check(x.whole && x.subBelow === true && tall(x), `${at} long names: “${NAMES[k].slice(0, 24)}…” is whole with its count below it (whole ${x.whole}, ${x.lines} lines, count below ${x.subBelow}, ${x.h} px)`));
        check(r.rows[0].text === `New collection: “${fx.track.title}”` && tall(r.rows[0]), `${at} long names: New collection says the song's title ("${r.rows[0].text}", ${r.rows[0].h} px)`);
        check(flat(r), `${at} long names: nothing scrolls sideways (dialog ${r.dialogSide}, list ${r.listSide}, page ${r.pageSide})`);
        await page.screenshot({ path: path.join(SHOTS, `picker-long-${width}.png`) });

        // 4. a tap on the wrapped row still adds to that collection
        const n0 = state.hits.length;
        const second = page.locator('dialog[open] [data-ppi="1"]');
        if (phone) await second.tap(); else await second.click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        const sent = (n) => state.hits.slice(n).some((h) => h.m !== 'GET' && /\/playlists\/c\d/.test(h.v));
        for (let t = 0; t < 50 && !sent(n0); t++) await page.waitForTimeout(100);
        const adds = state.hits.slice(n0).filter((h) => h.m !== 'GET' && /\/playlists\/c\d/.test(h.v)).map((h) => h.v);
        check(adds.length > 0 && adds.every((v) => v.includes('/playlists/c2')), `${at} long names: a tap on the second adds to it (${JSON.stringify(adds)})`);
        check(state.errors.length === 0, `${at} no page errors (${JSON.stringify(state.errors).slice(0, 200)})`);
      } finally { await context.close(); }
    }

    // 5. Phone Add to collection keeps filter + Cancel visible inside short/zoomed viewports while #pplist scrolls internally
    for (const cfg of [
      { label: '320x568-zoom200', width: 320, height: 568, zoom: 2 },
      { label: '360x360-kbd', width: 360, height: 360, zoom: 1 },
    ]) {
      const cols = Array.from({ length: 8 }, (_, k) => ({ id: `c${k + 1}`, name: `${LONG} #${k + 1}`, items: k + 1, covers: [], visibility: 'private', synced: false, layout: 'list', updated_at: 100 - k }));
      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: true, collections: cols });
      try {
        await page.setViewportSize({ width: cfg.width, height: cfg.height });
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        if (cfg.zoom > 1) {
          await fx.go(page, '/tracks');
          await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(cfg.zoom * 100)}%; text-size-adjust: ${Math.round(cfg.zoom * 100)}%; }` });
          await page.waitForSelector('#main .track');
          const more = page.locator('#main .track [data-act="more"]').first();
          await more.tap();
          const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to collection' }).first();
          await item.waitFor();
          await item.tap();
          await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
        } else {
          await openPicker(page, true);
        }
        await page.waitForTimeout(150);
        const m = await page.evaluate(() => {
          const d = document.querySelector('dialog[open]');
          const dr = d.getBoundingClientRect();
          const q = document.querySelector('dialog[open] #ppq').getBoundingClientRect();
          const list = document.querySelector('dialog[open] #pplist');
          const cancel = document.querySelector('dialog[open] [data-ppclose]').getBoundingClientRect();
          return {
            dlgInView: dr.top >= 0 && dr.bottom <= innerHeight + 0.5,
            dlgScrolls: d.scrollHeight > d.clientHeight + 1,
            qInView: q.top >= dr.top && q.bottom <= innerHeight + 0.5,
            cancelInView: cancel.top >= dr.top && cancel.bottom <= innerHeight + 0.5 && cancel.bottom <= dr.bottom + 0.5,
            listScrolls: list.scrollHeight > list.clientHeight + 1,
            listH: Math.round(list.getBoundingClientRect().height),
          };
        });
        check(m.dlgInView && !m.dlgScrolls, `${cfg.label}: picker dialog fits viewport without outer scroll (${JSON.stringify(m)})`);
        check(m.qInView && m.cancelInView, `${cfg.label}: #ppq and Cancel stay visible inside viewport (${JSON.stringify(m)})`);
        check(m.listScrolls && m.listH >= 88, `${cfg.label}: #pplist scrolls internally with usable height (${m.listH} px, scrolls=${m.listScrolls})`);
        check(state.errors.length === 0, `${cfg.label} no page errors (${JSON.stringify(state.errors).slice(0, 200)})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
