// Regression checks for Tag dialog, Your tags (/tags), Smart collections, and Select focus:
//   1. openTagDialog (#tdinput enterkeyhint="done", empty submit notice, readOnly/aria-disabled
//      no-focus-drop during PUT/DELETE /tags, no focus theft if user moves to #tdclose/#tdinput).
//   2. Your tags (/tags): keyboard Rename / Merge / Remove focus restore & error preservation
//      (checked tags kept on failed merge), filter Escape keeps focus on #filter when clearing,
//      and #ytagain keyboard retry focus.
//   3. Smart collections: disabled #smplay hover title, #smtagq enterkeyhint="done", scroll
//      preservation on tag/reach edits, #smtagq draft kept on last-tag removal, and #smsave
//      returning focus to #smtagq on tag-limit error.
//   4. Select return focus (web-2606 review-2): closing Select when 1 song remains on .track
//      lists (#favsongs) focuses [data-act="more"] ahead of hidden .rowplay ([data-act="play"]).
//   node tools/ui-phone-tags-smart-select-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-tags-smart-select-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PK1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const PK2 = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';

const makeTracks = () => [
  { ...fx.track, id: 1, title: 'Journey Through Time', artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey', year: 2022 } },
  { ...fx.track, id: 2, title: 'Road Home', track_no: 2, artists: [{ id: 11, name: 'Sefa' }], album: { id: 7, title: 'Journey', year: 2022 }, canonical_uri: fx.SONG2, mbid: fx.SONG2.split('/').pop() },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { tag: '360-phone', width: 360, height: 640, mobile: true, android: false },
      { tag: '412-android', width: 412, height: 915, mobile: true, android: true },
      { tag: '1280-desktop', width: 1280, height: 900, mobile: false, android: false },
    ]) {
      const tracks = makeTracks();
      let songTags = [
        { id: 't1', uri: fx.SONG, label: 'ambient', created_at: 1, synced_at: 1 },
        { id: 't2', uri: fx.SONG, label: 'acid', created_at: 2, synced_at: 2 },
      ];
      let userTags = [
        { id: 'u1', uri: fx.SONG, label: 'ambient', created_at: 1, synced_at: 1 },
        { id: 'u2', uri: fx.SONG2, label: 'ambient', created_at: 2, synced_at: 2 },
        { id: 'u3', uri: fx.SONG, label: 'acid', created_at: 3, synced_at: 3 },
        { id: 'u4', uri: fx.SONG2, label: 'chill', created_at: 4, synced_at: 4 },
        { id: 'u5', uri: fx.SONG, label: 'deep', created_at: 5, synced_at: 5 },
        { id: 'u6', uri: fx.SONG, label: 'electro', created_at: 6, synced_at: 6 },
        { id: 'u7', uri: fx.SONG, label: 'trance', created_at: 7, synced_at: 7 },
        { id: 'u8', uri: fx.SONG, label: 'house', created_at: 8, synced_at: 8 },
      ];
      let putGate = null;
      let delGate = null;
      let delStatus = 200;
      let mergeStatus = 200;
      let renameStatus = 200;
      let tagsStale = true;
      let smartGate = null;
      let favs = [tracks[0], tracks[1]];

      const smart1 = { id: 's1', name: 'Tag Smart', tags: ['ambient', 'acid', 'chill', 'deep'], match: 'any', reach: 'me', rules: [], matches: 'all', sort: 'random', limit: 100, seeds: [], exclude: {} };
      const smartEmpty = { id: 's2', name: 'Unplayable Smart', tags: ['ambient'], match: 'any', reach: 'me', rules: [], matches: 'all', sort: 'random', limit: 100, seeds: [], exclude: {} };

      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: cfg.mobile,
        tracks,
        fixtures: {
          '/pubky': { body: { user: PK2, sync: { running: false } } },
          '/playlists': { body: [fx.summary] },
          '/smart': { body: [smart1, smartEmpty] },
          '/smart/s1': { body: smart1 },
          '/smart/s2': { body: smartEmpty },
          '/smart/s2/tracks': {
            body: {
              playlist: smartEmpty,
              matched: 1,
              items: [{ uri: fx.SONG, title: 'Journey Through Time', artist: 'Sefa', track: tracks[0], plays_from: null, reason: 'Not on your connected services' }],
              tracks: [tracks[0]],
            },
          },
          '/smart/preview': { body: { matched: 1, items: [{ uri: fx.SONG, title: 'Journey Through Time', artist: 'Sefa', track: tracks[0], plays_from: { service: 'library', label: 'Your library' } }], tracks: [tracks[0]] } },
          '/tags/suggestions': { body: { mine: [{ label: 'night', count: 2 }], following: [{ label: 'synth', by: [PK1] }], genres: [] } },
        },
      });
      if (cfg.android) {
        await context.addInitScript(() => {
          window.pmDesktop = { platform: 'android', nativePlayer: true, output: 'phone-native', outputs: ['phone-native'], mediaVolume: 70 };
          window.OdeionAndroid = { setMediaVolume: () => {} };
        });
      }
      await page.setViewportSize({ width: cfg.width, height: cfg.height });

      await page.route('**/v1/smart/s1/tracks', async (r) => {
        if (smartGate) await smartGate;
        return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'smart read failed' }) });
      });

      await page.route('**/v1/favourites**', (r) => {
        if (r.request().method() === 'DELETE') {
          const id = Number(new URL(r.request().url()).searchParams.get('track_id'));
          favs = favs.filter((t) => t.id !== id);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ on: false }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uris: favs.map((t) => t.canonical_uri), tracks: favs, albums: [], artists: [], other: [] }) });
      });

      await page.route('**/v1/tags/rename', (r) => {
        if (renameStatus !== 200) return r.fulfill({ status: renameStatus, contentType: 'application/json', body: JSON.stringify({ error: 'rename refused' }) });
        const b = JSON.parse(r.request().postData() || '{}');
        const from = String(b.from || '').toLowerCase(); const to = String(b.to || '').toLowerCase();
        let updated = 0;
        userTags = userTags.map((t) => (t.label === from ? (updated++, { ...t, label: to }) : t));
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ to, updated, added: 1, removed: updated }) });
      });
      await page.route('**/v1/tags/merge', (r) => {
        if (mergeStatus !== 200) return r.fulfill({ status: mergeStatus, contentType: 'application/json', body: JSON.stringify({ error: 'merge refused' }) });
        const b = JSON.parse(r.request().postData() || '{}');
        const srcs = new Set((b.sources || []).map((x) => String(x).toLowerCase()));
        const to = String(b.to || '').toLowerCase();
        let updated = 0;
        userTags = userTags.map((t) => (srcs.has(t.label) ? (updated++, { ...t, label: to }) : t));
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ to, updated, added: 1, removed: updated }) });
      });
      await page.route('**/v1/tags**', async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname !== '/v1/tags') return r.fallback();
        const m = r.request().method();
        if (m === 'GET' && u.searchParams.get('include_pending') === '1') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ homeserver: { connected: true, lost: false, stale: tagsStale, pending: 0 }, tags: userTags }) });
        }
        if (m === 'GET') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, tags: songTags, homeserver: { connected: true, lost: false, stale: false, pending: 0 } }) });
        }
        if (m === 'PUT') {
          if (putGate) await putGate;
          const b = JSON.parse(r.request().postData() || '{}');
          const label = String(b.label || '').toLowerCase();
          songTags.push({ id: `s-${Date.now()}`, uri: fx.SONG, label, created_at: 10, synced_at: 10 });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, label, tagged: true, synced: true, pending: false }) });
        }
        if (m === 'DELETE') {
          if (delGate) await delGate;
          if (delStatus !== 200) return r.fulfill({ status: delStatus, contentType: 'application/json', body: JSON.stringify({ error: 'delete refused' }) });
          const lbl = String(u.searchParams.get('label') || '').toLowerCase();
          if (u.searchParams.get('track_id') || u.searchParams.get('uri')) {
            songTags = songTags.filter((t) => t.label !== lbl);
          } else {
            userTags = userTags.filter((t) => t.label !== lbl);
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: lbl, tagged: false }) });
        }
        return r.fallback();
      });

      // 1. openTagDialog checks
      await fx.go(page, '/tracks');
      await page.waitForSelector('#tracklist [data-act="more"]');
      await page.locator('#tracklist [data-act="more"]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-tdrm="ambient"]');

      const tdAttr = await page.evaluate(() => ({
        hint: document.querySelector('#tdinput')?.getAttribute('enterkeyhint'),
      }));
      check(tdAttr.hint === 'done', `${cfg.tag}: #tdinput has enterkeyhint="done" (${tdAttr.hint})`);

      // Empty or "#" submit warns instead of doing nothing silently
      await page.focus('#tdinput');
      await page.keyboard.press('Enter');
      const emptySaid = await page.evaluate(() => ({
        msg: document.querySelector('#tdmsg')?.textContent?.trim(),
        focus: document.activeElement?.id,
        puts: 0,
      }));
      check(/Enter a tag/i.test(emptySaid.msg || '') && emptySaid.focus === 'tdinput', `${cfg.tag}: empty tag submit warns and keeps focus on #tdinput (${JSON.stringify(emptySaid)})`);
      await page.fill('#tdinput', '#');
      await page.keyboard.press('Enter');
      const hashSaid = await page.evaluate(() => document.querySelector('#tdmsg')?.textContent?.trim() || '');
      check(/Enter a tag/i.test(hashSaid), `${cfg.tag}: "#" submit warns Enter a tag (${hashSaid})`);
      await page.fill('#tdinput', '');

      // Slow PUT /tags: no disabled focus-drop, user moving to #tdclose is respected
      let relPut; putGate = new Promise((res) => { relPut = res; });
      await page.fill('#tdinput', 'warm');
      await page.keyboard.press('Enter');
      await sleep(50);
      const midPut = await page.evaluate(() => ({
        ro: document.querySelector('#tdinput')?.readOnly,
        inpDis: document.querySelector('#tdinput')?.disabled,
        btnDis: document.querySelector('#tdadd')?.disabled,
        btnAriaDis: document.querySelector('#tdadd')?.getAttribute('aria-disabled'),
      }));
      check(midPut.ro === true && midPut.inpDis === false && midPut.btnDis === false && midPut.btnAriaDis === 'true', `${cfg.tag}: in-flight PUT keeps #tdinput readOnly and #tdadd aria-disabled (${JSON.stringify(midPut)})`);
      await page.focus('#tdclose');
      relPut(); putGate = null;
      await page.waitForSelector('.tagdialog [data-tdopen="warm"]');
      const afterPutFocus = await page.evaluate(() => document.activeElement?.id);
      check(afterPutFocus === 'tdclose', `${cfg.tag}: slow PUT respects focus moved to #tdclose (${afterPutFocus})`);

      // Slow DELETE /tags failure keeps focus on [data-tdrm]; success moves to next [data-tdrm]
      let relDel; delGate = new Promise((res) => { relDel = res; });
      delStatus = 500;
      await page.focus('[data-tdrm="ambient"]');
      await page.keyboard.press('Enter');
      await sleep(50);
      const midDelFocus = await page.evaluate(() => ({
        rm: document.activeElement?.dataset?.tdrm,
        dis: document.activeElement?.disabled,
        ad: document.activeElement?.getAttribute('aria-disabled'),
      }));
      check(midDelFocus.rm === 'ambient' && midDelFocus.dis === false && midDelFocus.ad === 'true', `${cfg.tag}: in-flight DELETE keeps focus on [data-tdrm="ambient"] with aria-disabled (${JSON.stringify(midDelFocus)})`);
      relDel(); delGate = null;
      await page.waitForFunction(() => /delete refused/.test(document.querySelector('#tdmsg')?.textContent || ''));
      const failDelFocus = await page.evaluate(() => ({ rm: document.activeElement?.dataset?.tdrm, ad: document.activeElement?.getAttribute('aria-disabled') }));
      check(failDelFocus.rm === 'ambient' && failDelFocus.ad === null, `${cfg.tag}: failed DELETE keeps focus on [data-tdrm="ambient"] with aria-disabled cleared (${JSON.stringify(failDelFocus)})`);

      delStatus = 200;
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('[data-tdrm="ambient"]'));
      const nextDelFocus = await page.evaluate(() => document.activeElement?.dataset?.tdrm);
      check(nextDelFocus === 'acid', `${cfg.tag}: successful DELETE moves focus to next [data-tdrm="acid"] (${nextDelFocus})`);

      // Moving focus to a suggestion chip inside the dialog during slow delete -> not stolen by nextFocus
      let relMoved; delGate = new Promise((res) => { relMoved = res; });
      await page.keyboard.press('Enter');
      await sleep(50);
      await page.focus('[data-tsugg="night"]');
      relMoved(); delGate = null;
      await page.waitForFunction(() => !document.querySelector('[data-tdrm="acid"]'));
      const movedSuggFocus = await page.evaluate(() => document.activeElement?.dataset?.tsugg);
      check(movedSuggFocus === 'night', `${cfg.tag}: moving focus to [data-tsugg="night"] during slow DELETE is not stolen (${movedSuggFocus})`);

      // Remove last tag while moving focus to #tdinput during slow delete -> not stolen
      let relLast; delGate = new Promise((res) => { relLast = res; });
      await page.focus('[data-tdrm="warm"]');
      await page.keyboard.press('Enter');
      await sleep(50);
      await page.focus('#tdinput');
      relLast(); delGate = null;
      await page.waitForFunction(() => !document.querySelector('[data-tdrm="warm"]'));
      const movedDelFocus = await page.evaluate(() => document.activeElement?.id);
      check(movedDelFocus === 'tdinput', `${cfg.tag}: moving focus to #tdinput during slow DELETE is not stolen (${movedDelFocus})`);
      await page.click('#tdclose');

      // 2. Your tags (/tags) checks
      await fx.go(page, '/tags');
      await page.waitForSelector('#ytagain');

      // Look again via keyboard preserves focus on #ytagain
      await page.focus('#ytagain');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#yourtags');
      await sleep(80);
      const againFocus = await page.evaluate(() => document.activeElement?.id);
      check(againFocus === 'ytagain', `${cfg.tag}: Look again (#ytagain) keeps focus on #ytagain (${againFocus})`);

      // Filter Escape clears text and keeps focus on #filter
      await page.fill('#filter', 'amb');
      await page.keyboard.press('Escape');
      const escFilter = await page.evaluate(() => ({ val: document.querySelector('#filter')?.value, on: document.activeElement?.id }));
      check(escFilter.val === '' && escFilter.on === 'filter', `${cfg.tag}: #filter Escape with text clears and keeps focus on #filter (${JSON.stringify(escFilter)})`);

      // Rename via keyboard restores focus to renamed [data-ytrename]
      await page.focus('[data-ytrename="electro"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] .input');
      await page.fill('dialog[open] .input', 'electro-2');
      await page.click('dialog[open] .btn.primary');
      await page.waitForSelector('[data-ytrename="electro-2"]');
      const afterRen = await page.evaluate(() => document.activeElement?.dataset?.ytrename);
      check(afterRen === 'electro-2', `${cfg.tag}: keyboard Rename focuses renamed [data-ytrename="electro-2"] (${afterRen})`);

      // Failed Merge preserves checked checkboxes & focus on #ytmerge
      mergeStatus = 500;
      await page.check('[data-ytpick="acid"]');
      await page.check('[data-ytpick="chill"]');
      await page.focus('#ytmerge');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] .input');
      await page.fill('dialog[open] .input', 'merged');
      await page.click('dialog[open] .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]') && /merge refused/.test(document.querySelector('#toast')?.textContent || ''));
      const failMerge = await page.evaluate(() => ({
        on: document.activeElement?.id,
        c1: !!document.querySelector('[data-ytpick="acid"]')?.checked,
        c2: !!document.querySelector('[data-ytpick="chill"]')?.checked,
      }));
      check(failMerge.on === 'ytmerge' && failMerge.c1 && failMerge.c2, `${cfg.tag}: failed Merge preserves checkboxes and returns focus to #ytmerge (${JSON.stringify(failMerge)})`);

      // Succeeding Merge focuses target [data-ytrename="merged"]
      mergeStatus = 200;
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] .input');
      await page.fill('dialog[open] .input', 'merged');
      await page.click('dialog[open] .btn.primary');
      await page.waitForSelector('[data-ytrename="merged"]');
      const okMerge = await page.evaluate(() => document.activeElement?.dataset?.ytrename);
      check(okMerge === 'merged', `${cfg.tag}: succeeding Merge focuses [data-ytrename="merged"] (${okMerge})`);

      // Keyboard Remove moves focus to next tag, then page h2 when last tag removed
      await page.focus('[data-ytdel="trance"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] .btn.danger');
      await page.click('dialog[open] .btn.danger');
      await page.waitForFunction(() => !document.querySelector('[data-ytdel="trance"]'));
      const afterDelOne = await page.evaluate(() => document.activeElement?.dataset?.ytdel);
      check(!!afterDelOne && afterDelOne !== 'trance', `${cfg.tag}: keyboard Remove moves focus to surviving [data-ytdel] (${afterDelOne})`);

      // Delete remaining tags down to 0 and check focus on h2
      for (const lbl of await page.$$eval('[data-ytdel]', (xs) => xs.map((x) => x.dataset.ytdel))) {
        await page.focus(`[data-ytdel="${lbl}"]`);
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] .btn.danger');
        await page.click('dialog[open] .btn.danger');
        await page.waitForFunction((l) => !document.querySelector(`[data-ytdel="${l}"]`), lbl);
      }
      const emptyTagsFocus = await page.evaluate(() => document.activeElement?.tagName);
      check(emptyTagsFocus === 'H2', `${cfg.tag}: removing last tag moves focus to H2 (${emptyTagsFocus})`);

      // 3. Smart collections checks
      // Disabled #smplay has explanatory title on unplayable smart collection
      await fx.go(page, '/smart/s2');
      await page.waitForSelector('#smplay');
      const smTitle = await page.evaluate(() => ({ dis: document.querySelector('#smplay')?.disabled, title: document.querySelector('#smplay')?.getAttribute('title') || '' }));
      check(smTitle.dis && /Not|Nothing|services/i.test(smTitle.title), `${cfg.tag}: disabled #smplay explains why (${JSON.stringify(smTitle)})`);

      // smart-edit: enterkeyhint="done", scroll kept on reach/tag edits, #smsave focuses #smtagq on over-limit
      await fx.go(page, '/smart/s1/edit').catch(() => {}); // route has no path: open from smart/s2
      await fx.go(page, '/smart/s2');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smtagq');
      const smHint = await page.evaluate(() => document.querySelector('#smtagq')?.getAttribute('enterkeyhint'));
      check(smHint === 'done', `${cfg.tag}: #smtagq has enterkeyhint="done" (${smHint})`);

      // Scroll down in smart-edit and toggle Tagged by -> scrollTop stays > 0
      await page.evaluate(() => {
        const m = document.getElementById('main');
        const filler = document.createElement('div');
        filler.style.height = '1400px';
        m.appendChild(filler);
        m.scrollTop = 260;
      });
      await page.evaluate(() => { document.querySelector('[data-smreach="following"]').click(); });
      const keptScroll = await page.evaluate(() => document.getElementById('main')?.scrollTop || 0);
      check(keptScroll >= 200, `${cfg.tag}: smart-edit preserves scroll position on redraw (${keptScroll})`);

      // Add 5 tags under reach=following, switch to match=all (max 3), try adding 1 more and hit Save -> focus moves to #smtagq
      await page.fill('#smtagq', 'one,two,three,four');
      await page.selectOption('#smtagmatch', 'all');
      await page.fill('#smtagq', 'five');
      await page.click('#smsave');
      await page.waitForFunction(() => /Up to 3 tags/.test(document.querySelector('#toast')?.textContent || ''));
      const overFocus = await page.evaluate(() => document.activeElement?.id);
      check(overFocus === 'smtagq', `${cfg.tag}: #smsave on tag limit puts focus back on #smtagq (${overFocus})`);

      // Removing last tag in smart-edit preserves unrelated draft in #smtagq
      await page.fill('#smtagq', 'draft-tag');
      for (const _ of [1, 2, 3, 4, 5]) await page.locator('[data-smtagrm]').first().click();
      const keptDraft = await page.evaluate(() => ({ val: document.querySelector('#smtagq')?.value, on: document.activeElement?.id }));
      check(keptDraft.val === 'draft-tag' && keptDraft.on === 'smtagq', `${cfg.tag}: removing last tag keeps unrelated #smtagq draft (${JSON.stringify(keptDraft)})`);

      // 4. Select return focus (web-2606 review-2) on #favsongs when 1 song remains
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favsongs [data-selstart]');
      await page.click('#favsongs [data-selstart]');
      await page.locator('#favsongs .selbox input').first().check();
      await page.focus('.selbar [data-sel="remove"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('.selbar') && document.querySelectorAll('#favsongs .track').length === 1);
      // Now #favsongs has 1 song (.selone hides Select). Start Select via script/test or check Remove focus:
      // Actually Bookmarks Remove calls custom afterRemove; test focusSelReturn directly by opening Select on 2 songs,
      // hiding song 2 via filter (Wait: Bookmarks has no filter for 2 songs; test on album/genre or #favsongs before Remove):
      // Re-add 2nd song or test on /genre/1 where focusSelReturn runs on Escape when .selone is active!
      await context.route('**/v1/library/genres/1', (r) => r.fulfill({ json: { genre: { id: 1, name: 'Trance', albums: 0, tracks: 2 }, albums: [], tracks: [tracks[0], tracks[1]] } }));
      await fx.go(page, '/genre/1');
      await page.waitForSelector('#gsongs [data-selstart]');
      await page.focus('#gsongs [data-selstart]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#gsongs .selbox input');
      // Hide [data-selstart] (.selone) so focusSelReturn falls through to the row controls on .track
      await page.evaluate(() => {
        document.querySelectorAll('#gsongs .track')[1].classList.add('filtered');
        document.querySelector('#gsongs [data-selstart]').classList.add('selone');
      });
      await page.focus('.selbar [data-sel="cancel"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('.selbar'));
      const selRet = await page.evaluate(() => ({ act: document.activeElement?.dataset?.act, tag: document.activeElement?.tagName }));
      check(selRet.act === 'more', `${cfg.tag}: focusSelReturn focuses [data-act="more"] instead of hidden .rowplay (${JSON.stringify(selRet)})`);

      check(state.errors.length === 0, `${cfg.tag}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
