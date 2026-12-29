// Suggested songs must never disturb the collection page:
//   * #plsuggest is the last section, after #pldescsec (Description), so late songs never push
//     the description away;
//   * held for long, then 10 songs: nothing else on the page moves (at top and scrolled to Description);
//   * 404, 500, and dropped request: nothing moves, no .notice in #main, quiet one-line status with
//     Try again of the same height as "Finding…" (measured at 360, 412, 1280; 44 px tap target on
//     phones); keyboard Try again keeps the line and focus when still failing, and focuses Show others
//     (if shown) or the first song's + when answered;
//   * failed, then library_changed with next answer held: keeps the failed line at the same height;
//   * 10 songs on screen, library_changed failing: keeps the 10 songs with no message; Show others
//     failing: shows a toast, keeps the songs, next press asks the same offset; all dismissed + fail:
//     shows the quiet failed line;
//   * spacer (scrolled past the end of a list shortened by another device): scrollTop stays unchanged
//     when 10 songs arrive;
//   * suggestions failing AND collection deleted elsewhere (404 + library_changed): shows gone notice
//     and focuses Back;
//   * smart collection failing: songs section and h1 don't move, no .notice;
//   * ten songs on screen, to Collections and back in with the answer held: the ten songs are there
//     at once, no "Finding…"; the same for a smart collection after a pin;
//   * Show others pressed with its answer held, library_changed (page drawn again), then the
//     answers: the next four songs show, asked offsets end on 10; also when Show others' answer
//     lands while GET /playlists/c1 of the redraw is still held;
//   * smart collection: suggestions read held, + pressed, GET /smart/<id>/tracks held, old
//     suggestions answer lands, then tracks: the pinned song never shows in the block again;
//   * no page errors, no sideways scroll. Every wait has a limit.
// Real candidate assets, isolated API fixtures: node tools/ui-collection-suggestions-quiet.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const DESC = 'Songs for late evenings, kept calm and steady.';
const song = (n) => {
  const uri = `https://musicbrainz.org/recording/00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
  return { ...fx.track, id: n, mbid: uri.split('/').pop(), canonical_uri: uri, title: `Collection Song ${n}` };
};
const makeTracks = (count) => Array.from({ length: count }, (_, i) => song(i + 1));
const makeDetail = (count, description = DESC) => {
  const tracks = makeTracks(count);
  const summary = { ...fx.summary, name: 'Evening Set', items: tracks.length };
  return {
    summary,
    playlist: { ...summary, items: tracks.map((t) => ({ uri: t.canonical_uri })), ...(description == null ? {} : { description }) },
    tracks,
    entries: tracks.map((t) => ({ kind: 'track', uri: t.canonical_uri })),
    local_tracks: [],
  };
};
const makePf = (count) => {
  const tracks = makeTracks(count);
  return {
    order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
    own_order: false,
    items: tracks.map((t, index) => ({
      index,
      uri: t.canonical_uri,
      title: t.title,
      artist: 'Sefa, Dr. Peacock',
      track_id: t.id,
      plays_from: { service: 'library', label: 'Your library' },
      sources: [],
    })),
  };
};
const makeSugs = (offset, total = 14, count = offset ? 4 : 10, hasMore = offset === 0) => ({
  items: Array.from({ length: count }, (_, k) => ({
    uri: `https://musicbrainz.org/recording/99990000-0000-4000-8000-${String(offset + k + 1).padStart(12, '0')}`,
    title: `Suggested Tune ${offset + k + 1}`,
    artist: `Artist ${offset + k + 1}`,
    duration_ms: 205000,
    track_id: 100 + offset + k + 1,
    plays_from: 'library',
    reason: `More by Artist ${offset + k + 1}`,
  })),
  total,
  offset,
  has_more: hasMore,
  next_offset: hasMore ? 10 : 0,
});

const measure = (page) => page.evaluate(() => {
  const main = document.querySelector('#main');
  const kids = [...main.children].filter((el) => el.id !== 'plsuggest' && el.getClientRects().length).map((el) => ({
    id: el.id || el.className || el.tagName,
    top: Math.round(el.getBoundingClientRect().top * 10) / 10,
  }));
  const h1 = main.querySelector('h1');
  return {
    kids,
    scrollTop: Math.round(main.scrollTop * 10) / 10,
    h1Top: h1 ? Math.round(h1.getBoundingClientRect().top * 10) / 10 : null,
  };
});
const samePlace = (a, b) => a.scrollTop === b.scrollTop
  && a.h1Top === b.h1Top
  && a.kids.length === b.kids.length
  && a.kids.every((k, i) => k.id === b.kids[i].id && Math.abs(k.top - b.kids[i].top) <= 0.5);

const overflowX = (page) => page.evaluate(() => Math.max(
  document.documentElement.scrollWidth - document.documentElement.clientWidth,
  document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth,
));

const waitForSocket = async (getSocket, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!getSocket() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  return getSocket();
};

(async () => {
  const browser = await chromium.launch();
  try {
    // Line height parity at 360, 412, 1280 + 44 px tap target on phones (360, 412)
    const noteHeights = {};
    for (const [w, mobile] of [[360, true], [412, true], [1280, false]]) {
      const at = `${w}px line-height`;
      let hold = fx.held();
      let mode = 'hold';
      const tracks = makeTracks(14);
      const { context, page, state } = await fx.create(browser, w, {
        mobile,
        tracks,
        collections: [makeDetail(14).summary],
        fixtures: {
          '/playlists/c1': { body: makeDetail(14) },
          '/playlists/c1/play-from': { body: makePf(14) },
        },
      });
      await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
        if (mode === 'hold') await hold.wait;
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Suggestions unavailable' }) });
      });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsuggest p', { timeout: 10000 });
        const findH = await page.evaluate(() => {
          const p = document.querySelector('#plsuggest p');
          return p && /Finding songs/.test(p.textContent) ? p.getBoundingClientRect().height : -1;
        });
        await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { mode = 'fail'; hold.go(); });
        await page.waitForSelector('#plsuggest #sgsretry', { timeout: 10000 });
        const note = await page.evaluate(() => {
          const p = document.querySelector('#plsuggest .sg-note');
          const b = document.querySelector('#plsuggest #sgsretry');
          if (b) b.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = b ? b.getBoundingClientRect() : null;
          const up = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2 - 18) : null;
          const dn = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2 + 18) : null;
          const afterH = b ? parseFloat(getComputedStyle(b, '::after').height) || 0 : 0;
          return {
            hasSgNote: !!p,
            h: (p || b?.parentElement)?.getBoundingClientRect().height ?? -1,
            notices: document.querySelectorAll('#main .notice').length,
            tapUp: up === b,
            tapDn: dn === b,
            afterH,
          };
        });
        noteHeights[w] = { findH, noteH: note.h };
        check(note.hasSgNote && findH > 0 && Math.abs(note.h - findH) <= 0.5, `${at}: quiet .sg-note has same height as Finding line (${note.h} vs ${findH}, sgNote=${note.hasSgNote})`);
        check(note.notices === 0, `${at}: no .notice in #main (${note.notices})`);
        if (mobile) {
          check(note.afterH >= 44 && note.tapUp && note.tapDn, `${at}: #sgsretry has 44 px phone tap layer (afterH=${note.afterH}, up=${note.tapUp}, dn=${note.tapDn})`);
        }
        check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally { await context.close(); }
    }

    for (const [width, mobile] of [[412, true], [1280, false]]) {
      const at0 = `${width}px`;

      // 1. Held for long, then 10 songs: nothing else moved (at top and scrolled so description is in view)
      for (const scrollToDesc of [false, true]) {
        const at = `${at0} held->10 songs (${scrollToDesc ? 'at description' : 'at top'})`;
        const h = fx.held();
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          await h.wait;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSugs(0)) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#pldescsec', { timeout: 10000 });
          await page.waitForFunction(() => /Finding songs/.test(document.querySelector('#plsuggest')?.textContent || ''), null, { timeout: 10000 });
          if (scrollToDesc) {
            await page.evaluate(() => document.querySelector('#pldescsec').scrollIntoView({ block: 'center', behavior: 'instant' }));
            await page.waitForFunction(() => !!document.querySelector('.stickyhead')?.getClientRects().length, null, { timeout: 5000 });
          }
          const order = await page.evaluate(() => [...document.querySelectorAll('#main > .section')].filter((s) => s.getClientRects().length).map((s) => s.id));
          check(order.join(',') === 'plsongs,pldescsec,plsuggest', `${at}: section order is songs, description, suggestions (${order.join(',')})`);
          const before = await measure(page);
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => h.go());
          await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length === 10, null, { timeout: 10000 });
          const after = await measure(page);
          check(samePlace(before, after), `${at}: nothing else moved (${JSON.stringify(before)} vs ${JSON.stringify(after)})`);
          if (scrollToDesc) {
            const descVis = await page.evaluate(() => {
              const r = document.querySelector('#pldescsec').getBoundingClientRect();
              const m = document.querySelector('#main').getBoundingClientRect();
              return r.top >= m.top && r.bottom <= m.bottom;
            });
            check(descVis, `${at}: description remains in view after suggestions land`);
            if (SHOTS) {
              await page.evaluate(() => document.querySelector('#pldescsec').scrollIntoView({ block: 'start', behavior: 'instant' }));
              await page.screenshot({ path: path.join(SHOTS, `description-${width}.png`) });
            }
          }
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 2. 404, 500, and dropped request: nothing moved, no .notice, Try again works from keyboard
      for (const failMode of ['404', '500', 'drop']) {
        const at = `${at0} fail=${failMode}`;
        let h = fx.held();
        let phase = 'hold';
        let hasMoreAnswer = true;
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          if (phase === 'hold') await h.wait;
          if (phase === 'ok') {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSugs(0, 14, 10, hasMoreAnswer)) });
          }
          if (failMode === 'drop') return route.abort('failed');
          const status = failMode === '404' ? 404 : 500;
          return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: `Failed ${status}` }) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#pldescsec', { timeout: 10000 });
          await page.waitForFunction(() => /Finding songs/.test(document.querySelector('#plsuggest')?.textContent || ''), null, { timeout: 10000 });
          const before = await measure(page);
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { phase = 'fail'; h.go(); });
          await page.waitForSelector('#plsuggest #sgsretry', { timeout: 10000 });
          const after = await measure(page);
          check(samePlace(before, after), `${at}: nothing else moved on failure`);
          const notices = await page.evaluate(() => document.querySelectorAll('#main .notice').length);
          const hasSgNote = await page.evaluate(() => !!document.querySelector('#plsuggest .sg-note'));
          check(notices === 0 && hasSgNote, `${at}: quiet .sg-note and no .notice in #main (notices=${notices}, sgNote=${hasSgNote})`);
          if (failMode === '500' && SHOTS) {
            await page.evaluate(() => document.querySelector('#plsuggest').scrollIntoView({ block: 'end', behavior: 'instant' }));
            await page.screenshot({ path: path.join(SHOTS, `failed-${width}.png`) });
          }

          // Try again from keyboard while still failing: same DOM node, focus stays
          await page.focus('#sgsretry');
          await page.evaluate(() => { window.__retryRef = document.querySelector('#sgsretry'); });
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => page.keyboard.press('Enter'));
          const stillSame = await page.evaluate(() => {
            const rt = document.querySelector('#sgsretry');
            return !!rt && rt === window.__retryRef && document.activeElement === rt;
          });
          check(stillSame, `${at}: keyboard Try again still failing keeps same line and focus`);

          // Try again from keyboard when answered with has_more=true: focus goes to Show others
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => {
            phase = 'ok';
            hasMoreAnswer = true;
            return page.keyboard.press('Enter');
          });
          await page.waitForSelector('#plsuggest .srow [data-sgadd="0"]', { timeout: 10000 });
          const focusOthers = await page.evaluate(() => document.activeElement && document.activeElement.id);
          check(focusOthers === 'sgsothers', `${at}: Try again answered with has_more focuses Show others (${focusOthers})`);

          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 2b. Try again from keyboard when answered with has_more=false focuses first song's +
      {
        const at = `${at0} fail=500 -> has_more=false`;
        let phase = 'fail';
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          if (phase === 'ok') {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSugs(0, 10, 10, false)) });
          }
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Failed 500' }) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsuggest #sgsretry', { timeout: 10000 });
          await page.focus('#sgsretry');
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => {
            phase = 'ok';
            return page.keyboard.press('Enter');
          });
          await page.waitForSelector('#plsuggest .srow [data-sgadd="0"]', { timeout: 10000 });
          const focusAdd = await page.evaluate(() => document.activeElement?.getAttribute('data-sgadd'));
          check(focusAdd === '0', `${at}: Try again answered without Show others focuses first song's + (${focusAdd})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 2c. Try again from keyboard answered with 0 items keeps focus inside #plsuggest (never BODY)
      {
        const at = `${at0} fail=500 -> empty`;
        let phase = 'fail';
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          if (phase === 'ok') {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], total: 0, offset: 0, has_more: false }) });
          }
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Failed 500' }) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsuggest #sgsretry', { timeout: 10000 });
          await page.focus('#sgsretry');
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => {
            phase = 'ok';
            return page.keyboard.press('Enter');
          });
          await page.waitForFunction(() => /No suggested songs/.test(document.querySelector('#plsuggest')?.textContent || ''), null, { timeout: 10000 });
          const focusInside = await page.evaluate(() => {
            const a = document.activeElement;
            const sec = document.querySelector('#plsuggest');
            return { tag: a?.tagName || '', inside: !!(sec && a && sec.contains(a)) };
          });
          check(focusInside.inside && focusInside.tag !== 'BODY', `${at}: Try again answered with 0 items keeps focus in #plsuggest (${JSON.stringify(focusInside)})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 3. Failed, then library_changed on socket with next answer held: keeps failed line and same height
      {
        const at = `${at0} failed + library_changed held`;
        let socket = null;
        let hold = null;
        let sugHits = 0;
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          sugHits++;
          if (hold) await hold.wait;
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Down' }) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsuggest #sgsretry', { timeout: 10000 });
          await waitForSocket(() => socket);
          const h0 = await page.evaluate(() => ({
            note: (document.querySelector('#plsuggest .sg-note') || document.querySelector('#plsuggest #sgsretry').parentElement).getBoundingClientRect().height,
            box: document.querySelector('#plsuggest').getBoundingClientRect().height,
          }));
          hold = fx.held();
          const hitsBefore = sugHits;
          const playlistRead = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/playlists/c1', { timeout: 10000 });
          const sugReq = page.waitForRequest((r) => /\/v1\/playlists\/c1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 10000 });
          socket.send(JSON.stringify({ type: 'library_changed' }));
          await playlistRead;
          await sugReq;
          await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));
          const h1 = await page.evaluate(() => ({
            hasNote: !!document.querySelector('#plsuggest .sg-note'),
            hasFinding: /Finding songs/.test(document.querySelector('#plsuggest')?.textContent || ''),
            note: document.querySelector('#plsuggest .sg-note')?.getBoundingClientRect().height ?? -1,
            box: document.querySelector('#plsuggest')?.getBoundingClientRect().height ?? -1,
            notices: document.querySelectorAll('#main .notice').length,
          }));
          check(sugHits > hitsBefore && h1.hasNote && !h1.hasFinding, `${at}: still shows failed line while next answer is held (hits ${hitsBefore}->${sugHits})`);
          check(Math.abs(h1.note - h0.note) <= 0.5 && Math.abs(h1.box - h0.box) <= 0.5, `${at}: same height (${h0.note}/${h0.box} vs ${h1.note}/${h1.box})`);
          check(h1.notices === 0, `${at}: no .notice in #main`);
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => hold.go());
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 4. Ten songs on screen, library_changed failing -> same 10 songs, no message; Show others failing -> toast, songs stay, same offset next; dismiss all + fail -> sg-note
      {
        const at = `${at0} 10 songs + failing redraw/Show others/dismiss-all`;
        let socket = null;
        let failSug = false;
        const offsets = [];
        const dismissed = new Set();
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route('**/v1/playlists/c1/suggestions/dismiss', async (route) => {
          const b = JSON.parse(route.request().postData() || '{}');
          dismissed.add(b.uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ dismissed: b.uri }) });
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          const u = new URL(route.request().url());
          const off = Number(u.searchParams.get('offset') || '0');
          offsets.push(off);
          if (failSug) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Suggestions failed' }) });
          const res = makeSugs(off);
          res.items = res.items.filter((x) => !dismissed.has(x.uri));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length === 10, null, { timeout: 10000 });
          await waitForSocket(() => socket);
          const titles0 = await page.evaluate(() => [...document.querySelectorAll('#plsuggest .srow .name')].map((n) => n.textContent.trim()));

          failSug = true;
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => socket.send(JSON.stringify({ type: 'library_changed' })));
          const afterBg = await page.evaluate(() => ({
            titles: [...document.querySelectorAll('#plsuggest .srow .name')].map((n) => n.textContent.trim()),
            notices: document.querySelectorAll('#main .notice').length,
            sgNote: !!document.querySelector('#plsuggest .sg-note'),
            toastShow: document.querySelector('#toast')?.classList.contains('show') || false,
          }));
          check(JSON.stringify(afterBg.titles) === JSON.stringify(titles0) && afterBg.notices === 0 && !afterBg.sgNote && !afterBg.toastShow, `${at}: background fail keeps 10 songs with no banner or toast`);

          // Show others failing -> toast, songs stay, next press asks offset 10 again
          const nBefore = offsets.length;
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => page.click('#sgsothers'));
          await page.waitForSelector('#toast.show', { timeout: 5000 });
          const afterOthersFail = await page.evaluate(() => ({
            titles: [...document.querySelectorAll('#plsuggest .srow .name')].map((n) => n.textContent.trim()),
            toast: document.querySelector('#toast')?.textContent.trim() || '',
            notices: document.querySelectorAll('#main .notice').length,
          }));
          check(offsets[nBefore] === 10 && JSON.stringify(afterOthersFail.titles) === JSON.stringify(titles0) && /Suggestions failed/.test(afterOthersFail.toast) && afterOthersFail.notices === 0, `${at}: Show others failing toasts and keeps songs (asked offset ${offsets[nBefore]})`);

          failSug = false;
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => page.click('#sgsothers'));
          await page.waitForFunction(() => document.querySelector('#plsuggest .srow .name')?.textContent.includes('Suggested Tune 11'), null, { timeout: 10000 });
          check(offsets[offsets.length - 1] === 10, `${at}: next Show others press asks same offset 10 (${offsets.slice(nBefore).join(',')})`);

          // Dismiss all remaining songs and fail -> sg-note appears
          failSug = true;
          for (let k = 0; k < 4; k++) {
            await fx.landed(page, /\/v1\/playlists\/c1\/suggestions$/, () => page.click('#plsuggest [data-sgno="0"]'));
          }
          await page.waitForSelector('#plsuggest #sgsretry', { timeout: 10000 });
          check((await page.locator('#main .notice').count()) === 0 && (await page.locator('#plsuggest .sg-note').count()) === 1, `${at}: dismissing all songs on failing read shows quiet sg-note with no .notice`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 5. The spacer: scrolled past the end of a list that another device then shortened (as part 5 of ui-playlist-focus-remote.js), answer held, then 10 songs: scrollTop unchanged
      {
        const at = `${at0} spacer scrollTop`;
        let socket = null;
        let count = 32;
        let holdSug = fx.held();
        let sugMode = 'hold';
        const tracks = makeTracks(32);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(32, null).summary],
        });
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route('**/v1/playlists/c1/play-from', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makePf(count)) }));
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          if (sugMode === 'hold') await holdSug.wait;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSugs(0)) });
        });
        await page.route('**/v1/playlists/c1', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeDetail(count, null)) }));
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForFunction(() => document.querySelectorAll('#plsongs .srow').length === 32, null, { timeout: 10000 });
          await waitForSocket(() => socket);
          const top0 = await page.evaluate(() => {
            const m = document.querySelector('#main');
            const row = document.querySelector('#plsongs .srow[data-srow="11"]');
            const r = row.getBoundingClientRect();
            m.scrollTop = Math.round(r.bottom - m.getBoundingClientRect().top + m.scrollTop + 70);
            return Math.round(m.scrollTop);
          });
          count = 12;
          socket.send(JSON.stringify({ type: 'library_changed' }));
          await page.waitForFunction(() => document.querySelectorAll('#plsongs .srow').length === 12 && document.querySelector('#main').hasAttribute('data-hold'), null, { timeout: 10000 });
          const topMid = await page.evaluate(() => Math.round(document.querySelector('#main').scrollTop));
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { sugMode = 'songs'; holdSug.go(); });
          await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length === 10, null, { timeout: 10000 });
          const top1 = await page.evaluate(() => Math.round(document.querySelector('#main').scrollTop));
          check(Math.abs(topMid - top0) <= 1 && Math.abs(top1 - top0) <= 1, `${at}: scrollTop unchanged while spacer holds and 10 songs arrive (${top0} -> ${topMid} -> ${top1})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 6. Suggestions failing AND collection deleted elsewhere (404 + library_changed): gone notice, focus on Back
      {
        const at = `${at0} suggestions fail + collection gone`;
        let socket = null;
        let gone = false;
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
        });
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route('**/v1/playlists/c1/play-from', (r) => (gone
          ? r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no playlist c1' }) })
          : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makePf(14)) })));
        await page.route('**/v1/playlists/c1/suggestions*', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Suggestions failed' }) }));
        await page.route('**/v1/playlists/c1', (r) => (gone
          ? r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no playlist c1' }) })
          : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeDetail(14)) })));
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsuggest #sgsretry', { timeout: 10000 });
          await waitForSocket(() => socket);
          await page.focus('#sgsretry');
          gone = true;
          socket.send(JSON.stringify({ type: 'library_changed' }));
          await page.waitForSelector('#main .notice[data-gone]', { timeout: 10000 });
          const res = await page.evaluate(() => {
            const n = document.querySelector('#main .notice[data-gone]');
            const b = document.querySelector('#main [data-back]');
            return { text: n ? n.textContent.trim() : '', backFocused: !!b && document.activeElement === b };
          });
          check(res.text === 'This collection isn’t here any more.' && res.backFocused, `${at}: says gone and focuses Back (${JSON.stringify(res)})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 7. Smart collection: failing answer, #smsongs and h1 don't move, no .notice
      {
        const at = `${at0} smart collection failing`;
        const h = fx.held();
        let phase = 'hold';
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          fixtures: {
            '/smart/sm-1/tracks': {
              body: {
                playlist: { id: 'sm-1', name: 'Evening Smart', reach: 'me', tags: ['ambient'], rules: [], matches: 'all', sort: 'random', limit: 100 },
                matched: 14,
                tracks,
                items: tracks.map((t) => ({ uri: t.canonical_uri, track: t, track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
              },
            },
          },
        });
        await page.route('**/v1/smart/sm-1/suggestions*', async (route) => {
          if (phase === 'hold') await h.wait;
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Smart suggestions down' }) });
        });
        try {
          await fx.go(page, '/smart/sm-1');
          await page.waitForSelector('#smsongs .srow', { timeout: 10000 });
          await page.waitForFunction(() => /Finding songs/.test(document.querySelector('#smsuggest')?.textContent || ''), null, { timeout: 10000 });
          const before = await measure(page);
          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => { phase = 'fail'; h.go(); });
          await page.waitForSelector('#smsuggest #sgsretry', { timeout: 10000 });
          const after = await measure(page);
          const notices = await page.evaluate(() => document.querySelectorAll('#main .notice').length);
          const hasSgNote = await page.evaluate(() => !!document.querySelector('#smsuggest .sg-note'));
          check(samePlace(before, after) && notices === 0 && hasSgNote, `${at}: songs section and h1 do not move, quiet .sg-note, no .notice`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 8. Ten songs on screen, to Collections and back in with answer held: 10 songs there at once, no "Finding…";
      //    same for a smart collection after a pin
      {
        const at = `${at0} reopen + smart pin keep songs`;
        let plHold = null;
        let smHold = null;
        const smPinned = [];
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          if (plHold) await plHold.wait;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSugs(0)) });
        });
        await page.route('**/v1/smart/sm-1/tracks', async (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            playlist: { id: 'sm-1', name: 'Evening Smart', reach: 'me', tags: ['ambient'], pinned: smPinned, rules: [], matches: 'all', sort: 'random', limit: 100 },
            matched: 14 + smPinned.length,
            tracks,
            items: [
              ...tracks.map((t) => ({ uri: t.canonical_uri, track: t, track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
              ...smPinned.map((u, k) => ({ uri: u, title: `Suggested Tune ${k + 1}`, artist: `Artist ${k + 1}`, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
            ],
          }),
        }));
        await page.route('**/v1/smart/sm-1/pin', async (route) => {
          const b = JSON.parse(route.request().postData() || '{}');
          if (b.uri && !smPinned.includes(b.uri)) smPinned.push(b.uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'sm-1', pinned: smPinned }) });
        });
        await page.route('**/v1/smart/sm-1/suggestions*', async (route) => {
          if (smHold) await smHold.wait;
          const res = makeSugs(0);
          res.items = res.items.filter((x) => !smPinned.includes(x.uri));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length === 10, null, { timeout: 10000 });
          await page.click('#main [data-back]');
          await page.waitForSelector('[data-pl="c1"]', { timeout: 10000 });

          plHold = fx.held();
          const plReq = page.waitForRequest((r) => /\/v1\/playlists\/c1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 10000 });
          await page.click('[data-pl="c1"]');
          await plReq;
          await page.waitForSelector('#plsuggest', { timeout: 10000 });
          await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));
          const reopened = await page.evaluate(() => ({
            rows: document.querySelectorAll('#plsuggest .srow').length,
            finding: /Finding songs/.test(document.querySelector('#plsuggest')?.textContent || ''),
          }));
          check(reopened.rows === 10 && !reopened.finding, `${at}: collection reopened with answer held shows 10 songs at once, no Finding (${JSON.stringify(reopened)})`);
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => plHold.go());

          await fx.go(page, '/smart/sm-1');
          await page.waitForFunction(() => document.querySelectorAll('#smsuggest .srow').length === 10, null, { timeout: 10000 });
          smHold = fx.held();
          const smTracksRes = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/smart/sm-1/tracks', { timeout: 10000 });
          const smReq = page.waitForRequest((r) => /\/v1\/smart\/sm-1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 10000 });
          await page.click('#smsuggest [data-sgadd="0"]');
          await smTracksRes;
          await smReq;
          await page.waitForSelector('#smsuggest', { timeout: 10000 });
          await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));
          const afterPin = await page.evaluate(() => ({
            songs: document.querySelectorAll('#smsongs .srow').length,
            rows: document.querySelectorAll('#smsuggest .srow').length,
            finding: /Finding songs/.test(document.querySelector('#smsuggest')?.textContent || ''),
          }));
          check(afterPin.songs === 15 && afterPin.rows === 9 && !afterPin.finding, `${at}: smart collection after pin with answer held keeps songs at once, no Finding (${JSON.stringify(afterPin)})`);
          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => smHold.go());
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 9. Show others pressed with answer held, library_changed (page drawn again), then answers:
      //    next four songs show, asked offsets end on 10
      {
        const at = `${at0} Show others held + library_changed`;
        let socket = null;
        let hold = null;
        const offsets = [];
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          const u = new URL(route.request().url());
          const off = Number(u.searchParams.get('offset') || '0');
          offsets.push(off);
          if (hold) await hold.wait;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSugs(off)) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length === 10, null, { timeout: 10000 });
          await waitForSocket(() => socket);

          hold = fx.held();
          const reqOthers = page.waitForRequest((r) => /\/v1\/playlists\/c1\/suggestions$/.test(new URL(r.url()).pathname) && new URL(r.url()).searchParams.get('offset') === '10', { timeout: 10000 });
          await page.click('#sgsothers');
          const r1 = await reqOthers;

          const plRead = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/playlists/c1', { timeout: 10000 });
          const reqRedraw = page.waitForRequest((r) => /\/v1\/playlists\/c1\/suggestions$/.test(new URL(r.url()).pathname) && offsets.length >= 2, { timeout: 10000 });
          socket.send(JSON.stringify({ type: 'library_changed' }));
          await plRead;
          const r2 = await reqRedraw;

          const done1 = page.waitForEvent('requestfinished', { predicate: (r) => r === r1, timeout: 10000 });
          const done2 = page.waitForEvent('requestfinished', { predicate: (r) => r === r2, timeout: 10000 });
          hold.go();
          await Promise.all([done1, done2]);
          await page.evaluate(() => new Promise((res) => setTimeout(() => requestAnimationFrame(() => setTimeout(res, 100)), 50)));

          const res = await page.evaluate(() => [...document.querySelectorAll('#plsuggest .srow .name')].map((n) => n.textContent.trim()));
          const want = ['Suggested Tune 11', 'Suggested Tune 12', 'Suggested Tune 13', 'Suggested Tune 14'];
          check(JSON.stringify(res) === JSON.stringify(want), `${at}: next four songs show (${res.join(', ')})`);
          check(offsets.length >= 3 && offsets[offsets.length - 1] === 10, `${at}: asked offsets end on 10 (${offsets.join(',')})`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 9b. Show others' answer lands while GET /playlists/c1 of the redraw is still held, then that read is let go:
      //     next four songs show, last asked offset is 10
      {
        const at = `${at0} Show others lands during held playlist read`;
        let socket = null;
        let sugHold = null;
        let plHold = null;
        const offsets = [];
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route('**/v1/playlists/c1', async (route) => {
          if (plHold) await plHold.wait;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeDetail(14)) });
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          const u = new URL(route.request().url());
          const off = Number(u.searchParams.get('offset') || '0');
          offsets.push(off);
          if (sugHold) await sugHold.wait;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeSugs(off)) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length === 10, null, { timeout: 10000 });
          await waitForSocket(() => socket);

          sugHold = fx.held();
          const reqOthers = page.waitForRequest((r) => /\/v1\/playlists\/c1\/suggestions$/.test(new URL(r.url()).pathname) && new URL(r.url()).searchParams.get('offset') === '10', { timeout: 10000 });
          await page.click('#sgsothers');
          await reqOthers;

          plHold = fx.held();
          const plReq = page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === '/v1/playlists/c1', { timeout: 10000 });
          socket.send(JSON.stringify({ type: 'library_changed' }));
          await plReq;

          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => sugHold.go());
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => plHold.go());

          const res = await page.evaluate(() => [...document.querySelectorAll('#plsuggest .srow .name')].map((n) => n.textContent.trim()));
          const want = ['Suggested Tune 11', 'Suggested Tune 12', 'Suggested Tune 13', 'Suggested Tune 14'];
          check(JSON.stringify(res) === JSON.stringify(want), `${at}: next four songs show (${res.join(', ')})`);
          check(offsets.length >= 3 && offsets[offsets.length - 1] === 10, `${at}: asked offsets end on 10 (${offsets.join(',')})`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 10. Smart collection: suggestions read held, + pressed, GET /smart/<id>/tracks held,
      //     old suggestions answer lands, then tracks: pinned song never shows in the block again
      {
        const at = `${at0} smart pin drops stale suggestions read`;
        let sugHold = null;
        let tracksHold = null;
        const smPinned = [];
        const smDismissed = new Set();
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
        });
        await page.route('**/v1/smart/sm-1/tracks', async (route) => {
          if (tracksHold) await tracksHold.wait;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              playlist: { id: 'sm-1', name: 'Evening Smart', reach: 'me', tags: ['ambient'], pinned: smPinned, rules: [], matches: 'all', sort: 'random', limit: 100 },
              matched: 14 + smPinned.length,
              tracks,
              items: [
                ...tracks.map((t) => ({ uri: t.canonical_uri, track: t, track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
                ...smPinned.map((u, k) => ({ uri: u, title: `Suggested Tune ${k + 1}`, artist: `Artist ${k + 1}`, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
              ],
            }),
          });
        });
        await page.route('**/v1/smart/sm-1/pin', async (route) => {
          const b = JSON.parse(route.request().postData() || '{}');
          if (b.uri && !smPinned.includes(b.uri)) smPinned.push(b.uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'sm-1', pinned: smPinned }) });
        });
        await page.route('**/v1/smart/sm-1/suggestions*', async (route) => {
          const pinnedAtReq = new Set(smPinned);
          const dismissedAtReq = new Set(smDismissed);
          if (sugHold) await sugHold.wait;
          const res = makeSugs(0);
          res.items = res.items.filter((x) => !pinnedAtReq.has(x.uri) && !dismissedAtReq.has(x.uri));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
        });
        await page.route('**/v1/smart/sm-1/suggestions/dismiss', async (route) => {
          const b = JSON.parse(route.request().postData() || '{}');
          if (b.uri) smDismissed.add(b.uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ dismissed: b.uri }) });
        });
        try {
          await fx.go(page, '/smart/sm-1');
          await page.waitForFunction(() => document.querySelectorAll('#smsuggest .srow').length === 10, null, { timeout: 10000 });

          sugHold = fx.held();
          const reqOldSug = page.waitForRequest((r) => /\/v1\/smart\/sm-1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 10000 });
          await page.click('#smsuggest [data-sgno="9"]');
          await reqOldSug;

          tracksHold = fx.held();
          const pinRes = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v1/smart/sm-1/pin', { timeout: 10000 });
          const reqTracks = page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === '/v1/smart/sm-1/tracks', { timeout: 10000 });
          await page.click('#smsuggest [data-sgadd="0"]');
          await pinRes;
          await reqTracks;

          await page.evaluate(() => {
            window.__sawPinned = false;
            const scan = () => {
              const names = [...document.querySelectorAll('#smsuggest .srow .name')].map((n) => n.textContent.trim());
              if (names.includes('Suggested Tune 1')) window.__sawPinned = true;
            };
            scan();
            window.__pinObs = new MutationObserver(scan);
            window.__pinObs.observe(document.querySelector('#main'), { childList: true, subtree: true });
          });

          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => sugHold.go());
          sugHold = fx.held();
          await fx.landed(page, /\/v1\/smart\/sm-1\/tracks/, () => tracksHold.go());
          const midNames = await page.evaluate(() => [...document.querySelectorAll('#smsuggest .srow .name')].map((n) => n.textContent.trim()));
          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => sugHold.go());
          const after = await page.evaluate(() => {
            if (window.__pinObs) window.__pinObs.disconnect();
            return {
              sawPinned: !!window.__sawPinned,
              names: [...document.querySelectorAll('#smsuggest .srow .name')].map((n) => n.textContent.trim()),
            };
          });
          check(!midNames.includes('Suggested Tune 1') && !after.names.includes('Suggested Tune 1') && !after.sawPinned, `${at}: pinned song never shows again (mid=${midNames.length}, final=${after.names.length}, sawPinned=${after.sawPinned})`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 11. Dismissing (Not this) and Pinning (+) drop earlier in-flight suggestions reads while write is in flight,
      //     and a failed dismiss while Show others was in flight keeps offset at 0
      {
        const at = `${at0} smart dismiss+pin drop stale suggestions read`;
        let sugHold = null;
        let nextHold = null;
        let disHold = null;
        let pinHold = null;
        let disFail = false;
        const holdQueue = [];
        const askedOffsets = [];
        const smDismissed = new Set();
        const smPinned = [];
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks });
        await page.route('**/v1/smart/sm-1/tracks', (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            playlist: { id: 'sm-1', name: 'Evening Smart', reach: 'me', tags: ['ambient'], pinned: smPinned, rules: [], matches: 'all', sort: 'random', limit: 100 },
            matched: 14 + smPinned.length,
            tracks,
            items: [
              ...tracks.map((t) => ({ uri: t.canonical_uri, track: t, track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
              ...smPinned.map((u, k) => ({ uri: u, title: `Suggested Tune ${k + 2}`, artist: `Artist ${k + 2}`, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
            ],
          }),
        }));
        await page.route('**/v1/smart/sm-1/suggestions*', async (route) => {
          const u = new URL(route.request().url());
          if (u.pathname.endsWith('/dismiss')) return route.fallback();
          const off = Number(u.searchParams.get('offset') || 0);
          askedOffsets.push(off);
          const dismissedAtReq = new Set(smDismissed);
          const pinnedAtReq = new Set(smPinned);
          const h = holdQueue.shift() || null;
          if (h) await h.wait;
          const res = makeSugs(off);
          res.items = res.items.filter((x) => !dismissedAtReq.has(x.uri) && !pinnedAtReq.has(x.uri));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
        });
        await page.route('**/v1/smart/sm-1/suggestions/dismiss', async (route) => {
          if (disHold) await disHold.wait;
          if (disFail) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Dismiss refused' }) });
          const b = JSON.parse(route.request().postData() || '{}');
          if (b.uri) smDismissed.add(b.uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ dismissed: b.uri }) });
        });
        await page.route('**/v1/smart/sm-1/pin', async (route) => {
          if (pinHold) await pinHold.wait;
          const b = JSON.parse(route.request().postData() || '{}');
          if (b.uri && !smPinned.includes(b.uri)) smPinned.push(b.uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'sm-1', pinned: smPinned }) });
        });
        try {
          await fx.go(page, '/smart/sm-1');
          await page.waitForFunction(() => document.querySelectorAll('#smsuggest .srow').length === 10, null, { timeout: 10000 });
          sugHold = fx.held();
          holdQueue.push(sugHold);
          const reqOld = page.waitForRequest((r) => /\/v1\/smart\/sm-1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 10000 });
          await page.click('#smsuggest [data-sgno="9"]');
          await reqOld;

          disHold = fx.held();
          nextHold = fx.held();
          holdQueue.push(nextHold);
          const disReq = page.waitForRequest((r) => new URL(r.url()).pathname === '/v1/smart/sm-1/suggestions/dismiss', { timeout: 10000 });
          await page.click('#smsuggest [data-sgno="0"]');
          await disReq;
          await page.evaluate(() => {
            const b = document.querySelector('#smsuggest [data-sgno="0"]');
            if (b) b.dataset.before = '1';
          });

          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => sugHold.go());
          const whileDismissing = await page.evaluate(() => {
            const b = document.querySelector('#smsuggest [data-sgno="0"]');
            return { keptDom: !!(b && b.dataset.before === '1'), busy: b?.getAttribute('aria-disabled') === 'true', rows: document.querySelectorAll('#smsuggest .srow').length };
          });
          check(whileDismissing.keptDom && whileDismissing.busy && whileDismissing.rows === 9, `${at}: stale read dropped while dismiss is in flight (${JSON.stringify(whileDismissing)})`);

          const disRes = page.waitForResponse((r) => new URL(r.url()).pathname === '/v1/smart/sm-1/suggestions/dismiss', { timeout: 10000 });
          const reqNew = page.waitForRequest((r) => /\/v1\/smart\/sm-1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 10000 });
          disHold.go();
          disHold = null;
          await disRes;
          await reqNew;
          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => nextHold.go());
          const sawDismissed = await page.evaluate(() => [...document.querySelectorAll('#smsuggest .srow .name')].some((n) => n.textContent.trim() === 'Suggested Tune 1'));
          check(!sawDismissed, `${at}: dismissed song stays gone after next read`);

          // Failed dismiss while Show others (offset=10) is in flight resets want so next dismiss reloads offset=0
          const othersHold = fx.held();
          holdQueue.push(othersHold);
          const reqOthers10 = page.waitForRequest((r) => /\/v1\/smart\/sm-1\/suggestions$/.test(new URL(r.url()).pathname) && new URL(r.url()).searchParams.get('offset') === '10', { timeout: 10000 });
          await page.click('#smsuggest #sgsothers');
          await reqOthers10;
          disFail = true;
          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions\/dismiss/, () => page.click('#smsuggest [data-sgno="7"]'));
          othersHold.go();
          disFail = false;
          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => page.click('#smsuggest [data-sgno="7"]'));
          check(askedOffsets[askedOffsets.length - 1] === 0, `${at}: failed dismiss after Show others keeps offset 0 (${askedOffsets.join(',')})`);

          // Same stale-read protection while POST /pin (+) is in flight
          pinHold = fx.held();
          sugHold = fx.held();
          holdQueue.push(sugHold);
          const reqBeforePin = page.waitForRequest((r) => /\/v1\/smart\/sm-1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 10000 });
          await page.click('#smsuggest [data-sgno="6"]');
          await reqBeforePin;
          const pinReq = page.waitForRequest((r) => new URL(r.url()).pathname === '/v1/smart/sm-1/pin', { timeout: 10000 });
          await page.click('#smsuggest [data-sgadd="0"]');
          await pinReq;
          await page.evaluate(() => {
            const b = document.querySelector('#smsuggest [data-sgadd="0"]');
            if (b) b.dataset.before = '1';
          });
          await fx.landed(page, /\/v1\/smart\/sm-1\/suggestions/, () => sugHold.go());
          const whilePinning = await page.evaluate(() => {
            const b = document.querySelector('#smsuggest [data-sgadd="0"]');
            return { keptDom: !!(b && b.dataset.before === '1'), busy: b?.getAttribute('aria-disabled') === 'true' };
          });
          check(whilePinning.keptDom && whilePinning.busy, `${at}: stale read dropped while pin is in flight (${JSON.stringify(whilePinning)})`);
          pinHold.go();
          await page.waitForFunction(() => document.querySelectorAll('#smsongs .srow').length === 15, null, { timeout: 10000 });
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 12. Dismissing the last suggestion on offset > 0 wraps back to offset 0 instead of showing empty
      {
        const at = `${at0} dismiss last on offset>0 wraps to 0`;
        const dismissed = new Set();
        const askedOffsets = [];
        const tracks = makeTracks(14);
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks,
          collections: [makeDetail(14).summary],
          fixtures: {
            '/playlists/c1': { body: makeDetail(14) },
            '/playlists/c1/play-from': { body: makePf(14) },
          },
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          const u = new URL(route.request().url());
          const off = Number(u.searchParams.get('offset') || 0);
          askedOffsets.push(off);
          const all = makeSugs(0, 11, 11, false).items.filter((x) => !dismissed.has(x.uri));
          const slice = all.slice(off, off + 10);
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ items: slice, total: all.length, offset: off, has_more: off + slice.length < all.length, next_offset: off + slice.length }),
          });
        });
        await page.route('**/v1/playlists/c1/suggestions/dismiss', async (route) => {
          const b = JSON.parse(route.request().postData() || '{}');
          if (b.uri) dismissed.add(b.uri);
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ dismissed: b.uri }) });
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsuggest #sgsothers', { timeout: 10000 });
          await page.click('#plsuggest #sgsothers');
          await page.waitForFunction(() => document.querySelectorAll('#plsuggest .srow').length === 1 && /Suggested Tune 11/.test(document.querySelector('#plsuggest .srow .name')?.textContent || ''), null, { timeout: 10000 });
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => page.click('#plsuggest [data-sgno="0"]'));
          const wrapRows = await page.evaluate(() => document.querySelectorAll('#plsuggest .srow').length);
          check(askedOffsets[askedOffsets.length - 1] === 0 && wrapRows === 10, `${at}: wrapped back to offset 0 with 10 rows (${askedOffsets.join(',')}; rows=${wrapRows})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
