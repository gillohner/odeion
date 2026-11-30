// Your library › Node library when the node couldn't read one of its lists (music folders, WebDAV
// shares, cloud drives) said "No folders yet", showed no share, or left a Cloud drives heading with
// nothing under it, as if there were none: an owner could add the same folder again. A list of songs
// taken out of the library it couldn't read left out that group, and its Bring back, the same way.
// Now each list that couldn't be read says so in its own group with Try again, and Add a folder and
// Add share stay.
// Try again draws the page again, and the lists the node now answers show. A node that reads them
// all shows them as before.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-node-library-unread.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/node-library-unread-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const BUSY = { status: 500, body: { error: 'the node is busy' } };
const FOLDERS = { body: [['/srv/music', true]] };
const SHARES = { body: [{ id: 'w1', name: 'NAS music', url: 'https://nas.local/music', user: 'me', tracks: 3, bytes: 1 }] };
const DRIVES = { body: { providers: [{ id: 'google', name: 'Google Drive', configured: true, connected: false, user: null }, { id: 'onedrive', name: 'OneDrive', configured: false, connected: false, user: null }], roots: [] } };
const HIDDEN = { body: [{ path: '/srv/music/Band/Album/03 Song.flac', hidden_at: 1793631888 }] };
const READ = { '/library/folders': FOLDERS, '/library/webdav': SHARES, '/library/drives': DRIVES, '/library/hidden': HIDDEN };
const UNREAD = { '/library/folders': BUSY, '/library/webdav': BUSY, '/library/drives': BUSY, '/library/hidden': BUSY };
const GROUPS = [['Music folders', 'the music folders'], ['WebDAV shares', 'the WebDAV shares'], ['Cloud drives', 'the cloud drives'], ['Taken out of the library', 'the songs taken out of the library']];
const TAKEN = 'Taken out of the library';

// Each group of the page: its heading, its rows' words, its failed notice and whether it has Try again
const groups = (page) => page.evaluate(() => [...document.querySelectorAll('#main .set-group')].map((g) => {
  const n = g.querySelector('[data-failed]');
  return { h: (g.querySelector('.set-h') || {}).textContent || '', text: g.querySelector('.set-rows').innerText.replace(/\s+/g, ' ').trim(), failed: n ? n.textContent.replace(/\s+/g, ' ').trim() : null, retry: !!(n && n.querySelector('[data-retry]')) };
}));
const byName = (gs, h) => gs.find((g) => g.h.toLowerCase() === h.toLowerCase());

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768]) {
      // ---- the node reads every list: they show, no failed notice ----
      {
        const what = `${w} read`;
        const { page, context, state } = await fx.create(browser, w, { fixtures: { ...READ } });
        try {
          await fx.go(page, '/library/node');
          const gs = await until(async () => { const g = await groups(page); return byName(g, 'Cloud drives') ? g : null; });
          check(!!gs, `${what}: Node library drew its groups`);
          if (gs) {
            check(gs.every((g) => !g.failed), `${what}: no failed notice`);
            check(/\/srv\/music/.test(byName(gs, 'Music folders').text) && !/No folders yet/.test(byName(gs, 'Music folders').text), `${what}: the folder shows`);
            check(/NAS music/.test(byName(gs, 'WebDAV shares').text), `${what}: the share shows`);
            check(/Google Drive/.test(byName(gs, 'Cloud drives').text) && /OneDrive/.test(byName(gs, 'Cloud drives').text), `${what}: both drives show`);
            const t = byName(gs, TAKEN);
            check(!!t && /Album\/03 Song\.flac/.test(t.text) && /Bring back/.test(t.text), `${what}: the song taken out shows with Bring back`);
          }
          await fx.cleanCopy(page);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- a node with none: says so (the fixture's own answers) ----
      {
        const what = `${w} none`;
        const { page, context, state } = await fx.create(browser, w, {});
        try {
          await fx.go(page, '/library/node');
          const gs = await until(async () => { const g = await groups(page); return byName(g, 'Cloud drives') ? g : null; });
          check(!!gs && gs.every((g) => !g.failed), `${what}: no failed notice`);
          check(!!gs && /No folders yet/.test(byName(gs, 'Music folders').text), `${what}: "No folders yet" when there are none`);
          check(!!gs && /Google Drive/.test(byName(gs, 'Cloud drives').text), `${what}: Cloud drives lists the drives`);
          check(!!gs && !byName(gs, TAKEN), `${what}: no "Taken out of the library" group when nothing is taken out`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- the node couldn't read them: each says so with Try again; Try again shows them ----
      {
        const what = `${w} unread`;
        const { page, context, state } = await fx.create(browser, w, { fixtures: { ...UNREAD } });
        try {
          await fx.go(page, '/library/node');
          const gs = await until(async () => { const g = await groups(page); return byName(g, 'Cloud drives') ? g : null; });
          check(!!gs, `${what}: Node library drew its groups`);
          for (const [h, words] of GROUPS) {
            const g = gs && byName(gs, h);
            check(!!g && g.failed === `Couldn’t read ${words}: the node is busy Try again`, `${what}: ${h} says it couldn't be read (${g && JSON.stringify(g.failed)})`);
            check(!!g && g.retry, `${what}: ${h} offers Try again`);
          }
          const f = gs && byName(gs, 'Music folders');
          check(!!f && !/No folders yet/.test(f.text), `${what}: no "No folders yet" for folders it couldn't read`);
          check(!!f && /Add a folder/.test(f.text), `${what}: Add a folder stays`);
          check(!!gs && /Add a WebDAV share/.test(byName(gs, 'WebDAV shares').text), `${what}: Add share stays`);
          await page.screenshot({ path: path.join(shots, `unread-${w}.png`), fullPage: true });
          await fx.cleanCopy(page);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
          // The node answers again: Try again (in Cloud drives) draws the page with every list
          Object.assign(state.fixtures, READ);
          const asked = state.hits.filter((x) => x.v === '/library/folders').length;
          await page.locator('#main .set-group', { hasText: 'Cloud drives' }).locator('[data-retry]').click();
          const after = await until(async () => { const g = await groups(page); return byName(g, 'Cloud drives') && /Google Drive/.test(byName(g, 'Cloud drives').text) ? g : null; });
          check(!!after, `${what}: Try again draws the drives`);
          check(!!after && after.every((g) => !g.failed), `${what}: no failed notice after Try again`);
          check(!!after && /\/srv\/music/.test(byName(after, 'Music folders').text) && /NAS music/.test(byName(after, 'WebDAV shares').text), `${what}: the folder and the share show after Try again`);
          check(!!after && !!byName(after, TAKEN) && /Album\/03 Song\.flac/.test(byName(after, TAKEN).text), `${what}: the song taken out shows after Try again`);
          check(state.hits.filter((x) => x.v === '/library/folders').length > asked, `${what}: Try again asked the node again`);
          check(!state.errors.length, `${what}: no page errors after Try again ${state.errors.join('; ')}`);
          if (w === 1280) await page.screenshot({ path: path.join(shots, `retried-${w}.png`), fullPage: true });
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- only the songs taken out couldn't be read: that group says so, its Try again brings them ----
      {
        const what = `${w} taken out unread`;
        const { page, context, state } = await fx.create(browser, w, { fixtures: { ...READ, '/library/hidden': BUSY } });
        try {
          await fx.go(page, '/library/node');
          const gs = await until(async () => { const g = await groups(page); return byName(g, 'Cloud drives') ? g : null; });
          const t = gs && byName(gs, TAKEN);
          check(!!t && t.failed === 'Couldn’t read the songs taken out of the library: the node is busy Try again' && t.retry, `${what}: "${TAKEN}" says it couldn't be read, with Try again (${t && JSON.stringify(t.failed)})`);
          check(!!gs && gs.filter((g) => g.failed).length === 1, `${what}: the lists it read show no notice`);
          if (w === 1280) await page.screenshot({ path: path.join(shots, `taken-out-unread-${w}.png`), fullPage: true });
          Object.assign(state.fixtures, READ);
          await page.locator('#main .set-group', { hasText: TAKEN }).locator('[data-retry]').click();
          const after = await until(async () => { const g = await groups(page); const a = g && byName(g, TAKEN); return a && /Bring back/.test(a.text) ? g : null; });
          check(!!after && after.every((g) => !g.failed), `${what}: Try again shows the song taken out with Bring back, no notice`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
          if (w === 1280) await page.screenshot({ path: path.join(shots, `taken-out-retried-${w}.png`), fullPage: true });
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- back from a drive's sign-in while the drives can't be read: the page still draws ----
      {
        const what = `${w} drive sign-in back, unread`;
        const { page, context, state } = await fx.create(browser, w, { fixtures: { ...UNREAD } });
        try {
          await page.addInitScript(() => sessionStorage.setItem('pm.driveLogin', 'google'));
          await fx.go(page, '/settings/library?drive=ok');
          const gs = await until(async () => { const g = await groups(page); return byName(g, 'Cloud drives') ? g : null; });
          const d = gs && byName(gs, 'Cloud drives');
          check(!!d && /Couldn’t read the cloud drives/.test(d.failed || ''), `${what}: Cloud drives says it couldn't be read (${d && JSON.stringify(d.failed)})`);
          const toast = await page.evaluate(() => { const t = document.querySelector('#toast'); return t && t.classList.contains('show') ? t.textContent : ''; });
          check(!/signed in/i.test(toast), `${what}: no "signed in: add a folder" toast with no drive rows to add from (${JSON.stringify(toast)})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
          // The node answers again: Try again draws the drives and the sign-in's return goes on (its folder picker)
          Object.assign(state.fixtures, READ, { '/library/drives': { body: { providers: [{ id: 'google', name: 'Google Drive', configured: true, connected: true, user: null }], roots: [] } }, '/library/drives/google/folders': { body: [{ id: 'f1', name: 'Albums' }] } });
          await page.locator('#main .set-group', { hasText: 'Cloud drives' }).locator('[data-retry]').click();
          const picker = await until(() => page.evaluate(() => { const g = document.querySelector('dialog.dialog[open] h2'); return g && /A folder on Google Drive/.test(g.textContent); }));
          check(!!picker, `${what}: after Try again, the drive's folder picker opens`);
          check(!state.errors.length, `${what}: no page errors after Try again ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
