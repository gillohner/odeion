// Songs › Play all and Shuffle on a library bigger than the list keep the keyboard's place.
// The pressed button waits (disabled) while the whole library is read, and a disabled button loses its
// focus: before, the focus fell to the page and stayed there once the songs played, so the next Tab
// started from the top of the page and a screen reader said nothing. Now:
//   * Play all or Shuffle pressed from the keyboard has the focus again once the songs have loaded;
//   * pressed with the mouse, the same, with no focus ring drawn;
//   * also when the load failed (the message says why, the button can be pressed again);
//   * the page drawn again in place meanwhile (the library changed): its new Play all/Shuffle gets it;
//   * the focus moved somewhere else during the load (the filter): it stays there;
//   * another page opened during the load: the focus stays where that page put it.
// At 1280, 1024 and 768 px. Isolated API fixtures; no node needed.
//   node tools/ui-songs-load-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'songs-load-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOTAL = 1500;
const many = (n) => Array.from({ length: n }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, mbid: null, canonical_uri: null }));
const all = many(TOTAL);
const focused = (page) => page.evaluate(() => { const a = document.activeElement; return !a || a === document.body ? 'body' : (a.id ? `#${a.id}` : a.tagName.toLowerCase()); });
const queuedIs = (page, n) => page.waitForFunction((n) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length === n, n, { timeout: 5000 }).then(() => true, () => false);
const enabled = (page) => page.waitForFunction(() => { const a = document.querySelector('#shuffle'); const b = document.querySelector('#allshuffle'); return a && b && !a.disabled && !b.disabled; }, null, { timeout: 5000 }).then(() => true, () => false);
const disabled = (page, id) => page.waitForFunction((id) => document.getElementById(id)?.disabled, id, { timeout: 3000 }).then(() => true, () => false);

// A library of TOTAL songs whose first screenful is drawn; the press reads it whole (parts of 1000), the
// second part held until release() (or answered 500 with fail)
async function songs(browser, width, { fail = false } = {}) {
  let release = null; const held = new Promise((r) => { release = r; }); let socket = null;
  const { page, context, state } = await fx.create(browser, width, { tracks: all.slice(0, 100), fixtures: { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } } } });
  await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] })); });
  await context.route('**/v1/library/tracks?*', async (r) => {
    const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100); const after = Number(u.searchParams.get('after') || 0);
    if (limit !== 1000) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
    if (after) await held;
    try {
      if (after && fail) await r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The library could not be read' }) });
      else await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(after, after + 1000), next: null }) });
    } catch { /* gone */ }
  });
  await fx.go(page, '/tracks');
  const there = await page.locator('#allshuffle').waitFor({ timeout: 5000 }).then(() => true, () => false);
  return { page, context, state, release, there, changed: () => socket && socket.send(JSON.stringify({ type: 'library_changed' })) };
}

// The button focused and pressed from the keyboard, as a keyboard user does (Enter on Play all, Space on Shuffle)
const press = async (page, id) => { await page.focus(`#${id}`); await page.keyboard.press(id === 'shuffle' ? 'Enter' : 'Space'); };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768]) {
      for (const [id, name] of [['shuffle', 'Play all'], ['allshuffle', 'Shuffle']]) {
        const at = `${width}, ${name}`;
        // ---- Loaded: the focus is back on the button pressed ----------------------------------------
        {
          const s = await songs(browser, width);
          try {
            check(s.there, `${at}: the ${TOTAL}-song library is drawn`);
            if (!s.there) continue;
            await press(s.page, id);
            check(await disabled(s.page, id), `${at}: the button waits while the library loads`);
            await sleep(150);
            const during = await focused(s.page);
            s.release();
            check(await queuedIs(s.page, TOTAL), `${at}: the ${TOTAL} songs are queued`);
            await enabled(s.page); await sleep(100);
            const now = await focused(s.page);
            if (width === 1280) await s.page.screenshot({ path: path.join(SHOTS, `loaded-${id}-${width}.png`) });
            check(now === `#${id}`, `${at}: once they have loaded, the focus is on ${name} again (during the load: ${during}; after: ${now})`);
            await s.page.keyboard.press('Tab');
            const next = await focused(s.page);
            check(next !== 'body' && next !== `#${id}`, `${at}: Tab goes on from ${name} (to ${next})`);
            check(!s.state.errors.length, `${at}: no page errors ${s.state.errors.join(' | ')}`);
          } finally { await s.context.close(); }
        }
        // ---- The load failed: the focus is back too, and the message says why ------------------------
        {
          const s = await songs(browser, width, { fail: true });
          try {
            if (!s.there) { check(false, `${at}, failed: the library is drawn`); continue; }
            await press(s.page, id); await disabled(s.page, id);
            s.release(); await enabled(s.page); await sleep(100);
            const now = await focused(s.page);
            const msg = await s.page.evaluate(() => document.querySelector('#toast.show')?.textContent || '');
            check(now === `#${id}`, `${at}, failed: the focus is on ${name} again, to press it again (${now}; "${msg}")`);
          } finally { await s.context.close(); }
        }
      }
      const at = `${width}`;
      // ---- Pressed with the mouse: the focus is back too, with no focus ring drawn -----------------------
      if (width === 1280) {
        const s = await songs(browser, width);
        try {
          if (s.there) {
            await s.page.click('#shuffle'); await disabled(s.page, 'shuffle');
            s.release(); await queuedIs(s.page, TOTAL); await enabled(s.page); await sleep(100);
            const now = await focused(s.page);
            const ring = await s.page.evaluate(() => document.activeElement.matches(':focus-visible'));
            check(now === '#shuffle' && !ring, `${at}, clicked: the focus is back on Play all, with no focus ring (${now}, ring ${ring})`);
          } else check(false, `${at}, clicked: the library is drawn`);
        } finally { await s.context.close(); }
      }
      // ---- Drawn again in place while Shuffle loads: the new Shuffle gets the focus ---------------------
      {
        const s = await songs(browser, width);
        try {
          if (s.there) {
            await press(s.page, 'allshuffle'); await disabled(s.page, 'allshuffle');
            const old = await s.page.evaluate(() => { window.__oldShuffle = document.querySelector('#allshuffle'); return true; });
            s.changed();
            const redrawn = await s.page.waitForFunction(() => document.querySelector('#allshuffle') && document.querySelector('#allshuffle') !== window.__oldShuffle, null, { timeout: 5000 }).then(() => true, () => false);
            const pressed = await s.page.evaluate(() => [document.querySelector('#shuffle')?.disabled, document.querySelector('#allshuffle')?.disabled]);
            check(old && redrawn && pressed[0] && pressed[1], `${at}, drawn again during the load: the new buttons wait too (${pressed})`);
            s.release(); await queuedIs(s.page, TOTAL); await enabled(s.page); await sleep(100);
            const now = await focused(s.page);
            const isNew = await s.page.evaluate(() => document.activeElement === document.querySelector('#allshuffle') && document.activeElement !== window.__oldShuffle);
            check(now === '#allshuffle' && isNew, `${at}, drawn again during the load: the focus is on the new Shuffle (${now})`);
          } else check(false, `${at}, drawn again: the library is drawn`);
          check(!s.state.errors.length, `${at}, drawn again: no page errors ${s.state.errors.join(' | ')}`);
        } finally { await s.context.close(); }
      }
      // ---- The focus moved to the filter during the load: it stays there --------------------------------
      {
        const s = await songs(browser, width);
        try {
          if (s.there) {
            await press(s.page, 'shuffle'); await disabled(s.page, 'shuffle');
            await s.page.focus('#filter');
            s.release(); await queuedIs(s.page, TOTAL); await enabled(s.page); await sleep(100);
            const now = await focused(s.page);
            check(now === '#filter', `${at}, focus moved during the load: it stays on the filter (${now})`);
          } else check(false, `${at}, focus moved: the library is drawn`);
        } finally { await s.context.close(); }
      }
      // ---- Another page opened during the load: Songs takes no focus ------------------------------------
      {
        const s = await songs(browser, width);
        try {
          if (s.there) {
            await press(s.page, 'shuffle'); await disabled(s.page, 'shuffle');
            await s.page.evaluate(() => { history.pushState(null, '', '/albums'); dispatchEvent(new PopStateEvent('popstate')); });
            await s.page.waitForFunction(() => !document.querySelector('#shuffle') && document.querySelector('#main .page-head h2'), null, { timeout: 5000 }).catch(() => {});
            await sleep(300); const was = await focused(s.page);
            s.release(); await queuedIs(s.page, TOTAL); await sleep(300);
            const now = await focused(s.page);
            const where = await s.page.evaluate(() => location.pathname);
            check(where === '/albums' && now === was, `${at}, another page opened during the load: the focus stays where that page put it (${where}, ${was} -> ${now})`);
          } else check(false, `${at}, another page: the library is drawn`);
        } finally { await s.context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
