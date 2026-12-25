// Phone touch targets (>= 44 px) on Settings › Service apps (.morenote > summary, .app-adv > summary,
// .app-adv a), Sources (.src-offgroup > summary, .sg-other > summary), and Library › My music
// (.set-adv > summary), while keeping desktop compact.
// Real candidate assets, isolated responses: node tools/ui-phone-settings-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-settings-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const apps = [
  { id: 'tidal', name: 'TIDAL', configured: true, from: 'builtin', builtin: true, set: 'PUT /v1/node/apps/tidal', limits: '30-second previews for everyone; full tracks when a person signs in. Your own app needs TIDAL developer approval for full playback.', fields: [{ name: 'client_id', label: 'Client ID' }, { name: 'client_secret', label: 'Client secret', secret: true, optional: true }], redirects: ['http://127.0.0.1:7788/v1/sources/tidal/callback'], get_one: 'https://developer.tidal.com/' },
  { id: 'spotify', name: 'Spotify', configured: true, from: 'settings', builtin: true, set: 'PUT /v1/node/apps/spotify', limits: '25 people in Spotify development mode; built-in app works out of the box. More people need an extended-quota app from Spotify.', fields: [{ name: 'client_id', label: 'Client ID' }], redirects: ['http://127.0.0.1:7788/v1/sources/spotify/callback'], get_one: 'https://developer.spotify.com/dashboard' },
  { id: 'acoustid', name: 'AcoustID', configured: false, page: 'library:node', note: 'Matches songs by audio fingerprint' },
];
const sources = [
  { id: 'tidal', name: 'TIDAL', enabled: true, status: 'not signed in', features: ['search'] },
  { id: 'qobuz', name: 'Qobuz', enabled: true, status: 'not signed in', features: ['search'] },
  { id: 'spotify', name: 'Spotify', enabled: false, status: 'off', features: ['search'] },
  { id: 'youtube', name: 'YouTube', enabled: false, status: 'off', features: ['search'] },
  { id: 'bandcamp', name: 'Bandcamp', enabled: false, status: 'off', features: ['search'] },
];
const tidalSignin = {
  ways: [
    { id: 'device', label: 'Sign in with a code', note: 'Recommended. Enter a short code at link.tidal.com.', available: true, recommended: true },
    { id: 'app', label: 'Sign in with your own app', note: 'Uses your own TIDAL developer app.', available: true },
  ],
  details: { status: { signed_in: false, configured: true } },
};
const qobuzSignin = { ways: [], details: {} };
const qobuzUnofficial = { signed_in: false, enabled: false };
const fixtures = {
  '/node/apps': { body: apps },
  '/sources': { body: sources },
  '/sources/tidal/signin': { body: tidalSignin },
  '/sources/tidal/status': { body: tidalSignin.details.status },
  '/sources/qobuz/signin': { body: qobuzSignin },
  '/sources/qobuz/unofficial': { body: qobuzUnofficial },
  '/pubky': { body: { user: 'pk123', homeserver: 'https://hs.example', sync: { running: false } } },
  '/storage': { body: { homeserver: { mode: 'external', quota_mb: 1000, used_bytes: 1000 }, saving: { state: 'saved' } } },
};

async function measureHit(page, selector, index = 0) {
  return page.evaluate(([sel, idx]) => {
    const el = [...document.querySelectorAll(sel)].filter((n) => n.getClientRects().length)[idx];
    if (!el) return null;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const b = el.getBoundingClientRect();
    const cx = b.left + b.width / 2;
    const cy = b.top + b.height / 2;
    const on = (x, y) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const h = document.elementFromPoint(x, y);
      return !!h && (h === el || el.contains(h));
    };
    const out = (sx, sy) => { let d = 0; while (d < 50 && on(cx + sx * (d + 0.5), cy + sy * (d + 0.5))) d += 0.5; return d; };
    const topHit = document.elementFromPoint(cx, b.top + 2);
    const botHit = document.elementFromPoint(cx, b.bottom - 2);
    return {
      text: el.textContent.trim(),
      boxH: b.height,
      boxW: b.width,
      reachH: out(0, -1) + out(0, 1),
      topOk: !!topHit && (topHit === el || el.contains(topHit)),
      botOk: !!botHit && (botHit === el || el.contains(botHit)),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  }, [selector, index]);
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true, touch: true, fixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await page.setViewportSize({ width, height: 640 });

        await fx.go(page, '/settings/apps');
        await page.waitForSelector('.morenote > summary');
        for (let i = 0; i < 2; i++) {
          const m = await measureHit(page, '.morenote > summary', i);
          check(m && m.boxH >= 44 && m.reachH >= 44 && m.topOk && m.botOk, `${at} Service apps More[${i}] >= 44 px (${m ? `${m.boxH.toFixed(1)} px, reach ${m.reachH.toFixed(1)}` : 'missing'})`);
          const a = await measureHit(page, '.app-adv > summary', i);
          check(a && a.boxH >= 44 && a.reachH >= 44 && a.topOk && a.botOk, `${at} Service apps Use your own app[${i}] >= 44 px (${a ? `${a.boxH.toFixed(1)} px, reach ${a.reachH.toFixed(1)}` : 'missing'})`);
        }
        // Tapping bottom edge of More opens More without toggling Use your own app
        const firstMore = await page.locator('.morenote > summary').first().boundingBox();
        await page.touchscreen.tap(firstMore.x + firstMore.width / 2, firstMore.y + firstMore.height - 2);
        await page.locator('.app-adv > summary').first().click();
        await page.waitForTimeout(150);
        const opened = await page.evaluate(() => {
          const card = document.querySelector('#set-services .set-adv .set-rows')?.getBoundingClientRect();
          const inputs = [...document.querySelectorAll('.app-adv[open] .input')];
          return {
            moreOpen: document.querySelectorAll('.morenote')[0].open,
            advOpen: document.querySelectorAll('.app-adv')[0].open,
            inputFits: !!card && inputs.length > 0 && inputs.every((inp) => {
              const box = inp.closest('.set-label')?.getBoundingClientRect();
              const ctl = inp.closest('.set-row')?.querySelector('.set-ctl')?.getBoundingClientRect();
              const b = inp.getBoundingClientRect();
              return !!box && !!ctl && b.left >= box.left - 0.5 && b.right <= box.right + 0.5 && ctl.right <= card.right + 0.5;
            }),
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        });
        check(opened.moreOpen && opened.advOpen && opened.inputFits && opened.overflow <= 0, `${at} Service apps summaries open independently and inputs fit inside card with no overflow (${JSON.stringify(opened)})`);
        const lnk = await measureHit(page, '.app-adv a', 0);
        check(lnk && lnk.boxH >= 44 && lnk.reachH >= 44 && lnk.overflow <= 0, `${at} Service apps "Where to make one" >= 44 px (${lnk ? `${lnk.boxH.toFixed(1)} px, reach ${lnk.reachH.toFixed(1)}` : 'missing'})`);
        if (width === 360 && !android) await page.screenshot({ path: path.join(SHOTS, 'settings-apps-360.png') });

        await fx.go(page, '/sources/tidal');
        await page.waitForSelector('.sg-other > summary');
        const sg = await measureHit(page, '.sg-other > summary', 0);
        check(sg && sg.boxH >= 44 && sg.reachH >= 44 && sg.overflow <= 0, `${at} Music services › TIDAL "Other ways to sign in" >= 44 px (${sg ? `${sg.boxH.toFixed(1)} px, reach ${sg.reachH.toFixed(1)}` : 'missing'})`);

        await fx.go(page, '/settings/display');
        await page.waitForSelector('#set-device .themeswitch .chip');
        const disp = await page.evaluate(() => [...document.querySelectorAll('#set-device .themeswitch, #set-device .layoutswitch')].map((g) => {
          const r = g.closest('.set-row');
          const lbl = r.querySelector('.set-label').getBoundingClientRect();
          const ctl = r.querySelector('.set-ctl').getBoundingClientRect();
          const chips = [...g.querySelectorAll('.chip')].map((c) => c.getBoundingClientRect());
          return {
            aria: g.getAttribute('aria-label'),
            stacked: ctl.top >= lbl.bottom - 1,
            oneLine: chips.every((b) => Math.abs(b.top - chips[0].top) <= 2),
            lblRight: Math.round(lbl.right),
            ctlRight: Math.round(ctl.right),
          };
        }));
        for (const d of disp) {
          check(d.stacked && d.oneLine, `${at} Display ${d.aria}: chips stack cleanly below label on one row (stacked=${d.stacked}, oneLine=${d.oneLine})`);
        }

        await fx.go(page, '/sources/qobuz');
        await page.waitForSelector('#qbin input[name="email"]');
        const qFit = await page.evaluate(() => {
          const card = document.querySelector('#signin-qobuz .set-rows')?.getBoundingClientRect();
          const els = [...document.querySelectorAll('#qbin input, #qbin button[type="submit"]')];
          const minInset = card && els.length ? els.reduce((m, el) => {
            const b = el.getBoundingClientRect();
            return Math.min(m, b.left - card.left, card.right - b.right, card.bottom - b.bottom);
          }, Infinity) : -1;
          return { n: els.length, minInset, over: document.documentElement.scrollWidth - innerWidth };
        });
        check(qFit.n === 3 && qFit.minInset >= 12 && qFit.over <= 0, `${at} Qobuz sign-in inputs fit inside card with padding (${JSON.stringify(qFit)})`);
        const qbEye = await measureHit(page, '#qbin .showpw', 0);
        const qbBtn = await measureHit(page, '#qbin button[type="submit"]', 0);
        check(qbEye && qbEye.boxW >= 44 && qbEye.boxH >= 44 && qbEye.reachH >= 44, `${at} Qobuz Show password >= 44 px (${qbEye ? `${qbEye.boxW.toFixed(1)}x${qbEye.boxH.toFixed(1)}, reach ${qbEye.reachH.toFixed(1)}` : 'missing'})`);
        check(qbBtn && qbBtn.boxH >= 44 && qbBtn.reachH >= 44, `${at} Qobuz Sign in button >= 44 px (${qbBtn ? `${qbBtn.boxH.toFixed(1)} px, reach ${qbBtn.reachH.toFixed(1)}` : 'missing'})`);

        await fx.go(page, '/library/mine');
        await page.waitForFunction(() => [...document.querySelectorAll('.set-adv > summary')].some((e) => e.getClientRects().length));
        const adv = await measureHit(page, '.set-adv > summary', 0);
        check(adv && adv.boxH >= 44 && adv.reachH >= 44 && adv.overflow <= 0, `${at} Library › My music .set-adv >= 44 px (${adv ? `${adv.boxH.toFixed(1)} px, reach ${adv.reachH.toFixed(1)}` : 'missing'})`);

        await fx.cleanCopy(page);
        check(!state.errors.length, `${at}: no page errors`);
      } finally { await context.close(); }
    }

    // Desktop keeps compact summaries and fits own-app fields + Save inside the card
    const { page, context, state } = await fx.create(browser, 1280, { fixtures });
    try {
      await fx.go(page, '/settings/apps');
      await page.waitForSelector('.morenote > summary');
      const dMore = await page.locator('.morenote > summary').first().boundingBox();
      check(dMore.height < 30, `1280: Service apps More stays compact (${dMore.height.toFixed(1)} px)`);
      const advSum = await page.locator('.app-adv > summary').first().boundingBox();
      check(advSum.height < 30, `1280: Service apps Use your own app stays compact (${advSum.height.toFixed(1)} px)`);
      await page.locator('.app-adv > summary').first().click();
      await page.waitForSelector('.app-adv[open] .input');
      const deskAdv = await page.evaluate(() => {
        const adv = document.querySelector('.app-adv[open]');
        const save = adv.querySelector('button.primary');
        save?.scrollIntoView({ block: 'center', behavior: 'instant' });
        const card = adv?.closest('.set-rows')?.getBoundingClientRect();
        const inputs = [...adv.querySelectorAll('.input')];
        const sb = save?.getBoundingClientRect();
        const hit = sb && document.elementFromPoint(sb.left + sb.width / 2, sb.top + sb.height / 2);
        const lnk = adv.querySelector('a')?.getBoundingClientRect();
        return {
          inputsOk: !!card && inputs.length > 0 && inputs.every((inp) => {
            const b = inp.getBoundingClientRect();
            return b.width >= 100 && b.height >= 30 && b.left >= card.left - 0.5 && b.right <= card.right + 0.5;
          }),
          saveOk: !!card && !!sb && sb.width >= 40 && sb.height >= 30 && sb.left >= card.left - 0.5 && sb.right <= card.right + 0.5 && !!hit && (hit === save || save.contains(hit)),
          linkCompact: !lnk || lnk.height < 30,
          overflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      check(deskAdv.inputsOk && deskAdv.saveOk && deskAdv.linkCompact && deskAdv.overflow <= 0, `1280: Service apps own-app fields and Save fit inside card (${JSON.stringify(deskAdv)})`);
      await fx.go(page, '/sources/qobuz');
      await page.waitForSelector('#qbin input[name="email"]');
      const dQFit = await page.evaluate(() => {
        const card = document.querySelector('#signin-qobuz .set-rows')?.getBoundingClientRect();
        const els = [...document.querySelectorAll('#qbin input, #qbin button[type="submit"]')];
        const minInset = card && els.length ? els.reduce((m, el) => {
          const b = el.getBoundingClientRect();
          return Math.min(m, b.left - card.left, card.right - b.right, card.bottom - b.bottom);
        }, Infinity) : -1;
        return { n: els.length, minInset, over: document.documentElement.scrollWidth - innerWidth };
      });
      check(dQFit.n === 3 && dQFit.minInset >= 12 && dQFit.over <= 0, `1280: Qobuz sign-in inputs fit inside card with padding (${JSON.stringify(dQFit)})`);
      check(!state.errors.length, `1280: no page errors`);
    } finally { await context.close(); }
    // Large text (200% text zoom at 320 px): Display chip rows and This node value rows stack
    // cleanly without squeezing labels ("Librar / y") or wrapping chip buttons to vertical columns.
    const zBrowser = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
    try {
      const { page: zp, context: zc, state: zs } = await fx.create(zBrowser, 320, { mobile: true, touch: true, fixtures });
      try {
        await zc.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await zp.setViewportSize({ width: 320, height: 640 });
        const applyZoom = () => zp.addStyleTag({ content: 'html { -webkit-text-size-adjust: 200%; text-size-adjust: 200%; }' });
        await fx.go(zp, '/settings/node');
        await applyZoom();
        await zp.waitForSelector('#set-node .set-row');
        await zp.waitForTimeout(300);
        const nodeZ = await zp.evaluate(() => {
          const rows = [...document.querySelectorAll('#set-node .set-row')].filter((r) => r.getClientRects().length).slice(0, 4).map((r) => {
            const nm = r.querySelector('.set-name');
            const lbl = r.querySelector('.set-label');
            const ctl = r.querySelector('.set-ctl');
            return {
              name: nm ? nm.textContent.trim() : '',
              nmW: nm ? nm.getBoundingClientRect().width : 0,
              lblB: lbl ? lbl.getBoundingClientRect().bottom : 0,
              ctlT: ctl ? ctl.getBoundingClientRect().top : null,
            };
          });
          return { rows, ov: document.documentElement.scrollWidth - innerWidth };
        });
        const libRow = nodeZ.rows.find((r) => r.name === 'Library');
        check(!!libRow && libRow.nmW >= 200 && libRow.ctlT >= libRow.lblB - 1 && nodeZ.ov <= 0, `320 200% zoom This node: Library row stacks full-width (${JSON.stringify(libRow)}, ov=${nodeZ.ov})`);
        await fx.go(zp, '/settings/display');
        await applyZoom();
        await zp.waitForSelector('#set-device .themeswitch .chip');
        await zp.waitForTimeout(300);
        const dispZ = await zp.evaluate(() => {
          const r = document.querySelector('#set-device .themeswitch')?.closest('.set-row');
          const lbl = r?.querySelector('.set-label')?.getBoundingClientRect();
          const ctl = r?.querySelector('.set-ctl')?.getBoundingClientRect();
          return { stacked: !!lbl && !!ctl && ctl.top >= lbl.bottom - 1, lblW: lbl ? lbl.width : 0, ov: document.documentElement.scrollWidth - innerWidth };
        });
        check(dispZ.stacked && dispZ.lblW >= 200 && dispZ.ov <= 0, `320 200% zoom Display: Theme row stacks cleanly (${JSON.stringify(dispZ)})`);
        check(!zs.errors.length, '320 200% zoom Settings: no page errors');
      } finally { await zc.close(); }
    } finally { await zBrowser.close(); }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
