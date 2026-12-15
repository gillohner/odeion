// Log in with Pubky Passport (owner, 2026-12-14). The signed-out Log in screen offers "Log in with
// Pubky Passport" under Pubky Ring's ways (phone: Open in Pubky Ring, Show QR code; desktop: the QR
// code, Open in Pubky Ring), with "Sign in with Google, no app needed." under it. Its click opens
// exactly `<the node's passport origin>/authorize#d=<the request, encodeURIComponent>`:
//   * in the browser as a popup from the click (its opener the page, as Passport asks); a second
//     press brings the same window back, no second one; a new request (the old one expired)
//     closes the old window and a press opens the new one, which Passport loads; the node's
//     approval logs in and the popup goes; a blocked popup is said at once;
//   * in the apps (window.pmDesktop) through window.open(url, '_blank'), once for a double tap,
//     which the app hands to the system browser or, on Android, a Custom Tab (pm-desktop's
//     open_external);
//   * no Passport origin from the node (or not https): no button;
//   * the renewal log in says Passport asks for the new folders too (Pubky Ring only without Passport);
//   * an approval with another identity says to pick the owner in Pubky Ring or Pubky Passport
//     (Pubky Ring only when the node offers no Passport).
// Checked at 390 px (phone) and 1440 px (desktop), screenshots of both.
// Real candidate assets, isolated API fixtures; no node or network.
//   node tools/ui-login-passport.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'login-passport-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PASSPORT = 'https://passport.staging.pubky.app';
const OWNER = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const OTHER = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
// The node's request as pm-api's /v1/auth/pubky/start gives it (characters encodeURIComponent changes)
const FLOW = 'pubkyauth://signin?caps=/pub/pubky.app/:r,/priv/pubky.music/vault/:rw&relay=https://httprelay.pubky.app/inbox/abc_DEF-1&secret=c2VjcmV0K/0=&cid=pubky-music-controller';
const WANT = `${PASSPORT}/authorize#d=${encodeURIComponent(FLOW)}`;
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#fff"/></svg>';
const REFUSED = { status: 401, body: { error: 'missing or wrong bearer token' } };
const started = (extra = {}) => ({ body: { id: 'flow1', url: FLOW, owner: OWNER, owner_face: { id: OWNER, name: 'Alice' }, node_name: 'Home', renews: false, qr_svg: QR, passport: PASSPORT, ...extra } });

// Signed out: no token, and the node refuses the page's first calls as it does without one
async function signedOut(browser, w, start = started(), init = null) {
  const fixtures = { '/info': REFUSED, '/me': REFUSED, '/auth/pubky/start': start, '/auth/pubky/poll': { body: { status: 'pending' } } };
  const made = await fx.create(browser, w, { token: '', fixtures, ...(w < 600 ? { mobile: true } : {}) });
  const passportHits = [];
  await made.context.route(`${PASSPORT}/**`, (r) => { passportHits.push(r.request().url()); return r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Pubky Passport</title><h1>Review</h1>' }); });
  if (init) await made.context.addInitScript(typeof init === 'string' ? { content: init } : init);
  await fx.go(made.page, '/');
  await made.page.waitForSelector('#loginpassport', { timeout: 10000 }).catch(() => {});
  return { ...made, fixtures, passportHits };
}
const before = (p, a, b) => p.evaluate(([x, y]) => { const ea = document.querySelector(x); const eb = document.querySelector(y); return !!(ea && eb && (ea.compareDocumentPosition(eb) & Node.DOCUMENT_POSITION_FOLLOWING)); }, [a, b]);

async function run(browser, w) {
  const phone = w < 600;
  // 1. The button, under Ring's ways, and its line
  let { page, state, context, fixtures, passportHits } = await signedOut(browser, w);
  try {
    check(await page.isVisible('#loginpage'), `${w}: signed out, the Log in screen`);
    check(await page.isVisible('#loginpassport'), `${w}: Log in with Pubky Passport is there`);
    check((await page.textContent('#loginpassport')).trim() === 'Log in with Pubky Passport', `${w}: the button says "Log in with Pubky Passport"`);
    check((await page.textContent('#loginpassporthint')).trim() === 'Sign in with Google, no app needed.' && await page.$eval('#loginpassporthint', (e) => e.classList.contains('muted')), `${w}: one short muted line under it`);
    check(await page.$eval('#loginpassport', (b) => b.getAttribute('aria-describedby') === 'loginpassporthint'), `${w}: the line describes the button`);
    check(await before(page, '#loginring', '#loginpassport') && await before(page, '#loginpassport', '#loginwait'), `${w}: under Pubky Ring, before the waiting line`);
    if (phone) {
      check(await page.$eval('#loginring', (e) => e.classList.contains('primary')) && !(await page.$eval('#loginpassport', (e) => e.classList.contains('primary'))), `${w}: Open in Pubky Ring stays the main button`);
      check(await before(page, '#loginqrbtn', '#loginpassport'), `${w}: after Show QR code`);
      await page.click('#loginqrbtn'); await page.waitForSelector('#loginbody .loginqr');
      check(await before(page, '#loginbody .loginqr', '#loginpassport') && await page.isVisible('#loginpassport'), `${w}: still there with the QR code shown`);
      await page.click('#loginqrbtn');
    } else {
      check(await before(page, '#loginbody .loginqr', '#loginpassport'), `${w}: after the QR code`);
      check(!(await page.$eval('#loginpassport', (e) => e.classList.contains('primary'))), `${w}: not a primary button (Ring is the first choice)`);
    }
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${w}: nothing wider than the screen`);
    await page.screenshot({ path: path.join(SHOTS, `login-${w}.png`), fullPage: true });

    // 2. The click opens exactly <origin>/authorize#d=<encoded request>, as a popup
    const [popup] = await Promise.all([context.waitForEvent('page', { timeout: 5000 }).catch(() => null), page.click('#loginpassport')]);
    check(!!popup, `${w}: the click opens a window`);
    if (popup) {
      await popup.waitForURL(`${PASSPORT}/**`, { timeout: 5000 }).catch(() => {});
      check(popup.url() === WANT, `${w}: it is ${PASSPORT}/authorize#d=<the request, encoded once> (${popup.url()})`);
      check(decodeURIComponent(new URL(popup.url()).hash.slice(3)) === FLOW && !new URL(popup.url()).search, `${w}: the fragment decodes to the node's request; no query string`);
      // the pages in the window can read its name: it must not hold the request's id (the poll id collects the session)
      const wname = await popup.evaluate(() => window.name).catch(() => null);
      check(typeof wname === 'string' && wname.startsWith('pm-passport-') && !wname.includes('flow1'), `${w}: the window's name holds no request id (${wname})`);
      check(passportHits.length === 1 && !passportHits[0].includes('secret'), `${w}: Passport's server gets no request in the address (the fragment stays in the browser)`);
      // 3. A second press: the same window again, no second one
      const pages = context.pages().length;
      await page.click('#loginpassport'); await page.waitForTimeout(400);
      check(context.pages().length === pages && !popup.isClosed() && passportHits.length === 1, `${w}: a second press brings the same window back, no second one`);
      // The request expired and the node started a new one: its window goes with it, and a press
      // opens the new request in a window of its own, which Passport loads (only the fragment
      // differs: the old window would not have loaded it)
      const FLOW2 = FLOW.replace('abc_DEF-1', 'second');
      fixtures['/auth/pubky/start'] = started({ id: 'flow2', url: FLOW2 });
      fixtures['/auth/pubky/poll'] = { body: { status: 'expired' } };
      const restarted = async () => { const end = Date.now() + 8000; while (Date.now() < end) { if (state.hits.filter((h) => h.v === '/auth/pubky/start').length >= 2) return true; await page.waitForTimeout(150); } return false; };
      const renewed = await restarted();
      fixtures['/auth/pubky/poll'] = { body: { status: 'pending' } };
      const oldClosed = await popup.waitForEvent('close', { timeout: 5000 }).then(() => true).catch(() => popup.isClosed());
      check(renewed && oldClosed, `${w}: the old request's window closes when the node starts a new one`);
      await page.waitForSelector('#loginpassport');
      const [popup2] = await Promise.all([context.waitForEvent('page', { timeout: 5000 }).catch(() => null), page.click('#loginpassport')]);
      if (popup2) await popup2.waitForURL(`${PASSPORT}/**`, { timeout: 5000 }).catch(() => {});
      check(!!popup2 && popup2.url() === `${PASSPORT}/authorize#d=${encodeURIComponent(FLOW2)}` && passportHits.length === 2 && context.pages().length === pages, `${w}: a press then opens the new request, loaded by Passport (${popup2 ? popup2.url().slice(-30) : 'no window'}, ${passportHits.length} loads)`);
      const wname2 = popup2 ? await popup2.evaluate(() => window.name).catch(() => null) : null;
      check(typeof wname2 === 'string' && wname2.startsWith('pm-passport-') && !wname2.includes('flow2'), `${w}: the new window's name holds no request id either (${wname2})`);
      // 4. The node's answer logs in; Passport's window goes
      const live = popup2 || popup;
      delete fixtures['/info']; delete fixtures['/me'];
      fixtures['/auth/pubky/poll'] = { body: { status: 'ok', token: 'pmo_fixture', role: 'owner', user: OWNER } };
      const closed = await live.waitForEvent('close', { timeout: 8000 }).then(() => true).catch(() => live.isClosed());
      check(await page.locator('#loginpage').waitFor({ state: 'hidden', timeout: 8000 }).then(() => true).catch(() => false), `${w}: the node's approval logs in`);
      check(closed, `${w}: and Passport's window closes`);
      check(await page.evaluate(() => localStorage.getItem('pm.token')) === 'pmo_fixture', `${w}: with the node's session kept`);
    }
    check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }

  // 5. A blocked popup is said at once, and nothing else opens
  ({ page, state, context } = await signedOut(browser, w, started(), () => { window.open = () => null; }));
  try {
    await page.click('#loginpassport');
    check(/blocked Passport’s window/.test(await page.textContent('#loginpassportout')) && await page.$eval('#loginpassportout', (e) => e.getAttribute('role') === 'alert'), `${w}: a blocked popup is said on the screen`);
    check(context.pages().length === 1 && await page.isVisible('#loginpage'), `${w}: and the page still waits on the Log in screen`);
  } finally { await context.close(); }

  // 6. In the apps: window.open(url, '_blank') straight away, which the app opens outside its window
  for (const platform of ['android', 'desktop']) {
    ({ page, state, context } = await signedOut(browser, w, started(), `window.pmDesktop = { platform: ${JSON.stringify(platform)} }; window.__opened = []; window.open = (...a) => { window.__opened.push(a); return null; };`));
    try {
      // A double tap is one press: one window
      await page.click('#loginpassport'); await page.click('#loginpassport');
      const opened = await page.evaluate(() => window.__opened);
      check(opened.length === 1 && opened[0][0] === WANT && opened[0][1] === '_blank', `${w} ${platform} app: window.open(<the same address>, '_blank') once for a double tap, no blank window first (${JSON.stringify(opened).slice(0, 80)})`);
      check(!(await page.textContent('#loginpassportout')).trim() && await page.isVisible('#loginwait'), `${w} ${platform} app: no blocked message; the screen goes on waiting`);
    } finally { await context.close(); }
  }

  // 7. No Passport origin (or not https): no button
  for (const passport of [undefined, 'http://passport.example', 'javascript:alert(1)']) {
    ({ page, state, context } = await signedOut(browser, w, started({ passport })));
    try {
      await page.waitForSelector('#loginring', { timeout: 8000 });
      check(!(await page.$('#loginpassport')) && await page.isVisible('#loginring'), `${w}: passport ${passport}: no Passport button, Ring as before`);
    } finally { await context.close(); }
  }

  // 8. The renewal log in: Passport asks for the new folders too
  ({ page, state, context } = await signedOut(browser, w, started({ renews: true })));
  try {
    check(/Pubky Ring or Pubky Passport also asks you to approve the new folders this node needs/.test(await page.textContent('#loginbody')) && await page.isVisible('#loginpassport'), `${w}: the renewal says Passport asks for the folders too`);
  } finally { await context.close(); }
  // (and with no Passport offered, only Pubky Ring is named)
  ({ page, state, context } = await signedOut(browser, w, started({ renews: true, passport: undefined })));
  try {
    await page.waitForSelector('#loginring', { timeout: 8000 });
    const body = await page.textContent('#loginbody');
    check(/Pubky Ring also asks you to approve the new folders this node needs/.test(body) && !/Passport/.test(body), `${w}: no Passport: the renewal names Pubky Ring only`);
  } finally { await context.close(); }

  // 9. Another identity approved: where to pick the owner names Passport too when the node offers it
  for (const passport of [PASSPORT, undefined]) {
    ({ page, state, context, fixtures } = await signedOut(browser, w, started({ passport })));
    try {
      await page.waitForSelector('#loginring', { timeout: 8000 });
      fixtures['/auth/pubky/poll'] = { body: { status: 'denied', reason: 'not_owner', user: OTHER, approver: { id: OTHER, name: 'Bob' }, owner_face: { id: OWNER, name: 'Alice' } } };
      const got = await page.waitForSelector('#loginrefused', { timeout: 8000 }).then((e) => e.textContent()).catch(() => '');
      const want = `This node belongs to Alice. You approved as Bob. Pick Alice in ${passport ? 'Pubky Ring or Pubky Passport' : 'Pubky Ring'} and try again.`;
      check(got === want, `${w}: passport ${passport ? 'offered' : 'none'}: refused says "${want}" (${got})`);
      if (passport) {
        check(await page.isVisible('#loginagain') && await page.evaluate(() => document.activeElement && document.activeElement.id === 'loginagain'), `${w}: with Try again, focused`);
        await page.screenshot({ path: path.join(SHOTS, `refused-${w}.png`), fullPage: true });
      }
      check(!state.errors.length, `${w}: refused, no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [390, 1440]) {
      try { await run(browser, w); } catch (e) { failed++; console.log(`FAIL ${w}: ${e.message.split('\n')[0]}`); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
