// A phone dialog whose only action is a Cancel with no outline (Add to collection, a choice dialog such
// as Remove from library?): the button is 44 px tall but its word is small, so the word sat 39 px above
// the dialog's bottom edge against the title's 25 px from the top, and 30 px under the list. At 360 and
// 412 px (also in the Android app):
//   * Cancel's word sits within 6 px of the title's distance from the top, and nearer the list than
//     before (<= 26 px); the button stays 44 px tall, inside the dialog, and a tap on its lowest pixel
//     still closes the dialog; the dialog doesn't scroll;
//   * a dialog with Save beside Cancel (Edit song info), forced colours (Cancel drawn as an outlined pill)
//     and the desktop layout (1280 px) keep their spacing;
//   * no page errors.
// Real candidate assets, isolated responses: node tools/ui-phone-dialog-cancel.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-dialog-cancel-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0, failed = 0;
const check = (ok, label) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); ok ? passed++ : failed++; };
const fixtures = { '/library/tracks/1/edit': { body: { file: { title: fx.track.title, artist: 'Sefa', album: 'Journey' }, edit: {} } } };

// The open dialog's spacing: title from the top, the last action's word from the list above it and
// from the bottom edge (the word's own box, not the 44 px button's)
const measure = (page) => page.evaluate(() => {
  const d = document.querySelector('dialog[open]'); const D = d.getBoundingClientRect();
  const acts = d.querySelector(':scope > .dialog-actions'); const btn = acts.lastElementChild; const B = btn.getBoundingClientRect();
  const above = acts.previousElementSibling.getBoundingClientRect();
  const rg = document.createRange(); rg.selectNodeContents(btn); const T = rg.getBoundingClientRect();
  return {
    title: d.querySelector('h2').getBoundingClientRect().top - D.top, wordAbove: T.top - above.bottom, wordBelow: D.bottom - T.bottom,
    btnH: B.height, btnIn: B.bottom <= D.bottom - 5 && B.top >= above.bottom, scrolls: d.scrollHeight > d.clientHeight + 1,
    btnTop: B.top - above.bottom, x: B.x + B.width / 2, y: B.bottom - 1, actTop: parseFloat(getComputedStyle(acts).marginTop),
  };
});
const r1 = (n) => Math.round(n * 10) / 10;
// the dialog's opening slide has ended (it moves the boxes measured)
const settled = (page) => page.waitForFunction(() => { const d = document.querySelector('dialog[open]'); return d && d.getAnimations().every((a) => a.playState === 'finished'); });
const menuItem = (page, text) => page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: text });
const openMenu = async (page, tap) => { const more = page.locator('.track [data-act="more"]').first(); await (tap ? more.tap() : more.click()); };
const pick = async (page, tap, text) => { const it = menuItem(page, text); await (tap ? it.tap() : it.click()); };

(async () => {
  const browser = await chromium.launch();
  for (const [w, android] of [[360, false], [412, false], [360, true]]) {
    const tag = `${w}${android ? '-android' : ''}`;
    const { page, context, state } = await fx.create(browser, w, { mobile: true, collections: [fx.summary], fixtures });
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await fx.go(page, '/tracks');
    check(await page.evaluate(() => document.documentElement.dataset.shell) === 'phone', `${tag}: phone shell`);
    for (const [what, item, wait] of [['Add to collection', 'Add to collection', '[data-ppclose]'], ['Remove from library?', 'Remove from library', '[data-ci="-1"]']]) {
      await openMenu(page, true); await pick(page, true, item);
      await page.locator(`dialog[open] ${wait}`).waitFor(); await settled(page);
      const m = await measure(page);
      await page.screenshot({ path: path.join(SHOTS, `${tag}-${what.replace(/\W+/g, '-').toLowerCase()}.png`) });
      check(Math.abs(m.wordBelow - m.title) <= 6, `${tag} ${what}: Cancel's word ${r1(m.wordBelow)} px above the bottom edge, title ${r1(m.title)} px below the top (within 6)`);
      check(m.wordAbove <= 26, `${tag} ${what}: Cancel's word ${r1(m.wordAbove)} px under the list (<= 26; was 30)`);
      check(m.btnH >= 44 && m.btnIn && m.btnTop >= 8, `${tag} ${what}: Cancel ${r1(m.btnH)} px tall, inside the dialog with room for its focus ring, ${r1(m.btnTop)} px under the list`);
      check(!m.scrolls, `${tag} ${what}: the dialog doesn't scroll`);
      await page.touchscreen.tap(m.x, m.y);
      const gone = await page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false);
      check(gone, `${tag} ${what}: a tap on Cancel's lowest pixel closes it`);
    }
    // Edit song info: Save beside Cancel keeps its 16 px above the actions
    await openMenu(page, true); await pick(page, true, 'Edit song info');
    await page.locator('dialog[open] [data-save]').waitFor();
    const e = await measure(page);
    check(e.actTop === 16, `${tag} Edit song info: Save and Cancel keep their 16 px above (${e.actTop})`);
    await page.locator('dialog[open] [data-close]').tap();
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    // Forced colours: Cancel is an outlined pill there, so it keeps its 16 px above and 24 px below
    if (!android && w === 360) {
      await page.emulateMedia({ forcedColors: 'active' });
      await openMenu(page, true); await pick(page, true, 'Add to collection');
      await page.locator('dialog[open] [data-ppclose]').waitFor(); await settled(page);
      const f = await measure(page);
      const below = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d.getBoundingClientRect().bottom - d.querySelector('[data-ppclose]').getBoundingClientRect().bottom; });
      check(f.actTop === 16 && below >= 24, `${tag} forced colours: the outlined Cancel keeps its room (${f.actTop} px above, ${r1(below)} px below)`);
      await page.screenshot({ path: path.join(SHOTS, `${tag}-forced-colours.png`) });
      await page.locator('dialog[open] [data-ppclose]').tap();
      await page.locator('dialog[open]').waitFor({ state: 'detached' });
      await page.emulateMedia({ forcedColors: 'none' });
    }
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tag}: nothing wider than the screen`);
    check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }
  // Desktop: the lone Cancel keeps its 16 px (its button isn't 44 px there)
  {
    const { page, context, state } = await fx.create(browser, 1280, { collections: [fx.summary] });
    await fx.go(page, '/tracks');
    await openMenu(page, false); await pick(page, false, 'Add to collection');
    await page.locator('dialog[open] [data-ppclose]').waitFor(); await settled(page);
    const m = await measure(page);
    check(m.actTop === 16, `1280 Add to collection: Cancel keeps its 16 px above (${m.actTop})`);
    await page.screenshot({ path: path.join(SHOTS, '1280-add-to-collection.png') });
    check(!state.errors.length, `1280: no page errors ${state.errors.join(' | ')}`);
    await context.close();
  }
  await browser.close();
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
