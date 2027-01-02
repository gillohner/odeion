// Short viewports (landscape phones, compact desktop/tablet heights, and zoomed phones) keep
// Ask for music (#aidialog) and Tag these (#aitagdialog) scrollable without clipping #aierr,
// #aitagerr, result actions, Save as collection, or Publish / Cancel, while tall desktops keep
// internal scrolling inside .ai-picks and .ai-tag-groups.
//   node tools/ui-ai-dialog-scroll.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', {
  paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'],
}));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'ai-dialog-scroll-shots'));
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed += 1;
  else failed += 1;
};

const A = [{ id: 11, name: 'Sefa' }];
const tracks = Array.from({ length: 8 }, (_, i) => ({
  id: i + 1,
  title: `Journey part ${i + 1}`,
  artists: A,
  album: { id: 7, title: 'Journey' },
  duration_ms: 210000 + i * 1000,
  track_no: i + 1,
}));

function baseFixtures() {
  return {
    '/info': {
      body: {
        name: 'Fixture node',
        offline: false,
        capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
        library: { tracks: tracks.length, albums: 1, artists: 1, files: tracks.length, missing_files: 0 },
        zones: 1,
        outputs: 1,
      },
    },
    '/ai/status': {
      body: {
        available: true,
        enabled: true,
        configured: true,
        provider: 'openai_compatible',
        model: 'tag-model',
        running: false,
        disclosure: 'Sends your song details and tag spellings.',
      },
    },
  };
}

function installAskRoute(page, opts = {}) {
  let askCount = 0;
  return page.route('**/v1/ai/ask', async (route) => {
    askCount += 1;
    if (opts.failSecondAsk && askCount >= 2) {
      return route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Assistant provider timed out.' }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        reply: 'Here are some ambient tracks for a late night session.',
        picks: tracks.map((t) => ({
          uri: `https://musicbrainz.org/recording/11111111-1111-4111-8111-11111111111${t.id}`,
          track_id: t.id,
          title: t.title,
          artist: 'Sefa',
          album: 'Journey',
          duration_ms: t.duration_ms,
          reason: 'tagged #ambient by you',
        })),
        suggested_rules: { tags: ['ambient'], match: 'all', scope: 'everyone', reach: 'all', limit: 25 },
      }),
    });
  });
}

function installTagProposalsRoute(page, opts = {}) {
  return page.route('**/v1/ai/tag-proposals', async (route) => {
    if (opts.failProposals) {
      return route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Homeserver read timed out.' }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        reply: 'Proposed tags.',
        items: tracks.map((t) => ({
          uri: `https://musicbrainz.org/recording/11111111-1111-4111-8111-11111111111${t.id}`,
          track_id: t.id,
          title: t.title,
          artist: 'Sefa',
          existing_tags: ['ambient'],
          proposed: [
            { label: 'chill', reason: 'matches your library', grounded: true },
            { label: 'downtempo', reason: 'genre in the music catalogue', grounded: true },
          ],
        })),
      }),
    });
  });
}

async function setupPage(browser, vp, opts = {}) {
  const { context, page, state } = await fx.create(browser, vp.width, {
    mobile: !!opts.mobile,
    tracks,
    fixtures: baseFixtures(),
  });
  if (opts.mobile) {
    await context.addInitScript(([sw, sh]) => {
      window.pmDesktop = { platform: 'android', version: '0.1.0', hasLocalOutput: true, hasUsbDac: false };
      try {
        Object.defineProperty(window.screen, 'width', { get: () => sw });
        Object.defineProperty(window.screen, 'height', { get: () => sh });
      } catch { /* ignore if non-configurable */ }
    }, [vp.width, vp.height]);
  }
  await page.setViewportSize(vp);
  return { context, page, state };
}

async function measureReach(page, dlgSel, targetSel) {
  return page.evaluate(([dSel, tSel]) => {
    const d = document.querySelector(dSel);
    const t = d ? d.querySelector(tSel) : null;
    if (!d || !t) return { found: false };
    t.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    const dr = d.getBoundingClientRect();
    const tr = t.getBoundingClientRect();
    const st = getComputedStyle(d);
    const reachable = tr.height > 0
      && tr.top >= dr.top - 1
      && tr.bottom <= dr.bottom + 1
      && tr.bottom <= window.innerHeight + 1
      && tr.right <= window.innerWidth + 1;
    return {
      found: true,
      overflowY: st.overflowY,
      scrollH: d.scrollHeight,
      clientH: d.clientHeight,
      scrollW: d.scrollWidth,
      clientW: d.clientWidth,
      drTop: Math.round(dr.top),
      drBot: Math.round(dr.bottom),
      trTop: Math.round(tr.top),
      trBot: Math.round(tr.bottom),
      reachable,
    };
  }, [dlgSel, targetSel]);
}

async function checkDialogCommon(page, label, dlgSel, expectShell, listSel, expectTallDesktop) {
  const info = await page.evaluate(([dSel, lSel]) => {
    const d = document.querySelector(dSel);
    const list = lSel && d ? d.querySelector(lSel) : null;
    const dst = d ? getComputedStyle(d) : null;
    const lst = list ? getComputedStyle(list) : null;
    const smallBtns = d ? [...d.querySelectorAll('button')].filter((b) => {
      const s = getComputedStyle(b);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.height < 43.5;
    }).map((b) => ({ id: b.id, text: (b.textContent || '').trim().slice(0, 20), h: Math.round(b.getBoundingClientRect().height) })) : [];
    return {
      shell: document.documentElement.dataset.shell,
      dlgOverflowY: dst ? dst.overflowY : '',
      dlgScrollH: d ? d.scrollHeight : 0,
      dlgClientH: d ? d.clientHeight : 0,
      dlgHorizOv: d ? d.scrollWidth > d.clientWidth + 1 : false,
      docHorizOv: document.documentElement.scrollWidth > window.innerWidth + 1,
      listOverflowY: lst ? lst.overflowY : '',
      listScrollH: list ? list.scrollHeight : 0,
      listClientH: list ? list.clientHeight : 0,
      smallBtns,
    };
  }, [dlgSel, listSel]);

  check(info.shell === expectShell, `${label}: data-shell is ${expectShell} (got ${info.shell})`);
  check(info.dlgOverflowY === 'auto' || info.dlgOverflowY === 'scroll', `${label}: dialog allows vertical scroll (${info.dlgOverflowY})`);
  check(!info.dlgHorizOv && !info.docHorizOv, `${label}: no dialog or page horizontal overflow`);
  if (expectShell === 'phone') {
    check(info.smallBtns.length === 0, `${label}: phone buttons >= 44 px (${JSON.stringify(info.smallBtns)})`);
  }
  if (expectTallDesktop) {
    check(info.dlgScrollH <= info.dlgClientH + 1, `${label}: tall desktop outer dialog does not scroll (${info.dlgScrollH} <= ${info.dlgClientH})`);
    check((info.listOverflowY === 'auto' || info.listOverflowY === 'scroll') && info.listScrollH > info.listClientH + 1, `${label}: tall desktop ${listSel} scrolls internally (${info.listOverflowY}, ${info.listScrollH} > ${info.listClientH})`);
  }
}

async function checkAsk(browser, label, vp, opts = {}) {
  const { context, page, state } = await setupPage(browser, vp, opts);
  try {
    await installAskRoute(page, { failSecondAsk: true });
    await fx.go(page, '/tracks');
    await page.locator('#askopen').waitFor({ state: 'visible', timeout: 10000 });
    if (opts.zoom) await textZoom(page, opts.zoom);
    await page.locator('#askopen').click();
    await page.locator('#aiinput').waitFor({ state: 'visible', timeout: 10000 });
    await page.fill('#aiinput', 'ambient');
    await page.click('#aisubmit');
    await page.locator('#airesult .ai-picks').waitFor({ state: 'visible', timeout: 10000 });
    await page.fill('#aiinput', 'more chill');
    await page.click('#aisubmit');
    await page.locator('#aierr').waitFor({ state: 'visible', timeout: 10000 });

    const errBox = await page.evaluate(() => {
      const e = document.getElementById('aierr');
      const r = e ? e.getBoundingClientRect() : null;
      const st = e ? getComputedStyle(e) : null;
      return { h: r ? Math.round(r.height) : 0, mb: st ? parseFloat(st.marginBottom) : 0 };
    });
    check(errBox.h >= 24 && errBox.mb >= 8, `${label} Ask: #aierr visible (${errBox.h} px) with bottom margin (${errBox.mb} px)`);
    await checkDialogCommon(page, `${label} Ask`, 'dialog[open].ai-dialog', opts.expectShell, '.ai-picks', !!opts.tallDesktop);

    for (const sel of ['#aierr', '#aiundo', '#aisavesmart']) {
      const m = await measureReach(page, 'dialog[open].ai-dialog', sel);
      check(m.found && m.reachable, `${label} Ask: ${sel} reachable inside dialog (${JSON.stringify(m)})`);
    }
    await page.screenshot({ path: path.join(SHOTS, `ask-${label}.png`) });
    check(state.errors.length === 0, `${label} Ask: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function checkTagThese(browser, label, vp, opts = {}) {
  // Part A: 8 tag-group results + footer reachability
  {
    const { context, page, state } = await setupPage(browser, vp, opts);
    try {
      await installTagProposalsRoute(page, { failProposals: false });
      await fx.go(page, '/tracks');
      await page.locator('[data-selstart]').waitFor({ state: 'visible', timeout: 10000 });
      if (opts.zoom) await textZoom(page, opts.zoom);
      await page.click('[data-selstart]');
      await page.locator('.selbar [data-sel="all"]').click();
      await page.locator('.selbar [data-sel="tag-ai"]').click();
      await page.locator('#aitagres .ai-tag-group').first().waitFor({ state: 'visible', timeout: 10000 });

      await checkDialogCommon(page, `${label} Tag these`, 'dialog[open].aitag-dialog', opts.expectShell, '.ai-tag-groups', !!opts.tallDesktop);
      if (opts.expectShell === 'phone') {
        const tg = await page.evaluate(() => {
          const g = document.querySelector('#aitagres .ai-tag-groups');
          return g ? getComputedStyle(g).overflowY : '';
        });
        check(tg === 'visible', `${label} Tag these: phone .ai-tag-groups does not nest scrollbox (${tg})`);
      }
      for (const sel of ['#aitagpub', '#aitagfoot [data-close]']) {
        const m = await measureReach(page, 'dialog[open].aitag-dialog', sel);
        check(m.found && m.reachable, `${label} Tag these: ${sel} reachable inside dialog (${JSON.stringify(m)})`);
      }
      await page.screenshot({ path: path.join(SHOTS, `tag-these-${label}.png`) });
      check(state.errors.length === 0, `${label} Tag these: no page errors (${state.errors.join('; ')})`);
    } finally {
      await context.close();
    }
  }

  // Part B: real proposal error (502) shows #aitagerr with bottom spacing above footer
  {
    const { context, page, state } = await setupPage(browser, vp, opts);
    try {
      await installTagProposalsRoute(page, { failProposals: true });
      await fx.go(page, '/tracks');
      await page.locator('[data-selstart]').waitFor({ state: 'visible', timeout: 10000 });
      if (opts.zoom) await textZoom(page, opts.zoom);
      await page.click('[data-selstart]');
      await page.locator('.selbar [data-sel="all"]').click();
      await page.locator('.selbar [data-sel="tag-ai"]').click();
      await page.locator('#aitagerr').waitFor({ state: 'visible', timeout: 10000 });
      const errBox = await page.evaluate(() => {
        const e = document.getElementById('aitagerr');
        const r = e ? e.getBoundingClientRect() : null;
        const st = e ? getComputedStyle(e) : null;
        return { h: r ? Math.round(r.height) : 0, mb: st ? parseFloat(st.marginBottom) : 0 };
      });
      check(errBox.h >= 24 && errBox.mb >= 8, `${label} Tag these error: #aitagerr visible (${errBox.h} px) with bottom margin (${errBox.mb} px)`);
      const closeReach = await measureReach(page, 'dialog[open].aitag-dialog', '#aitagfoot [data-close]');
      check(closeReach.found && closeReach.reachable, `${label} Tag these error: Cancel reachable inside dialog`);
      check(state.errors.length === 0, `${label} Tag these error: no page errors (${state.errors.join('; ')})`);
    } finally {
      await context.close();
    }
  }
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // Landscape phone (`data-shell="phone"`), zoomed portrait phone, short desktop, and tall desktop
    await checkAsk(browser, 'phone-915x412', { width: 915, height: 412 }, { mobile: true, expectShell: 'phone' });
    await checkAsk(browser, 'phone-800x360', { width: 800, height: 360 }, { mobile: true, expectShell: 'phone' });
    await checkAsk(browser, 'phone-360-200pct', { width: 360, height: 740 }, { mobile: true, zoom: 2.0, expectShell: 'phone' });
    await checkAsk(browser, 'desktop-800x460', { width: 800, height: 460 }, { expectShell: 'desktop' });
    await checkAsk(browser, 'desktop-1280x900', { width: 1280, height: 900 }, { expectShell: 'desktop', tallDesktop: true });

    await checkTagThese(browser, 'phone-915x412', { width: 915, height: 412 }, { mobile: true, expectShell: 'phone' });
    await checkTagThese(browser, 'phone-800x360', { width: 800, height: 360 }, { mobile: true, expectShell: 'phone' });
    await checkTagThese(browser, 'phone-360-200pct', { width: 360, height: 740 }, { mobile: true, zoom: 2.0, expectShell: 'phone' });
    await checkTagThese(browser, 'desktop-800x460', { width: 800, height: 460 }, { expectShell: 'desktop' });
    await checkTagThese(browser, 'desktop-1280x900', { width: 1280, height: 900 }, { expectShell: 'desktop', tallDesktop: true });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
