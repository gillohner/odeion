// Keyboard focus restoration for:
//   1. Song row Match button ([data-act="identify"]): accepting a MusicBrainz suggestion removes Match,
//      updates [data-act="song"] href to the canonical song id, and moves focus to [data-act="song"]
//      unless the user moved focus away while accept was in flight.
//   2. Artist releases Try again (#irelretry) on both /artist/:id and /artist/:id/releases/albums:
//      pressing Try again triggers refresh=1 (loading()), and restores focus to #irelretry,
//      [data-failed] [data-retry], #ialbums .relsec h3, or the page heading once the latest draw
//      settles, unless the user acted elsewhere or navigated away.
//   3. One "Which song is this?" at a time: one asked for meanwhile (menu or row) is told which song is being looked
//      up, a page left calls its lookup off, and a song whose match is being saved isn't asked or saved twice: it says
//      that it is being saved, with a spinner, until the save has ended, whether it worked or not.
//   node tools/ui-item-match-and-relretry-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'item-match-and-relretry-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await new Promise((r) => setTimeout(r, 40)); } };
// (words on the toast; it is emptied before the press they answer, so the ones from before don't count)
const said = (page, re, ms = 6000) => page.waitForFunction((r) => new RegExp(r).test(document.querySelector('.toast')?.textContent || ''), re, { timeout: ms }).then(() => true, () => false);
const hush = (page) => page.evaluate(() => { const t = document.querySelector('.toast'); if (t) t.textContent = ''; });
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const MBID = 'b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const ARTIST_ID = 'tidal-4805908';
const ALBUMS = Array.from({ length: 14 }, (_, k) => ({
  id: `tidal-${900 + k}`,
  title: `Release ${k + 1}`,
  year: 2024 - (k % 5),
  release_type: 'album',
  page: `https://tidal.com/album/${900 + k}`,
}));

const artistPayload = (mode) => {
  const base = {
    kind: 'artist', id: ARTIST_ID, title: 'Sefa', source: 'TIDAL', source_id: 'tidal',
    target: { uri: 'https://tidal.com/artist/4805908' },
    section: 'artists', pending: false, plays_from: { service: 'tidal', label: 'TIDAL' },
    songs: [], versions: [], also_on: [], connect: [], open_on: [], about: [], links: [],
  };
  if (mode === 'error') return { ...base, albums: [], catalogue: { source: 'tidal', error: '502 Bad Gateway', complete: false } };
  return { ...base, albums: ALBUMS, catalogue: { source: 'tidal', complete: true } };
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 360]) {
      const tag = `${width}`;
      const phone = width < 600;
      const loose = {
        ...fx.track,
        id: 77,
        title: 'Loose Song',
        mbid: null,
        canonical: null,
        canonical_uri: null,
      };
      const loose2 = { ...loose, id: 78, title: 'Another Loose Song' };
      const loose3 = { ...loose, id: 79, title: 'Menu Loose Song' };
      const loose4 = { ...loose, id: 80, title: 'Redrawn Menu Loose Song' };
      const loose5 = { ...loose, id: 81, title: 'Redrawn Loose Song' };
      const libTracks = [loose, loose2, loose3, loose4, loose5];
      const set = (id, t) => { libTracks[libTracks.findIndex((x) => x.id === id)] = t; return t; };
      const matched = {
        ...loose,
        canonical: [{ kind: 'recording', mbid: MBID }],
        canonical_uri: fx.SONG,
      };

      let acceptGate = null;
      let artistMode = 'error';
      let itemStatus = 200;
      let itemGate = null;
      let itemCalls = 0;

      const { context, page, state } = await fx.create(browser, width, { mobile: phone, tracks: libTracks });
      let sock = null; await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
      await context.addInitScript(([q, a]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', a); }, [
        JSON.stringify([{ id: loose4.id, uri: 'track:80', track_id: 80, title: loose4.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 }]),
        JSON.stringify({ index: 0, id: 80, pos: 0 }),
      ]);
      await context.route(/\/v1\/library\/tracks\/80(\?|$)/, (r) => json(r, libTracks.find((t) => t.id === 80)));
      await context.route(/\/v1\/library\/tracks(\?|$)/, (r) => {
        if (r.request().method() !== 'GET') return r.fallback();
        return json(r, { tracks: libTracks });
      });
      await context.route('**/v1/library/tracks/*/candidates*', (r) => {
        const id = Number(new URL(r.request().url()).pathname.split('/')[4]);
        const t = libTracks.find((x) => x.id === id) || loose;
        return json(r, {
          track: t,
          needs_contact: false,
          suggestions: [
            { id: id === 78 ? 902 : id === 79 ? 903 : id === 80 ? 904 : id === 81 ? 905 : 901, recording_mbid: MBID, title: t.title, artist: 'Sefa', release_title: 'Journey', score: 0.95 },
          ],
        });
      });
      await context.route('**/v1/library/suggestions/*/accept*', async (r) => {
        const sid = Number(new URL(r.request().url()).pathname.split('/')[4]);
        if (sid === 902 && acceptGate) await acceptGate;
        if (sid === 903) {
          return json(r, set(79, { ...loose3, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG }));
        }
        if (sid === 904) {
          return json(r, set(80, { ...loose4, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG }));
        }
        if (sid === 905) return json(r, { ...loose5, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG });
        return json(r, sid === 902 ? { ...loose2, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG } : matched);
      });
      await context.route(new RegExp(`/v1/item/artist/${ARTIST_ID}(\\?|$)`), async (r) => {
        itemCalls++;
        if (itemGate) await itemGate;
        if (itemStatus !== 200) return json(r, { error: 'service unavailable' }, itemStatus);
        return json(r, artistPayload(artistMode));
      });

      await fx.go(page, '/tracks');
      if (!phone) {
        // 1a. Song row Match button cancel restores focus to btn, and accept moves focus to [data-act="song"]
        await page.waitForSelector('.track[data-tid="77"] [data-act="identify"]', { state: 'attached' });
        await page.hover('.track[data-tid="77"]');
        await page.focus('.track[data-tid="77"] [data-act="identify"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a?.dataset?.act === 'identify' && a?.closest('.track')?.dataset?.tid === '77';
        })), `${tag}: Match cancel restores focus to [data-act="identify"]`);

        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('.track[data-tid="77"] [data-act="identify"]')));
        const afterMatch = await page.evaluate(() => {
          const a = document.activeElement;
          return {
            act: a?.dataset?.act || null,
            tid: a?.closest('.track')?.dataset?.tid || null,
            href: a?.getAttribute('href') || null,
          };
        });
        check(afterMatch.act === 'song' && afterMatch.tid === '77', `${tag}: Match moves focus to [data-act="song"] (${JSON.stringify(afterMatch)})`);
        check(afterMatch.href === `/song/mb-${MBID}`, `${tag}: Match updates song link href (${afterMatch.href})`);

        // 1b. If user moves focus elsewhere (and even blurs) while accept is in flight, Match does not steal focus back
        let relAccept; acceptGate = new Promise((res) => { relAccept = res; });
        await page.waitForSelector('.track[data-tid="78"] [data-act="identify"]', { state: 'attached' });
        await page.hover('.track[data-tid="78"]');
        await page.focus('.track[data-tid="78"] [data-act="identify"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.keyboard.press('Tab'); // (a key: a click alone already keeps the focus where it is)
        await page.evaluate(() => document.activeElement?.blur());
        relAccept();
        await until(() => page.evaluate(() => !document.querySelector('.track[data-tid="78"] [data-act="identify"]')));
        check(await page.evaluate(() => document.activeElement === document.body), `${tag}: Match does not steal focus after user interacted and blurred`);

        // 1b-bis. The list drawn again while the Match dialog is open (another device changed the library, and a
        // song came in above): cancel goes back to that song's Match, accept to its link, and only that row is changed
        const redrawn = async (tid) => {
          await page.focus(`.track[data-tid="${tid}"] [data-act="identify"]`);
          await page.keyboard.press('Enter');
          await page.waitForSelector('dialog[open] [data-ci="0"]');
          await page.evaluate((t) => { window.__old = document.querySelector(`.track[data-tid="${t}"]`); }, tid);
          libTracks.unshift({ ...loose, id: 60 + libTracks.length, title: `Came in ${libTracks.length}` });
          sock.send(JSON.stringify({ type: 'library_changed' }));
          return until(() => page.evaluate((t) => { const r = document.querySelector(`.track[data-tid="${t}"]`); return !!r && r !== window.__old; }, tid));
        };
        const where = () => page.evaluate(() => { const a = document.activeElement; return `${a?.dataset?.act} ${a?.closest('.track')?.dataset?.tid}`; });
        check(await redrawn(79), `${tag}: the list is drawn again while the Match dialog is open`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(await until(async () => (await where()) === 'identify 79'), `${tag}: Match cancelled after that: focus on that song's Match (${await where()})`);
        check(await redrawn(81), `${tag}: the list is drawn again while the next Match dialog is open`);
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('.track[data-tid="81"] [data-act="identify"]')));
        check(await until(async () => (await where()) === 'song 81'), `${tag}: Match accepted after that: focus on that song's link (${await where()})`);
        const links = await page.evaluate(() => [...document.querySelectorAll('.track')].map((r) => `${r.dataset.tid} ${/mb-/.test(r.querySelector('[data-act="song"]').getAttribute('href'))}`));
        check(links.includes('81 true') && links.filter((l) => l.endsWith('true')).length === 1 + (links.includes('77 true') ? 1 : 0) + (links.includes('78 true') ? 1 : 0), `${tag}: only that song's row got its link (${links.join(', ')})`);
        await page.keyboard.press('Enter');
        check(await until(() => page.evaluate((m) => location.pathname === `/song/mb-${m}`, MBID)), `${tag}: Enter there opens the song's page`);
        await fx.go(page, '/tracks');
      }

      // 1c. Row menu "Which song is this?…" (keyboard, including phone): cancel -> [data-act="more"]; accept -> [data-act="more"] too
      const pickMenuMatch = async (tid = 79) => {
        await page.waitForSelector(`.track[data-tid="${tid}"] [data-act="more"]`, { state: 'attached' });
        await page.focus(`.track[data-tid="${tid}"] [data-act="more"]`);
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        await page.evaluate(() => {
          const it = [...document.querySelectorAll('.popover.menu .pop-item')].find((b) => /Which song is this/i.test(b.textContent));
          if (it) it.focus();
        });
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
      };
      await pickMenuMatch(79);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      check(await until(() => page.evaluate(() => {
        const a = document.activeElement;
        return a?.dataset?.act === 'more' && a?.closest('.track')?.dataset?.tid === '79';
      })), `${tag}: menu "Which song is this?…" cancel restores focus to [data-act="more"]`);

      // When the ⋯ detaches while the dialog is open (dropped focus), accept goes to the ⋯ of the song's row as it is drawn then
      await pickMenuMatch(79);
      await page.evaluate(() => document.querySelector('.track[data-tid="79"] [data-act="more"]')?.remove());
      await page.keyboard.press('Enter');
      await until(() => page.evaluate((m) => document.querySelector('.track[data-tid="79"] [data-act="song"]')?.getAttribute('href') === `/song/mb-${m}`, MBID));
      let recoveredMenuMatch = {};
      const readFocus = () => page.evaluate(() => {
        const a = document.activeElement;
        return { act: a?.dataset?.act || null, tid: a?.closest('.track')?.dataset?.tid || null, tabIndex: a?.tabIndex ?? null };
      });
      await until(async () => { recoveredMenuMatch = await readFocus(); return recoveredMenuMatch.act === 'more' && recoveredMenuMatch.tid === '79'; });
      check(recoveredMenuMatch.act === 'more' && recoveredMenuMatch.tid === '79' && recoveredMenuMatch.tabIndex >= 0, `${tag}: menu "Which song is this?…" recovers focus to [data-act="more"] (${JSON.stringify(recoveredMenuMatch)})`);

      // 1d. Queue page "Which song is this?…" recovers focus to [data-qmore="0"] after Queue redraw
      await fx.go(page, '/queue');
      await page.waitForSelector('.list-row[data-qrow="0"] [data-qmore="0"]');
      await page.focus('.list-row[data-qrow="0"] [data-qmore="0"]');
      await page.evaluate(() => { window.__old = document.activeElement; });
      await page.keyboard.press('Enter');
      await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
      await page.evaluate(() => {
        const it = [...document.querySelectorAll('.popover.menu .pop-item')].find((b) => /Which song is this/i.test(b.textContent));
        if (it) it.focus();
      });
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] [data-ci="0"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      check(await until(() => page.evaluate(() => { const a = document.activeElement; return a?.dataset?.qmore === '0' && a !== window.__old; })), `${tag}: Queue menu "Which song is this?…" puts the focus on the ⋯ of the row as it is drawn after it`);
      if (phone) {
        check(!state.errors.length, `${tag}: no page errors (${state.errors.join('; ')})`);
        await context.close();
        continue;
      }

      // 2a. Artist page #irelretry: repeated failure keeps focus on #irelretry
      artistMode = 'error'; itemStatus = 200;
      await fx.go(page, `/artist/${ARTIST_ID}`);
      await page.waitForSelector('#ialbums #irelretry');
      await page.focus('#ialbums #irelretry');
      await page.keyboard.press('Enter');
      check(await until(() => page.evaluate(() => document.activeElement?.id === 'irelretry')), `${tag}: Artist #irelretry keeps focus on repeated release error`);

      // 2b. Artist page #irelretry: success moves focus to first release heading (#ialbums .relsec h3)
      artistMode = 'ok';
      await page.focus('#ialbums #irelretry');
      await page.keyboard.press('Enter');
      check(await until(() => page.evaluate(() => document.activeElement?.matches('#ialbums .relsec h3'))), `${tag}: Artist #irelretry success moves focus to release heading`);
      if (width === 1280) await page.screenshot({ path: path.join(SHOTS, 'artist-relretry-ok.png') });

      // 2c. Artist page #irelretry: full-item 500 error focuses [data-failed] [data-retry]
      artistMode = 'error'; itemStatus = 200;
      await fx.go(page, `/artist/${ARTIST_ID}`);
      await page.waitForSelector('#ialbums #irelretry');
      itemStatus = 502;
      await page.focus('#ialbums #irelretry');
      await page.keyboard.press('Enter');
      check(await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]'))), `${tag}: Artist #irelretry full-page failure moves focus to [data-failed] [data-retry]`);

      // 2d. Artist page #irelretry: user acting while refresh is in flight keeps focus where they moved
      itemStatus = 200; artistMode = 'error';
      await fx.go(page, `/artist/${ARTIST_ID}`);
      await page.waitForSelector('#ialbums #irelretry');
      let relItem; itemGate = new Promise((res) => { relItem = res; });
      artistMode = 'ok';
      await page.focus('#ialbums #irelretry');
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => !!document.querySelector('#main .navskel, #main > .skeleton')));
      await page.focus('#search');
      itemGate = null; relItem();
      await page.waitForSelector('#ialbums .relsec h3');
      check(await page.evaluate(() => document.activeElement?.id === 'search'), `${tag}: Artist #irelretry does not steal focus from #search`);

      // 2e. Artist page #irelretry: second tap on #irelretry while focus was elsewhere in main still restores focus
      artistMode = 'error';
      await fx.go(page, `/artist/${ARTIST_ID}`);
      await page.waitForSelector('#ialbums #irelretry');
      let relTap2; itemGate = new Promise((res) => { relTap2 = res; });
      artistMode = 'ok';
      await page.focus('#main [data-back]');
      await page.evaluate(() => {
        const rr = document.querySelector('#ialbums #irelretry');
        rr.click();
        rr.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      });
      itemGate = null; relTap2();
      check(await until(() => page.evaluate(() => document.activeElement?.matches('#ialbums .relsec h3'))), `${tag}: Artist #irelretry repeated tap with focus elsewhere in main still moves focus to release heading`);

      // 3a. View all releases catch #irelretry -> repeated error keeps #irelretry, success focuses h1
      itemStatus = 502;
      await fx.go(page, `/artist/${ARTIST_ID}/releases/albums`);
      await page.waitForSelector('#main .notice.retry #irelretry');
      await page.focus('#irelretry');
      await page.keyboard.press('Enter');
      check(await until(() => page.evaluate(() => document.activeElement?.id === 'irelretry')), `${tag}: View all catch #irelretry keeps focus on repeated error`);

      itemStatus = 200; artistMode = 'ok';
      await page.focus('#irelretry');
      await page.keyboard.press('Enter');
      check(await until(() => page.evaluate(() => document.activeElement?.tagName === 'H1')), `${tag}: View all #irelretry success moves focus to H1`);

      // 3b. View all releases inline #irelretry (catalogue.error) -> success moves focus to H1
      artistMode = 'error';
      await fx.go(page, `/artist/${ARTIST_ID}/releases/albums`);
      await page.waitForSelector('#ialbums #irelretry');
      artistMode = 'ok';
      await page.focus('#ialbums #irelretry');
      await page.keyboard.press('Enter');
      check(await until(() => page.evaluate(() => document.activeElement?.tagName === 'H1')), `${tag}: View all inline #irelretry success moves focus to H1`);

      check(!state.errors.length, `${tag}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // 4a-4b. Slow accept past 1 minute checks GET /library/tracks/:id
    {
      const looseA = { ...fx.track, id: 77, title: 'Loose Song 1', mbid: null, canonical: null, canonical_uri: null };
      const looseB = { ...fx.track, id: 78, title: 'Loose Song 2', mbid: null, canonical: null, canonical_uri: null };
      const matchedA = { ...looseA, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG };
      let trackA = looseA; let trackB = looseB;
      let acceptPending = null;
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [looseA, looseB] });
      try {
        await page.addInitScript(() => {
          const orig = window.setTimeout;
          window.setTimeout = (fn, ms, ...args) => orig(fn, ms === 60000 && window.__short ? 120 : ms, ...args); // (only the save's minute is short, not the lookup's)
        });
        await context.route(/\/v1\/library\/tracks(\?|$)/, (r) => json(r, { tracks: [trackA, looseB] }));
        await context.route(/\/v1\/library\/tracks\/77(\?|$)/, (r) => json(r, trackA));
        await context.route(/\/v1\/library\/tracks\/78(\?|$)/, (r) => json(r, trackB));
        await context.route('**/v1/library/tracks/*/candidates*', (r) => {
          const id = Number(new URL(r.request().url()).pathname.split('/')[4]);
          return json(r, {
            track: id === 77 ? trackA : looseB,
            needs_contact: false,
            suggestions: [{ id: id === 77 ? 901 : 902, recording_mbid: MBID, title: id === 77 ? looseA.title : looseB.title, artist: 'Sefa', release_title: 'Journey', score: 0.95 }],
          });
        });
        await context.route('**/v1/library/suggestions/*/accept*', async (r) => {
          if (acceptPending) {
            await new Promise((res) => { acceptPending = res; });
            return json(r, { error: 'timed out' }, 504).catch(() => {});
          }
          return json(r, matchedA);
        });

        await fx.go(page, '/tracks');
        await page.waitForSelector('.track[data-tid="77"] [data-act="identify"]', { state: 'attached' });
        await page.hover('.track[data-tid="77"]');
        await page.focus('.track[data-tid="77"] [data-act="identify"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        trackA = matchedA;
        acceptPending = () => {}; await page.evaluate(() => { window.__short = true; });
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('.track[data-tid="77"] [data-act="identify"]')));
        const recovered = await page.evaluate(() => ({
          toast: document.querySelector('.toast')?.textContent || '',
          href: document.querySelector('.track[data-tid="77"] [data-act="song"]')?.getAttribute('href') || '',
          act: document.activeElement?.dataset?.act || '',
          tid: document.activeElement?.closest('.track')?.dataset?.tid || '',
        }));
        check(/Identified:/.test(recovered.toast) && !/minute/.test(recovered.toast), `timeout stored: shows Identified toast (${recovered.toast})`);
        check(recovered.href === `/song/mb-${MBID}` && recovered.act === 'song' && recovered.tid === '77', `timeout stored: updates row link and restores focus (${JSON.stringify(recovered)})`);
        acceptPending(); acceptPending = null; await page.evaluate(() => { window.__short = false; });

        await page.waitForSelector('.track[data-tid="78"] [data-act="identify"]', { state: 'attached' });
        await page.hover('.track[data-tid="78"]');
        await page.focus('.track[data-tid="78"] [data-act="identify"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        acceptPending = () => {}; await page.evaluate(() => { window.__short = true; });
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => /minute/.test(document.querySelector('.toast')?.textContent || '')));
        check(await page.evaluate(() => /minute/.test(document.querySelector('.toast')?.textContent || '')), 'timeout unstored: shows minute timeout toast');
        acceptPending(); acceptPending = null;
        check(!!(await page.$('.track[data-tid="78"] [data-act="identify"]')), 'timeout unstored: keeps Match button');
        // The node matched it to another recording meanwhile: this pick wasn't saved, so it isn't said to be
        await page.evaluate(() => { window.__short = false; });
        await page.focus('.track[data-tid="78"] [data-act="identify"]'); await hush(page); await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        trackB = { ...looseB, canonical: [{ kind: 'recording', mbid: '99999999-1111-4111-8111-111111111111' }] };
        acceptPending = () => {}; await page.evaluate(() => { window.__short = true; window.__said = []; new MutationObserver(() => window.__said.push(document.querySelector('.toast').textContent)).observe(document.querySelector('.toast'), { childList: true, characterData: true, subtree: true }); });
        await page.keyboard.press('Enter');
        const refused = await said(page, 'minute'); const words = await page.evaluate(() => window.__said.join(' | '));
        check(refused && !/Identified/.test(words), `timeout, matched to another recording meanwhile: not said to be this one (${words})`);
        acceptPending(); acceptPending = null;
        check(!state.errors.length, `slow accept: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }

    // 4c-4d. List and row "Which song is this?…" single-flight
    {
      let looseA = { ...fx.track, id: 77, title: 'Loose Song 1', mbid: null, canonical: null, canonical_uri: null };
      const looseB = { ...fx.track, id: 78, title: 'Loose Song 2', mbid: null, canonical: null, canonical_uri: null };
      let candGate = null;
      let candCalls = [];
      let track77Gets = 0;
      const albumBody = {
        kind: 'album', id: 'lib-7', title: 'Journey', source: 'Your library', source_id: 'library',
        target: { album_id: 7 }, artist: { name: 'Sefa', id: 'lib-11' }, section: 'albums',
        plays_from: { service: 'library', kind: 'album', id: '7', label: 'Your library', url: null, mode: 'full' },
        songs: [
          { no: 1, title: looseA.title, artist: 'Sefa', duration_ms: 240000, track_id: 77, id: 'lib-77', uri: null, page: null, versions: [] },
          { no: 2, title: looseB.title, artist: 'Sefa', duration_ms: 240000, track_id: 78, id: 'lib-78', uri: null, page: null, versions: [] },
        ],
        versions: [], also_on: [], open_on: [], related: [], concerts: [], albums: [], about: [],
      };
      const song77Body = {
        kind: 'song', id: 'lib-77', title: looseA.title, source: 'Your library', source_id: 'library',
        target: { track_id: 77 }, artist: { name: 'Sefa', id: 'lib-11' }, album: { name: 'Journey', id: 'lib-7' }, section: 'tracks',
        plays_from: { service: 'library', kind: 'track', id: '77', label: 'Your library', url: null, mode: 'full' },
        songs: [{ no: 1, title: looseA.title, artist: 'Sefa', duration_ms: 240000, track_id: 77, id: 'lib-77', uri: null, page: null, versions: [] }],
        versions: [], also_on: [], open_on: [], related: [], concerts: [], albums: [], about: [],
      };
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [looseA, looseB],
        fixtures: { '/item/album/lib-7': { body: albumBody }, '/item/song/lib-77': { body: song77Body }, '/pubky': { body: { user: 'pk-owner' } } },
      });
      let sock4 = null;
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        sock4 = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
      });
      try {
        await context.route(/\/v1\/library\/tracks(\?|$)/, (r) => json(r, { tracks: [looseA, looseB] }));
        await context.route(/\/v1\/library\/tracks\/77(\?|$)/, (r) => { track77Gets++; return json(r, looseA); });
        await context.route(/\/v1\/library\/tracks\/78(\?|$)/, (r) => json(r, looseB));
        await context.route(/\/v1\/tags\?.*track_id=/, (r) => json(r, { uri: null, tags: [], needs_match: false }));
        await context.route('**/v1/library/tracks/*/candidates*', async (r) => {
          const id = Number(new URL(r.request().url()).pathname.split('/')[4]);
          candCalls.push(id);
          if (candGate) await candGate;
          return json(r, {
            track: id === 77 ? looseA : looseB,
            needs_contact: false,
            suggestions: [{ id: id === 77 ? 901 : 902, recording_mbid: MBID, title: id === 77 ? looseA.title : looseB.title, artist: 'Sefa', release_title: 'Journey', score: 0.95 }],
          });
        });

        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('.srow[data-srow="0"] [data-smore="0"]');
        let relCand; candGate = new Promise((r) => { relCand = r; });
        const openRowMatch = async (rowIdx) => {
          await page.click(`.srow[data-srow="${rowIdx}"] [data-smore="${rowIdx}"]`);
          await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
          await page.locator('.popover.menu .pop-item', { hasText: /Which song is this/i }).click();
        };
        await openRowMatch(0);
        await until(async () => candCalls.length === 1);
        await hush(page); await openRowMatch(0); // same song twice while candidates pending
        check(await said(page, 'Still looking up “Loose Song 1”'), 'list match single-flight: the same song again is told it is being looked up');
        await hush(page); await openRowMatch(1); // second song while first song pending
        check(await said(page, 'Still looking up “Loose Song 1”'), 'list match single-flight: a second song is told which one is being looked up');
        check(candCalls.length === 1 && candCalls[0] === 77, `list match single-flight: only 1 candidates call while active (${JSON.stringify(candCalls)})`);
        relCand(); candGate = null;
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        check((await page.locator('dialog[open]').count()) === 1, 'list match single-flight: only one dialog opens');
        check(await page.evaluate(() => !document.querySelector('.toast.show')), 'list match single-flight: its words are gone once the dialog is there');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await openRowMatch(1);
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        check(candCalls.length === 2 && candCalls[1] === 78, `list match single-flight: second song opens once first closes (${JSON.stringify(candCalls)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        candCalls = [];
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track[data-tid="77"] [data-act="identify"]', { state: 'attached' });
        candGate = new Promise((r) => { relCand = r; });
        await page.hover('.track[data-tid="77"]');
        await page.focus('.track[data-tid="77"] [data-act="identify"]');
        await page.keyboard.press('Enter');
        await until(async () => candCalls.length === 1);
        await page.hover('.track[data-tid="78"]');
        await page.focus('.track[data-tid="78"] [data-act="identify"]');
        await hush(page); await page.keyboard.press('Enter');
        check(await said(page, 'Still looking up “Loose Song 1”'), 'row Match single-flight: the second row is told which song is being looked up');
        check(candCalls.length === 1, `row Match single-flight: second row ignored while first is pending (${JSON.stringify(candCalls)})`);
        relCand(); candGate = null;
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        check((await page.locator('dialog[open]').count()) === 1, 'row Match single-flight: only one dialog opens');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 4d-bis. The second song pressed at once, before the first lookup's own words are due (400 ms): the answer to that
        // press stays. (Both presses in one step of the page, and its timer set after the app's: that one can't fire later)
        candCalls = [];
        candGate = new Promise((r) => { relCand = r; });
        await hush(page);
        const early = await page.evaluate(async () => {
          const match = (tid) => document.querySelector(`.track[data-tid="${tid}"] [data-act="identify"]`).click();
          match(77); match(78);
          const words = () => document.querySelector('.toast').textContent;
          const first = words(); await new Promise((r) => { setTimeout(r, 600); });
          return { first, then: words() };
        });
        check(/Still looking up “Loose Song 1”/.test(early.first) && early.then === early.first, `row Match single-flight: a second row pressed at once is told, and those words stay (${JSON.stringify(early)})`);
        check(candCalls.length === 1 && candCalls[0] === 77, `row Match single-flight: pressed at once, only the first is looked up (${JSON.stringify(candCalls)})`);
        // After "Still looking up …" fades at 3.8 s while the lookup still runs, "Looking up …" with its spinner returns
        const retold = await page.waitForFunction(() => {
          const t = document.querySelector('.toast');
          return t && t.classList.contains('show') && t.classList.contains('wait') && /Looking up “Loose Song 1” on MusicBrainz…/.test(t.textContent || '');
        }, null, { timeout: 7000 }).then(() => true, () => false);
        check(retold, 'row Match single-flight: after "Still looking up …" ends while the lookup still runs, "Looking up …" with its spinner shows again');
        relCand(); candGate = null;
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        check(await page.evaluate(() => !document.querySelector('.toast.show')), 'row Match single-flight: pressed at once, the words are gone once the dialog is there');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 4e. Navigating to /song/lib-77 while list lookup is still pending aborts stale lookup and allows hero Match
        candCalls = [];
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('.srow[data-srow="0"] [data-smore="0"]');
        candGate = new Promise((r) => { relCand = r; });
        await openRowMatch(0);
        await until(async () => candCalls.length === 1);
        await page.click('.srow[data-srow="0"] [data-ssong="0"]');
        await page.waitForSelector('[data-htag-match]');
        const calledOff = page.waitForEvent('requestfailed', { predicate: (r) => /\/tracks\/77\/candidates/.test(r.url()), timeout: 6000 }).then(() => true, () => false);
        check(await page.evaluate(() => { const b = document.querySelector('[data-htag-match]'); return !!b && !b.classList.contains('is-busy'); }), 'navigating to song page: hero Match is not busy from the list lookup');
        await page.click('[data-htag-match]');
        await until(async () => candCalls.length === 2);
        check(await calledOff, 'navigating to song page: the lookup of the page that was left is called off');
        relCand(); candGate = null;
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        check((await page.locator('dialog[open]').count()) === 1, 'navigating to song page: hero Match opens one dialog');
        check(candCalls.length === 2 && candCalls[1] === 77, `navigating to song page: hero Match starts fresh lookup (${JSON.stringify(candCalls)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 4f. A match being saved on the node: the same song asked for again waits for it, with no second question or save
        let relSave; let saveGate = new Promise((r) => { relSave = r; }); let saveFails = false; const saves = [];
        const toastNow = () => page.evaluate(() => { const t = document.querySelector('.toast'); return { shown: t.classList.contains('show'), waits: t.classList.contains('wait'), text: t.textContent }; });
        await context.route('**/v1/library/suggestions/*/accept*', async (r) => { saves.push(new URL(r.request().url()).searchParams.get('track_id')); await saveGate; if (saveFails) return json(r, { error: 'The node could not save it' }, 500); return json(r, { ...looseB, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG }); });
        candCalls = [];
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('.srow[data-srow="1"] [data-smore="1"]');
        await openRowMatch(1);
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        await page.click('dialog[open] [data-ci="0"]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(!!(await until(async () => saves.length === 1)), 'a match being saved: it is sent once picked');
        await hush(page); await openRowMatch(1);
        check(await said(page, 'Saving the match for “Loose Song 2”'), 'a match being saved: the same song asked for again says so');
        check(candCalls.length === 1 && !(await page.$('dialog[open]')), `a match being saved: no second lookup, no second question (${JSON.stringify(candCalls)})`);
        // (a plain toast goes after 3.8 s: a timer of the page set after that one can't end before it)
        await page.evaluate(() => new Promise((r) => { setTimeout(r, 4500); }));
        const during = await toastNow();
        check(during.shown && during.waits && /^Saving the match for “Loose Song 2”…$/.test(during.text), `a match being saved: the words stay, with a spinner, while it is saved (${JSON.stringify(during)})`);
        await openRowMatch(0);
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        check(candCalls.length === 2 && candCalls[1] === 77, `a match being saved: another song can be looked up meanwhile (${JSON.stringify(candCalls)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        relSave();
        check(await said(page, 'Identified: Loose Song 2'), 'a match being saved: said once it is there');
        const saved = await toastNow();
        check(!saved.waits && !/Saving the match/.test(saved.text), `a match being saved: its words are gone once it is saved (${JSON.stringify(saved)})`);
        check(await until(async () => !(await toastNow()).shown, 9000), 'a match being saved: no message stays on after it');
        check(saves.length === 1 && saves[0] === '78', `a match being saved: one save (${JSON.stringify(saves)})`);

        // 4g. The save fails: the song asked for again meanwhile stops waiting, the error takes the words' place, and it can be asked again
        saveFails = true; saveGate = new Promise((r) => { relSave = r; }); candCalls = [];
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('.srow[data-srow="0"] [data-smore="0"]');
        await openRowMatch(0);
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        await page.click('dialog[open] [data-ci="0"]');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(!!(await until(async () => saves.length === 2)), 'a save that fails: it is sent once picked');
        await openRowMatch(0);
        check(await said(page, 'Saving the match for “Loose Song 1”') && (await toastNow()).waits, 'a save that fails: the same song asked for again says it is being saved, with a spinner');
        relSave();
        check(await said(page, 'The node could not save it'), 'a save that fails: the error is said');
        const refused = await toastNow();
        check(!refused.waits && !/Saving the match/.test(refused.text), `a save that fails: its words are gone (${JSON.stringify(refused)})`);
        check(await until(async () => !(await toastNow()).shown, 12000), 'a save that fails: no message stays on after the error');
        await openRowMatch(0);
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        check(candCalls.length === 2 && saves.length === 2, `a save that fails: the song can be asked for again (${JSON.stringify(candCalls)}, ${saves.length} saves)`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        // 4h. runMatchTrack re-asks a track marked in tracksOld after library_changed instead of using stale trackCache
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track[data-tid="77"] [data-act="song"]');
        await page.click('.track[data-tid="77"] [data-act="song"]');
        await page.waitForSelector('[data-htag-match]');
        looseA = { ...looseA, title: 'Renamed Loose Song 1' };
        sock4.send(JSON.stringify({ type: 'library_changed' }));
        await page.waitForTimeout(500);
        const getsBefore = track77Gets;
        await page.click('[data-htag-match]');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        const dlgText = await page.evaluate(() => document.querySelector('dialog[open]')?.textContent || '');
        check(track77Gets > getsBefore && /Renamed Loose Song 1/.test(dlgText), `runMatchTrack after library_changed re-fetches track 77 (gets+=${track77Gets - getsBefore}, dialog=${dlgText.slice(0, 140)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        check(!state.errors.length, `single-flight: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
