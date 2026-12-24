// The app's connect page (crates/pm-desktop/ui): one sign-in button, Passport, quiet address
// toggle, all four outcomes, Step 2 announcement & auto-open, failed record read, and saved state.
//   node tools/ui-connect-phone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const REPO = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'connect-phone-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const PAGE = 'file://' + path.join(REPO, 'crates/pm-desktop/ui/index.html');

const STUB = (answers) => {
  window.__calls = [];
  window.__args = [];
  window.__opened = [];
  const listeners = {};
  window.__emit = (name, payload) => (listeners[name] || []).forEach((f) => f({ payload }));
  const origOpen = window.open;
  window.open = (u, t) => { window.__opened.push(String(u)); return origOpen ? null : null; };
  window.__TAURI__ = {
    core: {
      invoke: (cmd, args) => {
        window.__calls.push(cmd);
        window.__args.push(args || null);
        if (cmd === 'open_saved' && answers.saved_late) return new Promise((resolve, reject) => { window.__savedFails = reject; });
        if (cmd === 'sign_in' && answers.sign_in_once && window.__calls.filter((c) => c === 'sign_in').length > 1) return new Promise(() => {});
        if (cmd === 'sign_in' && answers.sign_in_outcome) return Promise.resolve(answers.sign_in_outcome);
        if (cmd === 'sign_in' && answers.sign_in_error) return Promise.reject(answers.sign_in_error);
        if (cmd === 'retry_sign_in' && answers.retry_outcome) return Promise.resolve(answers.retry_outcome);
        if (cmd === 'retry_sign_in' && answers.retry_cancel_during_step2) {
          return new Promise((_, reject) => {
            setTimeout(() => {
              window.__emit('ring-url', {
                url: 'pubkyauth://signin?caps=%2Fpub%2Fpubky.app%2F%3Ar&relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox%2Fy&secret=def',
                qr_svg: '<svg></svg>',
                passport_url: '',
                step: 'Step 2 of 2: let this phone in to Living room',
                auto_open: false,
              });
              setTimeout(() => reject('Sign-in cancelled'), 50);
            }, 30);
          });
        }
        // A Try again whose answer comes when the test says so
        if (cmd === 'retry_sign_in' && answers.retry_late) return new Promise((resolve) => { window.__retryDone = resolve; });
        if (cmd === 'retry_sign_in' && answers.retry_error) return Promise.reject(answers.retry_error);
        if (cmd === 'use_phone_for_now' && answers.phone_now_outcome) return Promise.resolve(answers.phone_now_outcome);
        const notice = answers[`${cmd}_notice`];
        if (notice && !window.__calls.slice(0, -1).includes(cmd)) return Promise.resolve(notice);
        if (cmd === 'sign_in' || cmd === 'open_phone' || cmd === 'open_saved' || cmd === 'retry_sign_in') return new Promise(() => {});
        if (cmd === 'discover_nodes') return Promise.resolve([]);
        return Promise.resolve(cmd in answers ? answers[cmd] : null);
      },
    },
    event: { listen: (name, f) => { (listeners[name] = listeners[name] || []).push(f); return Promise.resolve(() => {}); } },
  };
};

async function open(browser, answers) {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await page.addInitScript(STUB, answers);
  await page.goto(PAGE);
  await page.waitForTimeout(250);
  return { ctx, page };
}

const calls = (page) => page.evaluate(() => window.__calls);
const visible = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && !e.closest('[hidden]') && e.getBoundingClientRect().height > 0; }, sel);

(async () => {
  const browser = await chromium.launch();
  const plainReq = 'pubkyauth://signin?caps=%2Fpriv%2Fpubky.music%2F%3Ar&relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox%2Fx&secret=abc';
  const plainPassport = 'https://passport.pubky.app/authorize#d=' + encodeURIComponent(plainReq);

  // 1. Clean initial connect page: Ring, Passport, quiet address toggle (no separate "Use without a node" button)
  {
    const { ctx, page } = await open(browser, {});
    check(await visible(page, '#ring'), 'Sign in with Pubky Ring shows');
    check(await visible(page, '#passport'), 'Log in with Pubky Passport shows');
    check(!(await page.$('#phone-go')), 'no separate "Use without a node" button');
    check((await page.textContent('#manual-box summary')).trim() === 'Connect to a node by address', 'quiet address summary label');
    check(await page.evaluate(() => !document.getElementById('manual-box').open), 'address section starts collapsed');
    const txt = (await page.textContent('#connect')).toLowerCase();
    check(!txt.includes('identity') && !txt.includes('record') && !txt.includes('capabilities'), 'plain words only on connect page');
    await page.screenshot({ path: path.join(SHOTS, 'connect-phone.png'), fullPage: true });

    await page.tap('#ring');
    const at = await page.evaluate(() => ({ text: document.getElementById('ring').textContent, disabled: document.getElementById('ring').disabled }));
    check(at.disabled && at.text === 'Starting…', 'press shows Starting… immediately');
    await page.evaluate(() => document.getElementById('ring').click());
    check((await calls(page)).filter((c) => c === 'sign_in').length === 1, 'sign_in starts once');

    await page.evaluate(([url, pUrl]) => window.__emit('ring-url', {
      url, qr_svg: '<svg id="qrfix"></svg>', passport_url: pUrl, auto_open: false,
    }), [plainReq, plainPassport]);
    check(await visible(page, '#ring-out'), 'QR/open box shows');
    check((await page.textContent('#ring')).trim() === 'Waiting for Pubky Ring…', 'button updates to waiting');
    await page.tap('#ring-open');
    await page.waitForTimeout(50);
    const openRingArgs = await page.evaluate(() => window.__args.filter((_, i) => window.__calls[i] === 'open_ring'));
    check(openRingArgs.length === 1 && openRingArgs[0].url === plainReq, 'ring-open passes url to open_ring');
    await page.screenshot({ path: path.join(SHOTS, 'connect-phone-ring.png'), fullPage: true });

    // Step 2 emitted after Ring returns: announced and auto-opens Ring
    const step2Req = 'pubkyauth://signin?caps=%2Fpub%2Fpubky.app%2F%3Ar&relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox%2Fy&secret=def';
    await page.evaluate((url) => window.__emit('ring-url', {
      url, qr_svg: '<svg id="qr2"></svg>', passport_url: '', step: 'Step 2 of 2: let this phone in to Living room', auto_open: true,
    }), step2Req);
    await page.waitForTimeout(50);
    check(await visible(page, '#ring-step') && (await page.textContent('#ring-step')) === 'Step 2 of 2: let this phone in to Living room', 'Step 2 announcement shown');
    const openRingCalls2 = await page.evaluate(() => window.__args.filter((_, i) => window.__calls[i] === 'open_ring'));
    check(openRingCalls2.length === 2 && openRingCalls2[1].url === step2Req, 'Step 2 auto-opens Ring');
    await ctx.close();
  }

  // 2. Passport button starts sign_in and opens Passport URL without return links
  {
    const { ctx, page } = await open(browser, {});
    await page.tap('#passport');
    check((await calls(page)).filter((c) => c === 'sign_in').length === 1, 'Passport button starts sign_in');
    await page.evaluate(([url, pUrl]) => window.__emit('ring-url', {
      url, qr_svg: '<svg></svg>', passport_url: pUrl, auto_open: false,
    }), [plainReq, plainPassport]);
    await page.waitForTimeout(50);
    const opened = await page.evaluate(() => window.__opened);
    check(opened.length === 1 && opened[0] === plainPassport && !opened[0].includes('x-success'), 'Passport opens plain request without return links');
    await ctx.close();
  }

  // 3. Outcome 3: node found but unreachable -> Try again + Use on this phone
  {
    const { ctx, page } = await open(browser, {
      sign_in_outcome: {
        outcome: 'node_unreachable',
        node_name: 'Living room',
        node_url: 'http://192.168.1.20:7788',
        message: "Can't reach http://192.168.1.20:7788",
        phone_available: true,
      },
      retry_outcome: { outcome: 'connected' },
    });
    await page.tap('#ring');
    await page.waitForTimeout(100);
    check(await visible(page, '#node-down'), 'node unreachable screen shows');
    check(await visible(page, '#node-down-retry') && await visible(page, '#node-down-phone'), 'offers Try again and Use on this phone');
    await page.tap('#node-down-phone');
    await page.waitForTimeout(50);
    check((await calls(page)).includes('use_phone_for_now'), 'Use on this phone calls use_phone_for_now');
    await ctx.close();
  }

  // 3b. Step 2 cancelled after retry_sign_in from #node-down resets the connect page cleanly
  {
    const { ctx, page } = await open(browser, {
      sign_in_outcome: {
        outcome: 'node_unreachable',
        node_name: 'Living room',
        node_url: 'http://192.168.1.20:7788',
        message: "Can't reach http://192.168.1.20:7788",
        phone_available: true,
      },
      retry_cancel_during_step2: true,
    });
    await page.tap('#ring');
    await page.waitForTimeout(100);
    await page.tap('#node-down-retry');
    await page.waitForTimeout(150);
    const reset = await page.evaluate(() => ({
      disabled: document.getElementById('ring').disabled,
      text: document.getElementById('ring').textContent,
      ringOutHidden: document.getElementById('ring-out').hidden,
      errHidden: document.getElementById('err').hidden,
    }));
    check(!reset.disabled && reset.text === 'Sign in with Pubky Ring' && reset.ringOutHidden && reset.errHidden,
      `Step 2 cancel after retry resets connect UI cleanly (${JSON.stringify(reset)})`);
    await ctx.close();
  }

  // 3c. Back while Try again still runs: it is told to end, and its late answer changes nothing
  for (const kind of ['node-down', 'record-err']) {
    const down = { outcome: 'node_unreachable', node_name: 'Living room', node_url: 'http://192.168.1.20:7788', message: "Can't reach http://192.168.1.20:7788", phone_available: true };
    const { ctx, page } = await open(browser, { sign_in_outcome: kind === 'node-down' ? down : { outcome: 'record_failed', message: 'network timed out' }, retry_late: true, sign_in_once: true });
    await page.tap('#ring');
    await page.waitForSelector(`#${kind}:not([hidden])`);
    await page.tap(`#${kind}-retry`);
    await page.waitForFunction(() => !!window.__retryDone);
    await page.tap(`#${kind}-back`);
    check(await visible(page, '#connect') && (await calls(page)).includes('clear_sign_in'), `${kind}: Back during Try again shows the start and ends it`);
    check(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'ring', `${kind}: Back puts the focus on Sign in with Pubky Ring`);
    // A new sign-in runs when the old answer comes: it stays
    // (a request of the ended Try again, on its way when Back was pressed: not shown, nothing disabled)
    const late = { url: plainReq, qr_svg: '<svg></svg>', passport_url: plainPassport, step: 'Step 2 of 2', auto_open: true };
    await page.evaluate((p) => window.__emit('ring-url', p), late);
    check(!(await visible(page, '#ring-out')) && await page.isEnabled('#ring') && await page.isEnabled('#passport'), `${kind}: a request of the ended sign-in disables nothing`);
    await page.tap('#ring');
    await page.evaluate((late) => { window.__retryDone(late); return new Promise((r) => setTimeout(r, 50)); }, down);
    const now = await page.evaluate(() => ({ text: document.getElementById('ring').textContent, off: document.getElementById('ring').disabled }));
    check(await visible(page, '#connect') && !(await visible(page, '#node-down')) && now.off && now.text === 'Starting…', `${kind}: the late answer leaves the new sign-in alone (${JSON.stringify(now)})`);
    await ctx.close();
  }

  // 3d. The saved node is slow; Connect to another node, then its request for a sign-in comes late
  {
    const { ctx, page } = await open(browser, { saved: { node_url: 'http://192.168.1.20:7788' }, saved_late: true });
    await page.waitForSelector('#other:not([hidden])', { timeout: 9000 });
    // (while the page waits for it, such a request is shown: the node refused this device)
    await page.evaluate((p) => window.__emit('ring-url', p), { url: plainReq, qr_svg: '<svg></svg>', passport_url: plainPassport });
    check(await visible(page, '#ring-out') && await page.isDisabled('#ring'), 'saved node: its request for a new sign-in is shown while the page waits');
    await ctx.close();
    const two = await open(browser, { saved: { node_url: 'http://192.168.1.20:7788' }, saved_late: true });
    await two.page.waitForSelector('#other:not([hidden])', { timeout: 9000 });
    await two.page.tap('#other');
    await two.page.waitForSelector('#connect:not([hidden])');
    await two.page.evaluate((p) => window.__emit('ring-url', p), { url: plainReq, qr_svg: '<svg></svg>', passport_url: plainPassport });
    await two.page.evaluate(() => { window.__savedFails('Sign-in cancelled'); return new Promise((r) => setTimeout(r, 50)); });
    check((await calls(two.page)).includes('forget') && await visible(two.page, '#connect') && !(await visible(two.page, '#ring-out')) && await two.page.isEnabled('#ring') && await two.page.isEnabled('#passport'), 'saved node left: its late request shows nothing and both sign-ins stay enabled');
    await two.ctx.close();
  }

  // 4. Outcome 4: no node on desktop -> short node setup page + Connect to a node by address
  {
    const { ctx, page } = await open(browser, {
      sign_in_outcome: { outcome: 'no_node_desktop' },
    });
    await page.tap('#ring');
    await page.waitForTimeout(100);
    check(await visible(page, '#no-node-desktop'), 'desktop no-node page shows');
    await page.tap('#no-node-address');
    await page.waitForTimeout(50);
    check(await visible(page, '#connect') && await page.evaluate(() => document.getElementById('manual-box').open), 'Connect to a node by address opens the form');
    await ctx.close();
  }

  // 5. Failed record read is NOT no-node -> says what failed + Try again
  {
    const { ctx, page } = await open(browser, {
      sign_in_outcome: { outcome: 'record_failed', message: 'Couldn’t check your account: network timed out' },
    });
    await page.tap('#ring');
    await page.waitForTimeout(100);
    check(await visible(page, '#record-err') && !(await visible(page, '#no-node-desktop')), 'record read error shows #record-err, not no-node');
    await page.tap('#record-err-retry');
    await page.waitForTimeout(50);
    check((await calls(page)).includes('retry_sign_in'), 'Try again calls retry_sign_in');
    await ctx.close();
  }

  // 6. Existing phone mode and saved node startup unchanged
  {
    const { ctx, page } = await open(browser, { phone_saved: { pubky: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo' } });
    const c = await calls(page);
    check(c.includes('open_phone') && !(await visible(page, '#connect')), 'phone mode chosen before opens again');
    await ctx.close();
  }
  const NOTICE = "Your TIDAL and Qobuz sign-ins on this phone couldn't be read.";
  {
    const { ctx, page } = await open(browser, { phone_saved: { pubky: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo' }, open_phone_notice: NOTICE });
    check(await visible(page, '#aside') && (await page.textContent('#aside-msg')) === NOTICE, 'aside notice shows before opening phone mode');
    await page.screenshot({ path: path.join(SHOTS, 'connect-phone-aside.png'), fullPage: true });
    await page.tap('#aside-go');
    await page.waitForTimeout(50);
    check((await calls(page)).filter((c) => c === 'open_phone').length === 2, 'Continue opens phone mode');
    await ctx.close();
  }
  {
    const { ctx, page } = await open(browser, { saved: { node_url: 'http://192.168.1.10:7788' }, phone_saved: { pubky: 'x' } });
    const c = await calls(page);
    check(c.includes('open_saved') && !c.includes('open_phone') && !c.includes('phone_saved'), 'saved node still comes first');
    await ctx.close();
  }

  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
