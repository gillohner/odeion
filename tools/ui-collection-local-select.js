// Node-only / unidentified songs in a collection (#pllocal) offer Select (and phone long-press)
// just like every other song list: multi-select Play, Queue, Add to collection…, Tag…, and Remove
// (with multi-item Undo restore, atomic failure handling, and focus restoration back to #pllocal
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
const l4 = { ...fx.track, id: 104, title: 'Local Four', canonical_uri: null, mbid: null };
const l5 = { ...fx.track, id: 105, title: 'Local Five', canonical_uri: null, mbid: null };
const lBig = { ...fx.track, id: '__BIG_ID_9007199254740993__', title: 'Local Big', canonical_uri: null, mbid: null };
const LOCAL_MAP = new Map([l1, l2, l3, l4, l5].map((t) => [t.id, t]));
// Independent FNV-1a 64-bit test vectors (no duplicate hashing algorithm in the test).
const LOCAL_HASHES = {
  '': 'cbf29ce484222325',
  '101': '4568b818181c952f',
  '102': '4568b918181c96e2',
  '101,102': '44d4626cca4b0d9e',
  '101,102,103': 'f71ab9e06da56594',
  '101,102,103,104,105': '31490b183b49fe27',
  '102,103,104,105': 'bcd4dc33e84cc883',
  '101,102,101': 'f71abbe06da568fa',
  '101,101': '44d4616cca4b0beb',
  '9007199254740993,102': '511d7f25fd93b14c',
  '9007199254740993': 'b28c40e58db1a4f1',
};
const localListHash = (tracks) => {
  const key = (tracks || []).map((t) => (t.id === '__BIG_ID_9007199254740993__' ? '9007199254740993' : String(t.id))).join(',');
  if (!(key in LOCAL_HASHES)) throw new Error(`Missing fixed FNV-1a vector for local list: ${key}`);
  return LOCAL_HASHES[key];
};

async function openHarness(browser, width, opts = {}) {
  const phone = width < 600;
  const cols = {
    c_local: { name: 'Local Only', items: [], locals: [l1, l2] },
    c_one: { name: 'Single Local', items: [], locals: [l1] },
    c_mix: { name: 'Mixed Homeserver', items: [{ uri: U1, added_at: 1 }], locals: [l1, l2, l3] },
    c_concurrent: { name: 'Concurrent Local', items: [], locals: [l1, l2, l3, l4, l5] },
    c_dups: { name: 'Duplicate Locals', items: [], locals: [l1, l2, l1] },
    c_dup_stale: { name: 'Duplicate Stale', items: [], locals: [l1, l1] },
    c_large: { name: 'Large Unselected Id', items: [], locals: [lBig, l2] },
    c_listener: { name: 'Listener Mix', items: [{ uri: U1, added_at: 1 }], locals: [] },
    c_phone: { name: 'Phone Synced', items: [{ uri: U1, added_at: 1 }, { uri: U1, added_at: 2 }], locals: [] },
    c_target: { name: 'Target Mix', items: [], locals: [] },
  };
  const reqs = { deletes: [], batchDeletes: [], restores: [], adds: [], tags: [], plays: [] };
  let failBatchLocal = false;
  let delayBatchLocalMs = 0;
  const pubkySignedIn = !!opts.pubkySignedIn;
  const listenerRole = !!opts.listener;
  const genuinePhone = !!opts.phoneMode;
  const oldNode = !!opts.oldNode;
  const kitchenZone = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', queue: [], queue_index: 0, queue_version: 1, transport: 'stopped', shuffle: false, repeat: 'off', volume: 50, outputs: [], now_playing: null };

  const { context, page, state } = await fx.create(browser, width, {
    mobile: phone,
    tracks: [tSync, l1, l2, l3, l4, l5],
    zone: 'kitchen',
    fixtures: {
      '/info': {
        body: genuinePhone
          ? {
            name: 'Phone',
            mode: 'phone',
            offline: false,
            collection_undo: true,
            capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'collection-undo'],
            library: { tracks: 6, albums: 1, artists: 2, files: 6, missing_files: 0 },
          }
          : {
            name: 'Fixture node',
            offline: false,
            collection_undo: true,
            ...(oldNode ? {} : { local_batch_remove: true }),
            library: { tracks: 6, albums: 1, artists: 2, files: 6, missing_files: 0 },
          },
      },
      '/me': {
        body: listenerRole
          ? { role: 'listener', key: 'pk_listener', pubky: 'pk_listener', zones: null, can: ['session', 'library', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] }
          : { role: 'owner', key: pubkySignedIn ? 'pk_owner' : null, pubky: pubkySignedIn ? 'pk_owner' : null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] },
      },
      '/me/homeserver': { body: { connected: true, user: 'pk_listener' } },
      '/pubky': { body: { user: listenerRole ? 'pk_listener' : (pubkySignedIn ? 'pk_owner' : null), sync: { running: false } } },
      '/storage': { body: { homeserver: { mode: (pubkySignedIn || listenerRole) ? 'pubky' : 'none' }, saving: { state: 'saved' } } },
      '/zones': { body: [kitchenZone] },
      '/zones/kitchen/queue': { body: [] },
      '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', available: true }] },
      '/tags/suggestions': { body: { mine: [{ label: 'ambient', count: 1 }], following: [], genres: [] } },
      '/library/tracks/101': { body: l1 },
      '/library/tracks/102': { body: l2 },
      '/library/tracks/103': { body: l3 },
      '/library/tracks/104': { body: l4 },
      '/library/tracks/105': { body: l5 },
      '/library/tracks/9007199254740992': { body: { ...lBig, id: 101 } },
      '/library/tracks/9007199254740993': { body: { ...lBig, id: 101 } },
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
      local_list_hash: localListHash(c.locals),
    };
  };

  await context.route(/\/v1\/(playlists|tags|zones\/kitchen\/queue)(?:\/.*)?$/, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    const p = u.pathname.slice(3);
    const m = req.method();
    const json = (body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body).replaceAll('"__BIG_ID_9007199254740993__"', '9007199254740993') });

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
      if (m === 'POST' && sub === 'local/remove') {
        if (oldNode) return json({ error: 'Not found' }, 404);
        const b = JSON.parse(req.postData() || '{}');
        if (listenerRole) return json({ error: 'Only the owner can edit node-only songs' }, 403);
        reqs.batchDeletes.push({ id, body: b });
        if (delayBatchLocalMs > 0) {
          const ms = delayBatchLocalMs;
          delayBatchLocalMs = 0;
          await sleep(ms);
        }
        if (failBatchLocal) {
          failBatchLocal = false;
          return json({ error: 'Local batch delete failed' }, 500);
        }
        const items = Array.isArray(b.items) ? b.items : [];
        if (!items.length) return json({ error: 'Nothing to remove' }, 400);
        if (!b.list_hash || typeof b.list_hash !== 'string') return json({ error: 'missing list_hash' }, 400);
        if (b.list_hash !== localListHash(c.locals)) {
          return json({ error: 'This collection changed elsewhere — review the songs and try again' }, 409);
        }
        const seen = new Set();
        for (const spec of items) {
          if (typeof spec.index !== 'number' || seen.has(spec.index)) return json({ error: 'Duplicate index' }, 400);
          seen.add(spec.index);
          const cur = c.locals[spec.index];
          if (!cur || cur.id !== spec.track_id) {
            return json({ error: 'This collection changed elsewhere — review the songs and try again' }, 409);
          }
        }
        const desc = [...items].sort((a, b2) => b2.index - a.index);
        for (const spec of desc) c.locals.splice(spec.index, 1);
        const remCounts = new Map();
        for (const t of c.locals) remCounts.set(t.id, (remCounts.get(t.id) || 0) + 1);
        const removed = [...items]
          .sort((a, b2) => a.index - b2.index)
          .map((spec) => {
            const t = LOCAL_MAP.get(spec.track_id);
            return { index: spec.index, track_id: spec.track_id, after_copies: remCounts.get(spec.track_id) || 0, title: t ? t.title : 'this song' };
          });
        return json({ ...detailOf(id), removed });
      }
      if (m === 'DELETE' && sub.startsWith('local/')) {
        const idx = Number(sub.slice('local/'.length));
        reqs.deletes.push({ id, idx });
        c.locals.splice(idx, 1);
        return json(detailOf(id));
      }
      if (m === 'POST' && sub === 'items/restore') {
        const b = JSON.parse(req.postData() || '{}');
        reqs.restores.push({ id, body: b });
        let restored = 0;
        let already_present = 0;
        const seenLocal = new Map();
        for (const entry of [...(b.local || [])].sort((a, b2) => a.index - b2.index)) {
          if (entry.after_copies != null) {
            const handled = seenLocal.get(entry.track_id) || 0;
            const cur = c.locals.filter((t) => t.id === entry.track_id).length;
            if (cur > entry.after_copies + handled) {
              already_present += 1;
              seenLocal.set(entry.track_id, handled + 1);
              continue;
            }
          }
          const lt = LOCAL_MAP.get(entry.track_id);
          if (lt) {
            c.locals.splice(Math.min(entry.index, c.locals.length), 0, lt);
            restored += 1;
            seenLocal.set(entry.track_id, (seenLocal.get(entry.track_id) || 0) + 1);
          }
        }
        return json({ ...detailOf(id), restored, already_present, failed: [] });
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
    setFailBatchLocal: (v = true) => { failBatchLocal = v; },
    setDelayBatchLocal: (ms) => { delayBatchLocalMs = ms; },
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

        // 1e. Re-open Select -> Remove both -> atomic POST /local/remove -> focus lands on #plsongs heading -> Undo restores both in order
        await page.click('#pllocal [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        await page.focus('.selbar [data-sel="remove"]');
        const del0 = reqs.deletes.length;
        const batch0 = reqs.batchDeletes.length;
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !document.querySelector('#pllocal') && !document.querySelector('.selbar')), `${at}: removing all local songs hides #pllocal`);
        check(reqs.deletes.length === del0 && reqs.batchDeletes.length === batch0 + 1, `${at}: multi-select Remove uses one POST /local/remove (deletes+=${reqs.deletes.length - del0}, batch+=${reqs.batchDeletes.length - batch0})`);
        const lastBatch = reqs.batchDeletes[reqs.batchDeletes.length - 1] || {};
        const sentPairs = [...(lastBatch.body?.items || [])].sort((a, b) => a.index - b.index);
        check(
          lastBatch.body?.list_hash === localListHash([l1, l2]) && lastBatch.body?.op_id === undefined,
          `${at}: Remove sends list_hash for [l1, l2] without op_id (${JSON.stringify(lastBatch.body)})`,
        );
        check(JSON.stringify(sentPairs) === JSON.stringify([{ index: 0, track_id: 101 }, { index: 1, track_id: 102 }]), `${at}: Remove sends {index, track_id} pairs (${JSON.stringify(sentPairs)})`);
        const focusAfterEmpty = await page.evaluate(() => {
          const a = document.activeElement;
          if (!a || a === document.body || a.id === 'main') return 'lost';
          if (a.matches('#plsongs .section-head h3')) return 'plsongs-heading';
          return `${a.tagName}:${a.id || a.className}`;
        });
        check(focusAfterEmpty === 'plsongs-heading', `${at}: removing all local songs moves focus to #plsongs section heading (${focusAfterEmpty})`);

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

    // 3. Focus transitions (3->2->1->0) and atomic batch error on #pllocal at 360 Android and 1280 desktop
    for (const [width, android] of [[360, true], [1280, false]]) {
      const at = `${width}-focus`;
      const { context, page, state, cols, setFailBatchLocal } = await openHarness(browser, width, { android, pubkySignedIn: true });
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

        // 3b. Atomic server error (500) leaves all 2 songs intact with an error toast and no Undo button
        setFailBatchLocal(true);
        await page.click('#pllocal [data-selstart]');
        await page.click('.selbar [data-sel="all"]');
        await page.click('.selbar [data-sel="remove"]');
        const errToast = await until(() => page.evaluate(() => {
          const t = document.getElementById('toast');
          const b = t && t.querySelector('.toast-act');
          return t && t.classList.contains('show') && /Local batch delete failed/.test(t.textContent)
            ? { text: t.textContent, hasAct: !!(b && b.textContent.trim()) }
            : false;
        }), `${at}: atomic server error toast`);
        check(errToast && !errToast.hasAct && cols.c_mix.locals.length === 2 && (await localTitles(page)).length === 2, `${at}: failed batch remove leaves both songs intact without Undo (${JSON.stringify(errToast)})`);

        // 3c. Remove 1 of 2 -> focus to remaining #pllocal ⋯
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

        // 3d. Also check 2->0 local songs in mixed collection -> focus lands on #plsongs last song ⋯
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

    // 4. Concurrent edit safety (review HIGH), duplicate track IDs + after_copies Undo, and double-press guard
    {
      const { context, page, state, cols, reqs, setDelayBatchLocal } = await openHarness(browser, 1280, { pubkySignedIn: true });
      try {
        // 4a. Select index 1 (l2) & 3 (l4) of [l1,l2,l3,l4,l5], another device deletes l1 -> 409 rejects and preserves [l2,l3,l4,l5]
        await fx.go(page, '/playlist/c_concurrent');
        await until(() => localTitles(page).then((xs) => xs.length === 5), 'concurrent: 5 local songs');
        await page.click('#pllocal [data-selstart]');
        await page.locator('#pllocal .selbox input').nth(1).check();
        await page.locator('#pllocal .selbox input').nth(3).check();
        cols.c_concurrent.locals.shift();
        await page.click('.selbar [data-sel="remove"]');
        const conflictToast = await until(() => page.evaluate(() => {
          const t = document.getElementById('toast');
          const b = t && t.querySelector('.toast-act');
          return t && t.classList.contains('show') && /changed/i.test(t.textContent)
            ? { text: t.textContent, hasAct: !!(b && b.textContent.trim()) }
            : false;
        }), 'concurrent: conflict toast appears');
        check(conflictToast && !conflictToast.hasAct, `concurrent: shows conflict toast without Undo (${JSON.stringify(conflictToast)})`);
        check(JSON.stringify(cols.c_concurrent.locals.map((t) => t.id)) === '[102,103,104,105]', `concurrent: preserves unselected l3 and all server songs (${JSON.stringify(cols.c_concurrent.locals.map((t) => t.id))})`);
        await until(() => localTitles(page).then((xs) => JSON.stringify(xs) === JSON.stringify(['Local Two', 'Local Three', 'Local Four', 'Local Five'])), 'concurrent: UI refreshes to server list');

        // 4b. Duplicate songs [l1, l2, l1]: double-pressing Remove sends only ONE batch request, removes indices 1 & 2, Undo restores copy count 2 of l1
        await fx.go(page, '/playlist/c_dups');
        await until(() => localTitles(page).then((xs) => xs.length === 3), 'dups: 3 local songs');
        await page.click('#pllocal [data-selstart]');
        await page.locator('#pllocal .selbox input').nth(1).check();
        await page.locator('#pllocal .selbox input').nth(2).check();
        setDelayBatchLocal(250);
        const batchBefore = reqs.batchDeletes.length;
        const doubleCheck = await page.evaluate(() => {
          const btn1 = document.querySelector('.selbar [data-sel="remove"]');
          btn1.click();
          const btn2 = document.querySelector('.selbar [data-sel="remove"]');
          const secondDisabled = !!btn2 && btn2.disabled;
          if (btn2) btn2.click();
          return { secondDisabled };
        });
        await until(() => localTitles(page).then((xs) => xs.length === 1), 'dups: removes selected copy & l2');
        await sleep(80);
        check(doubleCheck.secondDisabled && reqs.batchDeletes.length === batchBefore + 1, `dups: live Remove button is disabled during flight and rapid double press sends 1 POST /local/remove (${reqs.batchDeletes.length - batchBefore}, disabled=${doubleCheck.secondDisabled})`);
        check(JSON.stringify(cols.c_dups.locals.map((t) => t.id)) === '[101]', `dups: leaves first Local One (${JSON.stringify(cols.c_dups.locals.map((t) => t.id))})`);
        await until(() => page.evaluate(() => {
          const t = document.getElementById('toast');
          const b = t && t.querySelector('.toast-act');
          return t && t.classList.contains('show') && b && b.textContent.trim() === 'Undo';
        }), 'dups: Undo toast ready');
        const restBefore = reqs.restores.length;
        await page.click('#toast .toast-act');
        await until(() => localTitles(page).then((xs) => xs.length === 3), 'dups: Undo restores both back to 3');
        const restBody = reqs.restores[reqs.restores.length - 1]?.body;
        const dupEntry = (restBody?.local || []).find((x) => x.track_id === 101);
        check(reqs.restores.length === restBefore + 1 && dupEntry && dupEntry.after_copies === 1 && JSON.stringify(cols.c_dups.locals.map((t) => t.id)) === '[101,102,101]', `dups: Undo keeps after_copies=1 and restores exact duplicate order (${JSON.stringify(restBody)})`);

        // 4c. Duplicate list [l1, l1] where another device already deleted one copy -> [l1]:
        //     index 0 is still l1, yet list_hash mismatches so server returns 409, keeps [l1], and UI reloads.
        await fx.go(page, '/playlist/c_dup_stale');
        await until(() => localTitles(page).then((xs) => xs.length === 2), 'dup_stale: 2 local songs');
        await page.click('#pllocal [data-selstart]');
        await page.locator('#pllocal .selbox input').nth(0).check();
        cols.c_dup_stale.locals.pop();
        await page.click('.selbar [data-sel="remove"]');
        const dupStaleToast = await until(() => page.evaluate(() => {
          const t = document.getElementById('toast');
          const b = t && t.querySelector('.toast-act');
          return t && t.classList.contains('show') && /changed/i.test(t.textContent)
            ? { text: t.textContent, hasAct: !!(b && b.textContent.trim()) }
            : false;
        }), 'dup_stale: conflict toast appears');
        check(dupStaleToast && !dupStaleToast.hasAct, `dup_stale: shows conflict toast without Undo (${JSON.stringify(dupStaleToast)})`);
        check(JSON.stringify(cols.c_dup_stale.locals.map((t) => t.id)) === '[101]', `dup_stale: preserves remaining Local One (${JSON.stringify(cols.c_dup_stale.locals.map((t) => t.id))})`);
        await until(() => localTitles(page).then((xs) => JSON.stringify(xs) === JSON.stringify(['Local One'])), 'dup_stale: UI reloads to remaining Local One');
        check(!state.errors.length, 'concurrent/dups: no page errors');
      } finally {
        await context.close();
      }
    }

    // 5. Older node without local_batch_remove capability:
    //    #pllocal Select omits Remove (no fallback to sequential DELETEs), while single-row Remove still works.
    for (const [width, android] of [[360, true], [1280, false]]) {
      const at = `${width}-old-node`;
      const { context, page, state, cols, reqs } = await openHarness(browser, width, { android, oldNode: true });
      try {
        await fx.go(page, '/playlist/c_local');
        await until(() => localTitles(page).then((xs) => xs.length === 2), `${at}: 2 local songs`);
        await page.click('#pllocal [data-selstart]');
        await until(() => page.evaluate(() => !!document.querySelector('.selbar')), `${at}: selbar opens`);
        await page.click('.selbar [data-sel="all"]');
        const acts = await page.evaluate(() => [...document.querySelectorAll('.selbar [data-sel]')].map((b) => b.dataset.sel));
        check(
          !acts.includes('remove') && acts.includes('play') && acts.includes('queue') && acts.includes('playlist') && acts.includes('tag'),
          `${at}: old node omits batch Remove from selection bar (${acts.join(', ')})`,
        );
        await page.click('.selbar [data-sel="cancel"]');
        await until(() => page.evaluate(() => !document.querySelector('.selbar')), `${at}: selbar closes`);

        // Single-row Remove still uses DELETE /local/0
        const del0 = reqs.deletes.length;
        await page.click('#pllocal [data-lrm="0"]');
        await until(() => localTitles(page).then((xs) => xs.length === 1), `${at}: single-row Remove removes 1 song`);
        check(
          reqs.deletes.length === del0 + 1 && reqs.batchDeletes.length === 0 && JSON.stringify(cols.c_local.locals.map((t) => t.id)) === '[102]',
          `${at}: single-row Remove calls DELETE /local/0 without POST /local/remove`,
        );
        check(!state.errors.length, `${at}: no page errors`);
      } finally {
        await context.close();
      }
    }

    // 6. Listener role and genuine phoneMode (/info mode: 'phone')
    {
      const { context, page, state } = await openHarness(browser, 412, { listener: true, pubkySignedIn: true });
      try {
        await fx.go(page, '/playlist/c_listener');
        await until(() => page.evaluate(() => document.querySelectorAll('#plsongs .srow').length === 1), 'listener: synced item renders');
        const hasLocalSec = await page.evaluate(() => !!document.querySelector('#pllocal'));
        check(!hasLocalSec && !state.errors.length, `listener: no #pllocal section and no page errors (hasLocalSec=${hasLocalSec})`);
      } finally {
        await context.close();
      }
    }
    {
      const { context, page, state } = await openHarness(browser, 360, { phoneMode: true, pubkySignedIn: true });
      try {
        await fx.go(page, '/playlist/c_phone');
        await until(() => page.evaluate(() => document.querySelectorAll('#plsongs .srow').length === 2), 'phoneMode: 2 synced songs');
        const hasLocal = await page.evaluate(() => !!document.querySelector('#pllocal'));
        const hasSel = await page.evaluate(() => {
          const b = document.querySelector('#plsongs [data-selstart]');
          return !!b && b.getClientRects().length > 0;
        });
        check(!hasLocal && hasSel && !state.errors.length, `phoneMode: renders synced #plsongs with Select and no #pllocal (hasLocal=${hasLocal}, hasSel=${hasSel})`);
      } finally {
        await context.close();
      }
    }

    // 7. Unselected large track ID (> 2^53, 9007199254740993) with small selected ID (102):
    //    JSON.parse rounds 9007199254740993 to 9007199254740992, so the page MUST echo the node's
    //    opaque local_list_hash unchanged instead of recomputing it from rounded JS Numbers.
    {
      const { context, page, state, cols, reqs } = await openHarness(browser, 1280, { pubkySignedIn: true });
      try {
        await fx.go(page, '/playlist/c_large');
        await until(() => localTitles(page).then((xs) => xs.length === 2), 'large-id: 2 local songs');
        await page.click('#pllocal [data-selstart]');
        await page.locator('#pllocal .selbox input').nth(1).check();
        const batch0 = reqs.batchDeletes.length;
        await page.click('.selbar [data-sel="remove"]');
        await until(() => localTitles(page).then((xs) => JSON.stringify(xs) === JSON.stringify(['Local Big'])), 'large-id: removes selected small ID 102 and leaves unselected 9007199254740993');
        const sent = reqs.batchDeletes[batch0]?.body;
        check(
          sent?.list_hash === LOCAL_HASHES['9007199254740993,102']
            && JSON.stringify(sent?.items) === JSON.stringify([{ index: 1, track_id: 102 }]),
          `large-id: sends opaque local_list_hash unchanged (${JSON.stringify(sent)})`,
        );
        check(cols.c_large.locals.length === 1 && cols.c_large.locals[0].id === '__BIG_ID_9007199254740993__' && !state.errors.length, 'large-id: unselected 9007199254740993 preserved without page errors');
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
