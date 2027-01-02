// Your library (My music, Upload files, Node library):
//   * 1280, 768 desktop and 360 phone:
//     - Empty My music buttons (`Upload files` and `Copy from this node…`) and Upload dropzone
//       buttons (`Choose files` and `Choose a folder`) have visible spacing (> 0 px gap);
//     - Clicking empty-state `Upload files` or `Add music` › `Upload files` opens `#libupload`,
//       moves focus to `#updrop`, and keeps the box open across a background save poll redraw;
//     - Upload chunk HTTP 507 short-circuits remaining queued files without issuing extra POSTs,
//       shows the failure reason visibly inline in `.uplist`, and offers `Retry failed` (>= 44 px
//       tall on phone) to re-upload;
//     - a failed file chosen again goes on in its own line; Retry failed leaves the focus on the drop zone;
//     - Node library: the focus on a taken-out song's Bring back stays on that song when the list above it
//       changes, and an AcoustID key being typed is not emptied by the scan poll;
//     - Node library's 3 s scan poll preserves `#folderadd` text/selection/focus, open `#scanerrs`,
//       and `#fixout` tag-fix results + working `Write into N files` button, while `Add folder`
//       clears `#folderadd` after succeeding.
// Isolated API fixtures; no node needed: node tools/ui-library-add-steady.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: ['/tmp/pw', process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'library-add-steady-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const waitUntil = async (fn, ms = 15000, step = 25) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await fn());
};

// (waits end after 15 s, as a step does in ui-fixture.js: a busy machine can stand still for several)
(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 360]) {
      const phone = width < 600;
      const at = `${width}`;

      // 1. Empty My music + Upload spacing/focus/persistence + 507 stop + inline error + Retry failed
      {
        let uploadPhase = 'fail507';
        let postCount = 0;
        let putCount = 0;
        let storageGets = 0;
        let saving = { state: 'saving', pending: 1 };
        const fixtures = {
          '/pubky': { body: { user: 'pkuser123456789012345678901234567890123456789012345678' } },
          '/me/music': { body: { files: [], count: 0, bytes: 0 } },
        };
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, fixtures });
        await context.route('**/v1/storage', (r) => {
          storageGets++;
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ homeserver: { mode: 'remote', quota_mb: 10000, used_bytes: 0 }, saving }),
          });
        });
        let copyRate = 0; const ratePuts = []; let holdRatePut = null; let refuseRatePut = false;
        await context.route('**/v1/node/settings', async (r) => {
          if (r.request().method() === 'PUT') {
            if (holdRatePut) await holdRatePut;
            const b = JSON.parse(r.request().postData() || '{}');
            if (refuseRatePut) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'rate refused' }) });
            if (b.copy_rate != null) { copyRate = b.copy_rate; ratePuts.push(copyRate); }
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ copy_rate: copyRate }) });
        });
        let bulkPosts = 0; let holdBulk = null; let tagGets = 0; let bulkTagLabel = 'library';
        await context.route('**/v1/tags/bulk', async (r) => {
          bulkPosts++;
          if (holdBulk) await holdBulk;
          const b = JSON.parse(r.request().postData() || '{}');
          bulkTagLabel = b.label || 'library';
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: bulkTagLabel, tagged: 4, already: 1, skipped_no_identity: 0 }) });
        });
        await context.route(/\/v1\/tags(\?.*)?$/, (r) => {
          if (r.request().method() === 'GET') {
            const s = new URL(r.request().url()).search;
            if (!s || s === '?include_pending=1') {
              tagGets++;
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [{ uri: 'https://musicbrainz.org/recording/1', label: 'oldtag' }, ...(bulkPosts ? [{ uri: 'https://musicbrainz.org/recording/2', label: bulkTagLabel }] : [])] }) });
            }
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [], uri: fx.SONG }) });
          }
          return r.fallback();
        });
        await context.route(/\/v1\/library\/uploads(\?.*)?$/, (r) => {
          if (r.request().method() === 'POST') {
            if (uploadPhase === 'postHtml502') {
              return r.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>502 Bad Gateway</body></html>' });
            }
            postCount++;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: `up-${postCount}`, offset: 0, chunk_size: 4 * 1024 * 1024 }) });
          }
          return r.fallback();
        });
        await context.route(/\/v1\/library\/uploads\/up-\d+/, (r) => {
          if (r.request().method() === 'PUT') {
            putCount++;
            if (uploadPhase === 'html502') return r.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>502 Bad Gateway</body></html>' });
            if (uploadPhase === 'abort') return r.abort('failed');
            if (uploadPhase === 'fail507') {
              return r.fulfill({ status: 507, contentType: 'application/json', body: JSON.stringify({ error: 'Not enough space on your homeserver' }) });
            }
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ offset: 64, state: 'stored' }) });
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'receiving', offset: 0 }) });
        });
        try {
          await fx.go(page, '/library');
          await page.waitForSelector('.mmempty .row-btns button', { timeout: 15000 });
          const emptyGap = await page.evaluate(() => {
            const rs = [...document.querySelectorAll('.mmempty .row-btns button')].map((b) => b.getBoundingClientRect());
            if (rs.length < 2) return 0;
            return rs[1].top >= rs[0].bottom - 1 ? rs[1].top - rs[0].bottom : rs[1].left - rs[0].right;
          });
          check(emptyGap >= 6, `${at} My music empty buttons have spacing (${emptyGap}px)`);

          await page.click('.mmempty [data-libup]');
          await page.waitForSelector('#libupload:not([hidden])', { timeout: 15000 });
          const dropFocused = await page.evaluate(() => document.activeElement === document.querySelector('#updrop'));
          check(dropFocused, `${at} clicking Upload files moves focus to dropzone`);

          const dropGap = await page.evaluate(() => {
            const rs = [...document.querySelectorAll('.dropzone .row-btns button')].map((b) => b.getBoundingClientRect());
            if (rs.length < 2) return 0;
            return rs[1].top >= rs[0].bottom - 1 ? rs[1].top - rs[0].bottom : rs[1].left - rs[0].right;
          });
          check(dropGap >= 6, `${at} dropzone buttons have spacing (${dropGap}px)`);

          // Wait across a 3s background savePoll redraw: #libupload must stay open and #updrop keep focus
          const beforeSaves = storageGets;
          await page.evaluate(() => { document.querySelector('#libupload').dataset.before = ''; });
          await page.waitForSelector('#libupload:not([data-before])', { state: 'attached', timeout: 15000 }); // (drawn again)
          const keptDropFocus = await page.evaluate(() => document.activeElement === document.querySelector('#updrop'));
          check(storageGets > beforeSaves && !(await page.evaluate(() => document.querySelector('#libupload').hidden)), `${at} Upload card stays open across savePoll redraw (${storageGets} storage reads)`);
          check(keptDropFocus, `${at} My music savePoll redraw keeps focus on #updrop`);

          // Also keep scroll position, typed #imppath/#bulklabel/#copyrate, focus/caret, and open details.set-adv
          await page.evaluate(() => {
            document.querySelectorAll('details.set-adv').forEach((d) => { d.open = true; });
            document.querySelector('#imppath').value = '/mnt/usb/Jazz';
            document.querySelector('#copyrate').value = '500';
            const b = document.querySelector('#bulklabel');
            b.value = 'my-jazz';
            const m = document.querySelector('#main');
            m.scrollTop = 120;
            b.focus({ preventScroll: true });
            b.setSelectionRange(2, 4);
            document.querySelector('#libupload').dataset.before = '';
          });
          const beforeY = await page.evaluate(() => document.querySelector('#main').scrollTop);
          await page.waitForSelector('#libupload:not([data-before])', { state: 'attached', timeout: 15000 });
          const mineState = await page.evaluate(() => {
            const b = document.querySelector('#bulklabel');
            return {
              imp: document.querySelector('#imppath')?.value,
              rate: document.querySelector('#copyrate')?.value,
              bulk: b?.value,
              focused: document.activeElement === b,
              sel: [b?.selectionStart, b?.selectionEnd],
              adv: [...document.querySelectorAll('details.set-adv')].map((d) => d.open),
              y: document.querySelector('#main').scrollTop,
            };
          });
          check(
            mineState.imp === '/mnt/usb/Jazz' && mineState.rate === '500' && mineState.bulk === 'my-jazz'
              && mineState.focused && mineState.sel[0] === 2 && mineState.sel[1] === 4
              && mineState.adv.length === 2 && mineState.adv.every(Boolean)
              && beforeY >= 50 && Math.abs(mineState.y - beforeY) <= 5,
            `${at} My music savePoll redraw keeps scroll (${beforeY} -> ${mineState.y}), fields, caret, and open Advanced (${JSON.stringify(mineState)})`
          );
          // A copy speed limit still being typed at a redraw is saved when the box is left; one saved shows
          // the node's own value again, also when it is changed elsewhere
          await page.evaluate(() => { document.querySelectorAll('details.set-adv').forEach((d) => { d.open = true; }); const r = document.querySelector('#copyrate'); r.value = ''; r.focus(); });
          await page.keyboard.type('700');
          const again = async () => { await page.evaluate(() => { document.querySelector('#libupload').dataset.before = ''; }); await page.waitForSelector('#libupload:not([data-before])', { state: 'attached', timeout: 15000 }); };
          await again();
          const typing = await page.evaluate(() => ({ v: document.querySelector('#copyrate').value, on: document.activeElement?.id }));
          const putsEarly = ratePuts.length;
          await page.focus('#bulklabel');
          await waitUntil(() => ratePuts.length > 0);
          await page.waitForTimeout(150);
          check(typing.v === '700' && typing.on === 'copyrate' && putsEarly === 0 && ratePuts.join() === '700000', `${at} a copy speed limit typed across a redraw is saved once, when the box is left (${JSON.stringify(typing)}, early ${putsEarly}, saved ${ratePuts.join()})`);
          copyRate = 300000;
          await again();
          const elsewhere = await page.inputValue('#copyrate');
          check(elsewhere === '300', `${at} a limit changed elsewhere shows (${elsewhere})`);
          // My music redrawn while copy speed limit PUT is in flight:
          // (a) on success, sets defaultValue of the box now on page and removes onblur so blur sends nothing again
          ratePuts.length = 0;
          let releaseRatePut; holdRatePut = new Promise((res) => { releaseRatePut = res; });
          await page.evaluate(() => { const r = document.querySelector('#copyrate'); r.focus(); r.value = '800'; r.dispatchEvent(new Event('change', { bubbles: true })); });
          await again();
          releaseRatePut(); holdRatePut = null;
          await page.waitForFunction(() => document.querySelector('#copyrate')?.defaultValue === '800', null, { timeout: 15000 }).catch(() => {});
          const afterRedrawOk = await page.evaluate(() => { const r = document.querySelector('#copyrate'); return { val: r.value, def: r.defaultValue, hasBlur: !!r.onblur }; });
          await page.focus('#bulklabel');
          await page.waitForTimeout(150);
          check(afterRedrawOk.val === '800' && afterRedrawOk.def === '800' && !afterRedrawOk.hasBlur && ratePuts.join() === '800000', `${at} copyrate save succeeding after redraw updates box defaultValue, clears onblur, and sends once on blur (${JSON.stringify(afterRedrawOk)}, puts ${ratePuts.join()})`);
          // (b) on refusal with no newer number typed, resets value to defaultValue and removes onblur
          ratePuts.length = 0; refuseRatePut = true;
          holdRatePut = new Promise((res) => { releaseRatePut = res; });
          await page.evaluate(() => { const r = document.querySelector('#copyrate'); r.focus(); r.value = '950'; r.dispatchEvent(new Event('change', { bubbles: true })); });
          await again();
          releaseRatePut(); holdRatePut = null;
          await page.waitForFunction(() => document.querySelector('#copyrate')?.value === '800', null, { timeout: 15000 }).catch(() => {});
          const afterRedrawRefuse = await page.evaluate(() => { const r = document.querySelector('#copyrate'); return { val: r.value, def: r.defaultValue, hasBlur: !!r.onblur }; });
          await page.focus('#bulklabel');
          await page.waitForTimeout(150);
          check(afterRedrawRefuse.val === '800' && afterRedrawRefuse.def === '800' && !afterRedrawRefuse.hasBlur && ratePuts.length === 0, `${at} copyrate refusal after redraw restores box value, clears onblur, and sends nothing on blur (${JSON.stringify(afterRedrawRefuse)}, puts ${ratePuts.length})`);
          // (c) on refusal when a newer number was typed in the box, leaves the newer number alone
          await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); // ((b)'s words are still there)
          holdRatePut = new Promise((res) => { releaseRatePut = res; });
          await page.evaluate(() => { const r = document.querySelector('#copyrate'); r.focus(); r.value = '950'; r.dispatchEvent(new Event('change', { bubbles: true })); });
          await again();
          await page.evaluate(() => { const r = document.querySelector('#copyrate'); r.value = '650'; });
          releaseRatePut(); holdRatePut = null;
          await page.waitForFunction(() => /rate refused/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
          const keptNewer = await page.evaluate(() => document.querySelector('#copyrate')?.value);
          refuseRatePut = false;
          await page.focus('#bulklabel');
          await waitUntil(() => ratePuts.length > 0);
          check(keptNewer === '650' && ratePuts.join() === '650000', `${at} copyrate refusal after redraw keeps newer typed value (${keptNewer}, puts ${ratePuts.join()})`);
          await page.evaluate(() => { document.querySelector('#main').scrollTop = 0; });

          // (saved: no redraws every 3 s under the checks of the focus below)
          saving = { state: 'saved', pending: 0 };
          await page.evaluate(() => { document.querySelector('#libupload').dataset.before = ''; });
          await page.waitForSelector('#libupload:not([data-before])', { state: 'attached', timeout: 15000 });

          // Queue 2 audio files; first hits 507 -> second is short-circuited without a 2nd POST
          await page.setInputFiles('#upfiles', [
            { name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) },
            { name: 'two.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 2) },
          ]);
          await page.waitForSelector('#upretry', { timeout: 15000 });
          check(postCount === 1 && putCount === 1, `${at} HTTP 507 stops queued uploads immediately (POST=${postCount}, PUT=${putCount})`);
          const errShown = await page.evaluate(() => {
            const rows = [...document.querySelectorAll('.uplist li')];
            return rows.length === 2 && rows.every((li) => /Not enough space/i.test(li.textContent));
          });
          check(errShown, `${at} upload failure reason is visible inline on both rows`);
          if (phone) {
            const boxH = await page.evaluate(() => ['upretry', 'upclear'].map((id) => Math.round(document.getElementById(id).getBoundingClientRect().height)));
            check(boxH.every((h) => h >= 44), `${at} Retry failed and Clear the list are >= 44 px tall (${boxH.join(', ')})`);
          }
          await page.screenshot({ path: path.join(SHOTS, `upload-failed-${width}.png`) });

          // A failed file chosen again: no second line for it
          await page.setInputFiles('#upfiles', [{ name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) }]);
          await waitUntil(() => putCount >= 2, 15000, 50);
          await page.waitForSelector('#upretry', { timeout: 15000 });
          const lines = await page.evaluate(() => [...document.querySelectorAll('.uplist .upname')].map((x) => x.textContent).sort().join(','));
          check(putCount === 2 && lines === 'one.flac,two.flac', `${at} a failed file chosen again is tried in its own line (${lines}; PUT=${putCount})`);

          // Network drop on chunk PUT says "Can’t reach the node." inline instead of raw browser error
          uploadPhase = 'abort';
          await page.setInputFiles('#upfiles', [{ name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) }]);
          await waitUntil(() => putCount >= 3, 15000, 50);
          await page.waitForSelector('#upretry', { timeout: 15000 });
          const abortMsg = await page.evaluate(() => ([...document.querySelectorAll('.uplist li')].find((li) => /one\.flac/.test(li.textContent)) || {}).textContent || '');
          check(/Can’t reach the node/.test(abortMsg), `${at} chunk network drop shows "Can’t reach the node." inline (${abortMsg})`);

          // HTML 502 on chunk PUT shows plain status ("The node answered 502"), not HTML or "The service"
          uploadPhase = 'html502';
          await page.setInputFiles('#upfiles', [{ name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) }]);
          await waitUntil(() => putCount >= 4, 15000, 50);
          await page.waitForSelector('#upretry', { timeout: 15000 });
          const htmlChunkMsg = await page.evaluate(() => ([...document.querySelectorAll('.uplist li')].find((li) => /one\.flac/.test(li.textContent)) || {}).textContent || '');
          check(/The node answered 502/.test(htmlChunkMsg) && !/The service|<html>/i.test(htmlChunkMsg), `${at} chunk HTML 502 shows plain status (${htmlChunkMsg})`);

          // A file moved or deleted since it was chosen can't be read: said as such, not "Can’t reach the node."
          {
            uploadPhase = 'abort';
            const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'upfile-')); const p = path.join(dir, 'one.flac'); fs.writeFileSync(p, Buffer.alloc(64, 1));
            // (the first chunk is held back until the file is gone)
            await page.evaluate(() => { const f0 = window.fetch; window.__puts = 0; window.fetch = async (u, o) => { if (o && o.method === 'PUT' && /uploads/.test(String(u))) { window.__puts++; window.fetch = f0; await new Promise((r) => { window.__go = r; }); } return f0(u, o); }; });
            await page.setInputFiles('#upfiles', p);
            await page.waitForFunction(() => window.__puts === 1, null, { timeout: 15000 });
            fs.rmSync(dir, { recursive: true, force: true });
            await page.evaluate(() => window.__go());
            await page.waitForSelector('#upretry', { timeout: 15000 });
            const goneMsg = await page.evaluate(() => ([...document.querySelectorAll('.uplist li')].find((li) => /one\.flac/.test(li.textContent)) || {}).textContent || '');
            check(/This file can’t be read any more\. Choose it again\./.test(goneMsg), `${at} an upload whose file is gone is said as such (${goneMsg})`);
            // (the file again, for Retry failed below)
            const at0 = putCount;
            await page.setInputFiles('#upfiles', [{ name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) }]);
            await waitUntil(() => putCount >= at0 + 1, 15000, 50);
            await page.waitForSelector('#upretry', { timeout: 15000 });
          }

          // Retry failed uploads cleanly
          uploadPhase = 'ok';
          await page.focus('#upretry');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => /2 files added|Uploaded 2 of 2/.test(document.querySelector('#upbox')?.textContent || ''), null, { timeout: 15000 });
          const afterRetry = await page.evaluate(() => ({ retryCount: document.querySelectorAll('#upretry').length, text: document.querySelector('#upbox')?.textContent || '' }));
          check(afterRetry.retryCount === 0 && /2 of 2/.test(afterRetry.text), `${at} Retry failed uploads both files and clears Retry failed`);
          const retryFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
          check(retryFocus === 'updrop', `${at} after Retry failed the focus is on the drop zone, not lost (${retryFocus})`);

          // HTML 502 on upload session POST shows plain status ("The node answered 502"), not raw HTML
          uploadPhase = 'postHtml502';
          await page.setInputFiles('#upfiles', [{ name: 'three.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 3) }]);
          await page.waitForSelector('#upretry', { timeout: 15000 });
          const htmlPostMsg = await page.evaluate(() => ([...document.querySelectorAll('.uplist li')].find((li) => /three\.flac/.test(li.textContent)) || {}).textContent || '');
          check(/The node answered 502/.test(htmlPostMsg) && !/<html>/i.test(htmlPostMsg), `${at} session POST HTML 502 shows plain status (${htmlPostMsg})`);
          await page.click('#upclear');

          // Closing upload card, then choosing Add music -> Upload files also opens and focuses #updrop
          await page.click('#libupclose');
          await page.click('#libadd');
          await page.waitForSelector('dialog[open] [data-ci="0"]', { timeout: 15000 });
          await page.click('dialog[open] [data-ci="0"]');
          const addMusicFocused = await page.waitForFunction(() => !document.querySelector('#libupload')?.hidden && document.activeElement === document.querySelector('#updrop'), null, { timeout: 15000 }).then(() => true, () => false);
          check(addMusicFocused, `${at} Add music -> Upload files moves focus to dropzone`);
          check(state.errors.length === 0, `${at} upload flow has no page errors`);
          await fx.cleanCopy(page);

          // Tag my library: an empty field, Enter submit, busy/out persistence across savePoll, focus restore, and in-app tagLabels.mine invalidation
          await fx.go(page, '/song/lib-1');
          await page.waitForSelector('[data-htag-plus="song"]');
          await page.click('[data-htag-plus="song"]');
          await page.waitForFunction(() => [...document.querySelectorAll('#htagsugg-song option')].some((o) => o.value === 'oldtag'), null, { timeout: 15000 });
          const tagGetsBeforeBulk = tagGets;
          await page.evaluate(() => { window.__noReload = true; });

          saving = { state: 'saving', pending: 1 };
          if (phone) {
            await page.click('[data-bnav="library"]');
            await page.waitForSelector('.libnav [data-libnav="library"]', { timeout: 15000 });
            if (new URL(page.url()).pathname !== '/library') await page.click('.libnav [data-libnav="library"]');
          } else {
            await page.click('.nav-item[data-view="library"]');
          }
          await page.waitForSelector('#bulktag');
          await page.fill('#bulklabel', '');
          await again();
          await page.click('#bulktag');
          const empty = await page.evaluate(() => ({ val: document.querySelector('#bulklabel')?.value, on: document.activeElement?.id, said: document.querySelector('#toast')?.textContent || '' }));
          check(empty.val === '' && empty.on === 'bulklabel' && /Enter a tag/.test(empty.said) && bulkPosts === 0, `${at} an emptied tag stays empty across a redraw, and Tag says so (${JSON.stringify(empty)}, ${bulkPosts})`);

          // Enter in #bulklabel submits once; IME composition / keyCode 229 does not submit
          await page.fill('#bulklabel', 'late-night');
          await page.focus('#bulklabel');
          await page.evaluate(() => {
            const inp = document.querySelector('#bulklabel');
            inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
            inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
          });
          await page.waitForTimeout(100);
          const imePosts = bulkPosts;
          let releaseBulk; holdBulk = new Promise((res) => { releaseBulk = res; });
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => document.querySelector('#bulktag')?.getAttribute('aria-busy') === 'true', null, { timeout: 15000 });
          await again();
          const busyAcrossRedraw = await page.evaluate(() => {
            const b = document.querySelector('#bulktag');
            return { busy: b?.getAttribute('aria-busy'), hasBusyClass: b?.classList.contains('is-busy'), focusedId: document.activeElement?.id };
          });
          await page.click('#bulktag', { force: true });
          await page.waitForTimeout(100);
          const dedupedPosts = bulkPosts;
          await page.focus('#bulklabel');
          releaseBulk(); holdBulk = null;
          await page.waitForFunction(() => /#late-night: 4 songs tagged/.test(document.querySelector('#bulkout')?.textContent || ''), null, { timeout: 15000 });
          await again();
          const outAfterRedraw = await page.evaluate(() => ({ text: document.querySelector('#bulkout')?.textContent || '', focusedId: document.activeElement?.id }));
          check(imePosts === 0 && dedupedPosts === 1 && busyAcrossRedraw.busy === 'true' && busyAcrossRedraw.hasBusyClass && busyAcrossRedraw.focusedId === 'bulklabel', `${at} Enter submits #bulktag once, ignores IME, keeps busy across redraw (${imePosts}, ${dedupedPosts}, ${JSON.stringify(busyAcrossRedraw)})`);
          check(/#late-night: 4 songs tagged/.test(outAfterRedraw.text) && outAfterRedraw.focusedId === 'bulklabel', `${at} #bulkout and #bulklabel focus survive savePoll redraw (${JSON.stringify(outAfterRedraw)})`);

          // Pressing #bulktag via keyboard preserves/restores focus on #bulktag after completion (and does not steal if user clicked away)
          await page.focus('#bulktag');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => document.querySelector('#bulktag')?.getAttribute('aria-busy') !== 'true', null, { timeout: 15000 });
          const focusOnBtn = await page.evaluate(() => document.activeElement?.id);
          check(focusOnBtn === 'bulktag', `${at} keyboard #bulktag press keeps focus on #bulktag (${focusOnBtn})`);

          holdBulk = new Promise((res) => { releaseBulk = res; });
          await page.focus('#bulktag');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => document.querySelector('#bulktag')?.getAttribute('aria-busy') === 'true', null, { timeout: 15000 });
          await page.focus('#bulklabel');
          releaseBulk(); holdBulk = null;
          await page.waitForFunction(() => document.querySelector('#bulktag')?.getAttribute('aria-busy') !== 'true', null, { timeout: 15000 });
          const keptAway = await page.evaluate(() => document.activeElement?.id);
          check(keptAway === 'bulklabel', `${at} #bulktag completion does not steal focus when user moved away (${keptAway})`);

          // Navigate back in-app without reloading: tagLabels.mine cache was invalidated so item page re-fetches /tags and offers the bulk label
          for (let i = 0; i < 3 && new URL(page.url()).pathname !== '/song/lib-1'; i++) {
            await page.goBack();
            await page.waitForTimeout(100);
          }
          await page.waitForSelector('[data-htag-plus="song"]');
          await page.click('[data-htag-plus="song"]');
          await page.waitForFunction(() => [...document.querySelectorAll('#htagsugg-song option')].some((o) => o.value === 'late-night'), null, { timeout: 15000 });
          const afterInApp = await page.evaluate(() => ({ noReload: !!window.__noReload, path: location.pathname, hasBulkSugg: [...document.querySelectorAll('#htagsugg-song option')].some((o) => o.value === 'late-night') }));
          check(afterInApp.noReload && afterInApp.path === '/song/lib-1' && tagGets > tagGetsBeforeBulk && afterInApp.hasBulkSugg, `${at} bulk tag invalidates tagLabels.mine in-app for item tag suggestions (${tagGets} > ${tagGetsBeforeBulk}, ${JSON.stringify(afterInApp)})`);
          check(state.errors.length === 0, `${at} Tag my library flow has no page errors`);
          await fx.cleanCopy(page);
        } finally {
          await context.close();
        }
      }

      // 2. Node library 3s scan poll preserves #folderadd, #scanerrs, #fixout & #fixgo
      {
        let infoReads = 0;
        let scanningNow = true;
        let fixWrites = 0; let fixPostCalls = 0; let fixDone = false; let fixGetCalls = 0;
        let fixFail = false; let fixHold = null; let fixPostSeen = null;
        let idPostCount = 0; let idPostHold = null; let idPostSeen = null; let idGetHold = null; let idGetSeen = null;
        let checkHold = null; let idRunning = false; let idFails = 0;
        let idSettings = { auto_match: true, write_ids: false, acoustid_own: false };
        const fixtures = {
          '/library/folders': { body: [['/mnt/nas/Music', true]] },
          '/library/tag-fixes': { body: { total: 1, cannot: 0, files: [{ title: 'Song 1', changes: [{ key: 'ARTISTS', now: ['A, B'], then: ['A', 'B'] }] }] } },
        };
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, fixtures });
        await context.route('**/v1/library/identify', async (r) => {
          if (r.request().method() === 'POST') {
            idPostCount++;
            if (idPostSeen) idPostSeen();
            if (idPostHold) await idPostHold;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ started: true }) });
          }
          if (idGetSeen) idGetSeen();
          if (idGetHold) await idGetHold;
          return (idFails > 0 && idFails-- ? r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' }) : r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ phase: idRunning ? 'running' : 'ready', write_ids: idSettings.write_ids, auto_match: idSettings.auto_match, acoustid_configured: true, acoustid_own: idSettings.acoustid_own, counts: { total: 10, identified: 10, suggested: 0, skipped: 0, unknown: 0, unchecked: 0, outdated: 0 }, progress: { running: idRunning, done: 10, total: 10 } }),
          }));
        });
        await context.route('**/v1/library/identify/settings', async (r) => {
          const b = JSON.parse(r.request().postData() || '{}');
          if (typeof b.auto_match === 'boolean') idSettings.auto_match = b.auto_match;
          if (typeof b.acoustid_key === 'string') idSettings.acoustid_own = !!b.acoustid_key;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        });
        await context.route('**/v1/library/identify/key/check', async (r) => {
          if (checkHold) await checkHold;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, detail: 'Key is valid' }) });
        });
        await context.route('**/v1/info', (r) => {
          infoReads++;
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              name: 'Fixture node',
              offline: false,
              scanning: scanningNow,
              library: { tracks: 10 + infoReads, albums: 1, artists: 1, files: 10, missing_files: 0 },
              last_scan: { finished_at: Math.floor(Date.now() / 1000) - 60, error_count: 2, errors: [['/mnt/nas/Music/bad.mp3', 'corrupt']] },
            }),
          });
        });
        let folderHold = null;
        await context.route('**/v1/library/folders', async (r) => {
          if (r.request().method() === 'POST') {
            if (folderHold) await folderHold;
            else await new Promise((res) => setTimeout(res, 3500));
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ scan_started: true }) });
          }
          return r.fallback();
        });
        let hidden = ['a', 'b', 'c'].map((n) => ({ path: `/mnt/nas/Music/${n}.flac`, hidden_at: 1700000000 }));
        await context.route('**/v1/library/hidden', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: hidden }) : r.fallback()));
        await context.route(/\/v1\/library\/tag-fixes(\?.*)?$/, async (r) => {
          if (r.request().method() === 'POST') {
            fixPostCalls++;
            if (fixPostSeen) fixPostSeen();
            if (fixHold) await fixHold;
            if (fixFail) { fixFail = false; return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"write failed"}' }); }
            fixWrites++;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ written: 1, skipped: [], backup_dir: '/tmp/bak' }) });
          }
          fixGetCalls++;
          if (fixDone) {
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ total: 0, cannot: 0, files: [] }) });
          }
          return r.fallback();
        });
        try {
          await fx.go(page, '/library/node');
          await page.waitForSelector('#folderadd', { timeout: 15000 });
          await page.click('#scanerrs summary');
          await page.click('#fixcheck');
          await page.waitForSelector('#fixgo', { timeout: 15000 });
          await page.fill('#folderadd', '/mnt/media/New');
          await page.focus('#folderadd');
          const beforeTracks = await page.evaluate(() => Number(/(\d+)\s+songs/.exec(document.querySelector('#main .libstatus')?.textContent || '')?.[1] || 0));
          await page.waitForFunction((n) => Number(/(\d+)\s+songs/.exec(document.querySelector('#main .libstatus')?.textContent || '')?.[1] || 0) > n, beforeTracks, { timeout: 15000 });

          const kept = await page.evaluate(() => ({
            val: document.querySelector('#folderadd')?.value,
            focused: document.activeElement === document.querySelector('#folderadd'),
            errsOpen: !!document.querySelector('#scanerrs')?.open,
            fixGo: !!document.querySelector('#fixgo'),
          }));
          check(kept.val === '/mnt/media/New', `${at} Node library scan poll keeps #folderadd text (${kept.val})`);
          check(kept.focused, `${at} Node library scan poll keeps focus on #folderadd`);
          check(kept.errsOpen, `${at} Node library scan poll keeps #scanerrs open`);
          check(kept.fixGo, `${at} Node library scan poll keeps #fixout tag-fix results`);

          fixFail = true;
          let relFix; fixHold = new Promise((res) => { relFix = res; });
          const fixSeen = new Promise((res) => { fixPostSeen = res; });
          await page.focus('#fixgo');
          await page.keyboard.press('Enter');
          await Promise.race([fixSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /library/tag-fixes not seen')), 15000))]);
          fixPostSeen = null;
          const fixBusy = await page.evaluate(() => {
            const b = document.querySelector('#fixgo');
            return { text: b?.textContent.trim(), dis: b?.disabled, busy: b?.getAttribute('aria-busy'), ariaDis: b?.getAttribute('aria-disabled'), on: document.activeElement?.id };
          });
          check(fixBusy.text === 'Write into 1 file' && !fixBusy.dis && fixBusy.busy === 'true' && fixBusy.ariaDis === 'true' && fixBusy.on === 'fixgo', `${at} #fixgo keeps label, busy state, and focus while writing (${JSON.stringify(fixBusy)})`);
          relFix(); fixHold = null;
          await page.waitForFunction(() => document.querySelector('#fixgo')?.getAttribute('aria-busy') !== 'true', null, { timeout: 15000 });
          const fixAfterFail = await page.evaluate(() => {
            const b = document.querySelector('#fixgo');
            return { text: b?.textContent.trim(), dis: b?.disabled, on: document.activeElement?.id };
          });
          check(fixAfterFail.text === 'Write into 1 file' && !fixAfterFail.dis && fixAfterFail.on === 'fixgo', `${at} failed #fixgo restores original label and keeps focus (${JSON.stringify(fixAfterFail)})`);
          // (a) second Enter during fixHold sends nothing, (b) #fixgo survives scan redraw while writing,
          // and (c) focus returns to #fixgo when fixes remain and #fixcheck once all fixes finish
          let relOkFix; fixHold = new Promise((res) => { relOkFix = res; });
          const okSeen = new Promise((res) => { fixPostSeen = res; });
          const postsBeforeWrite = fixPostCalls;
          const getsBeforeWrite = fixGetCalls;
          await page.focus('#fixgo');
          await page.keyboard.press('Enter');
          await Promise.race([okSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('2nd POST /library/tag-fixes not seen')), 15000))]);
          fixPostSeen = null;
          await page.keyboard.press('Enter');
          await page.waitForTimeout(150);
          check(fixPostCalls === postsBeforeWrite + 1, `${at} second Enter on #fixgo during write sends nothing (${postsBeforeWrite} -> ${fixPostCalls})`);
          await page.evaluate(() => { const se = document.querySelector('#scanerrs'); if (se) se.dataset.before = ''; });
          await page.waitForSelector('#scanerrs:not([data-before])', { timeout: 15000 });
          const duringScan = await page.evaluate(() => {
            const b = document.querySelector('#fixgo');
            return { exists: !!b, busy: b?.getAttribute('aria-busy'), on: document.activeElement?.id };
          });
          check(duringScan.exists && duringScan.busy === 'true' && duringScan.on === 'fixgo', `${at} #fixgo survives scan redraw while writing with busy + focus (${JSON.stringify(duringScan)})`);
          await page.keyboard.press('Enter');
          await page.waitForTimeout(150);
          check(fixPostCalls === postsBeforeWrite + 1, `${at} Enter on #fixgo after scan redraw during write sends nothing (${fixPostCalls})`);
          relOkFix(); fixHold = null;
          await waitUntil(() => fixWrites === 1 && fixGetCalls > getsBeforeWrite, 15000, 50);
          await page.waitForSelector('#fixgo:not([aria-busy])', { timeout: 15000 });
          const afterWriteMore = await page.evaluate(() => {
            const b = document.querySelector('#fixgo');
            return { exists: !!b, busy: b?.getAttribute('aria-busy'), on: document.activeElement?.id };
          });
          check(fixWrites === 1 && afterWriteMore.exists && afterWriteMore.busy !== 'true' && afterWriteMore.on === 'fixgo', `${at} preserved #fixgo submits tag fixes and restores focus to #fixgo (${JSON.stringify(afterWriteMore)})`);
          fixDone = true;
          const getsBeforeLast = fixGetCalls;
          if (afterWriteMore.on !== 'fixgo') await page.focus('#fixgo');
          await page.keyboard.press('Enter');
          await waitUntil(() => fixWrites === 2 && fixGetCalls > getsBeforeLast, 15000, 50);
          await page.waitForFunction(() => /already say everything/i.test(document.querySelector('#fixout')?.textContent || ''), null, { timeout: 15000 });
          const afterWriteDone = await page.evaluate(() => ({
            fixGo: !!document.querySelector('#fixgo'),
            on: document.activeElement?.id,
            text: document.querySelector('#fixout')?.textContent || '',
          }));
          check(!afterWriteDone.fixGo && afterWriteDone.on === 'fixcheck' && /already say everything/i.test(afterWriteDone.text), `${at} completing #fixgo write restores focus to #fixcheck (${JSON.stringify(afterWriteDone)})`);

          // The song above goes from the taken-out list: the focus stays on the same song's Bring back
          const shownPaths = () => page.evaluate(() => [...document.querySelectorAll('[data-unhide]')].map((b) => b.closest('.set-row').querySelector('code').textContent).join(','));
          await page.evaluate(() => document.querySelectorAll('[data-unhide]')[1].focus());
          const wasOn = await page.evaluate(() => document.activeElement.closest('.set-row')?.querySelector('code')?.textContent);
          hidden = hidden.slice(1);
          await page.waitForFunction(() => document.querySelectorAll('[data-unhide]').length === 2, null, { timeout: 15000 });
          const isOn = await page.evaluate(() => document.activeElement.closest('.set-row')?.querySelector('code')?.textContent || document.activeElement.tagName);
          check(wasOn === 'Music/b.flac' && isOn === wasOn, `${at} Bring back keeps the focus on its song (${wasOn} -> ${isOn}; ${await shownPaths()})`);

          // While Check runs with #acidkey empty, the scan poll waits (does not wipe #acidout);
          // also if the page itself is drawn again while Check runs (e.g. an Add folder finishing), Check stays disabled/Checking… and finishes on the new card
          await page.waitForSelector('#acidkey', { timeout: 15000 });
          let releaseFolder; folderHold = new Promise((res) => { releaseFolder = res; });
          await page.fill('#folderadd', '/mnt/media/WhileCheck');
          await page.click('#folderbtn');
          let releaseCheck; checkHold = new Promise((res) => { releaseCheck = res; });
          await page.focus('#acidcheck');
          await page.click('#acidcheck');
          await page.evaluate(() => { document.querySelector('#acidrow').dataset.before = ''; });
          releaseFolder(); folderHold = null;
          await page.waitForSelector('#acidrow:not([data-before])', { timeout: 15000 });
          const redrawnDuringCheck = await page.evaluate(() => ({ out: document.querySelector('#acidout')?.textContent, dis: document.querySelector('#acidcheck')?.disabled }));
          check(redrawnDuringCheck.dis && redrawnDuringCheck.out === 'Checking…', `${at} page redrawn while Check runs keeps disabled and Checking… (${JSON.stringify(redrawnDuringCheck)})`);
          await page.waitForTimeout(3300);
          const duringCheck = await page.evaluate(() => ({ out: document.querySelector('#acidout')?.textContent, dis: document.querySelector('#acidcheck')?.disabled, val: document.querySelector('#acidkey')?.value }));
          check(duringCheck.val === '' && duringCheck.dis && duringCheck.out === 'Checking…', `${at} scan poll waits while AcoustID Check runs (${JSON.stringify(duringCheck)})`);
          releaseCheck(); checkHold = null;
          await page.waitForFunction(() => document.querySelector('#acidout')?.textContent === 'Key is valid', null, { timeout: 15000 });
          const afterCheckOnRedrawn = await page.evaluate(() => ({ out: document.querySelector('#acidout')?.textContent, dis: document.querySelector('#acidcheck')?.disabled, on: document.activeElement?.id }));
          check(!afterCheckOnRedrawn.dis && afterCheckOnRedrawn.out === 'Key is valid' && afterCheckOnRedrawn.on === 'acidcheck', `${at} Check finishes on the redrawn card and keeps focus (${JSON.stringify(afterCheckOnRedrawn)})`);
          // Its answer and the focus stay over the next redraw
          await page.evaluate(() => { document.querySelector('#folderadd').dataset.before = ''; });
          await page.waitForSelector('#folderadd:not([data-before])', { timeout: 15000 });
          const answered = await page.evaluate(() => ({ out: document.querySelector('#acidout')?.textContent, on: document.activeElement?.id }));
          check(answered.out === 'Key is valid' && answered.on === 'acidcheck', `${at} Check's answer and the focus stay over the scan's redraw (${JSON.stringify(answered)})`);

          // (nor by a redraw whose reads were already on their way when the typing began)
          await page.fill('#acidkey', '');
          const reads = () => state.hits.filter((h) => h.v === '/library/webdav').length;
          state.delay = (v) => (v === '/library/webdav' ? 1500 : 0);
          const r0 = reads();
          await waitUntil(() => reads() !== r0, 15000, 50);
          await page.evaluate(() => { document.querySelector('#folderadd').dataset.before = ''; });
          await page.fill('#acidkey', 'typed-late');
          // (takes up to 5.3 s on a quiet machine, when that read had already drawn the page: the scan's 3 s, 1.5 s more for the key just typed, the read's 1.5 s)
          await page.waitForSelector('#folderadd:not([data-before])', { timeout: 15000 });
          const late = await page.evaluate(() => ({ v: document.querySelector('#acidkey')?.value, on: document.activeElement?.id, save: !document.querySelector('#acidsave')?.disabled }));
          check(late.v === 'typed-late' && late.on === 'acidkey' && late.save, `${at} a key typed while the page is read again stays (${JSON.stringify(late)})`);
          state.delay = 0;
          // (nor taken away by consecutive failed reads of the card at redraws: error is shown in #idbox while waiting, and {key, said} returns when a read succeeds)
          idFails = 2;
          const errShown = await page.waitForFunction(() => { const b = document.querySelector('#idbox'); return b && !document.querySelector('#acidkey') && !/Loading/.test(b.textContent) && b.textContent.trim().length > 0; }, null, { timeout: 15000, polling: 50 }).then(() => true, () => false);
          const errText = await page.evaluate(() => document.querySelector('#idbox')?.textContent || '');
          const back = await page.waitForFunction(() => document.querySelector('#acidkey')?.value === 'typed-late', null, { timeout: 15000 }).then(() => true, () => false);
          const backSaid = await page.evaluate(() => document.querySelector('#acidout')?.textContent || '');
          check(errShown && back && backSaid === 'Key is valid', `${at} failed identify reads show error instead of Loading… ("${errText}") and restore key + Check answer (${back}, "${backSaid}")`);

          // Leaving Node library while a failed identify read kept a typed key clears the kept key
          await page.fill('#acidkey', 'left-before-ok');
          idFails = 1;
          await page.waitForFunction(() => document.querySelector('#idbox') && !document.querySelector('#acidkey'), null, { timeout: 15000, polling: 50 });
          await page.evaluate(() => { history.pushState(null, '', '/albums'); dispatchEvent(new PopStateEvent('popstate')); });
          await page.waitForFunction(() => !document.querySelector('#idbox'), null, { timeout: 15000 });
          idFails = 0;
          await page.evaluate(() => { history.pushState(null, '', '/library/node'); dispatchEvent(new PopStateEvent('popstate')); });
          await page.waitForSelector('#acidkey', { timeout: 15000 });
          const afterLeave = await page.inputValue('#acidkey');
          check(afterLeave === '', `${at} leaving Node library clears kept AcoustID key (${JSON.stringify(afterLeave)})`);

          // Scan finishing still redraws when a key is typed in #acidkey, keeping the key and focus
          await page.fill('#acidkey', 'half-a-key');
          await page.focus('#acidkey');
          scanningNow = false;
          await page.waitForFunction(() => {
            const st = document.querySelector('#main .libstatus')?.textContent || '';
            return !/Scanning/.test(st) && /in the library/.test(st);
          }, null, { timeout: 15000 });
          const acid = await page.evaluate(() => ({ v: document.querySelector('#acidkey')?.value, on: document.activeElement?.id, save: !document.querySelector('#acidsave')?.disabled }));
          check(acid.v === 'half-a-key' && acid.on === 'acidkey' && acid.save, `${at} scan ends with half-typed AcoustID key kept and Save enabled (${JSON.stringify(acid)})`);

          // Own-read renderIdentify (e.g. toggling #idauto) also preserves typed AcoustID key, while Save key clears it
          await page.click('#idauto');
          await page.waitForTimeout(200);
          const afterToggle = await page.evaluate(() => ({ v: document.querySelector('#acidkey')?.value, save: !document.querySelector('#acidsave')?.disabled }));
          check(afterToggle.v === 'half-a-key' && afterToggle.save, `${at} renderIdentify own read keeps typed AcoustID key (${JSON.stringify(afterToggle)})`);

          await page.click('#acidsave');
          await page.waitForFunction(() => document.querySelector('#acidkey')?.value === '' && document.querySelector('#acidclear'), null, { timeout: 15000 });
          check((await page.inputValue('#acidkey')) === '', `${at} Save key clears #acidkey after saving`);

          // An Identify run draws the card again every 1.5 s: the box being typed in stays the same one, the
          // focus stays on Save key, and Check's answer stays
          idRunning = true;
          await page.click('#idauto');
          await page.waitForSelector('#idphase[data-phase="running"]', { timeout: 15000 });
          const cardAgain = async () => { await page.evaluate(() => { document.querySelector('#acidrow').dataset.before = ''; }); await page.waitForSelector('#acidrow:not([data-before])', { timeout: 15000 }); };
          await cardAgain();
          await page.focus('#acidkey');
          await page.evaluate(() => { document.querySelector('#acidrow').dataset.before = ''; });
          await page.keyboard.type('abcdefgh', { delay: 300 });
          const typedIn = await page.evaluate(() => ({ same: !!document.querySelector('#acidrow[data-before]'), v: document.querySelector('#acidkey').value }));
          check(typedIn.same && typedIn.v === 'abcdefgh', `${at} the AcoustID box isn't replaced under someone typing (${JSON.stringify(typedIn)})`);
          await page.focus('#acidsave');
          await cardAgain();
          const onSave = await page.evaluate(() => ({ on: document.activeElement?.id, v: document.querySelector('#acidkey').value }));
          check(onSave.on === 'acidsave' && onSave.v === 'abcdefgh', `${at} the focus stays on Save key over a run's redraw (${JSON.stringify(onSave)})`);
          await page.click('#acidcheck');
          await page.waitForFunction(() => document.querySelector('#acidout')?.textContent === 'Key is valid', null, { timeout: 15000 });
          await cardAgain();
          const runSaid = await page.evaluate(() => ({ out: document.querySelector('#acidout')?.textContent, on: document.activeElement?.id }));
          check(runSaid.out === 'Key is valid' && runSaid.on === 'acidcheck', `${at} Check's answer and the focus stay over a run's redraw (${JSON.stringify(runSaid)})`);
          // One read of a run that fails doesn't take the typed key away: the card is read again
          idFails = 1;
          await waitUntil(() => !idFails, 15000, 50);
          await page.waitForTimeout(200);
          const afterFail = await page.evaluate(() => { const r = document.querySelector('#acidrow'); if (r) r.dataset.before = ''; return document.querySelector('#acidkey')?.value ?? document.querySelector('#idbox')?.textContent; });
          const readAgain = await page.waitForSelector('#acidrow:not([data-before])', { timeout: 15000 }).then(() => true, () => false);
          check(!idFails && afterFail === 'abcdefgh' && readAgain, `${at} a failed read of an Identify run keeps the typed key and is tried again (${afterFail}, ${readAgain})`);
          // Nothing typed: a failed read right after a switch is pressed doesn't end the run's progress for good
          await page.fill('#acidkey', '');
          await page.evaluate(() => document.activeElement.blur());
          // (every read until the page shows it: with one, the run's own read on its way at the press could take the
          // failure and be dropped for the switch's, so that nothing showed)
          idFails = 99;
          await page.evaluate(() => document.querySelector('#idauto').click());
          const wentAway = await page.waitForFunction(() => !document.querySelector('#idphase'), null, { timeout: 15000, polling: 25 }).then(() => true, () => false);
          idFails = 0;
          const cameBack = await page.waitForSelector('#idphase[data-phase="running"]', { timeout: 15000 }).then(() => true, () => false);
          check(wentAway && cameBack, `${at} an Identify run's progress comes back after a failed read (${wentAway}, ${cameBack})`);
          idRunning = false;
          await page.waitForSelector('#idphase[data-phase="ready"]', { timeout: 15000 });

          // Identify button (#idrun) stays busy across a page redraw and card refresh, deduplicates clicks, and keeps focus
          let releaseIdFolder; folderHold = new Promise((res) => { releaseIdFolder = res; });
          await page.fill('#folderadd', '/mnt/media/WhileIdRun');
          await page.click('#folderbtn');
          let relIdPost; idPostHold = new Promise((res) => { relIdPost = res; });
          const seenIdPost = new Promise((res) => { idPostSeen = res; });
          await page.focus('#idrun');
          await page.evaluate(() => { document.querySelector('#idrun').dataset.before = '1'; });
          await page.keyboard.press('Enter');
          await Promise.race([seenIdPost, new Promise((_, rej) => setTimeout(() => rej(new Error('POST /library/identify not seen')), 15000))]);
          idPostSeen = null;
          releaseIdFolder(); folderHold = null;
          await page.waitForSelector('#idrun:not([data-before])', { timeout: 15000 });
          const idBusyAfterRedraw = await page.evaluate(() => {
            const b = document.querySelector('#idrun');
            return { busy: b?.getAttribute('aria-busy'), ariaDis: b?.getAttribute('aria-disabled'), on: document.activeElement?.id };
          });
          await page.keyboard.press('Enter'); // duplicate press after redraw while POST is still in flight is ignored
          await page.waitForTimeout(50);
          check(idBusyAfterRedraw.busy === 'true' && idBusyAfterRedraw.ariaDis === 'true' && idBusyAfterRedraw.on === 'idrun' && idPostCount === 1, `${at} #idrun keeps busy state, focus, and deduplication across redraw (${JSON.stringify(idBusyAfterRedraw)}, posts=${idPostCount})`);
          let relIdGet; idGetHold = new Promise((res) => { relIdGet = res; });
          const seenIdGet = new Promise((res) => { idGetSeen = res; });
          await page.evaluate(() => { document.querySelector('#idrun').dataset.before = '2'; });
          relIdPost(); idPostHold = null;
          await Promise.race([seenIdGet, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /library/identify not seen after POST')), 15000))]);
          idGetSeen = null;
          await page.keyboard.press('Enter'); // duplicate press while card refreshes is ignored
          await page.waitForTimeout(50);
          const idBusyDuringRefresh = await page.evaluate(() => {
            const b = document.querySelector('#idrun');
            return { busy: b?.getAttribute('aria-busy'), ariaDis: b?.getAttribute('aria-disabled'), count: b ? 1 : 0 };
          });
          check(idBusyDuringRefresh.busy === 'true' && idBusyDuringRefresh.ariaDis === 'true' && idPostCount === 1, `${at} #idrun stays busy until Identify card refreshes and deduplicates (${JSON.stringify(idBusyDuringRefresh)}, posts=${idPostCount})`);
          relIdGet(); idGetHold = null;
          await page.waitForSelector('#idrun:not([data-before])', { timeout: 15000 });
          const idFocusedAfter = await page.evaluate(() => document.activeElement?.id);
          check(idFocusedAfter === 'idrun', `${at} #idrun keeps keyboard focus after card refresh (${idFocusedAfter})`);

          // Restart scan poll for Add folder check
          scanningNow = true;
          await page.evaluate(() => { document.querySelector('#folderadd').value = '/mnt/media/Added'; });
          await page.click('#folderbtn');
          await page.waitForFunction(() => document.querySelector('#folderadd')?.value === '', null, { timeout: 15000 }).then(() => true, () => false);
          const clearedVal = await page.evaluate(() => document.querySelector('#folderadd')?.value);
          check(clearedVal === '', `${at} Add folder clears #folderadd after success (${JSON.stringify(clearedVal)})`);
          check(state.errors.length === 0, `${at} Node library scan poll has no page errors`);
          await fx.cleanCopy(page);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} FAIL` : `${passed} ok`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
