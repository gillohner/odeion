// Settings side-tab navigation (desktop, tablet >= 721 px, short wide windows, and <= 720 px phone cards):
//   * .set-nav caps its height above the player bar and stays sticky when #main scrolls;
//   * ArrowDown/ArrowUp/Home/End keys navigate across the 5 consolidated Settings tabs with inset ring;
//   * Settings in-place redraw preserves .set-nav scrollTop;
//   * short wide windows keep full nav height/scroll and reach the last tab via End;
//   * <= 720 px keeps mobile card layout without sideways overflow.
//   node tools/ui-settings-nav-scroll.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'settings-nav-scroll-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const COMMON_FIXTURES = {
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Living Room Linn', caps: { max_pcm_bits: 24, pcm_rates: [44100, 48000, 96000] } }] },
  '/homeserver/bundled': { body: { configured: true, reachable: true } },
  '/remote/tunnel': { body: { available: true } },
  '/node/settings': { body: { contact: 'alex@example.org', discovery: true } },
  '/pubky': { body: { user: 'pk:test' } },
  '/node': { body: { groups: [] } },
  '/node/apps': { body: [] },
  '/home/layout': { body: { sections: [] } },
  '/sources': { body: [{ id: 'tidal', name: 'TIDAL', description: '', status: 'ready', sign_in: 'Signed in', enabled: true, healthy: true, features: ['search'] }] },
};

const navMetrics = (page, activeSel) => page.evaluate((sel) => {
  const main = document.querySelector('#main');
  const nav = document.querySelector('.set-nav');
  const player = document.querySelector('.player');
  const active = sel ? document.querySelector(sel) : document.querySelector('.set-nav .set-tab.on');
  if (!main || !nav || !player) return null;
  const mr = main.getBoundingClientRect();
  const nr = nav.getBoundingClientRect();
  const pr = player.getBoundingClientRect();
  const ar = active ? active.getBoundingClientRect() : null;
  const cs = getComputedStyle(nav);
  const acs = active ? getComputedStyle(active) : null;
  return {
    overflowY: cs.overflowY,
    position: cs.position,
    scrollH: nav.scrollHeight,
    clientH: nav.clientHeight,
    scrollTop: Math.round(nav.scrollTop),
    mainScrollTop: Math.round(main.scrollTop),
    navBottom: Math.round(nr.bottom),
    mainBottom: Math.round(mr.bottom),
    playerTop: Math.round(pr.top),
    activeId: active ? active.id : null,
    activeVisible: ar ? (ar.top >= Math.max(nr.top, mr.top) - 1 && ar.bottom <= Math.min(nr.bottom, mr.bottom, pr.top) + 1) : false,
    outlineOffset: acs ? acs.outlineOffset : null,
    sideOverflow: document.documentElement.scrollWidth - innerWidth,
  };
}, activeSel);

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Desktop and tablet widths
    for (const [w, h, layout] of [[1280, 720], [1024, 768], [768, 900], [800, 720, 'phone']]) {
      const tag = `${w}x${h}${layout ? ` ${layout} layout` : ''}`;
      const { context, page, state } = await fx.create(browser, w, { fixtures: COMMON_FIXTURES });
      try {
        if (layout) await context.addInitScript((l) => { try { localStorage.setItem('pm.layout', l); } catch { /* none */ } }, layout);
        await page.setViewportSize({ width: w, height: h });
        await fx.go(page, '/settings/playback');
        await page.waitForSelector('.set-nav .set-tab.on');
        await page.waitForTimeout(250);

        const m0 = await navMetrics(page, '#settab-playback');
        check(m0 && m0.overflowY === 'auto', `${tag} Settings: .set-nav allows scrolling (overflow-y: ${m0 && m0.overflowY})`);
        check(m0 && m0.navBottom <= m0.playerTop && m0.navBottom <= m0.mainBottom, `${tag} Settings: .set-nav bottom (${m0 && m0.navBottom}) stays above player (${m0 && m0.playerTop}) and #main bottom (${m0 && m0.mainBottom})`);
        await page.screenshot({ path: path.join(SHOTS, `settings-${tag}-playback.png`) });

        // Scroll a tall panel (#main) down and confirm sticky .set-nav stays clear of the player bar
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 400; });
        await page.waitForTimeout(100);
        const mScrolled = await navMetrics(page, '#settab-playback');
        check(mScrolled && mScrolled.mainScrollTop > 0 && mScrolled.navBottom <= mScrolled.playerTop, `${tag} Settings: sticky .set-nav stays above player bar while panel is scrolled (by ${mScrolled && mScrolled.mainScrollTop} px; ${mScrolled && mScrolled.navBottom} <= ${mScrolled && mScrolled.playerTop})`);

        // Open last tab directly (/settings/node) without scrolling #main
        await fx.go(page, '/settings/node');
        await page.waitForSelector('#settab-node.on');
        await page.waitForTimeout(200);
        const mNode = await navMetrics(page, '#settab-node');
        check(mNode && mNode.activeVisible && mNode.mainScrollTop === 0, `${tag} Settings /settings/node: active tab visible and #main unscrolled (${mNode && mNode.mainScrollTop})`);

        // Keyboard navigation: Home, End, ArrowUp, ArrowDown + inset focus ring
        await page.focus('#settab-playback');
        await page.keyboard.press('End');
        const mEnd = await navMetrics(page, null);
        check(mEnd && mEnd.activeId === 'settab-node' && mEnd.activeVisible, `${tag} Settings: End jumps to last tab (${mEnd && mEnd.activeId}) and reveals it`);
        check(mEnd && mEnd.outlineOffset === '-2px', `${tag} Settings: focused tab uses inset outline-offset (${mEnd && mEnd.outlineOffset})`);

        await page.keyboard.press('Home');
        const mHome = await navMetrics(page, null);
        check(mHome && mHome.activeId === 'settab-accounts' && mHome.activeVisible, `${tag} Settings: Home jumps to first tab (${mHome && mHome.activeId}) and reveals it`);

        await page.keyboard.press('ArrowDown');
        const mDown = await navMetrics(page, null);
        check(mDown && mDown.activeId === 'settab-services', `${tag} Settings: ArrowDown moves to next tab (${mDown && mDown.activeId})`);
        const up = [];
        for (let i = 0; i < 2; i++) { await page.keyboard.press('ArrowUp'); const m = await navMetrics(page, null); up.push(`${m && m.activeId}`); }
        check(up.join() === 'settab-accounts,settab-node' && await page.evaluate(() => document.activeElement.id) === 'settab-node', `${tag} Settings: ArrowUp wraps from first to last (${up.join(', ')})`);

        // Old /sources/tidal route opens Settings › Music services
        await fx.go(page, '/sources/tidal');
        await page.waitForSelector('#settab-services.on');
        const srcOpen = await page.waitForSelector('#servicesbox details[data-svc="tidal"][open]', { state: 'attached', timeout: 4000 }).then(() => true, () => false);
        check(srcOpen, `${tag} /sources/tidal opens Music services tab with TIDAL expanded`);

        // Settings in-place redraw preserves active tab
        await page.route('**/v1/outputs/rescan', (r) => r.fulfill({ contentType: 'application/json', body: '[]' }));
        await fx.go(page, '/settings/playback');
        await page.waitForSelector('#settab-playback.on');
        await page.evaluate(() => { document.querySelector('.set-nav').dataset.old = '1'; });
        await page.click('#rescan');
        await page.waitForSelector('.set-nav:not([data-old])'); await page.waitForTimeout(100);
        const stayOn = await page.evaluate(() => document.querySelector('.set-tab.on')?.id);
        check(stayOn === 'settab-playback', `${tag} Settings in-place redraw stays on #settab-playback (${stayOn})`);

        check(mHome && mHome.sideOverflow <= 0, `${tag}: no sideways scroll (${mHome && mHome.sideOverflow})`);
        check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      } finally {
        await context.close();
      }
    }

    // 1c. A short, wide window keeps tab height and reaches the last tab via End
    for (const [w, h, layout] of [[800, 360, 'desktop'], [800, 360, 'phone'], [844, 390, 'phone'], [780, 280, 'desktop']]) {
      const tag = `${w}x${h} ${layout} layout`;
      const { context, page, state } = await fx.create(browser, w, { fixtures: COMMON_FIXTURES });
      try {
        await context.addInitScript((l) => { try { localStorage.setItem('pm.layout', l); } catch { /* none */ } }, layout);
        await page.setViewportSize({ width: w, height: h });
        await fx.go(page, '/settings/accounts'); await page.waitForSelector('#settab-accounts.on'); await page.waitForTimeout(200);
        const s = await page.evaluate(() => {
          const n = document.querySelector('.set-nav'); const l = document.getElementById('settab-node');
          return { shell: document.documentElement.dataset.shell, h: n.clientHeight, all: n.scrollHeight, text: l && l.textContent.trim() };
        });
        check(s.shell === layout && s.all > 100 && s.text === 'This node', `${tag}: all 5 Settings tabs render cleanly (${s.h} of ${s.all} px, shell ${s.shell})`);
        await page.focus('#settab-accounts'); await page.keyboard.press('End');
        await page.waitForSelector('#settab-node.on', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(150);
        const foc = await page.evaluate(() => [document.querySelector('.set-tab.on')?.id, document.activeElement && document.activeElement.id].join(','));
        check(foc === 'settab-node,settab-node', `${tag}: End opens the last tab (${foc})`);
        const vis = await page.evaluate(() => {
          const el = document.getElementById('settab-node');
          const m = document.getElementById('main');
          const pl = document.querySelector('.player');
          if (!el || !m) return { ok: false };
          const r = el.getBoundingClientRect();
          const mr = m.getBoundingClientRect();
          const pr = pl ? pl.getBoundingClientRect() : null;
          const bottom = pr && pr.height > 0 && getComputedStyle(pl).display !== 'none' ? Math.min(mr.bottom, pr.top) : mr.bottom;
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {
            ok: r.top >= mr.top - 1 && r.bottom <= bottom + 1,
            hit: !!hit && (hit === el || el.contains(hit)),
            scrolled: m.scrollTop > 0,
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
            limit: Math.round(bottom),
          };
        });
        check(vis.ok && vis.hit && (h > 280 || vis.scrolled), `${tag}: #settab-node stays visible inside #main above player and clickable (${JSON.stringify(vis)})`);
        await page.screenshot({ path: path.join(SHOTS, `short-${w}x${h}-${layout}.png`) });
        check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }

    // 2. Narrow/phone layout (<= 720 px) keeps the mobile card layout
    for (const [w, h, mobile] of [[700, 900, false], [360, 800, true]]) {
      const tag = `${w}x${h}`;
      const { context, page, state } = await fx.create(browser, w, { mobile, fixtures: COMMON_FIXTURES });
      try {
        await page.setViewportSize({ width: w, height: h });
        await fx.go(page, '/settings');
        await page.waitForSelector('.set-nav');
        await page.waitForTimeout(200);
        const m = await navMetrics(page, null);
        check(m && m.position === 'static' && m.sideOverflow <= 0, `${tag} Settings: keeps mobile card layout (${m && m.position}) and no sideways scroll (${m && m.sideOverflow})`);
        await page.focus('#settab-accounts');
        await page.keyboard.press('End');
        const phoneSetEnd = await page.evaluate(() => {
          const main = document.querySelector('#main'); const el = document.activeElement;
          const mr = main.getBoundingClientRect(); const r = el && el.getBoundingClientRect();
          return { id: el && el.id, visible: !!(r && r.top >= mr.top - 1 && r.bottom <= mr.bottom + 1) };
        });
        check(phoneSetEnd.id === 'settab-node' && phoneSetEnd.visible, `${tag} Settings: End focuses last tab (${phoneSetEnd.id}) and scrolls it into view`);
        check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
