// Web Log in page (05-login.js) return links and two-tab same-origin sign-in:
//   * Browser "Open in Pubky Ring" adds x-success, x-error, x-cancel = page URL (encoded once);
//     QR code and Passport link keep the plain pubkyauth:// request.
//   * Android app WebView "Open in Pubky Ring" uses odeion://ring/{done,error,cancel}.
//   * Pending request id is kept in localStorage (short-lived, never in the URL) so a new tab
//     opened by Ring polls the same id instead of calling /start again, and removes it when done.
//   * Two tabs polling the same id do not break the sign-in when one wins and the other gets
//     expired while pm.token lands in localStorage.
//   node tools/ui-login-ring-return.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const http = require('node:http');
const fs = require('node:fs'); const path = require('node:path');
const uiSrc = require('./ui-src');

const REPO = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'login-ring-return-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const PLAIN_AUTH = 'pubkyauth://signin?caps=%2Fpub%2Fpubky.app%2F%3Ar&relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox%2Fabc&secret=s3cr3t';

function startServer() {
  const staticDir = path.join(REPO, 'crates/pm-web/static');
  const appJs = uiSrc.appJs(staticDir);
  const state = { starts: [], polls: [], pollAnswer: () => ({ status: 'pending' }) };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/v1/auth/pubky/start' && req.method === 'POST') {
      const id = `req-${state.starts.length + 1}`;
      state.starts.push(id);
      return json(200, {
        id,
        url: PLAIN_AUTH,
        owner: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo',
        node_name: 'Test Node',
        qr_svg: `<svg data-url="${PLAIN_AUTH}"></svg>`,
        passport: 'https://passport.pubky.app',
      });
    }
    if (u.pathname === '/v1/auth/pubky/poll') {
      const id = u.searchParams.get('id');
      state.polls.push(id);
      return json(200, state.pollAnswer(id, state.polls.length));
    }
    if (u.pathname === '/v1/info' || u.pathname === '/v1/me') {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Bearer ') || auth === 'Bearer ') {
        return json(401, { error: 'missing or wrong bearer token' });
      }
      if (u.pathname === '/v1/info') return json(200, { name: 'Test Node', id: 'n1', role: 'owner', capabilities: ['search'] });
      return json(200, { role: 'owner', key: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo' });
    }
    if (u.pathname === '/v1/zones' || u.pathname === '/v1/playlists' || u.pathname === '/v1/favourites') return json(200, []);
    if (u.pathname.startsWith('/v1/')) return json(200, {});
    if (u.pathname === '/app.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end(appJs); }
    const file = path.join(staticDir, u.pathname === '/' ? 'index.html' : u.pathname.slice(1));
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const ext = path.extname(file);
      const ct = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct });
      return res.end(fs.readFileSync(file));
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fs.readFileSync(path.join(staticDir, 'index.html')));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}`, state })));
}

(async () => {
  const { srv, base, state } = await startServer();
  const browser = await chromium.launch();
  try {
    // 1. Browser: return links on #loginring, QR & Passport plain, new tab reuses stored id
    {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const tab1 = await ctx.newPage();
      await tab1.goto(base + '/album/lib-1');
      await tab1.waitForSelector('#loginring');

      const href = await tab1.getAttribute('#loginring', 'href');
      const expectedRet = encodeURIComponent(base + '/album/lib-1');
      check(href.includes(`x-success=${expectedRet}`), 'browser Open in Pubky Ring has x-success = page URL encoded once');
      check(href.includes(`x-error=${expectedRet}`) && href.includes(`x-cancel=${expectedRet}`), 'x-error and x-cancel match page URL');
      check(!href.includes('%253A'), 'not double-encoded');

      await tab1.click('#loginqrbtn');
      const qrAttr = await tab1.getAttribute('#loginbody .loginqr svg', 'data-url');
      check(qrAttr === PLAIN_AUTH && !qrAttr.includes('x-success'), 'QR keeps plain pubkyauth request');

      const opened = await tab1.evaluate(() => {
        let got = '';
        window.open = (u) => { got = String(u); return { focus() {}, closed: false }; };
        document.getElementById('loginpassport').click();
        return got;
      });
      check(opened === 'https://passport.pubky.app/authorize#d=' + encodeURIComponent(PLAIN_AUTH), 'Passport keeps plain request with no return link');

      const pendingRaw = await tab1.evaluate(() => localStorage.getItem('pm.pendingLogin'));
      const pending = JSON.parse(pendingRaw || 'null');
      check(pending && pending.id === 'req-1' && !tab1.url().includes('req-1'), 'pending id stored in localStorage, never in URL');

      // Tab 2 opened by Ring on the same origin: must poll req-1 instead of calling /start again
      const startsBefore = state.starts.length;
      let tab2Polled = false;
      state.pollAnswer = (id) => {
        if (tab2Polled && id === 'req-1') return { status: 'ok', token: 'tok-from-tab2' };
        return { status: 'pending' };
      };
      const tab2 = await ctx.newPage();
      await tab2.goto(base + '/album/lib-1');
      await tab2.waitForSelector('#loginstartover');
      check(state.starts.length === startsBefore, 'second tab polls stored id instead of starting another sign-in');
      check(state.polls.includes('req-1'), 'second tab polled req-1');

      // Approve now: tab2 finishes, clears pm.pendingLogin, sets pm.token, and tab1 logs in too
      tab2Polled = true;
      await tab2.waitForFunction(() => !document.body.classList.contains('signedout'), null, { timeout: 6000 });
      await tab1.waitForFunction(() => !document.body.classList.contains('signedout'), null, { timeout: 6000 });
      const after = await tab2.evaluate(() => ({
        pending: localStorage.getItem('pm.pendingLogin'),
        token: localStorage.getItem('pm.token'),
      }));
      check(after.pending === null && after.token === 'tok-from-tab2', 'pm.pendingLogin removed when done and pm.token saved');
      await ctx.close();
    }

    // 2. Concurrent race: tab2 gets expired right as tab1 writes pm.token -> tab2 adopts token without restarting
    {
      state.starts.length = 0; state.polls.length = 0;
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await ctx.addInitScript(() => {
        if (!localStorage.getItem('pm.pendingLogin')) {
          localStorage.setItem('pm.pendingLogin', JSON.stringify({ id: 'req-race', at: Date.now() }));
        }
      });
      state.pollAnswer = () => ({ status: 'expired' });
      const tab = await ctx.newPage();
      await tab.goto(base + '/');
      await tab.waitForTimeout(100);
      await tab.evaluate(() => localStorage.setItem('pm.token', 'tok-winner'));
      await tab.waitForFunction(() => !document.body.classList.contains('signedout'), null, { timeout: 4000 });
      check(state.starts.length === 0, 'tab getting expired while pm.token lands adopts token without calling /start');
      await ctx.close();
    }

    // 3. Stale pm.pendingLogin (>10 min) is cleared and starts a fresh sign-in
    {
      state.starts.length = 0; state.polls.length = 0;
      state.pollAnswer = () => ({ status: 'pending' });
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await ctx.addInitScript(() => {
        if (!localStorage.getItem('pm.pendingLogin')) {
          localStorage.setItem('pm.pendingLogin', JSON.stringify({ id: 'req-old', at: Date.now() - 11 * 60 * 1000 }));
        }
      });
      const tab = await ctx.newPage();
      await tab.goto(base + '/');
      await tab.waitForSelector('#loginring');
      check(state.starts.length === 1 && !state.polls.includes('req-old'), 'expired stored id is not polled; fresh sign-in starts');
      await ctx.close();
    }

    // 4. Android app WebView: Open in Pubky Ring uses odeion://ring/* return links, ignores stray cancel
    {
      state.starts.length = 0; state.polls.length = 0;
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await ctx.addInitScript(() => { window.pmDesktop = { version: '0.1.0', platform: 'android' }; });
      const page = await ctx.newPage();
      await page.goto(base + '/');
      await page.waitForSelector('#loginring');
      const href = await page.getAttribute('#loginring', 'href');
      check(href.includes('x-success=odeion%3A%2F%2Fring%2Fdone'), 'Android WebView uses odeion://ring/done');
      check(href.includes('x-error=odeion%3A%2F%2Fring%2Ferror') && href.includes('x-cancel=odeion%3A%2F%2Fring%2Fcancel'), 'Android WebView uses odeion://ring/error and /cancel');
      // Stray pmdesktop:ring-cancel before Ring was opened is ignored
      await page.evaluate(() => window.dispatchEvent(new Event('pmdesktop:ring-cancel')));
      check(await page.isVisible('#loginring'), 'stray cancel event does not break waiting login');
      await page.screenshot({ path: path.join(SHOTS, 'login-ring-return.png'), fullPage: true });
      await ctx.close();
    }
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
