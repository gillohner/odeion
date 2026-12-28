// Service library, Home service rows, and service downloads: focus preservation across live
// refreshes, immediate download cancel/start updates, busy-across-redraws cancel guard, stale
// poll guard, and immediate "Starting…" playback feedback for tile plays.
//   node tools/ui-service-library-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'service-library-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t0 > ms) return v; await sleep(40); } };
const IMG = (n) => `https://resources.tidal.com/images/ab12/cd3${n}/640x640.jpg`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const phoneInfo = () => ({
  mode: 'phone',
  capabilities: ['search', 'items', 'sources', 'bookmarks', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'service-downloads'],
  name: 'This phone', api: 'v1', version: '0.2.4', offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 },
  zones: 0, outputs: 0, scanning: false,
});
const nodeInfo = () => ({
  name: 'Fixture node', api: 'v1', version: '0.2.4', offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 },
  zones: 1, outputs: 1, scanning: false,
});

async function setup(browser, w, opts = {}) {
  const phone = w < 600 && !opts.forceNode;
  const r = await fx.create(browser, w, { mobile: w < 600, zone: opts.zone || 'browser' });
  await r.context.addInitScript(() => {
    window.__audioPlays = [];
    const play0 = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { window.__audioPlays.push(this.src); return play0.call(this).catch(() => {}); };
  });
  const zones = [{ id: 'z1', name: 'Kitchen', transport: 'stopped', queue: [] }];
  if (opts.zone === 'z1' || opts.live) {
    await r.context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
    });
  }
  const sim = {
    jobs: [
      { id: 'j1', source: 'tidal', item: 'album:1', title: 'Fixture Album', total: 4, done: 1, failed: 0, state: 'running', current: 'Track 2' },
      { id: 'j2', source: 'tidal', item: 'playlist:p1', title: 'Evening', total: 2, done: 0, failed: 0, state: 'queued', current: '' },
    ],
    delHold: null,
    delFail: false,
    delCount: 0,
    zoneSent: [],
    itemReads: 0,
    itemAnswers: 0,
    offlineReads: 0,
    stalePollHold: null,
    holdNextGet: false,
    stalePollAsked: false,
    stalePollServed: false,
    heldReq: null,
    ownTracks: opts.ownTracks || [],
    svcVer: 1,
    svcGate: null,
    tidalOff: false,
    emptyHomeNew: false,
    itemDelay: 0,
    itemFail: false,
  };
  await r.context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const v = decodeURIComponent(u.pathname.slice(3));
    const json = (b, s = 200) => route.fulfill({ status: s, contentType: 'application/json', body: JSON.stringify(b) });
    if (v === '/info') return json(phone ? phoneInfo() : nodeInfo());
    if (v === '/me') return json({ role: 'owner', key: 'k-focus', zones: [] });
    if (v === '/me/prefs') return json({});
    if (v === '/me/first-steps') return json({ show: false, steps: [] });
    if (v === '/pubky') return json({ user: { key: 'pk1', name: 'Owner' }, sync: { running: false } });
    if (v === '/storage') return json({ homeserver: { mode: 'none' }, saving: { state: 'ok' } });
    if (v === '/node/settings') return json({ contact: 'owner@example.org', discovery: true });
    if (v === '/zones') return json([{ id: 'z1', name: 'Kitchen', transport: 'stopped', queue: [] }]);
    if (v === '/outputs' || v === '/sources' || v === '/presence' || v === '/playlists') return json([]);
    if (v === '/bookmarks' || v === '/favourites') return json({ uris: [], tracks: [], albums: [], artists: [], other: [] });
    if (v === '/library/tracks') return json({ tracks: sim.ownTracks, next: null });
    if (v === '/library/home') return json({ played: [], added: [], forgotten: [] });
    if (v === '/play-order') return json({ order: [], services: [] });
    if (v.startsWith('/zones/z1') && req.method() !== 'GET') { sim.zoneSent.push(`${req.method()} ${v}`); return json({}); }
    if (v === '/offline') { sim.offlineReads++; return json({ offline: false, tracks: [], albums: [], playlists: [], favourites: { track_ids: [] }, bytes: 0 }); }
    if (v === '/sources/downloads' && req.method() === 'GET') {
      if (sim.holdNextGet) {
        sim.holdNextGet = false;
        sim.heldReq = req;
        sim.stalePollAsked = true;
        const snap = sim.jobs.map((j) => ({ ...j }));
        await new Promise((res) => { sim.stalePollHold = res; });
        sim.stalePollServed = true;
        return json(snap);
      }
      const now = sim.jobs.map(({ ending, ...j }) => j);
      for (const j of sim.jobs) if (j.ending && !--j.ending) j.state = 'cancelled';
      return json(now);
    }
    if (v === '/sources/tidal/downloads' && req.method() === 'POST') {
      const b = JSON.parse(req.postData() || '{}');
      const created = { id: 'j4', source: 'tidal', item: b.id, title: 'Fixture Song', total: 1, done: 0, failed: 0, state: 'running', current: 'Fixture Song' };
      sim.jobs.push(created);
      return json(created, 202);
    }
    if (v.startsWith('/sources/downloads/') && req.method() === 'DELETE') {
      sim.delCount++;
      const id = v.slice('/sources/downloads/'.length);
      if (sim.delHold) await new Promise((res) => { sim.delHold.push(res); });
      if (sim.delFail) return json({ error: 'Node busy' }, 500);
      // (as the node and the phone do: a running one ends after the song it is on)
      const j = sim.jobs.find((x) => x.id === id);
      if (j && j.state === 'running') { j.ending = 2; return json({ ok: true }); }
      sim.jobs = sim.jobs.filter((x) => x.id !== id);
      return json({ ok: true });
    }
    if (v.startsWith('/sources/qobuz/')) return json({ error: 'Sign in to Qobuz first' }, 412);
    if (v.startsWith('/sources/tidal/library/')) {
      const kind = v.split('/').pop();
      if (sim.svcGate && sim.svcGate.kind === kind) await sim.svcGate.wait;
      if (sim.tidalOff) return json({ error: 'Sign in to TIDAL first' }, 412);
      if (kind === 'tracks') {
        const items = [{ id: 'track:2', title: 'Fixture Song', creator: 'Band', kind: 'track', duration_ms: 60000, image: IMG(1), uri: 'tidal:track:2' }];
        if (sim.svcVer > 1) items.unshift({ id: 'track:1', title: 'Prepended Song', creator: 'Band', kind: 'track', duration_ms: 55000, image: IMG(2), uri: 'tidal:track:1' });
        if (sim.svcVer === 3) items.pop(); // (the first song is no longer saved)
        return json({ items });
      }
      if (kind === 'albums') {
        const items = [{ id: 'album:1', title: 'Fixture Album', creator: 'Band', year: 2026, kind: 'album', image: IMG(3) }];
        if (sim.svcVer > 1) items.unshift({ id: 'album:0', title: 'Prepended Album', creator: 'Band', year: 2026, kind: 'album', image: IMG(4) });
        return json({ items });
      }
      if (kind === 'artists') return json({ items: [] });
      if (kind === 'playlists') return json({ items: [{ id: 'playlist:p1', title: 'Evening', creator: 'Me', downloads: 2, kind: 'playlist', image: IMG(5) }] });
      if (kind === 'new') {
        if (sim.emptyHomeNew) return json({ items: [] });
        const items = [{ id: 'album:5', title: 'Brand New', creator: 'Band', year: 2026, kind: 'album', image: IMG(6) }];
        if (sim.svcVer > 1) items.unshift({ id: 'album:4', title: 'Prepended New', creator: 'Band', year: 2026, kind: 'album', image: IMG(7) });
        return json({ items });
      }
    }
    if (v === '/sources/tidal/discover') {
      if (sim.svcGate && sim.svcGate.kind === 'discover') await sim.svcGate.wait;
      const items = [{ id: 'track:7', title: 'Near Song', creator: 'Other Band', kind: 'track', duration_ms: 61000, image: IMG(8), uri: 'tidal:track:7', url: 'https://tidal.com/browse/track/7' }];
      const reasons = ['Because you saved “Fixture Song”'];
      if (sim.svcVer > 1) {
        items.unshift({ id: 'track:6', title: 'Prepended Discover', creator: 'Other Band', kind: 'track', duration_ms: 60000, image: IMG(1), uri: 'tidal:track:6', url: 'https://tidal.com/browse/track/6' });
        reasons.unshift('Because you saved “Fresh Song”');
      }
      return json({ source: 'tidal', items, reasons });
    }
    if (v === '/sources/tidal/items/album:5' || v === '/sources/tidal/items/album:1') {
      sim.itemReads++;
      if (sim.itemDelay) await sleep(sim.itemDelay);
      sim.itemAnswers++;
      if (sim.itemFail) return json({ error: 'TIDAL item unavailable' }, 500);
      return json({ source: 'tidal', id: 'album:5', title: 'Brand New', creator: 'Band', image: IMG(6), tracks: [{ title: 'Track 1', duration_ms: 60000, url: 'tidal:track:2', artist: 'Band' }] });
    }
    if (v === '/discover/explore/trending-albums' && phone) {
      return json({ section: 'trending-albums', items: [{ uri: 'https://tidal.com/browse/album/9', page: 'https://tidal.com/browse/album/9', title: 'Trend Album', artist: 'Someone', kind: 'album', image: IMG(6), also_on: [] }] });
    }
    if (v.startsWith('/home/') || v.startsWith('/discover/explore/')) return json({ section: v.split('/').pop(), items: [] });
    if (v.startsWith('/item/album/')) {
      if (sim.itemDelay) await sleep(sim.itemDelay);
      if (sim.itemFail) return json({ error: 'Item page failed' }, 500);
      return json({ kind: 'album', title: 'Trend Album', image: IMG(6), songs: [{ title: 'Album Song', artist: 'Someone', uri: 'tidal:track:3', duration_ms: 61000 }], plays_from: { service: 'tidal', label: 'TIDAL' } });
    }
    if (v.startsWith('/sources/tidal/stream/')) return route.fulfill({ status: 200, contentType: 'audio/flac', body: Buffer.alloc(8) });
    if (v === '/storage/files') return json({ files: [], next: null, total: 0 });
    if (v === '/jobs' || v === '/health') return json([]);
    if (v === '/queue') return json({ items: [] });
    return json({ error: 'Fixture endpoint unavailable' }, 404);
  });
  await r.context.route((u) => u.hostname === 'resources.tidal.com', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  return { ...r, sim, phone };
}

const armGate = (sim, kind) => {
  let rel;
  sim.svcGate = { kind, wait: new Promise((res) => { rel = res; }) };
  return () => { sim.svcGate = null; rel(); };
};

(async () => {
  const browser = await chromium.launch();
  for (const w of [1280, 1024, 768, 360]) {
    const at = `${w}px`;
    const { context, page: p, state, sim, phone } = await setup(browser, w);
    const libPath = phone ? '/downloads' : '/library';
    const homePath = phone ? '/' : '/home';

    // 1. Download cancel busy across redraws, failure focus restore, immediate refresh, stale poll guard, and empty fallback
    await fx.go(p, libPath);
    await p.waitForSelector('[data-svcdlcancel="j1"]', { timeout: 5000 });
    await p.waitForSelector('[data-svclib="tidal"]', { timeout: 5000 });
    await p.screenshot({ path: path.join(SHOTS, `after-library-${w}.png`), fullPage: true });
    await fx.cleanCopy(p);

    // Trigger poll with a newly added job j3 while j1 Cancel is focused (and in-flight DELETE fails)
    sim.delHold = [];
    sim.delFail = true;
    await p.focus('[data-svcdlcancel="j1"]');
    await p.keyboard.press('Enter');
    const heldDel = async () => { if (!(await until(() => sim.delHold && sim.delHold.length === 1))) throw new Error('DELETE of a download not seen'); };
    await heldDel();
    sim.jobs.push({ id: 'j3', source: 'tidal', item: 'album:2', title: 'Third Album', total: 2, done: 0, failed: 0, state: 'queued', current: '' });
    await p.waitForSelector('[data-svcdlcancel="j3"]', { timeout: 6000 });
    const busyRedrawn = await p.evaluate(() => {
      const b = document.querySelector('[data-svcdlcancel="j1"]');
      return !!b && b.getAttribute('aria-disabled') === 'true' && b.getAttribute('aria-busy') === 'true' && b.classList.contains('is-busy') && document.activeElement === b;
    });
    check(busyRedrawn, `${at} svcdl: in-flight Cancel stays busy and focused when another download appears`);
    await p.evaluate(() => document.querySelector('[data-svcdlcancel="j1"]').click());
    await sleep(120);
    const stillBusyAfterDup = await p.evaluate(() => {
      const b = document.querySelector('[data-svcdlcancel="j1"]');
      return b ? { dis: b.getAttribute('aria-disabled'), busy: b.getAttribute('aria-busy'), hasBusy: b.classList.contains('is-busy'), hasSpin: b.classList.contains('is-spinning'), cls: b.className } : null;
    });
    check(sim.delCount === 1 && !!stillBusyAfterDup && stillBusyAfterDup.dis === 'true' && stillBusyAfterDup.busy === 'true' && stillBusyAfterDup.hasBusy && stillBusyAfterDup.hasSpin, `${at} svcdl: clicking redrawn busy Cancel does not send duplicate DELETE or drop busy classes (${sim.delCount}, ${JSON.stringify(stillBusyAfterDup)})`);

    // Resolve failed DELETE -> button re-enables and keeps focus for retry
    // (the refusal can take a while to reach the page: wait for the button, not for a fixed time)
    sim.delHold.forEach((res) => res());
    sim.delHold = null;
    const cancelState = () => p.evaluate(() => {
      const b = document.querySelector('[data-svcdlcancel="j1"]');
      return b ? { dis: b.getAttribute('aria-disabled'), busy: b.getAttribute('aria-busy'), cls: b.className, on: document.activeElement === b } : null;
    });
    const isIdle = (x) => !!x && x.dis === null && x.busy === null && !/is-busy|is-spinning/.test(x.cls);
    await until(async () => isIdle(await cancelState()));
    const afterFail = await cancelState();
    check(isIdle(afterFail) && afterFail.on, `${at} svcdl: failed Cancel clears busy state and keeps focus on j1 for retry (${JSON.stringify(afterFail)})`);

    // Navigate away and back in-app while DELETE is in flight, then fail -> redrawn button clears busy state
    if (w === 1280) {
      sim.delHold = [];
      sim.delFail = true;
      await p.click('[data-svcdlcancel="j1"]');
      await heldDel();
      await p.click('.nav-item[data-view="zones"]');
      await p.waitForFunction(() => location.pathname === '/zones' && !document.querySelector('#svcdl'), null, { timeout: 5000 });
      await p.click('.nav-item[data-view="library"]');
      await p.waitForSelector('[data-svcdlcancel="j1"]', { timeout: 5000 });
      const busyOnReturn = await p.evaluate(() => {
        const b = document.querySelector('[data-svcdlcancel="j1"]');
        return !!b && b.getAttribute('aria-disabled') === 'true' && b.getAttribute('aria-busy') === 'true' && b.classList.contains('is-busy');
      });
      check(busyOnReturn, `${at} svcdl: returning mid-cancel shows Cancel busy on j1`);
      sim.delHold.forEach((res) => res());
      sim.delHold = null;
      await until(async () => isIdle(await cancelState()));
      const afterNavFail = await cancelState();
      check(isIdle(afterNavFail), `${at} svcdl: failed Cancel after leaving and returning clears busy state on redrawn button (${JSON.stringify(afterNavFail)})`);
    }

    // Succeed Cancel on j1 -> removes row immediately (< 400 ms) and moves focus to j2
    sim.delFail = false;
    await p.focus('[data-svcdlcancel="j1"]');
    await p.keyboard.press('Enter');
    const afterOk = await until(() => p.evaluate(() => {
      if (document.querySelector('[data-svcdljob="j1"]')) return null;
      return { hasJ1: false, activeCancel: document.activeElement?.dataset?.svcdlcancel || null };
    }));
    check(!!afterOk && !afterOk.hasJ1 && afterOk.activeCancel === 'j2', `${at} svcdl: Cancel removes row immediately and moves focus to j2 (${JSON.stringify(afterOk)})`);

    // Navigate away and back in-app while DELETE succeeds on j3 (with j2 still queued) -> j3 clears on return immediately
    if (w === 1280) {
      sim.delHold = [];
      await p.click('[data-svcdlcancel="j3"]');
      await heldDel();
      await p.click('.nav-item[data-view="zones"]');
      await p.waitForFunction(() => location.pathname === '/zones' && !document.querySelector('#svcdl'), null, { timeout: 5000 });
      await p.click('.nav-item[data-view="library"]');
      await p.waitForSelector('[data-svcdlcancel="j3"]', { timeout: 5000 });
      sim.delHold.forEach((res) => res());
      sim.delHold = null;
      check(!!(await until(() => p.evaluate(() => !document.querySelector('[data-svcdljob="j3"]')))), `${at} svcdl: succeeded Cancel after leaving and returning refreshes #svcdl immediately`);
      // Re-add j3 for the last-Cancel check below
      sim.jobs.push({ id: 'j3', source: 'tidal', item: 'album:2', title: 'Third Album', total: 2, done: 0, failed: 0, state: 'queued', current: '' });
    }

    // Stale poll started before Cancel of j2 must not resurrect j2
    sim.stalePollAsked = false; sim.stalePollServed = false; sim.heldReq = null;
    sim.holdNextGet = true;
    check(!!(await until(() => sim.stalePollAsked && sim.heldReq)), `${at} svcdl: held poll actually arrived before Cancel`);
    const heldPoll = sim.heldReq;
    await p.focus('[data-svcdlcancel="j2"]');
    await p.keyboard.press('Enter');
    check(!!(await until(() => p.evaluate(() => !document.querySelector('[data-svcdljob="j2"]')))), `${at} svcdl: j2 cleared immediately on Cancel`);
    const heldIn = p.waitForResponse((x) => x.request() === heldPoll, { timeout: 8000 }).then((x) => x.finished()).then(() => true, () => false);
    if (sim.stalePollHold) sim.stalePollHold();
    check(await heldIn && !!(await until(() => sim.stalePollServed)), `${at} svcdl: held stale poll actually answered`);
    await sleep(100);
    check(await p.evaluate(() => !document.querySelector('[data-svcdljob="j2"]')), `${at} svcdl: stale poll does not resurrect cancelled j2`);

    // A held Enter cancels the one it was pressed on, not the next ones the focus goes to
    if (w === 1280 || phone) {
      for (const id of ['j5', 'j6']) sim.jobs.push({ id, source: 'tidal', item: 'album:2', title: `More ${id}`, total: 2, done: 0, failed: 0, state: 'queued', current: '' });
      await p.waitForSelector('[data-svcdlcancel="j6"]', { timeout: 6000 });
      const dels = sim.delCount;
      await p.focus('[data-svcdlcancel="j5"]');
      await p.keyboard.down('Enter');
      const nextOn = await until(() => p.evaluate(() => !document.querySelector('[data-svcdljob="j5"]') && document.activeElement?.dataset?.svcdlcancel));
      for (let i = 0; i < 4; i++) { await p.keyboard.down('Enter'); await sleep(60); }
      await p.keyboard.up('Enter');
      await sleep(200);
      check(nextOn === 'j6' && sim.delCount === dels + 1 && await p.evaluate(() => !!document.querySelector('[data-svcdljob="j6"]')), `${at} svcdl: a held Enter cancels one download (focus ${nextOn}, ${sim.delCount - dels} sent)`);
      await p.keyboard.press('Enter');
      await until(() => p.evaluate(() => !document.querySelector('[data-svcdljob="j6"]')));
      check(sim.delCount === dels + 2, `${at} svcdl: a new press cancels the next one (${sim.delCount - dels} sent)`);
    }

    // Last Cancel (j3) moves focus forward off document.body cleanly (even with #libupload open above on My music)
    if (!phone) {
      await p.evaluate(() => { const u = document.querySelector('#libupload'); if (u) u.hidden = false; });
    }
    await p.focus('[data-svcdlcancel="j3"]');
    await p.keyboard.press('Enter');
    const afterLast = await until(() => p.evaluate(() => {
      if (document.querySelector('#svcdl .list-row')) return null;
      return {
        empty: true,
        tag: document.activeElement?.tagName,
        inMain: !!document.querySelector('#main')?.contains(document.activeElement),
        inUpload: !!document.querySelector('#libupload')?.contains(document.activeElement),
      };
    }));
    check(!!afterLast && afterLast.empty && /^H[1-4]$/.test(afterLast.tag) && afterLast.inMain && !afterLast.inUpload, `${at} svcdl: last Cancel keeps focus in main without jumping backwards (${JSON.stringify(afterLast)})`);

    // Starting a download from Your TIDAL song ⋯ shows #svcdl immediately without waiting 2 s
    await p.click('[data-svclib="tidal"] [data-svckind="tracks"] [data-smore="0"]');
    await p.waitForSelector('[role="menuitem"]', { timeout: 3000 });
    await p.evaluate(() => {
      const m = [...document.querySelectorAll('[role="menuitem"]')].find((x) => /Download to/.test(x.textContent));
      if (m) m.click();
    });
    check(!!(await until(() => p.evaluate(() => !!document.querySelector('#svcdl [data-svcdljob="j4"]')))), `${at} svcdl: starting download from song menu shows #svcdl immediately`);
    if (phone) {
      // Cancelled after a song was saved: the phone keeps that song, so My songs is read again
      sim.jobs = sim.jobs.filter((j) => j.id === 'j4'); Object.assign(sim.jobs[0], { total: 3, done: 1 });
      await p.waitForFunction(() => /1 of 3/.test(document.querySelector('[data-svcdljob="j4"]')?.textContent || ''), null, { timeout: 6000 });
      const reads = sim.offlineReads;
      await p.click('[data-svcdlcancel="j4"]');
      check(!!(await until(() => sim.offlineReads > reads, 9000)), `${at} svcdl: My songs is drawn again after a Cancel that kept songs (${sim.offlineReads - reads} reads)`);

      // When the last download ends while a row's menu is open on My songs, wait until it is closed before redrawing
      sim.jobs = [];
      await p.click('[data-svclib="tidal"] [data-svckind="tracks"] [data-smore="0"]');
      await p.waitForSelector('[role="menuitem"]', { timeout: 3000 });
      await p.evaluate(() => {
        const m = [...document.querySelectorAll('[role="menuitem"]')].find((x) => /Download to/.test(x.textContent));
        if (m) m.click();
      });
      await p.waitForSelector('#svcdl [data-svcdljob="j4"]', { timeout: 3000 });
      await p.click('[data-svclib="tidal"] [data-svckind="tracks"] [data-smore="0"]');
      await p.waitForSelector('.popover.menu:not([hidden])', { timeout: 3000 });
      const readsBeforeDone = sim.offlineReads;
      await p.evaluate(() => { window.__markMenuRow = document.querySelector('[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]'); });
      Object.assign(sim.jobs[0], { state: 'done', done: 1 });
      const sawToast = await until(() => p.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Downloaded/.test(t.textContent))));
      await sleep(400); // (time enough for a redraw that didn't wait)
      const stayedOpen = await p.evaluate(() => !document.querySelector('.popover.menu')?.hidden && !!window.__markMenuRow?.isConnected);
      check(!!sawToast && stayedOpen && sim.offlineReads === readsBeforeDone, `${at} svcdl: My songs waits to redraw while row menu is open (${sawToast}, ${stayedOpen}, ${sim.offlineReads - readsBeforeDone} reads)`);
      await p.screenshot({ path: path.join(SHOTS, `after-svcdl-menu-${w}.png`) });
      await p.keyboard.press('Escape');
      const redrewAfterClose = await until(() => sim.offlineReads > readsBeforeDone);
      check(!!redrewAfterClose, `${at} svcdl: My songs redraws once row menu closes (${sim.offlineReads - readsBeforeDone} reads)`);
    }
    sim.jobs = [];
    await until(() => p.evaluate(() => !document.querySelector('#svcdl .list-row')));

    // 2. loadSvcLib (!same) preserves focus on exact song button ([data-sfav] on desktop/tablet, [data-smore] on phone) and tile even when new items are prepended
    const songSel = phone ? '[data-svclib="tidal"] [data-svckind="tracks"] [data-smore="0"]' : '[data-svclib="tidal"] [data-svckind="tracks"] [data-sfav="0"]';
    sim.svcVer = 2;
    let release = armGate(sim, 'tracks');
    await fx.go(p, '/queue');
    await sleep(80);
    await fx.go(p, libPath);
    await p.waitForSelector(songSel, { timeout: 5000 });
    await p.focus(songSel);
    release();
    await sleep(250);
    const keptSong = await p.evaluate((expectRole) => ({
      np: document.activeElement?.closest('[data-srow]')?.dataset?.np || null,
      roleMatch: document.activeElement?.matches(expectRole) || false,
      count: document.querySelectorAll('[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]').length,
    }), phone ? '[data-smore]' : '[data-sfav]');
    check(keptSong.count === 2 && keptSong.np === 'tidal:track:2' && keptSong.roleMatch, `${at} loadSvcLib(!same): keeps focus on original song control (${JSON.stringify(keptSong)})`);

    // The song the focus is on is gone from the fresh answer: a heading, never another song's Play or heart
    sim.svcVer = 3;
    release = armGate(sim, 'tracks');
    await fx.go(p, '/queue');
    await sleep(80);
    await fx.go(p, libPath);
    const goneSel = `[data-svclib="tidal"] [data-svckind="tracks"] [data-srow][data-np="tidal:track:2"] ${phone ? '[data-smore]' : '[data-sfav]'}`;
    await p.waitForSelector(goneSel, { timeout: 5000 });
    await p.focus(goneSel);
    release();
    await until(() => p.evaluate(() => !document.querySelector('[data-svclib="tidal"] [data-np="tidal:track:2"]')));
    await sleep(100);
    const goneSong = await p.evaluate(() => ({ tag: document.activeElement?.tagName, left: document.querySelectorAll('[data-svclib="tidal"] [data-svckind="tracks"] [data-srow]').length }));
    check(goneSong.left === 1 && /^H[1-4]$/.test(goneSong.tag), `${at} loadSvcLib: the focused song gone, the focus goes to a heading (${JSON.stringify(goneSong)})`);

    sim.svcVer = 1;
    await fx.go(p, '/queue');
    await sleep(80);
    await fx.go(p, libPath);
    await p.waitForSelector('[data-svclib="tidal"] [data-svckind="albums"] [data-tile="0"]', { timeout: 5000 });
    sim.svcVer = 2;
    release = armGate(sim, 'albums');
    await fx.go(p, '/queue');
    await sleep(80);
    await fx.go(p, libPath);
    await p.waitForSelector('[data-svclib="tidal"] [data-svckind="albums"] [data-tile="0"]', { timeout: 5000 });
    await p.focus('[data-svclib="tidal"] [data-svckind="albums"] [data-tile="0"]');
    release();
    await sleep(250);
    const keptTile = await p.evaluate(() => ({
      svcid: document.activeElement?.closest('[data-tile]')?.dataset?.svcid || null,
      count: document.querySelectorAll('[data-svclib="tidal"] [data-svckind="albums"] [data-tile]').length,
    }));
    check(keptTile.count === 2 && keptTile.svcid === 'album:1', `${at} loadSvcLib(!same): keeps focus on original album tile (${JSON.stringify(keptTile)})`);

    // 3. loadSvcHome (!same) keeps focus on exact tile and Discover song row, and falls back when section empties
    sim.svcVer = 1;
    await fx.go(p, homePath);
    await p.waitForSelector('#h-svc-new [data-tile="0"]', { timeout: 5000 });
    await p.screenshot({ path: path.join(SHOTS, `after-home-${w}.png`), fullPage: true });
    await fx.cleanCopy(p);

    sim.svcVer = 2;
    release = armGate(sim, 'new');
    await fx.go(p, '/queue');
    await sleep(80);
    await fx.go(p, homePath);
    await p.waitForSelector('#h-svc-new [data-tile="0"]', { timeout: 5000 });
    await p.focus('#h-svc-new [data-tile="0"]');
    release();
    await sleep(250);
    const keptHomeTile = await p.evaluate(() => ({
      svcid: document.activeElement?.closest('[data-tile]')?.dataset?.svcid || null,
      count: document.querySelectorAll('#h-svc-new [data-tile]').length,
    }));
    check(keptHomeTile.count === 2 && keptHomeTile.svcid === 'tidal:album:5', `${at} loadSvcHome(!same): keeps focus on original Home tile (${JSON.stringify(keptHomeTile)})`);

    const discSel = phone ? '#ex-svc-discover [data-smore="0"]' : '#ex-svc-discover [data-sfav="0"]';
    sim.svcVer = 1;
    await fx.go(p, '/search');
    await p.waitForSelector(discSel, { timeout: 5000 });
    sim.svcVer = 2;
    release = armGate(sim, 'discover');
    await fx.go(p, '/queue');
    await sleep(80);
    await fx.go(p, '/search');
    await p.waitForSelector(discSel, { timeout: 5000 });
    await p.focus(discSel);
    release();
    await sleep(250);
    const keptDiscover = await p.evaluate((expectRole) => ({
      np: document.activeElement?.closest('[data-srow]')?.dataset?.np || null,
      roleMatch: document.activeElement?.matches(expectRole) || false,
      count: document.querySelectorAll('#ex-svc-discover [data-srow]').length,
    }), phone ? '[data-smore]' : '[data-sfav]');
    check(keptDiscover.count === 2 && keptDiscover.np === 'tidal:track:7' && keptDiscover.roleMatch, `${at} loadSvcHome(!same): keeps focus on original Discover control (${JSON.stringify(keptDiscover)})`);

    // Empty #h-svc-new fallback when focused inside it
    sim.emptyHomeNew = true;
    release = armGate(sim, 'new');
    await fx.go(p, '/queue');
    await sleep(80);
    await fx.go(p, homePath);
    await p.waitForSelector('#h-svc-new [data-tile="0"]', { timeout: 5000 });
    await p.focus('#h-svc-new [data-tile="0"]');
    release();
    await sleep(250);
    const emptyFallback = await p.evaluate(() => ({
      hidden: !!document.querySelector('#h-svc-new')?.hidden,
      tag: document.activeElement?.tagName,
      inMain: !!document.querySelector('#main')?.contains(document.activeElement),
    }));
    check(emptyFallback.hidden && emptyFallback.tag !== 'BODY' && emptyFallback.inMain, `${at} loadSvcHome(empty): moves focus off vanished section (${JSON.stringify(emptyFallback)})`);
    sim.emptyHomeNew = false;

    // 4. playSvcItem immediate Starting feedback & cleanup on failure
    sim.svcVer = 1;
    sim.itemDelay = 500;
    sim.itemFail = true;
    await fx.go(p, homePath);
    await p.waitForSelector('#h-svc-new [data-tileplay="0"]', { timeout: 5000 });
    await p.click('#h-svc-new [data-tileplay="0"]');
    const startingBar = await until(() => p.evaluate(() => {
      const t = document.querySelector('.np-title')?.textContent || '';
      const spin = document.querySelector('#h-svc-new [data-tileplay="0"]')?.classList.contains('starting') || false;
      return /Starting/.test(t) && spin ? { text: t, spin } : null;
    }));
    check(!!startingBar && /Starting/.test(startingBar.text) && startingBar.spin, `${at} playSvcItem: shows Starting immediately on tile play (${JSON.stringify(startingBar)})`);
    const clearedBar = await until(() => p.evaluate(() => {
      const t = document.querySelector('.np-title')?.textContent || '';
      const spin = document.querySelector('#h-svc-new [data-tileplay="0"]')?.classList.contains('starting') || false;
      return !/Starting/.test(t) && !spin ? { text: t, spin } : null;
    }));
    check(!!clearedBar && !/Starting/.test(clearedBar.text) && !clearedBar.spin, `${at} playSvcItem: clears Starting on item fetch failure (${JSON.stringify(clearedBar)})`);

    if (phone) {
      await fx.go(p, '/search');
      await p.waitForSelector('#ex-trending-albums [data-tileplay="0"]', { timeout: 5000 });
      await p.click('#ex-trending-albums [data-tileplay="0"]');
      const phoneStarting = await until(() => p.evaluate(() => /Starting/.test(document.querySelector('.np-title')?.textContent || '')));
      check(!!phoneStarting, `${at} playItemPage: shows Starting immediately on trending album tile play`);
      const phoneCleared = await until(() => p.evaluate(() => !/Starting/.test(document.querySelector('.np-title')?.textContent || '')));
      check(!!phoneCleared, `${at} playItemPage: clears Starting on failure`);

      // Node zone on phone-width node client: playSvcItem holds zone turn and shows "Starting on Kitchen…" immediately
      const nz = await setup(browser, w, { zone: 'z1', forceNode: true });
      nz.sim.itemDelay = 500;
      nz.sim.itemFail = true;
      await fx.go(nz.page, '/home');
      await nz.page.waitForSelector('#h-svc-new [data-tileplay="0"]', { timeout: 5000 });
      await nz.page.click('#h-svc-new [data-tileplay="0"]');
      const svcZoneStart = await until(() => nz.page.evaluate(() => {
        const t = document.querySelector('.np-title')?.textContent || '';
        return /Starting on Kitchen/.test(t) ? t : null;
      }));
      check(!!svcZoneStart && /Starting on Kitchen/.test(svcZoneStart), `${at} playSvcItem(node zone): shows Starting on Kitchen immediately (${svcZoneStart})`);
      const svcZoneClear = await until(() => nz.page.evaluate(() => !/Starting/.test(document.querySelector('.np-title')?.textContent || '')));
      check(!!svcZoneClear, `${at} playSvcItem(node zone): clears Starting on failure`);
      check(!nz.state.errors.length, `${at} node zone: no page errors (${nz.state.errors.join(' | ')})`);
      await nz.context.close();
    }

    // 5. shuffleAllMine shows timeout error rather than "Nothing to shuffle yet" when 12s readWait aborts,
    //    and still shuffles & plays own songs while a service is slow
    if (w === 1280) {
      const relShuf = armGate(sim, 'tracks');
      await p.evaluate(() => {
        const orig = window.setTimeout;
        window.__restoreTimeout = () => { window.setTimeout = orig; };
        window.setTimeout = (fn, ms, ...rest) => orig(fn, ms === 12000 ? 200 : ms, ...rest);
      });
      await p.click('#hshufmine');
      const shufMsg = await until(() => p.evaluate(() => {
        const txt = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
        return /did not load/.test(txt) ? txt : null;
      }));
      await p.evaluate(() => { if (window.__restoreTimeout) window.__restoreTimeout(); });
      check(!!shufMsg && /did not load/.test(shufMsg) && !/Nothing to shuffle yet/.test(shufMsg), `${at} shuffleAllMine: a service that is too slow is said, not "nothing to shuffle" (${shufMsg})`);
      relShuf();

      const ownShuf = await setup(browser, w, { ownTracks: [{ id: 1, title: 'Own Song', artists: [{ name: 'Local Band' }], album: { id: 1, title: 'Own Album' }, duration_ms: 60000 }] });
      const relOwn = armGate(ownShuf.sim, 'tracks');
      await fx.go(ownShuf.page, '/home');
      await ownShuf.page.waitForSelector('#hshufmine', { timeout: 5000 });
      await ownShuf.page.evaluate(() => {
        const orig = window.setTimeout;
        window.__restoreTimeout = () => { window.setTimeout = orig; };
        window.setTimeout = (fn, ms, ...rest) => orig(fn, ms === 12000 ? 200 : ms, ...rest);
      });
      await ownShuf.page.click('#hshufmine');
      const ownPlayed = await until(() => ownShuf.page.evaluate(() => window.__audioPlays.find((u) => /\/v1\/library\/tracks\/1\/file/.test(u))));
      await ownShuf.page.evaluate(() => { if (window.__restoreTimeout) window.__restoreTimeout(); });
      check(!!ownPlayed, `${at} shuffleAllMine: shuffles and plays own songs while a service is slow (${ownPlayed})`);
      relOwn();
      await ownShuf.context.close();
    }

    if (w === 1280) {
      // Pressed on This browser, then Kitchen picked while the songs are read: plays in This browser and leaves Kitchen's queue alone
      const hz = await setup(browser, w, { live: true });
      hz.sim.itemDelay = 2500;
      await fx.go(hz.page, homePath);
      await hz.page.waitForSelector('#h-svc-new [data-tileplay="0"]', { timeout: 5000 });
      await hz.page.click('#h-svc-new [data-tileplay="0"]');
      const readAsked = await until(() => hz.sim.itemReads > 0);
      await hz.page.click('#zonebtn');
      await hz.page.click('#zonepop [data-zone="z1"]');
      const onKitchen = await until(() => hz.page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Kitchen'), 1500);
      const inTime = hz.sim.itemAnswers === 0;
      await until(() => hz.sim.itemAnswers > 0);
      const playedHere = await until(() => hz.page.evaluate(() => window.__audioPlays.find((u) => /\/v1\/sources\/tidal\/stream\/2/.test(u))));
      check(readAsked && onKitchen && inTime && !!playedHere && !hz.sim.zoneSent.length, `${at} playSvcItem: a play meant for This browser plays in This browser and is not sent to Kitchen (${readAsked}, ${onKitchen}, ${inTime}, ${playedHere}, ${hz.sim.zoneSent.join(', ')})`);
      await hz.context.close();

      // playSvcItem & shuffleAllMine: an older slow empty answer after a newer Play on This browser
      // must not show its "Nothing in …" / "Nothing to shuffle yet" error toast over the newer playback
      {
        const st = await setup(browser, w);
        let relEmpty = () => {};
        let onEmptyAsked = () => {};
        const emptyGate = new Promise((res) => { relEmpty = res; });
        const emptyAsked = new Promise((res) => { onEmptyAsked = res; });
        await st.page.route(/\/v1\/sources\/tidal\/items\/album(?::|%3A)5/, async (r) => {
          onEmptyAsked();
          await emptyGate;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ source: 'tidal', id: 'album:5', title: 'Empty Album', tracks: [] }) });
        });
        await fx.go(st.page, '/search');
        await st.page.waitForSelector('#ex-svc-new [data-tileplay="0"]', { timeout: 5000 });
        await st.page.waitForSelector('#ex-svc-discover [data-splay="0"]', { timeout: 5000 });
        await st.page.click('#ex-svc-new [data-tileplay="0"]');
        await Promise.race([emptyAsked, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for album:5')), 10000))]);
        await st.page.click('#ex-svc-discover [data-splay="0"]');
        const playedSong = await until(() => st.page.evaluate(() => window.__audioPlays.find((u) => /\/v1\/sources\/tidal\/stream\//.test(u))));
        await st.page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
        await fx.landed(st.page, /\/sources\/tidal\/items\/album(:|%3A)5$/, relEmpty);
        const toastMsg = await st.page.evaluate(() => document.querySelector('#toast')?.textContent?.trim() || '');
        check(!!playedSong && !/Nothing in/.test(toastMsg), `${at} playSvcItem stale empty item: does not toast over newer Play (toast=${JSON.stringify(toastMsg)})`);
        await st.context.close();
      }
      {
        const sh = await setup(browser, w);
        let relTracks = () => {};
        const tracksGate = new Promise((res) => { relTracks = res; });
        let onTracksAsked = () => {}; const tracksAsked = new Promise((res) => { onTracksAsked = res; });
        await sh.page.route((u) => u.pathname === '/v1/sources/tidal/library/tracks' && u.searchParams.get('limit') === '50', async (r) => {
          onTracksAsked();
          await tracksGate;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) });
        });
        await fx.go(sh.page, homePath);
        await sh.page.waitForSelector('#hshufmine', { timeout: 5000 });
        await sh.page.waitForSelector('#h-svc-new [data-tileplay="0"]', { timeout: 5000 });
        await sh.page.click('#hshufmine');
        await Promise.race([tracksAsked, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for the saved songs')), 10000))]);
        await sh.page.click('#h-svc-new [data-tileplay="0"]');
        const playedSong = await until(() => sh.page.evaluate(() => window.__audioPlays.find((u) => /\/v1\/sources\/tidal\/stream\//.test(u))));
        await sh.page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
        await fx.landed(sh.page, /\/sources\/tidal\/library\/tracks$/, relTracks);
        const toastMsg = await sh.page.evaluate(() => document.querySelector('#toast')?.textContent?.trim() || '');
        check(!!playedSong && !/Nothing to shuffle|did not load/.test(toastMsg), `${at} shuffleAllMine stale empty: does not toast over newer Play (toast=${JSON.stringify(toastMsg)})`);
        await sh.context.close();
      }
      // Import pressed right as a scan's end refreshes Spotify/SoundCloud/TIDAL playlists must open
      // the dialog even while the service's list is temporarily reloading ([data-loading]), and
      // closing the service while /play-order is in flight still cancels cleanly, also while its list
      // is loading, and so does leaving the page, also when the same page is open again by then.
      for (const svc of [
        { id: 'spotify', name: 'Spotify', btnAttr: 'data-spl', plId: 'sp1', plName: 'Road Trip' },
        { id: 'soundcloud', name: 'SoundCloud', btnAttr: 'data-scpl', plId: 'sc1', plName: 'Late Set' },
        { id: 'tidal', name: 'TIDAL', btnAttr: 'data-tpl', plId: 'tp1', plName: 'Night Drive' },
        { id: 'soundcloud', name: 'SoundCloud', btnAttr: 'data-scpl', plId: 'sc1', plName: 'Late Set', then: 'closed' },
        { id: 'spotify', name: 'Spotify', btnAttr: 'data-spl', plId: 'sp1', plName: 'Road Trip', then: 'left and opened again' },
        { id: 'tidal', name: 'TIDAL', btnAttr: 'data-tpl', plId: 'tp1', plName: 'Night Drive', then: 'failed' },
        { id: 'spotify', name: 'Spotify', btnAttr: 'data-spl', plId: 'sp1', plName: 'Road Trip', then: 'failed' },
        { id: 'soundcloud', name: 'SoundCloud', btnAttr: 'data-scpl', plId: 'sc1', plName: 'Late Set', then: 'failed' },
        { id: 'spotify', name: 'Spotify', btnAttr: 'data-spl', plId: 'sp1', plName: 'Road Trip', then: 'goneWithDeviceFail' },
        { id: 'spotify', name: 'Spotify', btnAttr: 'data-spl', plId: 'sp1', plName: 'Road Trip', then: 'signedOut' },
        { id: 'spotify', name: 'Spotify', btnAttr: 'data-spl', plId: 'sp1', plName: 'Road Trip', then: 'disabled' },
        { id: 'tidal', name: 'TIDAL', btnAttr: 'data-tpl', plId: 'tp1', plName: 'Night Drive', then: 'signedOut' },
        { id: 'soundcloud', name: 'SoundCloud', btnAttr: 'data-scpl', plId: 'sc1', plName: 'Late Set', then: 'signedOut' },
      ]) {
        const im = await setup(browser, w, { live: true });
        let relOrder = null; let onOrderAsked = null; let holdOrder = false; let heldOrder = null;
        const orderGate = new Promise((res) => { relOrder = res; });
        const orderAsked = new Promise((res) => { onOrderAsked = res; });
        let relPlaylists = null; let holdPlaylists = false; let failPlaylists = false; let plCalls = 0;
        let onPlAsked = null; const plAsked = new Promise((res) => { onPlAsked = res; });
        let importedCount = 0;
        let scanning = true;
        let signedInNow = true;
        let enabledNow = true;
        let failSourcesNow = false;
        await im.context.addInitScript(() => {
          const orig = window.setTimeout;
          window.setTimeout = (fn, ms, ...rest) => orig(fn, ms === 2000 ? 150 : ms === 3000 ? 30000 : ms, ...rest); // (3 s: the question no longer waits for the play order)
        });
        await im.page.route(/\/v1\/info$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...nodeInfo(), scanning }) }));
        await im.page.route(/\/v1\/sources$/, (r) => (failSourcesNow
          ? r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Sources unavailable' }) })
          : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: svc.id, name: svc.name, enabled: enabledNow, healthy: signedInNow, status: signedInNow ? 'signed in' : 'not signed in', features: ['search'] }]) })));
        await im.page.route(/\/v1\/sources\/apps$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
        if (svc.id === 'spotify') {
          await im.page.route(/\/v1\/sources\/spotify\/signin$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ source: 'spotify', ways: [], details: { status: { signed_in: signedInNow } } }) }));
          await im.page.route(/\/v1\/sources\/spotify\/status$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ signed_in: signedInNow }) }));
          await im.page.route(/\/v1\/sources\/spotify\/collection$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) }));
          await im.page.route(/\/v1\/sources\/spotify\/devices$/, (r) => r.fulfill(svc.then === 'goneWithDeviceFail' ? { status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Device error' }) } : { status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
          await im.page.route(/\/v1\/sources\/spotify\/unofficial$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) }));
          await im.page.route(/\/v1\/sources\/spotify\/playlists$/, async (r) => {
            plCalls++;
            if (holdPlaylists) { onPlAsked(); await Promise.race([new Promise((res) => { relPlaylists = res; }), sleep(15000)]); }
            if (failPlaylists) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Service down' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(svc.then === 'goneWithDeviceFail' && plCalls > 1 ? [] : [{ id: svc.plId, name: svc.plName, items: 4 }]) });
          });
        } else if (svc.id === 'soundcloud') {
          await im.page.route(/\/v1\/sources\/soundcloud\/unofficial$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) }));
          await im.page.route(/\/v1\/sources\/soundcloud\/likes$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tracks: [], playlists: [] }) }));
          await im.page.route(/\/v1\/sources\/soundcloud\/playlists$/, async (r) => {
            if (holdPlaylists) { onPlAsked(); await Promise.race([new Promise((res) => { relPlaylists = res; }), sleep(15000)]); }
            if (failPlaylists) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Service down' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: svc.plId, name: svc.plName, items: 4 }]) });
          });
        } else {
          await im.page.route(/\/v1\/sources\/tidal\/signin$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ source: 'tidal', ways: [], details: { status: { signed_in: signedInNow } } }) }));
          await im.page.route(/\/v1\/sources\/tidal\/collection$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ albums: [], tracks: [] }) }));
          await im.page.route(/\/v1\/sources\/tidal\/playlists$/, async (r) => {
            if (holdPlaylists) { onPlAsked(); await Promise.race([new Promise((res) => { relPlaylists = res; }), sleep(15000)]); }
            if (failPlaylists) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Service down' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: svc.plId, name: svc.plName, items: 4 }]) });
          });
        }
        await im.page.route(/\/v1\/play-order$/, async (r) => {
          if (holdOrder) { heldOrder = r.request(); onOrderAsked(); await Promise.race([orderGate, sleep(15000)]); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ order: ['library', svc.id], services: [] }) });
        });
        await im.page.route(new RegExp(`/v1/sources/${svc.id}/playlists/${svc.plId}/import`), (r) => {
          importedCount++;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ playlist: { summary: { id: 'c1', name: svc.plName, items: 4 } }, imported: 4, kept: 0, skipped: 0 }) });
        });
        await fx.go(im.page, `/settings/services?source=${svc.id}`);
        const sel = `[${svc.btnAttr}="${svc.plId}"]`;
        await im.page.waitForSelector(sel, { timeout: 5000 });
        await im.page.focus(sel);
        holdOrder = true;
        holdPlaylists = true;
        await im.page.click(sel);
        await Promise.race([orderAsked, new Promise((_, rej) => setTimeout(() => rej(new Error(`${svc.id}: play-order timed out`)), 5000))]);
        // Simulate scan-end redraw while /play-order is in flight, leaving the service in [data-loading]
        holdOrder = false;
        // (TIDAL keeps its last list in this browser and shows it at once: without it, it loads as the others do)
        await im.page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('pm.srcmine.')) localStorage.removeItem(k); });
        const orderIn = async () => { const a = await heldOrder.response(); if (a) await a.finished(); return !!a; };
        if (svc.then === 'signedOut' || svc.then === 'disabled') {
          if (svc.then === 'signedOut') signedInNow = false; else enabledNow = false;
          holdPlaylists = false;
          await im.page.evaluate(() => { const t = document.querySelector('#toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
          scanning = false;
          const outDrawn = await until(() => im.page.evaluate((id) => {
            const d = document.querySelector(`details[data-svc="${id}"][open]`);
            return !!d && !d.querySelector('#spotmine, #scmine, #tidalpls') && !!d.querySelector('.svc-body > div');
          }, svc.id));
          relOrder();
          const cameOut = await orderIn();
          await sleep(150);
          const outToast = await until(() => im.page.evaluate(() => (document.querySelector('#toast')?.classList.contains('show') ? document.querySelector('#toast').textContent.trim() : '')), 1500) || '';
          const wantToast = svc.then === 'disabled' ? `Turn ${svc.name} back on to import this playlist.` : `Sign in to ${svc.name} again to import this playlist.`;
          check(!!outDrawn && cameOut && !(await im.page.$('dialog[open]')) && outToast === wantToast, `${at} importPlaylist (${svc.id} ${svc.then} during play-order): says ${svc.then === 'disabled' ? 'turn back on' : 'sign in again'} (${JSON.stringify(outToast)})`);
          await im.context.close(); continue;
        }
        scanning = false;
        await Promise.race([plAsked, new Promise((_, rej) => setTimeout(() => rej(new Error(`${svc.id}: playlists reload timed out`)), 5000))]);
        const gap = await until(() => im.page.evaluate((s) => !document.querySelector(s) && !!document.querySelector('#srcmine [data-loading]'), sel));
        // (Import's own question for the play order answered, not another one's: what the page does then, it has done)
        if (svc.then === 'failed') {
          failPlaylists = true;
          holdPlaylists = false;
          if (relPlaylists) relPlaylists();
          await until(() => im.page.evaluate((id) => !document.querySelector('#srcmine [data-loading]') && !!(id === 'tidal' ? document.querySelector('#tidalpls [data-tretry]') : document.querySelector('#srcmine [data-failed] [data-retry]')), svc.id));
          relOrder();
          const cameFail = await orderIn();
          const errToast = await until(() => im.page.evaluate(() => { const t = document.querySelector('#toast'); return !!t && t.classList.contains('show') && t.classList.contains('error') ? t.textContent.trim() : ''; }));
          const retrySel = svc.id === 'tidal' ? '#tidalpls [data-tretry]' : `#${svc.id === 'spotify' ? 'spretry' : 'scmineretry'}`;
          const retryFocused = await im.page.evaluate((s) => document.activeElement?.matches?.(s), retrySel);
          // Try again whose answer takes longer than the page itself holds a focus for the redraw (6 s, keepPlace): it fails
          // again: the new Try again has the focus; it comes in: the list's box has it
          let again = null; let loadedOn = null;
          if (svc.id !== 'tidal') {
            const box = svc.id === 'spotify' ? '#spotmine' : '#scmine';
            const press = async () => {
              relPlaylists = null; holdPlaylists = true;
              await im.page.keyboard.press('Enter');
              const asked = !!(await until(() => relPlaylists)) && !!(await until(() => im.page.evaluate((b) => !!document.querySelector(`${b} [data-loading]`), box)));
              holdPlaylists = false;
              return asked;
            };
            const answered = async () => { if (relPlaylists) relPlaylists(); return !!(await until(() => im.page.evaluate((b) => !!document.querySelector(b) && !document.querySelector(`${b} [data-loading]`), box))); };
            const slow = await press();
            // (the page's own timer, set after the hold's: the hold has ended when it fires)
            await im.page.evaluate(() => new Promise((r) => setTimeout(r, 6100)));
            const nowhere = await im.page.evaluate(() => document.activeElement === document.body);
            const drawn = await answered();
            again = { slow, nowhere, drawn, on: await until(() => im.page.evaluate((s) => !!document.activeElement?.matches(s), retrySel), 1500) };
            failPlaylists = false;
            const asked = await press();
            loadedOn = { asked, drawn: await answered(), on: await until(() => im.page.evaluate((b) => !!document.activeElement?.matches(b), box), 1500), list: !!(await im.page.$(sel)) };
          }
          check(!!gap && cameFail && !(await im.page.$('dialog[open]')) && /Couldn’t load|Service down|try again|SoundCloud likes:|Spotify library:/i.test(errToast) && retryFocused, `${at} importPlaylist (${svc.id}): failed list reload before question opens says why (${JSON.stringify(errToast)}, retryFocused=${retryFocused})`);
          if (again) check(Object.values(again).every(Boolean), `${at} importPlaylist (${svc.id}): Try again that fails again after 6 s leaves the focus on the new Try again (${JSON.stringify(again)})`);
          if (loadedOn) check(Object.values(loadedOn).every(Boolean), `${at} importPlaylist (${svc.id}): Try again that brings the list leaves the focus on its box (${JSON.stringify(loadedOn)})`);
          await im.context.close(); continue;
        }
        if (svc.then === 'goneWithDeviceFail') {
          holdPlaylists = false;
          if (relPlaylists) relPlaylists();
          await until(() => im.page.evaluate(() => !document.querySelector('#srcmine [data-loading]') && !!document.querySelector('#spdevretry')));
          relOrder();
          const cameGone = await orderIn();
          const goneToast = await until(() => im.page.evaluate(() => { const t = document.querySelector('#toast'); return !!t && t.classList.contains('show') ? t.textContent.trim() : ''; }));
          const devFocused = await im.page.evaluate(() => document.activeElement?.id === 'spdevretry');
          const sumFocused = await im.page.evaluate(() => document.activeElement?.matches?.('details[data-svc="spotify"] > summary'));
          check(!!gap && cameGone && !(await im.page.$('dialog[open]')) && /isn’t on Spotify any more/i.test(goneToast) && !devFocused && sumFocused, `${at} importPlaylist (spotify removed while devices failed): says playlist gone, not devices error (${JSON.stringify(goneToast)}, dev=${devFocused}, sum=${sumFocused})`);
          await im.context.close(); continue;
        }
        if (svc.then) {
          if (svc.then === 'closed') await im.page.click(`details[data-svc="${svc.id}"] > summary`);
          else {
            await im.page.evaluate(() => { const n = [...document.querySelectorAll('[data-view="tracks"], [data-view="library"], [data-view="home"]')].find((x) => x.getClientRects().length); n.click(); });
            await until(() => im.page.evaluate(() => !location.pathname.startsWith('/settings')));
            await im.page.goBack(); await im.page.waitForSelector(`details[data-svc="${svc.id}"][open] #srcmine [data-loading]`, { timeout: 5000 });
          }
          relOrder(); const came = await orderIn(); await sleep(100);
          check(!!gap && came && !(await im.page.$('dialog[open]')), `${at} importPlaylist (${svc.id}): ${svc.then} while its list was loading: no dialog (${!!gap}, ${came})`);
          await im.context.close(); continue;
        }
        relOrder();
        const dlg = await im.page.waitForSelector('dialog[open]', { timeout: 4000 }).catch(() => null);
        check(!!gap && !!dlg, `${at} importPlaylist (${svc.id}): dialog opens even when button detached during scan-end [data-loading] (${!!gap})`);
        holdPlaylists = false;
        if (relPlaylists) relPlaylists();
        await im.page.waitForSelector(sel, { timeout: 4000 }).catch(() => null);
        let relCols = null; let colsAsked = false; let colsReleased = false;
        if (dlg) {
          if (svc.id === 'tidal') {
            await im.page.route('**/v1/playlists', async (r) => {
              if (r.request().method() !== 'GET') return r.fallback();
              colsAsked = true;
              await new Promise((res) => { relCols = res; });
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'c1', name: svc.plName, items: 4 }]) });
            });
          }
          await im.page.click('dialog[open] button.primary');
          const toastOk = await until(() => im.page.evaluate(() => /Imported/.test(document.querySelector('#toast')?.textContent || '')));
          check(importedCount === 1 && !!toastOk, `${at} importPlaylist (${svc.id}): import completes after scan-end reload (${importedCount})`);
        }
        const focusedBack = await until(() => im.page.evaluate((s) => document.activeElement?.matches?.(s), sel));
        check(!!focusedBack, `${at} importPlaylist (${svc.id}): focus returns to newly rendered Import button`);
        if (svc.id === 'tidal') {
          const unlockedWhileColsPending = await im.page.evaluate((s) => { const b = document.querySelector(s); return !!b && !b.disabled; }, sel);
          check(colsAsked && !colsReleased && unlockedWhileColsPending, `${at} importPlaylist (tidal): toast and button unlock immediately while GET /playlists is still pending`);
          if (relCols) { colsReleased = true; relCols(); relCols = null; }
        }
        // Closing <details> while /play-order is in flight must still cancel without opening dialog
        let relOrder2 = null; let onOrder2 = null;
        await im.page.unroute(/\/v1\/play-order$/);
        await im.page.route(/\/v1\/play-order$/, async (r) => {
          onOrder2();
          await new Promise((res) => { relOrder2 = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ order: ['library', svc.id], services: [] }) });
        });
        const order2Asked = new Promise((res) => { onOrder2 = res; });
        await im.page.click(sel);
        await Promise.race([order2Asked, new Promise((_, rej) => setTimeout(() => rej(new Error(`${svc.id}: play-order2 timed out`)), 5000))]);
        await im.page.click(`details[data-svc="${svc.id}"] > summary`);
        const order2In = im.page.waitForResponse((r) => /\/v1\/play-order$/.test(r.url()), { timeout: 5000 }).then((r) => r.finished()).then(() => true, () => false);
        relOrder2();
        const came2 = await order2In; await sleep(100);
        const closedDlg = await im.page.$('dialog[open]');
        check(came2 && !closedDlg, `${at} importPlaylist (${svc.id}): closing service while play-order is in flight cancels dialog`);
        await im.context.close();
      }
    }

    sim.itemDelay = 0;
    sim.itemFail = false;
    check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
    await context.close();
  }
  await browser.close();
  console.log('service library focus, download cancel & playback feedback checked');
  if (failed) process.exit(1);
})();
