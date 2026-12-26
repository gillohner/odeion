// Phone Tag dialog targets & width fit + Your tags long-label wrap:
//   1. openTagDialog (#tdform / #tdadd / #tdclose / #tdinput) on phone (360, 320, 412 Android,
//      and 800 Layout > Phone): #tdadd >= 44 px tall, #tdclose stays >= 36 px wide beside a long
//      title and >= 44 px touch reach (including Layout > Phone), #tdinput fits inside 320 px
//      dialogs with zero overflow; desktop (1280) stays compact (< 44 px) on one row.
//   2. Your tags (/tags) at 320 px 200% text zoom & 360/412 phone: 20-char tag names wrap cleanly
//      inside .yourtag-open without mid-word right-edge clipping, and all row controls >= 44 px.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-tagdlg-and-yourtags.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-tagdlg-yourtags-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PID = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';

const longTrack = {
  ...fx.track,
  id: 1,
  title: 'Superlongunbrokenalbumortracktitlewithnospacesatallfortestingwrap',
};
const track2 = {
  ...fx.track2,
  id: 2,
  title: 'Road Home',
};

const reachMetrics = (el) => {
  const r = el.getBoundingClientRect();
  let left = r.left; let right = r.right; let top = r.top; let bottom = r.bottom;
  for (const pseudo of ['::before', '::after']) {
    const st = getComputedStyle(el, pseudo);
    if (st.content && st.content !== 'none' && st.position === 'absolute') {
      const il = parseFloat(st.left); const ir = parseFloat(st.right);
      const it = parseFloat(st.top); const ib = parseFloat(st.bottom);
      if (!Number.isNaN(il) && !Number.isNaN(ir)) { left = Math.min(left, r.left + il); right = Math.max(right, r.right - ir); }
      if (!Number.isNaN(it) && !Number.isNaN(ib)) { top = Math.min(top, r.top + it); bottom = Math.max(bottom, r.bottom - ib); }
    }
  }
  return { w: r.width, h: r.height, rw: right - left, rh: bottom - top, left, right, top, bottom };
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    const baseFixtures = {
      '/pubky': { body: { user: PID, name: 'Me', connected: true } },
      '/tags': {
        body: {
          tags: [
            { label: 'experimental-ambient', count: 4 },
            { label: 'late-night', count: 2 },
          ],
        },
      },
      '/tags/suggestions': { body: { tags: ['ambient', 'chill', 'late-night'] } },
    };

    // 1. Phone viewports: 360x640, 320x568 (100% + 200% zoom), 412x915 (Android stub)
    for (const cfg of [
      { label: '360-phone', width: 360, height: 640, mobile: true, android: false, zoom: 1 },
      { label: '320-phone', width: 320, height: 568, mobile: true, android: false, zoom: 1 },
      { label: '320-zoom200', width: 320, height: 568, mobile: true, android: false, zoom: 2 },
      { label: '412-android', width: 412, height: 915, mobile: true, android: true, zoom: 1 },
    ]) {
      let puts = 0;
      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: cfg.mobile,
        tracks: [longTrack, track2],
        fixtures: baseFixtures,
      });
      await page.setViewportSize({ width: cfg.width, height: cfg.height });
      if (cfg.android) {
        await context.addInitScript(() => { window.pmDesktop = { platform: 'android', openUrl: () => {}, back: () => {} }; });
      }
      await page.route('**/v1/tags*', async (r) => {
        if (r.request().method() === 'PUT') {
          puts++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        return r.fallback();
      });

      // 1a. Single-song Tag dialog
      await fx.go(page, '/song/lib-1');
      if (cfg.zoom > 1) await textZoom(page, cfg.zoom);
      await page.waitForSelector('#imore');
      await page.locator('#imore').tap();
      await page.locator('.menu .pop-item').filter({ hasText: /^Tag…$/ }).tap();
      await page.waitForSelector('dialog.tagdialog #tdadd');
      await sleep(150);

      const dlg = await page.evaluate((src) => {
        const reach = eval(`(${src})`);
        const d = document.querySelector('dialog.tagdialog');
        const dr = d.getBoundingClientRect();
        const add = reach(document.querySelector('#tdadd'));
        const cls = reach(document.querySelector('#tdclose'));
        const inp = document.querySelector('#tdinput').getBoundingClientRect();
        const h2 = document.querySelector('.tagdlg-head h2').getBoundingClientRect();
        return {
          add,
          cls,
          inp: { left: inp.left, right: inp.right, width: inp.width, height: inp.height },
          dlg: { left: dr.left, right: dr.right, width: dr.width, scrollW: d.scrollWidth, clientW: d.clientWidth },
          h2Right: h2.right,
          scrollX: document.documentElement.scrollWidth - innerWidth,
        };
      }, reachMetrics.toString());

      check(dlg.add.h >= 44 && dlg.add.w >= 44, `${cfg.label}: #tdadd is >= 44×44 px (${dlg.add.w.toFixed(1)}×${dlg.add.h.toFixed(1)})`);
      check(dlg.cls.w >= 36 && dlg.cls.h >= 36, `${cfg.label}: #tdclose keeps >= 36×36 px box beside long title (${dlg.cls.w.toFixed(1)}×${dlg.cls.h.toFixed(1)})`);
      check(dlg.cls.rw >= 44 && dlg.cls.rh >= 44, `${cfg.label}: #tdclose touch reach >= 44×44 px (${dlg.cls.rw.toFixed(1)}×${dlg.cls.rh.toFixed(1)})`);
      check(dlg.inp.right <= dlg.dlg.right + 0.5 && dlg.dlg.scrollW <= dlg.dlg.clientW + 1, `${cfg.label}: #tdinput fits inside dialog (${dlg.inp.width.toFixed(1)} px, scrollW=${dlg.dlg.scrollW}/${dlg.dlg.clientW})`);
      check(dlg.scrollX <= 0, `${cfg.label}: no horizontal overflow in Tag dialog (${dlg.scrollX})`);
      await page.screenshot({ path: path.join(SHOTS, `after-tagdlg-${cfg.label}.png`) });

      if (cfg.label === '360-phone') {
        await page.fill('#tdinput', 'focus-test');
        await page.locator('#tdadd').scrollIntoViewIfNeeded();
        await page.locator('#tdadd').tap();
        await page.waitForFunction(() => /Tagged #focus-test/.test(document.querySelector('#tdmsg')?.textContent || ''));
        check(puts === 1, `${cfg.label}: tapping #tdadd submits tag`);
      }
      await page.locator('#tdclose').scrollIntoViewIfNeeded();
      await page.locator('#tdclose').tap();
      await page.waitForFunction(() => !document.querySelector('dialog.tagdialog'));

      // 1b. Multi-select Tag dialog on /album/lib-7 (#tdadd says "Tag songs")
      await fx.go(page, '/album/lib-7');
      if (cfg.zoom > 1) await textZoom(page, cfg.zoom);
      await page.waitForSelector('[data-selstart]');
      await page.locator('[data-selstart]').tap();
      await page.locator('.selbar [data-sel="all"]').tap();
      await page.locator('.selbar [data-sel="tag"]').tap();
      await page.waitForSelector('dialog.tagdialog #tdadd');
      const multiAdd = await page.evaluate(() => {
        const r = document.querySelector('#tdadd').getBoundingClientRect();
        return { w: r.width, h: r.height };
      });
      check(multiAdd.h >= 44 && multiAdd.w >= 44, `${cfg.label}: multi-select #tdadd >= 44×44 px (${multiAdd.w.toFixed(1)}×${multiAdd.h.toFixed(1)})`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog.tagdialog'));

      // 1c. Your tags (/tags) wrapping & touch targets
      await fx.go(page, '/tags');
      if (cfg.zoom > 1) await textZoom(page, cfg.zoom);
      await page.waitForSelector('#yourtags [data-ytrow="experimental-ambient"]');
      await sleep(150);
      const yt = await page.evaluate((src) => {
        const reach = eval(`(${src})`);
        const row = document.querySelector('[data-ytrow="experimental-ambient"]');
        const rr = row.getBoundingClientRect();
        const name = row.querySelector('.yourtag-open .name');
        const nr = name.getBoundingClientRect();
        const cs = getComputedStyle(name);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
        const open = reach(row.querySelector('.yourtag-open'));
        const sel = reach(row.querySelector('.yourtag-sel'));
        const ren = reach(row.querySelector('[data-ytrename]'));
        const del = reach(row.querySelector('[data-ytdel]'));
        return {
          scrollX: document.documentElement.scrollWidth - innerWidth,
          nameFits: nr.right <= rr.right + 0.5 && name.scrollWidth <= name.clientWidth + 1,
          wrappedLines: nr.height / lh,
          openH: open.rh,
          selW: sel.rw,
          selH: sel.rh,
          renH: ren.rh,
          delH: del.rh,
        };
      }, reachMetrics.toString());

      check(yt.scrollX <= 0, `${cfg.label}: /tags no horizontal overflow (${yt.scrollX})`);
      check(yt.nameFits, `${cfg.label}: /tags long label fits inside row without clipping`);
      if (cfg.zoom >= 2) check(yt.wrappedLines > 1.3, `${cfg.label}: /tags 20-char tag wraps onto >= 2 lines (${yt.wrappedLines.toFixed(2)} lines)`);
      check(yt.openH >= 44 && yt.selW >= 44 && yt.selH >= 44 && yt.renH >= 44 && yt.delH >= 44,
        `${cfg.label}: /tags row targets >= 44 px (open=${yt.openH.toFixed(1)}, sel=${yt.selW.toFixed(1)}×${yt.selH.toFixed(1)}, ren=${yt.renH.toFixed(1)}, del=${yt.delH.toFixed(1)})`);
      await page.screenshot({ path: path.join(SHOTS, `after-yourtags-${cfg.label}.png`) });

      check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 2. Layout > Phone (800x900 fine-pointer desktop with Phone shell)
    {
      const { context, page, state } = await fx.create(browser, 800, {
        tracks: [longTrack],
        fixtures: baseFixtures,
      });
      await fx.go(page, '/settings/appearance');
      await page.locator('[data-shell-opt="phone"], button:has-text("Phone")').first().click();
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#imore');
      await page.click('#imore');
      await page.locator('.menu .pop-item').filter({ hasText: /^Tag…$/ }).click();
      await page.waitForSelector('dialog.tagdialog #tdadd');
      const lp = await page.evaluate((src) => {
        const reach = eval(`(${src})`);
        const add = reach(document.querySelector('#tdadd'));
        const cls = reach(document.querySelector('#tdclose'));
        const cRect = document.querySelector('#tdclose').getBoundingClientRect();
        const hit = document.elementFromPoint(cRect.left - 2, cRect.top + cRect.height / 2);
        return {
          shell: document.documentElement.dataset.shell,
          add,
          cls,
          edgeHitsClose: !!hit && (hit.id === 'tdclose' || !!hit.closest('#tdclose')),
        };
      }, reachMetrics.toString());

      check(lp.shell === 'phone', `800-layout-phone: data-shell=phone`);
      check(lp.add.h >= 44, `800-layout-phone: #tdadd >= 44 px (${lp.add.h.toFixed(1)})`);
      check(lp.cls.rw >= 44 && lp.cls.rh >= 44 && lp.edgeHitsClose, `800-layout-phone: #tdclose reach >= 44×44 px (${lp.cls.rw.toFixed(1)}×${lp.cls.rh.toFixed(1)}, edgeHit=${lp.edgeHitsClose})`);
      await page.screenshot({ path: path.join(SHOTS, 'after-tagdlg-800-layout-phone.png') });
      check(!state.errors.length, `800-layout-phone: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 3. Desktop (1280x900): Tag dialog stays compact (< 44 px) and input + Add tag sit on one row
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [longTrack],
        fixtures: baseFixtures,
      });
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#imore');
      await page.click('#imore');
      await page.locator('.menu .pop-item').filter({ hasText: /^Tag…$/ }).click();
      await page.waitForSelector('dialog.tagdialog #tdadd');
      const dt = await page.evaluate(() => {
        const d = document.querySelector('dialog.tagdialog');
        const inp = document.querySelector('#tdinput').getBoundingClientRect();
        const add = document.querySelector('#tdadd').getBoundingClientRect();
        return { addH: add.height, sameRow: Math.abs(inp.top - add.top) < 8, scrollW: d.scrollWidth, clientW: d.clientWidth };
      });
      check(dt.addH < 44, `1280-desktop: #tdadd stays compact (< 44 px, got ${dt.addH.toFixed(1)})`);
      check(dt.sameRow && dt.scrollW <= dt.clientW + 1, `1280-desktop: #tdinput and #tdadd sit on one row without overflow`);
      check(!state.errors.length, `1280-desktop: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 4. Duplicate suggestion chip across two groups in Tag dialog marks all copies busy before & after redraw and joins in-flight PUT
    for (const cfg of [{ label: '1280-desktop', width: 1280, mobile: false }, { label: '360-phone', width: 360, mobile: true }]) {
      let puts = 0;
      let holdTagsGet = false;
      let relTags = null;
      let tagsGetSeen = false;
      let tagsGate = new Promise((res) => { relTags = res; });
      let relPut = null;
      let putSeen = null;
      const putWait = new Promise((res) => { putSeen = res; });
      const putGate = new Promise((res) => { relPut = res; });
      const dupFixtures = {
        '/pubky': { body: { user: PID, name: 'Me', connected: true } },
        '/tags/suggestions': {
          body: {
            mine: [{ label: 'ambient', count: 4 }],
            following: [{ label: 'ambient', by: [PID] }, { label: 'dub', by: [PID] }],
            genres: [{ label: 'ambient' }],
          },
        },
      };
      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: cfg.mobile,
        tracks: [longTrack],
        fixtures: dupFixtures,
      });
      await page.route(/\/v1\/tags(\?.*)?$/, async (r) => {
        const m = r.request().method();
        if (m === 'GET') {
          if (holdTagsGet) {
            tagsGetSeen = true;
            if (tagsGate) await tagsGate;
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, tags: [], own: [] }) });
        }
        if (m === 'PUT') {
          puts++;
          putSeen();
          await putGate;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, pending: false }) });
        }
        return r.fallback();
      });
      try {
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#imore');
        holdTagsGet = true;
        await page.click('#imore');
        await page.locator('.menu .pop-item').filter({ hasText: /^Tag…$/ }).click();
        await page.waitForFunction(() => document.querySelectorAll('#tdsugg [data-tsugg="ambient"]').length === 3, null, { timeout: 10000 });
        const sawGet = tagsGetSeen;
        check(sawGet, `${cfg.label}: duplicate-tag check held initial GET /tags`);
        await page.locator('#tdsugg [data-tsugg="ambient"]').first().click();
        await Promise.race([putWait, sleep(10000).then(() => { throw new Error('PUT /tags was not sent'); })]);
        const beforeRedraw = await page.evaluate(() => [...document.querySelectorAll('#tdsugg [data-tsugg="ambient"]')].map((b) => ({
          busy: b.getAttribute('aria-busy'),
          dis: b.getAttribute('aria-disabled'),
        })));
        check(beforeRedraw.length === 3 && beforeRedraw.every((x) => x.busy === 'true' && x.dis === 'true'),
          `${cfg.label}: clicking one duplicate suggestion marks all copies busy immediately (${JSON.stringify(beforeRedraw)})`);
        // Let GET /tags resolve so paint() redraws the dialog while PUT /tags is still in flight
        tagsGate = null; relTags();
        await page.waitForSelector('#tdbody .spin', { state: 'detached' });
        const afterRedraw = await page.evaluate(() => [...document.querySelectorAll('#tdsugg [data-tsugg="ambient"]')].map((b) => ({
          busy: b.getAttribute('aria-busy'),
          dis: b.getAttribute('aria-disabled'),
        })));
        check(afterRedraw.length === 3 && afterRedraw.every((x) => x.busy === 'true' && x.dis === 'true'),
          `${cfg.label}: redraw keeps all duplicate suggestion chips busy (${JSON.stringify(afterRedraw)})`);
        // Clicking the second copy while the first PUT is in flight joins without sending a duplicate PUT
        await page.evaluate(() => document.querySelectorAll('#tdsugg [data-tsugg="ambient"]')[1].click());
        await sleep(100);
        check(puts === 1, `${cfg.label}: pressing duplicate suggestion while in flight sends no second PUT (${puts})`);
        relPut();
        await page.waitForSelector('#tdbody [data-tdrm="ambient"]', { timeout: 10000 });
        const leftSuggs = await page.locator('#tdsugg [data-tsugg="ambient"]').count();
        check(leftSuggs === 0, `${cfg.label}: duplicate suggestion chips removed once tagged (${leftSuggs})`);
        check(!state.errors.length, `${cfg.label}: duplicate suggestion no page errors`);
      } finally { await context.close(); }
    }

    // 5. Phone Tag dialog keeps header (#tdclose) and #tdform (#tdinput + #tdadd) inside the viewport
    //    without scrolling the outer dialog when suggestions fill the screen at 200% text size or short
    //    soft-keyboard heights, while #tdsugg scrolls internally with usable height (>= 44 px).
    //    tight: too short for all of it. #tdsugg still keeps its 44 px (32 without its least height), and the
    //    outer dialog scrolls the few px that are missing. over: shorter still, all of the dialog scrolls.
    for (const cfg of [
      { label: '360x640-zoom200', width: 360, height: 640, zoom: 2 },
      { label: '320x568-zoom200', width: 320, height: 568, zoom: 2 },
      { label: '360x360-kbd', width: 360, height: 360, zoom: 1 },
      { label: '360x300-kbd', width: 360, height: 300, zoom: 1, tight: true },
      { label: '360x360-zoom200', width: 360, height: 360, zoom: 2, over: true },
    ]) {
      const sugFixtures = {
        '/pubky': { body: { user: PID, name: 'Me', connected: true } },
        '/tags': {
          body: {
            tags: [{ label: 'ambient', uri: fx.SONG }, { label: 'dub-techno', uri: fx.SONG }],
            homeserver: { connected: true },
          },
        },
        '/tags/suggestions': {
          body: {
            mine: [{ label: 'chillout', count: 8 }, { label: 'deep', count: 5 }, { label: 'focus', count: 3 }],
            following: [{ label: 'drone', by: [PID] }, { label: 'night', by: [PID] }],
            genres: [{ label: 'electronic' }, { label: 'techno' }],
          },
        },
      };
      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: true,
        tracks: [longTrack],
        fixtures: sugFixtures,
      });
      try {
        await page.setViewportSize({ width: cfg.width, height: cfg.height });
        await fx.go(page, '/song/lib-1');
        if (cfg.zoom > 1) await textZoom(page, cfg.zoom);
        await page.waitForSelector('#imore');
        await page.locator('#imore').tap();
        await page.locator('.menu .pop-item').filter({ hasText: /^Tag…$/ }).tap();
        await page.waitForSelector('dialog.tagdialog #tdsugg [data-tsugg]');
        await page.locator('#tdadd').tap();
        await page.waitForFunction(() => /Enter a tag/i.test(document.querySelector('#tdmsg')?.textContent || ''));
        await sleep(150);
        const m = await page.evaluate(() => {
          const d = document.querySelector('dialog.tagdialog');
          const dr = d.getBoundingClientRect();
          const cls = document.querySelector('#tdclose').getBoundingClientRect();
          const inp = document.querySelector('#tdinput').getBoundingClientRect();
          const add = document.querySelector('#tdadd').getBoundingClientRect();
          const msg = document.querySelector('#tdmsg').getBoundingClientRect();
          const body = document.querySelector('#tdbody');
          const br = body.getBoundingClientRect();
          const sugg = document.querySelector('#tdsugg');
          const sr = sugg.getBoundingClientRect();
          const notice = document.querySelector('#tdnotice');
          const nr = notice.getBoundingClientRect();
          return {
            dlgInView: dr.top >= 0 && dr.bottom <= innerHeight + 0.5,
            dlgScrolls: d.scrollHeight > d.clientHeight + 1,
            clsInView: cls.top >= dr.top - 0.5 && cls.bottom <= innerHeight + 0.5,
            inpInView: inp.top >= dr.top && inp.bottom <= innerHeight + 0.5 && inp.bottom <= dr.bottom + 0.5,
            addInView: add.top >= dr.top && add.bottom <= innerHeight + 0.5 && add.bottom <= dr.bottom + 0.5,
            msgInView: msg.top >= dr.top && msg.bottom <= innerHeight + 0.5 && msg.bottom <= dr.bottom + 0.5,
            bodyH: Math.round(br.height),
            noticeH: Math.round(nr.height),
            noticeFont: parseFloat(getComputedStyle(notice.firstElementChild || notice).fontSize) || 12,
            suggOverflowY: getComputedStyle(sugg).overflowY,
            suggScrolls: sugg.scrollHeight > sugg.clientHeight + 1,
            suggH: Math.round(sr.height),
          };
        });
        check(m.dlgInView && (cfg.tight || cfg.over || !m.dlgScrolls), `${cfg.label}: Tag dialog stays inside viewport${cfg.tight ? '' : ' without outer scroll'} (${JSON.stringify(m)})`);
        if (!cfg.over) check(m.clsInView && m.inpInView && m.addInView && (cfg.tight || m.msgInView), `${cfg.label}: #tdclose, #tdinput, ${cfg.tight ? 'and #tdadd' : '#tdadd, and #tdmsg'} stay visible without scrolling (${JSON.stringify(m)})`);
        else {
          const reached = await page.evaluate(() => ['#tdclose', '#tdinput', '#tdadd'].map((q) => { const e = document.querySelector(q); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 0.5 && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }));
          check(reached.every(Boolean), `${cfg.label}: #tdclose, #tdinput and #tdadd are reached by scrolling the dialog (${reached})`);
        }
        check(m.bodyH >= 52, `${cfg.label}: #tdbody keeps at least one tag chip row reachable (${m.bodyH} px)`);
        check(m.noticeH >= Math.floor(m.noticeFont * 1.2), `${cfg.label}: #tdnotice stays at least one line tall (${m.noticeH} px, font=${m.noticeFont})`);
        check((m.suggOverflowY === 'auto' || m.suggOverflowY === 'scroll') && m.suggScrolls && m.suggH >= 44, `${cfg.label}: #tdsugg scrolls internally with usable height (${m.suggOverflowY}, scrolls=${m.suggScrolls}, h=${m.suggH})`);
        check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
