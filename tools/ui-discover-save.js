// Saving the email or website Discover needs (Settings › Discover and Home's Get started card).
// Before: Save with an empty field did nothing at all (no message, no request); Save always said
// "Discover is on", even when the node answered that Discover stays off; and when the node's
// settings couldn't be read, Settings › Discover's mark said "Discover off" (with an empty field)
// though Discover might be running. Now an empty Save says "Enter an email or website" and keeps the
// field focused, the saved message follows the node's answer ("Discover is on", or "Discover didn’t
// start" if it says so), and an unread settings answer marks "Couldn’t read Discover" with a Try
// again that reads them again (the field then has the focus). Both places save the same way. Real UI in Chromium against fixtures (no node), at 1280, 1024 and 768 px.
//   node tools/ui-discover-save.js [repo] [screenshot directory]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'discover-save-shots'));
fs.mkdirSync(shots, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const settings = (contact, discovery) => ({ body: { contact, discovery, token_replaceable: true } });
const PUBKY = ['trending-songs', 'trending-albums', 'trending-artists', 'following', 'tags', 'concerts', 'podcasts', 'yours', 'new'];
const homeFixtures = (ns) => ({
  '/node/settings': ns,
  '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }, { id: 'contact', done: false, optional: false }] } },
  '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
  '/listenbrainz': { body: { connected: false } },
  '/library/folders/suggest': { body: [] },
  ...Object.fromEntries(PUBKY.map((n) => [`/home/${n}`, { body: { section: n, items: [], tags: [], needs: 'contact' } }])),
});
const puts = (state) => state.hits.filter((h) => h.v === '/node/settings' && h.m === 'PUT').length;
// the newest message shown (the toast keeps its text after it fades; a new one replaces it)
const toastSays = (page, want) => page.waitForFunction((w) => { const t = document.getElementById('toast'); return t && t.textContent.includes(w); }, want, { timeout: 5000 }).then(() => true, () => false);
const toastText = (page) => page.evaluate(() => (document.getElementById('toast') || {}).textContent || '');
const pill = async (page) => ((await page.locator('#contact ~ .pill').textContent()) || '').trim();

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768]) {
      // The node's settings couldn't be read: the mark doesn't claim Discover is off
      {
        const T = `${width} Settings › Discover, settings unread:`;
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } } });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contact ~ .pill');
          const p = await pill(page);
          check(p === 'Couldn’t read Discover', `${T} the mark says "Couldn’t read Discover" (${p})`);
          const again = page.locator('#contactreload');
          check((await again.count()) === 1 && (await again.textContent()).trim() === 'Try again', `${T} a Try again beside it`);
          await page.locator('#contact').scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(shots, `settings-unread-${width}.png`) });
          await fx.cleanCopy(page).then(() => check(true, `${T} clean copy, no overflow`), (e) => check(false, `${T} ${e.message.split('\n')[0]}`));
          // Save still works while unread
          state.fixtures['/node/settings'] = settings('me@example.com', true);
          if (await again.count()) {
            await again.click();
            const read = await page.waitForFunction(() => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === 'Discover on' && !document.getElementById('contactreload'); }, null, { timeout: 5000 }).then(() => true, () => false);
            check(read, `${T} Try again reads the settings again: "Discover on", no Try again left (${await pill(page)})`);
            check((await page.locator('#contact').inputValue()) === 'me@example.com', `${T} the field then holds what the node keeps`);
            check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'contact'), `${T} the field then has the focus (${await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName))})`);
          }
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      {
        const T = `${width} Settings › Discover, Save while unread:`;
        const fixtures = { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contact ~ .pill');
          fixtures['/node/settings'] = settings('me@example.com', true);
          await page.fill('#contact', 'me@example.com');
          await page.click('#contactsave');
          check(await toastSays(page, 'Contact saved; Discover is on'), `${T} it saves: "Contact saved; Discover is on" (${await toastText(page)})`);
          check(puts(state) === 1, `${T} one PUT (${puts(state)})`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Save with an emptied field: says what to enter, sends nothing, the field keeps the focus
      {
        const T = `${width} Settings › Discover, empty Save:`;
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/node/settings': settings('me@example.com', false) } });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contact');
          check(await pill(page) === 'Discover off: Save tries again', `${T} the read settings still mark "Discover off: Save tries again" (${await pill(page)})`);
          await page.fill('#contact', '   ');
          await page.click('#contactsave');
          check(await toastSays(page, 'Enter an email or website'), `${T} it says "Enter an email or website" (${await toastText(page)})`);
          check(puts(state) === 0, `${T} nothing is sent (${puts(state)} PUT)`);
          check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'contact'), `${T} the field has the focus`);
          await page.screenshot({ path: path.join(shots, `settings-empty-${width}.png`) });
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Save, and the node answers Discover on / didn’t start: the message says which
      for (const on of [true, false]) {
        const T = `${width} Settings › Discover, Save answered Discover ${on ? 'on' : 'off'}:`;
        const fixtures = { '/node/settings': settings('', false) };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contact');
          fixtures['/node/settings'] = settings('me@example.com', on);
          await page.fill('#contact', 'me@example.com');
          await page.press('#contact', 'Enter');
          const want = on ? 'Contact saved; Discover is on' : 'Contact saved, but Discover didn’t start: Save tries again';
          check(await toastSays(page, want), `${T} it says "${want}" (${await toastText(page)})`);
          if (!on) check(!(await toastText(page)).includes('Discover is on'), `${T} not "Discover is on"`);
          check(puts(state) === 1, `${T} one PUT (${puts(state)})`);
          await page.waitForFunction((w) => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === w; }, on ? 'Discover on' : 'Discover off: Save tries again', { timeout: 5000 }).then(() => check(true, `${T} the redrawn mark follows the node`), async () => check(false, `${T} the redrawn mark follows the node (${await pill(page)})`));
          await page.screenshot({ path: path.join(shots, `settings-saved-${on ? 'on' : 'off'}-${width}.png`) });
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Home's Get started: the same Save, the same messages
      for (const c of [{ name: 'empty', type: '', want: 'Enter an email or website', sent: 0 }, { name: 'off', type: 'me@example.com', on: false, want: 'Contact saved, but Discover didn’t start: Save tries again', sent: 1 }, { name: 'on', type: 'me@example.com', on: true, want: 'Contact saved; Discover is on', sent: 1 }]) {
        const T = `${width} Home Get started, ${c.name} Save:`;
        const fixtures = homeFixtures(settings('', false));
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/');
          await page.waitForSelector('#setupcontact', { timeout: 10000 });
          if (c.sent) fixtures['/node/settings'] = settings(c.type, c.on);
          await page.fill('#setupcontact', c.type);
          await page.click('#setupcontactsave');
          check(await toastSays(page, c.want), `${T} it says "${c.want}" (${await toastText(page)})`);
          check(puts(state) === c.sent, `${T} ${c.sent} PUT (${puts(state)})`);
          if (!c.sent) {
            check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'setupcontact'), `${T} the field has the focus`);
            check(await page.locator('#h-setup [data-step="contact"]').count() === 1, `${T} the contact step stays`);
          }
          await page.screenshot({ path: path.join(shots, `home-${c.name}-${width}.png`) });
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
