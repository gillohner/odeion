// Hero tags, review notes, and Add to collection dialog keyboard/focus continuity:
//   * item page hero tags: adding a tag via + returns focus to +, removing a tag via × moves focus
//     to the next × (or + when none left), moving a tag keeps focus in the source group (next move,
//     else × / +), IME Enter (keyCode 229) is ignored, a failed add after a page redraw that
//     disconnected the input restores both the typed draft and focus (unless the user moved focus
//     elsewhere meanwhile), and acting elsewhere while a tag request is in flight is not overridden;
//   * item page My rating notes: saving notes with the keyboard returns focus to #notesbtn;
//   * Add to collection dialog: Enter in #ppq submits directly when 0 collections exist (or typed
//     name matches 0 existing collections -> New collection) or when typed filter narrows to 1
//     collection; empty/multi-match Enter moves focus to the list; ArrowDown/ArrowUp move between
//     #ppq and #pplist; unread + empty Enter focuses Try again.
// Real candidate assets on the fixture origin (tools/ui-fixture.js); at 1280, 768 and 360 px.
//   node tools/ui-hero-tags-picker-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'hero-tags-picker-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const gate = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const LINK = 'https://tidal.com/track/123456';
const tidalSong = () => ({
  kind: 'song', id: 'tidal-123', title: 'Journey Through Time', section: 'tracks',
  source: 'TIDAL', source_id: 'tidal', target: { uri: LINK }, uri: SONG, song_uri: SONG, link: LINK,
  songs: [{ title: 'Journey Through Time', artist: 'Sefa', uri: LINK, track_id: null, id: 'tidal-123' }],
  albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [],
  artist: { id: 'lib-11', name: 'Sefa' }, year: 2023,
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 360]) {
      const mobile = width < 600;
      const at = `${width}px`;
      let own = {
        [SONG]: [{ label: 'alpha', synced: true }, { label: 'beta', synced: true }, { label: 'delta', synced: true }],
        [LINK]: [{ label: 'cut1', synced: true }, { label: 'cut2', synced: true }],
      };
      let pubStatus = 200; let pubGate = null; let pubAsks = []; let pubTags = [['gamma', 4]]; let putGate = null; let putStatus = 200; let delGate = null; let delStatus = 200; let itemStatus = 200; let itemGates = []; let itemGateHits = 0; let puts = 0; let dels = 0;
      let curReview = null; let plsStatus = 200; let pls = [];
      const created = []; const added = [];
      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        tracks: [{ ...fx.track }],
        collections: pls,
        fixtures: {
          '/profiles': { body: [{ id: 'pk1', name: 'Alice', known: true, following: true }] },
        },
      });
      await context.route(/\/v1\/item\/song\/tidal-123(\?|$)/, async (r) => {
        const g = itemGates.shift();
        if (g) { itemGateHits++; await g.p; }
        if (itemStatus !== 200) return r.fulfill({ status: itemStatus, json: { error: 'node busy' } });
        return r.fulfill({ json: tidalSong() });
      });
      await context.route('**/v1/tags*', async (r) => {
        const req = r.request(); const m = req.method(); const q = Object.fromEntries(new URL(req.url()).searchParams);
        const k = q.uri || (m === 'PUT' ? req.postDataJSON().uri : q.track_id ? `track:${q.track_id}` : '');
        if (m === 'PUT') {
          puts++;
          if (putGate) await putGate.p;
          if (putStatus !== 200) return r.fulfill({ status: putStatus, json: { error: 'homeserver busy' } });
          const b = req.postDataJSON();
          own[b.uri] = [...(own[b.uri] || []).filter((t) => t.label !== b.label), { label: b.label, synced: false }];
          return r.fulfill({ json: { uri: b.uri, tags: own[b.uri] } });
        }
        if (m === 'DELETE') {
          dels++;
          if (delGate) await delGate.p;
          if (delStatus !== 200) return r.fulfill({ status: delStatus, json: { error: 'homeserver busy' } });
          own[k] = (own[k] || []).filter((t) => t.label !== q.label);
          return r.fulfill({ json: { uri: k, tags: own[k] } });
        }
        if (!k) return r.fulfill({ json: { tags: Object.entries(own).flatMap(([u, ts]) => ts.map((t) => ({ uri: u, ...t }))) } });
        return r.fulfill({ json: { uri: k, tags: own[k] || [] } });
      });
      await context.route('**/v1/discover/uri*', async (r) => {
        const u = new URL(r.request().url()).searchParams.get('uri');
        pubAsks.push(u);
        if (pubGate) await pubGate.p;
        if (pubStatus !== 200) return r.fulfill({ status: pubStatus, json: { error: 'nexus 502' } });
        return r.fulfill({ json: { uri: u, indexed: true, tags: pubTags, faces: pubTags.some(([l]) => l === 'gamma') ? { gamma: ['pk1'] } : {} } });
      });
      await context.route('**/v1/reviews*', async (r) => {
        const m = r.request().method();
        if (m === 'GET') return r.fulfill({ json: { reviews: curReview ? [curReview] : [] } });
        if (m === 'PUT') { curReview = r.request().postDataJSON(); return r.fulfill({ json: curReview }); }
        if (m === 'DELETE') { curReview = null; return r.fulfill({ json: {} }); }
        return r.fallback();
      });
      await context.route(/\/v1\/playlists(\/|$)/, async (r) => {
        const req = r.request(); const url = new URL(req.url()).pathname; const m = req.method();
        if (m === 'GET' && url === '/v1/playlists') {
          if (plsStatus !== 200) return r.fulfill({ status: plsStatus, json: { error: 'collections offline' } });
          return r.fulfill({ json: pls });
        }
        if (m === 'POST' && url === '/v1/playlists') {
          const b = req.postDataJSON(); created.push(b.name);
          const s = { id: `c${pls.length + 1}`, name: b.name, items: 1, covers: [], updated_at: Date.now() + pls.length * 1000 };
          pls.push(s);
          return r.fulfill({ json: { summary: s } });
        }
        if (m === 'POST' && /\/v1\/playlists\/[^/]+\/items$/.test(url)) {
          const id = url.split('/')[3]; added.push(id);
          return r.fulfill({ json: { ok: true } });
        }
        return r.fallback();
      });

      const active = () => page.evaluate(() => {
        const a = document.activeElement;
        if (!a || a === document.body) return 'BODY';
        return {
          tag: a.tagName, id: a.id || null,
          plus: a.dataset.htagPlus || null, del: a.dataset.htagDel || null, move: a.dataset.htagMove || null,
          label: a.dataset.label || null, ppi: a.dataset.ppi || null, ppnew: a.hasAttribute('data-ppnew'),
          ppretry: a.hasAttribute('data-ppretry'), add: a.dataset.htagAdd || null,
        };
      });
      const expandAll = async () => {
        const more = page.locator('#htags [data-htag-more]:visible');
        for (let i = 0; i < 4 && await more.count(); i++) await more.first().click();
      };

      // 1. Hero tags: Add via + -> Enter, IME guard, Delete -> next × -> +, Move -> next move
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector('#htags [data-htag-plus="song"]');
      await page.focus('#htags [data-htag-plus="song"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('input[data-htag-add="song"]');
      await page.fill('input[data-htag-add="song"]', 'melodic');
      // IME composition Enter (keyCode 229) must not submit
      // (a sent one disables the input at once)
      const typing = await page.evaluate(() => {
        const inp = document.querySelector('input[data-htag-add="song"]');
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
        return inp.isConnected && !inp.disabled && !inp.readOnly;
      });
      await page.waitForTimeout(150);
      check(typing && puts === 0, `${at}: hero add ignores IME Enter (keyCode 229) (${puts} sent)`);

      await page.keyboard.press('Enter');
      await page.waitForSelector('#htags [data-htag-del="song"][data-label="melodic"]', { state: 'attached' });
      await page.waitForFunction(() => document.activeElement?.dataset?.htagPlus === 'song', null, { timeout: 3000 }).catch(() => {});
      let a = await active();
      check(a !== 'BODY' && a.plus === 'song', `${at}: hero add keeps focus on group + (${JSON.stringify(a)})`);

      // Expand any folded rows on narrow widths before testing individual ×/move buttons
      await expandAll();

      // Delete the second of four tags with Enter held down -> focus moves to the × that took its place,
      // and the held key's repeats don't press that one
      const xs = () => page.evaluate(() => [...document.querySelectorAll('#htags [data-htag-del="song"]')].filter((b) => b.getClientRects().length).map((b) => b.dataset.label));
      const before = await xs(); const gone = before[1];
      await page.focus(`#htags [data-htag-del="song"][data-label="${gone}"]`);
      delGate = gate();
      await page.keyboard.down('Enter');
      // (a repeat while the answer is on its way isn't the person going elsewhere)
      await page.keyboard.down('Enter');
      delGate.go(); delGate = null;
      await page.waitForFunction((l) => !document.querySelector(`#htags [data-htag-del="song"][data-label="${l}"]`), gone);
      await page.waitForFunction(() => document.activeElement?.dataset?.htagDel === 'song', null, { timeout: 3000 }).catch(() => {});
      a = await active(); const rest = await xs();
      check(before.length === 4 && a !== 'BODY' && a.del === 'song' && a.label === rest[Math.min(1, rest.length - 1)] && (width !== 1280 || rest.length === 3), `${at}: hero delete moves focus to the × that took its place (${before} -> ${rest}: ${JSON.stringify(a)})`);
      await page.keyboard.down('Enter'); await page.keyboard.down('Enter');
      await page.waitForTimeout(150);
      await page.keyboard.up('Enter');
      check(dels === 1 && own[SONG].length === 3, `${at}: Enter held on × removes one tag (${dels} removed)`);

      // Delete remaining tags in song group -> focus falls onto group +
      for (const lbl of own[SONG].map((t) => t.label)) {
        await expandAll();
        await page.focus(`#htags [data-htag-del="song"][data-label="${lbl}"]`);
        await page.keyboard.press('Enter');
        await page.waitForFunction((l) => !document.querySelector(`#htags [data-htag-del="song"][data-label="${l}"]`), lbl);
      }
      await page.waitForFunction(() => document.activeElement?.dataset?.htagPlus === 'song', null, { timeout: 3000 }).catch(() => {});
      a = await active();
      check(a !== 'BODY' && a.plus === 'song', `${at}: deleting last tag moves focus to group + (${JSON.stringify(a)})`);

      // Move first link tag -> focus moves to remaining link move button
      await page.focus('#htags [data-htag-move="link"][data-label="cut1"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !!document.querySelector('#htags [data-htag-del="song"][data-label="cut1"]'));
      await page.waitForFunction(() => document.activeElement?.dataset?.htagMove === 'link', null, { timeout: 3000 }).catch(() => {});
      a = await active();
      check(a !== 'BODY' && a.move === 'link' && a.label === 'cut2', `${at}: hero move advances focus to next move in source group (${JSON.stringify(a)})`);

      // User activity guard during DELETE: clicking non-focusable shell/brand area (focusing BODY so
      // lostFocus() is true, with pointerdown setting acted=true) while DELETE waits must not steal
      // focus onto + when delete settles
      delGate = gate();
      await page.focus('#htags [data-htag-del="link"][data-label="cut2"]');
      await page.keyboard.press('Enter');
      if (mobile) { const pb = await page.locator('footer.player').boundingBox(); await page.mouse.click(2, pb.y + 10); }
      else await page.locator('.sidebar .brand').click();
      a = await active();
      check(a === 'BODY', `${at}: clicking empty shell drops focus to BODY before delete settles (${JSON.stringify(a)})`);
      delGate.go(); delGate = null;
      await page.waitForFunction(() => !document.querySelector('#htags [data-htag-del="link"][data-label="cut2"]'));
      a = await active();
      check(a === 'BODY', `${at}: user clicking empty space during tag delete is respected (${JSON.stringify(a)})`);

      // Failed DELETE and failed move after disconnected #htags redraw restore focus to the redrawn button
      own[SONG] = [{ label: 'alpha', synced: true }];
      own[LINK] = [{ label: 'cut1', synced: true }];
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector('#htags [data-htag-del="song"][data-label="alpha"]');
      putGate = gate();
      await page.click('#htags [data-htag-plus="link"]');
      await page.fill('input[data-htag-add="link"]', 'cut3');
      await page.keyboard.press('Enter');
      delGate = gate(); delStatus = 500;
      await page.focus('#htags [data-htag-del="song"][data-label="alpha"]');
      await page.keyboard.press('Enter');
      await page.evaluate(() => { window.__oldDel = document.querySelector('#htags [data-htag-del="song"][data-label="alpha"]'); });
      putGate.go(); putGate = null;
      await page.waitForFunction(() => window.__oldDel && !window.__oldDel.isConnected && !!document.querySelector('#htags [data-htag-del="song"][data-label="alpha"]'), null, { timeout: 3000 });
      delGate.go(); delGate = null;
      await page.waitForFunction(() => document.activeElement?.dataset?.htagDel === 'song' && document.activeElement?.dataset?.label === 'alpha', null, { timeout: 3000 }).catch(() => {});
      a = await active();
      check(a !== 'BODY' && a.del === 'song' && a.label === 'alpha', `${at}: failed delete after disconnected redraw restores focus to redrawn × (${JSON.stringify(a)})`);
      delStatus = 200;

      await expandAll();
      delGate = gate();
      await page.click('#htags [data-htag-del="song"][data-label="alpha"]');
      putGate = gate(); putStatus = 500;
      await page.focus('#htags [data-htag-move="link"][data-label="cut1"]');
      await page.keyboard.press('Enter');
      await page.evaluate(() => { window.__oldMove = document.querySelector('#htags [data-htag-move="link"][data-label="cut1"]'); });
      delGate.go(); delGate = null;
      await page.waitForFunction(() => window.__oldMove && !window.__oldMove.isConnected && !!document.querySelector('#htags [data-htag-move="link"][data-label="cut1"]'), null, { timeout: 3000 });
      putGate.go(); putGate = null;
      await page.waitForFunction(() => document.activeElement?.dataset?.htagMove === 'link' && document.activeElement?.dataset?.label === 'cut1', null, { timeout: 3000 }).catch(() => {});
      a = await active();
      check(a !== 'BODY' && a.move === 'link' && a.label === 'cut1', `${at}: failed move after disconnected redraw restores focus to redrawn move (${JSON.stringify(a)})`);
      putStatus = 200;

      // The tag is removed, but the page can't be read again after it: the keyboard is on the page's Try again
      own[SONG] = [{ label: 'alpha', synced: true }];
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector('#htags [data-htag-del="song"][data-label="alpha"]');
      itemStatus = 500;
      await page.focus('#htags [data-htag-del="song"][data-label="alpha"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#main [data-failed] [data-retry]', { timeout: 5000 });
      const onRetry = await page.waitForFunction(() => document.activeElement?.matches('#main [data-failed] [data-retry]'), null, { timeout: 3000 }).then(() => true, () => false);
      check(onRetry, `${at}: a tag removed and the page not read again: the focus is on the page's Try again`);
      itemStatus = 200;

      // Overtaking redraw: a newer render() (e.g. rating saved) starts while tag delete's own render() is waiting ->
      // focus waits for the latest draw instead of being wiped when the second draw replaces #htags
      own[SONG] = [{ label: 'alpha', synced: true }, { label: 'beta', synced: true }];
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector('#htags [data-htag-del="song"][data-label="alpha"]');
      const g1 = gate(); const g2 = gate();
      const hits0 = itemGateHits;
      itemGates.push(g1, g2);
      await page.focus('#htags [data-htag-del="song"][data-label="alpha"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('#htags [data-htag-del="song"][data-label="alpha"]')?.disabled === true);
      const reads = async (n) => { for (let k = 0; k < 300 && itemGateHits < hits0 + n; k++) await page.waitForTimeout(20); check(itemGateHits >= hits0 + n, `${at}: overtaking redraw: page read ${n} of 2 is on its way (${itemGateHits - hits0})`); };
      await reads(1);
      await page.evaluate(() => document.querySelector('#stars [data-rate="8"]').click());
      await reads(2);
      g1.go();
      await page.waitForTimeout(80);
      g2.go();
      await page.waitForFunction(() => !document.querySelector('#htags [data-htag-del="song"][data-label="alpha"]'), null, { timeout: 3000 });
      await page.waitForFunction(() => document.activeElement?.dataset?.htagDel === 'song' && document.activeElement?.dataset?.label === 'beta', null, { timeout: 3000 }).catch(() => {});
      a = await active();
      check(a !== 'BODY' && a.del === 'song' && a.label === 'beta', `${at}: tag delete overtaken by newer redraw waits for latest draw to restore focus (${JSON.stringify(a)})`);

      // 2. Failed add after a full render() disconnects inp (e.g. an earlier in-flight delete lands
      //    while PUT /tags is waiting) restores draft & focus via heroDraftFocus
      own[LINK] = [{ label: 'cut1', synced: true }];
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector('#htags [data-htag-del="link"][data-label="cut1"]');
      delGate = gate();
      await page.click('#htags [data-htag-del="link"][data-label="cut1"]');
      putGate = gate(); putStatus = 500;
      await page.focus('#htags [data-htag-plus="song"]');
      await page.keyboard.press('Enter');
      await page.fill('input[data-htag-add="song"]', 'retryme');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('input[data-htag-add="song"]')?.readOnly);
      // Earlier DELETE completes and runs render(), replacing #htags so original inp is disconnected
      await page.evaluate(() => { window.__oldInp = document.querySelector('input[data-htag-add="song"]'); });
      delGate.go(); delGate = null;
      await page.waitForFunction(() => window.__oldInp && !window.__oldInp.isConnected && !document.querySelector('input[data-htag-add="song"]'), null, { timeout: 3000 });
      putGate.go(); putGate = null;
      await page.waitForFunction(() => document.querySelector('input[data-htag-add="song"]')?.readOnly === false, null, { timeout: 3000 }).catch(() => {});
      const draftCheck = await page.evaluate(() => {
        const inp = document.querySelector('input[data-htag-add="song"]');
        return { fresh: !!inp && inp !== window.__oldInp, val: inp ? inp.value : null, focused: !!inp && document.activeElement === inp };
      });
      check(draftCheck.fresh && draftCheck.val === 'retryme' && draftCheck.focused, `${at}: failed add after disconnected redraw keeps draft and focus (${JSON.stringify(draftCheck)})`);

      // 3. User clicking #notesbtn while PUT /tags fails is respected (tr.active() guard)
      // (Enter still held when the refusal comes doesn't send the tag again)
      putStatus = 500; const sentBefore = puts;
      await page.focus('input[data-htag-add="song"]');
      await page.keyboard.down('Enter');
      await page.waitForFunction(() => document.querySelector('input[data-htag-add="song"]')?.readOnly === false && document.activeElement?.dataset?.htagAdd === 'song', null, { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(100);
      await page.keyboard.down('Enter');
      await page.waitForTimeout(100);
      await page.keyboard.up('Enter');
      check(puts === sentBefore + 1, `${at}: Enter held in the tag box sends a refused tag once (${puts - sentBefore})`);
      putGate = gate(); putStatus = 500;
      await page.focus('input[data-htag-add="song"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('input[data-htag-add="song"]')?.readOnly);
      await page.click('#notesbtn');
      putGate.go(); putGate = null;
      await page.waitForFunction(() => document.querySelector('input[data-htag-add="song"]')?.readOnly === false, null, { timeout: 3000 }).catch(() => {});
      a = await active();
      check(a !== 'BODY' && a.id === 'notestext', `${at}: failed add respects user click on #notesbtn (${JSON.stringify(a)})`);
      await page.click('#notescancel');
      putStatus = 200;

      // 3b. Empty or #-only Enter in hero tag box warns "Enter a tag" and keeps focus without sending;
      //     a valid tag toasts "Tagged #<label>"
      const putsBeforeEmpty = puts;
      await page.focus('input[data-htag-add="song"]');
      await page.fill('input[data-htag-add="song"]', '   ');
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /Enter a tag/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 2000 }).catch(() => {});
      const emptyToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
      a = await active();
      check(/Enter a tag/.test(emptyToast) && puts === putsBeforeEmpty && a.add === 'song', `${at}: empty Enter in hero tag box warns and keeps focus (${emptyToast}, puts=${puts - putsBeforeEmpty}, ${JSON.stringify(a)})`);

      await page.fill('input[data-htag-add="song"]', '#');
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /Enter a tag/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 2000 }).catch(() => {});
      const hashToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
      a = await active();
      check(/Enter a tag/.test(hashToast) && puts === putsBeforeEmpty && a.add === 'song', `${at}: #-only Enter in hero tag box warns and keeps focus (${hashToast}, puts=${puts - putsBeforeEmpty}, ${JSON.stringify(a)})`);

      await page.fill('input[data-htag-add="song"]', 'ambient');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /Tagged #ambient/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      const tagToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
      check(/Tagged #ambient/.test(tagToast), `${at}: hero tag add toasts Tagged #ambient (${tagToast})`);
      await page.waitForSelector('#htags [data-htag-plus="song"]', { timeout: 3000 });

      // 3c. Duplicate suggestion chips (same label across groups, differing case): clicking one marks
      //     every matching chip busy and clicking/activating the duplicate joins the in-flight request;
      //     another chip stays free, and its press is saved too
      await page.route('**/v1/tags/suggestions*', (r) => r.fulfill({
        json: {
          mine: [],
          following: [{ label: 'house', by: ['pk1'] }, { label: 'techno', by: ['pk1'] }],
          genres: [{ label: 'House' }],
        },
      }));
      own[SONG] = [];
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector('#htags [data-htag-plus="song"]');
      await page.click('#htags [data-htag-plus="song"]');
      await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="House"]');
      putGate = gate();
      const putsBeforeDup = puts;
      await page.click('[data-htag-sugg="song"] [data-tsugg="house"]');
      const dupBusy = await page.evaluate(() => {
        const chips = [...document.querySelectorAll('[data-htag-sugg="song"] [data-tsugg]')];
        return chips.map((c) => ({ label: c.dataset.tsugg, busy: c.getAttribute('aria-busy'), ariaDisabled: c.getAttribute('aria-disabled'), disabled: c.disabled }));
      });
      const houseChips = dupBusy.filter((c) => c.label.toLowerCase() === 'house');
      const otherChip = dupBusy.find((c) => c.label === 'techno');
      check(houseChips.length === 2 && houseChips.every((c) => c.busy === 'true' && c.ariaDisabled === 'true') && !!otherChip && !otherChip.disabled && otherChip.busy !== 'true', `${at}: duplicate hero suggestion chips mark busy, another chip stays free (${JSON.stringify(dupBusy)})`);
      await page.click('[data-htag-sugg="song"] [data-tsugg="House"]', { force: true });
      await page.waitForTimeout(80);
      check(puts === putsBeforeDup + 1, `${at}: clicking the duplicate hero suggestion chip while in flight sends only 1 PUT /tags (${puts - putsBeforeDup})`);
      await page.click('[data-htag-sugg="song"] [data-tsugg="techno"]');
      check(await page.evaluate(() => document.querySelector('[data-htag-sugg="song"] [data-tsugg="techno"]')?.getAttribute('aria-busy') === 'true'), `${at}: another suggestion pressed meanwhile is busy too`);
      putGate.go(); putGate = null;
      await page.waitForSelector('#htags [data-htag-del="song"][data-label="house"]', { state: 'attached' });
      await page.waitForSelector('#htags [data-htag-del="song"][data-label="techno"]', { state: 'attached' });
      check(puts === putsBeforeDup + 2, `${at}: both tags were sent, each once (${puts - putsBeforeDup})`);
      await page.unroute('**/v1/tags/suggestions*');

      // 3d. Suggestions with leading `#` or non-ASCII uppercase (`#Ambient`, `Électro`, `#Deep-House`):
      //     typing the cleaned tag marks the chip busy, and failed suggestion tap after disconnected
      //     redraw restores focus to `#Deep-House` rather than falling back to the first chip.
      await page.route('**/v1/tags/suggestions*', (r) => r.fulfill({
        json: {
          mine: [],
          following: [{ label: 'Techno', by: ['pk1'] }, { label: '#Ambient', by: ['pk1'] }, { label: 'Électro', by: ['pk1'] }, { label: '#Deep-House', by: ['pk1'] }],
          genres: [],
        },
      }));
      own[SONG] = [];
      own[LINK] = [{ label: 'cut1', synced: true }];
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector('#htags [data-htag-plus="song"]');
      await page.click('#htags [data-htag-plus="song"]');
      await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="#Ambient"]');
      for (const [typed, suggAttr] of [['ambient', '#Ambient'], ['électro', 'Électro']]) {
        putGate = gate();
        await page.fill('input[data-htag-add="song"]', typed);
        await page.keyboard.press('Enter');
        const chipBusy = await page.waitForFunction((s) => {
          const el = document.querySelector(`[data-htag-sugg="song"] [data-tsugg="${CSS.escape(s)}"]`);
          return el && el.getAttribute('aria-busy') === 'true' && el.getAttribute('aria-disabled') === 'true';
        }, suggAttr, { timeout: 1500 }).then(() => true, () => false);
        check(chipBusy, `${at}: hero typing ${typed} marks suggestion ${suggAttr} busy`);
        putGate.go(); putGate = null;
        await page.waitForSelector(`#htags [data-htag-del="song"][data-label="${typed}"]`, { state: 'attached' });
        await page.click('#htags [data-htag-plus="song"]');
        await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="#Deep-House"]');
      }
      // Failed `#Deep-House` tap (with a draft in the input) across a disconnected redraw restores focus to `#Deep-House`
      delGate = gate();
      await page.click('#htags [data-htag-del="link"][data-label="cut1"]');
      putGate = gate(); putStatus = 502;
      await page.fill('input[data-htag-add="song"]', 'draft');
      await page.focus('[data-htag-sugg="song"] [data-tsugg="#Deep-House"]');
      await page.keyboard.press('Enter');
      await page.evaluate(() => { window.__oldSuggBox = document.querySelector('[data-htag-sugg="song"]'); });
      delGate.go(); delGate = null;
      await page.waitForFunction(() => window.__oldSuggBox && !window.__oldSuggBox.isConnected, null, { timeout: 3000 });
      putGate.go(); putGate = null;
      const keptSugg = await page.waitForFunction(() => document.activeElement?.dataset?.tsugg === '#Deep-House', null, { timeout: 3000 }).then(() => true, () => false);
      const gotSugg = await page.evaluate(() => document.activeElement?.dataset?.tsugg || null);
      check(keptSugg, `${at}: failed #Deep-House hero suggestion after disconnected redraw restores focus to #Deep-House (got ${gotSugg})`);
      putStatus = 200;
      await page.unroute('**/v1/tags/suggestions*');

      // 4. Review notes: saving with keyboard returns focus to #notesbtn
      await page.focus('#notesbtn');
      await page.keyboard.press('Enter');
      await page.fill('#notestext', 'Energetic set');
      await page.focus('#notessave');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('#notesbtn')?.textContent?.trim() === 'Edit notes');
      await page.waitForFunction(() => document.activeElement?.id === 'notesbtn', null, { timeout: 3000 }).catch(() => {});
      a = await active();
      check(a !== 'BODY' && a.id === 'notesbtn', `${at}: saving review notes returns focus to #notesbtn (${JSON.stringify(a)})`);

      // 5. Add to collection dialog (playlistPicker) Enter-to-submit & Arrow navigation (desktop/tablet)
      if (!mobile) {
        pls = []; plsStatus = 200;
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track [data-act="more"]');
        await page.focus('.track [data-act="more"]');
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).click();
        await page.waitForSelector('dialog[open] #ppq');
        await page.fill('dialog[open] #ppq', 'Road trip');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForTimeout(150);
        check(created[0] === 'Road trip', `${at}: picker Enter with 0 collections creates "Road trip" (${JSON.stringify(created)})`);

        // Add a second collection via Collections page so state.playlists is fresh and holds 2 collections
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        await page.click('#plnew');
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
        await page.locator('dialog.dialog[open] [data-field]').fill('Late night');
        await page.locator('dialog.dialog[open] button.primary').click();
        await page.waitForFunction(() => location.pathname === '/playlist/c2');
        await fx.go(page, '/playlists');
        await page.waitForSelector('#pllist [data-pl]');

        await fx.go(page, '/tracks');
        await page.waitForSelector('.track [data-act="more"]');
        await page.focus('.track [data-act="more"]');
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).click();
        await page.waitForSelector('dialog[open] #ppq');
        // Empty #ppq + Enter focuses first collection row (does NOT create a duplicate)
        // (nor does the held key's repeat press the row it moved to)
        const cBefore = created.length; const aBefore = added.length;
        await page.keyboard.down('Enter');
        a = await active();
        await page.keyboard.down('Enter');
        await page.waitForTimeout(150);
        await page.keyboard.up('Enter');
        check(added.length === aBefore && !!(await page.$('dialog[open] #ppq')), `${at}: picker Enter held down adds to no collection (${JSON.stringify(added)})`);
        check(created.length === cBefore && a.ppi === '0', `${at}: picker empty Enter with existing collections moves focus to first row (${JSON.stringify(a)})`);
        // ArrowUp from first collection row goes to New collection, ArrowUp again returns to #ppq, ArrowDown returns to New collection
        await page.keyboard.press('ArrowUp');
        a = await active();
        check(a.ppnew === true, `${at}: picker ArrowUp from first collection row moves to New collection (${JSON.stringify(a)})`);
        await page.keyboard.press('ArrowUp');
        a = await active();
        check(a.id === 'ppq', `${at}: picker ArrowUp from New collection returns to #ppq (${JSON.stringify(a)})`);
        await page.evaluate(() => document.querySelector('dialog[open] #ppq').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 229, bubbles: true, cancelable: true })));
        a = await active();
        check(a.id === 'ppq', `${at}: an input method's ArrowDown stays in #ppq (${JSON.stringify(a)})`);
        await page.keyboard.press('ArrowDown');
        a = await active();
        check(a.ppnew === true, `${at}: picker ArrowDown from #ppq moves to New collection (${JSON.stringify(a)})`);
        // Partial match ("Jazz" when only "Acid Jazz" exists) moves focus to row rather than adding silently;
        // exact match (case-insensitive) adds directly
        pls.push({ id: 'c3', name: 'Acid Jazz', items: 1, covers: [], updated_at: Date.now() + 5000 });
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track [data-act="more"]');
        await page.focus('.track [data-act="more"]');
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).click();
        await page.waitForSelector('dialog[open] #ppq');
        const addCountBefore = added.length;
        await page.fill('dialog[open] #ppq', 'Jazz');
        await page.keyboard.press('Enter');
        a = await active();
        check(added.length === addCountBefore && !!(await page.$('dialog[open] #ppq')) && a.ppi === '0', `${at}: picker Enter on partial single match ("Jazz" -> "Acid Jazz") focuses row instead of adding (${JSON.stringify(a)})`);
        await page.keyboard.press('ArrowUp');
        a = await active();
        check(a.ppnew === true, `${at}: picker ArrowUp from partial match reaches New collection: "Jazz" (${JSON.stringify(a)})`);
        await page.fill('dialog[open] #ppq', 'acid jazz');
        const exactReq = page.waitForResponse((r) => r.request().method() === 'POST' && /\/v1\/playlists\/c3\/items$/.test(new URL(r.url()).pathname));
        await page.keyboard.press('Enter');
        await exactReq;
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(added.includes('c3'), `${at}: picker Enter on exact match ("acid jazz") adds directly (${JSON.stringify(added)})`);

        // The collection named exactly as typed, among others that hold the words and stand above it
        pls.push({ id: 'c4', name: 'Jazz', items: 1, covers: [], updated_at: Date.now() - 5000 });
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track [data-act="more"]');
        await page.focus('.track [data-act="more"]');
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).click();
        await page.waitForSelector('dialog[open] #ppq');
        await page.fill('dialog[open] #ppq', 'jazz');
        const names = await page.locator('dialog[open] [data-ppi] .name').allTextContents();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 3000 }).catch(() => {});
        check(names.length === 2 && names[0].trim() === 'Acid Jazz' && added[added.length - 1] === 'c4', `${at}: picker Enter takes the collection of that very name, not the one above it (${JSON.stringify([names, added])})`);
        if (await page.$('dialog[open]')) await page.keyboard.press('Escape');

        // Filter to exact 1 match ("Late night") and press Enter -> adds directly
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track [data-act="more"]');
        await page.focus('.track [data-act="more"]');
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).click();
        await page.waitForSelector('dialog[open] #ppq');
        await page.fill('dialog[open] #ppq', 'Late night');
        const addReq = page.waitForResponse((r) => r.request().method() === 'POST' && /\/v1\/playlists\/c2\/items$/.test(new URL(r.url()).pathname));
        await page.keyboard.press('Enter');
        await addReq;
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(added.includes('c2'), `${at}: picker Enter on single exact filtered match adds directly (${JSON.stringify(added)})`);

        // Unread collections + empty Enter focuses Try again
        pls = []; plsStatus = 500;
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#imore');
        await page.focus('#imore');
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).click();
        await page.waitForSelector('dialog[open] [data-ppretry]');
        await page.keyboard.press('Enter');
        a = await active();
        check(a.ppretry === true, `${at}: picker Enter when unread + empty focuses Try again (${JSON.stringify(a)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      }

      const sw = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(sw <= 0, `${at}: no horizontal overflow (${sw})`);
      await page.screenshot({ path: path.join(SHOTS, `after-${width}.png`) });
      check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 6. Listener item page (no +): drawHeroTags fallback when focused cached Pubky tag disappears
    {
      let pubTags = [['gamma', 4]];
      let pubGate = null;
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'listener',
        fixtures: {
          '/item/song/tidal-123': { body: tidalSong() },
          '/profiles': { body: [{ id: 'pk1', name: 'Alice', known: true, following: true }] },
        },
      });
      await context.route('**/v1/discover/uri*', async (r) => {
        const u = new URL(r.request().url()).searchParams.get('uri');
        if (pubGate) await pubGate.p;
        return r.fulfill({ json: { uri: u, indexed: true, tags: pubTags, faces: pubTags.length ? { gamma: ['pk1'] } : {} } });
      });
      const cachedChip = '#htags .tgroup[data-tag-scope="song"] [data-htag-open="gamma"]';
      await fx.go(page, '/song/tidal-123');
      await page.waitForSelector(cachedChip);
      pubGate = gate();
      pubTags = [];
      await page.click('#ifav');
      await page.waitForSelector('#ifav.on');
      await page.waitForSelector(cachedChip);
      await page.focus(cachedChip);
      pubGate.go(); pubGate = null;
      await page.waitForFunction((sel) => !document.querySelector(sel), cachedChip, { timeout: 3000 });
      const listenerFocus = await page.evaluate(() => {
        const a = document.activeElement;
        return { tag: a ? a.tagName : null, scope: a?.dataset?.tagScope || null, navfocus: !!a?.hasAttribute?.('data-navfocus') };
      });
      check(listenerFocus.scope === 'song' && listenerFocus.navfocus, `listener 1280px: disappearing cached tag moves focus to .tgroup[data-navfocus] (${JSON.stringify(listenerFocus)})`);
      check(!state.errors.length, `listener 1280px: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
