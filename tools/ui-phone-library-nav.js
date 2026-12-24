// Phone Library navigation: the current section (or focused tab on resize) stays in view, with 44 px targets,
// and a chip reached by Tab or Shift+Tab (Library chips, Albums' Quality chips) is whole and clear of the fades,
// also right after the chip was pressed with the mouse, or in the frame its row scrolled; a tap stays a tap
// when a lock or modifier key (Caps Lock, Fn, ...) arrives while the finger is down.
// Real app assets, isolated API fixtures; no live accounts or devices touched.
// NODE_PATH=/path/to/node_modules node tools/ui-phone-library-nav.js [repo root] [shots dir]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = process.argv[3];
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, label) => { console.log(`${ok ? 'ok' : 'FAIL'} ${label}`); if (!ok) failed++; };
const settle = (page) => page.waitForTimeout(250);
const geometry = (page, section) => page.evaluate((section) => {
  const row = document.querySelector('.libnav');
  const chip = row?.querySelector(section ? `[data-libnav="${section}"]` : '[aria-current="page"]');
  if (!row || !chip || !row.clientWidth) return null;
  const r = row.getBoundingClientRect(), c = chip.getBoundingClientRect();
  // Neither fade is a readable part of the row.
  const start = r.left + (row.classList.contains('more-left') ? 28 : 0);
  const edge = r.right - (row.classList.contains('more-right') ? 28 : 0);
  // (tappable: its whole label is on the readable part, and so is its middle; only a neighbour's
  // rounded end, its padding beside the label, may reach under a fade)
  const words = document.createRange(); words.selectNodeContents(chip); const t = words.getBoundingClientRect();
  return { visible: c.left >= start - 1 && c.right <= edge + 1, tappable: t.width > 0 && t.left >= start - 1 && t.right <= edge + 1 && c.x + c.width / 2 >= start && c.x + c.width / 2 <= edge, x: c.x + c.width / 2, y: c.y + c.height / 2,
    left: row.scrollLeft, current: row.querySelector('[aria-current="page"]')?.dataset.libnav,
    targets: [...row.children].every((e) => e.getBoundingClientRect().height >= 44 && e.getBoundingClientRect().width >= 44) };
}, section);
const tap = async (page, section) => {
  const g = await geometry(page, section);
  check(g?.tappable, `${section} can be tapped without scrolling the navigation`);
  if (!g?.tappable) return false;
  // A coordinate tap cannot silently scroll the target into view like locator.click().
  await page.touchscreen.tap(g.x, g.y);
  await page.waitForURL(`**/${section}`);
  await settle(page);
  return true;
};

// Where the focused chip of a sideways row is: whole, and clear of the row's fades
const focusedChip = (page, rowSel) => page.evaluate((rowSel) => {
  const row = document.querySelector(rowSel), a = document.activeElement;
  if (!row || !a || a.parentElement !== row) return null;
  const r = row.getBoundingClientRect(), c = a.getBoundingClientRect();
  const lo = r.left + (row.classList.contains('more-left') ? 28 : 0), hi = r.right - (row.classList.contains('more-right') ? 28 : 0);
  return { name: a.dataset.libnav ?? a.dataset.focus, clear: c.left >= lo - 1 && c.right <= hi + 1, at: `${Math.round(c.left - r.left)}..${Math.round(c.right - r.left)} of ${Math.round(r.width)}` };
}, rowSel);
// Shift+Tab from the chosen chip to the row's first, then Tab to its last: every chip the keyboard
// lands on is whole and clear of the fades (the browser's move plus the row's snapping left them
// part way off the row or under a fade)
const keyWalk = async (page, rowSel, label) => {
  for (let i = 0; i < 40; i++) { await page.keyboard.press('Tab'); if (await page.evaluate((rowSel) => document.activeElement?.parentElement === document.querySelector(rowSel) && document.activeElement.matches('[aria-current="page"], [aria-pressed="true"]'), rowSel)) break; }
  await settle(page);
  const first = await focusedChip(page, rowSel);
  const seen = first ? [first.name] : [];
  for (const key of ['Shift+Tab', 'Tab']) {
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press(key); await settle(page);
      const f = await focusedChip(page, rowSel);
      if (!f) break;
      seen.push(f.name);
      check(f.clear, `${label}: ${key} to ${f.name} shows it whole, clear of the fades (${f.at})`);
    }
    if (key === 'Shift+Tab') { await page.keyboard.press('Tab'); await settle(page); }
  }
  return seen;
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const label = `${width} ${android ? 'Android' : 'browser'}`;
      const { context, page, state } = await fx.create(browser, width, { mobile: true, collections: [fx.summary], favs: [fx.SONG] });
      await context.addInitScript((android) => {
        if (android) window.pmDesktop = { platform: 'android', version: 'fixture' };
        localStorage.setItem('pm.theme', android ? 'dark' : 'light');
      }, android);
      try {
        await fx.go(page, '/favourites');
        await page.waitForSelector('.libnav [aria-current="page"]');
        await settle(page);
        let g = await geometry(page);
        check(g?.visible && g.current === 'favourites', `${label}: deep link shows the selected Bookmarks tab`);
        check(g?.targets, `${label}: every Library tab is at least 44 by 44 px`);
        await fx.cleanCopy(page);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `bookmarks-${width}-${android ? 'android' : 'browser'}.png`) });

        await page.reload();
        await page.waitForSelector('.libnav [aria-current="page"]');
        await settle(page);
        check((await geometry(page))?.visible, `${label}: reload keeps the current tab visible`);

        if (await tap(page, 'tracks')) {
          g = await geometry(page);
          check(g?.visible && g.current === 'tracks', `${label}: Songs stays selected and visible`);
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `tracks-${width}-${android ? 'android' : 'browser'}.png`) });
          if (await tap(page, 'favourites')) {
            await page.goBack();
            await page.waitForURL('**/tracks');
            await settle(page);
            check((await geometry(page))?.current === 'tracks' && (await geometry(page))?.visible, `${label}: Back restores the visible current tab`);
          }
        }

        await fx.go(page, '/radio');
        await page.waitForSelector('.libnav [aria-current="page"]');
        await settle(page);
        check((await geometry(page))?.visible, `${label}: the last Library section is visible`);
        // A redraw elsewhere must not pull the navigation away from a person's swipe,
        // or scroll the page vertically to bring the row into view.
        await page.evaluate(() => {
          document.querySelector('.libnav').scrollLeft = 0;
          const spacer = document.createElement('div'); spacer.style.height = '2000px';
          document.querySelector('#main').appendChild(spacer);
        });
        await settle(page);
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 200; document.querySelector('#main h2').append(' '); });
        await settle(page);
        check((await geometry(page))?.left === 0, `${label}: unrelated updates preserve a manual horizontal scroll`);
        check(await page.$eval('#main', (e) => e.scrollTop) === 200, `${label}: unrelated updates preserve the page's vertical scroll`);

        await page.setViewportSize({ width: width === 360 ? 412 : 360, height: 900 });
        await settle(page);
        check((await geometry(page))?.visible, `${label}: resizing reveals the current tab again`);
        check(await page.$eval('#main', (e) => e.scrollTop) === 200, `${label}: revealing the tab does not scroll the page`);
        await fx.cleanCopy(page);

        await page.setViewportSize({ width, height: 900 });
        await fx.go(page, '/radio');
        await page.waitForSelector('.libnav [aria-current="page"]');
        await settle(page);
        // Use the keyboard, not locator.focus/click (which can scroll for us).
        const focusedLibrary = () => page.evaluate(() => document.activeElement?.dataset.libnav === 'library');
        for (let i = 0; i < 30 && !await focusedLibrary(); i++) await page.keyboard.press('Tab');
        await settle(page); // (the fades follow the row's scroll a frame later)
        check(await focusedLibrary() && (await geometry(page, 'library'))?.visible, `${label}: Tab reaches a visible Your library button`);
        await page.setViewportSize({ width: width === 360 ? 412 : 360, height: 900 });
        await settle(page);
        check(await focusedLibrary(), `${label}: resizing retains keyboard focus on Your library`);
        check((await geometry(page, 'library'))?.visible, `${label}: resizing keeps the entire focused button visible`);
        check((await geometry(page))?.current === 'radio', `${label}: resizing does not change the selected section`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `focused-resize-${width}-${android ? 'android' : 'browser'}.png`) });
        await fx.cleanCopy(page);

        // Keeping focus visible on resize must not turn into recentering on every redraw.
        const manualLeft = await page.$eval('.libnav', (e) => { e.scrollLeft = e.scrollWidth; return e.scrollLeft; });
        await page.$eval('#main h2', (e) => e.append(' '));
        await settle(page);
        check((await geometry(page))?.left === manualLeft && await focusedLibrary(), `${label}: unrelated updates preserve manual scrolling even with a focused tab`);
        await page.setViewportSize({ width, height: 900 });
        await settle(page);
        check(await focusedLibrary() && (await geometry(page, 'library'))?.visible, `${label}: resizing back reveals the focused button again`);
        await page.keyboard.press('Enter');
        await page.waitForURL('**/library');
        await settle(page);
        check((await geometry(page))?.current === 'library' && (await geometry(page))?.visible, `${label}: Enter opens the visible focused section`);

        for (const at of ['/favourites', '/radio']) {
          await fx.go(page, at);
          await page.waitForSelector('.libnav [aria-current="page"]');
          await settle(page);
          const seen = await keyWalk(page, '.main > .libnav', `${label} ${at}`);
          check(seen.length >= 8 && seen.includes('library') && seen.includes('radio'), `${label} ${at}: the keyboard walk reached both ends of the row (${seen.join(' ')})`);
        }
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `keyboard-walk-${width}-${android ? 'android' : 'browser'}.png`), clip: { x: 0, y: 0, width, height: 200 } });

        // A chip pressed with the mouse and let go off it (no click, so no new page): Tab away and
        // Shift+Tab back within the second, and the pressed chip comes back whole and clear of the
        // fades (it was taken for a click and left where the walk had moved it)
        // (the walk must end within the second the press counts for; on a slow runner it is tried again,
        // up to three times, rather than failing with nothing wrong or passing without testing anything)
        let pressed, backIn, back;
        for (let attempt = 0; attempt < 3; attempt++) {
          await fx.go(page, '/favourites');
          await page.waitForSelector('.libnav [aria-current="page"]');
          await settle(page);
          const pressAt = await page.$eval('.main > .libnav [aria-current="page"]', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
          await page.mouse.move(pressAt.x, pressAt.y); await page.mouse.down();
          const pressedTime = Date.now();
          await page.mouse.move(pressAt.x, pressAt.y + 160); await page.mouse.up();
          pressed = await page.evaluate(() => document.activeElement?.dataset.libnav);
          for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
          for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+Tab');
          backIn = Date.now() - pressedTime;
          await settle(page);
          back = await focusedChip(page, '.main > .libnav');
          if (backIn < 900) break;
        }
        check(pressed === 'favourites' && backIn < 900 && back?.name === 'favourites' && back.clear, `${label}: a chip pressed and let go off it, Tab x4 then Shift+Tab x4 in ${backIn} ms, comes back clear of the fades (${pressed} -> ${back?.name} ${back?.at})`);

        // A finger on a chip partly under the right fade while a lock or modifier key arrives (Caps Lock
        // from a keyboard, or a key the browser can't name), then the chip takes the focus as the
        // finger lifts: it is still a tap, so the row stays where it is. Any other key in between is
        // the keyboard, and the chip is brought clear of the fade.
        const held = await page.evaluate(async () => {
          const row = document.querySelector('.main > .libnav'), wait = (ms) => new Promise((r) => setTimeout(r, ms));
          document.activeElement?.blur();
          row.scrollLeft = 0; await wait(300);
          const b = row.getBoundingClientRect();
          const chip = [...row.children].find((c) => { const r = c.getBoundingClientRect(); return r.left < b.right - 28 && r.right > b.right - 28; });
          if (!chip || row.scrollWidth <= row.clientWidth) return null;
          const out = {};
          for (const key of ['a', 'Tab', 'Shift', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'OS', 'Super', 'Hyper', 'Symbol', 'SymbolLock', 'Unidentified']) {
            document.activeElement?.blur(); row.scrollLeft = 0; await wait(300);
            chip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, pointerType: 'touch', isPrimary: true }));
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
            document.body.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
            chip.focus({ preventScroll: true }); await wait(300);
            out[key] = row.scrollLeft > 1 ? 'moved' : 'stayed';
          }
          document.activeElement?.blur(); row.scrollLeft = 0;
          return { chip: chip.dataset.libnav, out };
        });
        const heldWrong = held ? Object.entries(held.out).filter(([k, v]) => v !== (k === 'a' || k === 'Tab' ? 'moved' : 'stayed')) : null;
        check(!!held && !heldWrong.length, `${label}: a chip under a finger stays put when a lock or modifier key arrives, and is brought clear after any other key (${held?.chip} ${JSON.stringify(held?.out)})`);

        // A key focus in the same frame as a scroll of the row (a held Tab, or a swipe): the chip is
        // judged by where the row is now, not by its fades of the frame before (a chip just inside the
        // left end stayed under the left fade the scroll had just turned on)
        await page.$eval('.main > .libnav', (e) => { e.scrollLeft = 0; });
        await page.waitForTimeout(1050); // (let the held-check's synthetic pointerdown expire)
        const sameFrame = await page.evaluate(() => {
          const row = document.querySelector('.main > .libnav'), chips = [...row.children];
          const wasLeft = row.classList.contains('more-left');
          document.activeElement?.blur(); // (a focus on the chip already focused is no focus move)
          for (let x = 2; x < row.scrollWidth - row.clientWidth; x++) {
            row.scrollLeft = x;
            const b = row.getBoundingClientRect();
            const chip = chips.find((c) => { const r = c.getBoundingClientRect(); return r.left > b.left + 2 && r.left < b.left + 27; });
            if (chip && row.scrollLeft > 1) { chip.focus(); return { name: chip.dataset.libnav, wasLeft }; }
          }
          return null;
        });
        await settle(page);
        const judged = await focusedChip(page, '.main > .libnav');
        check(sameFrame && !sameFrame.wasLeft && judged?.name === sameFrame.name && judged.clear, `${label}: a chip focused in the frame its row scrolled is moved clear of the new left fade (${sameFrame?.name} ${judged?.at})`);

        await fx.go(page, '/library');
        await page.waitForSelector('.libnav [aria-current="page"]');
        await settle(page);
        check((await geometry(page))?.visible && (await geometry(page))?.left === 0, `${label}: the first Library section starts at the beginning`);
        check(state.errors.length === 0, `${label}: no page errors (${state.errors.join(', ')})`);
      } finally { await context.close(); }
    }

    // Albums' Quality chips on a phone are the same kind of row
    for (const width of [360, 412]) {
      const many = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, title: `Album ${i + 1}`, album_artist: 'Band', year: 2000 + (i % 20), tracks: 1 }));
      const fmts = many.map((a) => ({ album_id: a.id, hi_res: a.id % 5 === 0, dsd: a.id % 13 === 0, lossless: a.id % 4 !== 0 }));
      const { context, page, state } = await fx.create(browser, width, { mobile: true, fixtures: { '/library/albums': { body: many }, '/library/albums/formats': { body: fmts } } });
      try {
        await fx.go(page, '/albums');
        await page.locator('#albumgrid .tile').first().waitFor();
        // Choose Lossy, the last chip, so the walk goes back along the whole row first
        await page.$eval('[data-focus="lossy"]', (b) => b.click());
        await page.locator('[data-focus="lossy"][aria-pressed="true"]').waitFor();
        await settle(page);
        const seen = await keyWalk(page, '.qualchips', `${width} Quality`);
        check(seen.filter((n) => n === 'hi_res').length === 2, `${width} Quality: Shift+Tab and Tab both crossed the row (${seen.join(' ')})`);
        check(seen.includes('') && seen.includes('lossy'), `${width} Quality: the keyboard walk reached both ends of the row (${seen.join(' ')})`);
        check(state.errors.length === 0, `${width} Quality: no page errors (${state.errors.join(', ')})`);
      } finally { await context.close(); }
    }

    const { context, page } = await fx.create(browser, 800, { touch: true });
    try {
      await fx.go(page, '/favourites'); await page.waitForSelector('.libnav', { state: 'attached' }); await settle(page);
      check(await page.locator('.libnav').isVisible(), 'desktop keeps its Library navigation');
      await page.setViewportSize({ width: 360, height: 800 }); await settle(page);
      check((await geometry(page))?.visible, 'switching from desktop to phone reveals the current section');
      const fontSize = await page.$eval('.libnav .chip', (e) => parseFloat(getComputedStyle(e).fontSize));
      await page.evaluate((size) => { document.documentElement.style.setProperty('--fs-sm', `${size * 1.3}px`); }, fontSize); await settle(page);
      check(await page.$eval('.libnav .chip', (e) => parseFloat(getComputedStyle(e).fontSize)) >= fontSize * 1.29, 'the larger-text check actually enlarges Library labels');
      check((await geometry(page))?.visible && (await geometry(page))?.targets, 'larger text keeps the current section visible and touchable');
      await fx.cleanCopy(page);
    } finally { await context.close(); }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
