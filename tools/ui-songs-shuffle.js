// Songs has Shuffle beside Play all, as Bookmarks, a genre, an album, an artist and a collection do.
// Before, Songs was the one song list with Play all only: shuffling the library from there took Play
// all, then the bar's shuffle (two presses, the first song always the list's first; under 900 px the
// bar's shuffle is in Now playing, one more).
//   * from two songs: Play all (primary), then Shuffle (outline, the shuffle icon, named "Shuffle") on
//     the same row; under 900 px Shuffle is its icon (as Play on…), so the head stays one row;
//   * one song: Play all alone;
//   * Shuffle queues every song of the library with shuffle on, Play all with it off; a library bigger
//     than the list on screen is read whole on the press, and both buttons wait while it loads;
//   * a switch of zone while a big library loads leaves the songs on the zone pressed (before, they
//     replaced the queue of the zone switched to);
//   * with a filter typed, Shuffle shuffles the matches shown, as Play all plays them;
//   * a phone's head has it too, a 44 px icon beside Play all while the filter keeps room to type
//     (tools/ui-phone-songs-shuffle.js checks where it steps out).
// At 1280, 1024 and 768 px, and the phone shell at 360 px. Isolated API fixtures; no node needed.
//   node tools/ui-songs-shuffle.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'songs-shuffle-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const many = (n) => Array.from({ length: n }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, mbid: null, canonical_uri: null }));
const stats = (n) => ({ '/library/stats': { body: { tracks: n, albums: 1, artists: 2 } } });

// The head: the title, Play all and Shuffle, where they are and how they look
const head = (page) => page.evaluate(() => {
  const one = (sel) => {
    const b = document.querySelector(sel); if (!b || !b.getClientRects().length) return null;
    const r = b.getBoundingClientRect(); const ic = b.querySelector(':scope > svg.ic'); const lbl = b.querySelector(':scope > .lbl');
    return { primary: b.classList.contains('primary'), icon: ic && getComputedStyle(ic).display !== 'none' ? (ic.querySelector('use') || {}).getAttribute?.('href') : null, name: b.getAttribute('aria-label') || b.textContent.trim(), tip: b.title || '', words: lbl ? (lbl.getClientRects().length ? lbl.textContent.trim() : '') : b.textContent.trim(), mid: Math.round(r.top + r.height / 2), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height), next: (b.nextElementSibling || {}).id || null, disabled: b.disabled };
  };
  const t = document.querySelector('#main .page-head h2');
  return { title: t ? Math.round(t.getBoundingClientRect().top + t.getBoundingClientRect().height / 2) : null, play: one('#shuffle'), shuffle: one('#allshuffle'), sw: document.documentElement.scrollWidth, iw: innerWidth };
});
const shuffleOn = (page) => page.evaluate(() => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b ? b.getAttribute('aria-pressed') === 'true' : null; });
const queue = (page) => page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id); } catch { return []; } });
const queuedIs = (page, n) => page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, n, { timeout: 5000 }).catch(() => {});
const shuffleIs = (page, on) => page.waitForFunction((on) => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b && b.getAttribute('aria-pressed') === String(on); }, on, { timeout: 3000 }).catch(() => {});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768]) {
      const at = `${width}`;
      // ---- Two songs: Play all, then Shuffle, on one row -----------------------------------------
      {
        const ts = many(2);
        const { page, context, state } = await fx.create(browser, width, { tracks: ts, fixtures: stats(2) });
        try {
          await fx.go(page, '/tracks');
          await page.locator('#shuffle').waitFor({ timeout: 5000 }).catch(() => {});
          const h = await head(page);
          await page.screenshot({ path: path.join(SHOTS, `songs-${width}.png`) });
          check(!!h.play && h.play.primary && h.play.words === 'Play all', `${at}: Play all is the primary button (${h.play && h.play.words})`);
          check(!!h.shuffle, `${at}: Shuffle is beside it`);
          if (h.shuffle) {
            check(!h.shuffle.primary, `${at}: Shuffle is an outline button, one primary per head`);
            check(h.shuffle.name === 'Shuffle' && h.shuffle.icon === '#i-shuffle', `${at}: it is named "Shuffle" and has the shuffle icon (${h.shuffle.name}, ${h.shuffle.icon})`);
            const words = width > 900 ? 'Shuffle' : '';
            check(h.shuffle.words === words, `${at}: ${words ? 'its label shows' : 'its icon only under 900 px, as Play on…'} (“${h.shuffle.words}”)`);
            check(h.shuffle.tip === 'Shuffle', `${at}: hovering it says "Shuffle" (${h.shuffle.tip})`);
            check(h.shuffle.w >= 40 && h.shuffle.h >= 36, `${at}: still a full button (${h.shuffle.w}×${h.shuffle.h})`);
            check(h.play.next === 'allshuffle' && Math.abs(h.play.mid - h.shuffle.mid) <= 1 && h.shuffle.left > h.play.right, `${at}: Shuffle comes right after Play all, on its row (${h.play.mid} / ${h.shuffle.mid})`);
            check(Math.abs(h.title - h.shuffle.mid) <= 4, `${at}: the head stays one row, Shuffle level with the Songs title (${h.shuffle.mid} / ${h.title})`);
            check(h.sw <= h.iw, `${at}: nothing wider than the window (scrollWidth ${h.sw} / ${h.iw})`);
            // Shuffle: every song, shuffle on, and it spins while they start
            await page.click('#allshuffle');
            const spun = await page.waitForFunction(() => { const el = document.querySelector('#allshuffle'); return el && el.classList.contains('starting'); }, null, { timeout: 2000 }).then(() => true, () => false);
            check(spun, `${at}: Shuffle spins while the music starts`);
            await queuedIs(page, 2); await shuffleIs(page, true);
            check((await queue(page)).length === 2, `${at}: Shuffle queues both songs (${(await queue(page)).join(',')})`);
            check(await shuffleOn(page) === true, `${at}: Shuffle turns shuffle on`);
            // Play all: in order, shuffle off
            await page.click('#shuffle'); await shuffleIs(page, false);
            check(await shuffleOn(page) === false, `${at}: Play all plays in order (shuffle off)`);
          }
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // ---- One song: Play all alone ------------------------------------------------------------
      {
        const { page, context } = await fx.create(browser, width, { tracks: many(1), fixtures: stats(1) });
        try {
          await fx.go(page, '/tracks');
          await page.locator('#shuffle').waitFor({ timeout: 5000 }).catch(() => {});
          const h = await head(page);
          check(!!h.play && !h.shuffle && !(await page.locator('#allshuffle').count()), `${at}, one song: Play all alone, no Shuffle`);
        } finally { await context.close(); }
      }
      // ---- A library bigger than the list: read whole on the press, both buttons wait ------------
      {
        const TOTAL = 1500; const all = many(TOTAL); let hold = null; let held = new Promise((r) => { hold = r; });
        const { page, context, state } = await fx.create(browser, width, { tracks: all.slice(0, 100), fixtures: stats(TOTAL) });
        try {
          await context.route('**/v1/library/tracks?*', async (r) => {
            const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100); const after = Number(u.searchParams.get('after') || 0);
            // (the page's own first read: a screenful, so Shuffle has to fetch the rest)
            if (limit !== 1000) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
            if (after) await held;
            try { await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(after, after + 1000), next: null }) }); } catch { /* gone */ }
          });
          await fx.go(page, '/tracks');
          const there = await page.locator('#allshuffle').waitFor({ timeout: 5000 }).then(() => true, () => false);
          check(there, `${at}, ${TOTAL} songs: Shuffle is there`);
          if (!there) continue;
          await page.click('#allshuffle');
          await page.waitForFunction(() => document.querySelector('#allshuffle')?.disabled, null, { timeout: 3000 }).catch(() => {});
          const busy = await head(page);
          check(!!busy.shuffle && busy.shuffle.disabled && busy.play.disabled, `${at}, ${TOTAL} songs: while they load, Shuffle and Play all wait (${busy.shuffle && busy.shuffle.disabled}/${busy.play && busy.play.disabled})`);
          await sleep(200);
          const early = (await queue(page)).length;
          hold(); await queuedIs(page, TOTAL); await shuffleIs(page, true);
          const q = await queue(page);
          check(early === 0 && q.length === TOTAL && new Set(q).size === TOTAL, `${at}, ${TOTAL} songs: Shuffle queues the whole library, not the ${100} on screen (${q.length})`);
          check(await shuffleOn(page) === true, `${at}, ${TOTAL} songs: shuffle is on`);
          await page.waitForFunction(() => !document.querySelector('#allshuffle').disabled && !document.querySelector('#shuffle').disabled, null, { timeout: 3000 }).catch(() => {});
          const after = await head(page);
          check(after.shuffle && !after.shuffle.disabled && !after.play.disabled, `${at}, ${TOTAL} songs: both buttons work again once the songs play`);
          check(!state.errors.length, `${at}, ${TOTAL} songs: no page errors ${state.errors.join(' | ')}`);
        } finally { held = null; await context.close(); }
      }
      // ---- The zone switched while a big library loads: the songs stay on the zone pressed ----------
      if (width === 1280) {
        const TOTAL = 1500; const all = many(TOTAL); let hold = null; const held = new Promise((r) => { hold = r; });
        const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
        const fixtures = { ...stats(TOTAL), '/zones': { body: [kitchen] }, '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }] }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } } };
        const { page, context, state } = await fx.create(browser, width, { tracks: all.slice(0, 100), zone: 'browser', fixtures });
        try {
          await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] })); });
          await context.route('**/v1/library/tracks?*', async (r) => {
            const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100); const after = Number(u.searchParams.get('after') || 0);
            if (limit !== 1000) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
            if (after) await held;
            try { await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(after, after + 1000), next: null }) }); } catch { /* gone */ }
          });
          await fx.go(page, '/tracks');
          const there = await page.locator('#allshuffle').waitFor({ timeout: 5000 }).then(() => true, () => false);
          check(there, `${at}, zone switched while loading: Shuffle is there`);
          if (there) {
            const t0 = Date.now();
            await page.click('#allshuffle');
            await page.waitForFunction(() => document.querySelector('#allshuffle')?.disabled, null, { timeout: 3000 }).catch(() => {});
            await page.click('#zonebtn'); await page.locator('#zonepop [data-zone="kitchen"]').click({ timeout: 3000 }).catch(() => {});
            const switched = await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'kitchen', null, { timeout: 2000 }).then(() => true, () => false);
            check(switched, `${at}, zone switched while loading: Kitchen picked during the load`);
            hold(); await queuedIs(page, TOTAL); await page.waitForTimeout(300);
            const q = await queue(page);
            const sent = state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).length;
            check(q.length === TOTAL && !sent, `${at}, zone switched while loading: the ${TOTAL} songs go to This browser, where Shuffle was pressed, none to Kitchen (${q.length} here, ${sent} sent)`);
          }
          check(!state.errors.length, `${at}, zone switched while loading: no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // ---- A filter typed: Shuffle shuffles the matches shown ---------------------------------------
      {
        const ts = many(30); const hits = ts.filter((t) => /^Song 1\d?$/.test(t.title));
        const { page, context, state } = await fx.create(browser, width, { tracks: ts, fixtures: { ...stats(30), '/library/search': { body: { tracks: hits } } } });
        try {
          await fx.go(page, '/tracks');
          await page.locator('#filter').waitFor({ timeout: 5000 }).catch(() => {});
          await page.fill('#filter', 'Song 1');
          await page.waitForFunction((n) => document.querySelectorAll('#tracklist .track').length === n, hits.length, { timeout: 3000 }).catch(() => {});
          const there = await page.locator('#allshuffle').count() > 0;
          check(there, `${at}, filtered: Shuffle is there`);
          if (!there) continue;
          await page.click('#allshuffle');
          await queuedIs(page, hits.length); await shuffleIs(page, true);
          const q = await queue(page);
          check(q.length === hits.length && q.every((id) => hits.some((t) => t.id === id)), `${at}, filtered: Shuffle queues the ${hits.length} matches only (${q.length})`);
          check(await shuffleOn(page) === true, `${at}, filtered: shuffle is on`);
          check(!state.errors.length, `${at}, filtered: no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
    }
    // ---- A phone: Shuffle's icon beside Play all, the head on one row (ui-phone-songs-shuffle.js) --
    for (const width of [412, 360]) {
      const { page, context } = await fx.create(browser, width, { mobile: true, tracks: many(30), fixtures: stats(30) });
      try {
        await fx.go(page, '/tracks');
        await page.locator('#shuffle').waitFor({ timeout: 5000 }).catch(() => {});
        const h = await head(page);
        await page.screenshot({ path: path.join(SHOTS, `songs-phone-${width}.png`) });
        check(!!h.play && !!h.shuffle && h.shuffle.icon === '#i-shuffle' && !h.shuffle.words && Math.abs(h.play.mid - h.shuffle.mid) < 4 && h.play.right <= h.shuffle.left, `${width} phone: Play all, then Shuffle's icon on its row`);
        check(h.sw <= h.iw, `${width} phone: nothing wider than the screen`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
