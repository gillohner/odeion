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

function makeSilentWav(seconds = 198) {
  const rate = 8000;
  const n = Math.max(1, Math.round(rate * seconds));
  const b = Buffer.alloc(44 + n, 128);
  b.write('RIFF');
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write('data', 36);
  b.writeUInt32LE(n, 40);
  return b;
}
const SILENT_WAV = makeSilentWav(198);

const makeCoverSvg = (bg1, bg2, label) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="120" height="120" rx="12" fill="url(#g)"/><circle cx="60" cy="60" r="34" fill="rgba(255,255,255,0.14)"/><circle cx="60" cy="60" r="10" fill="rgba(0,0,0,0.35)"/><text x="12" y="106" font-family="sans-serif" font-size="14" font-weight="700" fill="rgba(255,255,255,0.9)">${label}</text></svg>`;
const COVERS = {
  '1': makeCoverSvg('#243b55', '#141e30', 'AP'),
  '2': makeCoverSvg('#1e3c72', '#2a5298', 'KI'),
  '3': makeCoverSvg('#3a1c71', '#d76d77', 'RS'),
  '4': makeCoverSvg('#0f2027', '#2c5364', 'TC'),
  '5': makeCoverSvg('#2c3e50', '#4ca1af', 'SC'),
  '6': makeCoverSvg('#42275a', '#734b6d', 'DB'),
};

const REAL_TRACKS = [
  { ...fx.track, id: 1, title: 'King Tubby Meets Rockers Uptown', artists: [{ id: 1, name: 'Augustus Pablo' }], album: { id: 1, title: 'King Tubby Meets Rockers Uptown', year: 1976 }, duration_ms: 198000, image: '/v1/art/1.svg', canonical_uri: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69' },
  { ...fx.track, id: 2, title: 'Blurred', artists: [{ id: 2, name: 'Kiasmos' }], album: { id: 2, title: 'Blurred EP', year: 2017 }, duration_ms: 306000, image: '/v1/art/2.svg', canonical_uri: 'https://musicbrainz.org/recording/0d4a6c1e-5b0f-4e9a-9f3c-2a7e8b1c6d55' },
  { ...fx.track, id: 3, title: 'King in My Empire', artists: [{ id: 3, name: 'Rhythm & Sound' }], album: { id: 3, title: 'Rhythm & Sound w/ the Artists', year: 2003 }, duration_ms: 356000, image: '/v1/art/3.svg', canonical_uri: 'https://musicbrainz.org/recording/d4e5f6a7-b8c9-4012-9abc-def012345678' },
  { ...fx.track, id: 4, title: 'Fisherman', artists: [{ id: 4, name: 'The Congos' }], album: { id: 4, title: 'Heart of the Congos', year: 1977 }, duration_ms: 366000, image: '/v1/art/4.svg', canonical_uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111' },
  { ...fx.track, id: 5, title: 'Dance of the Vampires', artists: [{ id: 5, name: 'Scientist' }], album: { id: 5, title: 'Scientist Rids the World of the Evil Curse of the Vampires', year: 1981 }, duration_ms: 229000, image: '/v1/art/5.svg', canonical_uri: 'https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222' },
  { ...fx.track, id: 6, title: 'Babylon Correction', artists: [{ id: 6, name: 'Deadbeat' }], album: { id: 6, title: 'Roots and Wire', year: 2008 }, duration_ms: 296000, image: '/v1/art/6.svg', canonical_uri: 'https://musicbrainz.org/recording/66666666-6666-4666-8666-666666666666' },
];
const SIX_SUMMARY = { ...fx.summary, items: REAL_TRACKS.length };
const SIX_DETAIL = {
  summary: SIX_SUMMARY,
  playlist: { ...SIX_SUMMARY, items: REAL_TRACKS.map((t) => ({ uri: t.canonical_uri })) },
  tracks: REAL_TRACKS,
  entries: REAL_TRACKS.map((t) => ({ kind: 'track', uri: t.canonical_uri })),
  local_tracks: [],
};
const SIX_PF = {
  order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
  own_order: false,
  items: REAL_TRACKS.map((t, index) => ({
    index,
    uri: t.canonical_uri,
    title: t.title,
    artist: t.artists[0].name,
    album: t.album.title,
    image: t.image,
    track_id: t.id,
    plays_from: { service: 'library', label: 'Your library' },
    sources: [],
  })),
};
const SIX_FIXTURES = {
  '/playlists/c1': { body: SIX_DETAIL },
  '/playlists/c1/play-from': { body: SIX_PF },
  ...Object.fromEntries(REAL_TRACKS.map((t) => [`/library/tracks/${t.id}`, { body: t }])),
};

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
  const tagGetCalls = [];
  const songTags = opts.songTags || new Map();

  let enabled = opts.enabled !== false;
  let configured = opts.configured !== false;
  let holdProposal = opts.holdProposal || null;
  let failProposal = opts.failProposal || null;
  let failApply = opts.failApply || null;
  let holdUndo = opts.holdUndo || null;
  let failUndo = opts.failUndo || null;
  let holdTagGet = opts.holdTagGet || null;
  let hideInfoAi = false;
  let statusHandler = null;

  return page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const m = req.method();
    if (url.pathname.startsWith('/v1/art/') || /^\/v1\/library\/albums\/\d+\/cover$/.test(url.pathname)) {
      const mId = url.pathname.match(/\/(\d+)(?:\.svg|\/cover)$/);
      const svg = COVERS[(mId && mId[1]) || '1'] || COVERS['1'];
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg });
    }
    if (/^\/v1\/library\/tracks\/\d+\/file$/.test(url.pathname)) {
      const range = req.headers().range || '';
      const match = /bytes=(\d+)-(\d*)/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match && match[2] ? Math.min(Number(match[2]), SILENT_WAV.length - 1) : SILENT_WAV.length - 1;
      return route.fulfill({
        status: match ? 206 : 200,
        contentType: 'audio/wav',
        headers: {
          'accept-ranges': 'bytes',
          'content-length': String(end - start + 1),
          ...(match ? { 'content-range': `bytes ${start}-${end}/${SILENT_WAV.length}` } : {}),
        },
        body: SILENT_WAV.subarray(start, end + 1),
      });
    }
    if (!url.pathname.startsWith('/v1/')) return route.fallback();

    if (url.pathname === '/v1/info' && hideInfoAi) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          name: 'Fixture node',
          offline: false,
          capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home'],
          library: { tracks: REAL_TRACKS.length, albums: REAL_TRACKS.length, artists: REAL_TRACKS.length, files: REAL_TRACKS.length, missing_files: 0 },
        }),
      });
    }
    if (url.pathname === '/v1/ai/status') {
      if (statusHandler) return statusHandler(route);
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
          disclosure: 'Sends your song details and tag spellings.',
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
      const presets = [
        { existing: ['dub'], proposed: [{ label: 'roots-dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }, { label: 'melodica', reason: 'AI guess', grounded: false }] },
        { existing: [], proposed: [{ label: 'ambient-techno', reason: 'genre in the music catalogue', grounded: true }, { label: 'minimal', reason: 'AI guess', grounded: false }] },
        { existing: [], proposed: [{ label: 'dub-techno', reason: 'you already use this tag', grounded: false }] },
        { existing: [], proposed: [{ label: 'roots-reggae', reason: 'genre in the music catalogue', grounded: true }] },
        { existing: [], proposed: [{ label: 'dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }] },
        { existing: [], proposed: [{ label: 'deep-dub', reason: 'you already use this tag', grounded: false }] },
      ];
      const items = (body.items || []).map((it, idx) => {
        const pr = presets[idx] || { existing: [], proposed: [{ label: 'dub', reason: 'you already use this tag', grounded: false }] };
        return {
          uri: it.uri || fx.SONG,
          track_id: it.track_id ?? null,
          title: it.title || `Song ${idx + 1}`,
          artist: it.artist || 'Various',
          existing_tags: pr.existing,
          proposed: pr.proposed,
        };
      });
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
      if (failApply) {
        return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: failApply }) });
      }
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
      if (holdUndo && holdUndo.wait) await holdUndo.wait();
      const body = JSON.parse(req.postData() || '{}');
      undoCalls.push(body);
      if (failUndo) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: failUndo }) });
      }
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
      tagGetCalls.push(key);
      if (holdTagGet) {
        if (holdTagGet.seen) holdTagGet.seen();
        if (holdTagGet.wait) await holdTagGet.wait();
      }
      const labels = [...(songTags.get(key) || new Set(['jungle']))];
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ uri: key, tags: labels.map((l) => ({ uri: key, label: l, synced: true })), homeserver: { connected: true, lost: false } }),
      });
    }
    return route.fallback();
  }).then(() => ({
    applyCalls,
    undoCalls,
    stopCalls,
    tagGetCalls,
    setFailProposal: (v) => { failProposal = v; },
    setFailApply: (v) => { failApply = v; },
    setHoldUndo: (v) => { holdUndo = v; },
    setFailUndo: (v) => { failUndo = v; },
    setHoldTagGet: (v) => { holdTagGet = v; },
    setHideInfoAi: (v) => { hideInfoAi = !!v; },
    setEnabled: (v) => { enabled = !!v; },
    setStatusHandler: (fn) => { statusHandler = fn; },
  }));
}

(async () => {
  if (WRITE_SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({
    args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'],
  });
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
      const songTags = new Map([[fx.SONG, new Set(['dub'])]]);
      const run = await fx.create(browser, width, {
        mobile,
        realAudio: true,
        tracks: REAL_TRACKS,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: REAL_TRACKS.length, albums: REAL_TRACKS.length, artists: REAL_TRACKS.length, files: REAL_TRACKS.length, missing_files: 0 },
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
              disclosure: 'Sends song details and tag spellings.',
            },
          },
          '/smart/s1/tracks': {
            body: {
              playlist: { id: 's1', name: 'Smart Dub', tags: ['dub'], reach: 'me', match: 'any' },
              tracks: [REAL_TRACKS[0]],
              items: [{ uri: fx.SONG, track: REAL_TRACKS[0] }],
              matched: 1,
            },
          },
          ...SIX_FIXTURES,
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

      // Play collection so Queue and Now Playing hold the songs cleanly
      await p.locator('#plplay').click();
      await p.waitForFunction(() => {
        const t = document.querySelector('.player')?.textContent || '';
        return /King Tubby/i.test(t) && !/Starting on/i.test(t);
      }, null, { timeout: 5000 });
      await p.locator('#np').waitFor({ state: 'visible' });

      // Now Playing "Tag these" inside More menu and Tags tab
      await p.locator('#np .np-art, #np .np-text').first().click({ position: { x: 12, y: 12 } });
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
        if (width === 1280) {
          await p.locator('#nowplaying #nptagai').focus();
          await p.keyboard.press('Enter');
          await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
          await p.locator('.aitag-dialog #aitagpub').click();
          await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
          await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
          const npUndoBtn = p.locator('.toast button', { hasText: 'Undo' });
          await npUndoBtn.waitFor({ state: 'visible' });
          let relTagGet; let seenTagGet;
          const tagGetWait = new Promise((r) => { relTagGet = r; });
          const tagGetSeen = new Promise((r) => { seenTagGet = r; });
          tracker.setHoldTagGet({ wait: () => tagGetWait, seen: () => seenTagGet() });
          await npUndoBtn.focus();
          const undoPost = p.waitForResponse((res) => res.url().endsWith('/v1/ai/tags/undo') && res.status() === 200);
          await p.keyboard.press('Enter');
          await undoPost;
          await Promise.race([tagGetSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /v1/tags not seen after #nptagai Undo')), 15000))]);
          await new Promise((r) => setTimeout(r, 80));
          const heldToastText = await p.evaluate(() => document.querySelector('#toast')?.textContent || '');
          check(!/Removed\b/.test(heldToastText), `${tag} #nptagai Undo waits for GET /v1/tags before showing Removed toast (got ${JSON.stringify(heldToastText)})`);
          relTagGet();
          tracker.setHoldTagGet(null);
          await p.locator('.toast', { hasText: 'Removed' }).waitFor({ state: 'visible' });
          await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
          await p.waitForFunction(() => document.activeElement?.id === 'nptagai', null, { timeout: 2500 }).catch(() => {});
          const npUndoFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
          check(npUndoFocus === 'nptagai', `${tag} #nptagai Undo awaits async tags redraw and restores focus to #nptagai (got ${npUndoFocus})`);
          tracker.applyCalls.length = 0;
          tracker.undoCalls.length = 0;

          // #npmore -> Tag these -> Publish -> Undo awaits async GET /v1/tags (refreshNpTags) before toast & restores focus
          await p.locator('#nowplaying #npmore').focus();
          await p.keyboard.press('Enter');
          await p.locator('.popover.menu .pop-item', { hasText: 'Tag these' }).click();
          await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
          await p.locator('.aitag-dialog #aitagpub').click();
          await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
          const moreUndoBtn = p.locator('.toast button', { hasText: 'Undo' });
          await moreUndoBtn.waitFor({ state: 'visible' });
          let relMoreTagGet; let seenMoreTagGet;
          const moreTagGetWait = new Promise((r) => { relMoreTagGet = r; });
          const moreTagGetSeen = new Promise((r) => { seenMoreTagGet = r; });
          tracker.setHoldTagGet({ wait: () => moreTagGetWait, seen: () => seenMoreTagGet() });
          await moreUndoBtn.focus();
          const moreUndoPost = p.waitForResponse((res) => res.url().endsWith('/v1/ai/tags/undo') && res.status() === 200);
          await p.keyboard.press('Enter');
          await moreUndoPost;
          await Promise.race([moreTagGetSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /v1/tags not seen after #npmore Tag these Undo')), 15000))]);
          await new Promise((r) => setTimeout(r, 80));
          const moreHeldToast = await p.evaluate(() => document.querySelector('#toast')?.textContent || '');
          check(!/Removed\b/.test(moreHeldToast), `${tag} #npmore Tag these Undo waits for GET /v1/tags before showing Removed toast (got ${JSON.stringify(moreHeldToast)})`);
          relMoreTagGet();
          tracker.setHoldTagGet(null);
          await p.locator('.toast', { hasText: 'Removed' }).waitFor({ state: 'visible' });
          await p.waitForFunction(() => document.activeElement?.id === 'npmore', null, { timeout: 2500 }).catch(() => {});
          const moreUndoFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
          check(moreUndoFocus === 'npmore', `${tag} #npmore Tag these Undo restores focus to #npmore (got ${moreUndoFocus})`);
          tracker.applyCalls.length = 0;
          tracker.undoCalls.length = 0;
        }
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
      await p.locator('.aitag-dialog #aitagres').waitFor({ state: 'visible' });
      await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
      await p.waitForFunction(() => [...document.querySelectorAll('.aitag-dialog .ai-tag-head img.thumb')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 4000 }).catch(() => {});
      check(tracker.applyCalls.length === 0, `${tag} nothing published before clicking Publish`);
      const dlgInfo = await p.evaluate(() => {
        const chks = [...document.querySelectorAll('.aitag-dialog .ai-tag-chk')];
        const txt = document.querySelector('.aitag-dialog')?.textContent || '';
        const imgs = [...document.querySelectorAll('.aitag-dialog .ai-tag-head .thumbwrap img.thumb')];
        return {
          total: chks.length,
          checkedCount: chks.filter((c) => c.checked).length,
          guessChecked: chks[1]?.checked,
          covers: imgs.length,
          coversLoaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
          hasPublicNote: /Published tags are public/i.test(document.querySelector('.aitag-dialog .aitag-pubnote')?.textContent || ''),
          hasLeftOutNoise: /left out/i.test(txt),
          hasBoilerplateReply: /Proposed tags using your spelling/i.test(txt),
        };
      });
      check(dlgInfo.total === 8 && dlgInfo.checkedCount === 4 && dlgInfo.guessChecked === false, `${tag} song-grounded pre-ticked (4), AI and vocab-only guesses unticked (${dlgInfo.checkedCount}/${dlgInfo.total})`);
      check(dlgInfo.covers === 6 && dlgInfo.coversLoaded === 6, `${tag} all 6 song headers show loaded covers (${dlgInfo.coversLoaded}/${dlgInfo.covers})`);
      check(!dlgInfo.hasLeftOutNoise && !dlgInfo.hasBoilerplateReply, `${tag} noise/boilerplate lines removed`);
      check(dlgInfo.hasPublicNote, `${tag} public tag notice shown near Publish`);

      if (WRITE_SHOTS && width !== 375) {
        await p.waitForFunction(() => !/Starting on/i.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
        await p.screenshot({ path: path.join(SHOTS, `pr2-tag-dialog-${width}.png`) });
      }
      await noOverflow(p, `${tag} Tag dialog open`);

      await p.locator('.aitag-dialog .ai-tag-chk').nth(2).uncheck();
      check((await p.locator('.aitag-dialog #aitagpub').textContent()).includes('Publish (3)'), `${tag} Publish count updates on uncheck`);

      await p.locator('.aitag-dialog #aitagpub').click();
      await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
      check(tracker.applyCalls.length === 1, `${tag} Publish called /v1/ai/tags/apply once`);
      check(
        tracker.applyCalls[0].pairs.length === 3
          && !tracker.applyCalls[0].pairs.some((x) => ['melodica', 'minimal', 'dub-techno', 'deep-dub', 'ambient-techno'].includes(x.label)),
        `${tag} unticked guesses (including vocab-only) and unchecked tag NOT sent in apply`,
      );

      // Batch Undo via toast Undo button
      const undoBtn = p.locator('.toast button', { hasText: 'Undo' });
      await undoBtn.waitFor({ state: 'visible' });
      const undoReq = p.waitForResponse((res) => res.url().endsWith('/v1/ai/tags/undo') && res.status() === 200);
      await undoBtn.click();
      await undoReq;
      await p.locator('#qtagundo').waitFor({ state: 'hidden' });
      check(tracker.undoCalls.length === 1, `${tag} Undo clicked calls /v1/ai/tags/undo`);
      check(songTags.get(fx.SONG).has('dub') && !songTags.get(fx.SONG).has('roots-dub'), `${tag} Undo removes newly added #roots-dub while keeping pre-existing #dub`);

      // Failed Publish keeps .aitag-dialog open with selections intact and shows error inline & in view in #aitagerr
      await p.locator('#qtag').click();
      await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
      const checkedBeforeFail = await p.locator('.aitag-dialog .ai-tag-chk:checked').count();
      tracker.setFailApply('homeserver unavailable during publish');
      await p.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await p.locator('.aitag-dialog #aitagpub').scrollIntoViewIfNeeded();
      await p.locator('.aitag-dialog #aitagpub').click();
      await p.locator('.aitag-dialog #aitagerr').waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
      const applyErrState = await p.evaluate(() => {
        const err = document.querySelector('.aitag-dialog #aitagerr');
        const dlg = document.querySelector('dialog[open].aitag-dialog');
        const er = err ? err.getBoundingClientRect() : null;
        const dr = dlg ? dlg.getBoundingClientRect() : null;
        return {
          open: !!dlg,
          errHidden: !err || !!err.hidden,
          errText: err?.textContent?.trim() || '',
          inView: !!(er && dr && er.top >= Math.max(0, dr.top - 1) && er.bottom <= Math.min(innerHeight, dr.bottom) + 1),
          checkedCount: document.querySelectorAll('.aitag-dialog .ai-tag-chk:checked').length,
          toast: document.querySelector('#toast')?.textContent?.trim() || '',
        };
      });
      check(
        applyErrState.open && !applyErrState.errHidden && /homeserver unavailable during publish/.test(applyErrState.errText)
          && applyErrState.inView && applyErrState.checkedCount === checkedBeforeFail && !applyErrState.toast,
        `${tag} failed Publish shows error in view in #aitagerr and preserves selections (${JSON.stringify(applyErrState)})`,
      );
      tracker.setFailApply(null);
      await p.locator('.aitag-dialog [data-close]').first().click();
      await p.locator('.aitag-dialog').waitFor({ state: 'detached' });

      // Smart collection detail
      await fx.go(p, '/smart/s1');
      await p.locator('#smtagai').waitFor({ state: 'visible' });
      check(await p.locator('#smtagai').isVisible(), `${tag} Smart collection shows Tag these`);

      // If aiReady() turns false before fillNpPubky finishes with focusInfo.kind === 'ai', focus falls back to #nptagadd
      if (width === 1280) {
        await p.locator('#np .np-art, #np .np-text').first().click({ position: { x: 12, y: 12 } });
        await p.locator('#nowplaying [data-npsheet="tags"]:visible').first().click();
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #nptagai').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });

        let relAiOffTagGet; let seenAiOffTagGet;
        const aiOffTagGetWait = new Promise((r) => { relAiOffTagGet = r; });
        const aiOffTagGetSeen = new Promise((r) => { seenAiOffTagGet = r; });
        tracker.setHoldTagGet({ wait: () => aiOffTagGetWait, seen: () => seenAiOffTagGet() });
        const undoBtnOff = p.locator('.toast button', { hasText: 'Undo' });
        await undoBtnOff.waitFor({ state: 'visible' });
        await undoBtnOff.focus();
        await p.keyboard.press('Enter');
        await Promise.race([aiOffTagGetSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /v1/tags not seen during ai-off Undo')), 15000))]);

        tracker.setHideInfoAi(true);
        const infoOff = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await infoOff;
        relAiOffTagGet();
        tracker.setHoldTagGet(null);
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'hidden' });
        await p.waitForFunction(() => document.activeElement?.id === 'nptagadd', null, { timeout: 3000 }).catch(() => {});
        const fallbackFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(fallbackFocus === 'nptagadd', `${tag} #nptagai hidden mid-fillNpPubky falls back to #nptagadd via besideField() (got ${fallbackFocus})`);
        tracker.setHideInfoAi(false);
        await p.waitForTimeout(120);
        const infoOn = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await infoOn;

        // Also test renderNowPlaying() npRestore() path: focus #nptagai, drop AI via /v1/info wake, resize 1280 -> 700
        await p.locator('#nowplaying [data-npsheet="tags"]:visible').first().click();
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #nptagai').focus();
        tracker.setHideInfoAi(true);
        await p.waitForTimeout(120);
        const infoOffNp = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await infoOffNp;
        let relResizeTagGet; let seenResizeTagGet;
        const resizeTagWait = new Promise((r) => { relResizeTagGet = r; });
        const resizeTagSeen = new Promise((r) => { seenResizeTagGet = r; });
        tracker.setHoldTagGet({ wait: () => resizeTagWait, seen: () => seenResizeTagGet() });
        await p.setViewportSize({ width: 700, height: 900 });
        await Promise.race([resizeTagSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /v1/tags not seen on Now playing resize')), 15000))]);
        relResizeTagGet();
        tracker.setHoldTagGet(null);
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'hidden' });
        await p.waitForFunction(() => document.activeElement?.id === 'nptagadd', null, { timeout: 3000 }).catch(() => {});
        const resizeFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(resizeFocus === 'nptagadd', `${tag} #nptagai hidden across renderNowPlaying npRestore falls back to #nptagadd (got ${resizeFocus})`);
        await p.setViewportSize({ width: 1280, height: 900 });
        tracker.setHideInfoAi(false);
        await p.waitForTimeout(120);
        const infoOn2 = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await infoOn2;

        // Direct syncAiTagControls() focus fallback: focus #nptagai and refresh /v1/ai/status -> enabled: false
        await p.locator('#nowplaying [data-npsheet="tags"]:visible').first().click();
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #nptagai').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffNp = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffNp;
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement?.id === 'nptagadd', null, { timeout: 3000 }).catch(() => {});
        const syncNpFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncNpFocus === 'nptagadd', `${tag} syncAiTagControls() moves focus from hidden #nptagai to #nptagadd on AI disable (got ${syncNpFocus})`);
        const npMoreOffAria = await p.locator('#nowplaying #npmore').getAttribute('aria-label') || '';
        check(!/tag these/i.test(npMoreOffAria), `${tag} syncAiTagControls() drops tag these from #npmore aria-label on AI disable (${npMoreOffAria})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnNp = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnNp;
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible', timeout: 3000 });
        const npMoreOnAria = await p.locator('#nowplaying #npmore').getAttribute('aria-label') || '';
        check(/tag these/i.test(npMoreOnAria), `${tag} syncAiTagControls() restores tag these in #npmore aria-label on AI enable (${npMoreOnAria})`);
        await p.locator('#npclose').click();

        // Collection #pltagai focus preservation when AI turns off via syncAiTagControls()
        await fx.go(p, '/playlist/c1');
        await p.locator('#pltagai').waitFor({ state: 'visible' });
        await p.locator('#pltagai').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffPl = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffPl;
        await p.locator('#pltagai').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && document.activeElement.id !== 'pltagai', null, { timeout: 3000 }).catch(() => {});
        const syncPlFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncPlFocus === 'plplay', `${tag} syncAiTagControls() moves focus from hidden #pltagai to #plplay on AI disable (got ${syncPlFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnPl = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnPl;
        await p.locator('#pltagai').waitFor({ state: 'visible', timeout: 3000 });

        // Smart collection #smtagai focus preservation when AI turns off via syncAiTagControls()
        await fx.go(p, '/smart/s1');
        await p.locator('#smtagai').waitFor({ state: 'visible' });
        await p.locator('#smtagai').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffSm = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffSm;
        await p.locator('#smtagai').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && document.activeElement.id !== 'smtagai', null, { timeout: 3000 }).catch(() => {});
        const syncSmFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncSmFocus === 'smplay', `${tag} syncAiTagControls() moves focus from hidden #smtagai to #smplay on AI disable (got ${syncSmFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnSm = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnSm;
        await p.locator('#smtagai').waitFor({ state: 'visible', timeout: 3000 });

        // Queue #qtag focus preservation when AI turns off via syncAiTagControls() (skips hidden #qask)
        await p.evaluate(() => {
          window.history.pushState({ v: 'queue' }, '', '/queue');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'queue' } }));
        });
        await p.locator('#qtag').waitFor({ state: 'visible' });
        await p.locator('#qtag').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffQ = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffQ;
        await p.locator('#qtag').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && document.activeElement.id !== 'qtag', null, { timeout: 3000 }).catch(() => {});
        const syncQFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncQFocus === 'qsave', `${tag} syncAiTagControls() moves focus from hidden #qtag to #qsave on AI disable (got ${syncQFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnQ = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnQ;
        await p.locator('#qtag').waitFor({ state: 'visible', timeout: 3000 });

        // Stale /v1/ai/status response settling after a newer wake keeps #qtag visible & focused
        let relStaleStatus; let seenStaleStatus;
        const staleStatusWait = new Promise((r) => { relStaleStatus = r; });
        const staleStatusSeen = new Promise((r) => { seenStaleStatus = r; });
        let statusN = 0;
        tracker.setStatusHandler(async (route) => {
          statusN += 1;
          const n = statusN;
          if (n === 1) {
            seenStaleStatus();
            await staleStatusWait;
            return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' });
          }
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              available: true,
              enabled: true,
              configured: true,
              provider: 'openai_compatible',
              model: 'tag-model',
              running: false,
              disclosure: 'Sends your song details and tag spellings.',
            }),
          });
        });
        await p.locator('#qtag').focus();
        await p.waitForTimeout(120);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await Promise.race([staleStatusSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('first /v1/ai/status not sent')), 5000))]);
        await p.waitForTimeout(120);
        const freshStatusRes = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await freshStatusRes;
        relStaleStatus();
        await p.waitForTimeout(120);
        tracker.setStatusHandler(null);
        const afterStaleStatus = await p.evaluate(() => ({
          id: document.activeElement?.id || document.activeElement?.tagName || 'none',
          qtagHidden: !!document.querySelector('#qtag')?.hidden,
        }));
        check(afterStaleStatus.id === 'qtag' && !afterStaleStatus.qtagHidden, `${tag} stale 503 /v1/ai/status after newer 200 keeps #qtag visible and focused (${JSON.stringify(afterStaleStatus)})`);

        // Queue #qask and topbar #askopen focus preservation when AI turns off via syncAiControls()
        await p.locator('#qask').waitFor({ state: 'visible', timeout: 3000 });
        await p.locator('#qask').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffQAsk = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffQAsk;
        await p.locator('#qask').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && document.activeElement.id !== 'qask', null, { timeout: 3000 }).catch(() => {});
        const syncQAskFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncQAskFocus === 'qsave', `${tag} syncAiControls() moves focus from hidden #qask to #qsave on AI disable (got ${syncQAskFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnQAsk = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnQAsk;
        await p.locator('#askopen').waitFor({ state: 'visible', timeout: 3000 });
        await p.locator('#askopen').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffTop = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffTop;
        await p.locator('#askopen').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && document.activeElement.id !== 'askopen', null, { timeout: 3000 }).catch(() => {});
        const syncTopFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncTopFocus === 'search', `${tag} syncAiControls() moves focus from hidden #askopen to #search on AI disable (got ${syncTopFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnTop = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnTop;
        await p.locator('#askopen').waitFor({ state: 'visible', timeout: 3000 });

        // Home #h-ask and #h-aireview focus preservation on wake (staying focused when enabled, moving to #hedit when disabled)
        // Also verify an in-flight /v1/ai/library-review?offer=1 is deduplicated across a quick wake,
        // and recovers on a later wake after the stalled request times out
        let offerCalls = 0;
        let relOffer1; let seenOffer1;
        const offer1Wait = new Promise((r) => { relOffer1 = r; });
        const offer1Seen = new Promise((r) => { seenOffer1 = r; });
        await p.route('**/v1/ai/library-review*', async (r) => {
          offerCalls += 1;
          if (offerCalls === 1) {
            seenOffer1();
            await offer1Wait;
            return r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }).catch(() => {});
          }
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              offer_review: true,
              dismissed: false,
              summary: { tracks: 6, albums: 6, artists: 6, tags: [{ name: 'dub', count: 1 }] },
              groups: [],
              missing_albums: [],
              untagged_groups: [],
              dismissed_items: [],
            }),
          });
        });
        await fx.go(p, '/');
        await Promise.race([offer1Seen, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /v1/ai/library-review?offer=1 not sent')), 5000))]);
        await p.waitForTimeout(120);
        const statusDuringOffer = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusDuringOffer;
        await p.waitForTimeout(60);
        check(offerCalls === 1, `${tag} wake during in-flight /v1/ai/library-review?offer=1 deduplicates request (offerCalls=${offerCalls})`);
        await p.waitForTimeout(4200);
        const statusAfterOfferTimeout = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusAfterOfferTimeout;
        await p.locator('#aireview-go').waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
        const recoveredOfferVisible = await p.locator('#aireview-go').isVisible();
        check(offerCalls === 2 && recoveredOfferVisible, `${tag} stalled /v1/ai/library-review?offer=1 times out so a later wake recovers (offerCalls=${offerCalls}, visible=${recoveredOfferVisible})`);
        relOffer1();
        await p.locator('#h-ask').waitFor({ state: 'visible', timeout: 3000 });
        await p.locator('#aireview-go').waitFor({ state: 'visible', timeout: 3000 });
        await p.locator('#aireview-go').focus();
        await p.waitForTimeout(120);
        const statusStayRev = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusStayRev;
        await p.waitForTimeout(60);
        const stayRevFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(stayRevFocus === 'aireview-go', `${tag} mountAiReviewBanner() keeps #aireview-go focused on wake when AI stays enabled (got ${stayRevFocus})`);
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffRev = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffRev;
        await p.locator('#h-aireview').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement?.id === 'hedit', null, { timeout: 3000 }).catch(() => {});
        const syncRevFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncRevFocus === 'hedit', `${tag} syncAiControls() moves focus from hidden #h-aireview to #hedit on AI disable (got ${syncRevFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnHome = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnHome;
        await p.locator('#h-ask').waitFor({ state: 'visible', timeout: 3000 });
        await p.locator('#h-ask').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffHomeAsk = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffHomeAsk;
        await p.locator('#h-ask').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement?.id === 'hedit', null, { timeout: 3000 }).catch(() => {});
        const syncHomeAskFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(syncHomeAskFocus === 'hedit', `${tag} syncAiControls() moves focus from hidden #h-ask to #hedit on AI disable (got ${syncHomeAskFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnHome2 = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnHome2;
        await p.unroute('**/v1/ai/library-review*');
        await p.evaluate(() => {
          window.history.pushState({ v: 'queue' }, '', '/queue');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'queue' } }));
        });
        await p.locator('#qtag').waitFor({ state: 'visible', timeout: 3000 });

        // Library ideas #ideas-tag-undo and [data-untaggedai] focus preservation when AI turns off via syncAiTagControls() / syncAiControls()
        await p.locator('#qtag').click();
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.route('**/v1/ai/library-review*', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            summary: { tracks: 2, albums: 1, artists: 1, tags: [{ name: 'dub', count: 1 }] },
            groups: [],
            missing_albums: [],
            untagged_groups: [{
              key: 'untagged:1',
              title: 'Untagged Dubs',
              reason: '1 song',
              tracks: [REAL_TRACKS[0]],
            }],
            dismissed_items: [],
          }),
        }));
        await p.evaluate(() => {
          window.history.pushState({ v: 'ideas' }, '', '/ideas');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'ideas' } }));
        });
        await p.locator('#ideas-tag-undo').waitFor({ state: 'visible' });
        await p.locator('#ideas-tag-undo').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffIdeas = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffIdeas;
        await p.locator('#ideas-ai').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && !document.activeElement.closest('#ideas-ai'), null, { timeout: 3000 }).catch(() => {});
        const syncIdeasFocus = await p.evaluate(() => ({
          tag: document.activeElement?.tagName || '',
          tagChip: document.activeElement?.dataset?.ideatag || '',
          inIdeasAi: !!document.activeElement?.closest('#ideas-ai'),
          inMain: !!document.querySelector('#main')?.contains(document.activeElement),
        }));
        check(syncIdeasFocus.inMain && !syncIdeasFocus.inIdeasAi && syncIdeasFocus.tagChip === 'dub', `${tag} syncAiTagControls() moves focus out of hidden #ideas-ai from #ideas-tag-undo to #ideas-body button (${JSON.stringify(syncIdeasFocus)})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnIdeas = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnIdeas;
        await p.locator('#ideas-tag-undo').waitFor({ state: 'visible', timeout: 3000 });

        await p.locator('[data-untaggedai="0"]').waitFor({ state: 'visible', timeout: 3000 });
        await p.locator('[data-untaggedai="0"]').focus();
        tracker.setEnabled(false);
        await p.waitForTimeout(120);
        const statusOffUntagged = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOffUntagged;
        await p.locator('[data-untaggedai="0"]').waitFor({ state: 'hidden', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement?.dataset?.untaggedman === '0', null, { timeout: 3000 }).catch(() => {});
        const syncUntaggedFocus = await p.evaluate(() => document.activeElement?.dataset?.untaggedman || document.activeElement?.tagName || 'none');
        check(syncUntaggedFocus === '0', `${tag} syncAiControls() moves focus from hidden [data-untaggedai="0"] to [data-untaggedman="0"] on AI disable (got ${syncUntaggedFocus})`);
        tracker.setEnabled(true);
        await p.waitForTimeout(120);
        const statusOnUntagged = p.waitForResponse((res) => res.url().endsWith('/v1/ai/status') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusOnUntagged;
        await p.locator('#ideas-tag-undo').waitFor({ state: 'visible', timeout: 3000 });
        await p.locator('#ideas-tag-undo').click();
        await p.locator('#ideas-tag-undo').waitFor({ state: 'hidden', timeout: 3000 });
      }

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

    // 3. Phone (360x740) at 100% & 200% text zoom: touch targets >= 44px, toolbar & groups unclipped/uncrushed,
    // loading focus preserved, #npmore opener focus restored, and stale track onApplied guarded
    for (const zoom of [1, 2]) {
      const tag = `[phone-360-z${zoom}]`;
      const songTags = new Map([
        [REAL_TRACKS[0].canonical_uri, new Set(['dub'])],
        [REAL_TRACKS[1].canonical_uri, new Set(['techno'])],
        ['track:1', new Set(['dub'])],
        ['track:2', new Set(['techno'])],
      ]);
      const run = await fx.create(browser, 360, {
        mobile: true,
        touch: true,
        realAudio: true,
        tracks: REAL_TRACKS,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: REAL_TRACKS.length, albums: REAL_TRACKS.length, artists: REAL_TRACKS.length, files: REAL_TRACKS.length, missing_files: 0 },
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
              disclosure: 'Sends song details and tag spellings.',
            },
          },
          ...SIX_FIXTURES,
        },
      });
      const p = run.page;
      await p.setViewportSize({ width: 360, height: 740 });
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      let releaseProp;
      const holdP = new Promise((res) => { releaseProp = res; });
      const routes = await installAiTagRoutes(p, {
        songTags,
        holdProposal: zoom === 2 ? { wait: () => holdP } : null,
      });

      await fx.go(p, '/playlist/c1');
      if (zoom > 1) await p.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
      await p.locator('#pltagai').waitFor({ state: 'visible' });
      await p.locator('#pltagai').click();

      if (zoom === 2) {
        await p.locator('.aitag-dialog #aitagstop').waitFor({ state: 'visible' });
        const loading = await p.evaluate(() => {
          const d = document.querySelector('.aitag-dialog');
          const close = d.querySelector('.ai-head [data-close]').getBoundingClientRect();
          const stop = d.querySelector('#aitagstop').getBoundingClientRect();
          const spin = d.querySelector('#aitagload .spin').getBoundingClientRect();
          return {
            overflow: d.scrollWidth > d.clientWidth,
            closeW: Math.round(close.width), closeH: Math.round(close.height),
            stopH: Math.round(stop.height),
            spinW: Math.round(spin.width),
          };
        });
        check(!loading.overflow, `${tag} loading dialog has no horizontal overflow`);
        check(loading.closeW >= 44 && loading.closeH >= 44, `${tag} close button >= 44x44 (${loading.closeW}x${loading.closeH})`);
        check(loading.stopH >= 44, `${tag} Stop button >= 44px tall (${loading.stopH})`);
        check(loading.spinW >= 14, `${tag} loading spinner stays round (${loading.spinW}px wide)`);

        // Move focus to Cancel while loading; resolving proposals must keep focus on Cancel
        await p.locator('.aitag-dialog #aitagfoot [data-close]').focus();
        releaseProp();
        await p.locator('.aitag-dialog #aitagres').waitFor({ state: 'visible' });
        const stayedCancel = await p.evaluate(() => document.activeElement?.closest('#aitagfoot [data-close]') !== null);
        check(stayedCancel, `${tag} resolving proposals keeps user focus on Cancel`);
      } else {
        await p.locator('.aitag-dialog #aitagres').waitFor({ state: 'visible' });
      }

      const layout = await p.evaluate(() => {
        const d = document.querySelector('.aitag-dialog');
        const dr = d.getBoundingClientRect();
        const cs = getComputedStyle(d);
        const innerRight = dr.right - parseFloat(cs.borderRightWidth || 0) - parseFloat(cs.paddingRight || 0);
        const close = d.querySelector('.ai-head [data-close]').getBoundingClientRect();
        const none = d.querySelector('#aitagnone').getBoundingClientRect();
        const all = d.querySelector('#aitagall').getBoundingClientRect();
        const groups = d.querySelector('.ai-tag-groups').getBoundingClientRect();
        const firstRow = d.querySelector('.ai-tag-row').getBoundingClientRect();
        return {
          overflow: d.scrollWidth > d.clientWidth,
          closeW: Math.round(close.width), closeH: Math.round(close.height),
          allH: Math.round(all.height), noneH: Math.round(none.height),
          noneFits: none.right <= innerRight + 1,
          groupsH: Math.round(groups.height),
          firstRowVisible: firstRow.height >= 44 && firstRow.bottom <= groups.bottom + 1,
        };
      });
      check(!layout.overflow, `${tag} loaded dialog has no horizontal overflow`);
      check(layout.closeW >= 44 && layout.closeH >= 44, `${tag} loaded close button >= 44x44 (${layout.closeW}x${layout.closeH})`);
      check(layout.allH >= 44 && layout.noneH >= 44, `${tag} Select all / Clear >= 44px tall (${layout.allH}, ${layout.noneH})`);
      check(layout.noneFits, `${tag} Clear button is unclipped inside dialog right edge`);
      check(layout.groupsH >= 150 && layout.firstRowVisible, `${tag} tag proposals list stays uncrushed with first row visible (groups ${layout.groupsH}px)`);
      await p.locator('.aitag-dialog #aitagfoot [data-close]').click();
      await p.locator('.aitag-dialog').waitFor({ state: 'detached' });

      if (zoom === 1) {
        // Now playing More menu -> Tag these: Cancel restores focus to #npmore, and track switch guards onApplied
        await p.locator('#plplay').click();
        await p.waitForFunction(() => /King Tubby/i.test(document.querySelector('.player')?.textContent || '') && !/Starting on/i.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 5000 });
        await p.locator('#np').click();
        await p.locator('#nowplaying #npmore').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #npmore').focus();
        await p.keyboard.press('Enter');
        await p.locator('.popover.menu .pop-item', { hasText: 'Tag these' }).click();
        await p.locator('.aitag-dialog #aitagres').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagfoot [data-close]').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        const backToMore = await p.evaluate(() => document.activeElement?.id === 'npmore');
        check(backToMore, `${tag} closing Tag these from #npmore restores focus to #npmore`);

        // Re-open Tag these from #npmore on track 1, advance track via Next (detaching the old #npmore),
        // then cancel: focus must still return to the redrawn #npmore
        await p.locator('#nowplaying #npmore').click();
        await p.locator('.popover.menu .pop-item', { hasText: 'Tag these' }).click();
        await p.locator('.aitag-dialog #aitagres').waitFor({ state: 'visible' });
        await p.evaluate(() => document.querySelector('#nowplaying [data-npt="next"]')?.click());
        await p.waitForFunction(() => /Blurred/i.test(document.querySelector('#nowplaying .np-titles')?.textContent || ''), null, { timeout: 5000 });
        await p.locator('.aitag-dialog #aitagfoot [data-close]').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        check(await p.evaluate(() => document.activeElement?.id === 'npmore'), `${tag} closing Tag these after Now playing redraw restores focus to #npmore`);

        // Re-open Tag these from #npmore on track 2, open More sheet so #nppubky is mounted, switch back to track 1,
        // wait for track 1 tags in #nppubky, then Publish track 2's proposals: track 1's #dub must NOT be overwritten
        await p.locator('#nowplaying #npmore').click();
        await p.locator('.popover.menu .pop-item', { hasText: 'Tag these' }).click();
        await p.locator('.aitag-dialog #aitagres').waitFor({ state: 'visible' });
        await p.evaluate(() => {
          document.querySelector('#nowplaying [data-npt="prev"]')?.click();
          document.querySelector('#nowplaying .np-dock [data-npsheet="more"]')?.click();
        });
        await p.waitForFunction(() => /King Tubby/i.test(document.querySelector('#nowplaying .np-titles')?.textContent || ''), null, { timeout: 5000 });
        await p.locator('#nppubky .ptag').first().waitFor({ state: 'visible' });
        const tagGetsBeforePub = routes.tagGetCalls.length;
        const applyDone = p.waitForResponse((res) => new URL(res.url()).pathname === '/v1/ai/tags/apply' && res.request().method() === 'POST', { timeout: 5000 });
        await p.locator('.aitag-dialog #aitagpub').click();
        await applyDone;
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.evaluate(() => new Promise((r) => queueMicrotask(() => setTimeout(r, 0))));
        const tagGetsAfterPub = routes.tagGetCalls.slice(tagGetsBeforePub);
        const npTags = await p.locator('#nppubky .ptag .ptag-l').allTextContents();
        check(tagGetsAfterPub.length === 0 && npTags.some((t) => /^dub\b/i.test(t.trim())) && !npTags.some((t) => /ambient-techno|techno|jungle/i.test(t)), `${tag} Publish after track switch with #nppubky open does not refresh or overwrite track 1 tags (${tagGetsAfterPub.length} /tags GET, ${JSON.stringify(npTags)})`);
        await p.locator('#nowplaying #npgrab').click();
        await p.locator('#nowplaying #npbsheet').waitFor({ state: 'hidden' });

        // Toast Undo after Publishing from #npmore restores focus to #npmore instead of body
        const npUndoToast = p.locator('.toast .toast-act');
        await npUndoToast.waitFor({ state: 'visible' });
        await npUndoToast.focus();
        const npUndoDone = p.waitForResponse((res) => new URL(res.url()).pathname === '/v1/ai/tags/undo' && res.request().method() === 'POST', { timeout: 5000 });
        await p.keyboard.press('Enter');
        await npUndoDone;
        await p.waitForFunction(() => document.activeElement?.id === 'npmore', null, { timeout: 3000 }).catch(() => {});
        const npUndoFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(npUndoFocus === 'npmore', `${tag} toast Undo after #npmore Tag these restores focus to #npmore (got ${npUndoFocus})`);

        // Opening #npbsheet while toast is up marks #npmore inert; toast Undo must land inside #npbsheet (never BODY)
        await p.locator('#nowplaying #npmore').click();
        await p.locator('.popover.menu .pop-item', { hasText: 'Tag these' }).click();
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.locator('#nowplaying .np-dock [data-npsheet="more"]').click();
        await p.locator('#nowplaying #npbsheet').waitFor({ state: 'visible' });
        const sheetToast = p.locator('.toast .toast-act');
        await sheetToast.waitFor({ state: 'visible' });
        await sheetToast.focus();
        const sheetTagsDone = p.waitForResponse((res) => new URL(res.url()).pathname === '/v1/tags' && res.request().method() === 'GET', { timeout: 5000 });
        const sheetUndoDone = p.waitForResponse((res) => new URL(res.url()).pathname === '/v1/ai/tags/undo' && res.request().method() === 'POST', { timeout: 5000 });
        await p.keyboard.press('Enter');
        await sheetUndoDone;
        await sheetTagsDone;
        await p.evaluate(() => new Promise((r) => queueMicrotask(() => setTimeout(r, 0))));
        await p.waitForFunction(() => document.activeElement?.closest('#npbsheet') !== null, null, { timeout: 3000 }).catch(() => {});
        const sheetUndoFocus = await p.evaluate(() => ({
          inSheet: !!document.activeElement?.closest('#npbsheet'),
          id: document.activeElement?.id || '',
          tag: document.activeElement?.tagName || '',
        }));
        check(sheetUndoFocus.inSheet, `${tag} toast Undo with #npbsheet open (#npmore inert) focuses inside #npbsheet (${JSON.stringify(sheetUndoFocus)})`);
        await p.locator('#nowplaying #npgrab').click();
        await p.locator('#nowplaying #npbsheet').waitFor({ state: 'hidden' });

        // Phone (360) #nptagai hidden mid-fillNpPubky: keyboard activation lands on #nptagadd, tap lands on [data-np-tag]
        await p.locator('#nowplaying .np-dock [data-npsheet="more"]').click();
        await p.locator('#nowplaying #npbsheet').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #nptagai').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        let relPhoneKeyTagGet; let seenPhoneKeyTagGet;
        const phoneKeyWait = new Promise((r) => { relPhoneKeyTagGet = r; });
        const phoneKeySeen = new Promise((r) => { seenPhoneKeyTagGet = r; });
        routes.setHoldTagGet({ wait: () => phoneKeyWait, seen: () => seenPhoneKeyTagGet() });
        const phoneKeyUndo = p.locator('.toast .toast-act');
        await phoneKeyUndo.waitFor({ state: 'visible' });
        await phoneKeyUndo.focus();
        await p.keyboard.press('Enter');
        await Promise.race([phoneKeySeen, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /v1/tags not seen on phone key Undo')), 15000))]);
        routes.setHideInfoAi(true);
        const phoneInfoOff1 = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await phoneInfoOff1;
        relPhoneKeyTagGet();
        routes.setHoldTagGet(null);
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'hidden' });
        await p.waitForFunction(() => document.activeElement?.id === 'nptagadd', null, { timeout: 3000 }).catch(() => {});
        const phoneKeyFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none');
        check(phoneKeyFocus === 'nptagadd', `${tag} #nptagai hidden after keyboard Undo on phone lands on #nptagadd (got ${phoneKeyFocus})`);

        routes.setHideInfoAi(false);
        await p.waitForTimeout(120);
        const phoneInfoOn1 = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await phoneInfoOn1;
        await p.locator('#nowplaying #npgrab').click();
        await p.locator('#nowplaying #npbsheet').waitFor({ state: 'hidden' });
        await p.locator('#nowplaying .np-dock [data-npsheet="more"]').click();
        await p.locator('#nowplaying #npbsheet').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'visible' });
        await p.locator('#nowplaying #nptagai').click();
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        let relPhoneTapTagGet; let seenPhoneTapTagGet;
        const phoneTapWait = new Promise((r) => { relPhoneTapTagGet = r; });
        const phoneTapSeen = new Promise((r) => { seenPhoneTapTagGet = r; });
        routes.setHoldTagGet({ wait: () => phoneTapWait, seen: () => seenPhoneTapTagGet() });
        const phoneTapUndo = p.locator('.toast .toast-act');
        await phoneTapUndo.waitFor({ state: 'visible' });
        await phoneTapUndo.click();
        await Promise.race([phoneTapSeen, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /v1/tags not seen on phone tap Undo')), 15000))]);
        routes.setHideInfoAi(true);
        const phoneInfoOff2 = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await phoneInfoOff2;
        relPhoneTapTagGet();
        routes.setHoldTagGet(null);
        await p.locator('#nowplaying #nptagai').waitFor({ state: 'hidden' });
        await p.waitForFunction(() => !!document.activeElement?.matches?.('[data-np-tag], #nptagbtn'), null, { timeout: 3000 }).catch(() => {});
        const phoneTapFocus = await p.evaluate(() => ({
          isTag: !!document.activeElement?.matches?.('[data-np-tag]'),
          id: document.activeElement?.id || '',
          tag: document.activeElement?.tagName || '',
        }));
        check(phoneTapFocus.isTag, `${tag} #nptagai hidden after tap Undo on phone lands on [data-np-tag] instead of #nptagadd (${JSON.stringify(phoneTapFocus)})`);
        routes.setHideInfoAi(false);
        await p.waitForTimeout(120);
        const phoneInfoOn2 = p.waitForResponse((res) => res.url().endsWith('/v1/info') && res.status() === 200);
        await p.evaluate(() => window.dispatchEvent(new Event('focus')));
        await phoneInfoOn2;
        await p.locator('#nowplaying #npgrab').click();
        await p.locator('#nowplaying #npbsheet').waitFor({ state: 'hidden' });
        await p.locator('#npclose').click();

        // Queue #qtagundo and toast Undo keep keyboard focus on #qtag (never body), including when Undo fails
        await p.evaluate(() => {
          window.history.pushState({ v: 'queue' }, '', '/queue');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'queue' } }));
        });
        await p.locator('#qtag').waitFor({ state: 'visible' });
        await p.locator('#qtag').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.locator('#qtagundo').waitFor({ state: 'visible' });
        await p.locator('#qtagundo').focus();
        await p.keyboard.press('Enter');
        await p.locator('#qtagundo').waitFor({ state: 'hidden' });
        await p.waitForFunction(() => document.activeElement?.id === 'qtag', null, { timeout: 3000 }).catch(() => {});
        const qUndoFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(qUndoFocus === 'qtag', `${tag} #qtagundo restores focus to #qtag (got ${qUndoFocus})`);

        // Toast Undo on Queue (both error and success) restores focus to #qtag; user acting mid-flight keeps focus
        await p.locator('#qtag').click();
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        routes.setFailUndo('undo failed');
        const qToastFail = p.locator('.toast .toast-act');
        await qToastFail.waitFor({ state: 'visible' });
        await qToastFail.focus();
        await p.keyboard.press('Enter');
        await p.waitForFunction(() => document.activeElement?.id === 'qtag', null, { timeout: 3000 }).catch(() => {});
        const qToastFailFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(qToastFailFocus === 'qtag', `${tag} failed toast Undo on Queue restores focus to #qtag (got ${qToastFailFocus})`);
        routes.setFailUndo(null);
        await p.locator('#qtagundo').waitFor({ state: 'visible' });
        let releaseSlowUndo;
        const slowUndoP = new Promise((res) => { releaseSlowUndo = res; });
        routes.setHoldUndo({ wait: () => slowUndoP });
        await p.locator('#qtagundo').focus();
        await p.keyboard.press('Enter');
        // Paired guard alongside positive restore checks above: clicking non-focusable bottomnav padding
        // while Undo is in flight drops focus to BODY, so watchAct must not steal it back to #qtag.
        await p.locator('#bottomnav').click({ position: { x: 2, y: 2 } });
        releaseSlowUndo();
        await p.locator('#qtagundo').waitFor({ state: 'hidden' });
        const keptUserActed = await p.evaluate(() => document.activeElement?.tagName || '');
        check(keptUserActed === 'BODY', `${tag} #qtagundo does not steal focus when user clicks elsewhere while Undo is in flight (got ${keptUserActed})`);
        routes.setHoldUndo(null);

        await p.locator('#qtag').click();
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        const qToastOk = p.locator('.toast .toast-act');
        await qToastOk.waitFor({ state: 'visible' });
        await qToastOk.focus();
        await p.keyboard.press('Enter');
        await p.locator('#qtagundo').waitFor({ state: 'hidden' });
        await p.waitForFunction(() => document.activeElement?.id === 'qtag', null, { timeout: 3000 }).catch(() => {});
        const qToastOkFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(qToastOkFocus === 'qtag', `${tag} toast Undo on Queue restores focus to #qtag (got ${qToastOkFocus})`);

        // Library ideas (#ideas-tag-undo) keeps focus inside #main across redraw instead of body
        let failIdeasReview = false;
        let reviewBody = {
          summary: { tracks: 2, albums: 1, artists: 1, tags: [] },
          groups: [],
          missing_albums: [],
          untagged_groups: [{
            key: 'untagged:1',
            title: 'Untagged Dubs',
            reason: '2 songs',
            tracks: [REAL_TRACKS[0]],
          }],
          dismissed_items: [],
        };
        await p.route('**/v1/ai/library-review', async (r) => {
          if (r.request().method() === 'GET') {
            if (failIdeasReview) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'library review unavailable' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reviewBody) });
          }
          return r.fallback();
        });
        await fx.go(p, '/ideas');
        await p.locator('[data-untaggedai="0"]').waitFor({ state: 'visible' });
        await p.locator('[data-untaggedai="0"]').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.locator('#ideas-tag-undo').waitFor({ state: 'visible' });
        await p.locator('#ideas-tag-undo').focus();
        await p.keyboard.press('Enter');
        await p.locator('#ideas-tag-undo').waitFor({ state: 'hidden' });
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && document.querySelector('#main')?.contains(document.activeElement), null, { timeout: 3000 }).catch(() => {});
        const ideasUndoFocus = await p.evaluate(() => ({
          inMain: !!document.querySelector('#main')?.contains(document.activeElement),
          tag: document.activeElement?.tagName,
          id: document.activeElement?.id || '',
        }));
        check(ideasUndoFocus.inMain && ideasUndoFocus.tag !== 'BODY', `${tag} #ideas-tag-undo keeps focus inside #main (${JSON.stringify(ideasUndoFocus)})`);

        // Library ideas: #ideas-tag-undo (regression) and toast Undo (fails pre-fix when fallback
        // lands outside #ideas-body) move focus to #ideas-retry when GET /ai/library-review fails.
        await p.locator('[data-untaggedai="0"]').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.locator('#ideas-tag-undo').waitFor({ state: 'visible' });
        failIdeasReview = true;
        await p.locator('#ideas-tag-undo').focus();
        await p.keyboard.press('Enter');
        await p.locator('#ideas-retry').waitFor({ state: 'visible' });
        await p.waitForFunction(() => document.activeElement?.id === 'ideas-retry', null, { timeout: 3000 }).catch(() => {});
        const ideasUndoFailId = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check(ideasUndoFailId === 'ideas-retry', `${tag} #ideas-tag-undo moves focus to #ideas-retry on GET /ai/library-review error (got ${ideasUndoFailId})`);

        failIdeasReview = false;
        await p.locator('#ideas-retry').click();
        await p.locator('[data-untaggedai="0"]').waitFor({ state: 'visible' });
        await p.locator('[data-untaggedai="0"]').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.evaluate(() => { const sec = document.querySelector('#ideas-ai'); if (sec) sec.hidden = true; const card = document.querySelector('[data-untagged="0"]'); if (card) card.remove(); });
        failIdeasReview = true;
        const ideasToastUndo = p.locator('.toast .toast-act');
        await ideasToastUndo.waitFor({ state: 'visible' });
        await ideasToastUndo.focus();
        await p.keyboard.press('Enter');
        await p.locator('#ideas-retry').waitFor({ state: 'visible' });
        await p.waitForFunction(() => document.activeElement?.id === 'ideas-retry', null, { timeout: 3000 }).catch(() => {});
        const ideasToastFailId = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check(ideasToastFailId === 'ideas-retry', `${tag} toast Undo on /ideas moves focus to #ideas-retry when fallback landed outside #ideas-body (got ${ideasToastFailId})`);
        failIdeasReview = false;

        // Stale Library ideas Undo must not steal focus onto #ideas-retry if the user navigated away and back via history.
        await p.locator('#ideas-retry').click();
        await p.locator('[data-untaggedai="0"]').waitFor({ state: 'visible' });
        await p.locator('[data-untaggedai="0"]').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.locator('#ideas-tag-undo').waitFor({ state: 'visible' });
        let releaseStaleIdeasUndo;
        const staleIdeasUndoP = new Promise((res) => { releaseStaleIdeasUndo = res; });
        routes.setHoldUndo({ wait: () => staleIdeasUndoP });
        await p.locator('#ideas-tag-undo').focus();
        await p.keyboard.press('Enter');
        await p.evaluate(() => {
          window.history.pushState({ v: 'queue' }, '', '/queue');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'queue' } }));
        });
        await p.locator('#qtag').waitFor({ state: 'visible' });
        await p.evaluate(() => {
          window.history.pushState({ v: 'ideas' }, '', '/ideas');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { v: 'ideas' } }));
        });
        await p.locator('[data-untaggedai="0"]').waitFor({ state: 'visible' });
        await p.locator('#main [data-back]').focus();
        failIdeasReview = true;
        releaseStaleIdeasUndo();
        await p.locator('#ideas-retry').waitFor({ state: 'visible' });
        await p.waitForFunction(() => document.activeElement?.id === 'ideas-retry', null, { timeout: 500 }).catch(() => {});
        const staleUndoFocus = await p.evaluate(() => ({
          id: document.activeElement?.id || '',
          isBack: !!document.activeElement?.matches?.('#main [data-back]'),
        }));
        check(staleUndoFocus.isBack && staleUndoFocus.id !== 'ideas-retry', `${tag} stale Library ideas Undo after popstate back/forward does not steal focus to #ideas-retry (${JSON.stringify(staleUndoFocus)})`);
        routes.setHoldUndo(null);
        failIdeasReview = false;

        // Album page (/album/lib-1) Selection bar -> Tag these -> Publish -> toast Undo uses focusPage() (H1, not BODY)
        await p.route('**/v1/item/album/lib-1', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            kind: 'album',
            id: 'lib-1',
            source: 'Your library',
            source_id: 'library',
            connect: [],
            reading: false,
            pending: false,
            versions: [],
            also_on: [],
            open_on: [],
            related: [],
            concerts: [],
            albums: [],
            about: [],
            target: { album_id: 1 },
            title: 'King Tubby Meets Rockers Uptown',
            artist: { name: 'Augustus Pablo', id: 'lib-1' },
            album: null,
            year: 1976,
            image: '/v1/art/1.svg',
            plays_from: { service: 'library', kind: 'album', id: '1', label: 'Your library', url: null, mode: 'full' },
            total_ms: 504000,
            songs: [
              { no: 1, title: REAL_TRACKS[0].title, artist: 'Augustus Pablo', duration_ms: 198000, uri: null, track_id: 1, page: null, image: '/v1/art/1.svg', id: 'lib-1', artist_id: 'lib-1', album: 'King Tubby Meets Rockers Uptown', album_id: 'lib-1', versions: [] },
              { no: 2, title: REAL_TRACKS[1].title, artist: 'Kiasmos', duration_ms: 306000, uri: null, track_id: 2, page: null, image: '/v1/art/1.svg', id: 'lib-2', artist_id: 'lib-2', album: 'King Tubby Meets Rockers Uptown', album_id: 'lib-1', versions: [] },
            ],
            section: 'albums',
          }),
        }));
        await fx.go(p, '/album/lib-1');
        const albSel = p.locator('#isongs button', { hasText: 'Select' }).first();
        await albSel.waitFor({ state: 'visible' });
        await albSel.click();
        await p.locator('#isongs .selbox input').first().check();
        await p.locator('.selbar [data-sel="tag-ai"]').click();
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').click();
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        const albToastUndo = p.locator('.toast .toast-act');
        await albToastUndo.waitFor({ state: 'visible' });
        await albToastUndo.focus();
        await p.keyboard.press('Enter');
        await p.waitForFunction(() => document.activeElement && document.activeElement !== document.body && document.querySelector('#main')?.contains(document.activeElement), null, { timeout: 3000 }).catch(() => {});
        const albUndoFocus = await p.evaluate(() => ({
          inMain: !!document.querySelector('#main')?.contains(document.activeElement),
          tag: document.activeElement?.tagName,
        }));
        check(albUndoFocus.inMain && albUndoFocus.tag === 'H1', `${tag} toast Undo after Album selection Tag these focuses H1 via focusPage() (${JSON.stringify(albUndoFocus)})`);

        // Smart collection (/smart/sm1) #smtagai -> Publish -> toast Undo while GET /smart/sm1/tracks
        // is slow (redraws in place without wiping #main to skeleton): focus must return to the redrawn #smtagai, not BODY.
        let releaseSlowSmart = null;
        let onSlowSmartHit = null;
        let failSmartTracks = false;
        await p.route('**/v1/smart/sm1/tracks', async (r) => {
          if (releaseSlowSmart) {
            if (onSlowSmartHit) { const hit = onSlowSmartHit; onSlowSmartHit = null; hit(); }
            await new Promise((res) => { const old = releaseSlowSmart; releaseSlowSmart = () => { old(); res(); }; });
          }
          if (failSmartTracks) {
            return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'smart tracks unavailable' }) });
          }
          return r.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              playlist: { id: 'sm1', name: 'Dub tags', tags: ['dub'], reach: 'me', match: 'any', items: 2 },
              items: [
                { uri: REAL_TRACKS[0].canonical_uri, title: REAL_TRACKS[0].title, artist: 'Augustus Pablo', track_id: 1, plays_from: { service: 'library', label: 'Your library' } },
                { uri: REAL_TRACKS[1].canonical_uri, title: REAL_TRACKS[1].title, artist: 'Kiasmos', track_id: 2, plays_from: { service: 'library', label: 'Your library' } },
              ],
              matched: 2,
              partial: false,
            }),
          });
        });
        await fx.go(p, '/smart/sm1');
        await p.locator('#smtagai').waitFor({ state: 'visible' });
        await p.locator('#smtagai').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        let slowSmartTimer = null;
        const slowSmartHit = new Promise((res, rej) => {
          onSlowSmartHit = () => { clearTimeout(slowSmartTimer); res(); };
          slowSmartTimer = setTimeout(() => rej(new Error('Timeout waiting for slow GET /smart/sm1/tracks redraw')), 3000);
        });
        releaseSlowSmart = () => {};
        const smToastUndo = p.locator('.toast .toast-act');
        await smToastUndo.waitFor({ state: 'visible' });
        await p.evaluate(() => { const b = document.querySelector('#smtagai'); if (b) b.dataset.beforeUndo = '1'; });
        await smToastUndo.focus();
        await p.keyboard.press('Enter');
        await slowSmartHit;
        await new Promise((r) => setTimeout(r, 80));
        releaseSlowSmart();
        releaseSlowSmart = null;
        await p.locator('#smtagai:not([data-before-undo])').waitFor({ state: 'visible', timeout: 3000 });
        await p.waitForFunction(() => document.activeElement?.id === 'smtagai' && !document.activeElement?.dataset?.beforeUndo, null, { timeout: 3000 }).catch(() => {});
        const smUndoFocus = await p.evaluate(() => ({
          id: document.activeElement?.id || '',
          tag: document.activeElement?.tagName || '',
          stale: !!document.activeElement?.dataset?.beforeUndo,
        }));
        check(smUndoFocus.id === 'smtagai' && !smUndoFocus.stale, `${tag} toast Undo on Smart collection waits for redraw and restores focus to #smtagai (${JSON.stringify(smUndoFocus)})`);

        // Smart collection toast Undo when GET /smart/sm1/tracks fails (including when an earlier
        // redraw already failed and left #main without #smtagai/H1): focus lands on [data-failed] [data-retry],
        // and when a subsequent Undo redraw succeeds from that error state, focus returns to #smtagai.
        await p.locator('#smtagai').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        failSmartTracks = true;
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.locator('#main [data-failed] [data-retry]').waitFor({ state: 'visible' });
        const smFailToastUndo = p.locator('.toast .toast-act');
        await smFailToastUndo.waitFor({ state: 'visible' });
        await smFailToastUndo.focus();
        await p.keyboard.press('Enter');
        await p.locator('#main [data-failed] [data-retry]').waitFor({ state: 'visible' });
        await p.waitForFunction(() => !!document.activeElement?.matches?.('#main [data-failed] [data-retry]'), null, { timeout: 3000 }).catch(() => {});
        const smFailFocus = await p.evaluate(() => ({
          tag: document.activeElement?.tagName || '',
          id: document.activeElement?.id || '',
          isRetry: !!document.activeElement?.matches?.('#main [data-failed] [data-retry]'),
        }));
        check(smFailFocus.isRetry, `${tag} toast Undo on Smart collection moves focus to [data-failed] [data-retry] on GET /smart/sm1/tracks error (${JSON.stringify(smFailFocus)})`);
        await p.locator('#main [data-failed] [data-retry]').focus();
        failSmartTracks = false;
        await p.keyboard.press('Enter');
        await p.locator('#smtagai').waitFor({ state: 'visible' });

        await p.locator('#smtagai').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
        failSmartTracks = true;
        await p.locator('.aitag-dialog #aitagpub').focus();
        await p.keyboard.press('Enter');
        await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
        await p.locator('#main [data-failed] [data-retry]').waitFor({ state: 'visible' });
        failSmartTracks = false;
        const smRecoverToastUndo = p.locator('.toast .toast-act');
        await smRecoverToastUndo.waitFor({ state: 'visible' });
        await smRecoverToastUndo.focus();
        await p.keyboard.press('Enter');
        await p.locator('#smtagai').waitFor({ state: 'visible' });
        await p.waitForFunction(() => document.activeElement?.id === 'smtagai', null, { timeout: 3000 }).catch(() => {});
        const smRecoverFocus = await p.evaluate(() => ({
          tag: document.activeElement?.tagName || '',
          id: document.activeElement?.id || '',
        }));
        check(smRecoverFocus.id === 'smtagai', `${tag} toast Undo on Smart collection from error state returns focus to #smtagai on recovery (${JSON.stringify(smRecoverFocus)})`);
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
