// Genre pages (/genre/:id) support multi-select on their Songs section just like Bookmarks,
// Collections, Album, Artist, Smart collections, and Search.
//   * 1280, 768 desktop and 412, 360 phone:
//     - >= 2 songs: Select shows in #gsongs .section-head; clicking it reveals row checkboxes and
//       the selection bar; ticking songs updates the count; Play, Add to queue, Add to collection…,
//       Tag…, All, None, and Stop selecting work cleanly;
//     - 1 song: Select is hidden (.selone), keeping its space;
//     - in-place library_changed redraw re-fetches /library/genres/5; the ticks and the focus stay on
//       their songs when a new song sorts above them; an older answer that comes after a newer one is
//       dropped, and a read that fails leaves the page and its ticks, with the reason said;
//     - no page errors and no horizontal overflow.
// Isolated API fixtures; no node needed: node tools/ui-genre-select.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: ['/tmp/pw', process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'genre-select-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const tracks = Array.from({ length: 18 }, (_, i) => ({
  ...fx.track,
  id: i + 1,
  track_no: i + 1,
  title: `Genre Song ${i + 1}`,
  canonical_uri: `https://musicbrainz.org/recording/00000000-0000-4000-9000-${String(i + 1).padStart(12, '0')}`,
}));

const genreBody = (ts, suffix = '') => ({
  genre: { id: 5, name: `Jazz${suffix}`, albums: 1, tracks: ts.length },
  albums: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2021 }],
  tracks: ts,
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 412, 360]) {
      const phone = width < 600;
      const at = `${width} Genre`;
      // Multi-song genre: Select, library_changed redraw, queue, collection, tag, All/None, Cancel, Play
      {
        let genreReads = 0;
        // What the next reads answer: name suffix and songs, held until let go, or a failure
        let answer = { name: '', songs: tracks };
        let addedToCol = null;
        const tagged = [];
        const fixtures = {
          '/playlists': { body: [fx.summary] },
        };
        const { page, context, state } = await fx.create(browser, width, { tracks, mobile: phone, fixtures });
        await context.route('**/v1/library/genres/5', async (r) => {
          genreReads++;
          const a = answer;
          if (a.hold) await a.hold;
          if (a.fail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'the library is busy' }) });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(genreBody(a.songs, a.name)) });
        });
        await context.route('**/v1/playlists/c1/items', (r) => {
          addedToCol = JSON.parse(r.request().postData() || '{}');
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        });
        let tagMode = 'ok';
        await context.route('**/v1/tags', (r) => {
          if (r.request().method() === 'PUT') {
            if (tagMode === 'failAll') return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Homeserver unavailable' }) });
            if (tagMode === 'failSecond' && tagged.length >= 1) return r.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Rate limited' }) });
            tagged.push(JSON.parse(r.request().postData() || '{}'));
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          }
          return r.fallback();
        });
        let emitWs;
        await context.routeWebSocket(/\/v1\/events/, (ws) => {
          emitWs = (msg) => ws.send(JSON.stringify(msg));
          ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        try {
          await fx.go(page, '/genre/5');
          const hasSel = await page.locator('#gsongs [data-selstart]').waitFor({ timeout: 5000 }).then(() => true, () => false);
          check(hasSel, `${at}: Songs section has Select button`);
          if (!hasSel) continue;
          const visible = await page.evaluate(() => { const b = document.querySelector('#gsongs [data-selstart]'); return !!b && b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden'; });
          check(visible, `${at}: Select button is visible for ${tracks.length} songs`);
          await page.click('#gsongs [data-selstart]');
          await page.waitForSelector('.selbar', { timeout: 4000 });
          const boxes = await page.locator('#gsongs .selbox input').count();
          check(boxes === tracks.length, `${at}: clicking Select shows ${boxes}/${tracks.length} row checkboxes`);

          await page.click('#gsongs .track[data-i="1"] .selbox input');
          await page.click('#gsongs .track[data-i="3"] .selbox input');
          const c2 = (await page.textContent('.selbar .selcount')).trim();
          check(c2 === '2 songs selected', `${at}: ticking 2 rows updates count (${c2})`);

          // Scroll down and focus checkbox 3 before library_changed redraws in place
          await page.evaluate(() => {
            const m = document.querySelector('#main');
            m.scrollTop = 200;
            document.querySelector('#gsongs .track[data-i="3"] .selbox input').focus();
          });
          const scrollBefore = await page.evaluate(() => document.querySelector('#main').scrollTop);

          // In-place library_changed redraw re-fetches /library/genres/5 and preserves ticked songs, scroll, and focus
          // (a new song sorts above them: the ticks and the focus go on with their songs)
          const readsBefore = genreReads;
          answer = { name: ' Updated', songs: [{ ...tracks[0], id: 99, title: 'Genre Song 0', canonical_uri: null }, ...tracks] };
          emitWs({ type: 'library_changed', library_rev: 1 });
          await page.waitForFunction((want) => {
            const h = document.querySelector('#main h1');
            return h && h.textContent.includes(want);
          }, 'Jazz Updated', { timeout: 4000 });
          await page.waitForTimeout(80);
          const kept = await page.evaluate(() => {
            const a = document.activeElement;
            return {
              bar: !!document.querySelector('.selbar'),
              c: document.querySelector('.selbar .selcount')?.textContent?.trim(),
              checked: [...document.querySelectorAll('#gsongs .track')].filter((x) => x.querySelector('.selbox input').checked).map((x) => x.dataset.tid),
              scroll: document.querySelector('#main').scrollTop,
              focusK: a && a.matches('.selbox input') ? a.closest('.track').dataset.tid : null,
            };
          });
          check(genreReads > readsBefore && kept.bar && kept.c === '2 songs selected' && kept.checked.join(',') === '2,4' && Math.abs(kept.scroll - scrollBefore) <= 2 && kept.focusK === '4', `${at}: library_changed redrew Genre (${readsBefore} -> ${genreReads}) with a new song on top and kept the ticks (${kept.checked}), scroll (${scrollBefore} -> ${kept.scroll}), and the focus (song ${kept.focusK}) on their songs`);

          // An older read that answers after a newer one doesn't replace it
          const h1 = () => page.evaluate(() => document.querySelector('#main h1')?.textContent || '');
          const reads = async (n) => { for (let i = 0; i < 80 && genreReads < n; i++) await page.waitForTimeout(50); return genreReads >= n; };
          let letGo; const n1 = genreReads;
          answer = { name: ' Older', songs: tracks, hold: new Promise((ok) => { letGo = ok; }) };
          await page.waitForTimeout(1100); // (redraws are a second apart at least)
          emitWs({ type: 'library_changed', library_rev: 2 });
          const heldRead = await reads(n1 + 1);
          answer = { name: ' Newer', songs: tracks };
          emitWs({ type: 'library_changed', library_rev: 3 });
          await page.waitForFunction(() => document.querySelector('#main h1')?.textContent.includes('Jazz Newer'), null, { timeout: 4000 }).catch(() => {});
          const newer = await h1(); const oldAnswer = page.waitForResponse('**/v1/library/genres/5', { timeout: 4000 }).catch(() => null);
          letGo(); await oldAnswer; await page.waitForTimeout(250);
          const after = await h1();
          check(heldRead && newer === 'Jazz Newer' && after === 'Jazz Newer', `${at}: an older read's late answer doesn't replace the newer page (${newer} -> ${after})`);

          // The focus on a song's Match: once that song is matched its button is gone, and its name takes
          // the focus, not another song's Match. A song's link: the same song's, with a new song above
          const noId = (t) => ({ ...t, canonical: null, canonical_uri: null }); const withId = (t) => ({ ...t, canonical: [{ kind: 'recording', mbid: '00000000-0000-4000-9000-000000000003' }] });
          const draw = async (name, songs) => { await page.waitForTimeout(1100); answer = { name, songs }; emitWs({ type: 'library_changed', library_rev: 9 }); await page.waitForFunction((n) => document.querySelector('#main h1')?.textContent.endsWith(n), name, { timeout: 5000 }); await page.waitForTimeout(120); };
          const on = () => page.evaluate(() => { const a = document.activeElement; return `${a.closest('.track')?.dataset.tid || a.tagName}:${a.dataset.act || ''}`; });
          await draw(' Unmatched', tracks.map(noId));
          if (!phone) { // (a phone's rows have no Match button)
            await page.evaluate(() => document.querySelector('.track[data-tid="3"] [data-act="identify"]').focus());
            const m0 = await on();
            await draw(' Matched', tracks.map((t) => (t.id === 3 ? withId(t) : noId(t))));
            const m1 = await on();
            check(m0 === '3:identify' && m1 === '3:song', `${at}: a song matched meanwhile keeps the focus on its row (${m0} -> ${m1})`);
          }
          if (width === 1280) {
            const mbid = '00000000-0000-4000-9000-000000000099';
            await context.route('**/v1/library/tracks/3/candidates*', (r) => r.fulfill({
              status: 200, contentType: 'application/json',
              body: JSON.stringify({ suggestions: [{ id: 77, recording_mbid: mbid, title: 'Genre Song 3', artist: 'Sefa', release_title: 'Journey', score: 0.98 }] }),
            }));
            await context.route('**/v1/library/suggestions/77/accept*', (r) => r.fulfill({
              status: 200, contentType: 'application/json',
              body: JSON.stringify({ ...tracks[2], canonical: [{ kind: 'recording', mbid }] }),
            }));
            await draw(' Unmatched-act', tracks.map(noId));
            await page.focus('.track[data-tid="3"] [data-act="identify"]');
            await page.keyboard.press('Enter');
            await page.waitForSelector('dialog[open]', { timeout: 3000 });
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 3000 });
            const afterCancel = await on();
            check(afterCancel === '3:identify', `${at}: cancelling Match returns keyboard focus to Match (${afterCancel})`);
            await page.keyboard.press('Enter');
            await page.waitForSelector('dialog[open] .choice.primary', { timeout: 3000 });
            await page.keyboard.press('Enter');
            await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('.track[data-tid="3"] [data-act="identify"]'), null, { timeout: 3000 });
            const afterMatch = await page.evaluate(() => {
              const a = document.activeElement;
              const link = document.querySelector('.track[data-tid="3"] [data-act="song"]');
              return { on: `${a.closest('.track')?.dataset.tid || a.tagName}:${a.dataset.act || ''}`, href: link ? new URL(link.href).pathname : '' };
            });
            check(afterMatch.on === '3:song' && afterMatch.href === `/song/mb-${mbid}`, `${at}: accepting Match updates song href and moves keyboard focus to the song link (${JSON.stringify(afterMatch)})`);
          }
          await page.evaluate(() => document.querySelector('.track[data-tid="3"] [data-act="song"]').focus());
          await draw(' Moved', [{ ...tracks[0], id: 99, title: 'Genre Song 0', canonical_uri: null }, ...tracks]);
          const m2 = await on();
          check(m2 === '3:song', `${at}: a song's link keeps the focus when a new song sorts above it (${m2})`);
          await draw(' Newer', tracks);

          // Several changes at once are one or two reads, not one each; a read that fails leaves the page
          await page.waitForTimeout(1100);
          const n2 = genreReads; answer = { fail: true };
          for (let i = 0; i < 12; i++) emitWs({ type: 'library_changed', library_rev: 4 + i });
          await reads(n2 + 2); await page.waitForTimeout(400);
          const failedRead = await page.evaluate(() => ({ h: document.querySelector('#main h1')?.textContent, rows: document.querySelectorAll('#gsongs .track').length, c: document.querySelector('.selbar .selcount')?.textContent?.trim(), said: document.querySelector('#toast')?.textContent || '' }));
          check(genreReads - n2 >= 1 && genreReads - n2 <= 3, `${at}: 12 library changes at once are ${genreReads - n2} reads of the genre`);
          check(failedRead.h === 'Jazz Newer' && failedRead.rows === tracks.length && failedRead.c === '2 songs selected' && /busy/i.test(failedRead.said), `${at}: a read that fails leaves the page and its ticks and says why (${JSON.stringify(failedRead)})`);
          answer = { name: ' Newer', songs: tracks };

          await page.screenshot({ path: path.join(SHOTS, `genre-select-${width}.png`) });

          // Tag… edge cases: empty submit warns and keeps Select open; all-failing PUT /tags keeps
          // Select open with its checkboxes and error toast (never "Tagged 0 songs"); partial failure
          // reports the error alongside the tagged count
          if (width === 1280) {
            await page.focus('.selbar [data-sel="tag"]');
            await page.keyboard.press('Enter');
            await page.waitForSelector('dialog[open] input', { timeout: 3000 });
            await page.keyboard.press('Enter');
            await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 3000 });
            const emptyState = await page.evaluate(() => ({
              bar: !!document.querySelector('.selbar'),
              c: document.querySelector('.selbar .selcount')?.textContent?.trim(),
              toast: document.querySelector('#toast')?.textContent || '',
              err: document.querySelector('#toast')?.classList.contains('error'),
              focusSel: document.activeElement?.dataset?.sel || null,
            }));
            check(emptyState.bar && emptyState.c === '2 songs selected' && /Type a tag first/i.test(emptyState.toast) && emptyState.err && emptyState.focusSel === 'tag', `${at}: empty Tag… submit warns and keeps Select open + focus (${JSON.stringify(emptyState)})`);

            tagMode = 'failAll';
            await page.keyboard.press('Enter');
            await page.waitForSelector('dialog[open] input', { timeout: 3000 });
            await page.fill('dialog[open] input', 'late-night');
            await page.keyboard.press('Enter');
            await page.waitForFunction(() => !document.querySelector('dialog[open]') && /homeserver unavailable/i.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 3000 });
            const failState = await page.evaluate(() => ({
              bar: !!document.querySelector('.selbar'),
              c: document.querySelector('.selbar .selcount')?.textContent?.trim(),
              toast: document.querySelector('#toast')?.textContent || '',
              err: document.querySelector('#toast')?.classList.contains('error'),
              focusSel: document.activeElement?.dataset?.sel || null,
            }));
            check(failState.bar && failState.c === '2 songs selected' && !/Tagged 0/.test(failState.toast) && failState.err && failState.focusSel === 'tag', `${at}: failed PUT /tags keeps Select open with error toast and focus (${JSON.stringify(failState)})`);

            tagMode = 'failSecond';
            await page.keyboard.press('Enter');
            await page.waitForSelector('dialog[open] input', { timeout: 3000 });
            await page.fill('dialog[open] input', 'late-night');
            await page.keyboard.press('Enter');
            await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('.selbar'), null, { timeout: 3000 });
            const partState = await page.evaluate(() => ({
              toast: document.querySelector('#toast')?.textContent || '',
              err: document.querySelector('#toast')?.classList.contains('error'),
            }));
            check(tagged.length === 1 && /Tagged 1 song #late-night; 1 song failed \(The service is busy/.test(partState.toast) && partState.err, `${at}: partial Tag… failure reports tagged + failed (${JSON.stringify(partState)})`);
            tagged.length = 0;
            tagMode = 'ok';

            // Re-open Select with 2 songs ticked for the happy-path Tag… test below
            await page.click('#gsongs [data-selstart]');
            await page.waitForSelector('.selbar', { timeout: 4000 });
            await page.click('#gsongs .track[data-i="1"] .selbox input');
            await page.click('#gsongs .track[data-i="3"] .selbox input');
          }

          // Tag…
          await page.click('.selbar [data-sel="tag"]');
          await page.waitForSelector('dialog[open] input', { timeout: 3000 });
          await page.fill('dialog[open] input', 'late-night');
          await page.click('dialog[open] .btn.primary');
          await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('.selbar'), null, { timeout: 3000 });
          check(tagged.length === 2 && tagged.every((t) => t.label === 'late-night'), `${at}: Tag… tags picked songs and ends Select (${tagged.length})`);

          // Re-open Select, test Add to collection…
          await page.click('#gsongs [data-selstart]');
          await page.waitForSelector('.selbar', { timeout: 4000 });
          await page.click('#gsongs .track[data-i="1"] .selbox input');
          await page.click('#gsongs .track[data-i="3"] .selbox input');
          await page.click('.selbar [data-sel="playlist"]');
          await page.waitForSelector('#pplist [data-ppi]', { timeout: 3000 });
          await page.click('#pplist [data-ppi]');
          await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 3000 });
          check(addedToCol && Array.isArray(addedToCol.track_ids) && addedToCol.track_ids.join(',') === '2,4', `${at}: Add to collection… adds picked songs and ends Select (${JSON.stringify(addedToCol)})`);

          // Re-open Select, test All / None and Stop selecting (cancel)
          await page.click('#gsongs [data-selstart]');
          await page.waitForSelector('.selbar', { timeout: 4000 });
          await page.click('.selbar [data-sel="all"]');
          const allCount = (await page.textContent('.selbar .selcount')).trim();
          check(allCount === `${tracks.length} songs selected`, `${at}: All selects all ${tracks.length} songs (${allCount})`);
          await page.click('.selbar [data-sel="all"]');
          const noneCount = (await page.textContent('.selbar .selcount')).trim();
          check(noneCount === '0 songs selected', `${at}: None clears selection (${noneCount})`);
          await page.click('.selbar [data-sel="cancel"]');
          await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 3000 });
          check(await page.locator('#gsongs .selbox').count() === 0, `${at}: Stop selecting ends Select and removes checkboxes`);

          // Add to queue
          await page.click('#gsongs [data-selstart]');
          await page.waitForSelector('.selbar', { timeout: 4000 });
          await page.click('#gsongs .track[data-i="1"] .selbox input');
          await page.click('#gsongs .track[data-i="3"] .selbox input');
          await page.click('.selbar [data-sel="queue"]');
          await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === 2, null, { timeout: 3000 });
          await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 3000 });
          const queuedIds = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((x) => x.track_id).join(','));
          check(queuedIds === '2,4', `${at}: Add to queue from Genre queues picked songs and ends Select (${queuedIds})`);

          // Play
          await page.click('#gsongs [data-selstart]');
          await page.waitForSelector('.selbar', { timeout: 4000 });
          await page.click('#gsongs .track[data-i="0"] .selbox input');
          await page.click('.selbar [data-sel="play"]');
          await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 3000 });
          await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((x) => x.track_id).join(',') === '1', null, { timeout: 3500 }).catch(() => {});
          const playedIds = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((x) => x.track_id).join(','));
          check(playedIds === '1', `${at}: Play replaces queue with picked song and ends Select (${playedIds})`);

          // Add to queue while a library change redraws Genre: the new bar keeps Add to queue busy
          // and focused, drops a second click, and closes once the queue request finishes
          if (width === 1280) {
            const z1 = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'stopped', queue: [], queue_index: 0, volume: { percent: 40 } };
            let qPosts = 0; let releaseQ = null;
            await context.route('**/v1/zones/z1/queue**', (r) => {
              if (r.request().method() === 'POST') {
                qPosts++;
                return new Promise((res) => { releaseQ = () => res(r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(z1) })); });
              }
              return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
            });
            emitWs({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 10, zones: [z1] });
            await page.click('#zonebtn');
            await page.waitForSelector('#zonepop [data-zone="z1"]', { timeout: 3000 });
            await page.click('#zonepop [data-zone="z1"]');
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => document.querySelector('#zonename')?.textContent.includes('Kitchen'), null, { timeout: 3000 });
            await page.click('#gsongs [data-selstart]');
            await page.waitForSelector('.selbar', { timeout: 4000 });
            await page.click('#gsongs .track[data-i="1"] .selbox input');
            await page.click('#gsongs .track[data-i="3"] .selbox input');
            await page.focus('.selbar [data-sel="queue"]');
            await page.keyboard.press('Enter');
            for (let i = 0; i < 60 && qPosts < 1; i++) await page.waitForTimeout(30);
            await page.evaluate(() => { window.__oldBar = document.querySelector('.selbar'); });
            await page.waitForTimeout(1100);
            answer = { name: ' Queued', songs: [{ ...tracks[0], id: 98, title: 'Genre Song 00', canonical_uri: null }, ...tracks] };
            emitWs({ type: 'library_changed', library_rev: 11 });
            await page.waitForFunction(() => window.__oldBar && !window.__oldBar.isConnected && document.querySelector('.selbar [data-sel="queue"]'), null, { timeout: 4000 });
            const carried = await page.evaluate(() => {
              const b = document.querySelector('.selbar [data-sel="queue"]');
              return { busy: b?.getAttribute('aria-busy'), dis: b?.getAttribute('aria-disabled'), focused: document.activeElement === b };
            });
            await page.locator('.selbar [data-sel="queue"]').click({ force: true });
            await page.waitForTimeout(100);
            check(qPosts === 1 && carried.busy === 'true' && carried.dis === 'true' && carried.focused, `${at}: library_changed while Add to queue runs keeps new bar button busy/focused and blocks 2nd send (${JSON.stringify({ qPosts, carried })})`);
            releaseQ();
            await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 3000 });
            emitWs({ type: 'snapshot', seq: 2, boot: 'fixture-boot', library_rev: 11, zones: [] });
            await page.evaluate(() => { localStorage.removeItem('pm.zone'); });
            answer = { name: ' Newer', songs: tracks };
          }

          const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          check(over <= 0 && !state.errors.length, `${at}: no overflow (${over}) and no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // Single-song genre: Select is hidden (.selone)
      {
        const one = tracks.slice(0, 1);
        const { page, context, state } = await fx.create(browser, width, { tracks: one, mobile: phone, fixtures: { '/library/genres/5': { body: genreBody(one) } } });
        try {
          await fx.go(page, '/genre/5');
          await page.waitForSelector('#gsongs .track', { timeout: 5000 });
          const hiddenOne = await page.evaluate(() => { const b = document.querySelector('#gsongs [data-selstart]'); return !!b && b.classList.contains('selone') && getComputedStyle(b).visibility === 'hidden'; });
          check(hiddenOne && !state.errors.length, `${at}, 1 song: Select stays hidden (.selone)`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
