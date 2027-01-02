// Regression checks for Tag dialog, Your tags (/tags), Smart collections, and Select focus:
//   1. openTagDialog (#tdinput enterkeyhint="done", empty submit notice, readOnly/aria-disabled
//      no-focus-drop during PUT/DELETE /tags, no focus theft if user moves to #tdclose/#tdinput).
//   2. Your tags (/tags): keyboard Rename / Merge / Remove focus restore & error preservation
//      (checked tags kept on failed merge), filter Escape as on the other pages, #ytagain keyboard
//      retry focus, and what is typed in #filter while Look again is on its way.
//   3. Smart collections: disabled #smplay hover title, #smtagq enterkeyhint="done", scroll
//      preservation on tag/reach edits, #smtagq draft kept on last-tag removal, and #smsave
//      not sending more tags than the rules take, with the focus back on #smtagq.
//   4. Select return focus: with Select itself hidden, closing it focuses the first row's
//      [data-act="more"], not the hidden .rowplay ([data-act="play"]).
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
  const browser = await chromium.launch({
    args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'],
  });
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
      let tagsGate = null; let tagsAsked = 0;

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

      let sg = null;
      let suggAsked = 0;
      let puts = 0;
      let dels = 0;
      page.on('request', (q) => {
        const p = new URL(q.url()).pathname;
        if (q.method() === 'PUT' && /\/v1\/tags$/.test(p)) puts++;
        if (q.method() === 'DELETE' && /\/v1\/tags$/.test(p)) dels++;
      });
      await page.route('**/v1/tags/suggestions**', async (r) => {
        suggAsked++;
        if (sg) await sg;
        if (failInitTags) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'suggestions unreachable' }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mine: [{ label: 'night', count: 2 }], following: [{ label: 'synth', by: [PK1] }], genres: [] }) });
      });

      await page.route('**/v1/smart/s1/tracks', async (r) => {
        if (smartGate) await smartGate;
        return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'smart read failed' }) });
      });

      let renGate = null;
      await page.route('**/v1/tags/rename', async (r) => {
        if (renGate) await renGate;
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
      let failInitTags = true;
      let smartTagQueries = [];
      await page.route('**/v1/tags**', async (r) => {
        const u = new URL(r.request().url());
        if (u.pathname !== '/v1/tags') return r.fallback();
        const m = r.request().method();
        if (m === 'GET' && (u.searchParams.get('include_pending') === '1' || !u.search)) {
          tagsAsked++;
          smartTagQueries.push(u.search);
          if (tagsGate) await tagsGate;
          const incPending = u.searchParams.get('include_pending') === '1';
          const list = incPending ? userTags : userTags.filter((t) => !t.pending);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ homeserver: { connected: true, lost: false, stale: tagsStale, pending: 0 }, tags: list }) });
        }
        if (m === 'GET') {
          if (failInitTags && u.searchParams.get('track_id')) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver unreachable' }) });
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

      // 1. openTagDialog checks (#tdretry on GET /tags error + #tdinput / #tdadd / #tdrm / #tsugg)
      await fx.go(page, '/tracks');
      await page.waitForSelector('#tracklist [data-act="more"]');
      await page.locator('#tracklist [data-act="more"]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog #tdretry', { timeout: 2500 }).catch(() => {});
      const retryRect = await page.evaluate(() => { const b = document.querySelector('#tdretry'); if (!b) return null; const r = b.getBoundingClientRect(); return { w: r.width, h: r.height }; });
      check(!!retryRect && (!cfg.phone || retryRect.h >= 43.5), `${cfg.tag}: failed GET /tags in openTagDialog shows #tdretry (${JSON.stringify(retryRect)})`);
      if (retryRect) {
        await page.focus('#tdretry');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#tdretry', { timeout: 3000 });
        check(await page.evaluate(() => document.activeElement?.id === 'tdretry'), `${cfg.tag}: failed #tdretry keeps focus on #tdretry`);
        failInitTags = false;
        await page.keyboard.press('Enter');
      } else {
        failInitTags = false;
        await page.keyboard.press('Escape');
        await page.locator('#tracklist [data-act="more"]').first().click({ force: true });
        await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      }
      await page.waitForSelector('.tagdialog [data-tdrm="ambient"]');
      if (retryRect) {
        check(await page.evaluate(() => document.activeElement?.dataset?.tdrm === 'ambient'), `${cfg.tag}: successful #tdretry moves focus into loaded tags`);
        const gotSugg = await page.waitForSelector('.tagdialog [data-tsugg="night"]', { timeout: 2500 }).then(() => true, () => false);
        check(gotSugg, `${cfg.tag}: successful #tdretry also reloads failed tag suggestions`);
      }

      // On phone, tapping #tdretry with no tags and no suggestions must not focus #tdinput (would open soft keyboard)
      if (cfg.mobile) {
        await page.locator('#tdclose').tap();
        await page.waitForFunction(() => !document.querySelector('dialog.tagdialog'));
        let failEmpty = true;
        let emptySugg = false;
        await page.route(/\/v1\/tags(?:\/suggestions)?(?:\?|$)/, async (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/v1/tags/suggestions' && emptySugg) {
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mine: [], following: [], genres: [] }) });
          }
          if (u.pathname === '/v1/tags' && r.request().method() === 'GET' && u.searchParams.has('track_id') && emptySugg) {
            if (failEmpty) return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, tags: [] }) });
          }
          return r.fallback();
        });
        emptySugg = true;
        await page.locator('#tracklist [data-act="more"]').first().tap();
        await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).tap();
        await page.waitForSelector('.tagdialog #tdretry');
        failEmpty = false;
        await page.focus('#tdretry');
        await page.locator('#tdretry').tap();
        await page.waitForFunction(() => !document.querySelector('.tagdialog #tdretry') && /No tags on this yet/i.test(document.querySelector('#tdbody')?.textContent || ''));
        const tapFocusId = await page.evaluate(() => document.activeElement?.id || null);
        check(tapFocusId === 'tdclose', `${cfg.tag}: tapping #tdretry with no tags or suggestions moves focus to #tdclose, not #tdinput (${tapFocusId})`);
        emptySugg = false;
        await page.locator('#tdclose').tap();
        await page.waitForFunction(() => !document.querySelector('dialog.tagdialog'));
        await page.locator('#tracklist [data-act="more"]').first().click({ force: true });
        await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
        await page.waitForSelector('.tagdialog [data-tdrm="ambient"]');
      }

      const tdAttr = await page.evaluate(() => ({
        hint: document.querySelector('#tdinput')?.getAttribute('enterkeyhint'),
      }));
      check(tdAttr.hint === 'done', `${cfg.tag}: #tdinput has enterkeyhint="done" (${tdAttr.hint})`);

      // Empty or "#" submit warns instead of doing nothing silently
      await page.focus('#tdinput');
      await page.keyboard.press('Enter');
      const emptySaid = await page.evaluate(() => ({
        msg: document.querySelector('#tdmsg')?.textContent?.trim(),
        role: document.querySelector('#tdmsg')?.getAttribute('role'),
        warn: document.querySelector('#tdmsg')?.classList.contains('warn-text'),
        focus: document.activeElement?.id,
        puts: 0,
      }));
      check(/Enter a tag/i.test(emptySaid.msg || '') && emptySaid.role === 'alert' && emptySaid.warn && emptySaid.focus === 'tdinput', `${cfg.tag}: empty tag submit warns as alert and keeps focus on #tdinput (${JSON.stringify(emptySaid)})`);
      await page.fill('#tdinput', '#');
      await page.keyboard.press('Enter');
      const hashSaid = await page.evaluate(() => document.querySelector('#tdmsg')?.textContent?.trim() || '');
      check(/Enter a tag/i.test(hashSaid), `${cfg.tag}: "#" submit warns Enter a tag (${hashSaid})`);
      await page.fill('#tdinput', '');

      // Slow PUT /tags: no disabled focus-drop, user moving to #tdclose is respected
      let relPut; putGate = new Promise((res) => { relPut = res; });
      await page.fill('#tdinput', 'warm');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('#tdadd')?.getAttribute('aria-disabled') === 'true');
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
      await page.waitForFunction(() => document.querySelector('[data-tdrm="ambient"]')?.getAttribute('aria-disabled') === 'true');
      const midDelFocus = await page.evaluate(() => ({
        rm: document.activeElement?.dataset?.tdrm,
        dis: document.activeElement?.disabled,
        ad: document.activeElement?.getAttribute('aria-disabled'),
      }));
      check(midDelFocus.rm === 'ambient' && midDelFocus.dis === false && midDelFocus.ad === 'true', `${cfg.tag}: in-flight DELETE keeps focus on [data-tdrm="ambient"] with aria-disabled (${JSON.stringify(midDelFocus)})`);
      relDel(); delGate = null;
      await page.waitForFunction(() => /delete refused/.test(document.querySelector('#tdmsg')?.textContent || ''));
      const failDelMsg = await page.evaluate(() => ({ role: document.querySelector('#tdmsg')?.getAttribute('role'), warn: document.querySelector('#tdmsg')?.classList.contains('warn-text') }));
      check(failDelMsg.role === 'alert' && failDelMsg.warn, `${cfg.tag}: failed DELETE marks #tdmsg as alert + warn-text (${JSON.stringify(failDelMsg)})`);
      const failDelFocus = await page.evaluate(() => ({ rm: document.activeElement?.dataset?.tdrm, ad: document.activeElement?.getAttribute('aria-disabled') }));
      check(failDelFocus.rm === 'ambient' && failDelFocus.ad === null, `${cfg.tag}: failed DELETE keeps focus on [data-tdrm="ambient"] with aria-disabled cleared (${JSON.stringify(failDelFocus)})`);

      delStatus = 200;
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('[data-tdrm="ambient"]'));
      const nextDelFocus = await page.evaluate(() => document.activeElement?.dataset?.tdrm);
      const clearedMsg = await page.evaluate(() => ({ text: document.querySelector('#tdmsg')?.textContent, role: document.querySelector('#tdmsg')?.getAttribute('role'), warn: document.querySelector('#tdmsg')?.classList.contains('warn-text') }));
      check(clearedMsg.text === '' && clearedMsg.role === 'status' && !clearedMsg.warn, `${cfg.tag}: the refusal's words and alert styling go once the tag is removed (${JSON.stringify(clearedMsg)})`);
      check(nextDelFocus === 'acid', `${cfg.tag}: successful DELETE moves focus to next [data-tdrm="acid"] (${nextDelFocus})`);

      // Moving focus to a suggestion chip inside the dialog during slow delete -> not stolen by nextFocus
      let relMoved; delGate = new Promise((res) => { relMoved = res; });
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-tdrm="acid"]')?.getAttribute('aria-disabled') === 'true');
      await page.focus('[data-tsugg="night"]');
      let letSg; sg = new Promise((res) => { letSg = res; });
      const askedForNight = suggAsked;
      relMoved(); delGate = null;
      await page.waitForFunction(() => !document.querySelector('[data-tdrm="acid"]'));
      const movedSuggFocus = await page.evaluate(() => document.activeElement?.dataset?.tsugg);
      check(movedSuggFocus === 'night', `${cfg.tag}: moving focus to [data-tsugg="night"] during slow DELETE is not stolen (${movedSuggFocus})`);
      for (let k = 0; k < 100 && suggAsked === askedForNight; k++) await sleep(50);
      if (suggAsked === askedForNight) throw new Error(`${cfg.tag}: /tags/suggestions was not requested after DELETE`);

      // A suggestion pressed while /tags/suggestions arrives mid-flight keeps its busy mark & focus, drops a second Enter, and respects focus moved above
      let relNight; putGate = new Promise((res) => { relNight = res; });
      puts = 0;
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-tsugg="night"]')?.getAttribute('aria-disabled') === 'true');
      await page.evaluate(() => { document.querySelector('[data-tsugg="night"]').dataset.before = '1'; });
      letSg(); sg = null;
      await page.waitForFunction(() => { const b = document.querySelector('[data-tsugg="night"]'); return !!b && !b.dataset.before; });
      const nightAfterSugg = await page.evaluate(() => {
        const b = document.querySelector('[data-tsugg="night"]');
        return { ad: b?.getAttribute('aria-disabled'), ab: b?.getAttribute('aria-busy'), busy: !!b?.classList.contains('is-busy'), on: document.activeElement === b };
      });
      check(nightAfterSugg.ad === 'true' && nightAfterSugg.ab === 'true' && nightAfterSugg.busy && nightAfterSugg.on, `${cfg.tag}: [data-tsugg="night"] keeps busy mark and focus across /tags/suggestions redraw (${JSON.stringify(nightAfterSugg)})`);
      await page.screenshot({ path: path.join(SHOTS, `${cfg.tag}-tagdlg-sugg-busy.png`) });
      await page.evaluate(() => {
        window.__secondPrevented = null;
        document.querySelector('[data-tsugg="night"]')?.addEventListener('click', (e) => { window.__secondPrevented = e.defaultPrevented; }, { once: true });
      });
      await page.keyboard.press('Enter');
      await sleep(100);
      const nightSecondPrevented = await page.evaluate(() => window.__secondPrevented);
      check(puts === 1 && nightSecondPrevented === true, `${cfg.tag}: second Enter on redrawn [data-tsugg="night"] is cancelled and sends nothing (puts=${puts}, prevented=${nightSecondPrevented})`);
      await page.focus('[data-tdrm="warm"]');
      relNight(); putGate = null;
      await page.waitForSelector('.tagdialog [data-tdopen="night"]');
      const movedTagFocus = await page.evaluate(() => document.activeElement?.dataset?.tdrm);
      check(movedTagFocus === 'warm', `${cfg.tag}: moving to a tag while a suggestion is saved is not stolen (${movedTagFocus})`);

      // Remove a tag while /tags/suggestions arrives mid-flight: [data-tdrm] keeps its busy mark & focus, drops a second Enter, and respects focus moved to #tdinput
      let letSg2; sg = new Promise((res) => { letSg2 = res; });
      const askedForWarm = suggAsked;
      await page.focus('[data-tdrm="night"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('[data-tdrm="night"]'));
      for (let k = 0; k < 100 && suggAsked === askedForWarm; k++) await sleep(50);
      if (suggAsked === askedForWarm) throw new Error(`${cfg.tag}: /tags/suggestions was not requested after removing night`);
      let relLast; delGate = new Promise((res) => { relLast = res; });
      dels = 0;
      await page.focus('[data-tdrm="warm"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-tdrm="warm"]')?.getAttribute('aria-disabled') === 'true');
      await page.evaluate(() => { document.querySelector('[data-tdrm="warm"]').dataset.before = '1'; });
      letSg2(); sg = null;
      await page.waitForFunction(() => { const b = document.querySelector('[data-tdrm="warm"]'); return !!b && !b.dataset.before; });
      const warmAfterSugg = await page.evaluate(() => {
        const b = document.querySelector('[data-tdrm="warm"]');
        return { ad: b?.getAttribute('aria-disabled'), ab: b?.getAttribute('aria-busy'), busy: !!b?.classList.contains('is-busy'), on: document.activeElement === b };
      });
      check(warmAfterSugg.ad === 'true' && warmAfterSugg.ab === 'true' && warmAfterSugg.busy && warmAfterSugg.on, `${cfg.tag}: [data-tdrm="warm"] keeps busy mark and focus across /tags/suggestions redraw (${JSON.stringify(warmAfterSugg)})`);
      await page.evaluate(() => {
        window.__secondPrevented = null;
        document.querySelector('[data-tdrm="warm"]')?.addEventListener('click', (e) => { window.__secondPrevented = e.defaultPrevented; }, { once: true });
      });
      await page.keyboard.press('Enter');
      await sleep(100);
      const warmSecondPrevented = await page.evaluate(() => window.__secondPrevented);
      check(dels === 1 && warmSecondPrevented === true, `${cfg.tag}: second Enter on redrawn [data-tdrm="warm"] is cancelled and sends nothing (dels=${dels}, prevented=${warmSecondPrevented})`);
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
      const redrawn = async (go) => { // (the page drawn anew: the old list is gone)
        await page.evaluate(() => { document.querySelector('#yourtags').dataset.before = '1'; }); await go();
        await page.waitForFunction(() => { const l = document.querySelector('#yourtags'); return !!l && !l.dataset.before; });
        await sleep(80);
      };
      await redrawn(async () => { await page.focus('#ytagain'); await page.keyboard.press('Enter'); });
      const againFocus = await page.evaluate(() => document.activeElement?.id);
      check(againFocus === 'ytagain', `${cfg.tag}: Look again (#ytagain) keeps focus on #ytagain (${againFocus})`);

      // Typed in the filter while Look again is on its way: the words and the cursor's place stay
      let relTags; tagsGate = new Promise((res) => { relTags = res; }); const askedBefore = tagsAsked;
      await redrawn(async () => {
        await page.focus('#ytagain'); await page.keyboard.press('Enter');
        for (let k = 0; k < 100 && tagsAsked === askedBefore; k++) await sleep(50);
        await page.focus('#filter'); await page.keyboard.type('amb');
        relTags(); tagsGate = null;
      });
      const typedOn = await page.evaluate(() => ({ val: document.querySelector('#filter')?.value, on: document.activeElement?.id, rows: document.querySelectorAll('[data-ytrow]').length }));
      check(typedOn.val === 'amb' && typedOn.on === 'filter' && typedOn.rows === 1, `${cfg.tag}: what is typed in #filter while Look again waits stays, with the focus (${JSON.stringify(typedOn)})`);

      // Filter Escape clears the text and leaves the box, as every page's filter does (clearOnEsc)
      await page.keyboard.press('Escape');
      const escFilter = await page.evaluate(() => ({ val: document.querySelector('#filter')?.value, on: document.activeElement?.id, rows: document.querySelectorAll('[data-ytrow]').length }));
      check(escFilter.val === '' && escFilter.on !== 'filter' && escFilter.rows > 1, `${cfg.tag}: #filter Escape clears it and shows every tag (${JSON.stringify(escFilter)})`);

      if (cfg.mobile) {
        const tagTargets = await page.evaluate(() => {
          const hit = (el) => {
            const r = el.getBoundingClientRect();
            const ps = getComputedStyle(el, '::before');
            let top = r.top, bottom = r.bottom, left = r.left, right = r.right;
            if (ps && ps.content && ps.content !== 'none' && ps.position === 'absolute') {
              const pt = parseFloat(ps.top), pb = parseFloat(ps.bottom), pl = parseFloat(ps.left), pr = parseFloat(ps.right);
              if (!Number.isNaN(pt) && !Number.isNaN(pb)) { top += pt; bottom -= pb; }
              if (!Number.isNaN(pl) && !Number.isNaN(pr)) { left += pl; right -= pr; }
            }
            return { top, bottom, left, right, w: right - left, h: bottom - top };
          };
          const row = document.querySelector('.yourtag-row');
          const rr = row.getBoundingClientRect();
          const open = row.querySelector('.yourtag-open').getBoundingClientRect();
          const ren = hit(row.querySelector('[data-ytrename]'));
          const rem = hit(row.querySelector('[data-ytdel]'));
          return {
            renW: Math.round(ren.w * 10) / 10,
            renH: Math.round(ren.h * 10) / 10,
            remW: Math.round(rem.w * 10) / 10,
            remH: Math.round(rem.h * 10) / 10,
            gapX: Math.round((rem.left - ren.right) * 10) / 10,
            clearOpenY: Math.round((Math.min(ren.top, rem.top) - open.bottom) * 10) / 10,
            insideRowBot: Math.max(ren.bottom, rem.bottom) <= rr.bottom + 0.5,
          };
        });
        check(
          tagTargets.renW >= 44 && tagTargets.renH >= 44 && tagTargets.remW >= 44 && tagTargets.remH >= 44
            && tagTargets.gapX >= 7.5 && tagTargets.clearOpenY >= 7.5 && tagTargets.insideRowBot,
          `${cfg.tag}: Your tags Rename/Remove reach >= 44 px without overlapping each other or adjacent rows (${JSON.stringify(tagTargets)})`,
        );
      }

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
      mergeStatus = 500; userTags = userTags.filter((t) => t.label !== 'deep'); // (gone meanwhile: the list read again shows it)
      await page.evaluate(() => { document.querySelector('#yourtags').dataset.before = '1'; });
      await page.check('[data-ytpick="acid"]');
      await page.check('[data-ytpick="chill"]');
      await page.focus('#ytmerge');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] .input');
      await page.fill('dialog[open] .input', 'merged');
      await page.click('dialog[open] .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]') && /merge refused/.test(document.querySelector('#toast')?.textContent || ''));
      // (the tags are read again: the node may have done some of it)
      await page.waitForFunction(() => !document.querySelector('#yourtags')?.dataset.before && !document.querySelector('[data-ytopen="deep"]'));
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

      // Look again pressed while a Rename is saved: no second change beside it, and the new name shows once it is
      const heldTags = () => { let go; tagsGate = new Promise((res) => { go = res; }); return () => { tagsGate = null; go(); }; };
      let relRen; renGate = new Promise((res) => { relRen = res; });
      await page.click('[data-ytrename="electro-2"]');
      await page.fill('dialog[open] .input', 'electro-3');
      await page.click('dialog[open] .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      await redrawn(() => page.click('#ytagain'));
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click('[data-ytdel="trance"]');
      const second = await page.waitForFunction(() => { const d = document.querySelector('dialog[open]'); const t = document.querySelector('#toast')?.textContent || ''; return (d || /still being saved/.test(t)) && { dialog: !!d, said: t }; }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(!second.dialog, `${cfg.tag}: one change of the tags at a time, also after Look again (${JSON.stringify(second)})`);
      if (second.dialog) await page.keyboard.press('Escape');
      renGate = null; relRen();
      const renShown = await page.waitForSelector('[data-ytrename="electro-3"]', { timeout: 5000 }).then(() => true, () => false);
      check(renShown, `${cfg.tag}: a Rename saved after Look again shows`);

      // A Remove confirmed after the page was drawn again under its dialog: the list is read again
      userTags.push({ id: 'late', uri: fx.SONG, label: 'late', created_at: 1, synced_at: 1 }); await redrawn(() => page.click('#ytagain'));
      const letTags = heldTags(); const asked2 = tagsAsked;
      await page.click('#ytagain'); for (let k = 0; k < 100 && tagsAsked === asked2; k++) await sleep(50);
      await page.click('[data-ytdel="late"]'); await page.waitForSelector('dialog[open] .btn.danger');
      await page.evaluate(() => { document.querySelector('#yourtags').dataset.before = '1'; }); letTags();
      await page.waitForFunction(() => !document.querySelector('#yourtags').dataset.before);
      await page.click('dialog[open] .btn.danger');
      const lateGone = await page.waitForFunction(() => !document.querySelector('[data-ytdel="late"]'), null, { timeout: 5000 }).then(() => true, () => false);
      check(lateGone && !userTags.some((t) => t.label === 'late'), `${cfg.tag}: a tag removed after the page was drawn again under the dialog leaves the list`);

      // Keyboard Remove moves focus to next tag, then page h2 when last tag removed
      const beside = await page.evaluate(() => { const all = [...document.querySelectorAll('[data-ytdel]')].map((b) => b.dataset.ytdel); const i = all.indexOf('trance'); return i > 1 ? all[i + 1] || all[i - 1] : ''; }); // (not the first tag, where a lost focus would go)
      await page.focus('[data-ytdel="trance"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] .btn.danger');
      await page.click('dialog[open] .btn.danger');
      await page.waitForFunction(() => !document.querySelector('[data-ytdel="trance"]'));
      const afterDelOne = await page.evaluate(() => document.activeElement?.dataset?.ytdel);
      check(!!beside && afterDelOne === beside, `${cfg.tag}: keyboard Remove moves focus to the tag beside it (${afterDelOne}, want ${beside})`);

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
      userTags = [
        { id: 'q1', uri: fx.SONG, label: 'dub', created_at: 1, synced_at: 1 },
        { id: 'q2', uri: fx.SONG2, label: 'dub', created_at: 2, synced_at: 2 },
        { id: 'q3', uri: fx.SONG, label: 'chill', created_at: 3, synced_at: 3 },
        { id: 'q4', uri: fx.SONG, label: 'ambient', created_at: 4, synced_at: 4 },
        { id: 'q5', uri: fx.SONG, label: 'progressiveelectroni', created_at: 5, synced_at: 5 },
        { id: 'q-pend', uri: 'track:99', label: 'warehouse', created_at: 6, pending: true },
      ];
      smartTagQueries.length = 0;
      await fx.go(page, '/smart/s2');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smtagq');
      const smHint = await page.evaluate(() => document.querySelector('#smtagq')?.getAttribute('enterkeyhint'));
      check(smHint === 'done', `${cfg.tag}: #smtagq has enterkeyhint="done" (${smHint})`);

      // One-tap quick-pick tags from GET /tags?include_pending=1 in #smtagmine (including pending tags on unmatched songs)
      await page.waitForSelector('#smtagmine [data-smtagquick]', { timeout: 5000 });
      const quickInit = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('#smtagmine [data-smtagquick]')];
        return {
          labels: btns.map((b) => b.dataset.smtagquick),
          heights: btns.map((b) => Math.round(b.getBoundingClientRect().height)),
          hitCount: document.querySelectorAll('#smtaghits [data-smtagpick]').length,
        };
      });
      check(
        smartTagQueries.includes('?include_pending=1')
        && quickInit.labels.join(',') === 'dub,chill,progressiveelectroni,warehouse'
        && quickInit.hitCount === 0
        && (!cfg.mobile || quickInit.heights.every((h) => h >= 44)),
        `${cfg.tag}: #smtagmine requests /tags?include_pending=1 and shows unused + pending own tags sorted by frequency with >= 44px phone targets (${JSON.stringify({ smartTagQueries, ...quickInit })})`,
      );

      // Typing hides #smtagmine; clearing restores it
      await page.fill('#smtagq', 'ch');
      const hiddenWhileTyping = await page.evaluate(() => document.querySelectorAll('#smtagmine [data-smtagquick]').length);
      await page.fill('#smtagq', '');
      await page.waitForSelector('#smtagmine [data-smtagquick]', { timeout: 5000 });
      const restoredOnClear = await page.evaluate(() => document.querySelectorAll('#smtagmine [data-smtagquick]').length);
      check(hiddenWhileTyping === 0 && restoredOnClear === 4, `${cfg.tag}: #smtagmine hides while typing and reappears when cleared (${hiddenWhileTyping} -> ${restoredOnClear})`);

      // Tapping/activating #smtagmine chip adds tag in 1 tap, keeps remaining chips, and preserves phone touch vs keyboard focus
      if (cfg.mobile) {
        await page.locator('#smtagmine [data-smtagquick="dub"]').tap();
      } else {
        await page.focus('#smtagmine [data-smtagquick="dub"]');
        await page.keyboard.press('Enter');
      }
      await page.waitForSelector('[data-smtagrm="1"]', { timeout: 5000 });
      const afterQuickPick = await page.evaluate(() => ({
        tags: [...document.querySelectorAll('#smtags .ptag-l')].map((el) => el.textContent.trim()),
        remaining: [...document.querySelectorAll('#smtagmine [data-smtagquick]')].map((b) => b.dataset.smtagquick),
        activeAttr: document.activeElement?.getAttribute('data-smtagquick') || document.activeElement?.getAttribute('aria-label') || '',
      }));
      check(
        afterQuickPick.tags.includes('dub')
        && afterQuickPick.remaining.join(',') === 'chill,progressiveelectroni,warehouse'
        && (cfg.mobile ? afterQuickPick.activeAttr === 'Remove dub' : afterQuickPick.activeAttr === 'chill'),
        `${cfg.tag}: one-tap quick tag adds tag, updates remaining chips, and focuses ${cfg.mobile ? 'Remove chip (no keyboard popup)' : 'next quick chip'} (${JSON.stringify(afterQuickPick)})`,
      );
      // Remove 'dub' back before the existing scroll/limit checks
      await page.click('[data-smtagrm="1"]');
      await page.waitForSelector('#smtagmine [data-smtagquick="dub"]', { timeout: 5000 });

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
      const over = () => page.waitForFunction(() => /Up to 3 tags/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false);
      const noToast = () => page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      let smartSent = 0; page.on('request', (r) => { if (/^(PUT|POST)$/.test(r.method()) && /\/v1\/smart(\/s2)?$/.test(new URL(r.url()).pathname)) smartSent++; });
      await page.selectOption('#smtagmatch', 'all');
      check(await over(), `${cfg.tag}: matching all with 5 tags says the limit at once`);
      // Save with the tag box empty: the limit again, nothing sent
      await noToast(); await page.click('#smsave');
      const emptyOver = { said: await over(), on: await page.evaluate(() => document.activeElement?.id), sent: smartSent };
      check(emptyOver.said && emptyOver.on === 'smtagq' && emptyOver.sent === 0, `${cfg.tag}: Save with too many tags says so and sends nothing (${JSON.stringify(emptyOver)})`);
      // Save with one more tag typed
      await page.fill('#smtagq', 'five'); await noToast(); await page.click('#smsave');
      const typedOver = { said: await over(), on: await page.evaluate(() => document.activeElement?.id), val: await page.inputValue('#smtagq'), sent: smartSent };
      check(typedOver.said && typedOver.on === 'smtagq' && typedOver.val === 'five' && typedOver.sent === 0, `${cfg.tag}: #smsave on tag limit puts focus back on #smtagq (${JSON.stringify(typedOver)})`);

      // Removing last tag in smart-edit preserves unrelated draft in #smtagq
      await page.fill('#smtagq', 'draft-tag');
      for (const _ of [1, 2, 3, 4, 5]) await page.locator('[data-smtagrm]').first().click();
      const keptDraft = await page.evaluate(() => ({ val: document.querySelector('#smtagq')?.value, on: document.activeElement?.id }));
      check(keptDraft.val === 'draft-tag' && keptDraft.on === 'smtagq', `${cfg.tag}: removing last tag keeps unrelated #smtagq draft (${JSON.stringify(keptDraft)})`);

      // Over-limit quick pick (reach=following + match=all => max 3): clicking #smtagmine chip shows toast and keeps focus on chip
      await page.fill('#smtagq', '');
      await page.fill('#smtagq', 'one,two,three');
      await page.press('#smtagq', 'Enter');
      await page.waitForSelector('#smtagmine [data-smtagquick="dub"]', { timeout: 5000 });
      await noToast();
      if (cfg.mobile) await page.locator('#smtagmine [data-smtagquick="dub"]').tap();
      else { await page.focus('#smtagmine [data-smtagquick="dub"]'); await page.keyboard.press('Enter'); }
      const quickOver = await over();
      const quickOverAt = await page.evaluate(() => document.activeElement?.dataset?.smtagquick || '');
      check(quickOver && quickOverAt === 'dub', `${cfg.tag}: over-limit quick tag stays unadded and keeps focus on chip (${quickOver}, ${quickOverAt})`);

      // 4. Select return focus, on a genre's songs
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

    // 5. 320px + 200% text zoom: #smtagmine wraps long tags cleanly inside #main without horizontal overflow
    {
      const zoomTags = [
        { id: 'z1', uri: fx.SONG, label: 'progressiveelectroni', created_at: 1, synced_at: 1 },
        { id: 'z2', uri: fx.SONG2, label: 'dub', created_at: 2, synced_at: 2 },
      ];
      const { context, page, state } = await fx.create(browser, 320, {
        mobile: true,
        fixtures: {
          '/pubky': { body: { user: PK2, sync: { running: false } } },
          '/tags': { body: { homeserver: { connected: true, lost: false, stale: false, pending: 0 }, tags: zoomTags } },
        },
      });
      await page.setViewportSize({ width: 320, height: 568 });
      await fx.go(page, '/playlists');
      await page.waitForSelector('#smartnew');
      await page.click('#smartnew');
      await page.waitForSelector('#smtagmine [data-smtagquick="progressiveelectroni"]', { timeout: 5000 });
      await page.addStyleTag({ content: 'html { -webkit-text-size-adjust: 200%; text-size-adjust: 200%; }' });
      await page.waitForTimeout(200);
      const zFit = await page.evaluate(() => {
        const m = document.querySelector('#main');
        const chips = [...document.querySelectorAll('#smtagmine [data-smtagquick]')];
        return {
          docSw: document.documentElement.scrollWidth,
          iw: innerWidth,
          msw: m.scrollWidth,
          mcw: m.clientWidth,
          minH: Math.min(...chips.map((c) => Math.round(c.getBoundingClientRect().height))),
          maxRight: Math.max(...chips.map((c) => Math.round(c.getBoundingClientRect().right))),
        };
      });
      check(
        zFit.docSw <= zFit.iw && zFit.msw <= zFit.mcw && zFit.minH >= 44 && zFit.maxRight <= zFit.iw && state.errors.length === 0,
        `320-zoom200: #smtagmine wraps long tag cleanly without horizontal overflow (${JSON.stringify(zFit)})`,
      );
      await page.screenshot({ path: path.join(SHOTS, 'smart-quick-tags-320-zoom200.png') });
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
