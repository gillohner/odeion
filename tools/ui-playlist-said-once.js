// A playlist page says each thing once. Its top card already shows the count ("1 song · 1 link ·
// 4 min"), who sees it and where it is kept (the small line and the note under the buttons). The
// About section at the end repeated all three, and got two of them wrong: "Songs 2" counted a web
// link as a song, and a shared playlist read "Stored: your homeserver (private)". The About section
// is gone; the top card and the songs stay (Description only when there is one). The one thing only About said, how many
// songs are in this library, is on the top line where nothing else says it: for a listener (who
// gets no source chips) and when finding where the songs play failed ("· 1 in this library", as a
// shared playlist's "N play here"). With the chips there ("1 Library"), the top line doesn't repeat it.
// Who sees it and where it is kept is said once too, by the note under the buttons: the small line
// above the name is the kind alone, "Playlist" (it said "PLAYLIST · PRIVATE · ON THIS NODE" above
// "Private on this node; …"), and the note has 8 px of air under the buttons (it touched them).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-playlist-said-once.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/playlist-said-once-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(40);
  }
};

const withSummary = (o) => ({ ...fx.detail, summary: { ...fx.summary, ...o }, playlist: { ...fx.detail.playlist, ...o } });
const cases = [
  { name: 'private', d: withSummary({}), note: /Private on this node/, sub: '1 song · 1 link · 4 min', chips: true },
  { name: 'public-synced', d: withSummary({ visibility: 'public', synced: true }), note: /Public on Pubky/, sub: '1 song · 1 link · 4 min', chips: true },
  { name: 'private-synced', d: withSummary({ synced: true }), note: /^Private on your homeserver/, sub: '1 song · 1 link · 4 min', chips: true },
  { name: 'public-pending', d: withSummary({ visibility: 'public' }), note: /^Public copy pending/, sub: '1 song · 1 link · 4 min', chips: true },
  { name: 'listener', role: 'listener', d: withSummary({}), note: /Private/, sub: '1 song · 1 link · 4 min · 1 in this library', chips: false },
  { name: 'sources-failed', d: withSummary({}), pfFail: true, note: /Private on this node/, sub: '1 song · 1 link · 4 min · 1 in this library', chips: false },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 1024, 768, 412]) {
      for (const c of cases) {
        const fixtures = { '/playlists/c1': { body: c.d }, ...(c.pfFail ? { '/playlists/c1/play-from': { body: { error: 'Fixture: no answer' }, status: 500 } } : {}) };
        const { page, context, state } = await fx.create(browser, w, { ...(c.role ? { role: c.role } : {}), collections: [c.d.summary], fixtures });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsongs .srow');
          const got = await page.evaluate(() => {
            const main = document.querySelector('#main');
            return {
              heads: [...main.querySelectorAll('.section-head h3')].map((h) => h.textContent.trim()),
              kv: main.querySelectorAll('dl.kv').length,
              sub: (main.querySelector('.hero .sub') || {}).textContent || '',
              note: (main.querySelector('.hero p[role="status"]') || {}).textContent || '',
              chips: !!main.querySelector('.plsummary [data-pfilter]'),
              eyebrow: (main.querySelector('.hero .eyebrow') || {}).innerText || '',
              eyebrowLines: (() => { const e = main.querySelector('.hero .eyebrow'); if (!e) return 0; const cs = getComputedStyle(e); return Math.round(e.getBoundingClientRect().height / (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2)); })(),
              air: (() => { const a = main.querySelector('.hero .actions'); const n = a && a.nextElementSibling; return n ? n.getBoundingClientRect().top - Math.max(...[...a.children].filter((b) => b.getClientRects().length).map((b) => b.getBoundingClientRect().bottom)) : null; })(),
              text: main.innerText,
            };
          });
          const at = `${w} ${c.name}`;
          check(!got.heads.includes('About'), `${at}: no About section (sections: ${got.heads.join(', ')})`);
          check(got.kv === 0, `${at}: no Songs / Length / Stored list`);
          check(!/\bStored\b/.test(got.text), `${at}: "Stored" is not said again below the songs`);
          check(got.heads[0] === 'Songs' && !got.heads.includes('Description'), `${at}: Songs stays; no Description section without a description (ui-playlist-description.js)`);
          check(got.sub.trim() === c.sub, `${at}: the top line reads ${JSON.stringify(got.sub.trim())} (want ${JSON.stringify(c.sub)})`);
          check(got.chips === c.chips, `${at}: source chips ${got.chips ? 'shown' : 'not shown'} (want ${c.chips ? 'shown' : 'not shown'})`);
          check(!/\b2 · 1 in this library\b/.test(got.text), `${at}: the link is not counted as a second song`);
          check(c.note.test(got.note), `${at}: the note under the buttons still says who sees it and where (${JSON.stringify(got.note)})`);
          check(/^collection$/i.test(got.eyebrow.trim()) && got.eyebrowLines === 1, `${at}: the line above the name is the kind alone, on one line (${JSON.stringify(got.eyebrow.trim())}, ${got.eyebrowLines} lines)`);
          check(!/\b(private|public|homeserver|this node)\b/i.test(got.eyebrow), `${at}: who sees it and where is not said again above the name`);
          check(got.air >= 6, `${at}: the note has air under the buttons (${got.air == null ? 'no note' : got.air.toFixed(1) + ' px'})`);
          if (c.name === 'public-synced') check(!/\(private\)/.test(got.text), `${at}: a shared collection is never called private`);
          let copy = null; try { await fx.cleanCopy(page); } catch (e) { copy = e.message; }
          check(!copy, `${at}: clean copy, no horizontal overflow ${copy || ''}`);
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
          await page.evaluate(() => { const s = document.querySelectorAll('#main .section'); s[s.length - 1].scrollIntoView({ block: 'end' }); });
          await page.screenshot({ path: path.join(shots, `playlist-${c.name}-${w}.png`) });
        } finally { await context.close(); }
      }
    }

    // Mixed library + streaming collection when library songs were removed (404) or unreadable (500)
    const gone22 = { ...fx.track, id: 22, title: 'Gone 22', mbid: null, canonical_uri: null };
    const busy24 = { ...fx.track, id: 24, title: 'Busy 24', mbid: null, canonical_uri: null };
    const tidalUri = 'https://tidal.com/track/2';
    const mixSum = { ...fx.summary, id: 'c-mix', name: 'Mixed collection', items: 5, synced: true };
    const mixDetail = {
      summary: mixSum,
      playlist: { ...mixSum, items: [{ uri: 'https://example.com/s22' }, { uri: tidalUri }, { uri: fx.SONG }, { uri: 'https://example.com/s23' }, { uri: fx.LINK }] },
      // (22 and 23 were removed after the node found where the songs play: they have a number and no song any more)
      tracks: [null, null, fx.track, null, null],
      entries: [{ kind: 'track', uri: 'https://example.com/s22' }, { kind: 'track', uri: tidalUri }, { kind: 'track', uri: fx.SONG }, { kind: 'track', uri: 'https://example.com/s23' }, { kind: 'link', uri: fx.LINK }],
      local_tracks: [],
    };
    const mixPf = {
      order: { order: ['library', 'tidal'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'tidal', name: 'TIDAL', connected: true }] },
      own_order: false,
      items: [
        { index: 0, uri: 'https://example.com/s22', title: 'Gone 22', artist: 'Sefa', track_id: 22, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
        { index: 1, uri: tidalUri, title: 'Tidal Two', artist: 'Sefa', stream_uri: 'tidal:track:2', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
        { index: 2, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
        { index: 3, uri: 'https://example.com/s23', title: 'Gone 23', artist: 'Sefa', track_id: 23, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
        { index: 4, uri: fx.LINK, plays_from: null, sources: [] },
      ],
    };
    const busySum = { ...mixSum, id: 'c-busy', name: 'Busy collection', items: 2 };
    const busyDetail = {
      summary: busySum,
      playlist: { ...busySum, items: [{ uri: 'https://example.com/s24' }, { uri: tidalUri }] },
      tracks: [null, null],
      entries: [{ kind: 'track', uri: 'https://example.com/s24' }, { kind: 'track', uri: tidalUri }],
      local_tracks: [],
    };
    const busyPf = {
      ...mixPf,
      items: [
        { index: 0, uri: 'https://example.com/s24', title: 'Busy 24', artist: 'Sefa', track_id: 24, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
        { index: 1, uri: tidalUri, title: 'Tidal Two', artist: 'Sefa', stream_uri: 'tidal:track:2', plays_from: { service: 'tidal', label: 'TIDAL' }, sources: [] },
      ],
    };
    const z1 = { id: 'z1', name: 'Kitchen', output: 'upnp:z1', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 0, volume: { percent: 40 } };
    const mixFixtures = {
      '/playlists': { body: [mixSum, busySum] },
      '/playlists/c-mix': { body: mixDetail },
      '/playlists/c-mix/play-from': { body: mixPf },
      '/playlists/c-busy': { body: busyDetail },
      '/playlists/c-busy/play-from': { body: busyPf },
      '/item/album/lib-22': { body: { kind: 'album', id: 'lib-22', title: 'Gone Album', artist: { name: 'Sefa', id: 'lib-11' }, plays_from: { service: 'library', label: 'Your library' }, connect: [], songs: [{ no: 1, title: 'Gone 22', artist: 'Sefa', track_id: 22, id: 'lib-22' }], albums: [], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [] } },
      '/item/album/lib-22/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
      '/library/tracks/22': { status: 404, body: { error: 'no track 22' } },
      '/library/tracks/23': { status: 404, body: { error: 'no track 23' } },
      '/library/tracks/24': { status: 500, body: { error: 'the library is busy' } },
      '/zones': { body: [z1] },
      '/zones/z1': { body: z1 },
      '/zones/z1/queue': { body: [] },
      '/zones/z1/load': { body: z1 },
      '/outputs': { body: [{ id: 'upnp:z1', name: 'Kitchen', kind: 'upnp', caps: {} }] },
    };
    for (const [w, android] of [[412, true], [1280, false]]) {
      const at = `mixed-removed ${android ? 'android-' : ''}${w}`;
      const { page, context, state } = await fx.create(browser, w, { mobile: w < 600, zone: 'browser', collections: [mixSum, busySum], fixtures: mixFixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        let socket = null;
        await context.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z1] }));
        });
        await fx.go(page, '/playlist/c-mix');
        await page.waitForSelector('#plsongs [data-srow="3"]');
        await page.waitForSelector('#plsongs .srcchip');

        // 1. Play on This browser skips both 404 library songs and keeps tidal + surviving library track in order
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; localStorage.removeItem('pm.browserQueue'); });
        await page.click('#plplay');
        const t1 = await until(() => page.evaluate(() => (/left out/.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
        const q1 = await until(() => page.evaluate(() => {
          const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
          return q.length ? q.map((x) => x.uri) : null;
        }));
        check(t1 === '2 songs no longer in the library left out' && JSON.stringify(q1) === '["tidal:track:2","track:1"]', `${at} #plplay skips removed library songs (${t1}; ${JSON.stringify(q1)})`);
        const known = state.hits.filter((h) => h.v === '/library/tracks/1').length;
        check(!known, `${at} #plplay asks for no library song the page has read (${known} times)`);

        // 2. Row Play on a removed library row stops without starting later streaming/library songs
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; localStorage.setItem('pm.browserQueue', '[]'); });
        if (w < 600) await page.click('#plsongs [data-srow="0"]');
        else await page.click('#plsongs [data-splay="0"]', { force: true });
        const t2 = await until(() => page.evaluate(() => (/library any more/.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
        await sleep(120);
        const q2 = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]'));
        check(t2 === 'This song isn’t in the library any more' && q2.length === 0, `${at} removed row Play stops cleanly (${t2}; q=${q2.length})`);

        // 3. Row Play from streaming row 1 skips trailing removed library song 23
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; localStorage.removeItem('pm.browserQueue'); });
        if (w < 600) await page.click('#plsongs [data-srow="1"]');
        else await page.click('#plsongs [data-splay="1"]', { force: true });
        const t3 = await until(() => page.evaluate(() => (/left out/.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
        const q3 = await until(() => page.evaluate(() => {
          const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
          return q.length ? q.map((x) => x.uri) : null;
        }));
        check(t3 === '1 song no longer in the library left out' && JSON.stringify(q3) === '["tidal:track:2","track:1"]', `${at} streaming row Play skips trailing removed song (${t3}; ${JSON.stringify(q3)})`);

        // 4. Node zone Kitchen + Select -> Queue sends only valid items to /zones/z1/queue
        if (w < 600) {
          await page.click('#plzone');
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Kitchen' }).click();
        } else {
          await page.click('#zonebtn');
          await page.click('#zonepop [data-zone="z1"]');
          await page.waitForFunction(() => /Kitchen/.test((document.querySelector('#zonebtn') || {}).textContent || ''));
        }
        await page.click('#plsongs [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        const hitBefore = state.hits.length;
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        await page.click('.selbar [data-sel="queue"]');
        const t4 = await until(() => page.evaluate(() => (/added/i.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
        const qReq = state.hits.slice(hitBefore).find((h) => h.m === 'POST' && h.v === '/zones/z1/queue');
        const qUris = qReq ? JSON.parse(qReq.body).items.map((x) => x.uri) : [];
        check(t4 === '2 songs added (2 songs no longer in the library left out)' && JSON.stringify(qUris) === '["tidal:track:2","track:1"]', `${at} Kitchen Select Queue filters removed library songs (${t4}; ${JSON.stringify(qUris)})`);

        // 5. Mixed collection with 500 track read error stops Shuffle and reports error
        await fx.go(page, '/playlist/c-busy');
        await page.waitForSelector('#plshuffle');
        if (w < 600) {
          await page.click('#plzone');
          await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Kitchen' }).click();
        } else {
          await page.click('#zonebtn');
          await page.click('#zonepop [data-zone="z1"]');
          await page.waitForFunction(() => /Kitchen/.test((document.querySelector('#zonebtn') || {}).textContent || ''));
        }
        const hitBusy = state.hits.length;
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        await page.click('#plshuffle');
        const t5 = await until(() => page.evaluate(() => (/busy/.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
        const sentBusy = state.hits.slice(hitBusy).filter((h) => h.m === 'POST' && /^\/zones\//.test(h.v));
        check(t5 === 'the library is busy' && !sentBusy.length, `${at} 500 track read stops mixed Shuffle (${t5}; sent=${sentBusy.length})`);

        // 6. A library song the page read before it was removed is asked for again once the node says that the
        // library changed (it does after every removal), and skipped in a mixed collection
        let track22Live = true;
        await page.route('**/v1/library/tracks/22', (r) => (track22Live
          ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(gone22) })
          : r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no track 22' }) })));
        await fx.go(page, '/album/lib-22');
        await page.waitForSelector('#iplay');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; localStorage.removeItem('pm.browserQueue'); });
        await page.click('#iplay'); // populates state.trackCache with track:22
        await until(() => page.evaluate(() => {
          const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
          return q.some((x) => x.track_id === 22) ? true : null;
        }));
        track22Live = false;
        socket.send(JSON.stringify({ type: 'library_changed' }));
        await page.locator(w < 600 ? '[data-bnav="playlists"]' : '.sidebar .nav-item[data-view="playlists"]').click();
        await page.locator('[data-pl="c-mix"]').waitFor();
        await page.click('[data-pl="c-mix"]');
        await page.waitForSelector('#plplay');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; localStorage.removeItem('pm.browserQueue'); });
        await page.click('#plplay');
        const t6 = await until(() => page.evaluate(() => (/left out/.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
        const q6 = await until(() => page.evaluate(() => {
          const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
          return q.length ? q.map((x) => x.uri) : null;
        }));
        check(t6 === '2 songs no longer in the library left out' && JSON.stringify(q6) === '["tidal:track:2","track:1"]', `${at} pre-cached removed track 22 is re-checked and skipped (${t6}; ${JSON.stringify(q6)})`);
        // 7. An add on This browser whose library song is never answered says nothing of a start, ends after the
        // readers' 20 s and says so (that timer runs after 1.5 s here)
        // (the page's own read of the song, for its artists' names, comes first: a 404 ends it, it is not tried again)
        let track24 = 0; let freeTrack24 = null; let own24 = false;
        await page.route('**/v1/library/tracks/24', async (r) => { if (!own24) { await r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"no track 24"}' }); own24 = true; return; } track24++; await new Promise((res) => { freeTrack24 = res; }); return r.fulfill({ contentType: 'application/json', body: JSON.stringify(busy24) }).catch(() => {}); });
        await fx.go(page, '/playlist/c-busy');
        await page.waitForSelector('#plsongs [data-srow="1"]');
        await page.evaluate(() => { const st = window.setTimeout; window.fixtureTimers = st; window.setTimeout = (f, ms, ...a) => st(f, ms === 20000 ? 1500 : ms, ...a); document.querySelector('#toast').textContent = ''; });
        const addAll = async () => {
          await page.waitForSelector('#plsongs [data-selstart]');
          await page.click('#plsongs [data-selstart]');
          await page.click('.selbar [data-sel="all"]');
          await page.click('.selbar [data-sel="queue"]');
        };
        const browserQueue = () => page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((x) => x.uri));
        const had = (await browserQueue()).length; // (the last step's songs: the page keeps them)
        await until(async () => own24);
        await addAll();
        await until(async () => track24 >= 1);
        const starting = await page.evaluate(() => /Starting/.test(document.querySelector('.player')?.textContent || ''));
        const t7 = await until(() => page.evaluate(() => (/did not load/.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
        await sleep(2300); // (the browser's queue is kept every 2 s)
        const q7 = await browserQueue();
        check(own24 && track24 === 1 && !starting && t7 === 'The songs did not load in 20 seconds' && q7.length === had && !q7.includes('track:24'), `${at} an add on This browser ends when a library song never answers (${t7}; "Starting" ${starting}; ${JSON.stringify(q7)})`);

        // 8. A speaker picked while the songs of such an add are read: they go where they were asked for
        // (a wide window only: on the phone layout the collection's own speaker button starts it there)
        if (w >= 600) {
          await page.evaluate(() => { window.setTimeout = window.fixtureTimers; document.querySelector('#toast').textContent = ''; });
          const before8 = state.hits.length;
          await until(() => page.evaluate(() => !document.querySelector('.selbar [data-sel="queue"][aria-busy="true"]')));
          if (await page.locator('.selbar').count()) await page.locator('.selbar [data-sel="queue"]').click(); else await addAll();
          await until(async () => track24 >= 2);
          await page.click('#zonebtn');
          await page.click('#zonepop [data-zone="z1"]');
          await page.waitForFunction(() => /Kitchen/.test((document.querySelector('#zonebtn') || {}).textContent || ''));
          freeTrack24();
          const t8 = await until(() => page.evaluate(() => (/2 songs added/.test(document.querySelector('#toast')?.textContent || '') ? document.querySelector('#toast').textContent.trim() : null)));
          let q8 = []; await until(async () => { q8 = await browserQueue(); return q8.includes('track:24') || null; });
          const sent8 = state.hits.slice(before8).filter((h) => h.m === 'POST' && h.v === '/zones/z1/queue').length;
          check(track24 === 2 && !!t8 && JSON.stringify(q8.slice(had)) === '["track:24","tidal:track:2"]' && !sent8, `${at} an add on This browser stays there when a speaker is picked meanwhile (${t8}; ${JSON.stringify(q8)}; ${sent8} sent to the speaker)`);
        }
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
