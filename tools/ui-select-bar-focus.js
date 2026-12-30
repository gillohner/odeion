// While songs are being selected, a control reached by the keyboard never stops under the selection
// bar. The bar floats over the bottom of the page; going down a playlist's or an album's ticks with
// Tab used to stop each next row at the page's bottom edge, under the bar (the tick and the row's
// buttons hidden, so you couldn't see what you were about to tick). Stop selecting puts the page's
// usual bottom edge back.
// At 1280, 1024 and 768 px, and on a 412 px phone (its bar sits over the page the same way).
// Real candidate assets, isolated API fixtures; no node or network.
//   node tools/ui-select-bar-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'select-bar-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// .main scrolls smoothly: read where a control stopped once the page has stood still for 3 readings
const settle = async (page) => { let was = null; let still = 0; for (let i = 0; i < 60; i++) { await sleep(40); const t = await page.evaluate(() => document.getElementById('main').scrollTop); still = t === was ? still + 1 : 0; if (still >= 3) return; was = t; } };

const A = [{ id: 11, name: 'Sefa' }];
const fmt = { container: 'flac', format: { kind: 'pcm', bits: 16, rate_hz: 44100, channels: 2 } };
const tracks = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, title: `Journey part ${i + 1}`, artists: A, album: { id: 7, title: 'Journey' }, duration_ms: 200000 + i * 1000, track_no: i + 1, file: fmt }));
const summary = { id: 'c1', name: 'Long mix', items: tracks.length, covers: [], visibility: 'private', synced: false, layout: 'list' };
const fixtures = {
  '/library/albums/7': { body: { id: 7, title: 'Journey', year: 2021, artists: A, tracks } },
  '/item/album/lib-7': { body: { kind: 'album', id: 'lib-7', title: 'Journey', source_id: 'library', source: 'Your library', target: { album_id: 7 }, artist: { id: 'lib-11', name: 'Sefa' }, year: 2021,
    songs: tracks.map((t) => ({ title: t.title, artist: 'Sefa', track_id: t.id, uri: `track:${t.id}`, duration_ms: t.duration_ms })), albums: [], releases: [], links: [], also_on: [], tags: [], connect: [], open_on: [], versions: [] } },
  '/playlists': { body: [summary] },
  '/playlists/c1': { body: { summary, playlist: { ...summary, items: tracks.map((t) => ({ uri: `track:${t.id}` })) }, tracks, entries: tracks.map((t) => ({ kind: 'track', uri: `track:${t.id}` })), local_tracks: [] } },
};

// The focused control against the selection bar (ring included) and the page's bottom edge
const where = () => {
  const e = document.activeElement; const main = document.getElementById('main');
  if (!e || !main.contains(e)) return null;
  const r = e.getBoundingClientRect(); const m = main.getBoundingClientRect();
  const cs = getComputedStyle(e); const g = cs.outlineStyle === 'none' ? 0 : Math.max(0, (parseFloat(cs.outlineWidth) || 0) + (parseFloat(cs.outlineOffset) || 0));
  const bar = document.querySelector('.selbar'); const b = bar && bar.getBoundingClientRect();
  const row = e.closest('.srow'); const rowNo = row ? [...row.parentElement.children].filter((c) => c.matches('.srow')).indexOf(row) : -1;
  const what = e === row ? 'row' : (e.getAttribute('aria-label') || e.textContent || e.tagName).trim().replace(/\s+/g, ' ').slice(0, 30);
  const label = row ? `song ${rowNo + 1} ${what}` : what;
  // (only a control within the page's height counts: one taller than what the bar leaves can't fit)
  const room = b ? b.top - m.top : m.height;
  return { label, rowNo, top: main.scrollTop, h: r.height, fits: r.height + 2 * g + 16 < room,
    // (below the bar's top edge counts across the page's whole width: the bar's width follows its labels)
    under: b ? Math.max(0, Math.min(r.bottom + g, b.bottom) - Math.max(r.top - g, b.top)) : 0,
    cutBottom: Math.max(0, r.bottom + g - m.bottom) };
};
const pad = (page) => page.evaluate(() => parseFloat(getComputedStyle(document.getElementById('main')).scrollPaddingBottom) || 0);
const barHeight = (page) => page.evaluate(() => document.querySelector('.selbar').offsetHeight);

(async () => {
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
  try {
    const playlist = { name: 'playlist', url: '/playlist/c1', rows: '#plsongs .srow' }; const album = { name: 'album', url: '/album/lib-7', rows: '#main .srow' };
    const runs = [1280, 1024, 768].flatMap((width) => [{ width, p: playlist }, { width, p: album }]).concat([{ width: 412, p: playlist, mobile: true }]);
    for (const { width, p, mobile } of runs) {
      {
        const at = `${width} ${p.name}`;
        const { context, page, state } = await fx.create(browser, width, { mobile: !!mobile, fixtures, tracks, collections: [summary] });
        try {
          await fx.go(page, p.url);
          const drawn = await page.locator(p.rows).nth(tracks.length - 1).waitFor().then(() => true, () => false);
          check(drawn, `${at}: the songs are drawn`);
          if (!drawn) continue;
          await sleep(300);
          const pad0 = await pad(page);
          const sel = page.locator('[data-selstart]').first();
          await sel.click(); await page.waitForSelector('.selbar'); await sleep(150);
          const [padOn, bar] = [await pad(page), await barHeight(page)];
          check(padOn >= bar + 8, `${at}: while selecting, the page's bottom edge for scrolling is above the bar (${pad0} → ${padOn} px, bar ${bar} px)`);
          // Down the ticks with Tab from Select: no stop is under the bar
          await sel.focus(); await settle(page);
          const under = []; const rows = new Set(); let scrolled = 0; let shot = false; let was = await page.evaluate(() => document.getElementById('main').scrollTop);
          for (let i = 0; i < tracks.length * 12; i++) {
            await page.keyboard.press('Tab'); await settle(page);
            const w = await page.evaluate(where);
            if (!w || w.rowNo < 0) { if (rows.has(tracks.length - 1)) break; if (!w) continue; }
            if (Math.abs(w.top - was) > 0.5) scrolled++; was = w.top;
            if (w.rowNo >= 0) rows.add(w.rowNo);
            if (w.fits && (w.under > 0.5 || w.cutBottom > 0.5)) {
              under.push(`${w.label} ${w.under > 0.5 ? `${w.under.toFixed(0)}/${w.h.toFixed(0)}px under the bar` : `${w.cutBottom.toFixed(1)}px cut at the bottom`}`);
              if (!shot) { shot = true; await page.screenshot({ path: path.join(SHOTS, `${p.name}-under-${width}.png`) }); }
            }
          }
          check(rows.size === tracks.length && scrolled > 5, `${at}: Tab goes down every song while selecting (${rows.size} of ${tracks.length} songs, ${scrolled} scrolls)`);
          check(under.length === 0, `${at}: Tab down the songs while selecting, nothing stops under the selection bar${under.length ? ` (${under.length}: ${under.slice(0, 3).join('; ')})` : ''}`);
          await page.screenshot({ path: path.join(SHOTS, `${p.name}-down-${width}.png`) });
          // All/None from the keyboard keeps focus on that button when the bar redraws
          const allBtn = page.locator('.selbar [data-sel="all"]');
          await allBtn.focus();
          await page.keyboard.press('Enter');
          const afterAll = await page.evaluate(() => { const a = document.activeElement; return { sel: a && a.dataset && a.dataset.sel, text: a && a.textContent.trim() }; });
          check(afterAll.sel === 'all' && afterAll.text === 'None', `${at}: Enter on All keeps focus on the redrawn button (${JSON.stringify(afterAll)})`);
          await page.keyboard.press('Space');
          const afterNone = await page.evaluate(() => { const a = document.activeElement; return { sel: a && a.dataset && a.dataset.sel, text: a && a.textContent.trim() }; });
          check(afterNone.sel === 'all' && afterNone.text === 'All', `${at}: Space on None keeps focus on the redrawn button (${JSON.stringify(afterNone)})`);
          // Holding Enter/Space on All/None ignores key repeat (defaultPrevented on repeat: true, not on repeat: false)
          await page.keyboard.press('Enter');
          const repeatCheck = await page.evaluate(() => {
            const btn = document.querySelector('.selbar [data-sel="all"]');
            btn.focus();
            const ev = (key, repeat) => {
              const e = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
              btn.dispatchEvent(e);
              return e.defaultPrevented;
            };
            return {
              enterRepeat: ev('Enter', true),
              spaceRepeat: ev(' ', true),
              enterFresh: ev('Enter', false),
              spaceFresh: ev(' ', false),
              text: btn.textContent.trim(),
              checked: document.querySelectorAll('.selbox input:checked').length,
            };
          });
          check(repeatCheck.enterRepeat && repeatCheck.spaceRepeat && !repeatCheck.enterFresh && !repeatCheck.spaceFresh && repeatCheck.text === 'None' && repeatCheck.checked === tracks.length, `${at}: holding Enter/Space on All ignores key repeat (${JSON.stringify(repeatCheck)})`);
          await page.keyboard.press('Enter');
          // Stop selecting from the keyboard returns focus to Select (and puts the page's bottom edge back)
          await page.focus('.selbar [data-sel="cancel"]');
          await page.keyboard.press('Enter'); await sleep(100);
          const pad1 = await pad(page);
          const afterCancel = await page.evaluate(() => document.activeElement && document.activeElement.matches('[data-selstart]'));
          check(!(await page.$('.selbar')) && pad1 === pad0 && afterCancel, `${at}: Stop selecting via keyboard returns focus to Select and restores bottom edge (${padOn} → ${pad1} px, focus ${afterCancel})`);
          // Escape from inside .selbar and from a row checkbox both return focus to Select
          await sel.focus(); await page.keyboard.press('Enter'); await page.waitForSelector('.selbar [data-sel="all"]');
          await page.focus('.selbar [data-sel="all"]');
          await page.keyboard.press('Escape'); await sleep(100);
          const afterEscBar = await page.evaluate(() => !document.querySelector('.selbar') && document.activeElement && document.activeElement.matches('[data-selstart]'));
          check(afterEscBar, `${at}: Escape from .selbar closes Select and returns focus to Select`);
          await sel.focus(); await page.keyboard.press('Enter'); await page.waitForSelector('.selbox input');
          await page.locator('.selbox input').first().focus();
          await page.keyboard.press('Escape'); await sleep(100);
          const afterEscBox = await page.evaluate(() => !document.querySelector('.selbar') && document.activeElement && document.activeElement.matches('[data-selstart]'));
          check(afterEscBox, `${at}: Escape from row checkbox closes Select and returns focus to Select`);
          // Signed out hides .selbar immediately
          await sel.click(); await page.waitForSelector('.selbar');
          await page.evaluate(() => document.body.classList.add('signedout'));
          const hiddenSignedOut = await page.evaluate(() => { const b = document.querySelector('.selbar'); return !b || getComputedStyle(b).display === 'none'; });
          check(hiddenSignedOut, `${at}: body.signedout hides .selbar`);
          await page.evaluate(() => document.body.classList.remove('signedout'));
          await page.click('.selbar [data-sel="cancel"]'); await sleep(100);
          check(state.errors.length === 0, `${at}: no page errors${state.errors.length ? ` (${state.errors[0]})` : ''}`);
        } finally { await context.close(); }
      }
    }
    // Tag… and Add to collection… from the keyboard: failed Tag… stays open with an error; success returns focus to Select
    {
      const { context, page, state } = await fx.create(browser, 1280, { fixtures, tracks, collections: [summary] });
      try {
        let tagStatus = 500;
        await page.route('**/v1/tags/tracks', (r) => (r.request().method() === 'POST'
          ? r.fulfill({ status: tagStatus, contentType: 'application/json', body: JSON.stringify(tagStatus === 200 ? { label: 'ambient', tagged: 1, already: 0, skipped_no_identity: 0 } : { error: 'homeserver down' }) })
          : r.continue()));
        await page.route('**/v1/playlists/c1/items', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        await page.focus('#isongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#isongs .selbox input');
        await page.locator('#isongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        // All PUT /tags failing keeps Select open and warns instead of "Tagged 0 songs"
        await page.focus('.selbar [data-sel="tag"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] #tdinput');
        await page.fill('dialog[open] #tdinput', 'ambient');
        await page.keyboard.press('Enter');
        const said = await page.waitForFunction(() => document.querySelector('dialog[open] #tdmsg')?.textContent.trim(), null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
        const typed = await page.evaluate(() => ({ val: document.querySelector('dialog[open] #tdinput')?.value, focus: document.activeElement?.id }));
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForFunction(() => document.activeElement?.dataset?.sel === 'tag', null, { timeout: 5000 }).catch(() => {});
        const failedTag = await page.evaluate(() => ({ bar: !!document.querySelector('.selbar'), focusSel: document.activeElement?.dataset?.sel }));
        check(/homeserver down/.test(said) && typed.val === 'ambient' && typed.focus === 'tdinput' && failedTag.bar && failedTag.focusSel === 'tag', `Tag… failing says why with the word kept, and closing it goes back to Tag with Select open (${JSON.stringify({ said, ...typed, ...failedTag })})`);
        // Succeeding Tag… closes Select and returns focus to Select
        tagStatus = 200;
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] #tdinput');
        await page.fill('dialog[open] #tdinput', 'ambient');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const okTagFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#isongs [data-selstart]'));
        check(okTagFocus, `Tag… succeeding via keyboard closes Select and returns focus to Select (${okTagFocus})`);
        // Add to collection… succeeding via keyboard closes Select and returns focus to Select
        await page.keyboard.press('Enter');
        await page.waitForSelector('#isongs .selbox input');
        await page.locator('#isongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="playlist"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] [data-ppi]');
        await page.locator('dialog[open] [data-ppi]').first().click();
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const okPlFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#isongs [data-selstart]'));
        check(okPlFocus, `Add to collection… succeeding closes Select and returns focus to Select (${okPlFocus})`);
        // If the selecting section becomes hidden before Select closes, focus falls back to the page h1
        await page.keyboard.press('Enter');
        await page.waitForSelector('#isongs .selbox input');
        await page.locator('#isongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="tag"]');
        await page.evaluate(() => { document.querySelector('#isongs').hidden = true; });
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] #tdinput');
        await page.fill('dialog[open] #tdinput', 'hidden-test');
        await page.evaluate(() => {
          const oldH1 = document.querySelector('#main .hero h1');
          window.__hiddenRedrawFocus = null;
          const mo = new MutationObserver(() => {
            const h1 = document.querySelector('#main .hero h1');
            if (h1 && h1 !== oldH1) {
              window.__hiddenRedrawFocus = document.activeElement === h1;
              mo.disconnect();
            }
          });
          mo.observe(document.getElementById('main'), { childList: true });
        });
        const hiddenRedraw = page.waitForResponse((r) => r.request().method() === 'GET' && /\/v1\/item\//.test(new URL(r.url()).pathname));
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        await hiddenRedraw;
        const redrawFocus = await page.waitForFunction(() => window.__hiddenRedrawFocus, null, { timeout: 5000 }).then((h) => h.jsonValue());
        const hiddenFallback = await page.evaluate(() => document.activeElement && document.activeElement.matches('.hero h1'));
        check(redrawFocus === true && hiddenFallback, `hidden section on Select close falls back to page h1 (${JSON.stringify({ redrawFocus, hiddenFallback })})`);
        check(state.errors.length === 0, `Tag…/Collection… focus: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Collection Select -> Remove via keyboard: fail -> Select, partial -> Select, 1 left -> row ⋯, empty -> section heading, click-away -> not stolen
    {
      let plTracks = tracks.slice(0, 3);
      let failDel = true; let holdDel = null;
      const sum = { ...summary, items: 3 };
      const { context, page, state } = await fx.create(browser, 1280, { tracks: plTracks, collections: [sum] });
      await page.route(/\/v1\/playlists\/c1/, async (r) => {
        const req = r.request(); const u = new URL(req.url());
        if (u.pathname === '/v1/playlists/c1' && req.method() === 'GET') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary: { ...sum, items: plTracks.length }, playlist: { ...sum, items: plTracks.map((t) => ({ uri: `track:${t.id}` })) }, tracks: plTracks, entries: plTracks.map((t) => ({ kind: 'track', uri: `track:${t.id}` })), local_tracks: [] }) });
        }
        if (u.pathname === '/v1/playlists/c1/play-from' && req.method() === 'GET') {
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: plTracks.map((t, k) => ({ index: k, uri: `track:${t.id}`, title: t.title, artist: 'Sefa', track_id: t.id, plays_from: { service: 'library', label: 'Your library' } })) }) });
        }
        if (u.pathname.startsWith('/v1/playlists/c1/items/') && req.method() === 'DELETE') {
          if (holdDel) await holdDel;
          if (failDel) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver down' }) });
          const idx = Number(u.pathname.split('/').pop());
          plTracks.splice(idx, 1);
          return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        }
        return r.continue();
      });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        // 1. Failed delete returns focus to Select after hold ends
        await page.focus('#plsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#plsongs .selbox input');
        await page.locator('#plsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && !document.querySelector('#plsongs[inert]'), null, { timeout: 5000 });
        const failFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#plsongs [data-selstart]:not(.selone)'));
        check(failFocus, `Collection Select -> Remove fail: focus returns to Select (${failFocus})`);

        // 2. Partial remove (3 -> 2) returns focus to redrawn Select
        failDel = false;
        await page.keyboard.press('Enter');
        await page.waitForSelector('#plsongs .selbox input');
        await page.locator('#plsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && !document.querySelector('#plsongs[inert]') && document.querySelectorAll('#plsongs .srow').length === 2, null, { timeout: 5000 });
        const partialFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#plsongs [data-selstart]:not(.selone)'));
        check(partialFocus, `Collection Select -> Remove partial (3→2): focus moves to Select (${partialFocus})`);

        // 3. Remove leaving 1 song (.selone hides Select): focus moves to remaining song's ⋯
        await page.keyboard.press('Enter');
        await page.waitForSelector('#plsongs .selbox input');
        await page.locator('#plsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && !document.querySelector('#plsongs[inert]') && document.querySelectorAll('#plsongs .srow').length === 1, null, { timeout: 5000 });
        const oneLeftFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#plsongs [data-smore]'));
        check(oneLeftFocus, `Collection Select -> Remove to 1 song: focus moves to song ⋯ instead of hidden Select (${oneLeftFocus})`);

        // 4. User click-away while Remove is in flight does not steal focus after hold finishes
        plTracks = tracks.slice(0, 2);
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        let relDel; holdDel = new Promise((res) => { relDel = res; });
        await page.focus('#plsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#plsongs .selbox input');
        await page.locator('#plsongs .selbox input').first().focus();
        await page.keyboard.press('Space');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await sleep(80);
        const pt = await page.locator('#search').evaluate((el) => { const r = el.parentElement.getBoundingClientRect(); return { x: r.right + 20, y: r.top + 4 }; });
        await page.mouse.click(pt.x, pt.y);
        relDel(); holdDel = null;
        await page.waitForFunction(() => !document.querySelector('.selbar') && !document.querySelector('#plsongs[inert]') && document.querySelectorAll('#plsongs .srow').length === 1, null, { timeout: 5000 });
        const awayFocus = await page.evaluate(() => document.activeElement === document.body);
        check(awayFocus, `Collection Select -> Remove click-away: focus is not stolen back (${awayFocus})`);

        // 5. Removing all remaining songs moves focus to #plsongs .section-head h3
        plTracks = tracks.slice(0, 2);
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plsongs [data-selstart]');
        await page.focus('#plsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.selbar [data-sel="all"]');
        await page.focus('.selbar [data-sel="all"]');
        await page.keyboard.press('Enter');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar') && !document.querySelector('#plsongs[inert]') && document.querySelectorAll('#plsongs .srow').length === 0, null, { timeout: 5000 });
        const emptyFocus = await page.evaluate(() => document.activeElement && document.activeElement.matches('#plsongs .section-head h3'));
        check(emptyFocus, `Collection Select -> Remove all songs: focus moves to Songs heading (${emptyFocus})`);
        check(state.errors.length === 0, `Collection Select -> Remove focus: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Sign-out via showLogin (401 with no token) ends selection and removes .selbar and .selbox
    {
      const { context, page, state } = await fx.create(browser, 1280, { token: '', fixtures, tracks, collections: [] });
      try {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('.selbox input').first().check();
        await page.route('**/v1/playlists', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) }));
        await page.click('.selbar [data-sel="playlist"]');
        await page.waitForSelector('#loginpage:not([hidden])', { timeout: 5000 });
        const left = await page.evaluate(() => ({ bar: !!document.querySelector('.selbar'), boxes: document.querySelectorAll('.selbox').length, selecting: document.querySelectorAll('.selecting').length, dialogs: document.querySelectorAll('dialog[open]').length }));
        check(!left.bar && left.boxes === 0 && left.selecting === 0 && left.dialogs === 0, `sign-out (showLogin) ends selection, removes .selbar, and opens no dialog (${JSON.stringify(left)})`);
        check(state.errors.length === 0, `sign-out: no page errors${state.errors.length ? ` (${state.errors[0]})` : ''}`);
      } finally { await context.close(); }
    }
    // 401 with empty token on itemMenu (#imore) and trackMenu (/tracks) opens no menu/picker
    for (const [label, pathUrl, sel] of [['itemMenu', '/album/lib-7', '#imore'], ['trackMenu', '/tracks', '[data-act="more"]']]) {
      const { context, page, state } = await fx.create(browser, 1280, { token: '', fixtures, tracks, collections: [] });
      try {
        await fx.go(page, pathUrl);
        await page.waitForSelector(sel);
        await page.route('**/v1/playlists', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) }));
        await page.click(sel);
        await page.waitForSelector('#loginpage:not([hidden])', { timeout: 5000 });
        await page.waitForLoadState('networkidle'); await sleep(300); // (a song's menu still waits for who is signed in on Pubky: a menu would open after that)
        const opened = await page.evaluate(() => ({ menus: document.querySelectorAll('.popover.menu:not([hidden])').length, dialogs: document.querySelectorAll('dialog[open]').length }));
        check(opened.menus === 0 && opened.dialogs === 0, `sign-out (${label}) opens no menu or dialog (${JSON.stringify(opened)})`);
        check(state.errors.length === 0, `sign-out (${label}): no page errors${state.errors.length ? ` (${state.errors[0]})` : ''}`);
      } finally { await context.close(); }
    }
    // 401 with an active token (accountForgotten) on selection bar opens no collection picker before reload
    {
      const { context, page, state } = await fx.create(browser, 1280, { token: 'expired-tok', fixtures, tracks, collections: [] });
      try {
        await context.addInitScript(() => {
          const watch = () => {
            if (!document.body) return;
            new MutationObserver(() => {
              if (document.querySelector('dialog[open], .popover.menu:not([hidden])')) sessionStorage.setItem('__opened', '1');
            }).observe(document.body, { childList: true, subtree: true, attributes: true });
          };
          if (document.body) watch(); else document.addEventListener('DOMContentLoaded', watch, { once: true });
        });
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        await page.evaluate(() => sessionStorage.removeItem('__opened'));
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('.selbox input').first().check();
        await page.route('**/v1/playlists', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'missing or wrong bearer token' }) }));
        const nav = page.waitForNavigation({ timeout: 5000 });
        await page.click('.selbar [data-sel="playlist"]');
        await nav;
        const after = await page.evaluate(() => ({ opened: sessionStorage.getItem('__opened'), why: sessionStorage.getItem('pm.loginWhy') }));
        check(after.opened === null && after.why === 'ended', `expired token (accountForgotten) on selection bar opens no dialog (${JSON.stringify(after)})`);
        check(state.errors.length === 0, `expired token: no page errors${state.errors.length ? ` (${state.errors[0]})` : ''}`);
      } finally { await context.close(); }
    }
    // Navigating away while selection bar Add to collection… awaits GET /playlists opens no stale picker
    {
      const { context, page, state } = await fx.create(browser, 1280, { fixtures, tracks, collections: [] });
      let relPlaylists = null;
      let playlistsSeen = null;
      const seenWait = new Promise((res) => { playlistsSeen = res; });
      const plGate = new Promise((res) => { relPlaylists = res; });
      try {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('.selbox input').first().check();
        await page.route('**/v1/playlists', async (r) => {
          if (r.request().method() === 'GET') {
            playlistsSeen();
            await plGate;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([fx.summary]) });
          }
          return r.fallback();
        });
        await page.click('.selbar [data-sel="playlist"]');
        await Promise.race([seenWait, sleep(10000).then(() => { throw new Error('GET /playlists was not sent'); })]);
        await page.click('.nav-item[data-view="playlists"]');
        await page.waitForFunction(() => location.pathname === '/playlists' && !document.querySelector('.selbar'), null, { timeout: 10000 });
        // Return and start Select again (selOn(), page and where all match again): only gen !== navGen stops the old read
        await page.goBack();
        await page.waitForFunction(() => location.pathname === '/album/lib-7' && !!document.querySelector('#isongs [data-selstart]'), null, { timeout: 10000 });
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await fx.landed(page, /\/v1\/playlists$/, relPlaylists);
        const dialogs = await page.locator('dialog[open]').count();
        // (Select closed on the same page while the list is read: no picker either)
        // (loaded anew: with the collections known the picker opens at once)
        await page.unroute('**/v1/playlists');
        let relAgain; const againGate = new Promise((res) => { relAgain = res; }); let againSeen = false;
        await page.route('**/v1/playlists', async (r) => { if (r.request().method() !== 'GET') return r.fallback(); againSeen = true; await againGate; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([fx.summary]) }); });
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#isongs [data-selstart]');
        await page.click('#isongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.locator('.selbox input').first().check();
        await page.click('.selbar [data-sel="playlist"]');
        for (let k = 0; k < 200 && !againSeen; k++) await sleep(50);
        await page.click('.selbar [data-sel="cancel"]');
        await page.waitForSelector('.selbar', { state: 'detached' });
        await fx.landed(page, /\/v1\/playlists$/, relAgain);
        const afterCancel = await page.locator('dialog[open]').count();
        check(againSeen && afterCancel === 0, `Select closed while Add to collection… reads /playlists opens no picker (${againSeen}, ${afterCancel})`);
        check(dialogs === 0, `navigating away while Add to collection… reads /playlists opens no stale picker (${dialogs})`);
        check(state.errors.length === 0, `Add to collection… nav guard: no page errors${state.errors.length ? ` (${state.errors[0]})` : ''}`);
      } finally { await context.close(); }
    }
    // Filtering a list down to 0 or 1 matches while selecting restores .selone when Select ends
    {
      const favTracks = Array.from({ length: 13 }, (_, i) => ({
        ...fx.track,
        id: i + 1,
        title: i === 12 ? 'Sunset Echo' : `Track ${i + 1}`,
        track_no: i + 1,
        canonical_uri: `https://musicbrainz.org/recording/${String(i + 1).padStart(8, '0')}-0000-4000-8000-000000000000`,
      }));
      const favBody = { tracks: favTracks, albums: [], artists: [], other: [], uris: favTracks.map((t) => t.canonical_uri) };
      const { context, page, state } = await fx.create(browser, 360, {
        touch: true,
        tracks: favTracks,
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/favourites': { body: favBody },
          '/bookmarks': { body: favBody },
        },
      });
      await page.route(/\/v1\/(?:favourites|bookmarks)(?:\?.*)?$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(favBody) }));
      try {
        await fx.go(page, '/bookmarks');
        await page.waitForSelector('#favsongs [data-selstart]:not(.selone)');
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.fill('#filter', 'Sunset');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 1, null, { timeout: 5000 });
        await page.focus('.selbar [data-sel="cancel"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const oneLeft = await page.evaluate(() => {
          const b = document.querySelector('#favsongs [data-selstart]');
          const a = document.activeElement;
          return {
            selone: !!b && b.classList.contains('selone'),
            vis: b ? getComputedStyle(b).visibility : null,
            focusMore: !!a && a.matches('#favsongs .track:not(.filtered) [data-act="more"]'),
          };
        });
        check(oneLeft.selone && oneLeft.vis === 'hidden' && oneLeft.focusMore, `Bookmarks filtered to 1 + Stop selecting restores .selone and focuses row ⋯ (${JSON.stringify(oneLeft)})`);

        await page.fill('#filter', '');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 13 && !!document.querySelector('#favsongs [data-selstart]:not(.selone)'), null, { timeout: 5000 });
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.fill('#filter', 'no-such-song-match');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 0, null, { timeout: 5000 });
        await page.click('.selbar [data-sel="cancel"]');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const zeroLeft = await page.evaluate(() => {
          const b = document.querySelector('#favsongs [data-selstart]');
          return { selone: !!b && b.classList.contains('selone') };
        });
        check(zeroLeft.selone, `Bookmarks filtered to 0 + Stop selecting restores .selone (${JSON.stringify(zeroLeft)})`);

        // Closing Select directly via [data-selstart] (Enter/Space/Escape on the toggle) on a
        // filtered 1-row list must move focus off the newly hidden .selone button.
        await page.fill('#filter', '');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 13 && !!document.querySelector('#favsongs [data-selstart]:not(.selone)'), null, { timeout: 5000 });
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.fill('#filter', 'Sunset');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 1, null, { timeout: 5000 });
        await page.focus('#favsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const toggleOne = await page.evaluate(() => {
          const b = document.querySelector('#favsongs [data-selstart]');
          const a = document.activeElement;
          return {
            selone: !!b && b.classList.contains('selone'),
            notOnSelstart: a !== b,
            focusMore: !!a && a.matches('#favsongs .track:not(.filtered) [data-act="more"]'),
          };
        });
        check(toggleOne.selone && toggleOne.notOnSelstart && toggleOne.focusMore, `Bookmarks filtered to 1 + Enter on Select hides .selone and focuses row ⋯ (${JSON.stringify(toggleOne)})`);

        await page.fill('#filter', '');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 13 && !!document.querySelector('#favsongs [data-selstart]:not(.selone)'), null, { timeout: 5000 });
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.fill('#filter', 'Sunset');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 1, null, { timeout: 5000 });
        await page.keyboard.press('Tab');
        await page.focus('#favsongs [data-selstart]');
        await page.keyboard.press('Space');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const toggleOneSpace = await page.evaluate(() => {
          const b = document.querySelector('#favsongs [data-selstart]');
          const a = document.activeElement;
          return {
            selone: !!b && b.classList.contains('selone'),
            notOnSelstart: a !== b,
            focusMore: !!a && a.matches('#favsongs .track:not(.filtered) [data-act="more"]'),
          };
        });
        check(toggleOneSpace.selone && toggleOneSpace.notOnSelstart && toggleOneSpace.focusMore, `Bookmarks filtered to 1 + Space on Select hides .selone and focuses row ⋯ (${JSON.stringify(toggleOneSpace)})`);

        await page.fill('#filter', '');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 13 && !!document.querySelector('#favsongs [data-selstart]:not(.selone)'), null, { timeout: 5000 });
        await page.click('#favsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        await page.fill('#filter', 'Sunset');
        await page.waitForFunction(() => document.querySelectorAll('#favsongs .track:not(.filtered)').length === 1, null, { timeout: 5000 });
        await page.keyboard.press('Tab');
        await page.focus('#favsongs [data-selstart]');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });
        const toggleOneEsc = await page.evaluate(() => {
          const b = document.querySelector('#favsongs [data-selstart]');
          const a = document.activeElement;
          return {
            selone: !!b && b.classList.contains('selone'),
            notOnSelstart: a !== b,
            focusMore: !!a && a.matches('#favsongs .track:not(.filtered) [data-act="more"]'),
          };
        });
        check(toggleOneEsc.selone && toggleOneEsc.notOnSelstart && toggleOneEsc.focusMore, `Bookmarks filtered to 1 + Escape on Select hides .selone and focuses row ⋯ (${JSON.stringify(toggleOneEsc)})`);
        check(state.errors.length === 0, `Bookmarks filtered Stop selecting: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
