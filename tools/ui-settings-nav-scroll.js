// Settings and Sources side-tab navigation (desktop and tablet >= 721 px):
// When the list of tabs is taller than #main (laptops 1280x720, tablets 768x900, many sources),
// .set-nav caps its height above the player bar and scrolls on its own instead of clipping behind
// the bar; opening a bottom tab reveals it inside .set-nav without scrolling #main; Sources keeps
// its scroll position across tab switches and supports ArrowDown/ArrowUp/Home/End keys (Settings
// also gets Home/End). At <= 720 px the mobile card layout stays untouched.
//   node tools/ui-settings-nav-scroll.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'settings-nav-scroll-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const MANY_SOURCES = [
  ['tidal', 'TIDAL'], ['qobuz', 'Qobuz'], ['spotify', 'Spotify'], ['deezer', 'Deezer'],
  ['jamendo', 'Jamendo'], ['soundcloud', 'SoundCloud'], ['bandcamp', 'Bandcamp'],
  ['youtube', 'YouTube'], ['audius', 'Audius'], ['archive', 'Internet Archive'],
  ['subsonic', 'Subsonic'], ['jellyfin', 'Jellyfin'], ['plex', 'Plex'], ['audiobookshelf', 'Audiobookshelf'],
].map(([id, name]) => ({ id, name, description: '', status: 'ready', sign_in: 'Signed in', enabled: true, healthy: true, features: ['search'] }));

const COMMON_FIXTURES = {
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Living Room Linn', caps: { max_pcm_bits: 24, pcm_rates: [44100, 48000, 96000] } }] },
  '/homeserver/bundled': { body: { configured: true, reachable: true } },
  '/remote/tunnel': { body: { available: true } },
  '/node/settings': { body: { contact: 'alex@example.org', discovery: true } },
  '/pubky': { body: { user: 'pk:test' } },
  '/node': { body: { groups: [] } },
  '/node/apps': { body: [] },
  '/home/layout': { body: { sections: [] } },
  '/sources': { body: MANY_SOURCES },
  '/sources/tidal/signin': { body: { way: 'oauth', ways: [], details: { status: { signed_in: false } } } },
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
    // 1. Desktop and tablet widths where the side-tab nav is taller than #main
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
        check(m0 && m0.overflowY === 'auto', `${tag} Settings: .set-nav scrolls independently (overflow-y: ${m0 && m0.overflowY})`);
        check(m0 && m0.navBottom <= m0.playerTop && m0.navBottom <= m0.mainBottom, `${tag} Settings: .set-nav bottom (${m0 && m0.navBottom}) stays above player (${m0 && m0.playerTop}) and #main bottom (${m0 && m0.mainBottom})`);
        check(m0 && m0.scrollH > m0.clientH, `${tag} Settings: tall tab list overflows inside .set-nav (${m0 && m0.scrollH} > ${m0 && m0.clientH})`);
        await page.screenshot({ path: path.join(SHOTS, `settings-${tag}-playback.png`) });

        // Scroll a tall panel (#main) down and confirm .set-nav stays clear of the player bar
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 400; });
        await page.waitForTimeout(100);
        const mScrolled = await navMetrics(page, '#settab-playback');
        check(mScrolled && mScrolled.mainScrollTop > 0 && mScrolled.navBottom <= mScrolled.playerTop, `${tag} Settings: sticky .set-nav stays above player bar while panel is scrolled (by ${mScrolled && mScrolled.mainScrollTop} px; ${mScrolled && mScrolled.navBottom} <= ${mScrolled && mScrolled.playerTop})`);

        // Open a bottom tab directly (/settings/about) and check it is revealed without scrolling #main
        await fx.go(page, '/settings/about');
        await page.waitForSelector('#settab-about.on');
        await page.waitForTimeout(200);
        const mAbout = await navMetrics(page, '#settab-about');
        check(mAbout && mAbout.activeVisible, `${tag} Settings /settings/about: active tab is scrolled into view inside .set-nav (scrollTop ${mAbout && mAbout.scrollTop})`);
        check(mAbout && mAbout.mainScrollTop === 0, `${tag} Settings /settings/about: revealing tab does not scroll #main (${mAbout && mAbout.mainScrollTop})`);
        await page.screenshot({ path: path.join(SHOTS, `settings-${tag}-about.png`) });

        // Keyboard navigation: Home, End, ArrowUp, ArrowDown + inset focus ring
        await page.focus('#settab-about');
        await page.keyboard.press('End');
        const mEnd = await navMetrics(page, null);
        check(mEnd && mEnd.activeId === 'settab-remote' && mEnd.activeVisible, `${tag} Settings: End jumps to last tab (${mEnd && mEnd.activeId}) and reveals it`);
        check(mEnd && mEnd.outlineOffset === '-2px', `${tag} Settings: focused tab uses inset outline-offset (${mEnd && mEnd.outlineOffset})`);

        await page.keyboard.press('Home');
        const mHome = await navMetrics(page, null);
        check(mHome && mHome.activeId === 'settab-accounts' && mHome.activeVisible, `${tag} Settings: Home jumps to first tab (${mHome && mHome.activeId}) and reveals it`);

        await page.keyboard.press('ArrowDown');
        const mDown = await navMetrics(page, null);
        check(mDown && mDown.activeId === 'settab-home', `${tag} Settings: ArrowDown moves to next tab (${mDown && mDown.activeId})`);
        const up = [];
        for (let i = 0; i < 2; i++) { await page.keyboard.press('ArrowUp'); const m = await navMetrics(page, null); up.push(`${m && m.activeId}${m && m.activeVisible ? '' : ' (out of view)'}`); }
        check(up.join() === 'settab-accounts,settab-remote' && await page.evaluate(() => document.activeElement.id) === 'settab-remote', `${tag} Settings: ArrowUp moves to the tab before, and from the first to the last (${up.join(', ')})`);

        // Sources with 14 services
        await fx.go(page, '/sources/plex');
        await page.waitForSelector('#srctab-plex.on');
        await page.waitForTimeout(200);
        const ms = await navMetrics(page, '#srctab-plex');
        check(ms && ms.overflowY === 'auto' && ms.scrollH > ms.clientH && ms.scrollTop > 0, `${tag} Sources: tall list overflows inside .src-nav (${ms && ms.scrollH} > ${ms && ms.clientH}, scrollTop ${ms && ms.scrollTop})`);
        check(ms && ms.navBottom <= ms.playerTop, `${tag} Sources: .src-nav stays above player bar (${ms && ms.navBottom} <= ${ms && ms.playerTop})`);
        check(ms && ms.activeVisible && ms.mainScrollTop === 0, `${tag} Sources /sources/plex: bottom tab is revealed inside .src-nav without scrolling #main`);
        await page.screenshot({ path: path.join(SHOTS, `sources-${tag}-plex.png`) });

        // Clicking a tab higher up in the visible window (which revealSideTab alone would leave at
        // scrollTop 0 after redraw) preserves .src-nav scrollTop across the redraw
        const beforeClickScroll = ms ? ms.scrollTop : 0;
        const midTab = await page.evaluate(() => {
          const nav = document.querySelector('.src-nav'); const nr = nav.getBoundingClientRect();
          const tabs = [...nav.querySelectorAll('[data-srctab]')].filter((b) => { const r = b.getBoundingClientRect(); return r.top >= nr.top + 4 && r.bottom <= nr.bottom - 4; });
          return tabs[0] && tabs[0].id;
        });
        check(!!midTab && midTab !== 'srctab-plex', `${tag} Sources: found visible upper tab (${midTab}) to click`);
        await page.click(`#${midTab}`);
        await page.waitForSelector(`#${midTab}.on`);
        await page.waitForTimeout(100);
        const msClick = await navMetrics(page, `#${midTab}`);
        check(msClick && Math.abs(msClick.scrollTop - beforeClickScroll) <= 2 && msClick.activeVisible, `${tag} Sources: clicking visible tab preserves exact nav scroll (${msClick && msClick.scrollTop} vs ${beforeClickScroll})`);

        // Keyboard activation (Enter / Space) on a focused Sources tab keeps focus on it across redraw
        await page.focus('#srctab-jellyfin');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#srctab-jellyfin.on');
        const enterFocusId = await page.evaluate(() => document.activeElement && document.activeElement.id);
        check(enterFocusId === 'srctab-jellyfin', `${tag} Sources: Enter on focused tab keeps focus on #srctab-jellyfin (${enterFocusId})`);

        // Keyboard navigation in Sources keeps focus across the redraw
        await page.keyboard.press('ArrowDown');
        await page.waitForSelector('#srctab-plex.on');
        const focusedId = await page.evaluate(() => document.activeElement && document.activeElement.id);
        check(focusedId === 'srctab-plex', `${tag} Sources: ArrowDown moves focus and selection to #srctab-plex (${focusedId})`);

        await page.keyboard.press('Home');
        await page.waitForSelector('#srctab-library.on');
        const msHome = await navMetrics(page, '#srctab-library');
        const homeFocus = await page.evaluate(() => document.activeElement && document.activeElement.id);
        check(homeFocus === 'srctab-library' && msHome && msHome.activeVisible, `${tag} Sources: Home moves focus to #srctab-library and reveals it (${homeFocus})`);

        await page.keyboard.press('ArrowUp');
        await page.waitForSelector('#srctab-audiobookshelf.on', { timeout: 5000 }).catch(() => {});
        await page.keyboard.press('ArrowUp');
        await page.waitForSelector('#srctab-plex.on', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(100);
        const srcUp = await page.evaluate(() => [document.querySelector('.set-tab.on')?.id, document.activeElement && document.activeElement.id].join());
        check(srcUp === 'srctab-plex,srctab-plex', `${tag} Sources: ArrowUp goes from the first tab to the last, then to the one before, with the focus (${srcUp})`);

        check(msHome && msHome.sideOverflow <= 0, `${tag}: no sideways scroll (${msHome && msHome.sideOverflow})`);
        check(!state.errors.length, `${tag}: no page errors ${state.errors.join(' | ')}`);
      } finally {
        await context.close();
      }
    }

    // 1b. Sources: a switch near the list's end keeps the list where it is (it went back to the top, with
    // another source's switch under the finger); a search begun while a source's page is read keeps the
    // focus; quick presses each go one on; the tabs in a closed Turned off group are passed over
    {
      const tag = '1280x720';
      const list = MANY_SOURCES.map((x) => ({ ...x }));
      const { context, page, state } = await fx.create(browser, 1280, { fixtures: { ...COMMON_FIXTURES, '/sources': { body: list } } });
      try {
        let hold = null; let onHold = null;
        await page.route('**/v1/sources', async (r) => { if (hold) { if (onHold) { const f = onHold; onHold = null; f(); } await hold; } return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) }); });
        await page.route('**/v1/sources/*/enabled', (r) => { const id = new URL(r.request().url()).pathname.split('/').at(-2); list.find((x) => x.id === id).enabled = JSON.parse(r.request().postData()).enabled; return r.fulfill({ contentType: 'application/json', body: '{}' }); });
        await page.setViewportSize({ width: 1280, height: 720 });
        await fx.go(page, '/sources/library');
        await page.waitForSelector('#srctab-library.on'); await page.waitForTimeout(200);
        const top0 = await page.evaluate(() => { const n = document.querySelector('.src-nav'); n.scrollTop = 1e6; return Math.round(n.scrollTop); });
        await page.click('.src-nav [data-src-on="jellyfin"]');
        await page.waitForSelector('.src-tabrow.off #srctab-jellyfin'); await page.waitForTimeout(250);
        const top1 = await page.evaluate(() => Math.round(document.querySelector('.src-nav').scrollTop));
        check(top0 > 40 && Math.abs(top1 - top0) <= 2, `${tag} Sources: switching a source off keeps the list where it is (${top0} → ${top1})`);
        // The list scrolled on while the page is read again after a switch: it stays where it was scrolled to
        {
          let free; hold = new Promise((r) => { free = r; });
          const held = new Promise((r) => { onHold = r; });
          await page.click('.src-nav [data-src-on="plex"]');
          await held;
          const to = await page.evaluate(() => { const n = document.querySelector('.src-nav'); n.scrollTop -= 120; return Math.round(n.scrollTop); });
          free(); hold = null;
          await page.waitForSelector('.src-tabrow.off #srctab-plex'); await page.waitForTimeout(250);
          const now = await page.evaluate(() => Math.round(document.querySelector('.src-nav').scrollTop));
          check(to > 40 && Math.abs(now - to) <= 2, `${tag} Sources: a scroll made while the page is read again is kept (${to} → ${now})`);
        }
        // Sources read over 120 ms keeps .src-nav on screen (loading only the panel) so ArrowDown keeps working
        {
          await fx.go(page, '/sources/library');
          await page.waitForSelector('#srctab-library.on');
          await page.focus('#srctab-library');
          let free; hold = new Promise((r) => { free = r; });
          const held = new Promise((r) => { onHold = r; });
          await page.keyboard.press('ArrowDown');
          await held;
          await page.waitForTimeout(160);
          const mid = await page.evaluate(() => ({
            hasNav: !!document.querySelector('.src-nav'),
            mainSkel: !!document.querySelector('#main > .navskel'),
            panelSkel: !!document.querySelector('.set-body-wrap > .navskel'),
            foc: document.activeElement && document.activeElement.id,
          }));
          check(mid.hasNav && !mid.mainSkel && mid.panelSkel && mid.foc === 'srctab-tidal', `${tag} Sources >120 ms: keeps tab list and loads only panel (${JSON.stringify(mid)})`);
          await page.keyboard.press('ArrowDown');
          const foc2 = await page.evaluate(() => document.activeElement && document.activeElement.id);
          check(foc2 === 'srctab-qobuz', `${tag} Sources >120 ms: ArrowDown still works while panel loads (${foc2})`);
          // Toggling a switch while a slow initial Sources read is still in flight keeps the toggled state
          // (the older slow read must not overwrite the newer render)
          let slowGet;
          let snapHold = true;
          await page.unroute('**/v1/sources');
          let slowSeen; const gotSlow = new Promise((r) => { slowSeen = r; });
          let slowDone; const slowAnswered = new Promise((r) => { slowDone = r; });
          await page.route('**/v1/sources', async (r) => {
            const snap = JSON.stringify(list);
            const slow = snapHold;
            if (slow) { snapHold = false; slowSeen(); await new Promise((res) => { slowGet = res; }); }
            await r.fulfill({ contentType: 'application/json', body: snap });
            if (slow) slowDone();
          });
          free(); hold = null;
          await page.click('#srctab-tidal');
          await gotSlow;
          await page.click('.src-nav [data-src-on="deezer"]');
          await page.waitForSelector('.src-tabrow.off #srctab-deezer', { state: 'attached' });
          slowGet(); await slowAnswered;
          await page.waitForTimeout(400);
          const stayedOff = await page.evaluate(() => !!document.querySelector('.src-tabrow.off #srctab-deezer'));
          await page.fill('#search', 'queen'); await page.press('#search', 'Enter');
          await page.waitForSelector('#scopechips [data-scope-in="tidal"]');
          const deezerChip = await page.locator('#scopechips [data-scope-in="deezer"]').count();
          check(stayedOff && deezerChip === 0, `${tag} Sources: slow initial read resolving after toggle does not revert switched source or state.sources`);
          list.find((x) => x.id === 'deezer').enabled = true;
          await page.unroute('**/v1/sources');
          await page.route('**/v1/sources', async (r) => { if (hold) { if (onHold) { const f = onHold; onHold = null; f(); } await hold; } return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) }); });
          await fx.go(page, '/sources/qobuz');
          await page.waitForSelector('#srctab-qobuz.on');
        }
        // Pressing Sources in the sidebar while on Sources reveals the open tab even when scrolled away
        {
          await page.click('#srctab-plex');
          await page.waitForSelector('#srctab-plex.on');
          await page.evaluate(() => { document.querySelector('.src-nav').scrollTop = 0; });
          await page.click('.sidebar .nav-item[data-view="sources"]');
          await page.waitForTimeout(200);
          const msRev = await navMetrics(page, '#srctab-plex');
          check(msRev && msRev.activeVisible && msRev.scrollTop > 0, `${tag} Sources sidebar click: reveals open tab #srctab-plex (${msRev && msRev.scrollTop})`);
        }
        // A redraw in place puts the keyboard back on the tab it was on, not on the open one, and doesn't scroll the list
        {
          await page.waitForSelector('#srctab-plex.on');
          const sw = (on) => page.evaluate((on) => { const n = document.querySelector('.src-nav'); n.dataset.old = '1'; document.querySelector('#srctab-qobuz').focus({ preventScroll: true }); n.scrollTop = 60; const x = document.querySelector('.src-nav [data-src-on="deezer"]'); x.checked = on; x.dispatchEvent(new Event('change', { bubbles: true })); }, on);
          await sw(false);
          await page.waitForSelector('.src-nav:not([data-old]) .src-tabrow.off #srctab-deezer', { state: 'attached' }); await page.waitForTimeout(100);
          const at0 = await page.evaluate(() => ({ foc: document.activeElement && document.activeElement.id, on: document.querySelector('.set-tab.on')?.id, top: Math.round(document.querySelector('.src-nav').scrollTop) }));
          check(at0.foc === 'srctab-qobuz' && at0.on === 'srctab-plex' && Math.abs(at0.top - 60) <= 2, `${tag} Sources: a redraw keeps the keyboard on its tab and the list where it was (${JSON.stringify(at0)})`);
          // …and on a switch, when it was on one
          await page.evaluate(() => { document.querySelector('.src-nav').dataset.old = '1'; const x = document.querySelector('.src-nav [data-src-on="deezer"]'); x.focus({ preventScroll: true }); x.checked = true; x.dispatchEvent(new Event('change', { bubbles: true })); });
          await page.waitForSelector('.src-nav:not([data-old]) .src-tabrow:not(.off) #srctab-deezer', { state: 'attached' }); await page.waitForTimeout(100);
          const at1 = await page.evaluate(() => document.activeElement && document.activeElement.dataset.srcOn);
          check(at1 === 'deezer', `${tag} Sources: a redraw keeps the keyboard on the switch just pressed (${at1})`);
        }
        // The page's read held back: the search takes the focus meanwhile and keeps it
        await page.focus('#srctab-tidal');
        let go; hold = new Promise((r) => { go = r; });
        await page.keyboard.press('Enter');
        await page.waitForTimeout(50); await page.focus('#search');
        go(); hold = null;
        await page.waitForSelector('#srctab-tidal.on'); await page.waitForTimeout(150);
        const at1 = await page.evaluate(() => document.activeElement && document.activeElement.id);
        check(at1 === 'search', `${tag} Sources: a search begun while the page is read keeps the focus (${at1})`);
        // Three presses one after another before the page is drawn: three tabs on
        await page.focus('#srctab-tidal');
        hold = new Promise((r) => { go = r; });
        await page.evaluate(() => { for (let i = 0; i < 3; i++) document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
        go(); hold = null;
        await page.waitForSelector('#srctab-deezer.on', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(150);
        const at2 = await page.evaluate(() => ({ on: document.querySelector('.set-tab.on')?.id, foc: document.activeElement && document.activeElement.id }));
        check(at2.on === 'srctab-deezer' && at2.foc === 'srctab-deezer', `${tag} Sources: three quick ArrowDown presses open the third tab on (${at2.on}, focus ${at2.foc})`);
        // Three turned off: a closed group, whose tabs End passes over
        for (const id of ['plex', 'archive']) list.find((x) => x.id === id).enabled = false;
        await fx.go(page, '/sources/library'); await page.waitForSelector('.src-offgroup:not([open])'); await page.waitForTimeout(150);
        await page.focus('#srctab-library'); await page.keyboard.press('End');
        await page.waitForSelector('#srctab-audiobookshelf.on', { timeout: 5000 }).catch(() => {});
        const at3 = await page.evaluate(() => ({ on: document.querySelector('.set-tab.on')?.id, open: !!document.querySelector('.src-offgroup[open]') }));
        check(at3.on === 'srctab-audiobookshelf' && !at3.open, `${tag} Sources: End opens the last source that is on, not one in the closed Turned off group (${at3.on}, group open ${at3.open})`);
        // Switching off a source that moves into the closed "Turned off" group focuses the group's summary
        {
          await page.evaluate(() => { const n = document.querySelector('.src-nav'); n.dataset.old = '1'; const x = document.querySelector('.src-nav [data-src-on="deezer"]'); x.focus({ preventScroll: true }); x.checked = false; x.dispatchEvent(new Event('change', { bubbles: true })); });
          await page.waitForSelector('.src-nav:not([data-old]) .src-offgroup:not([open])'); await page.waitForTimeout(100);
          const sumFocused = await page.evaluate(() => document.activeElement === document.querySelector('.src-offgroup > summary'));
          check(sumFocused, `${tag} Sources: switch moving into closed Turned off group focuses its summary`);
          list.find((x) => x.id === 'deezer').enabled = true;
          await fx.go(page, '/sources/tidal');
          await page.waitForSelector('#srctab-tidal.on');
        }
        // Stale Sources draw exiting while a newer draw is in flight keeps #navprog visible until newer draw finishes
        {
          let relTidal = null; let relSrc2 = null; let heldTidal = false;
          await page.route('**/v1/sources/tidal/signin', (r) => {
            if (!heldTidal) { heldTidal = true; return new Promise((res) => { relTidal = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify({ way: 'oauth', ways: [], details: { status: { signed_in: false } } }) })); }); }
            return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ way: 'oauth', ways: [], details: { status: { signed_in: false } } }) });
          });
          let holdNextSrc = false;
          await page.unroute('**/v1/sources');
          await page.route('**/v1/sources', (r) => {
            if (holdNextSrc) { holdNextSrc = false; return new Promise((res) => { relSrc2 = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) })); }); }
            return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) });
          });
          await page.click('#srctab-library');
          await page.waitForSelector('#srctab-library.on');
          await page.click('#srctab-tidal');
          for (let i = 0; i < 40 && !relTidal; i++) await page.waitForTimeout(25);
          holdNextSrc = true;
          await page.evaluate(() => { const x = document.querySelector('.src-nav [data-src-on="deezer"]'); x.checked = false; x.dispatchEvent(new Event('change', { bubbles: true })); });
          for (let i = 0; i < 40 && !relSrc2; i++) await page.waitForTimeout(25);
          relTidal();
          await page.waitForTimeout(150);
          const navProgMid = await page.evaluate(() => { const b = document.getElementById('navprog'); return !!b && !b.hidden; });
          relSrc2();
          await page.waitForFunction(() => !!document.getElementById('navprog')?.hidden, null, { timeout: 5000 }).catch(() => {});
          const navProgDone = await page.evaluate(() => !!document.getElementById('navprog')?.hidden);
          check(navProgMid && navProgDone, `${tag} Sources: stale exit waits for newer draw so top progress line stays until drawn (mid ${navProgMid}, done ${navProgDone})`);
          list.find((x) => x.id === 'deezer').enabled = true;
          await page.unroute('**/v1/sources/tidal/signin');
          await page.route('**/v1/sources/tidal/signin', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ way: 'oauth', ways: [], details: { status: { signed_in: false } } }) }));
          await page.unroute('**/v1/sources');
          await page.route('**/v1/sources', async (r) => { if (hold) { if (onHold) { const f = onHold; onHold = null; f(); } await hold; } return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) }); });
        }
        // loadSvcRank started while a switch's PUT is in flight must not cache the old list when the PUT completes first
        {
          await fx.go(page, '/sources/tidal');
          await page.waitForSelector('#srctab-tidal.on');
          let relPut = null; let relPo = null; let holdSrcRender = false; let relSrcRender = null;
          let poCount = 0;
          await page.route('**/v1/sources/deezer/enabled', (r) => new Promise((res) => { relPut = () => { list.find((x) => x.id === 'deezer').enabled = false; res(r.fulfill({ contentType: 'application/json', body: '{}' })); }; }));
          await page.route('**/v1/play-order', (r) => {
            if (++poCount === 1) return new Promise((res) => { relPo = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify({ order: list.map((x) => x.id), services: list.map((x) => ({ id: x.id, connected: true })) }) })); });
            return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ order: list.map((x) => x.id), services: list.map((x) => ({ id: x.id, connected: true })) }) });
          });
          await page.unroute('**/v1/sources');
          await page.route('**/v1/sources', (r) => {
            if (holdSrcRender) { holdSrcRender = false; return new Promise((res) => { relSrcRender = () => res(r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) })); }); }
            return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) });
          });
          await page.click('.src-nav [data-src-on="deezer"]');
          for (let i = 0; i < 40 && !relPut; i++) await page.waitForTimeout(25);
          // Start a loadSvcRank read while PUT is in flight (tab switch calls loadSvcRank)
          await page.click('#srctab-qobuz');
          for (let i = 0; i < 40 && !relPo; i++) await page.waitForTimeout(25);
          holdSrcRender = true;
          relPut();
          for (let i = 0; i < 40 && !relSrcRender; i++) await page.waitForTimeout(25);
          // Now PUT is done, release the in-between loadSvcRank read before Sources' render() finishes,
          // then leave Sources for Search while Sources' GET /sources is still held so Search uses the cached rank/sources
          relPo();
          await page.waitForTimeout(100);
          await page.fill('#search', 'queen'); await page.press('#search', 'Enter');
          await page.waitForSelector('#scopechips [data-scope-in="tidal"]');
          const deezerChip = await page.locator('#scopechips [data-scope-in="deezer"]').count();
          relSrcRender();
          check(deezerChip === 0, `${tag} Sources: loadSvcRank read in flight during switch PUT does not restore switched-off source (deezer chips ${deezerChip})`);
          list.find((x) => x.id === 'deezer').enabled = true;
          await page.unroute('**/v1/sources/deezer/enabled');
          await page.unroute('**/v1/play-order');
          await page.unroute('**/v1/sources');
          await page.route('**/v1/sources', async (r) => { if (hold) { if (onHold) { const f = onHold; onHold = null; f(); } await hold; } return r.fulfill({ contentType: 'application/json', body: JSON.stringify(list) }); });
        }
        // Settings in-place redraw carries .set-nav scrollTop over
        {
          await page.route('**/v1/outputs/rescan', (r) => r.fulfill({ contentType: 'application/json', body: '[]' }));
          await fx.go(page, '/settings/playback');
          await page.waitForSelector('#settab-playback.on');
          await page.evaluate(() => { document.querySelector('.set-nav').scrollTop = 0; });
          const setTop0 = await page.evaluate(() => Math.round(document.querySelector('.set-nav').scrollTop));
          await page.evaluate(() => { document.querySelector('.set-nav').dataset.old = '1'; });
          await page.click('#rescan');
          await page.waitForSelector('.set-nav:not([data-old])'); await page.waitForTimeout(100); // (the page is really drawn again)
          const setTop1 = await page.evaluate(() => Math.round(document.querySelector('.set-nav').scrollTop));
          check(setTop0 === 0 && Math.abs(setTop1 - setTop0) <= 2, `${tag} Settings in-place redraw (top): preserves .set-nav scrollTop (${setTop0} → ${setTop1})`);
          await page.evaluate(() => { document.querySelector('.set-nav').scrollTop = 180; });
          const setTop2 = await page.evaluate(() => Math.round(document.querySelector('.set-nav').scrollTop));
          await page.evaluate(() => { document.querySelector('.set-nav').dataset.old = '1'; });
          await page.click('#rescan');
          await page.waitForSelector('.set-nav:not([data-old])'); await page.waitForTimeout(100); // (the page is really drawn again)
          const setTop3 = await page.evaluate(() => Math.round(document.querySelector('.set-nav').scrollTop));
          check(setTop2 > 40 && Math.abs(setTop3 - setTop2) <= 2, `${tag} Settings in-place redraw (scrolled): preserves .set-nav scrollTop (${setTop2} → ${setTop3})`);
        }
        check(!state.errors.length, `${tag} Sources: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }

    // 1c. A short, wide window (a phone on its side), in either layout: the list is not a strip but keeps
    // its height and scrolls with the page, so the last tab is reached by scrolling and by the keyboard
    for (const [w, h, layout] of [[800, 360, 'desktop'], [800, 360, 'phone'], [844, 390, 'phone'], [780, 280, 'desktop']]) {
      const tag = `${w}x${h} ${layout} layout`;
      const { context, page, state } = await fx.create(browser, w, { fixtures: COMMON_FIXTURES });
      try {
        await context.addInitScript((l) => { try { localStorage.setItem('pm.layout', l); } catch { /* none */ } }, layout);
        await page.setViewportSize({ width: w, height: h });
        for (const [p, first, last] of [['/settings/accounts', 'settab-accounts', 'settab-remote'], ['/sources/library', 'srctab-library', 'srctab-audiobookshelf']]) {
          await fx.go(page, p); await page.waitForSelector(`#${first}.on`); await page.waitForTimeout(200);
          const s = await page.evaluate((last) => { const n = document.querySelector('.set-nav'); const l = document.getElementById(last); l.scrollIntoView({ block: 'nearest', behavior: 'instant' }); const r = l.getBoundingClientRect(); const a = document.elementFromPoint(r.left + 40, r.top + r.height / 2); return { shell: document.documentElement.dataset.shell, h: n.clientHeight, all: n.scrollHeight, hit: !!a && l.contains(a) }; }, last);
          check(s.shell === layout && s.h >= s.all - 1 && s.h > 300 && s.hit, `${tag} ${p}: the tab list keeps its height (${s.h} of ${s.all} px, shell ${s.shell}) and its last tab, scrolled to, takes a tap (${s.hit})`);
          await page.evaluate(() => { document.querySelector('#main').scrollTop = 0; });
          await page.focus(`#${first}`); await page.keyboard.press('End');
          await page.waitForSelector(`#${last}.on`, { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(250);
          const e = await page.evaluate((id) => { const main = document.querySelector('#main').getBoundingClientRect(); const pl = document.querySelector('.player').getBoundingClientRect(); const e = document.getElementById(id); const r = e && e.getBoundingClientRect(); return !!r && r.height > 20 && r.top >= main.top - 1 && r.bottom <= Math.min(main.bottom, pl.top) + 1; }, last); const foc = await page.evaluate(() => document.activeElement && document.activeElement.id);
          check(e && foc === last, `${tag} ${p}: End opens the last tab and brings it into view (${foc}, in view ${e})`);
        }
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
        check(phoneSetEnd.id === 'settab-remote' && phoneSetEnd.visible, `${tag} Settings: End focuses last tab (${phoneSetEnd.id}) and scrolls it into view`);
        await fx.go(page, '/sources');
        await page.waitForSelector('#srctab-library');
        await page.focus('#srctab-library');
        await page.keyboard.press('ArrowDown');
        const phoneSrcFocus = await page.evaluate(() => ({ id: document.activeElement && document.activeElement.id, path: location.pathname }));
        check(phoneSrcFocus.id === 'srctab-tidal' && phoneSrcFocus.path === '/sources', `${tag} Sources: ArrowDown moves focus without opening a panel (${phoneSrcFocus.id} at ${phoneSrcFocus.path})`);
        await page.keyboard.press('End');
        const phoneSrcEnd = await page.evaluate(() => {
          const main = document.querySelector('#main'); const el = document.activeElement;
          const mr = main.getBoundingClientRect(); const r = el && el.getBoundingClientRect();
          return { id: el && el.id, path: location.pathname, visible: !!(r && r.top >= mr.top - 1 && r.bottom <= mr.bottom + 1) };
        });
        check(phoneSrcEnd.id === 'srctab-audiobookshelf' && phoneSrcEnd.path === '/sources' && phoneSrcEnd.visible, `${tag} Sources: End focuses last tab (${phoneSrcEnd.id}) and scrolls it into view`);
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
