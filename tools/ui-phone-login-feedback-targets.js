// On a phone, the Help (?) menu, Report a problem / My reports dialogs, and signed-out Log in
// screen give every button, radio/checkbox label, disclosure summary, and troubleshooting link at
// least 44 × 44 px touch targets without overlap or horizontal overflow (also at 320 px and 170 %
// text zoom, and in Layout › Phone), while desktop keeps its compact sizing.
// Real candidate assets, isolated responses:
//   node tools/ui-phone-login-feedback-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-login-feedback-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = async (page, pct) => {
  const size = () => page.evaluate(() => { const b = [...document.querySelectorAll('.btn')].find((e) => e.getClientRects().length && e.textContent.trim()); return b ? parseFloat(getComputedStyle(b).fontSize) : 0; });
  const was = await size();
  await page.addStyleTag({ content: `html { text-size-adjust: ${pct}% !important; -webkit-text-size-adjust: ${pct}% !important; }` });
  const now = await size();
  check(was > 0 && now > was * 1.3, `text at ${pct} %: it did grow (a button's text ${was.toFixed(1)} → ${now.toFixed(1)} px)`);
};

const REFUSED = { status: 401, body: { error: 'missing or wrong bearer token' } };
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#fff"/></svg>';
const PASSPORT = 'https://passport.staging.pubky.app';
const OWNER = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';

const inspectTargets = (page, selectors) => page.evaluate((sels) => {
  const elsList = [];
  for (const sel of sels) {
    const els = [...document.querySelectorAll(sel)];
    for (let i = 0; i < els.length; i++) elsList.push({ sel, i, el: els[i] });
  }
  const boxes = elsList.map(({ sel, i, el }) => {
    const r = el.getBoundingClientRect();
    return { sel, i, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  });
  const overlaps = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.right > b.left + 0.5 && b.right > a.left + 0.5 && a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5) {
        overlaps.push(`${a.sel}[${a.i}] <-> ${b.sel}[${b.i}]`);
      }
    }
  }
  const results = [];
  for (const { sel, i, el } of elsList) {
    const r0 = el.getBoundingClientRect();
    if (r0.bottom > window.innerHeight || r0.top < 0) {
      if (el.closest('dialog[open]')) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      } else {
        const targetY = Math.max(0, window.scrollY + r0.top - window.innerHeight / 2 + r0.height / 2);
        window.scrollTo(0, targetY);
      }
    }
    const b = el.getBoundingClientRect();
    const midX = b.left + b.width / 2;
    // (a button's words stay inside its padding)
    let textIn = true;
    if (el.matches('.btn')) { const rg = document.createRange(); rg.selectNodeContents(el); const t = rg.getBoundingClientRect(); const cs = getComputedStyle(el); textIn = t.left >= b.left + parseFloat(cs.paddingLeft) - 0.5 && t.right <= b.right - parseFloat(cs.paddingRight) + 0.5; }
    const hitAt = (x, y) => {
      const h = document.elementFromPoint(x, y);
      return !!h && (h === el || el.contains(h));
    };
    results.push({
      sel,
      i,
      textIn,
      txt: (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40),
      w: Math.round(b.width * 10) / 10,
      h: Math.round(b.height * 10) / 10,
      left: Math.round(b.left * 10) / 10,
      right: Math.round(b.right * 10) / 10,
      top: Math.round(b.top * 10) / 10,
      bottom: Math.round(b.bottom * 10) / 10,
      hits: b.width > 0 && b.height > 0 && hitAt(midX, b.top + 2) && hitAt(midX, b.top + b.height / 2) && hitAt(midX, b.bottom - 2),
    });
  }
  return {
    // (the layout's width: with a page wider than the screen, a phone's innerWidth grows with it)
    vw: document.documentElement.clientWidth,
    iw: window.innerWidth,
    // (a dialog that is too wide scrolls inside itself)
    dlg: (() => { const d = document.querySelector('dialog[open]'); return d ? d.scrollWidth - d.clientWidth : 0; })(),
    sw: document.documentElement.scrollWidth,
    results,
    overlaps,
  };
}, selectors);

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. Help (?) menu & Report a problem / My reports dialogs across phone widths (+ 170% zoom) and desktop
    for (const cfg of [
      { w: 320, h: 640, mobile: true, phone: true, zoom: 100, tag: '320' },
      { w: 360, h: 640, mobile: true, phone: true, zoom: 100, tag: '360' },
      { w: 412, h: 640, mobile: true, phone: true, zoom: 100, tag: '412' },
      { w: 740, h: 360, mobile: true, phone: true, zoom: 100, tag: '740-landscape' },
      { w: 360, h: 640, mobile: true, phone: true, zoom: 170, tag: '360-zoom170' },
      { w: 800, h: 700, mobile: false, phone: true, zoom: 100, tag: '800-layout-phone' },
      { w: 480, h: 700, mobile: true, phone: false, zoom: 100, tag: '480-layout-desktop' },
      { w: 1280, h: 900, mobile: false, phone: false, zoom: 100, tag: '1280-desktop' },
    ]) {
      const { context, page, state } = await fx.create(browser, cfg.w, {
        mobile: cfg.mobile,
        touch: cfg.mobile,
        fixtures: {
          '/feedback/mine': { body: [{ id: 'fb_1', kind: 'problem', text: 'Sample report', sent_at: 1790000000, state: 'saved', preview: 'Sample report' }] },
        },
      });
      await page.setViewportSize({ width: cfg.w, height: cfg.h });
      if (cfg.tag === '800-layout-phone') {
        await page.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
      } else if (cfg.tag === '480-layout-desktop') {
        await page.addInitScript(() => localStorage.setItem('pm.layout', 'desktop'));
      }
      await fx.go(page, '/');
      await page.waitForSelector('.fb-help');
      if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);

      // Help menu
      await page.getByRole('button', { name: 'Help and problem reports' }).click();
      await page.waitForSelector('.fb-menu .fb-item');
      const menuCheck = await inspectTargets(page, ['.fb-menu .fb-item']);
      if (cfg.tag === '360') await page.screenshot({ path: path.join(SHOTS, 'help-menu-360.png') });
      check(menuCheck.sw <= menuCheck.vw + 1 && menuCheck.dlg <= 0 && menuCheck.results.every((r) => r.left >= -0.5 && r.right <= menuCheck.vw + 0.5 && r.textIn) && (!cfg.mobile || menuCheck.iw === menuCheck.vw), `${cfg.tag} help menu: no horizontal overflow (${menuCheck.sw} <= ${menuCheck.vw})`);
      check(menuCheck.overlaps.length === 0, `${cfg.tag} help menu: no overlaps (${menuCheck.overlaps.join('; ') || 'none'})`);
      if (cfg.phone) {
        check(menuCheck.results.length === 2 && menuCheck.results.every((r) => r.w >= 44 && r.h >= 44 && r.left >= 0 && r.right <= menuCheck.vw && r.hits),
          `${cfg.tag} help menu: 2 items >= 44x44 and reachable (${menuCheck.results.map((r) => `${r.w}x${r.h}:${r.hits}`).join(', ')})`);
      } else {
        check(menuCheck.results.length === 2 && menuCheck.results.every((r) => r.h < 44 && r.hits),
          `${cfg.tag} help menu: desktop stays compact (${menuCheck.results.map((r) => `${r.w}x${r.h}`).join(', ')})`);
      }

      // Report a problem dialog
      await page.getByRole('menuitem', { name: 'Report a problem…' }).click();
      await page.waitForSelector('.fb-dialog .fb-kind');
      const repCheck = await inspectTargets(page, ['.fb-dialog .fb-kind', '.fb-dialog .fb-tick', '.fb-dialog .dialog-actions .btn']);
      if (cfg.tag === '360') await page.screenshot({ path: path.join(SHOTS, 'report-dialog-360.png') });
      check(repCheck.sw <= repCheck.vw + 1 && repCheck.dlg <= 0 && repCheck.results.every((r) => r.left >= -0.5 && r.right <= repCheck.vw + 0.5 && r.textIn) && (!cfg.mobile || repCheck.iw === repCheck.vw), `${cfg.tag} report dialog: no horizontal overflow (${repCheck.sw} <= ${repCheck.vw})`);
      check(repCheck.overlaps.length === 0, `${cfg.tag} report dialog: no overlaps (${repCheck.overlaps.join('; ') || 'none'})`);
      if (cfg.phone) {
        check(repCheck.results.length === 6 && repCheck.results.every((r) => r.w >= 44 && r.h >= 44 && r.hits),
          `${cfg.tag} report dialog: kinds/tick/buttons >= 44x44 and reachable (${repCheck.results.map((r) => `${r.txt}:${r.w}x${r.h}:${r.hits}`).join(', ')})`);
        if (cfg.tag === '740-landscape') {
          const compact = await page.evaluate(() => {
            const d = document.querySelector('.fb-dialog');
            const t = document.querySelector('.fb-text');
            return { padTop: parseFloat(getComputedStyle(d).paddingTop), h: t.getBoundingClientRect().height };
          });
          check(compact.padTop <= 16 && compact.h <= 80, `${cfg.tag} report dialog: compact padding (${compact.padTop}) and textarea height (${compact.h.toFixed(1)}) on landscape phone`);
        }
      } else {
        check(repCheck.results.filter((r) => r.sel !== '.fb-dialog .dialog-actions .btn').every((r) => r.h < 44),
          `${cfg.tag} report dialog: desktop kinds/tick stay compact (${repCheck.results.map((r) => `${r.w}x${r.h}`).join(', ')})`);
      }
      await page.keyboard.press('Escape');

      // My reports dialog
      await page.getByRole('button', { name: 'Help and problem reports' }).click();
      await page.getByRole('menuitem', { name: 'My reports' }).click();
      await page.waitForSelector('.fb-dialog .fb-row');
      const mineCheck = await inspectTargets(page, ['.fb-dialog .dialog-actions .btn']);
      check(mineCheck.sw <= mineCheck.vw + 1 && mineCheck.dlg <= 0 && mineCheck.results.every((r) => r.left >= -0.5 && r.right <= mineCheck.vw + 0.5 && r.textIn) && (!cfg.mobile || mineCheck.iw === mineCheck.vw), `${cfg.tag} my reports dialog: no horizontal overflow`);
      if (cfg.phone) {
        check(mineCheck.results.length === 1 && mineCheck.results[0].w >= 44 && mineCheck.results[0].h >= 44 && mineCheck.results[0].hits,
          `${cfg.tag} my reports dialog: Close >= 44x44 (${mineCheck.results.map((r) => `${r.w}x${r.h}:${r.hits}`).join(', ')})`);
      }
      check(!state.errors.length, `${cfg.tag} feedback: no page errors (${state.errors.join('; ') || 'none'})`);
      await context.close();
    }

    // 2. Signed-out Log in screen across phone widths (+ 170% zoom, Layout › Phone, retry error) and desktop
    for (const cfg of [
      { w: 320, h: 640, mobile: true, phone: true, zoom: 100, tag: '320' },
      { w: 360, h: 640, mobile: true, phone: true, zoom: 100, tag: '360' },
      { w: 412, h: 640, mobile: true, phone: true, zoom: 100, tag: '412' },
      { w: 740, h: 360, mobile: true, phone: true, zoom: 100, tag: '740-landscape' },
      { w: 360, h: 640, mobile: true, phone: true, zoom: 170, tag: '360-zoom170' },
      { w: 800, h: 700, mobile: false, phone: true, zoom: 100, tag: '800-layout-phone' },
      { w: 480, h: 700, mobile: true, phone: false, zoom: 100, tag: '480-layout-desktop' },
      { w: 1280, h: 900, mobile: false, phone: false, zoom: 100, tag: '1280-desktop' },
    ]) {
      const { context, page, state } = await fx.create(browser, cfg.w, {
        mobile: cfg.mobile,
        touch: cfg.mobile,
        token: '',
        fixtures: {
          '/info': REFUSED,
          '/me': REFUSED,
          '/auth/pubky/start': { body: { id: 'flow1', url: 'pubkyauth://signin', owner: OWNER, owner_face: { id: OWNER, name: 'Alice' }, node_name: 'Home', renews: false, qr_svg: QR, passport: PASSPORT } },
          '/auth/pubky/poll': { body: { status: 'pending' } },
        },
      });
      await page.setViewportSize({ width: cfg.w, height: cfg.h });
      if (cfg.tag === '800-layout-phone') {
        await page.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
      } else if (cfg.tag === '480-layout-desktop') {
        await page.addInitScript(() => localStorage.setItem('pm.layout', 'desktop'));
      }
      await fx.go(page, '/');
      await page.waitForSelector('#loginpassport');
      if (cfg.zoom !== 100) await textZoom(page, cfg.zoom);

      const closedSels = cfg.mobile
        ? ['#loginring', '#loginqrbtn', '#loginpassport', '#logintoken > summary', '#installlogin']
        : ['#loginring', '#loginpassport', '#logintoken > summary', '#installlogin'];
      const closedCheck = await inspectTargets(page, closedSels);
      check(closedCheck.sw <= closedCheck.vw + 1 && closedCheck.dlg <= 0 && closedCheck.results.every((r) => r.left >= -0.5 && r.right <= closedCheck.vw + 0.5 && r.textIn) && (!cfg.mobile || closedCheck.iw === closedCheck.vw), `${cfg.tag} login: no horizontal overflow (${closedCheck.sw} <= ${closedCheck.vw})`);
      check(closedCheck.results.length === closedSels.length, `${cfg.tag} login: every closed control is there (${closedCheck.results.length} of ${closedSels.length})`);
      check(closedCheck.overlaps.length === 0, `${cfg.tag} login: no overlaps (${closedCheck.overlaps.join('; ') || 'none'})`);
      if (cfg.phone) {
        const mains = closedCheck.results.filter((r) => /loginring|loginpassport/.test(r.sel));
        if (cfg.mobile) check(mains.length === 2 && mains.every((r) => r.h >= 48), `${cfg.tag} login: the two main buttons keep their 48 px (${mains.map((r) => r.h).join(', ')})`);
        check(closedCheck.results.every((r) => r.w >= 44 && r.h >= 44 && r.hits),
          `${cfg.tag} login: closed controls >= 44x44 and reachable (${closedCheck.results.map((r) => `${r.sel}:${r.w}x${r.h}:${r.hits}`).join(', ')})`);
      } else {
        const sum = closedCheck.results.find((r) => r.sel === '#logintoken > summary');
        check(sum && sum.h < 44, `${cfg.tag} login: desktop summary stays compact (${sum && sum.h})`);
      }

      await page.locator('#logintoken > summary').click();
      await page.locator('.tokwhere > summary').click();
      // When expanded token instructions exceed the viewport height, body.signedout must actually scroll
      const scrollCheck = await page.evaluate(() => {
        const overflowY = getComputedStyle(document.body).overflowY;
        const canScroll = document.documentElement.scrollHeight > window.innerHeight;
        window.scrollTo(0, document.documentElement.scrollHeight);
        const scrolled = window.scrollY;
        window.scrollTo(0, 0);
        return { overflowY, canScroll, scrolled };
      });
      if (cfg.mobile && cfg.phone) check(scrollCheck.canScroll, `${cfg.tag} login token open: it is taller than the window`);
      check(!scrollCheck.canScroll || (scrollCheck.overflowY === 'auto' && scrollCheck.scrolled > 0),
        `${cfg.tag} login token open: page scrolls when taller than viewport (${JSON.stringify(scrollCheck)})`);
      const openSels = ['#logintoken > summary', '#tok', '.tokwhere > summary', '.tokplaces a.lnk', '#tokform button[type=submit]'];
      const openCheck = await inspectTargets(page, openSels);
      if (cfg.tag === '320') await page.screenshot({ path: path.join(SHOTS, 'login-tok-320.png'), fullPage: true });
      if (cfg.tag === '360') await page.screenshot({ path: path.join(SHOTS, 'login-tok-360.png'), fullPage: true });
      check(openCheck.sw <= openCheck.vw + 1 && openCheck.dlg <= 0 && openCheck.results.every((r) => r.left >= -0.5 && r.right <= openCheck.vw + 0.5 && r.textIn) && (!cfg.mobile || openCheck.iw === openCheck.vw), `${cfg.tag} login token open: no horizontal overflow (${openCheck.sw} <= ${openCheck.vw})`);
      check(openCheck.overlaps.length === 0, `${cfg.tag} login token open: no overlaps (${openCheck.overlaps.join('; ') || 'none'})`);
      if (cfg.phone) {
        check(openCheck.results.length === 5 && openCheck.results.every((r) => r.w >= 44 && r.h >= 44 && r.hits),
          `${cfg.tag} login token open: all 5 controls >= 44x44 and reachable (${openCheck.results.map((r) => `${r.sel}:${r.w}x${r.h}:${r.hits}`).join(', ')})`);
      } else {
        const lnk = openCheck.results.find((r) => r.sel === '.tokplaces a.lnk');
        check(lnk && lnk.h < 44, `${cfg.tag} login token open: desktop link stays compact (${lnk && lnk.h})`);
      }
      check(!state.errors.length, `${cfg.tag} login: no page errors (${state.errors.join('; ') || 'none'})`);
      await context.close();
    }

    // 3. Log in start error (#loginretry) on 360px phone
    {
      const { context, page, state } = await fx.create(browser, 360, {
        mobile: true,
        touch: true,
        token: '',
        fixtures: {
          '/info': REFUSED,
          '/me': REFUSED,
          '/auth/pubky/start': { status: 500, body: { error: 'Node busy' } },
        },
      });
      await page.setViewportSize({ width: 360, height: 640 });
      await fx.go(page, '/');
      await page.waitForSelector('#loginretry');
      const retryCheck = await inspectTargets(page, ['#loginretry']);
      check(retryCheck.results.length === 1 && retryCheck.results[0].w >= 44 && retryCheck.results[0].h >= 44 && retryCheck.results[0].hits,
        `360 login retry: #loginretry >= 44x44 and reachable (${retryCheck.results.map((r) => `${r.w}x${r.h}:${r.hits}`).join(', ')})`);
      check(!state.errors.length, `360 login retry: no page errors`);
      await context.close();
    }

    console.log(`\n${passed} passed, ${failed} failed`);
  } finally {
    await browser.close();
  }
  process.exit(failed ? 1 : 0);
})();
