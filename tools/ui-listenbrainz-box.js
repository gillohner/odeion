// Settings › My accounts › ListenBrainz: what its buttons leave behind.
// Connect, Bring my listens here and Disconnect draw the box again when they are done. The pressed
// button went with the old drawing, so the focus fell to the page (Tab started at the top again).
// Now (holdFocus, 21-setup-nav-render.js):
//   * Connect by keyboard: once connected, the focus is on the box (no ring), and Tab goes on to
//     "Send what I play";
//   * Connect with a token the node refuses: the focus is back on Connect;
//   * Bring my listens here by keyboard: the focus is on the new Bring my listens here;
//   * Disconnect by keyboard: the focus is on the box, and Tab goes on into it;
//   * a click elsewhere during a slow Connect leaves the focus alone (desktop widths).
// And two reads of the box at once draw only the newest answer: Bring my listens here, then
// Disconnect before its read of the box has answered. Before, the older read (still connected)
// answered last and drew "Connected" with Disconnect again, though the node had disconnected.
// When Disconnect's own read is the one overtaken, the focus waits for the newest drawing.
// Settings drawn again in place while Connect or Disconnect waits (here the 2 s follow of the first
// Pubky sync; also a scan ending, Save, an output change): the new drawing's read answers first with
// the old state, then the press's own read draws into the new box. Before, that read was for the old
// box, which was gone, so the box showed Connect though connected (or Connected after Disconnect)
// until Settings was opened again. By keyboard, the focus then goes on in the new box. And Settings
// left during Connect: nothing is read or drawn for the box that was left, no error toast.
// Real candidate assets on the fixture origin (tools/ui-fixture.js), at 1280, 1024, 768 and 360 px.
//   node tools/ui-listenbrainz-box.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'listenbrainz-box-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

// Where the focus is: the box, a control in it (by id or name), or something else
const focusNow = (page) => page.evaluate(() => {
  const a = document.activeElement;
  if (!a || a === document.body) return 'body';
  if (a.id === 'lbbody') return 'box';
  const box = document.getElementById('lbbody');
  if (box && box.contains(a)) return a.id ? `#${a.id}` : a.name ? `[name=${a.name}]` : a.tagName.toLowerCase();
  return `outside ${a.tagName.toLowerCase()}${a.id ? '#' + a.id : ''}`;
});
const boxNow = (page) => page.evaluate(() => {
  const b = document.getElementById('lbbody'); if (!b) return null;
  return { form: !!b.querySelector('#lbform'), connected: !!b.querySelector('.pill.ok.account'), out: !!b.querySelector('#lbout'), text: b.textContent.replace(/\s+/g, ' ').trim().slice(0, 80) };
});

(async () => {
  const browser = await chromium.launch();
  for (const width of [1280, 1024, 768, 360]) {
    const at = `${width}px`; const phone = width < 600;
    const { page, context } = await fx.create(browser, width, phone ? { mobile: true } : {});
    // The node's ListenBrainz answers: each GET answers what was true when it was asked, after the
    // next wait in getWaits (none: at once)
    // (gate: a promise PUT and DELETE wait for; syncing: GET /pubky says the first sync runs)
    const lb = { connected: false, refuse: false, putWait: 0, importWait: 0, getWaits: [], gets: 0, gate: null, syncing: false };
    await context.route(/\/v1\/pubky(\?.*)?$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: null, ...(lb.syncing ? { sync: { running: true } } : {}) }) }));
    await context.route(/\/v1\/listenbrainz(\/.*)?(\?.*)?$/, async (r) => {
      const req = r.request(); const p = new URL(req.url()).pathname.slice(3); const m = req.method();
      const answer = (body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (p === '/listenbrainz' && m === 'GET') {
        lb.gets++; const now = lb.connected ? { connected: true, user: 'gil', submit: true, pending: 0 } : { connected: false };
        const wait = lb.getWaits.shift() || 0; if (wait) await sleep(wait);
        return answer(now);
      }
      if (p === '/listenbrainz' && (m === 'PUT' || m === 'DELETE')) { const g = lb.gate; if (g) await g; }
      if (p === '/listenbrainz' && m === 'PUT') {
        if (lb.putWait) await sleep(lb.putWait);
        if (lb.refuse) return answer({ error: 'ListenBrainz did not take that token' }, 400);
        lb.connected = true; return answer({});
      }
      if (p === '/listenbrainz' && m === 'DELETE') { lb.connected = false; return answer({}); }
      if (p === '/listenbrainz/import') { if (lb.importWait) await sleep(lb.importWait); return answer({ imported: 3, skipped: 0 }); }
      if (p === '/listenbrainz/playlists') return answer([]);
      return answer({ error: 'not here' }, 404);
    });
    const open = async (connected) => {
      lb.connected = connected; lb.getWaits = []; lb.refuse = false; lb.putWait = 0; lb.importWait = 0;
      await fx.go(page, '/settings/accounts');
      return until(async () => { const b = await boxNow(page); return b && (connected ? b.out : b.form) ? b : null; });
    };
    const settled = async (what) => { await until(async () => what(await boxNow(page))); await sleep(200); };

    // Connect by keyboard: the focus is on the box, Tab goes on to the switch
    try {
      await open(false);
      lb.putWait = 300;
      await page.fill('#lbform input[name=token]', 'a-token');
      await page.focus('#lbconnect'); await page.keyboard.press('Enter');
      await settled((b) => b && b.connected);
      let f = await focusNow(page);
      check(f === 'box', `${at} Connect: once connected, the focus is on the box (${f})`);
      const ring = await page.evaluate(() => { const b = document.getElementById('lbbody'); return `${document.activeElement === b} ${b.matches(':focus-visible')} ${getComputedStyle(b).outlineStyle}`; });
      check(/^true .* none$/.test(ring), `${at} Connect: the box has the focus and draws no focus ring (${ring})`);
      await page.keyboard.press('Tab'); f = await focusNow(page);
      check(f === '#lbsubmit', `${at} Connect: Tab goes on to Send what I play (${f})`);
      await page.screenshot({ path: path.join(SHOTS, `connected-${width}.png`) });
    } catch (e) { check(false, `${at} Connect: ${String(e.message).split('\n')[0]}`); }

    // Connect refused: the focus is back on Connect, which can be pressed again
    try {
      await open(false);
      lb.refuse = true; lb.putWait = 300;
      await page.fill('#lbform input[name=token]', 'a-wrong-token');
      await page.focus('#lbconnect'); await page.keyboard.press('Enter');
      await until(async () => page.evaluate(() => { const b = document.getElementById('lbconnect'); return b && !b.disabled; }), 3000);
      await sleep(200);
      const f = await focusNow(page);
      check(f === '#lbconnect', `${at} Connect refused: the focus is on Connect again (${f})`);
    } catch (e) { check(false, `${at} Connect refused: ${String(e.message).split('\n')[0]}`); }

    // A click elsewhere during a slow Connect (the sidebar's empty foot, which takes no focus) leaves
    // the focus where the click put it
    if (!phone) {
      try {
        await open(false);
        lb.putWait = 700;
        await page.fill('#lbform input[name=token]', 'a-token');
        await page.focus('#lbconnect'); await page.keyboard.press('Enter');
        await sleep(150); await page.mouse.click(20, 400);
        await settled((b) => b && b.connected);
        const f = await focusNow(page);
        check(f === 'body', `${at} a click during Connect: the focus is left on the body (${f})`);
      } catch (e) { check(false, `${at} a click during Connect: ${String(e.message).split('\n')[0]}`); }
    }

    // Bring my listens here by keyboard: the focus is on the new Bring my listens here
    try {
      await open(true);
      lb.importWait = 300;
      const g0 = lb.gets;
      await page.focus('#lbimport'); await page.keyboard.press('Enter');
      await until(async () => lb.gets > g0);
      await until(async () => page.evaluate(() => { const b = document.getElementById('lbimport'); return b && !b.disabled; }));
      await sleep(200);
      const f = await focusNow(page);
      check(f === '#lbimport', `${at} Bring my listens here: the focus is on Bring my listens here again (${f})`);
      const on = await page.evaluate(() => !document.getElementById('lbimport').disabled);
      check(on, `${at} Bring my listens here: it can be pressed again`);
    } catch (e) { check(false, `${at} Bring my listens here: ${String(e.message).split('\n')[0]}`); }

    // Disconnect by keyboard: the focus is on the box, Tab goes on into it
    try {
      await open(true);
      await page.focus('#lbout'); await page.keyboard.press('Enter');
      await settled((b) => b && b.form);
      let f = await focusNow(page);
      check(f === 'box', `${at} Disconnect: the focus is on the box (${f})`);
      await page.keyboard.press('Tab'); f = await focusNow(page);
      check(f !== 'body' && !f.startsWith('outside'), `${at} Disconnect: Tab goes on into the box (${f})`);
      await page.screenshot({ path: path.join(SHOTS, `disconnected-${width}.png`) });
    } catch (e) { check(false, `${at} Disconnect: ${String(e.message).split('\n')[0]}`); }

    // Bring my listens here, then Disconnect while the read after it still waits: the box ends
    // disconnected (the older read, still connected, draws nothing)
    try {
      await open(true);
      const g0 = lb.gets;
      lb.getWaits = [900];
      await page.click('#lbimport');
      await until(async () => lb.gets > g0); // (its read of the box is out, and waits)
      await page.click('#lbout');
      await until(async () => lb.gets > g0 + 1);
      await sleep(1300);
      const b = await boxNow(page);
      check(!!b && b.form && !b.connected && !b.out, `${at} Bring my listens here, then Disconnect: the box ends disconnected (${JSON.stringify(b)})`);
      await page.screenshot({ path: path.join(SHOTS, `race-${width}.png`) });
    } catch (e) { check(false, `${at} Bring my listens here, then Disconnect: ${String(e.message).split('\n')[0]}`); }

    // Bring my listens here, then Disconnect by keyboard before the import has answered: the
    // import's read of the box starts after Disconnect's and answers last. Disconnect's read draws
    // nothing; the focus goes to the box once the import's read has drawn it (it was left on the
    // old Disconnect, then fell to the page)
    try {
      await open(true);
      lb.importWait = 300; lb.getWaits = [600, 800];
      const g0 = lb.gets;
      await page.focus('#lbimport'); await page.keyboard.press('Enter');
      await page.focus('#lbout'); await page.keyboard.press('Enter');
      await until(async () => lb.gets > g0 + 1);
      await settled((b) => b && b.form);
      const b = await boxNow(page); const f = await focusNow(page);
      check(!!b && b.form && !b.connected, `${at} Disconnect during an import: the box ends disconnected (${JSON.stringify(b)})`);
      check(f === 'box', `${at} Disconnect during an import: the focus is on the box once it is drawn (${f})`);
    } catch (e) { check(false, `${at} Disconnect during an import: ${String(e.message).split('\n')[0]}`); }

    // Connect or Disconnect held while Settings is drawn again in place (the first Pubky sync's 2 s
    // follow; with a token typed that waits, so a switch on another page of Settings is pressed), the new drawing's read answering the old state first; then the press answers
    const acrossRedraw = async (connected, press) => {
      lb.syncing = connected; await open(connected); lb.syncing = false; // (one follow: the next drawing hears the sync is done)
      let release = () => {}; lb.gate = new Promise((r) => { release = r; });
      try {
        await page.evaluate(() => { document.getElementById('lbbody').dataset.old = ''; });
        const g0 = lb.gets;
        await press();
        if (!connected) await page.evaluate(() => document.getElementById('firststeps').click());
        const redrawn = await until(async () => lb.gets > g0 && page.evaluate(() => { const x = document.getElementById('lbbody'); return !!x && !('old' in x.dataset) && !x.querySelector('.skeleton'); }), 6000);
        const between = await boxNow(page);
        return { redrawn: !!redrawn, between };
      } finally { lb.gate = null; release(); }
    };
    try {
      const { redrawn, between } = await acrossRedraw(false, async () => { await page.fill('#lbform input[name=token]', 'a-token'); await page.focus('#lbconnect'); await page.keyboard.press('Enter'); });
      check(redrawn && !!between && between.form, `${at} Connect across a redraw: (the case) Settings was drawn again while Connect waited, and its box read "not connected" (${redrawn} ${JSON.stringify(between)})`);
      await settled((b) => b && b.connected);
      const b = await boxNow(page);
      check(!!b && b.connected && b.out && !b.form, `${at} Connect across a redraw: the box ends connected (${JSON.stringify(b)})`);
      const f = await focusNow(page);
      check(f === 'box', `${at} Connect across a redraw: the focus is on the new box (${f})`);
      await page.screenshot({ path: path.join(SHOTS, `connect-redraw-${width}.png`) });
    } catch (e) { check(false, `${at} Connect across a redraw: ${String(e.message).split('\n')[0]}`); }
    try {
      const { redrawn, between } = await acrossRedraw(true, async () => { await page.focus('#lbout'); await page.keyboard.press('Enter'); });
      check(redrawn && !!between && between.out, `${at} Disconnect across a redraw: (the case) Settings was drawn again while Disconnect waited, and its box read "connected" (${redrawn} ${JSON.stringify(between)})`);
      await settled((b) => b && b.form);
      const b = await boxNow(page);
      check(!!b && b.form && !b.connected && !b.out, `${at} Disconnect across a redraw: the box ends disconnected (${JSON.stringify(b)})`);
      const f = await focusNow(page);
      check(f === 'box', `${at} Disconnect across a redraw: the focus is on the new box (${f})`);
    } catch (e) { check(false, `${at} Disconnect across a redraw: ${String(e.message).split('\n')[0]}`); }

    // Settings left while Connect waits: the queue shows, nothing is drawn into the box that was left,
    // and there is no error toast
    let release = () => {};
    try {
      await open(false);
      await page.evaluate(() => {
        window.__redToasts = [];
        const t = document.getElementById('toast');
        new MutationObserver(() => { if (t.getAttribute('role') === 'alert' && t.textContent) window.__redToasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
      });
      lb.gate = new Promise((r) => { release = r; });
      const g0 = lb.gets;
      await page.fill('#lbform input[name=token]', 'a-token');
      await page.focus('#lbconnect'); await page.keyboard.press('Enter');
      await page.evaluate(() => { window.__oldBox = document.getElementById('lbbody'); history.pushState(null, '', '/queue'); dispatchEvent(new PopStateEvent('popstate')); });
      await until(async () => page.evaluate(() => !document.getElementById('lbbody')));
      lb.gate = null; release();
      await sleep(800);
      const after = await page.evaluate(() => ({ path: location.pathname, box: !!document.getElementById('lbbody'), red: window.__redToasts, drawn: !!window.__oldBox.querySelector('#lbsubmit, #lbimport') }));
      check(after.path === '/queue' && !after.box, `${at} Settings left during Connect: the queue shows (${after.path}, box ${after.box})`);
      check(after.red.length === 0, `${at} Settings left during Connect: no error toast (${JSON.stringify(after.red)})`);
      check(!after.drawn && lb.gets === g0, `${at} Settings left during Connect: nothing is read or drawn for the box that was left (drawn ${after.drawn}, reads ${lb.gets - g0})`);
    } catch (e) { check(false, `${at} Settings left during Connect: ${String(e.message).split('\n')[0]}`); lb.gate = null; release(); }

    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
