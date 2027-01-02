// The Odeion app's own version and updates, in Settings › This device. Before, the app said neither: a
// phone without a node had no version anywhere, and an update was only offered by a dialog at start.
// A stand-in for the app's side (window.pmDesktop and the three update commands, as
// crates/pm-desktop/src/update.rs and update_flow.rs answer them):
//   * phone mode, a node's owner, a listener and the node out of reach: "Odeion app" with the build's
//     version and channel, and Check for updates;
//   * every state in place, with one button that keeps the focus: checking, the newest version, a new
//     version and Install, downloading, Android's steps, and each failure with Try again;
//   * the page only names the command: no address, version, path or hash goes to the app;
//   * a press while it works asks nothing more; a missed event doesn't leave it checking for ever;
//   * an install the app refuses is a failed install, not a failed check; too many say to try later;
//   * what the app does by itself shows too, also when Settings is opened in the middle of it;
//   * /settings/about in phone mode opens it (a node's own About stays the node's);
//   * a browser and an app from before this: nothing; a build that doesn't update itself and the
//     desktop app: the version alone.
//   node tools/ui-app-version.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'app-version-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) passed++; else failed++; console.log(ok ? `ok   ${what.replace(/ \(\{.*\}\)$/, '')}` : `FAIL ${what}`); };

const ANDROID = { version: '0.2.4-729', channel: 'edge', platform: 'android', updates: true, playbackLog: true };
const KEY = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PHONE = {
  '/info': { body: { mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'songs', 'home'], name: 'This phone', api: 'v1', version: '0.2.4', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
  '/me': { body: { role: 'owner', zones: [], pubky: { key: KEY } } },
  '/home': { body: { empty_why: null, sections: [] } },
};
const LISTENER = { '/me': { body: { role: 'listener', key: KEY, zones: null, can: [] } } };

// The app: `answers[command]` is the state it goes to at once; the test tells the rest with `say`
const app = (context, desktop) => context.addInitScript((d) => {
  window.pmDesktop = d;
  window.__app = { state: { state: 'idle' }, calls: [], answers: { update_check: { state: 'checking' }, update_install: { state: 'downloading', version: '0.2.4-742' } } };
  window.__TAURI_INTERNALS__ = {
    invoke: async (...a) => {
      const [cmd] = a; if (!cmd.startsWith('update_')) return null;
      const s = window.__app;
      s.calls.push(a);
      if (cmd !== 'update_state') { if (s.refuse) throw new Error('not allowed'); s.state = s.answers[cmd]; }
      return s.state;
    },
  };
}, desktop);
const say = (page, st, event = true) => page.evaluate(([s, e]) => { window.__app.state = s; if (e) window.dispatchEvent(new CustomEvent('pmdesktop:update', { detail: s })); }, [st, event]);
const box = (page) => page.evaluate(() => {
  const g = document.querySelector('#odeionapp'); if (!g) return null;
  const shown = (e) => !!e && e.getClientRects().length > 0;
  const b = g.querySelector('#appupdate'); const s = g.querySelector('#appupsay'); const r = b && b.getBoundingClientRect();
  return {
    shown: shown(g), title: (g.querySelector('.set-h') || {}).textContent || '', name: (g.querySelector('.set-name') || {}).textContent || '',
    text: g.innerText, says: s ? s.textContent : null, role: s && s.getAttribute('role'),
    button: b ? b.textContent : null, busy: !!b && b.getAttribute('aria-busy') === 'true', focused: !!b && document.activeElement === b, height: r ? Math.round(r.height) : 0,
    panel: (g.closest('.set-panel') || {}).id || null, over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
const until = async (page, words, button, busy) => {
  await page.waitForFunction(([w, l, y]) => { const b = document.querySelector('#appupdate'); const s = document.querySelector('#appupsay'); return b && s && s.textContent === w && b.textContent === l && (b.getAttribute('aria-busy') === 'true') === y; }, [words, button, busy], { timeout: 6000 }).catch(() => {});
  const b = await box(page);
  return { ok: !!b && b.says === words && b.button === button && b.busy === busy, b };
};
const asked = (page) => page.evaluate(() => window.__app.calls.filter(([c]) => c !== 'update_state').map(([c]) => c));

(async () => {
  const browser = await chromium.launch();
  const open = async (width, opts, desktop, at = '/settings/device') => {
    const run = await fx.create(browser, width, { mobile: width < 600, ...opts });
    if (desktop) await app(run.context, desktop);
    if (opts.offline) {
      // (the app opens on Downloads while its node is out of reach, whatever the address)
      await fx.go(run.page, '/'); await run.page.waitForFunction(() => location.pathname === '/downloads');
      await run.page.$eval('.nav-item[data-view="settings"]', (b) => b.click());
    } else await fx.go(run.page, at);
    // (not there: the checks say what is missing)
    await run.page.waitForSelector(at === '/settings' ? '#settab-device' : '#main .themeswitch', { timeout: 8000 }).catch(() => {});
    return run;
  };
  const done = async (run, who) => { check(!run.state.errors.length, `${who}: no page errors (${run.state.errors.join('; ')})`); await run.context.close(); };
  const shot = async (page, name) => { await page.waitForTimeout(250); await page.locator('#odeionapp').scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
  try {
    // Every state, on a phone without a node
    {
      const who = '412 phone mode'; const run = await open(412, { fixtures: PHONE }, ANDROID); const { page } = run;
      await page.waitForSelector('#odeionapp', { timeout: 5000 }).catch(() => {});
      const b = await box(page);
      check(b && b.shown && b.title === 'Odeion app' && b.name === 'Version 0.2.4-729' && /Edge: built from the newest code/.test(b.text) && b.panel === 'set-device', `${who}: This device says the build's version and channel (${JSON.stringify(b)})`);
      check(b && b.button === 'Check for updates' && !b.busy && b.says === '' && b.role === 'status' && b.height >= 44 && b.over <= 0, `${who}: with a button to check, a thumb's size, and the page fits (${b && b.height} px, ${b && b.over})`);
      if (b && b.button) {
        await shot(page, '412-phone-1-version');
        await page.focus('#appupdate'); await page.keyboard.press('Enter');
        let u = await until(page, 'Checking…', 'Check for updates', true);
        check(u.ok, `${who}: a press checks (${JSON.stringify(u.b)})`);
        await shot(page, '412-phone-2-checking');
        await page.click('#appupdate', { force: true }); await page.click('#appupdate', { force: true });
        check((await asked(page)).join() === 'update_check', `${who}: pressed again meanwhile, it is asked once (${await asked(page)})`);
        await say(page, { state: 'newest' });
        u = await until(page, 'You have the newest version.', 'Check for updates', false);
        check(u.ok && u.b.focused, `${who}: the newest version, and the button keeps the focus (${JSON.stringify(u.b)})`);
        await shot(page, '412-phone-3-newest');

        await page.click('#appupdate'); await say(page, { state: 'nocheck' });
        u = await until(page, 'Couldn’t check for updates. Are you online?', 'Try again', false);
        check(u.ok, `${who}: a check that failed says so, with Try again (${JSON.stringify(u.b)})`);
        await shot(page, '412-phone-4-not-checked');
        await page.click('#appupdate'); await say(page, { state: 'available', version: '0.2.4-742' });
        u = await until(page, 'Version 0.2.4-742 is available.', 'Install', false);
        check(u.ok && u.b.focused, `${who}: Try again checks again; a new version has Install (${JSON.stringify(u.b)})`);
        await shot(page, '412-phone-5-available');

        await page.click('#appupdate');
        u = await until(page, 'Downloading version 0.2.4-742…', 'Install', true);
        check(u.ok, `${who}: Install downloads it (${JSON.stringify(u.b)})`);
        await shot(page, '412-phone-6-downloading');
        await say(page, { state: 'nodownload', version: '0.2.4-742' });
        u = await until(page, 'Version 0.2.4-742 couldn’t be downloaded.', 'Try again', false);
        check(u.ok, `${who}: a download that failed says so (${JSON.stringify(u.b)})`);
        await shot(page, '412-phone-7-not-downloaded');
        await page.click('#appupdate'); await say(page, { state: 'allowing', version: '0.2.4-742' });
        u = await until(page, 'To install version 0.2.4-742, allow it when Odeion asks.', 'Install', true);
        check(u.ok, `${who}: Android's permission comes first (${JSON.stringify(u.b)})`);
        await say(page, { state: 'installing', version: '0.2.4-742' });
        u = await until(page, 'Version 0.2.4-742 is downloaded. Follow Android’s steps to install it.', 'Install', true);
        check(u.ok, `${who}: Try again downloads again, then Android's steps (${JSON.stringify(u.b)})`);
        await say(page, { state: 'noinstall', version: '0.2.4-742', why: 'installing apps from Odeion is not allowed' });
        u = await until(page, 'Odeion was not updated: installing apps from Odeion is not allowed.', 'Try again', false);
        check(u.ok, `${who}: not allowed there, it says why (${JSON.stringify(u.b)})`);
        await shot(page, '412-phone-8-not-installed');
        await page.click('#appupdate'); await say(page, { state: 'handed', version: '0.2.4-742' });
        u = await until(page, 'Version 0.2.4-742 is downloaded. Confirm when Android asks.', 'Install', false);
        check(u.ok, `${who}: Android has it; Install is there again for a no (${JSON.stringify(u.b)})`);

        const sent = await page.evaluate(() => window.__app.calls);
        check(sent.map(([c]) => c).filter((c) => c !== 'update_state').join() === 'update_check,update_check,update_check,update_install,update_install,update_install' && sent.every((a) => a.length === 1), `${who}: the app gets the command's name and nothing else (${JSON.stringify(sent.find((a) => a.length > 1) || sent.length)})`);
        await say(page, { state: 'available', version: '<img src=x onerror=alert(1)>' });
        check(await page.evaluate(() => !document.querySelector('#odeionapp img') && document.querySelector('#appupsay').textContent.includes('<img')), `${who}: a version is shown as text, never as markup`);
        await say(page, { state: 'something-newer' });
        u = await until(page, '', 'Check for updates', false);
        check(u.ok, `${who}: a state only a later app knows leaves the button to check (${JSON.stringify(u.b)})`);
      }
      await done(run, who);
    }
    // Events the page missed, and the app refusing
    {
      const who = '412 missed'; const run = await open(412, { fixtures: PHONE }, ANDROID); const { page } = run;
      if (await page.$('#appupdate')) {
        await page.click('#appupdate'); await until(page, 'Checking…', 'Check for updates', true);
        await say(page, { state: 'newest' }, false);
        const u = await until(page, 'You have the newest version.', 'Check for updates', false);
        check(u.ok, `${who}: an answer whose event was missed still arrives (${JSON.stringify(u.b)})`);
        await page.evaluate(() => { window.__app.refuse = true; }); await page.click('#appupdate');
        const n = await until(page, 'Couldn’t check for updates. Are you online?', 'Try again', false);
        check(n.ok, `${who}: an app that refuses is a failed check, not an endless one (${JSON.stringify(n.b)})`);
        // A refused install says so: it is no failed check, and Try again installs
        await say(page, { state: 'available', version: '0.2.4-742' }); await until(page, 'Version 0.2.4-742 is available.', 'Install', false);
        await page.click('#appupdate');
        const i = await until(page, 'Version 0.2.4-742 couldn’t be downloaded.', 'Try again', false);
        const cmd = await page.evaluate(() => { window.__app.refuse = false; return document.querySelector('#appupdate').dataset.cmd; });
        check(i.ok && cmd === 'update_install', `${who}: an install the app refuses is a failed install, with Try again for it (${cmd}, ${JSON.stringify(i.b)})`);
        // Too many: the app's answer to this press alone; what it does itself is unchanged
        await page.evaluate(() => { window.__app.answers.update_install = { state: 'waitinstall', version: '0.2.4-742' }; }); await page.click('#appupdate');
        const w = await until(page, 'Version 0.2.4-742 was tried several times. Try again later, or after you restart your phone.', 'Try again', false);
        check(w.ok, `${who}: too many installs says to try later (${JSON.stringify(w.b)})`);
        await shot(page, '412-phone-9-too-many-installs');
        await say(page, { state: 'idle' }); await until(page, '', 'Check for updates', false);
        await page.evaluate(() => { window.__app.answers.update_check = { state: 'waitcheck' }; }); await page.click('#appupdate');
        const c = await until(page, 'That was checked several times just now. Try again in a minute.', 'Try again', false);
        check(c.ok, `${who}: too many checks says to try in a minute (${JSON.stringify(c.b)})`);
        await shot(page, '412-phone-10-too-many-checks');
        // Ring hold: immediate available event clears the spinner; repeat tap explains why
        await say(page, { state: 'available', version: '0.2.4-742' });
        await until(page, 'Version 0.2.4-742 is available.', 'Install', false);
        await page.evaluate(() => { window.__app.answers.update_install = { state: 'downloading', version: '0.2.4-742' }; });
        await page.click('#appupdate'); await until(page, 'Downloading version 0.2.4-742…', 'Install', true);
        await say(page, { state: 'available', version: '0.2.4-742' });
        const rh = await until(page, 'Version 0.2.4-742 is available.', 'Install', false);
        check(rh.ok, `${who}: held install clears the spinner at once (${JSON.stringify(rh.b)})`);
        await page.evaluate(() => { window.__app.answers.update_install = { state: 'noinstall', version: '0.2.4-742', why: 'finish signing in with Pubky Ring first' }; });
        await page.click('#appupdate');
        const rhi = await until(page, 'Odeion was not updated: finish signing in with Pubky Ring first.', 'Try again', false);
        check(rhi.ok, `${who}: repeat tap while held tells you to finish Ring sign-in (${JSON.stringify(rhi.b)})`);
        await shot(page, '412-phone-11-ring-hold');
        await say(page, { state: 'allowing', version: '0.2.4-742' });
        const rha = await until(page, 'To install version 0.2.4-742, allow it when Odeion asks.', 'Install', true);
        check(rha.ok, `${who}: resuming after Ring moves back to Android’s steps (${JSON.stringify(rha.b)})`);
        await say(page, { state: 'handed', version: '0.2.4-742' });
        await until(page, 'Version 0.2.4-742 is downloaded. Confirm when Android asks.', 'Install', false);
      } else check(false, `${who}: no button`);
      await done(run, who);
    }
    // The app's own check found one before Settings was opened, or still works
    {
      const who = '412 opened later'; const run = await open(412, { fixtures: PHONE }, ANDROID, '/settings'); const { page } = run;
      await say(page, { state: 'downloading', version: '0.2.4-742' }, false);
      await page.click('#settab-device');
      const u = await until(page, 'Downloading version 0.2.4-742…', 'Install', true);
      check(u.ok, `${who}: Settings opened during a download shows it (${JSON.stringify(u.b)})`);
      await say(page, { state: 'nodownload', version: '0.2.4-742' });
      const n = await until(page, 'Version 0.2.4-742 couldn’t be downloaded.', 'Try again', false);
      check(n.ok, `${who}: and how it ended (${JSON.stringify(n.b)})`);
      await done(run, who);
    }
    // About, without a node, is the app
    for (const at of ['/settings/about', '/x#settings/about']) {
      const run = await open(412, { fixtures: PHONE }, ANDROID, at); const { page } = run;
      await page.waitForTimeout(400);
      const r = await page.evaluate(() => { const g = document.querySelector('#odeionapp'); const b = g && g.getBoundingClientRect(); return { path: location.pathname, seen: !!b && b.height > 0 && b.top >= 0 && b.top < innerHeight - 60 }; });
      check(r.path === '/settings/app' && r.seen, `412 phone mode ${at}: opens at the app's version (${JSON.stringify(r)})`);
      await done(run, `412 ${at}`);
    }
    // With a node: its owner, a listener, and the node out of reach
    for (const [width, who, opts] of [[412, 'owner', {}], [1280, 'owner', {}], [412, 'listener', { role: 'listener', fixtures: LISTENER }], [412, 'node out of reach', { offline: true }]]) {
      const run = await open(width, opts, ANDROID); const { page } = run;
      const b = await box(page);
      check(b && b.shown && b.name === 'Version 0.2.4-729' && b.button === 'Check for updates' && b.over <= 0 && /Playback log/.test(b.text), `${width} ${who}: the version and the button, with the playback log (${JSON.stringify(b)})`);
      if (b && b.button) {
        await page.click('#appupdate'); await say(page, { state: 'available', version: '0.2.4-742' });
        const u = await until(page, 'Version 0.2.4-742 is available.', 'Install', false);
        check(u.ok, `${width} ${who}: and it works there (${JSON.stringify(u.b)})`);
        await shot(page, `${width}-node-${who.replace(/ /g, '-')}`);
      }
      await done(run, `${width} ${who}`);
    }
    {
      const run = await open(412, {}, ANDROID, '/settings/device'); const { page } = run;
      await fx.go(page, '/settings/about'); await page.waitForFunction(() => location.pathname === '/settings/node', null, { timeout: 5000 }).catch(() => {});
      check(new URL(page.url()).pathname === '/settings/node', `412 owner: with a node, About stays the node's (${new URL(page.url()).pathname})`);
      await done(run, '412 owner about');
    }
    // Who has less: nothing there may break, or say what isn't so
    const none = { 'a browser': null, 'an app from before this': { version: '0.1.0', platform: 'android', playbackLog: true } };
    for (const [who, desktop] of Object.entries(none)) {
      for (const [mode, opts] of [['phone mode', { fixtures: PHONE }], ['a node', {}]]) {
        const run = await open(412, opts, desktop); const { page } = run;
        const b = await box(page); const text = await page.evaluate(() => document.querySelector('#set-device').innerText);
        check(!/Version|Check for updates|Odeion app/.test(text) && (desktop ? !!b && /Playback log/.test(b.text) : !b), `412 ${who}, ${mode}: no version and no button${desktop ? ', the playback log as before' : ''} (${JSON.stringify(b)})`);
        await done(run, `412 ${who}, ${mode}`);
      }
    }
    for (const [width, who, desktop, words] of [
      [412, 'a build without updates', { version: '0.2.4', channel: '', platform: 'android' }, /^Version 0\.2\.4$/m],
      [1280, 'the desktop app', { version: '0.2.4', channel: 'latest', platform: 'linux' }, /Stable: a released version\./],
    ]) {
      const run = await open(width, {}, desktop); const { page } = run;
      const b = await box(page);
      check(b && b.shown && b.name === 'Version 0.2.4' && words.test(b.text) && b.button === null && !/update/i.test(b.text), `${width} ${who}: the version alone (${JSON.stringify(b)})`);
      if (b) await shot(page, `${width}-${who.replace(/ /g, '-')}`);
      await done(run, `${width} ${who}`);
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
