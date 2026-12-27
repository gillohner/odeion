// Android adjustResize & iOS visualViewport soft-keyboard layout on phone:
//   - Android WebView (adjustResize) shrinks window.innerHeight alongside visualViewport.height, so
//     body.kb-open must activate while a text input is focused without setting --kb (no double padding).
//   - Both .bottomnav and .player hide whenever body.kb-open is active on phone (not only <= 500 px),
//     freeing ~121 px for Search results and Song page inline inputs above the keyboard.
//   - Dismissing the keyboard (even while input keeps focus) restores .bottomnav and .player; resizing
//     without a text input focused (e.g. desktop/test viewport resize) never triggers kb-open.
//   node tools/ui-phone-keyboard.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-keyboard-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stateSnapshot = (page) => page.evaluate(() => {
  const disp = (sel) => {
    const el = document.querySelector(sel);
    return el ? getComputedStyle(el).display : 'missing';
  };
  const main = document.getElementById('main');
  const kb = getComputedStyle(document.documentElement).getPropertyValue('--kb').trim();
  return {
    shell: document.documentElement.dataset.shell,
    kbOpen: document.body.classList.contains('kb-open'),
    kbVar: kb || '0px',
    navDisp: disp('.bottomnav'),
    playerDisp: disp('.player'),
    mainH: main ? Math.round(main.getBoundingClientRect().height) : 0,
    activeTag: document.activeElement ? document.activeElement.tagName : '',
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Android adjustResize on Search and Song page (390x844 -> 390x540)
    {
      const { context, page, state } = await fx.create(browser, 390, {
        mobile: true,
        fixtures: {
          '/tags': { body: { tags: [] } },
          '/discover/uri': { body: { uri: fx.SONG, tags: [], faces: {} } },
        },
      });
      await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      await page.setViewportSize({ width: 390, height: 844 });
      await fx.go(page, '/');
      await page.waitForSelector('#search');

      const base = await stateSnapshot(page);
      check(base.shell === 'phone' && !base.kbOpen && base.navDisp !== 'none' && base.playerDisp !== 'none',
        `390x844 initial: phone shell with tabs (${base.navDisp}) and player (${base.playerDisp}) visible`);

      // Resize without a text input focused must not activate kb-open
      await page.setViewportSize({ width: 390, height: 640 });
      await sleep(100);
      const nonInputResize = await stateSnapshot(page);
      check(!nonInputResize.kbOpen && nonInputResize.navDisp !== 'none' && nonInputResize.playerDisp !== 'none',
        `390x640 non-input resize: kb-open stays false (${nonInputResize.kbOpen}), bars stay visible`);
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(100);

      // Focus #search and simulate Android adjustResize keyboard (both innerHeight and vv.height shrink)
      await page.click('#search');
      await page.fill('#search', 'Aurora');
      await page.setViewportSize({ width: 390, height: 540 });
      await sleep(150);
      const searchKb = await stateSnapshot(page);
      check(searchKb.kbOpen && searchKb.kbVar === '0px',
        `android adjustResize Search: kb-open=${searchKb.kbOpen}, --kb=${searchKb.kbVar}`);
      check(searchKb.navDisp === 'none' && searchKb.playerDisp === 'none' && searchKb.mainH >= 460,
        `android adjustResize Search: bars hidden (nav=${searchKb.navDisp}, player=${searchKb.playerDisp}), #main=${searchKb.mainH}px`);
      await page.screenshot({ path: path.join(SHOTS, 'android-search-kb.png') });

      // Dismiss keyboard while #search keeps focus -> bars return
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(150);
      const afterDismiss = await stateSnapshot(page);
      check(!afterDismiss.kbOpen && afterDismiss.navDisp !== 'none' && afterDismiss.playerDisp !== 'none',
        `android dismiss while focused: kb-open=${afterDismiss.kbOpen}, nav=${afterDismiss.navDisp}, player=${afterDismiss.playerDisp}`);

      // Rotate portrait -> landscape while keyboard is open -> kb-open stays active, then clears on dismiss
      await page.setViewportSize({ width: 390, height: 540 });
      await sleep(120);
      await page.setViewportSize({ width: 844, height: 180 });
      await sleep(120);
      const rotKb = await stateSnapshot(page);
      check(rotKb.kbOpen && rotKb.navDisp === 'none' && rotKb.playerDisp === 'none',
        `android rotate while kb open: kb-open=${rotKb.kbOpen}, nav=${rotKb.navDisp}, player=${rotKb.playerDisp}`);
      // Pinched in and out again with the keyboard still open: the bars stay away
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2.5 });
      const zoomedIn = await page.waitForFunction(() => window.visualViewport.scale > 2 && window.visualViewport.height < 100, null, { timeout: 5000 }).then(() => true, () => false);
      await sleep(120);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
      const zoomedOut = await page.waitForFunction(() => window.visualViewport.scale < 1.05 && window.visualViewport.height > 150, null, { timeout: 5000 }).then(() => true, () => false);
      await sleep(120);
      const rotPinched = await stateSnapshot(page);
      check(zoomedIn && zoomedOut && rotPinched.kbOpen && rotPinched.navDisp === 'none',
        `android rotated, pinched in and out with kb open: kb-open=${rotPinched.kbOpen}, nav=${rotPinched.navDisp} (${zoomedIn}, ${zoomedOut})`);
      await page.setViewportSize({ width: 844, height: 290 });
      await sleep(120);
      const rotClosed = await stateSnapshot(page);
      check(!rotClosed.kbOpen && rotClosed.navDisp !== 'none',
        `android rotate dismiss (>80px landscape chrome): kb-open=${rotClosed.kbOpen}, nav=${rotClosed.navDisp}`);
      await page.setViewportSize({ width: 844, height: 180 });
      await sleep(120);
      const rotReopen = await stateSnapshot(page);
      check(rotReopen.kbOpen && rotReopen.navDisp === 'none',
        `android landscape reopen after calibrated baseline: kb-open=${rotReopen.kbOpen}, nav=${rotReopen.navDisp}`);
      await page.setViewportSize({ width: 844, height: 290 });
      await sleep(120);
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(120);

      // Offline connection bar (#connbar) stays low above the bottom/keyboard while typing (never covers #search)
      await page.evaluate(() => {
        const cb = document.getElementById('connbar');
        const txt = cb && cb.querySelector('.connbar-text');
        if (txt) txt.textContent = 'Reconnecting…';
        if (cb) { cb.hidden = false; cb.dataset.seen = '1'; }
        window.dispatchEvent(new Event('resize'));
      });
      await page.click('#search');
      await page.setViewportSize({ width: 390, height: 540 });
      await sleep(150);
      const cbState = await page.evaluate(() => {
        const cb = document.getElementById('connbar');
        const s = document.getElementById('search');
        const r = cb ? cb.getBoundingClientRect() : null;
        const sr = s ? s.getBoundingClientRect() : null;
        return {
          low: !!cb && cb.classList.contains('low'),
          top: r ? Math.round(r.top) : 0,
          bottom: r ? Math.round(r.bottom) : 0,
          searchBottom: sr ? Math.round(sr.bottom) : 0,
        };
      });
      check(cbState.low && cbState.top >= cbState.searchBottom + 8 && cbState.bottom <= 540,
        `android kb-open connbar stays low clear of #search: low=${cbState.low}, connbar=${cbState.top}..${cbState.bottom}, searchBottom=${cbState.searchBottom}`);
      await page.evaluate(() => {
        const cb = document.getElementById('connbar');
        if (cb) { cb.hidden = true; delete cb.dataset.seen; }
        window.dispatchEvent(new Event('resize'));
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(120);

      // Blur while keyboard is still closing (height still 540 at blur), then reopen on second focus
      await page.click('#search');
      await page.setViewportSize({ width: 390, height: 540 });
      await sleep(120);
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.waitForFunction(() => !document.body.classList.contains('kb-open'), null, { timeout: 3000 }).catch(() => {});
      const blurredStillSmall = await stateSnapshot(page);
      check(!blurredStillSmall.kbOpen, `blur while closing: kb-open clears (${blurredStillSmall.kbOpen})`);
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(100);
      await page.click('#search');
      await page.setViewportSize({ width: 390, height: 540 });
      await sleep(120);
      const reopenKb = await stateSnapshot(page);
      check(reopenKb.kbOpen && reopenKb.navDisp === 'none' && reopenKb.playerDisp === 'none',
        `second open after blur-while-closing: kb-open=${reopenKb.kbOpen}, bars hidden`);
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(100);

      // Song page inline "Add a tag..." with Android adjustResize
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('.ptag-add');
      await page.click('.ptag-add');
      await page.waitForSelector('[data-htag-add]');
      await page.click('[data-htag-add]');
      await page.setViewportSize({ width: 390, height: 540 });
      await sleep(150);
      const tagKb = await stateSnapshot(page);
      const tagInputRect = await page.$eval('[data-htag-add]', (el) => {
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
      });
      check(tagKb.kbOpen && tagKb.navDisp === 'none' && tagKb.playerDisp === 'none' && tagInputRect.top >= 0 && tagInputRect.bottom <= 540,
        `android adjustResize Song tag input: kb-open=${tagKb.kbOpen}, nav=${tagKb.navDisp}, player=${tagKb.playerDisp}, input=${tagInputRect.top}..${tagInputRect.bottom}`);
      await page.screenshot({ path: path.join(SHOTS, 'android-song-tag-kb.png') });
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(100);

      // iOS / visualViewport-only shrink at 390x844 (vv.height = 554, innerHeight = 844)
      await page.evaluate(() => {
        const vv = window.visualViewport;
        if (vv) {
          Object.defineProperty(vv, 'height', { get: () => 554, configurable: true });
          Object.defineProperty(vv, 'scale', { get: () => 1, configurable: true });
          vv.dispatchEvent(new Event('resize'));
        }
      });
      await sleep(120);
      const iosKb = await stateSnapshot(page);
      check(iosKb.kbOpen && iosKb.kbVar === '290px' && iosKb.navDisp === 'none' && iosKb.playerDisp === 'none',
        `iOS visualViewport 390x844: kb-open=${iosKb.kbOpen}, --kb=${iosKb.kbVar}, nav=${iosKb.navDisp}, player=${iosKb.playerDisp}`);

      check(!state.errors.length, `no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }

    // 2. Desktop (1280x900) stays unaffected when resizing with focused #search
    {
      const { context, page, state } = await fx.create(browser, 1280);
      await page.setViewportSize({ width: 1280, height: 900 });
      await fx.go(page, '/');
      await page.waitForSelector('#search');
      await page.click('#search');
      await page.setViewportSize({ width: 1280, height: 550 });
      await sleep(120);
      const desk = await stateSnapshot(page);
      check(desk.shell === 'desktop' && !desk.kbOpen && desk.playerDisp !== 'none',
        `desktop 1280 resize with #search focus: kb-open=${desk.kbOpen}, player=${desk.playerDisp}`);
      check(!state.errors.length, `desktop no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }

    // 3. Small coarse tablet/phone landscape: shrinking to <= 440px while a text field has focus
    //    keeps desktop until focus leaves, then switches to phone on focusout without another resize
    {
      const { context, page, state } = await fx.create(browser, 412, { mobile: true, touch: true });
      await page.setViewportSize({ width: 740, height: 480 });
      await fx.go(page, '/');
      await page.waitForSelector('#search');
      const startShell = await page.evaluate(() => document.documentElement.dataset.shell);
      await page.click('#search');
      await page.setViewportSize({ width: 740, height: 420 });
      await sleep(120);
      const focusedShell = await page.evaluate(() => document.documentElement.dataset.shell);
      await page.evaluate(() => document.getElementById('search')?.blur());
      await sleep(120);
      const blurredShell = await page.evaluate(() => document.documentElement.dataset.shell);
      check(startShell === 'desktop' && focusedShell === 'desktop' && blurredShell === 'phone',
        `short-landscape focusout switches desktop -> phone (${startShell} -> ${focusedShell} -> ${blurredShell})`);
      check(!state.errors.length, `short-landscape focusout no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
