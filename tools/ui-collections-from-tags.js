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
      const Z = { id: 'living', name: 'Living', output: 'upnp:living', queue: [], queue_index: 0, queue_version: 1, transport: 'stopped', shuffle: false, repeat: 'off', volume: 50, outputs: [] };
      const fixtures = {
        '/discover/tags/ambient': { body: TAG_INFO },
        '/discover/co-tags': { body: { tags: [] } },
        '/search/tags': { body: { mine: [{ label: 'chill', count: 2 }, { label: 'experimental-ambient-drone', count: 123 }], others: ['ambi', '🌙'.repeat(12)] } },
        '/zones': { body: [Z] },
        '/outputs': { body: [{ id: 'upnp:living', name: 'Living', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/living/queue': { body: [] },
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
      await page.route('**/v1/smart/preview', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PREVIEW_MIX),
      }));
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

      // 2. Typing in tag box offers origin suggestions without writing anything
      await page.fill('#smtagq', 'ch');
      await page.waitForSelector('[data-smtagpick="chill"]');
      const mineTitle = await page.getAttribute('[data-smtagpick="chill"]', 'title') || '';
      const pubTitle = await page.getAttribute('[data-smtagpick="ambi"]', 'title') || '';
      check(mineTitle.includes('Your tag'), `${at}: mine suggestion shows origin (${mineTitle})`);
      check(pubTitle.includes('Pubky'), `${at}: network suggestion shows origin (${pubTitle})`);
      if (phone) {
        const pickBox = await page.locator('[data-smtagpick="experimental-ambient-drone"]').boundingBox();
        check(!!pickBox && pickBox.height >= 44, `${at}: smart-edit tag suggestion chip >= 44 px (${pickBox && pickBox.height})`);
        await page.setViewportSize({ width: 320, height: 700 });
        const ovChip = await page.evaluate(() => {
          const m = document.getElementById('main');
          const c = document.querySelector('[data-smtagpick="experimental-ambient-drone"]');
          const cr = c.getBoundingClientRect(); const mr = m.getBoundingClientRect();
          return { main: m.scrollWidth - m.clientWidth, overRight: cr.right - mr.right };
        });
        check(ovChip.overRight <= 1, `${at}: long tag suggestion chip wraps inside 320 px (${JSON.stringify(ovChip)})`);
        await page.setViewportSize({ width, height: 800 });
      }
      await page.click('[data-smtagpick="ambi"]');
      check(savedPayloads.length === 0, `${at}: picking tag suggestion writes nothing`);
      const afterPickFocus = await page.evaluate(() => document.activeElement?.id || null);
      if (phone) {
        check(afterPickFocus !== 'smtagq', `${at}: tapping tag suggestion on touch phone does not focus #smtagq (${afterPickFocus})`);
      } else {
        check(afterPickFocus === 'smtagq', `${at}: clicking tag suggestion on desktop focuses #smtagq (${afterPickFocus})`);
      }
      // Empty / #-only Enter shows "Enter a tag" and keeps focus; duplicate Enter clears #smtaghits; repeat Enter ignored
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.focus('#smtagq');
      await page.fill('#smtagq', '#');
      await page.keyboard.press('Enter');
      const emptyToast = await page.waitForFunction(() => /Enter a tag/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 3000 }).then(() => true, () => false);
      check(emptyToast && await page.evaluate(() => document.activeElement?.id === 'smtagq'), `${at}: Enter on #-only #smtagq says "Enter a tag" and keeps focus`);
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

      // 5. Save locks Save & Delete across in-flight POST & respects user focus elsewhere on failure, then saves -> Play & Shuffle
      let saveMode = 'ok'; let holdSave = false; let releaseSave = null;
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
        const d = document.querySelector('#smdel');
        return b && b.disabled && { saveDis: b.disabled, delDis: d ? d.disabled : null };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(saveBusy && saveBusy.saveDis, `${at}: #smsave disables while saving (${JSON.stringify(saveBusy)})`);
      // Held repeat Enter on #smsave is suppressed; clicking elsewhere while saving keeps focus from returning on failure
      const repSave = await page.evaluate(() => {
        const ev = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
        document.querySelector('#smsave').dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      check(repSave, `${at}: held repeat Enter on #smsave is suppressed`);
      await page.click('#main .page-head h2');
      releaseSave(); releaseSave = null; holdSave = false;
      const saveFailed = await page.waitForFunction(() => {
        const b = document.querySelector('#smsave');
        return b && !b.disabled && /save failed/.test(document.querySelector('#toast')?.textContent || '') && { dis: b.disabled, active: document.activeElement?.id || document.activeElement?.tagName || '' };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(saveFailed && !saveFailed.dis && saveFailed.active !== 'smsave', `${at}: failed #smsave unlocks without stealing focus after outside tap (${JSON.stringify(saveFailed)})`);
      // Failed #smsave without leaving #smsave returns focus to #smsave
      holdSave = true;
      await page.focus('#smsave');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !!document.querySelector('#smsave')?.disabled, null, { timeout: 5000 });
      releaseSave(); releaseSave = null; holdSave = false;
      const saveKept = await page.waitForFunction(() => {
        const b = document.querySelector('#smsave');
        return b && !b.disabled && { dis: b.disabled, active: document.activeElement?.id };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(saveKept && !saveKept.dis && saveKept.active === 'smsave', `${at}: failed #smsave restores focus to #smsave (${JSON.stringify(saveKept)})`);
      saveMode = 'ok';
      await page.click('#smsave');
      await page.waitForSelector('#smsongs [data-srow]');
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

      // 6. Existing rule-based collection opens More rules automatically
      await fx.go(page, '/smart/s-rule');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smmore');
      check(await page.$eval('#smmore', (el) => el.open), `${at}: rule-based editor opens More rules`);
      await page.screenshot({ path: path.join(SHOTS, `editor-ruled-${width}.png`) });
      // Saved again untouched: what the page doesn't show is kept, and a `bookmark` rule stays one
      let put = null;
      await page.route('**/v1/smart/s-rule', async (r) => {
        if (r.request().method() === 'DELETE') {
          await new Promise((res) => setTimeout(res, 120));
          return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'delete refused' }) });
        }
        if (r.request().method() !== 'PUT') return r.fallback();
        put = JSON.parse(r.request().postData());
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(WITH_RULE) });
      });
      // Delete arming disarms after 3 s; second press locks while deleting and resets on failure
      await page.focus('#smdel');
      await page.keyboard.press('Enter');
      check((await page.textContent('#smdel')).includes('Really delete?'), `${at}: #smdel arms on first press`);
      await page.waitForFunction(() => /Delete/.test(document.querySelector('#smdel')?.textContent || '') && !document.querySelector('#smdel')?.dataset?.armed, null, { timeout: 5000 });
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      const delBusy = await page.waitForFunction(() => {
        const b = document.querySelector('#smdel');
        const s = document.querySelector('#smsave');
        return b && b.disabled && { delDis: b.disabled, saveDis: s && s.disabled };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(delBusy && delBusy.delDis && delBusy.saveDis, `${at}: #smdel locks Save and Delete while deleting (${JSON.stringify(delBusy)})`);
      const delFail = await page.waitForFunction(() => {
        const b = document.querySelector('#smdel');
        return b && !b.disabled && /delete refused/.test(document.querySelector('#toast')?.textContent || '') && { armed: !!b.dataset.armed, active: document.activeElement?.id };
      }, null, { timeout: 5000 }).then((h) => h.jsonValue());
      check(delFail && !delFail.armed && delFail.active === 'smdel', `${at}: failed #smdel resets arming and restores focus (${JSON.stringify(delFail)})`);
      await page.click('#smsave');
      for (let i = 0; i < 100 && !put; i++) await page.waitForTimeout(50);
      check(put && JSON.stringify(put.exclude.tracks) === '[77]' && put.network_limit === 40 && put.seeds.length === 1 && put.rules.length === 2 && put.rules[1].field === 'favourite' && put.rules[1].value === true, `${at}: an edit keeps what the page doesn't show (${JSON.stringify(put)})`);
      check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed) process.exit(1);
})();
