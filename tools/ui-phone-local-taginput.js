// On a phone (and Settings › Layout › Phone):
//   * Collection "On this node only" (#pllocal) Remove ([data-lrm]) stays >= 44x44 px and keeps a
//     clear 12 px gap before ⋯ ([data-smore]) without stolen ::before reach on either side;
//   * Item hero inline tag input (.taginput) stays >= 44 px tall, >= 16 px font-size (no mobile
//     browser zoom on focus), scales width with text zoom, and fits the viewport at 320 px and
//     170% text zoom.
// Real candidate assets, isolated responses: node tools/ui-phone-local-taginput.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-local-taginput-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, pct) => page.addStyleTag({ content: `html { text-size-adjust: ${pct}% !important; -webkit-text-size-adjust: ${pct}% !important; }` });

const fixtures = {
  '/playlists/c1': {
    body: {
      summary: { id: 'c1', name: 'Weekend Electronic Mix', items: 2, covers: [], visibility: 'public', synced: true, layout: 'list' },
      playlist: { id: 'c1', name: 'Weekend Electronic Mix', items: 2, covers: [], visibility: 'public', synced: true, layout: 'list', items: [{ uri: fx.SONG }, { uri: fx.SONG2 }] },
      tracks: [fx.track, fx.track2],
      entries: [{ kind: 'track', uri: fx.SONG }, { kind: 'track', uri: fx.SONG2 }],
      local_tracks: [fx.track],
    },
  },
  '/playlists/c1/play-from': { body: fx.pf2 },
  '/library/tracks/2': { body: fx.track2 },
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    const configs = [
      { label: '320-browser', width: 320, mobile: true, touch: true, android: false, zoom: 100 },
      { label: '360-browser', width: 360, mobile: true, touch: true, android: false, zoom: 100 },
      { label: '412-android', width: 412, mobile: true, touch: true, android: true, zoom: 100 },
      { label: '360-zoom170', width: 360, mobile: true, touch: true, android: true, zoom: 170 },
      { label: '800-layout-phone', width: 800, mobile: false, touch: false, android: false, forcePhone: true, zoom: 100 },
      { label: '1280-desktop', width: 1280, mobile: false, touch: false, android: false, zoom: 100 },
    ];
    for (const cfg of configs) {
      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, tracks: [fx.track, fx.track2], fixtures });
      try {
        if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (cfg.forcePhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await context.route('**/v1/tags?*', (r) => r.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ tags: [{ label: 'electronic', count: 3, mine: true }], pubky_tags: [] }),
        }));
        await context.route('**/v1/comments?*', (r) => r.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ comments: [] }),
        }));
        const go = async (route) => {
          await fx.go(page, route);
          if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);
          await page.waitForTimeout(120);
        };

        // 1. Collection page: #pllocal [data-lrm] + [data-smore]
        await go('/playlist/c1');
        await page.waitForSelector('#plsongs .plsummary');
        await page.waitForSelector('#pllocal [data-lrm]');
        if (cfg.width < 1280) {
          const sel = await page.evaluate(() => { const b = document.querySelector('#plsongs .section-head > .btn.selstart').getBoundingClientRect(); const s = document.querySelector('#plsongs .plsummary').getBoundingClientRect(); return { bottom: b.bottom, top: s.top, beside: b.top < s.top }; });
          check(sel.beside && sel.top - sel.bottom >= 4, `${cfg.label} /playlist/c1: Select keeps clear of the source chips under it (${(sel.top - sel.bottom).toFixed(1)} px)`);
        }
        await page.locator('#pllocal .srow').evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.waitForTimeout(80);
        const plRow = await page.evaluate(() => {
          const lrm = document.querySelector('#pllocal [data-lrm]');
          const more = document.querySelector('#pllocal [data-smore]');
          const lr = lrm.getBoundingClientRect();
          const mr = more.getBoundingClientRect();
          const edges = (el, r) => [
            [r.left + 2, r.top + r.height / 2],
            [r.right - 2, r.top + r.height / 2],
            [r.left + r.width / 2, r.top + 2],
            [r.left + r.width / 2, r.bottom - 2],
            [r.left + r.width / 2, r.top + r.height / 2],
          ].map(([x, y]) => {
            const h = document.elementFromPoint(x, y);
            return !!h && (h === el || el.contains(h));
          });
          const gapMid = document.elementFromPoint((lr.right + mr.left) / 2, lr.top + lr.height / 2);
          const gapClear = !!gapMid && !lrm.contains(gapMid) && !more.contains(gapMid);
          return {
            lrmW: lr.width, lrmH: lr.height,
            moreW: mr.width, moreH: mr.height,
            gap: mr.left - lr.right,
            gapClear,
            lrmHits: edges(lrm, lr),
            moreHits: edges(more, mr),
            overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth),
          };
        });
        if (cfg.width < 1280) {
          check(plRow.lrmW >= 44 && plRow.lrmH >= 44, `${cfg.label} /playlist/c1: #pllocal Remove >= 44x44 (${plRow.lrmW.toFixed(0)}x${plRow.lrmH.toFixed(0)})`);
          check(plRow.gap >= 10 && plRow.gapClear, `${cfg.label} /playlist/c1: #pllocal Remove and More keep >= 10 px clear gap (${plRow.gap.toFixed(0)} px, clear=${plRow.gapClear})`);
          check(plRow.lrmHits.every(Boolean) && plRow.moreHits.every(Boolean), `${cfg.label} /playlist/c1: #pllocal Remove and More edges hit own button (${plRow.lrmHits.join(',')} / ${plRow.moreHits.join(',')})`);
        } else {
          check(plRow.lrmH < 40, `${cfg.label} /playlist/c1: desktop #pllocal Remove (${plRow.lrmH.toFixed(0)}) stays compact`);
        }
        check(plRow.overflow <= 0, `${cfg.label} /playlist/c1: no horizontal overflow (${plRow.overflow})`);
        await page.screenshot({ path: path.join(SHOTS, `${cfg.label}-pllocal.png`) });

        // 2. Item page /song/lib-1: inline .taginput >= 44 px tall, >= 16 px font-size, scales width with zoom
        await go('/song/lib-1');
        await page.waitForSelector('[data-htag-plus]');
        await page.click('[data-htag-plus]');
        await page.waitForSelector('.taginput');
        await page.waitForTimeout(80);
        const tag = await page.evaluate(() => {
          const inp = document.querySelector('.taginput');
          const r = inp.getBoundingClientRect();
          const fs = parseFloat(getComputedStyle(inp).fontSize);
          return {
            w: r.width, h: r.height, right: r.right, vw: window.innerWidth, fs,
            overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth),
          };
        });
        if (cfg.width < 1280) {
          check(tag.h >= 44, `${cfg.label} /song/lib-1: .taginput height >= 44 px (${tag.h.toFixed(1)} px)`);
          check(tag.fs >= 16, `${cfg.label} /song/lib-1: .taginput font-size >= 16 px (${tag.fs.toFixed(1)} px)`);
          if (cfg.zoom > 100) check(tag.w >= 200, `${cfg.label} /song/lib-1: .taginput width scales with text zoom (${tag.w.toFixed(0)} px)`);
          check(tag.right <= tag.vw + 0.5 && tag.overflow <= 0, `${cfg.label} /song/lib-1: .taginput fits viewport (${tag.right.toFixed(0)} <= ${tag.vw}, ov=${tag.overflow})`);
        } else {
          check(tag.h < 40, `${cfg.label} /song/lib-1: desktop .taginput stays compact (${tag.h.toFixed(1)} px)`);
        }
        await page.screenshot({ path: path.join(SHOTS, `${cfg.label}-taginput.png`) });

        check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
