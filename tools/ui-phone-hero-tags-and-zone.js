// Phone & desktop checks for hero tagging suggestions/normalization and item-page Play on…:
//   1. Tapping + to tag a song, album or artist filters already-applied tags from both the
//      suggestion chips ([data-htag-sugg]) and the datalist (#htagsugg-<scope>).
//   2. Typing "#Late-Night" normalizes to "late-night" in PUT /tags; typing "#" alone sends nothing;
//      a failed suggestion chip tap leaves heroDrafts clean across a subsequent redraw.
//   3. On song/album/artist pages, Play on… (#izone) marks the active zone (aria-checked="true"),
//      passes #izone as anchorEl so it spins while starting, and switches zone without starting
//      playback or flashing an error toast on unavailable items.
// Real candidate assets, isolated responses: node tools/ui-phone-hero-tags-and-zone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-hero-tags-and-zone-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 4000) => { const end = Date.now() + timeout; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(40); } };

const PK1 = 'pk' + 'a'.repeat(50);
const PK2 = 'pb' + 'o'.repeat(50);
const SONG = fx.SONG;
const UNAVAIL_URI = 'https://archive.org/details/restricted-item';
const UNAVAIL_ID = 'u-' + Buffer.from(UNAVAIL_URI).toString('base64url');

const Z = (id, name) => ({ id, name, output: 'upnp:' + id, transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } });
const zones = [Z('z-living', 'Living Room'), Z('z-study', 'Study')];
const outputs = [{ id: 'upnp:z-living', name: 'Living Room', kind: 'upnp', caps: {} }, { id: 'upnp:z-study', name: 'Study', kind: 'upnp', caps: {} }];

async function runCase(browser, cfg) {
  const puts = []; const zoneCalls = [];
  let failPut = false;
  let holdPut = null;
  let holdQueue = null;
  let holdDiscover = null;
  let holdDel = null;
  let holdSugg = null;
  let holdItem = null;
  let dels = 0;
  let discoverCount = 0;
  let discoverTags = [['ambient', 2], ['melodic', 1]];
  let ownTags = [{ label: 'ambient', uri: SONG }, { label: 'melodic', uri: SONG }];

  const fixtures = {
    '/pubky': { body: { user: { pubky: PK1, name: 'Alice' } } },
    '/profiles': { body: [{ pubky: PK1, name: 'Alice' }, { pubky: PK2, name: 'Bob' }] },
    '/zones': { body: zones },
    '/zones/z-living': { body: zones[0] },
    '/zones/z-study': { body: zones[1] },
    '/zones/z-living/queue': { body: [] },
    '/zones/z-study/queue': { body: [] },
    '/outputs': { body: outputs },
    '/tags/suggestions': {
      body: {
        mine: [{ label: 'ambient', count: 3 }, { label: 'late-night', count: 2 }],
        following: [{ label: 'melodic', by: [PK2] }, { label: 'chill', by: [PK2] }],
        genres: [{ label: 'Ambient' }, { label: 'electronic' }, { label: 'Chill' }],
      },
    },
    '/discover/uri': { body: { uri: SONG, indexed: true, taggers: 2, tags: [['ambient', 2], ['melodic', 1]], faces: { ambient: [PK1, PK2] } } },
    '/comments': { body: { indexed: true, comments: [] } },
    '/reviews': { body: { reviews: [] } },
    '/item/song/lib-1/extras': { body: { related: [], concerts: [], similar: [], collections: { count: 0, items: [] } } },
    [`/item/album/${UNAVAIL_ID}`]: {
      body: {
        kind: 'album', id: UNAVAIL_ID, source: 'Internet Archive', source_id: 'archive',
        uri: UNAVAIL_URI, title: 'Restricted Set', artist: { name: 'Archivist' },
        target: { uri: UNAVAIL_URI }, plays_from: null, connect: [], reading: false, pending: false,
        songs: [], albums: [], versions: [], also_on: [], open_on: [], related: [], concerts: [], about: [],
        unavailable: 'This item cannot be streamed here.', section: 'home',
      },
    },
    [`/item/album/${UNAVAIL_ID}/extras`]: { body: { related: [], concerts: [], similar: [], collections: { count: 0, items: [] } } },
  };

  const { page, context, state } = await fx.create(browser, cfg.width, {
    ...(cfg.mobile ? { mobile: true } : { touch: false }),
    fixtures,
    zone: 'z-living',
  });
  if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  let sock;
  await context.routeWebSocket(/\/v1\/events/, (w) => {
    sock = w;
    w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
  });

  await context.route(/\/v1\/discover\/uri(\?.*)?$/, async (r) => {
    discoverCount++;
    if (holdDiscover) await holdDiscover;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: SONG, indexed: true, taggers: 2, tags: discoverTags, faces: { ambient: [PK1, PK2] } }) });
  });
  await context.route(/\/v1\/tags(\?.*)?$/, async (r) => {
    const m = r.request().method();
    const u = new URL(r.request().url());
    if (m === 'GET' && u.search) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: SONG, tags: ownTags }) });
    if (m === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [...ownTags, { label: 'late-night', uri: 'https://example.com/other' }] }) });
    if (m === 'PUT') {
      const b = JSON.parse(r.request().postData() || '{}');
      puts.push(b.label);
      if (holdPut) await holdPut;
      if (failPut) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver down' }) });
      if (b.label && !ownTags.some((t) => t.label === b.label)) ownTags = [...ownTags, { label: b.label, uri: SONG }];
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }
    if (m === 'DELETE') {
      const lbl = u.searchParams.get('label');
      dels++;
      if (holdDel) await holdDel;
      ownTags = ownTags.filter((t) => t.label !== lbl);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }
    return r.fallback();
  });
  await context.route(/\/v1\/tags\/suggestions(\?.*)?$/, async (r) => { if (holdSugg) await holdSugg; return r.fallback(); });
  await context.route('**/v1/item/song/lib-1', async (r) => { if (holdItem) await holdItem; return r.fallback(); });
  await context.route(/\/v1\/zones\/[^/]+\/(queue|play|load|shuffle)/, async (r) => {
    zoneCalls.push(`${r.request().method()} ${new URL(r.request().url()).pathname}`);
    if (holdQueue && r.request().url().includes('/z-study/load')) await holdQueue;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones[1]) });
  });

  await fx.go(page, '/song/lib-1');
  await page.waitForSelector('[data-htag-open="ambient"]');
  await page.waitForSelector('[data-htag-plus="song"]');

  // 1. Suggestion chips & datalist exclude already-applied tags ("ambient", "melodic")
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg]');
  await until(() => page.evaluate(() => document.querySelectorAll('#htagsugg-song option').length > 0), 8000);
  const suggs = await page.$$eval('[data-htag-sugg="song"] [data-tsugg]', (els) => els.map((e) => e.dataset.tsugg));
  const dlOpts = await page.$$eval('#htagsugg-song option', (els) => els.map((e) => e.value));
  check(!suggs.includes('ambient') && !suggs.includes('melodic') && !suggs.includes('Ambient'), `${cfg.label}: hero suggestion chips hide already-applied tags (${suggs.join(', ')})`);
  check(suggs.includes('late-night') && suggs.includes('chill') && suggs.includes('electronic'), `${cfg.label}: hero suggestion chips keep remaining tags (${suggs.join(', ')})`);
  check(!dlOpts.includes('ambient') && !dlOpts.includes('melodic') && dlOpts.includes('late-night'), `${cfg.label}: datalist excludes already-applied tags (${dlOpts.join(', ')})`);
  await page.screenshot({ path: path.join(SHOTS, `${cfg.label}-hero-sugg.png`) });
  await fx.cleanCopy(page);
  if (cfg.mobile) {
    const touchOk = await page.evaluate(() => {
      const chips = [...document.querySelectorAll('[data-htag-sugg="song"] .tag-sugg')];
      const iz = document.querySelector('#izone');
      const minChipH = chips.length ? Math.min(...chips.map((c) => c.getBoundingClientRect().height)) : 0;
      const izB = iz ? iz.getBoundingClientRect() : { width: 0, height: 0 };
      return { minChipH, izW: izB.width, izH: izB.height };
    });
    check(touchOk.minChipH >= 43.5 && touchOk.izW >= 43.5 && touchOk.izH >= 43.5, `${cfg.label}: suggestion chips & #izone reach >= 44 px (${JSON.stringify(touchOk)})`);
  }

  // 2. Clicking a suggestion chip directly while input is focused keeps suggestion chips busy across copies,
  //    resists blur-close, keeps focus on the refused chip (no page.focus override, no phone keyboard popup),
  //    survives a held askPub redraw settling on refusal, and keeps typed partial text across a successful tap + redraw.
  failPut = true;
  const refused = async () => {
    check(!!(await until(() => page.evaluate(() => /homeserver down/.test(document.querySelector('#toast').textContent)), 8000)), `${cfg.label}: a refused suggestion says why`);
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  };
  await page.fill('input[data-htag-add="song"]', '');
  await page.focus('input[data-htag-add="song"]');
  // (a page timer set after the box's own 220 ms one, so that one has run when this ends)
  const blurTimerOver = () => page.evaluate(() => new Promise((res) => { setTimeout(res, 260); }));
  let releasePut3;
  holdPut = new Promise((res) => { releasePut3 = res; });
  const putsBefore3 = puts.length;
  // Click chip directly while input is focused (no page.focus on chip before or after)
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBefore3, 4000);
  // Wait past inp.onblur's 220 ms timer to ensure an empty input doesn't close suggEl mid-flight.
  await sleep(280);
  const dupBusy = await page.evaluate(() => {
    const chips = [...document.querySelectorAll('[data-htag-sugg="song"] [data-tsugg]')].filter((e) => e.dataset.tsugg.toLowerCase() === 'chill');
    return {
      open: !!document.querySelector('[data-htag-sugg="song"]'),
      n: chips.length,
      allBusy: chips.length === 2 && chips.every((c) => c.getAttribute('aria-busy') === 'true' && c.classList.contains('is-busy')),
    };
  });
  check(dupBusy.open && dupBusy.allBusy, `${cfg.label}: duplicate hero suggestion copies mark busy together and stay open (${JSON.stringify(dupBusy)})`);
  await page.click('[data-htag-sugg="song"] [data-tsugg="Chill"]', { force: true });
  releasePut3();
  holdPut = null;
  await refused();
  const focusAfterFail = await page.evaluate(() => document.activeElement?.dataset?.tsugg || document.activeElement?.tagName || '');
  check(focusAfterFail.toLowerCase() === 'chill' && puts.length === putsBefore3 + 1, `${cfg.label}: failed suggestion tap fires once and keeps focus on chip (${focusAfterFail}, puts=${puts.length - putsBefore3})`);

  // Pressing Escape on the refused suggestion chip closes the empty box and returns focus to +;
  // tapping outside #htags on a refused chip also closes the empty box after focusout
  await page.keyboard.press('Escape');
  const closedByEsc = await page.evaluate(() => ({
    plus: document.activeElement?.dataset?.htagPlus || null,
    open: !!document.querySelector('input[data-htag-add="song"]'),
  }));
  check(closedByEsc.plus === 'song' && !closedByEsc.open, `${cfg.label}: Escape on refused suggestion chip closes empty input and focuses + (${JSON.stringify(closedByEsc)})`);
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await refused();
  // (the timer the text box started as the chip took the focus is over: only leaving the chip closes the box now)
  await blurTimerOver();
  const openOnChip = await page.evaluate(() => !!document.querySelector('input[data-htag-add="song"]') && !!document.activeElement?.closest('[data-htag-sugg="song"]'));
  await page.click('.item-hero h1');
  await until(() => page.evaluate(() => !document.querySelector('input[data-htag-add="song"]')), 2000);
  check(openOnChip && !(await page.$('input[data-htag-add="song"]')), `${cfg.label}: clicking outside after suggestion refusal closes empty input (open on the chip before: ${openOnChip})`);
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');

  // Clicking outside while the suggestion is still being saved: the empty box stays until the answer
  let releaseLeft;
  holdPut = new Promise((res) => { releaseLeft = res; });
  const putsBeforeLeft = puts.length;
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBeforeLeft, 4000);
  await page.click('.item-hero h1');
  await blurTimerOver();
  const leftSaving = await page.evaluate(() => ({
    open: !!document.querySelector('input[data-htag-add="song"]'),
    busy: document.querySelector('[data-htag-sugg="song"] [data-tsugg="chill"]')?.getAttribute('aria-busy') || null,
    away: !document.activeElement?.closest('#htags'),
  }));
  check(leftSaving.open && leftSaving.busy === 'true' && leftSaving.away, `${cfg.label}: clicking outside while a suggestion is saved keeps the box open and the chip busy (${JSON.stringify(leftSaving)})`);
  releaseLeft();
  holdPut = null;
  await refused();
  if (!(await page.$('input[data-htag-add="song"]'))) await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');

  // Typing an in-flight suggestion label says it is being saved
  let releaseDupType;
  holdPut = new Promise((res) => { releaseDupType = res; });
  const putsBeforeDupType = puts.length;
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBeforeDupType, 4000);
  await page.fill('input[data-htag-add="song"]', 'chill');
  await page.press('input[data-htag-add="song"]', 'Enter');
  const dupSaid = await until(() => page.evaluate(() => {
    const txt = document.querySelector('#toast')?.textContent || '';
    return /#chill is being saved/.test(txt) ? txt : '';
  }), 4000);
  check(/#chill is being saved/.test(dupSaid), `${cfg.label}: typing an in-flight hero suggestion says it is being saved (${JSON.stringify(dupSaid)})`);
  await page.fill('input[data-htag-add="song"]', '');
  releaseDupType();
  holdPut = null;
  await refused();

  // The page drawn again (a bookmark) while the box is still open and empty; the old area is marked, so the check reads the new one
  const redraw = async () => {
    await page.evaluate(() => { document.querySelector('#htags').dataset.before = '1'; });
    await page.click('#ifav');
    check(await page.waitForFunction(() => { const h = document.querySelector('#htags'); return !!h && !h.dataset.before && !!h.querySelector('[data-htag-open="ambient"]'); }, null, { timeout: 15000 }).then(() => true, () => false), `${cfg.label}: the page was drawn again`);
  };
  await redraw();
  const afterRedrawInput = await page.evaluate(() => document.querySelector('input[data-htag-add="song"]')?.value ?? null);
  check(afterRedrawInput === null || afterRedrawInput === '', `${cfg.label}: failed suggestion tap leaves no stale draft after redraw (${afterRedrawInput})`);

  // Held askPub (/discover/uri) resolves while a suggestion tap is in flight, then settles on refusal
  // without stealing focus into input[data-htag-add="song"]
  if (!(await page.$('input[data-htag-add="song"]'))) {
    await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('input[data-htag-add="song"]');
  }
  await page.fill('input[data-htag-add="song"]', '');
  await page.focus('input[data-htag-add="song"]');
  let releaseDiscover;
  let releaseHeldFail;
  const dBefore = discoverCount;
  holdDiscover = new Promise((res) => { releaseDiscover = res; });
  discoverTags = [['ambient', 2], ['melodic', 1], ['synth', 1]];
  await redraw();
  await until(() => discoverCount > dBefore, 4000);
  if (!(await page.$('input[data-htag-add="song"]'))) {
    await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('input[data-htag-add="song"]');
  }
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  holdPut = new Promise((res) => { releaseHeldFail = res; });
  const putsBeforeHeld = puts.length;
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBeforeHeld, 4000);
  releaseDiscover();
  holdDiscover = null;
  await sleep(80);
  check(!(await page.$('#htags [data-htag-open="synth"]')), `${cfg.label}: askPub redraw stays held while suggestion tap is in flight`);
  await page.evaluate(() => {
    window.__focusLog = [];
    window.__focusAc = new AbortController();
    document.addEventListener('focusin', (e) => window.__focusLog.push(e.target?.dataset?.tsugg || e.target?.dataset?.htagAdd || e.target?.tagName || ''), { signal: window.__focusAc.signal });
  });
  releaseHeldFail();
  holdPut = null;
  await refused();
  await page.waitForSelector('#htags [data-htag-open="synth"]', { state: 'attached' });
  const focusAfterHeldFail = await until(() => page.evaluate(() => {
    const a = document.activeElement;
    if (a && a.dataset && a.dataset.tsugg) return a.dataset.tsugg;
    return null;
  }), 4000);
  const focusLog = await page.evaluate(() => { window.__focusAc?.abort(); return window.__focusLog || []; });
  check(!!focusAfterHeldFail && focusAfterHeldFail.toLowerCase() === 'chill' && !focusLog.includes('song'), `${cfg.label}: held askPub redraw settling on refusal keeps focus on refused chip without focusing input (${focusAfterHeldFail}, log=${JSON.stringify(focusLog)})`);

  if (!(await page.$('input[data-htag-add="song"]'))) {
    await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('input[data-htag-add="song"]');
  }
  await page.fill('input[data-htag-add="song"]', 'amb');
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await refused();
  await redraw();
  const keptTyped = await page.evaluate(() => document.querySelector('input[data-htag-add="song"]')?.value ?? null);
  check(keptTyped === 'amb', `${cfg.label}: failed suggestion tap preserves typed partial text across redraw (${JSON.stringify(keptTyped)})`);

  // Typed Enter also marks matching suggestion chip busy while saving
  let releaseTyped;
  holdPut = new Promise((res) => { releaseTyped = res; });
  await page.fill('input[data-htag-add="song"]', 'electronic');
  await page.press('input[data-htag-add="song"]', 'Enter');
  const typedSuggBusy = await until(() => page.evaluate(() => {
    const c = document.querySelector('[data-htag-sugg="song"] [data-tsugg="electronic"]');
    return !!c && c.getAttribute('aria-busy') === 'true' && c.classList.contains('is-busy');
  }), 4000);
  check(!!typedSuggBusy, `${cfg.label}: typed Enter marks matching suggestion chip busy`);
  releaseTyped();
  holdPut = null;
  await refused();
  failPut = false;

  // Partial typed text ("amb") survives a successful suggestion tap (#chill) and a subsequent redraw,
  // and focus does not jump onto an unrelated .tgroup button
  await page.fill('input[data-htag-add="song"]', 'amb');
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await page.waitForSelector('#htags [data-htag-open="chill"]', { state: 'attached' });
  const keptAfterSucc = await page.evaluate(() => {
    const inp = document.querySelector('input[data-htag-add="song"]');
    const a = document.activeElement;
    return {
      val: inp ? inp.value : null,
      inTagBtn: !!(a && a.closest && a.closest('.tgroup') && a !== inp),
    };
  });
  check(keptAfterSucc.val === 'amb' && !keptAfterSucc.inTagBtn, `${cfg.label}: successful suggestion tap keeps partial typed text without moving focus onto tag chip (${JSON.stringify(keptAfterSucc)})`);
  await redraw();
  const keptAfterSuccRedraw = await page.evaluate(() => document.querySelector('input[data-htag-add="song"]')?.value ?? null);
  check(keptAfterSuccRedraw === 'amb', `${cfg.label}: partial typed text survives subsequent redraw after successful suggestion tap (${JSON.stringify(keptAfterSuccRedraw)})`);
  ownTags = ownTags.filter((t) => t.label !== 'chill');
  discoverTags = [['ambient', 2], ['melodic', 1]];
  if (await page.$('input[data-htag-add="song"]')) {
    await page.fill('input[data-htag-add="song"]', '');
    await page.press('input[data-htag-add="song"]', 'Escape');
  }
  await redraw();
  // A background render() replaces #htags while a tapped suggestion (#chill) is in flight and later refused:
  // with no typed draft, focus returns to + without opening inp
  failPut = true;
  await page.waitForSelector('#htags [data-htag-plus="song"]');
  const delBtn = await page.waitForSelector('#htags [data-htag-del="song"][data-label="melodic"]', { state: 'attached' });
  await delBtn.evaluate((b) => b.closest('.tagitem')?.removeAttribute('hidden'));
  let releaseDelEmpty;
  let releasePutRenderFail;
  holdDel = new Promise((res) => { releaseDelEmpty = res; });
  const delsBefore1 = dels;
  await page.click('#htags [data-htag-del="song"][data-label="melodic"]');
  await until(() => dels > delsBefore1, 4000);
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  holdPut = new Promise((res) => { releasePutRenderFail = res; });
  const putsBeforeR2a = puts.length;
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBeforeR2a, 4000);
  releaseDelEmpty();
  holdDel = null;
  await page.waitForFunction(() => !document.querySelector('#htags [data-htag-del="song"][data-label="melodic"]'));
  releasePutRenderFail();
  holdPut = null;
  await refused();
  const focusEmptyRenderFail = await page.evaluate(() => ({
    plus: document.activeElement?.dataset?.htagPlus || null,
    open: !!document.querySelector('input[data-htag-add="song"]'),
  }));
  check(focusEmptyRenderFail.plus === 'song' && !focusEmptyRenderFail.open, `${cfg.label}: suggestion refused after render() redraw returns focus to + without opening input (${JSON.stringify(focusEmptyRenderFail)})`);

  // With a typed draft ("amb"), background render() mid-flight then refusal keeps "amb" and returns focus to [data-tsugg]
  // (again with the suggestions slower than the 6 s in which the page itself, keepPlace, puts a lost focus back)
  for (const slow of cfg.android ? [false, true] : [false]) {
    ownTags = [{ label: 'ambient', uri: SONG }, { label: 'melodic', uri: SONG }];
    failPut = true;
    if (slow) { await page.fill('input[data-htag-add="song"]', ''); await page.press('input[data-htag-add="song"]', 'Escape'); }
    await redraw();
    const delBtn2 = await page.waitForSelector('#htags [data-htag-del="song"][data-label="melodic"]', { state: 'attached' });
    await delBtn2.evaluate((b) => b.closest('.tagitem')?.removeAttribute('hidden'));
    let releaseDelDraft;
    let releasePutDraftRenderFail;
    holdDel = new Promise((res) => { releaseDelDraft = res; });
    const delsBefore2 = dels;
    await page.click('#htags [data-htag-del="song"][data-label="melodic"]');
    await until(() => dels > delsBefore2, 4000);
    await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
    await page.fill('input[data-htag-add="song"]', 'amb');
    holdPut = new Promise((res) => { releasePutDraftRenderFail = res; });
    const putsBeforeR2b = puts.length;
    await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
    await until(() => puts.length > putsBeforeR2b, 4000);
    let releaseSugg = () => {};
    if (slow) holdSugg = new Promise((res) => { releaseSugg = res; });
    releaseDelDraft();
    holdDel = null;
    await page.waitForFunction(() => !document.querySelector('#htags [data-htag-del="song"][data-label="melodic"]'));
    let lost = true;
    if (slow) {
      await page.waitForSelector('input[data-htag-add="song"]');
      await page.evaluate(() => new Promise((res) => { setTimeout(res, 6200); }));
      lost = await page.evaluate(() => document.activeElement === document.body && !document.querySelector('[data-tsugg]'));
    }
    releasePutDraftRenderFail();
    holdPut = null;
    await refused();
    holdSugg = null;
    releaseSugg();
    const focusDraftRenderFail = await until(() => page.evaluate(() => {
      const a = document.activeElement;
      const inp = document.querySelector('input[data-htag-add="song"]');
      if (!a || !a.dataset || !a.dataset.tsugg) return null;
      return { tsugg: a.dataset.tsugg, val: inp ? inp.value : null };
    }), 4000);
    check(lost && !!focusDraftRenderFail && focusDraftRenderFail.tsugg.toLowerCase() === 'chill' && focusDraftRenderFail.val === 'amb', `${cfg.label}: suggestion with typed draft refused after render() keeps draft and restores chip focus${slow ? ', its suggestions in after 6 s' : ''} (${JSON.stringify(focusDraftRenderFail)}${lost ? '' : ', focus not lost before'})`);
  }

  // Restore melodic cleanly for subsequent tests, then test refocusing input mid-flight during a successful suggestion tap
  ownTags = [{ label: 'ambient', uri: SONG }, { label: 'melodic', uri: SONG }];
  failPut = false;
  await redraw();
  await page.fill('input[data-htag-add="song"]', '');
  await page.press('input[data-htag-add="song"]', 'Escape');
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  let releaseSuccTyping;
  holdPut = new Promise((res) => { releaseSuccTyping = res; });
  const putsBeforeSuccType = puts.length;
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBeforeSuccType, 4000);
  await page.focus('input[data-htag-add="song"]');
  await page.keyboard.type('am');
  releaseSuccTyping();
  holdPut = null;
  await page.waitForSelector('#htags [data-htag-open="chill"]', { state: 'attached' });
  const keptTypingFocus = await page.evaluate(() => {
    const inp = document.querySelector('input[data-htag-add="song"]');
    return {
      focused: !!inp && document.activeElement === inp,
      val: inp ? inp.value : null,
      sel: inp ? [inp.selectionStart, inp.selectionEnd] : null,
    };
  });
  check(keptTypingFocus.focused && keptTypingFocus.val === 'am' && keptTypingFocus.sel[0] === 2, `${cfg.label}: continuing to type while suggestion saves keeps input focus and caret across render() (${JSON.stringify(keptTypingFocus)})`);
  ownTags = ownTags.filter((t) => t.label !== 'chill');
  discoverTags = [['ambient', 2], ['melodic', 1]];
  await page.fill('input[data-htag-add="song"]', '');
  await page.press('input[data-htag-add="song"]', 'Escape');
  await redraw();

  // Pressing between suggestions or cancelling a touch on a suggestion (scroll) closes an empty input on blur
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await page.focus('input[data-htag-add="song"]');
  await page.evaluate(() => {
    const sg = document.querySelector('[data-htag-sugg="song"]');
    sg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    sg.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    document.querySelector('input[data-htag-add="song"]').blur();
  });
  await blurTimerOver();
  const closedBetween = !(await page.$('input[data-htag-add="song"]'));
  check(closedBetween, `${cfg.label}: pressing between suggestions closes empty input on blur`);
  if (!closedBetween) await page.press('input[data-htag-add="song"]', 'Escape');

  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await page.focus('input[data-htag-add="song"]');
  await page.evaluate(() => {
    const chip = document.querySelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
    chip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    chip.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
    document.querySelector('input[data-htag-add="song"]').blur();
  });
  await blurTimerOver();
  check(!(await page.$('input[data-htag-add="song"]')), `${cfg.label}: pointercancel on suggestion closes empty input on blur`);

  // Focusing the input while suggestions are still loading with pendingSugg clears pendingSugg across a redraw
  ownTags = [{ label: 'ambient', uri: SONG }, { label: 'melodic', uri: SONG }];
  failPut = true;
  await redraw();
  const delBtn3 = await page.waitForSelector('#htags [data-htag-del="song"][data-label="melodic"]', { state: 'attached' });
  await delBtn3.evaluate((b) => b.closest('.tagitem')?.removeAttribute('hidden'));
  let releaseDelPend; let releasePutPend; let releaseSuggPend = () => {};
  holdDel = new Promise((res) => { releaseDelPend = res; });
  const delsBefore3 = dels;
  await page.click('#htags [data-htag-del="song"][data-label="melodic"]');
  await until(() => dels > delsBefore3, 4000);
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await page.fill('input[data-htag-add="song"]', 'amb');
  holdPut = new Promise((res) => { releasePutPend = res; });
  const putsBeforePend = puts.length;
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBeforePend, 4000);
  holdSugg = new Promise((res) => { releaseSuggPend = res; });
  let releaseDiscPend;
  holdDiscover = new Promise((res) => { releaseDiscPend = res; });
  discoverTags = [['ambient', 2], ['melodic', 1], ['synth', 1]];
  releaseDelPend(); holdDel = null;
  await page.waitForFunction(() => !document.querySelector('#htags [data-htag-del="song"][data-label="melodic"]'));
  releasePutPend(); holdPut = null;
  await refused();
  await page.waitForFunction(() => document.querySelector('[data-htag-sugg="song"]')?.dataset?.pendingSugg != null, null, { timeout: 4000 });
  await page.focus('input[data-htag-add="song"]');
  releaseDiscPend(); holdDiscover = null;
  await page.waitForSelector('#htags [data-htag-open="synth"]', { state: 'attached' });
  const pendAfterInputRedraw = await page.evaluate(() => ({
    focused: document.activeElement === document.querySelector('input[data-htag-add="song"]'),
    pending: document.querySelector('[data-htag-sugg="song"]')?.dataset?.pendingSugg ?? null,
  }));
  await page.evaluate(() => document.querySelector('input[data-htag-add="song"]').blur());
  holdSugg = null; releaseSuggPend();
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await sleep(120);
  const stolenBySugg = await page.evaluate(() => document.activeElement?.dataset?.tsugg || null);
  check(pendAfterInputRedraw.focused && pendAfterInputRedraw.pending === null && stolenBySugg === null, `${cfg.label}: drawHeroTags drops pendingSugg when input itself has focus (${JSON.stringify(pendAfterInputRedraw)}, stolen=${stolenBySugg})`);
  failPut = false;
  ownTags = [{ label: 'ambient', uri: SONG }, { label: 'melodic', uri: SONG }];
  await page.fill('input[data-htag-add="song"]', '');
  await page.press('input[data-htag-add="song"]', 'Escape');
  await redraw();
  await redraw();

  // The person goes into the box while the suggestion is saved. The page drawn again keeps the focus there and the caret
  // its place in the word; an empty box goes, and its + has the focus (read before Pubky's answer, which draws the tags again)
  for (const word of ['ambi', '']) {
    if (!(await page.$('input[data-htag-add="song"]'))) await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
    let releaseInBox; let releasePub;
    holdPut = new Promise((res) => { releaseInBox = res; });
    const putsBeforeInBox = puts.length;
    await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
    await until(() => puts.length > putsBeforeInBox, 4000);
    await page.click('input[data-htag-add="song"]');
    if (word) { await page.keyboard.type(word); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft'); }
    const focusNow = () => page.evaluate(() => {
      const a = document.activeElement; const inBox = !!a?.dataset?.htagAdd;
      return { on: inBox ? 'box' : a?.dataset?.htagPlus ? '+' : a?.tagName, val: inBox ? a.value : null, caret: inBox ? [a.selectionStart, a.selectionEnd] : null };
    });
    const inBox = await focusNow();
    discoverTags = [['ambient', 2], ['melodic', 1], ['chill', 1], ['synth', 1]];
    holdDiscover = new Promise((res) => { releasePub = res; });
    await page.evaluate(() => { document.querySelector('#htags').dataset.before = '1'; });
    releaseInBox();
    holdPut = null;
    await page.waitForFunction(() => { const h = document.querySelector('#htags'); return !!h && !h.dataset.before && !!h.querySelector('[data-htag-open="chill"]'); });
    await page.evaluate(() => new Promise((res) => { setTimeout(res, 250); }));
    const redrawn = await focusNow();
    const wantIn = JSON.stringify({ on: 'box', val: word, caret: word ? [2, 2] : [0, 0] });
    const wantNow = word ? wantIn : JSON.stringify({ on: '+', val: null, caret: null });
    releasePub();
    holdDiscover = null;
    await page.waitForSelector('#htags [data-htag-open="synth"]', { state: 'attached' });
    const afterPub = await focusNow();
    check(JSON.stringify(inBox) === wantIn && JSON.stringify(redrawn) === wantNow && (!word || JSON.stringify(afterPub) === wantIn), `${cfg.label}: a suggestion saved while ${word ? 'the caret is inside a word being typed keeps both (including after Pubky answers)' : 'the person is in the empty box leaves the focus on +'} (${JSON.stringify(inBox)} -> ${JSON.stringify(redrawn)} -> ${JSON.stringify(afterPub)})`);
    ownTags = ownTags.filter((t) => t.label !== 'chill');
    discoverTags = [['ambient', 2], ['melodic', 1]];
    if (await page.$('input[data-htag-add="song"]')) {
      await page.fill('input[data-htag-add="song"]', '');
      await page.press('input[data-htag-add="song"]', 'Escape');
    }
    await redraw();
  }

  // 3. Typing "#" alone sends nothing; typing "#Late-Night" normalizes to "late-night"
  if (!(await page.$('input[data-htag-add="song"]'))) {
    await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('input[data-htag-add="song"]');
  }
  const putsBeforeBlank = puts.length;
  await page.fill('input[data-htag-add="song"]', ' # ');
  await page.press('input[data-htag-add="song"]', 'Enter');
  check(!!(await until(() => page.evaluate(() => /Enter a tag/.test(document.querySelector('#toast')?.textContent || '')))) && puts.length === putsBeforeBlank, `${cfg.label}: Enter on "#" alone says so and sends no PUT /tags (${puts.length - putsBeforeBlank})`);
  await page.fill('input[data-htag-add="song"]', '#Late-Night');
  await page.press('input[data-htag-add="song"]', 'Enter');
  await until(() => puts.includes('late-night'));
  await page.waitForSelector('[data-htag-open="late-night"]', { state: 'attached' });
  check(puts.every((x) => x && x !== '#') && puts[puts.length - 1] === 'late-night', `${cfg.label}: "#Late-Night" normalized to "late-night" in PUT /tags`);

  // 3b. Tab out of suggestions while pointer hovers them closes empty box; refused suggestion after focus left also closes empty box
  if (await page.$('input[data-htag-add="song"]')) {
    await page.fill('input[data-htag-add="song"]', '');
    await page.press('input[data-htag-add="song"]', 'Escape');
  }
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  const suggBox = await page.locator('[data-htag-sugg="song"]').boundingBox();
  await page.mouse.move(suggBox.x + suggBox.width / 2, suggBox.y + suggBox.height / 2);
  await page.focus('[data-htag-sugg="song"] [data-tsugg="chill"]');
  const hovered = await page.evaluate(() => document.querySelector('[data-htag-sugg="song"]').matches(':hover'));
  await page.focus('#iplay');
  await blurTimerOver();
  check(hovered && !(await page.$('input[data-htag-add="song"]')), `${cfg.label}: moving focus out of suggestions while hovered closes empty tag box (hovered: ${hovered})`);

  failPut = true;
  if (await page.$('input[data-htag-add="song"]')) {
    await page.fill('input[data-htag-add="song"]', '');
    await page.press('input[data-htag-add="song"]', 'Escape');
  } else {
    // (on unpatched code the previous check left inp open; close it directly if Escape is needed)
  }
  if (!(await page.$('[data-htag-plus="song"]:not([hidden])'))) {
    await page.evaluate(() => { const i = document.querySelector('input[data-htag-add="song"]'); if (i) { i.value = ''; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } });
  }
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="chill"]');
  let releaseAwayFail;
  holdPut = new Promise((res) => { releaseAwayFail = res; });
  const putsBeforeAway = puts.length;
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.length > putsBeforeAway, 4000);
  await page.click('.item-hero h1');
  await blurTimerOver();
  releaseAwayFail();
  holdPut = null;
  await refused();
  await sleep(80);
  check(!(await page.$('input[data-htag-add="song"]')), `${cfg.label}: refused suggestion after focus moved elsewhere closes empty tag box`);
  failPut = false;

  // 3c. Typed tag sent with Enter that finishes after leaving and returning does not delete a new draft typed meanwhile
  const goTo = (u) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')); }, u);
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('input[data-htag-add="song"]');
  let releaseCrossVisit;
  holdPut = new Promise((res) => { releaseCrossVisit = res; });
  await page.fill('input[data-htag-add="song"]', 'chill');
  const putsBeforeCross = puts.length;
  await page.press('input[data-htag-add="song"]', 'Enter');
  await until(() => puts.length > putsBeforeCross, 4000);
  await goTo('/album/lib-7');
  await page.waitForSelector('#iplay');
  await goTo('/song/lib-1');
  await page.waitForSelector('[data-htag-plus="song"]');
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('input[data-htag-add="song"]');
  await page.fill('input[data-htag-add="song"]', 'amb');
  releaseCrossVisit();
  holdPut = null;
  await page.waitForSelector('#htags [data-htag-open="chill"]', { state: 'attached' });
  const keptNewDraft = await page.evaluate(() => document.querySelector('input[data-htag-add="song"]')?.value ?? null);
  check(keptNewDraft === 'amb', `${cfg.label}: earlier typed Enter tag finishing after leave+return keeps new draft (${JSON.stringify(keptNewDraft)})`);
  ownTags = ownTags.filter((t) => t.label !== 'chill');
  await page.fill('input[data-htag-add="song"]', '');
  await page.press('input[data-htag-add="song"]', 'Escape');
  await redraw();

  // 3d. Two tags in flight, background render replaces #htags and the later tag is refused while the first
  //     keeps drawHeroTags held, then user navigates away before it settles: returning drops stale hero focus intent
  const delBtn3d = await page.waitForSelector('#htags [data-htag-del="song"][data-label="melodic"]', { state: 'attached' });
  await delBtn3d.evaluate((b) => b.closest('.tagitem')?.removeAttribute('hidden'));
  let releaseDel3d; let releaseFirst; let releaseSecond; let releaseItem;
  holdDel = new Promise((res) => { releaseDel3d = res; });
  const delsBefore3d = dels;
  await page.click('#htags [data-htag-del="song"][data-label="melodic"]');
  await until(() => dels > delsBefore3d, 4000);
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg="electronic"]');
  const putsBeforeTwo = puts.length;
  await page.fill('input[data-htag-add="song"]', 'amb');
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await page.click('[data-htag-sugg="song"] [data-tsugg="electronic"]');
  // Held DELETE finishes and redraws #htags without any user pointer/key event after electronic started;
  // hold suggestions during this redraw so lostFocus() remains true when electronic is refused
  failPut = false;
  holdPut = new Promise((res) => { releaseFirst = res; });
  let releaseSugg3dPre;
  holdSugg = new Promise((res) => { releaseSugg3dPre = res; });
  await page.evaluate(() => { document.querySelector('#htags').dataset.before = '1'; });
  releaseDel3d();
  holdDel = null;
  await page.waitForFunction(() => { const h = document.querySelector('#htags'); return !!h && !h.dataset.before && !h.querySelector('[data-htag-del="song"][data-label="melodic"]') && document.querySelector('input[data-htag-add="song"]')?.value === 'amb'; });
  await until(() => puts.length > putsBeforeTwo, 4000);
  // Hold GET /item/song/lib-1 so chill stays in heroTagJobs (awaiting latestDraw) while electronic is refused
  holdItem = new Promise((res) => { releaseItem = res; });
  holdPut = new Promise((res) => { releaseSecond = res; });
  releaseFirst();
  await until(() => ownTags.some((t) => t.label === 'chill'), 4000);
  failPut = true;
  await until(() => puts.length > putsBeforeTwo + 1, 4000);
  releaseSecond();
  holdPut = null;
  await refused();
  await goTo('/album/lib-7');
  await page.waitForSelector('#iplay');
  failPut = false;
  holdItem = null;
  releaseItem();
  await sleep(150);
  let releaseSugg3d;
  holdSugg = new Promise((res) => { releaseSugg3d = res; });
  releaseSugg3dPre();
  await goTo('/song/lib-1');
  await page.waitForSelector('#htags [data-htag-open="chill"]', { state: 'attached' });
  await page.evaluate(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); });
  const pendingOnReturn = await page.evaluate(() => document.querySelector('[data-htag-sugg="song"]')?.dataset?.pendingSugg ?? null);
  holdSugg = null;
  releaseSugg3d();
  await sleep(250);
  const stolenOnReturn = await page.evaluate(() => {
    const a = document.activeElement;
    return !!a && !!a.closest && !!a.closest('#htags');
  });
  check(pendingOnReturn === null && !stolenOnReturn, `${cfg.label}: leaving while first tag still awaits redraw after second tag refused drops hero focus intent on return (pending=${pendingOnReturn}, stolen=${stolenOnReturn})`);
  ownTags = [...ownTags.filter((t) => t.label !== 'chill'), { label: 'melodic', uri: SONG }];
  await redraw();

  // 4. Play on… (#izone) marks current zone and passes anchorEl so it spins while starting
  await page.click('#izone');
  await page.waitForSelector('.popover.menu:not([hidden])');
  const activeMark = await page.evaluate(() => {
    const items = [...document.querySelectorAll('.popover.menu .pop-item')];
    const living = items.find((b) => b.textContent.includes('Living Room'));
    const study = items.find((b) => b.textContent.includes('Study'));
    return {
      livingOn: living?.getAttribute('aria-checked'),
      studyOn: study?.getAttribute('aria-checked'),
    };
  });
  check(activeMark.livingOn === 'true' && activeMark.studyOn === 'false', `${cfg.label}: #izone marks active zone (${JSON.stringify(activeMark)})`);

  let releaseQueue;
  holdQueue = new Promise((res) => { releaseQueue = res; });
  await page.click('.popover.menu .pop-item:has-text("Study")');
  const spinning = await until(() => page.evaluate(() => {
    const b = document.querySelector('#izone');
    return !!b && b.classList.contains('is-spinning') && b.getAttribute('aria-busy') === 'true';
  }), 5000);
  check(!!spinning, `${cfg.label}: #izone shows loading/spinning state while starting on Study`);
  releaseQueue();
  holdQueue = null;
  await sleep(250);

  // 5. Album & artist pages: hero tag suggestions hide existing tags and #izone marks active zone
  for (const [kind, route, scope] of [['album', '/album/lib-7', 'song'], ['artist', '/artist/lib-11', 'song']]) {
    await fx.go(page, route);
    await page.waitForSelector(`[data-htag-plus="${scope}"]`);
    await page.click(`[data-htag-plus="${scope}"]`);
    await page.waitForSelector(`[data-htag-sugg="${scope}"] [data-tsugg]`);
    const kSuggs = await page.$$eval(`[data-htag-sugg="${scope}"] [data-tsugg]`, (els) => els.map((e) => e.dataset.tsugg));
    check(!kSuggs.includes('ambient') && !kSuggs.includes('melodic') && !kSuggs.includes('late-night') && kSuggs.includes('chill') && kSuggs.includes('electronic'), `${cfg.label}: ${kind} hero suggestions hide existing tags (${kSuggs.join(', ')})`);
    await fx.cleanCopy(page);
    await page.click('#izone');
    await page.waitForSelector('.popover.menu:not([hidden])');
    const kLivingOn = await page.evaluate(() => [...document.querySelectorAll('.popover.menu .pop-item')].find((b) => b.textContent.includes('Living Room'))?.getAttribute('aria-checked'));
    check(kLivingOn === 'true', `${cfg.label}: ${kind} #izone marks Living Room as active (${kLivingOn})`);
    await page.keyboard.press('Escape');
  }

  // 5b. A collection's Play on… is the same menu: the zone in use is marked, and the button is busy until it plays.
  // Pressing Back while its work is in flight leaves the page rather than burning the closed menu's history step.
  await fx.go(page, '/playlist/c1');
  await page.waitForSelector('#plzone');
  await page.click('#plzone');
  await page.waitForSelector('.popover.menu:not([hidden])');
  const plMarks = await page.evaluate(() => [...document.querySelectorAll('.popover.menu .pop-item[aria-checked]')].map((b) => `${b.textContent.trim()}=${b.getAttribute('aria-checked')}`));
  check(plMarks.includes('Living Room=true') && plMarks.includes('Study=false'), `${cfg.label}: a collection's Play on… marks the zone in use (${plMarks.join(', ')})`);
  let playedOn = null; let releasePl; const holdPl = new Promise((res) => { releasePl = res; });
  await context.route('**/v1/playlists/c1/play', async (r) => { playedOn = r.request().postDataJSON().zone; await holdPl; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ queued: 1, missing: [] }) }); });
  await page.click('.popover.menu .pop-item:has-text("Study")');
  const plBusy = await until(() => page.evaluate(() => { const b = document.querySelector('#plzone'); return !!b && b.classList.contains('is-spinning') && b.getAttribute('aria-busy') === 'true'; }));
  check(!!plBusy && await until(() => playedOn === 'z-study'), `${cfg.label}: it plays on the zone picked and the button is busy meanwhile (${playedOn})`);
  await page.goBack();
  // (that page was loaded on its own: waitForFunction lasts over the load)
  const leftPlay = await page.waitForFunction(() => location.pathname === '/artist/lib-11', null, { timeout: 5000 }).then(() => true, () => false);
  check(!!leftPlay, `${cfg.label}: Back while Play on… is in flight leaves the page (${new URL(page.url()).pathname})`);
  releasePl();
  await fx.go(page, '/playlist/c1');
  await page.waitForSelector('#plzone');
  let releasePl2; const holdPl2 = new Promise((res) => { releasePl2 = res; });
  await page.unroute('**/v1/playlists/c1/play');
  await context.route('**/v1/playlists/c1/play', async (r) => { playedOn = r.request().postDataJSON().zone; await holdPl2; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ queued: 1, missing: [] }) }); });
  await page.click('#plzone');
  await page.waitForSelector('.popover.menu:not([hidden])');
  await page.click('.popover.menu .pop-item:has-text("Living Room")');
  await until(() => page.evaluate(() => document.querySelector('#plzone')?.getAttribute('aria-busy') === 'true'));
  releasePl2();
  check(!!(await until(() => page.evaluate(() => !document.querySelector('#plzone').hasAttribute('aria-busy')))), `${cfg.label}: and is free again once it plays`);
  await context.unroute('**/v1/playlists/c1/play');

  // 5c. Song + link tag boxes on the same page each keep their own typing datalist
  const dualId = 'u-' + Buffer.from('https://tidal.com/track/999').toString('base64url');
  await context.route(`**/v1/item/song/${dualId}`, (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      kind: 'song', id: dualId, source: 'TIDAL', source_id: 'tidal',
      uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111',
      link: 'https://tidal.com/track/999',
      title: 'Dual Scope', artist: { name: 'Alice' },
      target: { uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111' },
      plays_from: { service: 'tidal' }, connect: [], reading: false, pending: false,
      songs: [], albums: [], versions: [], also_on: [], open_on: [], related: [], concerts: [], about: [], section: 'home',
    }),
  }));
  await context.route(`**/v1/item/song/${dualId}/extras`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ related: [], concerts: [], similar: [], collections: { count: 0, items: [] } }) }));
  const dualTagsRoute = async (r) => {
    const u = new URL(r.request().url());
    if (r.request().method() === 'GET' && u.searchParams.has('uri')) {
      const targetUri = u.searchParams.get('uri');
      const scopeTags = targetUri.includes('musicbrainz.org') ? [{ label: 'ambient', uri: targetUri }] : [{ label: 'late-night', uri: targetUri }];
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: targetUri, tags: scopeTags }) });
    }
    return r.fallback();
  };
  await context.route(/\/v1\/tags(\?.*)?$/, dualTagsRoute);
  await fx.go(page, `/song/${dualId}`);
  await page.waitForSelector('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-plus="link"]');
  await page.click('[data-htag-plus="song"]');
  const sInfo = await until(() => page.evaluate(() => {
    const sInp = document.querySelector('input[data-htag-add="song"]');
    const sId = sInp && sInp.getAttribute('list');
    const sList = sId && [...document.querySelectorAll(`#${sId} option`)].map((o) => o.value);
    return sList && sList.length ? { sId, sList } : null;
  }), 20000);
  await page.click('[data-htag-plus="link"]');
  const lInfo = await until(() => page.evaluate(() => {
    const lInp = document.querySelector('input[data-htag-add="link"]');
    const lId = lInp && lInp.getAttribute('list');
    const lList = lId && [...document.querySelectorAll(`#${lId} option`)].map((o) => o.value);
    return lList && lList.length ? { lId, lList } : null;
  }), 20000);
  const listsOk = sInfo && lInfo ? { ...sInfo, ...lInfo } : null;
  check(listsOk && listsOk.sId !== listsOk.lId && !listsOk.sList.includes('ambient') && listsOk.sList.includes('late-night') && listsOk.lList.includes('ambient') && !listsOk.lList.includes('late-night'), `${cfg.label}: song and link tag boxes keep separate typing datalists (${JSON.stringify(listsOk)})`);
  await page.unroute(/\/v1\/tags(\?.*)?$/, dualTagsRoute);

  // Back while uriMenu (Add to collection… on a source-item page) is fetching playlists leaves the page without opening the picker
  let relUriPl; const holdUriPl = new Promise((res) => { relUriPl = res; });
  const uriPlRoute = async (r) => { if (r.request().method() === 'GET') await holdUriPl; return r.fallback(); };
  await page.route('**/v1/sources/tidal/signin', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ ways: [], details: { status: { signed_in: true } } }),
  }));
  await page.route('**/v1/sources/tidal/collection', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ albums: [{ id: 'playlist:pl1', title: 'Tidal Mix' }], tracks: [] }),
  }));
  await page.route('**/v1/sources/tidal/playlists', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
  await page.route('**/v1/sources/tidal/items/playlist%3Apl1', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ title: 'Tidal Mix', url: 'https://tidal.com/playlist/pl1', tracks: [{ title: 'One', artist: 'Alice', url: 'https://tidal.com/track/1', format: 'FLAC', duration_ms: 180000 }] }),
  }));
  await page.route('**/v1/sources', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{ id: 'tidal', name: 'TIDAL', enabled: true, status: 'ready', features: ['search', 'play', 'collection'] }]),
  }));
  await fx.go(page, '/sources/tidal');
  await page.waitForSelector('[data-sitem="playlist:pl1"]');
  await page.click('[data-sitem="playlist:pl1"]');
  await page.waitForSelector('#amenu');
  // (the service's part of Settings, Music services, and its playlist share one address: the entry's view tells them apart)
  const onItem = await page.evaluate(() => history.state.v);
  await page.route('**/v1/playlists', uriPlRoute);
  await page.click('#amenu');
  await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
  await page.locator('.popover.menu .pop-item').filter({ hasText: /^Add to (playlist|collection)/ }).click();
  await page.goBack();
  const leftSrcItem = onItem === 'source-item' && await until(() => page.evaluate(() => history.state.v === 'settings' && !history.state.transient && !!document.querySelector('[data-sitem="playlist:pl1"]')), 3000);
  await fx.landed(page, /\/v1\/playlists$/, relUriPl);
  const uriDlg = await page.evaluate(() => document.querySelectorAll('dialog[open]').length);
  check(!!leftSrcItem && uriDlg === 0, `${cfg.label}: Back while uriMenu loads leaves source-item without opening picker (${onItem} to ${await page.evaluate(() => history.state.v)}, dialogs=${uriDlg})`);
  await page.unroute('**/v1/playlists', uriPlRoute);
  await page.unroute('**/v1/sources');
  await page.unroute('**/v1/sources/tidal/items/playlist%3Apl1');
  await page.unroute('**/v1/sources/tidal/playlists');
  await page.unroute('**/v1/sources/tidal/collection');
  await page.unroute('**/v1/sources/tidal/signin');

  // 6. Unavailable item: #izone switches zone cleanly without calling playAll or showing error toast
  await fx.go(page, `/album/${UNAVAIL_ID}`);
  await page.waitForSelector('#izone');
  await page.evaluate(() => { const t = document.getElementById('toast'); if (t) { t.textContent = ''; t.className = 'toast'; } });
  await page.click('#izone');
  await page.waitForSelector('.popover.menu:not([hidden])');
  zoneCalls.length = 0;
  await page.click('.popover.menu .pop-item:has-text("Study")');
  const zoneNow = () => page.evaluate(() => ({ zone: localStorage.getItem('pm.zone'), bar: document.querySelector('#zonename').textContent, toast: document.getElementById('toast')?.textContent?.trim() || '' }));
  await until(async () => (await zoneNow()).zone === 'z-study');
  await sleep(200);
  const unavailRes = await zoneNow(); const played = () => zoneCalls.filter((c) => /^POST|shuffle/.test(c));
  check(unavailRes.zone === 'z-study' && unavailRes.bar === 'Study' && !unavailRes.toast && !played().length, `${cfg.label}: an item that can't play only changes the zone (${JSON.stringify(unavailRes)} ${played().join(', ')})`);

  // 7. The same for a collection with nothing that plays (only a link)
  await context.route('**/v1/playlists/c1', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fx.detail, playlist: { ...fx.detail.playlist, items: [{ uri: fx.LINK }] }, tracks: [null], entries: [{ kind: 'link', uri: fx.LINK }] }) }));
  await fx.go(page, '/playlist/c1');
  await page.waitForSelector('#plplay[disabled]'); playedOn = null; zoneCalls.length = 0;
  await page.evaluate(() => { document.getElementById('toast').textContent = ''; });
  await page.click('#plzone');
  await page.waitForSelector('.popover.menu:not([hidden])');
  await page.click('.popover.menu .pop-item:has-text("Study")');
  await until(async () => (await zoneNow()).zone === 'z-study');
  await sleep(200);
  const linksOnly = await zoneNow();
  check(linksOnly.zone === 'z-study' && linksOnly.bar === 'Study' && !linksOnly.toast && playedOn === null && !played().length, `${cfg.label}: a collection with only a link only changes the zone (${JSON.stringify(linksOnly)} ${playedOn} ${played().join(', ')})`);

  // 8. Play on… (#izone): a zone that disappears while the menu is open is refused without selecting it,
  //    and closing the fallback zone picker returns focus to #izone (even when #zonebtn is hidden on phone)
  await fx.go(page, '/song/lib-1');
  await page.waitForSelector('#izone');
  await page.evaluate(() => { localStorage.setItem('pm.zone', 'z-living'); });
  await page.focus('#izone');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.popover.menu:not([hidden])');
  // Remove Study via snapshot while the menu stays open
  sock.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 0, zones: [zones[0]] }));
  await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Living Room'));
  zoneCalls.length = 0;
  await page.locator('.popover.menu .pop-item:has-text("Study")').focus();
  await page.keyboard.press('Enter');
  await until(() => page.evaluate(() => !document.querySelector('#zonepop')?.hidden));
  const goneRes = await page.evaluate(() => ({
    zone: localStorage.getItem('pm.zone'),
    toast: document.getElementById('toast')?.textContent?.trim() || '',
    popOpen: !document.getElementById('zonepop')?.hidden,
  }));
  const gonePlay = zoneCalls.filter((c) => /^POST|shuffle/.test(c));
  check(goneRes.zone === 'z-living' && /isn’t available right now/.test(goneRes.toast) && goneRes.popOpen && !gonePlay.length, `${cfg.label}: #izone refuses a zone that went away while the menu was open (${JSON.stringify(goneRes)} ${gonePlay.join(', ')})`);
  await page.keyboard.press('Escape');
  await until(() => page.evaluate(() => document.querySelector('#zonepop')?.hidden));
  const backFocus = await page.evaluate(() => document.activeElement && document.activeElement.id);
  check(backFocus === 'izone', `${cfg.label}: closing #zonepop after #izone refusal returns focus to #izone (${backFocus})`);

  check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join('; ')})`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  for (const cfg of [
    { label: '360-android', width: 360, mobile: true, android: true },
    { label: '412-phone', width: 412, mobile: true, android: false },
    { label: '1280-desktop', width: 1280, mobile: false, android: false },
  ]) {
    await runCase(browser, cfg);
  }
  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
