// Home's Get started buttons that open a Settings tab at a control do it once, on that press:
// "Restore it from a backup" (Settings › Backup, the focus on its file picker), "Create account here"
// (Settings › Accounts, starts the Pubky Ring sign-up) and "Use an existing homeserver" / "Sign in"
// (starts the Pubky Ring sign-in). Before, the press left a note that only the
// control's own draw cleared, so going Back before Settings drew (a slow node) kept it: a later visit
// to Settings › Accounts started a sign-up or sign-in no one asked for, and a later Settings › Backup
// jumped to its file picker. A note also fired on whichever Settings tab drew next (the controls of
// every tab are in the page), so Back to another tab started the sign-in there, out of sight.
// The note is for the navigation the press started: a draw of it that failed still does it on its Try
// again. Restore shows the file picker (the Backup card's last block) above the bottom bars on a short
// phone (740 px tall), not only the card's top.
// Checks at 360x740, 360x740 in the Android app, 412x740 and 1280x900 px; no page errors.
//   node tools/ui-settings-jump-once.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'settings-jump-once-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const steps = (ids) => ({ show: true, hidden: false, steps: ids.map((id) => ({ id, done: false, optional: id !== 'play' && id !== 'music' })) });
const hsHere = { configured: true, reachable: true, public_key: 'fixturekey', users: 0 };
const noHs = { configured: false, reachable: false };
const signUp = '/homeserver/bundled/owner-signup';
const ring = { url: 'pubkyauth:///?relay=https://relay.example&secret=fixture', qr_svg: '<svg width="8" height="8"></svg>' };
// The fixture answers both Pubky Ring starts with a link (GET /pubky/login keeps saying "waiting")
const FIX = (hs, stepIds = ['music', 'play', 'pubky'], doneIds = []) => ({
  '/me/first-steps': { body: { show: true, hidden: false, steps: stepIds.map((id) => ({ id, done: doneIds.includes(id), optional: id !== 'play' && id !== 'music' })) } },
  '/homeserver/bundled': { body: hs },
  [signUp]: { body: ring },
  '/pubky/login': { body: { ...ring, status: 'waiting' } },
});
const posts = (state, v) => state.hits.filter((h) => h.v === v && h.m === 'POST').length;
const press = async (page, phone, sel) => { await page.waitForSelector(sel, { timeout: 15000 }); if (phone) await page.tap(sel); else await page.click(sel); };
async function qrGapCheck(page, boxSel) {
  await page.evaluate(() => {
    const all = [document.documentElement, ...document.querySelectorAll('body, body *')];
    all.forEach((e) => { e.dataset.origFs = e.style.fontSize; });
    const fs = all.map((e) => parseFloat(getComputedStyle(e).fontSize));
    all.forEach((e, i) => { e.style.fontSize = `${fs[i] * 2}px`; });
  });
  const qr = await page.evaluate((sel) => {
    const boxEl = document.querySelector(sel);
    const actions = boxEl && boxEl.querySelector('.actions');
    if (actions) actions.scrollIntoView({ block: 'center', behavior: 'instant' });
    const btns = boxEl ? [...boxEl.querySelectorAll(':is(a.btn, button.btn)')] : [];
    const box = boxEl ? boxEl.getBoundingClientRect() : null;
    const rects = btns.map((b) => {
      const r = b.getBoundingClientRect();
      return { text: b.textContent.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom, h: Math.round(r.height * 10) / 10, inBox: !!box && r.left >= box.left - 1 && r.right <= box.right + 1 };
    });
    const [a, c] = rects;
    const gap = a && c ? (c.top >= a.bottom - 1 ? c.top - a.bottom : c.left - a.right) : 0;
    const midHit = a && c && c.top >= a.bottom - 1 ? document.elementFromPoint(a.left + 12, (a.bottom + c.top) / 2) : null;
    const stealsGap = !!midHit && btns.some((b) => b === midHit || b.contains(midHit));
    return { hasActions: !!actions, rects, gap: Math.round(gap * 10) / 10, stealsGap, over: document.documentElement.scrollWidth - innerWidth };
  }, boxSel);
  await page.evaluate(() => { document.querySelectorAll('[data-orig-fs]').forEach((e) => { e.style.fontSize = e.dataset.origFs; delete e.dataset.origFs; }); });
  return qr;
}
const where = (page) => page.evaluate(() => {
  const a = document.activeElement; const tab = document.querySelector('.set-panel:not([hidden])');
  const card = document.querySelector('#backupcard');
  return { path: location.pathname, focus: a ? (a.id ? `#${a.id}` : a.tagName) : null, tab: tab && tab.dataset.panel, card: card ? Math.round(card.getBoundingClientRect().top) : null };
});
// The file picker's button in sight: inside the page's scroll area and above the bottom bars and mini player
const picker = (page) => page.evaluate(() => {
  const l = document.querySelector('#rsfile') && document.querySelector('#rsfile').closest('label'); if (!l) return null;
  const r = l.getBoundingClientRect(); const m = document.querySelector('#main, .main').getBoundingClientRect();
  const bars = [...document.querySelectorAll('.bottomnav, .player, .mini, #player')].filter((e) => e.getClientRects().length && getComputedStyle(e).position !== 'static' || e.matches('.bottomnav')).map((e) => e.getBoundingClientRect()).filter((b) => b.height > 0 && b.top > m.top + 100);
  const floor = Math.min(m.bottom, innerHeight, ...bars.map((b) => b.top));
  return { top: Math.round(r.top), bottom: Math.round(r.bottom), floor: Math.round(floor), seen: r.height > 0 && r.top >= m.top && r.bottom <= floor };
});

(async () => {
  const browser = await chromium.launch();
  for (const [width, android] of [[360, false], [360, true], [412, false], [1280, false]]) {
    const tag = `${width}${android ? '-android' : ''}`;
    const phone = width < 600;
    for (const [what, hs, doneIds, btn, tab, v] of [
      ['Create account here', hsHere, ['music', 'play'], '#setupcreate', 'accounts', signUp],
      ['Use an existing homeserver', hsHere, ['music', 'play'], '#setupsignin', 'accounts', '/pubky/login'],
      ['Sign in', noHs, ['music', 'play'], '#setupsignin', 'accounts', '/pubky/login'],
      ['Restore it from a backup', noHs, [], '#setuprestore', 'node', null],
    ]) {
      const wantPath = btn === '#setuprestore' ? '/settings/backup' : `/settings/${tab}`;
      const at = `${tag} ${what}`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, tracks: doneIds.includes('music') ? undefined : [], albums: doneIds.includes('music') ? undefined : [], fixtures: FIX(hs, ['music', 'play', 'pubky'], doneIds) });
      if (phone) await page.setViewportSize({ width, height: 740 }); // (a common phone, shorter than the fixture's 900)
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
      // The draw the press is for: still does what the press asked
      const done = async () => {
        if (v) { await page.waitForFunction(() => !!document.querySelector('#pkurl .qrbox'), null, { timeout: 15000 }).catch(() => {}); return posts(state, v); }
        await page.waitForSelector('#rsfile', { state: 'attached', timeout: 15000 }); await page.waitForTimeout(400); return (await where(page)).focus === '#rsfile' ? 1 : 0;
      };
      try {
        // 1. The press itself
        await fx.go(page, '/');
        await press(page, phone, btn);
        await page.waitForFunction((p) => location.pathname === p, wantPath);
        check(await done() === 1, `${at}: the press opens Settings › ${tab} and ${v ? `starts Pubky Ring (one POST ${v})` : 'puts the focus on Choose a backup file'}`);
        if (v && phone) {
          const qr = await qrGapCheck(page, '#pkurl .qrbox');
          check(qr.hasActions && qr.over <= 0 && qr.gap >= 7.5 && !qr.stealsGap && qr.rects.length >= 2 && qr.rects.every((b) => b.h >= 44 && b.inBox), `${at}: Pubky Ring QR buttons wrap inside .actions with >= 8 px clear gap at 200% text (${JSON.stringify(qr)})`);
        }
        if (!v) {
          const w = await where(page); const k = await picker(page);
          check(!!k && k.seen, `${at}: Choose a backup file is in sight, above the bottom bars (${k && `${k.top}-${k.bottom}, visible to ${k.floor}`})`);
          if (!phone) check(w.card !== null && w.card >= 0 && w.card < 400, `${at}: the Restore card is in view (${w.card})`);
        }
        await page.screenshot({ path: path.join(SHOTS, `${tag}-${btn.slice(1)}${hs === hsHere ? '-hs' : ''}-press.png`) });
        // 1b. The press's draw failed (the node didn't answer): its Try again still does what the press asked
        await fx.go(page, '/');
        const b0 = v ? posts(state, v) : 0;
        await page.waitForSelector(btn, { timeout: 15000 }); // (Home's Get started reads /info too)
        state.fixtures['/info'] = { body: { error: 'fixture: no answer' }, status: 500 };
        await press(page, phone, btn);
        await page.waitForFunction((p) => location.pathname === p, wantPath);
        await page.waitForSelector('#navretry', { timeout: 15000 });
        const none = v ? posts(state, v) - b0 : ((await where(page)).focus === '#rsfile' ? 1 : 0);
        delete state.fixtures['/info'];
        if (phone) await page.tap('#navretry'); else await page.click('#navretry');
        if (v) { await page.waitForFunction(() => !!document.querySelector('#pkurl .qrbox'), null, { timeout: 15000 }).catch(() => {}); }
        else { await page.waitForSelector('#rsfile', { state: 'attached', timeout: 15000 }); await page.waitForTimeout(400); }
        const got = v ? posts(state, v) - b0 : ((await where(page)).focus === '#rsfile' ? 1 : 0);
        check(none === 0 && got === 1, `${at}: the press's draw failed, its Try again ${v ? `starts Pubky Ring (${got} POST ${v})` : `puts the focus on Choose a backup file (${(await where(page)).focus})`}`);
        // 2. Pressed, Back before the tab drew (a slow node), then the same tab again by Forward
        await fx.go(page, '/');
        const before = v ? posts(state, v) : 0;
        state.delay = (p) => (p === '/node/settings' ? 1500 : 0);
        await press(page, phone, btn);
        await page.waitForFunction((p) => location.pathname === p, wantPath);
        await page.goBack(); await page.waitForSelector(btn, { timeout: 15000 });
        await page.waitForTimeout(1800);
        state.delay = 0;
        await page.goForward();
        await page.waitForSelector(v ? '#pklogin' : '#rsfile', { state: 'attached', timeout: 15000 });
        await page.waitForTimeout(800);
        const f = await where(page);
        if (v) check(posts(state, v) === before, `${at}: left before it drew, a later Settings › ${tab} starts nothing by itself (${posts(state, v) - before} POST ${v})`);
        else check(f.focus !== '#rsfile', `${at}: left before it drew, a later Settings › ${tab} doesn't take the focus (${f.focus})`);
        // 3. Pressed, then Back to another Settings tab before it drew: that tab is not the one asked for
        {
          // (what the press does: Pubky Ring's POSTs so far; for Restore, the focus on the file picker now)
          const now = async () => (v ? posts(state, v) : ((await where(page)).focus === '#rsfile' ? 1 : 0));
          const did = v ? `POST ${v}` : 'focus on Choose a backup file';
          // (one page load: Settings › Display, Home from the bar, the press; Back twice lands on Settings › Display)
          await fx.go(page, '/settings/appearance');
          await page.waitForSelector('.set-panel:not([hidden])', { timeout: 15000 });
          await press(page, phone, phone ? '[data-bnav="home"]' : '.nav-item[data-view="home"]');
          await page.waitForFunction(() => location.pathname === '/');
          const b2 = await now();
          state.delay = (p) => (p === '/node/settings' ? 1500 : 0);
          await press(page, phone, btn);
          await page.waitForFunction((p) => location.pathname === p, wantPath);
          await page.goBack(); await page.waitForFunction(() => location.pathname === '/');
          await page.goBack(); await page.waitForFunction(() => location.pathname === '/settings/device');
          await page.waitForTimeout(2200);
          state.delay = 0;
          const t = await where(page);
          const n2 = await now();
          check(n2 === b2 && t.tab === 'device', `${at}: Back to Settings › This device before it drew does nothing there (${n2 - b2} ${did}, tab ${t.tab})`);
          const b3 = await now();
          // and the note is gone for good: Forward twice to the tab asked for does nothing by itself
          await page.goForward(); await page.waitForFunction(() => location.pathname === '/');
          await page.goForward(); await page.waitForFunction((p) => location.pathname === p, wantPath);
          await page.waitForSelector(v ? '#pklogin' : '#rsfile', { state: 'attached', timeout: 15000 }); await page.waitForTimeout(800);
          const n3 = await now();
          check(n3 === b3, `${at}: after that, Settings › ${tab} does nothing by itself (${n3 - b3} ${did})`);
        }
        // 4. The tab asked for drew without the control (this node is already signed in to Pubky), then
        //    drew again in the same navigation with it (a library scan ended): that draw starts nothing
        if (v) {
          const info = (scanning) => ({ body: { name: 'Fixture node', scanning, library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } });
          state.fixtures['/info'] = info(true);
          await fx.go(page, '/');
          await page.waitForSelector(btn, { timeout: 15000 });
          state.fixtures['/pubky'] = { body: { user: 'fixturekey' } };
          const b4 = posts(state, v);
          await press(page, phone, btn);
          await page.waitForFunction((p) => location.pathname === p, wantPath);
          await page.waitForSelector('#pkurl', { state: 'attached', timeout: 15000 });
          const without = await page.evaluate(() => !document.querySelector('#pklogin') && !document.querySelector('#pkhscreate'));
          delete state.fixtures['/pubky'];
          state.fixtures['/info'] = info(false);
          const drew = await page.waitForSelector('#pklogin', { state: 'attached', timeout: 8000 }).then(() => true).catch(() => false);
          await page.waitForTimeout(800);
          check(without && drew, `${at}: the tab drew without ${what === 'Create account here' ? 'Create account here' : 'Sign in'}, then with it at a scan's end (${without}, ${drew})`);
          check(posts(state, v) === b4, `${at}: that later draw starts nothing by itself (${posts(state, v) - b4} POST ${v})`);
          delete state.fixtures['/info'];
        }
        await page.screenshot({ path: path.join(SHOTS, `${tag}-${btn.slice(1)}${hs === hsHere ? '-hs' : ''}-later.png`) });
        check(!errors.length, `${at}: no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
      } catch (e) { check(false, `${at}: ${e.message}`); }
      await context.close();
    }
  }
  // Check inviteQr (.pa-qr .actions) under Settings › This node at 200 % text on a 360 px touch phone
  {
    const { context, page } = await fx.create(browser, 360, {
      mobile: true,
      touch: true,
      fixtures: {
        '/people': {
          body: {
            owner: null,
            homeserver: { configured: true, reachable: true, public_key: 'pkhs' },
            people: [],
            invites: [{ id: 'inv1', name: 'Alex', access: 'homeserver_music', token: 'tok1', created_at: 1700000000, url: 'pubkyauth://direct_signup?hs=pkhs&st=tok1' }],
          },
        },
      },
    });
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    try {
      await fx.go(page, '/settings/node');
      await page.locator('[data-fk="inv:inv1"]').click();
      await page.waitForSelector('.pa-qr .actions');
      const qr = await qrGapCheck(page, '.pa-qr');
      check(qr.hasActions && qr.over <= 0 && qr.gap >= 7.5 && !qr.stealsGap && qr.rects.length >= 2 && qr.rects.every((b) => b.h >= 44 && b.inBox), `360 node inviteQr: buttons wrap inside .actions with >= 8 px clear gap at 200% text (${JSON.stringify(qr)})`);
      check(!errors.length, `360 node inviteQr: no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
    } finally { await context.close(); }
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
