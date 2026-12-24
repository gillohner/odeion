// Phone & desktop checks for hero tagging suggestions/normalization and item-page Play on…:
//   1. Tapping + to tag a song, album or artist filters already-applied tags from both the
//      suggestion chips ([data-htag-sugg]) and the datalist (#htagsugg).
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
  const puts = [];
  let failPut = false;
  let holdQueue = null;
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
        genres: [{ label: 'Ambient' }, { label: 'electronic' }],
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
  await context.routeWebSocket(/\/v1\/events/, (w) => {
    w.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
  });

  await context.route(/\/v1\/tags(\?.*)?$/, (r) => {
    const m = r.request().method();
    const u = new URL(r.request().url());
    if (m === 'GET' && u.search) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: SONG, tags: ownTags }) });
    if (m === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [...ownTags, { label: 'late-night', uri: 'https://example.com/other' }] }) });
    if (m === 'PUT') {
      const b = JSON.parse(r.request().postData() || '{}');
      puts.push(b.label);
      if (failPut) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver down' }) });
      if (b.label && !ownTags.some((t) => t.label === b.label)) ownTags = [...ownTags, { label: b.label, uri: SONG }];
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }
    return r.fallback();
  });
  await context.route(/\/v1\/zones\/[^/]+\/(queue|play|load)/, async (r) => {
    if (holdQueue && r.request().url().includes('/z-study/load')) await holdQueue;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones[1]) });
  });

  await fx.go(page, '/song/lib-1');
  await page.waitForSelector('[data-htag-open="ambient"]');
  await page.waitForSelector('[data-htag-plus="song"]');

  // 1. Suggestion chips & datalist exclude already-applied tags ("ambient", "melodic")
  await page.click('[data-htag-plus="song"]');
  await page.waitForSelector('[data-htag-sugg="song"] [data-tsugg]');
  await until(() => page.evaluate(() => document.querySelectorAll('#htagsugg option').length > 0), 2000);
  const suggs = await page.$$eval('[data-htag-sugg="song"] [data-tsugg]', (els) => els.map((e) => e.dataset.tsugg));
  const dlOpts = await page.$$eval('#htagsugg option', (els) => els.map((e) => e.value));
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

  // 2. Typing "#" alone sends nothing; typing "#Late-Night" normalizes to "late-night"
  await page.fill('input[data-htag-add="song"]', ' # ');
  await page.press('input[data-htag-add="song"]', 'Enter');
  await sleep(150);
  check(puts.length === 0, `${cfg.label}: pressing Enter on "#" alone sends no PUT /tags (${puts.length})`);

  // 3. Failed tap on suggestion chip leaves empty input clean and preserves typed partial text across redraw
  failPut = true;
  await page.fill('input[data-htag-add="song"]', '');
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.includes('chill'));
  await sleep(150);
  // Trigger a redraw of hero via bookmark toggle while input is still open & empty:
  await page.click('#ifav');
  await sleep(250);
  const afterRedrawInput = await page.evaluate(() => document.querySelector('input[data-htag-add="song"]')?.value ?? null);
  check(afterRedrawInput === null || afterRedrawInput === '', `${cfg.label}: failed suggestion tap leaves no stale draft after redraw (${afterRedrawInput})`);

  if (!(await page.$('input[data-htag-add="song"]'))) {
    await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('input[data-htag-add="song"]');
  }
  await page.fill('input[data-htag-add="song"]', 'amb');
  await page.click('[data-htag-sugg="song"] [data-tsugg="chill"]');
  await until(() => puts.filter((x) => x === 'chill').length >= 2);
  await sleep(150);
  await page.click('#ifav');
  await sleep(250);
  const keptTyped = await page.evaluate(() => document.querySelector('input[data-htag-add="song"]')?.value ?? null);
  check(keptTyped === 'amb', `${cfg.label}: failed suggestion tap preserves typed partial text across redraw (${JSON.stringify(keptTyped)})`);
  failPut = false;

  if (!(await page.$('input[data-htag-add="song"]'))) {
    await page.click('[data-htag-plus="song"]');
    await page.waitForSelector('input[data-htag-add="song"]');
  }
  await page.fill('input[data-htag-add="song"]', '#Late-Night');
  await page.press('input[data-htag-add="song"]', 'Enter');
  await until(() => puts.includes('late-night'));
  await page.waitForSelector('[data-htag-open="late-night"]');
  check(puts[puts.length - 1] === 'late-night', `${cfg.label}: "#Late-Night" normalized to "late-night" in PUT /tags`);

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
  }), 1500);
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

  // 6. Unavailable item: #izone switches zone cleanly without calling playAll or showing error toast
  await fx.go(page, `/album/${UNAVAIL_ID}`);
  await page.waitForSelector('#izone');
  await page.evaluate(() => { const t = document.getElementById('toast'); if (t) { t.textContent = ''; t.className = 'toast'; } });
  await page.click('#izone');
  await page.waitForSelector('.popover.menu:not([hidden])');
  await page.click('.popover.menu .pop-item:has-text("Living Room")');
  await sleep(200);
  const unavailRes = await page.evaluate(() => ({
    zone: localStorage.getItem('pm.zone'),
    toast: document.getElementById('toast')?.textContent?.trim() || '',
    toastErr: document.getElementById('toast')?.classList?.contains('error') || false,
  }));
  check(unavailRes.zone === 'z-living' && !unavailRes.toastErr && !/cannot be streamed/i.test(unavailRes.toast), `${cfg.label}: unavailable item #izone switches zone cleanly (${JSON.stringify(unavailRes)})`);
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
