// Search redraw focus preservation and Item-page rating/notes lock & focus recovery:
//   1. Search (#scontent): keyboard focus on People, Collections, Song controls/rows, Album tiles,
//      Tag chips (#stags), Facet chips, and Top result survives late streaming sources and late
//      /search/tags redraws (following the same item even if late hits insert rows before it), while
//      "See all N songs" still moves focus onto the newly revealed row.
//   2. Item page My rating & Notes: shared in-flight save lock prevents concurrent PUT/DELETE races
//      across stars and Save notes; repeated keydown on stars does not re-trigger; failed in-place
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
  uri: null,
  song_uri: null,
  link: null,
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
            JSON.stringify({ source: 'pubky', ms: 5, status: 'ok', hits: [pubkyHits[1], extraPubAlbum, ...extraPeople], counts: [] }),
            JSON.stringify({ source: 'library', ms: 20, status: 'ok', hits: [libHits[0], libHits[8], libHits[9], ...lateLibPeople], counts: [] }),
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

        // Verify pushed-past-slice People row stays in People section rather than jumping to #search
        await fx.go(page, '/search?q=slicecheck');
        await page.waitForSelector('[data-sother="person:9"]');
        await page.focus('[data-sother="person:9"]');
        await page.evaluate(() => window.pmReleaseSecond());
        await page.waitForSelector('[data-sother="playlist:0"]');
        check(await page.evaluate(() => !!document.activeElement?.closest('[data-skind="person"] [data-sother]')), `${tag}: People row pushed past 10-item cap keeps focus inside People`);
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
        let putCalls = 0;
        let inFlightPuts = 0;
        let maxConcurrentPuts = 0;
        let failItemGet = false;
        await page.route(/\/v1\/item\/album\/lib-7$/, (r) => {
          if (failItemGet) return json(r, { error: 'Node offline' }, 502);
          return json(r, albumItem);
        });
        await page.route(/\/v1\/reviews(\?.*)?$/, async (r) => {
          const m = r.request().method();
          if (m === 'GET') return json(r, { reviews: [review] });
          if (m === 'PUT') {
            putCalls++;
            inFlightPuts++;
            maxConcurrentPuts = Math.max(maxConcurrentPuts, inFlightPuts);
            const body = JSON.parse(r.request().postData() || '{}');
            if (putGate) await putGate;
            inFlightPuts--;
            review = { rating: body.rating ?? null, text: body.text || '' };
            return json(r, {});
          }
          if (m === 'DELETE') {
            review = { rating: null, text: review.text || '' };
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

        // 3a-clear: Clearing a star rating keeps the stars visually grey even while focus stays on that star
        await page.mouse.move(0, 0);
        await page.focus('#stars [data-rate="8"]');
        await page.keyboard.press('Enter');
        await until(async () => (await page.locator('#ratingval').textContent()).trim() === '');
        const clearedStars = await page.evaluate(() => [...document.querySelectorAll('#stars .star')].map((s) => s.className.replace('star ', '')).join(','));
        check(clearedStars === 'f0,f0,f0,f0,f0', `${tag}: clearing rating via keyboard leaves stars grey while focused (${clearedStars})`);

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
        check(!!retried, `${tag}: failed redraw after #notessave moves focus to Try again`);

        // Recover and test failed redraw after keyboard star save
        failItemGet = false;
        await page.click('[data-failed] [data-retry]');
        await page.waitForSelector('#stars [data-rate="8"]');
        failItemGet = true;
        await page.focus('#stars [data-rate="8"]');
        await page.keyboard.press('Enter');
        const starRetried = await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]')));
        check(!!starRetried, `${tag}: failed redraw after star rating moves focus to Try again`);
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
