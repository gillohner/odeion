// Your library › Import: the file buttons and Move from Roon. Every file button hid its input with
// display:none, so the keyboard could not reach Choose a playlist file (or Playlists' Import, or
// Restore's Choose a backup file). Move from Roon showed the browser's own "Choose Files / No file
// chosen" control and wanted a Check press before Import. Now each file button is in the Tab order
// (Enter opens the picker, the button shows the focus), Move from Roon has a Choose Roon export files
// button, and choosing files or changing an option checks them right away (only the latest check
// draws; the same files chosen again are checked again; a failed check has Check again); Import
// sends the real run, and after it only new files offer Import; a failed one offers Try again, says when
// the node's answer didn't come (the file may be in), and a held Enter never goes on from Check again to
// Import. At 1280, 1024, 768 and 360 px.
//   node tools/ui-roon-import.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const os = require('node:os');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'roon-import-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

// A dry run's answer (roon_import.rs): with tags on, one more row matches, so the drawn line tells
// which check drew it.
const answer = (q) => {
  const tags = q.get('tags') === 'true'; const dry = q.get('dry_run') === 'true'; const file = q.get('file') || '';
  const plOn = q.get('playlist') !== 'false'; const favOn = q.get('favourites') !== 'false';
  if (file === 'unknown.xlsx') return { kind: 'tracks', name: null, rows: 3, matched: 2, unmatched: 1, not_identified: 2, favourites: 0, tags_added: 0, playlist: null, tags_found: [], misses: [{ what: 'A song', reason: 'in the library, but without a MusicBrainz id or ISRC yet' }], dry };
  if (/^mix.*\.xlsx$/.test(file)) {
    return { kind: 'playlist', name: 'Mix', rows: 3, matched: 2, unmatched: 1, not_identified: 1, favourites: 0, tags_added: 0, playlist: !dry && plOn ? { id: 'c2', name: 'Mix', imported: 2, kept: 0, unresolved: [] } : null, tags_found: [], misses: [{ what: 'Unknown song', reason: 'not in this library' }], dry };
  }
  return { kind: 'tracks', name: null, rows: 3, matched: tags ? 2 : 1, unmatched: tags ? 1 : 2, not_identified: 0, favourites: favOn ? 1 : 0, tags_added: tags ? 2 : 0, playlist: null, tags_found: [['live', 2]], misses: [{ what: 'Unknown song', reason: 'not in this library' }], dry };
};
const FILE = { name: 'roon-tracks.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('PK fixture') };

// Tab from the top until the element `id` has the focus (or give up).
const tabTo = async (page, id) => {
  await page.evaluate(() => { document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0); });
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate((x) => document.activeElement && document.activeElement.id === x, id)) return true;
  }
  return false;
};
const ringOn = (page, id) => page.evaluate((x) => { const l = document.getElementById(x).closest('label'); const cs = l && getComputedStyle(l); return !!cs && cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0; }, id);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 360]) {
      const { page, context, state } = await fx.create(browser, width, { mobile: width < 600 });
      const calls = []; const net = { fail: false, slow: 0, mode: 'ok' };
      // Listen for the file picker from the start: Playwright turns its interception on without
      // waiting, so a listener added together with the Enter press can lose that race on a slow
      // runner and the picker that did open is never seen.
      const choosers = []; page.on('filechooser', (c) => choosers.push(c));
      await page.route('**/v1/import/roon*', async (r) => {
        const q = new URL(r.request().url()).searchParams; const file = q.get('file');
        calls.push({ tags: q.get('tags'), dry: q.get('dry_run'), fav: q.get('favourites'), id: q.get('import_id'), file });
        if (calls.length === 1) await new Promise((res) => setTimeout(res, 1200)); // the first check is slow
        if (q.get('dry_run') === 'false') await new Promise((res) => setTimeout(res, 500)); // and the import takes a moment
        if (net.slow) await new Promise((res) => setTimeout(res, net.slow));
        if (net.mode === 'abort' || (net.mode === 'importAbort' && q.get('dry_run') === 'false')) return r.abort('failed');
        if (net.mode === 'big' || (net.mode === 'importBig' && q.get('dry_run') === 'false')) return r.fulfill({ status: 413, contentType: 'text/plain', body: 'length limit exceeded' });
        if (net.mode === 'importHtml' && q.get('dry_run') === 'false') return r.fulfill({ status: 504, contentType: 'text/html', body: '<html><body>504</body></html>' });
        if (net.mode === 'mixed' && q.get('dry_run') === 'false') {
          if (file === 'lost.xlsx') return r.fulfill({ status: 504, contentType: 'text/html', body: '<html><body>504</body></html>' });
          if (file === 'fail.xlsx') return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'database is locked' }) });
        }
        if (net.mode === 'html502') return r.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>502 Bad Gateway</body></html>' });
        if (net.mode === 'importFail' && q.get('dry_run') === 'false') return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'database is locked' }) });
        if (net.mode === 'partialDry' && q.get('dry_run') === 'true' && file === 'b.xlsx') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'corrupt workbook' }) });
        if (net.fail) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'The node is busy' }) });
        await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer(q)) });
      });
      try {
        await fx.go(page, '/library/import');
        const drawn = await page.waitForSelector('#roonfiles', { state: 'attached', timeout: 8000 }).then(() => true, () => false);
        check(drawn, `${width}: Your library › Import is drawn`);
        if (!drawn) continue;
        const look = await page.evaluate(() => {
          const lab = document.querySelector('label.file-btn:has(#roonfiles)');
          const inp = document.querySelector('#roonfiles'); const r = inp.getBoundingClientRect();
          return { btn: !!lab && !!lab.offsetParent && /Choose Roon export files/.test(lab.textContent), native: r.width > 2 && r.height > 2 && getComputedStyle(inp).opacity !== '0', check: !!document.querySelector('#rooncheck'), go: document.querySelector('#roongo').disabled };
        });
        check(look.btn, `${width}: Move from Roon has a Choose Roon export files button`);
        check(!look.native, `${width}: the browser's own file control is not shown`);
        check(!look.check, `${width}: there is no separate Check button`);
        check(look.go, `${width}: Import waits until files are checked`);
        await page.screenshot({ path: path.join(SHOTS, `import-${width}.png`), fullPage: true });

        // The keyboard reaches both file buttons on this page; the button shows the focus.
        const plKey = await tabTo(page, 'libplimport');
        check(plKey, `${width}: Tab reaches Choose a playlist file`);
        if (plKey) check(await ringOn(page, 'libplimport'), `${width}: Choose a playlist file shows the keyboard's focus`);
        const roonKey = await tabTo(page, 'roonfiles'); let chosen = false;
        check(roonKey, `${width}: Tab reaches Choose Roon export files`);
        if (roonKey) {
          check(await ringOn(page, 'roonfiles'), `${width}: Choose Roon export files shows the keyboard's focus`);
          await page.screenshot({ path: path.join(SHOTS, `roon-focus-${width}.png`) });
          // Enter opens the picker; choosing a file checks it without another press.
          choosers.length = 0;
          await page.keyboard.press('Enter');
          for (let i = 0; i < 30 && !choosers.length; i++) await page.waitForTimeout(100);
          const chooser = choosers[0] || null;
          const why = chooser ? '' : await page.evaluate(() => ` (focus on #${document.activeElement && document.activeElement.id})`);
          check(!!chooser, `${width}: Enter on it opens the file picker${why}`);
          if (chooser) { await chooser.setFiles(FILE); chosen = true; }
        }
        if (!chosen) await page.locator('#roonfiles').setInputFiles(FILE).catch(() => {});
        await page.waitForTimeout(150);
        check(calls.length === 1 && calls[0].dry === 'true', `${width}: choosing a file checks it right away, nothing changed (${JSON.stringify(calls)})`);
        const busy = await page.evaluate(() => { const o = document.querySelector('#roonout'); return { text: o.textContent, go: document.querySelector('#roongo').disabled }; });
        check(/Checking/.test(busy.text) && busy.go, `${width}: while it checks, it says so and Import waits (${busy.text})`);

        // An option changed during the slow first check: the second check is the one drawn.
        await page.locator('#roontags').setChecked(true);
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(1400); // the first, slow answer comes in after the second
        const after = await page.evaluate(() => ({ text: document.querySelector('#roonout').textContent, go: document.querySelector('#roongo').disabled }));
        check(calls.length === 2 && calls[1].dry === 'true' && calls[1].tags === 'true', `${width}: changing an option checks again with it (${JSON.stringify(calls)})`);
        check(/2 of 3 matched/.test(after.text) && !/1 of 3 matched/.test(after.text), `${width}: the latest check is the one shown (${after.text.slice(0, 120)})`);
        check(!after.go, `${width}: Import is ready once something matched`);
        await page.screenshot({ path: path.join(SHOTS, `checked-${width}.png`), fullPage: true });

        // Import: the real run, with the options as checked; the controls wait during it. A double press sends it once.
        const last = calls.length;
        await page.locator('#roongo').dblclick({ timeout: 2000 }).catch(() => {});
        const during = await page.evaluate(() => ['#roonfiles', '#roonfav', '#roonpl', '#roontags'].every((q) => document.querySelector(q).disabled));
        await page.waitForFunction(() => /Imported: 1 bookmark, 2 tags\./.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 }).catch(() => {});
        const done = await page.evaluate(() => ({ text: document.querySelector('#roonout').textContent, go: document.querySelector('#roongo').disabled, free: ['#roonfiles', '#roonfav', '#roonpl', '#roontags'].every((q) => !document.querySelector(q).disabled) }));
        check(calls.length === last + 1 && calls[last].dry === 'false' && calls[last].tags === 'true', `${width}: Import sends the real run with the chosen options (${JSON.stringify(calls[last])})`);
        check(during, `${width}: the files and options can't change during the import`);
        check(/Imported: 1 bookmark, 2 tags\./.test(done.text) && done.go && done.free, `${width}: it says what was imported, Import is done, the options are free again`);

        // After the import, an option changed doesn't offer the same files' Import again.
        let n = calls.length;
        await page.locator('#roontags').setChecked(false); await page.waitForTimeout(300);
        check(calls.length === n && await page.locator('#roongo').isDisabled(), `${width}: after an import, changing an option doesn't offer Import again (${calls.length - n} calls)`);

        // Choosing the same file again checks it again, with the last results kept (dimmed) while it does.
        n = calls.length; net.slow = 600;
        await page.locator('#roonfiles').setInputFiles(FILE);
        await page.waitForTimeout(200);
        const kept = await page.evaluate(() => ({ stale: document.querySelectorAll('#roonout .roonfile.stale').length, text: document.querySelector('#roonout').textContent }));
        check(calls.length === n + 1 && calls[n].dry === 'true', `${width}: choosing the same file again checks it again (${calls.length - n} calls)`);
        check(kept.stale > 0 && /Checking/.test(kept.text), `${width}: while it checks again, the last results stay, dimmed (${kept.stale})`);
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 }).catch(() => {});
        check(!(await page.locator('#roongo').isDisabled()), `${width}: newly chosen files offer Import again`);
        net.slow = 0;

        // A check that fails has Check again; once the node answers, Import is ready.
        net.fail = true; n = calls.length;
        await page.locator('#roonfiles').setInputFiles(FILE);
        await page.waitForSelector('#roonout .joberr', { timeout: 5000 }).catch(() => {});
        const bad = await page.evaluate(() => ({ err: (document.querySelector('#roonout .joberr') || {}).textContent || '', again: !!document.querySelector('#roonout [data-roon-again]'), go: document.querySelector('#roongo').disabled, nothing: /Nothing in these files matched/.test(document.querySelector('#roonout').textContent) }));
        check(/busy/.test(bad.err) && bad.again && bad.go, `${width}: a failed check says why, has Check again, and Import waits (${bad.err})`);
        check(!bad.nothing, `${width}: a failed check doesn't say that nothing matched`);
        await page.screenshot({ path: path.join(SHOTS, `failed-${width}.png`), fullPage: true });
        net.fail = false; n = calls.length;
        await page.locator('#roonout [data-roon-again]').click({ timeout: 2000 }).catch(() => {});
        await page.waitForFunction(() => /matched this library/.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 }).catch(() => {});
        check(calls.length === n + 1 && calls[n].dry === 'true' && !(await page.locator('#roongo').isDisabled()), `${width}: Check again checks once more and Import is ready (${calls.length - n} calls)`);

        // HTML 502 and network drop show plain words (never raw SyntaxError or Failed to fetch) and keep keyboard focus on retry.
        net.mode = 'html502';
        await page.locator('#roonfiles').setInputFiles(FILE);
        await page.waitForSelector('#roonout [data-roon-again]', { timeout: 5000 });
        const htmlErr = await page.evaluate(() => document.querySelector('#roonout .joberr')?.textContent || '');
        check(/The node answered 502/.test(htmlErr) && !/Unexpected token|SyntaxError/.test(htmlErr), `${width}: HTML 502 shows plain status without JSON SyntaxError (${htmlErr})`);
        if (width < 600) {
          const hit = await page.evaluate(() => {
            const b = document.querySelector('#roonout [data-roon-again]');
            const r = b.getBoundingClientRect();
            const bf = getComputedStyle(b, '::before');
            const top = r.top + parseFloat(bf.top || '0');
            const h = r.height - parseFloat(bf.top || '0') - parseFloat(bf.bottom || '0');
            return { h: Math.round(h), topHit: document.elementFromPoint(r.left + r.width / 2, top + 2) === b, botHit: document.elementFromPoint(r.left + r.width / 2, top + h - 2) === b };
          });
          check(hit.h >= 44 && hit.topHit && hit.botHit, `${width}: phone retry link has >= 44 px hit area (${JSON.stringify(hit)})`);
        }
        net.mode = 'abort';
        await page.focus('#roonout [data-roon-again]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => /Can’t reach the node/.test(document.querySelector('#roonout .joberr')?.textContent || ''), null, { timeout: 5000 });
        const abortFocus = await page.evaluate(() => ({ err: document.querySelector('#roonout .joberr')?.textContent || '', againFocused: document.activeElement?.hasAttribute('data-roon-again') }));
        check(/Can’t reach the node/.test(abortFocus.err) && abortFocus.againFocused, `${width}: network drop says Can’t reach the node and keeps focus on Check again (${JSON.stringify(abortFocus)})`);
        net.mode = 'ok';
        // (Enter still held when the check is done: the focus goes on to Import, which it must not press)
        n = calls.length;
        await page.keyboard.down('Enter');
        await page.waitForFunction(() => document.activeElement?.id === 'roongo' && !document.activeElement.disabled, null, { timeout: 5000 }).catch(() => {});
        for (let i = 0; i < 5; i++) { await page.keyboard.down('Enter'); await page.waitForTimeout(30); }
        await page.keyboard.up('Enter'); await page.waitForTimeout(100);
        check(await page.evaluate(() => document.activeElement?.id === 'roongo' && !document.activeElement.disabled), `${width}: Check again moves the focus to Import once ready`);
        check(calls.length === n + 1 && calls[n].dry === 'true', `${width}: an Enter still held then doesn't start the import (${JSON.stringify(calls.slice(n).map((c) => c.dry))})`);

        // Failed Import keeps the file for 1-click Try again (and keeps Import enabled), never leaving a dead end.
        net.mode = 'importFail'; n = calls.length;
        await page.keyboard.press('Enter');
        await page.waitForSelector('#roonout [data-roon-again]', { timeout: 5000 });
        const impFail = await page.evaluate(() => ({
          again: document.querySelector('#roonout [data-roon-again]')?.textContent || '',
          goDisabled: document.querySelector('#roongo')?.disabled,
          err: document.querySelector('#roonout .joberr')?.textContent || '',
          focused: document.activeElement?.id === 'roongo' || document.activeElement?.hasAttribute('data-roon-again'),
          state: document.querySelector('#roonout [data-roonstate]')?.textContent || '',
        }));
        check(impFail.again === 'Try again' && !impFail.goDisabled && impFail.err === 'database is locked' && impFail.state === 'Nothing was imported. Try again' && impFail.focused, `${width}: failed Import offers Try again, keeps Import enabled and keeps focus (${JSON.stringify(impFail)})`);
        if (width < 600) {
          const clear = await page.evaluate(() => {
            const g = document.querySelector('#roongo'); const r = g.getBoundingClientRect();
            const a = document.querySelector('#roonout [data-roon-again]'); const ar = a.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 2);
            return { goBotHit: hit === g || g.contains(hit), againTop: Math.round(ar.top - r.bottom) };
          });
          check(clear.goBotHit, `${width}: phone Try again does not overlap Import bottom edge (${JSON.stringify(clear)})`);
        }
        const spoken = await page.waitForFunction(() => /Try again is above the results\.$/.test(document.querySelector('#roonsay').textContent), null, { timeout: 3000 }).then(() => true, () => false);
        check(spoken, `${width}: and a screen reader hears where Try again is (${await page.evaluate(() => document.querySelector('#roonsay').textContent)})`);

        // The answer to an import that never came: the file may be in, so it isn't called "not imported", and it says where to look.
        // (a file on disk: chosen again it has the same name, size and time)
        const SAME = path.join(SHOTS, `roon-same-${width}.xlsx`); fs.writeFileSync(SAME, 'PK fixture, on disk');
        net.mode = 'ok'; await page.locator('#roonfiles').setInputFiles(SAME);
        for (const mode of ['importAbort', 'importHtml']) {
          await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
          net.mode = mode; n = calls.length;
          await page.click('#roongo');
          const lost = await page.waitForFunction(() => { const s = document.querySelector('#roonout [data-roonstate]')?.textContent || ''; const e = document.querySelector('#roonout .joberr')?.textContent || ''; return /isn’t clear/.test(s) && { s, e }; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
          check(!!lost && calls.length === n + 1 && lost.s === 'It isn’t clear whether this was imported. Try again' && /look in Collections and Bookmarks before you try again/.test(lost.e) && !/Nothing was imported/.test(lost.s), `${width}: an import whose answer never came (${mode}) says it may be in (${JSON.stringify(lost)})`);
        }

        // Sent again after a lost answer, the import has the id it had, so the node makes no second collection; a check has none.
        { const ids = calls.slice(-3).map((c) => (c.dry === 'false' ? c.id : `check:${c.id}`));
          const [one, two] = calls.filter((c) => c.dry === 'false' && c.file === path.basename(SAME)).map((c) => c.id);
          check(/^[0-9a-f]{32}$/.test(one || '') && one === two && calls.every((c) => c.dry === 'false' || c.id === null), `${width}: an import sent again keeps its id (${JSON.stringify(ids)})`); }
        // An option changed then checks the file again: it still says that the import may have gone through.
        n = calls.length; net.mode = 'ok';
        await page.uncheck('#roonfav');
        const maybe = await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && { m: document.querySelector('#roonout [data-roon-maybe]')?.textContent || '' }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!maybe && calls.length === n + 1 && /may have gone through: look in Collections and Bookmarks/.test(maybe.m), `${width}: checked again with another option, the file still says its import may have gone through (${JSON.stringify(maybe)})`);
        // … also when the same file is chosen again (another File object), and even after leaving Import to check Collections
        await page.locator('#roonfiles').setInputFiles(SAME);
        const twice = await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roonout .stale') && { m: document.querySelector('#roonout [data-roon-maybe]')?.textContent || '' }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!twice && calls.length === n + 2 && !!twice.m, `${width}: … and so does the same file chosen again (${JSON.stringify(twice)}, ${calls.length - n} checks)`);
        await page.click(width < 600 ? '[data-bnav="library"]' : '[data-view="playlists"]');
        await page.waitForFunction(() => location.pathname !== '/library/import', null, { timeout: 5000 });
        await page.goBack();
        await page.waitForSelector('#roonfiles', { state: 'attached', timeout: 5000 });
        await page.locator('#roonfiles').setInputFiles(SAME);
        const afterVisit = await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && /Its last import may have gone through/.test(document.querySelector('#roonsay')?.textContent || '') && { m: document.querySelector('#roonout [data-roon-maybe]')?.textContent || '', s: document.querySelector('#roonsay')?.textContent || '' }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!afterVisit && /may have gone through/.test(afterVisit.m) && /Its last import may have gone through/.test(afterVisit.s), `${width}: leaving Import to check Collections keeps the lost-answer warning and tells a screen reader (${JSON.stringify(afterVisit)})`);
        // … and on a row whose re-check fails too
        net.mode = 'html502';
        await page.locator('#roonfiles').setInputFiles(SAME);
        const lostFail = await page.waitForFunction(() => { const e = document.querySelector('#roonout .joberr')?.textContent || ''; const s = document.querySelector('#roonsay')?.textContent || ''; return /502/.test(e) && /Its last import may have gone through/.test(s) && { e, m: document.querySelector('#roonout [data-roon-maybe]')?.textContent || '', s }; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!lostFail && /502/.test(lostFail.e) && /may have gone through/.test(lostFail.m) && /Its last import may have gone through/.test(lostFail.s), `${width}: a failed re-check of that file still shows and announces the warning (${JSON.stringify(lostFail)})`);
        // A file the node refuses for its size: said as such, and nothing about a lost answer.
        net.mode = 'big';
        await page.locator('#roonfiles').setInputFiles({ ...FILE, name: 'big.xlsx' });
        const big = await page.waitForFunction(() => { const e = document.querySelector('#roonout .joberr')?.textContent || ''; return /too big/.test(e) && e; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
        check(big === 'This file is too big for the node.', `${width}: a file over the node's limit is said as such (${big})`);
        // Regression coverage for a 413 refusal of a real import: must not say "may be imported" or add to roonLost.
        // (a file on disk, as SAME: only then is it the same file when it is chosen again)
        const BIGIMP = path.join(SHOTS, `roon-bigimp-${width}.xlsx`); fs.writeFileSync(BIGIMP, 'PK fixture, big, on disk');
        net.mode = 'ok'; await page.locator('#roonfiles').setInputFiles(BIGIMP);
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        net.mode = 'importBig';
        await page.click('#roongo');
        const bigImp = await page.waitForFunction(() => document.querySelector('#roonout .joberr') && { e: document.querySelector('#roonout .joberr')?.textContent || '', s: document.querySelector('#roonout [data-roonstate]')?.textContent || '' }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!bigImp && bigImp.e === 'This file is too big for the node.' && !/may be imported|isn’t clear/.test(bigImp.e + bigImp.s) && /^Nothing was imported\./.test(bigImp.s), `${width}: 413 on real import says too big, never may be imported (${JSON.stringify(bigImp)})`);
        net.mode = 'ok'; await page.locator('#roonfiles').setInputFiles(BIGIMP);
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roonout .stale'), null, { timeout: 5000 });
        check(!(await page.locator('#roonout [data-roon-maybe]').count()), `${width}: 413 on real import is not remembered as lost`);
        await page.locator('#roonfiles').setInputFiles(SAME);
        await page.check('#roonfav');
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roongo').disabled, null, { timeout: 5000 });

        // Import takes the next press at once, also while the list of collections is still being read.
        const hung = []; let letGo; const held = new Promise((res) => { letGo = res; }); const slowList = async (r) => { if (r.request().method() !== 'GET') return r.fallback(); hung.push(1); await held; return r.fallback().catch(() => {}); };
        await page.route('**/v1/playlists', slowList);
        net.mode = 'importFail'; n = calls.length;
        for (const k of [1, 2]) {
          await page.click('#roongo');
          await page.waitForFunction(() => /database is locked/.test(document.querySelector('#roonout .joberr')?.textContent || '') && !document.querySelector('#roongo').disabled, null, { timeout: 3000 }).catch(() => {});
          for (let i = 0; i < 60 && k === 1 && !hung.length; i++) await page.waitForTimeout(50);
          check(calls.length === n + k && calls[n + k - 1].dry === 'false' && hung.length >= 1, `${width}: Import ${k === 1 ? 'is sent' : 'takes the next press while the collections are still read'} (${calls.length - n} calls, ${hung.length} reads)`);
        }
        letGo(); await page.unroute('**/v1/playlists', slowList);

        net.mode = 'ok'; n = calls.length;
        await page.click('#roonout [data-roon-again]');
        await page.waitForFunction(() => /Imported: 1 bookmark\./.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 });
        check(calls.length === n + 1 && calls[n].dry === 'false', `${width}: Try again retries Import directly (${calls.length - n} calls)`);
        // Answered, the file is done with: chosen again, it is a new import.
        { const was = calls[n].id; await page.locator('#roonfiles').setInputFiles(SAME);
          await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
          n = calls.length; await page.click('#roongo');
          await page.waitForFunction(() => /Imported: 1 bookmark\./.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 });
          const row = await page.evaluate(() => document.querySelector('#roonout .roonfile > p').textContent);
          check(/matched this library · 1 bookmark(?! added)/.test(row), `${width}: the file's row says what is in, not that it was added (${row})`);
          const first = calls.filter((c) => c.dry === 'false' && c.file === path.basename(SAME))[0].id;
          check(was === first && /^[0-9a-f]{32}$/.test(calls[n].id || '') && calls[n].id !== was, `${width}: an import that was answered gives the file a new id (${was}, ${calls[n].id})`); }

        // Mixed outcomes: (a) ok + lost + failed -> states what was written plus both the unclear and failed files.
        net.mode = 'mixed';
        await page.locator('#roonfiles').setInputFiles([
          { ...FILE, name: 'ok.xlsx' },
          { ...FILE, name: 'lost.xlsx' },
          { ...FILE, name: 'fail.xlsx' },
        ]);
        await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        const mixed = await page.waitForFunction(() => { const s = document.querySelector('#roonout [data-roonstate]')?.textContent || ''; const say = document.querySelector('#roonsay')?.textContent || ''; return /isn’t clear/.test(s) && /isn’t clear/.test(say) && { s, say }; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!mixed && mixed.s === 'Imported 1 bookmark, but for 1 file that isn’t clear, and 1 file failed. Try again' && /Imported 1 bookmark, but for 1 file that isn’t clear, and 1 file failed\./.test(mixed.say), `${width}: mixed import names what was added plus the unclear and failed files (${JSON.stringify(mixed)})`);
        // (b) lost + failed with none imported -> names both, not only the unclear one.
        await page.locator('#roonfiles').setInputFiles([
          { ...FILE, name: 'lost.xlsx' },
          { ...FILE, name: 'fail.xlsx' },
        ]);
        await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        const lostAndFail = await page.waitForFunction(() => { const s = document.querySelector('#roonout [data-roonstate]')?.textContent || ''; return /isn’t clear/.test(s) && s; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
        check(lostAndFail === 'For 1 file it isn’t clear whether it was imported, and 1 file failed. Try again', `${width}: unclear + failed with none imported names both (${lostAndFail})`);
        // (c) matched-but-noop playlist (only Bookmarks ticked) + lost + failed -> still wrote === 0, never "Imported...".
        await page.uncheck('#roonpl'); await page.uncheck('#roontags');
        await page.locator('#roonfiles').setInputFiles([
          { ...FILE, name: 'mix.xlsx' },
          { ...FILE, name: 'lost.xlsx' },
          { ...FILE, name: 'fail.xlsx' },
        ]);
        await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        const noopMixed = await page.waitForFunction(() => { const s = document.querySelector('#roonout [data-roonstate]')?.textContent || ''; return /isn’t clear/.test(s) && s; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
        check(noopMixed === 'For 1 file it isn’t clear whether it was imported, and 1 file failed. Try again', `${width}: matched noop + unclear + failed never says Imported (${noopMixed})`);
        net.mode = 'ok';

        // Playlist export with only Bookmarks ticked writes nothing: says Nothing was imported, never "Imported.".
        await page.locator('#roonfiles').setInputFiles({ ...FILE, name: 'mix.xlsx' });
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        const plNoop = await page.waitForFunction(() => { const s = document.querySelector('#roonout [data-roonstate]')?.textContent || ''; const say = document.querySelector('#roonsay')?.textContent || ''; return /Nothing was imported/.test(s) && /Nothing was imported/.test(say) && { s, say }; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!plNoop && plNoop.s === 'Nothing was imported for the chosen options.' && /nothing in these files to add/.test(plNoop.say), `${width}: playlist export with only Bookmarks ticked says Nothing was imported (${JSON.stringify(plNoop)})`);
        // Favourites whose songs have no id yet: not in, and why is said, on the page and to a screen reader.
        await page.locator('#roonfiles').setInputFiles({ ...FILE, name: 'unknown.xlsx' });
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roonout .stale') && !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        const none = await page.waitForFunction(() => { const s = document.querySelector('#roonout [data-roonstate]')?.textContent || ''; const say = document.querySelector('#roonsay')?.textContent || ''; return /Nothing was imported/.test(s) && /Nothing was imported/.test(say) && { s, say }; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!none && none.s === 'Nothing was imported: 2 need identifying first.' && none.say === none.s, `${width}: songs without an id yet are said as such (${JSON.stringify(none)})`);
        // With Collections ticked, it makes a collection and says so.
        await page.check('#roonpl');
        await page.locator('#roonfiles').setInputFiles({ ...FILE, name: 'mix.xlsx' });
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        const plMade = await page.waitForFunction(() => { const s = document.querySelector('#roonout [data-roonstate]')?.textContent || ''; const say = document.querySelector('#roonsay')?.textContent || ''; return /Imported: 1 collection/.test(s) && /Imported: 1 collection/.test(say) && { s, say }; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
        check(!!plMade && plMade.s === 'Imported: 1 collection.' && /Imported: 1 collection/.test(plMade.say), `${width}: playlist export with Collections ticked says 1 collection made (${JSON.stringify(plMade)})`);
        const plLink = await page.evaluate(() => { const a = document.querySelector('#roonout [data-roon-pl="c2"]'); return a ? { text: a.textContent.trim(), href: a.getAttribute('href') } : null; });
        check(!!plLink && plLink.text === 'Open collection' && plLink.href === '/playlist/c2', `${width}: playlist export result links directly to Open collection (${JSON.stringify(plLink)})`);

        // When GET /v1/playlists fails after importing a Roon playlist, Add to collection still keeps it first.
        state.collections = [{ ...fx.summary, updated_at: Date.now() * 1000 - 60000000 }];
        await fx.go(page, '/playlists');
        await page.waitForSelector('#pllist [data-pl="c1"]');
        await page.click(width < 600 ? '[data-bnav="library"]' : '.sidebar .nav-item[data-view="library"]');
        await page.waitForSelector('#libtab-import');
        await page.click('#libtab-import');
        await page.waitForSelector('#roonfiles', { state: 'attached' });
        const failList = async (r) => (r.request().method() === 'GET' ? r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'The node is busy' }) }) : r.fallback());
        await page.route('**/v1/playlists', failList);
        await page.locator('#roonfiles').setInputFiles({ ...FILE, name: 'mix.xlsx' });
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        await page.waitForFunction(() => /Imported: 1 collection/.test(document.querySelector('#roonout [data-roonstate]')?.textContent || ''), null, { timeout: 5000 });
        await page.click('#main .libnav [data-libnav="tracks"]');
        await page.waitForSelector('#tracklist .track [data-act="more"]');
        await page.click('#tracklist .track [data-act="more"]', { force: true });
        await page.locator('[data-mi]:has-text("Add to collection")').click();
        await page.waitForSelector('dialog[open] #pplist');
        const roonPickerNames = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
        check(roonPickerNames[0] === 'Mix' && roonPickerNames.includes('Music and notes'), `${width}: Add to collection keeps Roon-imported collection first when GET /playlists fails (${JSON.stringify(roonPickerNames)})`);
        await page.keyboard.press('Escape');
        await page.waitForSelector('dialog[open]', { state: 'detached' });
        await page.unroute('**/v1/playlists', failList);
        await page.click('#main .libnav [data-libnav="library"]');
        await page.waitForSelector('#libtab-import');
        await page.click('#libtab-import');
        await page.waitForSelector('#roonfiles', { state: 'attached' });

        // A file moved or deleted since it was chosen can't be read: that is said, not "Can’t reach the node".
        { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roon-')); const p = path.join(dir, 'gone.xlsx'); fs.writeFileSync(p, 'PK fixture');
          await page.locator('#roonfiles').setInputFiles(p);
          await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
          fs.rmSync(p); n = calls.length;
          await page.click('#roongo');
          await page.waitForSelector('#roonout .joberr', { timeout: 5000 }).catch(() => {});
          const gone = await page.evaluate(() => ({ e: document.querySelector('#roonout .joberr')?.textContent || '', s: document.querySelector('#roonout [data-roonstate]')?.textContent || '' }));
          check(calls.length === n && gone.e === 'This file can’t be read any more. Choose it again.' && /^Nothing was imported\./.test(gone.s), `${width}: a file that can't be read any more is said as such (${JSON.stringify(gone)}, ${calls.length - n} calls)`);
          fs.rmSync(dir, { recursive: true, force: true }); }

        // Two files where b.xlsx failed dry check and a.xlsx fails Import: neither file is dropped on Check them again.
        net.mode = 'partialDry';
        await page.locator('#roonfiles').setInputFiles([
          { ...FILE, name: 'a.xlsx' },
          { ...FILE, name: 'b.xlsx' },
        ]);
        await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        net.mode = 'importFail';
        await page.click('#roongo');
        await page.waitForSelector('#roonout [data-roon-again]', { timeout: 5000 });
        net.mode = 'ok'; n = calls.length;
        await page.click('#roonout [data-roon-again]');
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 });
        const rechecked = calls.slice(n).map((c) => c.file).sort().join(',');
        check(rechecked === 'a.xlsx,b.xlsx', `${width}: Check them again keeps both the failed-Import file and failed-check file (${rechecked})`);

        // Unchecking all three options disables Import with a clear note; re-ticking enables it.
        await page.uncheck('#roonfav');
        await page.uncheck('#roonpl');
        await page.uncheck('#roontags');
        await page.waitForFunction(() => /Tick Bookmarks, collections or tags/.test(document.querySelector('#roonout').textContent), null, { timeout: 5000 });
        check(await page.locator('#roongo').isDisabled(), `${width}: Import stays disabled when all three options are unticked`);
        await page.check('#roonfav');
        await page.waitForFunction(() => !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        check(!(await page.locator('#roongo').isDisabled()), `${width}: re-ticking an option re-enables Import`);

        const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(o <= 0, `${width}: nothing wider than the screen (${o})`);

        // Clicking Open collection on a Roon playlist export opens that collection directly.
        await page.check('#roonpl');
        await page.locator('#roonfiles').setInputFiles({ ...FILE, name: 'mix.xlsx' });
        await page.waitForFunction(() => /Checked: nothing changed yet/.test(document.querySelector('#roonout').textContent) && !document.querySelector('#roongo').disabled, null, { timeout: 5000 });
        await page.click('#roongo');
        await page.waitForSelector('#roonout [data-roon-pl="c2"]', { timeout: 5000 });
        await page.screenshot({ path: path.join(SHOTS, `roon-open-collection-${width}.png`), fullPage: true });
        if (width < 600) {
          const hit = await page.evaluate(() => {
            const b = document.querySelector('#roonout [data-roon-pl="c2"]');
            const r = b.getBoundingClientRect();
            const bf = getComputedStyle(b, '::before');
            const top = r.top + parseFloat(bf.top || '0');
            const h = r.height - parseFloat(bf.top || '0') - parseFloat(bf.bottom || '0');
            return { h: Math.round(h), topHit: document.elementFromPoint(r.left + r.width / 2, top + 2) === b, botHit: document.elementFromPoint(r.left + r.width / 2, top + h - 2) === b };
          });
          check(hit.h >= 44 && hit.topHit && hit.botHit, `${width}: phone Open collection link has >= 44 px hit area (${JSON.stringify(hit)})`);
        }
        await page.route('**/v1/playlists/c2', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: { ...fx.summary, id: 'c2', name: 'Mix', items: 2 }, playlist: { ...fx.summary, id: 'c2', name: 'Mix', items: [{ uri: fx.SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] }) }));
        await page.route('**/v1/playlists/c2/play-from', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fx.pf2 || { order: { order: ['library'], services: [] }, own_order: false, items: [] }) }));
        await page.click('#roonout [data-roon-pl="c2"]');
        const openedPl = await page.waitForFunction(() => location.pathname === '/playlist/c2' && /Mix/.test(document.querySelector('#main')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false);
        check(openedPl, `${width}: Open collection opens /playlist/c2 directly`);

        // Collections' New button (holding Import M3U, CSV or Roon) is in the Tab order too.
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew', { timeout: 8000 }).catch(() => {});
        check(await tabTo(page, 'plnew'), `${width}: Tab reaches Collections' New menu button`);
        // And Settings › Backup's Choose a backup file.
        await fx.go(page, '/settings/backup');
        const rs = await page.waitForSelector('#rsfile', { state: 'attached', timeout: 30000 }).then(() => true, () => false); // (a busy machine took over 8 s)
        check(rs, `${width}: Settings › Backup is drawn`);
        check(rs && await tabTo(page, 'rsfile'), `${width}: Tab reaches Settings › Backup's Choose a backup file`);
        check(!state.errors.length, `${width}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
