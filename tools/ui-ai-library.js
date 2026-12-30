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
  '9': svgCover('#3b4371', '#f3904f', 'HA'),
  '10': svgCover('#2c3e50', '#4ca1af', 'UP'),
  '11': svgCover('#42275a', '#734b6d', 'MO'),
  '12': svgCover('#1f4037', '#99f2c8', 'FT'),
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
  { id: 9, title: 'Do You Love My Music', artists: [{ id: 9, name: 'Horace Andy' }], album: { id: 9, title: 'In the Light', year: 1977 }, duration_ms: 215000, mbid: '44444444-4444-4444-8444-444444444444', canonical_uri: 'https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444' },
  { id: 10, title: 'Curly Dub', artists: [{ id: 10, name: 'The Upsetters' }], album: { id: 10, title: 'Super Ape', year: 1976 }, duration_ms: 255000, mbid: '55555555-5555-4555-8555-555555555555', canonical_uri: 'https://musicbrainz.org/recording/55555555-5555-4555-8555-555555555555' },
  { id: 11, title: 'Pattern 1', artists: [{ id: 11, name: 'Moritz von Oswald Trio' }], album: { id: 11, title: 'Vertical Ascent', year: 2009 }, duration_ms: 312000, mbid: '33333333-3333-4333-8333-333333333333', canonical_uri: 'https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333' },
  { id: 12, title: 'Two Thousand and Seventeen', artists: [{ id: 12, name: 'Four Tet' }], album: { id: 12, title: 'New Energy', year: 2017 }, duration_ms: 252000, mbid: '77777777-7777-4777-8777-777777777773', canonical_uri: 'https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777773' },
];
const LIB_COUNTS = { tracks: 24, albums: 12, artists: 12 };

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
      count: 9,
      dismiss_key: 'tag:#dub',
      suggested_rules: {
        tags: ['dub'],
        match: 'any',
        reach: 'me',
        limit: 1000,
      },
      tracks: [REAL_TRACKS[0], REAL_TRACKS[2], REAL_TRACKS[4], REAL_TRACKS[9]].map(toRef),
    },
    {
      kind: 'genre',
      title: 'Dub',
      reason: 'Catalogue genre',
      count: 18,
      dismiss_key: 'genre:dub',
      suggested_rules: {
        rules: [{ field: 'genre', op: 'is', value: 'Dub' }],
        matches: 'all',
        reach: 'me',
        limit: 1000,
      },
      tracks: [REAL_TRACKS[0], REAL_TRACKS[3], REAL_TRACKS[4], REAL_TRACKS[8]].map(toRef),
    },
    {
      kind: 'genre',
      title: 'Electronic',
      reason: 'Catalogue genre',
      count: 6,
      dismiss_key: 'genre:electronic',
      suggested_rules: {
        rules: [{ field: 'genre', op: 'is', value: 'Electronic' }],
        matches: 'all',
        reach: 'me',
        limit: 1000,
      },
      tracks: [REAL_TRACKS[1], REAL_TRACKS[6], REAL_TRACKS[7], REAL_TRACKS[11]].map(toRef),
    },
    {
      kind: 'decade',
      title: '1970s',
      reason: 'Release decade',
      count: 8,
      dismiss_key: 'decade:1970s',
      suggested_rules: {
        rules: [{ field: 'year', op: 'between', value: 1970, to: 1979 }],
        matches: 'all',
        reach: 'me',
        limit: 1000,
      },
      tracks: [REAL_TRACKS[0], REAL_TRACKS[3], REAL_TRACKS[8], REAL_TRACKS[9]].map(toRef),
    },
  ].filter((g) => !hidden.has(g.dismiss_key));

  const missing_albums = [
    {
      album_title: 'Scientist Rids the World of the Evil Curse of the Vampires',
      artist: 'Scientist',
      album_id: 5,
      image: '/v1/library/albums/5/cover',
      have_tracks: 7,
      missing_tracks: [3, 5, 9],
      reason: '7 songs saved, missing #3, #5, #9',
      dismiss_key: 'missing_album:5:scientist rids the world of the evil curse of the vampires',
    },
  ].filter((m) => !hidden.has(m.dismiss_key));

  const untagged_groups = [
    {
      title: 'Untagged Dub',
      reason: 'Songs without your tags',
      count: 4,
      dismiss_key: 'untagged:untagged dub',
      tracks: [REAL_TRACKS[3], REAL_TRACKS[5], REAL_TRACKS[8], REAL_TRACKS[4]].map(toRef),
    },
  ].filter((u) => !hidden.has(u.dismiss_key));

  return {
    summary: {
      tracks: LIB_COUNTS.tracks,
      albums: LIB_COUNTS.albums,
      artists: LIB_COUNTS.artists,
      services: ['tidal'],
      tags: [{ name: 'dub', count: 9 }, { name: 'ambient-techno', count: 4 }],
      genres: [{ name: 'Dub', count: 18 }, { name: 'Electronic', count: 6 }],
      decades: [
        { decade: 1970, label: '1970s', count: 8 },
        { decade: 1980, label: '1980s', count: 7 },
        { decade: 2010, label: '2010s', count: 5 },
        { decade: 2000, label: '2000s', count: 4 },
      ],
      top_artists: [{ name: 'Scientist', count: 7 }, { name: 'Augustus Pablo', count: 2 }],
    },
    offer_review: !dismissed,
    dismissed,
    tracks_at_dismissal: dismissed ? LIB_COUNTS.tracks : null,
    dismissed_items: notThis,
    groups,
    missing_albums,
    untagged_groups,
  };
}

function installLibraryRoutes(page, opts = {}) {
  const smartCreates = [];
  const savedSmarts = [];
  const colCreates = [];
  const savedCols = [];
  const dismissCalls = [];
  const notThisCalls = [];
  const askCalls = [];
  const stopCalls = [];
  const reviewCalls = [];
  const tagApplyCalls = [];
  const tagUndoCalls = [];
  const notThisList = [...(opts.notThis || [])];
  let dismissed = !!opts.dismissed;
  const enabled = opts.enabled !== false;
  const configured = opts.configured !== false;
  const holdAsk = opts.holdAsk || null;
  let holdReview = opts.holdReview || null;
  let holdSmart = opts.holdSmart || null;
  let holdCol = opts.holdCol || null;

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
      reviewCalls.push(url.search || '');
      if (holdReview && holdReview.wait) await holdReview.wait;
      const body = opts.reviewBody ? opts.reviewBody(dismissed, notThisList) : sampleReviewBody(dismissed, notThisList);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    }
    if (url.pathname === '/v1/ai/library-review/dismiss' && m === 'POST') {
      dismissed = true;
      dismissCalls.push(Date.now());
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ dismissed: true, tracks_at_dismissal: LIB_COUNTS.tracks }),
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
          title: 'Dub, 1975 to 1985',
          reason: 'Stays up to date',
          matched_count: 15,
          image: '/v1/library/albums/1/cover',
          dismiss_key: 'ai_col:dub, 1975 to 1985',
          rules: {
            rules: [
              { field: 'genre', op: 'is', value: 'Dub' },
              { field: 'year', op: 'between', value: 1975, to: 1985 },
            ],
            matches: 'all',
            reach: 'me',
            limit: 1000,
          },
        },
        // Duplicate of non-AI #dub below: must be suppressed by UI dedup so it is shown once!
        {
          title: '#dub',
          reason: 'Tags: #dub',
          matched_count: 9,
          image: '/v1/library/albums/1/cover',
          dismiss_key: 'ai_col:#dub',
          rules: { tags: ['dub'], match: 'any', reach: 'me', limit: 1000 },
        },
      ].filter((c) => !hidden.has(c.dismiss_key));
      const tagGroups = [
        {
          title: '1970s Roots Dub',
          reason: '#roots-dub #dub',
          image: '/v1/library/albums/4/cover',
          dismiss_key: 'ai_tag:v1:1970s-roots-dub-sample',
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
              uri: REAL_TRACKS[8].canonical_uri,
              track_id: REAL_TRACKS[8].id,
              title: REAL_TRACKS[8].title,
              artist: REAL_TRACKS[8].artists[0].name,
              existing_tags: [],
              proposed: [{ label: 'dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }],
            },
          ],
        },
        // Duplicate of non-AI Untagged Dub below (same 4 songs): must be shown once!
        {
          title: 'Untagged Dub songs',
          reason: '#dub',
          image: '/v1/library/albums/4/cover',
          dismiss_key: 'ai_tag:v1:untagged-dub-sample',
          items: [REAL_TRACKS[3], REAL_TRACKS[5], REAL_TRACKS[8], REAL_TRACKS[4]].map((t) => ({
            uri: t.canonical_uri,
            track_id: t.id,
            title: t.title,
            artist: t.artists[0].name,
            existing_tags: [],
            proposed: [{ label: 'dub', reason: 'genre in the music catalogue; you use this tag', grounded: true }],
          })),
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
          reply: 'Your 24 songs center on 1970s–80s Dub and Electronic, with 3 songs missing on Scientist.',
          collections: cols,
          tag_groups: tagGroups,
          missing_music: missingMusic,
          dropped_count: 0,
        }),
      });
    }
    if (url.pathname === '/v1/ai/stop' && m === 'POST') {
      stopCalls.push(Date.now());
      if (holdAsk && holdAsk.release) holdAsk.release();
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"stopped":true}' });
    }
    if (url.pathname === '/v1/smart' && m === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(savedSmarts) });
    }
    if (url.pathname === '/v1/smart' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      if (holdSmart && holdSmart.wait) await holdSmart.wait;
      smartCreates.push(body);
      const created = { id: `s-${smartCreates.length}`, name: body.name || 'Smart', ...body };
      savedSmarts.push(created);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(created),
      });
    }
    if (url.pathname === '/v1/playlists' && m === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(savedCols) });
    }
    if (url.pathname === '/v1/playlists/from-queue' && m === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      if (holdCol && holdCol.wait) await holdCol.wait;
      colCreates.push(body);
      const summary = { id: `c-${colCreates.length}`, name: body.name || 'Collection', count: (body.uris || []).length };
      savedCols.push(summary);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          playlist: { summary },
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
    reviewCalls,
    tagApplyCalls,
    tagUndoCalls,
    isDismissed: () => dismissed,
    notThisList: () => [...notThisList],
    setHoldReview: (h) => { holdReview = h; },
    setHoldSmart: (h) => { holdSmart = h; },
    setHoldCol: (h) => { holdCol = h; },
  }));
}

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

(async () => {
  if (WRITE_SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ args: ZOOM_ARGS });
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
              library: { tracks: LIB_COUNTS.tracks, albums: LIB_COUNTS.albums, artists: LIB_COUNTS.artists, files: LIB_COUNTS.tracks, missing_files: 0 },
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

      // Phone layout check: below 600 px album row buttons sit under text and album name is not truncated
      if (mobile) {
        const albumBox = await p.evaluate(() => {
          const row = document.querySelector('.ideas-album-row');
          const grow = row?.querySelector('.grow')?.getBoundingClientRect();
          const name = row?.querySelector('.name');
          const act = row?.querySelector('.ai-actions')?.getBoundingClientRect();
          return {
            below: !!(grow && act && act.y >= grow.y + grow.height - 2),
            notCut: !!(name && name.scrollWidth <= name.clientWidth + 1),
          };
        });
        check(albumBox.below, `[${width}] album row buttons sit below text on phone`);
        check(albumBox.notCut, `[${width}] album name is not cut horizontally on phone`);
      }

      // 1970s decade card shows Stays up to date and saves via /v1/smart
      const decadeSub = await p.locator('[data-ideagroup="3"] .sub').textContent();
      check(decadeSub.includes('Stays up to date'), `[${width}] non-AI: 1970s card shows Stays up to date`);

      // Save smart (tag, genre, decade), and Not this + persistence across reopen
      await p.locator('[data-groupsmart="0"]').click();
      await p.locator('.toast').first().waitFor({ state: 'visible' });
      check(tr.smartCreates.length === 1 && tr.smartCreates[0].name === '#dub' && tr.smartCreates[0].limit === 1000, `[${width}] non-AI: Save collection saves tag smart collection with limit 1000`);
      await p.locator('[data-groupsmart="1"]').click();
      await p.locator('.toast').filter({ hasText: 'Saved “Dub”' }).waitFor({ timeout: 5000 });
      check(tr.smartCreates.length === 2 && tr.smartCreates[1].rules?.[0]?.field === 'genre', `[${width}] non-AI: genre group saves with smart genre rule`);
      await p.locator('[data-groupsmart="3"]').click();
      await p.locator('.toast').filter({ hasText: 'Saved “1970s”' }).waitFor({ timeout: 5000 });
      check(tr.smartCreates.length === 3 && tr.smartCreates[2].name === '1970s' && tr.smartCreates[2].rules?.[0]?.field === 'year', `[${width}] non-AI: decade group saves with smart year rule`);

      await p.locator('.ideas-album-row [data-ideanotthis]').click();
      await p.locator('.ideas-album-row').waitFor({ state: 'detached' });
      check(tr.notThisCalls.some((k) => k.startsWith('missing_album:')), `[${width}] non-AI: Not this hides incomplete album`);
      let releaseSmartHold;
      tr.setHoldSmart({ wait: new Promise((res) => { releaseSmartHold = res; }) });
      await p.locator('[data-groupsmart="2"]').click();
      await p.evaluate(() => { history.pushState(null, '', '/collections'); dispatchEvent(new PopStateEvent('popstate')); });
      await p.locator('#smartnew').waitFor({ state: 'visible' });
      releaseSmartHold();
      tr.setHoldSmart(null);
      await p.locator('#toast .toast-act').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      await p.locator('[data-smart="s-4"]').waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
      const ideasToCol = await p.evaluate(() => ({
        hasTile: !!document.querySelector('[data-smart="s-4"]'),
        act: document.querySelector('#toast .toast-act')?.textContent?.trim() || null,
      }));
      check(ideasToCol.hasTile && ideasToCol.act === 'Open collection', `[${width}] non-AI: navigating to Collections while saving smart idea updates Collections and keeps Open collection (${JSON.stringify(ideasToCol)})`);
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
            library: { tracks: LIB_COUNTS.tracks, albums: LIB_COUNTS.albums, artists: LIB_COUNTS.artists, files: LIB_COUNTS.tracks, missing_files: 0 },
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
      check(tr.reviewCalls.includes('?offer=1'), `${tag} Home banner checks offer via ?offer=1`);
      await noOverflow(p, `${tag} Home banner`);

      await p.locator('#aireview-go').click();
      await p.locator('[data-aicolcard="0"]').waitFor({ state: 'visible' });
      check(tr.reviewCalls.includes(''), `${tag} /ideas loads full /ai/library-review`);
      check(tr.askCalls.length === 1, `${tag} Yes takes a look -> /ideas auto-runs AI review`);
      check((await p.locator('#ideas-ai-res .ai-reply').textContent()).includes('24 songs'), `${tag} AI review reply rendered`);
      check((await p.locator('[data-aimiss="0"]').textContent()).includes('LesAlpx'), `${tag} verified missing music item rendered`);

      // Service name appears only once on missing music row (not both meta line and reason)
      const missText = await p.locator('[data-aimiss="0"]').textContent();
      const tidalMatches = (missText.match(/TIDAL/g) || []).length;
      check(tidalMatches === 1, `${tag} missing music row mentions TIDAL once (got ${tidalMatches})`);

      // Duplicate AI collection (#dub) and duplicate AI tag group (same 4 songs as Untagged Dub) are suppressed
      check(await p.locator('[data-aicolcard]').count() === 1, `${tag} duplicate AI collection #dub is not shown twice`);
      check(await p.locator('[data-aitagcard]').count() === 1, `${tag} duplicate AI tag group is not shown twice`);

      // Truthful UI & Continuation 2 checks before taking screenshot
      const ideasText = await p.locator('#ideas-body').textContent();
      const chromeText = await p.evaluate(() => [...document.querySelectorAll('#ideas-body button, #ideas-body h3, #ideas-body h4, #ideas-ai .muted.small, #ideas-ai .sub')].map((el) => el.textContent).join(' '));
      check(!/your full catalogue stays on your server|left out|keeps fresh|Tag proposals/i.test(ideasText), `${tag} /ideas avoids forbidden phrasing`);
      check(!/&/.test(chromeText), `${tag} /ideas avoids & in UI controls and headings`);
      check(ideasText.includes('Tag suggestions'), `${tag} shows Tag suggestions heading`);
      check(ideasText.includes('Stays up to date'), `${tag} shows Stays up to date note`);
      check((await p.locator('[data-aicolcard="0"] .name').textContent()).trim() === 'Dub, 1975 to 1985', `${tag} AI smart collection title matches rules`);
      const aiColSub = (await p.locator('[data-aicolcard="0"] .sub').textContent()).trim();
      check(aiColSub === 'Stays up to date', `${tag} AI smart collection sub line is only Stays up to date (${aiColSub})`);
      const aiTagSub = (await p.locator('[data-aitagcard="0"] .sub').textContent()).trim();
      check(aiTagSub === '#roots-dub #dub' && !/Uses your tag spelling/i.test(aiTagSub), `${tag} AI tag card shows proposed tags (${aiTagSub})`);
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
      await p.locator('.toast').filter({ hasText: 'Dub, 1975 to 1985' }).waitFor({ timeout: 5000 });
      check(tr.smartCreates.length === 1 && tr.smartCreates[0].name === 'Dub, 1975 to 1985' && tr.smartCreates[0].limit === 1000, `${tag} Save AI smart collection`);

      // Open PR 2 Tag proposals dialog from AI tag group -> Publish -> Undo
      await p.locator('[data-aitaggrp="0"]').click();
      await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
      await p.locator('.aitag-dialog #aitagpub').click();
      await p.locator('.aitag-dialog').waitFor({ state: 'detached' });
      check(tr.tagApplyCalls.length === 1, `${tag} Tag group publishes via PR 2 dialog`);
      await p.locator('#ideas-tag-undo').waitFor({ state: 'visible' });
      if (mobile) {
        const undoH = await p.locator('#ideas-tag-undo').evaluate((el) => el.getBoundingClientRect().height);
        check(undoH >= 44, `${tag} Undo last tags reaches >= 44 px on phone (${undoH.toFixed(1)})`);
      }
      await p.locator('#ideas-tag-undo').click();
      await p.locator('#ideas-tag-undo').waitFor({ state: 'hidden' });
      check(tr.tagUndoCalls.length === 1, `${tag} Undo last tags works from /ideas`);

      // [data-untaggedai] Publish & Undo redraw /ideas in place without flashing loading skeleton or losing scroll
      await p.evaluate(() => {
        const b = document.querySelector('[data-untaggedai="0"]');
        if (b) b.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
      const scrollBeforeUntagged = await p.evaluate(() => document.querySelector('#main')?.scrollTop || 0);
      const revBeforeApply = tr.reviewCalls.length;
      const holdApplyRev = fx.held();
      tr.setHoldReview(holdApplyRev);
      await p.locator('[data-untaggedai="0"]').click();
      await p.locator('.aitag-dialog #aitagpub').waitFor({ state: 'visible' });
      const applyRevReq = p.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === '/v1/ai/library-review', { timeout: 10000 });
      await p.locator('.aitag-dialog #aitagpub').click();
      await applyRevReq;
      const midApply = await p.evaluate(() => ({
        checking: /Checking your library/.test(document.querySelector('#ideas-body')?.textContent || ''),
        top: document.querySelector('#main')?.scrollTop || 0,
      }));
      holdApplyRev.go();
      tr.setHoldReview(null);
      await p.locator('#ideas-tag-undo').waitFor({ state: 'visible' });
      const afterApplyTop = await p.evaluate(() => document.querySelector('#main')?.scrollTop || 0);
      check(!midApply.checking && tr.reviewCalls.length > revBeforeApply && afterApplyTop >= Math.max(0, scrollBeforeUntagged - 4), `${tag} [data-untaggedai] Publish redraws /ideas in place without loading flash and keeps scroll (${JSON.stringify({ midApply, afterApplyTop, scrollBeforeUntagged })})`);

      const revBeforeUndo = tr.reviewCalls.length;
      const holdUndoRev = fx.held();
      tr.setHoldReview(holdUndoRev);
      const undoRevReq = p.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === '/v1/ai/library-review', { timeout: 10000 });
      await p.locator('#toast .toast-act').click();
      await undoRevReq;
      const midUndo = await p.evaluate(() => ({
        checking: /Checking your library/.test(document.querySelector('#ideas-body')?.textContent || ''),
      }));
      holdUndoRev.go();
      tr.setHoldReview(null);
      await p.locator('#ideas-tag-undo').waitFor({ state: 'hidden' });
      await p.locator('[data-untaggedai="0"]').waitFor({ state: 'visible' });
      const afterUndoTop = await p.evaluate(() => document.querySelector('#main')?.scrollTop || 0);
      check(!midUndo.checking && tr.reviewCalls.length > revBeforeUndo && afterUndoTop >= Math.max(0, scrollBeforeUntagged - 4), `${tag} [data-untaggedai] Undo redraws /ideas in place without loading flash and keeps scroll (${JSON.stringify({ midUndo, afterUndoTop, scrollBeforeUntagged })})`);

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

    // 3. Large collection (> 1000 limit) notice + "Not this" holds for both AI and non-AI cards
    {
      const run = await fx.create(browser, 1280, {
        mobile: false,
        tracks: REAL_TRACKS,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: 1200, albums: 100, artists: 80, files: 1200, missing_files: 0 },
            },
          },
          '/ai/status': { body: { available: true, enabled: true, configured: true, provider: 'openai_compatible', model: 'library-model', running: false, disclosure: '' } },
          ...fx.twoSongs,
        },
      });
      const p = run.page;
      const tr = await installLibraryRoutes(p, {
        enabled: true,
        configured: true,
        reviewBody: (dis, nt) => {
          const hidden = new Set(nt.map((k) => k.toLowerCase()));
          const base = sampleReviewBody(dis, nt);
          return {
            ...base,
            groups: [
              {
                kind: 'tag',
                title: '#dub',
                reason: 'Your personal tag',
                count: 1200,
                dismiss_key: 'tag:#dub',
                suggested_rules: { tags: ['dub'], match: 'any', reach: 'me', limit: 1000 },
                tracks: [REAL_TRACKS[0], REAL_TRACKS[2]].map(toRef),
              },
            ].filter((g) => !hidden.has(g.dismiss_key)),
          };
        },
      });
      await fx.go(p, '/collections');
      await p.locator('#plideas').click();
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'visible' });
      const cardText = await p.locator('[data-ideagroup="0"]').textContent();
      check(cardText.includes('1,200 songs') && cardText.includes('Keeps up to 1,000 songs'), 'large collection (>1000) shows full count and editor limit note');

      // Run AI review; then click Not this on #dub -> verify both tag:#dub and ai_col:#dub are hidden/dismissed
      await p.locator('#ideas-ai-run').click();
      await p.locator('[data-aicolcard="0"]').waitFor({ state: 'visible' });
      await p.locator('[data-ideagroup="0"] [data-ideanotthis]').click();
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'detached' });
      check(
        tr.notThisList().includes('tag:#dub') && tr.notThisList().includes('ai_col:#dub'),
        'Not this on #dub dismisses both non-AI and AI peer keys',
      );
      await run.context.close();
    }

    // 4. Phone /ideas (360x740 & 200% text zoom): standard back button (< Collections / < Home),
    //    44x44 monograms and chips, no card widening, and keyboard focus preservation
    {
      const run = await fx.create(browser, 360, {
        mobile: true,
        tracks: REAL_TRACKS,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: LIB_COUNTS.tracks, albums: LIB_COUNTS.albums, artists: LIB_COUNTS.artists, files: LIB_COUNTS.tracks, missing_files: 0 },
            },
          },
          '/ai/status': { body: { available: true, enabled: true, configured: true, provider: 'openai_compatible', model: 'library-model', running: false, disclosure: 'Sends summary.' } },
          ...fx.twoSongs,
        },
      });
      const p = run.page;
      await p.setViewportSize({ width: 360, height: 740 });
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      let reviewStatus = 200;
      let holdAsk = null;
      let holdNotThis = null;
      const dismissedKeys = [];
      const bodyWithNoCover = () => {
        const base = sampleReviewBody(false, dismissedKeys);
        return {
          ...base,
          groups: base.groups.map((g, idx) => (idx === 0 && !dismissedKeys.length ? { ...g, tracks: [{ uri: fx.SONG, track_id: 1, title: REAL_TRACKS[0].title, artist: 'Augustus Pablo' }] } : g)),
          missing_albums: base.missing_albums.map((a) => ({ ...a, album_title: 'UnbrokenMissingAlbumTitleWithoutSpaces1234567890' })),
          untagged_groups: base.untagged_groups.map((u) => ({ ...u, tracks: [{ uri: fx.SONG, track_id: 1, title: REAL_TRACKS[0].title, artist: 'Augustus Pablo' }] })),
        };
      };
      let tagList = [];
      await p.route('**/v1/tags**', (route) => {
        const u = new URL(route.request().url());
        if (u.pathname === '/v1/tags' && route.request().method() === 'GET') return route.fulfill({ json: { uri: fx.SONG, tags: tagList, homeserver: { connected: true, lost: false, stale: false, pending: 0 } } });
        if (u.pathname === '/v1/tags/bulk' && route.request().method() === 'PUT') return route.fulfill({ json: { added: 1, skipped: 0, errors: [] } });
        if (u.pathname === '/v1/tags' && route.request().method() === 'PUT') {
          tagList = [{ id: 't-dub', uri: fx.SONG, label: 'dub', created_at: 1, synced_at: 1 }];
          return route.fulfill({ json: { uri: fx.SONG, label: 'dub', tagged: true, synced: true } });
        }
        return route.fallback();
      });
      await p.route('**/v1/ai/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/v1/ai/library-review') {
          if (reviewStatus !== 200) return route.fulfill({ status: reviewStatus, contentType: 'application/json', body: JSON.stringify({ error: 'Review unavailable' }) });
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodyWithNoCover()) });
        }
        if (url.pathname === '/v1/ai/library-review/ask') {
          if (holdAsk) await holdAsk.wait();
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: 'Your 24 songs center on Dub.',
              collections: [{ title: 'Late Night Ambient Mix', matched_count: 9, rules: { tags: ['ambient'], reach: 'me', limit: 1000 } }],
              tag_groups: [],
              missing_music: [{ uri: 'tidal:track:999', title: 'SuperlongMissingMusicTitleWithoutSpaces1234567890', artist: 'VeryLongUnbrokenArtistIdentifier9876543210', album: 'Unknown', year: 2021, reason: 'Recommended nearby release' }],
              dropped_count: 0,
            }),
          });
        }
        if (url.pathname === '/v1/ai/stop') {
          if (holdAsk) holdAsk.release();
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{"stopped":true}' });
        }
        if (url.pathname === '/v1/ai/library-review/not-this') {
          if (holdNotThis) await holdNotThis.wait();
          const payload = JSON.parse(route.request().postData() || '{}');
          if (payload.key && !dismissedKeys.includes(payload.key)) dismissedKeys.push(payload.key);
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        }
        return route.fallback();
      });

      // 4a. Standard Back button from Collections (< Collections) and from Home (< Home)
      await fx.go(p, '/collections');
      await p.locator('#plideas').click();
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'visible' });
      const backMetrics = await p.evaluate(() => {
        const b = document.querySelector('#main [data-back]');
        const old = document.querySelector('#ideas-back');
        const afterH = b ? parseFloat(getComputedStyle(b, '::after').height) || 0 : 0;
        const boxH = b ? b.getBoundingClientRect().height : 0;
        return {
          hasBack: !!b,
          hasOld: !!old,
          text: b ? b.textContent.trim() : '',
          h: Math.max(boxH, afterH),
          chipH: document.querySelector('.ideas-chips .chip')?.getBoundingClientRect().height || 0,
        };
      });
      check(backMetrics.hasBack && !backMetrics.hasOld, '360px /ideas uses standard [data-back] instead of #ideas-back');
      check(backMetrics.text === 'Collections' && backMetrics.h >= 44, `360px /ideas [data-back] says Collections and reach is >= 44 px (${backMetrics.h.toFixed(1)})`);
      check(backMetrics.chipH >= 44, `360px /ideas .ideas-chips .chip is >= 44 px (${backMetrics.chipH.toFixed(1)})`);
      await p.locator('#main [data-back]').click();
      await p.locator('#plideas').waitFor({ state: 'visible' });
      check(new URL(p.url()).pathname === '/playlists', '360px /ideas [data-back] returns to /playlists');

      await fx.go(p, '/');
      await p.locator('#aireview-go').click();
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'visible' });
      check((await p.locator('#main [data-back]').textContent()).trim() === 'Home', '360px /ideas opened from Home shows Home on [data-back]');
      await p.locator('#main [data-back]').click();
      await p.locator('#aireview-banner').waitFor({ state: 'visible' });
      check(new URL(p.url()).pathname === '/', '360px /ideas [data-back] pops back to Home');

      // 4b. Monogram 44x44 & 200% text zoom geometry
      await fx.go(p, '/ideas');
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'visible' });
      await p.locator('#ideas-ai-run').click();
      await p.locator('[data-aicolcard="0"]').waitFor({ state: 'visible' });
      const geo1 = await p.evaluate(() => {
        const thumbs = [...document.querySelectorAll('.ideas-item-head .thumb.mono')].map((el) => {
          const r = el.getBoundingClientRect();
          return { w: r.width, h: r.height };
        });
        return { overflowX: document.documentElement.scrollWidth - innerWidth, thumbs };
      });
      check(geo1.overflowX === 0, `360px /ideas 100% zoom has 0 overflow (got ${geo1.overflowX})`);
      check(geo1.thumbs.length > 0 && geo1.thumbs.every((t) => t.w >= 43.5 && t.h >= 43.5), `360px /ideas monograms stay 44x44 (${JSON.stringify(geo1.thumbs)})`);

      await textZoom(p, 2);
      await p.waitForTimeout(150);
      const geo2 = await p.evaluate(() => {
        const bodyR = document.querySelector('#ideas-body').getBoundingClientRect();
        const cards = [...document.querySelectorAll('.ideas-item-card')].map((c) => {
          const r = c.getBoundingClientRect();
          const gr = c.querySelector('.ideas-item-head .grow')?.getBoundingClientRect();
          const th = c.querySelector('.ideas-item-head .thumb.mono')?.getBoundingClientRect();
          return { right: r.right, bodyRight: bodyR.right, growW: gr ? gr.width : 0, thumbW: th ? th.width : 0, thumbH: th ? th.height : 0 };
        });
        const rows = [...document.querySelectorAll('.ideas-album-row, .ideas-missing-row')].map((el) => ({
          cls: el.className,
          right: el.getBoundingClientRect().right,
          bodyRight: bodyR.right,
        }));
        return { overflowX: document.documentElement.scrollWidth - innerWidth, mainOverflow: document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth, cards, rows };
      });
      check(geo2.overflowX === 0 && geo2.mainOverflow <= 0, `360px /ideas 200% zoom has 0 overflow (got doc=${geo2.overflowX}, main=${geo2.mainOverflow})`);
      check(geo2.cards.every((c) => c.right <= c.bodyRight + 1 && c.growW >= 180 && c.thumbW >= 43.5 && c.thumbH >= 43.5), `360px /ideas 200% zoom keeps cards inside column, grow >= 180 px, and 44x44 monograms (${JSON.stringify(geo2.cards)})`);
      check(geo2.rows.length >= 2 && geo2.rows.every((r) => r.right <= r.bodyRight + 1), `360px /ideas 200% zoom wraps missing album and missing music rows inside column (${JSON.stringify(geo2.rows)})`);

      // 4c. Keyboard focus preservation on #ideas-retry, #ideas-ai-run / #ideas-ai-stop, and Not this
      reviewStatus = 500;
      await fx.go(p, '/ideas');
      await p.locator('#ideas-retry').waitFor({ state: 'visible' });
      await p.locator('#ideas-retry').focus();
      await p.keyboard.press('Enter');
      await p.locator('#ideas-retry').waitFor({ state: 'visible' });
      await p.waitForTimeout(50);
      check(await p.evaluate(() => document.activeElement?.id === 'ideas-retry'), '360px /ideas #ideas-retry keeps focus after repeated failure');

      reviewStatus = 200;
      await p.keyboard.press('Enter');
      await p.locator('[data-ideagroup="0"]').waitFor({ state: 'visible' });
      check(await p.evaluate(() => !!document.activeElement && document.activeElement !== document.body && document.querySelector('#main').contains(document.activeElement)), '360px /ideas #ideas-retry moves focus into recovered page');

      let relAsk;
      const askGate = new Promise((r) => { relAsk = r; });
      holdAsk = { wait: () => askGate, release: () => relAsk && relAsk() };
      await p.locator('#ideas-ai-run').focus();
      await p.keyboard.press('Enter');
      await p.locator('#ideas-ai-stop').waitFor({ state: 'visible' });
      check(await p.evaluate(() => document.activeElement?.id === 'ideas-ai-run' && document.activeElement.getAttribute('aria-disabled') === 'true'), '360px /ideas #ideas-ai-run stays focused with aria-disabled while loading');
      relAsk();
      await p.locator('[data-aicolcard="0"]').waitFor({ state: 'visible' });
      await p.waitForFunction(() => {
        const b = document.getElementById('ideas-ai-run');
        return !!b && !b.hasAttribute('aria-disabled') && !b.hasAttribute('aria-busy') && !b.classList.contains('is-busy');
      });
      check(await p.evaluate(() => {
        const b = document.getElementById('ideas-ai-run');
        return document.activeElement === b && !b.hasAttribute('aria-disabled') && !b.hasAttribute('aria-busy');
      }), '360px /ideas #ideas-ai-run keeps focus and clears busy attributes when AI review completes');

      let relStop;
      const stopGate = new Promise((r) => { relStop = r; });
      holdAsk = { wait: () => stopGate, release: () => relStop && relStop() };
      await p.locator('#ideas-ai-run').focus();
      await p.keyboard.press('Enter');
      await p.locator('#ideas-ai-stop').waitFor({ state: 'visible' });
      await p.locator('#ideas-ai-stop').focus();
      await p.keyboard.press('Enter');
      await p.locator('#ideas-ai-retry').waitFor({ state: 'visible' });
      await p.waitForFunction(() => {
        const b = document.getElementById('ideas-ai-run');
        return !!b && !b.hasAttribute('aria-disabled') && !b.hasAttribute('aria-busy') && !b.classList.contains('is-busy');
      });
      check(await p.evaluate(() => {
        const b = document.getElementById('ideas-ai-run');
        return document.activeElement?.id === 'ideas-ai-retry' && !!b && !b.hasAttribute('aria-disabled') && !b.hasAttribute('aria-busy');
      }), '360px /ideas #ideas-ai-stop moves focus to #ideas-ai-retry and clears busy attributes');
      holdAsk = null;

      let relNotThis;
      const notThisGate = new Promise((r) => { relNotThis = r; });
      holdNotThis = { wait: () => notThisGate };
      const groupsBefore = await p.locator('[data-ideagroup]').count();
      await p.locator('[data-ideagroup="0"] [data-ideanotthis]').focus();
      await p.keyboard.press('Enter');
      await p.keyboard.press('Enter');
      relNotThis();
      holdNotThis = null;
      await p.waitForFunction((n) => document.querySelectorAll('[data-ideagroup]').length === n - 1, groupsBefore);
      await p.waitForTimeout(50);
      check(await p.evaluate(() => !!document.activeElement && document.activeElement !== document.body && document.querySelector('#main').contains(document.activeElement)), '360px /ideas Not this keeps keyboard focus inside #main even after repeat Enter while in flight');

      // Dismissing the last AI collection card keeps focus inside #ideas-ai (missing music or #ideas-ai-run), not jumping up to [data-ideatag]
      await p.locator('#ideas-ai-run').click();
      await p.locator('[data-aicolcard="0"]').waitFor({ state: 'visible' });
      await p.locator('[data-aicolcard="0"] [data-ideanotthis]').focus();
      await p.keyboard.press('Enter');
      await p.locator('[data-aicolcard]').waitFor({ state: 'detached' });
      await p.waitForTimeout(50);
      check(await p.evaluate(() => {
        const ae = document.activeElement;
        const ai = document.getElementById('ideas-ai');
        return !!ae && !!ai && ai.contains(ae);
      }), '360px /ideas dismissing last AI collection card keeps focus inside #ideas-ai');

      await p.locator('[data-aimiss="0"] [data-ideanotthis]').focus();
      await p.keyboard.press('Enter');
      await p.locator('[data-aimiss]').waitFor({ state: 'detached' });
      await p.waitForTimeout(50);
      check(await p.evaluate(() => document.activeElement?.id === 'ideas-ai-run'), '360px /ideas dismissing last AI card overall moves focus to #ideas-ai-run');

      // Failed in-place redraw after [data-untaggedman] Tag… moves focus to #ideas-retry instead of body
      await p.locator('[data-untaggedman="0"]').focus();
      await p.keyboard.press('Enter');
      await p.locator('.tagdialog #tdinput').waitFor({ state: 'visible' });
      await p.fill('.tagdialog #tdinput', 'dub');
      reviewStatus = 500;
      await p.locator('.tagdialog #tdadd').click();
      await p.locator('.tagdialog').waitFor({ state: 'detached' });
      await p.locator('#ideas-retry').waitFor({ state: 'visible' });
      check(await p.evaluate(() => document.activeElement?.id === 'ideas-retry'), '360px /ideas failed in-place redraw moves focus to #ideas-retry');

      check(errors.length === 0, `360px /ideas zero page errors (${errors.join('; ')})`);
      await run.context.close();
    }

    // 5. Desktop Settings > Layout > Phone (pointer: fine at 360px): already-44 px /ideas controls add no ::before expansion
    {
      const run = await fx.create(browser, 360, {
        mobile: false,
        tracks: REAL_TRACKS,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: LIB_COUNTS.tracks, albums: LIB_COUNTS.albums, artists: LIB_COUNTS.artists, files: LIB_COUNTS.tracks, missing_files: 0 },
            },
          },
          '/ai/status': { body: { available: true, enabled: true, configured: true, provider: 'openai_compatible', model: 'library-model', running: false, disclosure: 'Sends summary.' } },
          '/ai/library-review': { body: sampleReviewBody(false, []) },
          ...fx.twoSongs,
        },
      });
      const p = run.page;
      await p.setViewportSize({ width: 360, height: 740 });
      await fx.go(p, '/ideas');
      await p.locator('.ideas-chips .chip').first().waitFor({ state: 'visible' });
      const fineBefore = await p.evaluate(() => {
        const undo = document.getElementById('ideas-tag-undo');
        if (undo) undo.hidden = false;
        const els = [
          document.querySelector('.ideas-chips .chip'),
          document.querySelector('.ideas-item-actions .btn.sm'),
          document.querySelector('.ideas-album-row .btn.sm'),
          undo,
        ].filter(Boolean);
        return els.map((el) => ({
          cls: el.className,
          id: el.id,
          before: getComputedStyle(el, '::before').content,
          h: el.getBoundingClientRect().height,
        }));
      });
      check(fineBefore.length === 4 && fineBefore.every((x) => x.before === 'none' && x.h >= 43.5), `360px fine-pointer Layout > Phone /ideas keeps 44px controls without ::before (${JSON.stringify(fineBefore)})`);
      await run.context.close();
    }

    // 6. Save collection / smart collection from /ideas offers a 1-tap "Open collection" toast action
    //    for [data-groupsmart], [data-groupsave], and [data-aicol], and omits it when no id is returned.
    for (const width of [1280, 360]) {
      const mobile = width <= 430;
      const run = await fx.create(browser, width, {
        mobile,
        tracks: REAL_TRACKS,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture node',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'ai'],
              library: { tracks: LIB_COUNTS.tracks, albums: LIB_COUNTS.albums, artists: LIB_COUNTS.artists, files: LIB_COUNTS.tracks, missing_files: 0 },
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
              disclosure: 'Sends summary.',
            },
          },
          '/smart/s-1': { body: { id: 's-1', name: '#dub', tags: ['dub'], reach: 'me', match: 'any', items: 4 } },
          '/smart/s-1/tracks': {
            body: {
              playlist: { id: 's-1', name: '#dub', tags: ['dub'], reach: 'me', match: 'any', items: 4 },
              items: [REAL_TRACKS[0]].map(toRef),
              matched: 1,
              partial: false,
            },
          },
          '/smart/s-2': { body: { id: 's-2', name: 'Dub, 1975 to 1985', rules: [{ field: 'genre', op: 'is', value: 'Dub' }], reach: 'me', matches: 'all', items: 15 } },
          '/smart/s-2/tracks': {
            body: {
              playlist: { id: 's-2', name: 'Dub, 1975 to 1985', rules: [{ field: 'genre', op: 'is', value: 'Dub' }], reach: 'me', matches: 'all', items: 15 },
              items: [REAL_TRACKS[0]].map(toRef),
              matched: 1,
              partial: false,
            },
          },
          '/playlists/c-1': {
            body: {
              summary: { id: 'c-1', name: 'Late evening picks', items: 2, tracks_only: true, visibility: 'private', synced: false },
              playlist: { id: 'c-1', name: 'Late evening picks', items: [{ uri: REAL_TRACKS[0].canonical_uri }, { uri: REAL_TRACKS[1].canonical_uri }] },
              tracks: [REAL_TRACKS[0], REAL_TRACKS[1]],
              entries: [{ kind: 'track', uri: REAL_TRACKS[0].canonical_uri }, { kind: 'track', uri: REAL_TRACKS[1].canonical_uri }],
              local_tracks: [],
            },
          },
          '/playlists/c-1/play-from': { body: fx.pf2 },
          ...fx.twoSongs,
        },
      });
      const p = run.page;
      if (mobile) await p.setViewportSize({ width: 360, height: 740 });
      const errors = []; p.on('pageerror', (e) => errors.push(e.message));
      let omitSmartId = false;
      const tr6 = await installLibraryRoutes(p, { enabled: true, configured: true });
      await p.route('**/*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const m = req.method();
        if (!url.pathname.startsWith('/v1/')) return route.fallback();
        if (url.pathname === '/v1/ai/library-review' && m === 'GET') {
          const base = sampleReviewBody(false, []);
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...base,
              groups: [
                base.groups[0],
                {
                  kind: 'manual',
                  title: 'Late evening picks',
                  reason: 'Selected songs',
                  count: 2,
                  dismiss_key: 'manual:late evening picks',
                  tracks: [REAL_TRACKS[0], REAL_TRACKS[1]].map(toRef),
                },
              ],
            }),
          });
        }
        if (url.pathname === '/v1/ai/library-review/ask' && m === 'POST') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              reply: 'Found 1 smart collection.',
              collections: [
                {
                  title: 'Dub, 1975 to 1985',
                  reason: 'Stays up to date',
                  matched_count: 15,
                  image: '/v1/library/albums/1/cover',
                  dismiss_key: 'ai_col:dub, 1975 to 1985',
                  rules: { rules: [{ field: 'genre', op: 'is', value: 'Dub' }], matches: 'all', reach: 'me', limit: 1000 },
                },
              ],
              tag_groups: [],
              missing_music: [],
              dropped_count: 0,
            }),
          });
        }
        if (url.pathname === '/v1/smart' && m === 'POST' && omitSmartId) {
          const body = JSON.parse(req.postData() || '{}');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: body.name || 'Smart', ...body }) });
        }
        return route.fallback();
      });

      await fx.go(p, '/ideas');
      await p.locator('[data-groupsmart="0"]').waitFor({ state: 'visible' });

      // 6a. [data-groupsmart] -> Open collection -> /smart/s-1
      await p.locator('[data-groupsmart="0"]').click();
      const act1 = p.locator('#toast .toast-act');
      const seen1 = await act1.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
      check(seen1 && (await act1.textContent()).trim() === 'Open collection', `[${width}] [data-groupsmart] shows Open collection toast action`);
      if (seen1) {
        await act1.click();
        await p.waitForFunction(() => location.pathname === '/smart/s-1', null, { timeout: 5000 });
        check(new URL(p.url()).pathname === '/smart/s-1', `[${width}] [data-groupsmart] Open collection navigates to /smart/s-1`);
        await fx.go(p, '/ideas');
        await p.locator('[data-groupsave="1"]').waitFor({ state: 'visible' });
      }

      // 6b. [data-groupsave] -> Open collection -> /playlist/c-1
      await p.locator('[data-groupsave="1"]').click();
      const act2 = p.locator('#toast .toast-act');
      const seen2 = await act2.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
      check(seen2 && (await act2.textContent()).trim() === 'Open collection', `[${width}] [data-groupsave] shows Open collection toast action`);
      if (seen2) {
        await act2.click();
        await p.waitForFunction(() => location.pathname === '/playlist/c-1', null, { timeout: 5000 });
        check(new URL(p.url()).pathname === '/playlist/c-1', `[${width}] [data-groupsave] Open collection navigates to /playlist/c-1`);
        await fx.go(p, '/ideas');
        await p.locator('[data-groupsave="1"]').waitFor({ state: 'visible' });
      }

      // 6b-2. Navigating to /collections while [data-groupsave] saves refreshes /collections and keeps Open collection
      let releaseColHold;
      tr6.setHoldCol({ wait: new Promise((res) => { releaseColHold = res; }) });
      await p.locator('[data-groupsave="1"]').click();
      await p.evaluate(() => { history.pushState(null, '', '/collections'); dispatchEvent(new PopStateEvent('popstate')); });
      await p.locator('#smartnew').waitFor({ state: 'visible' });
      releaseColHold();
      tr6.setHoldCol(null);
      await p.locator('#toast .toast-act').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      await p.locator('[data-pl="c-2"]').waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
      const saveColToCol = await p.evaluate(() => ({
        hasTile: !!document.querySelector('[data-pl="c-2"]'),
        act: document.querySelector('#toast .toast-act')?.textContent?.trim() || null,
      }));
      check(saveColToCol.hasTile && saveColToCol.act === 'Open collection', `[${width}] [data-groupsave] navigating to Collections while saving updates Collections and keeps Open collection (${JSON.stringify(saveColToCol)})`);
      await fx.go(p, '/ideas');
      await p.locator('#ideas-ai-run').waitFor({ state: 'visible' });

      // 6c. [data-aicol] -> Open collection -> /smart/s-2
      await p.locator('#ideas-ai-run').click();
      await p.locator('[data-aicol="0"]').waitFor({ state: 'visible' });
      await p.locator('[data-aicol="0"]').click();
      const act3 = p.locator('#toast .toast-act');
      const seen3 = await act3.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
      check(seen3 && (await act3.textContent()).trim() === 'Open collection', `[${width}] [data-aicol] shows Open collection toast action`);
      if (seen3) {
        if (WRITE_SHOTS) {
          await p.screenshot({ path: path.join(SHOTS, `ideas-open-collection-toast-${width}.png`), fullPage: false });
        }
        await act3.click();
        await p.waitForFunction(() => location.pathname === '/smart/s-2', null, { timeout: 5000 });
        check(new URL(p.url()).pathname === '/smart/s-2', `[${width}] [data-aicol] Open collection navigates to /smart/s-2`);
        await fx.go(p, '/ideas');
        await p.locator('[data-groupsmart="0"]').waitFor({ state: 'visible' });
      }

      // 6d. No Open collection button when /smart returns no id
      omitSmartId = true;
      await p.locator('[data-groupsmart="0"]').click();
      await p.locator('#toast').filter({ hasText: 'Saved “#dub”' }).waitFor({ state: 'visible', timeout: 5000 });
      check(await p.locator('#toast .toast-act').count() === 0, `[${width}] omits Open collection action when /smart returns no id`);

      await noOverflow(p, `${width}px /ideas Open collection`);
      check(errors.length === 0, `[${width}] section 6 zero page errors (${errors.join('; ')})`);
      await run.context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\nui-ai-library: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
