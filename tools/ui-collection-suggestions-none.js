// A collection with nothing to suggest has no Suggested songs section:
//   * collection page (1280, 768, 412 and 360 phone): "Finding songs…" while the answer is held, then no
//     heading and no "No suggested songs right now." line; the songs above don't move;
//   * left and opened again (in the app): no section at once, no "Finding…";
//   * songs come later (library_changed): the section shows them;
//   * an empty page with more behind it (has_more): the section stays with Show others;
//   * Show others reached an empty end, the collection opened again: its first page shows again;
//   * the last suggestion added (+) or dismissed (Not this) with the keyboard, or Show others
//     pressed, the next answer empty: the line "No suggested songs right now." stays, as the answer
//     to that (a collection, and a smart collection drawn again after a pin);
//   * a smart collection with nothing to suggest: no section either;
//   * no page errors, no sideways scroll. Every wait has a limit.
// Isolated API fixtures: node tools/ui-collection-suggestions-none.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const EMPTY = { items: [], total: 0, offset: 0, has_more: false };
const sug = (n) => ({
  uri: `https://musicbrainz.org/recording/99990000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  title: `Suggested Tune ${n}`,
  artist: `Artist ${n}`,
  duration_ms: 205000,
  track_id: 100 + n,
  plays_from: 'library',
  reason: `More by Artist ${n}`,
});
const page1 = (count, hasMore = false) => ({ items: Array.from({ length: count }, (_, k) => sug(k + 1)), total: count, offset: 0, has_more: hasMore, next_offset: hasMore ? 10 : 0 });
const smartTracks = [fx.track, fx.track2];
const smartFixtures = {
  '/smart/sm-1/tracks': {
    body: {
      playlist: { id: 'sm-1', name: 'Evening Smart', reach: 'me', tags: ['ambient'], rules: [], matches: 'all', sort: 'random', limit: 100 },
      matched: 2,
      tracks: smartTracks,
      items: smartTracks.map((t) => ({ uri: t.canonical_uri || `track:${t.id}`, track: t, track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
    },
  },
};
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

// What the suggestions box shows: hidden, its heading, its lines
const box = (page, sel = '#plsuggest') => page.evaluate((s) => {
  const b = document.querySelector(s);
  const seen = !!(b && b.getClientRects().length && !b.hidden);
  const h = b && b.querySelector('h3');
  return {
    seen,
    heading: !!(h && h.getClientRects().length),
    finding: /Finding songs/.test(b?.textContent || ''),
    none: /No suggested songs/.test(b?.textContent || ''),
    rows: b ? b.querySelectorAll('[data-sgadd]').length : 0,
    others: !!(b && b.querySelector('#sgsothers:not([hidden])')),
    mainText: /Suggested songs|No suggested songs/.test(document.querySelector('#main')?.innerText || ''),
  };
}, sel);
const songsTop = (page) => page.evaluate(() => Math.round((document.querySelector('#plsongs')?.getBoundingClientRect().top ?? -1) * 10) / 10);
const overflowX = (page) => page.evaluate(() => Math.max(
  document.documentElement.scrollWidth - document.documentElement.clientWidth,
  document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth,
));
const waitFor = (page, fn, arg, what, timeout = 12000) => page.waitForFunction(fn, arg, { timeout }).catch(() => { throw new Error(`timed out: ${what}`); });
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [768, false], [412, true], [360, true]]) {
      const at0 = `${width}px`;

      // 1. Held, then empty: Finding… first, then no section; songs above stay; opened again: none at once;
      //    songs later (library_changed): the section shows them
      {
        const at = `${at0} empty`;
        let h = fx.held();
        let answer = EMPTY;
        let socket = null;
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { ...fx.twoSongs } });
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => { if (h) await h.wait; return json(route, answer); });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsongs .srow', { timeout: 12000 });
          await waitFor(page, () => /Finding songs/.test(document.querySelector('#plsuggest')?.textContent || ''), null, `${at}: Finding songs while held`);
          const held = await box(page);
          check(held.seen && held.heading && held.finding, `${at}: while the answer is held, Suggested songs says Finding songs (${JSON.stringify(held)})`);
          const top0 = await songsTop(page);
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { const g = h; h = null; g.go(); });
          const after = await box(page);
          check(!after.seen && !after.heading && !after.none && !after.mainText, `${at}: nothing to suggest: no Suggested songs heading and no "No suggested songs" line (${JSON.stringify(after)})`);
          check(await songsTop(page) === top0, `${at}: the songs above don't move (${top0})`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          await shot(page, `empty-${width}`);

          // In the app to Collections and back: no section at once (the answer is known), no Finding…
          h = fx.held();
          await page.click('[data-back]');
          await page.waitForSelector('#main .tile', { timeout: 12000 });
          await page.click('#main .tile');
          await page.waitForSelector('#plsongs .srow', { timeout: 12000 });
          const back = await box(page);
          check(!back.seen && !back.finding && !back.mainText, `${at}: opened again with the next answer held: no section, no Finding songs (${JSON.stringify(back)})`);
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { const g = h; h = null; g.go(); });
          const back2 = await box(page);
          check(!back2.seen && !back2.mainText, `${at}: opened again, still nothing: no section (${JSON.stringify(back2)})`);

          // Songs come later: the library changes, the page is drawn again, the answer has two
          for (let i = 0; i < 100 && !socket; i++) await page.waitForTimeout(50);
          if (!socket) throw new Error(`${at}: no events socket`);
          answer = page1(2);
          const sugReq = page.waitForResponse((r) => /\/v1\/playlists\/c1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 12000 });
          socket.send(JSON.stringify({ type: 'library_changed' }));
          await sugReq;
          await waitFor(page, () => document.querySelectorAll('#plsuggest [data-sgadd]').length === 2, null, `${at}: two suggestions after library_changed`);
          const later = await box(page);
          check(later.seen && later.heading && later.rows === 2 && !later.none, `${at}: songs come later: the section shows them (${JSON.stringify(later)})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 2. An empty page with more behind it: the section stays with Show others
      {
        const at = `${at0} empty with more`;
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { ...fx.twoSongs } });
        await page.route('**/v1/playlists/c1/suggestions*', (route) => json(route, { ...EMPTY, has_more: true, next_offset: 10 }));
        try {
          await fx.go(page, '/playlist/c1');
          await waitFor(page, () => !!document.querySelector('#plsuggest #sgsothers:not([hidden])'), null, `${at}: Show others`);
          const b = await box(page);
          check(b.seen && b.heading && b.others, `${at}: has_more with no songs: Suggested songs stays with Show others (${JSON.stringify(b)})`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 3. The last suggestion added (+) or dismissed (Not this) with the keyboard, or Show others pressed,
      //    and the next answer empty: the line stays, as the answer to that (a collection and a smart one;
      //    a pin or an add draws the page again, in the same visit)
      for (const [kind, id, act] of [['playlists', 'c1', 'no'], ['playlists', 'c1', 'add'], ['playlists', 'c1', 'others'], ['smart', 'sm-1', 'add'], ['smart', 'sm-1', 'no']]) {
        const at = `${at0} ${kind} ${act === 'no' ? 'last dismissed' : act === 'add' ? 'last added' : 'Show others to none'}`;
        const sel = kind === 'smart' ? '#smsuggest' : '#plsuggest';
        let answer = page1(1, act === 'others');
        let holdSug = null;
        let holdTracks = null;
        const writes = [];
        const opts = kind === 'smart'
          ? { mobile, tracks: [fx.track, fx.track2] }
          : { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { ...fx.twoSongs } };
        const { context, page, state } = await fx.create(browser, width, opts);
        if (kind === 'smart') {
          await page.route(`**/v1/smart/${id}/tracks`, async (route) => {
            if (holdTracks) await holdTracks.wait;
            return json(route, smartFixtures['/smart/sm-1/tracks'].body);
          });
        }
        await page.route(`**/v1/${kind}/${id}/suggestions*`, async (route) => {
          const off = Number(new URL(route.request().url()).searchParams.get('offset') || 0);
          if (holdSug) await holdSug.wait;
          return json(route, act === 'others' && off > 0 ? EMPTY : answer);
        });
        await page.route(`**/v1/${kind}/${id}/suggestions/dismiss`, (route) => { writes.push('dismiss'); answer = EMPTY; return json(route, {}); });
        await page.route(kind === 'smart' ? `**/v1/smart/${id}/pin` : `**/v1/playlists/${id}/items`, (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          writes.push('add'); answer = EMPTY; return json(route, {});
        });
        try {
          await fx.go(page, kind === 'smart' ? `/smart/${id}` : `/playlist/${id}`);
          const target = act === 'others' ? `${sel} #sgsothers:not([hidden])` : `${sel} [data-sg${act}="0"]`;
          await waitFor(page, (t) => !!document.querySelector(t), target, `${at}: ${target}`);
          await page.focus(target);
          holdSug = fx.held();
          if (kind === 'smart' && act === 'add') holdTracks = fx.held();
          const nextReq = page.waitForRequest((r) => r.method() === 'GET' && r.url().includes(`/v1/${kind}/${id}/suggestions`) && (act !== 'others' || /offset=10/.test(r.url()))
            && !/suggestions\/dismiss/.test(r.url()), { timeout: 12000 });
          const next = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().includes(`/v1/${kind}/${id}/suggestions`) && (act !== 'others' || /offset=10/.test(r.url()))
            && !/suggestions\/dismiss/.test(r.url()), { timeout: 12000 });
          const trReq = holdTracks
            ? page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === `/v1/smart/${id}/tracks`, { timeout: 12000 })
            : null;
          await page.keyboard.press('Enter');
          if (holdTracks) {
            await trReq;
            const skelDuring = await page.evaluate(() => document.querySelectorAll('#main .skeleton').length);
            check(skelDuring === 0, `${at}: Smart collection redraw skips loading skeleton while tracks load`);
            holdTracks.go();
            holdTracks = null;
          }
          await nextReq;
          if (act !== 'others') {
            await waitFor(page, (t) => /No suggested songs/.test(document.querySelector(t)?.textContent || ''), sel, `${at}: No suggested songs while held (no Finding flash)`);
            const midFocus = await page.evaluate((s) => {
              const a = document.activeElement;
              const sec = document.querySelector(s);
              return { tag: a?.tagName || '', inside: !!(sec && a && sec.contains(a)), nav: !!a?.hasAttribute('data-navfocus') };
            }, sel);
            check(midFocus.inside && midFocus.tag === 'H3' && midFocus.nav, `${at}: focus stays on heading while follow-up read is held (${JSON.stringify(midFocus)})`);
          }
          holdSug.go();
          holdSug = null;
          await next;
          await waitFor(page, (t) => /No suggested songs/.test(document.querySelector(t)?.textContent || ''), sel, `${at}: No suggested songs`);
          const b = await box(page, sel);
          check(b.seen && b.heading && b.none && b.rows === 0, `${at}: "No suggested songs right now." stays (${JSON.stringify(b)})`);
          const endFocus = await page.evaluate((s) => {
            const a = document.activeElement;
            const sec = document.querySelector(s);
            return { tag: a?.tagName || '', inside: !!(sec && a && sec.contains(a)), nav: !!a?.hasAttribute('data-navfocus') };
          }, sel);
          check(endFocus.inside && endFocus.tag === 'H3' && endFocus.nav, `${at}: focus stays on heading when No suggested songs arrives (${JSON.stringify(endFocus)})`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          check(act === 'others' ? writes.length === 0 : writes.join() === act.replace('no', 'dismiss'), `${at}: what was sent (${writes.join() || 'nothing'})`);
          await shot(page, `${kind}-${act}-${width}`);
          if (act === 'others' && kind === 'playlists') {
            // Opened again: from the first page, not the empty end Show others reached
            await page.click('[data-back]');
            await page.waitForSelector('#main .tile', { timeout: 12000 });
            const first = page.waitForResponse((r) => r.request().method() === 'GET' && /\/v1\/playlists\/c1\/suggestions\?offset=0$/.test(r.url()), { timeout: 12000 });
            await page.click('#main .tile');
            await first;
            await waitFor(page, () => document.querySelectorAll('#plsuggest [data-sgadd]').length === 1, null, `${at}: first page again`);
            const again = await box(page);
            check(again.seen && again.heading && again.rows === 1 && again.others, `${at}: opened again: the first page's suggestion and Show others (${JSON.stringify(again)})`);
          }
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 4. A smart collection with nothing to suggest: no section either
      {
        const at = `${at0} smart empty`;
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [fx.track, fx.track2], fixtures: smartFixtures });
        await page.route('**/v1/smart/sm-1/suggestions*', (route) => json(route, EMPTY));
        try {
          const sugAnswer = page.waitForResponse((r) => /\/v1\/smart\/sm-1\/suggestions$/.test(new URL(r.url()).pathname), { timeout: 12000 });
          await fx.go(page, '/smart/sm-1');
          await page.waitForSelector('#smsongs .srow', { timeout: 12000 });
          await sugAnswer;
          await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 100))));
          const b = await box(page, '#smsuggest');
          check(!b.seen && !b.heading && !b.none && !b.mainText, `${at}: no Suggested songs section (${JSON.stringify(b)})`);
          check((await overflowX(page)) <= 0, `${at}: no sideways scroll`);
          await shot(page, `smart-empty-${width}`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      // 5. Dismissing one of two suggestions when the refresh comes back empty falls back to heading,
      //    and dismissing the last suggestion when has_more brings another moves from heading to the new +.
      for (const [kind, id] of [['playlists', 'c1'], ['smart', 'sm-1']]) {
        const at = `${at0} ${kind} 2->0 fallback`;
        const sel = kind === 'smart' ? '#smsuggest' : '#plsuggest';
        let answer = page1(2, false);
        const opts = kind === 'smart'
          ? { mobile, tracks: [fx.track, fx.track2], fixtures: smartFixtures }
          : { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { ...fx.twoSongs } };
        const { context, page, state } = await fx.create(browser, width, opts);
        await page.route(`**/v1/${kind}/${id}/suggestions*`, (route) => json(route, answer));
        await page.route(`**/v1/${kind}/${id}/suggestions/dismiss`, (route) => { answer = EMPTY; return json(route, {}); });
        try {
          await fx.go(page, kind === 'smart' ? `/smart/${id}` : `/playlist/${id}`);
          await waitFor(page, (s) => document.querySelectorAll(`${s} [data-sgno]`).length === 2, sel, `${at}: two suggestions`);
          await page.focus(`${sel} [data-sgno="0"]`);
          const next = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().includes(`/v1/${kind}/${id}/suggestions`), { timeout: 12000 });
          await page.keyboard.press('Enter');
          await next;
          await waitFor(page, (s) => /No suggested songs/.test(document.querySelector(s)?.textContent || ''), sel, `${at}: No suggested songs`);
          const endFocus = await page.evaluate((s) => {
            const a = document.activeElement;
            const sec = document.querySelector(s);
            return { tag: a?.tagName || '', inside: !!(sec && a && sec.contains(a)), nav: !!a?.hasAttribute('data-navfocus') };
          }, sel);
          check(endFocus.inside && endFocus.tag === 'H3' && endFocus.nav, `${at}: focus falls back to heading (${JSON.stringify(endFocus)})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }

      {
        const at = `${at0} playlists 1(has_more)->1 heading->add`;
        let answer = page1(1, true);
        let holdSug = null;
        const { context, page, state } = await fx.create(browser, width, { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { ...fx.twoSongs } });
        await page.route('**/v1/playlists/c1/suggestions*', async (route) => {
          if (holdSug) await holdSug.wait;
          return json(route, answer);
        });
        await page.route('**/v1/playlists/c1/suggestions/dismiss', (route) => { answer = { items: [sug(9)], total: 2, offset: 0, has_more: true, next_offset: 10 }; return json(route, {}); });
        try {
          await fx.go(page, '/playlist/c1');
          await waitFor(page, () => !!document.querySelector('#plsuggest [data-sgno="0"]'), null, `${at}: suggestion`);
          await page.focus('#plsuggest [data-sgno="0"]');
          holdSug = fx.held();
          const nextReq = page.waitForRequest((r) => r.method() === 'GET' && /\/v1\/playlists\/c1\/suggestions/.test(new URL(r.url()).pathname), { timeout: 12000 });
          const nextRes = page.waitForResponse((r) => r.request().method() === 'GET' && /\/v1\/playlists\/c1\/suggestions/.test(new URL(r.url()).pathname), { timeout: 12000 });
          await page.keyboard.press('Enter');
          await nextReq;
          await waitFor(page, () => /Finding songs/.test(document.querySelector('#plsuggest')?.textContent || ''), null, `${at}: Finding songs`);
          const midFocus = await page.evaluate(() => document.activeElement?.tagName === 'H3' && document.querySelector('#plsuggest')?.contains(document.activeElement));
          check(midFocus, `${at}: focus waits on heading during Finding songs`);
          holdSug.go();
          holdSug = null;
          await nextRes;
          await waitFor(page, () => !!document.querySelector('#plsuggest [data-sgadd="0"]'), null, `${at}: new suggestion`);
          const nextFocus = await page.evaluate(() => document.activeElement?.getAttribute('data-sgadd') === '0' && document.querySelector('#plsuggest')?.contains(document.activeElement));
          check(nextFocus, `${at}: focus moves from heading to new suggestion + even when has_more is true`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
        } finally { await context.close(); }
      }
    }
  } catch (e) {
    check(false, `run: ${e.message}`);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
