// Suggested tags from Pinakes across node and phone mode: item pages, Now playing, tag picker,
// Search (#tag), tag pages, smart collections (reach = suggested), and Settings.
//   node tools/ui-suggested-tags.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

// 18:04Z check: the word "suggest" must not appear in visible text, titles, or aria-labels
// on item page, Now playing, the picker, Search, or a tag's page.
async function checkNoSuggestWord(page, where, rootSel = 'body') {
  const hits = await page.evaluate((sel) => {
    const root = document.querySelector(sel) || document.body;
    const found = [];
    const re = /suggest/i;
    const vis = (el) => !!(el && el.getClientRects && el.getClientRects().length);
    if (vis(root)) {
      const txt = root.innerText || '';
      if (re.test(txt)) {
        const m = txt.match(/.{0,25}suggest.{0,25}/i);
        found.push(`text: ${JSON.stringify(m ? m[0].trim() : txt.slice(0, 60))}`);
      }
    }
    for (const el of root.querySelectorAll('[title], [aria-label]')) {
      if (!vis(el)) continue;
      for (const attr of ['title', 'aria-label']) {
        const v = el.getAttribute(attr);
        if (v && re.test(v)) found.push(`${attr}: ${JSON.stringify(v)}`);
      }
    }
    return found;
  }, rootSel);
  check(hits.length === 0, `${where}: no "suggest" in text/title/aria-label (${hits.join('; ') || 'clean'})`);
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [412, true]]) {
      const at = `${width}px`;
      let putTags = [];
      let searchUrls = [];
      let settingsPuts = [];
      let smartPayloads = [];
      let homeTagUrls = [];
      let homeTagsFetches = 0;

      const initialSugTags = [
        { label: 'euphoric', from: 'song', source_uri: fx.SONG },
        { label: 'peak-time', from: 'song', source_uri: fx.SONG },
        { label: 'frenchcore', from: 'song', source_uri: fx.SONG, credit: { field: 'genre', provider: 'musicbrainz', author: 'MusicBrainz contributors', license: 'CC-BY-NC-SA-3.0', license_url: 'https://creativecommons.org/licenses/by-nc-sa/3.0/', source_url: fx.SONG } },
        { label: 'hardcore', from: 'album', source_uri: fx.SONG },
        { label: 'uptempo', from: 'album', source_uri: fx.SONG },
        { label: 'electronic', from: 'artist', source_uri: fx.SONG },
        { label: 'rave', from: 'artist', source_uri: fx.SONG },
        { label: 'festival', from: 'artist', source_uri: fx.SONG },
        { label: 'gabber', from: 'artist', source_uri: fx.SONG },
        { label: 'happy-hardcore', from: 'artist', source_uri: fx.SONG },
      ];
      let ownTags = [{ uri: fx.SONG, label: 'euphoric', created_at: 100, synced: true }];
      let pubTags = [['peak-time', 2]];
      let mineSuggestions = [{ label: 'peak-time', origin: 'mine', count: 4 }];
      const songPage = () => ({
        ...fx.itemPage('song', 'lib-1', [fx.track]),
        // Node includes labels people already have; the UI deduplicates them.
        suggested_tags: initialSugTags,
        about: [
          { label: 'Album', value: 'Journey', href: null, kind: 'fact' },
          { label: 'Duration', value: '4:00', href: null, kind: 'fact' },
        ],
      });

      const nodeSettings = {
        contact: 'owner@example.org',
        discovery: true,
        jukebox_zone: null,
        copy_rate: 2500000,
        dev_outputs: false,
        suggested_tags: true,
        pinakes_base: 'https://pinakes.pubky.org',
        genre_tags: false,
        prefer_full: false,
        config_folders: [],
        first_steps_hidden: false,
        token_replaceable: false,
        sources_policy: 'node',
      };

      const sugStatus = {
        enabled: true,
        catalogue_on: true,
        total_songs: 1200,
        with_tags: 840,
        waiting: 120,
        cached_ok: 610,
        waiting_artists: 12,
        waiting_albums: 40,
        waiting_wanted: 5,
      };

      const npItem = { id: 1, uri: `track:${fx.track.id}`, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: fx.track.duration_ms };
      const Z = { id: 'living', name: 'Living', output: 'upnp:living', queue: [npItem], queue_index: 0, queue_version: 1, transport: 'playing', shuffle: false, repeat: 'off', volume: 50, outputs: [], now_playing: { item: npItem, elapsed_ms: 1500, duration_ms: fx.track.duration_ms } };

      const PK1 = 'ppppayyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy';
      const PK2 = 'ppppbyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy';
      const fixtures = {
        '/node/settings': { body: nodeSettings },
        '/tags/suggested/status': { body: sugStatus },
        '/discover/uri': { body: { uri: fx.SONG, indexed: true, taggers: 2, faces: { 'peak-time': [PK1, PK2] }, tags: pubTags } },
        '/item/song/lib-1/extras': { body: { related: [], concerts: [], similar: [], collections: null } },
        '/search/tags': { body: { mine: [{ label: 'peak-time', count: 4 }], others: ['frenchcore', 'classic'] } },
        '/zones': { body: [Z] },
        '/outputs': { body: [{ id: 'upnp:living', name: 'Living', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/living/queue': { body: Z.queue },
      };

      let suggFetches = 0;
      const { context, page } = await fx.create(browser, width, { mobile, zone: 'living', tracks: [fx.track], fixtures });
      await page.route('**/v1/profiles*', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: PK1, name: 'Ann', avatar: null, you: false, following: false, known: true },
          { id: PK2, name: 'Bo', avatar: null, following: true, known: true },
        ]),
      }));
      await page.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] }));
      });
      await page.route('**/v1/item/song/lib-1', async (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(songPage()),
      }));
      await page.route('**/v1/tags/suggested**', async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname !== '/v1/tags/suggested') return route.fallback();
        suggFetches++;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ tags: initialSugTags, credits: [initialSugTags[2].credit] }),
        });
      });
      await page.route('**/v1/tags/suggestions**', async (route) => {
        // Real node includes labels already on the song; the UI removes them before rendering.
        const suggested = initialSugTags.map((s) => ({ label: s.label, origin: `suggested:${s.from}`, count: 0 }));
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            mine: mineSuggestions,
            following: [{ label: 'dutch', origin: 'following', count: 2, by: ['pk1'] }],
            suggested,
            genres: [{ label: 'ambient', origin: 'genre', count: 0 }],
          }),
        });
      });
      await page.route('**/v1/tags*', async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname !== '/v1/tags') return route.fallback();
        const m = route.request().method();
        if (m === 'GET') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ tags: ownTags, homeserver: { connected: true } }),
          });
        }
        if (m === 'PUT') {
          const body = JSON.parse(route.request().postData() || '{}');
          putTags.push(body);
          const lbl = String(body.label || '').trim().toLowerCase();
          if (lbl && !ownTags.some((t) => t.label === lbl)) {
            ownTags.push({ uri: fx.SONG, label: lbl, created_at: 200, synced: true });
          }
          if (lbl && !mineSuggestions.some((s) => s.label === lbl)) {
            mineSuggestions.push({ label: lbl, origin: 'mine', count: 1 });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, label: lbl, tagged: true }) });
        }
        if (m === 'DELETE') {
          const lbl = String(u.searchParams.get('label') || '').trim().toLowerCase();
          ownTags = ownTags.filter((t) => t.label !== lbl);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, label: lbl, tagged: false }) });
        }
        return route.fallback();
      });
      await page.route('**/v1/node/settings', async (route) => {
        if (route.request().method() === 'PUT') {
          const body = JSON.parse(route.request().postData() || '{}');
          settingsPuts.push(body);
          Object.assign(nodeSettings, body);
          if (body.pinakes_base === '') nodeSettings.pinakes_base = 'https://pinakes.pubky.org';
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(nodeSettings) });
        }
        return route.fallback();
      });
      await page.route('**/v1/search*', async (route) => {
        searchUrls.push(route.request().url());
        // Node returns suggested hit BEFORE people's hit so 19-search-view.js sorting is proved.
        const hits = [
          { kind: 'song', title: 'Nightmare Fuel', subtitle: 'Artist X', id: 'tidal-42', page: 'https://tidal.com/browse/track/42', suggested: '#hardcore', keys: ['rec:42'] },
          { kind: 'song', title: 'Journey Through Time', subtitle: 'Sefa, Dr. Peacock', id: 'lib-1', track_id: 1, tagged: '#hardcore', keys: ['rec:1'] },
        ];
        return route.fulfill({
          status: 200,
          contentType: 'application/x-ndjson',
          body: JSON.stringify({ source: 'library', status: 'ok', ms: 1, hits, counts: [['song', hits.length]] }) + '\n',
        });
      });
      await page.route('**/v1/discover/explore/tags*', async (route) => {
        homeTagsFetches++;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ section: 'tags', items: [], tags: [['hardcore', 3]] }) });
      });
      await page.route('**/v1/home/tag*', async (route) => {
        homeTagUrls.push(route.request().url());
        const items = [
          { uri: fx.SONG, title: 'Journey Through Time', artist: 'Sefa, Dr. Peacock', kind: 'track', in_library: fx.track, plays_from: { service: 'library', kind: 'track', id: '1' } },
          { uri: 'https://tidal.com/browse/track/42', title: 'Nightmare Fuel', artist: 'Artist X', kind: 'track', suggested: '#hardcore' },
        ];
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ section: 'tag', items, tags: [['hardcore', 3]] }) });
      });
      const SMART_PREVIEW = {
        matched: 2,
        tracks: [fx.track],
        items: [
          { uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track: fx.track, track_id: 1, plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' }, sites: ['Your library'], tags: [], suggested: ['hardcore'], tagged_by: [] },
          { uri: 'https://tidal.com/browse/track/42', title: 'Nightmare Fuel', artist: 'Artist X', duration_ms: 195000, stream_uri: 'tidal:track:42', plays_from: { service: 'tidal', kind: 'track', id: '42', label: 'TIDAL' }, sites: ['TIDAL'], tags: [], suggested: ['hardcore'], tagged_by: [] },
        ],
      };
      await page.route('**/v1/smart/preview', async (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        smartPayloads.push(body);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SMART_PREVIEW) });
      });
      await page.route('**/v1/smart', async (route) => {
        if (route.request().method() === 'POST') {
          const body = JSON.parse(route.request().postData() || '{}');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'sm-sugg-1', ...body }) });
        }
        return route.fallback();
      });
      await page.route('**/v1/smart/sm-sugg-1/tracks', async (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ playlist: { id: 'sm-sugg-1', name: '#hardcore', reach: 'suggested', tags: ['hardcore'], match: 'any', rules: [] }, ...SMART_PREVIEW }),
      }));

      // 1. Item page: dashed suggested chips inline in #htags, folded by +N, no duplicate for person-used label,
      // Details credit "Tags: MusicBrainz, ...", no "suggest" word on page, and no right-edge overflow at 412px.
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#htags .ptag[data-htag-sugg="frenchcore"]');
      const peakCount = await page.locator('#htags [data-htag-chip="peak-time"]').count();
      check(peakCount === 1, `${at}: person-used label peak-time shown only once (${peakCount})`);
      const fcBtn = page.locator('#htags [data-htag-sugg="frenchcore"]');
      const fcTagMeta = await fcBtn.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          cls: [...el.classList].sort(),
          attrs: [...el.attributes].map((a) => a.name).sort(),
          title: el.getAttribute('title') || '',
          text: el.textContent.trim(),
          countChild: !!el.querySelector('.ptag-n'),
          faces: !!el.querySelector('.tagfaces'),
          borderStyle: cs.borderTopStyle,
          fontStyle: cs.fontStyle,
          fontWeight: cs.fontWeight,
          height: cs.height,
          padL: cs.paddingLeft,
          padR: cs.paddingRight,
          radius: cs.borderTopLeftRadius,
          color: cs.color,
          bg: cs.backgroundColor,
        };
      });
      check(fcTagMeta.cls.includes('ptag-sugg') && fcTagMeta.cls.includes('ptag'), `${at}: suggested chip has ptag + ptag-sugg classes`);
      check(!fcTagMeta.countChild && !fcTagMeta.faces, `${at}: suggested chip has no count and no faces`);
      check(await page.locator('#htags [data-htag-chip="peak-time"] .ptag-n').textContent() === '2', `${at}: human tag peak-time shows count 2`);
      check(await page.locator('#htags .tagfaces').count() === 0, `${at}: small view hides tagger faces inline`);
      check(fcTagMeta.text === 'frenchcore', `${at}: suggested chip text matches normal tag without # (${fcTagMeta.text})`);
      check(fcTagMeta.borderStyle === 'dashed' && fcTagMeta.fontStyle === 'normal' && fcTagMeta.fontWeight === '500', `${at}: dashed border, normal style, medium weight`);
      check(await page.$('.suggested-row') === null, `${at}: no separate Suggested row`);

      const overflowItem = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(!overflowItem, `${at}: item page has no horizontal overflow`);

      // Check +N folding inside hero group
      const hasHeroMore = await page.locator('#htags [data-htag-more="song"]:visible').count() > 0;
      if (mobile) {
        check(hasHeroMore, `${at}: narrow hero folds tags with +N`);
      }
      const creditText = await page.textContent('.credit') || '';
      check(creditText.startsWith('Tags: MusicBrainz, ') && creditText.includes('CC-BY-NC-SA-3.0'), `${at}: Details carries "Tags: MusicBrainz, ..." credit (${creditText})`);
      await checkNoSuggestWord(page, `${at} item page`);
      await fx.cleanCopy(page);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `after-item-${width}.png`), fullPage: true });

      // +N opens Tag sheet where remaining labels & human tagger faces live
      if (hasHeroMore) {
        await page.click('#htags [data-htag-more="song"]');
        await page.waitForSelector('dialog.tagsheet[open]');
        check(await page.locator('dialog.tagsheet [data-tsheet-open="happy-hardcore"], dialog.tagsheet [data-tsheet-sugg="happy-hardcore"]').first().isVisible(), `${at}: +N opens Tag sheet with remaining tags`);
        check(await page.locator('dialog.tagsheet .tsheet-item[data-label="peak-time"] .tagfaces').count() === 1, `${at}: Tag sheet shows tagger faces for human tag peak-time`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog.tagsheet[open]'));
      }

      // 2. Tag picker (+ button): no "Suggested" heading, no origin tooltip, tap #frenchcore converts it to own tag immediately
      await page.click('[data-htag-plus="song"]');
      await page.waitForSelector('.htag-sugg [data-tsugg="frenchcore"]');
      check(await page.locator('[data-torigin="suggested"]').count() === 0, `${at}: tag picker has no Suggested group heading`);
      const pickBtnTitle = await page.getAttribute('.htag-sugg [data-tsugg="frenchcore"]', 'title');
      const pickBtnCls = await page.getAttribute('.htag-sugg [data-tsugg="frenchcore"]', 'class');
      check(pickBtnTitle === '#frenchcore' && !pickBtnCls.includes('tag-sugg'), `${at}: picker lists Pinakes chips as normal chips without origin (${pickBtnTitle}, ${pickBtnCls})`);
      if (mobile) {
        const chipH = await page.locator('.tag-sugg-groups [data-tsugg="frenchcore"]').evaluate((el) => el.getBoundingClientRect().height);
        check(chipH >= 43.5, `${at}: phone picker chip keeps >=44px height (${chipH})`);
      }
      await checkNoSuggestWord(page, `${at} tag picker`);
      if (SHOTS && width === 412) await page.screenshot({ path: path.join(SHOTS, `after-picker-${width}.png`), fullPage: true });

      await page.click('.htag-sugg [data-tsugg="frenchcore"]');
      await page.waitForSelector('#htags .ptag.own[data-htag-chip="frenchcore"]');
      check(putTags.some((p) => p.label === 'frenchcore' && p.track_id === 1), `${at}: tapping #frenchcore in picker sends PUT /tags`);
      check(await page.locator('#htags [data-htag-chip="frenchcore"], #htags [data-htag-sugg="frenchcore"]').count() === 1, `${at}: tapped tag moves to own tags without duplicate`);

      // Check picker no longer offers frenchcore once tagged
      await page.click('[data-htag-plus="song"]');
      await page.waitForSelector('.htag-sugg [data-tsugg]');
      check(await page.locator('.htag-sugg [data-tsugg="frenchcore"]').count() === 0, `${at}: newly tagged frenchcore gone from picker`);
      await page.keyboard.press('Escape');

      // 3. Open Now playing, verify suggested tags inline in .np-tags folded with +N, then close
      await page.waitForSelector('#np .np-art');
      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      if (mobile) {
        await page.waitForSelector('#nowplaying [data-npsheet="more"]:visible');
        await page.click('#nowplaying [data-npsheet="more"]');
        await page.waitForSelector('#npbsheet[data-tab="more"]');
      } else {
        await page.waitForSelector('#nowplaying .np-sheet-tabs [data-npsheet="tags"]:visible');
        await page.click('#nowplaying .np-sheet-tabs [data-npsheet="tags"]');
        await page.waitForSelector('#nowplaying .np-sheet-tabs [data-npsheet="tags"].on');
      }
      await page.waitForSelector('.np-tags [data-np-tag="hardcore"]');
      await page.waitForSelector('#nptagsugg [data-tsugg="dutch"]');
      check(await page.locator('.np-tags [data-np-tag="euphoric"]').count() === 1, `${at}: Now playing deduplicates person-used euphoric tag`);
      check(await page.locator('#nptagsugg [data-tsugg="euphoric"]').count() === 0, `${at}: Now playing picker excludes already-applied euphoric tag`);
      check(await page.$('#npsuggrow') === null, `${at}: Now playing has no separate Suggested strip`);
      check(await page.$('#nowplaying [data-npsugg-more]') !== null, `${at}: Now playing folds extra tags with +N`);
      await checkNoSuggestWord(page, `${at} Now playing`, '#nowplaying');
      await fx.cleanCopy(page);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `after-now-playing-${width}.png`) });
      const suggBeforeMore = suggFetches;
      await page.click('#nowplaying [data-npsugg-more]');
      await page.waitForSelector('dialog.tagsheet[open]');
      check(suggFetches === suggBeforeMore && await page.locator('dialog.tagsheet [data-tsheet-sugg="happy-hardcore"], dialog.tagsheet [data-tsheet-open="happy-hardcore"]').first().isVisible(), `${at}: Now playing +N opens Tag sheet without refetching suggestions`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog.tagsheet[open]'));
      if (await page.$('#npbsheet:not([hidden])')) {
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('#npbsheet:not([hidden])'));
      }
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('nowplaying')?.hidden === true);

      // 4. Opening /tag/hardcore from Tag sheet (people's matches first, no filter chip, no "suggest")
      await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
      await page.waitForSelector('dialog.tagsheet[open]');
      await page.click('dialog.tagsheet [data-tsheet-sugg="hardcore"]');
      await page.waitForSelector('dialog.tagsheet [data-tsheet-open="hardcore"]');
      await page.click('dialog.tagsheet [data-tsheet-open="hardcore"]');
      await page.waitForSelector('#tagbody .srow');
      check(page.url().includes('/tag/hardcore'), `${at}: tapping suggested chip opens tag page (/tag/hardcore)`);
      check(await page.$('#tagsuggfilt') === null, `${at}: tag page has no Suggested tags filter chip`);
      check(!homeTagUrls.some((u) => u.includes('suggested=false')), `${at}: tag page does not suppress suggested matches`);
      const tagRowTitles = await page.$$eval('#tagbody .srow .name', (els) => els.map((e) => e.textContent.trim()));
      check(tagRowTitles[0] === 'Journey Through Time' && tagRowTitles[1] === 'Nightmare Fuel', `${at}: people match comes first on tag page (${tagRowTitles.join(' -> ')})`);
      await checkNoSuggestWord(page, `${at} tag page`);
      await fx.cleanCopy(page);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `after-tag-${width}.png`), fullPage: true });

      // 5. Search (#hardcore): compare suggested chip vs uncounted normal chip (#classic), no filter chip, people's matches first
      const searchBox = page.locator('#search');
      await searchBox.fill('#hardcore');
      await searchBox.press('Enter');
      await page.waitForSelector('[data-skind="song"] .srow');
      check(await page.$('[data-suggfilter]') === null, `${at}: Search has no Suggested tags filter chip`);
      check(!searchUrls.some((u) => u.includes('suggested=false')), `${at}: Search does not suppress suggested matches`);
      const rowTitles = await page.$$eval('[data-skind="song"] .srow .name', (els) => els.map((e) => e.textContent.trim()));
      check(rowTitles[0] === 'Journey Through Time' && rowTitles[1] === 'Nightmare Fuel', `${at}: people match comes first in Search (${rowTitles.join(' -> ')})`);
      const songText = await page.textContent('[data-skind="song"]') || '';
      const row2Text = await page.locator('[data-skind="song"] .srow').nth(1).textContent() || '';
      check(songText.includes('tagged #hardcore') && row2Text.includes('tagged #hardcore') && !songText.includes('suggested'), `${at}: Search second row uses normal "tagged #hardcore" text without "suggested" (${row2Text.trim()})`);

      // Verify identical computed styles & attributes between item suggested chip and normal uncounted tagChip in Search (#stags classic)
      const normChip = page.locator('#stags [data-stag="classic"]');
      const normMeta = await normChip.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          cls: [...el.classList].sort(),
          attrs: [...el.attributes].map((a) => a.name).sort(),
          borderStyle: cs.borderTopStyle,
          fontStyle: cs.fontStyle,
          height: cs.height,
          padL: cs.paddingLeft,
          padR: cs.paddingRight,
          radius: cs.borderTopLeftRadius,
          color: cs.color,
        };
      });
      check(fcTagMeta.cls.filter((c) => c !== 'ptag-sugg').join(',') === normMeta.cls.join(','), `${at}: suggested chip shares base ptag class with normal uncounted chip`);
      check(fcTagMeta.height === normMeta.height && fcTagMeta.padL === normMeta.padL && fcTagMeta.padR === normMeta.padR && fcTagMeta.radius === normMeta.radius && fcTagMeta.color === normMeta.color, `${at}: suggested chip height, padding, radius and colour match normal uncounted chip`);
      check(fcTagMeta.attrs.filter((a) => !a.startsWith('data-htag') && a !== 'aria-pressed' && a !== 'aria-label').join(',') === normMeta.attrs.filter((a) => !a.startsWith('data-stag')).join(','), `${at}: suggested chip attribute set matches normal uncounted chip`);

      await checkNoSuggestWord(page, `${at} Search`);
      await fx.cleanCopy(page);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `after-search-${width}.png`), fullPage: true });

      // 6. Smart collections editor: "Suggested" one-word choice (no explanation), off by default, preview shows matching songs
      await fx.go(page, '/tag/hardcore');
      await page.waitForSelector('#tagmkcol');
      await page.click('#tagmkcol');
      await page.waitForSelector('[data-smreach="suggested"]');
      const smReachBtn = page.locator('[data-smreach="suggested"]');
      check(await smReachBtn.getAttribute('aria-checked') === 'false', `${at}: Suggested reach off by default`);
      check((await smReachBtn.textContent()).trim() === 'Suggested', `${at}: Smart reach option is one word "Suggested" without explanation (${await smReachBtn.textContent()})`);
      check(await smReachBtn.locator('.reach-hint').count() === 0, `${at}: Suggested reach has no hint explanation`);
      if (mobile) {
        const smH = await smReachBtn.evaluate((el) => el.getBoundingClientRect().height);
        check(smH >= 44, `${at}: Suggested reach target height >= 44px on phone (${smH})`);
      }

      await smReachBtn.click();
      await page.waitForSelector('#smprev .srow');
      check(smartPayloads.some((p) => p.reach === 'suggested'), `${at}: picking Suggested reach previews with reach=suggested`);
      const prevRows = await page.locator('#smprev .srow').count();
      check(prevRows === 2, `${at}: Smart preview shows matching songs below (${prevRows})`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `after-smart-${width}.png`), fullPage: true });

      await page.click('#smsave');
      await page.waitForSelector('#smsongs .srow');
      const smTitleText = await page.textContent('.main .hero') || '';
      check(!smTitleText.includes('tagged by Suggested'), `${at}: Smart collection page avoids "tagged by Suggested"`);

      // 7. Settings -> This node: Suggested tags switch, count line, and Pinakes server under Advanced fold
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-tags [data-tag-open="hardcore"]');
      const homeBeforeOff = homeTagsFetches;
      await searchBox.fill('#hardcore');
      await searchBox.press('Enter');
      await page.waitForSelector('[data-skind="song"] .srow');
      const searchBeforeOff = searchUrls.length;
      if (mobile) { await page.click('#me'); await page.getByRole('menuitem', { name: 'Settings' }).click(); }
      else await page.click('.sidebar [data-view="settings"]');
      await page.waitForSelector('#settab-node');
      await page.click('#settab-node');
      await page.waitForSelector('#sugtags:visible');
      await page.waitForFunction(() => (document.querySelector('#sugstatus')?.textContent || '').includes('840 of 1,200'));
      const stText = await page.textContent('#sugstatus') || '';
      check(stText.includes('840 of 1,200 songs have suggested tags'), `${at}: Settings count line reads ${stText}`);
      check((await page.getAttribute('#sugadv', 'open')) === null, `${at}: Pinakes server is collapsed under Advanced by default`);
      check((await page.textContent('#sugadv summary') || '').trim() === 'Advanced', `${at}: Fold summary is "Advanced"`);
      const settingsCopy = await page.textContent('.main') || '';
      check(!settingsCopy.includes('/v1') && !settingsCopy.includes('config default'), `${at}: Settings copy uses plain words without developer jargon`);
      await page.locator('#sugtags').scrollIntoViewIfNeeded();
      await fx.cleanCopy(page);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `after-settings-${width}.png`), fullPage: true });

      // P4: Switching suggested_tags off clears kept Discover + Search answers; refilling them and then
      // changing pinakes_base clears them again independently.
      await page.click('#sugtags');
      await page.waitForTimeout(100);
      check(settingsPuts.some((b) => b.suggested_tags === false), `${at}: toggling switch sends suggested_tags=false`);

      if (mobile) await page.click('[data-bnav="search"]');
      else await page.click('.sidebar [data-view="search"]');
      await page.waitForSelector('#ex-tags [data-tag-open="hardcore"]');
      check(homeTagsFetches > homeBeforeOff, `${at}: switching suggested_tags off invalidates Discover kept answer (${homeBeforeOff} -> ${homeTagsFetches})`);
      await searchBox.fill('#hardcore');
      await searchBox.press('Enter');
      await page.waitForSelector('[data-skind="song"] .srow');
      check(searchUrls.length > searchBeforeOff, `${at}: switching suggested_tags off invalidates kept Search answers (${searchBeforeOff} -> ${searchUrls.length})`);

      const homeAfterOff = homeTagsFetches;
      const searchAfterOff = searchUrls.length;
      if (mobile) { await page.click('#me'); await page.getByRole('menuitem', { name: 'Settings' }).click(); }
      else await page.click('.sidebar [data-view="settings"]');
      await page.waitForSelector('#settab-node');
      await page.click('#settab-node');
      await page.waitForSelector('#sugadv');
      await page.click('#sugadv summary');
      await page.waitForSelector('#pinakesbase:visible');
      check(await page.inputValue('#pinakesbase') === 'https://pinakes.pubky.org', `${at}: Advanced fold shows Pinakes server URL`);
      await page.fill('#pinakesbase', 'https://pinakes.staging.pubky.app');
      await page.click('#pinakessave');
      await page.waitForTimeout(100);
      check(settingsPuts.some((b) => b.pinakes_base === 'https://pinakes.staging.pubky.app'), `${at}: saving Pinakes URL inside Advanced updates node settings`);

      if (mobile) await page.click('[data-bnav="search"]');
      else await page.click('.sidebar [data-view="search"]');
      await page.waitForSelector('#ex-tags [data-tag-open="hardcore"]');
      check(homeTagsFetches > homeAfterOff, `${at}: changing pinakes_base invalidates refilled Discover answer (${homeAfterOff} -> ${homeTagsFetches})`);
      await searchBox.fill('#hardcore');
      await searchBox.press('Enter');
      await page.waitForSelector('[data-skind="song"] .srow');
      check(searchUrls.length > searchAfterOff, `${at}: changing pinakes_base invalidates refilled Search answers (${searchAfterOff} -> ${searchUrls.length})`);

      await context.close();
    }

    // P3 + S6: Empty suggested_tags on modern node does not re-fetch; older node empty answer
    // does not redraw open picker; one 404 in Now Playing does not disable /tags/suggested on
    // subsequent songs.
    {
      let suggAsks = 0;
      let releaseEmptySugg;
      let s6Started = false;
      const emptyHeld = new Promise((res) => { releaseEmptySugg = res; });
      const baseSong = {
        ...fx.itemPage('song', 'lib-1', [fx.track]),
        about: [{ label: 'Duration', value: '4:00', href: null, kind: 'fact' }],
      };
      const t2 = { ...fx.track, id: 2, title: 'Next Song', canonical: 'https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222' };
      const np1 = { id: 1, uri: `track:${fx.track.id}`, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: fx.track.duration_ms };
      const np2 = { id: 2, uri: `track:${t2.id}`, title: t2.title, artist: 'Artist B', album: 'LP 2', duration_ms: 190000 };
      const mkZone = (idx, item) => ({ id: 'living', name: 'Living', output: 'upnp:living', queue: [np1, np2], queue_index: idx, queue_version: idx + 1, transport: 'playing', shuffle: false, repeat: 'off', volume: 50, outputs: [], now_playing: { item, elapsed_ms: 1500, duration_ms: item.duration_ms } });
      let liveWs = null;
      const { context, page } = await fx.create(browser, 1280, {
        zone: 'living',
        tracks: [fx.track, t2],
        fixtures: {
          '/tags': { body: { tags: [], homeserver: { connected: true } } },
          '/discover/uri': { body: { uri: fx.SONG, indexed: false, taggers: 0, faces: {}, tags: [] } },
          '/item/song/lib-1/extras': { body: { related: [], concerts: [], similar: [], collections: null } },
          '/tags/suggestions': { body: { mine: [{ label: 'ambient', origin: 'mine', count: 1 }], following: [], suggested: [], genres: [] } },
          '/library/tracks/2': { body: t2 },
          '/zones': { body: [mkZone(0, np1)] },
          '/outputs': { body: [{ id: 'upnp:living', name: 'Living', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
          '/zones/living/queue': { body: [np1, np2] },
        },
      });
      await page.routeWebSocket(/\/v1\/events/, (ws) => {
        liveWs = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [mkZone(0, np1)] }));
      });
      await page.route('**/v1/item/song/lib-2', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...baseSong, suggested_tags: [] }) }));
      await page.route('**/v1/item/song/lib-3', (r) => { const old = { ...baseSong }; delete old.suggested_tags; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(old) }); });
      await page.route('**/v1/tags/suggested**', async (r) => {
        const u = new URL(r.request().url());
        suggAsks++;
        if (s6Started && u.searchParams.get('track_id') === '1') {
          return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
        }
        if (s6Started && u.searchParams.get('track_id') === '2') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [{ label: 'breakbeat', from: 'song', source_uri: fx.SONG }], credits: [] }) });
        }
        await emptyHeld;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [], credits: [] }) });
      });
      await fx.go(page, '/song/lib-2');
      await page.waitForSelector('[data-htag-plus="song"]');
      check(suggAsks === 0, `P3: modern node with suggested_tags=[] does not call /v1/tags/suggested (${suggAsks})`);

      await fx.go(page, '/song/lib-3');
      await page.waitForSelector('[data-htag-plus="song"]');
      await page.click('[data-htag-plus="song"]');
      await page.waitForSelector('[data-htag-add="song"]');
      await page.evaluate(() => { window.__htagsGroup = document.querySelector('#htags .tgroup'); });
      releaseEmptySugg();
      await page.waitForTimeout(100);
      const sameHtagsNode = await page.evaluate(() => document.querySelector('#htags .tgroup') === window.__htagsGroup);
      check(await page.locator('[data-htag-add="song"]').isVisible() && sameHtagsNode, 'P3: empty /v1/tags/suggested reply does not redraw #htags or close picker');

      // S6: One 404 on track 1 in Now Playing must not suppress /tags/suggested on track 2
      suggAsks = 0;
      s6Started = true;
      await page.waitForSelector('#np .np-art');
      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await page.waitForSelector('#nowplaying .np-sheet-tabs [data-npsheet="tags"]:visible');
      await page.click('#nowplaying .np-sheet-tabs [data-npsheet="tags"]');
      await page.waitForTimeout(120);
      liveWs.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 0, zones: [mkZone(1, np2)] }));
      await page.waitForSelector('.np-tags [data-np-tag="breakbeat"]');
      check(suggAsks >= 2 && await page.locator('.np-tags [data-np-tag="breakbeat"]').isVisible(), `S6: Now Playing asks /v1/tags/suggested on track 2 even after 404 on track 1 (asks=${suggAsks})`);
      await context.close();
    }

    // 8. Phone mode fixture check (412px, without 'library' capability): item page, S5 saved-collection
    // reach restrictions, and Settings Advanced fold + P1 reset/cache invalidation
    {
      let phonePuts = [];
      let phoneFailNext = false;
      let phoneHomeTagsFetches = 0;
      let phoneSearchFetches = 0;
      let phoneState = { enabled: true, pinakes_base: 'https://pinakes.pubky.org', cached_ok: 14, waiting: 2, catalogue_on: false };
      const phoneSugg = [
        { label: 'dub-techno', from: 'song', source_uri: fx.SONG, credit: { field: 'genre', provider: 'musicbrainz', author: 'MusicBrainz contributors', license: 'CC-BY-NC-SA-3.0', license_url: 'https://creativecommons.org/licenses/by-nc-sa/3.0/', source_url: fx.SONG } },
      ];
      const phoneSong = {
        ...fx.itemPage('song', 'lib-1', [fx.track]),
        suggested_tags: phoneSugg,
        about: [{ label: 'Duration', value: '4:00', href: null, kind: 'fact' }],
      };
      const { context, page } = await fx.create(browser, 412, {
        mobile: true,
        fixtures: {
          '/info': { body: { name: 'Odeion phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'suggested-tags'] } },
          '/me': { body: { role: 'owner', key: null, zones: null } },
          '/sources': { body: [] },
          '/tags': { body: { tags: [], homeserver: { connected: false } } },
          '/discover/uri': { body: { uri: fx.SONG, indexed: false, taggers: 0, faces: {}, tags: [] } },
          '/item/song/lib-1': { body: phoneSong },
          '/item/song/lib-1/extras': { body: { related: [], concerts: [], similar: [], collections: null } },
          '/phone/storage': { body: { on: false, total: 0, uploaded: 0, cant: 0 } },
          '/smart/sm-me': { body: { id: 'sm-me', name: 'My Dub', reach: 'me', tags: ['dub-techno'], match: 'any', rules: [], matches: 'all', sort: 'random', limit: 100 } },
          '/smart/sm-me/tracks': { body: { playlist: { id: 'sm-me', name: 'My Dub', reach: 'me', tags: ['dub-techno'], match: 'any', rules: [] }, matched: 1, tracks: [fx.track], items: [] } },
          '/smart/sm-sugg': { body: { id: 'sm-sugg', name: 'Suggested Dub', reach: 'suggested', tags: ['dub-techno'], match: 'any', rules: [], matches: 'all', sort: 'random', limit: 100 } },
          '/smart/sm-sugg/tracks': { body: { playlist: { id: 'sm-sugg', name: 'Suggested Dub', reach: 'suggested', tags: ['dub-techno'], match: 'any', rules: [] }, matched: 1, tracks: [fx.track], items: [] } },
        },
      });
      await page.route('**/v1/discover/explore/trending-songs*', (r) => {
        phoneHomeTagsFetches++;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ section: 'trending-songs', items: [{ uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111177', title: 'Fresh Dub Cut', artist: 'Sefa', kind: 'track' }], tags: [] }) });
      });
      await page.route('**/v1/search*', (r) => {
        phoneSearchFetches++;
        return r.fulfill({
          status: 200,
          contentType: 'application/x-ndjson',
          body: JSON.stringify({ source: 'library', status: 'ok', ms: 1, hits: [{ kind: 'song', title: 'Journey', id: 'lib-1', track_id: 1, suggested: '#dub-techno' }], counts: [['song', 1]] }) + '\n',
        });
      });
      await page.route('**/v1/smart/preview', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ matched: 1, tracks: [fx.track], items: [] }) }));
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#htags [data-htag-sugg="dub-techno"]');
      check((await page.textContent('#htags [data-htag-sugg="dub-techno"]') || '') === 'dub-techno', 'phone 412px: song page renders uncounted dashed suggested chip without library capability');
      check((await page.textContent('.credit') || '').startsWith('Tags: MusicBrainz, '), 'phone 412px: song page renders "Tags: MusicBrainz, ..." credit');
      await checkNoSuggestWord(page, 'phone 412px item page');
      await fx.cleanCopy(page);

      // S5: Editing existing phone collections hides "Suggested" when saved with reach="me",
      // shows only "Suggested" when saved with reach="suggested", and offers all for new ones.
      await fx.go(page, '/smart/sm-me');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('[data-smreach="me"]');
      check(await page.locator('[data-smreach="suggested"]').count() === 0, 'S5 phone 412px: saved non-suggested collection hides "Suggested" reach');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-smart-edit-me-412.png'), fullPage: true });
      await fx.go(page, '/smart/sm-sugg');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('[data-smreach="suggested"]');
      check(await page.locator('[data-smreach="me"]').count() === 0 && await page.locator('[data-smreach="suggested"]').count() === 1, 'S5 phone 412px: saved Suggested collection keeps only "Suggested" reach without explanation');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'phone-smart-edit-sugg-412.png'), fullPage: true });
      await fx.go(page, '/playlists');
      await page.waitForSelector('#smartnew');
      await page.click('#smartnew');
      await page.waitForSelector('[data-smreach="me"]');
      check(await page.locator('[data-smreach="suggested"]').count() === 1 && await page.locator('[data-smreach="all"]').count() === 1, 'S5 phone 412px: new phone collection offers both Suggested and other reaches');

      await page.route('**/v1/tags/suggested/settings', async (route) => {
        if (route.request().method() === 'PUT') {
          if (phoneFailNext) {
            phoneFailNext = false;
            return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'save failed' }) });
          }
          const body = JSON.parse(route.request().postData() || '{}');
          phonePuts.push(body);
          Object.assign(phoneState, body);
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(phoneState) });
      });
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-trending-songs .srow');
      const phoneSearchBox = page.locator('#search');
      await phoneSearchBox.fill('#dub-techno');
      await phoneSearchBox.press('Enter');
      await page.waitForSelector('[data-skind="song"] .srow');
      const phoneHomeBefore = phoneHomeTagsFetches;
      const phoneSearchBefore = phoneSearchFetches;

      await page.click('#me');
      await page.waitForSelector('#settab-accounts');
      await page.click('#settab-accounts');
      await page.waitForSelector('#phonesugtags:visible');
      await page.waitForFunction(() => (document.querySelector('#phonesugstatus')?.textContent || '').includes('14 items'));
      check((await page.textContent('#phonesugstatus') || '').includes('14 items with suggested tags'), 'phone 412px: Settings shows quiet count line');
      check((await page.getAttribute('#phonesugadv', 'open')) === null, 'phone 412px: Pinakes server is collapsed under Advanced by default');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'after-phone-settings-412.png'), fullPage: true });

      // P1: Failed phone Pinakes save and failed reset both keep typed address (`dataset.dirty`)
      await page.click('#phonesugadv summary');
      await page.waitForSelector('#phonepinakesbase:visible');
      phoneFailNext = true;
      await page.fill('#phonepinakesbase', 'https://typed-keep.invalid');
      await page.click('#phonepinakessave');
      await page.waitForTimeout(100);
      phoneFailNext = true;
      await page.click('#phonepinakesreset');
      await page.waitForTimeout(100);
      // Toggling the switch runs paintPhoneSug() which overwrites #phonepinakesbase unless dataset.dirty stayed '1'
      await page.click('#phonesugtags');
      await page.waitForTimeout(100);
      check(await page.inputValue('#phonepinakesbase') === 'https://typed-keep.invalid', 'P1 phone 412px: typed Pinakes URL stays across failed save, failed reset, and paintPhoneSug');
      check(phonePuts.some((b) => b.enabled === false), 'phone 412px: Suggested tags switch calls PUT /tags/suggested/settings');

      // Phone P4 (1): switching #phonesugtags off alone invalidates Home & Search caches (in-app nav, no reload)
      await page.click('[data-bnav="search"]');
      await page.waitForSelector('#ex-trending-songs .srow');
      check(phoneHomeTagsFetches > phoneHomeBefore, `P4 phone 412px: switching #phonesugtags off invalidates Discover kept cache (${phoneHomeBefore} -> ${phoneHomeTagsFetches})`);
      await phoneSearchBox.fill('#dub-techno');
      await phoneSearchBox.press('Enter');
      await page.waitForSelector('[data-skind="song"] .srow');
      check(phoneSearchFetches > phoneSearchBefore, `P4 phone 412px: switching #phonesugtags off invalidates kept Search answers (${phoneSearchBefore} -> ${phoneSearchFetches})`);

      // Phone P4 (2): changing #phonepinakesbase alone invalidates refilled Discover & Search caches
      const phoneHomeMid = phoneHomeTagsFetches;
      const phoneSearchMid = phoneSearchFetches;
      await page.click('#me');
      await page.waitForSelector('#settab-accounts');
      await page.click('#settab-accounts');
      await page.waitForSelector('#phonesugadv');
      await page.click('#phonesugadv summary');
      await page.fill('#phonepinakesbase', 'https://pinakes.staging.pubky.app');
      await page.click('#phonepinakessave');
      await page.waitForTimeout(100);
      check(phonePuts.some((b) => b.pinakes_base === 'https://pinakes.staging.pubky.app'), 'phone 412px: saving Pinakes URL inside Advanced updates phone settings');
      await page.click('[data-bnav="search"]');
      await page.waitForSelector('#ex-trending-songs .srow');
      check(phoneHomeTagsFetches > phoneHomeMid, `P4 phone 412px: changing phone pinakes_base alone invalidates refilled Discover cache (${phoneHomeMid} -> ${phoneHomeTagsFetches})`);
      await phoneSearchBox.fill('#dub-techno');
      await phoneSearchBox.press('Enter');
      await page.waitForSelector('[data-skind="song"] .srow');
      check(phoneSearchFetches > phoneSearchMid, `P4 phone 412px: changing phone pinakes_base alone invalidates refilled Search answers (${phoneSearchMid} -> ${phoneSearchFetches})`);

      await fx.cleanCopy(page);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed) process.exit(1);
})();
