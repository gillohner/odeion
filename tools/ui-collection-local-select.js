// Node-only / unidentified songs in a collection (#pllocal) offer Select (and phone long-press)
// just like every other song list: multi-select Play, Queue, Add to collection…, Tag…, and Remove
// (with multi-item Undo restore, partial-failure handling, and focus restoration back to #pllocal
// or #plsongs), while keeping #pllocal's phone section head unwrapped/unclipped across text zoom.
// At 320, 360 (Android stub, 100%-200% zoom), 412, 768, and 1280 px.
//   node tools/ui-collection-local-select.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-local-select-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, label, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => false);
    if (v) return v;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for: ${label}`);
};

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const setZoom = (page, k) => page.evaluate((k) => {
  let s = document.getElementById('test-text-zoom');
  if (!s) { s = document.createElement('style'); s.id = 'test-text-zoom'; document.head.append(s); }
  s.textContent = `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }`;
}, k);

const U1 = 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000001';
const tSync = { ...fx.track, id: 1, title: 'Synced Song', canonical_uri: U1, mbid: null };
const l1 = { ...fx.track, id: 101, title: 'Local One', canonical_uri: null, mbid: null };
const l2 = { ...fx.track, id: 102, title: 'Local Two', canonical_uri: null, mbid: null };
const l3 = { ...fx.track, id: 103, title: 'Local Three', canonical_uri: null, mbid: null };
const LOCAL_MAP = new Map([l1, l2, l3].map((t) => [t.id, t]));

async function openHarness(browser, width, opts = {}) {
  const phone = width < 600;
  const cols = {
    c_local: { name: 'Local Only', items: [], locals: [l1, l2] },
    c_one: { name: 'Single Local', items: [], locals: [l1] },
    c_mix: { name: 'Mixed Homeserver', items: [{ uri: U1, added_at: 1 }], locals: [l1, l2, l3] },
    c_target: { name: 'Target Mix', items: [], locals: [] },
  };
  const reqs = { deletes: [], restores: [], adds: [], tags: [], plays: [] };
  let failDeleteLocalIndex = null;
  const pubkySignedIn = !!opts.pubkySignedIn;
  const kitchenZone = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', queue: [], queue_index: 0, queue_version: 1, transport: 'stopped', shuffle: false, repeat: 'off', volume: 50, outputs: [], now_playing: null };

  const { context, page, state } = await fx.create(browser, width, {
    mobile: phone,
    tracks: [tSync, l1, l2, l3],
    zone: 'kitchen',
    fixtures: {
      '/info': {
        body: {
          name: 'Fixture node',
          offline: false,
          collection_undo: true,
          library: { tracks: 4, albums: 1, artists: 2, files: 4, missing_files: 0 },
        },
      },
      '/me': { body: { role: 'owner', key: pubkySignedIn ? 'pk_owner' : null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
      '/pubky': { body: { user: pubkySignedIn ? 'pk_owner' : null, sync: { running: false } } },
      '/storage': { body: { homeserver: { mode: pubkySignedIn ? 'pubky' : 'none' }, saving: { state: 'saved' } } },
      '/zones': { body: [kitchenZone] },
      '/zones/kitchen/queue': { body: [] },
      '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', available: true }] },
      '/tags/suggestions': { body: { mine: [{ label: 'ambient', count: 1 }], following: [], genres: [] } },
      '/library/tracks/101': { body: l1 },
      '/library/tracks/102': { body: l2 },
      '/library/tracks/103': { body: l3 },
    },
  });
  await context.routeWebSocket(/\/v1\/events/, (w) => {
    w.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchenZone] }));
  });
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.2.4' }; });

  const detailOf = (id) => {
    const c = cols[id];
    const sum = { ...fx.summary, id, name: c.name, items: c.items.length + c.locals.length, synced: pubkySignedIn };
    return {
      summary: sum,
      playlist: { ...sum, items: c.items },
      tracks: c.items.map(() => tSync),
      entries: c.items.map((it, idx) => ({ index: idx, uri: it.uri, kind: 'track', added_at: it.added_at })),
      local_tracks: c.locals,
    };
  };

  await context.route(/\/v1\/(playlists|tags|zones\/kitchen\/queue)(?:\/.*)?$/, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    const p = u.pathname.slice(3);
    const m = req.method();
    const json = (body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (p === '/playlists' && m === 'GET') {
      return json(Object.keys(cols).map((id) => ({ ...fx.summary, id, name: cols[id].name, items: cols[id].items.length + cols[id].locals.length })));
    }
    const pm = /^\/playlists\/([^/]+)(?:\/(.*))?$/.exec(p);
    if (pm) {
      const id = decodeURIComponent(pm[1]);
      const sub = pm[2] || '';
      const c = cols[id];
      if (!c) return json({ error: 'Collection not found' }, 404);
      if (m === 'GET' && !sub) return json(detailOf(id));
      if (m === 'GET' && sub === 'play-from') {
        return json({
          order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
          own_order: false,
          items: c.items.map((it, idx) => ({ index: idx, uri: it.uri, title: tSync.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
        });
      }
      if (m === 'POST' && sub === 'items') {
        const b = JSON.parse(req.postData() || '{}');
        reqs.adds.push({ id, body: b });
        for (const tid of b.track_ids || []) {
          const lt = LOCAL_MAP.get(tid);
          if (lt) c.locals.push(lt);
        }
        return json(detailOf(id));
      }
      if (m === 'DELETE' && sub.startsWith('local/')) {
        const idx = Number(sub.slice('local/'.length));
        reqs.deletes.push({ id, idx });
        if (failDeleteLocalIndex === idx) {
          failDeleteLocalIndex = null;
          return json({ error: 'Local delete failed' }, 500);
        }
        c.locals.splice(idx, 1);
        return json(detailOf(id));
      }
      if (m === 'POST' && sub === 'items/restore') {
        const b = JSON.parse(req.postData() || '{}');
        reqs.restores.push({ id, body: b });
        for (const entry of [...(b.local || [])].sort((a, b2) => a.index - b2.index)) {
          const lt = LOCAL_MAP.get(entry.track_id);
          if (lt) c.locals.splice(Math.min(entry.index, c.locals.length), 0, lt);
        }
        return json({ ...detailOf(id), restored: (b.local || []).length, already_present: 0, failed: [] });
      }
    }
    if (p === '/tags' && m === 'GET') {
      return json({ tags: [] });
    }
    if (p === '/tags' && m === 'PUT') {
      const b = JSON.parse(req.postData() || '{}');
      reqs.tags.push(b);
      return json({ uri: `track:${b.track_id}`, label: b.label, tagged: true });
    }
    if (p === '/zones/kitchen/queue' && m === 'GET') {
      return json(kitchenZone.queue);
    }
    if (p === '/zones/kitchen/queue' && m === 'POST') {
      const b = JSON.parse(req.postData() || '{}');
      reqs.plays.push(b);
      return json(kitchenZone);
    }
    return r.fallback();
  });

  return {
    context, page, state, cols, reqs,
    setFailDeleteLocal: (idx) => { failDeleteLocalIndex = idx; },
  };
}

const localTitles = (page) => page.evaluate(() => [...document.querySelectorAll('#pllocal .srow .name')].map((e) => e.textContent.trim()));

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. Local-only collection on phone (360 Android, 412) and desktop (1280):
    //    Select is visible with 2+ songs, hidden (.selone) with 1 song; Play, Queue, Add to collection…, Tag…, Remove + Undo work.
    for (const [width, android] of [[360, true], [412, false], [1280, false]]) {
      const at = `${width}${android ? '-android' : ''}`;
      const phone = width < 600;
      const { context, page, state, cols, reqs } = await openHarness(browser, width, { android });
      try {
        // 1a. Single local song keeps .selstart hidden (.selone)
        await fx.go(page, '/playlist/c_one');
        await until(() => page.evaluate(() => !!document.querySelector('#pllocal [data-srow="0"]')), `${at}: single local song renders`);
        const singleSelHidden = await page.evaluate(() => {
          const b = document.querySelector('#pllocal [data-selstart]');
          return !!b && b.classList.contains('selone') && getComputedStyle(b).visibility === 'hidden';
        });
        check(singleSelHidden, `${at}: 1 local song keeps #pllocal Select hidden (.selone)`);

        // 1b. Two local songs show #pllocal Select
        await fx.go(page, '/playlist/c_local');
        await until(() => page.evaluate(() => document.querySelectorAll('#pllocal .srow').length === 2), `${at}: 2 local songs render`);
        const selVisible = await page.evaluate(() => {
          const b = document.querySelector('#pllocal [data-selstart]');
          const r = b ? b.getBoundingClientRect() : null;
          return !!b && !b.classList.contains('selone') && !!r && r.width > 0 && r.height >= (innerWidth < 600 ? 44 : 20);
        });
        check(selVisible, `${at}: 2 local songs show #pllocal Select`);

        // 1c. Phone long-press on #pllocal row opens Select mode and hides [data-lrm] + [data-smore]
        if (phone) {
          await page.evaluate(() => {
            const row = document.querySelector('#pllocal .srow[data-srow="0"]');
            const r = row.getBoundingClientRect();
            const e = new Event('touchstart', { bubbles: true, cancelable: true });
            Object.defineProperty(e, 'touches', { value: [{ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, identifier: 1, target: row }] });
            row.dispatchEvent(e);
          });
          await until(() => page.evaluate(() => !!document.querySelector('#pllocal.selecting') && !!document.querySelector('.selbar')), `${at}: phone long-press enters Select on #pllocal`);
          await page.evaluate(() => {
            const row = document.querySelector('#pllocal .srow[data-srow="0"]');
            const e = new Event('touchend', { bubbles: true, cancelable: true });
            Object.defineProperty(e, 'touches', { value: [] });
            row.dispatchEvent(e);
          });
          await sleep(450);
          const ticked = await page.evaluate(() => !!document.querySelector('#pllocal .srow[data-srow="0"] .selbox input:checked'));
          check(ticked, `${at}: phone long-press ticks the pressed #pllocal row`);
          const hiddenDuringSel = await page.evaluate(() => {
            const lrm = document.querySelector('#pllocal [data-lrm]');
            const sm = document.querySelector('#pllocal [data-smore]');
            return (!lrm || !lrm.getClientRects().length) && (!sm || !sm.getClientRects().length);
          });
          check(hiddenDuringSel, `${at}: #pllocal Select hides row [data-lrm] and [data-smore] on phone`);
          await page.screenshot({ path: path.join(SHOTS, `local-only-selecting-${at}.png`) });
          await page.click('.selbar [data-sel="cancel"]');
          await until(() => page.evaluate(() => !document.querySelector('.selbar')), `${at}: Cancel ends #pllocal Select`);
        }

        // 1d. Select both -> Play, Queue, Add to collection…, Tag…
        await page.click('#pllocal [data-selstart]');
        await until(() => page.evaluate(() => !!document.querySelector('.selbar [data-sel="all"]')), `${at}: selbar opens`);
        await page.click('.selbar [data-sel="all"]');
        check((await page.locator('.selbar .selcount').textContent()).trim() === '2 songs selected', `${at}: All ticks 2 local songs`);

        // Queue
        const plays0 = reqs.plays.length;
        await page.click('.selbar [data-sel="queue"]');
        await until(() => Promise.resolve(reqs.plays.length > plays0), `${at}: Select Queue posts`);
        const qReq = reqs.plays[reqs.plays.length - 1];
        check(qReq && qReq.at === 'end' && qReq.play === false && qReq.replace === false && JSON.stringify(qReq.track_ids) === '[101,102]', `${at}: Queue sends track_ids [101,102] (${JSON.stringify(qReq)})`);
        await until(() => page.evaluate(() => !document.querySelector('.selbar')), `${at}: Queue closes selbar`);

        // Play
        await page.click('#pllocal [data-selstart]');
        await until(() => page.evaluate(() => !!document.querySelector('.selbar [data-sel="all"]')), `${at}: selbar reopens for Play`);
        await page.click('.selbar [data-sel="all"]');
        const plays1 = reqs.plays.length;
        await page.click('.selbar [data-sel="play"]');
        await until(() => Promise.resolve(reqs.plays.length > plays1), `${at}: Select Play posts`);
        const pReq = reqs.plays[reqs.plays.length - 1];
        check(pReq && pReq.at === 'end' && pReq.play === true && pReq.replace === true && JSON.stringify(pReq.track_ids) === '[101,102]', `${at}: Play sends track_ids [101,102] (${JSON.stringify(pReq)})`);
        await until(() => page.evaluate(() => !document.querySelector('.selbar')), `${at}: Play closes selbar`);

        // Re-open Select -> Add to collection…
        await page.click('#pllocal [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        const adds0 = reqs.adds.length;
        await page.click('.selbar [data-sel="playlist"]');
        await until(() => page.evaluate(() => document.querySelectorAll('.picker .list-row').length > 0), `${at}: collection picker opens`);
        await page.locator('.picker .list-row', { hasText: 'Target Mix' }).click();
        await until(() => Promise.resolve(reqs.adds.length > adds0), `${at}: Add to collection posts track_ids`);
        const addReq = reqs.adds[reqs.adds.length - 1];
        check(addReq && addReq.id === 'c_target' && JSON.stringify(addReq.body.track_ids) === '[101,102]', `${at}: Add to collection sends track_ids [101,102] (${JSON.stringify(addReq)})`);

        // Re-open Select -> Tag…
        await page.click('#pllocal [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        const tags0 = reqs.tags.length;
        await page.click('.selbar [data-sel="tag"]');
        await until(() => page.evaluate(() => !!document.querySelector('.tagdialog #tdinput')), `${at}: Tag dialog opens`);
        await page.fill('.tagdialog #tdinput', 'ambient');
        await page.click('.tagdialog #tdadd');
        await until(() => Promise.resolve(reqs.tags.length >= tags0 + 2), `${at}: Tag puts both local track_ids`);
        const taggedIds = reqs.tags.slice(tags0).map((x) => x.track_id).sort((a, b) => a - b);
        check(JSON.stringify(taggedIds) === '[101,102]', `${at}: Tag dialog tags both local track_ids (${JSON.stringify(taggedIds)})`);
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), `${at}: Tag dialog closes`);

        // 1e. Re-open Select -> Remove both -> deletes index 1 then 0 -> focus lands on empty state heading -> Undo restores both in order
        await page.click('#pllocal [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        await page.focus('.selbar [data-sel="remove"]');
        const del0 = reqs.deletes.length;
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('#pllocal') && !document.querySelector('.selbar')), `${at}: removing all local songs hides #pllocal`);
        const delIdx = reqs.deletes.slice(del0).map((d) => d.idx);
        check(JSON.stringify(delIdx) === '[1,0]', `${at}: Remove deletes local indices descending [1,0] (${JSON.stringify(delIdx)})`);
        const focusAfterEmpty = await page.evaluate(() => {
          const a = document.activeElement;
          return a && a !== document.body && a.id !== 'main' ? `${a.tagName}:${a.id || a.closest('#plsongs') ? 'plsongs' : a.className}` : 'lost';
        });
        check(focusAfterEmpty !== 'lost', `${at}: removing all local songs does not lose focus (${focusAfterEmpty})`);

        // Undo restores both in original order
        const tUndo = await until(() => page.evaluate(() => {
          const t = document.getElementById('toast');
          const b = t && t.querySelector('.toast-act');
          return t && t.classList.contains('show') && b && b.textContent.trim() === 'Undo' ? t.textContent : false;
        }), `${at}: Undo toast appears`);
        check(/Removed 2 songs/.test(tUndo), `${at}: Undo toast says Removed 2 songs (${JSON.stringify(tUndo)})`);
        await page.click('#toast .toast-act');
        await until(() => localTitles(page).then((xs) => xs.length === 2), `${at}: Undo restores both local songs`);
        check(JSON.stringify(await localTitles(page)) === JSON.stringify(['Local One', 'Local Two']), `${at}: Undo restores order (${JSON.stringify(await localTitles(page))})`);
        check(cols.c_local.locals.length === 2 && !state.errors.length, `${at}: no page errors`);
      } finally {
        await context.close();
      }
    }

    // 2. Mixed collection with homeserver on (320, 360 @ 100%/150%/200%, 412, 768, 1280):
    //    Check #pllocal section-head layout/wrapping/targets + focus restoration on 3->2->1->0 and partial error.
    for (const [width, zoom] of [[320, 1], [360, 1], [360, 1.5], [360, 2], [412, 1], [768, 1], [1280, 1]]) {
      const at = `${width}-z${Math.round(zoom * 100)}`;
      const phone = width < 600;
      const { context, page, state } = await openHarness(browser, width, { android: width === 360, pubkySignedIn: true });
      try {
        await fx.go(page, '/playlist/c_mix');
        await until(() => page.evaluate(() => document.querySelectorAll('#pllocal .srow').length === 3), `${at}: mixed homeserver collection renders 3 local songs`);
        if (zoom !== 1) { await setZoom(page, zoom); await sleep(200); }
        const geom = await page.evaluate(() => {
          const sec = document.querySelector('#pllocal');
          const head = sec.querySelector('.section-head');
          const h3 = head.querySelector('h3');
          const muted = head.querySelector('h3 + .muted');
          const sel = head.querySelector('[data-selstart]');
          const note = head.nextElementSibling;
          const rH = h3.getBoundingClientRect();
          const rM = muted.getBoundingClientRect();
          const rS = sel.getBoundingClientRect();
          const rN = note.getBoundingClientRect();
          const overlaps = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
          return {
            ov: document.documentElement.scrollWidth - innerWidth,
            selH: Math.round(rS.height),
            selW: Math.round(rS.width),
            selCut: sel.scrollWidth > sel.clientWidth + 1,
            h3Cut: h3.scrollWidth > h3.clientWidth + 1,
            mutedBelowSel: rM.top >= rS.bottom - 1,
            noteBelowMuted: rN.top >= rM.bottom - 1,
            anyOverlap: overlaps(rH, rS) || overlaps(rH, rM) || overlaps(rS, rM) || overlaps(rS, rN),
          };
        });
        check(geom.ov <= 0 && !geom.selCut && !geom.h3Cut && !geom.anyOverlap, `${at}: #pllocal head fits cleanly without overflow/overlap (${JSON.stringify(geom)})`);
        if (phone) {
          check(geom.selH >= 44 && geom.selW >= 44 && geom.mutedBelowSel && geom.noteBelowMuted, `${at}: phone #pllocal Select is >=44px and wraps count & note cleanly below (${JSON.stringify(geom)})`);
        }
        if (width === 360 || width === 768) await page.screenshot({ path: path.join(SHOTS, `mixed-head-${at}.png`) });
        check(!state.errors.length, `${at}: no page errors`);
      } finally {
        await context.close();
      }
    }

    // 3. Focus transitions (3->2->1->0) and partial delete error on #pllocal at 360 Android and 1280 desktop
    for (const [width, android] of [[360, true], [1280, false]]) {
      const at = `${width}-focus`;
      const { context, page, state, setFailDeleteLocal } = await openHarness(browser, width, { android, pubkySignedIn: true });
      try {
        await fx.go(page, '/playlist/c_mix');
        await until(() => page.evaluate(() => document.querySelectorAll('#pllocal .srow').length === 3), `${at}: 3 local songs`);

        // 3a. Remove 1 of 3 -> focus returns to #pllocal [data-selstart]
        await page.click('#pllocal [data-selstart]');
        await page.locator('#pllocal .selbox input').nth(2).check();
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await until(() => localTitles(page).then((xs) => xs.length === 2), `${at}: 3 -> 2 local songs`);
        await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return !!a && a.matches('#pllocal [data-selstart]');
        }), `${at}: focus returns to #pllocal Select`);
        check(await page.evaluate(() => document.activeElement?.matches('#pllocal [data-selstart]')), `${at}: 3->2 keeps focus on #pllocal Select`);

        // 3b. Partial failure when removing 2 remaining (idx 1 succeeds, idx 0 fails)
        setFailDeleteLocal(0);
        await page.click('#pllocal [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        await page.click('.selbar [data-sel="remove"]');
        await until(() => localTitles(page).then((xs) => xs.length === 1), `${at}: partial failure leaves 1 local song`);
        const partToast = await until(() => page.evaluate(() => {
          const t = document.getElementById('toast');
          return t && t.classList.contains('show') && /Removed 1 of 2/.test(t.textContent) ? t.textContent : false;
        }), `${at}: partial error toast`);
        check(/Removed 1 of 2/.test(partToast), `${at}: partial remove toast (${partToast})`);

        // Restore the failed-batch song so we have 2 again, then remove 1 of 2 -> focus to remaining #pllocal ⋯
        await page.click('#toast .toast-act');
        await until(() => localTitles(page).then((xs) => xs.length === 2), `${at}: restored back to 2`);
        await page.click('#pllocal [data-selstart]');
        await page.locator('#pllocal .selbox input').nth(1).check();
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await until(() => localTitles(page).then((xs) => xs.length === 1), `${at}: 2 -> 1 local song`);
        const focusOnRem = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return !!a && !!a.closest('#pllocal') && a.matches('[data-smore]');
        }), `${at}: 2->1 moves focus to remaining #pllocal ⋯`);
        check(focusOnRem, `${at}: 2->1 moves focus to remaining #pllocal song ⋯`);

        // 3c. Also check 2->0 local songs in mixed collection -> focus lands on #plsongs last song ⋯
        await page.click('#toast .toast-act');
        await until(() => localTitles(page).then((xs) => xs.length === 2), `${at}: restored back to 2`);
        await page.click('#pllocal [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        await page.focus('.selbar [data-sel="remove"]');
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('#pllocal')), `${at}: 2 -> 0 removes #pllocal`);
        const focusOnSynced = await until(() => page.evaluate(() => {
          const a = document.activeElement;
          return !!a && !!a.closest('#plsongs') && a.matches('[data-smore]');
        }), `${at}: 2->0 moves focus to #plsongs song ⋯`);
        check(focusOnSynced, `${at}: removing all #pllocal in mixed collection moves focus to #plsongs ⋯`);
        check(!state.errors.length, `${at}: no page errors`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
