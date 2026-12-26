// Phone & item hero UX checks for unmatched songs and hero tag input/focus:
//   1. Unmatched library song (/song/lib-1): owners get a Match button in #hmatch (listeners do not),
//      double-taps deduplicate /candidates, Escape restores focus to Match, and accepting a match
//      redraws the hero with tags and moves focus to + (also when GET /tags failed and /discover/uri 422s).
//   2. Hero tag add input sets enterkeyhint="done", and a post-add redraw whose GET /tags fails
//      falls back to Try again instead of matching a hidden +N more button.
// Real candidate assets, isolated responses: node tools/ui-phone-song-match-and-tag-focus.js [repo] [shots]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-song-match-and-tag-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CANON = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';

const reach = (page, sel) => page.locator(sel).first().evaluate((el) => {
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const bef = getComputedStyle(el, '::before');
  let left = r.left; let right = r.right; let top = r.top; let bottom = r.bottom;
  if (bef.content && bef.content !== 'none' && bef.position === 'absolute') {
    left += parseFloat(bef.left) || 0;
    right -= parseFloat(bef.right) || 0;
    top += parseFloat(bef.top) || 0;
    bottom -= parseFloat(bef.bottom) || 0;
  }
  const cx = (left + right) / 2; const cy = (top + bottom) / 2;
  const hit = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
  return {
    w: Math.round(right - left),
    h: Math.round(bottom - top),
    center: hit(cx, cy),
    leftEdge: hit(left + 1, cy),
    rightEdge: hit(right - 1, cy),
    topEdge: hit(cx, top + 1),
    bottomEdge: hit(cx, bottom - 1),
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { name: '320-phone', w: 320, h: 568, mobile: true, android: false },
      { name: '360-phone', w: 360, h: 640, mobile: true, android: false },
      { name: '412-android', w: 412, h: 915, mobile: true, android: true },
      { name: '1280-desktop', w: 1280, h: 900, mobile: false, android: false },
    ]) {
      let matched = false;
      let role = 'owner';
      let tagsFail = false;
      let tagsAfterPutFail = false;
      let itemFail = false;
      let itemGate = null; // (the page's own read, held)
      let acceptGate = null; // (the match save, held)
      let itemCalls = 0;
      let linkOnly = false; // (the page has the song's link, its tags none to go on)
      let ownTags = [{ label: 'pendingtag', synced: false, pending: true }];
      let pubExtra = [];
      let candGate = null;
      let candCalls = 0;

      const unmatchedTrack = { ...fx.track, id: 1, mbid: null, canonical_uri: null, canonical: null };
      const matchedTrack = { ...fx.track, id: 1, canonical: { kind: 'recording', mbid: CANON.split('/').pop() } };
      const curTrack = () => (matched ? matchedTrack : unmatchedTrack);

      const { context, state } = await fx.create(browser, cfg.w, {
        mobile: cfg.mobile,
        touch: cfg.mobile,
        tracks: [unmatchedTrack],
      });
      if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.2.3' }; });
      const page = await context.newPage();
      page.on('pageerror', (e) => state.errors.push(e.message)); // (a page of its own: fx.create listens on the one it made)
      await page.setViewportSize({ width: cfg.w, height: cfg.h });

      await page.route(/\/v1\/me(\?.*)?$/, (r) => r.fulfill({ json: { role, key: null, zones: null } }));
      await page.route(/\/v1\/library\/tracks\/1(\?.*)?$/, (r) => r.fulfill({ json: curTrack() }));
      await page.route(/\/v1\/library\/tracks\/1\/candidates(\?.*)?$/, async (r) => {
        candCalls++;
        if (candGate) await candGate;
        return r.fulfill({
          json: {
            needs_contact: false,
            suggestions: [{ id: 10, recording_mbid: CANON.split('/').pop(), title: fx.track.title, artist: 'Sefa, Dr. Peacock', release_title: 'Journey', score: 0.98 }],
          },
        });
      });
      await page.route(/\/v1\/library\/suggestions\/10\/accept(\?.*)?$/, async (r) => {
        if (acceptGate) { const g = acceptGate; await g; }
        matched = true;
        ownTags = [];
        return r.fulfill({ json: matchedTrack });
      });
      await page.route(/\/v1\/item\/song\/lib-1(\?.*)?$/, async (r) => {
        itemCalls++;
        if (itemGate) { const g = itemGate; await g; }
        if (itemFail) return r.fulfill({ status: 500, json: { error: 'item read failed' } });
        return r.fulfill({
          json: {
            kind: 'song', id: 'lib-1', source: 'Your library', source_id: 'library',
            target: { track_id: 1 }, uri: matched || linkOnly ? CANON : null, song_uri: matched || linkOnly ? CANON : null,
            title: fx.track.title, artist: { name: 'Sefa, Dr. Peacock', id: 'lib-11' }, album: { name: 'Journey', id: 'lib-7' },
            year: 2024, image: null, plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library', url: null, mode: 'full' },
            total_ms: 240000, songs: [{ id: matched || linkOnly ? 'mb-' + CANON.split('/').pop() : 'lib-1', track_id: 1, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: 240000, no: 1 }], albums: [], versions: [], also_on: [], open_on: [], connect: [], related: [], concerts: [], about: [], section: 'tracks',
          },
        });
      });
      await page.route(/\/v1\/tags(\?.*)?$/, async (r) => {
        const req = r.request(); const m = req.method(); const q = Object.fromEntries(new URL(req.url()).searchParams);
        if (m === 'GET' && !q.track_id && !q.uri) return r.fulfill({ json: { tags: ownTags.map((t) => ({ uri: CANON, ...t })) } });
        if (m === 'PUT') {
          const b = req.postDataJSON();
          ownTags = [...ownTags.filter((t) => t.label !== b.label), { label: b.label, synced: true }];
          if (tagsAfterPutFail) tagsFail = true;
          return r.fulfill({ json: { uri: CANON, tags: ownTags } });
        }
        if (tagsFail) return r.fulfill({ status: 500, json: { error: 'tags read failed' } });
        if (!matched) return r.fulfill({ json: { uri: null, tags: ownTags, needs_match: false } });
        return r.fulfill({ json: { uri: CANON, tags: ownTags } });
      });
      await page.route(/\/v1\/reviews(\?.*)?$/, (r) => r.fulfill({ json: { reviews: [] } }));
      await page.route(/\/v1\/discover\/uri(\?.*)?$/, (r) => {
        if (!matched) return r.fulfill({ status: 422, json: { error: 'no canonical identity' } });
        return r.fulfill({ json: { uri: CANON, indexed: true, taggers: 1, tags: [['frenchcore', 2], ...pubExtra], faces: {} } });
      });

      // 1. Unmatched song page (real backend shape: uri null, needs_match false, pending tags allowed): Match button appears for owner, fits viewport, >= 44 px tall on phone
      await fx.go(page, '/song/lib-1');
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      if (cfg.name === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'after-360-song-unmatched.png') });
      check((await page.locator('#htags .tag-wait').count()) === 1, `${cfg.name}: unmatched song keeps pending tag alongside Match`);
      const over = await page.evaluate(() => Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth));
      check(over === 0, `${cfg.name}: unmatched song has 0 px overflow (got ${over})`);
      if (cfg.mobile) {
        const mReach = await reach(page, '#hmatch [data-htag-match]');
        check(mReach.w >= 44 && mReach.h >= 44 && mReach.center && mReach.leftEdge && mReach.rightEdge && mReach.topEdge && mReach.bottomEdge, `${cfg.name}: Match height >= 44 and unobstructed (${JSON.stringify(mReach)})`);
      }

      // 2. Listener never sees Match
      role = 'listener';
      await fx.go(page, '/song/lib-1');
      await page.locator('#htags .hnote').waitFor({ timeout: 8000 });
      check((await page.locator('[data-htag-match]').count()) === 0, `${cfg.name}: listener sees no Match button`);
      role = 'owner';

      // 2b. A song with its link, whose tags have none to go on yet (a match the node isn't sure enough of to publish): matched, no Match
      linkOnly = true;
      await fx.go(page, '/song/lib-1');
      await page.locator('#htags .tag-wait').waitFor({ timeout: 8000 });
      await page.waitForFunction(() => !document.querySelector('#htags .tag-skel'), null, { timeout: 8000 });
      const says = await page.evaluate(() => document.querySelector('#main').textContent.includes('Not matched to MusicBrainz'));
      check((await page.locator('[data-htag-match]').count()) === 0 && !says, `${cfg.name}: a matched song has no Match and no "Not matched", whatever its tags say (${says})`);
      linkOnly = false;

      // 3. GET /tags failed + /discover/uri 422 still exposes Match and keeps Try again for owner
      tagsFail = true;
      await fx.go(page, '/song/lib-1');
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      check((await page.locator('#hmatch [data-htag-match]').count()) === 1 && (await page.locator('#htags [data-htag-retry="song"]').count()) === 1, `${cfg.name}: Match and Try again both shown when GET /tags failed and /discover/uri 422`);
      tagsFail = false;

      // 4. Double click while /candidates is in-flight only fires once, Escape restores focus to Match
      await fx.go(page, '/song/lib-1');
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      let releaseCand; candGate = new Promise((r) => { releaseCand = r; });
      await page.locator('#hmatch [data-htag-match]').focus();
      await page.keyboard.press('Enter');
      const asked = async (n) => { const end = Date.now() + 8000; while (candCalls < n && Date.now() < end) await sleep(25); };
      await asked(1);
      // (the page drawn again meanwhile, its tags read again: the new Match waits with the first and asks nothing)
      await page.evaluate(() => { window.__mb = document.querySelector('#hmatch [data-htag-match]'); });
      await page.keyboard.press('Enter');
      await page.evaluate(() => document.querySelector('#stars [data-rate="8"]').click());
      await page.waitForFunction(() => { const b = document.querySelector('#hmatch [data-htag-match]'); return !!b && b !== window.__mb && b.getAttribute('aria-busy') === 'true'; }, null, { timeout: 8000 });
      await page.locator('#hmatch [data-htag-match]').click({ force: true });
      await sleep(100);
      check(candCalls === 1, `${cfg.name}: pressed again while it waits, on a page drawn again too, Match asks once (got ${candCalls})`);
      await page.locator('#hmatch [data-htag-match]').focus();
      releaseCand(); candGate = null;
      await page.locator('dialog[open] .choice').first().waitFor({ timeout: 8000 });
      await page.keyboard.press('Escape');
      await page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 8000 });
      check(await page.evaluate(() => !!document.activeElement?.matches('#hmatch [data-htag-match]')), `${cfg.name}: Escape from Which song dialog returns focus to Match`);

      // 5. Confirming suggestion matches song, draws tags, removes Match, moves focus to + (also when Match was pressed twice)
      let release5; candGate = new Promise((r) => { release5 = r; });
      await page.keyboard.press('Enter');
      await asked(2);
      await page.keyboard.press('Enter');
      release5(); candGate = null;
      await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
      await page.keyboard.press('Enter');
      await page.locator('[data-htag-match]').waitFor({ state: 'detached', timeout: 8000 });
      await page.locator('#htags [data-htag-plus="song"]').waitFor({ timeout: 8000 });
      await page.waitForFunction(() => !!document.activeElement?.matches('#htags [data-htag-plus="song"]'), null, { timeout: 8000 }).catch(() => {});
      check((await page.locator('[data-htag-match]').count()) === 0, `${cfg.name}: Match removed after identifying song`);
      check(await page.evaluate(() => !!document.activeElement?.matches('#htags [data-htag-plus="song"]')), `${cfg.name}: focus moves to + tag button after identifying song (got ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);
      if (cfg.name === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'after-360-matched-song.png') });

      // 6. Hero tag add input has enterkeyhint="done", and post-add GET /tags failure with wrapped Pubky tags (+N more visible) focuses Try again
      pubExtra = [['uptempo', 3], ['hardstyle', 2], ['melodic', 2], ['gabber', 2], ['speedcore', 2], ['rave', 1], ['happy', 1], ['classic', 1]];
      await fx.go(page, '/song/lib-1');
      await page.locator('#htags [data-htag-plus="song"]').waitFor({ timeout: 8000 });
      await page.locator('#htags [data-htag-plus="song"]').focus();
      await page.keyboard.press('Enter');
      await page.locator('input[data-htag-add="song"]').waitFor({ timeout: 8000 });
      check((await page.locator('input[data-htag-add="song"]').getAttribute('enterkeyhint')) === 'done', `${cfg.name}: tag input sets enterkeyhint="done"`);
      tagsAfterPutFail = true;
      await page.locator('input[data-htag-add="song"]').fill('hardcore');
      await page.keyboard.press('Enter');
      await page.locator('#htags [data-htag-retry="song"]').waitFor({ timeout: 8000 });
      await page.waitForFunction(() => !!document.activeElement?.matches('#htags [data-htag-retry="song"]'), null, { timeout: 8000 }).catch(() => {});
      check(await page.evaluate(() => !!document.activeElement?.matches('#htags [data-htag-retry="song"]')), `${cfg.name}: post-add GET /tags failure with Pubky tags focuses Try again (got ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);
      tagsAfterPutFail = false; tagsFail = false; pubExtra = [];

      // 7. Regression guard for runHeroMatch album branch: keeps returning setView promise so busy() marks it aria-busy while /identify loads
      let idGate = null; let releaseId = null;
      await page.route(/\/v1\/item\/album\/lib-7(\?.*)?$/, (r) => r.fulfill({
        json: {
          kind: 'album', id: 'lib-7', source: 'Your library', source_id: 'library',
          target: { album_id: 7 }, uri: null, song_uri: null, title: 'Journey',
          artist: { name: 'Sefa', id: 'lib-11' }, year: 2024, image: null,
          plays_from: { service: 'library', kind: 'album', id: '7', label: 'Your library', url: null, mode: 'full' },
          total_ms: 240000, songs: [{ id: 'lib-1', track_id: 1, title: fx.track.title, artist: 'Sefa', duration_ms: 240000, no: 1 }],
          albums: [], versions: [], also_on: [], open_on: [], connect: [], related: [], concerts: [], about: [], section: 'albums',
        },
      }));
      await page.route(/\/v1\/library\/identify(\?.*)?$/, (r) => r.fulfill({ json: { phase: 'needs_review', write_ids: false, progress: { running: false } } }));
      await page.route(/\/v1\/library\/suggestions\/albums(\?.*)?$/, async (r) => { if (idGate) await idGate; return r.fulfill({ json: { albums: [], songs: 0, total_albums: 0, offset: 0 } }); });
      await page.unroute(/\/v1\/tags(\?.*)?$/);
      await page.route(/\/v1\/tags(\?.*)?$/, (r) => r.fulfill({ json: { needs_match: true, tags: [] } }));
      await fx.go(page, '/album/lib-7');
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      idGate = new Promise((r) => { releaseId = r; });
      const busyWhileLoading = await page.evaluate(() => {
        const b = window.__mb = document.querySelector('#hmatch [data-htag-match]');
        b.click();
        return b.getAttribute('aria-busy') === 'true' && b.classList.contains('is-busy');
      });
      check(busyWhileLoading, `${cfg.name}: unmatched album Match sets aria-busy while /identify loads`);
      releaseId(); idGate = null;
      await page.locator('#main h1, #main h2').filter({ hasText: /Confirm matches/ }).first().waitFor({ timeout: 8000 });

      // 8. Post-match render() failure does not throw TypeError and focuses page retry
      matched = false; itemFail = false;
      await page.unroute(/\/v1\/tags(\?.*)?$/);
      await page.route(/\/v1\/tags(\?.*)?$/, (r) => r.fulfill({ json: { uri: matched ? CANON : null, tags: ownTags, needs_match: false } }));
      await fx.go(page, '/song/lib-1');
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      await page.locator('#hmatch [data-htag-match]').focus();
      await page.keyboard.press('Enter');
      await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
      itemFail = true;
      await page.keyboard.press('Enter');
      await page.locator('#main [data-failed] [data-retry]').waitFor({ timeout: 8000 });
      await page.waitForFunction(() => !!document.activeElement?.matches('#main [data-failed] [data-retry]'), null, { timeout: 8000 }).catch(() => {});
      check(await page.evaluate(() => !!document.activeElement?.matches('#main [data-failed] [data-retry]')), `${cfg.name}: post-match render() failure focuses Try again without TypeError`);
      itemFail = false;

      // 9. Left while MusicBrainz is asked and opened again: Match pressed again joins the in-flight ask (no double dialog), and pick removes Match
      matched = false;
      await fx.go(page, '/tracks');
      const open = () => page.evaluate(() => { history.pushState(null, '', '/song/lib-1'); dispatchEvent(new PopStateEvent('popstate')); });
      await open();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      // Also check #imore offers Which song is this?…, never Wrong match?…
      await page.locator('#imore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor({ timeout: 8000 });
      const moreLabels = await page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts();
      check(moreLabels.some((t) => t.trim() === 'Which song is this?…') && !moreLabels.some((t) => t.trim() === 'Wrong match?…'), `${cfg.name}: unmatched song #imore offers Which song is this?… without Wrong match?…`);
      await page.keyboard.press('Escape');
      await page.locator('.popover.menu').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});

      const calls = candCalls; let free; candGate = new Promise((r) => { free = r; });
      await page.locator('#hmatch [data-htag-match]').click();
      await asked(calls + 1);
      await page.goBack();
      await page.locator('#hmatch').waitFor({ state: 'detached', timeout: 8000 });
      await page.goForward();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      const busyOnReopen = await page.locator('#hmatch [data-htag-match]').getAttribute('aria-busy');
      await page.locator('#hmatch [data-htag-match]').click({ force: true });
      await sleep(100);
      check(busyOnReopen === 'true' && candCalls === calls + 1, `${cfg.name}: reopening song and pressing Match again joins in-flight ask without sending a second lookup (${busyOnReopen}, calls ${candCalls} vs ${calls + 1})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      const toasted = page.waitForFunction(() => { const t = document.querySelector('#toast').textContent; return /^Identified: /.test(t) && t; }, null, { timeout: 20000 }).then((h) => h.jsonValue(), () => '');
      free(); candGate = null;
      await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
      check((await page.locator('dialog[open]').count()) === 1, `${cfg.name}: only one Which song is this? dialog opens`);
      await page.locator('dialog[open] .choice.primary').click({ timeout: 8000 });
      const gone = await page.locator('[data-htag-match]').waitFor({ state: 'detached', timeout: 8000 }).then(() => true, () => false);
      const said = await toasted;
      check(gone && /^Identified: /.test(said), `${cfg.name}: a match made after leaving and coming back is said, and Match goes (${gone}, "${said}")`);

      // 9b. Keyboard Match after leaving and reopening moves focus to + once matched
      matched = false;
      await fx.go(page, '/tracks');
      await open();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      const calls9b = candCalls; let free9b; candGate = new Promise((r) => { free9b = r; });
      await page.locator('#hmatch [data-htag-match]').focus();
      await page.keyboard.press('Enter');
      await asked(calls9b + 1);
      await page.goBack();
      await page.locator('#hmatch').waitFor({ state: 'detached', timeout: 8000 });
      await page.goForward();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      await page.locator('#hmatch [data-htag-match]').focus();
      await page.keyboard.press('Enter');
      await sleep(100);
      check(candCalls === calls9b + 1, `${cfg.name}: keyboard Match after reopen joins in-flight ask without extra lookup`);
      free9b(); candGate = null;
      await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
      await page.keyboard.press('Enter');
      await page.locator('[data-htag-match]').waitFor({ state: 'detached', timeout: 8000 });
      await page.locator('#htags [data-htag-plus="song"]').waitFor({ timeout: 8000 });
      await page.waitForFunction(() => !!document.activeElement?.matches('#htags [data-htag-plus="song"]'), null, { timeout: 8000 }).catch(() => {});
      check(await page.evaluate(() => !!document.activeElement?.matches('#htags [data-htag-plus="song"]')), `${cfg.name}: keyboard Match after leaving and reopening moves focus to + once matched (got ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);

      // 9c. Pressing Match after reopen does not steal focus if user moved focus away before match confirms
      matched = false;
      await fx.go(page, '/tracks');
      await open();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      const calls9c = candCalls; let free9c; candGate = new Promise((r) => { free9c = r; });
      await page.locator('#hmatch [data-htag-match]').focus();
      await page.keyboard.press('Enter');
      await asked(calls9c + 1);
      await page.goBack();
      await page.locator('#hmatch').waitFor({ state: 'detached', timeout: 8000 });
      await page.goForward();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      await page.locator('#hmatch [data-htag-match]').focus();
      await page.keyboard.press('Enter');
      await page.locator('#ifav').focus();
      free9c(); candGate = null;
      await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
      await page.locator('dialog[open] .choice.primary').click({ timeout: 8000 });
      await page.locator('[data-htag-match]').waitFor({ state: 'detached', timeout: 8000 });
      await page.locator('#htags [data-htag-plus="song"]').waitFor({ timeout: 8000 });
      await sleep(100);
      check(await page.evaluate(() => document.activeElement?.id === 'ifav'), `${cfg.name}: Match after reopen does not steal focus moved to #ifav (got ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))})`);

      // 9d. From ⋯, Which song is this?… is done once the match is saved: ⋯ doesn't wait for the page to be read again
      matched = false;
      await fx.go(page, '/tracks');
      await open();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      await page.locator('#imore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: 'Which song is this?' }).click();
      await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
      const wasBusy = await page.locator('#imore').getAttribute('aria-busy');
      let freeItem; let itemAsked = false; const heldItem = new Promise((r) => { freeItem = r; });
      itemGate = { then: (...a) => { itemAsked = true; return heldItem.then(...a); } };
      await page.locator('dialog[open] .choice.primary').click({ timeout: 8000 });
      for (let k = 0; k < 160 && !itemAsked; k++) await sleep(50);
      const moreFree = await page.waitForFunction(() => document.querySelector('#imore')?.getAttribute('aria-busy') !== 'true', null, { timeout: 4000 }).then(() => true, () => false);
      check(wasBusy === 'true' && itemAsked && moreFree && await page.locator('#hmatch [data-htag-match]').count() === 1, `${cfg.name}: a match made from ⋯ gives ⋯ back while the page is still read again (${wasBusy}, ${itemAsked}, ${moreFree})`);
      itemGate = null; freeItem();
      await page.locator('[data-htag-match]').waitFor({ state: 'detached', timeout: 8000 });

      // 9e. Pressing ⋯ › Which song is this?… while hero Match save is in flight joins its save promise and frees ⋯ at save, before redraw
      matched = false;
      await fx.go(page, '/tracks');
      await open();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      await page.locator('#hmatch [data-htag-match]').click();
      await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
      let freeAccept9e; acceptGate = new Promise((r) => { freeAccept9e = r; });
      let freeItem9e; let itemAsked9e = false; const heldItem9e = new Promise((r) => { freeItem9e = r; });
      itemGate = { then: (...a) => { itemAsked9e = true; return heldItem9e.then(...a); } };
      await page.locator('dialog[open] .choice.primary').click({ timeout: 8000 });
      await page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 8000 });
      await page.locator('#imore').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: 'Which song is this?' }).click();
      const moreBusy9e = await page.locator('#imore').getAttribute('aria-busy');
      acceptGate = null; freeAccept9e();
      for (let k = 0; k < 160 && !itemAsked9e; k++) await sleep(50);
      const moreFree9e = await page.waitForFunction(() => document.querySelector('#imore')?.getAttribute('aria-busy') !== 'true', null, { timeout: 4000 }).then(() => true, () => false);
      const matchStillBusy9e = await page.locator('#hmatch [data-htag-match]').getAttribute('aria-busy');
      check(moreBusy9e === 'true' && itemAsked9e && moreFree9e && matchStillBusy9e === 'true', `${cfg.name}: ⋯ joined onto hero Match frees ⋯ at save while Match waits for redraw (${moreBusy9e}, ${itemAsked9e}, ${moreFree9e}, ${matchStillBusy9e})`);
      itemGate = null; freeItem9e();
      await page.locator('[data-htag-match]').waitFor({ state: 'detached', timeout: 8000 });

      // 9f. Leaving a reopened song page whose initial draw is still pending while a match finishes stops waiting immediately
      if (cfg.name === '1280-desktop') {
        matched = false;
        await fx.go(page, '/tracks');
        await open();
        await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
        const calls9f = candCalls; let freeCand9f; candGate = new Promise((r) => { freeCand9f = r; });
        await page.locator('#hmatch [data-htag-match]').click();
        await asked(calls9f + 1);
        await page.goBack();
        await page.locator('#hmatch').waitFor({ state: 'detached', timeout: 8000 });
        let freeItem9f; itemGate = new Promise((r) => { freeItem9f = r; });
        await page.goForward();
        await sleep(100);
        candGate = null; freeCand9f();
        await page.locator('dialog[open] .choice.primary').waitFor({ timeout: 8000 });
        await page.locator('dialog[open] .choice.primary').click({ timeout: 8000 });
        await page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 8000 });
        await page.evaluate(() => { history.pushState(null, '', '/albums'); dispatchEvent(new PopStateEvent('popstate')); });
        await page.waitForFunction(() => location.pathname === '/albums', null, { timeout: 8000 });
        await sleep(200);
        itemGate = null;
        const c0 = itemCalls;
        await open();
        await page.locator('#htags [data-htag-plus="song"]').waitFor({ timeout: 8000 });
        const c1 = itemCalls;
        freeItem9f();
        await sleep(250);
        check(c1 === c0 + 1 && itemCalls === c1, `${cfg.name}: abandoned reopen draw does not trigger extra /item redraw when settling late (${c0} -> ${c1} -> ${itemCalls})`);
      }

      // 10. Left while MusicBrainz is asked and stayed on another page: dialog does not open over the other page
      matched = false;
      await fx.go(page, '/tracks');
      await open();
      await page.locator('#hmatch [data-htag-match]').waitFor({ timeout: 8000 });
      const calls10 = candCalls; let free10; candGate = new Promise((r) => { free10 = r; });
      await page.locator('#hmatch [data-htag-match]').click();
      await asked(calls10 + 1);
      await page.goBack();
      await page.locator('#hmatch').waitFor({ state: 'detached', timeout: 8000 });
      candGate = null; await fx.landed(page, /\/library\/tracks\/1\/candidates$/, free10);
      check((await page.locator('dialog[open]').count()) === 0 && await page.evaluate(() => location.pathname === '/tracks'), `${cfg.name}: lookup finished after leaving song does not open dialog over /tracks`);

      // 11. A lookup that is never answered ends after a minute, so Match can be pressed again (the last step: the clock is the test's)
      if (cfg.name === '360-phone') {
        await page.clock.install();
        const calls11 = candCalls; let free11; candGate = new Promise((r) => { free11 = r; });
        await fx.go(page, '/song/lib-1');
        const m = page.locator('#hmatch [data-htag-match]'); await m.waitFor({ timeout: 8000 });
        await m.click(); await asked(calls11 + 1);
        await page.clock.fastForward(61000);
        const ended = await page.waitForFunction(() => { const b = document.querySelector('#hmatch [data-htag-match]'); return b && b.getAttribute('aria-busy') !== 'true' && /answer in a minute/.test(document.querySelector('#toast').textContent); }, null, { timeout: 8000 }).then(() => true, () => false);
        if (ended) await m.click();
        const again = ended && await asked(calls11 + 2).then(() => true, () => false);
        check(ended && again && candCalls === calls11 + 2 && !state.errors.length, `${cfg.name}: a lookup never answered ends after a minute, says so, and Match asks again (${ended}, ${candCalls} vs ${calls11 + 2}, ${state.errors.join('; ')})`);
        free11(); candGate = null;
      }

      check(state.errors.length === 0, `${cfg.name}: no page errors (${state.errors.join('; ')})`);
      await context.close();
      console.log(`done ${cfg.name}`);
    }
  } finally {
    await browser.close();
  }
  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
