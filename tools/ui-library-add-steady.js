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
            body: JSON.stringify({ homeserver: { mode: 'bundled', quota_mb: 10000, used_bytes: 0 }, saving }),
          });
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
          await page.waitForSelector('.mmempty .row-btns button', { timeout: 6000 });
          const emptyGap = await page.evaluate(() => {
            const rs = [...document.querySelectorAll('.mmempty .row-btns button')].map((b) => b.getBoundingClientRect());
            if (rs.length < 2) return 0;
            return rs[1].top >= rs[0].bottom - 1 ? rs[1].top - rs[0].bottom : rs[1].left - rs[0].right;
          });
          check(emptyGap >= 6, `${at} My music empty buttons have spacing (${emptyGap}px)`);

          await page.click('.mmempty [data-libup]');
          await page.waitForSelector('#libupload:not([hidden])', { timeout: 4000 });
          const dropFocused = await page.evaluate(() => document.activeElement === document.querySelector('#updrop'));
          check(dropFocused, `${at} clicking Upload files moves focus to dropzone`);

          const dropGap = await page.evaluate(() => {
            const rs = [...document.querySelectorAll('.dropzone .row-btns button')].map((b) => b.getBoundingClientRect());
            if (rs.length < 2) return 0;
            return rs[1].top >= rs[0].bottom - 1 ? rs[1].top - rs[0].bottom : rs[1].left - rs[0].right;
          });
          check(dropGap >= 6, `${at} dropzone buttons have spacing (${dropGap}px)`);

          // Wait across a 3s background savePoll redraw: #libupload must stay open
          const beforeSaves = storageGets;
          await page.evaluate(() => { document.querySelector('#libupload').dataset.before = ''; });
          await page.waitForSelector('#libupload:not([data-before])', { state: 'attached', timeout: 9000 }); // (drawn again)
          check(storageGets > beforeSaves && !(await page.evaluate(() => document.querySelector('#libupload').hidden)), `${at} Upload card stays open across savePoll redraw (${storageGets} storage reads)`);

          // (saved: no redraws every 3 s under the checks of the focus below)
          saving = { state: 'saved', pending: 0 };
          await page.evaluate(() => { document.querySelector('#libupload').dataset.before = ''; });
          await page.waitForSelector('#libupload:not([data-before])', { state: 'attached', timeout: 9000 });

          // Queue 2 audio files; first hits 507 -> second is short-circuited without a 2nd POST
          await page.setInputFiles('#upfiles', [
            { name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) },
            { name: 'two.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 2) },
          ]);
          await page.waitForSelector('#upretry', { timeout: 6000 });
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
          for (let i = 0; i < 80 && putCount < 2; i++) await page.waitForTimeout(50);
          await page.waitForSelector('#upretry', { timeout: 6000 });
          const lines = await page.evaluate(() => [...document.querySelectorAll('.uplist .upname')].map((x) => x.textContent).sort().join(','));
          check(putCount === 2 && lines === 'one.flac,two.flac', `${at} a failed file chosen again is tried in its own line (${lines}; PUT=${putCount})`);

          // Network drop on chunk PUT says "Can’t reach the node." inline instead of raw browser error
          uploadPhase = 'abort';
          await page.setInputFiles('#upfiles', [{ name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) }]);
          for (let i = 0; i < 80 && putCount < 3; i++) await page.waitForTimeout(50);
          await page.waitForSelector('#upretry', { timeout: 6000 });
          const abortMsg = await page.evaluate(() => ([...document.querySelectorAll('.uplist li')].find((li) => /one\.flac/.test(li.textContent)) || {}).textContent || '');
          check(/Can’t reach the node/.test(abortMsg), `${at} chunk network drop shows "Can’t reach the node." inline (${abortMsg})`);

          // HTML 502 on chunk PUT shows plain status ("The node answered 502"), not HTML or "The service"
          uploadPhase = 'html502';
          await page.setInputFiles('#upfiles', [{ name: 'one.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 1) }]);
          for (let i = 0; i < 80 && putCount < 4; i++) await page.waitForTimeout(50);
          await page.waitForSelector('#upretry', { timeout: 6000 });
          const htmlChunkMsg = await page.evaluate(() => ([...document.querySelectorAll('.uplist li')].find((li) => /one\.flac/.test(li.textContent)) || {}).textContent || '');
          check(/The node answered 502/.test(htmlChunkMsg) && !/The service|<html>/i.test(htmlChunkMsg), `${at} chunk HTML 502 shows plain status (${htmlChunkMsg})`);

          // Retry failed uploads cleanly
          uploadPhase = 'ok';
          await page.focus('#upretry');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => /2 files added|Uploaded 2 of 2/.test(document.querySelector('#upbox')?.textContent || ''), null, { timeout: 6000 });
          const afterRetry = await page.evaluate(() => ({ retryCount: document.querySelectorAll('#upretry').length, text: document.querySelector('#upbox')?.textContent || '' }));
          check(afterRetry.retryCount === 0 && /2 of 2/.test(afterRetry.text), `${at} Retry failed uploads both files and clears Retry failed`);
          const retryFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
          check(retryFocus === 'updrop', `${at} after Retry failed the focus is on the drop zone, not lost (${retryFocus})`);

          // HTML 502 on upload session POST shows plain status ("The node answered 502"), not raw HTML
          uploadPhase = 'postHtml502';
          await page.setInputFiles('#upfiles', [{ name: 'three.flac', mimeType: 'audio/flac', buffer: Buffer.alloc(64, 3) }]);
          await page.waitForSelector('#upretry', { timeout: 6000 });
          const htmlPostMsg = await page.evaluate(() => ([...document.querySelectorAll('.uplist li')].find((li) => /three\.flac/.test(li.textContent)) || {}).textContent || '');
          check(/The node answered 502/.test(htmlPostMsg) && !/<html>/i.test(htmlPostMsg), `${at} session POST HTML 502 shows plain status (${htmlPostMsg})`);
          await page.click('#upclear');

          // Closing upload card, then choosing Add music -> Upload files also opens and focuses #updrop
          await page.click('#libupclose');
          await page.click('#libadd');
          await page.waitForSelector('dialog[open] [data-ci="0"]', { timeout: 4000 });
          await page.click('dialog[open] [data-ci="0"]');
          const addMusicFocused = await page.waitForFunction(() => !document.querySelector('#libupload')?.hidden && document.activeElement === document.querySelector('#updrop'), null, { timeout: 4000 }).then(() => true, () => false);
          check(addMusicFocused, `${at} Add music -> Upload files moves focus to dropzone`);
          check(state.errors.length === 0, `${at} upload flow has no page errors`);
          await fx.cleanCopy(page);
        } finally {
          await context.close();
        }
      }

      // 2. Node library 3s scan poll preserves #folderadd, #scanerrs, #fixout & #fixgo
      {
        let infoReads = 0;
        let fixWrites = 0;
        const fixtures = {
          '/library/folders': { body: [['/mnt/nas/Music', true]] },
          '/library/identify': { body: { phase: 'ready', write_ids: false, acoustid_configured: true, counts: { total: 10, identified: 10, suggested: 0, skipped: 0, unknown: 0, unchecked: 0, outdated: 0 }, progress: { running: false, done: 10, total: 10 } } },
          '/library/tag-fixes': { body: { total: 1, cannot: 0, files: [{ title: 'Song 1', changes: [{ key: 'ARTISTS', now: ['A, B'], then: ['A', 'B'] }] }] } },
        };
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, fixtures });
        await context.route('**/v1/info', (r) => {
          infoReads++;
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              name: 'Fixture node',
              offline: false,
              scanning: true,
              library: { tracks: 10 + infoReads, albums: 1, artists: 1, files: 10, missing_files: 0 },
              last_scan: { finished_at: Math.floor(Date.now() / 1000) - 60, error_count: 2, errors: [['/mnt/nas/Music/bad.mp3', 'corrupt']] },
            }),
          });
        });
        await context.route('**/v1/library/folders', async (r) => {
          if (r.request().method() === 'POST') {
            await new Promise((res) => setTimeout(res, 3500));
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ scan_started: true }) });
          }
          return r.fallback();
        });
        let hidden = ['a', 'b', 'c'].map((n) => ({ path: `/mnt/nas/Music/${n}.flac`, hidden_at: 1700000000 }));
        await context.route('**/v1/library/hidden', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: hidden }) : r.fallback()));
        await context.route('**/v1/library/tag-fixes', (r) => {
          if (r.request().method() === 'POST') {
            fixWrites++;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ written: 1, skipped: [], backup_dir: '/tmp/bak' }) });
          }
          return r.fallback();
        });
        try {
          await fx.go(page, '/library/node');
          await page.waitForSelector('#folderadd', { timeout: 6000 });
          await page.click('#scanerrs summary');
          await page.click('#fixcheck');
          await page.waitForSelector('#fixgo', { timeout: 4000 });
          await page.fill('#folderadd', '/mnt/media/New');
          await page.focus('#folderadd');
          const beforeTracks = await page.evaluate(() => Number(/(\d+)\s+songs/.exec(document.querySelector('#main .libstatus')?.textContent || '')?.[1] || 0));
          await page.waitForFunction((n) => Number(/(\d+)\s+songs/.exec(document.querySelector('#main .libstatus')?.textContent || '')?.[1] || 0) > n, beforeTracks, { timeout: 6000 });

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

          await page.click('#fixgo');
          for (let i = 0; i < 80 && !fixWrites; i++) await page.waitForTimeout(50);
          check(fixWrites === 1, `${at} preserved #fixgo button still submits tag fixes`);

          // The song above goes from the taken-out list: the focus stays on the same song's Bring back
          const shownPaths = () => page.evaluate(() => [...document.querySelectorAll('[data-unhide]')].map((b) => b.closest('.set-row').querySelector('code').textContent).join(','));
          await page.evaluate(() => document.querySelectorAll('[data-unhide]')[1].focus());
          const wasOn = await page.evaluate(() => document.activeElement.closest('.set-row')?.querySelector('code')?.textContent);
          hidden = hidden.slice(1);
          await page.waitForFunction(() => document.querySelectorAll('[data-unhide]').length === 2, null, { timeout: 9000 });
          const isOn = await page.evaluate(() => document.activeElement.closest('.set-row')?.querySelector('code')?.textContent || document.activeElement.tagName);
          check(wasOn === 'Music/b.flac' && isOn === wasOn, `${at} Bring back keeps the focus on its song (${wasOn} -> ${isOn}; ${await shownPaths()})`);

          // A half-typed AcoustID key is not emptied by the scan poll
          await page.waitForSelector('#acidkey', { timeout: 6000 });
          await page.evaluate(() => { document.querySelector('#acidkey').dataset.before = ''; });
          await page.fill('#acidkey', 'half-a-key');
          await page.waitForTimeout(4200);
          const acid = await page.evaluate(() => ({ v: document.querySelector('#acidkey')?.value, on: document.activeElement?.id }));
          check(acid.v === 'half-a-key' && acid.on === 'acidkey', `${at} a half-typed AcoustID key stays over the scan poll (${JSON.stringify(acid)})`);
          // (nor by a redraw whose reads were already on their way when the typing began)
          await page.fill('#acidkey', '');
          const reads = () => state.hits.filter((h) => h.v === '/library/webdav').length;
          state.delay = (v) => (v === '/library/webdav' ? 1500 : 0);
          const r0 = reads();
          for (let i = 0; i < 140 && reads() === r0; i++) await page.waitForTimeout(50);
          await page.evaluate(() => { document.querySelector('#folderadd').dataset.before = ''; });
          await page.fill('#acidkey', 'typed-late');
          await page.waitForSelector('#folderadd:not([data-before])', { timeout: 6000 });
          const late = await page.evaluate(() => ({ v: document.querySelector('#acidkey')?.value, on: document.activeElement?.id, save: !document.querySelector('#acidsave')?.disabled }));
          check(late.v === 'typed-late' && late.on === 'acidkey' && late.save, `${at} a key typed while the page is read again stays (${JSON.stringify(late)})`);
          state.delay = 0;
          await page.fill('#acidkey', '');

          // Adding a folder across a 3s scan poll still clears the live #folderadd after success
          await page.fill('#folderadd', '/mnt/media/Added');
          await page.click('#folderbtn');
          await page.waitForFunction(() => document.querySelector('#folderadd')?.value === '', null, { timeout: 7000 }).then(() => true, () => false);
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
