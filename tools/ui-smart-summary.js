// A Smart collection says what picks its songs, after its song count: "2 songs · year 1990–1999".
// One with no rules and no seeds (only tags from people, set by an app) has nothing to say there:
// its page says "2 songs" with no " · " left hanging, and its row on Collections has no empty
// second line; with only a length it says "2 songs · 30 min". Real candidate assets on the fixture
// origin (tools/ui-fixture.js).
//   node tools/ui-smart-summary.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'smart-summary-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const BARE = { id: 's1', name: 'Chill from friends', rules: [], matches: 'all', reach: 'following', tags: ['chill'] };
const TIMED = { id: 's3', name: 'Half an hour', rules: [], matches: 'all', reach: 'following', tags: ['chill'], minutes: 30 };
const RULED = { id: 's2', name: 'Nineties', rules: [{ field: 'year', op: 'between', value: 1990, to: 1999 }], matches: 'all' };
const SEEDED = {
  id: 's4',
  name: 'Late night ambient',
  tags: ['late-night-drones-20'],
  match: 'any',
  reach: 'me',
  sort: 'random',
  rules: [{ field: 'genre', op: 'contains', value: 'ambient' }],
  seeds: [{ kind: 'artist', id: 'lib-1', label: 'Sefa' }],
  matches: 'all',
  limit: 100,
};
const result = (p) => ({ body: { playlist: p, tracks: [fx.track, fx.track2], matched: 2 } });
const FIXTURES = { '/smart': { body: [BARE, TIMED, RULED, SEEDED] }, '/smart/s2': { body: RULED }, '/smart/s4': { body: SEEDED }, '/smart/s1/tracks': result(BARE), '/smart/s3/tracks': result(TIMED), '/smart/s2/tracks': result(RULED), '/smart/s4/tracks': result(SEEDED), '/library/tracks/2': { body: fx.track2 } };

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const [width, phone] of [[1280, false], [1024, false], [768, false], [360, true]]) {
      const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, tracks: [fx.track, fx.track2], fixtures: FIXTURES });
      // ---- The pages ---------------------------------------------------------------------------
      for (const [p, want] of [[BARE, /^2 songs$/], [TIMED, /^2 songs · 30 min$/], [RULED, /^2 songs · year 1990–1999$/]]) {
        await fx.go(page, `/smart/${p.id}`);
        await page.waitForSelector('#smplay', { timeout: 8000 }).catch(() => {});
        const sub = await page.evaluate(() => { const n = document.querySelector('#main .hero .sub'); return n ? n.textContent.trim() : null; });
        check(sub !== null && want.test(sub), `${at} ${p.name}: the page says “${sub}”`);
        await page.screenshot({ path: path.join(SHOTS, `smart-${p.id}-${width}.png`) });
      }
      // ---- Their rows on Collections -------------------------------------------------------------
      await fx.go(page, '/playlists');
      await page.waitForSelector('[data-smart="s2"]', { timeout: 8000 }).catch(() => {});
      const rows = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-smart]')].map((r) => { const s = r.querySelector('.sub'); return [r.dataset.smart, s ? s.textContent.trim() : null]; })));
      check(rows.s1 === null, `${at} Collections: ${BARE.name} has no empty second line (${JSON.stringify(rows.s1)})`);
      check(rows.s3 === '30 min', `${at} Collections: ${TIMED.name} says only its length (${JSON.stringify(rows.s3)})`);
      check(rows.s2 === 'year 1990–1999', `${at} Collections: Nineties says its rule (${JSON.stringify(rows.s2)})`);
      await page.locator('[data-smart="s1"]').scrollIntoViewIfNeeded().catch(() => {});
      await page.screenshot({ path: path.join(SHOTS, `collections-${width}.png`) });
      check(!state.errors.length, `${at} no page error (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
    // ---- smart-edit: loading/error state, duplicate save/delete guards, and focus preservation ---
    for (const [width, phone] of [[1280, false], [768, false], [360, true]]) {
      const at = `${width}px smart-edit`;
      let putCount = 0; let delCount = 0; let postCount = 0; let refuse = false; let hold = null;
      let holdTracks = null; let tracksReqs = 0;
      let ruledState = { ...RULED };
      let createdSmart = null;
      let smartList = [BARE, TIMED, RULED, SEEDED];
      const editFixtures = {
        ...FIXTURES,
      };
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, tracks: [fx.track, fx.track2], fixtures: editFixtures });
      await page.route(/\/v1\/smart(?:\/.*)?$/, async (route) => {
        const req = route.request();
        const u = new URL(req.url()).pathname.replace(/^\/v1/, '');
        const m = req.method();
        if (m === 'GET' && u === '/smart') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(smartList) });
        }
        if (m === 'POST' && u === '/smart') {
          postCount++;
          if (hold) await hold;
          const b = JSON.parse(req.postData() || '{}');
          createdSmart = { id: 's-back', tags: ['chill'], reach: 'me', match: 'any', rules: [], matches: 'all', ...b, name: b.name || 'From tags' };
          smartList = [...smartList, createdSmart];
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(createdSmart) });
        }
        if (m === 'GET' && u === '/smart/s2') {
          if (editFixtures['/smart/s2'] && editFixtures['/smart/s2'].status) {
            return route.fulfill({ status: editFixtures['/smart/s2'].status, contentType: 'application/json', body: JSON.stringify(editFixtures['/smart/s2'].body) });
          }
          if (!smartList.some((x) => x.id === 's2')) {
            return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Smart collection not found' }) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ruledState) });
        }
        if (m === 'GET' && u === '/smart/s2/tracks') {
          tracksReqs++;
          if (!smartList.some((x) => x.id === 's2')) {
            return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Smart collection not found' }) });
          }
          if (holdTracks) {
            const waitTracks = holdTracks;
            holdTracks = null;
            const snap = { ...ruledState };
            await waitTracks;
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ playlist: snap, tracks: [fx.track, fx.track2], matched: 2 }) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ playlist: ruledState, tracks: [fx.track, fx.track2], matched: 2 }) });
        }
        if (m === 'GET' && createdSmart && u === `/smart/${createdSmart.id}`) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(createdSmart) });
        }
        if (m === 'GET' && createdSmart && u === `/smart/${createdSmart.id}/tracks`) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ playlist: createdSmart, tracks: [fx.track, fx.track2], matched: 2 }) });
        }
        if (u === '/smart/s2' && m === 'PUT') {
          putCount++;
          if (refuse) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The store is full' }) });
          if (hold) await hold;
          const b = JSON.parse(req.postData() || '{}');
          ruledState = { ...ruledState, ...b, id: 's2', name: b.name || ruledState.name };
          smartList = smartList.map((x) => (x.id === 's2' ? ruledState : x));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ruledState) });
        }
        if (u === '/smart/s2' && m === 'DELETE') {
          delCount++;
          if (refuse) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The store is full' }) });
          if (hold) await hold;
          else await new Promise((r) => setTimeout(r, 250));
          smartList = smartList.filter((x) => x.id !== 's2');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
        }
        return route.fallback();
      });
      await page.route('**/v1/library/search*', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ artists: [{ id: 11, name: 'Sefa' }, { id: 22, name: 'Dr. Peacock' }], albums: [], genres: [], tracks: [] }),
      }));
      let previewReqs = 0;
      await page.route('**/v1/smart/preview', (route) => {
        previewReqs++;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ matched: 2, tracks: [fx.track, fx.track2] }) });
      });
      await fx.go(page, '/smart/s2');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smname');
      // (the editor's own first preview is there before anything is counted)
      await page.waitForSelector('#smprev [data-srow]', { timeout: 10000 });
      const prevBeforeSeed = previewReqs;
      // Typing or blurring #smseedq, #smtagq, or #smname searches/edits text without firing POST /smart/preview
      await page.locator('#smseedq').fill('Se');
      await page.waitForSelector('[data-smseed="0"]');
      await page.evaluate(() => new Promise((r) => setTimeout(r, 500))); // (a timer of the page's own, set after its 350 ms one and longer)
      check(prevBeforeSeed > 0 && previewReqs === prevBeforeSeed, `${at}: typing in #smseedq does not trigger POST /smart/preview (${prevBeforeSeed} -> ${previewReqs})`);
      await page.locator('#smtagq').focus(); // commits #smseedq (change on blur) without changing seeds
      await page.locator('#smtagq').fill('amb');
      await page.locator('#smname').focus(); // commits #smtagq (change on blur) without adding a tag
      await page.locator('#smtagq').fill('');
      await page.locator('#smname').fill('Nineties edited');
      await page.locator('#smseedq').focus(); // commits #smname (change on blur)
      await page.locator('#smname').fill(RULED.name);
      await page.evaluate(() => new Promise((r) => setTimeout(r, 500)));
      check(previewReqs === prevBeforeSeed, `${at}: blurring #smseedq, #smtagq, or #smname without a pick does not trigger POST /smart/preview (${prevBeforeSeed} -> ${previewReqs})`);
      await page.click('[data-smseed="0"]');
      for (let i = 0; i < 100 && previewReqs === prevBeforeSeed; i++) await page.waitForTimeout(50);
      check(previewReqs > prevBeforeSeed, `${at}: picking a seed triggers POST /smart/preview (${prevBeforeSeed} -> ${previewReqs})`);
      check(await page.evaluate((isPhone) => (isPhone ? document.activeElement?.matches('[data-smseedrm="0"]') : document.activeElement?.id === 'smseedq') && !!document.querySelector('[data-smseedrm="0"]'), phone), `${at}: adding first seed keeps focus on ${phone ? 'seed remove button' : 'seed search'}`);
      await page.locator('#smseedq').fill('Dr');
      await page.waitForSelector('[data-smseed="1"]');
      await page.click('[data-smseed="1"]');
      check(await page.evaluate((isPhone) => (isPhone ? document.activeElement?.matches('[data-smseedrm="1"]') : document.activeElement?.id === 'smseedq') && !!document.querySelector('[data-smseedrm="1"]'), phone), `${at}: adding second seed keeps focus on ${phone ? 'seed remove button' : 'seed search'}`);
      await page.click('[data-smseedrm="1"]');
      check(await page.evaluate(() => document.activeElement?.matches('[data-smseedrm="0"]')), `${at}: removing second seed moves focus to remaining seed remove button`);
      await page.click('[data-smseedrm="0"]');
      check(await page.evaluate(() => document.activeElement?.id === 'smseedq'), `${at}: removing last seed moves focus back to seed search`);
      // A held Enter on a seed's Remove takes one seed out, not the ones the focus is handed on to
      for (const q of ['Se', 'Dr', 'Se']) {
        await page.locator('#smseedq').fill(q);
        await page.waitForSelector('[data-smseed="0"]');
        await page.click('[data-smseed="0"]');
      }
      await page.focus('[data-smseedrm="0"]');
      await page.keyboard.down('Enter'); for (let i = 0; i < 6; i++) await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
      const heldSeeds = await page.locator('[data-smseedrm]').count();
      check(heldSeeds === 2, `${at}: a held Enter on a seed Remove takes one seed out (3 -> ${heldSeeds})`);
      while (await page.locator('[data-smseedrm]').count()) await page.locator('[data-smseedrm]').first().click();
      // Add rule preserves focus on new rule's field select
      await page.click('#smadd');
      check(await page.evaluate(() => document.activeElement?.matches('[data-smrule="1"] [data-k="field"]')), `${at}: Add a rule moves focus to new rule field`);
      // Changing field preserves focus on that rule's field select
      await page.locator('[data-smrule="1"] [data-k="field"]').selectOption('artist');
      check(await page.evaluate(() => document.activeElement?.matches('[data-smrule="1"] [data-k="field"]')), `${at}: changing rule field keeps focus on that rule field`);
      // Removing rule keeps focus on remaining rule's remove button, then Add a rule
      await page.click('[data-smrule="1"] [data-smrm]');
      check(await page.evaluate(() => document.activeElement?.matches('[data-smrule="0"] [data-smrm]')), `${at}: removing second rule focuses remaining rule remove button`);
      await page.click('[data-smrule="0"] [data-smrm]');
      check(await page.evaluate(() => document.activeElement?.id === 'smadd'), `${at}: removing last rule moves focus to Add a rule`);
      // A held Enter on Remove takes one rule out, not the ones the focus is handed on to
      for (let i = 0; i < 3; i++) await page.click('#smadd');
      await page.focus('[data-smrule="0"] [data-smrm]');
      await page.keyboard.down('Enter'); for (let i = 0; i < 6; i++) await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
      const heldRules = await page.locator('[data-smrule]').count();
      check(heldRules === 2, `${at}: a held Enter on Remove takes one rule out (3 -> ${heldRules})`);
      while (await page.locator('[data-smrm]').count()) await page.locator('[data-smrm]').first().click();
      // Keep one filled rule so Save reaches the node when testing a server refusal and in-flight lock
      await page.click('#smadd');
      await page.fill('[data-smrule="0"] [data-k="value"]', 'techno');
      // A Save the node refuses: the focus is on Save again, not on the page (Space would play music)
      refuse = true; putCount = 0;
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.focus('#smsave'); await page.keyboard.press('Enter');
      await page.waitForFunction(() => /store is full/.test(document.querySelector('#toast').textContent) && document.querySelector('#smsave')?.getAttribute('aria-disabled') !== 'true', null, { timeout: 5000 }).catch(() => {});
      const afterFail = await page.evaluate(() => ({ said: document.querySelector('#toast').textContent, on: document.activeElement?.id, saveDis: document.querySelector('#smsave')?.disabled, saveAria: document.querySelector('#smsave')?.getAttribute('aria-disabled'), delAria: document.querySelector('#smdel')?.getAttribute('aria-disabled') }));
      check(putCount === 1 && /store is full/.test(afterFail.said) && afterFail.on === 'smsave' && afterFail.saveDis === false && afterFail.saveAria === null && afterFail.delAria === null, `${at}: a refused Save keeps the focus on Save, both buttons free again (${JSON.stringify(afterFail)})`);
      refuse = false; putCount = 0;
      // Save locks with aria-disabled (keeping focus) while in flight so double-click sends only once; a rule added meanwhile leaves both waiting
      let letGo; hold = new Promise((res) => { letGo = res; });
      await page.focus('#smsave');
      await page.locator('#smsave').dblclick({ force: true });
      const saveBusy = await page.evaluate(() => ({ save: document.querySelector('#smsave')?.getAttribute('aria-disabled'), del: document.querySelector('#smdel')?.getAttribute('aria-disabled'), dis: !!document.querySelector('#smsave')?.disabled, active: document.activeElement?.id }));
      check(saveBusy.save === 'true' && saveBusy.del === 'true' && !saveBusy.dis && saveBusy.active === 'smsave', `${at}: Save and Delete stay focusable with aria-disabled while saving (${JSON.stringify(saveBusy)})`);
      await page.click('#smadd');
      const stillBusy = await page.evaluate(() => ({ save: document.querySelector('#smsave')?.getAttribute('aria-disabled'), del: document.querySelector('#smdel')?.getAttribute('aria-disabled') }));
      check(stillBusy.save === 'true' && stillBusy.del === 'true', `${at}: a rule added while saving leaves Save and Delete waiting (${JSON.stringify(stillBusy)})`);
      letGo(); hold = null;
      await page.waitForSelector('#smplay', { timeout: 5000 }).catch(() => {});
      check(putCount === 1, `${at}: double-clicking Save sends PUT once (${putCount})`);
      // Delete: held Enter/Space keydown is suppressed (defaultPrevented), and double-click after arming sends DELETE once
      await page.click('#smedit');
      await page.waitForSelector('#smdel');
      await page.locator('#smdel').focus();
      const repeatCheck = await page.evaluate(() => {
        const b = document.querySelector('#smdel');
        const single = new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true, cancelable: true });
        const repEnter = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
        const repSpace = new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true });
        b.dispatchEvent(single); b.dispatchEvent(repEnter); b.dispatchEvent(repSpace);
        return { single: single.defaultPrevented, repEnter: repEnter.defaultPrevented, repSpace: repSpace.defaultPrevented };
      });
      check(!repeatCheck.single && repeatCheck.repEnter && repeatCheck.repSpace, `${at}: Delete suppresses repeat Enter/Space only (${JSON.stringify(repeatCheck)})`);
      await page.click('#smdel');
      check(delCount === 0 && await page.locator('#smdel').innerText().then((t) => /Really delete\?/.test(t)), `${at}: first Delete arms Really delete? without deleting`);
      // A Delete the node refuses keeps focus on Delete and frees Save and Delete again
      refuse = true; delCount = 0;
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.focus('#smdel'); await page.keyboard.press('Enter');
      await page.waitForFunction(() => /store is full/.test(document.querySelector('#toast').textContent) && document.querySelector('#smdel')?.getAttribute('aria-disabled') !== 'true', null, { timeout: 5000 }).catch(() => {});
      const afterDelFail = await page.evaluate(() => ({ said: document.querySelector('#toast').textContent, on: document.activeElement?.id, saveAria: document.querySelector('#smsave')?.getAttribute('aria-disabled'), delAria: document.querySelector('#smdel')?.getAttribute('aria-disabled'), delDis: document.querySelector('#smdel')?.disabled }));
      check(delCount === 1 && /store is full/.test(afterDelFail.said) && afterDelFail.on === 'smdel' && afterDelFail.saveAria === null && afterDelFail.delAria === null && afterDelFail.delDis === false, `${at}: a refused Delete keeps the focus on Delete, both buttons free again (${JSON.stringify(afterDelFail)})`);
      refuse = false; delCount = 0;
      await page.locator('#smdel').dblclick({ force: true });
      await page.waitForFunction(() => location.pathname === '/playlists', null, { timeout: 5000 }).catch(() => {});
      const afterDelHist = await page.evaluate(() => ({ path: location.pathname, depth: history.state?.depth ?? null, v: history.state?.v ?? null }));
      check(delCount === 1 && afterDelHist.path === '/playlists' && afterDelHist.depth === 0, `${at}: double-clicking armed Delete from direct /smart/s2 replaces deleted smart and editor entries (${delCount}, ${JSON.stringify(afterDelHist)})`);
      smartList = [BARE, TIMED, RULED, SEEDED];
      // Opened from Home -> Collections -> /smart/s2 -> #smedit -> Delete: lands on Collections without s2, and Back goes to Home (no 404)
      await fx.go(page, '/');
      await page.waitForSelector(phone ? '.bnav[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
      await page.click(phone ? '.bnav[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
      await page.waitForSelector('[data-smart="s2"]');
      await page.click('[data-smart="s2"]');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smdel');
      delCount = 0;
      await page.click('#smdel');
      await page.click('#smdel');
      await page.waitForFunction(() => location.pathname === '/playlists' && !document.querySelector('[data-smart="s2"]'), null, { timeout: 5000 }).catch(() => {});
      await page.goBack();
      await page.waitForFunction(() => location.pathname === '/', null, { timeout: 5000 }).catch(() => {});
      const backAfterColDel = await page.evaluate(() => ({
        path: location.pathname,
        v: history.state?.v ?? null,
        gone: !!document.querySelector('[data-gone], [data-failed]'),
      }));
      check(delCount === 1 && backAfterColDel.path === '/' && !backAfterColDel.gone, `${at}: Back from Collections after Delete returns to Home without hitting deleted smart collection or editor (${JSON.stringify(backAfterColDel)})`);
      smartList = [BARE, TIMED, RULED, SEEDED];
      // A save answered after they went on to another page doesn't pull them back and offers Open collection
      await fx.go(page, '/smart/s2');
      await page.click('#smedit');
      await page.waitForSelector('#smname');
      let letSave; hold = new Promise((res) => { letSave = res; }); putCount = 0;
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('#smsave');
      for (let i = 0; i < 80 && !putCount; i++) await page.waitForTimeout(25);
      await page.evaluate(() => { history.pushState(null, '', '/tracks'); dispatchEvent(new PopStateEvent('popstate')); });
      await page.waitForSelector('#main .track');
      letSave(); hold = null;
      await page.waitForFunction(() => /Saved/.test(document.querySelector('#toast').textContent), null, { timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(200);
      const staysAt = await page.evaluate(() => ({
        at: location.pathname,
        said: document.querySelector('#toast')?.textContent || '',
        act: document.querySelector('#toast .toast-act')?.textContent?.trim() || null,
      }));
      check(putCount === 1 && /Saved/.test(staysAt.said) && staysAt.at === '/tracks' && staysAt.act === 'Open collection', `${at}: a save answered on another page leaves them there and offers Open collection (${putCount}, ${JSON.stringify(staysAt)})`);
      if (staysAt.act === 'Open collection') {
        await page.click('#toast .toast-act');
        await page.waitForSelector('#smplay', { timeout: 5000 }).catch(() => {});
      }
      const openPath1 = new URL(page.url()).pathname;
      check(openPath1 === '/smart/s2', `${at}: Open collection on dismissed smart save opens /smart/s2 (${openPath1})`);

      // Creating a new smart collection from Collections (+ From tags) and pressing Back to /playlists
      // while saving refreshes /playlists with the new tile and offers Open collection
      await fx.go(page, '/playlists');
      await page.waitForSelector('#smartnew');
      await page.click('#smartnew');
      await page.waitForSelector('#smname');
      await page.fill('#smname', 'Back While Saving');
      await page.fill('#smtagq', 'chill');
      await page.press('#smtagq', 'Enter');
      await page.waitForSelector('[data-smtagrm="0"]');
      let letPost; hold = new Promise((res) => { letPost = res; }); postCount = 0;
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('#smsave');
      for (let i = 0; i < 80 && !postCount; i++) await page.waitForTimeout(25);
      await page.click('[data-back]');
      await page.waitForSelector('#smartnew');
      letPost(); hold = null;
      await page.waitForFunction(() => /Saved “Back While Saving”/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      await page.waitForSelector('[data-smart="s-back"]', { timeout: 4000 }).catch(() => {});
      const backNew = await page.evaluate(() => ({
        at: location.pathname,
        tile: !!document.querySelector('[data-smart="s-back"]'),
        act: document.querySelector('#toast .toast-act')?.textContent?.trim() || null,
      }));
      check(backNew.at === '/collections' || backNew.at === '/playlists', `${at}: Back to Collections stays on Collections (${backNew.at})`);
      check(backNew.tile && backNew.act === 'Open collection', `${at}: Back while creating smart collection refreshes Collections and offers Open collection (${JSON.stringify(backNew)})`);
      if (backNew.act === 'Open collection') {
        await page.click('#toast .toast-act');
        await page.waitForSelector('#smplay', { timeout: 5000 }).catch(() => {});
      }
      const openPath2 = new URL(page.url()).pathname;
      check(openPath2 === '/smart/s-back', `${at}: Open collection on created smart toast opens /smart/s-back (${openPath2})`);
      if (width === 1280) await page.screenshot({ path: path.join(SHOTS, `after-smart-back-open-${width}.png`) });

      // Editing s2 and pressing Back to /smart/s2 while saving redraws /smart/s2 with the new name,
      // omits Open collection, and ignores an earlier slow pre-save /tracks read that resolves later
      await fx.go(page, '/smart/s2');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smname');
      await page.fill('#smname', 'Nineties Updated');
      let letPut2; hold = new Promise((res) => { letPut2 = res; }); putCount = 0;
      let letStaleTracks; holdTracks = new Promise((res) => { letStaleTracks = res; });
      const tracksBeforeBack = tracksReqs;
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('#smsave');
      for (let i = 0; i < 80 && !putCount; i++) await page.waitForTimeout(25);
      await page.click('[data-back]');
      for (let i = 0; i < 80 && tracksReqs === tracksBeforeBack; i++) await page.waitForTimeout(25);
      letPut2(); hold = null;
      await page.waitForFunction(() => /Saved “Nineties Updated”/.test(document.querySelector('#toast')?.textContent || '') && /Nineties Updated/.test(document.querySelector('#main .hero h1')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      letStaleTracks();
      await page.waitForTimeout(150);
      const onOwnSave = await page.evaluate(() => ({
        h1: document.querySelector('#main .hero h1')?.textContent?.trim() || '',
        act: document.querySelector('#toast .toast-act')?.textContent?.trim() || null,
      }));
      check(onOwnSave.h1 === 'Nineties Updated' && onOwnSave.act === null, `${at}: Back to /smart/s2 while saving redraws the smart collection, ignores stale pre-save /tracks, and omits Open collection (${JSON.stringify(onOwnSave)})`);

      // Deleting s2 and pressing Back to /smart/s2 while deleting moves back to /playlists without s2,
      // and pressing Back from Collections returns to Home instead of stacking Collections
      await fx.go(page, '/');
      await page.waitForSelector(phone ? '.bnav[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
      await page.click(phone ? '.bnav[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
      await page.waitForSelector('[data-smart="s2"]');
      await page.click('[data-smart="s2"]');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smdel');
      let letDelStay; hold = new Promise((res) => { letDelStay = res; }); delCount = 0;
      await page.click('#smdel');
      await page.click('#smdel');
      for (let i = 0; i < 80 && !delCount; i++) await page.waitForTimeout(25);
      await page.click('[data-back]');
      await page.waitForSelector('#smplay');
      letDelStay(); hold = null;
      await page.waitForFunction(() => /Smart collection deleted/.test(document.querySelector('#toast')?.textContent || '') && (location.pathname === '/playlists' || location.pathname === '/collections'), null, { timeout: 5000 }).catch(() => {});
      await page.waitForSelector('#smartnew', { timeout: 4000 }).catch(() => {});
      const afterStayDel = await page.evaluate(() => ({
        at: location.pathname,
        hasS2: !!document.querySelector('[data-smart="s2"]'),
      }));
      check((afterStayDel.at === '/playlists' || afterStayDel.at === '/collections') && !afterStayDel.hasS2, `${at}: Back to /smart/s2 while deleting redirects to Collections without s2 (${JSON.stringify(afterStayDel)})`);
      await page.goBack();
      await page.waitForFunction(() => location.pathname === '/', null, { timeout: 5000 }).catch(() => {});
      const backAfterStayDel = await page.evaluate(() => ({
        path: location.pathname,
        gone: !!document.querySelector('[data-gone], [data-failed]'),
      }));
      check(backAfterStayDel.path === '/' && !backAfterStayDel.gone, `${at}: Back from Collections after in-flight Back+Delete returns to Home (${JSON.stringify(backAfterStayDel)})`);
      smartList = [BARE, TIMED, RULED, SEEDED];

      // Deleting s2 and pressing Back to Collections while deleting refreshes Collections without s2
      await fx.go(page, '/playlists');
      await page.waitForSelector('[data-smart="s2"]');
      await page.click('[data-smart="s2"]');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smdel');
      let letDelBack; hold = new Promise((res) => { letDelBack = res; }); delCount = 0;
      await page.click('#smdel');
      await page.click('#smdel');
      for (let i = 0; i < 80 && !delCount; i++) await page.waitForTimeout(25);
      await page.click('[data-back]');
      await page.waitForSelector('#smplay');
      await page.click('[data-back]');
      await page.waitForSelector('#smartnew');
      letDelBack(); hold = null;
      await page.waitForFunction(() => /Smart collection deleted/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      await page.waitForFunction(() => !document.querySelector('[data-smart="s2"]'), null, { timeout: 4000 }).catch(() => {});
      const afterBackDel = await page.evaluate(() => ({
        hasS2: !!document.querySelector('[data-smart="s2"]'),
      }));
      check(!afterBackDel.hasS2, `${at}: Back to Collections while deleting smart collection refreshes Collections without s2 (${JSON.stringify(afterBackDel)})`);
      ruledState = { ...RULED };
      smartList = [BARE, TIMED, RULED, SEEDED];
      // Failed load shows failedHtml with Try again instead of empty form with Delete
      await fx.go(page, '/smart/s2');
      await page.waitForSelector('#smedit');
      editFixtures['/smart/s2'] = { status: 500, body: { error: 'boom' } };
      await page.click('#smedit');
      await page.waitForSelector('#main [data-failed] [data-retry], #main #smdel', { timeout: 5000 }).catch(() => {});
      const errShown = await page.evaluate(() => ({ retry: !!document.querySelector('#main [data-failed] [data-retry]'), del: !!document.querySelector('#main #smdel') }));
      check(errShown.retry && !errShown.del, `${at}: failed smart-edit load shows Try again without Delete (${JSON.stringify(errShown)})`);
      check(!state.errors.length, `${at}: no page error (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
    // ---- smart-edit on phone: no overflow at 320 px 200% text zoom, and >= 44 px reach targets ---
    for (const cfg of [
      { label: '320-phone-z200', width: 320, mobile: true, touch: true, zoom: 2 },
      { label: '360-phone', width: 360, mobile: true, touch: true, zoom: 1 },
      { label: '412-android', width: 412, mobile: true, touch: true, zoom: 1, android: true },
      { label: '800-layout-phone', width: 800, mobile: false, touch: false, zoom: 1, layoutPhone: true },
    ]) {
      const { context, page, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, tracks: [fx.track, fx.track2], fixtures: FIXTURES });
      if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      if (cfg.layoutPhone) await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
      await fx.go(page, '/smart/s4');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smrules .smrule');
      if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
      const phone = await page.evaluate(() => {
        const m = document.querySelector('#main');
        const mr = m.getBoundingClientRect();
        // (what is drawn: a chip's touch target reaches 4 px past it, into the page's own margin)
        document.documentElement.style.setProperty('--tag-reach', 'none');
        const over = [...m.querySelectorAll('.smartedit, .smartedit .field, #smtags, #smtags .ptag, #smtagq, #smseedq, #smrules .smrule input, #smsort')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.right > mr.right + 1 || el.scrollWidth > el.clientWidth + 1);
        }).map((el) => ({ id: el.id || el.className, r: Math.round(el.getBoundingClientRect().right), mr: Math.round(mr.right), sw: el.scrollWidth, cw: el.clientWidth }));
        document.documentElement.style.removeProperty('--tag-reach');
        const reach = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const b = getComputedStyle(el, '::before');
          const has = b.content !== 'none';
          const w = r.width - (has ? parseFloat(b.left || 0) + parseFloat(b.right || 0) : 0);
          const h = r.height - (has ? parseFloat(b.top || 0) + parseFloat(b.bottom || 0) : 0);
          return { w: Math.round(w * 10) / 10, h: Math.round(h * 10) / 10 };
        };
        const hit = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const b = el.getBoundingClientRect();
          const cx = b.left + b.width / 2;
          const cy = b.top + b.height / 2;
          const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
          const out = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
          return { w: Math.round((out(-1, 0) + out(1, 0)) * 10) / 10, h: Math.round((out(0, -1) + out(0, 1)) * 10) / 10 };
        };
        return {
          sw: document.documentElement.scrollWidth,
          vw: document.documentElement.clientWidth,
          msw: m.scrollWidth,
          mcw: m.clientWidth,
          over,
          targets: {
            tagx: reach('[data-smtagrm="0"]'),
            seedrm: reach('[data-smseedrm="0"]'),
            rulerm: reach('[data-smrm="0"]'),
            smadd: reach('#smadd'),
            smtagq: reach('#smtagq'),
            smtagmatch: reach('#smtagmatch'),
            smsort: reach('#smsort'),
            smsave: reach('#smsave'),
          },
          hits: {
            rulerm: hit('[data-smrm="0"]'),
            smadd: hit('#smadd'),
          },
        };
      });
      check(phone.sw <= phone.vw && phone.msw <= phone.mcw && phone.over.length === 0,
        `${cfg.label} smart-edit: no horizontal overflow (doc ${phone.sw}/${phone.vw}, main ${phone.msw}/${phone.mcw}, over=${JSON.stringify(phone.over)})`);
      for (const [k, box] of Object.entries(phone.targets)) {
        check(box && box.w >= 43.5 && box.h >= 43.5, `${cfg.label} smart-edit ${k}: reach >= 44 px (${JSON.stringify(box)})`);
      }
      for (const [k, box] of Object.entries(phone.hits)) {
        check(box && box.w >= 43.5 && box.h >= 43.5, `${cfg.label} smart-edit ${k}: unoccluded hit >= 44 px (${JSON.stringify(box)})`);
      }
      await page.screenshot({ path: path.join(SHOTS, `after-smart-edit-${cfg.label}.png`) });
      check(!state.errors.length, `${cfg.label} smart-edit: no page error (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
    // ---- smart-edit preview failure offers Try again and restores focus cleanly -----------------
    {
      let prevMode = 'fail1';
      let prevCalls = 0;
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, touch: true, tracks: [fx.track, fx.track2], fixtures: FIXTURES });
      await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      await page.route('**/v1/smart/preview', (route) => {
        prevCalls++;
        if (prevMode === 'fail1' || prevMode === 'fail2') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Preview failed' }) });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ matched: 1, tracks: [fx.track], items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] }) });
      });
      await fx.go(page, '/smart/s4');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smprevretry', { timeout: 5000 }).catch(() => {});
      const retryBox = (await page.$('#smprevretry')) ? await page.locator('#smprevretry').boundingBox() : null;
      check(!!retryBox && retryBox.height >= 44, `360-phone smart-edit: preview failure shows >= 44 px Try again (${JSON.stringify(retryBox)})`);
      prevMode = 'fail2';
      prevCalls = 0;
      await page.focus('#smprevretry').catch(() => {});
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !!document.querySelector('#smprevretry') && document.activeElement?.id === 'smprevretry', null, { timeout: 4000 }).catch(() => {});
      const keptOnRetry = await page.evaluate(() => ({ calls: 1, id: document.activeElement?.id }));
      check(prevCalls === 1 && keptOnRetry.id === 'smprevretry', `360-phone smart-edit: failed preview retry keeps focus on Try again (calls=${prevCalls}, on=${keptOnRetry.id})`);
      prevMode = 'ok';
      await page.keyboard.press('Enter');
      await page.waitForSelector('#smprev [data-srow]', { timeout: 4000 }).catch(() => {});
      const afterOk = await page.evaluate(() => ({ rows: document.querySelectorAll('#smprev [data-srow]').length, on: document.activeElement?.closest('#smprev') ? 'smprev' : document.activeElement?.id }));
      check(afterOk.rows === 1 && afterOk.on === 'smprev', `360-phone smart-edit: successful preview retry focuses preview (${JSON.stringify(afterOk)})`);
      check(!state.errors.length, `360-phone smart-edit preview retry: no page error (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
    // ---- A song that can't play here has no "From …" badge --------------------------------------
    // (before: "From Spotify" on its cover, from its Spotify address, beside "Not on your connected services")
    {
      const MIXED = { id: 's5', name: 'Mixed sources', rules: [], matches: 'all', reach: 'following', tags: ['chill'] };
      const items = [
        { uri: 'https://open.spotify.com/track/playsx', title: 'Plays here', artist: 'Sefa', image: '/v1/library/albums/7/art', plays_from: { service: 'spotify', label: 'Spotify' }, stream_uri: 'spotify:track:playsx' },
        { uri: 'https://open.spotify.com/track/nowhere', title: 'Nowhere here', artist: 'Sefa', image: '/v1/library/albums/7/art', plays_from: null, reason: 'Not on your connected services' },
      ];
      const fixtures = { ...FIXTURES, '/smart': { body: [MIXED] }, '/smart/s5': { body: MIXED }, '/smart/s5/tracks': { body: { playlist: MIXED, tracks: [], items, matched: 2 } } };
      for (const [width, phone] of [[1280, false], [768, false], [360, true]]) {
        const at = `${width}px`;
        const { context, page, state } = await fx.create(browser, width, { mobile: phone, tracks: [fx.track], fixtures });
        await fx.go(page, '/smart/s5');
        await page.waitForSelector('[data-srow="1"]', { timeout: 8000 }).catch(() => {});
        const rows = await page.evaluate(() => [...document.querySelectorAll('[data-srow]')].map((r) => ({ name: (r.querySelector('.name') || {}).textContent, badge: [...r.querySelectorAll('.src-badge')].map((b) => b.title), sub: (r.querySelector('.sub:last-child') || {}).textContent })));
        const plays = rows.find((r) => /Plays here/.test(r.name || '')); const none = rows.find((r) => /Nowhere here/.test(r.name || ''));
        check(!!plays && plays.badge.includes('From Spotify'), `${at} smart collection: a song that plays from Spotify says so on its cover (${JSON.stringify(plays)})`);
        check(!!none && none.badge.length === 0 && rows.some((r) => /Not on your connected services/.test(JSON.stringify(r))), `${at} smart collection: a song that can't play here has no "From …" badge (${JSON.stringify(none)})`);
        await page.screenshot({ path: path.join(SHOTS, `smart-unavailable-badge-${width}.png`) });
        check(!state.errors.length, `${at} smart unavailable badge: no page error (${state.errors.join(' | ') || 'none'})`);
        await context.close();
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
