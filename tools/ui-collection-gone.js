// A collection the node doesn't have (deleted here or on another device, an old link or bookmark)
// showed the node's raw words ("no playlist zz") with a Try again that could never bring it back,
// and no Back. Now it says "This collection isn't here any more." with Back to Collections and no
// Try again. A read that failed for another reason keeps its Try again, and one that turns into
// "gone" on Try again says so (the focus kept on the page). A collection deleted while its page is open says
// so when the page is drawn again, the focus that was on it on Back (also when a Remove there held
// its list and took the focus).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-collection-gone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/collection-gone-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };
const DOWN = { status: 500, body: { error: 'the node is busy' } };
const WORDS = 'This collection isn’t here any more.';

// What the page shows after a failed read: its notice, whether it offers Try again, Back, the focus
const shown = (page) => page.evaluate(() => {
  const n = document.querySelector('#main .notice'); if (!n) return null;
  const b = document.querySelector('#main [data-back]');
  return { text: n.textContent.replace(/\s+/g, ' ').trim(), role: n.getAttribute('role'), retry: !!document.querySelector('#main [data-retry]'), back: b ? b.textContent.trim() : null, backFocused: !!b && document.activeElement === b };
});
const where = (page) => page.evaluate(() => location.pathname);

// [width, fixture options, name]
const SIZES = [[1280, {}, '1280'], [1024, {}, '1024'], [768, {}, '768'], [412, { mobile: true }, '412 phone']];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, opts, name] of SIZES) {
      // ---- a collection the node doesn't have: said in words, no Try again, Back to Collections ----
      for (const [who, role, error] of [['owner', 'owner', 'no playlist zz'], ['listener', 'listener', 'no collection zz']]) {
        if (who === 'listener' && w !== 1280) continue;
        const what = `${name} ${who}`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, role, fixtures: { '/playlists/zz': { status: 404, body: { error } } } });
        try {
          await fx.go(page, '/playlist/zz');
          const n = await until(() => shown(page));
          check(!!n && n.text === WORDS, `${what}: says the collection isn't here any more (${n ? JSON.stringify(n.text) : 'no notice'})`);
          check(!!n && n.role === 'status', `${what}: a calm status, not an alert (${n && n.role})`);
          check(!!n && !n.retry, `${what}: no Try again`);
          check(!!n && n.back === 'Collections', `${what}: Back is named Collections (${n && n.back})`);
          check(!/no playlist|no collection/.test(await page.locator('#main').innerText()), `${what}: not the node's own words`);
          await sleep(300);
          const asked = state.hits.filter((h) => h.v === '/playlists/zz').length;
          check(asked === 1, `${what}: asked the node once (${asked})`);
          await page.screenshot({ path: path.join(shots, `gone-${who}-${w}.png`) });
          await fx.cleanCopy(page);
          await page.click('#main [data-back]');
          const went = await until(() => page.evaluate(() => location.pathname === '/playlists'));
          check(!!went, `${what}: Back goes to Collections (${await where(page)})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- another failure keeps Try again; Try again on a collection gone meanwhile says it's gone ----
      {
        const what = `${name} the node busy`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: { '/playlists/c1': DOWN } });
        try {
          await fx.go(page, '/playlist/c1');
          const n = await until(() => shown(page));
          check(!!n && /the node is busy/.test(n.text) && n.retry, `${what}: says what went wrong, with Try again (${n ? JSON.stringify(n.text) : 'no notice'})`);
          state.fixtures['/playlists/c1'] = { status: 404, body: { error: 'no playlist c1' } };
          await page.focus('#main [data-retry]'); await page.keyboard.press('Enter');
          const g = await until(async () => { const s = await shown(page); return s && !s.retry ? s : null; });
          check(!!g && g.text === WORDS && g.back === 'Collections', `${what}: Try again, once it's gone, says so with Back (${g ? JSON.stringify(g) : 'no notice'})`);
          await sleep(200);
          // (Try again draws the page from the start: the focus stays on the page, retryPage)
          const inPage = await page.evaluate(() => { const a = document.activeElement; const m = document.querySelector('#main'); return !!a && (a === m || (m.contains(a) && a.matches('[data-back]'))); });
          check(inPage, `${what}: the focus that was on Try again stays on the page (${await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName))})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- deleted on another device while its page is open: drawn again, it says so ----
      {
        const what = `${name} deleted while open`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: {} });
        try {
          let socket = null;
          await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
          await fx.go(page, '/playlist/c1');
          const drawn = await until(() => page.evaluate(() => (document.querySelector('#main h1') || {}).textContent === 'Music and notes'));
          check(!!drawn, `${what}: the collection is drawn first`);
          for (let i = 0; i < 50 && !socket; i++) await sleep(100);
          // the focus on one of the page's own controls (its first button after Back)
          await page.evaluate(() => { const b = [...document.querySelectorAll('#main button')].find((x) => !x.matches('[data-back]') && x.getClientRects().length); if (b) b.focus(); });
          state.fixtures['/playlists/c1'] = { status: 404, body: { error: 'no playlist c1' } };
          socket.send(JSON.stringify({ type: 'library_changed' }));
          const g = await until(() => shown(page));
          check(!!g && g.text === WORDS && !g.retry && g.back === 'Collections', `${what}: says it isn't here any more (${g ? JSON.stringify(g) : 'no notice'})`);
          check(!!g && g.backFocused, `${what}: the focus that was on the page is on Back`);
          if (w === 1280) await page.screenshot({ path: path.join(shots, `deleted-while-open-${w}.png`) });
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- deleted elsewhere while a Remove here holds its list: the focus the hold took goes to Back ----
      if (w === 1280) {
        const what = `${name} deleted during a Remove`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: {} });
        try {
          const song = (id, title) => ({ ...fx.track, id, title, canonical_uri: `https://musicbrainz.org/recording/0000000${id}-0000-4000-8000-000000000000`, mbid: null });
          const songs = [song(1, 'Alpha'), song(2, 'Bravo')];
          const sum = { ...fx.summary, id: 'k1', name: 'Kept briefly', items: 2 };
          const body = { summary: sum, playlist: { ...sum, items: songs.map((t) => ({ uri: t.canonical_uri })) }, tracks: songs, entries: songs.map((t) => ({ kind: 'track', uri: t.canonical_uri })), local_tracks: [] };
          let gone = false; let reads = 0; let deletes = 0; let release; const held = new Promise((r) => { release = r; });
          await page.route(/\/v1\/playlists\/k1(\/.*)?$/, async (r) => {
            const u = new URL(r.request().url()); const m = r.request().method(); const sub = u.pathname.split('/').slice(4).join('/');
            if (m === 'DELETE' && sub.startsWith('items/')) { deletes++; await held; return r.fulfill({ json: {} }); }
            if (m === 'GET' && !sub) { reads++; return gone ? r.fulfill({ status: 404, json: { error: 'no playlist k1' } }) : r.fulfill({ json: body }); }
            if (m === 'GET' && sub === 'play-from') return gone ? r.fulfill({ status: 404, json: { error: 'no playlist k1' } }) : r.fulfill({ json: { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: songs.map((t, k) => ({ index: k, uri: t.canonical_uri, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })) } });
            return r.fallback();
          });
          await fx.go(page, '/playlist/k1');
          const drawn = await until(() => page.evaluate(() => (document.querySelector('#main h1') || {}).textContent === 'Kept briefly' && !!document.querySelector('#plsongs [data-rm]')), 12000);
          check(!!drawn, `${what}: the collection is drawn first`);
          // (the list can be drawn again while its page opens, by where its songs play from or the socket's
          // snapshot: the Enter is sent only while the focus is on a row's x that takes presses, and again if a draw came between)
          const listHeld = () => page.evaluate(() => { const l = document.querySelector('#plsongs'); return !!l && l.inert; });
          await until(async () => {
            if (deletes) return true;
            const on = await page.evaluate(() => { const l = document.querySelector('#plsongs'); const b = l && !l.inert && l.querySelector('.srcchip:not(.wait), [data-psrc]') && l.querySelector('[data-rm]'); if (!b) return false; b.focus(); return document.activeElement === b; });
            if (!on) return false;
            await page.keyboard.press('Enter');
            return until(async () => deletes > 0, 500);
          }, 12000);
          const inert = await until(listHeld);
          check(!!inert && deletes === 1, `${what}: the Remove holds the list`);
          gone = true; release();
          const g = await until(() => shown(page));
          check(!!g && g.text === WORDS && !g.retry, `${what}: says it isn't here any more (${g ? JSON.stringify(g) : 'no notice'})`);
          check(!!g && g.backFocused, `${what}: the focus the hold took from the list is on Back (${await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName))})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
