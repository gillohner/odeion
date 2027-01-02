// Toasts: an error stays readable and an Undo stays pressable when another message comes, an error
// is announced as one, a message raised while a dialog is open shows over it.
// Real candidate assets on the fixture origin (tools/ui-fixture.js), a node zone with an empty queue:
//   * a zone's error is a toast with role=alert; a plain message that comes right after it ("Added
//     to …") waits until the error has been up 2.5 s, then shows, with role=status again;
//   * a toast with a button ("The queue is empty", Shuffle my music) is not replaced for its first
//     2.5 s either; the message shows then, not only when that toast goes;
//   * with a dialog open, an error's toast is inside the dialog (over its backdrop), on screen; it
//     is back in the page once the dialog is closed, and the next toast works;
//   * a message that waits for an answer has a spinner, and every message that says it is under
//     way ("…", "Moving to …") is one, so it is never held behind an error.
//   node tools/ui-toasts.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'toasts-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const zone = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: null };
const outputs = [{ id: 'upnp:kitchen', name: 'kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];
const tracks = [1, 2, 3, 4].map((n) => ({ ...fx.track, id: n, title: `Song number ${n}` }));
const now = (page) => page.evaluate(() => { const t = document.getElementById('toast'); return { shown: t.classList.contains('show'), text: t.textContent.trim(), role: t.getAttribute('role'), live: t.getAttribute('aria-live'), button: t.querySelector('button') ? t.querySelector('button').textContent.trim() : null, kind: t.className }; });
// A plain message: a song bookmarked from its ⋯ menu
const bookmark = async (page, n) => {
  await page.locator('#main .track [data-act="more"]').nth(n).click();
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: /^Add to (favourites|Bookmarks)/ }).first().click();
};
const ADDED = /^Added to (favourites|Bookmarks)/;

(async () => {
  const browser = await chromium.launch();
  // A progress message is the answer to a press and shows at once, also during an error's 2.5 s:
  // every toast whose words end in "…" says it waits ('wait'), or is an error. (Not "… Trying
  // again…": the page says that by itself after a start failed, and a retry that works says nothing
  // more, so a 'wait' toast, which stays until the next one, would stay on.)
  {
    const src = require('./ui-src').appJs(path.join(path.resolve(process.argv[2] || path.join(__dirname, '..')), 'crates/pm-web/static')).toString('utf8');
    const plain = [...src.matchAll(/\btoast\((['"`])((?:(?!\1)[^\\]|\\.)*…)\1\s*\)/g)].map((m) => m[2]).filter((w) => !/ Trying again…$/.test(w));
    const varEllipsis = new Map();
    for (const m of src.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])((?:(?!\2)[^\\]|\\.)*…)\2/g)) varEllipsis.set(m[1], m[3]);
    const plainVars = [...src.matchAll(/\btoast\(\s*([A-Za-z_$][\w$]*)\s*\)/g)]
      .filter((m) => varEllipsis.has(m[1]) && !/ Trying again…$/.test(varEllipsis.get(m[1])))
      .map((m) => `${m[1]} (${varEllipsis.get(m[1])})`);
    const said = [...src.matchAll(/said = `Moving to [^`]*…`; toast\(said(, '[a-z]+')?\)/g)].map((m) => m[1] || '');
    check(!plain.length && !plainVars.length, `a toast that says it is under way ("…") is shown as one that waits (${[...plain, ...plainVars].length ? [...plain, ...plainVars].join(' | ') : 'all are'})`);
    check(said.length === 1 && said[0] === ", 'wait'", `"Moving to …" is shown at once, also right after an error (${JSON.stringify(said)})`);
  }
  for (const width of [390, 1280]) {
    const at = `${width}px`;
    const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, zone: 'kitchen', tracks, fixtures: { '/zones': { body: [zone] }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: [] } } });
    const sock = { ws: null, seq: 0 };
    const snapshot = (ws) => ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] }));
    await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; sock.opened = (sock.opened || 0) + 1; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); snapshot(ws); });
    const zoneError = (words) => sock.ws.send(JSON.stringify({ type: 'zone_event', seq: ++sock.seq, zone: 'kitchen', event: { type: 'error', message: words } }));
    await fx.go(page, '/tracks'); await page.waitForSelector('#main .track'); await until(async () => !!sock.ws); await sleep(300);

    // ---- an error, then a plain message at once
    zoneError('The device refused');
    const err = await until(async () => { const t = await now(page); return t.shown && /The device refused/.test(t.text) ? t : null; });
    check(!!err && err.role === 'alert' && err.live === 'assertive' && /\berror\b/.test(err.kind), `${at}: a zone's error is a toast announced as an alert (${JSON.stringify(err)})`);
    const t0 = Date.now();
    await bookmark(page, 0); await sleep(350);
    const still = await now(page);
    check(still.shown && /The device refused/.test(still.text), `${at}: a message that comes ${Date.now() - t0} ms later does not take the error's place ("${still.text}")`);
    if (width === 1280) await page.screenshot({ path: path.join(SHOTS, 'error-kept-1280.png') });
    const after = await until(async () => { const t = await now(page); return t.shown && ADDED.test(t.text) ? t : null; }, 4000);
    check(!!after && after.role === 'status' && after.live === 'polite' && Date.now() - t0 < 3600, `${at}: it shows once the error has been up 2.5 s, announced as a status again (${after ? `"${after.text}", ${Date.now() - t0} ms after it came` : 'never shown'})`);
    await until(async () => !(await now(page)).shown, 6000);

    // ---- a toast with a button, then a plain message
    await page.click('#toggle');
    const act = await until(async () => { const t = await now(page); return t.shown && t.button ? t : null; });
    check(!!act && /queue is empty/i.test(act.text) && !!act.button, `${at}: Play on an empty queue says so, with a button (${act ? `"${act.text}"` : 'no toast'})`);
    if (act) {
      const t1 = Date.now();
      await bookmark(page, 1); await sleep(900);
      const kept = await now(page);
      check(kept.shown && kept.button === act.button, `${at}: a message that comes ${Date.now() - t1} ms later does not take the button away ("${kept.text}")`);
      const later = await until(async () => { const t = await now(page); return t.shown && ADDED.test(t.text) && !t.button ? t : null; }, 4000);
      check(!!later && Date.now() - t1 < 3600, `${at}: it shows once the button has been up 2.5 s, not only when that toast goes (${later ? `${Date.now() - t1} ms after it came` : `still "${(await now(page)).text}"`})`);
    }
    await until(async () => !(await now(page)).shown, 6000);

    // ---- a dialog open: the toast is over it
    await page.keyboard.press('?');
    const dlg = await until(() => page.evaluate(() => !!document.querySelector('dialog[open]')));
    if (!dlg) { await page.evaluate(() => { const d = document.createElement('dialog'); d.className = 'dialog'; d.innerHTML = '<h3>A dialog</h3><form method="dialog"><button class="btn">Close</button></form>'; document.body.appendChild(d); d.showModal(); }); }
    zoneError('Lost the speaker');
    const inDlg = await until(async () => { const t = await now(page); return t.shown && /Lost the speaker/.test(t.text) ? t : null; });
    const where = await page.evaluate(() => { const t = document.getElementById('toast'); const r = t.getBoundingClientRect(); const d = t.closest('dialog'); return { inDialog: !!d && d.open, modal: !!d && d.matches(':modal'), onScreen: r.width > 40 && r.height > 10 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, bottomHalf: r.top > innerHeight / 2, opacity: getComputedStyle(t).opacity }; });
    check(!!inDlg && where.inDialog && where.modal && where.onScreen && where.bottomHalf, `${at}: with a dialog open, the error's toast is inside the dialog, on screen, where toasts are (${JSON.stringify(where)})`);
    await page.screenshot({ path: path.join(SHOTS, `toast-over-dialog-${width}.png`) });
    await page.keyboard.press('Escape'); await page.evaluate(() => { for (const d of document.querySelectorAll('dialog[open]')) d.close(); });
    await until(async () => page.evaluate(() => { const t = document.getElementById('toast'); return !!t && t.parentElement === document.body; }), 4000);
    const home = await page.evaluate(() => { const t = document.getElementById('toast'); return { there: !!t, inBody: !!t && t.parentElement === document.body, ones: document.querySelectorAll('#toast').length }; });
    check(home.there && home.inBody && home.ones === 1, `${at}: with the dialog closed the toast is back in the page (${JSON.stringify(home)})`);
    zoneError('And again');
    const again = await until(async () => { const t = await now(page); return t.shown && /And again/.test(t.text) ? t : null; });
    check(!!again, `${at}: and the next toast shows`);

    // ---- a message that waits for an answer shows that it does
    const spin = await page.evaluate(() => { const d = document.createElement('div'); d.className = 'toast wait show'; d.textContent = 'Bringing the songs back…'; document.body.appendChild(d); const b = getComputedStyle(d, '::before'); const out = { name: b.animationName, shape: b.borderTopStyle, w: b.width }; d.remove(); return out; });
    check(spin.shape === 'solid' && spin.w === '14px' && (spin.name === 'spin' || spin.name === 'none'), `${at}: a waiting message has a spinner (${JSON.stringify(spin)}; the fixture asks for less motion)`);
    if (width === 1280) {
      // Looking up … on MusicBrainz… and Finding where these songs play… must be 'wait' toasts so they show over errors and clear via toastDone
      const unmatched = { ...fx.track, id: 9, title: 'Unmatched Song', mbid: null, canonical_uri: null, canonical: [] };
      const wfx = await fx.create(browser, 1280, {
        tracks: [unmatched],
        collections: [fx.summary],
        fixtures: { '/playlists': { body: [fx.summary] } },
      });
      try {
        let relCand = null;
        await wfx.page.route(/\/v1\/library\/tracks\/9\/candidates(\?|$)/, async (r) => { await Promise.race([new Promise((res) => { relCand = res; }), sleep(15000)]); return r.fulfill({ json: { suggestions: [] } }); });
        await fx.go(wfx.page, '/tracks'); await wfx.page.waitForSelector('#main .track');
        await wfx.page.click('#main .track [data-act="more"]');
        await wfx.page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Which song is this?' }).click();
        const mbWait = await until(async () => { const t = await now(wfx.page); return t.shown && /Looking up.*MusicBrainz/.test(t.text) ? t : null; }, 4000);
        check(!!mbWait && /\bwait\b/.test(mbWait.kind), `1280px: Looking up … on MusicBrainz… is a wait toast (${JSON.stringify(mbWait)})`);
        if (relCand) relCand();
        await wfx.page.locator('dialog[open]').waitFor({ timeout: 5000 }).catch(() => {});
        await wfx.page.keyboard.press('Escape');
        // Left meanwhile, its words go with the page (MusicBrainz still hasn't answered)
        relCand = null;
        await wfx.page.click('#main .track [data-act="more"]');
        await wfx.page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Which song is this?' }).click();
        const mbAgain = await until(async () => { const t = await now(wfx.page); return t.shown && /Looking up.*MusicBrainz/.test(t.text) ? t : null; }, 4000);
        await wfx.page.click('.nav-item[data-view="settings"]');
        await wfx.page.waitForFunction(() => location.pathname.startsWith('/settings'), null, { timeout: 5000 });
        const mbLeft = await until(async () => { const t = await now(wfx.page); return t.shown && /Looking up/.test(t.text) ? null : 'gone'; }, 3000);
        check(!!mbAgain && !!relCand && mbLeft === 'gone', `1280px: Looking up … goes when the page is left (${JSON.stringify([!!mbAgain, !!relCand, mbLeft])})`);
        if (relCand) relCand();

        let relPf = null;
        await wfx.page.route(/\/v1\/playlists\/c1\/play-from(\?|$)/, async (r) => { await Promise.race([new Promise((res) => { relPf = res; }), sleep(15000)]); return r.fallback(); });
        await fx.go(wfx.page, '/playlists'); await wfx.page.waitForSelector('[data-plplay="c1"]');
        await wfx.page.click('[data-plplay="c1"]');
        const pfWait = await until(async () => { const t = await now(wfx.page); return t.shown && /Finding where these songs play/.test(t.text) ? t : null; }, 4000);
        check(!!pfWait && /\bwait\b/.test(pfWait.kind), `1280px: Finding where these songs play… is a wait toast (${JSON.stringify(pfWait)})`);
        if (relPf) relPf();
        await sleep(100);
        check(!wfx.state.errors.length, `1280px wait-toast page: no page error (${wfx.state.errors.join(' | ') || 'none'})`);
      } finally { await wfx.context.close(); }
    }
    if (width === 390) {
      // ---- phone & narrow compact Now playing: a toast clears .np-top, title/heart, quality, seek, transport, volume, and the bottom dock,
      //      and drops back near the bottom when a sheet opens over the dock
      const npZone = { ...zone, transport: 'playing', queue: [{ id: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock' }], queue_index: 0, now_playing: { item: { id: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 }, index: 0, position_ms: 10000, duration_ms: 240000, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } } };
      const npRects = () => {
        const el = document.getElementById('toast');
        return {
          shown: !!el && el.classList.contains('show'),
          t: el ? el.getBoundingClientRect() : null,
          vh: innerHeight,
          vw: innerWidth,
          controls: [
            ['top', '#nowplaying .np-top'],
            ['title', '#nowplaying .np-titlerow'],
            ['quality', '#nowplaying .np-quality'],
            ['seek', '#nowplaying #npseek'],
            ['transport', '#nowplaying .np-transport'],
            ['mute', '#nowplaying #npmute'],
            ['vol', '#nowplaying #npvol'],
            ['dock', '#nowplaying .np-dock'],
          ].map(([name, q]) => {
            const c = document.querySelector(q);
            if (!c || !c.getClientRects().length) return null;
            const r = c.getBoundingClientRect();
            return { name, top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) };
          }).filter(Boolean),
        };
      };
      const hitsAny = (snap) => {
        const t = { top: Math.round(snap.t.top), bottom: Math.round(snap.t.bottom), left: Math.round(snap.t.left), right: Math.round(snap.t.right) };
        return snap.controls.filter((c) => t.left < c.right && t.right > c.left && t.top < c.bottom && t.bottom > c.top);
      };
      for (const [nw, nh, mobile] of [[360, 640, true], [390, 844, true], [412, 915, true], [680, 844, false]]) {
        const npFx = await fx.create(browser, nw, { mobile, zone: 'kitchen', tracks, fixtures: { '/zones': { body: [npZone] }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: npZone.queue } } });
        try {
          await npFx.page.setViewportSize({ width: nw, height: nh });
          const npSock = { ws: null, seq: 0 };
          await npFx.context.routeWebSocket(/\/v1\/events/, (ws) => {
            npSock.ws = ws;
            ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
            ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [npZone] }));
          });
          await fx.go(npFx.page, '/tracks');
          await npFx.page.waitForSelector('#np');
          await until(async () => !!npSock.ws);
          await npFx.page.click(mobile ? '#np' : '#npart');
          await npFx.page.waitForSelector('#nowplaying:not([hidden]) .np-dock');
          await sleep(300);
          await npFx.page.click('#npfav');
          const npToast = await until(async () => { const t = await now(npFx.page); return t.shown && ADDED.test(t.text) ? t : null; }, 4000);
          const snap = await npFx.page.evaluate(npRects);
          const over = hitsAny(snap);
          if (nw === 390) await npFx.page.screenshot({ path: path.join(SHOTS, 'toast-over-np-dock-390.png') });
          check(!!npToast && snap.shown && snap.t.top >= 8 && snap.t.bottom <= snap.vh - 8 && !over.length && snap.controls.some((c) => c.name === 'vol') && snap.controls.some((c) => c.name === 'dock'),
            `${nw}x${nh} Now playing: toast clears top, title, quality, seek, transport, volume, and dock (${JSON.stringify({ tTop: Math.round(snap.t.top), tBottom: Math.round(snap.t.bottom), over, controls: snap.controls })})`);
          if (nw === 390) {
            await until(async () => !(await now(npFx.page)).shown, 6000);
            await npFx.page.click('.np-dock [data-npsheet="queue"]');
            await npFx.page.waitForSelector('#nowplaying .np-bsheet:not([hidden])');
            await sleep(300);
            npSock.ws.send(JSON.stringify({ type: 'zone_event', seq: ++npSock.seq, zone: 'kitchen', event: { type: 'error', message: 'Sheet check' } }));
            const shToast = await until(async () => { const t = await now(npFx.page); return t.shown && /Sheet check/.test(t.text) ? t : null; }, 4000);
            const shPos = await npFx.page.evaluate(() => {
              const t = document.getElementById('toast').getBoundingClientRect();
              return { tBottom: Math.round(t.bottom), vh: innerHeight };
            });
            check(!!shToast && shPos.vh - shPos.tBottom <= 24, `390px Now playing sheet: toast rests near screen bottom (${JSON.stringify(shPos)})`);
            await npFx.page.click('#npgrab');
            await npFx.page.waitForFunction(() => !document.querySelector('#nowplaying .np-bsheet:not([hidden])'), null, { timeout: 3000 });
            await sleep(100);
            const liftSnap = await npFx.page.evaluate(npRects);
            const liftOver = hitsAny(liftSnap);
            check(liftSnap.shown && !liftOver.length && liftSnap.t.bottom < liftSnap.controls.find((c) => c.name === 'title').top,
              `390px Now playing sheet closed: shown toast lifts clear of controls (${JSON.stringify({ shown: liftSnap.shown, tTop: Math.round(liftSnap.t.top), tBottom: Math.round(liftSnap.t.bottom), liftOver })})`);
            await npFx.page.click('.np-dock [data-npsheet="queue"]');
            await npFx.page.waitForSelector('#nowplaying .np-bsheet:not([hidden])');
            await sleep(100);
            const dropPos = await npFx.page.evaluate(() => {
              const t = document.getElementById('toast').getBoundingClientRect();
              return { tBottom: Math.round(t.bottom), vh: innerHeight, shown: document.getElementById('toast').classList.contains('show') };
            });
            check(dropPos.shown && dropPos.vh - dropPos.tBottom <= 24, `390px Now playing sheet opened: shown toast drops near screen bottom (${JSON.stringify(dropPos)})`);
            // Narrow desktop (680px) compact Now playing lifts a shown toast clear on sheet close
            await npFx.page.setViewportSize({ width: 680, height: 844 });
            await npFx.page.click('#npgrab');
            await npFx.page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop' && !document.querySelector('#nowplaying .np-bsheet:not([hidden])'), null, { timeout: 3000 });
            await sleep(100);
            const tabSnap = await npFx.page.evaluate(npRects);
            const tabOver = hitsAny(tabSnap);
            check(tabSnap.shown && !tabOver.length && tabSnap.t.bottom < tabSnap.controls.find((c) => c.name === 'title').top,
              `680px compact Now playing sheet closed: shown toast lifts clear of controls (${JSON.stringify({ shown: tabSnap.shown, tTop: Math.round(tabSnap.t.top), tBottom: Math.round(tabSnap.t.bottom), tabOver })})`);
            // Short landscape screen (560x320): unscrolled clears every control, and scrolling while a toast is shown keeps it clear of seek, transport, volume, and dock
            await npFx.page.setViewportSize({ width: 560, height: 320 });
            await sleep(150);
            npSock.ws.send(JSON.stringify({ type: 'zone_event', seq: ++npSock.seq, zone: 'kitchen', event: { type: 'error', message: 'Landscape check' } }));
            await until(async () => { const t = await now(npFx.page); return t.shown && /Landscape check/.test(t.text) ? t : null; }, 4000);
            const land0 = await npFx.page.evaluate(npRects);
            const land0Over = hitsAny(land0);
            check(land0.shown && land0.t.top >= 8 && land0.t.bottom <= land0.vh - 8 && !land0Over.length,
              `560x320 unscrolled Now playing: toast clears top, title, quality, seek, transport, volume, and dock (${JSON.stringify({ shown: land0.shown, tTop: Math.round(land0.t.top), tBottom: Math.round(land0.t.bottom), land0Over })})`);
            await npFx.page.evaluate(() => { const pg = document.querySelector('#nowplaying .np2.compact'); if (pg) pg.scrollTop = pg.scrollHeight; });
            await sleep(100);
            const landSnap = await npFx.page.evaluate(npRects);
            const landLow = landSnap.controls.filter((c) => ['seek', 'transport', 'mute', 'vol', 'dock'].includes(c.name));
            const landHit = landLow.filter((c) => landSnap.t.top < c.bottom && landSnap.t.bottom > c.top);
            check(landSnap.shown && landSnap.t.top >= 8 && landSnap.t.bottom <= landSnap.vh - 8 && !landHit.length,
              `560x320 scrolled Now playing: shown toast clears seek, transport, volume, and dock (${JSON.stringify({ shown: landSnap.shown, tTop: Math.round(landSnap.t.top), tBottom: Math.round(landSnap.t.bottom), landHit })})`);
            // Modal dialog opened over 390px Now playing and closed while a toast is shown: toast lifts clear of controls
            await npFx.page.setViewportSize({ width: 390, height: 844 });
            await sleep(150);
            await npFx.page.evaluate(() => { const d = document.createElement('dialog'); d.className = 'dialog'; d.innerHTML = '<h3>Dialog</h3>'; document.body.appendChild(d); d.showModal(); });
            npSock.ws.send(JSON.stringify({ type: 'zone_event', seq: ++npSock.seq, zone: 'kitchen', event: { type: 'error', message: 'Dialog over NP' } }));
            await until(async () => { const t = await now(npFx.page); return t.shown && /Dialog over NP/.test(t.text) ? t : null; }, 4000);
            await npFx.page.evaluate(() => { for (const d of document.querySelectorAll('dialog[open]')) { d.close(); d.remove(); } });
            await until(async () => npFx.page.evaluate(() => {
              const el = document.getElementById('toast');
              return !!el && el.parentElement === document.body && el.classList.contains('show') && !document.querySelector('#nowplaying .np-bsheet:not([hidden])');
            }), 4000);
            const afterDlgSnap = await npFx.page.evaluate(npRects);
            const afterDlgOver = afterDlgSnap.t ? hitsAny(afterDlgSnap) : [];
            check(afterDlgSnap.shown && !!afterDlgSnap.t && !afterDlgOver.length && afterDlgSnap.t.bottom < afterDlgSnap.controls.find((c) => c.name === 'title').top,
              `390px Now playing dialog closed: shown toast lifts clear of controls (${JSON.stringify({ shown: afterDlgSnap.shown, tTop: afterDlgSnap.t ? Math.round(afterDlgSnap.t.top) : null, tBottom: afterDlgSnap.t ? Math.round(afterDlgSnap.t.bottom) : null, afterDlgOver })})`);
          }
          check(!npFx.state.errors.length, `${nw}x${nh} Now playing toast check: no page error (${npFx.state.errors.join(' | ') || 'none'})`);
        } finally { await npFx.context.close(); }
      }
      // Speaker without volume control (hw_volume: null): toast still clears top, title, quality, seek, transport, and dock
      const fixedOutputs = [{ id: 'upnp:kitchen', name: 'kitchen', kind: 'upnp', caps: { hw_volume: null, max_pcm_bits: 24, pcm_rates: [44100] } }];
      const fixedZone = { ...npZone, volume: null };
      const fxNoVol = await fx.create(browser, 390, { mobile: true, zone: 'kitchen', tracks, fixtures: { '/zones': { body: [fixedZone] }, '/outputs': { body: fixedOutputs }, '/zones/kitchen/queue': { body: fixedZone.queue } } });
      try {
        await fxNoVol.page.setViewportSize({ width: 390, height: 844 });
        await fxNoVol.context.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [fixedZone] }));
        });
        await fx.go(fxNoVol.page, '/tracks');
        await fxNoVol.page.waitForSelector('#np');
        await fxNoVol.page.click('#np');
        await fxNoVol.page.waitForSelector('#nowplaying:not([hidden]) .np-dock');
        await sleep(300);
        await fxNoVol.page.click('#npfav');
        const noVolToast = await until(async () => { const t = await now(fxNoVol.page); return t.shown && ADDED.test(t.text) ? t : null; }, 4000);
        const noVolSnap = await fxNoVol.page.evaluate(npRects);
        const noVolOver = hitsAny(noVolSnap);
        check(!!noVolToast && noVolSnap.shown && noVolSnap.t.top >= 8 && noVolSnap.t.bottom <= noVolSnap.vh - 8 && !noVolOver.length && !noVolSnap.controls.some((c) => c.name === 'vol'),
          `390x844 Now playing (no volume): toast clears top, title, quality, seek, transport, and dock (${JSON.stringify({ tTop: Math.round(noVolSnap.t.top), tBottom: Math.round(noVolSnap.t.bottom), noVolOver })})`);
        check(!fxNoVol.state.errors.length, `390x844 Now playing (no volume): no page error (${fxNoVol.state.errors.join(' | ') || 'none'})`);
      } finally { await fxNoVol.context.close(); }
    }
    check(!state.errors.length, `${at}: no page error (${state.errors.join(' | ') || 'none'})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
