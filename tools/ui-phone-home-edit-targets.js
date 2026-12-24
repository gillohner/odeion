// Phone targets for Home › Edit Home, Settings › Play from, and Queue across 320/360/412,
// 170% text zoom, Android stub, and 800 Layout › Phone (fine pointer), plus 1280 desktop.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-home-edit-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-home-edit-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++; else failed++;
};

const applyZoom = (page, pct) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${pct}% !important; text-size-adjust: ${pct}% !important; }` });

function hitMetricsScript() {
  return (sel) => [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length).map((el) => {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const ps = getComputedStyle(el, '::before');
    let left = r.left, right = r.right, top = r.top, bottom = r.bottom;
    if (ps.content !== 'none' && ps.content !== '' && ps.position === 'absolute') {
      const pt = parseFloat(ps.top), pb = parseFloat(ps.bottom), pl = parseFloat(ps.left), pr = parseFloat(ps.right);
      if (!Number.isNaN(pl)) left += pl;
      if (!Number.isNaN(pr)) right -= pr;
      if (!Number.isNaN(pt)) top += pt;
      if (!Number.isNaN(pb)) bottom -= pb;
    }
    const w = right - left, h = bottom - top;
    const hitOk = !el.disabled && el.offsetParent ? [
      [left + 1, top + h / 2],
      [right - 1, top + h / 2],
      [left + w / 2, top + 1],
      [left + w / 2, bottom - 1],
    ].every(([x, y]) => {
      const at = document.elementFromPoint(x, y);
      return at && (at === el || el.contains(at));
    }) : true;
    return { w: +w.toFixed(1), h: +h.toFixed(1), boxW: +r.width.toFixed(1), boxH: +r.height.toFixed(1), disabled: !!el.disabled, hitOk };
  });
}

// The width and height an arrow really has: how far a tap to each side of its middle still finds it (a
// neighbour's reach painted over it counts for the neighbour)
const ownedScript = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length && !el.disabled).map((el) => {
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect(); const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
  const mine = (x, y) => { const at = document.elementFromPoint(x, y); return !!at && (at === el || el.contains(at)); };
  const reach = (dx, dy) => { let n = 0; while (n < 60 && mine(cx + dx * (n + 0.5), cy + dy * (n + 0.5))) n += 0.5; return n; };
  return { w: reach(-1, 0) + reach(1, 0), h: reach(0, -1) + reach(0, 1) };
});
const QUEUE = [1, 2, 3].map((i) => ({ uri: `track:${i}`, title: `Song ${i}`, artist: 'Sefa', duration_ms: 200000 }));

function makeFixtures() {
  const services = [
    { id: 'library', name: 'Your library', connected: true },
    { id: 'qobuz', name: 'Qobuz', connected: true },
    { id: 'spotify', name: 'Spotify', connected: true, note: 'plays on a Spotify Connect device' },
  ];
  return {
    '/pubky': { body: { user: 'pk1234567890abcdef' } },
    '/play-order': { body: { order: ['library', 'qobuz', 'spotify'], services } },
    '/me/prefs': { body: { home_layout: { value: { order: ['svc-tidal', 'played', 'added'], hidden: [] } } } },
  };
}

async function testHomeEditAndLists(browser, label, width, opts = {}) {
  const fixtures = makeFixtures();
  const { page, context, state } = await fx.create(browser, width, {
    mobile: opts.mobile ?? true,
    touch: opts.touch ?? opts.mobile ?? true,
    fixtures,
  });
  try {
    await context.addInitScript((q) => { localStorage.setItem('pm.browserQueue', JSON.stringify(q)); }, QUEUE);
    if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    if (opts.layoutPhone) {
      await fx.go(page, '/settings/layout');
      await page.evaluate(() => localStorage.setItem('pm.layout', 'phone'));
      await page.reload();
    }
    await fx.go(page, '/home');
    if (opts.zoom) await applyZoom(page, opts.zoom);
    await page.waitForSelector('#hedit');
    await page.click('#hedit');
    await page.waitForSelector('#h-edit .list-row');

    const labels = await page.evaluate(() => [...document.querySelectorAll('#h-edit .list-row label')].map((l) => {
      const r = l.getBoundingClientRect();
      return { text: l.textContent.trim(), h: +r.height.toFixed(1) };
    }));
    if (opts.zoom) { const fs = await page.evaluate(() => { const w = document.createTreeWalker(document.querySelector('#h-edit .list-row label'), NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode()) && !n.data.trim()); const r = document.createRange(); r.selectNodeContents(n); return r.getClientRects()[0].height; }); check(fs >= 22, `${label} Edit Home: the text is enlarged (${fs.toFixed(1)} px high)`); }
    const arrows = await page.evaluate(hitMetricsScript(), '#h-edit .list-row .icon-btn');
    check(arrows.length >= 2, `${label} Edit Home: arrows measured (${arrows.length})`);
    const ov = await page.evaluate(() => { const de = document.documentElement; const m = document.querySelector('#main'); return Math.max(de.scrollWidth - de.clientWidth, m.scrollWidth - m.clientWidth, ...[...document.querySelectorAll('#h-edit .list-row > *')].map((e) => Math.ceil(e.getBoundingClientRect().right - e.closest('.list').getBoundingClientRect().right - 0.5))); });

    if (opts.desktop) {
      check(labels.every((l) => l.h < 40), `${label} Edit Home: desktop labels stay compact (${labels[0].h} px)`);
    } else {
      const minL = Math.min(...labels.map((l) => l.h));
      check(minL >= 44, `${label} Edit Home: checkbox labels >= 44 px tall (min ${minL} px)`);
      const minArrow = opts.touch === false ? 44 : 48;
      const minW = Math.min(...arrows.map((a) => a.w));
      const minH = Math.min(...arrows.map((a) => a.h));
      check(minW >= minArrow && minH >= minArrow, `${label} Edit Home: arrow hit areas >= ${minArrow} px (min ${minW}×${minH})`);
      check(arrows.every((a) => a.hitOk), `${label} Edit Home: enabled arrows own all 4 edges of their hit box`);
      // Click inside row padding near top of label (row.y + 8, outside the old 20 px centered label)
      const firstRow = page.locator('#h-edit .list-row').first();
      await firstRow.scrollIntoViewIfNeeded();
      const rb = await firstRow.boundingBox();
      const beforeChecked = await page.locator('#h-edit [data-hshow]').first().isChecked();
      await page.mouse.click(rb.x + 80, rb.y + 8);
      const afterChecked = await page.locator('#h-edit [data-hshow]').first().isChecked();
      check(afterChecked !== beforeChecked, `${label} Edit Home: click near top of row (y + 8 px) toggles checkbox`);
    }
    check(ov <= 0, `${label} Edit Home: no horizontal overflow (${ov})`);
    if (label === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'after-home-edit-360.png') });

    // Check Play from and Queue targets on Layout > Phone (fine pointer) and 360 coarse touch
    if (opts.layoutPhone || label === '360-phone') {
      await fx.go(page, '/settings/playfrom');
      await page.waitForSelector('#gorder .porder-row');
      const pfArrows = await page.evaluate(hitMetricsScript(), '#gorder .porder-row .icon-btn');
      const pfOwned = await page.evaluate(ownedScript, '#gorder .porder-row .icon-btn');
      check(pfOwned.length >= 4 && pfOwned.every((a) => a.w >= 43.5 && a.h >= 43.5), `${label} Play from: each arrow's own tap is >= 44 px (${pfOwned.map((a) => `${a.w}×${a.h}`).join(', ')})`);
      if (opts.layoutPhone) {
        check(pfArrows.every((a) => a.hitOk), `${label} Play from: enabled arrows own their hit edges without stealing from neighbour`);
        await page.screenshot({ path: path.join(SHOTS, 'after-playfrom-800-phone.png') });
        // Click 3 px left of [data-odown="0"]'s drawn 36 px box (reaches via ::before inset: -4px)
        const dn0Box = await page.locator('#gorder [data-odown="0"]').boundingBox();
        await page.route('**/v1/play-order', async (r) => {
          if (r.request().method() === 'PUT') {
            state.hits.push({ v: '/play-order', m: 'PUT', body: r.request().postData() });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixtures['/play-order'].body) });
          }
          return r.fallback();
        });
        const putDone = page.waitForResponse((r) => r.url().endsWith('/v1/play-order') && r.request().method() === 'PUT');
        await page.mouse.click(dn0Box.x - 3, dn0Box.y + dn0Box.height / 2);
        await putDone;
        const put = JSON.parse((state.hits.filter((h) => h.v === '/play-order' && h.m === 'PUT').pop() || {}).body || '{}');
        check(String(put.order) === 'qobuz,library,spotify', `${label} Play from: click 3 px outside [data-odown] box moves that service down (${put.order})`);
      }

      // Queue with 3 songs in the browser's queue (put there before the page loads)
      await page.evaluate(() => localStorage.setItem('pm.zone', 'browser'));
      await fx.go(page, '/queue');
      await page.waitForSelector('.list.queue [data-qi]');
      const qBtns = await page.evaluate(hitMetricsScript(), '.list.queue :is([data-qi], .qmore)');
      check(qBtns.length >= 6 && qBtns.every((b) => b.w >= 44 && b.h >= 44), `${label} Queue: play and More hit areas >= 44 px (${qBtns.map((b) => `${b.w}×${b.h}`).slice(0, 2).join(', ')})`);
      check(qBtns.every((b) => b.hitOk), `${label} Queue: play and More own all 4 edges of their hit box`);
      if (opts.layoutPhone) {
        const qmoreBox = await page.locator('.list.queue .qmore').first().boundingBox();
        await page.mouse.click(qmoreBox.x - 3, qmoreBox.y + qmoreBox.height / 2);
        await page.locator('.popover.menu .pop-item').first().waitFor();
        check(await page.locator('.popover.menu').isVisible(), `${label} Queue: click 3 px outside .qmore box opens menu`);
      }
    }
    check(state.errors.length === 0, `${label} Home/Lists: no pageerror (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await testHomeEditAndLists(browser, '320-phone', 320);
    await testHomeEditAndLists(browser, '360-phone', 360);
    await testHomeEditAndLists(browser, '360-android', 360, { android: true });
    await testHomeEditAndLists(browser, '412-phone', 412);
    await testHomeEditAndLists(browser, '360-zoom170', 360, { zoom: 170 });
    await testHomeEditAndLists(browser, '800-layout-phone', 800, { mobile: false, touch: false, layoutPhone: true });
    await testHomeEditAndLists(browser, '1280-desktop', 1280, { mobile: false, touch: false, desktop: true });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
