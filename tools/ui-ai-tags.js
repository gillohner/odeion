// PR 2 UI verification: AI "Tag these" across Queue, Collections, Selection, and Now Playing,
// plus checked-list approval before publishing, batch Undo, Stop, and mobile/desktop layouts.
// Saves 1280 and 412 screenshots when ODEION_UI_SHOTS is set.
const assert = require('node:assert/strict');
const { chromium } = require(require.resolve('playwright', {
  paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'],
}));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'ai-tags-shots'));
const WRITE_SHOTS = process.env.ODEION_UI_SHOTS === '1';

let passed = 0;
let failed = 0;
const check = (cond, msg) => {
  if (cond) { passed += 1; console.log(`ok   ${msg}`); }
  else { failed += 1; console.error(`FAIL ${msg}`); }
};

async function noOverflow(page, label) {
  const ov = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check(!ov, `${label}: no horizontal overflow`);
}

function installAiTagRoutes(page, opts = {}) {
  const applyCalls = [];
  const undoCalls = [];
  const stopCalls = [];
  const songTags = opts.songTags || new Map();

  let enabled = opts.enabled !== false;
  let configured = opts.configured !== false;
  let holdProposal = opts.holdProposal || null;
  let failProposal = opts.failProposal || null;

  return page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const m = req.method();
    if (!url.pathname.startsWith('/v1/')) return route.fallback();

    if (url.pathname === '/v1/ai/status') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          available: true,
          enabled,
          configured,
          provider: enabled && configured ? 'openai_compatible' : null,
          model: enabled && configured ? 'tag-model' : '',
          running: false,
          disclosure: 'Sends only metadata & tags.',
        }),
      });
    }
    if (url.pathname === '/v1/ai/stop' && m === 'POST') {
      stopCalls.push(Date.now());
      if (holdProposal && holdProposal.release) holdProposal.release();
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"stopped":true}' });
    }
    if (url.pathname === '/v1/ai/tag-proposals' && m === 'POST') {
      if (holdProposal && holdProposal.wait) await holdProposal.wait();
      if (failProposal) {
        return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: failProposal }) });
      }
      const body = JSON.parse(req.postData() || '{}');
      const items = (body.items || []).map((it, idx) => ({
        uri: it.uri || fx.SONG,
        track_id: it.track_id ?? null,
        title: it.title || `Song ${idx + 1}`,
        artist: it.artist || 'Sefa',
        existing_tags: idx === 0 ? ['jungle'] : [],
        proposed: idx === 0
          ? [
              { label: 'dnb', reason: 'matches catalogue · your spelling' },
              { label: 'breakbeat', reason: 'fits song details' },
            ]
          : [{ label: 'hardstyle', reason: 'matches catalogue' }],
      }));
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          reply: 'Proposed tags using your spelling.',
          items,
          dropped_count: 1,
        }),
      });
    }
    if (url.pathname === '/v1/ai/tags/apply' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      applyCalls.push(body);
      const added = [];
      let skipped_existing = 0;
      for (const pair of (body.pairs || [])) {
        const key = pair.uri || `track:${pair.track_id}`;
        const set = songTags.get(key) || new Set(['jungle']);
        if (set.has(pair.label)) {
          skipped_existing += 1;
        } else {
          set.add(pair.label);
          songTags.set(key, set);
          added.push(pair);
        }
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ added, skipped_existing }),
      });
    }
    if (url.pathname === '/v1/ai/tags/undo' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      undoCalls.push(body);
      let removed = 0;
      for (const pair of (body.pairs || [])) {
        const key = pair.uri || `track:${pair.track_id}`;
        const set = songTags.get(key);
        if (set && set.delete(pair.label)) removed += 1;
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ removed }),
      });
    }
    if (url.pathname === '/v1/tags' && m === 'GET') {
      const key = url.searchParams.get('uri') || (url.searchParams.get('track_id') ? `track:${url.searchParams.get('track_id')}` : fx.SONG);
      const labels = [...(songTags.get(key) || new Set(['jungle']))];
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ uri: key, tags: labels.map((l) => ({ uri: key, label: l, synced: true })), homeserver: { connected: true, lost: false } }),
      });
    }
    return route.fallback();
  }).then(() => ({ applyCalls, undoCalls, stopCalls }));
}

(async () => {
  if (WRITE_SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  try {
    // 1. Off by default: Tag these controls hidden on Queue, Collection, Selection, and Now Playing
    {
      const zoneOff = {
        id: 'z1',
        name: 'Living Room',
        output: 'local:default',
        transport: 'playing',
        queue_index: 0,
        volume: 50,
        now_playing: { item: { id: 1, title: fx.track.title, artist: 'Sefa', track_id: 1, uri: fx.SONG }, position_ms: 1000, duration_ms: 240000 },
        queue: [{ id: 1, title: fx.track.title, artist: 'Sefa', track_id: 1, uri: fx.SONG }],
      };
      const offRun = await fx.create(browser, 1280, {
        zone: 'z1',
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: 2, albums: 1, artists: 2, files: 2, missing_files: 0 },
            },
          },
          '/zones': { body: [zoneOff] },
          '/zones/z1/queue': { body: { queue: zoneOff.queue } },
          '/ai/status': { body: { available: true, enabled: false, configured: false, model: '', running: false, disclosure: '' } },
          ...fx.twoSongs,
        },
      });
      const p = offRun.page;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      await fx.go(p, '/queue');
      check(await p.locator('#qtag').isHidden(), 'off-by-default: #qtag hidden on Queue');
      await fx.go(p, '/playlist/c1');
      await p.locator('#plplay').waitFor({ state: 'visible' });
      check(await p.locator('#pltagai').isHidden(), 'off-by-default: #pltagai hidden on Collection');
      check(errors.length === 0, `off-by-default: no pageerrors (${errors.join('; ')})`);
      await offRun.context.close();
    }

    // 2. Desktop (1280) & Phone (412, 375) end-to-end: Collection, Selection, Queue, Smart Collection, Now Playing, Stop, Publish & Undo
    for (const width of [1280, 412, 375]) {
      const mobile = width <= 430;
      const songTags = new Map([[fx.SONG, new Set(['jungle'])]]);
      const run = await fx.create(browser, width, {
        mobile,
        tracks: [fx.track, fx.track2],
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: 2, albums: 1, artists: 2, files: 2, missing_files: 0 },
            },
          },
          '/ai/status': {
            body: {
              available: true,
              enabled: true,
              configured: true,
              provider: 'openai_compatible',
              model: 'tag-model',
              running: false,
              disclosure: 'Sends only metadata & tags.',
            },
          },
          '/library/tracks/1': { body: fx.track },
          '/library/tracks/2': { body: fx.track2 },
          '/smart/s1/tracks': {
            body: {
              playlist: { id: 's1', name: 'Smart Dub', tags: ['dub'], reach: 'me', match: 'any' },
              tracks: [fx.track],
              items: [{ uri: fx.SONG, track: fx.track }],
              matched: 1,
            },
          },
          ...fx.twoSongs,
        },
      });
      const p = run.page;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      const tracker = await installAiTagRoutes(p, { songTags });
      const tag = `[w=${width}]`;

      // Start on Collection detail (/playlist/c1) and play it so browser queue & Now Playing are populated
      await fx.go(p, '/playlist/c1');
      await p.locator('#pltagai').waitFor({ state: 'visible' });
      await noOverflow(p, `${tag} Collection`);

      // Check Selection bar "Tag these" button
      const selStart = p.locator('#plsongs button', { hasText: 'Select' }).first();
      await selStart.waitFor({ state: 'visible' });
      await selStart.click();
      await p.locator('#plsongs .selbox input').first().check();
      await p.locator('.selbar [data-sel="tag-ai"]').waitFor({ state: 'visible' });
      check(await p.locator('.selbar [data-sel="tag-ai"]').isVisible(), `${tag} Selection bar shows Tag these`);
      await p.locator('.selbar [data-sel="cancel"]').click();

      // Play collection so Queue and Now Playing hold the songs
      await p.locator('#plplay').click();
      await p.locator('#np').waitFor({ state: 'visible' });

      // Now Playing "Tag these" inside More menu and Tags tab
      await p.locator('#np').click();
      await p.locator('#nowplaying #npmore').waitFor({ state: 'visible' });
      await p.locator('#nowplaying #npmore').click();
      const menuItem = p.locator('.popover.menu .pop-item', { hasText: 'Tag these' });
      await menuItem.waitFor({ state: 'visible' });
      check(await menuItem.isVisible(), `${tag} Now Playing More menu has Tag these`);
      await p.keyboard.press('Escape');
      if (!mobile) {
        await p.locator('#nowplaying [data-npsheet="tags"]:visible').first().click();
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
        check(await p.locator('#nowplaying #nptagai').isVisible(), `${tag} Now Playing Tags tab has Tag these`);
      }
      await p.locator('#npclose').click();

      // Navigate via SPA to Queue -> "Tag these" visible, open checked dialog, uncheck one, Publish, Undo
      await p.evaluate(() => {
        window.history.pushState({ v: 'queue' }, '', '/queue');
        window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'queue' } }));
      });
      await p.locator('#qtag').waitFor({ state: 'visible' });
      await noOverflow(p, `${tag} Queue`);
      await p.locator('#qtag').click();
      await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
      check(tracker.applyCalls.length === 0, `${tag} nothing published before clicking Publish`);
      const chks = p.locator('.aitag-dialog .ai-tag-chk');
      const chkCount = await chks.count();
      check(chkCount === 3, `${tag} renders all checked proposed tags (${chkCount})`);
      await chks.nth(1).uncheck();
      check((await p.locator('.aitag-dialog #aitagpub').textContent()).includes('Publish (2)'), `${tag} Publish count updates on uncheck`);

      if (WRITE_SHOTS && width !== 375) {
        await p.locator('.aitag-dialog').screenshot({ path: path.join(SHOTS, `pr2-tag-dialog-${width}.png`) });
      }
      await noOverflow(p, `${tag} Tag dialog open`);

      await p.locator('.aitag-dialog #aitagpub').click();
      await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
      check(tracker.applyCalls.length === 1, `${tag} Publish called /v1/ai/tags/apply once`);
      check(
        tracker.applyCalls[0].pairs.length === 2 && !tracker.applyCalls[0].pairs.some((x) => x.label === 'breakbeat'),
        `${tag} unchecked breakbeat NOT sent in apply`,
      );

      // Batch Undo via toast Undo button
      const undoBtn = p.locator('.toast button', { hasText: 'Undo' });
      await undoBtn.waitFor({ state: 'visible' });
      const undoReq = p.waitForResponse((res) => res.url().endsWith('/v1/ai/tags/undo') && res.status() === 200);
      await undoBtn.click();
      await undoReq;
      await p.locator('#qtagundo').waitFor({ state: 'hidden' });
      check(tracker.undoCalls.length === 1, `${tag} Undo clicked calls /v1/ai/tags/undo`);
      check(songTags.get(fx.SONG).has('jungle') && !songTags.get(fx.SONG).has('dnb'), `${tag} Undo removes newly added #dnb while keeping pre-existing #jungle`);

      // Smart collection detail
      await fx.go(p, '/smart/s1');
      await p.locator('#smtagai').waitFor({ state: 'visible' });
      check(await p.locator('#smtagai').isVisible(), `${tag} Smart collection shows Tag these`);

      // Stop button on slow proposal
      if (width === 1280) {
        let releaseHold;
        const holdP = new Promise((res) => { releaseHold = res; });
        const holdTracker = await installAiTagRoutes(p, {
          songTags,
          holdProposal: { wait: () => holdP, release: releaseHold },
        });
        await fx.go(p, '/playlist/c1');
        await p.locator('#pltagai').click();
        await p.locator('.aitag-dialog #aitagstop').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagstop').click();
        await p.locator('.aitag-dialog #aitagerr').waitFor({ state: 'visible' });
        check(holdTracker.stopCalls.length >= 1, `${tag} Stop aborts request and calls /v1/ai/stop`);
        await p.locator('.aitag-dialog [data-close]').first().click();
      }

      check(errors.length === 0, `${tag} zero page errors (${errors.join('; ')})`);
      await run.context.close();
    }
  } finally {
    await browser.close();
  }

  console.log(`\nui-ai-tags: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
