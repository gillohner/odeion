// Keyboard focus restoration for:
//   1. Song row Match button ([data-act="identify"]): accepting a MusicBrainz suggestion removes Match,
//      updates [data-act="song"] href to the canonical song id, and moves focus to [data-act="song"]
//      unless the user moved focus away while accept was in flight.
//   2. Artist releases Try again (#irelretry) on both /artist/:id and /artist/:id/releases/albums:
//      pressing Try again triggers refresh=1 (loading()), and restores focus to #irelretry,
//      [data-failed] [data-retry], #ialbums .relsec h3, or the page heading once the latest draw
//      settles, unless the user acted elsewhere or navigated away.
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
      const libTracks = [loose, loose2, loose3, loose4];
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
      await context.addInitScript(([q, a]) => { localStorage.setItem('pm.browserQueue', q); localStorage.setItem('pm.browserAt', a); }, [
        JSON.stringify([{ id: loose4.id, uri: 'track:80', track_id: 80, title: loose4.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 }]),
        JSON.stringify({ index: 0, id: 80, pos: 0 }),
      ]);
      await context.route(/\/v1\/library\/tracks\/80(\?|$)/, (r) => json(r, libTracks[3]));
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
            { id: id === 78 ? 902 : id === 79 ? 903 : id === 80 ? 904 : 901, recording_mbid: MBID, title: t.title, artist: 'Sefa', release_title: 'Journey', score: 0.95 },
          ],
        });
      });
      await context.route('**/v1/library/suggestions/*/accept*', async (r) => {
        const sid = Number(new URL(r.request().url()).pathname.split('/')[4]);
        if (sid === 902 && acceptGate) await acceptGate;
        if (sid === 903) {
          libTracks[2] = { ...loose3, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG };
          return json(r, libTracks[2]);
        }
        if (sid === 904) {
          libTracks[3] = { ...loose4, canonical: [{ kind: 'recording', mbid: MBID }], canonical_uri: fx.SONG };
          return json(r, libTracks[3]);
        }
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
        await page.click('#search');
        await page.evaluate(() => document.getElementById('search')?.blur());
        relAccept();
        await until(() => page.evaluate(() => !document.querySelector('.track[data-tid="78"] [data-act="identify"]')));
        check(await page.evaluate(() => document.activeElement === document.body), `${tag}: Match does not steal focus after user interacted and blurred`);

        // 1b-bis. Background list redraw during open Match dialog still restores focus to fresh row on cancel
        await page.waitForSelector('.track[data-tid="79"] [data-act="identify"]', { state: 'attached' });
        await page.hover('.track[data-tid="79"]');
        await page.focus('.track[data-tid="79"] [data-act="identify"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ci="0"]');
        await page.evaluate(() => document.querySelector('.track[data-tid="79"] [data-act="identify"]')?.remove());
        // Simulate background replacement of track 79's identify button before closing modal
        await page.evaluate(() => {
          const row = document.querySelector('.track[data-tid="79"]');
          if (row) {
            const b = document.createElement('button');
            b.className = 'lnk'; b.dataset.act = 'identify'; b.textContent = 'Match';
            row.querySelector('.title')?.appendChild(b);
          }
        });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        check(await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return a?.dataset?.act === 'more' || (a?.dataset?.act === 'identify' && a?.closest('.track')?.dataset?.tid === '79');
        })), `${tag}: Match cancel after row replacement restores focus to row`);
      }

      // 1c. Row menu "Which song is this?…" (keyboard, including phone): cancel -> [data-act="more"]; accept -> phone stays on [data-act="more"], desktop recovers [data-act="song"]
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

      // When anchor detaches while dialog is open (dropped focus), accept on phone must stay on [data-act="more"] (not tabindex=-1 [data-act="song"]), desktop focuses [data-act="song"]
      await pickMenuMatch(79);
      await page.evaluate(() => document.querySelector('.track[data-tid="79"] [data-act="more"]')?.remove());
      await page.keyboard.press('Enter');
      await until(() => page.evaluate((m) => document.querySelector('.track[data-tid="79"] [data-act="song"]')?.getAttribute('href') === `/song/mb-${m}`, MBID));
      const expectedAct = phone ? 'more' : 'song';
      const recoveredMenuMatch = await page.evaluate(() => {
        const a = document.activeElement;
        return { act: a?.dataset?.act || null, tid: a?.closest('.track')?.dataset?.tid || null, tabIndex: a?.tabIndex ?? null };
      });
      check(recoveredMenuMatch.act === expectedAct && recoveredMenuMatch.tid === '79' && recoveredMenuMatch.tabIndex >= 0, `${tag}: menu "Which song is this?…" recovers focus to [data-act="${expectedAct}"] (${JSON.stringify(recoveredMenuMatch)})`);

      // 1d. Queue page "Which song is this?…" recovers focus to [data-qmore="0"] after Queue redraw
      await fx.go(page, '/queue');
      await page.waitForSelector('.list-row[data-qrow="0"] [data-qmore="0"]');
      await page.focus('.list-row[data-qrow="0"] [data-qmore="0"]');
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
      check(await until(() => page.evaluate(() => document.activeElement?.dataset?.qmore === '0')), `${tag}: Queue menu "Which song is this?…" recovers focus to [data-qmore="0"]`);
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
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
