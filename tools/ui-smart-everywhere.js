// Smart collections everywhere (same-everywhere-1227 PR 1):
//   * listener on a node: Smart collections on /playlists (never ambushed on load; optional Approve
//     note when old grant lacks prefs), From tags... & From the queue... in New (no Import M3U),
//     #tagmkcol on /tag/<label>, 409 needs_connect on first Smart Save opens Pubky Ring dialog and
//     retries, #qsave on /queue, #aisavecol / #aisavesmart in Ask, [data-groupsmart] / [data-groupsave]
//     on /ideas, and inline notes for play-history rules/sorts kept unused for listeners;
//   * phone mode: opening a synced collection with genre, plays, most_played, seeds, excluded
//     genres, or recently-played exclusion explains why they aren't used on the phone and keeps
//     them intact on Save without letting new unusable rules be added.
//
//   node tools/ui-smart-everywhere.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const ANN = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4" width="120" height="120"><rect width="4" height="4" fill="#fff"/><rect width="2" height="2" fill="#000"/></svg>';

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [412, true]]) {
      const at = `${width}px`;

      // ---- 1. Listener on a node: upgrade 409, #tagmkcol, queue->collection, AI buttons, unusable notes ----
      {
        let hasPrefsCap = false;
        let polls = 0;
        let savedList = null;
        const createdSmarts = [];
        const fromQueuePayloads = [];
        const listenerSmart = {
          id: 's-list',
          name: 'Heavy Rotation',
          reach: 'me',
          tags: ['dub'],
          match: 'any',
          rules: [{ field: 'plays', op: 'at_least', value: 3 }],
          matches: 'all',
          sort: 'most_played',
          limit: 50,
          exclude: { artists: ['Skip Artist'], genres: ['pop'], played_within_days: 7 },
        };
        const tracksAnswer = (pl) => ({
          playlist: pl,
          matched: 1,
          tracks: [fx.track],
          items: [{
            uri: fx.SONG,
            title: fx.track.title,
            artist: 'Sefa, Dr. Peacock',
            track: fx.track,
            track_id: 1,
            plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' },
          }],
        });
        const reviewBody = {
          generated_at: 1,
          library_count: 1,
          summary: { tags: [{ name: 'dub', count: 1 }], genres: [{ name: 'dub', count: 1 }], decades: [] },
          groups: [
            {
              kind: 'tag',
              title: '#dub',
              reason: '1 song you tagged',
              count: 1,
              suggested_rules: { reach: 'me', tags: ['dub'], match: 'any', limit: 1000 },
              tracks: [{ track_id: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock' }],
            },
            {
              kind: 'manual',
              title: 'Manual Pick',
              reason: 'Fixed list',
              count: 1,
              tracks: [{ track_id: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock' }],
            },
          ],
          missing_albums: [],
          untagged_groups: [],
          dismissed_keys: [],
          ai: null,
        };
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          fixtures: {
            '/info': {
              body: {
                name: 'Node',
                offline: false,
                capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'suggested-tags', 'ai'],
                library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 },
              },
            },
            '/me': {
              body: {
                role: 'listener',
                key: ANN,
                can: ['artwork', 'session', 'library', 'zone_list', 'zone_use', 'collections', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in'],
                zones: null,
              },
            },
            '/me/homeserver': { body: { connected: true, lost: false, pending: 0, stale: false } },
            '/profiles': { body: { profiles: [] } },
            '/usage/me': { body: { enabled: false } },
            '/health': { body: [] },
            '/home/tag': { body: { tags: [] } },
            '/library/tracks/1/file': { status: 200, body: '' },
            '/library/history': { body: {} },
            '/tags': { body: { tags: [{ uri: fx.SONG, label: 'dub', created_at: 1, synced: true }], mine: [{ label: 'dub', count: 1 }], others: [] } },
            '/tags/dub': { body: { label: 'dub', tracks: [fx.track], other_tags: [] } },
            '/search/tags': { body: { mine: [{ label: 'dub', count: 1 }], others: [] } },
            '/ai/status': { body: { available: true, enabled: true, configured: true, model: 'test', running: false, disclosure: 'Fixture AI' } },
            '/ai/library-review': { body: reviewBody },
          },
        });
        await page.route('**/v1/me/homeserver/connect', (r) => {
          polls = 0;
          return r.fulfill({ json: { id: 'c1', url: 'pubkyauth:///?caps=/priv/pubky.music/prefs.json:rw', qr_svg: QR } });
        });
        await page.route('**/v1/me/homeserver/connect/poll?*', (r) => {
          polls++;
          if (polls < 2) return r.fulfill({ json: { state: 'pending' } });
          hasPrefsCap = true;
          return r.fulfill({ json: { state: 'ok' } });
        });
        await page.route(/\/v1\/smart\b/, async (r) => {
          const req = r.request();
          const u = new URL(req.url()).pathname.replace(/^\/v1/, '');
          const m = req.method();
          if (m === 'GET' && u === '/smart') {
            return r.fulfill({
              status: 200,
              headers: hasPrefsCap ? {} : { 'x-smart-needs-connect': '1' },
              contentType: 'application/json',
              body: JSON.stringify(hasPrefsCap ? [listenerSmart, ...createdSmarts] : []),
            });
          }
          if (u === '/smart/preview') {
            return r.fulfill({ json: tracksAnswer({ ...listenerSmart, ...req.postDataJSON() }) });
          }
          if (!hasPrefsCap) {
            return r.fulfill({ status: 409, json: { error: 'Approve homeserver settings first', needs_connect: true, lost: false } });
          }
          if (m === 'POST' && u === '/smart') {
            const b = req.postDataJSON();
            const item = { id: `s-new-${createdSmarts.length + 1}`, ...b };
            createdSmarts.push(item);
            return r.fulfill({ json: item });
          }
          if (m === 'GET' && u === '/smart/s-list') return r.fulfill({ json: savedList || listenerSmart });
          if (m === 'GET' && u === '/smart/s-list/tracks') return r.fulfill({ json: tracksAnswer(savedList || listenerSmart) });
          if (m === 'PUT' && u === '/smart/s-list') {
            savedList = { ...listenerSmart, ...req.postDataJSON(), id: 's-list' };
            return r.fulfill({ json: savedList });
          }
          const created = createdSmarts.find((x) => u === `/smart/${x.id}/tracks`);
          if (m === 'GET' && created) return r.fulfill({ json: tracksAnswer(created) });
          const createdOne = createdSmarts.find((x) => u === `/smart/${x.id}`);
          if (m === 'GET' && createdOne) return r.fulfill({ json: createdOne });
          return r.fallback();
        });
        await page.route('**/v1/playlists/from-queue', async (r) => {
          const b = r.request().postDataJSON();
          fromQueuePayloads.push(b);
          return r.fulfill({ json: { playlist: { summary: { id: 'q-col-1', name: b.name || 'Queue', items: 1, covers: [], visibility: 'private', synced: true }, items: [] }, skipped: [] } });
        });
        await page.route('**/v1/ai/ask', (r) => r.fulfill({
          json: {
            reply: 'Dub mix for your queue.',
            title_suggestion: 'Dub Mix',
            picks: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa', plays_from: { service: 'library', label: 'Your library' } }],
            suggested_rules: { reach: 'me', tags: ['dub'], match: 'any', limit: 25 },
          },
        }));

        // Old-grant /playlists does not ambush with a modal; shows #smartnew & #hssmartnote; New menu offers From tags & From queue, no Import
        await fx.go(page, '/playlists');
        await page.waitForSelector('#smartnew');
        check(await page.locator('dialog.dialog').count() === 0, `${at} listener /playlists: no ambush dialog on load`);
        check(await page.locator('#hssmartnote').isVisible(), `${at} listener /playlists: shows #hssmartnote for old grant`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `listener-playlists-${width}.png`), fullPage: true });
        await page.click('#plnew');
        const menuText = await page.locator('.popover.menu:not([hidden])').innerText();
        check(/From tags/.test(menuText) && /From the queue/.test(menuText), `${at} listener New menu: includes From tags and From the queue`);
        check(!/Import/.test(menuText), `${at} listener New menu: omits owner Import (${menuText})`);
        await page.keyboard.press('Escape');

        // Saving smart collection with old grant triggers 409 -> homeserverDialog -> retries POST /smart -> opens collection
        await page.click('#smartnew');
        await page.waitForSelector('#smname');
        await page.fill('#smname', 'Listener Dub');
        await page.fill('#smtagq', 'dub');
        await page.press('#smtagq', 'Enter');
        await page.click('#smsave');
        const hsDlg = page.locator('dialog.dialog h2').filter({ hasText: /Connect your homeserver/ });
        await hsDlg.waitFor();
        const hsCopy = await page.locator('dialog.dialog p.muted').first().innerText();
        check(/smart collections/i.test(hsCopy), `${at} homeserverDialog mentions smart collections (${hsCopy})`);
        await hsDlg.waitFor({ state: 'detached', timeout: 10000 });
        await page.waitForSelector('#smplay', { timeout: 8000 });
        check(createdSmarts.length === 1 && createdSmarts[0].name === 'Listener Dub', `${at} listener smart collection created after re-approval`);

        // Queue -> Save as collection (via playing the created smart collection into browser queue)
        await page.click('#smplay');
        await fx.go(page, '/queue');
        await page.waitForSelector('.list.queue [data-qrow]');
        const fqPostP = page.waitForResponse((r) => r.url().endsWith('/v1/playlists/from-queue') && r.request().method() === 'POST', { timeout: 5000 });
        if (mobile) {
          await page.click('#qmenu');
          const saveBtn = page.locator('.popover.menu:not([hidden]) button', { hasText: 'Save as collection' });
          await saveBtn.waitFor();
          await saveBtn.click();
          await page.waitForSelector('dialog[open] .choice.primary', { timeout: 5000 });
          await page.click('dialog[open] .choice.primary');
          await fqPostP;
          await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
          await page.waitForSelector('#toast');
          check(fromQueuePayloads.length === 1, `${at} listener /queue #qmenu Save as collection posts /playlists/from-queue`);
        } else {
          await page.waitForSelector('#qsave');
          await page.click('#qsave');
          await page.waitForSelector('dialog[open] .choice.primary', { timeout: 5000 });
          await page.click('dialog[open] .choice.primary');
          await fqPostP;
          await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
          await page.waitForSelector('#toast');
          check(fromQueuePayloads.length === 1, `${at} listener /queue #qsave posts /playlists/from-queue`);
        }

        // AI Ask: listener sees #aisavecol and #aisavesmart
        await page.waitForSelector('#qask');
        await page.click('#qask');
        await page.fill('#aiinput', 'dub');
        await page.click('#aisubmit');
        await page.waitForSelector('#aisavesmart');
        check(await page.locator('#aisavecol').isVisible() && await page.locator('#aisavesmart').isVisible(), `${at} listener AI Ask renders #aisavecol and #aisavesmart`);
        await page.locator('.ai-dialog [data-close]').click();

        // Ideas (/ai/library-review): listener sees Save collection buttons for both smart & manual groups
        await fx.go(page, '/ideas');
        await page.waitForSelector('[data-groupsmart="0"]');
        check(await page.locator('[data-groupsave="1"]').isVisible(), `${at} listener /ideas renders both [data-groupsmart] and [data-groupsave]`);

        // Tag page: #tagmkcol visible for listener
        await fx.go(page, '/tag/dub');
        await page.waitForSelector('#tagmkcol');
        check(await page.locator('#tagmkcol').isVisible(), `${at} listener /tag/dub renders #tagmkcol`);

        // Listener synced collection with play-history rule & sort: warns clearly, allows genre, omits plays/last_played from new rule, keeps on Save
        await fx.go(page, '/smart/s-list');
        await page.waitForSelector('#smunusable');
        const listNote = await page.locator('#smunusable').innerText();
        check(/times played rule/.test(listNote) && /play-order sort/.test(listNote) && /recently-played exclusion/.test(listNote) && !/genre/i.test(listNote), `${at} listener smart page note mentions only play history (${listNote})`);
        await page.click('#smedit');
        await page.waitForSelector('#smmore[open]');
        const ruleNoteL = await page.locator('.smrule-note').first().innerText();
        const sortNoteL = await page.locator('#smsortnote').innerText();
        const keptNoteL = await page.locator('#smkeptnote').innerText();
        check(/listener accounts/i.test(ruleNoteL) && /listener accounts/i.test(sortNoteL) && /recently-played exclusion/.test(keptNoteL), `${at} listener smart-edit shows inline unused notes`);
        check(await page.locator('#smexgen').count() === 1 && await page.locator('#smexdays').count() === 0, `${at} listener smart-edit keeps #smexgen and hides #smexdays`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `listener-smart-edit-${width}.png`), fullPage: true });
        await page.click('#smadd');
        const addOptsL = await page.locator('[data-smrule="1"] [data-k="field"] option').allInnerTexts();
        check(addOptsL.includes('Genre') && !addOptsL.includes('Times played') && !addOptsL.includes('Last played'), `${at} listener #smadd allows Genre and omits play history (${addOptsL.join(', ')})`);
        await page.locator('[data-smrm="1"]').click();
        await page.click('#smsave');
        await page.waitForSelector('#smunusable');
        check(savedList && savedList.sort === 'most_played' && savedList.rules[0]?.field === 'plays' && savedList.exclude?.played_within_days === 7, `${at} listener Save preserves unusable plays/most_played/played_within_days`);

        await fx.cleanCopy(page);
        check(state.errors.length === 0 && state.unhandled.length === 0, `${at} listener run clean: errors=${JSON.stringify(state.errors)} unhandled=${JSON.stringify(state.unhandled)}`);
        await context.close();
      }

      // ---- 2. Phone Mode: synced collection with genre, plays, most_played, seeds, excluded genres, played_within_days ----
      {
        let savedPhone = null;
        const phoneSmart = {
          id: 's-phone',
          name: 'Node Dub Mix',
          reach: 'me',
          tags: ['dub'],
          match: 'any',
          rules: [
            { field: 'genre', op: 'contains', value: 'dub' },
            { field: 'plays', op: 'at_least', value: 2 },
          ],
          seeds: [{ kind: 'track', id: 1, label: 'Journey Through Time' }],
          matches: 'all',
          sort: 'most_played',
          limit: 100,
          exclude: { artists: ['Skip Artist'], genres: ['pop'], played_within_days: 14 },
        };
        const tracksPhone = (pl) => ({
          playlist: pl,
          matched: 1,
          tracks: [fx.track],
          items: [{
            uri: fx.SONG,
            title: fx.track.title,
            artist: 'Sefa, Dr. Peacock',
            track: fx.track,
            track_id: 1,
            plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' },
          }],
        });
        let holdTracks = null;
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          fixtures: {
            '/info': {
              body: {
                name: 'Phone',
                mode: 'phone',
                offline: false,
                capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'suggested-tags', 'ai'],
              },
            },
            '/smart': { body: [phoneSmart] },
            '/tags': { body: { tags: [{ label: 'dub', count: 1 }] } },
            '/search/tags': { body: { mine: [{ label: 'dub', count: 1 }], others: [] } },
            '/ai/status': { body: { available: true, enabled: true, configured: true, model: 'library-model', running: false, disclosure: 'Sends song details.' } },
          },
        });
        await page.route('**/v1/ai/**', (r) => {
          const u = new URL(r.request().url()).pathname;
          if (u === '/v1/ai/tag-proposals') {
            return r.fulfill({ json: { reply: 'Proposed tags.', items: [{ uri: fx.SONG, track_id: 1, title: fx.track.title, artist: 'Sefa', existing_tags: [], proposed: [{ label: 'dub', reason: 'genre', grounded: true }] }] } });
          }
          if (u === '/v1/ai/tags/apply') {
            const b = JSON.parse(r.request().postData() || '{}');
            return r.fulfill({ json: { added: b.pairs || [], skipped_existing: 0 } });
          }
          if (u === '/v1/ai/tags/undo') {
            const b = JSON.parse(r.request().postData() || '{}');
            return r.fulfill({ json: { removed: (b.pairs || []).length } });
          }
          return r.fallback();
        });
        await page.route(/\/v1\/smart\b/, async (r) => {
          const req = r.request();
          const u = new URL(req.url()).pathname.replace(/^\/v1/, '');
          const m = req.method();
          if (u === '/smart/preview') return r.fulfill({ json: tracksPhone({ ...phoneSmart, ...req.postDataJSON() }) });
          if (m === 'GET' && u === '/smart/s-phone') return r.fulfill({ json: savedPhone || phoneSmart });
          if (m === 'GET' && u === '/smart/s-phone/tracks') {
            if (holdTracks) await holdTracks.wait;
            return r.fulfill({ json: tracksPhone(savedPhone || phoneSmart) });
          }
          if (m === 'PUT' && u === '/smart/s-phone') {
            savedPhone = { ...phoneSmart, ...req.postDataJSON(), id: 's-phone' };
            return r.fulfill({ json: savedPhone });
          }
          return r.fallback();
        });

        await fx.go(page, '/smart/s-phone');
        await page.waitForSelector('#smunusable');
        const pNote = await page.locator('#smunusable').innerText();
        check(/genre rule/.test(pNote) && /times played rule/.test(pNote) && /play-order sort/.test(pNote) && /seeds/.test(pNote) && /excluded genres/.test(pNote) && /recently-played exclusion/.test(pNote), `${at} phone smart page explains every unusable item (${pNote})`);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `phone-mode-smart-${width}.png`), fullPage: true });

        // #smtagai Publish + Undo redraw without skeleton and preserve scroll
        await page.waitForSelector('#smtagai');
        await page.evaluate(() => {
          const m = document.getElementById('main');
          const filler = document.createElement('div');
          filler.style.height = '1200px';
          m.appendChild(filler);
          m.scrollTop = 140;
        });
        await page.locator('#smtagai').click();
        await page.waitForSelector('.aitag-dialog #aitagpub');
        holdTracks = fx.held();
        const applyReq = page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === '/v1/smart/s-phone/tracks', { timeout: 10000 });
        const applyRes = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/smart/s-phone/tracks', { timeout: 10000 });
        await page.locator('.aitag-dialog #aitagpub').click();
        await applyReq;
        const skelApply = await page.evaluate(() => document.querySelectorAll('#main .skeleton').length);
        holdTracks.go();
        holdTracks = null;
        await applyRes;
        await page.waitForSelector('#toast .toast-act');
        holdTracks = fx.held();
        const undoReq = page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === '/v1/smart/s-phone/tracks', { timeout: 10000 });
        const undoRes = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/smart/s-phone/tracks', { timeout: 10000 });
        await page.locator('#toast .toast-act').click();
        await undoReq;
        const skelUndo = await page.evaluate(() => document.querySelectorAll('#main .skeleton').length);
        holdTracks.go();
        holdTracks = null;
        await undoRes;
        const scrollAfterUndo = await page.evaluate(() => document.getElementById('main')?.scrollTop || 0);
        check(skelApply === 0 && skelUndo === 0 && scrollAfterUndo >= 120, `${at} phone #smtagai Publish and Undo redraw without skeleton and keep scroll (${JSON.stringify({ skelApply, skelUndo, scrollAfterUndo })})`);

        await page.click('#smedit');
        await page.waitForSelector('#smmore[open]');
        const ruleNotes = await page.locator('.smrule-note').allInnerTexts();
        check(ruleNotes.length === 2 && /no local library/i.test(ruleNotes[0]) && /play history/i.test(ruleNotes[1]), `${at} phone smart-edit shows both .smrule-note rows (${JSON.stringify(ruleNotes)})`);
        const sortNoteP = await page.locator('#smsortnote').innerText();
        const keptNoteP = await page.locator('#smkeptnote').innerText();
        check(/this phone/i.test(sortNoteP) && /seeds/.test(keptNoteP) && /excluded genres/.test(keptNoteP) && /recently-played exclusion/.test(keptNoteP), `${at} phone smart-edit shows sort and kept-settings notes`);
        if (SHOTS) {
          await page.screenshot({ path: path.join(SHOTS, `phone-mode-smart-edit-${width}.png`), fullPage: true });
          await page.locator('#smmore').screenshot({ path: path.join(SHOTS, `phone-mode-smmore-${width}.png`) });
        }

        await page.click('#smadd');
        const newField = await page.locator('[data-smrule="2"] [data-k="field"]').inputValue();
        const addOptsP = await page.locator('[data-smrule="2"] [data-k="field"] option').allInnerTexts();
        check(newField === 'artist' && !addOptsP.includes('Genre') && !addOptsP.includes('Times played') && !addOptsP.includes('Last played'), `${at} phone #smadd defaults to artist and omits genre/plays/last_played (${addOptsP.join(', ')})`);
        await page.locator('[data-smrm="2"]').click();
        await page.click('#smsave');
        await page.waitForSelector('#smunusable');
        check(
          savedPhone
          && savedPhone.rules.length === 2
          && savedPhone.rules[0].field === 'genre'
          && savedPhone.rules[1].field === 'plays'
          && savedPhone.sort === 'most_played'
          && savedPhone.seeds?.length === 1
          && savedPhone.exclude?.genres?.[0] === 'pop'
          && savedPhone.exclude?.played_within_days === 14,
          `${at} phone Save preserves all kept rules, sort, seeds, and excludes verbatim`,
        );

        await fx.cleanCopy(page);
        check(state.errors.length === 0 && state.unhandled.length === 0, `${at} phone run clean: errors=${JSON.stringify(state.errors)} unhandled=${JSON.stringify(state.unhandled)}`);
        await context.close();
      }
    }
  } finally { await browser.close(); }
  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nui-smart-everywhere: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
