// Smart collection, Tag page, and Item page redraw immediately after tagging or untagging via
// row ⋯ -> Tag… or Select -> Tag… (and restore keyboard focus cleanly across the redraw).
// At 1280 and 412 (phone).
// Isolated fixtures: node tools/ui-tag-redraw-views.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tag-redraw-views-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, name, timeout = 10000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${name}`);
    await sleep(50);
  }
};

const SONG3 = 'https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444';
const track3 = { ...fx.track, id: 3, title: 'Sunset Echo', track_no: 3, mbid: SONG3.split('/').pop(), canonical_uri: SONG3 };
const PK = 'pk' + 'a'.repeat(50);
const ME = { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] };
const SMART_RULE = { id: 'sm1', name: 'Ambient picks', tags: ['ambient'], reach: 'me', match: 'any', exclude: { tags: ['skip'] }, items: 3, covers: [] };

const smartItem = (t) => ({
  uri: t.canonical_uri,
  title: t.title,
  artist: 'Sefa, Dr. Peacock',
  track_id: t.id,
  duration_ms: t.duration_ms,
  plays_from: { service: 'library', label: 'Your library' },
  tags: ['ambient'],
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[1280, false], [412, true]]) {
      const at = `${w}px`;
      const smartTracks = [fx.track, fx.track2, track3];
      const songTags = new Map([
        [1, ['ambient']],
        [2, ['ambient']],
        [3, ['ambient']],
      ]);
      const albumTags = [];
      let chillCount = 0;
      let albumReqs = 0;
      let holdBulkTag = null;

      const { context, page, state } = await fx.create(browser, w, {
        mobile,
        role: 'owner',
        tracks: smartTracks,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: smartTracks.length, albums: 1, artists: 2, files: smartTracks.length, missing_files: 0 },
            },
          },
          '/me': { body: ME },
          '/pubky': { body: { user: PK, sync: { running: false } } },
          '/smart': { body: [SMART_RULE] },
          '/smart/sm1': { body: SMART_RULE },
          '/ai/status': { body: { available: true, enabled: true, configured: true, provider: 'openai_compatible', model: 'tag-model', running: false, disclosure: 'Sends song details and tag spellings.' } },
        },
      });

      await page.route('**/v1/smart/sm1/tracks*', (r) => {
        const cur = smartTracks.filter((t) => {
          const ts = songTags.get(t.id) || [];
          return ts.includes('ambient') && !ts.includes('skip');
        });
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            playlist: { ...SMART_RULE, items: cur.length },
            matched: cur.length,
            items: cur.map(smartItem),
            partial: false,
          }),
        });
      });

      await page.route('**/v1/home/tag*', (r) => {
        const cur = smartTracks.filter((t) => (songTags.get(t.id) || []).includes('ambient'));
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tag: 'ambient',
            items: [
              ...cur.map((t) => ({ kind: 'track', uri: t.canonical_uri, title: t.title, artist: 'Sefa, Dr. Peacock', track_id: t.id })),
              { kind: 'album', id: 'lib-7', title: 'Journey', artist: 'Sefa' },
            ],
            tags: [['ambient', cur.length], ...(chillCount > 0 ? [['chill', chillCount]] : [])],
          }),
        });
      });

      await page.route('**/v1/item/album/lib-7*', (r) => {
        if (r.request().url().endsWith('/extras')) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ related: [], concerts: [], similar: [] }) });
        albumReqs++;
        const pg = fx.itemPage('album', 'lib-7', smartTracks);
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ...pg,
            tags: albumTags.map((label) => [label, 1]),
          }),
        });
      });

      await page.route(/\/v1\/(?:tags|ai\/tag)/, async (r) => {
        const req = r.request();
        const u = new URL(req.url());
        const m = req.method();
        if (u.pathname === '/v1/tags/suggestions') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mine: [], following: [], network: [], suggested: [], genres: [] }) });
        }
        if (u.pathname === '/v1/ai/tag-proposals' && m === 'POST') {
          const body = JSON.parse(req.postData() || '{}');
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: '',
              items: (body.items || []).map((it) => ({
                uri: it.uri || SONG3,
                track_id: it.track_id ?? null,
                title: it.title || '',
                artist: it.artist || '',
                existing_tags: [],
                proposed: [{ label: 'skip', reason: 'you use this tag', grounded: true }],
              })),
            }),
          });
        }
        if (u.pathname === '/v1/ai/tags/apply' && m === 'POST') {
          const body = JSON.parse(req.postData() || '{}');
          const added = [];
          for (const pair of (body.pairs || [])) {
            const matchTrack = smartTracks.find((t) => (pair.track_id != null && t.id === Number(pair.track_id)) || (pair.uri && t.canonical_uri === pair.uri));
            const lbl = String(pair.label || '').toLowerCase();
            if (matchTrack) {
              const list = songTags.get(matchTrack.id) || [];
              if (!list.includes(lbl)) list.push(lbl);
              songTags.set(matchTrack.id, list);
            }
            added.push(pair);
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ added, skipped_existing: 0 }) });
        }
        if (u.pathname === '/v1/ai/tags/undo' && m === 'POST') {
          const body = JSON.parse(req.postData() || '{}');
          let removed = 0;
          for (const pair of (body.pairs || [])) {
            const matchTrack = smartTracks.find((t) => (pair.track_id != null && t.id === Number(pair.track_id)) || (pair.uri && t.canonical_uri === pair.uri));
            const lbl = String(pair.label || '').toLowerCase();
            if (matchTrack) {
              const prev = songTags.get(matchTrack.id) || [];
              if (prev.includes(lbl)) {
                songTags.set(matchTrack.id, prev.filter((x) => x !== lbl));
                removed++;
              }
            }
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ removed }) });
        }
        if (u.pathname === '/v1/tags/tracks' && m === 'POST') {
          if (holdBulkTag) {
            holdBulkTag.seen();
            await Promise.race([holdBulkTag.p, sleep(10000)]);
          }
          const body = JSON.parse(req.postData() || '{}');
          const lbl = String(body.label || '').toLowerCase();
          const ids = Array.isArray(body.track_ids) ? body.track_ids.map(Number) : [];
          for (const id of ids) {
            const list = songTags.get(id) || [];
            if (!list.includes(lbl)) list.push(lbl);
            songTags.set(id, list);
          }
          if (lbl === 'chill') chillCount += ids.length;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tagged: ids.length, already: 0, waiting_match: 0, waiting: 0, refused: 0, skipped_no_identity: 0 }) });
        }
        if (u.pathname === '/v1/tags' && m === 'GET') {
          const tidParam = Number(u.searchParams.get('track_id') || 0);
          const uriParam = u.searchParams.get('uri') || '';
          const matchTrack = smartTracks.find((t) => (tidParam && t.id === tidParam) || (uriParam && t.canonical_uri === uriParam));
          const list = matchTrack ? (songTags.get(matchTrack.id) || []) : albumTags;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: list.map((label) => ({ label, synced: true })), homeserver: { connected: true, lost: false } }) });
        }
        if (u.pathname === '/v1/tags' && m === 'PUT') {
          const body = JSON.parse(req.postData() || '{}');
          const lbl = String(body.label || '').toLowerCase();
          const matchTrack = smartTracks.find((t) => (body.track_id != null && t.id === Number(body.track_id)) || (body.uri && t.canonical_uri === body.uri));
          if (matchTrack) {
            const list = songTags.get(matchTrack.id) || [];
            if (!list.includes(lbl)) list.push(lbl);
            songTags.set(matchTrack.id, list);
          } else if (body.album_id != null || (body.uri && body.uri.includes('album'))) {
            if (!albumTags.includes(lbl)) albumTags.push(lbl);
          }
          if (lbl === 'chill') chillCount++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: lbl, synced: true }) });
        }
        if (u.pathname === '/v1/tags' && m === 'DELETE') {
          const tidParam = Number(u.searchParams.get('track_id') || 0);
          const uriParam = u.searchParams.get('uri') || '';
          const lbl = String(u.searchParams.get('label') || '').toLowerCase();
          const matchTrack = smartTracks.find((t) => (tidParam && t.id === tidParam) || (uriParam && t.canonical_uri === uriParam));
          if (matchTrack) songTags.set(matchTrack.id, (songTags.get(matchTrack.id) || []).filter((x) => x !== lbl));
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        }
        return r.fallback();
      });

      try {
        // 1. Smart collection: ⋯ -> Tag… removes matching tag -> redraws without that song & focuses remaining row
        await fx.go(page, '/smart/sm1');
        await until(() => page.evaluate(() => document.querySelectorAll('#smsongs [data-srow]').length === 3), `${at}: initial 3 smart songs`);
        await page.locator('#smsongs [data-srow="0"] [data-smore]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Tag…' }).focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.tagdialog [data-tdrm="ambient"]');
        await page.locator('.tagdialog [data-tdrm="ambient"]').focus();
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog [data-tdrm="ambient"]')), `${at}: #ambient removed in dialog`);
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), `${at}: tag dialog closed`);

        const afterRowRm = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#smsongs [data-srow] .name')].map((x) => x.textContent.trim());
          return rows.length === 2 ? { rows, count: document.querySelector('#smcounts')?.textContent.trim() || '' } : null;
        }), `${at}: smart collection redraws to 2 songs after ⋯ -> Tag…`, 4000).catch(() => null);
        check(!!afterRowRm && !afterRowRm.rows.includes('Journey Through Time') && /^2 songs/.test(afterRowRm?.count || ''), `${at}: smart collection drops untagged song on ⋯ -> Tag… (${JSON.stringify(afterRowRm)})`);

        const rowFocus = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#smsongs [data-smore="0"]') ? a.closest('[data-srow]')?.querySelector('.name')?.textContent.trim() : null;
        }), `${at}: focus returns to remaining smart row 0`, 4000).catch(() => null);
        check(rowFocus === 'Road Home', `${at}: keyboard focus moves to next remaining song in smart collection (${rowFocus})`);

        // 2. Smart collection: Select -> Tag… adds #skip (excluded by smart rule) -> redraws to 1 song & restores focus
        await page.click('#smsongs [data-selstart]');
        await page.waitForSelector('.selbar [data-sel="tag"]');
        await page.locator('#smsongs [data-srow="0"] .selbox input').check();
        await page.locator('.selbar [data-sel="tag"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.tagdialog #tdinput');
        await page.fill('.tagdialog #tdinput', 'skip');
        await page.click('.tagdialog #tdadd');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), `${at}: select tag dialog closed on smart`);

        const afterSelSmart = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#smsongs [data-srow] .name')].map((x) => x.textContent.trim());
          return rows.length === 1 ? { rows, count: document.querySelector('#smcounts')?.textContent.trim() || '' } : null;
        }), `${at}: smart collection redraws to 1 song after Select -> Tag…`, 4000).catch(() => null);
        check(!!afterSelSmart && afterSelSmart.rows[0] === 'Sunset Echo' && /^1 song\b/.test(afterSelSmart?.count || ''), `${at}: smart collection updates after Select -> Tag… (${JSON.stringify(afterSelSmart)})`);

        const selSmartFocus = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#smsongs [data-smore="0"]') ? 'smore0' : a === document.body ? 'body' : (a?.tagName || 'other');
        }), `${at}: focus restored after Select -> Tag… on smart`, 4000).catch(() => 'timeout');
        check(selSmartFocus === 'smore0', `${at}: keyboard focus restored to remaining row after Select -> Tag… on smart (${selSmartFocus})`);
        await page.screenshot({ path: path.join(SHOTS, `after-smart-tag-redraw-${at}.png`) });

        // 3. Tag page (/tag/ambient): Select -> Tag… adds #chill -> redraws co-tags and restores focus to Select
        await fx.go(page, '/tag/ambient');
        await until(() => page.evaluate(() => document.querySelectorAll('#hsongs [data-srow]').length === 2), `${at}: tag page #hsongs has 2 songs`);
        await page.click('#hsongs [data-selstart]');
        await page.waitForSelector('.selbar [data-sel="tag"]');
        await page.locator('#hsongs [data-srow="0"] .selbox input').check();
        await page.locator('.selbar [data-sel="tag"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.tagdialog #tdinput');
        await page.fill('.tagdialog #tdinput', 'chill');
        await page.click('.tagdialog #tdadd');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), `${at}: tag dialog closed on tag page`);

        const afterTagSel = await until(() => page.evaluate(() => {
          const chips = [...document.querySelectorAll('[data-tag-add]')].map((b) => b.dataset.tagAdd);
          return chips.includes('chill') ? chips : null;
        }), `${at}: tag page redraws co-tags after Select -> Tag…`, 4000).catch(() => null);
        check(!!afterTagSel && afterTagSel.includes('chill'), `${at}: tag page shows #chill co-tag after Select -> Tag… (${JSON.stringify(afterTagSel)})`);

        const tagSelFocus = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#hsongs [data-selstart]') ? 'selstart' : a === document.body ? 'body' : (a?.tagName || 'other');
        }), `${at}: focus restored to #hsongs Select after Select -> Tag…`, 4000).catch(() => 'timeout');
        check(tagSelFocus === 'selstart', `${at}: keyboard focus restored to #hsongs Select after Select -> Tag… (${tagSelFocus})`);

        // 4. Regression guard: Tag page (/tag/ambient) ⋯ -> Tag… removes #ambient -> redraws without that song & focuses remaining row
        await page.locator('#hsongs [data-srow="0"] [data-smore]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden])');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Tag…' }).focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.tagdialog [data-tdrm="ambient"]');
        await page.locator('.tagdialog [data-tdrm="ambient"]').focus();
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog [data-tdrm="ambient"]')), `${at}: #ambient removed on tag page`);
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), `${at}: tag dialog closed on tag page row`);

        const afterTagRow = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#hsongs [data-srow] .name')].map((x) => x.textContent.trim());
          return rows.length === 1 ? rows : null;
        }), `${at}: tag page redraws to 1 song after ⋯ -> Tag…`, 4000).catch(() => null);
        check(!!afterTagRow && afterTagRow[0] === 'Sunset Echo', `${at}: tag page drops untagged song after ⋯ -> Tag… (${JSON.stringify(afterTagRow)})`);

        const tagRowFocus = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#hsongs [data-smore="0"]') ? 'smore0' : a === document.body ? 'body' : (a?.tagName || 'other');
        }), `${at}: focus returns to remaining tag row`, 4000).catch(() => 'timeout');
        check(tagRowFocus === 'smore0', `${at}: keyboard focus moves to remaining song on tag page (${tagRowFocus})`);
        await page.screenshot({ path: path.join(SHOTS, `after-tag-page-redraw-${at}.png`) });

        // 5. Album page (/item/album/lib-7): Select -> Tag… adds #warm -> redraws item page and restores focus
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        const albumReqsBefore = albumReqs;
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar [data-sel="tag"]');
        await page.locator('#isongs [data-srow="0"] .selbox input').check();
        await page.locator('.selbar [data-sel="tag"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.tagdialog #tdinput');
        await page.fill('.tagdialog #tdinput', 'warm');
        await page.click('.tagdialog #tdadd');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), `${at}: item select tag dialog closed`);

        const albumRedrawn = await until(() => Promise.resolve(albumReqs > albumReqsBefore), `${at}: album page re-fetches after Select -> Tag…`, 4000).catch(() => false);
        check(albumRedrawn, `${at}: album page redraws after Select -> Tag… (${albumReqsBefore} -> ${albumReqs})`);

        const albumFocus = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#isongs [data-selstart]') ? 'selstart' : a === document.body ? 'body' : (a?.tagName || 'other');
        }), `${at}: focus restored on album page after Select -> Tag…`, 4000).catch(() => 'timeout');
        check(albumFocus === 'selstart', `${at}: keyboard focus restored to #isongs Select after Select -> Tag… (${albumFocus})`);

        // 6. Smart collection: Select -> Tag… dismissed early while POST /tags/tracks is in flight
        //    still closes Select, redraws the smart collection, and restores focus when it lands.
        songTags.set(1, ['ambient']);
        songTags.set(2, ['ambient']);
        songTags.set(3, ['ambient']);
        await fx.go(page, '/smart/sm1');
        await until(() => page.evaluate(() => document.querySelectorAll('#smsongs [data-srow]').length === 3), `${at}: smart collection reset to 3 songs`);
        let relBulk; let seenBulk;
        holdBulkTag = {
          p: new Promise((res) => { relBulk = res; }),
          seenP: new Promise((res) => { seenBulk = res; }),
        };
        holdBulkTag.seen = seenBulk;
        await page.click('#smsongs [data-selstart]');
        await page.waitForSelector('.selbar [data-sel="tag"]');
        await page.locator('#smsongs [data-srow="0"] .selbox input').check();
        await page.locator('#smsongs [data-srow="1"] .selbox input').check();
        await page.locator('.selbar [data-sel="tag"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.tagdialog #tdinput');
        await page.fill('.tagdialog #tdinput', 'skip');
        await page.click('.tagdialog #tdadd');
        await Promise.race([holdBulkTag.seenP, sleep(8000).then(() => { throw new Error('POST /tags/tracks not sent'); })]);
        await page.click('.tagdialog #tdclose');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), `${at}: tag dialog closed early while request held`);
        const heldNow = await page.evaluate(() => {
          const btn = document.querySelector('.selbar [data-sel="tag"]');
          return {
            selbar: !!document.querySelector('.selbar'),
            tagBusy: btn ? btn.getAttribute('aria-busy') : null,
            tagDisabled: btn ? btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') : null,
            rows: document.querySelectorAll('#smsongs [data-srow]').length,
          };
        });
        check(heldNow.selbar && heldNow.tagBusy === 'true' && heldNow.rows === 3, `${at}: Select stays open and Tag… stays busy while held tag request is still in flight (${JSON.stringify(heldNow)})`);
        relBulk();
        holdBulkTag = null;
        const afterLateLand = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#smsongs [data-srow] .name')].map((x) => x.textContent.trim());
          return !document.querySelector('.selbar') && rows.length === 1 ? rows : null;
        }), `${at}: Select closes and smart collection redraws after early-dismissed Tag… lands`, 4000).catch(() => null);
        check(!!afterLateLand && afterLateLand[0] === 'Sunset Echo', `${at}: early-dismissed Select -> Tag… closes Select and redraws smart collection (${JSON.stringify(afterLateLand)})`);
        const lateFocus = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#smsongs [data-smore="0"]') ? 'smore0' : a === document.body ? 'body' : (a?.tagName || 'other');
        }), `${at}: focus restored after early-dismissed Select -> Tag…`, 4000).catch(() => 'timeout');
        check(lateFocus === 'smore0', `${at}: keyboard focus restored to remaining row after early-dismissed Select -> Tag… (${lateFocus})`);

        // 7. Smart collection: Select -> Tag these -> Publish #skip -> redraws to 1 song, then Undo restores 3 songs and focuses #smtagai
        songTags.set(1, ['ambient']);
        songTags.set(2, ['ambient']);
        songTags.set(3, ['ambient']);
        await fx.go(page, '/smart/sm1');
        await until(() => page.evaluate(() => document.querySelectorAll('#smsongs [data-srow]').length === 3), `${at}: smart collection reset to 3 songs for Tag these`);
        await page.click('#smsongs [data-selstart]');
        await page.waitForSelector('.selbar [data-sel="tag-ai"]');
        await page.locator('#smsongs [data-srow="0"] .selbox input').check();
        await page.locator('#smsongs [data-srow="1"] .selbox input').check();
        await page.locator('.selbar [data-sel="tag-ai"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.aitag-dialog #aitagpub');
        await page.locator('.aitag-dialog #aitagpub').focus();
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('.aitag-dialog')), `${at}: Select -> Tag these dialog closed`);
        const afterTagTheseSmart = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#smsongs [data-srow] .name')].map((x) => x.textContent.trim());
          return !document.querySelector('.selbar') && rows.length === 1 ? rows : null;
        }), `${at}: smart collection closes Select and redraws to 1 song after Select -> Tag these`, 4000).catch(() => null);
        check(!!afterTagTheseSmart && afterTagTheseSmart[0] === 'Sunset Echo', `${at}: Select -> Tag these updates smart collection (${JSON.stringify(afterTagTheseSmart)})`);
        const tagTheseFocus = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#smsongs [data-smore="0"]') ? 'smore0' : a === document.body ? 'body' : (a?.tagName || 'other');
        }), `${at}: focus moves to remaining row after Select -> Tag these`, 4000).catch(() => 'timeout');
        check(tagTheseFocus === 'smore0', `${at}: keyboard focus restored to remaining row after Select -> Tag these (${tagTheseFocus})`);

        const smartUndoBtn = page.locator('.toast .toast-act');
        await smartUndoBtn.waitFor({ state: 'visible' });
        await smartUndoBtn.focus();
        const smartUndoPost = page.waitForResponse((res) => res.url().endsWith('/v1/ai/tags/undo') && res.status() === 200);
        await page.keyboard.press('Enter');
        await smartUndoPost;
        const afterSmartUndo = await until(() => page.evaluate(() => {
          const rows = [...document.querySelectorAll('#smsongs [data-srow] .name')].map((x) => x.textContent.trim());
          return rows.length === 3 ? rows : null;
        }), `${at}: smart collection redraws back to 3 songs after Undo`, 4000).catch(() => null);
        check(!!afterSmartUndo && afterSmartUndo.length === 3, `${at}: Select -> Tag these Undo restores all 3 songs on smart collection (${JSON.stringify(afterSmartUndo)})`);
        await page.locator('.toast', { hasText: 'Removed' }).waitFor({ state: 'visible' });
        const smartUndoFocus = await until(() => page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none'), `${at}: focus moves to #smtagai after smart Undo`, 4000).catch(() => 'timeout');
        check(smartUndoFocus === 'smtagai', `${at}: keyboard focus restores to #smtagai after Select -> Tag these Undo (${smartUndoFocus})`);

        check(!state.errors.length, `${at}: zero page errors (${JSON.stringify(state.errors)})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
