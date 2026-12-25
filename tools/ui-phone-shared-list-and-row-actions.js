// Phone: (1) on a person's shared collections list (/shared/<user>), keep the author's short key
// together inside .nowrap without tearing mid-key or overflowing on narrow/zoomed phones, and keep
// shared rows directly focusable; (2) on Bookmarks › From other services (and Discover rows), share
// the 4 px gap between Play and More half and half on phones so More's touch layer never steals
// the gap right beside Play's drawn edge (while keeping 150 px for the title at 360 px).
// Real candidate assets, isolated responses: node tools/ui-phone-shared-list-and-row-actions.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-shared-list-and-row-actions-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const LINK = 'https://tidal.com/album/999';
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const fixtures = {
  [`/shared/${PK}/playlists`]: {
    body: [
      { id: '0035WKVKQDHSM', name: 'Alice Ambient Picks With A Long Title', items: 3, description: 'Shared ambient tracks from late night sessions' },
    ],
  },
  '/favourites': {
    body: {
      uris: [fx.SONG, LINK],
      tracks: [fx.track],
      albums: [],
      artists: [],
      other: [LINK],
    },
  },
  '/discover/describe': {
    body: [{ kind: 'album', uri: LINK, page: LINK, title: 'Tidal Album', artist: 'Someone', site: 'tidal.com', also_on: [] }],
  },
  '/discover/play': {
    body: { plays_from: { service: 'library', label: 'Your library' }, track_ids: [1] },
  },
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. /shared/<user> list across phone widths, zoom, Layout > Phone, and desktop
    for (const cfg of [
      { name: '320-phone', width: 320, mobile: true, touch: true, zoom: 1 },
      { name: '320-z170', width: 320, mobile: true, touch: true, zoom: 1.7 },
      { name: '360-phone', width: 360, mobile: true, touch: true, zoom: 1 },
      { name: '360-z200', width: 360, mobile: true, touch: true, zoom: 2.0 },
      { name: '412-android', width: 412, mobile: true, touch: true, zoom: 1, android: true },
      { name: '800-layout-phone', width: 800, mobile: false, touch: false, zoom: 1, layoutPhone: true },
      { name: '1280-desktop', width: 1280, mobile: false, touch: false, zoom: 1 },
    ]) {
      const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, fixtures });
      try {
        if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (cfg.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await fx.go(page, `/shared/${PK}`);
        await page.waitForSelector('[data-shpl]');
        if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
        const res = await page.evaluate(() => {
          const nw = document.querySelector('.page-head h2 .nowrap');
          const row = document.querySelector('[data-shpl]');
          const docOv = document.documentElement.scrollWidth - document.documentElement.clientWidth;
          const m = document.querySelector('#main');
          const mainOv = m ? m.scrollWidth - m.clientWidth : 0;
          let keyLines = 0;
          if (nw) {
            const range = document.createRange();
            range.selectNodeContents(nw);
            const tops = new Set([...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).map((r) => Math.round(r.top / 4)));
            keyLines = tops.size;
          }
          return {
            hasNowrap: !!nw,
            keyText: nw ? nw.textContent.trim() : '',
            keyRects: keyLines,
            spanRects: nw ? nw.getClientRects().length : 0,
            nwTruncated: nw ? nw.scrollWidth > nw.clientWidth + 1 : true,
            h2Overflow: nw ? nw.getBoundingClientRect().right > document.querySelector('.page-head').getBoundingClientRect().right + 1 : true,
            docOv,
            mainOv,
            rowTab: row ? row.getAttribute('tabindex') : null,
            rowRole: row ? row.getAttribute('role') : null,
          };
        });
        check(res.hasNowrap && res.keyText.includes('…') && res.keyText.endsWith('31o') && !res.nwTruncated, `${cfg.name}: /shared/<user> wraps full short key in .nowrap without truncating ("${res.keyText}")`);
        if (cfg.zoom > 1) {
          check(res.keyRects >= 1 && res.keyRects <= 2 && res.spanRects === 1, `${cfg.name}: zoomed short key wraps cleanly inside .nowrap without mid-line split (${res.keyRects} lines, ${res.spanRects} span rect)`);
        } else {
          check(res.keyRects === 1 && res.spanRects === 1, `${cfg.name}: short key stays on one line without splitting mid-key (${res.keyRects} line, ${res.spanRects} span rect)`);
        }
        check(!res.h2Overflow && res.docOv <= 0 && res.mainOv <= 0, `${cfg.name}: /shared/<user> fits viewport without overflow (doc=${res.docOv}, main=${res.mainOv})`);
        check(res.rowTab === '0' && res.rowRole === 'button', `${cfg.name}: [data-shpl] row carries tabindex="0" and role="button"`);
        check(!state.errors.length, `${cfg.name}: no page errors (${state.errors.join('; ')})`);
        if (['320-phone', '320-z170', '360-z200'].includes(cfg.name)) {
          await page.screenshot({ path: path.join(SHOTS, `shared-list-${cfg.name}.png`) });
        }
        if (cfg.name === '360-phone') {
          await page.locator('[data-shpl]').focus();
          await page.keyboard.press('Enter');
          const opened = await page.waitForFunction(() => location.pathname.endsWith('/0035WKVKQDHSM'), null, { timeout: 3000 }).then(() => true, () => false);
          check(opened, `${cfg.name}: Enter on focused [data-shpl] opens the shared collection`);
        }
      } finally { await context.close(); }
    }

    // 2. Bookmarks › From other services (.list-row > .row-actions:not(.q-actions)) symmetric reach
    for (const cfg of [
      { name: '320-phone', width: 320, mobile: true, touch: true, zoom: 1 },
      { name: '360-phone', width: 360, mobile: true, touch: true, zoom: 1 },
      { name: '360-z170', width: 360, mobile: true, touch: true, zoom: 1.7 },
      { name: '412-android', width: 412, mobile: true, touch: true, zoom: 1, android: true },
      { name: '800-layout-phone', width: 800, mobile: false, touch: false, zoom: 1, layoutPhone: true },
    ]) {
      const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, fixtures });
      try {
        if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (cfg.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dplay]');
        if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
        const hit = await page.evaluate(() => {
          const acts = document.querySelector('#favother .row-actions');
          const play = document.querySelector('#favother [data-dplay]');
          const more = document.querySelector('#favother [data-dmore]');
          play.scrollIntoView({ block: 'center', behavior: 'instant' });
          const pr = play.getBoundingClientRect();
          const mr = more.getBoundingClientRect();
          const cx = pr.left + pr.width / 2;
          const cy = pr.top + pr.height / 2;
          const mcx = mr.left + mr.width / 2;
          const mcy = mr.top + mr.height / 2;
          const on = (el, x, y) => {
            const t = document.elementFromPoint(x, y);
            return !!t && (t === el || el.contains(t));
          };
          return {
            gap: Math.round((mr.left - pr.right) * 10) / 10,
            cssGap: getComputedStyle(acts).columnGap,
            playLeftHit: on(play, cx - 21, cy),
            playRightHit: on(play, cx + 21, cy),
            playTopHit: on(play, cx, cy - 21),
            playBotHit: on(play, cx, cy + 21),
            moreLeftHit: on(more, mcx - 21, mcy),
            moreRightHit: on(more, mcx + 21, mcy),
            moreTopHit: on(more, mcx, mcy - 21),
            moreBotHit: on(more, mcx, mcy + 21),
            docOv: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        check(hit.gap >= 3.5, `${cfg.name}: Bookmarks other row-actions gap is >= 4 px (got ${hit.gap} px, css ${hit.cssGap})`);
        check(hit.playLeftHit && hit.playRightHit && hit.playTopHit && hit.playBotHit, `${cfg.name}: Play has symmetric >= 44 px reach (${JSON.stringify(hit)})`);
        check(hit.moreLeftHit && hit.moreRightHit && hit.moreTopHit && hit.moreBotHit, `${cfg.name}: More has symmetric >= 44 px reach (${JSON.stringify(hit)})`);
        check(hit.docOv <= 0, `${cfg.name}: Bookmarks fits without overflow (${hit.docOv})`);
        if (cfg.name === '360-phone') {
          const hitsBefore = state.hits.length;
          const pt = await page.evaluate(() => {
            const p = document.querySelector('#favother [data-dplay]').getBoundingClientRect();
            return { x: p.left + p.width / 2 + 21, y: p.top + p.height / 2 };
          });
          await page.mouse.move(pt.x, pt.y);
          await page.mouse.down();
          await page.waitForTimeout(400); // (pressed for longer than the press takes to show)
          const held = await page.evaluate(({ x, y }) => { const p = document.querySelector('#favother [data-dplay]'); const t = document.elementFromPoint(x, y); return { on: !!t && (t === p || p.contains(t)), active: p.matches(':active') }; }, pt);
          check(held.active && held.on, `${cfg.name}: held down, Play keeps its reach under the finger (${JSON.stringify(held)})`);
          await page.mouse.up();
          let askedPlay = false;
          for (let i = 0; i < 40 && !askedPlay; i++) {
            askedPlay = state.hits.slice(hitsBefore).some((h) => h.v === '/discover/play');
            if (!askedPlay) await new Promise((r) => setTimeout(r, 50));
          }
          const menuOpen = await page.locator('.popover.menu:not([hidden])').count();
          check(askedPlay && menuOpen === 0, `${cfg.name}: tapping 1 px right of Play's box starts playback instead of opening More`);
          await page.screenshot({ path: path.join(SHOTS, 'bookmarks-other-360.png') });
        }
        if (cfg.name === '800-layout-phone') {
          const rp = await page.evaluate(() => {
            const b = document.querySelector('#favsongs .track .no .rowplay');
            if (!b) return null;
            b.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = b.getBoundingClientRect();
            const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
            const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === b || b.contains(h)); };
            const run = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
            return { w: r.width, h: r.height, reachW: run(-1, 0) + run(1, 0), reachH: run(0, -1) + run(0, 1) };
          });
          check(!!rp && rp.reachW >= 43.5 && rp.reachH >= 43.5, `${cfg.name}: Bookmarks .rowplay has >= 44 px reach (${JSON.stringify(rp)})`);
        }
        check(!state.errors.length, `${cfg.name}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
