// Qobuz browser OAuth sign-in UI checks against isolated fixtures:
//   * signed out (node & phone mode): "Sign in at Qobuz" button, unofficial notice + guide link, no email/password form
//   * waiting (node & phone mode): clicking "Sign in at Qobuz" calls /sources/qobuz/unofficial/browser, opens Qobuz URL, shows Waiting
//   * paste fallback (node): "Landed on a page that didn't load?" -> bad URL shows inline error, valid URL calls /browser/finish
//   * signed in (healthy & web-player failure): keeps #qbon, #qbout, #qbq, Health OK, and #qbretry on web-player failure
//   * session ended: shows "Qobuz ended the session. Sign in again." with #qbin button, no #qbretry, no email/password form
//   * First start (node & phone mode): Connect your music offers both TIDAL and Qobuz
//   * a look at the sign-in never replaces a pasted address on its way, its refusal, or a newer start; Settings drawn
//     again while the sign-in starts keeps Qobuz's tab
//   node tools/ui-qobuz-signin.js [repo]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fx = require('./ui-fixture');

const WARN = 'This uses Qobuz\'s private API, which Qobuz has not approved for other apps. It can stop working at any time, and Qobuz could act on the account. It needs a paid Qobuz plan.';
const ENDED = 'Qobuz ended the session. Sign in again.';
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(40);
  }
};

const qobuzRow = (status, signIn, enabled = true) => ({
  id: 'qobuz',
  name: 'Qobuz',
  description: 'Unofficial: search, albums and full tracks in FLAC up to 24-bit/192 kHz with your Qobuz plan',
  status,
  enabled,
  features: ['search', 'play', 'artists'],
  stage: 'unofficial',
  downloadable: false,
  sign_in: signIn,
});

const qobuzDetails = (u) => ({
  '/sources/qobuz/unofficial': { body: { warning: WARN, ...u } },
});

const PHONE_INFO = {
  mode: 'phone',
  capabilities: ['home', 'search', 'items', 'sources', 'songs', 'collections', 'tags', 'bookmarks'],
  name: 'This phone',
  api: 'v1',
  version: '0.2.4',
  offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 },
  zones: 0,
  outputs: 0,
  scanning: false,
};

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Signed out (node desktop 1280px & phone mode 412px): "Sign in at Qobuz" button, no email/password inputs
    for (const [label, width, mobile, info] of [
      ['node desktop', 1280, false, null],
      ['phone mode', 412, true, PHONE_INFO],
    ]) {
      let current = { signed_in: false, user: null, plan: null, hires: false, enabled: false, quality: 'max', health: null, browser_pending: false };
      let startedBody = null;
      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        fixtures: {
          ...(info ? { '/info': { body: info } } : {}),
          '/sources': { body: [qobuzRow('needs sign-in', 'Not signed in')] },
        },
      });
      await page.addInitScript(() => {
        window.__opened = [];
        window.open = (u, t) => {
          window.__opened.push(String(u || ''));
          return { opener: window, location: { set href(v) { window.__opened.push(String(v)); } }, close() {} };
        };
      });
      await page.route('**/v1/sources/qobuz/unofficial', (r) => r.fulfill({ json: { warning: WARN, ...current } }));
      await page.route('**/v1/sources/qobuz/unofficial/browser', async (r) => {
        startedBody = JSON.parse(r.request().postData() || '{}');
        current.browser_pending = true;
        return r.fulfill({ json: { url: 'https://www.qobuz.com/signin/oauth?ext_app_id=100000000&redirect_url=mock', expires_at: Math.floor(Date.now() / 1000) + 600 } });
      });
      await fx.go(page, '/sources/qobuz');
      const btnReady = await until(() => page.locator('#qbin').innerText().then((t) => t.includes('Sign in at Qobuz')));
      check(!!btnReady, `${label} signed out: #qbin button says Sign in at Qobuz`);
      check((await page.locator('#signin-qobuz input[name="email"], #signin-qobuz input[type="password"]').count()) === 0, `${label} signed out: no email/password inputs`);
      const txt = await page.locator('#signin-qobuz').innerText();
      check(txt.includes('Unofficial: can stop working'), `${label} signed out: unofficial line stays`);
      check((await page.locator('#signin-qobuz a[href*="/docs/guides/"]').count()) >= 1, `${label} signed out: guide link stays`);
      await page.locator('#qbin').click();
      const waiting = await until(() => page.locator('#signin-qobuz').innerText().then((t) => /waiting/i.test(t)));
      check(!!waiting, `${label} waiting: shows Waiting state after clicking Sign in at Qobuz`);
      const opened = await page.evaluate(() => window.__opened);
      check(opened.some((u) => u.startsWith('https://www.qobuz.com/signin/oauth')), `${label} waiting: opened Qobuz OAuth URL`);
      check(startedBody !== null, `${label} waiting: called /browser`);
      if (!mobile) {
        check((await page.locator('#qbpastedet').count()) === 1, `${label} waiting: paste fallback available`);
      }
      await fx.cleanCopy(page);
      check(!state.errors.length, `${label} signed out/waiting: no page error`);
      await context.close();
    }

    // 2. Node paste fallback: bad URL -> inline error, valid URL -> signed in
    {
      let current = { signed_in: false, user: null, plan: null, hires: false, enabled: false, quality: 'max', health: null, browser_pending: true };
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/sources': { body: [qobuzRow('needs sign-in', 'Not signed in')] },
        },
      });
      await page.route('**/v1/sources/qobuz/unofficial', (r) => r.fulfill({ json: { warning: WARN, ...current } }));
      await page.route('**/v1/sources/qobuz/unofficial/browser/finish', async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        if (!String(body.text || '').includes('code_autorisation=ok')) {
          return r.fulfill({ status: 400, json: { error: 'That address has no sign-in code' } });
        }
        current = { signed_in: true, user: 'Listener', plan: 'Studio', hires: true, enabled: true, quality: 'cd', health: { ok: true, detail: 'full tracks are playing', at: 1 }, browser_pending: false };
        return r.fulfill({ json: { warning: WARN, ...current } });
      });
      await fx.go(page, '/sources/qobuz');
      const det = await until(() => page.locator('#qbpastedet > summary').count().then((n) => n === 1));
      check(!!det, 'node paste: #qbpastedet disclosure shown while waiting');
      await page.locator('#qbpastedet > summary').click();
      await page.locator('#qbfinish input[name="text"]').fill('https://example.com/nope');
      await page.locator('#qbfinish button[type="submit"]').click();
      const errShown = await until(() => page.locator('#qbfinisherr:not([hidden])').innerText().then((t) => t.includes('no sign-in code')));
      check(!!errShown, 'node paste: invalid URL shows inline error #qbfinisherr');
      await page.locator('#qbfinish input[name="text"]').fill('http://127.0.0.1:7788/qobuz/callback/abc?code_autorisation=ok');
      await page.locator('#qbfinish button[type="submit"]').click();
      const signedIn = await until(() => page.locator('#qbout').count().then((n) => n === 1));
      check(!!signedIn, 'node paste: valid URL completes sign-in');
      await fx.cleanCopy(page);
      check(!state.errors.length, 'node paste: no page error');
      await context.close();
    }

    // 3. Signed in (healthy): keeps #qbon, #qbout, #qbq, Health OK
    {
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/sources': { body: [qobuzRow('signed in', 'Listener · Hi-Res')] },
          ...qobuzDetails({
            signed_in: true,
            user: 'Listener',
            plan: 'Studio',
            hires: true,
            enabled: true,
            quality: 'max',
            health: { ok: true, detail: 'full tracks are playing', at: 1 },
          }),
        },
      });
      await fx.go(page, '/sources/qobuz');
      const ok = await until(() => page.locator('#qbon').count().then((n) => n === 1));
      check(!!ok, 'signed in healthy: #qbon switch shown');
      check((await page.locator('#qbout').count()) === 1, 'signed in healthy: #qbout Sign out shown');
      check((await page.locator('#qbq').count()) === 1, 'signed in healthy: #qbq quality select shown');
      const txt = await page.locator('#signin-qobuz').innerText();
      check(txt.includes('Working') && txt.includes('full tracks are playing'), 'signed in healthy: Health row shown');
      await fx.cleanCopy(page);
      check(!state.errors.length, 'signed in healthy: no page error');
      await context.close();
    }

    // 4. Signed in (web player failed, not session ended): keeps #qbretry
    {
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/sources': { body: [qobuzRow('error: Qobuz changed its web player', 'Listener')] },
          ...qobuzDetails({
            signed_in: true,
            user: 'Listener',
            plan: 'Studio',
            hires: true,
            enabled: false,
            quality: 'max',
            health: { ok: false, detail: 'Qobuz changed its web player', at: 1 },
          }),
        },
      });
      await fx.go(page, '/sources/qobuz');
      const retry = await until(() => page.locator('#qbretry').count().then((n) => n === 1));
      check(!!retry, 'signed in app failure: keeps #qbretry');
      check((await page.locator('#qbout').count()) === 1, 'signed in app failure: keeps #qbout');
      await fx.cleanCopy(page);
      check(!state.errors.length, 'signed in app failure: no page error');
      await context.close();
    }

    // 5. Session ended: shows "Qobuz ended the session. Sign in again." with #qbin button, no #qbretry, no email/password
    {
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/sources': { body: [qobuzRow(`error: ${ENDED}`, 'Not signed in')] },
          ...qobuzDetails({
            signed_in: false,
            user: null,
            plan: null,
            hires: false,
            enabled: false,
            quality: 'cd',
            health: { ok: false, detail: ENDED, at: 1 },
          }),
        },
      });
      await fx.go(page, '/sources/qobuz');
      const ended = await until(() => page.locator('#signin-qobuz').innerText().then((t) => t.includes(ENDED)));
      check(!!ended, 'session ended: shows Qobuz ended the session. Sign in again.');
      check((await page.locator('#qbin').count()) === 1, 'session ended: shows Sign in at Qobuz button');
      check((await page.locator('#qbretry').count()) === 0, 'session ended: #qbretry is hidden');
      check((await page.locator('#signin-qobuz input[name="email"], #signin-qobuz input[type="password"]').count()) === 0, 'session ended: no email/password inputs');
      await fx.cleanCopy(page);
      check(!state.errors.length, 'session ended: no page error');
      await context.close();
    }

    // 6. First start (node & phone mode): Connect your music offers TIDAL and Qobuz
    for (const [label, extra] of [
      ['node', {
        '/info': { body: { name: 'Fixture node', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
        '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'music', done: false, optional: false }] } },
        '/library/folders/suggest': { body: [] },
        '/homeserver/bundled': { body: { configured: false, reachable: false } },
      }],
      ['phone mode', {
        '/info': { body: PHONE_INFO },
        '/offline': { body: { offline: true, device_id: 'dev', synced_at: null, bytes: 0, queued: 0, tracks: [], albums: [], playlists: [], favourites: { track_ids: [] } } },
      }],
    ]) {
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        tracks: [],
        fixtures: {
          ...extra,
          '/playlists': { body: [] },
          '/sources': { body: [qobuzRow('needs sign-in', 'Not signed in')] },
          '/library/tracks': { body: { tracks: [], next: null } },
        },
      });
      await fx.go(page, '/');
      const shown = await until(() => page.locator('[data-connect-svc="qobuz"]').count().then((n) => n >= 1));
      check(!!shown, `first start (${label}): Qobuz button shown`);
      await fx.cleanCopy(page);
      check(!state.errors.length, `first start (${label}): no page error`);
      await context.close();
    }

    // 7. Callback return URL (?qobuz=error&detail=...) opens Qobuz panel with inline failure and clears on Sign in click
    {
      const { context, page, state } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/sources': { body: [qobuzRow('needs sign-in', 'Not signed in')] },
          ...qobuzDetails({
            signed_in: false,
            user: null,
            plan: null,
            hires: false,
            enabled: false,
            quality: 'max',
            health: null,
            browser_pending: false,
          }),
        },
      });
      await page.addInitScript(() => {
        window.open = () => ({ opener: null, location: { set href(_) {} }, close() {} });
      });
      await page.route('**/v1/sources/qobuz/unofficial/browser', (r) => r.fulfill({ json: { url: 'https://www.qobuz.com/signin/oauth?ext_app_id=100000000&redirect_url=mock', expires_at: Math.floor(Date.now() / 1000) + 600 } }));
      await fx.go(page, '/?qobuz=error&detail=Qobuz%20refused%20the%20sign-in');
      const errBanner = await until(() => page.locator('.src-failed').innerText().then((t) => t.includes('Qobuz refused the sign-in')));
      check(!!errBanner, 'callback error return: shows .src-failed banner on Qobuz panel');
      await page.locator('#qbin').click();
      const cleared = await until(() => page.locator('.src-failed').count().then((n) => n === 0));
      check(!!cleared, 'callback error return: clears .src-failed when Sign in at Qobuz is clicked');
      await fx.cleanCopy(page);
      check(!state.errors.length, 'callback error return: no page error');
      await context.close();
    }

    // 8. The pasted address on its way, then refused: no look at the sign-in replaces the form or its error
    const waitingBox = async (width, more = {}) => {
      let current = { signed_in: false, user: null, plan: null, hires: false, enabled: false, quality: 'max', health: null, ...more.current };
      const made = await fx.create(browser, width, { mobile: width < 600, fixtures: { ...more.fixtures, '/sources': { body: [qobuzRow('needs sign-in', 'Not signed in')] } } });
      const q = { reads: 0, answers: 0, hold: null, start: null, finish: null, starts: 0, set: (c) => { current = { ...current, ...c }; } };
      await made.page.addInitScript(() => {
        window.tabs = [];
        window.open = () => { const t = { opener: 1, closed: false, url: '', location: { set href(u) { t.url = u; } }, close() { t.closed = true; } }; window.tabs.push(t); return t; };
      });
      // (an answer is as things were when it was asked for, also when it is held back)
      await made.page.route('**/v1/sources/qobuz/unofficial', async (r) => {
        const json = { warning: WARN, ...current }; q.reads++; const h = q.hold; q.hold = null; if (h) await h.wait;
        await r.fulfill({ json }).catch(() => {}); q.answers++;
      });
      await made.page.route('**/v1/sources/qobuz/unofficial/browser', async (r) => {
        const n = ++q.starts; if (q.start) await q.start.wait;
        q.set({ browser_pending: true }); await r.fulfill({ json: { url: `https://www.qobuz.com/signin/oauth?n=${n}`, expires_at: Math.floor(Date.now() / 1000) + 600 } }).catch(() => {});
      });
      await made.page.route('**/v1/sources/qobuz/unofficial/browser/finish', async (r) => {
        await q.finish.wait; q.set({ browser_pending: undefined });
        await r.fulfill({ status: 410, json: { error: 'The sign-in waited too long' } }).catch(() => {});
      });
      const look = () => made.page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      // The start has answered: its tab has Qobuz's address and a box that waits is drawn. The form alone is no sign of it:
      // the box from before the press can have it too
      const answered = () => until(() => made.page.evaluate(() => window.tabs.length > 0 && window.tabs.every((t) => t.url)
        && !!document.querySelector('#qbactions[data-wait] #qbin:not([data-before])') && document.querySelectorAll('#qbpastedet').length === 1));
      return { ...made, q, look, answered };
    };
    {
      const { context, page, state, q, look } = await waitingBox(412, { current: { browser_pending: true } });
      q.finish = fx.held();
      await fx.go(page, '/sources/qobuz');
      await page.locator('#qbpastedet > summary').click();
      await page.locator('#qbfinish input[name="text"]').fill('http://127.0.0.1:7788/qobuz/callback/abc?code_autorisation=expired');
      await page.evaluate(() => { document.querySelector('#qbfinish').dataset.before = '1'; });
      await page.locator('#qbfinish button[type="submit"]').click();
      await page.waitForFunction(() => document.querySelector('#qbfinish button[type="submit"]')?.disabled, null, { timeout: 5000 });
      const before = q.reads;
      await look(); await sleep(200);
      check(q.reads === before && await page.locator('#qbfinish[data-before]').count() === 1, `paste: no look at the sign-in while the address is on its way (${q.reads - before} reads)`);
      q.finish.go();
      const errShown = await until(() => page.locator('#qbfinisherr:not([hidden])').innerText().then((t) => t.includes('waited too long')));
      check(!!errShown, 'paste: the refusal is shown under the field');
      const answered = q.answers;
      const polled = await until(async () => q.answers >= answered + 1, 15000); await sleep(200);
      check(polled && await page.locator('#qbfinish[data-before] #qbfinisherr:not([hidden])').isVisible(), `paste: the next look (${q.answers - answered}) leaves the refusal and the field`);
      await fx.cleanCopy(page);
      check(!state.errors.length, `paste: no page error (${state.errors.join('; ')})`);
      await context.close();
    }

    // 9. A look that was on its way when the sign-in is started again doesn't replace the new start
    {
      const { context, page, state, q, look, answered } = await waitingBox(1280, { current: { browser_pending: true } });
      await fx.go(page, '/sources/qobuz');
      await page.locator('#qbpastedet').waitFor({ timeout: 5000 });
      q.set({ browser_pending: undefined }); // (the first one ran out)
      const late = q.hold = fx.held(); const reads = q.reads; await look();
      const asked = await until(async () => q.reads > reads);
      q.start = fx.held();
      await page.locator('#qbin').click();
      const started = await until(async () => q.starts === 1);
      await page.evaluate(() => { document.querySelector('#qbin').dataset.before = '1'; });
      await fx.landed(page, /\/sources\/qobuz\/unofficial$/, late.go);
      check(asked && started && await page.locator('#qbin[data-before]').count() === 1, 'started again: the older look leaves the pressed button');
      q.start.go();
      const there = await answered();
      const tabs = await page.evaluate(() => window.tabs.map((t) => [t.url, t.closed]));
      check(there && tabs.length === 1 && tabs[0][0].endsWith('n=1') && !tabs[0][1], `started again: Qobuz's page is open and the box waits (new box ${there}, ${JSON.stringify(tabs)})`);
      // The same with the older look landing after the start has answered: the new box waits on
      await page.evaluate(() => { document.querySelector('#qbactions').dataset.before = '1'; });
      q.set({ browser_pending: undefined }); q.start = null;
      const older = q.hold = fx.held(); const n = q.reads; await look();
      const askedOld = await until(async () => q.reads > n);
      await page.locator('#qbin').click();
      const fresh = await until(() => page.locator('#qbactions[data-wait]:not([data-before])').count().then((c) => c === 1));
      await fx.landed(page, /\/sources\/qobuz\/unofficial$/, older.go);
      check(askedOld && fresh && await page.locator('#qbpastedet').count() === 1, `started again: a look asked before the start doesn't end the new wait (asked ${askedOld}, new box ${fresh})`);
      check(!state.errors.length, `started again: no page error (${state.errors.join('; ')})`);
      await context.close();
    }

    // 10. Settings drawn again while the sign-in is started: Qobuz's tab stays and the new box waits
    {
      const scan = (scanning) => ({ body: { name: 'Fixture node', offline: false, scanning, library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } });
      const { context, page, state, q, answered } = await waitingBox(1280, { fixtures: { '/info': scan(true) } });
      await fx.go(page, '/sources/qobuz');
      await page.locator('#qbin').waitFor({ timeout: 5000 });
      await page.evaluate(() => { document.querySelector('.set-panel').dataset.before = '1'; document.querySelector('#qbin').dataset.before = '1'; });
      q.start = fx.held();
      await page.locator('#qbin').click();
      const started = await until(async () => q.starts === 1);
      state.fixtures['/info'] = scan(false); // (the scan's end draws the page again)
      const redrawn = await page.waitForFunction(() => { const p = document.querySelector('.set-panel'); return p && !p.dataset.before && document.querySelector('#qbin:not([data-before])'); }, null, { timeout: 10000 }).then(() => true, () => false);
      q.start.go();
      const there = await answered();
      const tabs = await page.evaluate(() => window.tabs.map((t) => [t.url, t.closed]));
      check(started && redrawn && there && tabs.length === 1 && tabs[0][0].endsWith('n=1') && !tabs[0][1], `drawn again meanwhile: Qobuz's page is open and the box waits (drawn again ${redrawn}, waiting ${there}, ${JSON.stringify(tabs)})`);
      check(!state.errors.length, `drawn again meanwhile: no page error (${state.errors.join('; ')})`);
      await context.close();
    }

    // 11. Started again while a pasted address is on its way: the older form's late refusal doesn't stop the new box from
    //     asking, and the sign-in that ends in the other tab is shown
    {
      const { context, page, state, q } = await waitingBox(1280, { current: { browser_pending: true } });
      const paste = fx.held();
      await page.route('**/v1/sources/qobuz/unofficial/browser/finish', async (r) => { await paste.wait; await r.fulfill({ status: 409, json: { error: 'That Qobuz sign-in was cancelled' } }).catch(() => {}); });
      await fx.go(page, '/sources/qobuz');
      await page.locator('#qbpastedet > summary').click();
      await page.locator('#qbfinish input[name="text"]').fill('http://127.0.0.1:7788/qobuz/callback/abc?code_autorisation=x');
      await page.evaluate(() => { document.querySelector('#qbfinish').dataset.before = '1'; });
      await page.locator('#qbfinish button[type="submit"]').click();
      await page.locator('#qbin').click();
      const fresh = await until(() => page.locator('#qbfinish:not([data-before])').count().then((n) => n === 1));
      const reads = q.reads;
      await fx.landed(page, /\/unofficial\/browser\/finish$/, paste.go);
      const asked = await until(async () => q.reads > reads, 15000);
      check(fresh && asked, `started again beside a paste: the new box goes on asking (new box ${fresh}, ${q.reads - reads} looks)`);
      q.set({ signed_in: true, enabled: true, user: 'qobuz-user', hires: true, browser_pending: undefined });
      const shown = await until(() => page.locator('#qbout').count().then((n) => n === 1), 15000);
      check(shown && await page.locator('#qbfinish').count() === 0, 'started again beside a paste: the sign-in that ends in the other tab is shown');
      const later = q.reads; await sleep(7000); // (two looks' time; one read more can be a redraw's)
      check(q.reads - later <= 1, `signed in: the page stops asking (${q.reads - later} more)`);
      check(!state.errors.length, `started again beside a paste: no page error (${state.errors.join('; ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} failed` : 'ui-qobuz-signin: all passed');
  process.exit(failed ? 1 : 0);
})();
