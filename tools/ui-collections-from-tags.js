// Collections from tags: tag page -> "Make a collection", one editor starting with tags & reach,
// detailed rules folded unless used, live preview with unchecked count, and unified playback.
//   node tools/ui-collections-from-tags.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collections-from-tags-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const TAG_INFO = {
  count: 1,
  taggers: 1,
  items: [
    { uri: fx.SONG, title: 'Dawn', artist: 'Kiasmos', kind: 'track', taggers: 1, plays_from: { service: 'library', kind: 'track', id: '1' } },
  ],
};
const PREVIEW_MIX = {
  matched: 4,
  unchecked: 1,
  tracks: [fx.track, fx.track2],
  items: [
    { uri: fx.SONG, title: fx.track.title, track: fx.track, artist: 'Kiasmos', duration_ms: 210000, track_id: fx.track.id, plays_from: { service: 'library', kind: 'track', id: String(fx.track.id), label: 'Your library' }, sites: ['Library', 'TIDAL'], tags: ['ambient'] },
    { uri: 'https://tidal.com/track/42', title: 'Drift', artist: 'Rival Consoles', duration_ms: 190000, stream_uri: 'tidal:track:42', plays_from: { service: 'tidal', kind: 'track', id: '42', label: 'TIDAL' }, sites: ['TIDAL'], tags: ['ambient'] },
    // Spotify is first in the play order and plays on its own device: the library's file goes into the queue
    { uri: 'https://musicbrainz.org/recording/2', title: fx.track2.title, artist: 'Sefa', duration_ms: 200000, track_id: fx.track2.id, track: fx.track2, plays_from: { service: 'spotify', mode: 'connect', label: 'Spotify' }, sites: ['Library', 'Spotify'], tags: ['ambient'] },
    // …and one no service here plays
    { uri: 'https://www.qobuz.com/track/9', title: 'Away', artist: 'Nobody', reason: 'Sign in to Qobuz to play it', plays_from: null, sites: ['Qobuz'], tags: ['ambient'] },
  ],
};
const WITH_RULE = {
  id: 's-rule',
  name: 'Classic techno',
  reach: 'me',
  tags: [],
  rules: [{ field: 'genre', op: 'contains', value: 'techno' }, { field: 'bookmark', op: 'is', value: true }],
  matches: 'all',
  sort: 'random',
  limit: 100,
  network_limit: 40,
  seeds: [{ kind: 'genre', id: 3, label: 'Techno (genre)' }],
  exclude: { artists: ['Nobody'], tracks: [77] },
};
const WIDE_TAG = 'm'.repeat(20);
const TAGGED_COL = {
  id: 's-new',
  name: '#ambient',
  reach: 'all',
  tags: ['ambient'],
  match: 'any',
  rules: [],
  matches: 'all',
  sort: 'random',
  limit: 100,
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, phone] of [[1280, false], [360, true]]) {
      const at = `${width}px`;
      let savedPayloads = [];
      let queueRequests = [];
      let previewReqs = 0;
      const Z = { id: 'living', name: 'Living', output: 'upnp:living', queue: [], queue_index: 0, queue_version: 1, transport: 'stopped', shuffle: false, repeat: 'off', volume: 50, outputs: [] };
      const fixtures = {
        '/discover/tags/ambient': { body: TAG_INFO },
        '/discover/co-tags': { body: { tags: [] } },
        '/search/tags': { body: { mine: [{ label: 'chill', count: 2 }, { label: WIDE_TAG, count: 123 }], others: ['ambi', 'ambi', '🌙'.repeat(12)] } },
        '/zones': { body: [Z] },
        '/outputs': { body: [{ id: 'upnp:living', name: 'Living', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/living/queue': { body: [] },
        '/smart': { body: [WITH_RULE] },
        '/smart/s-rule': { body: WITH_RULE },
        '/smart/s-new': { body: TAGGED_COL },
        '/smart/s-rule/tracks': { body: { playlist: WITH_RULE, matched: 0, tracks: [], items: [] } },
        '/smart/s-new/tracks': { body: { playlist: TAGGED_COL, matched: 4, unchecked: 1, tracks: PREVIEW_MIX.tracks, items: PREVIEW_MIX.items } },
      };
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, zone: 'living', tracks: [fx.track, fx.track2], fixtures });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] }));
      });
      await page.route('**/v1/smart/preview', (route) => {
        previewReqs++;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(PREVIEW_MIX),
        });
      });
      await page.route('**/v1/smart', (route) => {
        if (route.request().method() === 'POST') {
          const body = JSON.parse(route.request().postData() || '{}');
          savedPayloads.push(body);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...TAGGED_COL, ...body, id: 's-new' }) });
        }
        return route.fallback();
      });
      await page.route('**/v1/zones/*/load', (route) => {
        if (route.request().method() === 'POST') queueRequests.push(JSON.parse(route.request().postData() || '{}'));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...Z, transport: 'playing' }) });
      });

      // 1. Tag page -> Make a collection
      await fx.go(page, '/tag/ambient');
      await page.waitForSelector('#tagmkcol');
      await page.click('#tagmkcol');
      await page.waitForSelector('#smname');
      check(await page.$eval('#smmore', (el) => !el.open), `${at}: detailed rules start folded`);
      check(await page.$('#smtags [data-smtagrm="0"]') !== null, `${at}: prefilled tag chip present`);
      check(await page.getAttribute('[data-smreach="all"]', 'aria-checked') === 'true', `${at}: reach starts on everyone`);
      check(savedPayloads.length === 0, `${at}: opening editor writes nothing`);

      // 2. Typing in tag box offers origin suggestions without writing anything (lowercased prefix, deduplicated others)
      state.hits.length = 0;
      await page.fill('#smtagq', '#Ch');
      await page.waitForSelector('[data-smtagpick="chill"]');
      const tagAsk = state.hits.find((h) => h.v === '/search/tags');
      const ambiCount = await page.locator('[data-smtagpick="ambi"]').count();
      check(tagAsk && tagAsk.q === '?prefix=ch', `${at}: /search/tags sends lowercase prefix without # (${tagAsk && tagAsk.q})`);
      check(ambiCount === 1, `${at}: duplicate network tag suggestions are deduplicated (${ambiCount})`);
      const mineTitle = await page.getAttribute('[data-smtagpick="chill"]', 'title') || '';
      const pubTitle = await page.getAttribute('[data-smtagpick="ambi"]', 'title') || '';
      check(mineTitle.includes('Your tag'), `${at}: mine suggestion shows origin (${mineTitle})`);
      check(pubTitle.includes('Pubky'), `${at}: network suggestion shows origin (${pubTitle})`);
      if (phone) {
        // (a tag has 20 characters at most: at 320 px its note goes under it, the tag itself isn't broken in two)
        const pickBox = await page.locator(`[data-smtagpick="${WIDE_TAG}"]`).boundingBox();
        check(!!pickBox && pickBox.height >= 44, `${at}: smart-edit tag suggestion chip >= 44 px (${pickBox && pickBox.height})`);
        const off = await page.evaluate(() => { const c = document.querySelector('[data-smtagpick="chill"]'); const w = document.createRange(); w.selectNode(c.firstChild); const mid = (r) => r.top + r.height / 2; return Math.round((mid(w.getBoundingClientRect()) - mid(c.getBoundingClientRect())) * 10) / 10; });
        check(Math.abs(off) <= 3, `${at}: a tag suggestion's words are in the middle of its chip (${off} px off)`);
        await page.setViewportSize({ width: 320, height: 700 });
        const ovChip = await page.evaluate((tag) => {
          const c = document.querySelector(`[data-smtagpick="${tag}"]`); const box = document.querySelector('#smtaghits');
          const w = document.createRange(); w.selectNode(c.firstChild);
          return { chip: Math.round(c.getBoundingClientRect().right - box.getBoundingClientRect().right), lines: new Set([...w.getClientRects()].map((r) => Math.round(r.top))).size, under: c.querySelector('.count').getBoundingClientRect().top >= w.getBoundingClientRect().bottom - 2 };
        }, WIDE_TAG);
        check(ovChip.chip <= 0 && ovChip.lines === 1 && ovChip.under, `${at}: a long tag suggestion stays whole at 320 px, its note under it (${JSON.stringify(ovChip)})`);
        await page.setViewportSize({ width, height: 800 });
      }
      await page.click('[data-smtagpick="ambi"]');
      check(savedPayloads.length === 0, `${at}: picking tag suggestion writes nothing`);
      // (a tap on a phone doesn't open the keyboard: the focus goes to the new tag's ×, not to the page)
      const focusNow = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName);
      const afterPickFocus = await focusNow();
      check(afterPickFocus === (phone ? 'Remove ambi' : 'smtagq'), `${at}: after a press on a tag suggestion the focus is on ${phone ? 'the new tag' : 'the text box'} (${afterPickFocus})`);
      // Empty / #-only Enter shows "Enter a tag" and keeps focus; duplicate Enter clears #smtaghits; repeat Enter ignored
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.focus('#smtagq');
      await page.fill('#smtagq', '#');
      await page.keyboard.press('Enter');
      const emptyToast = await page.waitForFunction(() => /Enter a tag/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 3000 }).then(() => true, () => false);
      check(emptyToast && await page.evaluate(() => document.activeElement?.id === 'smtagq'), `${at}: Enter on #-only #smtagq says "Enter a tag" and keeps focus`);
      const heldSaid = await page.evaluate(() => { const t = document.querySelector('#toast'); t.textContent = ''; const e = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }); document.querySelector('#smtagq').dispatchEvent(e); return { said: t.textContent, stopped: e.defaultPrevented }; });
      check(heldSaid.said === '' && heldSaid.stopped, `${at}: Enter held in #smtagq does nothing more (${JSON.stringify(heldSaid)})`);
      await page.fill('#smtagq', 'ambi');
      await page.waitForSelector('[data-smtagpick="chill"]');
      await page.keyboard.press('Enter');
      const dupCleared = await page.evaluate(() => ({ val: document.querySelector('#smtagq')?.value, hits: document.querySelectorAll('#smtaghits [data-smtagpick]').length }));
      check(dupCleared.val === '' && dupCleared.hits === 0, `${at}: Enter on already-added tag clears #smtagq and #smtaghits (${JSON.stringify(dupCleared)})`);

      // 3. Radiogroup ArrowRight moves selection and keeps focus
      await page.focus('[data-smreach="me"]');
      await page.keyboard.press('ArrowRight');
      check(await page.getAttribute('[data-smreach="following"]', 'aria-checked') === 'true', `${at}: ArrowRight selects following`);
      check(await page.evaluate(() => document.activeElement?.dataset?.smreach) === 'following', `${at}: focus stays on radio option`);

      // 4. Preview shows unified items and unchecked note, fits viewport
      await page.waitForSelector('#smuncheck');
      const uncheckText = await page.textContent('#smuncheck') || '';
      check(uncheckText.includes('left out'), `${at}: unchecked count shown (${uncheckText})`);
      check((await page.$$('#smprev [data-srow]')).length === 4, `${at}: preview renders unified library + streaming rows`);
      const prevBeforeName = previewReqs;
      await page.fill('#smname', 'My ambient');
      await page.waitForTimeout(450);
      check(previewReqs === prevBeforeName && (await page.$$('#smprev [data-srow]')).length === 4, `${at}: editing #smname does not re-run preview (${prevBeforeName} -> ${previewReqs})`);
      // (the page scrolls inside #main: what is too wide widens that, not the document)
      const wide = () => page.evaluate(() => { const m = document.getElementById('main'); return Math.max(m.scrollWidth - m.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth); });
      check(await wide() <= 0, `${at}: the editor is no wider than the screen (${await wide()})`);
      await page.click('#smmore > summary');
      check(await wide() <= 0, `${at}: nor with More rules open (${await wide()})`);
      if (phone) {
        await page.setViewportSize({ width: 320, height: 700 });
        check(await wide() <= 0, `${at}: nor at 320 px (${await wide()})`);
        await page.setViewportSize({ width, height: 800 });
      }

      // A tag typed but not yet added is saved too; a comma parts two; an emoji counts as one character
      await page.fill('#smtagq', '#Dusk,');
      check(await page.waitForSelector('#smtags [data-smtagrm="2"]', { timeout: 3000 }).then(() => true, () => false), `${at}: a comma adds the tag, without a key press`);
      await page.fill('#smtagq', '🌙');
      await page.click('[data-smtagpick^="🌙"]');
      await page.fill('#smtagq', 'late');

      // 5. Save is locked while the POST is on its way & respects user focus elsewhere on failure, then saves -> Play & Shuffle
      let saveMode = 'ok'; let holdSave = false; let releaseSave = null;
      // (the button is off before the request is here)
      const letSave = async () => { for (let i = 0; i < 200 && !releaseSave; i++) await page.waitForTimeout(50); releaseSave(); releaseSave = null; holdSave = false; };
      await page.unroute('**/v1/smart');
      await page.route('**/v1/smart', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        if (holdSave) await new Promise((res) => { releaseSave = res; });
        if (saveMode === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'save failed' }) });
        const body = JSON.parse(route.request().postData() || '{}');
        savedPayloads.push(body);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...TAGGED_COL, ...body, id: 's-new' }) });
      });
      await page.fill('#smtagq', 'late');
      saveMode = 'fail'; holdSave = true;
      await page.focus('#smsave');
      await page.keyboard.press('Enter');
      const saveBusy = await page.waitForFunction(() => {
        const b = document.querySelector('#smsave');
        return b && b.getAttribute('aria-disabled') === 'true' && { ariaDis: b.getAttribute('aria-disabled'), busy: b.getAttribute('aria-busy'), dis: b.disabled, active: document.activeElement?.id };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      await page.waitForFunction(() => document.querySelector('#smsave')?.classList.contains('is-spinning'), null, { timeout: 5000 }).catch(() => {});
      const saveSpin = await page.evaluate(() => document.querySelector('#smsave')?.className || '');
      check(saveBusy && saveBusy.ariaDis === 'true' && saveBusy.busy === 'true' && !saveBusy.dis && saveBusy.active === 'smsave' && saveSpin.includes('is-spinning'), `${at}: #smsave stays focusable (aria-disabled) and spins when redrawn by a typed tag (${JSON.stringify({ ...saveBusy, cls: saveSpin })})`);
      // Pressing elsewhere while saving keeps the focus from returning on failure (words that take no focus of their own)
      // (on a phone the top bar has no empty place: the page's heading there)
      if (phone) await page.click('#main .page-head h2');
      else {
        const bar = await page.locator('.topbar').boundingBox(); await page.mouse.click(bar.x + 2, bar.y + 2);
        check(await page.evaluate(() => document.activeElement === document.body), `${at}: a press on the empty top bar focuses nothing`);
      }
      await letSave();
      const saveFailed = await page.waitForFunction(() => {
        const b = document.querySelector('#smsave');
        return b && b.getAttribute('aria-disabled') !== 'true' && /save failed/.test(document.querySelector('#toast')?.textContent || '') && { ariaDis: b.getAttribute('aria-disabled'), active: document.activeElement?.id || document.activeElement?.tagName || '' };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(saveFailed && saveFailed.ariaDis === null && saveFailed.active !== 'smsave', `${at}: failed #smsave unlocks without stealing focus after outside tap (${JSON.stringify(saveFailed)})`);
      // Failed #smsave without leaving #smsave keeps focus on #smsave
      holdSave = true;
      await page.focus('#smsave');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('#smsave')?.getAttribute('aria-disabled') === 'true', null, { timeout: 5000 });
      await letSave();
      const saveKept = await page.waitForFunction(() => {
        const b = document.querySelector('#smsave');
        return b && b.getAttribute('aria-disabled') !== 'true' && { ariaDis: b.getAttribute('aria-disabled'), active: document.activeElement?.id };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(saveKept && saveKept.ariaDis === null && saveKept.active === 'smsave', `${at}: failed #smsave keeps focus on #smsave (${JSON.stringify(saveKept)})`);
      // (Enter still held from that press doesn't save again)
      const repSave = await page.evaluate(() => {
        const ev = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
        document.querySelector('#smsave').dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      check(repSave, `${at}: held repeat Enter on #smsave is suppressed`);
      saveMode = 'ok';
      await page.click('#smsave');
      await page.waitForSelector('#smsongs [data-srow]');
      const backAfterNew = (await page.textContent('[data-back]') || '').trim();
      check(/#ambient/.test(backAfterNew), `${at}: after saving new smart collection from #ambient, Back shows #ambient (got "${backAfterNew}")`);
      check(savedPayloads.length === 1, `${at}: Save sent POST once`);
      const sent = savedPayloads[0] || {};
      check((sent.tags || []).join() === `ambient,ambi,dusk,${'🌙'.repeat(12)},late` && sent.reach === 'following' && sent.match === 'any', `${at}: Save sent the tags, the one still in the box too, and who tagged (${JSON.stringify([sent.tags, sent.reach, sent.match])})`);
      const words = await page.textContent('#main');
      check(/3 play here/.test(words) && /Sign in to Qobuz to play it/.test(words), `${at}: it says how many play here and why one doesn't`);
      state.hits.length = 0;
      check((await page.$$('#smsongs [data-srow]')).length === 4, `${at}: collection page lists every song`);
      await page.click('#smplay');
      const queued = async (n) => { for (let i = 0; i < 160 && queueRequests.length < n; i++) await page.waitForTimeout(50); };
      await queued(1);
      const q0 = queueRequests[0] && queueRequests[0].items ? queueRequests[0].items : [];
      check(
        queueRequests[0] && queueRequests[0].shuffle === false
          && q0.length === 3 && q0[0].track_id === fx.track.id && q0[1].uri === 'tidal:track:42' && q0[2].track_id === fx.track2.id,
        `${at}: Play queues the songs that play here in order, the file for the one Spotify comes first for (${JSON.stringify(queueRequests[0])})`,
      );
      const reads = state.hits.filter((h) => /^\/library\/tracks\/\d+$/.test(h.v)).length;
      check(reads === 0, `${at}: Play reads no song again that the page already has (${reads})`);
      await page.click('#smshuffle');
      await queued(2);
      const q1 = queueRequests[1] && queueRequests[1].items ? queueRequests[1].items : [];
      const q1Ids = q1.map((x) => x.track_id != null ? `lib:${x.track_id}` : x.uri).sort();
      check(
        queueRequests[1] && queueRequests[1].shuffle === true
          && q1Ids.join() === [`lib:${fx.track.id}`, `lib:${fx.track2.id}`, 'tidal:track:42'].sort().join(),
        `${at}: Shuffle queues the same songs (${JSON.stringify(queueRequests[1])})`,
      );

      // Scrolled past its top, the collection keeps its name and a Play that does the same as the first one
      await page.addStyleTag({ content: '#smsongs { min-height: 1600px; }' });
      await page.evaluate(() => { const m = document.querySelector('#main'); m.scrollTo({ top: m.scrollHeight, behavior: 'instant' }); });
      await page.waitForSelector('.stickyhead:not([hidden]) [data-sticky-play]');
      const stickyName = await page.textContent('.stickyhead strong');
      await page.click('.stickyhead [data-sticky-play]');
      await queued(3);
      const q2 = queueRequests[2] && queueRequests[2].items ? queueRequests[2].items : [];
      check(stickyName === await page.textContent('#main .hero h1') && queueRequests[2] && queueRequests[2].shuffle === false && JSON.stringify(q2) === JSON.stringify(q0), `${at}: the Play that stays on top queues what Play does (${JSON.stringify([stickyName, queueRequests[2]])})`);

      // 6. Existing rule-based collection opens More rules automatically
      await fx.go(page, '/playlists');
      await page.waitForSelector('[data-smart="s-rule"]');
      await page.click('[data-smart="s-rule"]');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smmore');
      check(await page.$eval('#smmore', (el) => el.open), `${at}: rule-based editor opens More rules`);
      await page.screenshot({ path: path.join(SHOTS, `editor-ruled-${width}.png`) });
      // Saved again untouched: what the page doesn't show is kept, and a `bookmark` rule stays one
      let put = null; let puts = 0; let putFails = false; let hold = null; let held = 0;
      const holdNext = () => { let let_; hold = new Promise((res) => { let_ = res; }); const n = held; return async () => { for (let i = 0; i < 200 && held === n; i++) await page.waitForTimeout(50); hold = null; let_(); }; };
      await page.route('**/v1/smart/s-rule', async (r) => {
        if (['PUT', 'DELETE'].includes(r.request().method()) && hold) { held++; await hold; }
        if (r.request().method() === 'DELETE') {
          return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'delete refused' }) });
        }
        if (r.request().method() !== 'PUT') return r.fallback();
        if (putFails) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'save refused' }) });
        put = JSON.parse(r.request().postData()); puts++;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(WITH_RULE) });
      });
      // Delete arming disarms after 3 s; second press locks while deleting and resets on failure
      await page.focus('#smdel');
      await page.keyboard.press('Enter');
      check((await page.textContent('#smdel')).includes('Really delete?'), `${at}: #smdel arms on first press`);
      await page.waitForFunction(() => /Delete/.test(document.querySelector('#smdel')?.textContent || '') && !document.querySelector('#smdel')?.dataset?.armed, null, { timeout: 15000 });
      const letDel = holdNext();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      const delBusy = await page.waitForFunction(() => {
        const b = document.querySelector('#smdel');
        const s = document.querySelector('#smsave');
        return b && b.getAttribute('aria-disabled') === 'true' && { delAria: b.getAttribute('aria-disabled'), saveAria: s && s.getAttribute('aria-disabled'), delDis: b.disabled, active: document.activeElement?.id };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(delBusy && delBusy.delAria === 'true' && delBusy.saveAria === 'true' && !delBusy.delDis && delBusy.active === 'smdel', `${at}: #smdel locks Save and Delete with aria-disabled while deleting (${JSON.stringify(delBusy)})`);
      await letDel();
      const delFail = await page.waitForFunction(() => {
        const b = document.querySelector('#smdel');
        return b && b.getAttribute('aria-disabled') !== 'true' && /delete refused/.test(document.querySelector('#toast')?.textContent || '') && { armed: !!b.dataset.armed, active: document.activeElement?.id };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(delFail && !delFail.armed && delFail.active === 'smdel', `${at}: failed #smdel resets arming and keeps focus (${JSON.stringify(delFail)})`);
      // Drawn again while it deletes (Add a rule): Delete goes on spinning, Save stays locked beside it, and both are free once it was refused
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      const letDel2 = holdNext();
      await page.click('#smdel'); await page.click('#smdel');
      await page.waitForFunction(() => document.querySelector('#smdel').classList.contains('is-spinning'), null, { timeout: 5000 });
      await page.evaluate(() => { document.querySelector('#smdel').dataset.before = '1'; });
      await page.click('#smadd');
      const delDrawn = await page.evaluate(() => { const [d, s] = ['#smdel', '#smsave'].map((x) => document.querySelector(x)); return { anew: !d.dataset.before, del: d.getAttribute('aria-disabled'), delSpins: d.classList.contains('is-spinning'), save: s.getAttribute('aria-disabled'), saveSpins: s.classList.contains('is-spinning') }; });
      check(delDrawn.anew && delDrawn.del === 'true' && delDrawn.delSpins && delDrawn.save === 'true' && !delDrawn.saveSpins, `${at}: #smdel keeps spinning and #smsave stays locked after Add a rule redraws while deleting (${JSON.stringify(delDrawn)})`);
      await letDel2();
      const delFree = await page.waitForFunction(() => /delete refused/.test(document.querySelector('#toast')?.textContent || '') && ['#smdel', '#smsave'].every((x) => { const b = document.querySelector(x); return !b.hasAttribute('aria-disabled') && !b.matches('.is-busy, .is-spinning'); }), null, { timeout: 5000 }).then(() => true, () => false);
      check(delFree, `${at}: a refused Delete frees both buttons after a redraw`);
      // Save pressed while Really delete? is up: the next press on Delete asks again, also when the save fails
      // (the 3 s of its own don't run here, so only Save can do it)
      await page.evaluate(() => { const st = window.setTimeout; window.__st = st; window.setTimeout = (f, ms, ...a) => (ms === 3000 ? 0 : st(f, ms, ...a)); });
      putFails = true; const letPut = holdNext();
      await page.click('#smdel');
      await page.click('#smsave');
      const both = await page.waitForFunction(() => { const s = document.querySelector('#smsave'); return s.getAttribute('aria-disabled') === 'true' && { save: s.getAttribute('aria-disabled'), del: document.querySelector('#smdel').getAttribute('aria-disabled') }; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
      check(both && both.del === 'true', `${at}: Save locks Delete too while it saves (${JSON.stringify(both)})`);
      await page.waitForFunction(() => document.querySelector('#smsave')?.classList.contains('is-spinning'), null, { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => { document.querySelector('#smsave').dataset.before = '1'; });
      await page.click('#smadd');
      const afterAddWhileSaving = await page.evaluate(() => {
        const s = document.querySelector('#smsave');
        const d = document.querySelector('#smdel');
        return {
          anew: !s?.dataset.before,
          saveAria: s?.getAttribute('aria-disabled'),
          saveBusy: s?.getAttribute('aria-busy'),
          saveCls: s?.className || '',
          delAria: d?.getAttribute('aria-disabled'),
          delCls: d?.className || '',
        };
      });
      check(afterAddWhileSaving.anew && afterAddWhileSaving.saveAria === 'true' && afterAddWhileSaving.saveBusy === 'true' && afterAddWhileSaving.saveCls.includes('is-spinning') && afterAddWhileSaving.delAria === 'true' && !afterAddWhileSaving.delCls.includes('is-spinning'),
        `${at}: #smsave keeps spinning and #smdel stays locked after Add a rule redraws while saving (${JSON.stringify(afterAddWhileSaving)})`);
      await page.click('#smsave', { force: true });
      await letPut();
      const saveDisarms = await page.waitForFunction(() => /save refused/.test(document.querySelector('#toast')?.textContent || '') && document.querySelector('#smdel')?.getAttribute('aria-disabled') !== 'true' && { armed: !!document.querySelector('#smdel').dataset.armed, words: document.querySelector('#smdel').textContent.trim(), saveCls: document.querySelector('#smsave')?.className || '', saveAria: document.querySelector('#smsave')?.getAttribute('aria-disabled') }, null, { timeout: 8000 }).then((h) => h.jsonValue(), () => null);
      await page.evaluate(() => { window.setTimeout = window.__st; });
      check(saveDisarms && !saveDisarms.armed && saveDisarms.words === 'Delete' && !saveDisarms.saveCls.includes('is-spinning') && !saveDisarms.saveCls.includes('is-busy') && saveDisarms.saveAria === null, `${at}: Save takes Really delete? back and unlocks after redraw (${JSON.stringify(saveDisarms)})`);
      // Redrawn within 150 ms of pressing Save: spinner timer uses remaining time (100 ms after +50 ms), not a fresh 150 ms
      const letPutFast = holdNext();
      const fastDelay = await page.evaluate(() => {
        const origNow = Date.now;
        const origSetTimeout = window.setTimeout;
        let now = origNow.call(Date);
        Date.now = () => now;
        const delays = [];
        window.setTimeout = (fn, ms, ...rest) => {
          delays.push(ms);
          return origSetTimeout(fn, ms, ...rest);
        };
        try {
          document.querySelector('#smsave').click();
          now += 50;
          delays.length = 0;
          document.querySelector('#smadd').click();
        } finally {
          Date.now = origNow;
          window.setTimeout = origSetTimeout;
        }
        const b = document.querySelector('#smsave');
        return { delays, busy: b?.getAttribute('aria-disabled') === 'true' };
      });
      check(fastDelay.busy && fastDelay.delays.some((ms) => ms === 100),
        `${at}: redrawn #smsave keeps remaining 100ms spin budget (${JSON.stringify(fastDelay)})`);
      await letPutFast();
      await page.waitForFunction(() => document.querySelector('#smsave')?.getAttribute('aria-disabled') !== 'true', null, { timeout: 5000 });
      putFails = false;
      // A seed chosen: the same places for the focus as a tag
      await page.route('**/v1/library/search?**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ artists: [{ id: 11, name: 'Sefa' }], albums: [], genres: [], tracks: [] }) }));
      await page.fill('#smseedq', 'sefa');
      await page.click('[data-smseed="0"]');
      const afterSeed = await focusNow();
      check(afterSeed === (phone ? 'Remove Sefa (artist)' : 'smseedq'), `${at}: after a press on a song to start from the focus is on ${phone ? 'the new one' : 'the text box'} (${afterSeed})`);
      await page.click('[data-smseedrm="1"]');
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; const back = history.back.bind(history); history.back = () => { window.__back = back; }; });
      await page.click('#smsave');
      const saidSaved = await page.waitForFunction(() => window.__back && /Saved/.test(document.querySelector('#toast').textContent), null, { timeout: 8000 }).then(() => true, () => false);
      await page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
      await page.evaluate(() => { document.querySelector('#smsave').click(); });
      await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
      check(saidSaved && puts === 1, `${at}: Save pressed again before Back has come saves nothing more (${puts} PUT)`);
      await page.evaluate(() => { delete history.back; if (window.__back) window.__back(); });
      await page.waitForSelector('#smplay');
      const backAfterEdit = (await page.textContent('[data-back]') || '').trim();
      check(/Collections/.test(backAfterEdit), `${at}: after saving edited smart collection, Back still shows Collections (got "${backAfterEdit}")`);
      await page.click('[data-back]');
      const backOk = await page.waitForSelector('#smartnew', { timeout: 5000 }).then(() => true, () => false);
      check(backOk && new URL(page.url()).pathname === '/playlists', `${at}: Back after editing smart collection returns to /playlists (got ${new URL(page.url()).pathname})`);
      if (backOk) {
        // Creating from Collections (+ From tags) -> Save -> Back returns to /playlists without returning to empty editor
        await page.click('#smartnew');
        await page.waitForSelector('#smname');
        await page.fill('#smname', 'From Cols');
        await page.fill('#smtagq', 'ambient');
        await page.click('#smsave');
        await page.waitForSelector('#smsongs [data-srow]');
        const backFromCols = (await page.textContent('[data-back]') || '').trim();
        check(/Collections/.test(backFromCols), `${at}: after saving new smart collection from Collections, Back shows Collections (got "${backFromCols}")`);
        await page.click('[data-back]');
        const colsBackOk = await page.waitForSelector('#smartnew', { timeout: 5000 }).then(() => true, () => false);
        check(colsBackOk && new URL(page.url()).pathname === '/playlists', `${at}: Back after creating smart collection returns to /playlists (got ${new URL(page.url()).pathname})`);
      }
      check(put && JSON.stringify(put.exclude.tracks) === '[77]' && put.network_limit === 40 && put.seeds.length === 1 && put.rules.length === 2 && put.rules[1].field === 'favourite' && put.rules[1].value === true, `${at}: an edit keeps what the page doesn't show (${JSON.stringify(put)})`);
      check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed) process.exit(1);
})();
