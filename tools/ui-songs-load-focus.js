// Songs › Play all and Shuffle on a library bigger than the list keep the keyboard's place.
// The pressed button waits (disabled) while the whole library is read, and a disabled button loses its
// focus: before, the focus fell to the page and stayed there once the songs played, so the next Tab
// started from the top of the page and a screen reader said nothing. Now:
//   * Play all or Shuffle pressed from the keyboard has the focus again once the songs have loaded;
//   * pressed with the mouse, the same, with no focus ring drawn;
//   * also when the load failed (the message says why, the button can be pressed again);
//   * the page drawn again in place meanwhile (the library changed): its new Play all/Shuffle gets it;
//   * the focus moved somewhere else during the load (the filter): it stays there;
//   * the focus let go during the load (Escape in the filter, a click on the side bar's empty foot): it is not
//     taken back (before, Play all took it again once the songs had loaded);
//   * another page opened during the load: the focus stays where that page put it;
//   * on a node zone (Kitchen), and on a phone (360 px): the focus is back on the button, as above.
//   * on a touch screen (768 px): a finger scrolling the list during the load is no let-go, the focus
//     is back on the button (before, any press on the page counted, a scroll too); a tap on the side
//     bar's empty foot still lets it go.
// At 1280, 1024 and 768 px (Kitchen at 1280, the phone at 360). Isolated API fixtures; no node needed.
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
// (kitchen: the node zone Kitchen is picked, its queue is sent there)
const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
const kitchenFixtures = { '/zones': { body: [kitchen] }, '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }] }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } }, '/zones/kitchen/load': { body: kitchen } };
async function songs(browser, width, { fail = false, onKitchen = false, touch = false } = {}) {
  let release = null; const held = new Promise((r) => { release = r; }); let socket = null;
  const { page, context, state } = await fx.create(browser, width, { tracks: all.slice(0, 100), ...(touch ? { touch: true } : {}), ...(onKitchen ? { zone: 'kitchen' } : {}), fixtures: { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } }, ...(onKitchen ? kitchenFixtures : {}) } });
  await page.routeWebSocket(/\/v1\/events/, (ws) => { socket = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: onKitchen ? [kitchen] : [] })); });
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

// Kitchen got a queue of n songs since t0 (polled up to 5 s)
const sentToKitchen = async (state, t0, n) => {
  for (let i = 0; i < 50; i++) {
    const sizes = state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).map((h) => { try { const b = JSON.parse(h.body); return (b.items || b.track_ids || []).length; } catch { return -1; } });
    if (sizes.includes(n)) return true;
    await sleep(100);
  }
  return false;
};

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
            check(during === 'body', `${at}: during the load the disabled button has let the focus go (${during})`);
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
            check(/could not be read/.test(msg), `${at}, failed: the message shows the node's answer ("${msg}")`);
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
            await press(s.page, 'shuffle'); const waited = await disabled(s.page, 'shuffle');
            await s.page.focus('#filter');
            s.release(); const queued = await queuedIs(s.page, TOTAL); const back = await enabled(s.page); await sleep(100);
            const now = await focused(s.page);
            // (the load ran and ended: else the focus stays on the filter whatever the code does)
            check(waited && queued && back, `${at}, focus moved during the load: Play all waited, then queued all ${TOTAL} songs (${waited}, ${queued}, ${back})`);
            check(now === '#filter', `${at}, focus moved during the load: it stays on the filter (${now})`);
          } else check(false, `${at}, focus moved: the library is drawn`);
        } finally { await s.context.close(); }
      }
      // ---- The focus let go during the load (Escape in the filter, a click on the side bar): not taken back
      for (const how of ['Escape in the filter', "a click on the side bar's empty foot"]) {
        const s = await songs(browser, width);
        try {
          if (s.there) {
            await press(s.page, 'shuffle'); const waited = await disabled(s.page, 'shuffle');
            if (how.startsWith('Escape')) { await s.page.focus('#filter'); await s.page.keyboard.press('Escape'); } else {
              // (a spot of the side bar under its links: nothing there takes the focus)
              const [x, y] = await s.page.evaluate(() => { const r = document.querySelector('aside.sidebar').getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; });
              await s.page.mouse.click(x, y);
            }
            const gone = await focused(s.page);
            s.release(); const queued = await queuedIs(s.page, TOTAL); const back = await enabled(s.page); await sleep(300);
            const now = await focused(s.page);
            // (the load ran and ended: else the focus stays on the page whatever the code does)
            check(waited && queued && back, `${at}, ${how} during the load: Play all waited, then queued all ${TOTAL} songs (${waited}, ${queued}, ${back})`);
            check(gone === 'body' && now === 'body', `${at}, ${how} during the load: Play all does not take the focus back (${gone} -> ${now})`);
          } else check(false, `${at}, ${how}: the library is drawn`);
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
    // ---- A touch screen (768): a finger scrolling the list is no let-go; a tap on the page is ------------
    for (const how of ['a finger scrolling the list', "a tap on the side bar's empty foot"]) {
      const at = `768 touch, ${how} during the load`;
      const s = await songs(browser, 768, { touch: true });
      try {
        if (s.there) {
          await s.page.evaluate(() => { window.__seen = []; for (const t of ['pointerdown', 'click']) document.addEventListener(t, (e) => window.__seen.push(`${t}:${e.pointerType || ''}`), true); });
          await press(s.page, 'shuffle'); const waited = await disabled(s.page, 'shuffle');
          // (from here: the press's own click is not the case's)
          const top0 = await s.page.evaluate(() => { window.__seen = []; return document.querySelector('#main').scrollTop; });
          if (how.startsWith('a finger')) {
            const [x, y] = await s.page.evaluate(() => { const r = document.querySelector('#main').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height * 0.7]; });
            // (a finger down on a row, moved up 300 px, lifted: the list scrolls)
            const cdp = await s.context.newCDPSession(s.page);
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - i * 30 }] }); await sleep(16); }
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else {
            const [x, y] = await s.page.evaluate(() => { const r = document.querySelector('aside.sidebar').getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; });
            await s.page.touchscreen.tap(x, y);
          }
          await sleep(200);
          const seen = await s.page.evaluate(() => window.__seen.slice());
          const top1 = await s.page.evaluate(() => document.querySelector('#main').scrollTop);
          s.release(); const queued = await queuedIs(s.page, TOTAL); const back = await enabled(s.page); await sleep(300);
          const now = await focused(s.page);
          check(waited && queued && back, `${at}: Play all waited, then queued all ${TOTAL} songs (${waited}, ${queued}, ${back})`);
          if (how.startsWith('a finger')) {
            // (a real touch press that scrolled the list and ended in no click: else the case shows nothing)
            check(seen.includes('pointerdown:touch') && !seen.some((e) => e.startsWith('click')) && top1 > top0, `${at}: the finger pressed and scrolled the list, no click (${seen.join(' ')}; scrollTop ${top0} -> ${top1})`);
            check(now === '#shuffle', `${at}: the focus is on Play all again (${now})`);
          } else {
            check(seen.includes('click:touch') || seen.includes('click:'), `${at}: the tap ended in a click (${seen.join(' ')})`);
            check(now === 'body', `${at}: Play all does not take the focus back (${now})`);
          }
          if (how.startsWith('a finger')) await s.page.screenshot({ path: path.join(SHOTS, 'touch-scroll-768.png') });
          check(!s.state.errors.length, `${at}: no page errors ${s.state.errors.join(' | ')}`);
        } else check(false, `${at}: the library is drawn`);
      } finally { await s.context.close(); }
    }
    // ---- On Kitchen (1280) and on a phone (360): Play all from the keyboard has the focus back -----------
    for (const [width, onKitchen, where] of [[1280, true, 'Kitchen'], [360, false, 'phone']]) {
      const at = `${width} ${where}, Play all`;
      const s = await songs(browser, width, { onKitchen });
      try {
        if (s.there) {
          if (onKitchen) await s.page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
          const t0 = Date.now();
          await press(s.page, 'shuffle');
          check(await disabled(s.page, 'shuffle'), `${at}: the button waits while the library loads`);
          s.release();
          const sent = onKitchen
            ? await sentToKitchen(s.state, t0, TOTAL)
            : await queuedIs(s.page, TOTAL);
          check(sent, `${at}: the ${TOTAL} songs are queued ${onKitchen ? 'on Kitchen' : 'on This browser'}`);
          await enabled(s.page); await sleep(100);
          const now = await focused(s.page);
          if (width === 360) await s.page.screenshot({ path: path.join(SHOTS, `loaded-shuffle-${width}.png`) });
          check(now === '#shuffle', `${at}: once they have loaded, the focus is on Play all again (${now})`);
        } else check(false, `${at}: the library is drawn`);
        check(!s.state.errors.length, `${at}: no page errors ${s.state.errors.join(' | ')}`);
      } finally { await s.context.close(); }
    }
    // ---- Gone speaker on Songs › Play all fails immediately without paging /library/tracks --------------
    {
      const at = '412 gone speaker, Play all';
      const { page, context, state } = await fx.create(browser, 412, {
        mobile: true,
        tracks: all.slice(0, 100),
        zone: 'attic',
        fixtures: { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } }, ...kitchenFixtures },
      });
      await context.addInitScript(() => localStorage.setItem('pm.zoneName', 'Attic'));
      let pageAllCalls = 0;
      await page.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
      });
      await context.route('**/v1/library/tracks?*', async (r) => {
        const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100);
        if (limit === 1000) pageAllCalls++;
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
      });
      try {
        await fx.go(page, '/tracks');
        await page.locator('#zonebtn', { hasText: 'unavailable' }).waitFor({ state: 'attached' });
        await page.locator('#shuffle').waitFor();
        await page.click('#shuffle');
        const popOpen = await page.locator('#zonepop:not([hidden]) [data-zone="kitchen"]').waitFor({ timeout: 4000 }).then(() => true, () => false);
        const toastTxt = await page.locator('#toast').innerText();
        check(popOpen && /isn’t available right now/.test(toastTxt) && pageAllCalls === 0, `${at}: gone speaker opens zone picker at once without paging library (pop=${popOpen}, calls=${pageAllCalls}, toast=${toastTxt})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
    // ---- Speaker removed while /library/tracks loads after navigating away: no late #zonepop over new page
    {
      const at = '412 speaker gone during load after leaving Songs';
      let release = null; const held = new Promise((r) => { release = r; }); let socket = null;
      const { page, context, state } = await fx.create(browser, 412, {
        mobile: true,
        tracks: all.slice(0, 100),
        zone: 'kitchen',
        fixtures: { '/library/stats': { body: { tracks: TOTAL, albums: 1, artists: 2 } }, ...kitchenFixtures },
      });
      await page.routeWebSocket(/\/v1\/events/, (ws) => {
        socket = ws;
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
      });
      await context.route('**/v1/library/tracks?*', async (r) => {
        const u = new URL(r.request().url()); const limit = Number(u.searchParams.get('limit') || 100); const after = Number(u.searchParams.get('after') || 0);
        if (limit !== 1000) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(0, 100), next: null }) });
        if (after) await held;
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tracks: all.slice(after, after + 1000), next: null }) });
      });
      try {
        await fx.go(page, '/tracks');
        await page.waitForFunction(() => /Kitchen/.test(document.querySelector('#zonebtn')?.textContent || ''));
        await page.click('#shuffle');
        await disabled(page, 'shuffle');
        await page.evaluate(() => { history.pushState(null, '', '/albums'); dispatchEvent(new PopStateEvent('popstate')); });
        await page.waitForFunction(() => location.pathname === '/albums' && !!document.querySelector('#main .page-head h2'));
        socket.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'kitchen' }));
        await page.locator('#zonebtn', { hasText: 'unavailable' }).waitFor({ state: 'attached' });
        release();
        await page.waitForFunction(() => /isn’t available right now/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
        await sleep(200);
        const popHidden = await page.evaluate(() => document.querySelector('#zonepop')?.hidden === true);
        check(popHidden, `${at}: #zonepop stays hidden over /albums`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
