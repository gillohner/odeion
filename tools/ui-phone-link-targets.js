// On a phone, inline action and guide links in Home's Get started card (#setuprestore,
// [data-setup-sources], "Which speakers work"), Your library (My music's #stsave/#sync and Node
// library's acoustid.org/new-application), Confirm matches (.idrel a), and Sources/Accounts Guide and setup links (.guide-lnk,
// .sg-ext) take at least 44 × 44 px taps without stealing taps from nearby controls or overflowing
// at narrow/large-text sizes, while desktop keeps its compact text links. Every link's hit box (its
// own padding or its ::before/::after layer) covers no neighbour's visible words either: only the plain
// words of its own sentence can lie under it.
// Real candidate assets, isolated responses:
//   node tools/ui-phone-link-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-link-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, pct) => page.addStyleTag({ content: `html { text-size-adjust: ${pct}% !important; -webkit-text-size-adjust: ${pct}% !important; }` });

const setupFixtures = (jamendo = false) => ({
  '/me/first-steps': {
    body: {
      show: true,
      hidden: false,
      steps: [
        { id: 'music', done: false, optional: false },
        { id: 'play', done: false, optional: false },
        { id: 'contact', done: false, optional: false },
        { id: 'speakers', done: false, optional: true },
        { id: 'pubky', done: false, optional: true },
      ],
    },
  },
  '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
  '/library/folders/suggest': { body: [] },
  '/homeserver/bundled': { body: { configured: false, reachable: false } },
  '/sources': {
    body: [
      { id: 'tidal', name: 'TIDAL', enabled: true, status: 'not signed in', features: ['search'] },
      { id: 'qobuz', name: 'Qobuz', enabled: true, status: 'not signed in', features: ['search'] },
      { id: 'spotify', name: 'Spotify', enabled: true, status: 'not signed in', features: ['search'] },
      { id: 'youtube', name: 'YouTube', enabled: true, status: 'ready', features: ['search'] },
      { id: 'internet_archive', name: 'Internet Archive', enabled: true, status: 'ready', features: ['search'] },
      { id: 'audius', name: 'Audius', enabled: true, status: 'ready', features: ['search'] },
      ...(jamendo ? [{ id: 'jamendo', name: 'Jamendo', enabled: true, status: 'ready', features: ['search'] }] : []),
    ],
  },
});

const libFixtures = (savingState, resign = false, acoustidState = 'missing', tidalSignedIn = false) => ({
  '/pubky': { body: { user: 'pk123', homeserver: 'https://hs.example', sync: { running: false }, needs_resign: resign } },
  '/storage': { body: { homeserver: { mode: 'external', quota_mb: 1000, used_bytes: 1000 }, saving: { state: savingState } } },
  '/library/files': { body: [] },
  '/library/folders': { body: [['/music', true]] },
  '/library/webdav': { body: [] },
  '/library/drives': { body: { providers: [], roots: [] } },
  '/library/hidden': { body: [] },
  '/library/identify': {
    body: {
      phase: 'new',
      progress: { running: false, total: 0, done: 0, identified: 0, suggested: 0, unknown: 0, errors: 0 },
      counts: { total: 4, identified: 1, suggested: 1, unknown: 1, unchecked: 1, skipped: 0, outdated: 0 },
      write_ids: false,
      acoustid: acoustidState === 'ok',
      acoustid_own: acoustidState === 'refused',
      acoustid_state: acoustidState,
      acoustid_detail: acoustidState === 'refused' ? 'invalid API key' : undefined,
    },
  },
  '/library/suggestions/albums': {
    body: {
      albums: [{
        key: '/music/sefa', album: 'Journey', artist: 'Sefa',
        release: { mbid: '7c3a2c8e-2b8f-4c62-9f0e-6f1a4c3d9e21', title: 'Journey (Deluxe Edition With Long Title)', songs: 2 },
        songs: [{
          track: { id: 1, title: 'Song 1', artists: [{ name: 'Sefa' }], track_no: 1, duration_ms: 200000, file: { path: '/music/sefa/01.flac' } },
          options: [{ id: 10, recording_mbid: '0c9b1d6e-4e5f-4f3a-9c11-5b7d0a6e2f41', title: 'Song 1', artist: 'Sefa', source: 'album', score: 0.9 }],
          status: 'ready', pick: 10,
        }],
        ready: 1, conflicts: 0,
      }],
      songs: 1, total_albums: 1, offset: 0,
    },
  },
  '/sources': { body: setupFixtures()['/sources'].body },
  '/sources/tidal/signin': {
    body: {
      ways: [{ id: 'device', label: 'Sign in with a code', note: 'Enter at link.tidal.com', available: true, recommended: true }],
      details: {
        status: { signed_in: false, configured: true },
        ...(tidalSignedIn ? { unofficial: { enabled: false, signed_in: true, user: 'listener', client_from: 'builtin' } } : {}),
      },
    },
  },
  '/sources/tidal/status': { body: { signed_in: false, configured: true } },
  '/sources/tidal/unofficial': {
    body: { enabled: !tidalSignedIn, signed_in: tidalSignedIn, user: tidalSignedIn ? 'listener' : null, client_from: 'builtin' },
  },
  '/sources/qobuz/signin': {
    body: {
      ways: [{ id: 'qobuz', label: 'Sign in', note: 'Opens Qobuz’s sign-in in your browser; only the session is kept.', available: true, recommended: true }],
      details: { status: { signed_in: false, configured: true } },
    },
  },
  '/sources/qobuz/status': { body: { signed_in: false, configured: true } },
  '/sources/qobuz/unofficial': { body: { enabled: false, signed_in: false } },
  '/sources/spotify/signin': {
    body: {
      ways: [{ id: 'app', label: 'Sign in with your own app', note: 'Uses your own Spotify app.', available: true }],
      details: { status: { signed_in: false, configured: false }, spotify: { configured: false, redirect_uri: 'http://127.0.0.1:7788/v1/sources/spotify/callback' } },
    },
  },
  '/sources/spotify/status': { body: { signed_in: false, configured: false } },
  '/sources/youtube/signin': {
    body: {
      ways: [{ id: 'key', label: 'YouTube Data API key', note: 'For search.', available: true }],
      details: { status: { signed_in: false, configured: false }, key: { set: false } },
    },
  },
  '/sources/youtube/status': { body: { signed_in: false, configured: false } },
  '/sources/lastfm/signin': {
    body: {
      ways: [{ id: 'own', label: 'Sign in with Last.fm', note: 'Own API account.', available: true }],
      details: { status: { signed_in: false, configured: false }, lastfm: { configured: false } },
    },
  },
  '/sources/lastfm/status': { body: { signed_in: false, configured: false } },
  '/listenbrainz': { body: { connected: false } },
});

const ownSpotify = {
  '/sources/spotify/signin': {
    body: {
      ways: [{ id: 'app', label: 'Sign in with your own app', note: 'Uses your own Spotify app.', available: true }],
      details: { status: { signed_in: false, configured: true, app_from: 'settings', client_id: '0123456789abcdef0123456789abcdef', redirect_uri: 'http://127.0.0.1:7788/v1/sources/spotify/callback' }, spotify: { configured: true, app_from: 'settings', client_id: '0123456789abcdef0123456789abcdef', redirect_uri: 'http://127.0.0.1:7788/v1/sources/spotify/callback' } },
    },
  },
};

const measureAll = (page, selector) => page.evaluate((sel) => {
  const targets = [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length);
  const items = targets.map((el) => {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const b = el.getBoundingClientRect();
    const rects = [...el.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
    const on = (x, y) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const h = document.elementFromPoint(x, y);
      return !!h && (h === el || el.contains(h));
    };
    const out = (cx, cy, sx, sy) => { let d = 0; while (d < 60 && on(cx + sx * (d + 0.5), cy + sy * (d + 0.5))) d += 0.5; return d; };
    const frags = (rects.length ? rects : [b]).map((r) => {
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return { rw: +(out(cx, cy, -1, 0) + out(cx, cy, 1, 0)).toFixed(1), rh: +(out(cx, cy, 0, -1) + out(cx, cy, 0, 1)).toFixed(1) };
    });
    const cs = getComputedStyle(el);
    // Include absolute ::before / ::after hit layers alongside the element's own client rects.
    const hitRects = [...rects];
    for (const ps of ['::before', '::after']) {
      const pcs = getComputedStyle(el, ps);
      if (!pcs || !pcs.content || pcs.content === 'none' || pcs.position !== 'absolute') continue;
      const pw = parseFloat(pcs.width);
      const ph = parseFloat(pcs.height);
      if (!(pw > 0 && ph > 0)) continue;
      const dm = pcs.transform && pcs.transform !== 'none' ? new DOMMatrix(pcs.transform) : { e: 0, f: 0 };
      const pl = b.left + el.clientLeft + (pcs.left !== 'auto' ? parseFloat(pcs.left) : 0) + dm.e;
      const pt = b.top + el.clientTop + (pcs.top !== 'auto' ? parseFloat(pcs.top) : 0) + dm.f;
      hitRects.push({ left: pl, top: pt, right: pl + pw, bottom: pt + ph });
    }
    const clipRect = (r, a) => {
      let { left, top, right, bottom } = r;
      for (let cur = a; cur && cur !== document.body; cur = cur.parentElement) {
        const o = getComputedStyle(cur);
        const cx = /(hidden|clip|scroll|auto)/.test(o.overflowX);
        const cy = /(hidden|clip|scroll|auto)/.test(o.overflowY);
        if (cx || cy) {
          const cb = cur.getBoundingClientRect();
          if (cx) { left = Math.max(left, cb.left); right = Math.min(right, cb.right); }
          if (cy) { top = Math.max(top, cb.top); bottom = Math.min(bottom, cb.bottom); }
        }
      }
      return { left, top, right, bottom };
    };
    // Words under the link's hit box (over 2 px, as ui-overlap.js counts), except the plain ones of its own sentence (a bold button name in it counts)
    const covers = [];
    const words = document.createTreeWalker(document.querySelector('#main'), NodeFilter.SHOW_TEXT);
    for (let n = words.nextNode(); n; n = words.nextNode()) {
      const p = n.parentElement;
      if (!n.data.trim() || el.contains(n) || p === el.parentElement || p.closest('.sr-only, option, svg') || !p.checkVisibility()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const raw of range.getClientRects()) {
        const t = clipRect(raw, p);
        if (t.right <= t.left || t.bottom <= t.top) continue;
        for (const r of hitRects) {
          const w = Math.min(r.right, t.right) - Math.max(r.left, t.left);
          const h = Math.min(r.bottom, t.bottom) - Math.max(r.top, t.top);
          if (w > 2 && h > 2) covers.push(`"${n.data.trim().slice(0, 30)}" ${w.toFixed(1)}×${h.toFixed(1)}`);
        }
      }
    }
    const card = el.closest('.setup-card, .set-rows, .idalbum');
    const cb = card ? card.getBoundingClientRect() : null;
    return {
      text: el.textContent.trim(),
      id: el.id || '',
      inline: cs.display === 'inline',
      inParagraph: !el.closest('.toolbar') && !!el.closest('p, li'),
      lines: el.getClientRects().length,
      fontSize: parseFloat(cs.fontSize),
      boxW: +b.width.toFixed(1),
      boxH: +b.height.toFixed(1),
      reachW: Math.max(...frags.map((f) => f.rw)),
      reachH: Math.min(...frags.map((f) => f.rh)),
      underlined: cs.textDecorationLine.includes('underline'),
      pads: parseFloat(cs.paddingTop) > 0 && parseFloat(cs.paddingBottom) > 0,
      covers,
      fitsCard: !cb || (b.left >= cb.left - 0.5 && b.right <= cb.right + 0.5),
    };
  });
  const stolen = [];
  for (const el of document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, summary, .clickable')) {
    if (!el.getClientRects().length || targets.includes(el)) continue;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const b = el.getBoundingClientRect();
    if (b.width < 4 || b.height < 4 || b.top < 0 || b.bottom > innerHeight) continue;
    for (const x of [b.left + 0.5, b.left + 1, b.left + b.width / 2, b.right - 1, b.right - 0.5]) {
      for (const y of [b.top + 0.5, b.top + 1, b.top + b.height / 2, b.bottom - 1, b.bottom - 0.5]) {
        const hit = document.elementFromPoint(x, y);
        const thief = hit && targets.find((t) => t !== el && !t.contains(el) && !el.contains(t) && (t === hit || t.contains(hit)));
        if (thief) stolen.push(`${el.tagName.toLowerCase()}:${el.id || el.textContent.trim().slice(0, 24)} -> ${thief.textContent.trim()}`);
      }
    }
  }
  return {
    items,
    stolen: [...new Set(stolen)],
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
}, selector);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[320, false], [360, false], [390, false], [412, false], [480, false], [599, false], [360, true], [1280, false]]) {
      const phone = width < 600;
      const at = `${android ? 'android' : 'browser'}-${width}`;

      // 1. Home Get started links (including #setuphide reach so #setuprestore never steals its bottom layer)
      {
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, touch: phone, tracks: [], fixtures: setupFixtures((width === 320 || width === 360) && !android) });
        try {
          if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
          await page.setViewportSize({ width, height: 640 });
          await fx.go(page, '/');
          await page.waitForSelector('#setuprestore');
          const m = await measureAll(page, '.setup-card a.lnk');
          check(m.items.length === 2, `${at} Get started: both next-step links drawn (${m.items.length})`);
          for (const it of m.items) {
            check(it.underlined && it.fitsCard, `${at} Get started "${it.text}": underlined and inside card`);
            if (phone) {
              check(it.reachW >= 44 && it.reachH >= 44, `${at} Get started "${it.text}": >= 44 px reach (${it.reachW}×${it.reachH}, box ${it.boxW}×${it.boxH})`);
              if (it.inParagraph) check(it.inline, `${at} Get started "${it.text}": stays inline inside sentence`);
              check(it.pads && !it.covers.length, `${at} Get started "${it.text}": covers no neighbour's words (${it.covers.join('; ')})`);
            } else check(it.boxH < 44, `${at} Get started "${it.text}": compact on desktop (${it.boxH} px)`);
          }
          if (phone) {
            const hide = await measureAll(page, '#setuphide');
            check(hide.items.length === 1 && hide.items[0].reachW >= 44 && hide.items[0].reachH >= 44, `${at} Get started #setuphide keeps >= 44 px reach (${hide.items[0] && `${hide.items[0].reachW}×${hide.items[0].reachH}`})`);
          }
          check(!m.stolen.length, `${at} Get started: no stolen taps (${m.stolen.join('; ')})`);
          check(m.overflow <= 0, `${at} Get started: no sideways overflow (${m.overflow})`);
          if (phone && !android && width === 360) await page.screenshot({ path: path.join(SHOTS, 'setup-360.png'), fullPage: true });
          if (phone && width === 360 && !android) {
            await page.locator('#setuprestore').evaluate((n) => n.scrollIntoView({ block: 'center', behavior: 'instant' }));
            const rb = await page.locator('#setuprestore').boundingBox();
            await page.mouse.click(rb.x + rb.width / 2, rb.y + rb.height / 2 - 18);
            const backed = await page.waitForFunction(() => location.pathname === '/settings/backup', null, { timeout: 4000 }).then(() => true, () => false);
            check(backed, `${at} Get started: pressing top reach of Restore opens Settings › Backup`);
          }
          check(!state.errors.length, `${at} Get started: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      const wide = width === 480 || width === 599; // only Spotify's steps here: at 599 the one with the link is a single line

      // 2. Your library: My music (#stsave / #sync)
      for (const [savingState, id, endpoint] of (wide ? [] : [['error', '#stsave', '/storage/save'], ['saved', '#sync', '/pubky/sync']])) {
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, touch: phone, tracks: [], fixtures: libFixtures(savingState, savingState === 'error') });
        try {
          if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
          await page.setViewportSize({ width, height: 640 });
          await fx.go(page, '/library');
          await page.waitForSelector(id);
          const m = await measureAll(page, `.libstatus ${id}`);
          check(m.items.length === 1, `${at} My music ${id}: shown`);
          if (m.items[0]) {
            check(m.items[0].underlined, `${at} My music ${id}: underlined`);
            if (phone) check(m.items[0].reachW >= 44 && m.items[0].reachH >= 44, `${at} My music ${id}: >= 44 px reach (${m.items[0].reachW}×${m.items[0].reachH})`);
            else check(m.items[0].boxH < 44, `${at} My music ${id}: compact on desktop (${m.items[0].boxH} px)`);
            if (phone) check(!m.items[0].covers.length, `${at} My music ${id}: covers no neighbour's words (${m.items[0].covers.join('; ')})`);
          }
          check(!m.stolen.length, `${at} My music ${id}: no stolen taps (${m.stolen.join('; ')})`);
          check(m.overflow <= 0, `${at} My music ${id}: no sideways overflow (${m.overflow})`);
          if (phone && width === 360 && !android && savingState === 'error') {
            await page.locator(id).evaluate((n) => n.scrollIntoView({ block: 'center', behavior: 'instant' }));
            await page.screenshot({ path: path.join(SHOTS, 'library-my-360.png') });
            const b = await page.locator(id).boundingBox();
            await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2 + 18);
            const t0 = Date.now();
            while (!state.hits.some((h) => h.m === 'POST' && h.v === endpoint) && Date.now() - t0 < 2000) await page.waitForTimeout(50);
            check(state.hits.some((h) => h.m === 'POST' && h.v === endpoint), `${at} My music ${id}: pressing bottom reach posts to ${endpoint}`);
          }
          check(!state.errors.length, `${at} My music ${id}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 3. Node library AcoustID link (missing and refused)
      for (const acidState of (wide ? [] : width === 360 && !android ? ['missing', 'refused'] : ['missing'])) {
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, touch: phone, tracks: [], fixtures: libFixtures('saved', false, acidState) });
        try {
          if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
          await page.setViewportSize({ width, height: 640 });
          await fx.go(page, '/library/node');
          await page.waitForSelector('#acidrow .set-help a');
          const m = await measureAll(page, '#acidrow .set-help a');
          check(m.items.length === 1, `${at} Node library AcoustID (${acidState}): shown`);
          if (m.items[0]) {
            check(m.items[0].underlined && m.items[0].fitsCard, `${at} Node library AcoustID (${acidState}): underlined and inside card`);
            if (phone) check(m.items[0].inline && m.items[0].reachW >= 44 && m.items[0].reachH >= 44, `${at} Node library AcoustID (${acidState}): inline with >= 44 px reach (${m.items[0].reachW}×${m.items[0].reachH})`);
            if (phone) check(m.items[0].pads && !m.items[0].covers.length, `${at} Node library AcoustID (${acidState}): covers no neighbour's words (${m.items[0].covers.join('; ')})`);
            else check(m.items[0].boxH < 44, `${at} Node library AcoustID (${acidState}): compact on desktop (${m.items[0].boxH} px)`);
          }
          check(!m.stolen.length, `${at} Node library AcoustID (${acidState}): no stolen taps (${m.stolen.join('; ')})`);
          check(m.overflow <= 0, `${at} Node library AcoustID (${acidState}): no sideways overflow (${m.overflow})`);
          check(!state.errors.length, `${at} Node library AcoustID (${acidState}): no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 4. Sources › TIDAL (signed out + signed in off status row), Qobuz, Spotify, YouTube, and Settings › Accounts Last.fm
      for (const [route, sel, want, tag, signedIn] of [
        ['/sources/tidal', 'a[href*="/docs/guides/"]', 1, 'Sources tidal', false],
        ['/sources/tidal', 'a[href*="/docs/guides/"]', 2, 'Sources tidal signed-in', true],
        ['/sources/qobuz', 'a[href*="/docs/guides/"]', 1, 'Sources qobuz', false],
        ['/sources/spotify', 'a[href*="developer.spotify.com/dashboard"]', 1, 'Sources spotify', false],
        ['/sources/spotify', 'a[href*="developer.spotify.com/dashboard"]', 1, 'Sources spotify, app changed', false],
        ['/sources/youtube', 'a[href*="console.cloud.google.com"]', 1, 'Sources youtube', false],
        ['/settings/accounts', 'a[href*="last.fm/api/account/create"]', 1, 'Settings accounts lastfm', false],
        ['/settings/accounts', 'a[href*="listenbrainz.org/settings"]', 1, 'Settings accounts listenbrainz', false],
      ].filter(([route]) => !wide || route === '/sources/spotify')) {
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, touch: phone, tracks: [], fixtures: { ...libFixtures('saved', false, 'missing', signedIn), ...(tag.endsWith('app changed') ? ownSpotify : {}) } });
        try {
          if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
          await page.setViewportSize({ width, height: 640 });
          await fx.go(page, route);
          // (their own app is set up: Change opens the steps right under Change and Forget)
          if (tag.endsWith('app changed')) await page.click('#spotappchange');
          await page.waitForSelector(sel);
          const m = await measureAll(page, sel);
          check(m.items.length === want, `${at} ${tag}: ${want} link(s) shown (${m.items.length})`);
          for (const it of m.items) {
            check(it.underlined && it.fitsCard, `${at} ${tag}: underlined and inside card`);
            if (sel.includes('docs/guides')) check(it.lines === 1, `${at} ${tag}: Guide stays single line`);
            if (phone) {
              check(it.reachW >= 44 && it.reachH >= 44, `${at} ${tag}: >= 44 px reach (${it.reachW}×${it.reachH})`);
              if (it.inParagraph && !sel.includes('docs/guides')) check(it.inline, `${at} ${tag}: stays inline inside sentence`);
              check((sel.includes('docs/guides') || it.pads) && !it.covers.length, `${at} ${tag}: covers no neighbour's words (${it.covers.join('; ')})`);
            } else check(it.boxH < 44, `${at} ${tag}: compact on desktop (${it.boxH} px)`);
          }
          check(!m.stolen.length, `${at} ${tag}: no stolen taps (${m.stolen.join('; ')})`);
          check(m.overflow <= 0, `${at} ${tag}: no sideways overflow (${m.overflow})`);
          if (phone && width === 360 && !android && tag === 'Sources tidal signed-in') await page.screenshot({ path: path.join(SHOTS, 'sources-tidal-signedin-360.png') });
          check(!state.errors.length, `${at} ${tag}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }

      // 4b. Confirm matches (.idrel a)
      if (!wide) {
        const { page, context, state } = await fx.create(browser, width, { mobile: phone, touch: phone, tracks: [], fixtures: libFixtures('saved', false, 'ok') });
        try {
          if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
          await page.setViewportSize({ width, height: 640 });
          await fx.go(page, '/identify');
          await page.waitForSelector('.idrel a');
          const m = await measureAll(page, '.idrel a');
          check(m.items.length === 1, `${at} Confirm matches .idrel a: shown`);
          if (m.items[0]) {
            check(m.items[0].fitsCard, `${at} Confirm matches .idrel a: fits card`);
            if (phone) {
              check(m.items[0].reachW >= 44 && m.items[0].reachH >= 44, `${at} Confirm matches .idrel a: >= 44 px reach (${m.items[0].reachW}×${m.items[0].reachH})`);
              check(m.items[0].pads && !m.items[0].covers.length, `${at} Confirm matches .idrel a: covers no neighbour's words (${m.items[0].covers.join('; ')})`);
            } else check(m.items[0].boxH < 44, `${at} Confirm matches .idrel a: compact on desktop (${m.items[0].boxH} px)`);
          }
          check(!m.stolen.length, `${at} Confirm matches .idrel a: no stolen taps (${m.stolen.join('; ')})`);
          check(m.overflow <= 0, `${at} Confirm matches .idrel a: no sideways overflow (${m.overflow})`);
          check(!state.errors.length, `${at} Confirm matches .idrel a: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }

  // 5. Large text scaling (170% via Chromium text-size-adjust at 360 px) across all four areas
  const zoomed = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const [route, sel, fixtures, want] of [
      ['/', '.setup-card a.lnk', setupFixtures(true), 2],
      ['/library', '.libstatus #stsave', libFixtures('error', true), 1],
      ['/library/node', '#acidrow .set-help a', libFixtures('saved', false, 'refused'), 1],
      ['/identify', '.idrel a', libFixtures('saved', false, 'ok'), 1],
      ['/sources/tidal', 'a[href*="/docs/guides/"]', libFixtures('saved', false, 'missing', true), 2],
      ['/sources/spotify', 'a[href*="developer.spotify.com/dashboard"]', libFixtures('saved'), 1],
      ['/sources/youtube', 'a[href*="console.cloud.google.com"]', libFixtures('saved'), 1],
      ['/settings/accounts', 'a.sg-ext', libFixtures('saved'), 2],
    ]) {
      const { page, context, state } = await fx.create(zoomed, 360, { mobile: true, touch: true, tracks: [], fixtures });
      try {
        await page.setViewportSize({ width: 360, height: 640 });
        await fx.go(page, route);
        // (each link is drawn with its own card's read: all of them first)
        await page.waitForFunction(([s, n]) => [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length).length >= n, [sel, want], { timeout: 6000 }).catch(() => {});
        const before = await measureAll(page, sel);
        await textZoom(page, 170);
        await page.waitForTimeout(150);
        const m = await measureAll(page, sel);
        const grew = before.items.length === want && m.items.length === want && m.items.every((it, i) => before.items[i] && it.fontSize >= before.items[i].fontSize * 1.4);
        check(grew, `360-170% ${route}: ${want} link(s), computed fontSize grew (${before.items.map((x) => x.fontSize)} -> ${m.items.map((x) => x.fontSize)})`);
        check(m.items.every((it) => it.fitsCard && it.reachW >= 44 && it.reachH >= 44), `360-170% ${route}: links fit inside card with >= 44 px reach (${JSON.stringify(m.items)})`);
        check(m.items.every((it) => (route === '/library' || sel.includes('docs/guides') || it.pads) && !it.covers.length), `360-170% ${route}: links cover no neighbour's words (${m.items.map((it) => it.covers.join('; ')).join(' | ')})`);
        check(!m.stolen.length && m.overflow <= 0, `360-170% ${route}: no stolen taps or overflow (stolen: ${m.stolen.join('; ')}, overflow: ${m.overflow})`);
        check(!state.errors.length, `360-170% ${route}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally {
    await zoomed.close();
  }

  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
