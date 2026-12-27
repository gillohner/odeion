// The app's connect page (crates/pm-desktop/ui): one sign-in button, Passport, quiet address
// toggle, all outcomes (someone else's node asked about first), Step 2 announcement & auto-open, failed record read, and saved state.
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
        // Someone else's node, asked about first: the press on it answers when the test says so
        if (cmd === 'sign_in_there') return new Promise((resolve, reject) => { window.__thereDone = resolve; window.__thereFails = reject; });
        if (cmd === 'open_saved' && answers.saved_outcome) return Promise.resolve(answers.saved_outcome);
        const notice = answers[`${cmd}_notice`];
        if (notice && !window.__calls.slice(0, -1).includes(cmd)) return Promise.resolve(notice);
        if (cmd === 'sign_in' || cmd === 'open_phone' || cmd === 'open_saved' || cmd === 'retry_sign_in') return new Promise(() => {});
        if (cmd === 'discover_nodes') return Promise.resolve(answers.nodes || []);
        return Promise.resolve(cmd in answers ? answers[cmd] : null);
      },
    },
    event: { listen: (name, f) => { (listeners[name] = listeners[name] || []).push(f); return Promise.resolve(() => {}); } },
  };
};

async function open(browser, answers, size) {
  const ctx = await browser.newContext(size ? { viewport: size, hasTouch: true } : { viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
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

  // 7. The node is someone else's: the page names them, and Pubky Ring is asked only after the press
  const OWNER = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
  const others = { outcome: 'others_node', node_name: 'Living room', node_url: 'http://192.168.1.20:7788', owner: OWNER, owner_name: 'Olga Marchetti', owner_key: 'o1gg…1ngo', account: 'Anna' };
  const step2 = { url: plainReq.replace('secret=abc', 'secret=def'), qr_svg: '<svg></svg>', passport_url: plainPassport, step: 'Step 2 of 2: let this phone in to Living room', auto_open: true };
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    const { ctx, page } = await open(browser, { sign_in_outcome: others, sign_in_once: true }, { width, height });
    const rings = () => page.evaluate(() => window.__calls.filter((c) => c === 'open_ring').length);
    await page.tap('#ring');
    await page.waitForSelector('#others:not([hidden])', { timeout: 3000 });
    const title = await page.textContent('#others-title'); const msg = await page.textContent('#others-msg'); const go = await page.textContent('#others-go');
    check(title === 'This node says it belongs to Olga Marchetti', `${width}: the page names whose node it is ("${title}")`);
    check(/Living room/.test(msg) && /o1gg…1ngo/.test(msg) && /signing in as Anna\./.test(msg) && go === 'Sign in as Anna', `${width}: node, the owner's key and the account that signs in ("${msg}" / "${go}")`);
    check(/music access/.test(await page.textContent('#others-help')) && /doesn’t become a zone/.test(await page.textContent('#others-help')), `${width}: says what is needed and that this device is no zone`);
    // (a request on its way isn't shown either: nothing for this node reaches Ring before the press)
    await page.evaluate((p) => window.__emit('ring-url', p), step2);
    await page.waitForTimeout(100);
    check(!(await calls(page)).includes('sign_in_there') && await rings() === 0 && await visible(page, '#others') && !(await visible(page, '#ring-out')), `${width}: no Pubky Ring request before the press`);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(wide <= 0, `${width}: nothing runs off the side (${wide})`);
    await page.screenshot({ path: path.join(SHOTS, `connect-others-${width}.png`), fullPage: true });
    await page.tap('#others-go');
    check(await page.isDisabled('#others-go') && (await page.textContent('#others-go')) === 'Starting…', `${width}: the press shows at once and fires once`);
    const sent = await page.evaluate(() => window.__args.filter((_, i) => window.__calls[i] === 'sign_in_there'));
    check(sent.length === 1 && sent[0].owner === OWNER && sent[0].nodeUrl === others.node_url, `${width}: the yes is for the owner and node the page named`);
    await page.evaluate((p) => window.__emit('ring-url', p), step2);
    check(await visible(page, '#ring-out') && (await page.textContent('#ring-step')) === step2.step, `${width}: now Pubky Ring's request shows`);
    // Refused: back at the start, with the reason
    await page.evaluate(() => { window.__thereFails('Anna has no music access on this node. Olga Marchetti can give it in Settings › This node'); return new Promise((r) => setTimeout(r, 50)); });
    check(await visible(page, '#connect') && !(await visible(page, '#ring-out')) && /Olga Marchetti can give it/.test(await page.textContent('#err')) && await page.isEnabled('#ring'), `${width}: no music access: the reason, and both sign-ins work again`);
    await page.screenshot({ path: path.join(SHOTS, `connect-others-refused-${width}.png`), fullPage: true });
    await ctx.close();
  }
  // 7b. Back ends it, and a later answer changes nothing
  {
    const { ctx, page } = await open(browser, { sign_in_outcome: others, sign_in_once: true });
    await page.tap('#ring');
    await page.waitForSelector('#others:not([hidden])', { timeout: 3000 });
    await page.tap('#others-go');
    await page.tap('#others-back');
    check(await visible(page, '#connect') && (await calls(page)).includes('clear_sign_in'), 'someone else\'s node: Back shows the start and ends the sign-in');
    await page.evaluate((late) => { window.__thereDone(late); return new Promise((r) => setTimeout(r, 50)); }, others);
    check(await visible(page, '#connect') && !(await visible(page, '#others')), 'someone else\'s node: its late answer is not shown');
    await ctx.close();
  }
  // 7c. By address without a token: nobody said who signs in, so the page names the owner first
  {
    const { ctx, page } = await open(browser, { connect_manual: { ...others, account: '', owner_name: 'o1gg…1ngo' } });
    await page.tap('#manual-box summary');
    await page.fill('#url', '192.168.1.20:7788');
    await page.tap('#manual button[type=submit]');
    await page.waitForSelector('#others:not([hidden])', { timeout: 3000 });
    const msg = await page.textContent('#others-msg');
    check((await page.textContent('#others-go')) === 'Sign in with Pubky Ring' && msg.split('o1gg…1ngo').length === 2 && !/signing in as/.test(msg), `by address: names the owner's key once and asks for Pubky Ring ("${msg}")`);
    await page.screenshot({ path: path.join(SHOTS, 'connect-others-address.png'), fullPage: true });
    await page.tap('#others-go');
    await page.evaluate((p) => window.__emit('ring-url', p), { ...step2, step: undefined, auto_open: false });
    check(await visible(page, '#ring-out') && (await page.evaluate(() => window.__opened.length)) === 0, 'by address: the request shows and opens nothing by itself');
    await ctx.close();
  }
  // 7c2. A node in the list that wants a sign-in after all: the page asks too, the press isn't lost
  {
    const lan = { id: 'n1', name: 'Living room', url: 'http://192.168.1.20:7788', token_required: false };
    const { ctx, page } = await open(browser, { nodes: [lan], connect_manual: { ...others, account: '' } });
    await page.tap('#manual-box summary');
    await page.tap('#lan-list button', { timeout: 3000 });
    await page.waitForTimeout(100);
    check(await visible(page, '#others'), 'a node from the list that wants a sign-in: the page says whose it is');
    await ctx.close();
    const two = await open(browser, { nodes: [{ ...lan, token_required: true }] });
    await two.page.tap('#manual-box summary');
    await two.page.tap('#lan-list button', { timeout: 3000 });
    check(await visible(two.page, '#tok-hint-signin') && !(await visible(two.page, '#tok-hint-none')) && (await two.page.evaluate(() => document.activeElement.id)) === 'manual-go', 'a node from the list with a token: the hint offers Pubky Ring, Connect is next');
    await two.ctx.close();
  }
  // 7d. The saved node belongs to someone else now
  {
    const { ctx, page } = await open(browser, { saved: { node_url: 'http://192.168.1.20:7788' }, saved_outcome: others });
    check(await visible(page, '#others') && !(await visible(page, '#saved')) && !(await calls(page)).includes('sign_in_there'), 'saved node with another owner: the page asks before anything else');
    await ctx.close();
    // Another address typed while the saved node's sign-in still waits: that one's end changes nothing
    const two = await open(browser, { saved: { node_url: 'http://192.168.1.9:7788' }, saved_late: true, connect_manual: { ...others, account: '' } });
    await two.page.waitForFunction(() => !!window.__savedFails);
    await two.page.evaluate((p) => window.__emit('ring-url', p), { url: plainReq, qr_svg: '<svg></svg>', passport_url: plainPassport });
    await two.page.tap('#manual-box summary');
    await two.page.fill('#url', '192.168.1.20:7788');
    await two.page.tap('#manual button[type=submit]');
    await two.page.waitForSelector('#others:not([hidden])', { timeout: 3000 });
    await two.page.tap('#others-go');
    await two.page.evaluate(() => { window.__savedFails('Sign-in cancelled'); return new Promise((r) => setTimeout(r, 50)); });
    await two.page.evaluate((p) => window.__emit('ring-url', p), step2);
    check(await visible(two.page, '#ring-out'), 'the saved node\'s late end leaves the new sign-in alone');
    await two.ctx.close();
  }

  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
