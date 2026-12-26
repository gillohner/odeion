// Suggested songs on hand-made collections and smart collections:
//   * 10 items per page, Play + "+" + "Not this" on each, "Show others"
//   * Truthful one-line reasons, 0 mutations before a tap
//   * "+" adds to hand-made collection and pins to smart collection
//   * Mobile 412px >= 44px tap targets and zero horizontal overflow
//   node tools/ui-collection-suggestions.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [412, true]]) {
      const at = `${width}px`;
      let plAdded = 0;
      let plDismissed = 0;
      let smPinned = 0;
      const offsetSeen = [];

      const plUri = 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111';
      const makeSugs = (offset) => Array.from({ length: offset ? 4 : 10 }, (_, k) => ({
        uri: `https://musicbrainz.org/recording/99990000-0000-4000-8000-${String(offset + k + 1).padStart(12, '0')}`,
        title: `Suggested Tune ${offset + k + 1}`,
        artist: `Artist ${offset + k + 1}`,
        duration_ms: 205000,
        track_id: 100 + offset + k + 1,
        plays_from: 'library',
        reason: k === 0 ? '#dub by Ana, like 4 songs here' : (k === 1 ? 'TIDAL radio after “Teardrop”' : `More by Artist ${offset + k + 1}`),
        sources_count: k === 0 ? 2 : 1,
      }));
      let plItems = [{ uri: plUri, added_at: 1 }];
      let plDismissedSet = new Set();
      let smPinnedList = [];

      const { context, page } = await fx.create(browser, width, {
        mobile,
        tracks: [fx.track],
        fixtures: {
          ...(mobile ? { '/info': { body: { name: 'Phone', version: '0', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'suggested-tags'] } } } : {}),
        },
      });

      await page.route('**/v1/playlists/pl-1/suggestions/dismiss', async (route) => {
        plDismissed++;
        const b = JSON.parse(route.request().postData() || '{}');
        plDismissedSet.add(b.uri);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ dismissed: b.uri }) });
      });
      await page.route('**/v1/playlists/pl-1/suggestions*', async (route) => {
        const u = new URL(route.request().url());
        const offset = Number(u.searchParams.get('offset') || '0');
        offsetSeen.push(offset);
        const list = makeSugs(offset).filter((x) => !plDismissedSet.has(x.uri) && !plItems.some((it) => it.uri === x.uri));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ items: list, total: 14, offset, has_more: true, next_offset: offset === 0 ? 10 : 0 }),
        });
      });
      await page.route('**/v1/playlists/pl-1/items', async (route) => {
        plAdded++;
        const b = JSON.parse(route.request().postData() || '{}');
        const uri = (b.uris && b.uris[0]) || `track:${(b.track_ids && b.track_ids[0]) || 999}`;
        plItems.push({ uri, added_at: plAdded + 1 });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            summary: { id: 'pl-1', name: 'Night Dub', items: plItems.length, visibility: 'private', synced: true, covers: [], layout: 'list', tracks_only: true },
            playlist: { name: 'Night Dub', items: plItems, created_at: 1, updated_at: 2 },
            tracks: plItems.map((_, i) => (i === 0 ? fx.track : { ...fx.track, id: 101 + i, title: `Suggested Tune ${i}` })),
            entries: plItems.map((it, i) => ({ index: i, uri: it.uri, kind: 'track', added_at: it.added_at, track: i === 0 ? fx.track : { ...fx.track, id: 101 + i, title: `Suggested Tune ${i}` } })),
            local_tracks: [],
          }),
        });
      });
      await page.route('**/v1/playlists/pl-1/play-from', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            order: { order: ['library'], services: [] },
            own_order: false,
            items: plItems.map((it, i) => ({ index: i, uri: it.uri, title: i === 0 ? fx.track.title : 'Suggested Tune 1', artist: 'Sefa', plays_from: { service: 'library', label: 'Library' }, sources: [] })),
          }),
        });
      });
      await page.route('**/v1/playlists/pl-1', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            summary: { id: 'pl-1', name: 'Night Dub', items: plItems.length, visibility: 'private', synced: true, covers: [], layout: 'list', tracks_only: true },
            playlist: { name: 'Night Dub', items: plItems, created_at: 1, updated_at: 2 },
            tracks: plItems.map((_, i) => (i === 0 ? fx.track : { ...fx.track, id: 101 + i, title: `Suggested Tune ${i}` })),
            entries: plItems.map((it, i) => ({ index: i, uri: it.uri, kind: 'track', added_at: it.added_at, track: i === 0 ? fx.track : { ...fx.track, id: 101 + i, title: `Suggested Tune ${i}` } })),
            local_tracks: [],
          }),
        });
      });

      await page.route('**/v1/smart/sm-1/tracks', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            playlist: { id: 'sm-1', name: 'Dub Rules', reach: 'me', tags: ['dub'], pinned: smPinnedList, rules: [], matches: 'all', sort: 'random', limit: 100 },
            matched: 1 + smPinnedList.length,
            tracks: [fx.track],
            items: [{ uri: plUri, track: fx.track, track_id: fx.track.id, plays_from: { service: 'library', label: 'Library' }, sources: [] }, ...smPinnedList.map((u, k) => ({ uri: u, title: `Pinned Tune ${k + 1}`, artist: 'Artist 1', plays_from: { service: 'library', label: 'Library' }, sources: [] }))],
          }),
        });
      });
      await page.route('**/v1/smart/sm-1/suggestions*', async (route) => {
        const list = makeSugs(0).filter((x) => !smPinnedList.includes(x.uri));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ items: list, total: 10, offset: 0, has_more: false }),
        });
      });
      await page.route('**/v1/smart/sm-1/pin', async (route) => {
        smPinned++;
        const b = JSON.parse(route.request().postData() || '{}');
        smPinnedList.push(b.uri);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'sm-1', name: 'Dub Rules', reach: 'me', tags: ['dub'], pinned: smPinnedList, rules: [], matches: 'all', sort: 'random', limit: 100 }),
        });
      });

      await fx.go(page, '/playlist/pl-1');
      await page.waitForSelector('#plsuggest .srow [data-sgadd="0"]');
      check(plAdded === 0 && plDismissed === 0, `${at}: zero collection changes before a tap`);

      const st = await page.evaluate(() => {
        const sec = document.getElementById('plsuggest');
        const rows = [...sec.querySelectorAll('.srow')];
        const adds = [...sec.querySelectorAll('[data-sgadd]')];
        const nos = [...sec.querySelectorAll('[data-sgno]')];
        return {
          heading: sec.querySelector('h3')?.textContent?.trim(),
          rows: rows.length,
          firstReason: rows[0]?.querySelector('.sub:last-of-type')?.textContent?.trim() || '',
          addMinH: Math.min(...adds.map((b) => b.getBoundingClientRect().height)),
          noMinH: Math.min(...nos.map((b) => b.getBoundingClientRect().height)),
          overflow: Math.max(document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        };
      });
      check(st.heading === 'Suggested songs' && st.rows === 10, `${at}: hand-made playlist shows 10 Suggested songs (${st.heading}, ${st.rows})`);
      check(st.firstReason.includes('#dub by Ana, like 4 songs here'), `${at}: shows truthful one-line reason (${st.firstReason})`);
      check(st.overflow <= 0, `${at}: playlist suggestions fit viewport (${st.overflow})`);
      if (mobile) check(st.addMinH >= 44 && st.noMinH >= 44, `${at}: mobile + and Not this >= 44px (${st.addMinH}, ${st.noMinH})`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pr3-playlist-${width}.png`), fullPage: true });

      await page.click('#plsuggest [data-sgadd="0"]');
      await page.waitForFunction(() => document.querySelectorAll('#plsongs .srow').length === 2);
      check(plAdded === 1, `${at}: + adds song immediately to collection`);

      await page.click('#plsuggest [data-sgno="0"]');
      await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length > 0);
      check(plDismissed === 1, `${at}: Not this dismisses suggestion`);

      await page.click('#plsuggest #sgsothers');
      await page.waitForFunction(() => document.querySelector('#plsuggest .srow .name')?.textContent?.includes('Suggested Tune 11'));
      check(offsetSeen.includes(10), `${at}: Show others loads offset 10`);

      await fx.go(page, '/smart/sm-1');
      await page.waitForSelector('#smsuggest .srow [data-sgadd="0"]');
      const smOverflow = await page.evaluate(() => Math.max(document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth));
      check(smOverflow <= 0, `${at}: smart collection suggestions fit viewport (${smOverflow})`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pr3-smart-${width}.png`), fullPage: true });

      await page.click('#smsuggest [data-sgadd="0"]');
      await page.waitForFunction(() => document.querySelectorAll('#smsongs .srow').length === 2);
      check(smPinned === 1, `${at}: + pins song into smart collection`);

      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed > 0) process.exit(1);
})();
