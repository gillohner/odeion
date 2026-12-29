// Now playing > More > Tags redraw focus & form layout:
//   1. Extending watchAct with a predicate keeps keyboard focus advancement/restoration when a
//      redraw detaches [data-nptagrm], [data-tsugg], #nptagadd, or #nptagbtn mid-flight and the user
//      presses the replacement control on the same song; Tab away or changing tracks still stops
//      focus recovery.
//   2. On narrow phones (320 px, 360 px, 412 px Android) and at 200% text size, #nptagform wraps
//      #nptagai ("Tag these") cleanly onto its own row without shrinking #nptagbtn/#nptagai,
//      clipping "Add", overlapping #nptagai's icon onto #nptagbtn, or overlapping touch reach
//      (::before) boxes between #nptagbtn and #nptagai.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-np-tags-redraw-wrap.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-np-tags-redraw-wrap-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await Promise.resolve(fn()).catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(35); } };
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const PERSON = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const track2 = { ...fx.track2 };

function mkZone(trackItem = fx.track, id = 1) {
  return {
    id: 'kitchen',
    name: 'Kitchen',
    kind: 'speaker',
    output: 'upnp:kitchen',
    transport: 'playing',
    volume: 50,
    muted: false,
    repeat: 'off',
    radio: false,
    queue_version: 1,
    queue_index: id - 1,
    now_playing: {
      item: { id, uri: `track:${id}`, title: trackItem.title, artist: 'Sefa, Dr. Peacock', album: trackItem.album.title, album_id: trackItem.album.id, duration_ms: trackItem.duration_ms },
      position_ms: 12000,
      duration_ms: trackItem.duration_ms,
    },
    queue: [
      { id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: fx.track.album.title, duration_ms: fx.track.duration_ms },
      { id: 2, uri: 'track:2', title: track2.title, artist: 'Kiasmos', album: track2.album.title, duration_ms: track2.duration_ms },
    ],
  };
}

async function setupSession(browser, { w, h, mobile, touch, android, phoneShell }) {
  const tagsByKey = new Map([
    ['track:1', [{ label: 'electronic', synced: true }, { label: 'dusk', synced: true }]],
    ['track:2', []],
  ]);
  let getFail = false;
  let holdGet = false;
  const releaseGets = [];
  let holdPut = false;
  const releasePuts = [];
  let failPutTrack = null;
  let holdDel = false;
  let releaseDel = null;
  let wsRef = null;
  const zoneBase = mkZone(fx.track, 1);
  const tagKeyOf = (u, body) => {
    const tid = body ? body.track_id : u.searchParams.get('track_id');
    if (tid != null) return `track:${tid}`;
    const raw = (body && body.uri) || u.searchParams.get('uri') || fx.SONG;
    return raw === fx.SONG ? 'track:1' : raw;
  };

  const fixtures = {
    '/me': { body: { role: 'owner', key: PERSON, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'ai'] } },
    '/pubky': { body: { user: { pubky: PERSON, name: 'Alice' } } },
    '/ai/status': { body: { configured: true, enabled: true } },
    '/zones': { body: [zoneBase] },
    '/zones/kitchen/queue': { body: zoneBase.queue },
    '/zones/kitchen/sleep': { body: {} },
    '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', state: 'ok' }] },
    '/library/tracks/2': { body: track2 },
    '/library/tracks/1/lyrics': { body: null },
    '/library/tracks/2/lyrics': { body: null },
  };

  const { context, page, state } = await fx.create(browser, w, {
    mobile,
    touch,
    tracks: [fx.track, track2],
    fixtures,
    zone: 'kitchen',
  });
  await context.addInitScript(([isAndroid, usePhone, layoutOnly]) => {
    if (isAndroid) window.pmDesktop = { platform: 'android', version: '0.2.4' };
    if (layoutOnly) localStorage.setItem('pm.layout', 'phone');
    else if (!usePhone) localStorage.removeItem('pm.layout');
  }, [android, phoneShell, phoneShell && !mobile]);
  await page.setViewportSize({ width: w, height: h });

  await context.routeWebSocket(/\/v1\/events/, (ws) => {
    wsRef = ws;
    ws.onMessage((m) => {
      try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {}
    });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zoneBase] }));
  });

  await context.route(/\/v1\/tags(\/suggestions)?(\?|$)/, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    const m = req.method();
    if (u.pathname === '/v1/tags/suggestions') {
      return json(r, {
        mine: [{ label: 'ambient', count: 4 }, { label: 'live', count: 2 }],
        following: [],
        genres: [{ label: 'Hardstyle' }],
      });
    }
    if (m === 'GET' && u.search) {
      if (holdGet) await new Promise((res) => { releaseGets.push(res); });
      if (getFail) return json(r, { error: 'Node read failed' }, 500);
      const key = tagKeyOf(u, null);
      return json(r, { uri: key === 'track:2' ? `track:${track2.id}` : fx.SONG, tags: tagsByKey.get(key) || [], homeserver: { connected: true, lost: false } });
    }
    if (m === 'PUT') {
      const body = JSON.parse(req.postData() || '{}');
      if (holdPut) await new Promise((res) => { releasePuts.push(res); });
      const key = tagKeyOf(u, body);
      if (failPutTrack != null && key === `track:${failPutTrack}`) return json(r, { error: 'Homeserver rejected tag' }, 500);
      const lbl = String(body.label || '').trim().toLowerCase();
      const list = tagsByKey.get(key) || [];
      if (lbl && !list.some((t) => t.label === lbl)) list.push({ label: lbl, synced: true });
      tagsByKey.set(key, list);
      return json(r, { ok: true });
    }
    if (m === 'DELETE') {
      if (holdDel) await new Promise((res) => { releaseDel = res; });
      const key = tagKeyOf(u, null);
      const lbl = String(u.searchParams.get('label') || '').trim().toLowerCase();
      tagsByKey.set(key, (tagsByKey.get(key) || []).filter((t) => t.label !== lbl));
      return json(r, { ok: true });
    }
    return r.fallback();
  });

  let queueAsked = 0; let queueDone = 0;
  const isQueue = (q) => new URL(q.url()).pathname === '/v1/zones/kitchen/queue';
  page.on('request', (q) => { if (isQueue(q)) queueAsked++; });
  for (const e of ['requestfinished', 'requestfailed']) page.on(e, (q) => { if (isQueue(q)) queueDone++; });

  await fx.go(page, '/');
  await page.waitForSelector('.player #np .np-art');
  await page.click('.player #np .np-art');
  await page.waitForSelector('#nowplaying:not([hidden])');

  const drawn = () => page.waitForFunction(() => { const b = document.querySelector('#nppubky'); return b && !b.dataset.before && b.querySelector('#nptagadd, #nptagretry'); });
  const settled = async () => {
    await until(() => queueDone === queueAsked);
    await page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 0)), 30); }));
    await drawn();
  };
  const openSheet = async () => {
    const sel = phoneShell ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]';
    await page.click(sel);
    await page.waitForSelector('#nppubky #nptagadd');
    await settled();
    await page.waitForSelector('#nptagsugg [data-tsugg]');
  };
  const redraw = async (seq, now = { stream_title: `Redraw ${seq}` }, zoneOverride = null, waitDrawn = true) => {
    await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
    const z = zoneOverride || { ...zoneBase, now_playing: { ...zoneBase.now_playing, ...now } };
    wsRef.send(JSON.stringify({ type: 'snapshot', seq, boot: 'fixture-boot', library_rev: 0, zones: [z] }));
    if (waitDrawn) {
      while (releaseGets.length) releaseGets.shift()();
      await drawn();
      await settled();
    }
  };

  return {
    context,
    page,
    state,
    openSheet,
    redraw,
    setGetFail: (v) => { getFail = v; },
    setHoldGet: (v) => { holdGet = v; },
    nextGet: () => releaseGets.shift() || null,
    releaseAllGets: () => { holdGet = false; while (releaseGets.length) releaseGets.shift()(); },
    setHoldPut: (v) => { holdPut = v; },
    setFailPutTrack: (v) => { failPutTrack = v; },
    nextPut: () => releasePuts.shift() || null,
    releasePut: async () => { const r = await until(() => releasePuts.shift() || null); if (!releasePuts.length) holdPut = false; if (r) r(); },
    setHoldDel: (v) => { holdDel = v; },
    releaseDel: async () => { const r = await until(() => releaseDel); releaseDel = null; holdDel = false; if (r) r(); },
  };
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // Part 1: Redraw focus preservation across a second press on the replacement control
    for (const cfg of [
      { name: '360-phone', w: 360, h: 780, mobile: true, touch: true, android: false, phoneShell: true },
      { name: '1280-desktop', w: 1280, h: 900, mobile: false, touch: false, android: false, phoneShell: false },
    ]) {
      const at = cfg.name;
      const s = await setupSession(browser, cfg);
      try {
        await s.openSheet();

        // 1a. Suggestion [data-tsugg="ambient"]: hold PUT -> redraw -> press replacement -> brief blur on redraw -> release PUT -> focus still advances to next [data-tsugg]
        s.setHoldPut(true);
        await s.page.locator('#nptagsugg [data-tsugg="ambient"]').focus();
        await s.page.keyboard.press('Enter');
        await until(() => s.page.evaluate(() => document.querySelector('#nptagsugg [data-tsugg="ambient"]')?.getAttribute('aria-busy') === 'true'));
        await s.redraw(1, { stream_title: 'During sugg put' });
        await s.page.locator('#nptagsugg [data-tsugg="ambient"]').focus();
        await s.page.keyboard.press('Enter');
        await s.page.evaluate(() => document.activeElement?.blur?.());
        await s.releasePut();
        const afterSugg = await until(() => s.page.evaluate(() => (
          document.querySelector('#nppubky [data-np-tag="ambient"]') && !document.querySelector('#nptagsugg [data-tsugg="ambient"]')
            ? (document.activeElement?.dataset?.tsugg || document.activeElement?.id || document.activeElement?.tagName)
            : null
        )));
        check(afterSugg === 'live', `${at}: [data-tsugg] advance focus survives redraw + repeat Enter (${afterSugg})`);

        // 1b. Remove [data-nptagrm="electronic"]: hold DELETE -> redraw -> press replacement -> brief blur -> release DELETE -> focus advances to next [data-nptagrm]
        s.setHoldDel(true);
        await s.page.locator('#nppubky [data-nptagrm="electronic"]').focus();
        await s.page.keyboard.press('Enter');
        await until(() => s.page.evaluate(() => document.querySelector('#nppubky [data-nptagrm="electronic"]')?.getAttribute('aria-busy') === 'true'));
        await s.redraw(2, { stream_title: 'During rm del' });
        await s.page.locator('#nppubky [data-nptagrm="electronic"]').focus();
        await s.page.keyboard.press('Enter');
        await s.page.evaluate(() => document.activeElement?.blur?.());
        await s.releaseDel();
        const afterRm = await until(() => s.page.evaluate(() => (
          !document.querySelector('#nppubky [data-np-tag="electronic"]')
            ? (document.activeElement?.dataset?.nptagrm || document.activeElement?.id || document.activeElement?.tagName)
            : null
        )));
        check(afterRm === 'dusk', `${at}: [data-nptagrm] advance focus survives redraw + repeat Enter (${afterRm})`);

        // 1c. Form submit (#nptagbtn): hold PUT -> redraw -> press replacement #nptagbtn -> brief blur -> release PUT -> focus returns to #nptagbtn
        s.setHoldPut(true);
        await s.page.fill('#nptagadd', 'fresh');
        await s.page.focus('#nptagbtn');
        await s.page.keyboard.press('Enter');
        await until(() => s.page.evaluate(() => document.querySelector('#nptagbtn')?.getAttribute('aria-busy') === 'true'));
        await s.redraw(3, { stream_title: 'During form put' });
        await s.page.focus('#nptagbtn');
        await s.page.keyboard.press('Enter');
        await s.page.evaluate(() => document.activeElement?.blur?.());
        await s.releasePut();
        const afterBtn = await until(() => s.page.evaluate(() => (
          document.querySelector('#nppubky [data-np-tag="fresh"]')
            ? (document.activeElement?.id || document.activeElement?.tagName)
            : null
        )));
        check(afterBtn === 'nptagbtn', `${at}: #nptagbtn focus survives redraw + repeat Enter (${afterBtn})`);

        // 1d. Tab away during in-flight DELETE still marks acted=true (focus stays where user tabbed)
        s.setHoldDel(true);
        await s.page.locator('#nppubky [data-nptagrm="dusk"]').focus();
        await s.page.keyboard.press('Enter');
        await until(() => s.page.evaluate(() => document.querySelector('#nppubky [data-nptagrm="dusk"]')?.getAttribute('aria-busy') === 'true'));
        await s.redraw(4, { stream_title: 'During tab away' });
        await s.page.locator('#nppubky [data-nptagrm="dusk"]').focus();
        await s.page.keyboard.press('Tab');
        const tabbedTo = await s.page.evaluate(() => document.activeElement?.id || document.activeElement?.dataset?.npTag || document.activeElement?.dataset?.nptagrm || document.activeElement?.tagName || '');
        await s.releaseDel();
        await until(() => s.page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="dusk"]')));
        await sleep(50);
        const stayEl = await s.page.evaluate(() => document.activeElement?.id || document.activeElement?.dataset?.npTag || document.activeElement?.dataset?.nptagrm || document.activeElement?.tagName || '');
        check(stayEl && stayEl === tabbedTo, `${at}: Tab away during redraw leaves focus on ${stayEl} (expected ${tabbedTo})`);

        // 1e. Song change redraw: pressing Enter on next song [data-tsugg] settles cleanly after prior song's held PUT fails
        s.setHoldPut(true);
        await s.page.locator('#nptagsugg [data-tsugg="live"]').focus();
        await s.page.keyboard.press('Enter');
        const goPut1 = await until(() => s.nextPut());
        await s.redraw(5, null, mkZone(track2, 2));
        s.setHoldPut(false);
        await s.page.locator('#nptagsugg [data-tsugg="live"]').focus();
        await s.page.keyboard.press('Enter');
        await until(() => s.page.evaluate(() => document.querySelector('#nptagsugg [data-tsugg="live"]')?.getAttribute('aria-busy') === 'true'));
        s.setFailPutTrack(1);
        if (goPut1) goPut1();
        const afterSong2Enter = await until(() => s.page.evaluate(() => (
          document.querySelector('#nppubky [data-np-tag="live"]')
            ? (document.activeElement?.dataset?.tsugg || document.activeElement?.id || document.activeElement?.tagName)
            : null
        )));
        s.setFailPutTrack(null);
        check(afterSong2Enter === 'Hardstyle', `${at}: Enter on next song [data-tsugg] finishes cleanly after prior song PUT fails (${afterSong2Enter})`);

        // 1f. Input Enter submit (#nptagadd): hold PUT -> redraw -> press Enter on replacement #nptagadd -> brief blur -> release PUT -> focus returns to #nptagadd
        await s.redraw(6, { stream_title: 'Back to track 1' }, mkZone(fx.track, 1));
        s.setHoldPut(true);
        await s.page.fill('#nptagadd', 'mellow');
        await s.page.focus('#nptagadd');
        await s.page.keyboard.press('Enter');
        await until(() => s.page.evaluate(() => document.querySelector('#nptagadd')?.getAttribute('aria-busy') === 'true'));
        await s.redraw(7, { stream_title: 'During input put' }, mkZone(fx.track, 1));
        await s.page.focus('#nptagadd');
        await s.page.keyboard.press('Enter');
        await s.page.evaluate(() => document.activeElement?.blur?.());
        await s.releasePut();
        const afterInput = await until(() => s.page.evaluate(() => (
          document.querySelector('#nppubky [data-np-tag="mellow"]')
            ? (document.activeElement?.id || document.activeElement?.tagName)
            : null
        )));
        check(afterInput === 'nptagadd', `${at}: #nptagadd Enter focus survives redraw + repeat Enter (${afterInput})`);

        check(!s.state.errors.length, `${at}: zero page errors (${s.state.errors.join('; ')})`);
      } finally { await s.context.close(); }
    }

    // Part 2: Narrow phones, coarse-pointer tablet side sheet & 200% text size layout + ::before touch-reach of #nptagform (#nptagadd + #nptagbtn + #nptagai)
    for (const cfg of [
      { name: '320-zoom100', w: 320, h: 780, android: false, phoneShell: true, zoom: 1 },
      { name: '320-zoom200', w: 320, h: 780, android: false, phoneShell: true, zoom: 2 },
      { name: '360-zoom100', w: 360, h: 780, android: false, phoneShell: true, zoom: 1 },
      { name: '360-zoom200', w: 360, h: 780, android: false, phoneShell: true, zoom: 2 },
      { name: '412-android-zoom100', w: 412, h: 915, android: true, phoneShell: true, zoom: 1 },
      { name: '412-android-zoom200', w: 412, h: 915, android: true, phoneShell: true, zoom: 2 },
      { name: '768-tablet-touch-zoom200', w: 768, h: 1024, android: false, phoneShell: false, zoom: 2 },
    ]) {
      const s = await setupSession(browser, { w: cfg.w, h: cfg.h, mobile: true, touch: true, android: cfg.android, phoneShell: cfg.phoneShell });
      try {
        await s.openSheet();
        if (cfg.zoom > 1) await textZoom(s.page, cfg.zoom);
        await s.page.locator('#nptagform').scrollIntoViewIfNeeded();
        await s.page.waitForTimeout(100);
        await s.page.screenshot({ path: path.join(SHOTS, `${cfg.name}.png`) });
        const m = await s.page.evaluate(() => {
          const box = document.querySelector('#nppubky');
          const f = document.querySelector('#nptagform');
          const inp = document.querySelector('#nptagadd');
          const add = document.querySelector('#nptagbtn');
          const ai = document.querySelector('#nptagai');
          const ic = ai.querySelector('.ic');
          const br = box.getBoundingClientRect();
          const fr = f.getBoundingClientRect();
          const ir = inp.getBoundingClientRect();
          const ar = add.getBoundingClientRect();
          const air = ai.getBoundingClientRect();
          const icr = ic ? ic.getBoundingClientRect() : air;
          const reachOf = (el) => {
            const r = el.getBoundingClientRect();
            let left = r.left; let right = r.right; let top = r.top; let bottom = r.bottom;
            const st = getComputedStyle(el, '::before');
            if (st.content && st.content !== 'none' && st.position === 'absolute') {
              const l = parseFloat(st.left); const ri = parseFloat(st.right);
              const t = parseFloat(st.top); const b = parseFloat(st.bottom);
              if (!Number.isNaN(l)) left = r.left + l;
              if (!Number.isNaN(ri)) right = r.right - ri;
              if (!Number.isNaN(t)) top = r.top + t;
              if (!Number.isNaN(b)) bottom = r.bottom - b;
            }
            return { left, right, top, bottom, w: Math.round(right - left), h: Math.round(bottom - top), before: st.content };
          };
          const addReach = reachOf(add);
          const aiReach = reachOf(ai);
          const reachOverlap = !(aiReach.right <= addReach.left + 0.5 || addReach.right <= aiReach.left + 0.5 || aiReach.bottom <= addReach.top + 0.5 || addReach.bottom <= aiReach.top + 0.5);
          const addInpReachOverlap = addReach.left < ir.right - 0.5 && Math.min(ar.bottom, ir.bottom) > Math.max(ar.top, ir.top) + 1;
          const textBounds = (el) => {
            const nodes = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
            if (!nodes.length) return el.getBoundingClientRect();
            const r = document.createRange();
            r.setStart(nodes[0], 0);
            r.setEnd(nodes.at(-1), nodes.at(-1).length);
            return r.getBoundingClientRect();
          };
          const addTr = textBounds(add);
          const aiTr = textBounds(ai);
          const overlap2d = !(air.right <= ar.left + 1 || ar.right <= air.left + 1 || air.bottom <= ar.top + 1 || ar.bottom <= air.top + 1);
          const sameLineAi = Math.min(ar.bottom, air.bottom) > Math.max(ar.top, air.top) + 1;
          return {
            fOut: Math.round(fr.right - br.right),
            btnOut: Math.round(Math.max(ar.right, air.right) - br.right),
            inpW: Math.round(ir.width),
            addTextClip: Math.round(Math.max(ar.left - addTr.left, addTr.right - ar.right)),
            aiTextClip: Math.round(Math.max(air.left - aiTr.left, aiTr.right - air.right)),
            icLeftClip: Math.round(air.left - icr.left),
            overlap2d,
            reachOverlap,
            addInpReachOverlap,
            addBefore: addReach.before,
            aiBefore: aiReach.before,
            sameLineGap: sameLineAi ? Math.round(air.left - ar.right) : null,
            wrapGap: !sameLineAi ? Math.round(air.top - Math.max(ir.bottom, ar.bottom)) : null,
            addH: Math.round(ar.height),
            aiH: Math.round(air.height),
            inpH: Math.round(ir.height),
          };
        });
        check(m.fOut <= 1 && m.btnOut <= 1, `${cfg.name}: #nptagform fits cleanly inside #nppubky (${JSON.stringify({ fOut: m.fOut, btnOut: m.btnOut })})`);
        check(m.addTextClip <= 0 && m.aiTextClip <= 0 && m.icLeftClip <= 0, `${cfg.name}: #nptagbtn and #nptagai text/icon fit inside their buttons (${JSON.stringify({ addTextClip: m.addTextClip, aiTextClip: m.aiTextClip, icLeftClip: m.icLeftClip })})`);
        check(!m.overlap2d && !m.reachOverlap && !m.addInpReachOverlap && (m.sameLineGap === null || m.sameLineGap >= 3) && (m.wrapGap === null || m.wrapGap >= 3), `${cfg.name}: #nptagai never overlaps or steals touch reach from #nptagbtn/#nptagadd (${JSON.stringify(m)})`);
        check(m.inpW >= 140 && m.addH >= 44 && m.aiH >= 44 && m.inpH >= 44, `${cfg.name}: form controls stay readable and >= 44px (${JSON.stringify({ inpW: m.inpW, addH: m.addH, aiH: m.aiH, inpH: m.inpH })})`);
        check(!s.state.errors.length, `${cfg.name}: zero page errors`);
      } finally { await s.context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
