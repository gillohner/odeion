// Log out has a time limit, and says the node's reason with one end mark.
// 1. A node that answers nothing (neither the owner's renewal question, asked first, nor the
//    session end): after 15 s in all the page says "The node didn’t answer. You are still logged
//    in." with Try again, which asks again with the same limit (before, Log out waited for good).
// 2. A reason that ends in ?, ! or … gets no full stop after it ("Is the disk full? You are …").
// 3. A node that never answers the renewal question but ends the session: after 5 s Log out goes
//    on without the code, and the page starts over at Log in ("You logged out."), the saved
//    session gone.
// 4. Log out pressed again while it waits (the account menu's again; Settings' Log out, then the
//    menu's): the button pressed shows its loader, and the node is asked once, not twice.
// 5. Settings drawn again while its Log out waits (the sign-ins list's Try again, the page at a library
//    scan's end): the new Log out is busy at once, as the one pressed (its loader; a press on it is
//    dropped), and the node is still asked once.
// The waits are skipped with Playwright's clock. Checks at 360, 360 in the Android app, 412 and
// 1280 px; no browser dialog, no page errors.
//   node tools/ui-logout-limit.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'logout-limit-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

(async () => {
  const browser = await chromium.launch();
  for (const [width, android] of [[360, false], [360, true], [412, false], [1280, false]]) {
    const at = `${width}${android ? '-android' : ''}`;
    const phone = width < 600;
    // what the node does: 'hang' (answers nothing), 'renewal' (never answers the renewal
    // question, then ends the session), or a reason it refuses the session end with
    let mode = 'hang'; const deletes = []; const renewals = [];
    const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures: {} });
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    // The fixture saves its token at every load: a page that starts over keeps what the last one
    // left (a Log out has removed it), so the Log in page can be seen
    await context.addInitScript(() => {
      const had = sessionStorage.getItem('fx.token');
      if (had === '') localStorage.removeItem('pm.token'); else if (had) localStorage.setItem('pm.token', had);
      addEventListener('pagehide', () => sessionStorage.setItem('fx.token', localStorage.getItem('pm.token') || ''));
    });
    // The session end's wait stopped by the page's limit (its fetch aborted), counted apart from the
    // dialog that says so: the limit is checked on the test's clock, the dialog may draw late
    await context.addInitScript(() => {
      const f = window.fetch; window.__tokenCut = 0;
      window.fetch = function (url, opts) { if (/\/v1\/me\/token$/.test(String(url)) && opts && opts.signal) opts.signal.addEventListener('abort', () => { window.__tokenCut++; }); return f.apply(this, arguments); };
    });
    const cuts = () => page.evaluate(() => window.__tokenCut);
    const native = []; page.on('dialog', (d) => { native.push(d.message()); d.dismiss().catch(() => {}); });
    await page.route(/\/v1\/me\/token$/, (r) => {
      if (r.request().method() !== 'DELETE') return r.fallback();
      deletes.push(mode);
      if (mode === 'hang') return; // never answered
      if (mode === 'renewal') return r.fulfill({ status: 204, body: '' });
      return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: mode }) });
    });
    await page.route(/\/v1\/auth\/pubky\/renewal$/, (r) => {
      renewals.push(mode);
      if (mode === 'renewal' || mode === 'hang') return; // never answered
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ renewal: null }) });
    });
    await page.clock.install();
    await fx.go(page, '/');
    const ready = await page.waitForSelector('#me', { state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
    check(ready, `${at}: the account button is there`);
    if (!ready) { await context.close(); continue; }
    await page.evaluate(() => { window.__sameLoad = true; });
    const dlg = page.locator('dialog.dialog[open]');
    const logOut = async () => {
      await page.click('#me');
      const atMs = await page.evaluate(() => Date.now());
      await page.locator('.popover.menu .pop-item', { hasText: 'Log out' }).click();
      return atMs;
    };
    const asked = (ms = 1500) => dlg.waitFor({ timeout: ms }).then(() => true).catch(() => false);
    // Once the clock is past the limit: before the question, the menu's history entry goes first,
    // and when its back event is late on a busy machine the page waits for its 600 ms fallback
    // (a timer on the test's clock). So the question is waited for, and the clock moved on by at
    // most 1 s more, in two steps, before it counts as not asked; the check says how much more it
    // took (a CI run once read the dialog 3 s after the jump and found none). A loaded CI runner was
    // later seen drawing it only after that too (the next case then read it as its own). The limit
    // itself is checked apart (cuts), so the dialog is then waited for up to 10 s more of real time
    // (the page's timers run with it too, but in case 5, where the clock is paused, the dialog
    // waits on no page timer), and the check says how long that took in all; when it never
    // comes, whether Log out was still waiting (its loader)
    const askedLate = async () => {
      const t0 = Date.now(); const real = () => Date.now() - t0;
      if (await asked(3000)) return { more: 0, real: 0 };
      for (let more = 500; more <= 1000; more += 500) { await page.clock.fastForward(500); if (await asked(1500)) return { more, real: 0 }; }
      if (await asked(10000)) return { more: 1000, real: real() };
      return { more: -1, real: real(), busy: await page.evaluate(() => [...document.querySelectorAll('[aria-busy="true"]')].map((b) => b.id || b.textContent.trim()).filter(Boolean).join(', ')) };
    };
    const later = ({ more, real, busy }) => (more < 0 ? `, none 1 s later on the clock nor after ${(real / 1000).toFixed(1)} s in all${busy ? `; still waiting: ${busy}` : '; nothing waiting'}` : `${more > 0 ? `, ${more} ms more on the clock` : ''}${real > 0 ? `, ${(real / 1000).toFixed(1)} s in all` : ''}`);
    // A case starts with no dialog left from the one before (a late one would be read as its own)
    const noneLeft = async (what) => {
      const left = await dlg.count() ? (await dlg.first().locator('p').textContent({ timeout: 500 }).catch(() => '')) || '(a dialog)' : '';
      check(!left, `${at}: ${what}: no dialog left from before (${left})`);
      if (left) { await page.keyboard.press('Escape'); await page.waitForTimeout(200); }
    };
    const stillIn = async () => !(await page.isVisible('#loginpage')) && await page.evaluate(() => !!localStorage.getItem('pm.token') && window.__sameLoad === true);

    const until = async (fn) => { for (let i = 0; i < 30 && !fn(); i++) await page.waitForTimeout(100); return fn(); };
    const pauseClock = async (offsets) => {
      for (let i = 0; ; i++) {
        const t = await page.evaluate(() => Date.now()) + offsets[i];
        try { await page.clock.pauseAt(t); return t; } catch (e) { if (i === offsets.length - 1) throw e; }
      }
    };
    // 1. The node answers nothing: 15 s in all (the renewal question's 5, then the session end's)
    const noAnswer = async (what, pressAt) => {
      const asks = deletes.length; const cut0 = await cuts(); // (before this Log out's session end is asked)
      // The page's clock stands still until the stop is checked (as in case 5): only the jumps
      // below move it, so a look's real time adds nothing and a limit later than the jumps fails
      // (with the clock running in real time, the looks let a 20 s limit pass). Escalate the
      // pauseAt lead if a slow runner passes an offset over IPC, and count the 16.5 s from pressAt
      const pausedAt = await pauseClock([100, 250, 500, 1000]);
      let atPress = Math.max(0, pausedAt - pressAt);
      const jumpTo = async (ms) => { const d = Math.max(0, ms - atPress); if (d) { await page.clock.fastForward(d); atPress += d; } };
      await jumpTo(4000); await page.waitForTimeout(200);
      check(deletes.length === asks, `${at}: ${what}: 4 s on it still waits for the renewal code (${deletes.length - asks} session ends asked)`);
      // (the press itself lands a moment after pressAt was read, later on a busy machine, and the 5 s run from
      // it: the clock goes on by up to 1 s more, half a second at a time, before it counts as not asked)
      let went = false; for (const ms of [5500, 6000, 6500]) { await jumpTo(ms); if ((went = await until(() => deletes.length === asks + 1))) break; }
      check(went, `${at}: ${what}: after 5 s it goes on without the code and asks the node to end the session (${deletes.length - asks})`);
      await jumpTo(14000);
      check(!(await asked(300)) && await cuts() === cut0, `${at}: ${what}: 14 s on it still waits for the node (${await cuts() - cut0} stopped)`);
      // The jump past 15 s and a 3 s look, then (as waitBoth steps for cases 4 and 5) at most 1 s
      // more in 500 ms steps (at most 16.5 s from the press) with a look after each: a loaded CI
      // runner once ran the page's stop only after the next 500 ms jump ("0 stopped" after the look;
      // the dialog came with that jump). The check says how much more it took; that it still waits
      // at 14 s is checked above
      await jumpTo(15500);
      let cut = 0; let more = 0;
      for (let look = 30; ; look = 15) {
        for (let i = 0; i < look && !(cut = await cuts() - cut0); i++) await page.waitForTimeout(100);
        if (cut || atPress + 500 > 16500) break;
        await page.clock.fastForward(500); atPress += 500; more += 500;
      }
      check(cut === 1, `${at}: ${what}: at 15 s it stops waiting for the node (${cut} stopped${more ? `, ${more} ms more on the clock` : ''})`);
      await page.clock.resume(); // (the dialog's wait and the cases after it: the clock runs in real time again)
      const waited = await askedLate(); const late = waited.more >= 0;
      check(late, `${at}: ${what}: after 15 s with no answer it asks in the page's dialog${later(waited)}`);
      if (!late) return false;
      const d = await dlg.evaluate((e) => ({ title: e.querySelector('h2').textContent, text: (e.querySelector('p') || {}).textContent || '', go: [...e.querySelectorAll('.choice')].map((b) => b.textContent.trim()) }));
      check(d.title === 'Couldn’t log out' && d.text === 'The node didn’t answer. You are still logged in.' && d.go.join() === 'Try again', `${at}: ${what}: "Couldn’t log out", that the node didn't answer, still logged in, Try again (${d.title} | ${d.text} | ${d.go})`);
      return true;
    };
    const press0 = await logOut();
    check(await until(() => renewals.length === 1), `${at}: the owner's Log out asks for the renewal code first (${renewals.length} asks)`);
    if (await noAnswer('Log out', press0)) {
      await page.screenshot({ path: path.join(SHOTS, `${at}-no-answer.png`) });
      // Try again: the same limit once more
      const r0 = renewals.length;
      const press1 = await page.evaluate(() => Date.now());
      await dlg.locator('.choice').click();
      check(await until(() => renewals.length === r0 + 1) && await dlg.count() === 0, `${at}: Try again asks the node again (${renewals.length - r0} renewal asks)`);
      if (await noAnswer('Try again', press1)) {
        await page.keyboard.press('Escape'); await page.waitForTimeout(200);
        check(await dlg.count() === 0 && await stillIn(), `${at}: Escape leaves the person logged in, on the same page`);
      }
    }

    // 2. A reason ending in its own mark gets no full stop after it
    for (const [why, want] of [['is the disk full?', 'Is the disk full? You are still logged in.'], ['Not allowed!', 'Not allowed! You are still logged in.'], ['still saving…', 'Still saving… You are still logged in.'], ['database is locked...', 'Database is locked. You are still logged in.']]) {
      mode = why;
      await noneLeft(`"${why}"`);
      await logOut();
      if (await asked(3000)) {
        const text = await dlg.locator('p').textContent();
        check(text === want, `${at}: "${why}" reads "${want}" (${text})`);
        if (why.endsWith('?')) await page.screenshot({ path: path.join(SHOTS, `${at}-question.png`) });
        await page.keyboard.press('Escape'); await page.waitForTimeout(200);
      } else check(false, `${at}: a refusal ("${why}") asks in the page's dialog`);
    }

    // 4. Pressed again while it waits: one Log out, not two
    // (r0, d0 and cut0 are read at the case's start, before its first press: a case that runs long
    // on a slow runner can pass the 15 s limit before waitBoth, and a later read would miss that stop)
    const waitBoth = async (what, r0, d0, cut0) => {
      await page.clock.fastForward(5500);
      check(await until(() => deletes.length === d0 + 1), `${at}: ${what}: one session end asked (${deletes.length - d0})`);
      await page.waitForTimeout(300);
      check(renewals.length === r0 + 1 && deletes.length === d0 + 1, `${at}: ${what}: the node is asked once (${renewals.length - r0} renewal asks, ${deletes.length - d0} session ends)`);
      // The jump past its limit (15 s after the first press) in steps, with a real wait between: a
      // loaded CI runner once ran the page's stop timer only after one 10 s jump and its 3 s look
      // ("0 stopped", the dialog came later). 11 s more, then 1 s at a time, at most 13 s; that it
      // stops at 15 s itself is case 1's check
      let cut = 0; let jumped = 0;
      for (const step of [5500, 5500, 1000, 1000]) {
        await page.clock.fastForward(step); jumped += step;
        if (jumped < 11000) { await page.waitForTimeout(100); continue; }
        for (let i = 0; i < 20 && !(cut = await cuts() - cut0); i++) await page.waitForTimeout(100);
        if (cut) break;
      }
      check(cut === 1, `${at}: ${what}: it stops waiting for the node, once (${cut} stopped${jumped > 11000 ? `, after ${jumped / 1000} s on the clock` : ''})`);
      const waited = await askedLate(); const late = waited.more >= 0;
      check(late && await dlg.count() === 1, `${at}: ${what}: it asks in the page's dialog (${await dlg.count()}${later(waited)})`);
      if (late) { await page.keyboard.press('Escape'); await page.waitForTimeout(200); }
      // (a second Log out's question would come after the first: each is closed, so the next part starts clean)
      for (let i = 0; i < 4; i++) { await page.clock.fastForward(16000); await page.waitForTimeout(300); if (!(await dlg.count())) break; await page.keyboard.press('Escape'); await page.waitForTimeout(200); }
      check(await dlg.count() === 0 && await stillIn(), `${at}: ${what}: Escape leaves the person logged in`);
    };
    const spins = (sel) => page.evaluate((q) => { const b = document.querySelector(q); return !!b && b.getAttribute('aria-busy') === 'true' && b.classList.contains('is-spinning'); }, sel);
    mode = 'hang';
    {
      await noneLeft('menu twice');
      const r0 = renewals.length; const d0 = deletes.length; const cut0 = await cuts();
      await logOut(); await page.clock.fastForward(300); await page.waitForTimeout(100);
      check(await spins('#me'), `${at}: menu twice: the account button shows its loader while Log out waits`);
      await logOut(); await page.clock.fastForward(300); await page.waitForTimeout(100);
      check(await spins('#me'), `${at}: menu twice: after the second press the account button still shows its loader`);
      await waitBoth('menu twice', r0, d0, cut0);
    }
    {
      await fx.go(page, '/settings/accounts'); await page.evaluate(() => { window.__sameLoad = true; });
      const there = await page.waitForSelector('#logout', { state: 'attached', timeout: 8000 }).then(() => true).catch(() => false);
      check(there, `${at}: Settings › Account has Log out`);
      if (there) {
        await page.$eval('#logout', (b) => { for (let d = b.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true; b.scrollIntoView({ block: 'center' }); });
        const r0 = renewals.length; const d0 = deletes.length; const cut0 = await cuts();
        await page.click('#logout'); await page.clock.fastForward(300); await page.waitForTimeout(100);
        check(await spins('#logout'), `${at}: Settings: its Log out shows its loader while it waits`);
        await page.screenshot({ path: path.join(SHOTS, `${at}-settings-busy.png`) });
        // (a second click on Settings' own Log out is dropped while it is busy, as before; the
        // menu's Log out is the second press that reached the node)
        await page.click('#logout', { force: true }); await logOut(); await page.clock.fastForward(300); await page.waitForTimeout(100);
        check(await spins('#me') && await spins('#logout'), `${at}: Settings, then the menu: the account button shows its loader too, and Settings' still does`);
        await waitBoth('Settings, then the menu', r0, d0, cut0);
      }
    }

    // 5. Settings drawn again while its Log out waits (the sign-ins list's Try again; the whole page at a
    //    library scan's end): the new Log out is busy at once, as the one pressed; a press on it is dropped
    mode = 'hang';
    {
      const info = (scanning) => ({ body: { name: 'Fixture node', scanning, library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } });
      state.fixtures['/info'] = info(true);
      await fx.go(page, '/settings/accounts'); await page.evaluate(() => { window.__sameLoad = true; });
      const there = await page.waitForSelector('#logout', { state: 'attached', timeout: 8000 }).then(() => true).catch(() => false);
      check(there, `${at}: drawn again: Settings › Account has Log out`);
      if (there) {
        const open = () => page.$eval('#logout', (b) => { for (let d = b.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true; b.scrollIntoView({ block: 'center' }); });
        // (the button drawn now is marked: a draw again is a button without the mark)
        const mark = () => page.$eval('#logout', (b) => { b.dataset.fxOld = '1'; });
        const fresh = () => page.evaluate(() => { const b = document.querySelector('#logout'); return !!b && !b.dataset.fxOld; });
        await open();
        // (the page's clock is paused from here, so only fastForward moves it: page.clock.install lets
        // it run in real time too, and on a very slow runner the 15 s limit could pass in real time
        // mid-case, the "Couldn't log out" dialog up before waitBoth's jumps, so they no longer
        // measured the limit; a moment ahead, as the clock runs on meanwhile, read again if that
        // moment had passed before the pause: pauseAt refuses a time behind the clock)
        await pauseClock([1000, 2000, 4000]);
        const r0 = renewals.length; const d0 = deletes.length; const cut0 = await cuts();
        await page.click('#logout'); await page.clock.fastForward(300); await page.waitForTimeout(100);
        check(await spins('#logout'), `${at}: drawn again: Settings' Log out shows its loader while it waits`);
        // the sign-ins list drawn again (its Try again: the fixture has no sign-ins list, so it says it couldn't read it)
        await mark();
        const retry = await page.evaluate(() => { const b = document.querySelector('[data-si-retry]'); if (b) b.click(); return !!b; });
        for (let i = 0; i < 30 && !(await fresh()); i++) await page.waitForTimeout(100);
        check(retry && await fresh(), `${at}: drawn again: the sign-ins list's Try again draws Log out again (${retry})`);
        check(await page.evaluate(() => { const b = document.querySelector('#logout'); return !!b && b.getAttribute('aria-busy') === 'true' && b.getAttribute('aria-disabled') === 'true' && b.classList.contains('is-busy'); }), `${at}: drawn again by the sign-ins list: the new Log out is busy at once, as the one pressed (aria-busy, aria-disabled)`);
        await page.clock.fastForward(300); await page.waitForTimeout(100);
        check(await spins('#logout'), `${at}: drawn again by the sign-ins list: the new Log out shows its loader`);
        // the whole page drawn again: the library scan the page started with has ended
        await mark();
        state.fixtures['/info'] = info(false);
        for (let i = 0; i < 6 && !(await fresh()); i++) { await page.clock.fastForward(1000); await page.waitForTimeout(200); }
        check(await fresh(), `${at}: drawn again: a scan's end draws Settings again, Log out too`);
        await page.clock.fastForward(300); await page.waitForTimeout(100);
        check(await spins('#logout'), `${at}: drawn again at a scan's end: the new Log out shows its loader`);
        await open(); await page.waitForTimeout(100);
        await page.screenshot({ path: path.join(SHOTS, `${at}-settings-drawn-again.png`) });
        // a press on the new one is dropped, as a second press on the one pressed: the node is asked once
        // (still waiting here: the limit is passed by waitBoth's jumps alone, not by the case's real time)
        check(await cuts() === cut0 && !(await dlg.count()), `${at}: drawn again: before the jump past the limit it still waits for the node (${await cuts() - cut0} stopped, ${await dlg.count()} dialogs)`);
        // (not while a dialog is up: the forced click would land on it, on Try again too)
        if (!(await dlg.count())) { await open(); await page.click('#logout', { force: true }); await page.waitForTimeout(100); }
        await waitBoth('Settings drawn again, then its new Log out', r0, d0, cut0);
        check(await page.evaluate(() => { const b = document.querySelector('#logout'); return !!b && !b.hasAttribute('aria-busy') && !b.classList.contains('is-busy') && !b.classList.contains('is-spinning'); }), `${at}: drawn again: once Log out has ended, Log out is idle again`);
      }
      delete state.fixtures['/info'];
      await page.clock.resume(); // (the next case as before: its clock runs in real time too)
    }

    // 3. The renewal question is never answered: after 5 s Log out goes on, and ends the session
    mode = 'renewal'; const before = deletes.length;
    // (as the node does: a page with no token is refused, so it shows Log in)
    await page.route(/\/v1\/(info|me|zones)$/, (r) => (r.request().headers().authorization ? r.fallback() : r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) })));
    await logOut();
    check(await until(() => renewals.includes('renewal')) && deletes.length === before, `${at}: the renewal question is asked, the session end not yet (${deletes.length - before} ends)`);
    const nav = page.waitForEvent('load', { timeout: 6000 }).then(() => true).catch(() => false);
    await page.clock.fastForward(5500);
    check(await nav && deletes.length === before + 1, `${at}: after 5 s with no renewal answer it ends the session, and the page starts over (${deletes.length - before} ends)`);
    // (the page's timers run on Playwright's clock: they are moved on until Log in shows)
    let atLogIn = false;
    for (let i = 0; i < 20 && !atLogIn; i++) { await page.clock.fastForward(500).catch(() => {}); atLogIn = await page.isVisible('#loginpage').catch(() => false); if (!atLogIn) await page.waitForTimeout(100); }
    const left = await page.evaluate(() => ({ token: localStorage.getItem('pm.token'), why: (document.querySelector('#loginwhy') || {}).textContent || '' }));
    check(atLogIn && left.why === 'You logged out.', `${at}: it starts over at Log in, saying "You logged out." (${atLogIn}, ${left.why})`);
    check(left.token === null, `${at}: and this browser's saved session is gone (${left.token})`);

    {
      let meMode = '503';
      let meHold = null;
      let lateMeHold = null;
      let hold401 = null;
      await page.route(/\/v1\/me$/, async (r) => {
        if (r.request().headers().authorization === 'Bearer token-a') {
          await new Promise((res) => { hold401 = res; });
          return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'unauthorized' }) });
        }
        if (r.request().headers().authorization === 'Bearer late-token') {
          await new Promise((res) => { lateMeHold = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ role: 'owner', name: 'Owner' }) });
        }
        if (meMode === 'hang') {
          await new Promise((res) => { meHold = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ role: 'owner', name: 'Owner' }) });
        }
        if (meMode === 'objerr') return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'busy' } }) });
        if (meMode === 'norole') return r.fulfill({ status: 200, contentType: 'text/html', body: '<html>login proxy</html>' });
        if (meMode === 'otherjson') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        if (meMode === '503') return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'node starting' }) });
        if (meMode === '401') return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'unauthorized' }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ role: 'owner', name: 'Owner' }) });
      });
      await page.click('#logintoken > summary');
      await page.fill('#tok', '   ');
      await page.click('#tokform button[type="submit"]');
      await page.waitForFunction(() => (document.querySelector('#tokerr')?.textContent || '').length > 0, null, { timeout: 5000 });
      const emptyTok = await page.evaluate(() => ({ err: (document.querySelector('#tokerr') || {}).textContent || '', focus: document.activeElement?.id === 'tok' }));
      check(emptyTok.err.length > 0 && emptyTok.focus, `${at}: empty token warns in #tokerr and focuses #tok (${JSON.stringify(emptyTok)})`);
      await page.fill('#tok', 'bad-token');
      await page.click('#tokform button[type="submit"]');
      await page.waitForFunction(() => /node starting/i.test(document.querySelector('#tokerr')?.textContent || ''), null, { timeout: 5000 });
      const err503 = await page.evaluate(() => ({ err: (document.querySelector('#tokerr') || {}).textContent || '', visible: !document.querySelector('#loginpage').hidden }));
      check(err503.visible && /node starting/i.test(err503.err), `${at}: non-401 /v1/me error keeps login screen and shows error (${JSON.stringify(err503)})`);
      meMode = 'objerr';
      await page.click('#tokform button[type="submit"]');
      await page.waitForFunction(() => {
        const s = document.querySelector('#tokerr')?.textContent || '';
        return s.length > 0 && !/node starting/i.test(s);
      }, null, { timeout: 5000 });
      const objErr = await page.textContent('#tokerr');
      check(!!objErr && !/\[object Object\]/.test(objErr) && /HTTP 503/.test(objErr), `${at}: non-string error object never shows [object Object] (${objErr})`);
      meMode = 'norole';
      await page.click('#tokform button[type="submit"]');
      await page.waitForFunction(() => (document.querySelector('#tokerr')?.textContent || '').length > 0 && !/HTTP 503/.test(document.querySelector('#tokerr')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      const noRoleErr = await page.evaluate(() => ({ err: document.querySelector('#tokerr')?.textContent || '', hidden: document.querySelector('#loginpage').hidden }));
      check(!noRoleErr.hidden && noRoleErr.err.length > 0, `${at}: 200 without role in JSON stays on Log in (${JSON.stringify(noRoleErr)})`);
      if (!noRoleErr.hidden) {
        meMode = 'otherjson';
        await page.click('#tokform button[type="submit"]');
        const other = await page.waitForFunction(() => { const b = document.querySelector('#tokform button[type="submit"]'); const s = document.querySelector('#tokerr')?.textContent || ''; return document.querySelector('#loginpage').hidden ? 'signed in' : s && b.getAttribute('aria-busy') !== 'true' ? s : null; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => 'nothing');
        check(/Odeion node/.test(other), `${at}: another service's JSON without role stays on Log in (${other})`);
      }
      if (!await page.evaluate(() => document.querySelector('#loginpage').hidden)) {
        meMode = '401';
        await page.fill('#tok', 'wrong-token');
        await page.click('#tokform button[type="submit"]');
        await page.waitForFunction(() => /doesn.t take that token/i.test(document.querySelector('#tokerr')?.textContent || ''), null, { timeout: 5000 });
        const sameSel = await page.evaluate(() => { const el = document.querySelector('#tok'); return { text: document.querySelector('#tokerr')?.textContent || '', start: el.selectionStart, end: el.selectionEnd, len: el.value.length }; });
        check(/doesn.t take that token/i.test(sameSel.text) && sameSel.start === 0 && sameSel.end === sameSel.len, `${at}: 401 sets #tokerr and selects unchanged token (${JSON.stringify(sameSel)})`);

        // 401 for token A while user is already typing token B must not select token B
        hold401 = null;
        await page.fill('#tok', 'token-a');
        await page.click('#tokform button[type="submit"]');
        await until(() => !!hold401);
        await page.fill('#tok', 'typing-token-b');
        await page.focus('#tok');
        await page.evaluate(() => { const el = document.querySelector('#tok'); el.setSelectionRange(el.value.length, el.value.length); document.querySelector('#tokerr').textContent = ''; });
        hold401(); hold401 = null;
        await page.waitForFunction(() => /doesn.t take that token/i.test(document.querySelector('#tokerr')?.textContent || ''), null, { timeout: 5000 });
        await page.keyboard.type('c');
        const typedB = await page.evaluate(() => document.querySelector('#tok')?.value || '');
        check(typedB === 'typing-token-bc', `${at}: 401 for token A while typing token B keeps B unselected (${JSON.stringify(typedB)})`);

        // Token check timing out after 15 s (both before headers and mid-body) shows timeout message and unlocks Submit
        await page.clock.install();
        meMode = 'hang'; meHold = null;
        await page.fill('#tok', 'slow-token');
        await page.click('#tokform button[type="submit"]');
        await until(() => !!meHold);
        await page.clock.fastForward(15500);
        const tokTimedOut = await page.waitForFunction(() => {
          const err = document.querySelector('#tokerr')?.textContent || '';
          const btn = document.querySelector('#tokform button[type="submit"]');
          return err.length > 0 && btn && !btn.disabled && btn.getAttribute('aria-busy') !== 'true' && btn.getAttribute('aria-disabled') !== 'true' ? err : null;
        }, null, { timeout: 5000 }).then((h) => h.jsonValue()).catch(() => '');
        check(!!tokTimedOut && await page.isVisible('#loginpage'), `${at}: /v1/me timeout after 15 s reports error and unlocks Submit (${tokTimedOut})`);
        await page.clock.resume();
        if (meHold) { meHold(); meHold = null; }

        // 200 OK whose JSON body is cut off by the 15 s limit says it didn't answer in time (not "didn't come from an Odeion node")
        await page.evaluate(() => {
          window.__hangMeBody = true;
          const prevFetch = window.fetch;
          window.fetch = function (url, opts) {
            if (window.__hangMeBody && /\/v1\/me$/.test(String(url))) {
              window.__hangMeBody = false;
              const stream = new ReadableStream({
                start(controller) {
                  if (opts && opts.signal) {
                    const abort = () => controller.error(new DOMException('The user aborted a request.', 'AbortError'));
                    if (opts.signal.aborted) abort(); else opts.signal.addEventListener('abort', abort, { once: true });
                  }
                },
              });
              return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }));
            }
            return prevFetch.apply(this, arguments);
          };
          document.querySelector('#tokerr').textContent = '';
        });
        await page.clock.install();
        await page.fill('#tok', 'body-cut-token');
        await page.click('#tokform button[type="submit"]');
        await page.clock.fastForward(15500);
        const bodyCutErr = await page.waitForFunction(() => {
          const err = document.querySelector('#tokerr')?.textContent || '';
          const btn = document.querySelector('#tokform button[type="submit"]');
          return err.length > 0 && btn && !btn.disabled && btn.getAttribute('aria-busy') !== 'true' && btn.getAttribute('aria-disabled') !== 'true' ? err : null;
        }, null, { timeout: 5000 }).then((h) => h.jsonValue()).catch(() => '');
        check(/didn’t answer in time/.test(bodyCutErr) && !/Odeion node/.test(bodyCutErr), `${at}: 200 /v1/me body cut off at 15 s says didn't answer in time (${JSON.stringify(bodyCutErr)})`);
        await page.clock.resume();

        // Token check resolving after Ring/storage login already signed in does not connect a second time
        let tokInfoCalls = 0; let lateTokenInfoCalls = 0;
        await page.route(/\/v1\/info$/, (r) => {
          if (r.request().url().endsWith('/v1/info')) {
            tokInfoCalls++;
            if (r.request().headers().authorization === 'Bearer late-token') lateTokenInfoCalls++;
          }
          return r.fallback();
        });
        meMode = 'ok'; lateMeHold = null;
        await page.fill('#tok', 'late-token');
        await page.click('#tokform button[type="submit"]');
        await until(() => !!lateMeHold);
        await page.evaluate(() => {
          localStorage.setItem('pm.token', 'ring-token');
          window.dispatchEvent(new StorageEvent('storage', { key: 'pm.token', newValue: 'ring-token' }));
        });
        await page.waitForSelector('#me', { state: 'visible', timeout: 5000 });
        await until(async () => tokInfoCalls >= 1 && (await page.evaluate(() => !document.querySelector('#main .skeleton'))), 6000);
        // Wait for Ring sign-in's initial connect()/setup /v1/info burst to finish before snapshotting.
        {
          const end = Date.now() + 6000;
          let prev = -1;
          while (Date.now() < end) {
            if (tokInfoCalls === prev) break;
            prev = tokInfoCalls;
            await page.waitForTimeout(350);
          }
        }
        const callsAfterRing = tokInfoCalls;
        const lateIn = page.waitForEvent('requestfinished', { predicate: (q) => q.headers().authorization === 'Bearer late-token', timeout: 30000 }).then(() => true, () => false);
        lateMeHold(); lateMeHold = null;
        const lateCame = await lateIn;
        await page.waitForTimeout(200);
        const callsAfterLateMe = tokInfoCalls;
        const storedToken = await page.evaluate(() => localStorage.getItem('pm.token'));
        check(lateCame && callsAfterLateMe === callsAfterRing && lateTokenInfoCalls === 0 && storedToken === 'ring-token', `${at}: late /v1/me after Ring sign-in does not overwrite token or connect twice (came ${lateCame}, ${callsAfterRing}->${callsAfterLateMe}, late=${lateTokenInfoCalls}, tok=${storedToken})`);
      }
    }

    check(native.length === 0, `${at}: never a browser box (${JSON.stringify(native)})`);
    check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
