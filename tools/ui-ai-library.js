// PR 3 UI verification: Library review banner (one-time ask + "Not now"),
// /ideas working with AI off (groups by tag/genre/decade + incomplete albums + manual tagging + Not this),
// and AI library review (smart collection proposals matching rules, tag suggestions in user spelling,
// verified missing music, covers, Not this persistence, Stop).
// Saves Home offer + full-page 1280 and 412 screenshots when ODEION_UI_SHOTS=1.
const { chromium } = require(require.resolve('playwright', {
  paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'],
}));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'ai-library-shots'));
const WRITE_SHOTS = process.env.ODEION_UI_SHOTS === '1';

const svgCover = (bg1, bg2, label) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="120" height="120" rx="12" fill="url(#g)"/><circle cx="60" cy="60" r="34" fill="rgba(255,255,255,0.14)"/><circle cx="60" cy="60" r="10" fill="rgba(0,0,0,0.35)"/><text x="12" y="106" font-family="sans-serif" font-size="14" font-weight="700" fill="rgba(255,255,255,0.9)">${label}</text></svg>`;

const ALBUM_COVERS = {
  '1': svgCover('#243b55', '#141e30', 'AP'),
  '2': svgCover('#2b5876', '#4e4376', 'KI'),
  '3': svgCover('#834d9b', '#d04ed6', 'RS'),
  '4': svgCover('#11998e', '#38ef7d', 'TC'),
  '5': svgCover('#c31432', '#240b36', 'SC'),
  '6': svgCover('#0f2027', '#2c5364', 'DB'),
  '7': svgCover('#3a1c71', '#d76d77', 'JH'),
  '8': svgCover('#134e5e', '#71b280', 'BC'),
  missing: svgCover('#41295a', '#2f0743', 'FP'),
};

const REAL_TRACKS = [
  { id: 1, title: 'King Tubby Meets Rockers Uptown', artists: [{ id: 1, name: 'Augustus Pablo' }], album: { id: 1, title: 'King Tubby Meets Rockers Uptown', year: 1976 }, duration_ms: 198000, mbid: '041d5f47-c73e-46bc-a74d-bfcf5d57e12e', canonical_uri: 'https://musicbrainz.org/recording/041d5f47-c73e-46bc-a74d-bfcf5d57e12e' },
  { id: 2, title: 'Blurred', artists: [{ id: 2, name: 'Kiasmos' }], album: { id: 2, title: 'Blurred EP', year: 2017 }, duration_ms: 306000, mbid: 'd5fc3bf6-3c59-4c7d-ba4a-8d70fa0f04d6', canonical_uri: 'https://musicbrainz.org/recording/d5fc3bf6-3c59-4c7d-ba4a-8d70fa0f04d6' },
  { id: 3, title: 'King in My Empire', artists: [{ id: 3, name: 'Rhythm & Sound' }], album: { id: 3, title: 'Rhythm & Sound w/ the Artists', year: 2003 }, duration_ms: 356000, mbid: '686168ec-4490-49f1-8fd6-7cc76d219ee7', canonical_uri: 'https://musicbrainz.org/recording/686168ec-4490-49f1-8fd6-7cc76d219ee7' },
  { id: 4, title: 'Fisherman', artists: [{ id: 4, name: 'The Congos' }], album: { id: 4, title: 'Heart of the Congos', year: 1977 }, duration_ms: 366000, mbid: '5f1e7ea9-f876-4812-8b93-33f64f78c5d9', canonical_uri: 'https://musicbrainz.org/recording/5f1e7ea9-f876-4812-8b93-33f64f78c5d9' },
  { id: 5, title: 'Dance of the Vampires', artists: [{ id: 5, name: 'Scientist' }], album: { id: 5, title: 'Scientist Rids the World of the Evil Curse of the Vampires', year: 1981 }, duration_ms: 229000, mbid: '37a37e58-9214-4d0e-9aa2-6ea83952f5b1', canonical_uri: 'https://musicbrainz.org/recording/37a37e58-9214-4d0e-9aa2-6ea83952f5b1' },
  { id: 6, title: 'Babylon Correction', artists: [{ id: 6, name: 'Deadbeat' }], album: { id: 6, title: 'Roots and Wire', year: 2008 }, duration_ms: 296000, mbid: '6b3c6df1-6e29-4847-b15e-50f8cd5b1234', canonical_uri: 'https://musicbrainz.org/recording/6b3c6df1-6e29-4847-b15e-50f8cd5b1234' },
  { id: 7, title: 'Open Eye Signal', artists: [{ id: 7, name: 'Jon Hopkins' }], album: { id: 7, title: 'Immunity', year: 2013 }, duration_ms: 469000, mbid: '4c2bb8f3-8d17-4231-936e-c9d5c0b6f202', canonical_uri: 'https://musicbrainz.org/recording/4c2bb8f3-8d17-4231-936e-c9d5c0b6f202' },
  { id: 8, title: 'Glue', artists: [{ id: 8, name: 'Bicep' }], album: { id: 8, title: 'Bicep', year: 2017 }, duration_ms: 269000, mbid: '89f8ad45-6427-44a4-aa48-8d2f0a5c1d33', canonical_uri: 'https://musicbrainz.org/recording/89f8ad45-6427-44a4-aa48-8d2f0a5c1d33' },
];

const toRef = (t) => ({
  uri: t.canonical_uri,
  track_id: t.id,
  album_id: t.album.id,
  image: `/v1/library/albums/${t.album.id}/cover`,
  title: t.title,
  artist: t.artists[0].name,
  album: t.album.title,
  year: t.album.year,
});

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

async function checkImagesLoaded(page, containerSel, label) {
  await page.evaluate((sel) => {
    for (const im of document.querySelectorAll(`${sel} img.thumb`)) {
      im.scrollIntoView({ block: 'center' });
    }
    const main = document.querySelector('#main') || document.querySelector('main');
    if (main) main.scrollTop = 0;
  }, containerSel);
  await page.waitForFunction((sel) => {
    const imgs = [...document.querySelectorAll(`${sel} img.thumb`)];
    return imgs.length > 0 && imgs.every((im) => im.complete && im.naturalWidth > 0);
  }, containerSel, { timeout: 4000 }).catch(() => {});
  const res = await page.evaluate((sel) => {
    const imgs = [...document.querySelectorAll(`${sel} img.thumb`)];
    const broken = imgs.filter((im) => !im.complete || im.naturalWidth === 0).map((im) => im.getAttribute('src'));
    return { total: imgs.length, broken };
  }, containerSel);
  check(res.total > 0 && res.broken.length === 0, `${label}: all covers loaded (${res.total - res.broken.length}/${res.total})`);
}

async function captureFullIdeas(page, width, shotName) {
  const fullH = await page.evaluate(() => {
    const main = document.querySelector('#main') || document.querySelector('main');
    const bar = document.querySelector('.player');
    const top = document.querySelector('.topbar');
    const mh = main ? main.scrollHeight : document.documentElement.scrollHeight;
    return Math.max(900, mh + (top ? top.offsetHeight : 64) + (bar ? bar.offsetHeight : 88) + 48);
  });
  await page.setViewportSize({ width, height: fullH });
  await page.waitForTimeout(80);
  await page.screenshot({ path: path.join(SHOTS, shotName), fullPage: false });
  await page.setViewportSize({ width, height: 900 });
}

function sampleReviewBody(dismissed = false, notThis = []) {
  const hidden = new Set(notThis.map((k) => k.toLowerCase()));
  const groups = [
    {
      kind: 'tag',
      title: '#dub',
      reason: 'Your personal tag',
      count: 3,
      dismiss_key: 'tag:#dub',
      suggested_rules: {
        tags: ['dub'],
        match: 'any',
        reach: 'me',
        limit: 50,
      },
      tracks: [REAL_TRACKS[0], REAL_TRACKS[2], REAL_TRACKS[4]].map(toRef),
    },
    {
      kind: 'genre',
      title: 'Electronic',
      reason: 'Catalogue genre',
      count: 3,
      dismiss_key: 'genre:electronic',
      suggested_rules: {
        rules: [{ field: 'genre', op: 'is', value: 'Electronic' }],
        matches: 'all',
        reach: 'me',
        limit: 50,
      },
      tracks: [REAL_TRACKS[1], REAL_TRACKS[6], REAL_TRACKS[7]].map(toRef),
    },
    {
      kind: 'decade',
      title: '1970s',
      reason: 'Release decade',
      count: 2,
      dismiss_key: 'decade:1970s',
      tracks: [REAL_TRACKS[0], REAL_TRACKS[3]].map(toRef),
    },
  ].filter((g) => !hidden.has(g.dismiss_key));

  const missing_albums = [
    {
      album_title: 'Scientist Rids the World of the Evil Curse of the Vampires',
      artist: 'Scientist',
      album_id: 5,
      image: '/v1/library/albums/5/cover',
      have_tracks: 7,
      expected_tracks: 10,
      missing_tracks: [3, 5, 9],
      reason: '7 of 10 songs saved, missing #3, #5, #9',
      dismiss_key: 'missing_album:5:scientist rids the world of the evil curse of the vampires',
    },
  ].filter((m) => !hidden.has(m.dismiss_key));

  const untagged_groups = [
    {
      title: 'Untagged Dub',
      reason: 'Songs without your tags',
      count: 2,
      dismiss_key: 'untagged:untagged dub',
      tracks: [REAL_TRACKS[3], REAL_TRACKS[5]].map(toRef),
    },
  ].filter((u) => !hidden.has(u.dismiss_key));

  return {
    summary: {
      tracks: 8,
      albums: 8,
      artists: 8,
      services: ['tidal'],
      tags: [{ name: 'dub', count: 3 }, { name: 'ambient-techno', count: 2 }],
      genres: [{ name: 'Dub', count: 5 }, { name: 'Electronic', count: 3 }],
      decades: [{ decade: 2010, label: '2010s', count: 3 }, { decade: 1970, label: '1970s', count: 2 }],
      top_artists: [{ name: 'Augustus Pablo', count: 1 }, { name: 'Scientist', count: 1 }],
    },
    offer_review: !dismissed,
    dismissed,
    tracks_at_dismissal: dismissed ? 8 : null,
    dismissed_items: notThis,
    groups,
    missing_albums,
    untagged_groups,
  };
}

function installLibraryRoutes(page, opts = {}) {
  const smartCreates = [];
  const colCreates = [];
  const dismissCalls = [];
  const notThisCalls = [];
  const askCalls = [];
  const stopCalls = [];
  const tagApplyCalls = [];
  const tagUndoCalls = [];
  const notThisList = [...(opts.notThis || [])];
  let dismissed = !!opts.dismissed;
  const enabled = opts.enabled !== false;
  const configured = opts.configured !== false;
  const holdAsk = opts.holdAsk || null;

  return page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const m = req.method();
    if (!url.pathname.startsWith('/v1/')) return route.fallback();

    const coverMatch = url.pathname.match(/^\/v1\/library\/albums\/(\d+)\/cover$/);
    if (coverMatch) {
      const svg = ALBUM_COVERS[coverMatch[1]] || ALBUM_COVERS['1'];
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg });
    }
    if (url.pathname === '/v1/ai/missing-cover.svg') {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: ALBUM_COVERS.missing });
    }

    if (url.pathname === '/v1/ai/status') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          available: true,
          enabled,
          configured,
          provider: enabled && configured ? 'openai_compatible' : null,
          model: enabled && configured ? 'library-model' : '',
          running: false,
          disclosure: 'Sends your question, song details and tag names to the configured AI server.',
        }),
      });
    }
    if (url.pathname === '/v1/ai/library-review' && m === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(sampleReviewBody(dismissed, notThisList)),
      });
    }
    if (url.pathname === '/v1/ai/library-review/dismiss' && m === 'POST') {
      dismissed = true;
      dismissCalls.push(Date.now());
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ dismissed: true, tracks_at_dismissal: 8 }),
      });
    }
    if (url.pathname === '/v1/ai/library-review/not-this' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      const k = String(body.key || '').trim().toLowerCase();
      if (k && !notThisList.includes(k)) notThisList.push(k);
      notThisCalls.push(k);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, key: k, count: notThisList.length }),
      });
    }
    if (url.pathname === '/v1/ai/library-review/ask' && m === 'POST') {
      askCalls.push(Date.now());
      if (holdAsk && holdAsk.wait) await holdAsk.wait();
      const hidden = new Set(notThisList);
      const cols = [
        {
          title: '#dub',
          reason: 'Tags: #dub',
          matched_count: 3,
          image: '/v1/library/albums/1/cover',
          dismiss_key: 'ai_col:#dub',
          rules: { tags: ['dub'], match: 'any', reach: 'me', limit: 50 },
        },
      ].filter((c) => !hidden.has(c.dismiss_key));
      const tagGroups = [
        {
          title: 'Untagged Dub songs',
          reason: 'Uses your tag spelling',
          image: '/v1/library/albums/4/cover',
          dismiss_key: 'ai_tag:untagged dub songs',
          items: [
            {
              uri: REAL_TRACKS[3].canonical_uri,
              track_id: REAL_TRACKS[3].id,
              title: REAL_TRACKS[3].title,
              artist: REAL_TRACKS[3].artists[0].name,
              existing_tags: [],
              proposed: [{ label: 'roots-dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }],
            },
            {
              uri: REAL_TRACKS[5].canonical_uri,
              track_id: REAL_TRACKS[5].id,
              title: REAL_TRACKS[5].title,
              artist: REAL_TRACKS[5].artists[0].name,
              existing_tags: [],
              proposed: [{ label: 'dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }],
            },
          ],
        },
      ].filter((t) => !hidden.has(t.dismiss_key));
      const missingMusic = [
        {
          kind: 'song',
          uri: 'tidal:track:777',
          title: 'LesAlpx',
          artist: 'Floating Points',
          album: 'Crush',
          duration_ms: 281000,
          image: '/v1/ai/missing-cover.svg',
          service: 'tidal',
          reason: 'Available on TIDAL',
          dismiss_key: 'ai_missing:tidal:track:777',
        },
      ].filter((mItem) => !hidden.has(mItem.dismiss_key));
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          reply: 'Your 8 songs center on Dub and Electronic, with missing tracks on Scientist.',
          collections: cols,
          tag_groups: tagGroups,
          missing_music: missingMusic,
          dropped_count: 1,
        }),
      });
    }
    if (url.pathname === '/v1/ai/stop' && m === 'POST') {
      stopCalls.push(Date.now());
      if (holdAsk && holdAsk.release) holdAsk.release();
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"stopped":true}' });
    }
    if (url.pathname === '/v1/smart' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      smartCreates.push(body);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: `s-${smartCreates.length}`, name: body.name || 'Smart', ...body }),
      });
    }
    if (url.pathname === '/v1/playlists/from-queue' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      colCreates.push(body);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          playlist: { summary: { id: `c-${colCreates.length}`, name: body.name || 'Collection', count: (body.uris || []).length } },
          skipped: [],
        }),
      });
    }
    if (url.pathname === '/v1/ai/tag-proposals' && m === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          reply: 'Proposed tags using your spelling.',
          items: [
            {
              uri: REAL_TRACKS[3].canonical_uri,
              track_id: REAL_TRACKS[3].id,
              album_id: REAL_TRACKS[3].album.id,
              title: REAL_TRACKS[3].title,
              artist: REAL_TRACKS[3].artists[0].name,
              existing_tags: [],
              proposed: [{ label: 'roots-dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }],
            },
            {
              uri: REAL_TRACKS[5].canonical_uri,
              track_id: REAL_TRACKS[5].id,
              album_id: REAL_TRACKS[5].album.id,
              title: REAL_TRACKS[5].title,
              artist: REAL_TRACKS[5].artists[0].name,
              existing_tags: [],
              proposed: [{ label: 'dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }],
            },
          ],
        }),
      });
    }
    if (url.pathname === '/v1/ai/tags/apply' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      tagApplyCalls.push(body);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ added: body.pairs || [], skipped_existing: 0 }),
      });
    }
    if (url.pathname === '/v1/ai/tags/undo' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      tagUndoCalls.push(body);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ removed: (body.pairs || []).length }),
      });
    }
    return route.fallback();
  }).then(() => ({
    smartCreates,
    colCreates,
    dismissCalls,
    notThisCalls,
    askCalls,
    stopCalls,
    tagApplyCalls,
    tagUndoCalls,
    isDismissed: () => dismissed,
    notThisList: () => [...notThisList],
  }));
}

(async () => {
  if (WRITE_SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  try {
    // 1. Off-by-default: Home banner hidden when AI off/unconfigured, but Collections -> Ideas works fully without AI
    for (const width of [1280, 412]) {
      const mobile = width <= 430;
      const offRun = await fx.create(browser, width, {
        mobile,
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
          '/ai/status': { body: { available: true, enabled: false, configured: false, model: '', running: false, disclosure: '' } },
          '/ai/library-review': { body: sampleReviewBody(false) },
          ...fx.twoSongs,
        },
      });
      const p = offRun.page;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      const tr = await installLibraryRoutes(p, { enabled: false, configured: false });

      await fx.go(p, '/');
      await p.locator('#h-ask').waitFor({ state: 'hidden' });
      await p.waitForTimeout(120);
      check(await p.locator('#aireview-banner').count() === 0, `[${width}] off-by-default: Home review banner absent when AI is off`);

      await fx.go(p, '/collections');
      await p.locator('#plideas').waitFor({ state: 'visible' });
      await p.locator('#plideas').click();
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'visible' });
      check(await p.locator('#ideas-ai').isHidden(), `[${width}] off-by-default: /ideas hides AI section`);
      check(await p.locator('[data-untaggedai]').first().isHidden(), `[${width}] off-by-default: /ideas hides AI tag button`);
      check(await p.locator('.ideas-album-row').count() === 1, `[${width}] non-AI: incomplete album shown on /ideas`);
      await checkImagesLoaded(p, '#ideas-body', `[${width}] non-AI /ideas`);

      // Right-aligned pill on cards
      const align = await p.evaluate(() => {
        const card = document.querySelector('[data-ideagroup="0"]');
        const pill = card?.querySelector('.ideas-item-head .pill');
        if (!card || !pill) return false;
        const cb = card.getBoundingClientRect();
        const pb = pill.getBoundingClientRect();
        return pb.x + pb.width >= cb.x + cb.width - 36;
      });
      check(align, `[${width}] card count pill right-aligned`);

      // Capture full top-to-bottom non-AI screenshot BEFORE clicking anything so no toast covers cards
      if (WRITE_SHOTS) {
        await captureFullIdeas(p, width, `pr3-ideas-nonai-${width}.png`);
      }
      await noOverflow(p, `${width}px non-AI /ideas`);

      // Save smart (genre & tag), save static decade collection, and Not this + persistence across reopen
      await p.locator('[data-groupsmart="0"]').click();
      await p.locator('.toast').first().waitFor({ state: 'visible' });
      check(tr.smartCreates.length === 1 && tr.smartCreates[0].name === '#dub', `[${width}] non-AI: Save collection saves tag smart collection`);
      await p.locator('[data-groupsmart="1"]').click();
      check(tr.smartCreates.length === 2 && tr.smartCreates[1].rules?.[0]?.field === 'genre', `[${width}] non-AI: genre group saves with smart genre rule`);
      await p.locator('[data-groupsave="2"]').click();
      check(tr.colCreates.length === 1 && tr.colCreates[0].name === '1970s', `[${width}] non-AI: Save collection saves static decade group`);

      await p.locator('.ideas-album-row [data-ideanotthis]').click();
      await p.locator('.ideas-album-row').waitFor({ state: 'detached' });
      check(tr.notThisCalls.some((k) => k.startsWith('missing_album:')), `[${width}] non-AI: Not this hides incomplete album`);
      await fx.go(p, '/collections');
      await p.locator('#plideas').click();
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'visible' });
      check(await p.locator('.ideas-album-row').count() === 0, `[${width}] non-AI: Not this stays hidden when re-opening /ideas`);

      check(errors.length === 0, `[${width}] non-AI: zero pageerrors (${errors.join('; ')})`);
      await offRun.context.close();
    }

    // 2. Desktop (1280) & Mobile (412, 375) with AI on:
    //    Home "Want me to go through your music?" -> Home screenshot, "Not now" hides permanently,
    //    then fresh offer -> "Yes, take a look" -> AI proposals + covers + Not this + Tag dialog + Missing music + Stop
    for (const width of [1280, 412, 375]) {
      const mobile = width <= 430;
      const baseFixtures = {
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
            model: 'library-model',
            running: false,
            disclosure: 'Sends your question, song details and tag names to the configured AI server.',
          },
        },
        '/ai/library-review': { body: sampleReviewBody(false) },
        '/library/home': {
          body: {
            recently_played: REAL_TRACKS.slice(0, 4).map((t) => ({
              id: t.id,
              title: t.title,
              artist: t.artists[0].name,
              album: t.album.title,
              album_id: t.album.id,
              duration_ms: t.duration_ms,
              image: `/v1/library/albums/${t.album.id}/cover`,
            })),
            most_played: [],
            recently_added: REAL_TRACKS.slice(4, 8).map((t) => ({
              id: t.id,
              title: t.title,
              artist: t.artists[0].name,
              album: t.album.title,
              album_id: t.album.id,
              duration_ms: t.duration_ms,
              image: `/v1/library/albums/${t.album.id}/cover`,
            })),
          },
        },
        ...fx.twoSongs,
      };

      // Sub-pass A (desktop): Home offer banner shot + "Not now" dismisses cleanly
      if (width === 1280) {
        const dismissRun = await fx.create(browser, width, { mobile, tracks: REAL_TRACKS, fixtures: baseFixtures });
        const dp = dismissRun.page;
        const trd = await installLibraryRoutes(dp, { enabled: true, configured: true });
        await fx.go(dp, '/');
        await dp.locator('#aireview-banner').waitFor({ state: 'visible' });
        const bannerText = await dp.locator('#aireview-banner').textContent();
        check(!/your server|stays on your|keeps fresh|&amp;/i.test(bannerText), 'Home banner copy is truthful and plain');
        if (WRITE_SHOTS) {
          await dp.screenshot({ path: path.join(SHOTS, 'pr3-home-offer-1280.png'), fullPage: false });
        }
        await dp.locator('#aireview-no').click();
        await dp.locator('#aireview-banner').waitFor({ state: 'detached' });
        check(trd.dismissCalls.length === 1 && trd.isDismissed(), '1280px Not now calls /v1/ai/library-review/dismiss and hides banner');
        await dismissRun.context.close();
      }

      // Sub-pass B: "Yes, take a look" -> /ideas auto-runs AI review
      const run = await fx.create(browser, width, { mobile, tracks: REAL_TRACKS, fixtures: baseFixtures });
      const p = run.page;
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      const tr = await installLibraryRoutes(p, { enabled: true, configured: true });

      const tag = `${width}px`;
      await fx.go(p, '/');
      await p.locator('#aireview-banner').waitFor({ state: 'visible' });
      await noOverflow(p, `${tag} Home banner`);

      await p.locator('#aireview-go').click();
      await p.locator('[data-aicolcard="0"]').waitFor({ state: 'visible' });
      check(tr.askCalls.length === 1, `${tag} Yes takes a look -> /ideas auto-runs AI review`);
      check((await p.locator('#ideas-ai-res .ai-reply').textContent()).includes('8 songs'), `${tag} AI review reply rendered`);
      check((await p.locator('[data-aimiss="0"]').textContent()).includes('LesAlpx'), `${tag} verified missing music item rendered`);

      // Truthful UI & Continuation 2 checks before taking screenshot
      const ideasText = await p.locator('#ideas-body').textContent();
      const chromeText = await p.evaluate(() => [...document.querySelectorAll('#ideas-body button, #ideas-body h3, #ideas-body h4, #ideas-ai .muted.small, #ideas-ai .sub')].map((el) => el.textContent).join(' '));
      check(!/your full catalogue stays on your server|left out|keeps fresh|Tag proposals/i.test(ideasText), `${tag} /ideas avoids forbidden phrasing`);
      check(!/&/.test(chromeText), `${tag} /ideas avoids & in UI controls and headings`);
      check(ideasText.includes('Tag suggestions'), `${tag} shows Tag suggestions heading`);
      check(ideasText.includes('Stays up to date'), `${tag} shows Stays up to date note`);
      check((await p.locator('[data-aicolcard="0"] .name').textContent()).trim() === '#dub', `${tag} AI smart collection title matches rules`);
      check((await p.locator('[data-aicolcard="0"] [data-ideanotthis]').count()) === 1, `${tag} AI collection card has Not this`);
      check((await p.locator('[data-aitagcard="0"] [data-ideanotthis]').count()) === 1, `${tag} AI tag group has Not this`);
      check((await p.locator('[data-aimiss="0"] [data-ideanotthis]').count()) === 1, `${tag} AI missing music has Not this`);
      await checkImagesLoaded(p, '#ideas-body', `${tag} AI /ideas`);

      if (WRITE_SHOTS && width !== 375) {
        await captureFullIdeas(p, width, `pr3-ideas-ai-${width}.png`);
      }
      await noOverflow(p, `${tag} AI /ideas`);

      // Save AI smart collection
      await p.locator('[data-aicol="0"]').click();
      check(tr.smartCreates.length === 1 && tr.smartCreates[0].name === '#dub', `${tag} Save AI smart collection`);

      // Open PR 2 Tag proposals dialog from AI tag group -> Publish -> Undo
      await p.locator('[data-aitaggrp="0"]').click();
      await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
      await p.locator('.aitag-dialog #aitagpub').click();
      await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
      check(tr.tagApplyCalls.length === 1, `${tag} Tag group publishes via PR 2 dialog`);
      await p.locator('#ideas-tag-undo').waitFor({ state: 'visible' });
      await p.locator('#ideas-tag-undo').click();
      await p.locator('#ideas-tag-undo').waitFor({ state: 'hidden' });
      check(tr.tagUndoCalls.length === 1, `${tag} Undo last tags works from /ideas`);

      // Not this on AI missing music hides it cleanly
      await p.locator('[data-aimiss="0"] [data-ideanotthis]').click();
      await p.locator('[data-aimiss="0"]').waitFor({ state: 'detached' });
      check(tr.notThisCalls.includes('ai_missing:tidal:track:777'), `${tag} AI Not this hides missing music item`);

      // Stop button on slow review (1280px)
      if (width === 1280) {
        let rel;
        const holdP = new Promise((r) => { rel = r; });
        const holdTr = await installLibraryRoutes(p, { enabled: true, configured: true, holdAsk: { wait: () => holdP, release: rel } });
        await p.locator('#ideas-ai-run').click();
        await p.locator('#ideas-ai-stop').waitFor({ state: 'visible' });
        await p.locator('#ideas-ai-stop').click();
        await p.locator('#ideas-ai-err').waitFor({ state: 'visible' });
        check(holdTr.stopCalls.length >= 1, `${tag} Stop aborts AI library review and calls /v1/ai/stop`);
      }

      check(errors.length === 0, `${tag} zero page errors (${errors.join('; ')})`);
      await run.context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\nui-ai-library: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
