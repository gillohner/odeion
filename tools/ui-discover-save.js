// Saving the email or website Discover needs (Settings › Discover and Home's Get started card).
// Before: Save with an empty field did nothing at all (no message, no request); Save always said
// "music from Pubky is on", even when the node answered that Discover stays off; and when the node's
// settings couldn't be read, Settings › Discover's mark said "Music from Pubky is off" (with an empty field)
// though Discover might be running. Now an empty Save says "Enter an email or website" and keeps the
// field focused, the saved message follows the node's answer ("music from Pubky is on", or "Discover didn’t
// start" if it says so), and an unread settings answer marks "Couldn’t read this" with a Try
// again that reads them again (the field then has the focus). Both places save the same way.
// The unread mark also shows why (in words, not only a tooltip a touch screen never shows), and its
// Try again: is a full-size tap on a phone (.again); keeps what was typed in the field; says so when
// the settings still can't be read; and, if it answers after a later Save, doesn't draw "Couldn’t read
// Discover" over the saved state (only Settings' newest read draws). A Try again whose read fails
// while Save's redraw still reads keeps its loader until the page is drawn, and one that fails once
// another page is open draws no Settings error page over that page.
// Real UI in Chromium against fixtures (no node), at 1280, 1024 and 768 px, and 412 and 360 (phone).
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
  '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'play', done: true, optional: false }, { id: 'contact', done: false, optional: false }] } },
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
    for (const width of [1280, 1024, 768, 412, 360]) {
      // The node's settings couldn't be read: the mark doesn't claim music from Pubky is off
      {
        const T = `${width} Settings › Discover, settings unread:`;
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } } });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contact ~ .pill');
          const p = await pill(page);
          check(p === 'Couldn’t read this', `${T} the mark says "Couldn’t read this" (${p})`);
          const again = page.locator('#contactreload');
          check((await again.count()) === 1 && (await again.textContent()).trim() === 'Try again', `${T} a Try again beside it`);
          const why = ((await page.locator('#contactwhy').textContent().catch(() => '')) || '').trim();
          check(why.includes('the node didn’t answer in time') && await page.locator('#contactwhy').isVisible(), `${T} the reason is shown in words (${why})`);
          if (width < 600) { const [h, min] = await again.evaluate((b) => [b.getBoundingClientRect().height, parseFloat(getComputedStyle(b).minHeight) || 0]); check(h >= 44 && min >= 44, `${T} on a phone Try again is a full-size tap of its own (${h} px, min-height ${min} px)`); }
          await page.locator('#contact').scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(shots, `settings-unread-${width}.png`) });
          await fx.cleanCopy(page).then(() => check(true, `${T} clean copy, no overflow`), (e) => check(false, `${T} ${e.message.split('\n')[0]}`));
          // Save still works while unread
          state.fixtures['/node/settings'] = settings('me@example.com', true);
          if (await again.count()) {
            await again.click();
            const read = await page.waitForFunction(() => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === 'Music from Pubky is on' && !document.getElementById('contactreload'); }, null, { timeout: 5000 }).then(() => true, () => false);
            check(read, `${T} Try again reads the settings again: "Music from Pubky is on", no Try again left (${await pill(page)})`);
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
          check(await toastSays(page, 'Contact saved; music from Pubky is on'), `${T} it saves: "Contact saved; music from Pubky is on" (${await toastText(page)})`);
          check(puts(state) === 1, `${T} one PUT (${puts(state)})`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Try again while still unread: what was typed stays, and it says it still couldn't read them
      for (const after of ['unread', 'read']) {
        const T = `${width} Settings › Discover, type then Try again (${after === 'unread' ? 'still unread' : 'now read'}):`;
        const fixtures = { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contactreload');
          await page.fill('#contact', 'typed@example.org');
          if (after === 'read') fixtures['/node/settings'] = settings('old@example.com', false);
          const reads = state.hits.filter((h) => h.v === '/node/settings' && h.m === 'GET').length;
          const old = await page.$('#contact'); // (the field drawn before: the check below looks at the redrawn one)
          await page.click('#contactreload');
          const gets = () => state.hits.filter((h) => h.v === '/node/settings' && h.m === 'GET').length;
          for (let i = 0; i < 50 && gets() <= reads; i++) await page.waitForTimeout(100);
          check(gets() > reads, `${T} it reads the settings again`);
          let redrawn = false; for (let i = 0; i < 50 && !(redrawn = await old.evaluate((e) => !e.isConnected)); i++) await page.waitForTimeout(100);
          check(redrawn, `${T} the field is drawn again`);
          const v = await page.locator('#contact').inputValue();
          check(v === 'typed@example.org', `${T} the field keeps what was typed (${v})`);
          if (after === 'unread') {
            check(await toastSays(page, 'Still couldn’t read this: the node didn’t answer in time'), `${T} it says it still couldn’t read them (${await toastText(page)})`);
            await page.screenshot({ path: path.join(shots, `settings-unread-again-${width}.png`) });
          } else {
            check(await pill(page) === 'Music from Pubky is off: Save tries again', `${T} the mark follows the node (${await pill(page)})`);
            check(!(await toastText(page)).includes('Still couldn’t'), `${T} no "still couldn’t read" message`);
          }
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // A slow Try again that fails, answered after a later Save drew (after) or while Save's redraw
      // still reads (during): it doesn't draw over the saved state, nor say it still couldn't read
      for (const when of ['after', 'during']) {
        const T = `${width} Settings › Discover, slow Try again answered ${when} Save's redraw:`;
        const fixtures = { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contactreload');
          let n = 0; let putSeen; const put = new Promise((res) => { putSeen = res; }); let heldDone; const held = new Promise((res) => { heldDone = res; });
          let savedShown; const saved = new Promise((res) => { savedShown = res; }); // (Save's answer is on the page)
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          await page.route('**/v1/node/settings', async (r) => {
            const m = r.request().method();
            if (m === 'PUT') { putSeen(); return r.fallback(); }
            if (m !== 'GET') return r.fallback();
            n++;
            if (n === 1) { // Try again's read: held, then the old failure
              await put; await saved; await sleep(50); // (after: Save's redraw is drawn; during: Save's toast is in, its read still held)
              await r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'the node didn’t answer in time' }) });
              heldDone(); return undefined;
            }
            if (n === 2 && when === 'during') { await held; await sleep(800); } // Save's read answers after it
            return r.fallback();
          });
          await page.click('#contactreload');
          await page.waitForTimeout(100);
          fixtures['/node/settings'] = settings('me@example.com', true);
          await page.fill('#contact', 'me@example.com');
          await page.click('#contactsave');
          check(await toastSays(page, 'Contact saved; music from Pubky is on'), `${T} Save says "Contact saved; music from Pubky is on" (${await toastText(page)})`);
          if (when === 'after') await page.waitForFunction(() => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === 'Music from Pubky is on'; }, null, { timeout: 5000 }).catch(() => {});
          savedShown();
          const answered = await Promise.race([held.then(() => true), sleep(5000).then(() => false)]);
          check(answered, `${T} the slow read has answered`);
          await page.waitForFunction(() => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === 'Music from Pubky is on'; }, null, { timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(600); // (whatever the slow read would draw is in)
          check(await pill(page) === 'Music from Pubky is on', `${T} the mark stays "Music from Pubky is on" (${await pill(page)})`);
          check(await page.locator('#contactreload').count() === 0, `${T} no Try again comes back`);
          check((await toastText(page)).includes('Contact saved; music from Pubky is on'), `${T} the message is still "Contact saved; music from Pubky is on" (${await toastText(page)})`);
          const at = await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
          check(at === 'contactsave', `${T} the focus isn't left on the page: it is still on Save, pressed last (${at})`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Try again shows its loader while it reads, and a second press reads nothing more
      {
        const T = `${width} Settings › Discover, Try again while it reads:`;
        const fixtures = { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contactreload');
          let release; const open = new Promise((res) => { release = res; }); let reads = 0;
          await page.route('**/v1/node/settings', async (r) => { if (r.request().method() !== 'GET') return r.fallback(); reads++; await open; return r.fallback(); });
          let asked = 0; page.on('request', (q) => { if (['/v1/info', '/v1/node/settings', '/v1/node'].includes(new URL(q.url()).pathname)) asked++; }); // (Settings' own reads, not a background poll)
          await page.click('#contactreload');
          for (let i = 0; i < 50 && reads === 0; i++) await page.waitForTimeout(100);
          await page.waitForTimeout(300);
          const [busyNow, spin] = await page.locator('#contactreload').evaluate((b) => [b.getAttribute('aria-busy'), b.classList.contains('is-spinning')]);
          check(busyNow === 'true' && spin, `${T} it is busy and shows its loader (aria-busy ${busyNow}, spinning ${spin})`);
          const before = asked;
          await page.locator('#contactreload').evaluate((b) => b.click());
          await page.waitForTimeout(400);
          check(asked === before && reads === 1, `${T} a second press asks nothing more (${asked - before} requests, ${reads} reads of the settings)`);
          release();
          check(await toastSays(page, 'Still couldn’t read this: the node didn’t answer in time'), `${T} then it says it still couldn’t read them (${await toastText(page)})`);
          check(reads === 1, `${T} one read in all (${reads})`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // A slow Try again whose read of the node fails after a later Save drew the page: no error page over it
      {
        const T = `${width} Settings › Discover, slow Try again failing after Save's redraw:`;
        const fixtures = { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contactreload');
          let infos = 0; let release; const open = new Promise((res) => { release = res; }); let failedSent; const sent = new Promise((res) => { failedSent = res; });
          await page.route('**/v1/info', async (r) => {
            if (r.request().method() !== 'GET' || ++infos !== 1) return r.fallback();
            await open; // Try again's read of the node: fails once Save's redraw is on the page
            await r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'the node broke' }) });
            failedSent(); return undefined;
          });
          await page.click('#contactreload');
          for (let i = 0; i < 50 && infos === 0; i++) await page.waitForTimeout(100);
          fixtures['/node/settings'] = settings('me@example.com', true);
          await page.fill('#contact', 'me@example.com');
          await page.click('#contactsave');
          check(await toastSays(page, 'Contact saved; music from Pubky is on'), `${T} Save says "Contact saved; music from Pubky is on" (${await toastText(page)})`);
          const drawn = await page.waitForFunction(() => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === 'Music from Pubky is on'; }, null, { timeout: 5000 }).then(() => true, () => false);
          check(drawn, `${T} Save's redraw marks "Music from Pubky is on"`);
          release(); check(await Promise.race([sent.then(() => true), page.waitForTimeout(5000).then(() => false)]), `${T} the slow read of the node has failed`); await page.waitForTimeout(600);
          const p = await page.evaluate(() => { const x = document.querySelector('#contact ~ .pill'); return x ? x.textContent.trim() : null; });
          const failedPage = await page.locator('#main [data-failed]').count();
          check(p === 'Music from Pubky is on' && failedPage === 0, `${T} Settings stay drawn: no error page over them (mark ${p}, error pages ${failedPage})`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // A slow Try again whose read of the node fails while Save's redraw still reads: its loader turns
      // until Save's redraw is drawn (not stopped while the old page, its Try again with it, still shows)
      {
        const T = `${width} Settings › Discover, slow Try again failing while Save's redraw reads:`;
        const fixtures = { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contactreload');
          let infos = 0; let release; const open = new Promise((res) => { release = res; }); let failedSent; const sent = new Promise((res) => { failedSent = res; });
          let putDone = false; let saveRead; const reading = new Promise((res) => { saveRead = res; }); let letRead; const go = new Promise((res) => { letRead = res; });
          await page.route('**/v1/info', async (r) => {
            if (r.request().method() !== 'GET' || ++infos !== 1) return r.fallback();
            await open; // Try again's read of the node: fails while Save's redraw is held below
            await r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'the node broke' }) });
            failedSent(); return undefined;
          });
          await page.route('**/v1/node/settings', async (r) => {
            const m = r.request().method();
            if (m === 'PUT') { await r.fallback(); putDone = true; return undefined; }
            if (m === 'GET' && putDone) { saveRead(); await go; } // Save's redraw's read: held
            return r.fallback();
          });
          await page.click('#contactreload');
          for (let i = 0; i < 50 && infos === 0; i++) await page.waitForTimeout(100);
          check(infos > 0, `${T} Try again reads the node`);
          fixtures['/node/settings'] = settings('me@example.com', true);
          await page.fill('#contact', 'me@example.com');
          await page.click('#contactsave');
          check(await Promise.race([reading.then(() => true), page.waitForTimeout(5000).then(() => false)]), `${T} Save's redraw reads the settings`);
          release(); check(await Promise.race([sent.then(() => true), page.waitForTimeout(5000).then(() => false)]), `${T} the slow read of the node has failed`);
          await page.waitForTimeout(400);
          const mark = await page.evaluate(() => { const b = document.getElementById('contactreload'); return b ? `${b.getAttribute('aria-busy')} ${b.classList.contains('is-spinning')}` : 'gone'; });
          check(mark === 'true true', `${T} Try again still shows its loader while the page isn't drawn (aria-busy, spinning: ${mark})`);
          letRead();
          const drawn = await page.waitForFunction(() => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === 'Music from Pubky is on'; }, null, { timeout: 5000 }).then(() => true, () => false);
          check(drawn, `${T} Save's redraw then marks "Music from Pubky is on"`);
          await page.waitForTimeout(300);
          const failedPage = await page.locator('#main [data-failed]').count();
          check(failedPage === 0 && await page.locator('#contactreload').count() === 0, `${T} no error page, no Try again (error pages ${failedPage})`);
          const at = await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
          check(at === 'contactsave', `${T} the focus is still on Save, pressed last (${at})`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // A slow Try again whose read fails once another page is open: no Settings error page over that page
      {
        const T = `${width} Settings › Discover, slow Try again failing after leaving Settings:`;
        const fixtures = { '/node/settings': { body: { error: 'the node didn’t answer in time' }, status: 503 } };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/settings/discover');
          await page.waitForSelector('#contactreload');
          let outs = 0; let release; const open = new Promise((res) => { release = res; }); let failedSent; const sent = new Promise((res) => { failedSent = res; });
          await page.route('**/v1/outputs', async (r) => {
            if (r.request().method() !== 'GET' || ++outs !== 1) return r.fallback();
            await open; // Try again's read of the outputs: fails once Albums is open
            await r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'the node broke' }) });
            failedSent(); return undefined;
          });
          await page.click('#contactreload');
          for (let i = 0; i < 50 && outs === 0; i++) await page.waitForTimeout(100);
          check(outs > 0, `${T} Try again reads the outputs`);
          await page.evaluate(() => document.querySelector('.nav-item[data-view="library"]').click());
          const libShown = await page.waitForFunction(() => !document.getElementById('contact') && !!document.querySelector('#main .page-head, #main h1, #main h2'), null, { timeout: 5000 }).then(() => true, () => false);
          check(libShown, `${T} Library is open`);
          release(); check(await Promise.race([sent.then(() => true), page.waitForTimeout(5000).then(() => false)]), `${T} the slow read has failed`); await page.waitForTimeout(600);
          const failedPage = await page.locator('#main [data-failed]').count();
          const view = await page.evaluate(() => { const n = document.querySelector('.nav-item.on'); return n ? n.dataset.view : null; });
          check(failedPage === 0 && view === 'library', `${T} Library stays drawn: no error page over it (error pages ${failedPage}, view ${view})`);
          await page.screenshot({ path: path.join(shots, `settings-left-${width}.png`) });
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
          check(await pill(page) === 'Music from Pubky is off: Save tries again', `${T} the read settings still mark "Music from Pubky is off: Save tries again" (${await pill(page)})`);
          await page.fill('#contact', '   ');
          await page.click('#contactsave');
          check(await toastSays(page, 'Enter an email or website'), `${T} it says "Enter an email or website" (${await toastText(page)})`);
          check(puts(state) === 0, `${T} nothing is sent (${puts(state)} PUT)`);
          check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'contact'), `${T} the field has the focus`);
          await page.screenshot({ path: path.join(shots, `settings-empty-${width}.png`) });
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Save, and the node answers Music from Pubky is on / didn’t start: the message says which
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
          const want = on ? 'Contact saved; music from Pubky is on' : 'Contact saved, but music from Pubky didn’t start: Save tries again';
          check(await toastSays(page, want), `${T} it says "${want}" (${await toastText(page)})`);
          if (!on) check(!(await toastText(page)).includes('music from Pubky is on'), `${T} not "music from Pubky is on"`);
          check(puts(state) === 1, `${T} one PUT (${puts(state)})`);
          await page.waitForFunction((w) => { const p = document.querySelector('#contact ~ .pill'); return p && p.textContent.trim() === w; }, on ? 'Music from Pubky is on' : 'Music from Pubky is off: Save tries again', { timeout: 5000 }).then(() => check(true, `${T} the redrawn mark follows the node`), async () => check(false, `${T} the redrawn mark follows the node (${await pill(page)})`));
          await page.screenshot({ path: path.join(shots, `settings-saved-${on ? 'on' : 'off'}-${width}.png`) });
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Home's Get started: the same Save, the same messages
      for (const c of [{ name: 'empty', type: '', want: 'Enter an email or website', sent: 0 }, { name: 'off', type: 'me@example.com', on: false, want: 'Contact saved, but music from Pubky didn’t start: Save tries again', sent: 1 }, { name: 'on', type: 'me@example.com', on: true, want: 'Contact saved; music from Pubky is on', sent: 1 }]) {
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
