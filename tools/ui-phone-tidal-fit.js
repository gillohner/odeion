// On a phone TIDAL's player panel sits above the mini player, as YouTube's does, where it fits under
// the top bar. Real candidate assets on the fixture origin (tools/ui-fixture.js): no node, no network
// (the embed's own page is not loaded). Opened as a person does (a song's ⋯, Full length in TIDAL's
// player), in a browser and in the Android app, on a touch screen:
//   * a phone with room (360×640, 412×780): the panel's bottom is 150 px up, as YouTube's, and above
//     the mini player's top: the mini player's song title and Play take a tap where they are drawn
//     (the panel, 96 px up, covered the mini player's top 25 px, its title among it);
//   * everywhere its bottom is exactly where it fits: 150 px up, else as high as leaves its top 8 px
//     under the top bar (360×410: ~121 px up), never lower than before (96 px up: 320×480, 360×400,
//     320×360, 560×320); its Close takes a tap;
//   * the panel keeps its size (TIDAL's player is 160 px tall: its own controls are inside);
//   * turning narrower on a phone keeps its two-row head (a long title does not wrap over 100 px),
//     and turning from desktop (wrapped head) to phone places it again;
//   * the connection bar (node gone) goes above the panel, not over it;
//   * with YouTube's panel open too, TIDAL's stays 96 px up (at 150 px it hid all of YouTube's) and
//     YouTube's goes above it, 8 px apart: its title and Make the video smaller take a tap (TIDAL's
//     covered its video, on a short screen its head too); where both heads cannot fit, TIDAL's Close
//     takes a tap, and then YouTube's head does;
//   * a desktop width (1280) keeps the panel where it was.
//   node tools/ui-phone-tidal-fit.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || 'phone-tidal-fit-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(40); } };
const waitView = (page, w, h, { embed = false, yt = false } = {}) => until(() => page.evaluate(([w, h, embed, yt]) => {
  if (innerWidth !== w || (h && innerHeight !== h)) return false;
  if (document.documentElement.dataset.shell !== (w < 600 ? 'phone' : 'desktop')) return false;
  if (embed) {
    const ep = document.querySelector('#embedpanel');
    const eh = parseFloat(document.documentElement.style.getPropertyValue('--embed-h'));
    if (!ep || ep.hidden || !(eh > 0) || Math.abs(eh - ep.offsetHeight) >= 1.5) return false;
  }
  if (yt) {
    const yp = document.querySelector('#ytpanel');
    const yh = document.querySelector('#ytpanel .embedhead');
    const yv = parseFloat(document.documentElement.style.getPropertyValue('--yt-head'));
    if (!yp || yp.hidden || !yh || yp.getBoundingClientRect().height <= 0 || !(yv > 0) || Math.abs(yv - yh.offsetHeight) >= 1.5) return false;
  }
  return true;
}, [w, h, embed, yt]));
let fails = 0; let oks = 0;
const check = (ok, what) => { if (ok) oks++; else { fails++; console.log(`FAIL ${what}`); } };
const track = { ...fx.track, isrc: 'GBXXX0000001' };
const fixtures = { '/library/tracks/1/versions': { body: [{ source: 'tidal', id: 'track:123456', uri: 'tidal:track:123456', label: 'TIDAL · Hi-Res' }] } };
const snapshot = JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] });

// Open TIDAL's panel from the first song's ⋯ (the real path: tidalEmbed)
async function openPanel(page) {
  await page.getByRole('button', { name: /^More for / }).first().click();
  await page.getByRole('menuitem', { name: /Full length in TIDAL/ }).click();
  await until(() => page.evaluate(() => {
    const p = document.querySelector('#embedpanel');
    if (!p || p.hidden) return false;
    const eh = parseFloat(document.documentElement.style.getPropertyValue('--embed-h'));
    return eh > 0 && Math.abs(eh - p.offsetHeight) < 1.5;
  }));
}
const measure = (page) => page.evaluate(() => {
  const box = (q) => { const e = document.querySelector(q); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, h: b.height }; };
  const hits = (q, el = document.querySelector(q)) => { if (!el) return false; const b = el.getBoundingClientRect(); const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!at && (at === el || el.contains(at)); };
  const cb = document.querySelector('#connbar');
  return {
    shell: document.documentElement.dataset.shell, ih: innerHeight,
    panel: box('#embedpanel'), frame: box('#embedframe'), head: box('#embedpanel .embedhead'), topbar: box('.topbar'), player: box('.player'),
    title: hits('#np .np-title'), play: hits('#toggle'), close: hits('#embedclose'),
    bar: cb && !cb.hidden ? { low: cb.classList.contains('low'), ...box('#connbar') } : null,
    line: (() => { const m = document.querySelector('#embedpanel .embedhead .muted'); const t = m && m.firstChild; const head = (m && m.textContent || '').split(' · ')[0]; const lead = 'Sign in inside the player'; if (!t || t.nodeType !== 3 || !head.startsWith(lead)) return { text: m ? m.textContent : '', fits: false }; const rng = document.createRange(); rng.setStart(t, 0); rng.setEnd(t, lead.length); const b = rng.getBoundingClientRect(); return { text: m.textContent, fits: m.getClientRects().length > 0 && b.width > 40 && b.height > 5 && b.right <= m.getBoundingClientRect().right + 0.5 }; })(),
  };
});

// The panel's place on a phone: 150 px up where it fits 8 px under the top bar; else lower, down to 96
function checkPlace(m, tag) {
  const p = m.panel; const floor = m.topbar.bottom + 8;
  check(m.shell === 'phone', `${tag}: phone shell (${m.shell})`);
  check(!!p, `${tag}: the panel is drawn`); if (!p) return;
  check(m.line && m.line.text.startsWith('Sign in inside the player') && m.line.fits, `${tag}: TIDAL's line starts with "Sign in inside the player" and fits whole (${JSON.stringify(m.line)})`);
  check(Math.abs(m.frame.h - 160) < 1, `${tag}: TIDAL's player keeps its 160 px (${m.frame.h})`);
  const up = m.ih - p.bottom;
  const want = Math.max(96, Math.min(150, m.ih - floor - p.h));
  check(Math.abs(up - want) < 1, `${tag}: the panel's bottom is ${want.toFixed(1)} px up (96–150, its top at most 8 px under the top bar) (${up.toFixed(1)})`);
  if (want === 150) {
    check(p.bottom <= m.player.top, `${tag}: the panel ends above the mini player (${p.bottom.toFixed(1)} <= ${m.player.top.toFixed(1)})`);
    check(m.title, `${tag}: the mini player's title takes a tap`);
    check(m.play, `${tag}: the mini player's Play takes a tap`);
  } else if (want > 96) check(Math.abs(p.top - floor) < 1, `${tag}: short screen, the panel's top is 8 px under the top bar (${p.top.toFixed(1)} vs ${floor})`);
  check(m.close, `${tag}: the panel's Close takes a tap`);
  return want;
}

(async () => {
  const browser = await chromium.launch();
  const sizes = [[360, 640, true], [412, 780, false], [360, 410, true], [320, 480, false], [360, 400, false], [320, 360, true], [560, 320, false]];
  for (const android of [false, true]) for (const [w, h, shot] of sizes) {
    if (android && !shot) continue;
    const tag = `${android ? 'android ' : ''}${w}×${h}`;
    const { page, context } = await fx.create(browser, w, { mobile: true, touch: true, tracks: [track], fixtures });
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w, height: h }); await waitView(page, w, h);
    await openPanel(page);
    const m = await measure(page);
    const want = checkPlace(m, tag);
    if (w === 360 && h === 410) check(want > 96 && want < 150, `${tag}: a size between, placed under the top bar (${want.toFixed(1)})`);
    if (shot) await page.screenshot({ path: path.join(SHOTS, `tidal-${android ? 'android-' : ''}${w}x${h}.png`) });
    await context.close();
  }

  // Long title on a phone: two one-line rows, not wrapped beside its line (> 100 px)
  const longTrack = { ...track, title: 'A Very Long Song Title That Keeps Going On And On Forever' };
  for (const [w, h] of [[360, 640], [320, 480], [412, 780]]) {
    const tag = `long title ${w}×${h}`;
    const { page, context } = await fx.create(browser, w, { mobile: true, touch: true, tracks: [longTrack], fixtures });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w, height: h }); await waitView(page, w, h);
    await openPanel(page);
    const m = await measure(page);
    check(m.head.h < 75, `${tag}: TIDAL's head stays two one-line rows (${m.head.h.toFixed(1)} px)`);
    checkPlace(m, tag);
    await context.close();
  }

  // Narrower on a phone keeps the two-row head; desktop→phone changes head height and places it again
  for (const [w0, w1, h] of [[560, 360, 452], [412, 320, 480]]) {
    const tag = `${w0}→${w1}×${h}`;
    const { page, context } = await fx.create(browser, w0, { mobile: true, touch: true, tracks: [longTrack], fixtures });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w0, height: h }); await waitView(page, w0, h);
    await openPanel(page);
    const before = await measure(page);
    await page.setViewportSize({ width: w1, height: h }); await waitView(page, w1, h, { embed: true });
    const m = await measure(page);
    check(Math.abs(m.head.h - before.head.h) < 1 && m.head.h < 75, `${tag}: the head keeps its two one-line rows (${before.head.h.toFixed(1)} → ${m.head.h.toFixed(1)})`);
    checkPlace(m, tag);
    await context.close();
  }
  for (const [w0, w1, h] of [[640, 360, 430], [640, 320, 430]]) {
    const tag = `${w0}→${w1}×${h}`;
    const { page, context } = await fx.create(browser, w0, { mobile: true, touch: true, tracks: [longTrack], fixtures });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w0, height: h }); await waitView(page, w0, h);
    await openPanel(page);
    const before = await measure(page);
    await page.setViewportSize({ width: w1, height: h }); await waitView(page, w1, h, { embed: true });
    const m = await measure(page);
    check(m.panel.h < before.panel.h - 10, `${tag}: desktop wrapped head collapses to phone two-line head (${before.panel.h.toFixed(1)} → ${m.panel.h.toFixed(1)})`);
    checkPlace(m, tag);
    await context.close();
  }

  // The node gone: the connection bar goes above the panel, not over it or under it
  for (const [w, h] of [[360, 640], [320, 480]]) {
    const tag = `node gone ${w}×${h}`;
    const { page, context } = await fx.create(browser, w, { mobile: true, touch: true, tracks: [track], fixtures });
    let up = true; let sock = null;
    await context.routeWebSocket(/\/v1\/events/, (ws) => { if (!up) { ws.close(); return; } sock = ws; ws.send(snapshot); });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w, height: h }); await waitView(page, w, h);
    await openPanel(page);
    up = false; if (sock) sock.close();
    await page.waitForFunction(() => { const b = document.querySelector('#connbar'); return !b.hidden && getComputedStyle(b).opacity === '1'; }, null, { timeout: 15000 });
    await until(() => page.evaluate(() => {
      const b = document.querySelector('#connbar');
      const ep = document.querySelector('#embedpanel');
      return !b.hidden && b.getBoundingClientRect().bottom <= ep.getBoundingClientRect().top + 0.5;
    }));
    const m = await measure(page);
    checkPlace(m, tag);
    check(m.bar && (m.bar.low ? m.bar.bottom <= m.panel.top + 0.5 : m.bar.top < m.topbar.bottom + 1), `${tag}: the connection bar is above the panel or at the top (${JSON.stringify(m.bar)}, panel top ${m.panel.top})`);
    check(m.bar && m.bar.bottom <= m.panel.top + 0.5, `${tag}: …and it ends above the panel's top (${m.bar && m.bar.bottom} <= ${m.panel.top})`);
    await page.screenshot({ path: path.join(SHOTS, `tidal-node-gone-${w}x${h}.png`) });
    await context.close();
  }

  // YouTube's panel open too: TIDAL's stays where it was, 96 px up, and YouTube's goes above it, 8 px
  // apart, its video shorter only as far as it must (TIDAL's covered its video, on a short screen its
  // head too: Make the video smaller). Where both heads cannot fit (360×400), YouTube's waits under the
  // top bar and TIDAL's Close takes a tap; once closed, YouTube's title and button take taps
  // (`room`: whether both heads fit there, checked, so neither half below is skipped unseen)
  for (const [w, h, room] of [[360, 640, true], [412, 780, true], [360, 520, true], [360, 460, true], [360, 400, false]]) {
    const tag = `YouTube open too ${w}×${h}`;
    const { page, context } = await fx.create(browser, w, { mobile: true, touch: true, tracks: [track], fixtures });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w, height: h }); await waitView(page, w, h);
    // (TIDAL's first: on a short screen YouTube's panel is over the song's ⋯)
    await openPanel(page);
    await page.evaluate(() => { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector('#ytpanel').hidden = false; });
    await waitView(page, w, h, { embed: true, yt: true });
    const both = () => page.evaluate(() => {
      const box = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: b.height, w: b.width }; };
      const hits = (q) => { const el = document.querySelector(q); const b = el.getBoundingClientRect(); const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!at && (at === el || el.contains(at)); };
      const td = document.querySelector('#embedpanel');
      return { ih: innerHeight, topbar: box('.topbar'), yt: box('#ytpanel'), head: box('#ytpanel .embedhead'), video: box('#ytpanel .ytbox'), td: td.hidden ? null : box('#embedpanel'), ytmin: hits('#ytmin'), yttitle: hits('#yttitle'), close: !td.hidden && hits('#embedclose') };
    });
    const r = await both();
    const floor = r.topbar.bottom + 8;
    const fits = r.td.top - 8 - floor >= r.head.h - 0.5;
    check(Math.abs(r.ih - r.td.bottom - 96) < 1, `${tag}: TIDAL's panel stays 96 px up (${(r.ih - r.td.bottom).toFixed(1)})`);
    check(r.close, `${tag}: TIDAL's Close takes a tap`);
    check(Math.abs(r.yt.top - floor) < 1 || (fits && r.yt.top > floor), `${tag}: YouTube's panel is under the top bar, its top at least 8 px under it (${r.yt.top.toFixed(1)} vs ${floor})`);
    check(fits === room, `${tag}: a phone with ${room ? 'room' : 'no room'} for both heads (${(r.td.top - 8 - floor).toFixed(1)} left for YouTube's ${r.head.h.toFixed(1)})`);
    if (fits) {
      check(Math.abs(r.yt.bottom - (r.td.top - 8)) < 1, `${tag}: YouTube's panel ends 8 px above TIDAL's (${r.yt.bottom.toFixed(1)} vs ${(r.td.top - 8).toFixed(1)})`);
      const whole = r.video.w * 9 / 16;
      check(Math.abs(r.video.h - whole) < 1 || (r.video.h < whole && Math.abs(r.yt.top - floor) < 1), `${tag}: …its video whole, or shorter only as far as it must (${r.video.h.toFixed(1)} of ${whole.toFixed(1)})`);
      check(r.ytmin && r.yttitle, `${tag}: …YouTube's title and Make the video smaller take a tap (${r.yttitle}, ${r.ytmin})`);
      if (w === 360 && h === 520) check(r.video.h > 0 && r.video.h < r.video.w * 9 / 16 - 1, `${tag}: a size between, the video shorter (${r.video.h.toFixed(1)})`);
      const c = await page.evaluate(() => { const b = document.querySelector('#ytmin').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
      await page.mouse.click(c.x, c.y);
      await until(() => page.evaluate((prevH) => document.querySelector('#ytpanel').classList.contains('small') && document.querySelector('#ytpanel').getBoundingClientRect().height < prevH - 0.5, r.yt.h));
      const s = await both();
      check(s.yt.h < r.yt.h - 0.5 && s.video.h <= r.video.h + 0.5 && Math.abs(s.yt.bottom - (s.td.top - 8)) < 1, `${tag}: …Make the video smaller: the panel shorter (${r.yt.h.toFixed(1)} → ${s.yt.h.toFixed(1)}), the video no taller (${r.video.h.toFixed(1)} → ${s.video.h.toFixed(1)}), still 8 px above TIDAL's`);
    }
    await page.screenshot({ path: path.join(SHOTS, `tidal-and-youtube-${w}x${h}.png`) });
    if (!fits) {
      const c = await page.evaluate(() => { const b = document.querySelector('#embedclose').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
      await page.mouse.click(c.x, c.y);
      await until(() => page.evaluate(() => {
        const td = document.querySelector('#embedpanel');
        if (!td.hidden || td.getClientRects().length) return false;
        const btn = document.querySelector('#ytmin'); const b = btn.getBoundingClientRect();
        const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return !!at && (at === btn || btn.contains(at));
      }));
      const a = await both();
      check(!a.td && a.ytmin && a.yttitle, `${tag}: …a tap on TIDAL's Close closes it, then YouTube's title and Make the video smaller take a tap (${!a.td}, ${a.yttitle}, ${a.ytmin})`);
    }
    await context.close();
  }
  // A window made narrower, from the desktop layout to the phone's, with both panels open: TIDAL's head goes
  // from its wrapped title to two lines, so its height (--embed-h) changes and YouTube's panel, whose room
  // that leaves, with it. No ResizeObserver loop error (setting the height in the observer's own call logged one)
  for (const h of [520, 560]) {
    const tag = `both open 640→360×${h}`;
    const { page, context } = await fx.create(browser, 640, { mobile: true, touch: true, tracks: [longTrack], fixtures });
    await context.addInitScript(() => { window.__roLoop = 0; window.addEventListener('error', (e) => { if (/ResizeObserver/.test(e.message || '')) window.__roLoop++; }); });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: 640, height: h }); await waitView(page, 640, h);
    await openPanel(page);
    await page.evaluate(() => { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector('#ytpanel').hidden = false; });
    await waitView(page, 640, h, { embed: true, yt: true });
    const eh = () => page.evaluate(() => ({ eh: parseFloat(document.documentElement.style.getPropertyValue('--embed-h')), yt: document.querySelector('#ytpanel').getBoundingClientRect().height, both: !document.querySelector('#embedpanel').hidden && !document.querySelector('#ytpanel').hidden, shell: document.documentElement.dataset.shell }));
    const a = await eh();
    await page.evaluate(() => { window.__roLoop = 0; });
    await page.setViewportSize({ width: 360, height: h }); await waitView(page, 360, h, { embed: true, yt: true });
    const b = await eh(); const roLoop = await page.evaluate(() => window.__roLoop);
    check(a.both && b.both && b.shell === 'phone' && Math.abs(a.eh - b.eh) > 4 && b.yt > 50, `${tag}: TIDAL's panel changes its height (${a.eh} → ${b.eh} px), both stay open`);
    check(roLoop === 0, `${tag}: …and no ResizeObserver loop error is logged (${roLoop})`);
    await context.close();
  }

  // Very short phone screens (< 320 px high, e.g. split screen or on-screen keyboard): TIDAL hides
  // its hint line, tightens head padding, and drops its bottom floor so the title and Close stay on screen
  const waitPhone640 = (page) => until(() => page.evaluate(() => innerHeight === 640 && document.documentElement.dataset.shell === 'phone'));
  const waitBothEmbed = (page) => until(() => page.evaluate(() => {
    const y = document.querySelector('#ytpanel'); const s = document.documentElement.style;
    return !y.hidden && y.getBoundingClientRect().height > 0 && parseFloat(s.getPropertyValue('--embed-h')) > 0 && parseFloat(s.getPropertyValue('--yt-head')) > 0;
  }));
  const waitClosed = (page, withYt) => until(() => page.evaluate((withYt) => {
    const td = document.querySelector('#embedpanel');
    if (!td.hidden || td.getClientRects().length) return false;
    if (!withYt) return true;
    const btn = document.querySelector('#ytmin'); const b = btn.getBoundingClientRect();
    const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return !!at && (at === btn || btn.contains(at));
  }, withYt), 2000);
  for (const [w, h] of [[360, 300], [360, 280]]) {
    const tag = `very short ${w}×${h}`;
    const { page, context } = await fx.create(browser, w, { mobile: true, touch: true, tracks: [track], fixtures });
    await context.addInitScript(() => { window.__roLoop = 0; window.addEventListener('error', (e) => { if (/ResizeObserver/.test(e.message || '')) window.__roLoop++; }); });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w, height: 640 }); check(!!(await waitPhone640(page)), `${tag}: the window is 640 px high`);
    await openPanel(page);
    await page.evaluate(() => { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector('#ytpanel').hidden = false; });
    check(!!(await waitBothEmbed(page)), `${tag}: both players are measured`);
    await page.evaluate(() => { window.__roLoop = 0; });
    await page.setViewportSize({ width: w, height: h });
    const settled = await until(() => page.evaluate((h) => {
      if (innerHeight !== h) return false;
      // (its new height taken in by the page too, --embed-h: before that it still stands lower)
      const p = document.querySelector('#embedpanel'); const mu = document.querySelector('#embedpanel .embedhead .muted');
      return parseFloat(document.documentElement.style.getPropertyValue('--embed-h')) === p.offsetHeight && (!mu || !mu.getClientRects().length);
    }, h), 2000);
    await page.evaluate(async () => { for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r)); });
    check(!!settled, `${tag}: the panel took its place in the short window`);
    const r = await page.evaluate(() => {
      const box = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: b.height }; };
      const el = document.querySelector('#embedclose');
      const cb = el.getBoundingClientRect();
      const pts = [[cb.left + cb.width / 2, cb.top + cb.height / 2], [cb.left + cb.width / 2, cb.top + 2], [cb.left + cb.width / 2, cb.bottom - 2]];
      const hits = pts.map(([x, y]) => { const at = document.elementFromPoint(x, y); return !!at && (at === el || el.contains(at)); });
      const mu = document.querySelector('#embedpanel .embedhead .muted');
      const ti = document.querySelector('#embedtitle');
      const tb = ti.getBoundingClientRect();
      const tiAt = document.elementFromPoint(tb.left + 8, tb.top + tb.height / 2);
      return {
        roLoop: window.__roLoop,
        panel: box('#embedpanel'), head: box('#embedpanel .embedhead'), frame: box('#embedframe'),
        mutedShown: !!(mu && mu.getClientRects().length),
        closeHits: hits,
        titleHit: !!tiAt && (tiAt === ti || ti.contains(tiAt)),
      };
    });
    check(r.panel.top >= 1.5 && r.head.h <= 50 && !r.mutedShown && Math.abs(r.frame.h - 160) < 1, `${tag}: panel top stays on screen (${r.panel.top.toFixed(1)}), compact head (${r.head.h.toFixed(1)} px), muted hidden, player 160 px`);
    check(r.closeHits.every(Boolean) && r.titleHit, `${tag}: Close (middle/top/bottom ${r.closeHits.map(Number).join('')}) and title (${r.titleHit}) take taps`);
    check(r.roLoop === 0, `${tag}: no ResizeObserver loop error (${r.roLoop})`);
    await page.locator('#embedclose').click(); check(!!(await waitClosed(page, true)), `${tag}: TIDAL is closed`);
    const after = await page.evaluate(() => {
      const td = document.querySelector('#embedpanel');
      const btn = document.querySelector('#ytmin');
      const b = btn.getBoundingClientRect();
      const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return { closed: td.hidden && !td.getClientRects().length, ytMinTap: !!at && (at === btn || btn.contains(at)) };
    });
    check(after.closed && after.ytMinTap, `${tag}: closing TIDAL reveals YouTube's Make the video smaller (${after.closed}, ${after.ytMinTap})`);
    if (w === 360 && h === 300) await page.screenshot({ path: path.join(SHOTS, 'tidal-very-short-360x300.png') });
    await context.close();
  }

  // Compact-head windows (<= 319 px high): cap the player iframe when room after safe-area insets
  // drops below ~272 px so title and Close stay on screen and the bottom tabs stay uncovered
  for (const [w, h] of [[360, 260], [412, 260], [360, 220], [360, 200], [360, 180], [412, 160]]) {
    const tag = `tiny ${w}×${h}`;
    const withYt = w === 412 && h === 260;
    const { page, context } = await fx.create(browser, w, { mobile: true, touch: true, tracks: [track], fixtures });
    await context.addInitScript(() => { window.__roLoop = 0; window.addEventListener('error', (e) => { if (/ResizeObserver/.test(e.message || '')) window.__roLoop++; }); });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: w, height: 640 }); check(!!(await waitPhone640(page)), `${tag}: the window is 640 px high`);
    await openPanel(page);
    if (withYt) { await page.evaluate(() => { document.querySelector('#yttitle').textContent = 'A video'; document.querySelector('#ytpanel').hidden = false; }); check(!!(await waitBothEmbed(page)), `${tag}: both players are measured`); }
    await page.evaluate(() => { window.__roLoop = 0; });
    await page.setViewportSize({ width: w, height: h });
    const settled = await until(() => page.evaluate((h) => {
      if (innerHeight !== h) return false;
      const p = document.querySelector('#embedpanel'); const f = document.querySelector('#embedframe');
      const mu = document.querySelector('#embedpanel .embedhead .muted'); const nav = document.querySelector('#bottomnav').getBoundingClientRect();
      const b = p.getBoundingClientRect();
      return parseFloat(document.documentElement.style.getPropertyValue('--embed-h')) === p.offsetHeight && b.top >= 1.5 && (!mu || !mu.getClientRects().length) && f.getBoundingClientRect().height < 160 && b.bottom <= nav.top + 0.5;
    }, h), 2000);
    await page.evaluate(async () => { for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r)); });
    check(!!settled, `${tag}: the panel took its place in the short window`);
    const r = await page.evaluate(() => {
      const box = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: b.height }; };
      const el = document.querySelector('#embedclose'); const cb = el.getBoundingClientRect();
      const hits = [[cb.left + cb.width / 2, cb.top + cb.height / 2], [cb.left + cb.width / 2, cb.top + 2], [cb.left + cb.width / 2, cb.bottom - 2]]
        .map(([x, y]) => { const at = document.elementFromPoint(x, y); return !!at && (at === el || el.contains(at)); });
      const mu = document.querySelector('#embedpanel .embedhead .muted');
      const ti = document.querySelector('#embedtitle'); const tb = ti.getBoundingClientRect();
      const tiAt = document.elementFromPoint(tb.left + 8, tb.top + tb.height / 2);
      const nav = document.querySelector('#bottomnav').getBoundingClientRect();
      const navAt = document.elementFromPoint(nav.left + nav.width / 4, nav.top + nav.height / 2);
      return { roLoop: window.__roLoop, panel: box('#embedpanel'), head: box('#embedpanel .embedhead'), frame: box('#embedframe'), nav: box('#bottomnav'), mutedShown: !!(mu && mu.getClientRects().length), closeHits: hits, titleHit: !!tiAt && (tiAt === ti || ti.contains(tiAt)), navHit: !!navAt && !!navAt.closest('#bottomnav') };
    });
    check(r.panel.top >= 1.5 && r.head.h <= 50 && !r.mutedShown && r.frame.h < 160 && r.panel.bottom <= r.nav.top + 0.5, `${tag}: panel top on screen (${r.panel.top.toFixed(1)}), muted hidden, iframe capped (${r.frame.h.toFixed(1)} px), clear above tabs (${r.panel.bottom.toFixed(1)} <= ${r.nav.top.toFixed(1)})`);
    check(r.closeHits.every(Boolean) && r.titleHit && r.navHit, `${tag}: Close, title, and bottom tabs take taps (${r.closeHits.map(Number).join('')}, ${r.titleHit}, ${r.navHit})`);
    check(r.roLoop === 0, `${tag}: no ResizeObserver loop error (${r.roLoop})`);
    await page.locator('#embedclose').click(); check(!!(await waitClosed(page, withYt)), `${tag}: TIDAL is closed`);
    if (withYt) {
      const ytAfter = await page.evaluate(() => {
        const td = document.querySelector('#embedpanel');
        const btn = document.querySelector('#ytmin'); const b = btn.getBoundingClientRect();
        const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return { closed: td.hidden && !td.getClientRects().length, ytMinTap: !!at && (at === btn || btn.contains(at)) };
      });
      check(ytAfter.closed && ytAfter.ytMinTap, `${tag}: closing TIDAL reveals YouTube's Make the video smaller (${ytAfter.closed}, ${ytAfter.ytMinTap})`);
    } else {
      check(await page.evaluate(() => document.querySelector('#embedpanel').hidden), `${tag}: Close hides the panel`);
    }
    await context.close();
  }

  // Between 266 and 319 px high (e.g. 360×295), non-zero system safe-area insets leave less room
  // than 272 px: the iframe cap must already apply and include safe-area-inset-top/bottom
  {
    const { page, context } = await fx.create(browser, 360, { mobile: true, touch: true, tracks: [track], fixtures });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: 360, height: 640 }); await waitView(page, 360, 640);
    await openPanel(page);
    await page.setViewportSize({ width: 360, height: 295 }); await waitView(page, 360, 295, { embed: true });
    await page.evaluate(() => { document.querySelector('#embedpanel').style.setProperty('--embed-vh', '255px'); }); // 295 px minus 40 px combined top/bottom insets
    // (the panel's place follows its height a frame later: read once that is so)
    await page.waitForFunction(() => { const ep = document.querySelector('#embedpanel'); return Math.abs(parseFloat(document.documentElement.style.getPropertyValue('--embed-h')) - ep.offsetHeight) < 1.5; }, null, { timeout: 4000 }).catch(() => {});
    const r = await page.evaluate(() => {
      const ep = document.querySelector('#embedpanel');
      const frame = document.querySelector('#embedframe').getBoundingClientRect();
      const panel = ep.getBoundingClientRect();
      const ruleText = [...document.styleSheets].flatMap((s) => {
        try { return [...s.cssRules]; } catch { return []; }
      }).flatMap((rule) => rule.media && matchMedia(rule.media.mediaText).matches ? [...rule.cssRules] : [])
        .filter((rule) => rule.selectorText && /#embedpanel\s+iframe/.test(rule.selectorText))
        .map((rule) => rule.style.maxHeight).join(' ');
      return { frameH: frame.height, panelBottom: panel.bottom, panelTop: panel.top, navTop: document.querySelector('#bottomnav').getBoundingClientRect().top, ruleText };
    });
    const bottomRoom = 295 - r.panelBottom;
    check(r.frameH < 160 && /safe-area-inset-top/.test(r.ruleText) && /safe-area-inset-bottom/.test(r.ruleText), `360×295 with 40 px safe-area inset: iframe capped (${r.frameH.toFixed(1)} px) by inset-aware rule (${r.ruleText})`);
    check(r.panelBottom <= r.navTop + 0.5 && r.panelTop >= 0, `360×295 with 40 px safe-area inset: panel stays clear of bottom tabs (${bottomRoom.toFixed(1)} px, bottom ${r.panelBottom.toFixed(1)} <= ${r.navTop.toFixed(1)}, top ${r.panelTop.toFixed(1)})`);
    await context.close();
  }

  // At 266–271 px high with no insets, the 45 px compact head + 56 px tabs still fit the full 160 px player;
  // above 319 px with large insets (24 + 48 px), the two-line head cap keeps the panel clear of the tabs.
  for (const h of [266, 271]) {
    const { page, context } = await fx.create(browser, 360, { mobile: true, touch: true, tracks: [track], fixtures });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: 360, height: 640 }); await waitView(page, 360, 640);
    await openPanel(page);
    await page.setViewportSize({ width: 360, height: h }); await waitView(page, 360, h, { embed: true });
    const r = await page.evaluate(() => ({
      frameH: document.querySelector('#embedframe').getBoundingClientRect().height,
      panel: document.querySelector('#embedpanel').getBoundingClientRect(),
      navTop: document.querySelector('#bottomnav').getBoundingClientRect().top,
    }));
    check(Math.abs(r.frameH - 160) < 1 && r.panel.top >= 1.5 && r.panel.bottom <= r.navTop + 0.5, `360×${h}: compact head keeps full 160 px player (${r.frameH.toFixed(1)} px) above tabs (${r.panel.bottom.toFixed(1)} <= ${r.navTop.toFixed(1)})`);
    await context.close();
  }
  for (const h of [330, 345]) {
    const { page, context } = await fx.create(browser, 360, { mobile: true, touch: true, tracks: [track], fixtures });
    await fx.go(page, '/tracks');
    await page.setViewportSize({ width: 360, height: 640 }); await waitView(page, 360, 640);
    await openPanel(page);
    await page.setViewportSize({ width: 360, height: h }); await waitView(page, 360, h, { embed: true });
    await page.evaluate((vh) => { document.querySelector('#embedpanel').style.setProperty('--embed-vh', `${vh}px`); }, h - 72);
    await until(() => page.evaluate(() => { const ep = document.querySelector('#embedpanel'); return Math.abs(parseFloat(document.documentElement.style.getPropertyValue('--embed-h')) - ep.offsetHeight) < 1.5 && document.querySelector('#embedframe').getBoundingClientRect().height < 160; }));
    const r = await page.evaluate(() => {
      const frame = document.querySelector('#embedframe').getBoundingClientRect();
      const panel = document.querySelector('#embedpanel').getBoundingClientRect();
      const ruleText = [...document.styleSheets].flatMap((s) => {
        try { return [...s.cssRules]; } catch { return []; }
      }).filter((rule) => rule.selectorText && /#embedpanel\s+iframe/.test(rule.selectorText))
        .map((rule) => rule.style.maxHeight).join(' ');
      return { frameH: frame.height, panelH: panel.height, ruleText };
    });
    const avail = h - 72 - 2 - 56;
    check(r.frameH < 160 && r.panelH <= avail + 0.5 && /safe-area-inset-top/.test(r.ruleText) && /safe-area-inset-bottom/.test(r.ruleText), `360×${h} with 24+48 px insets: two-line head caps iframe (${r.frameH.toFixed(1)} px) so panel (${r.panelH.toFixed(1)} px <= ${avail} px) clears tabs`);
    await context.close();
  }

  // A desktop width keeps the panel where it was: 96 px up, its own size
  {
    const { page, context } = await fx.create(browser, 1280, { tracks: [track], fixtures });
    await fx.go(page, '/tracks');
    await waitView(page, 1280, null);
    await openPanel(page);
    const m = await measure(page);
    check(m.shell !== 'phone' && Math.abs(m.ih - m.panel.bottom - 96) < 1, `1280: the panel's bottom stays 96 px up (${(m.ih - m.panel.bottom).toFixed(1)}, shell ${m.shell})`);
    await context.close();
  }
  await browser.close();
  console.log(`${oks} ok, ${fails} FAIL`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
