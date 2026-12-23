// Phone touch targets (>= 44 px) and narrow/zoomed fit on the Party guest page (party.html),
// Settings Copy-key buttons (.pkey .icon-btn.sm), Homeserver buttons (#hson, #hsoff,
// [data-hsconnect]), Settings chips, and wrapped Settings buttons at 320 px + 170% text zoom.
// Real candidate assets, isolated responses: node tools/ui-phone-party-settings-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-party-settings-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const K1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const K2 = 'ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u';
const PARTY_HTML = fs.readFileSync(path.join(process.argv[2] || path.join(__dirname, '..'), 'crates/pm-web/static/party.html'), 'utf8');
const APP_CSS = fs.readFileSync(path.join(process.argv[2] || path.join(__dirname, '..'), 'crates/pm-web/static/app.css'), 'utf8');

// How far anything is too wide: the page (against the layout's width: a phone's innerWidth grows with an
// overflow), its scroller and the lists and cards that cut off what sticks out
const wideScript = () => { window.tooWide = () => { const de = document.documentElement; const m = document.querySelector('main'); return Math.max(de.scrollWidth - de.clientWidth, ...[m, ...document.querySelectorAll('main .list, main .card, main .set-rows')].filter((e) => e && e.getClientRects().length).map((e) => e.scrollWidth - e.clientWidth)); }; };

async function openApp(browser, width, opts = {}) {
  const { context, page, state } = await fx.create(browser, width, {
    mobile: width < 600,
    touch: opts.touch !== undefined ? opts.touch : width < 600,
    role: opts.role || 'owner',
    fixtures: opts.fixtures || {},
  });
  await context.addInitScript(wideScript);
  if (opts.layoutPhone) await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
  await page.setViewportSize({ width, height: opts.height || 640 });
  return { context, page, state };
}

async function applyZoom(page, zoom) {
  if (zoom) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${zoom}%; text-size-adjust: ${zoom}%; }` });
}

const measureSelector = (sel) => {
  const el = document.querySelector(sel);
  if (!el || !el.getClientRects().length) return null;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const bf = getComputedStyle(el, '::before');
  const hasBf = bf.content && bf.content !== 'none' && bf.position === 'absolute';
  const bl = hasBf ? (parseFloat(bf.left) || 0) : 0;
  const br = hasBf ? (parseFloat(bf.right) || 0) : 0;
  const bt = hasBf ? (parseFloat(bf.top) || 0) : 0;
  const bb = hasBf ? (parseFloat(bf.bottom) || 0) : 0;
  const effW = r.width - Math.min(0, bl) - Math.min(0, br);
  const effH = r.height - Math.min(0, bt) - Math.min(0, bb);
  const hitMid = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const hitEdge = hasBf ? document.elementFromPoint(r.left + Math.max(bl / 2, -6), r.top + Math.max(bt / 2, -6)) : hitMid;
  return {
    w: +r.width.toFixed(1),
    h: +r.height.toFixed(1),
    effW: +effW.toFixed(1),
    effH: +effH.toFixed(1),
    selfMid: !!hitMid && (hitMid === el || el.contains(hitMid)),
    selfEdge: !!hitEdge && (hitEdge === el || el.contains(hitEdge)),
  };
};

// (the words' own height, to show that the enlarged text is on)
const textH = (page, sel) => page.evaluate((q) => { const r = document.createRange(); r.selectNodeContents(document.querySelector(q)); return Math.max(...[...r.getClientRects()].map((x) => x.height)); }, sel);

async function testParty(browser, label, width, opts = {}) {
  const phone = width < 600;
  const context = await browser.newContext({
    viewport: { width, height: 640 },
    hasTouch: phone,
    isMobile: phone,
    ...(phone ? { deviceScaleFactor: 2.625 } : {}),
  });
  let joinPosts = 0;
  let failJoin = true; let joinGo; const joinHold = new Promise((res) => { joinGo = res; });
  await context.route('**/*', async (r) => {
    const u = new URL(r.request().url());
    const p = u.pathname;
    if (u.origin !== fx.ORIGIN) return r.abort();
    if (p === '/party/abc123') return r.fulfill({ status: 200, contentType: 'text/html', body: PARTY_HTML });
    if (p === '/app.css') return r.fulfill({ status: 200, contentType: 'text/css', body: APP_CSS });
    if (p === '/v1/party/join') {
      joinPosts++;
      if (failJoin) {
        failJoin = false;
        await joinHold;
        return r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Pick a name first' }) });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ token: 'guest-tok' }) });
    }
    if (p === '/v1/party/guest') {
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          party: 'Friday Night Party With A Long Title',
          zone_name: 'Living Room',
          expires_at: 1800000000,
          you: 'Alex',
          adds_left: 4,
          waiting_left: 2,
          playing: { title: 'Journey Through Time', artist: 'Sefa, Dr. Peacock', cover: null },
          waiting: [{ title: 'Road Home', artist: 'Sefa', mine: true, by: 'Alex', cover: null }],
        }),
      });
    }
    if (p === '/v1/party/guest/search') {
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { track_id: 1, title: 'Very Long Song Title That Wraps Cleanly Next To Add On A Phone', artist: 'Long Artist Name', cover: null },
        ]),
      });
    }
    return r.fulfill({ status: 404, body: '{}' });
  });
  await context.addInitScript(wideScript);
  const page = await context.newPage();
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
  try {
    await fx.go(page, '/party/abc123');
    await page.waitForSelector('#join:not([hidden])');
    await applyZoom(page, opts.zoom);

    if (opts.zoom) { const h = await textH(page, '#joinform button[type="submit"]'); check(h >= 24, `${label} party: the text is enlarged (${h.toFixed(1)} px high)`); }

    // Inline error + double-tap guard on Join
    const joinBtn = page.locator('#joinform button[type="submit"]');
    const nameIn = page.locator('#name');
    const joinBoxes = await page.evaluate(() => {
      const b = (el) => { const r = el.getBoundingClientRect(); return { w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
      return { input: b(document.querySelector('#name')), btn: b(document.querySelector('#joinform button[type="submit"]')), ov: tooWide() };
    });
    if (phone && !opts.zoom) {
      check(joinBoxes.input.h >= 44 && joinBoxes.input.h <= 70, `${label} party join: #name is >= 44 px and compact (${joinBoxes.input.h})`);
      check(joinBoxes.btn.h >= 44 && joinBoxes.btn.w >= 44, `${label} party join: Join button is >= 44 px (${joinBoxes.btn.w}x${joinBoxes.btn.h})`);
    }
    check(joinBoxes.ov <= 0, `${label} party join: no horizontal overflow (${joinBoxes.ov})`);

    // Double click while first join is in flight
    await joinBtn.click();
    await joinBtn.evaluate((b) => { b.click(); b.form.requestSubmit(); });
    await page.waitForTimeout(50);
    joinGo();
    await page.waitForSelector('#joinmsg:not([hidden])');
    const joinErr = (await page.textContent('#joinmsg')).trim();
    check(dialogs.length === 0 && joinErr === 'Pick a name first', `${label} party join: inline error shown without alert() (${joinErr})`);
    check(joinPosts === 1, `${label} party join: in-flight double-tap sends once (${joinPosts})`);

    await nameIn.fill('Alex');
    await joinBtn.click();
    await page.waitForSelector('#party:not([hidden])');
    await page.waitForSelector('#playing .set-item');
    await page.fill('#q', 'song');
    await page.click('#searchform button[type="submit"]');
    await page.waitForSelector('[data-add]');

    const active = await page.evaluate(() => {
      const b = (el) => { const r = el.getBoundingClientRect(); return { w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1) }; };
      const title = document.querySelector('#results .set-item .name');
      return {
        ov: tooWide(),
        q: b(document.querySelector('#q')),
        search: b(document.querySelector('#searchform button[type="submit"]')),
        add: b(document.querySelector('[data-add]')),
        titleTruncated: title.scrollWidth > title.clientWidth + 1,
        titleText: title.textContent.trim(),
      };
    });
    if (phone) {
      if (!opts.zoom) {
        check(active.q.h >= 44, `${label} party active: #q is >= 44 px (${active.q.h})`);
        check(active.search.h >= 44 && active.search.w >= 44, `${label} party active: Search is >= 44 px (${active.search.w}x${active.search.h})`);
        check(active.add.h >= 44 && active.add.w >= 44, `${label} party active: Add is >= 44 px (${active.add.w}x${active.add.h})`);
      }
      check(!active.titleTruncated, `${label} party active: long result title wraps without truncation`);
    } else {
      check(active.add.h < 44, `${label} party desktop: Add stays compact (${active.add.h})`);
    }
    check(active.ov <= 0, `${label} party active: no horizontal overflow (${active.ov})`);
    if (label === '360') await page.screenshot({ path: path.join(SHOTS, 'party-360.png'), fullPage: true });
    if (label === '360') {
      // Stale token on load -> 410 ended: must show #ended and never start the 5 s poll interval
      const endedCtx = await browser.newContext({ viewport: { width, height: 640 }, hasTouch: phone, isMobile: phone });
      let guestHits = 0;
      await endedCtx.addInitScript(() => {
        localStorage.setItem('pm.party.ended1', 'stale-tok');
        window.__intervals = 0;
        const orig = window.setInterval;
        window.setInterval = (...a) => { window.__intervals++; return orig(...a); };
      });
      await endedCtx.route('**/*', async (r) => {
        const u = new URL(r.request().url());
        if (u.origin !== fx.ORIGIN) return r.abort();
        if (u.pathname === '/party/ended1') return r.fulfill({ status: 200, contentType: 'text/html', body: PARTY_HTML });
        if (u.pathname === '/app.css') return r.fulfill({ status: 200, contentType: 'text/css', body: APP_CSS });
        if (u.pathname === '/v1/party/guest') { guestHits++; return r.fulfill({ status: 410, contentType: 'application/json', body: JSON.stringify({ error: 'This party has ended' }) }); }
        return r.fulfill({ status: 404, body: '{}' });
      });
      const ep = await endedCtx.newPage();
      await fx.go(ep, '/party/ended1');
      await ep.waitForSelector('#ended:not([hidden])');
      const ivs = await ep.evaluate(() => window.__intervals);
      check(guestHits === 1 && ivs === 0, `${label} party ended on load: stops without starting poll interval (hits=${guestHits}, intervals=${ivs})`);
      await endedCtx.close();
    }
  } finally {
    await context.close();
  }
}

// The node doesn't answer, a failed search before a good one, and a song added twice
async function testPartyRecover(browser) {
  const context = await browser.newContext({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
  const cfg = { join: 'hang', search: 'fail', adds: 0, joins: 0 };
  let addGo; const addHold = new Promise((res) => { addGo = res; });
  let addGo2; const addHold2 = new Promise((res) => { addGo2 = res; });
  const view = { party: 'Friday', zone_name: 'Living Room', expires_at: 1800000000, you: 'Alex', adds_left: 4, waiting_left: 2, playing: null, waiting: [] };
  await context.route('**/*', async (r) => {
    const u = new URL(r.request().url()); const p = u.pathname;
    const js = (body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (u.origin !== fx.ORIGIN) return r.abort();
    if (p === '/party/abc123') return r.fulfill({ status: 200, contentType: 'text/html', body: PARTY_HTML });
    if (p === '/app.css') return r.fulfill({ status: 200, contentType: 'text/css', body: APP_CSS });
    if (p === '/v1/party/join') { cfg.joins++; return cfg.join === 'hang' ? undefined : cfg.join === 'fail' ? js({ error: 'Pick a name first' }, 400) : js({ token: 'guest-tok' }); }
    if (p === '/v1/party/guest') { cfg.polls = (cfg.polls || 0) + 1; return js(view); }
    if (p === '/v1/party/guest/queue') {
      if (cfg.addHang) return undefined;
      cfg.adds++;
      if (cfg.addFail) { await addHold2; return js({ error: 'Could not add song' }, 500); }
      await addHold;
      return js(view);
    }
    if (p === '/v1/party/guest/search') return cfg.search === 'hang' ? undefined : cfg.search === 'fail' ? js({ error: 'The library is busy' }, 500) : js([{ track_id: 1, title: 'Road Home', artist: 'Sefa', cover: null }]);
    return js({}, 404);
  });
  const page = await context.newPage();
  await page.clock.install();
  try {
    await fx.go(page, '/party/abc123');
    await page.waitForSelector('#join:not([hidden])');
    const join = page.locator('#joinform button[type="submit"]');
    await join.focus();
    await page.keyboard.press('Enter');
    check(await join.isDisabled(), 'party recover: Join is off while it waits');
    await page.clock.fastForward(16000);
    await page.waitForSelector('#joinmsg:not([hidden])', { timeout: 3000 }).catch(() => {});
    check(/didn’t answer\. Try again/.test(await page.textContent('#joinmsg')) && !(await join.isDisabled()), `party recover: a node that never answers gives Join back and says so (${await page.textContent('#joinmsg')})`);
    check(await page.evaluate(() => document.activeElement?.type === 'submit'), 'party recover: the keyboard is on Join again');
    // (a held Enter sends once, though Join has the keyboard again after each answer)
    cfg.join = 'fail'; cfg.joins = 0;
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => /name first/.test(document.querySelector('#joinmsg').textContent) && !document.querySelector('#joinform button').disabled && document.activeElement.type === 'submit');
    await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await page.waitForTimeout(150); await page.keyboard.up('Enter');
    check(cfg.joins === 1, `party recover: a held Enter on Join sends one (${cfg.joins})`);
    cfg.join = 'ok';
    await page.keyboard.press('Enter');
    await page.waitForSelector('#party:not([hidden])');
    await page.fill('#q', 'road');
    await page.press('#q', 'Enter');
    await page.waitForFunction(() => /busy/.test(document.querySelector('#msg').textContent));
    cfg.search = 'ok';
    await page.press('#q', 'Enter');
    await page.waitForSelector('[data-add]');
    check(await page.textContent('#msg') === 'You can add 4 more this hour.', `party recover: a good search takes the old error away (${await page.textContent('#msg')})`);
    await page.click('[data-add]');
    const polls = cfg.polls; await page.clock.fastForward(5000);
    for (let i = 0; i < 40 && cfg.polls === polls; i++) await page.waitForTimeout(50);
    await page.waitForTimeout(100);
    check(cfg.polls > polls && await page.locator('[data-add]').isDisabled(), 'party recover: Add stays off while it waits, also after a poll');
    addGo();
    await page.waitForFunction(() => document.querySelector('[data-add]').textContent === 'Added');
    await page.locator('[data-add]').click({ force: true, timeout: 1000 }).catch(() => {});
    await page.waitForTimeout(100);
    check(cfg.adds === 1 && await page.locator('[data-add]').isDisabled(), `party recover: Added is off, a second tap adds nothing (${cfg.adds})`);
    view.adds_left = 0; view.next_add_at = 1799990000;
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => /You can add another at/.test(document.querySelector('#msg').textContent));
    await page.press('#q', 'Enter');
    await page.waitForFunction(() => document.querySelector('[data-add]').textContent === 'Add');
    check(await page.locator('[data-add]').isDisabled(), 'party recover: with no adds left, Add is off in a new search at once');
    view.adds_left = 3; view.next_add_at = null; cfg.addHang = true;
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => !document.querySelector('[data-add]').disabled);
    await page.click('[data-add]');
    await page.clock.fastForward(16000);
    await page.waitForFunction(() => /Look under Coming up/.test(document.querySelector('#msg').textContent), null, { timeout: 3000 }).catch(() => {});
    check(/Look under Coming up/.test(await page.textContent('#msg')) && !(await page.locator('[data-add]').isDisabled()), `party recover: an Add with no answer comes back and says where to look (${await page.textContent('#msg')})`);
    cfg.addHang = false; cfg.addFail = true;
    await page.click('[data-add]');
    view.adds_left = 0; view.next_add_at = 1799990000; view.party = 'Friday late';
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => document.querySelector('#pname').textContent === 'Friday late'); // (the poll is drawn)
    // (from here only the test moves the time; pauseAt refuses a time the page's clock has passed)
    for (let i = 0, ok = false; i < 5 && !ok; i++) ok = await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000 * (i + 1))).then(() => true, () => false);
    addGo2();
    await page.waitForFunction(() => /Could not add song/.test(document.querySelector('#msg').textContent));
    check(await page.locator('[data-add]').isDisabled(), 'party recover: failed Add stays off when no adds are left');
    view.party = 'Friday'; await page.clock.fastForward(5000);
    await page.waitForFunction(() => document.querySelector('#pname').textContent === 'Friday');
    check(/Could not add song/.test(await page.textContent('#msg')), `party recover: a poll doesn't take the failed Add's words away (${await page.textContent('#msg')})`);
    await page.clock.fastForward(1500);
    await page.waitForFunction(() => /You can add another at/.test(document.querySelector('#msg').textContent), null, { timeout: 3000 }).catch(() => {});
    check(/You can add another at/.test(await page.textContent('#msg')), `party recover: they go after 6 s (${await page.textContent('#msg')})`);
    await page.clock.resume();
    cfg.addFail = false; view.adds_left = 4; view.next_add_at = null;
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => !document.querySelector('[data-add]').disabled);
    cfg.search = 'hang';
    await page.press('#q', 'Enter');
    check(await page.locator('#searchform button').isDisabled(), 'party recover: Search is off while it waits');
    await page.clock.fastForward(16000);
    await page.waitForFunction(() => !document.querySelector('#searchform button').disabled, null, { timeout: 3000 }).catch(() => {});
    check(!(await page.locator('#searchform button').isDisabled()) && /didn’t answer/.test(await page.textContent('#msg')), 'party recover: and comes back when no answer does');
  } finally { await context.close(); }
}

// First load after joining: times out after 15 s, says so, and still starts polling to recover
async function testPartyFirstLoadHang(browser) {
  const context = await browser.newContext({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
  let guestMode = 'hang'; let guestHits = 0;
  const view = { party: 'Friday', zone_name: 'Living Room', expires_at: 1800000000, you: 'Alex', adds_left: 4, waiting_left: 2, playing: null, waiting: [] };
  await context.route('**/*', async (r) => {
    const u = new URL(r.request().url()); const p = u.pathname;
    const js = (body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (u.origin !== fx.ORIGIN) return r.abort();
    if (p === '/party/abc123') return r.fulfill({ status: 200, contentType: 'text/html', body: PARTY_HTML });
    if (p === '/app.css') return r.fulfill({ status: 200, contentType: 'text/css', body: APP_CSS });
    if (p === '/v1/party/join') return js({ token: 'guest-tok' });
    if (p === '/v1/party/guest') { guestHits++; return guestMode === 'hang' ? undefined : js(view); }
    return js({}, 404);
  });
  const page = await context.newPage();
  await page.clock.install();
  try {
    await fx.go(page, '/party/abc123');
    await page.waitForSelector('#join:not([hidden])');
    await page.fill('#name', 'Alex');
    await page.click('#joinform button[type="submit"]');
    await page.waitForSelector('#party:not([hidden])');
    await page.clock.fastForward(16000);
    await page.waitForFunction(() => /didn’t answer/.test(document.querySelector('#msg').textContent), null, { timeout: 3000 }).catch(() => {});
    const errMsg = await page.textContent('#msg');
    const errCls = await page.getAttribute('#msg', 'class');
    check(/didn’t answer\. Try again/.test(errMsg) && /warn-text/.test(errCls || ''), `party first load: says when the node doesn't answer (${errMsg})`);
    guestMode = 'ok'; const hitsBefore = guestHits;
    await page.clock.fastForward(5000);
    for (let i = 0; i < 40 && guestHits === hitsBefore; i++) await page.waitForTimeout(50);
    await page.waitForFunction(() => document.querySelector('#pname').textContent === 'Friday', null, { timeout: 3000 }).catch(() => {});
    check(await page.textContent('#pname') === 'Friday' && await page.textContent('#msg') === 'You can add 4 more this hour.', `party first load: recovers on next poll and clears error (${await page.textContent('#msg')})`);
  } finally { await context.close(); }
}

async function testKeyAndHomeserver(browser, label, width, opts = {}) {
  const phone = width < 600 || !!opts.layoutPhone;
  // Listener Settings: .pkey copy button, #hson, and chips
  {
    const { context, page, state } = await openApp(browser, width, {
      ...opts,
      role: 'listener',
      fixtures: {
        '/me': { body: { role: 'listener', key: K1, zones: ['z1'], can: ['zone_use', 'own_sign_in'] } },
        '/me/homeserver': { body: { connected: false, lost: true } },
        '/me/services': { body: [{ source: 'tidal', name: 'TIDAL', connected: false, available: true }] },
        '/me/sources': { body: { policy: 'choice', may_choose: true, use: 'own', plays_with: 'own' } },
        '/me/sign-ins': { body: [{ id: 'cur', current: true, label: 'Phone' }] },
      },
    });
    try {
      await fx.go(page, '/settings/accounts');
      await page.waitForSelector('#hson');
      await applyZoom(page, opts.zoom);
      const res = await page.evaluate(() => {
        const m = (sel) => {
          const el = document.querySelector(sel);
          if (!el || !el.getClientRects().length) return null;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          const bf = getComputedStyle(el, '::before');
          const hasBf = bf.content && bf.content !== 'none' && bf.position === 'absolute';
          const bl = hasBf ? (parseFloat(bf.left) || 0) : 0;
          const br = hasBf ? (parseFloat(bf.right) || 0) : 0;
          const bt = hasBf ? (parseFloat(bf.top) || 0) : 0;
          const bb = hasBf ? (parseFloat(bf.bottom) || 0) : 0;
          const effW = r.width - Math.min(0, bl) - Math.min(0, br);
          const effH = r.height - Math.min(0, bt) - Math.min(0, bb);
          const hitMid = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const hitEdge = hasBf ? document.elementFromPoint(r.left + Math.max(bl / 2, -6), r.top + Math.max(bt / 2, -6)) : hitMid;
          return {
            w: +r.width.toFixed(1),
            h: +r.height.toFixed(1),
            effW: +effW.toFixed(1),
            effH: +effH.toFixed(1),
            selfMid: !!hitMid && (hitMid === el || el.contains(hitMid)),
            selfEdge: !!hitEdge && (hitEdge === el || el.contains(hitEdge)),
          };
        };
        const copy = m('[data-copykey]');
        const hson = m('#hson');
        return { copy, hson, ov: tooWide() };
      });
      if (phone) {
        await fx.go(page, '/settings/services');
        await page.waitForSelector('.chip.scope');
        const svcRes = await page.evaluate(() => ({
          chips: [...document.querySelectorAll('#set-services .chip.scope')].map((c) => {
            const r = c.getBoundingClientRect();
            return { text: c.textContent.trim(), h: +r.height.toFixed(1) };
          }),
          ov: document.documentElement.scrollWidth - innerWidth,
        }));
        res.chips = svcRes.chips;
        res.ov = Math.max(res.ov, svcRes.ov);
      }
      if (phone) {
        check(res.copy && res.copy.effW >= 44 && res.copy.effH >= 44 && res.copy.selfMid && res.copy.selfEdge, `${label} listener: Copy key target >= 44x44 (${res.copy && `${res.copy.effW}x${res.copy.effH}`})`);
        if (!opts.zoom) check(res.hson && res.hson.h >= 44, `${label} listener: #hson >= 44 px (${res.hson && res.hson.h})`);
        check(res.chips.length > 0 && res.chips.every((c) => c.h >= 44), `${label} listener: Settings chips >= 44 px (${res.chips.map((c) => c.h).join(',')})`);
      } else {
        check(res.copy && res.copy.w <= 28.5 && res.copy.h <= 28.5, `${label} desktop listener: Copy key stays 28x28 (${res.copy && `${res.copy.w}x${res.copy.h}`})`);
        check(res.hson && res.hson.h < 44, `${label} desktop listener: #hson stays compact (${res.hson && res.hson.h})`);
      }
      check(res.ov <= 0, `${label} listener: no overflow (${res.ov})`);
      check(state.errors.length === 0, `${label} listener: no pageerror`);
    } finally {
      await context.close();
    }
  }

  // Listener empty /favourites [data-hsconnect] + connected #hsoff + Owner Settings > Accounts .pkey
  if (phone && !opts.zoom && !opts.layoutPhone) {
    const { context, page, state } = await openApp(browser, width, {
      ...opts,
      role: 'listener',
      fixtures: {
        '/me': { body: { role: 'listener', key: K1, zones: ['z1'], can: ['zone_use', 'own_sign_in'] } },
        '/me/homeserver': { body: { connected: true, lost: false, pending: 0 } },
        '/me/services': { body: [] },
        '/me/sources': { body: { policy: 'node', may_choose: false, use: 'node', plays_with: 'node' } },
        '/me/sign-ins': { body: [{ id: 'cur', current: true, label: 'Phone' }] },
      },
    });
    try {
      await fx.go(page, '/settings/accounts');
      await page.waitForSelector('#hsoff');
      const hsoffH = await page.locator('#hsoff').evaluate((e) => e.getBoundingClientRect().height);
      check(hsoffH >= 44, `${label} listener: #hsoff >= 44 px (${hsoffH.toFixed(1)})`);
      check(state.errors.length === 0, `${label} listener connected: no pageerror`);
    } finally {
      await context.close();
    }

    const favCtx = await openApp(browser, width, {
      ...opts,
      role: 'listener',
      fixtures: {
        '/me': { body: { role: 'listener', key: K1, zones: ['z1'], can: ['zone_use'] } },
        '/favourites': { body: { uris: [], tracks: [], albums: [], artists: [], other: [], homeserver: { connected: false, lost: false } } },
      },
    });
    try {
      await fx.go(favCtx.page, '/favourites');
      await favCtx.page.waitForSelector('[data-hsconnect]');
      const hsH = await favCtx.page.locator('[data-hsconnect]').evaluate((e) => e.getBoundingClientRect().height);
      check(hsH >= 44, `${label} /favourites: [data-hsconnect] >= 44 px (${hsH.toFixed(1)})`);
    } finally {
      await favCtx.context.close();
    }

    const ownCtx = await openApp(browser, width, {
      ...opts,
      role: 'owner',
      fixtures: {
        '/pubky': { body: { user: K1 } },
      },
    });
    try {
      await fx.go(ownCtx.page, '/settings/accounts');
      await ownCtx.page.waitForSelector('[data-copykey]');
      const copy = await ownCtx.page.evaluate(() => {
        const el = document.querySelector('[data-copykey]');
        if (!el || !el.getClientRects().length) return null;
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const bf = getComputedStyle(el, '::before');
        const hasBf = bf.content && bf.content !== 'none' && bf.position === 'absolute';
        const bl = hasBf ? (parseFloat(bf.left) || 0) : 0;
        const br = hasBf ? (parseFloat(bf.right) || 0) : 0;
        const bt = hasBf ? (parseFloat(bf.top) || 0) : 0;
        const bb = hasBf ? (parseFloat(bf.bottom) || 0) : 0;
        const hitEdge = hasBf ? document.elementFromPoint(r.left + Math.max(bl / 2, -6), r.top + Math.max(bt / 2, -6)) : null;
        return {
          effW: +(r.width - Math.min(0, bl) - Math.min(0, br)).toFixed(1),
          effH: +(r.height - Math.min(0, bt) - Math.min(0, bb)).toFixed(1),
          selfEdge: !!hitEdge && (hitEdge === el || el.contains(hitEdge)),
        };
      });
      check(copy && copy.effW >= 44 && copy.effH >= 44 && copy.selfEdge, `${label} owner accounts: Copy key >= 44x44 (${copy && `${copy.effW}x${copy.effH}`})`);
    } finally {
      await ownCtx.context.close();
    }
  }
}

async function testSettingsWrap(browser, label, width, zoom) {
  const { context, page, state } = await openApp(browser, width, {
    role: 'owner',
    fixtures: {
      '/info': { body: { name: 'Fixture node', version: '0.9.0', offline: false, library: { tracks: 10, albums: 2, artists: 2, files: 10, missing_files: 0 } } },
      '/node/settings': { body: { contact: '', discovery: false, token_replaceable: true, sources_policy: 'choice' } },
      '/homeserver/bundled': { body: { configured: true, reachable: true, icann_domain: 'hs.example.org', public_key: K1, users: 2, unused_invites: 1, disk_used_mb: 120 } },
      '/people': {
        body: {
          homeserver: { configured: true, reachable: true, public_key: K1 },
          people: [{ key: K2, name: 'Alice Listener', access: 'homeserver_music', music_enabled: true, homeserver_enabled: true, used_bytes: 12345678, storage_quota_mb: 500, sign_ins: [] }],
          invites: [],
          unfinished: [],
        },
      },
      '/people/zones': { body: { zones: [], none: false } },
      '/party': { body: [] },
      '/me/sign-ins': { body: [{ id: 'cur', current: true, label: 'Phone' }] },
      '/node/app-passwords': { body: [] },
      '/me/prefs': { body: { quality: { tidal: { applies: 'yours', value: 'HI_RES_LOSSLESS' } } } },
      '/sources': { body: [{ id: 'tidal', name: 'TIDAL', connected: true, enabled: true, user: 'gil' }] },
      '/sources/tidal/signin': { body: { ways: [], details: { status: { signed_in: true, user: 'gil' } } } },
      '/sources/tidal/collection': { body: { tracks: [{ id: 't1', title: 'Song', creator: 'Artist' }], albums: [] } },
      '/sources/tidal/playlists': { body: [] },
    },
  });
  try {
    await fx.go(page, '/settings/people');
    await page.waitForSelector('[data-phs]');
    await applyZoom(page, zoom);
    { const h = await textH(page, '[data-phs]'); check(h >= 22, `${label} Settings: the text is enlarged (${h.toFixed(1)} px high)`); }
    await page.evaluate(() => {
      document.querySelectorAll('#peoplebox [data-fold]').forEach((d) => { d.open = true; });
    });
    await page.waitForSelector('#tokennew');
    const people = await page.evaluate(() => {
      const box = document.querySelector('#peoplebox');
      const phs = document.querySelector('[data-phs]');
      const tok = document.querySelector('#tokennew');
      const fit = (el) => {
        const rows = el.closest('.set-rows');
        const r = el.getBoundingClientRect();
        const cr = rows.getBoundingClientRect();
        return { w: +r.width.toFixed(1), h: +r.height.toFixed(1), fits: r.right <= cr.right + 1 && r.left >= cr.left - 1, cardOverflow: rows.scrollWidth - rows.clientWidth };
      };
      return {
        ov: tooWide(),
        boxOverflow: box.scrollWidth - box.clientWidth,
        phs: fit(phs),
        tok: fit(tok),
      };
    });
    check(people.ov <= 0 && people.boxOverflow <= 1, `${label} People zoom: no overflow (ov=${people.ov}, box=${people.boxOverflow})`);
    check(people.phs.fits && people.phs.h >= 44 && people.phs.cardOverflow <= 1, `${label} People zoom: Switch homeserver account off wraps inside card (${people.phs.w}x${people.phs.h})`);
    check(people.tok.fits && people.tok.h >= 44 && people.tok.cardOverflow <= 1, `${label} People zoom: Make a new password fits inside card (${people.tok.w}x${people.tok.h})`);

    await page.click('.set-panel:not([hidden]) .set-back');
    await page.waitForSelector('#settab-playback');
    await page.click('#settab-playback');
    await page.waitForSelector('#netscan');
    const playback = await page.evaluate(() => {
      const btn = document.querySelector('#netscan');
      const rows = btn.closest('.set-rows');
      const r = btn.getBoundingClientRect();
      const cr = rows.getBoundingClientRect();
      return {
        ov: tooWide(),
        fits: r.right <= cr.right + 1 && r.left >= cr.left - 1,
        cardOverflow: rows.scrollWidth - rows.clientWidth,
        h: +r.height.toFixed(1),
      };
    });
    check(playback.ov <= 0 && playback.fits && playback.cardOverflow <= 1 && playback.h >= 44, `${label} Playback zoom: Explain what is on the network wraps inside card (${playback.h} px tall)`);

    // .set-rows .btn.sm (Settings > Playback quality) reaches >= 44 px, while Music services .section-head > .btn.sm
    // keeps its compact 40 px height via higher specificity at app.css:511
    if (width === 360) {
      await page.waitForSelector('[data-qreset]');
      const qrH = await page.locator('[data-qreset]').evaluate((e) => e.getBoundingClientRect().height);
      check(qrH >= 44, `${label} Quality: [data-qreset] >= 44 px (${qrH.toFixed(1)})`);
      await fx.go(page, '/sources/tidal');
      await page.waitForSelector('#tidalfav');
      const srcBtnH = await page.locator('#tidalfav').evaluate((e) => e.getBoundingClientRect().height);
      check(srcBtnH <= 42, `${label} Music services #tidalfav: keeps compact section-head button height (${srcBtnH.toFixed(1)})`);
    }
    check(state.errors.length === 0, `${label} Settings zoom: no pageerror`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await testParty(browser, '320', 320);
    await testParty(browser, '360', 360);
    await testParty(browser, '412', 412);
    await testParty(browser, '360-zoom170', 360, { zoom: 170 });
    await testParty(browser, '800-desktop', 800);
    await testPartyRecover(browser);
    await testPartyFirstLoadHang(browser);

    await testKeyAndHomeserver(browser, '360-phone', 360);
    await testKeyAndHomeserver(browser, '412-phone', 412);
    await testKeyAndHomeserver(browser, '360-zoom170', 360, { zoom: 170 });
    await testKeyAndHomeserver(browser, '800-layout-phone', 800, { layoutPhone: true, touch: false });
    await testKeyAndHomeserver(browser, '1280-desktop', 1280, { touch: false });

    await testSettingsWrap(browser, '320-zoom170', 320, 170);
    await testSettingsWrap(browser, '360-zoom170', 360, 170);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
