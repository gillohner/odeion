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
  matched: 2,
  unchecked: 1,
  tracks: [fx.track],
  items: [
    { uri: fx.SONG, title: fx.track.title, artist: 'Kiasmos', duration_ms: 210000, track_id: fx.track.id, plays_from: { service: 'library', kind: 'track', id: String(fx.track.id), label: 'Your library' }, sites: ['Library', 'TIDAL'], tags: ['ambient'] },
    { uri: 'https://tidal.com/track/42', title: 'Drift', artist: 'Rival Consoles', duration_ms: 190000, stream_uri: 'tidal:track:42', plays_from: { service: 'tidal', kind: 'track', id: '42', label: 'TIDAL' }, sites: ['TIDAL'], tags: ['ambient'] },
  ],
};
const WITH_RULE = {
  id: 's-rule',
  name: 'Classic techno',
  reach: 'me',
  tags: [],
  rules: [{ field: 'genre', op: 'contains', value: 'techno' }],
  matches: 'all',
  sort: 'random',
  limit: 100,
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
        '/search/tags': { body: { mine: [{ label: 'chill', count: 2 }], others: ['ambi'] } },
        '/zones': { body: [Z] },
        '/outputs': { body: [{ id: 'upnp:living', name: 'Living', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/living/queue': { body: [] },
        '/smart/s-rule': { body: WITH_RULE },
        '/smart/s-new': { body: TAGGED_COL },
        '/smart/s-rule/tracks': { body: { playlist: WITH_RULE, matched: 0, tracks: [], items: [] } },
        '/smart/s-new/tracks': { body: { playlist: TAGGED_COL, matched: 2, unchecked: 1, tracks: PREVIEW_MIX.tracks, items: PREVIEW_MIX.items } },
      };
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, zone: 'living', tracks: [fx.track], fixtures });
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
      await page.click('[data-smtagpick="ambi"]');
      check(savedPayloads.length === 0, `${at}: picking tag suggestion writes nothing`);

      // 3. Radiogroup ArrowRight moves selection and keeps focus
      await page.focus('[data-smreach="me"]');
      await page.keyboard.press('ArrowRight');
      check(await page.getAttribute('[data-smreach="following"]', 'aria-checked') === 'true', `${at}: ArrowRight selects following`);
      check(await page.evaluate(() => document.activeElement?.dataset?.smreach) === 'following', `${at}: focus stays on radio option`);

      // 4. Preview shows unified items and unchecked note, fits viewport
      await page.waitForSelector('#smuncheck');
      const uncheckText = await page.textContent('#smuncheck') || '';
      check(uncheckText.includes('left out'), `${at}: unchecked count shown (${uncheckText})`);
      check((await page.$$('#smprev [data-srow]')).length === 2, `${at}: preview renders unified library + streaming rows`);
      const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
      check(overflow === 0, `${at}: no horizontal overflow (${overflow})`);

      // 5. Save -> opens smart collection page -> Play & Shuffle send unified items
      await page.click('#smsave');
      await page.waitForSelector('#smsongs [data-srow]');
      check(savedPayloads.length === 1, `${at}: Save sent POST once`);
      check((await page.$$('#smsongs [data-srow]')).length === 2, `${at}: collection page lists both songs`);
      await page.click('#smplay');
      const deadline = Date.now() + 3000;
      while (queueRequests.length < 1 && Date.now() < deadline) await page.waitForTimeout(50);
      const q0 = queueRequests[0] && queueRequests[0].items ? queueRequests[0].items : [];
      check(
        queueRequests[0] && queueRequests[0].shuffle === false
          && q0.length === 2 && q0[0].track_id === fx.track.id && q0[1].uri === 'tidal:track:42',
        `${at}: Play queues library song and TIDAL stream in order (${JSON.stringify(queueRequests[0])})`,
      );
      await page.click('#smshuffle');
      while (queueRequests.length < 2 && Date.now() < deadline) await page.waitForTimeout(50);
      const q1 = queueRequests[1] && queueRequests[1].items ? queueRequests[1].items : [];
      const q1Ids = q1.map((x) => x.track_id != null ? `lib:${x.track_id}` : x.uri).sort();
      check(
        queueRequests[1] && queueRequests[1].shuffle === true
          && q1.length === 2 && q1Ids[0] === `lib:${fx.track.id}` && q1Ids[1] === 'tidal:track:42',
        `${at}: Shuffle queues both items (${JSON.stringify(queueRequests[1])})`,
      );

      // 6. Existing rule-based collection opens More rules automatically
      await fx.go(page, '/smart/s-rule');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smmore');
      check(await page.$eval('#smmore', (el) => el.open), `${at}: rule-based editor opens More rules`);
      await page.screenshot({ path: path.join(SHOTS, `editor-ruled-${width}.png`) });
      check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed) process.exit(1);
})();
