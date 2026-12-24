// A phone's own Now playing with nothing playing (the mini player tapped): it covers the bottom tabs, so its
// only way to music was Close, then the Search tab (2 presses). It now has one "Search music" button under
// "Pick an album or a song and press play.", the same as the full-screen Now playing (ui-dash-empty-find.js),
// and the press is the Search tab's own: Now playing closes, Search opens with the box focused (in the
// Android app the box is not focused, so no keyboard opens: the focus goes to the Search page's heading, not
// back to the mini player under it, nor to a bottom tab focused before a swipe up opened it), or with the
// results for a word still in the box.
// Listening along, Leave stays under it on its own line. A computer or tablet (its side menu and bar stay
// beside Now playing) has no such button, and a change of shell with Now playing open follows.
// Real candidate assets, isolated responses: node tools/ui-np-empty-find.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'np-empty-find-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// An idle Linn zone; `along`: listening along with Anna there (presence.rs's GET /v1/presence)
const idle = { id: 'linn', name: 'Linn Klimax DS3', output: 'upnp:linn', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: null };
const anna = { key: 'k-anna', name: 'Anna', mine: true, you: false, hosting: false, zone: { id: 'linn', name: 'Linn Klimax DS3' }, your_zone: 'linn' };
const fixtures = (along) => ({
  '/zones': { body: [idle] }, '/zones/linn/queue': { body: [] },
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
  '/pubky/files/jobs': { body: { current: null, queued: [], last: null } },
  '/presence': { body: along ? [anna] : [] }, '/me/presence': { body: { visible: 'hidden' } }, '/presence/along': { body: idle },
});
// Opened as a person does: Home, then a press on the bar (the mini player on a phone) with nothing playing
const open = async (browser, width, { android = false, along = false, word = '' } = {}) => {
  const { context, page, state } = await fx.create(browser, width, { ...(width < 600 ? { mobile: true, touch: true } : {}), fixtures: fixtures(along) });
  // (as the node: a leave it answers ends your listening along, so the presence read leaving asks for
  // (#1163) says so. Run as the fixture's per-request hook, before it answers; as in ui-np-along-leave.js)
  state.delay = (v, m) => {
    const ok = !((state.fixtures['/presence/along'] || {}).status >= 400); const pr = state.fixtures['/presence'];
    if (v === '/presence/along' && m === 'DELETE' && ok && pr && Array.isArray(pr.body)) state.fixtures['/presence'] = { ...pr, body: pr.body.map((l) => (l.mine ? { ...l, mine: false } : l)) };
    return 0;
  };
  await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [idle] })); });
  await context.addInitScript((a) => { localStorage.setItem('pm.zone', 'linn'); if (a) window.pmDesktop = { platform: 'android', version: '0.0.0' }; }, android);
  await fx.go(page, '/');
  await page.waitForSelector('#np', { timeout: 8000 });
  if (along) await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
  // (a word left in the search box, as after a search and Back)
  if (word) await page.evaluate((w) => { document.querySelector('#search').value = w; }, word);
  await page.locator('#np').click();
  const idleOpen = await until(() => page.evaluate(() => !document.querySelector('#nowplaying').hidden && document.querySelector('#nowplaying').dataset.npidle === '1'));
  check(!!idleOpen, `${width}${android ? ' android' : ''}: the bar opens Now playing with nothing playing`);
  await sleep(300);
  return { context, page, state };
};

// The button as drawn: shown or not, its box, words, and where it sits (no overflow, under the words, Leave under it)
const look = (page) => page.evaluate(() => {
  const b = document.querySelector('#nowplaying #npfind');
  const shown = !!b && b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden';
  const r = b ? b.getBoundingClientRect() : null;
  const p = document.querySelector('#nowplaying .empty p');
  const l = document.querySelector('#nowplaying #npleave'); const lr = l ? l.getBoundingClientRect() : null;
  return { exists: !!b, shown, text: b ? b.textContent.trim() : '', primary: !!b && b.classList.contains('primary'), w: r ? r.width : 0, h: r ? r.height : 0,
    inside: !!r && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, under: !!r && !!p && r.top >= p.getBoundingClientRect().bottom,
    centred: !!r && Math.abs((r.left + r.right) / 2 - innerWidth / 2) <= 2,
    leave: lr && r ? { below: lr.top >= r.bottom, gap: lr.top - r.bottom, inside: lr.left >= 0 && lr.right <= innerWidth } : null,
    sw: document.documentElement.scrollWidth, iw: innerWidth };
});
const press = async (page, at) => { if (await page.locator('#nowplaying #npfind').count()) { await page.locator('#nowplaying #npfind').tap(); return true; } check(false, `${at}: there is a Search music button to press`); return false; };
const where = (page) => page.evaluate(() => ({ path: location.pathname, q: new URLSearchParams(location.search).get('q'), npOpen: !document.querySelector('#nowplaying').hidden,
  focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName), tab: (document.querySelector('.bnav[aria-current=page]') || {}).dataset || null,
  inert: [...document.querySelectorAll('.shell > .content, .shell > .bottomnav')].some((el) => el.inert) }));

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. A phone with nothing playing: one press to Search, the box focused for typing; Back goes home
    for (const width of [360, 412]) {
      const at = `phone ${width}, nothing playing`;
      const { context, page, state } = await open(browser, width);
      try {
        const l = await look(page);
        check(l.shown && l.text === 'Search music' && l.primary, `${at}: "Search music" shows (${JSON.stringify({ shown: l.shown, text: l.text, primary: l.primary })})`);
        check(l.h >= 44 && l.w >= 44, `${at}: it is at least 44 × 44 px (${l.w.toFixed(0)} × ${l.h.toFixed(1)})`);
        check(l.inside && l.under && l.centred, `${at}: it sits on the screen under the words, centred (inside ${l.inside}, under ${l.under}, centred ${l.centred})`);
        check(l.sw <= l.iw, `${at}: nothing wider than the screen (${l.sw} <= ${l.iw})`);
        await page.screenshot({ path: path.join(SHOTS, `np-empty-find-${width}.png`) });
        if (!(await press(page, at))) continue;
        const there = await until(() => page.evaluate(() => location.pathname === '/search' && document.querySelector('#nowplaying').hidden && document.activeElement === document.querySelector('#search')), 3000);
        const w = await where(page);
        check(!!there, `${at}: a press closes Now playing and opens Search with the box focused (${JSON.stringify(w)})`);
        check(!!w.tab && w.tab.bnav === 'search' && !w.inert, `${at}: the Search tab is the current one and the page is not left inert (${JSON.stringify(w.tab)}, inert ${w.inert})`);
        await page.screenshot({ path: path.join(SHOTS, `np-empty-find-${width}-search.png`) });
        // (the same history as the Search tab: Now playing's own entry is gone, so Back is Home, not a closed layer)
        await page.goBack();
        const back = await until(() => page.evaluate(() => location.pathname === '/' && document.querySelector('#nowplaying').hidden), 3000);
        check(!!back, `${at}: Back from Search returns to Home (${JSON.stringify(await where(page))})`);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 2. A word still in the search box: the press shows its results, as the Search tab
    {
      const at = 'phone 360, a word in the box';
      const { context, page, state } = await open(browser, 360, { word: 'Sefa' });
      try {
        if (await press(page, at)) {
          const there = await until(() => page.evaluate(() => location.pathname === '/search' && new URLSearchParams(location.search).get('q') === 'Sefa'), 3000);
          check(!!there, `${at}: a press opens the results for "Sefa" (${JSON.stringify(await where(page))})`);
        }
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 3. The Android app: Search opens, but the box is not focused (its WebView opens no keyboard for a script's
    // focus). The focus goes to the Search page's heading ("Search", or the results' "Results for …" for a word
    // in the box), not back to the mini player Now playing was opened from (it is under the page, out of the way)
    for (const word of ['', 'Sefa']) {
      const at = `phone 412, Android app${word ? ', a word in the box' : ''}`;
      const { context, page, state } = await open(browser, 412, { android: true, word });
      try {
        const l = await look(page);
        check(l.shown && l.text === 'Search music', `${at}: "Search music" shows`);
        if (!word) await page.screenshot({ path: path.join(SHOTS, 'np-empty-find-412-android.png') });
        if (await press(page, at)) {
          const there = await until(() => page.evaluate(() => location.pathname === '/search' && document.querySelector('#nowplaying').hidden), 3000);
          const w = await where(page);
          check(!!there && w.focus !== 'search', `${at}: a press opens Search without focusing the box (${JSON.stringify(w)})`);
          const want = word ? `Results for “${word}”` : 'Discover';
          const head = await until(() => page.evaluate((t) => { const a = document.activeElement; return !!a && a.matches('#main h2, #main h3') && a.textContent.trim() === t; }, want), 3000);
          const f = await page.evaluate(() => { const a = document.activeElement; return { tag: a && a.tagName, id: a && a.id, text: a && a.textContent.trim().slice(0, 40), inNp: !!(a && a.closest('#np')) }; });
          check(!!head && !f.inNp, `${at}: the focus is on the Search page's heading "${want}", not on the mini player (${JSON.stringify(f)})`);
          await page.screenshot({ path: path.join(SHOTS, `np-empty-find-412-android-search${word ? '-word' : ''}.png`) });
          // (the heading took the focus only for this: it loses its tabindex once the focus moves on)
          await page.evaluate(() => document.activeElement.blur());
          const clean = await page.evaluate(() => [...document.querySelectorAll('#main h2, #main h3')].every((h) => !h.hasAttribute('tabindex')));
          check(clean, `${at}: once the focus moves on, the heading can't be focused by Tab or a click again`);
        }
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 3b. Not after another press: the Search tab pressed with Now playing closed keeps the focus on the tab
    {
      const at = 'phone 412, Android app, the Search tab';
      const { context, page, state } = await open(browser, 412, { android: true });
      try {
        await page.locator('#nowplaying #npclose').tap();
        await until(() => page.evaluate(() => document.querySelector('#nowplaying').hidden), 3000);
        await page.locator('.bnav[data-bnav=search]').tap();
        await until(() => page.evaluate(() => location.pathname === '/search'), 3000);
        await sleep(300);
        const f = await page.evaluate(() => { const a = document.activeElement; return { bnav: a && a.dataset ? a.dataset.bnav || null : null, tag: a && a.tagName }; });
        check(f.bnav === 'search' && f.tag !== 'INPUT', `${at}: the focus stays on the tab, the box not focused (${JSON.stringify(f)})`);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 3c. Now playing opened by a swipe up on the mini player (a swipe moves no focus) while a bottom tab had
    // the focus: closing gives the focus back to that tab, and Search music still moves it to the Search page's
    // heading, not leaving it on Home's tab under the Search page
    {
      const at = 'phone 412, Android app, opened by a swipe up with the Home tab focused';
      const { context, page, state } = await open(browser, 412, { android: true });
      try {
        await page.locator('#nowplaying #npclose').tap();
        await until(() => page.evaluate(() => document.querySelector('#nowplaying').hidden), 3000);
        const focusedTab = () => page.evaluate(() => (document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.bnav || null : null));
        const swipeUp = () => page.evaluate(() => {
          const b = document.querySelector('#np'); const r = b.getBoundingClientRect(); const x = r.left + r.width / 2; const y0 = r.top + r.height / 2;
          const el = document.elementFromPoint(x, y0) || b;
          const ev = (type, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y }));
          ev('pointerdown', y0); for (let i = 1; i <= 6; i++) ev('pointermove', y0 - (120 * i) / 6); ev('pointerup', y0 - 120);
        });
        const opened = () => until(() => page.evaluate(() => !document.querySelector('#nowplaying').hidden && document.querySelector('#nowplaying').dataset.npidle === '1'), 3000);
        await page.evaluate(() => document.querySelector('.bnav[data-bnav=home]').focus());
        const before = await focusedTab();
        await swipeUp();
        check(!!(await opened()) && before === 'home', `${at}: with the Home tab focused, the swipe opens Now playing (focus was on tab ${before})`);
        // (closing it gives the focus back to the Home tab: the case Search music has to move it from)
        await page.locator('#nowplaying #npclose').tap();
        await until(() => page.evaluate(() => document.querySelector('#nowplaying').hidden), 3000);
        const closedOn = await focusedTab();
        check(closedOn === 'home', `${at}: Close gives the focus back to the Home tab (${closedOn})`);
        await swipeUp();
        check(!!(await opened()), `${at}: a second swipe opens Now playing again`);
        await sleep(300);
        if (await press(page, at)) {
          const there = await until(() => page.evaluate(() => location.pathname === '/search' && document.querySelector('#nowplaying').hidden), 3000);
          const head = await until(() => page.evaluate(() => { const a = document.activeElement; return !!a && a.matches('#main h2, #main h3') && a.textContent.trim() === 'Discover'; }), 3000);
          const f = await page.evaluate(() => { const a = document.activeElement; return { tag: a && a.tagName, bnav: a && a.dataset ? a.dataset.bnav || null : null, text: a && a.textContent.trim().slice(0, 40) }; });
          check(!!there && !!head && f.bnav !== 'home', `${at}: a press opens Search with the focus on its heading "Discover", not on the Home tab (${JSON.stringify(f)})`);
        }
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 4. Listening along: Search music first, Leave under it on its own line, both on the screen
    for (const width of [360, 412]) {
      const at = `phone ${width}, listening along`;
      const { context, page, state } = await open(browser, width, { along: true });
      try {
        const leaveShown = await until(() => page.isVisible('#nowplaying #npleave'), 3000);
        const l = await look(page);
        check(!!leaveShown && l.shown, `${at}: Search music and Leave both show (find ${l.shown}, leave ${!!leaveShown})`);
        check(!!l.leave && l.leave.below && l.leave.gap >= 8 && l.leave.inside, `${at}: Leave sits under Search music, apart, on the screen (${JSON.stringify(l.leave)})`);
        check(l.sw <= l.iw, `${at}: nothing wider than the screen (${l.sw} <= ${l.iw})`);
        await page.screenshot({ path: path.join(SHOTS, `np-empty-find-${width}-along.png`) });
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 5. A computer or tablet: no button (its side menu and bar are beside Now playing)
    for (const width of [768, 1280]) {
      const at = `${width} px, nothing playing`;
      const { context, page, state } = await open(browser, width);
      try {
        const l = await look(page);
        check(!l.exists, `${at}: no Search music button (${JSON.stringify({ exists: l.exists })})`);
        await page.screenshot({ path: path.join(SHOTS, `np-empty-find-${width}.png`) });
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 6. The shell changing with it open (a phone turned, a window resized): the button follows
    {
      const at = '412 → 800 → 412 px, Now playing open';
      const { context, page, state } = await open(browser, 412);
      try {
        const a = (await look(page)).shown;
        await page.setViewportSize({ width: 800, height: 900 });
        const gone = await until(() => page.evaluate(() => document.documentElement.dataset.shell !== 'phone' && !document.querySelector('#nowplaying #npfind')), 3000);
        await page.setViewportSize({ width: 412, height: 900 });
        const back = await until(() => page.evaluate(() => document.documentElement.dataset.shell === 'phone' && !!document.querySelector('#nowplaying #npfind')), 3000);
        check(a && !!gone && !!back, `${at}: shown on the phone, gone at 800, shown again at 412 (${a}, ${!!gone}, ${!!back})`);
        // (the button drawn again works, here by keyboard: focused, then Enter)
        if (back) {
          await page.locator('#nowplaying #npfind').focus();
          await page.keyboard.press('Enter');
          const there = await until(() => page.evaluate(() => location.pathname === '/search' && document.querySelector('#nowplaying').hidden && document.activeElement === document.querySelector('#search')), 3000);
          check(!!there, `${at}: Enter on the button drawn again opens Search with the box focused (${JSON.stringify(await where(page))})`);
        }
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
    // 7. Listening along ending with it open (Leave goes, the view is drawn again): the button drawn again works
    {
      const at = 'phone 360, listening along, Leave pressed';
      const { context, page, state } = await open(browser, 360, { along: true });
      try {
        await until(() => page.isVisible('#nowplaying #npleave'), 3000);
        // (the presence read that leaving asks for (#1163), answered: a GET /presence once the DELETE was sent)
        const left = () => state.hits.find((h) => h.v === '/presence/along' && h.m === 'DELETE');
        const readBack = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/presence' && !!left(), { timeout: 8000 }).then(() => true, () => false);
        // (Home's Listening now under Now playing: its "Listening along" mark is drawn from that read alone)
        const marked = () => page.evaluate(() => !!document.querySelector('#h-listening .pill.ok'));
        const markBefore = await until(marked, 3000);
        await page.locator('#nowplaying #npleave').tap();
        const redrawn = await until(() => page.evaluate(() => !document.querySelector('#nowplaying #npleave') && !!document.querySelector('#nowplaying #npfind')), 5000);
        check(!!redrawn, `${at}: Leave goes and Search music stays`);
        // (once that read has come back, Leave stays gone and the button stays)
        const answered = await readBack;
        const d = left(); const after = !!d && state.hits.some((h) => h.v === '/presence' && h.m === 'GET' && h.at >= d.at);
        check(answered && after, `${at}: the presence is read again after the leave, and answered (DELETE ${!!d}, GET /presence after it ${after}, answered ${answered})`);
        const applied = await until(async () => !(await marked()), 3000);
        check(!!markBefore && !!applied, `${at}: that read is applied: Home's "Listening along" mark goes (there before ${!!markBefore}, gone ${!!applied})`);
        const settled = await page.evaluate(() => !document.querySelector('#nowplaying #npleave') && !!document.querySelector('#nowplaying #npfind'));
        check(settled, `${at}: after that read Leave is still gone and Search music still there`);
        if (redrawn && (await press(page, at))) {
          const there = await until(() => page.evaluate(() => location.pathname === '/search' && document.querySelector('#nowplaying').hidden), 3000);
          check(!!there, `${at}: a press on the button drawn again opens Search (${JSON.stringify(await where(page))})`);
        }
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' ; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
