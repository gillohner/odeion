// Home's Get started on a phone: a step's buttons (Shuffle my music, Look for speakers, the Pubky
// step's sign-in, Create account here, Use an existing homeserver) were 40 px (.btn.sm) beside the
// 44 px Save of the step with a field. Now each is a full 44 px target on a phone. And the sign-in
// says Pubky Ring once: the step's sentence names the Pubky Ring app, its button says "Sign in"
// (before: "Sign in with Pubky Ring"), as Your library's card does; Settings › My accounts' row
// does the same (before: "Sign in with Pubky").
//   * Get started with Play, Discover's contact, Speakers and Pubky left, with no homeserver on the
//     node and with its own one;
//   * Settings › My accounts signed out, both ways;
//   at 360 and 412 px (phone shell) every step button is >= 44 px; at 1280 px they keep their
//   desktop size; no page wider than the screen; Get started's Sign in opens Settings › My accounts.
//   Real candidate assets on the fixture origin (ui-fixture.js).
//   node tools/ui-phone-setup-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-setup-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const STEPS = ['play', 'contact', 'speakers', 'pubky'];
const fixturesFor = (hs, nextStep = 'play') => {
  const cut = STEPS.indexOf(nextStep);
  return {
    '/me/first-steps': { body: { show: true, hidden: false, steps: STEPS.map((id, i) => ({ id, done: i < cut, optional: id === 'speakers' || id === 'pubky' })) } },
    '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
    '/library/folders/suggest': { body: [] },
    '/homeserver/bundled': { body: { configured: hs, reachable: hs } },
  };
};
// (what a step shows: its buttons with their label and height, the Pubky step's words)
const measure = () => {
  const r = (b) => Math.round(b.getBoundingClientRect().height * 10) / 10;
  const btns = [...document.querySelectorAll('.setup-step .btn')].filter((b) => b.getClientRects().length)
    .map((b) => ({ step: b.closest('[data-step]').dataset.step, text: b.textContent.trim(), sm: b.classList.contains('sm'), h: r(b) }));
  const pk = document.querySelector('.setup-step[data-step="pubky"]');
  return { btns, pubky: pk ? pk.textContent.replace(/\s+/g, ' ').trim() : null, wide: document.documentElement.scrollWidth > innerWidth, shell: document.documentElement.dataset.shell || '' };
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600;
      for (const hs of [false, true]) {
        const at = `${width}px, ${hs ? 'the node has its own homeserver' : 'no homeserver on the node'}`;
        const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures: fixturesFor(hs) });
        try {
          for (const [step, next] of [['play', 'play'], ['contact', 'contact'], ['speakers', 'contact']]) {
            const r1 = await fx.create(browser, width, { mobile: phone, fixtures: fixturesFor(hs, next) });
            try {
              await fx.go(r1.page, '/');
              await r1.page.locator(`.setup-step[data-step="${step}"] .btn`).first().waitFor({ timeout: 8000 });
              const sm = await r1.page.evaluate(measure);
              if (step !== 'contact') check(sm.btns.some((b) => b.step === step && b.sm), `${at}: the ${step} step has its small button`);
              const shown = [...new Set(sm.btns.map((b) => b.step))].join();
              check(shown === (next === 'play' ? 'play' : 'contact,speakers,pubky'), `${at}: ${next} next: Get started shows ${shown}`);
              for (const b of sm.btns) {
                if (phone) check(b.h >= 44, `${at}: ${b.step}'s "${b.text}" is a 44 px target on a phone (${b.h} px, shell ${sm.shell})`);
                else check(b.h < 44, `${at}: ${b.step}'s "${b.text}" keeps its desktop size (${b.h} px)`);
              }
            } finally { await r1.context.close(); }
          }
          const r2 = await fx.create(browser, width, { mobile: phone, fixtures: fixturesFor(hs, 'contact') });
          const { context: ctx2, page: p2, state: st2 } = r2;
          try {
            await fx.go(p2, '/');
            const drawn = await p2.locator('.setup-step[data-step="pubky"] .btn').first().waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
            check(drawn, `${at}: Get started draws its Pubky step`);
            if (!drawn) continue;
            const m = await p2.evaluate(measure);
            const want = hs ? ['Create account here', 'Use an existing homeserver'] : ['Sign in'];
            const got = m.btns.filter((b) => b.step === 'pubky').map((b) => b.text);
            check(JSON.stringify(got) === JSON.stringify(want), `${at}: the Pubky step's buttons are ${want.join(' + ')} (${got.join(' + ')})`);
            if (!hs) check((m.pubky.match(/Pubky Ring/g) || []).length === 1, `${at}: the Pubky step names Pubky Ring once (${m.pubky})`);
            check(m.btns.some((b) => b.step === 'pubky' && b.sm), `${at}: the pubky step has its small button`);
            for (const b of m.btns) {
              if (phone) check(b.h >= 44, `${at}: ${b.step}'s "${b.text}" is a 44 px target on a phone (${b.h} px, shell ${m.shell})`);
              else check(b.h < 44, `${at}: ${b.step}'s "${b.text}" keeps its desktop size (${b.h} px)`);
            }
            check(!m.wide, `${at}: Home is no wider than the screen`);
            await p2.locator('.setup-step[data-step="pubky"]').scrollIntoViewIfNeeded();
            await p2.screenshot({ path: path.join(SHOTS, `getstarted-${hs ? 'hs' : 'nohs'}-${width}.png`) });
            if (!hs) {
              // Get started's Sign in still opens Settings › Account (its Pubky sign-in)
              await p2.click('#setupsignin');
              const opened = await p2.waitForFunction(() => location.pathname === '/settings/accounts' && !!document.querySelector('#pklogin'), null, { timeout: 8000 }).then(() => true).catch(() => false);
              check(opened, `${at}: Get started's Sign in opens Settings › Account at its sign-in (ui-settings-jump-once.js checks that it starts Pubky Ring)`);
            }
            check(!st2.errors.length, `${at}: Get started no page errors (${st2.errors.join('; ')})`);
          } finally { await ctx2.close(); }
          await fx.go(page, '/');
          // Settings › Account signed out: the row's sentence names Pubky Ring, its button says Sign in
          await fx.go(page, '/settings/accounts');
          const row = await page.locator('#pklogin').waitFor({ state: 'attached', timeout: 8000 }).then(() => page.evaluate(() => {
            const b = document.querySelector('#pklogin'); const r = b.closest('.set-row');
            return { text: b.textContent.trim(), row: r ? r.textContent.replace(/\s+/g, ' ').trim() : '', h: Math.round(b.getBoundingClientRect().height * 10) / 10, wide: document.documentElement.scrollWidth > innerWidth };
          })).catch(() => null);
          check(!!row, `${at}: Settings › My accounts has its sign-in`);
          if (row) {
            check(row.text === 'Sign in', `${at}: Settings' button says Sign in ("${row.text}")`);
            check(/Pubky Ring/.test(row.row), `${at}: Settings' row still names Pubky Ring (${row.row})`);
            if (phone) check(row.h >= 44, `${at}: Settings' Sign in is a 44 px target on a phone (${row.h} px)`);
            check(!row.wide, `${at}: Settings is no wider than the screen`);
          }
          await page.locator('#pklogin').scrollIntoViewIfNeeded().catch(() => {});
          await page.screenshot({ path: path.join(SHOTS, `settings-${hs ? 'hs' : 'nohs'}-${width}.png`) });
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
      // Get started › Play something names the active room/zone and updates in place when it changes
      {
        const Z = (id, name) => ({ id, name, output: `upnp:${id}`, transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 25, muted: false }, now_playing: null });
        const zones = [Z('z1', 'Kitchen'), Z('z2', 'Study')];
        const { context, page, state } = await fx.create(browser, width, {
          mobile: phone,
          zone: 'z1',
          fixtures: {
            ...fixturesFor(false, 'play'),
            '/zones': { body: zones },
          },
        });
        try {
          await context.routeWebSocket(/\/v1\/events/, (ws) => {
            ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
            ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
          });
          await fx.go(page, '/');
          await page.locator('[data-step="play"] #setupplay').waitFor({ timeout: 8000 });
          await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonename')?.textContent || ''), null, { timeout: 8000 });
          const subKitchen = await page.locator('[data-step="play"] .sub').textContent();
          check(/It plays on Kitchen\./.test(subKitchen) && !/in this browser/.test(subKitchen), `${width}px: Play something names Kitchen when Kitchen is selected ("${subKitchen}")`);
          await page.evaluate(() => { window.__setupBtn0 = document.querySelector('#setupplay'); });
          const pickZone = async (zid) => {
            if (phone) {
              await page.click('#np');
              await page.locator('#npzone').waitFor({ state: 'visible', timeout: 8000 });
              await page.click('#npzone');
              await page.locator(`#zonepop [data-zone="${zid}"]`).click();
              await page.click('#npclose');
              await page.locator('#nowplaying').waitFor({ state: 'hidden', timeout: 8000 });
            } else {
              await page.click('#zonebtn');
              await page.locator(`#zonepop [data-zone="${zid}"]`).click();
            }
          };
          await pickZone('browser');
          await page.waitForFunction(() => /This browser/.test(document.querySelector('#zonename')?.textContent || ''), null, { timeout: 8000 });
          const subBrowser = await page.locator('[data-step="play"] .sub').textContent();
          const sameBtn = await page.evaluate(() => document.querySelector('#setupplay') === window.__setupBtn0);
          check(/It plays in this browser\./.test(subBrowser) && sameBtn, `${width}px: switching to This browser updates Play something in place ("${subBrowser}", sameBtn=${sameBtn})`);
          await pickZone('z2');
          await page.waitForFunction(() => /Study/.test(document.querySelector('#zonename')?.textContent || ''), null, { timeout: 8000 });
          const subStudy = await page.locator('[data-step="play"] .sub').textContent();
          check(/It plays on Study\./.test(subStudy) && !/in this browser/.test(subStudy), `${width}px: switching to Study updates Play something in place ("${subStudy}")`);
          // while the library is being read (the card asks again every 1.5 s) another zone changes the line only
          await context.route(/\/v1\/info$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, scanning: true, library: { tracks: 3, albums: 1, artists: 1, files: 3, missing_files: 0 } }) }));
          const infos = () => state.reads; state.reads = 0; page.on('requestfinished', (q) => { if (/\/v1\/me\/first-steps$/.test(new URL(q.url()).pathname)) state.reads++; }); // (only the card asks for these)
          const more = async (n) => { const to = infos() + n; for (let k = 0; k < 160 && infos() < to; k++) await page.waitForTimeout(50); return infos() >= to; };
          await fx.go(page, '/'); await page.locator('[data-step="play"] #setupplay').waitFor({ timeout: 8000 });
          const scans = await more(2);
          await page.evaluate(() => { const b = document.querySelector('#setupplay'); b.dataset.before = '1'; });
          const was = await page.locator('#zonename').textContent();
          await pickZone('browser'); const again = await more(3);
          const scanSub = await page.locator('[data-step="play"] .sub').textContent();
          check(scans && again && was !== 'This browser' && /It plays in this browser\./.test(scanSub) && await page.evaluate(() => !!document.querySelector('#setupplay[data-before]')), `${width}px: during a scan another zone changes the line, the button stays (${was}, "${scanSub}", reads ${scans}/${again})`);
          check(!state.errors.length, `${width}px: zone switch on Get started has no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
      if (phone) {
        const { context, page, state } = await fx.create(browser, width, {
          mobile: true,
          tracks: [],
          fixtures: {
            ...fixturesFor(false, 'play'),
            '/info': { body: { name: 'Fixture node', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
            '/library/tracks': { body: { tracks: [], next: null } },
            '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
          },
        });
        try {
          await fx.go(page, '/');
          await page.locator('[data-step="play"] [data-setup-sources]').waitFor({ timeout: 8000 });
          const subNoTracks = await page.locator('[data-step="play"] .sub').textContent();
          check(!/zone button/.test(subNoTracks) && /Zones/.test(subNoTracks), `${width}px: Play something without local tracks points to Zones on phone ("${subNoTracks}")`);
          check(!state.errors.length, `${width}px: no-tracks Play something has no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
