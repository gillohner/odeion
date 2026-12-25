// Search redraw focus preservation and Item-page rating/notes lock & focus recovery:
//   1. Search (#scontent): keyboard focus on People, Collections, Song controls/rows, Album tiles,
//      Tag chips (#stags), Facet chips, and Top result survives late streaming sources and late
//      /search/tags redraws (following the same item even if late hits insert rows before it), while
//      "See all N songs" still moves focus onto the newly revealed row.
//   2. Item page My rating & Notes: stars and Save notes of an item are saved one after the other,
//      each with what the one before saved, also after the page was left during a redraw; a held Enter
//      rates once; failed in-place
//      redraw after rating or note save moves keyboard focus to Try again; Cancel resets discarded
//      text and Escape closes the notes editor back to Edit/Add notes.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-search-redraw-focus-and-review.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || '/tmp/search-redraw-focus-review-shots');
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = await Promise.resolve().then(fn).catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(40); } };
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const PK1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const PK2 = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';

const libSongs = Array.from({ length: 8 }, (_, k) => ({
  kind: 'song',
  id: `lib-${10 + k}`,
  track_id: 10 + k,
  title: `Ambient Song ${k + 1}`,
  subtitle: 'Ada',
  keys: [`track:${10 + k}`],
}));
const libHits = [
  ...libSongs,
  { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'] },
  { kind: 'playlist', id: 'c1', title: 'Ambient Mix', subtitle: '3 songs · your playlist' },
];
const pubkyHits = [
  { kind: 'song', id: 'tidal-900', title: 'Late Ambient Song', subtitle: 'Bicep', keys: ['tidal:900'], uri: 'https://tidal.com/track/900' },
  { kind: 'album', id: 'tidal-901', title: 'Late Ambient Album', subtitle: 'Bicep', keys: ['tidal:901'] },
  { kind: 'person', id: PK1, title: 'Ada Lovelace', subtitle: 'Collector', page: `https://pubky.app/profile/${PK1}` },
  { kind: 'person', id: PK2, title: 'Grace Hopper', subtitle: 'Curator', page: `https://pubky.app/profile/${PK2}` },
];

const albumItem = {
  kind: 'album',
  id: 'lib-7',
  source: 'Your library',
  source_id: 'library',
  uri: 'https://musicbrainz.org/release/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d07',
  song_uri: null,
  link: 'https://musicbrainz.org/release/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d07',
  target: { album_id: 7 },
  title: 'Journey',
  artist: { id: 'lib-11', name: 'Sefa' },
  album: null,
  year: 2024,
  plays_from: { service: 'library', label: 'Your library' },
  connect: [],
  reading: false,
  pending: false,
  songs: [fx.track].map((t, k) => ({ ...t, no: k + 1, id: 'lib-1', track_id: 1, artist: 'Sefa', versions: [] })),
  albums: [],
  versions: [],
  also_on: [],
  open_on: [],
  related: [],
  concerts: [],
  about: [],
  section: 'albums',
};

const SIZES = [[1280, false], [1024, false], [768, false], [360, true]];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of SIZES) {
      const tag = `${w}${mobile ? '-phone' : ''}`;

      // ---- Part 1: Search redraw focus preservation ----
      {
        const { page, context, state } = await fx.create(browser, w, {
          mobile,
          tracks: [fx.track],
          fixtures: {
            '/pubky': { body: { user: PK1 } },
            '/sources': { body: [{ id: 'tidal', name: 'TIDAL', enabled: true, status: 'ready', features: ['search', 'play'] }] },
          },
        });

        await context.addInitScript(() => {
          const real = window.fetch;
          window.fetch = async (input, init) => {
            const r = await real(input, init);
            if (!String((input && input.url) || input).includes('/v1/search?')) return r;
            const lines = (await r.text()).split('\n').filter(Boolean);
            const enc = new TextEncoder();
            const held = new Promise((res) => { window.pmReleaseSearch = res; });
            const body = new ReadableStream({
              async start(c) {
                c.enqueue(enc.encode(lines[0] + '\n'));
                await held;
                for (const l of lines.slice(1)) c.enqueue(enc.encode(l + '\n'));
                c.close();
              },
            });
            return new Response(body, { status: r.status, headers: r.headers });
          };
        });

        let releaseTags = null;
        await page.route(/\/v1\/search\/tags\?/, async (r) => {
          await new Promise((res) => { releaseTags = res; });
          return json(r, { mine: [{ label: 'ambient', count: 4 }], others: ['chill'] });
        });
        await page.route(/\/v1\/search\?/, (r) => r.fulfill({
          status: 200,
          headers: { 'content-type': 'application/x-ndjson', 'x-pm-sources': 'library,pubky' },
          body: [
            JSON.stringify({ source: 'library', ms: 5, status: 'ok', hits: libHits, counts: [] }),
            JSON.stringify({ source: 'pubky', ms: 15, status: 'ok', hits: pubkyHits, counts: [] }),
          ].join('\n') + '\n',
        }));

        await fx.go(page, '/search?q=ambient');
        await page.waitForSelector('[data-sother="playlist:0"]');

        // 1a. Focus on Collections row, then release late /search/tags
        await page.focus('[data-sother="playlist:0"]');
        check(await page.evaluate(() => document.activeElement?.dataset?.sother === 'playlist:0'), `${tag}: focused Collections row before tag arrival`);
        await until(() => releaseTags);
        releaseTags();
        await page.waitForSelector('[data-stag="ambient"]');
        check(await page.evaluate(() => document.activeElement?.dataset?.sother === 'playlist:0'), `${tag}: Collections row keeps focus after late /search/tags`);

        // 1b. Focus on Song row (Ambient Song 2 -> srow 1 on desktop, or .srow on phone), then release late pubky stream (which inserts Late Ambient Song before it? Wait: pubky is lower SOURCE_RANK than library, let's check both song row & tile!)
        if (mobile) {
          await page.focus('[data-skind="song"] .srow[data-srow="1"]');
          await page.evaluate(() => window.pmReleaseSearch());
          await page.waitForSelector('[data-sother="person:0"]');
          check(await page.evaluate(() => document.activeElement?.matches('[data-skind="song"] .srow[data-srow]') && /Ambient Song 2/.test(document.activeElement.textContent)), `${tag}: phone song row keeps focus across late source stream`);
        } else {
          await page.focus('[data-skind="song"] .srow[data-srow="1"] [data-smore]');
          await page.evaluate(() => window.pmReleaseSearch());
          await page.waitForSelector('[data-sother="person:0"]');
          check(await page.evaluate(() => document.activeElement?.matches('[data-smore]') && /Ambient Song 2/.test(document.activeElement.closest('.srow')?.textContent || '')), `${tag}: song ⋯ keeps focus across late source stream`);

          // 1c. Test See all N songs still moves focus to row 6
          await page.focus('[data-sallsongs]');
          await page.click('[data-sallsongs]');
          check(await page.evaluate(() => {
            const r = document.activeElement?.closest('.srow');
            return r && r.dataset.srow === '6';
          }), `${tag}: See all N songs moves focus to row 6`);

          // Focus on tag chip across an actual late source stream redraw
          releaseTags = null;
          await fx.go(page, '/search?q=chill');
          await page.waitForSelector('[data-sother="playlist:0"]');
          await until(() => releaseTags);
          releaseTags();
          await page.waitForSelector('[data-stag="ambient"]');
          await page.focus('[data-stag="ambient"]');
          await page.evaluate(() => window.pmReleaseSearch());
          await page.waitForSelector('[data-sother="person:0"]');
          check(await page.evaluate(() => document.activeElement?.dataset?.stag === 'ambient'), `${tag}: tag chip keeps focus across late source stream`);

          // Focus on a facet chip and a People row across a late /search/tags redraw
          releaseTags = null;
          await fx.go(page, '/search?q=facetcheck');
          await page.waitForSelector('[data-sother="playlist:0"]');
          await page.evaluate(() => window.pmReleaseSearch());
          await page.waitForSelector('[data-sother="person:1"]');
          await page.focus('[data-sother="person:1"]');
          await until(() => releaseTags);
          releaseTags();
          await page.waitForSelector('[data-stag="ambient"]');
          check(await page.evaluate(() => document.activeElement?.dataset?.sother === 'person:1'), `${tag}: People row keeps focus across late /search/tags redraw`);

          releaseTags = null;
          await fx.go(page, '/search?q=facetcheck2');
          await page.waitForSelector('[data-sother="playlist:0"]');
          await page.evaluate(() => window.pmReleaseSearch());
          await page.waitForSelector('[data-facet="kind:song"]');
          await page.focus('[data-facet="kind:song"]');
          await until(() => releaseTags);
          releaseTags();
          await page.waitForSelector('[data-stag="ambient"]');
          check(await page.evaluate(() => document.activeElement?.dataset?.facet === 'kind:song'), `${tag}: facet chip keeps focus across late /search/tags redraw`);
        }

        // Verify a second search where pubky arrives AFTER user focuses an album tile and a tag chip
        await page.screenshot({ path: path.join(SHOTS, `search-${tag}.png`) });
        check(!state.errors.length, `${tag}: no page errors in Search`);
        await context.close();
      }

      // ---- Part 2: Search late source reordering / tile & tag chip focus ----
      if (w === 1280 || w === 360) {
        const { page, context, state } = await fx.create(browser, w, {
          mobile,
          tracks: [fx.track],
          fixtures: { '/pubky': { body: { user: PK1 } } },
        });
        await context.addInitScript(() => {
          const real = window.fetch;
          window.fetch = async (input, init) => {
            const r = await real(input, init);
            if (!String((input && input.url) || input).includes('/v1/search?')) return r;
            const lines = (await r.text()).split('\n').filter(Boolean);
            const enc = new TextEncoder();
            const held = new Promise((res) => { window.pmReleaseSecond = res; });
            const body = new ReadableStream({
              async start(c) {
                c.enqueue(enc.encode(lines[0] + '\n'));
                await held;
                for (const l of lines.slice(1)) c.enqueue(enc.encode(l + '\n'));
                c.close();
              },
            });
            return new Response(body, { status: r.status, headers: r.headers });
          };
        });
        const extraPubAlbum = { kind: 'album', id: 'tidal-902', title: 'Second Ambient Album', subtitle: 'Orbital', keys: ['tidal:902'] };
        const extraPeople = Array.from({ length: 10 }, (_, k) => ({ kind: 'person', id: `pk-p${k}`, title: `Person ${k}`, subtitle: 'Listener', page: `https://pubky.app/profile/pk-p${k}` }));
        const lateLibPeople = [{ kind: 'person', id: 'pk-top', title: 'Top Lib Person', subtitle: 'Collector', page: 'https://pubky.app/profile/pk-top' }];
        let releaseLateTags = null;
        await page.route(/\/v1\/search\/tags\?/, async (r) => {
          await new Promise((res) => { releaseLateTags = res; });
          return json(r, { mine: [{ label: 'ambient', count: 4 }], others: [] });
        });
        await page.route(/\/v1\/search\?/, (r) => r.fulfill({
          status: 200,
          headers: { 'content-type': 'application/x-ndjson', 'x-pm-sources': 'pubky,library' },
          // Pubky answers first with 2 albums + 10 people; then library inserts song + Journey + 1 person before them!
          body: [
            JSON.stringify({ source: 'pubky', ms: 5, status: 'ok', hits: [...(r.request().url().includes('songcheck') ? Array.from({ length: 6 }, (_, k) => ({ kind: 'song', id: `tidal-95${k}`, title: `Pushed Song ${k}`, subtitle: 'Bicep', keys: [`tidal:95${k}`], uri: `https://tidal.com/track/95${k}` })) : []), ...(r.request().url().includes('topcheck') ? [{ kind: 'album', id: 'tidal-970', title: 'Topcheck', subtitle: 'Bicep', keys: ['tidal:970'] }] : []), ...(r.request().url().includes('disabledcheck') ? [{ kind: 'album', id: 'tidal-980', title: 'Disabledcheck', subtitle: 'Bicep', keys: ['tidal:980'], exact: true }] : []), pubkyHits[1], extraPubAlbum, ...extraPeople], counts: [] }),
            JSON.stringify({ source: 'library', ms: 20, status: 'ok', hits: [...(r.request().url().includes('topcheck') ? [{ kind: 'song', id: 'lib-60', track_id: 60, title: 'Topcheck', subtitle: 'Ada', keys: ['track:60'], exact: true }] : []), libHits[0], libHits[8], libHits[9], ...lateLibPeople], counts: [] }),
          ].join('\n') + '\n',
        }));

        await fx.go(page, '/search?q=ambient');
        await page.waitForSelector('[data-skind="album"] [data-tile="0"]');
        await page.focus('[data-skind="album"] [data-tile="0"]');
        check(await page.evaluate(() => document.activeElement?.getAttribute('title') === 'Late Ambient Album'), `${tag}: focused Late Ambient Album tile before library arrives`);
        await page.evaluate(() => window.pmReleaseSecond());
        await page.waitForSelector('[data-sother="playlist:0"]');
        check(await page.evaluate(() => document.activeElement?.classList.contains('tile') && document.activeElement?.getAttribute('title') === 'Late Ambient Album'), `${tag}: focus follows Late Ambient Album tile when library inserts Journey before it`);

        // Also test Top result and People section recovery when row 9 is pushed past the 10-row slice
        await page.focus('[data-sopen="top"]');
        await until(() => releaseLateTags);
        releaseLateTags();
        await page.waitForSelector('[data-stag="ambient"]');
        check(await page.evaluate(() => document.activeElement?.matches('[data-sopen="top"]')), `${tag}: Top result link keeps focus across late /search/tags`);

        // A song pushed out of the six shown: on to See all, not to Play (on a phone the row) of the song now in its place
        await fx.go(page, '/search?q=songcheck');
        await page.waitForSelector('[data-skind="song"] .srow[data-srow="5"]');
        await page.focus(`[data-skind="song"] .srow[data-srow="5"]${mobile ? '' : ' [data-splay]'}`);
        await page.evaluate(() => window.pmReleaseSecond());
        await page.waitForSelector('[data-sother="playlist:0"]');
        check(await page.evaluate(() => /Pushed Song 4/.test(document.querySelector('[data-skind="song"] .srow[data-srow="5"]').textContent) && document.activeElement?.matches('[data-sallsongs]')), `${tag}: a song pushed out of the list hands the focus to See all`);

        // Another Top result: on to the section heading, not the link or Play of the item now in its place
        await fx.go(page, '/search?q=topcheck');
        await page.waitForSelector('[data-splaytop]'); await page.focus('[data-splaytop]');
        check(await page.evaluate(() => /Album/.test(document.querySelector('#stop .sub').textContent)), `${tag}: the album is the Top result first`);
        await page.evaluate(() => window.pmReleaseSecond());
        await page.waitForSelector('[data-sother="playlist:0"]');
        check(await page.evaluate(() => /Song/.test(document.querySelector('#stop .sub').textContent) && document.activeElement?.matches('#stop .section-head h3[data-navfocus]')), `${tag}: another Top result moves focus to Top result heading, not its link or Play`);

        // Verify pushed-past-slice People row moves focus to People section heading rather than another person's row
        await fx.go(page, '/search?q=slicecheck');
        await page.waitForSelector('[data-sother="person:9"]');
        await page.focus('[data-sother="person:9"]');
        await page.evaluate(() => window.pmReleaseSecond());
        await page.waitForSelector('[data-sother="playlist:0"]');
        check(await page.evaluate(() => !!document.activeElement?.matches('[data-skind="person"] .section-head h3[data-navfocus]')), `${tag}: People row pushed past 10-item cap moves focus to People heading`);

        // Same Top result whose Play comes back disabled moves focus to its link (next control), not body
        await fx.go(page, '/search?q=disabledcheck');
        await page.waitForSelector('[data-splaytop]');
        await page.evaluate(() => {
          const orig = Element.prototype.insertAdjacentHTML;
          Element.prototype.insertAdjacentHTML = function (pos, html) {
            orig.call(this, pos, html);
            const b = this.querySelector && this.querySelector('[data-splaytop]');
            if (b) b.disabled = true;
          };
          window.__restoreIAH = () => { Element.prototype.insertAdjacentHTML = orig; };
        });
        await page.focus('[data-splaytop]');
        await page.evaluate(() => window.pmReleaseSecond());
        await page.waitForSelector('[data-sother="playlist:0"]');
        await page.evaluate(() => { window.__restoreIAH && window.__restoreIAH(); });
        check(await page.evaluate(() => document.activeElement?.matches('[data-sopen="top"]')), `${tag}: disabled Top Play moves focus to Top result link`);
        check(!state.errors.length, `${tag}: no page errors in Search reorder`);
        await context.close();
      }

      // ---- Part 3: Item page My rating & Notes lock, Cancel/Escape, and failed redraw focus ----
      if (w === 1280 || w === 768 || w === 360) {
        const { page, context, state } = await fx.create(browser, w, {
          mobile,
          tracks: [fx.track],
          fixtures: {
            '/item/album/lib-7': { body: albumItem },
            '/item/album/lib-7/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
          },
        });
        let review = { rating: null, text: 'Initial note' };
        let putGate = null;
        let putCalls = 0; const puts = [];
        let itemGate = null; let itemAsked = 0; let itemDone = 0; let pending = 0; // (pending: so many answers say more songs come)
        let inFlightPuts = 0;
        let maxConcurrentPuts = 0;
        let failItemGet = false;
        await page.route(/\/v1\/item\/album\/lib-7$/, async (r) => {
          if (failItemGet) return json(r, { error: 'Node offline' }, 502);
          itemAsked++; if (itemGate) await itemGate;
          await json(r, pending-- > 0 ? { ...albumItem, pending: true } : albumItem); itemDone++; return undefined;
        });
        let reviewsGate = null; let reviewsRead = 0;
        await page.route(/\/v1\/reviews(\?.*)?$/, async (r) => {
          const m = r.request().method();
          // (answered with what was stored when it was asked)
          if (m === 'GET') { const now = review; reviewsRead++; if (reviewsGate) await reviewsGate; return json(r, { reviews: now ? [now] : [] }); }
          if (m === 'PUT') {
            putCalls++; puts.push(r.request().postDataJSON());
            inFlightPuts++;
            maxConcurrentPuts = Math.max(maxConcurrentPuts, inFlightPuts);
            const body = JSON.parse(r.request().postData() || '{}');
            if (putGate) await putGate;
            inFlightPuts--;
            review = { rating: body.rating ?? null, text: body.text || '' };
            return json(r, {});
          }
          if (m === 'DELETE') {
            review = null; // (as the node does: the notes go with it)
            return json(r, {});
          }
          return json(r, {});
        });

        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#stars [data-rate="6"]');

        // 3a. Shared review queue: clicking a star queues behind in-flight save without concurrent PUTs, and #notesbtn stays disabled until the star save finishes
        let relPut; putGate = new Promise((res) => { relPut = res; });
        await page.click('#stars [data-rate="6"]');
        await until(() => putCalls === 1);
        check(await page.evaluate(() => document.getElementById('notesbtn').disabled === true), `${tag}: #notesbtn is disabled while star save is in flight`);
        await page.click('#stars [data-rate="8"]');
        await sleep(120);
        check(putCalls === 1 && maxConcurrentPuts === 1, `${tag}: queued star waits for in-flight save (${putCalls} PUT, max ${maxConcurrentPuts} in flight)`);
        putGate = null; relPut();
        await until(async () => (await page.locator('#ratingval').textContent()) === '4 of 5');
        check(review.rating === 8 && putCalls === 2 && maxConcurrentPuts === 1, `${tag}: queued star (4 of 5) saved cleanly in sequence (${putCalls} PUTs, max ${maxConcurrentPuts} concurrent)`);
        check(await page.evaluate(() => document.getElementById('notesbtn').disabled === false), `${tag}: #notesbtn is re-enabled after save settles`);

        // (nothing on its way any more: every save answered, every page read drawn)
        const quiet = () => until(async () => {
          const n = itemAsked; const still = () => itemAsked === n && itemDone === n && !inFlightPuts;
          if (!still() || !(await page.evaluate(() => document.getElementById('notesbtn')?.disabled === false))) return false;
          await sleep(150); return still();
        });

        // 3a-clear: Clearing a star rating keeps the stars visually grey even while focus stays on that star
        await page.mouse.move(0, 0);
        await page.focus('#stars [data-rate="8"]');
        await page.keyboard.press('Enter');
        await until(async () => (await page.locator('#ratingval').textContent()).trim() === ''); await quiet();
        check(await page.evaluate(() => !!document.activeElement?.matches('#stars [data-rate="8"]')), `${tag}: the star that was cleared has the focus again`);
        const clearedStars = await page.evaluate(() => [...document.querySelectorAll('#stars .star')].map((s) => s.className.replace('star ', '')).join(','));
        check(clearedStars === 'f0,f0,f0,f0,f0', `${tag}: clearing rating via keyboard leaves stars grey while focused (${clearedStars})`);

        // 3a-order: a star and Save notes on their way together: neither sends the other's old value
        await page.click('#notesbtn'); await page.fill('#notestext', 'Second note');
        let relBoth; putGate = new Promise((res) => { relBoth = res; }); let before = putCalls;
        await page.click('#stars [data-rate="4"]'); await until(() => putCalls === before + 1);
        await page.click('#notessave'); putGate = null; relBoth();
        await until(() => putCalls === before + 2); const last = puts[puts.length - 1];
        check(last.rating === 4 && last.text === 'Second note', `${tag}: notes saved behind a star keep its rating (${JSON.stringify(last)})`);
        check(!!(await until(async () => /Second note/.test(await page.locator('#notes').textContent()) && (await page.locator('#ratingval').textContent()) === '2 of 5')), `${tag}: both are on the page`);

        await quiet();
        // 3a-twice: a star waiting behind another, pressed again once the page shows the first: it is set, not cleared
        let rel1; putGate = new Promise((res) => { rel1 = res; }); before = putCalls;
        await page.click('#stars [data-rate="6"]'); await until(() => putCalls === before + 1);
        await page.click('#stars [data-rate="8"]'); let rel2; putGate = new Promise((res) => { rel2 = res; }); rel1();
        await until(async () => putCalls === before + 2 && (await page.locator('#ratingval').textContent()) === '3 of 5');
        await page.click('#stars [data-rate="8"]'); putGate = null; rel2();
        await until(() => putCalls === before + 3); await quiet();
        check(putCalls === before + 3 && !!review && review.rating === 8, `${tag}: a star pressed again before it is shown stays set (${putCalls - before} PUT, ${review && review.rating})`);

        // 3a-shown: with 4 of 5 shown, 3 and then 4 again while 3 is on its way: 4 stays
        let rel3; putGate = new Promise((res) => { rel3 = res; }); before = putCalls;
        await page.click('#stars [data-rate="6"]'); await until(() => putCalls === before + 1);
        await page.click('#stars [data-rate="8"]'); putGate = null; rel3();
        await until(() => putCalls === before + 2); await quiet();
        check(putCalls === before + 2 && !!review && review.rating === 8 && (await page.locator('#ratingval').textContent()) === '4 of 5', `${tag}: the star shown, pressed again behind another, is set (${putCalls - before} PUT, ${review && review.rating})`);

        // 3a-between: 2 is saved but the page still shows 4: 4 pressed then is set, not cleared
        let relMid; itemGate = new Promise((res) => { relMid = res; }); before = putCalls; let asked = itemAsked;
        await page.click('#stars [data-rate="4"]'); await until(() => putCalls === before + 1 && itemAsked > asked);
        await page.click('#stars [data-rate="8"]'); await until(() => putCalls === before + 2); itemGate = null; relMid(); await quiet();
        check(putCalls === before + 2 && !!review && review.rating === 8, `${tag}: the star still shown, pressed after another was saved, is set (${putCalls - before} PUT, ${review && review.rating})`);
        await page.click('#stars [data-rate="4"]'); await until(async () => (await page.locator('#ratingval').textContent()) === '2 of 5'); await quiet();

        // 3a-hold: Enter held on a star rates once, held while it is saved and after the redraw (a guard: the busy mark and the page's
        // held-key rule each stop it too)
        let relHold; putGate = new Promise((res) => { relHold = res; }); before = putCalls;
        await page.focus('#stars [data-rate="6"]'); await page.keyboard.down('Enter'); await until(() => putCalls === before + 1);
        for (let k = 0; k < 6; k++) { await page.keyboard.down('Enter'); await sleep(40); }
        putGate = null; relHold(); await until(async () => (await page.locator('#ratingval').textContent()) === '3 of 5'); await quiet();
        const onStar = () => page.evaluate(() => !!document.activeElement?.matches('#stars [data-rate="6"]'));
        check(await onStar(), `${tag}: the star has the focus again while Enter is still held`);
        for (let k = 0; k < 6; k++) { await page.keyboard.down('Enter'); await sleep(40); }
        await page.keyboard.up('Enter'); await quiet();
        check(putCalls === before + 1 && !!review && review.rating === 6 && await onStar(), `${tag}: Enter held on a star rates once (guard, ${putCalls - before} PUT, ${review && review.rating})`);

        // 3a-away: the page left while a star is on its way, and opened again before it is saved (a page that
        // came in steps: it was drawn again by itself first)
        await quiet(); pending = 1; const drawn0 = itemDone; await fx.go(page, '/album/lib-7'); await until(() => itemDone >= drawn0 + 2, 9000); await quiet();
        let relAway; putGate = new Promise((res) => { relAway = res; }); before = putCalls;
        await page.click('#stars [data-rate="4"]'); await until(() => putCalls === before + 1);
        await page.evaluate(() => document.querySelector('.nav-item[data-view="playlists"]').click());
        await until(() => page.evaluate(() => location.pathname === '/playlists' && !document.querySelector('#stars')));
        await page.goBack(); await page.waitForSelector('#stars [data-rate="10"]');
        check(await page.evaluate(() => document.getElementById('notesbtn').disabled && /3 of 5/.test(document.getElementById('ratingval').textContent)), `${tag}: opened again, the page shows the old rating and no notes while it is saved`);
        putGate = null; relAway();
        check(!!(await until(() => page.evaluate(() => document.getElementById('notesbtn')?.disabled === false && document.getElementById('ratingval').textContent === '2 of 5'))), `${tag}: once saved, that page shows it and Edit notes is on`);

        // 3a-leave: the page left while it is drawn again after a rating: the next rating is still saved, and notes open
        let relItem; itemGate = new Promise((res) => { relItem = res; }); before = putCalls; asked = itemAsked;
        await page.click('#stars [data-rate="8"]'); await until(() => putCalls === before + 1 && itemAsked > asked); // (saved, being drawn again)
        await page.evaluate(() => document.querySelector('.nav-item[data-view="playlists"]').click());
        await until(() => page.evaluate(() => location.pathname === '/playlists' && !document.querySelector('#stars')));
        itemGate = null; relItem(); await page.goBack();
        await page.waitForSelector('#stars [data-rate="10"]');
        check(await page.evaluate(() => document.getElementById('notesbtn').disabled === false), `${tag}: Edit notes is on when you come back`);
        before = putCalls; await page.click('#stars [data-rate="10"]');
        check(!!(await until(async () => putCalls === before + 1 && (await page.locator('#ratingval').textContent()) === '5 of 5')), `${tag}: a rating after a page left during its redraw is saved (${putCalls - before} PUT)`);
        review = { rating: null, text: 'Initial note' }; await fx.go(page, '/album/lib-7'); await page.waitForSelector('#notesbtn');

        // 3b. Cancel resets discarded draft text; Escape closes editor back to Edit notes
        await page.click('#notesbtn');
        await page.fill('#notestext', 'Discarded draft');
        await page.click('#notescancel');
        await page.click('#notesbtn');
        check(await page.evaluate(() => document.getElementById('notestext').value === 'Initial note'), `${tag}: Cancel resets #notestext back to saved text`);
        await page.fill('#notestext', 'Another draft');
        await page.keyboard.press('Escape');
        check(await page.evaluate(() => document.getElementById('notesedit').hidden && document.activeElement?.id === 'notesbtn'), `${tag}: Escape closes #notesedit and restores focus to #notesbtn`);
        await page.click('#notesbtn');
        check(await page.evaluate(() => document.getElementById('notestext').value === 'Initial note'), `${tag}: Escape-cancel also resets #notestext`);

        // 3c. Failed in-place redraw after saving notes moves focus to Try again
        failItemGet = true;
        await page.fill('#notestext', 'Saved before offline');
        await page.focus('#notessave');
        await page.keyboard.press('Enter');
        const retried = await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]')));
        check(!!retried, `${tag}: failed redraw after #notessave moves focus to Try again (guard)`);

        // Recover and test failed redraw after keyboard star save
        failItemGet = false;
        await page.click('[data-failed] [data-retry]');
        await page.waitForSelector('#stars [data-rate="8"]');
        failItemGet = true;
        await page.focus('#stars [data-rate="8"]');
        await page.keyboard.press('Enter');
        const starRetried = await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]')));
        check(!!starRetried, `${tag}: failed redraw after star rating moves focus to Try again (guard)`);
        failItemGet = false;
        await page.click('[data-failed] [data-retry]');
        await page.waitForSelector('#stars [data-rate="8"]');

        // 3d. Star pressed while notes box is open keeps #notesedit open and preserves draft words
        await page.click('#notesbtn');
        await page.fill('#notestext', 'Unsaved note draft');
        await page.focus('#stars [data-rate="6"]');
        await page.keyboard.press('Enter');
        await until(async () => (await page.locator('#ratingval').textContent()) === '3 of 5');
        await quiet();
        check(await page.evaluate(() => !document.getElementById('notesedit').hidden && document.getElementById('notestext').value === 'Unsaved note draft'), `${tag}: star pressed while notes box is open keeps typed draft words (guard)`);
        await page.click('#notescancel');

        // 3e. Rating save redraw waits while a comment is being typed, then redraws once comment typing finishes
        await page.waitForSelector('#icomments textarea');
        await page.fill('#icomments textarea', 'Typing a comment');
        const askedWhileTyping = itemAsked;
        await page.click('#stars [data-rate="10"]');
        const tenShown = await until(() => page.evaluate(() => document.querySelector('#ratingval').textContent === '5 of 5' && document.querySelector('#stars [data-rate="10"]').getAttribute('aria-pressed') === 'true'));
        check(!!tenShown && review.rating === 10, `${tag}: the new rating shows while the redraw waits for the comment`);
        const putsAtTen = putCalls;
        await page.click('#stars [data-rate="10"]'); // (the same star again clears it: the first press is over, though the page isn't drawn again yet)
        const cleared = await until(() => page.evaluate(() => document.querySelector('#ratingval').textContent === '' && !document.querySelector('#stars [aria-pressed="true"]')));
        check(!!cleared && putCalls === putsAtTen + 1 && !(review && review.rating), `${tag}: the same star pressed again clears it, also before that redraw (${putCalls - putsAtTen}, ${review && review.rating})`);
        await page.click('#stars [data-rate="10"]'); await until(() => page.evaluate(() => document.querySelector('#ratingval').textContent === '5 of 5'));
        await sleep(350);
        check(itemAsked === askedWhileTyping && await page.evaluate(() => document.querySelector('#icomments textarea')?.value === 'Typing a comment'), `${tag}: rating save waits to redraw while comment draft is present`);
        await page.fill('#icomments textarea', '');
        await page.focus('#icomments textarea');
        await page.evaluate(() => document.querySelector('#stars [data-rate="8"]').click());
        await until(() => review && review.rating === 8);
        await sleep(350);
        check(itemAsked === askedWhileTyping && await page.evaluate(() => document.activeElement?.matches('#icomments textarea')), `${tag}: rating save waits to redraw while empty comment textarea has focus`);
        await page.evaluate(() => document.querySelector('#icomments textarea').blur());
        check(!!(await until(async () => itemAsked > askedWhileTyping && (await page.locator('#ratingval').textContent()) === '4 of 5')), `${tag}: rating redraw runs once comment typing finishes`);
        await quiet();

        // 3e2. A comment posted while a star's redraw waits: the page isn't drawn again under the read of the comments
        let commentsGate = null; let commentsRead = 0; let commentPosted = false;
        const commentsRoute = async (r) => {
          const m = r.request().method();
          if (m === 'POST') { commentPosted = true; return json(r, { post: `pubky://me/pub/social/v1/posts/0035POSTED`, id: '0035POSTED', author: 'me', name: 'Me', content: 'Posted now', at: Date.now(), replies: 0, mine: true }); }
          if (m !== 'GET') return r.fallback();
          commentsRead++; if (commentsGate) await commentsGate; return json(r, { comments: [], indexed: true });
        };
        await page.route(/\/v1\/comments(\?.*)?$/, commentsRoute);
        await page.fill('#icomments textarea', 'Posted now');
        await page.click('#stars [data-rate="10"]');
        await until(() => page.evaluate(() => document.querySelector('#ratingval').textContent === '5 of 5'));
        let relComments; commentsGate = new Promise((res) => { relComments = res; }); commentsRead = 0;
        const askedAtPost = itemAsked;
        await page.focus('#icomments .comment-form button');
        await page.keyboard.press('Enter');
        const readStarted = await until(() => commentPosted && commentsRead > 0);
        await sleep(800); // (the waiting redraw looks every 250 ms)
        check(!!readStarted && itemAsked === askedAtPost, `${tag}: a star's waiting redraw also waits for a comment on its way`);
        relComments(); commentsGate = null;
        check(!!(await until(() => page.evaluate((phone) => !!document.activeElement?.matches(phone ? '#icomments h3, #icomments textarea' : '#icomments textarea'), mobile))), `${tag}: the focus stays in the comments after Post`);
        await page.evaluate(() => document.activeElement.blur());
        check(!!(await until(() => itemAsked > askedAtPost)), `${tag}: and the page is drawn again after it`);
        await quiet(); await page.unroute(/\/v1\/comments(\?.*)?$/, commentsRoute);

        // 3f. Notes saved while item was left and opened again: star pressed before catch-up redraw keeps saved notes
        review = { rating: null, text: '' };
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#notesbtn');
        await page.click('#notesbtn');
        await page.fill('#notestext', 'Saved away');
        let relSaveAway; putGate = new Promise((res) => { relSaveAway = res; });
        const putsBeforeAway = putCalls;
        await page.click('#notessave');
        await until(() => putCalls === putsBeforeAway + 1);
        await page.evaluate(() => document.querySelector('.nav-item[data-view="playlists"]').click());
        await until(() => page.evaluate(() => location.pathname === '/playlists' && !document.querySelector('#stars')));
        // The page opened again reads the reviews before the save lands, and is drawn after it: with the older text
        let relBackItem; reviewsGate = new Promise((res) => { relBackItem = res; }); reviewsRead = 0;
        await page.goBack();
        await until(() => reviewsRead >= 1); reviewsGate = null;
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); // (the last save's words)
        putGate = null; relSaveAway();
        await page.waitForFunction(() => /Review saved/.test((document.querySelector('#toast') || {}).textContent || ''));
        // Now hold the catch-up redraw's GET /item, then let goBack()'s GET /item complete
        let relCatchUp; const nextGate = new Promise((res) => { relCatchUp = res; });
        itemGate = nextGate;
        const askedBeforeBackDraw = itemAsked;
        relBackItem();
        await page.waitForSelector('#stars [data-rate="6"]');
        check(await page.evaluate(() => document.getElementById('notesedit').hidden && document.getElementById('notesbtn').disabled === false), `${tag}: returning after away-save settles leaves notes editor closed`);
        const catchUpAsked = await until(() => itemAsked > askedBeforeBackDraw);
        check(!!catchUpAsked, `${tag}: catch-up redraw after away-save started`);
        await page.click('#stars [data-rate="6"]');
        itemGate = null; relCatchUp();
        await until(() => putCalls === putsBeforeAway + 2);
        await quiet();
        const afterAwayPut = puts[puts.length - 1];
        check(afterAwayPut.rating === 6 && afterAwayPut.text === 'Saved away' && review.text === 'Saved away', `${tag}: star pressed before catch-up redraw keeps notes saved while away (${JSON.stringify(afterAwayPut)})`);

        // 3g. Away rating save still updates #ratingval when #notesedit is open with a draft (without dropping draft)
        await page.click('#notesbtn');
        await page.fill('#notestext', 'Open draft');
        let relAwayRate; putGate = new Promise((res) => { relAwayRate = res; });
        const putsBeforeAwayRate = putCalls;
        await page.click('#stars [data-rate="10"]');
        await until(() => putCalls === putsBeforeAwayRate + 1);
        await page.evaluate(() => document.querySelector('.nav-item[data-view="playlists"]').click());
        await until(() => page.evaluate(() => location.pathname === '/playlists' && !document.querySelector('#stars')));
        await page.goBack();
        await page.waitForSelector('#notesedit:not([hidden])');
        await page.evaluate(() => document.getElementById('notestext').blur());
        putGate = null; relAwayRate();
        check(!!(await until(async () => (await page.locator('#ratingval').textContent()) === '5 of 5')), `${tag}: away rating catch-up updates #ratingval even with #notesedit open`);
        check(await page.evaluate(() => !document.getElementById('notesedit').hidden && document.getElementById('notestext').value === 'Open draft'), `${tag}: away rating catch-up preserves open #notesedit draft (guard)`);
        await page.click('#notescancel');

        // 3h. Cancel in #notesedit while a star save is in flight keeps focus inside #stars instead of body
        let relHoldStar; putGate = new Promise((res) => { relHoldStar = res; });
        const putsBeforeCancel = putCalls;
        await page.click('#notesbtn');
        await page.click('#stars [data-rate="6"]');
        await until(() => putCalls === putsBeforeCancel + 1);
        await page.click('#notescancel');
        const cancelFocus = await page.evaluate(() => ({
          hidden: document.getElementById('notesedit').hidden,
          btnDisabled: document.getElementById('notesbtn').disabled,
          inStars: !!document.activeElement?.closest('#stars'),
          id: document.activeElement?.id || document.activeElement?.tagName,
        }));
        check(cancelFocus.hidden && cancelFocus.btnDisabled && cancelFocus.inStars, `${tag}: Cancel in notes box while star save is in flight moves focus to #stars (${JSON.stringify(cancelFocus)})`);
        putGate = null; relHoldStar();
        await quiet();

        // 3h2. Older /reviews read after a newer note save still shows saved notes and resets Cancel to them (both non-empty and cleared)
        for (const [caseName, startText, saveText] of [
          ['non-empty after empty read', '', 'Newest saved note'],
          ['updated over older text', 'Old note', 'Replaced saved note'],
          ['cleared after older text', 'Old note', ''],
        ]) {
          review = { rating: 6, text: startText };
          await fx.go(page, '/album/lib-7');
          await page.waitForSelector('#notesbtn');
          await page.click('#notesbtn');
          await page.fill('#notestext', saveText);
          let relSaveNote; putGate = new Promise((res) => { relSaveNote = res; });
          const putsBefore = putCalls;
          await page.click('#notessave');
          await until(() => putCalls === putsBefore + 1);
          await page.evaluate(() => document.querySelector('.nav-item[data-view="playlists"]').click());
          await until(() => page.evaluate(() => location.pathname === '/playlists' && !document.querySelector('#stars')));
          let relOlderReviews; reviewsGate = new Promise((res) => { relOlderReviews = res; }); reviewsRead = 0;
          await page.goBack();
          await until(() => reviewsRead >= 1); reviewsGate = null;
          await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
          putGate = null; relSaveNote();
          await page.waitForFunction(() => /Review saved/.test((document.querySelector('#toast') || {}).textContent || ''));
          let relHoldCatch; const holdCatch = new Promise((res) => { relHoldCatch = res; });
          itemGate = holdCatch;
          relOlderReviews();
          await page.waitForSelector('#stars [data-rate="6"]');
          const olderDraw = await page.evaluate(() => ({
            btn: document.getElementById('notesbtn')?.textContent?.trim(),
            notes: document.getElementById('notes')?.textContent || null,
            val: document.getElementById('notestext')?.value,
          }));
          check(olderDraw.btn === (saveText ? 'Edit notes' : 'Add notes') && olderDraw.notes === (saveText || null) && olderDraw.val === saveText,
            `${tag}: older /reviews read (${caseName}) keeps saved notes (${JSON.stringify(olderDraw)})`);
          await page.click('#notesbtn');
          await page.fill('#notestext', 'Discarded edit');
          await page.click('#notescancel');
          const afterCancel = await page.evaluate(() => ({
            hidden: document.getElementById('notesedit')?.hidden,
            btn: document.getElementById('notesbtn')?.textContent?.trim(),
            notes: document.getElementById('notes')?.textContent || null,
            notesHidden: document.getElementById('notes')?.hidden ?? null,
            val: document.getElementById('notestext')?.value,
          }));
          check(afterCancel.hidden && afterCancel.btn === (saveText ? 'Edit notes' : 'Add notes') && afterCancel.notes === (saveText || null) && afterCancel.val === saveText && (!saveText || afterCancel.notesHidden === false),
            `${tag}: older /reviews read (${caseName}) Cancel restores saved notes (${JSON.stringify(afterCancel)})`);
          itemGate = null; relHoldCatch();
          await quiet();
        }

        // 3h3. A note changed on after Save keeps its words over that older read, and Cancel gives the saved note; a note
        // written on another device meanwhile shows with the next read
        const leave = async () => { await page.evaluate(() => document.querySelector('.nav-item[data-view="playlists"]').click()); await until(() => page.evaluate(() => location.pathname === '/playlists' && !document.querySelector('#stars'))); };
        review = { rating: 6, text: 'Old note' };
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#notesbtn');
        await page.click('#notesbtn');
        await page.fill('#notestext', 'Saved words');
        let relOn; putGate = new Promise((res) => { relOn = res; });
        const putsBeforeOn = putCalls;
        await page.click('#notessave');
        await until(() => putCalls === putsBeforeOn + 1);
        await page.fill('#notestext', 'Saved words and more');
        await leave();
        let relOlderOn; reviewsGate = new Promise((res) => { relOlderOn = res; }); reviewsRead = 0;
        await page.goBack();
        await until(() => reviewsRead >= 1); reviewsGate = null;
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        putGate = null; relOn();
        await page.waitForFunction(() => /Review saved/.test((document.querySelector('#toast') || {}).textContent || ''));
        let relCatchOn; itemGate = new Promise((res) => { relCatchOn = res; });
        relOlderOn();
        await page.waitForSelector('#stars [data-rate="6"]');
        const typedOn = await page.evaluate(() => ({ open: !document.getElementById('notesedit').hidden, val: document.getElementById('notestext').value }));
        await page.click('#notescancel');
        const cancelOn = await page.evaluate(() => document.getElementById('notestext').value);
        check(typedOn.open && typedOn.val === 'Saved words and more' && cancelOn === 'Saved words', `${tag}: words typed after Save stay over an older read, Cancel gives the saved note (${JSON.stringify(typedOn)}, ${cancelOn})`);
        itemGate = null; relCatchOn();
        await quiet();
        await leave();
        review = { rating: 6, text: 'From the other device' };
        await page.goBack();
        await page.waitForSelector('#notes');
        const other = await page.evaluate(() => ({ notes: document.getElementById('notes').textContent, val: document.getElementById('notestext').value }));
        check(other.notes === 'From the other device' && other.val === 'From the other device', `${tag}: a note from another device shows with a read after the save (${JSON.stringify(other)})`);

        // 3i. Star/note save when item becomes 404 gone meanwhile moves focus to [data-back] (even if focus fell off #stars before redraw)
        let relGonePut; putGate = new Promise((res) => { relGonePut = res; });
        const putsBeforeGone = putCalls;
        await page.focus('#stars [data-rate="8"]');
        await page.keyboard.press('Enter');
        await until(() => putCalls === putsBeforeGone + 1);
        await page.evaluate(() => document.activeElement?.blur?.());
        await page.route(/\/v1\/item\/album\/lib-7$/, (r) => r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found' }) }));
        putGate = null; relGonePut();
        const goneFocus = await until(() => page.evaluate(() => document.querySelector('[data-gone]') && document.activeElement?.matches('[data-back]') ? 'back' : null));
        check(goneFocus === 'back', `${tag}: star save on 404 gone item moves focus to [data-back] (${goneFocus})`);
        await page.unroute(/\/v1\/item\/album\/lib-7$/);

        await page.screenshot({ path: path.join(SHOTS, `review-failed-${tag}.png`) });

        check(!state.errors.length, `${tag}: no page errors in Review`);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
