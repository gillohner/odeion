// The YouTube panel on a phone screen. Real candidate assets on the fixture origin
// (tools/ui-fixture.js): no node, no network. At 320–560 px wide, short (a small phone, split screen)
// and tall, in a browser and in the Android app:
//   * the panel sits above the mini player and stays 8 px or more under the top bar: on a short
//     screen it went off the top, its title and Make the video smaller out of reach, and covered the
//     search field; there the video is what gets shorter, and only there (where it is shorter than
//     16:9 the panel's top is exactly 8 px under the top bar);
//   * Make the video smaller takes a real tap, also while the node is gone and the connection bar is
//     at the top (it covered the panel's head);
//   * Make the video smaller makes the panel shorter (or narrower) and the video no taller (on a short
//     screen the line it hides went to the video, which grew);
//   * a window too low for the room and the head (split screen): the head stays whole under the top bar;
//   * a long title stays on one line: the head is as tall as with a short one, so the video keeps its
//     room on a short screen, also once made smaller (the head took all of it: a video 0 px tall);
//   * on a tall phone screen the video keeps its whole 16:9 size;
//   * no sideways scroll.
// TIDAL's panel (its player has its own controls inside) is not shrunk: on a phone its player keeps
// 160 px and its Close takes taps. A desktop window and a tablet (1280, 768 px): both panels are where
// they were (96 px over the bottom).
//   node tools/ui-phone-panel-fit.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-panel-fit-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };
const snapshot = JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] });
const r0 = (n) => (n == null ? n : Math.round(n));
const PANELS = { '#ytpanel': { name: 'YouTube', btn: '#ytmin', says: 'Make the video smaller' }, '#embedpanel': { name: 'TIDAL', btn: '#embedclose', says: 'Close' } };

// An album page whose node is there until net.drop()
async function open(browser, width, height, opts = {}) {
  const { page, context } = await fx.create(browser, width, { mobile: width < 600 });
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  // (a "ResizeObserver loop" error: a panel's size measured a round late, the connection bar placed a frame late)
  await context.addInitScript(() => { window.__roLoop = 0; window.addEventListener('error', (e) => { if (/ResizeObserver/.test(e.message || '')) window.__roLoop++; }); });
  const net = { up: true, sock: null };
  await context.routeWebSocket(/\/v1\/events/, (ws) => { if (!net.up) { ws.close(); return; } net.sock = ws; ws.send(snapshot); });
  net.drop = () => { net.up = false; if (net.sock) net.sock.close(); net.sock = null; };
  await fx.go(page, '/album/lib-7');
  await page.setViewportSize({ width, height });
  await until(() => page.evaluate(() => !!document.querySelector('.player') && document.querySelector('.player').getClientRects().length > 0));
  await sleep(300);
  return { page, context, net };
}
// Show one panel (as playing a YouTube song in this browser, or TIDAL's player, does)
const show = (page, q, title = 'A video') => page.evaluate(({ q, title }) => {
  for (const p of document.querySelectorAll('.embedpanel')) { p.hidden = true; p.classList.remove('small'); }
  if (q === '#ytpanel') document.querySelector('#yttitle').textContent = title;
  document.querySelector(q).hidden = false;
}, { q, title });
const measure = (page, q, btn) => page.evaluate(({ q, btn }) => {
  const r = (e) => { if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
  const p = document.querySelector(q);
  // a tap at the middle and at each edge (2 px in) lands on it
  const hits = (e) => { const b = e.getBoundingClientRect(); return [[b.left + b.width / 2, b.top + b.height / 2], [b.left + b.width / 2, b.top + 2], [b.left + b.width / 2, b.bottom - 2], [b.left + 2, b.top + b.height / 2], [b.right - 2, b.top + b.height / 2]].map(([x, y]) => { const at = document.elementFromPoint(x, y); return !!at && (at === e || e.contains(at)); }); };
  const video = q === '#ytpanel' ? p.querySelector('.ytbox') : p.querySelector('iframe');
  const search = document.querySelector('#search');
  const vis = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  return {
    vw: innerWidth, vh: innerHeight, over: document.documentElement.scrollWidth - innerWidth,
    panel: r(p), head: r(p.querySelector('.embedhead')), video: r(video), topbar: vis(document.querySelector('.topbar')) ? r(document.querySelector('.topbar')) : null,
    player: vis(document.querySelector('.player')) ? r(document.querySelector('.player')) : null,
    btnHits: hits(document.querySelector(btn)), titleHit: hits(p.querySelector('strong'))[0],
    searchHit: vis(search) ? hits(search.closest('.search') || search)[0] : null,
    ytLine: q === '#ytpanel' ? (() => { const m = p.querySelector('.embedhead .muted'); const t = m && m.firstChild; const head = (m && m.textContent || '').split(' · ')[0]; if (!t || t.nodeType !== 3) return { text: '', fits: false }; const rng = document.createRange(); rng.setStart(t, 0); rng.setEnd(t, head.length); const box = rng.getBoundingClientRect(); return { text: m.textContent, fits: m.getClientRects().length > 0 && box.width > 40 && box.height > 5 && box.right <= m.getBoundingClientRect().right + 0.5 }; })() : null,
  };
}, { q, btn });
// A real tap (mouse) in the middle of the panel's button does what it says
async function tapButton(page, q, btn) {
  const b = await page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, btn);
  await page.mouse.click(b.x, b.y);
  await sleep(200);
  return page.evaluate(({ q }) => {
    const p = document.querySelector(q);
    return q === '#ytpanel' ? p.classList.contains('small') : p.hidden && !p.getClientRects().length;
  }, { q });
}

(async () => {
  const browser = await chromium.launch();
  try {
    // Phone screens: short (split screen, on its side) and tall; one of each in the Android app
    const sizes = [[320, 360], [360, 300], [360, 400], [412, 440], [560, 320], [320, 480], [360, 640, 'tall'], [412, 915, 'tall'], [360, 400, 'android'], [412, 915, 'tall android']];
    for (const [w, h, kind = ''] of sizes) {
      const { page, context } = await open(browser, w, h, { android: kind.includes('android') });
      // TIDAL's player is not shrunk: 160 px, its head stays inside the screen, and Close takes taps
      {
        const tag = `${w}×${h}${kind ? ` ${kind}` : ''} TIDAL`;
        await show(page, '#embedpanel');
        await sleep(150);
        const m = await measure(page, '#embedpanel', '#embedclose');
        check(!!m.panel && m.panel.t >= 0 && Math.abs(m.video.h - 160) <= 1 && m.btnHits.every(Boolean), `${tag}: its player keeps 160 px (${r0(m.video.h)}), top stays on screen (${r0(m.panel && m.panel.t)}), and Close takes taps (${m.btnHits.map(Number).join('')})`);
        check(await tapButton(page, '#embedpanel', '#embedclose'), `${tag}: …a tap on Close closes it`);
      }
      for (const [q, { name, btn, says }] of [['#ytpanel', PANELS['#ytpanel']]]) {
        const tag = `${w}×${h}${kind ? ` ${kind}` : ''} ${name}`;
        await show(page, q);
        await sleep(150);
        const m = await measure(page, q, btn);
        check(!!m.panel && !!m.topbar && m.panel.t >= m.topbar.b + 8 - 0.5, `${tag}: the panel's top is 8 px or more under the top bar (panel ${r0(m.panel && m.panel.t)}, top bar ${r0(m.topbar && m.topbar.b)})`);
        check(!!m.panel && !!m.player && m.panel.b <= m.player.t + 0.5, `${tag}: …and it ends above the mini player (panel ${r0(m.panel && m.panel.b)}, mini player ${r0(m.player && m.player.t)})`);
        check(m.btnHits.every(Boolean) && m.titleHit, `${tag}: …its title and ${says} take taps (middle, edges: ${m.btnHits.map(Number).join('')}; title ${m.titleHit})`);
        const wantPrefix = kind.includes('android') ? 'Plays only on this phone' : 'Plays only in this browser';
        check(m.ytLine && m.ytLine.text.startsWith(wantPrefix) && m.ytLine.fits, `${tag}: …YouTube's line starts with "${wantPrefix}" and fits whole (${JSON.stringify(m.ytLine)})`);
        check(m.searchHit === true, `${tag}: …the search field still takes taps`);
        check(m.over <= 0, `${tag}: …no sideways scroll (${m.over})`);
        const whole = m.video.w * 9 / 16;
        if (kind.includes('tall')) check(Math.abs(m.video.h - whole) <= 1, `${tag}: on a tall screen the video keeps its whole size (${r0(m.video.h)} of ${r0(whole)} px)`);
        else if (m.video.h < whole - 1) check(m.video.h > 0 && m.video.b <= m.panel.b + 0.5 && Math.abs(m.panel.t - (m.topbar.b + 8)) <= 0.6, `${tag}: …the video gets shorter (${r0(m.video.h)} of ${r0(whole)} px) only as far as it must: the panel's top is 8 px under the top bar (${r0(m.panel.t)})`);
        else check(Math.abs(m.video.h - whole) <= 1, `${tag}: …it fits, so the video keeps its whole size (${r0(m.video.h)} of ${r0(whole)} px)`);
        if (q === '#ytpanel' && !kind.includes('tall')) await page.screenshot({ path: path.join(SHOTS, `panel-${w}x${h}${kind ? '-' + kind.replace(/ /g, '-') : ''}.png`) });
        check(await tapButton(page, q, btn), `${tag}: a tap on ${q === '#ytpanel' ? 'Make the video smaller makes it smaller' : 'Close closes it'}`);
        if (q === '#ytpanel') {
          const s = await measure(page, q, btn);
          check(!!s.panel && s.panel.t >= s.topbar.b + 8 - 0.5 && s.btnHits.every(Boolean), `${tag}: …smaller, it is still under the top bar and its button takes taps (${r0(s.panel && s.panel.t)})`);
          check(await page.evaluate(() => window.__roLoop) === 0, `${tag}: …no ResizeObserver loop error (${await page.evaluate(() => window.__roLoop)})`);
          check(!!s.panel && (s.panel.h < m.panel.h - 0.5 || s.panel.w < m.panel.w - 0.5) && s.video.h <= m.video.h + 0.5, `${tag}: …and it is smaller: the panel shorter or narrower (${r0(m.panel.w)}×${r0(m.panel.h)} → ${r0(s.panel && s.panel.w)}×${r0(s.panel && s.panel.h)}), the video no taller (${r0(m.video.h)} → ${r0(s.video && s.video.h)})`);
        }
      }
      await context.close();
    }
    // Node gone: the connection bar at the top (no room for it over the panel) leaves the panel's head alone
    for (const [w, h] of [[320, 360], [360, 400], [560, 320]]) {
      const tag = `${w}×${h} node gone, YouTube`;
      const { page, context, net } = await open(browser, w, h);
      await show(page, '#ytpanel');
      net.drop();
      const shown = await until(() => page.evaluate(() => { const b = document.querySelector('#connbar'); return !b.hidden && getComputedStyle(b).opacity === '1'; }), 15000);
      await sleep(300);
      const m = await measure(page, '#ytpanel', '#ytmin');
      const bar = await page.evaluate(() => { const b = document.querySelector('#connbar'); const r = b.getBoundingClientRect(); const x = document.querySelector('#connretry').getBoundingClientRect(); const at = document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2); return { low: b.classList.contains('low'), b: r.bottom, retry: !!at && !!at.closest('#connretry') }; });
      check(!!shown && !bar.low, `${tag}: the connection bar shows, at the top`);
      check(bar.b <= m.panel.t, `${tag}: …it ends above the panel (bar ${r0(bar.b)}, panel ${r0(m.panel.t)})`);
      check(m.btnHits.every(Boolean) && m.titleHit && bar.retry, `${tag}: …Make the video smaller (${m.btnHits.map(Number).join('')}), the title and Retry now take taps`);
      await page.screenshot({ path: path.join(SHOTS, `node-gone-${w}x${h}.png`) });
      check(await tapButton(page, '#ytpanel', '#ytmin'), `${tag}: …a tap on Make the video smaller makes it smaller (not Retry now)`);
      const s = await measure(page, '#ytpanel', '#ytmin');
      check(!!s.panel && s.panel.h < m.panel.h - 0.5 && s.video.h <= m.video.h + 0.5, `${tag}: …the panel shorter (${r0(m.panel.h)} → ${r0(s.panel && s.panel.h)}), the video no taller (${r0(m.video.h)} → ${r0(s.video && s.video.h)})`);
      await context.close();
    }
    // A window lower than the panel's room and head (a phone in split screen): YouTube's head stays whole,
    // 8 px under the top bar, and takes taps; TIDAL's compact head keeps its title and Close inside the screen
    for (const [w, h] of [[360, 280], [412, 260]]) {
      const tag = `${w}×${h} YouTube`;
      const { page, context } = await open(browser, w, h);
      await show(page, '#ytpanel');
      await sleep(150);
      const m = await measure(page, '#ytpanel', '#ytmin');
      check(!!m.panel && m.head.b <= m.panel.b - 0.5 && Math.abs(m.panel.t - (m.topbar.b + 8)) <= 0.6, `${tag}: the panel's head is whole, inside its border (head ${r0(m.head && m.head.b)}, panel ${r0(m.panel && m.panel.b)}), 8 px under the top bar (${r0(m.panel && m.panel.t)})`);
      check(m.btnHits.every(Boolean) && m.titleHit, `${tag}: …its title and Make the video smaller take taps (${m.btnHits.map(Number).join('')}; title ${m.titleHit})`);
      const ttag = `${w}×${h} TIDAL`;
      await show(page, '#embedpanel');
      await sleep(150);
      const tm = await measure(page, '#embedpanel', '#embedclose');
      const capped = h <= 265;
      check(!!tm.panel && tm.panel.t >= 0 && (capped ? tm.video.h > 0 && tm.video.h < 160 : Math.abs(tm.video.h - 160) <= 1) && tm.head.h <= 50, `${ttag}: top stays on screen (${r0(tm.panel && tm.panel.t)}), compact head (${r0(tm.head && tm.head.h)} px), player ${capped ? 'capped under 160 px' : 'keeps 160 px'} (${r0(tm.video && tm.video.h)})`);
      check(tm.btnHits.every(Boolean) && tm.titleHit, `${ttag}: …its title and Close take taps (${tm.btnHits.map(Number).join('')}; title ${tm.titleHit})`);
      check(await tapButton(page, '#embedpanel', '#embedclose'), `${ttag}: …a tap on Close closes it`);
      await context.close();
    }
    // A long title, as most videos have: the head as tall as a short title's, the video there, normal and
    // smaller, and the panel under the top bar (the title wrapped: the head took the video's room)
    for (const [w, h] of [[320, 480], [360, 320], [360, 360], [360, 400], [360, 640], [412, 915]]) {
      const tag = `${w}×${h} YouTube, a long title`;
      const { page, context } = await open(browser, w, h);
      await show(page, '#ytpanel'); await sleep(150);
      const short = await measure(page, '#ytpanel', '#ytmin');
      await show(page, '#ytpanel', 'Daft Punk - Get Lucky (Official Video) feat. Pharrell Williams and Nile Rodgers'); await sleep(150);
      const m = await measure(page, '#ytpanel', '#ytmin');
      check(!!m.panel && Math.abs(m.head.h - short.head.h) <= 0.6 && Math.abs(m.video.h - short.video.h) <= 0.6, `${tag}: the head is as tall as with a short one (${r0(m.head && m.head.h)}, ${r0(short.head.h)}), so is the video (${r0(m.video && m.video.h)}, ${r0(short.video.h)})`);
      check(m.panel.t >= m.topbar.b + 8 - 0.6 && m.btnHits.every(Boolean) && m.titleHit, `${tag}: …the panel is 8 px or more under the top bar (${r0(m.panel.t)}, the bar to ${r0(m.topbar.b)}), its title and button take taps`);
      if (h >= 400) check(m.video.h >= 80, `${tag}: …the video shows (${r0(m.video.h)} px)`);
      await page.screenshot({ path: path.join(SHOTS, `long-title-${w}x${h}.png`) });
      check(await tapButton(page, '#ytpanel', '#ytmin'), `${tag}: …a tap on Make the video smaller makes it smaller`);
      const s = await measure(page, '#ytpanel', '#ytmin');
      check(!!s.panel && Math.abs(s.head.h - m.head.h) <= 0.6 && s.video.h <= m.video.h + 0.5 && (h < 400 || s.video.h >= 40), `${tag}: …the head as it was (${r0(m.head.h)} → ${r0(s.head && s.head.h)}), the video no taller and still there (${r0(m.video.h)} → ${r0(s.video && s.video.h)})`);
      await page.screenshot({ path: path.join(SHOTS, `long-title-small-${w}x${h}.png`) });
      await context.close();
    }
    // A desktop window and a tablet: as before, 96 px over the bottom, the video whole
    for (const [w, h] of [[1280, 800], [768, 1024]]) {
      const { page, context } = await open(browser, w, h);
      for (const [q, { name, btn }] of Object.entries(PANELS)) {
        const tag = `${w}×${h} ${name}`;
        await show(page, q);
        await sleep(150);
        const m = await measure(page, q, btn);
        const whole = q === '#ytpanel' ? m.video.w * 9 / 16 : 160;
        check(Math.abs(m.vh - m.panel.b - 96) <= 1 && Math.abs(m.video.h - whole) <= 1, `${tag}: the panel is 96 px over the bottom (${r0(m.vh - m.panel.b)}), its video whole (${r0(m.video.h)} of ${r0(whole)})`);
      }
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
