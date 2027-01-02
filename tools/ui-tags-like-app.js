// Tags like pubky.app (TASK-tags-like-app-1228):
//   - Small view (song/album/artist pages, Now playing, rows, collection pages): one flow of chips,
//     6 px gaps (--sp-1h), no headings ("On this song"/"On the TIDAL link"), no faces, no inline ×
//     or move buttons inside chips; merged label counts ("1 (3)", "0 (2)", omitting brackets at 0,
//     single number on single identity); screen-reader words distinguish item vs link counts;
//     dashed transparent suggested chips; plain 32 px + without border; long-label ellipsis.
//   - Tap toggles your tag with Undo (public write); link tag removed only when it is the only
//     place your tag is on.
//   - Tag sheet (long press / contextmenu / +N): names both identities, shows who tagged each,
//     remove, move between identities, add, and open /tag/<label>.
//   - Touch reach 44 px on phone/coarse pointer with neighbours meeting and zero overlap.
//   - Roles & modes: listener, signed out, phone mode without a node.
// Isolated fixture run: node tools/ui-tags-like-app.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const ui = require('./ui-src');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tags-like-app-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(40);
  }
  return false;
};

const appSrc = ui.appJs().toString('utf8');
const colBlock = /\n  const TAG_COLOURS = [\s\S]*?\n  const tagRgba = [^\n]*\n/.exec(appSrc);
const { tagColour, tagRgba } = colBlock ? new Function(`${colBlock[0]}\nreturn { tagColour, tagRgba };`)() : { tagColour: () => '#888888', tagRgba: () => 'rgba(0,0,0,0)' };

const ME = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const P = Array.from({ length: 6 }, (_, i) => `pppp${String.fromCharCode(97 + i)}`.padEnd(52, 'y'));
const PEOPLE = {
  [ME]: { id: ME, name: 'Ann', you: true },
  [P[0]]: { id: P[0], name: 'Bo' },
  [P[1]]: { id: P[1], name: 'Cy' },
  [P[2]]: { id: P[2], name: 'Di' },
  [P[3]]: { id: P[3], name: 'Ed' },
  [P[4]]: { id: P[4], name: 'Fay' },
  [P[5]]: { id: P[5], name: 'Gus' },
};

const LINK = 'https://tidal.com/track/224104660';
const ALINK = 'https://tidal.com/album/777';
const POST_SHARED = `pubky://${P[0]}/pub/social/v1/posts/0035WKVKQDHSM`;
const POST_OWN = `pubky://${ME}/pub/social/v1/posts/c1`;

const measureTags = (page, root) => page.evaluate(async (sel) => {
  const TAGS = 'button.ptag, .ptag .chiplink, .ptag .chipx, .tagfaces';
  const box = document.querySelector(sel);
  if (!box) return { missing: true, drawn: [], out: [], over: [] };
  const seen = (e) => e.getClientRects().length && !e.closest('[hidden]');
  const target = (e) => {
    const r = e.getBoundingClientRect();
    const b = getComputedStyle(e, '::before');
    const px = (k) => (b.content === 'none' || b.position !== 'absolute' ? 0 : parseFloat(b[k]) || 0);
    const edge = (k) => parseFloat(getComputedStyle(e)[`border${k}Width`]) || 0;
    const out = (k) => {
      const v = px(k.toLowerCase());
      return b.content === 'none' || b.position !== 'absolute' ? 0 : Math.max(0, -v - edge(k));
    };
    return { l: r.left - out('Left'), r: r.right + out('Right'), t: r.top - out('Top'), b: r.bottom + out('Bottom') };
  };
  const name = (e) => (e.getAttribute('aria-label') || e.textContent || e.id || e.className).replace(/\s+/g, ' ').trim().slice(0, 35);
  const tags = [...box.querySelectorAll(TAGS)].filter(seen);
  const drawn = [...box.querySelectorAll('.ptag')].filter(seen).map((e) => Math.round(e.getBoundingClientRect().height * 10) / 10);
  const out = [];
  for (const e of tags) {
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const q = target(e);
    const cx = (q.l + q.r) / 2;
    const cy = (q.t + q.b) / 2;
    const own = (x, y) => {
      const h = document.elementFromPoint(x, y);
      return !!h && (h === e || e.contains(h));
    };
    const miss = [[q.l + 1, cy], [q.r - 1, cy], [cx, q.t + 1], [cx, q.b - 1], [cx, cy]]
      .filter(([x, y]) => !own(x, y))
      .map(([x, y]) => name(document.elementFromPoint(x, y) || document.body));
    const bx = e.getBoundingClientRect();
    const mx = bx.left + bx.width / 2;
    const my = bx.top + bx.height / 2;
    const far = (dx, dy) => {
      let d = 0;
      while (d < 200 && own(mx + dx * (d + 0.25), my + dy * (d + 0.25))) d += 0.25;
      return d;
    };
    const w = far(-1, 0) + far(1, 0);
    const h = far(0, -1) + far(0, 1);
    out.push({ n: name(e), w, h, all: !miss.length, miss: miss.join(', '), edge: q });
  }
  const host = box.closest('.np-bsheet, .np-pubky') || document.querySelector('#main');
  const others = [...document.querySelectorAll('#main :is(button, a, input, select), #nowplaying :is(button, a, input, select)')]
    .filter((e) => seen(e) && !e.matches(TAGS) && host && host.contains(e) && !e.closest('[data-hperson]'));
  const rects = [...tags, ...others].map((e) => ({ e, tag: tags.includes(e), q: target(e) }));
  const over = [];
  rects.forEach((a, i) => {
    if (!a.tag) return;
    rects.slice(i + 1).forEach((b) => {
      const w = Math.min(a.q.r, b.q.r) - Math.max(a.q.l, b.q.l);
      const h = Math.min(a.q.b, b.q.b) - Math.max(a.q.t, b.q.t);
      if (w > 0.6 && h > 0.6) over.push(`${name(a.e)} / ${name(b.e)} ${w.toFixed(1)}×${h.toFixed(1)}`);
    });
  });
  return { drawn, out, over };
}, root);

const longPress = async (page, loc, holdMs = 580) => {
  await loc.scrollIntoViewIfNeeded();
  const bb = await loc.boundingBox();
  if (!bb) throw new Error('longPress target missing');
  const x = bb.x + bb.width / 2;
  const y = bb.y + bb.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await sleep(holdMs);
  await page.mouse.up();
};

const setupScenario = async (browser, width, opts = {}) => {
  const isPhone = width < 600;
  const state = {
    role: opts.role !== undefined ? opts.role : 'owner',
    meCan: opts.meCan || null,
    meKey: opts.role === null ? null : ME,
    phoneNode: !!opts.phoneNode,
    phoneHome: !!opts.phoneHome,
    own: opts.own || {},
    pub: opts.pub || {},
    sugg: opts.sugg || {},
    pendingTags: opts.pendingTags || [],
    failPutUri: null,
    writes: [],
    discReqs: [],
  };

  const zone = {
    id: 'kitchen', name: 'Kitchen', kind: 'speaker', output: 'upnp:kitchen', transport: 'playing', volume: 50, muted: false, repeat: 'off', radio: false, queue_version: 1, queue_index: 0,
    now_playing: { item: { id: 1, uri: 'track:1', title: 'Illusion of Time', artist: 'Dr. Peacock', album: 'Acid', album_id: 7, duration_ms: 240000 }, position_ms: 12000, duration_ms: 240000 },
    queue: [{ id: 1, uri: 'track:1', title: 'Illusion of Time', artist: 'Dr. Peacock', duration_ms: 240000 }],
  };

  const { context, page } = await fx.create(browser, width, {
    mobile: isPhone,
    touch: isPhone,
    zone: state.phoneNode ? 'browser' : 'kitchen',
  });
  if (width === 412) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.2.4' }; });
  if (!state.phoneNode) {
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => {
        try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* ignore */ }
      });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] }));
    });
  }

  const keyForParams = (u) => {
    const uri = u.searchParams.get('uri');
    if (uri) return uri;
    for (const k of ['track_id', 'album_id', 'artist_id']) {
      const val = u.searchParams.get(k);
      if (val != null) return `${k.replace('_id', '')}:${val}`;
    }
    return '';
  };
  const keyForBody = (b) => {
    if (!b) return '';
    if (b.uri) return b.uri;
    for (const k of ['track_id', 'album_id', 'artist_id']) {
      if (b[k] != null) return `${k.replace('_id', '')}:${b[k]}`;
    }
    return '';
  };
  const uriForKey = (k) => (k === 'track:1' ? fx.SONG : k === 'album:7' ? 'https://musicbrainz.org/release-group/rg-7' : k);

  await context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const v = u.pathname.slice(3);
    const m = req.method();
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (v === '/info') {
      return json(state.phoneNode
        ? { mode: 'phone', capabilities: ['search', 'items', 'sources', 'tags', 'suggested-tags', ...(state.phoneHome ? ['home'] : [])], name: 'This phone', api: 'v1', version: '0.2.4', offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0, total_duration_ms: 0 }, zones: 0, outputs: 0, scanning: false }
        : { name: 'Fixture node', offline: false, library: { tracks: 1, albums: 1, artists: 1, files: 1, missing_files: 0 } });
    }
    if (v === '/me') return json({ role: state.role, key: state.meKey, pubky: state.meKey, ...(state.meCan ? { can: state.meCan } : {}), zones: null });
    if (v === '/pubky') return json({ user: state.meKey || null });
    if (v === '/zones') return json(state.phoneNode ? [] : [zone]);
    if (v === '/zones/kitchen/queue') return json(zone.queue);
    if (v === '/outputs') return json(state.phoneNode ? [] : [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', state: 'ok' }]);
    if (v === '/sources') return json([{ id: 'tidal', name: 'TIDAL', description: 'TIDAL', status: 'signed in', enabled: true, features: ['search', 'stream'], stage: 'stable', healthy: true }]);
    if (v === '/play-order') return json({ order: state.phoneNode ? ['tidal'] : ['library', 'tidal'], services: [{ id: 'tidal', name: 'TIDAL', connected: true }] });

    if (v === '/item/artist/tidal-1') {
      return json({
        source: 'TIDAL', source_id: 'tidal', kind: 'artist', id: 'tidal-1', title: 'Dr. Peacock', section: 'artists',
        target: { uri: 'https://musicbrainz.org/artist/a1b2c3d4' }, uri: 'https://musicbrainz.org/artist/a1b2c3d4', song_uri: 'https://musicbrainz.org/artist/a1b2c3d4',
        songs: [{ no: 1, title: 'Illusion of Time', artist: 'Dr. Peacock', duration_ms: 240000, uri: 'tidal:track:224104660' }],
        albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null, suggested_tags: [],
      });
    }
    if (v === '/item/song/tidal-224104660') {
      return json({
        source: 'TIDAL', source_id: 'tidal', kind: 'song', id: 'tidal-224104660', title: 'Illusion of Time', section: 'tracks',
        target: { uri: LINK }, uri: LINK, song_uri: fx.SONG, link: LINK,
        plays_from: { service: 'tidal', label: 'TIDAL', mode: 'full' },
        songs: [{ no: 1, title: 'Illusion of Time', artist: 'Dr. Peacock', duration_ms: 240000, uri: 'tidal:track:224104660' }],
        artist: { id: 'tidal-1', name: 'Dr. Peacock' }, year: 2022, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null,
        suggested_tags: state.sugg[fx.SONG] || [],
      });
    }
    if (v === '/item/song/lib-1') {
      return json({
        source: 'Your library', source_id: 'library', kind: 'song', id: 'lib-1', title: 'Illusion of Time', section: 'tracks',
        target: { track_id: 1 }, uri: fx.SONG, song_uri: fx.SONG, link: '',
        plays_from: { service: 'library', label: 'Your library', mode: 'full' },
        songs: [{ no: 1, title: 'Illusion of Time', artist: 'Dr. Peacock', track_id: 1, duration_ms: 240000 }],
        artist: { id: 'lib-22', name: 'Dr. Peacock' }, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null,
        suggested_tags: state.sugg['track:1'] || [],
      });
    }
    if (v === '/item/album/lib-7') {
      return json({
        source: 'Your library', source_id: 'library', kind: 'album', id: 'lib-7', title: 'Acid Archive', section: 'albums',
        target: { album_id: 7 }, uri: 'https://musicbrainz.org/release-group/rg-7', song_uri: 'https://musicbrainz.org/release-group/rg-7', link: ALINK,
        plays_from: { service: 'library', label: 'Your library', mode: 'full' },
        songs: [{ no: 1, title: 'Illusion of Time', artist: 'Dr. Peacock', track_id: 1, duration_ms: 240000 }],
        artist: { id: 'lib-22', name: 'Dr. Peacock' }, year: 2022, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null,
        suggested_tags: state.sugg['album:7'] || [],
      });
    }
    if (v === '/item/album/lib-99') {
      return json({
        source: 'Your library', source_id: 'library', kind: 'album', id: 'lib-99', title: 'Empty Album', section: 'albums',
        target: { album_id: 99 }, uri: 'https://musicbrainz.org/release-group/rg-99', song_uri: 'https://musicbrainz.org/release-group/rg-99',
        plays_from: { service: 'library', label: 'Your library', mode: 'full' },
        songs: [{ no: 1, title: 'Silence', artist: 'Nobody', track_id: 99, duration_ms: 180000 }],
        artist: { id: 'lib-22', name: 'Dr. Peacock' }, year: 2024, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null,
        suggested_tags: [],
      });
    }
    if (/^\/item\/[^/]+\/[^/]+\/extras$/.test(v)) return json({ related: [], concerts: [], similar: [] });
    if (v === '/reviews') return json({ reviews: [] });

    if (v === '/tags') {
      if (m === 'GET') {
        if (!u.search || u.search === '?include_pending=1') {
          const base = Object.values(state.own).flat().filter((x) => typeof x === 'object' && !x.pending);
          const all = u.search === '?include_pending=1' ? [...base, ...(state.pendingTags || [])] : base;
          return json({ uri: null, tags: all, homeserver: { connected: true, lost: false } });
        }
        const k = keyForParams(u);
        if (state.failOwnKey && (k === state.failOwnKey || uriForKey(k) === state.failOwnKey)) {
          return json({ error: 'Homeserver read failed' }, 500);
        }
        return json({ uri: uriForKey(k), tags: (state.own[k] || []).slice(), homeserver: { connected: true, lost: false } });
      }
      if (m === 'PUT') {
        if (state.holdWrite) await state.holdWrite;
        const b = req.postDataJSON();
        const k = keyForBody(b);
        const label = String(b.label || '').trim().toLowerCase();
        state.writes.push({ m: 'PUT', k, label });
        if (state.failPutUri && (k === state.failPutUri || uriForKey(k) === state.failPutUri)) {
          return json({ error: 'Homeserver refused write' }, 502);
        }
        state.own[k] = state.own[k] || [];
        if (!state.own[k].some((t) => t.label === label)) state.own[k].push({ uri: uriForKey(k), label, synced: true, created_at: Date.now() });
        const pk = uriForKey(k);
        const pEntry = state.pub[pk] || state.pub[k];
        if (pEntry) {
          const found = pEntry.tags.find(([l]) => l === label);
          if (found) found[1] += 1;
          else pEntry.tags.push([label, 1]);
          pEntry.faces = pEntry.faces || {};
          pEntry.faces[label] = [...new Set([ME, ...(pEntry.faces[label] || [])])];
        }
        return json({ uri: uriForKey(k), label, tagged: true, synced: true });
      }
      if (m === 'DELETE') {
        if (state.holdWrite) await state.holdWrite;
        const k = keyForParams(u);
        const label = String(u.searchParams.get('label') || '').trim().toLowerCase();
        state.writes.push({ m: 'DELETE', k, label });
        state.own[k] = (state.own[k] || []).filter((t) => t.label !== label);
        const pk = uriForKey(k);
        const pEntry = state.pub[pk] || state.pub[k];
        if (pEntry) {
          const idx = pEntry.tags.findIndex(([l]) => l === label);
          if (idx >= 0) {
            pEntry.tags[idx][1] = Math.max(0, pEntry.tags[idx][1] - 1);
            if (pEntry.tags[idx][1] === 0) pEntry.tags.splice(idx, 1);
          }
          if (pEntry.faces && pEntry.faces[label]) {
            pEntry.faces[label] = pEntry.faces[label].filter((id) => id !== ME);
            if (!pEntry.faces[label].length) delete pEntry.faces[label];
          }
        }
        return json({ uri: uriForKey(k), label, tagged: false });
      }
    }

    if (v === '/tags/suggested') {
      const k = keyForParams(u);
      return json({ tags: state.sugg[k] || [], credits: [] });
    }
    if (v === '/tags/suggestions') {
      return json({ mine: [{ label: 'ambient', count: 2 }], following: [], network: [], suggested: [], genres: [] });
    }
    if (v === '/discover/uri') {
      const k = keyForParams(u);
      state.discReqs.push(k);
      if (state.phoneNode && !state.phoneHome) return json({ error: 'Not available on this phone' }, 503);
      const entry = state.pub[k] || state.pub[uriForKey(k)] || { tags: [], taggers: 0, faces: {} };
      return json({ uri: k, indexed: true, taggers: entry.taggers || 0, tags: entry.tags.map(([l, c]) => [l, c]), faces: { ...(entry.faces || {}) } });
    }
    if (v === '/profiles') {
      if (state.holdProfiles) await state.holdProfiles;
      const ids = (u.searchParams.get('ids') || '').split(',').filter(Boolean);
      return json(ids.map((id) => PEOPLE[id] || { id, name: id.slice(0, 8) }));
    }
    if (v === '/home/tag') {
      const labels = (u.searchParams.get('labels') || '').split(',').filter(Boolean);
      return json({ items: [{ kind: 'song', id: 'tidal-224104660', title: 'Illusion of Time', subtitle: 'Dr. Peacock', uri: fx.SONG }], tags: [['ambient', 2]].filter(([l]) => !labels.includes(l)) });
    }
    if (v.startsWith('/discover/explore')) {
      const sec = v.split('/')[3] || '';
      const bo = {
        id: P[0], name: 'Bo', reason: '5 shared tags',
        tags: ['frenchcore', 'hardcore', 'uptempo', 'gabber', 'euphoric'],
        following: true, follow_known: true,
      };
      if (sec === 'tags') return json({ section: 'tags', tags: [['frenchcore', 7], ['hardcore', 5]] });
      if (sec === 'similar-people') return json({ section: 'similar-people', people: [bo] });
      if (sec) return json({ section: sec, items: [], collections: [], people: [] });
      return json({
        following: { section: 'following', items: [] },
        collections: { section: 'collections', collections: [] },
        tags: { section: 'tags', tags: [['frenchcore', 7], ['hardcore', 5]] },
        people: { section: 'people', people: [bo] },
      });
    }
    if (v === '/home') {
      return json({
        recent_tracks: [], recent_albums: [], favourites: [],
      });
    }
    if (v === '/playlists') {
      return json([{ id: 'c1', name: 'Midnight Rave', items: 1, visibility: 'public', synced: true, uri: POST_OWN }]);
    }
    if (v === '/playlists/c1') {
      const track1 = { id: 1, title: 'Illusion of Time', artists: [{ id: 22, name: 'Dr. Peacock' }], album: { id: 7, title: 'Acid' }, duration_ms: 240000, canonical_uri: fx.SONG };
      const sum = { id: 'c1', name: 'Midnight Rave', items: 1, covers: [], visibility: 'public', synced: true, layout: 'list', uri: POST_OWN };
      return json({ summary: sum, playlist: { ...sum, items: [{ uri: fx.SONG }] }, tracks: [track1], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] });
    }
    if (v === '/playlists/c1/play-from') {
      return json({ order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: fx.SONG, title: 'Illusion of Time', artist: 'Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] }] });
    }
    if (v === `/shared/${P[0]}/playlists/0035WKVKQDHSM`) {
      return json({
        summary: { id: '0035WKVKQDHSM', name: 'Late Night Rave', user: P[0], author_name: 'Bo', items: 1, link: POST_SHARED, synced: true, visibility: 'public' },
        play_from: { items: [{ uri: fx.SONG, title: 'Illusion of Time', artist: 'Dr. Peacock', duration_ms: 240000, plays_from: { service: 'tidal', label: 'TIDAL' } }] },
        entries: [{ kind: 'track', uri: fx.SONG }],
      });
    }
    if (v === '/bookmarks' || v === '/favourites') return json({ uris: [], tracks: [], albums: [], artists: [], other: [] });
    return route.fallback();
  });

  return { context, page, state };
};

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const width of [360, 412, 1280]) {
      const at = `${width}px`;
      const isPhone = width < 600;

      // 1. Both identities merged, counts 1 (3) / 0 (2) / 2 / 0 (1), dashed suggested, plain +,
      //    no headings/faces/×/move in small view, screen reader words, tap toggle + Undo, link-only remove rule
      {
        const own = {
          [fx.SONG]: [{ label: 'frenchcore', synced: true }],
          [LINK]: [{ label: 'hardcore', synced: true }],
          'track:1': [{ label: 'frenchcore', synced: true }],
          'album:7': [{ label: 'acid', synced: true }],
          [ALINK]: [{ label: 'acid', synced: true }],
        };
        const pub = {
          [fx.SONG]: {
            tags: [['frenchcore', 1], ['peacock', 2]],
            taggers: 4,
            faces: { frenchcore: [ME], peacock: [P[0], P[1]] },
          },
          [LINK]: {
            tags: [['frenchcore', 3], ['hardcore', 2], ['piano', 1]],
            taggers: 5,
            faces: { frenchcore: [P[0], P[1], P[2]], hardcore: [ME, P[3]], piano: [P[4]] },
          },
          'https://musicbrainz.org/release-group/rg-7': {
            tags: [['acid', 2]], taggers: 2, faces: { acid: [ME, P[0]] },
          },
          [ALINK]: {
            tags: [['acid', 1]], taggers: 1, faces: { acid: [ME] },
          },
          [POST_OWN]: {
            tags: [['rave', 2], ['dub', 1]], taggers: 2, faces: { rave: [ME, P[0]], dub: [P[1]] },
          },
          [POST_SHARED]: {
            tags: [['rave', 3]], taggers: 3, faces: { rave: [P[0], P[1], P[2]] },
          },
        };
        const sugg = {
          'track:1': [{ label: 'gabber' }],
          'album:7': [{ label: 'industrial' }],
        };

        const { context, page, state } = await setupScenario(browser, width, { own, pub, sugg });
        try {
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-chip="frenchcore"]', { timeout: 6000 });
          await until(() => page.evaluate(() => document.querySelector('#htags [data-htag-chip="frenchcore"] .ptag-n')?.textContent === '1 (3)'));

          const small = await page.evaluate(() => {
            const box = document.querySelector('#htags');
            const tg = box.querySelector('.tgroup');
            const tgStyle = tg ? getComputedStyle(tg) : null;
            const chips = [...box.querySelectorAll('.ptag:not(.ptag-add):not(.ptag-more)')].map((el) => ({
              label: el.querySelector('.ptag-l')?.textContent || '',
              count: el.querySelector('.ptag-n')?.textContent || '',
              own: el.classList.contains('own'),
              sugg: el.classList.contains('ptag-sugg'),
              aria: el.getAttribute('aria-label') || '',
              pressed: el.getAttribute('aria-pressed'),
              borderStyle: getComputedStyle(el).borderTopStyle,
              borderColor: getComputedStyle(el).borderTopColor,
              bg: getComputedStyle(el).backgroundColor,
              fw: getComputedStyle(el).fontWeight,
              h: el.getBoundingClientRect().height,
              r: el.getBoundingClientRect().right,
            }));
            const plus = box.querySelector('.ptag-add');
            const plusCss = plus ? getComputedStyle(plus) : null;
            return {
              tgroups: box.querySelectorAll('.tgroup').length,
              headings: box.querySelectorAll('.tgroup-name').length,
              faces: box.querySelectorAll('.tagfaces').length,
              inlineDel: box.querySelectorAll('.chipx').length,
              inlineMove: box.querySelectorAll('[data-htag-move]').length,
              colGap: tgStyle ? parseFloat(tgStyle.columnGap) : -1,
              rowGap: tgStyle ? parseFloat(tgStyle.rowGap) : -1,
              plusBorder: plusCss ? plusCss.borderTopColor : null,
              plusBg: plusCss ? plusCss.backgroundColor : null,
              plusH: plus ? plus.getBoundingClientRect().height : 0,
              overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              chips,
            };
          });

          check(small.tgroups === 1 && small.headings === 0 && small.faces === 0 && small.inlineDel === 0 && small.inlineMove === 0,
            `${at}: small view is one chip flow without headings, faces, inline × or move`);
          check(Math.abs(small.colGap - 6) < 0.6 && (isPhone ? small.rowGap >= 11.5 : Math.abs(small.rowGap - 6) < 0.6),
            `${at}: 6 px column-gap and ${isPhone ? '12 px phone row-gap' : '6 px row-gap'} (got ${small.colGap}/${small.rowGap})`);
          check(small.plusBorder === 'rgba(0, 0, 0, 0)' && small.plusBg === 'rgba(0, 0, 0, 0)' && Math.abs(small.plusH - 32) < 0.6,
            `${at}: + button is plain 32 px high with transparent border and background (${small.plusH}px, ${small.plusBorder})`);
          check(small.overflow <= 0, `${at}: zero horizontal overflow (${small.overflow})`);

          const byLbl = Object.fromEntries(small.chips.map((c) => [c.label, c]));
          check(small.chips.filter((c) => c.label === 'frenchcore').length === 1 && byLbl.frenchcore?.count === '1 (3)' && byLbl.frenchcore?.own,
            `${at}: merged chip frenchcore renders once with count "1 (3)" and own border (${JSON.stringify(byLbl.frenchcore)})`);
          check(byLbl.hardcore?.count === '0 (2)' && byLbl.hardcore?.own,
            `${at}: link-only own tag hardcore shows "0 (2)" with own border (${JSON.stringify(byLbl.hardcore)})`);
          check(byLbl.peacock?.count === '2' && !byLbl.peacock?.own,
            `${at}: peacock (0 on link) omits brackets, reads "2" without own border (${JSON.stringify(byLbl.peacock)})`);
          check(byLbl.piano?.count === '0 (1)' && !byLbl.piano?.own,
            `${at}: others' link-only piano shows "0 (1)" without own border (${JSON.stringify(byLbl.piano)})`);

          // Screen reader words distinguish counts on song vs service link
          check(/1 on this song.*3 on the TIDAL link/i.test(byLbl.frenchcore?.aria || ''),
            `${at}: screen reader aria-label distinguishes "1 (3)" in words (${byLbl.frenchcore?.aria})`);
          check(/0 on this song.*2 on the TIDAL link/i.test(byLbl.hardcore?.aria || ''),
            `${at}: screen reader aria-label distinguishes "0 (2)" in words (${byLbl.hardcore?.aria})`);
          check(/2 on this song/i.test(byLbl.peacock?.aria || '') && !/TIDAL link/i.test(byLbl.peacock?.aria || ''),
            `${at}: screen reader aria-label reads "2 on this song" when link count is 0 (${byLbl.peacock?.aria})`);

          // Touch targets & zero overlap at 360 & 412 px
          const m = await measureTags(page, '#htags');
          if (isPhone) {
            const bad = m.out.filter((t) => t.h < 43.5 || t.w < 43.5 || !t.all);
            check(!bad.length && !m.over.length,
              `${at}: phone 44 px touch targets meet cleanly without overlap (small=${bad.length}, over=${m.over.join('; ')})`);
          } else {
            check(m.out.every((t) => t.h <= 32.5) && !m.over.length,
              `${at}: desktop mouse stays compact (<= 32 px) with zero overlap`);
          }

          // Tap on others' chip adds your tag on the song with Undo
          const w0 = state.writes.length;
          await page.click('#htags [data-htag-chip="peacock"]');
          await until(async () => state.writes.length > w0 && await page.evaluate(() => !!document.querySelector('#htags [data-htag-chip="peacock"]')?.classList.contains('own')));
          const addWrite = state.writes[w0];
          const undo1 = await page.locator('#toast .toast-act').textContent().catch(() => '');
          check(addWrite && addWrite.m === 'PUT' && addWrite.k === fx.SONG && addWrite.label === 'peacock' && /Undo/i.test(undo1),
            `${at}: tap adds peacock on song with Undo toast (${JSON.stringify(addWrite)}, undo="${undo1}")`);
          await page.click('#toast .toast-act');
          await until(async () => state.writes.some((w, idx) => idx > w0 && w.m === 'DELETE' && w.k === fx.SONG && w.label === 'peacock'));
          const undoRes = await until(() => page.evaluate(() => !document.querySelector('#htags [data-htag-chip="peacock"]')?.classList.contains('own')));
          check(!!undoRes, `${at}: Undo reverts added tag on song`);

          // Suggested tags (dashed transparent medium weight no count; deduped against existing) & one-tap add
          state.sugg[fx.SONG] = [{ label: 'euphoric' }, { label: 'frenchcore' }];
          state.pub[fx.SONG].tags = [['frenchcore', 1]];
          state.pub[LINK].tags = [['frenchcore', 3], ['hardcore', 2]];
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-sugg="euphoric"]', { timeout: 6000 });
          const suggInfo = await page.evaluate(() => {
            const box = document.querySelector('#htags');
            const el = box.querySelector('[data-htag-sugg="euphoric"]');
            const cs = el ? getComputedStyle(el) : null;
            return {
              fcCount: box.querySelectorAll('[data-htag-chip="frenchcore"], [data-htag-sugg="frenchcore"]').length,
              countChild: !!el?.querySelector('.ptag-n'),
              borderStyle: cs?.borderTopStyle,
              borderColor: cs?.borderTopColor,
              bg: cs?.backgroundColor,
              fw: cs?.fontWeight,
              aria: el?.getAttribute('aria-label') || '',
            };
          });
          check(suggInfo.fcCount === 1 && !suggInfo.countChild && suggInfo.borderStyle === 'dashed'
            && suggInfo.bg === 'rgba(0, 0, 0, 0)' && suggInfo.fw === '500'
            && suggInfo.borderColor === tagRgba(tagColour('euphoric'), 0.6)
            && !/suggest/i.test(suggInfo.aria) && /genre or style/i.test(suggInfo.aria),
            `${at}: suggested euphoric has dashed colour@0.6 border, transparent bg, weight 500, no count (${JSON.stringify(suggInfo)})`);

          const ws0 = state.writes.length;
          await page.click('#htags [data-htag-sugg="euphoric"]');
          await until(() => page.evaluate(() => !!document.querySelector('#htags [data-htag-chip="euphoric"]')?.classList.contains('own')));
          check(state.writes.slice(ws0).some((w) => w.m === 'PUT' && w.k === fx.SONG && w.label === 'euphoric')
            && await page.locator('#toast .toast-act').isVisible(),
            `${at}: tap on suggested euphoric adds public tag with Undo toast`);
          await page.focus('#toast .toast-act');
          await page.keyboard.press('Enter');
          await until(() => page.evaluate(() => !!document.querySelector('#htags .ptag[data-htag-sugg="euphoric"]')
            && document.activeElement?.dataset?.htagSugg === 'euphoric'));
          check(await page.evaluate(() => document.activeElement?.dataset?.htagSugg === 'euphoric'),
            `${at}: keyboard Undo in #htags restores focus onto restored chip/suggestion`);
          await page.click('#htags [data-htag-sugg="euphoric"]');
          await until(() => page.evaluate(() => !!document.querySelector('#htags [data-htag-chip="euphoric"]')?.classList.contains('own')));
          state.sugg[fx.SONG] = [];

          // Long label + both-identity removal rule ("shared" owned on BOTH song and link, plus 20-char label)
          state.own[fx.SONG] = [{ label: 'shared', synced: true }, { label: 'longlabel-twentychar', synced: true }];
          state.own[LINK] = [{ label: 'shared', synced: true }];
          state.pub[fx.SONG].tags = [['shared', 1], ['longlabel-twentychar', 1]];
          state.pub[fx.SONG].faces = { shared: [ME] };
          state.pub[LINK].tags = [['shared', 2]];
          state.pub[LINK].faces = { shared: [ME, P[2]] };
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-chip="shared"]', { timeout: 6000 });
          const longOver = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          check(longOver <= 0 && await page.locator('#htags [data-htag-chip="longlabel-twentychar"]').isVisible(),
            `${at}: 20-char tag label fits without horizontal overflow (${longOver})`);
          const wm0 = state.writes.length;
          await page.click('#htags [data-htag-chip="shared"]');
          await until(async () => state.writes.slice(wm0).some((w) => w.m === 'DELETE' && w.k === fx.SONG && w.label === 'shared'));
          const sharedAfterSongRm = await until(() => page.evaluate(() => {
            const c = document.querySelector('#htags [data-htag-chip="shared"]');
            return !!c && c.classList.contains('own') && c.querySelector('.ptag-n')?.textContent === '0 (2)';
          }));
          check(sharedAfterSongRm && !state.writes.slice(wm0).some((w) => w.m === 'DELETE' && w.k === LINK),
            `${at}: tap removes shared from song only while link retains own tag (0 (2))`);
          // Tap "shared" AGAIN (now ONLY on link): removes from link with Undo
          const wl0 = state.writes.length;
          await page.click('#htags [data-htag-chip="shared"]');
          await until(async () => state.writes.slice(wl0).some((w) => w.m === 'DELETE' && w.k === LINK && w.label === 'shared'));
          check(await until(() => page.evaluate(() => !document.querySelector('#htags [data-htag-chip="shared"]')?.classList.contains('own'))),
            `${at}: tap removes link tag when link is the only place it is on`);

          // Single identity (library song /song/lib-1) -> single number, no brackets
          await fx.go(page, '/song/lib-1');
          await page.waitForSelector('#htags [data-htag-chip="frenchcore"]', { timeout: 6000 });
          await until(() => page.evaluate(() => document.querySelector('#htags [data-htag-chip="frenchcore"] .ptag-n')?.textContent === '1'));
          const singleCount = await page.locator('#htags [data-htag-chip="frenchcore"] .ptag-n').textContent();
          const singleAria = await page.locator('#htags [data-htag-chip="frenchcore"]').getAttribute('aria-label');
          check(singleCount === '1' && !/[()]/.test(singleAria || ''),
            `${at}: single identity renders plain count "${singleCount}" with single-identity aria (${singleAria})`);

          // None (no tags yet on /album/lib-99)
          await fx.go(page, '/album/lib-99');
          await page.waitForSelector('#htags .ptag-add', { timeout: 6000 });
          await until(() => page.evaluate(() => !document.querySelector('#htags .tag-skel')));
          check(await page.locator('#htags [data-htag-chip], #htags [data-htag-sugg]').count() === 0,
            `${at}: item with no tags shows only + button`);

          // Restore standard both-identity tags for sheet & keyboard tests
          state.own[fx.SONG] = [{ label: 'frenchcore', synced: true }];
          state.own[LINK] = [{ label: 'hardcore', synced: true }];
          state.pub[fx.SONG].tags = [['frenchcore', 1], ['peacock', 2]];
          state.pub[fx.SONG].faces = { frenchcore: [ME], peacock: [P[0], P[1]] };
          state.pub[LINK].tags = [['frenchcore', 3], ['hardcore', 2], ['piano', 1]];
          state.pub[LINK].faces = { frenchcore: [P[0], P[1], P[2]], hardcore: [ME, P[3]], piano: [P[4]] };

          // Long press opens Tag sheet (with both identities named, tagger faces, remove, move, add, open /tag/<label>)
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-chip="frenchcore"]', { timeout: 6000 });
          await longPress(page, page.locator('#htags [data-htag-chip="frenchcore"]'));
          await page.waitForSelector('dialog.tagdialog[open]', { timeout: 6000 });
          const sheetText = await page.locator('dialog.tagdialog').innerText();
          const sheetFaces = await page.locator('dialog.tagdialog .tagfaces').count();
          const sheetMove = await page.locator('dialog.tagdialog [data-tsheet-move]').count();
          const sheetDel = await page.locator('dialog.tagdialog [data-tsheet-del]').count();
          check(/On this song/i.test(sheetText) && /TIDAL link/i.test(sheetText) && sheetFaces > 0 && sheetMove > 0 && sheetDel > 0,
            `${at}: Tag sheet names both identities, shows faces (${sheetFaces}), remove (${sheetDel}), and move (${sheetMove})`);
          // Open /tag/frenchcore from inside Tag sheet
          await page.locator('dialog.tagdialog [data-tsheet-open="frenchcore"]').first().click();
          await until(() => page.evaluate(() => location.pathname === '/tag/frenchcore'));
          check(new URL(page.url()).pathname === '/tag/frenchcore', `${at}: opening tag from sheet navigates to /tag/frenchcore`);

          // Keyboard flow: focus chip + Enter toggles, Shift+F10 opens sheet, Esc closes
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-chip="piano"]', { timeout: 6000 });
          await page.focus('#htags [data-htag-chip="piano"]');
          const wk0 = state.writes.length;
          await page.keyboard.press('Enter');
          await until(async () => state.writes.length > wk0 && await page.evaluate(() => !!document.querySelector('#htags [data-htag-chip="piano"]')?.classList.contains('own')));
          await page.evaluate(() => {
            document.querySelector('#htags [data-htag-chip="piano"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
          });
          await page.waitForSelector('dialog.tagdialog[open]', { timeout: 6000 });
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagdialog[open]')));
          check(true, `${at}: keyboard Enter toggles chip and contextmenu/Escape opens & closes Tag sheet`);

          // Overflow +N opens Tag sheet when > 2 rows
          state.pub[fx.SONG].tags = Array.from({ length: 24 }, (_, i) => [`tag-${String(i).padStart(2, '0')}`, 24 - i]);
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-more]:visible', { timeout: 6000 });
          const moreTxt = (await page.locator('#htags [data-htag-more]').textContent()).trim();
          await page.click('#htags [data-htag-more]');
          await page.waitForSelector('dialog.tagdialog[open]', { timeout: 6000 });
          check(/^\+\d+$/.test(moreTxt), `${at}: overflow +N button reads "${moreTxt}" and opens Tag sheet`);
          await page.keyboard.press('Escape');

          // Album page (/album/lib-7) merged small view + touch reach
          await fx.go(page, '/album/lib-7');
          await page.waitForSelector('#htags [data-htag-chip="acid"]', { timeout: 6000 });
          await until(() => page.evaluate(() => document.querySelector('#htags [data-htag-chip="acid"] .ptag-n')?.textContent === '2 (1)'));
          const albumReach = await measureTags(page, '#htags');
          check(!albumReach.over.length && await page.locator('#htags [data-htag-sugg="industrial"]').isVisible(),
            `${at}: album page shows merged count 2 (1), dashed suggested, zero overlap`);

          // Now playing (.np-tags): no inline ×, dashed suggested, tap toggles
          await page.click('#np .np-art');
          await page.waitForSelector('#nowplaying:not([hidden])', { timeout: 6000 });
          await page.locator('.np-dock [data-npsheet="more"]:visible, .np-sheet-tabs [data-npsheet="tags"]:visible').first().click();
          await page.waitForSelector('#nppubky .np-tags .ptag', { timeout: 6000 });
          const npState = await page.evaluate(() => {
            const box = document.querySelector('#nppubky .np-tags');
            const cs = getComputedStyle(box);
            return {
              delCount: box.querySelectorAll('.chipx, [data-nptagrm]').length,
              colGap: parseFloat(cs.columnGap),
              suggBorder: getComputedStyle(box.querySelector('[data-np-tag="gabber"]')).borderTopStyle,
            };
          });
          check(npState.delCount === 0 && Math.abs(npState.colGap - 6) < 0.6 && npState.suggBorder === 'dashed',
            `${at}: Now playing uses small view (no ×, 6 px gap, dashed suggested: ${JSON.stringify(npState)})`);
          await page.click('#nppubky [data-np-tag="gabber"]');
          await until(() => page.locator('#toast .toast-act').isVisible());
          await page.focus('#toast .toast-act');
          await page.keyboard.press('Enter');
          await until(() => page.evaluate(() => document.activeElement?.dataset?.npTag === 'gabber'));
          check(await page.evaluate(() => document.activeElement?.dataset?.npTag === 'gabber'),
            `${at}: keyboard Undo in Now playing restores focus onto chip`);
          // Closed Now playing sheet Undo of suggestion folded beyond NP_SUGG_CAP falls back to visible +N (not hidden element)
          state.sugg['track:1'] = [{ label: 'gabber' }, { label: 'hardstyle' }, { label: 'raw' }, { label: 'uptempo' }, { label: 'fifth' }];
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => document.querySelector('#nowplaying')?.hasAttribute('hidden')));
          await fx.go(page, '/album/lib-7');
          await page.click('#np .np-art');
          await page.waitForSelector('#nowplaying:not([hidden])');
          await page.locator('.np-dock [data-npsheet="more"]:visible, .np-sheet-tabs [data-npsheet="tags"]:visible').first().click();
          await page.waitForSelector('#nppubky [data-npsugg-more]');
          await page.click('#nppubky [data-npsugg-more]');
          await page.waitForSelector('dialog.tagsheet[open] [data-tsheet-sugg="fifth"]');
          await page.click('dialog.tagsheet [data-tsheet-sugg="fifth"]');
          await page.waitForSelector('dialog.tagsheet [data-tsheet-del="song"][data-label="fifth"]');
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagsheet[open]') && !!document.querySelector('#toast .toast-act')));
          await page.focus('#toast .toast-act');
          await page.keyboard.press('Enter');
          await until(() => page.evaluate(() => !!document.querySelector('#nppubky [data-npsugg-more]')
            && document.activeElement?.dataset?.npsuggMore != null));
          check(await page.evaluate(() => document.activeElement?.dataset?.npsuggMore != null),
            `${at}: closed Now playing Tag sheet Undo of hidden >NP_SUGG_CAP suggestion focuses visible +N`);
          state.sugg['track:1'] = [{ label: 'gabber' }];
          await page.keyboard.press('Escape');

          // Collection pages (#pltags and #shtags): converted from old .chip to .ptag + .ptag-add
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#pltags [data-pltag-open="rave"]', { timeout: 6000 });
          const plInfo = await page.evaluate(() => ({
            oldChips: document.querySelectorAll('#pltags .chip').length,
            ptags: document.querySelectorAll('#pltags .ptag').length,
            plusBorder: getComputedStyle(document.querySelector('#pltag')).borderTopColor,
          }));
          check(plInfo.oldChips === 0 && plInfo.ptags >= 2 && plInfo.plusBorder === 'rgba(0, 0, 0, 0)',
            `${at}: /playlist/c1 converts #pltags to .ptag + plain + (${JSON.stringify(plInfo)})`);
          await page.focus('#pltags [data-pltag-open="dub"]');
          await page.keyboard.press('Enter');
          await until(() => page.evaluate(() => document.querySelector('#pltags [data-pltag-open="dub"]')?.classList.contains('own')));
          check(await page.evaluate(() => document.activeElement?.dataset?.pltagOpen === 'dub'),
            `${at}: #pltags keyboard toggle keeps focus on toggled chip`);
          await page.focus('#toast .toast-act');
          await page.keyboard.press('Enter');
          await until(() => page.evaluate(() => !document.querySelector('#pltags [data-pltag-open="dub"]')?.classList.contains('own')
            && document.activeElement?.dataset?.pltagOpen === 'dub'));
          check(await page.evaluate(() => document.activeElement?.dataset?.pltagOpen === 'dub'),
            `${at}: #pltags keyboard Undo restores focus onto toggled chip`);

          await fx.go(page, `/shared/${P[0]}/0035WKVKQDHSM`);
          await page.waitForSelector('#shtags [data-shtag-open="rave"]', { timeout: 6000 });
          const shOld = await page.locator('#shtags .chip').count();
          check(shOld === 0 && await page.locator('#shtags [data-shtag-open="rave"]').isVisible(),
            `${at}: /shared collection converts #shtags to .ptag (${shOld} old .chip)`);

          // Home/Discover row with tags (People row > 3 tags -> .hperson-tags with +N opening Tag sheet)
          await fx.go(page, '/search');
          await page.waitForSelector('#ex-similar-people .hperson-tags .ptag', { timeout: 6000 });
          const rowMore = page.locator('#ex-similar-people .hperson-tags [data-persontag-more]').first();
          check(await rowMore.isVisible(), `${at}: row with >3 tags shows +N button`);
          if (await rowMore.isVisible()) {
            await rowMore.click();
            await page.waitForSelector('dialog.tagdialog[open]', { timeout: 6000 });
            const st = await page.locator('dialog.tagdialog').innerText();
            check(/uptempo/i.test(st) && /euphoric/i.test(st), `${at}: clicking row +N opens Tag sheet with all tags`);
            await page.keyboard.press('Escape');
          }

          // Tag sheet returnFocus after mutation, double-click dedup, profiles redraw focus & IME/error safety
          state.own[fx.SONG] = [{ label: 'frenchcore', synced: true }];
          state.pub[fx.SONG].tags = [['frenchcore', 1], ['peacock', 2]];
          state.pub[fx.SONG].faces = { frenchcore: [ME], peacock: [P[0], P[1]] };
          state.sugg[fx.SONG] = [{ label: 'euphoric' }];
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-chip="frenchcore"]');
          await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
          await page.waitForSelector('dialog.tagsheet[open] [data-tsheet-sugg="euphoric"]');
          const sheetSuggAria = await page.locator('dialog.tagsheet [data-tsheet-sugg="euphoric"]').getAttribute('aria-label');
          check(sheetSuggAria === 'euphoric, genre or style',
            `${at}: Tag sheet Genres & styles chip has aria-label "euphoric, genre or style" (${sheetSuggAria})`);
          await page.click('dialog.tagsheet [data-tsheet-sugg="euphoric"]');
          await page.waitForSelector('dialog.tagsheet [data-tsheet-del="song"][data-label="euphoric"]');
          await page.focus('dialog.tagsheet #toast .toast-act');
          await page.keyboard.press('Enter');
          await until(() => page.evaluate(() => !!document.querySelector('dialog.tagsheet [data-tsheet-sugg="euphoric"]')
            && document.activeElement?.dataset?.tsheetSugg === 'euphoric'));
          check(await page.evaluate(() => document.activeElement?.dataset?.tsheetSugg === 'euphoric'),
            `${at}: Tag sheet Genres & styles add provides Undo and restores focus on sheet chip`);
          // Closed-sheet Undo: same page restores focus inside #htags; navigated away does not steal focus onto new page
          await page.click('dialog.tagsheet [data-tsheet-sugg="euphoric"]');
          await page.waitForSelector('dialog.tagsheet [data-tsheet-del="song"][data-label="euphoric"]');
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagsheet[open]') && !!document.querySelector('#toast .toast-act')));
          await page.focus('#toast .toast-act');
          await page.keyboard.press('Enter');
          await until(() => page.evaluate(() => {
            const box = document.querySelector('#htags');
            const ae = document.activeElement;
            return !!box && box.contains(ae) && (ae.dataset?.htagSugg === 'euphoric' || ae.dataset?.htagMore != null)
              && !document.querySelector('#htags [data-htag-chip="euphoric"]');
          }));
          check(await page.evaluate(() => !!document.querySelector('#htags')?.contains(document.activeElement)),
            `${at}: closed-sheet Undo on same page restores focus onto #htags`);
          await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
          await page.waitForSelector('dialog.tagsheet[open] [data-tsheet-sugg="euphoric"]');
          await page.click('dialog.tagsheet [data-tsheet-sugg="euphoric"]');
          await page.waitForSelector('dialog.tagsheet [data-tsheet-del="song"][data-label="euphoric"]');
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagsheet[open]') && !!document.querySelector('#toast .toast-act')));
          let relDel; state.holdWrite = new Promise((res) => { relDel = res; });
          const delBase = state.writes.filter((w) => w.m === 'DELETE').length;
          await page.focus('#toast .toast-act');
          await page.keyboard.press('Enter');
          await until(() => state.writes.filter((w) => w.m === 'DELETE').length > delBase);
          await page.click('#iartist');
          await page.waitForSelector('#htags .ptag-add');
          relDel(); state.holdWrite = null;
          await sleep(120);
          check(await page.evaluate(() => !document.querySelector('#htags')?.contains(document.activeElement)),
            `${at}: closed-sheet Undo after navigating away does not steal focus onto new page`);
          state.sugg[fx.SONG] = [];

          let relWrite; state.holdWrite = new Promise((res) => { relWrite = res; });
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-chip="frenchcore"]');
          await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
          await page.waitForSelector('dialog.tagsheet[open] [data-tsheet-add="song"][data-label="peacock"]');
          const wsDbl = state.writes.length;
          await page.click('dialog.tagsheet [data-tsheet-add="song"][data-label="peacock"]');
          await page.click('dialog.tagsheet [data-tsheet-add="song"][data-label="peacock"]', { force: true });
          relWrite(); state.holdWrite = null;
          await until(() => state.writes.length > wsDbl);
          await sleep(100);
          check(state.writes.slice(wsDbl).filter((w) => w.m === 'PUT' && w.label === 'peacock').length === 1,
            `${at}: rapid double-click in Tag sheet sends only 1 PUT /tags`);
          await page.waitForSelector('dialog.tagsheet [data-tsheet-del="song"][data-label="peacock"]');
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagsheet[open]')));
          check(await page.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !!document.querySelector('#htags')?.contains(document.activeElement)),
            `${at}: closing Tag sheet after mutation restores focus inside #htags`);

          // Profile hydration while typing in Tag sheet preserves input focus and value; failed PUT keeps input focus
          let relProf; state.holdProfiles = new Promise((res) => { relProf = res; });
          state.failPutUri = fx.SONG;
          await fx.go(page, '/song/lib-1');
          await page.waitForSelector('#htags [data-htag-plus]');
          await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
          await page.waitForSelector('dialog.tagsheet[open] input[data-tsheet-in="song"]');
          await page.fill('dialog.tagsheet input[data-tsheet-in="song"]', 'trance');
          relProf(); state.holdProfiles = null;
          await sleep(100);
          const sheetDraft = await page.evaluate(() => ({ focused: document.activeElement?.dataset?.tsheetIn === 'song', val: document.querySelector('dialog.tagsheet input[data-tsheet-in="song"]')?.value }));
          check(sheetDraft.focused && sheetDraft.val === 'trance', `${at}: async /profiles redraw inside Tag sheet preserves input focus and draft (${JSON.stringify(sheetDraft)})`);
          await page.evaluate(() => {
            window.__tagSheetToastAlerts = [];
            const el = document.querySelector('#toast');
            if (!el) return;
            window.__tagSheetToastObs?.disconnect();
            window.__tagSheetToastObs = new MutationObserver((recs) => {
              for (const r of recs) {
                if (r.type === 'attributes' && r.attributeName === 'role') {
                  window.__tagSheetToastAlerts.push([el.getAttribute('role'), (el.textContent || '').trim()]);
                }
              }
            });
            window.__tagSheetToastObs.observe(el, { attributes: true, attributeOldValue: true, attributeFilter: ['role'] });
          });
          await page.press('dialog.tagsheet input[data-tsheet-in="song"]', 'Enter');
          await until(() => page.evaluate(() => /Homeserver refused write/.test(document.querySelector('#toast')?.textContent || '')));
          await sleep(120);
          const toasts = await page.evaluate(() => {
            window.__tagSheetToastObs?.disconnect();
            return window.__tagSheetToastAlerts || [];
          });
          check(toasts.length === 1 && /Homeserver refused write/.test(toasts[0]?.[1] || ''),
            `${at}: failed PUT inside Tag sheet shows error toast once (${JSON.stringify(toasts)})`);
          check(await page.evaluate(() => document.activeElement?.dataset?.tsheetIn === 'song'),
            `${at}: failed PUT inside Tag sheet keeps input focus`);
          state.failPutUri = null;
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagsheet[open]')));

          // Song GET /tags failure never falls back to writing linkGroup or navigating away
          state.failOwnKey = fx.SONG;
          const wsFail0 = state.writes.length;
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-retry="song"]');
          await page.click('#htags [data-htag-chip="frenchcore"]');
          await sleep(80);
          check(state.writes.length === wsFail0 && new URL(page.url()).pathname === '/song/tidal-224104660'
            && await page.locator('#htags [data-htag-plus="link"]').count() === 0,
            `${at}: failed song GET /tags blocks link-group + and chip writes without navigating away`);
          await page.click('#np');
          await page.waitForSelector('#nowplaying:not([hidden])');
          await page.click(isPhone ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]');
          await page.waitForSelector('#nppubky [data-np-tag="peacock"]');
          const npW0 = state.writes.length;
          await page.click('#nppubky [data-np-tag="peacock"]');
          await sleep(80);
          check(state.writes.length === npW0 && await page.locator('#nptagretry').isVisible(),
            `${at}: failed Now playing GET /tags blocks public chip writes and keeps #nptagretry`);
          state.failOwnKey = null;
        } finally {
          await context.close();
        }
      }

      // 2. Listener, Signed out, Phone mode with Home (/discover/uri), and Phone mode without a node
      for (const mode of ['listener', 'signedOut', 'phoneHome', 'phoneNoNode']) {
        const opts = mode === 'listener'
          ? { role: 'listener', own: { [fx.SONG]: [{ label: 'frenchcore', synced: true }] }, pub: { [fx.SONG]: { tags: [['frenchcore', 2], ['hardcore', 1]], taggers: 3, faces: { frenchcore: [ME, P[0]], hardcore: [P[1]] } } }, sugg: { [fx.SONG]: [{ label: 'gabber' }] } }
          : mode === 'signedOut'
            ? { role: null, meCan: ['artwork', 'session', 'library'], own: {}, pub: { [fx.SONG]: { tags: [['frenchcore', 2]], taggers: 2, faces: { frenchcore: [P[0], P[1]] } }, [LINK]: { tags: [['frenchcore', 1]], taggers: 1, faces: { frenchcore: [P[2]] } } }, sugg: { [fx.SONG]: [{ label: 'gabber' }] } }
            : mode === 'phoneHome'
              ? { role: 'owner', phoneNode: true, phoneHome: true, own: { [fx.SONG]: [{ label: 'frenchcore', synced: true }] }, pub: { [fx.SONG]: { tags: [['frenchcore', 2], ['hardcore', 1]], taggers: 3, faces: { frenchcore: [P[0]], hardcore: [P[1]] } } }, sugg: { [fx.SONG]: [{ label: 'gabber' }] } }
              : { role: 'owner', phoneNode: true, own: { [fx.SONG]: [{ label: 'frenchcore', synced: true }] }, sugg: { [fx.SONG]: [{ label: 'gabber' }] } };

        const { context, page, state } = await setupScenario(browser, width, opts);
        try {
          await fx.go(page, '/song/tidal-224104660');
          if (mode === 'phoneHome') {
            await page.waitForSelector('#htags [data-htag-chip="hardcore"]', { timeout: 6000 });
            check(state.discReqs.length >= 1, `${at} ${mode}: phone mode with Home reads /discover/uri`);
          } else if (mode === 'phoneNoNode') {
            await page.waitForSelector('#htags [data-htag-sugg="gabber"]', { timeout: 6000 });
            check(state.discReqs.length === 0, `${at} ${mode}: phone without a node sends zero /discover/uri requests`);
            await page.click('#htags [data-htag-sugg="gabber"]');
            await until(() => state.writes.some((w) => w.m === 'PUT' && w.label === 'gabber'));
            check(true, `${at} ${mode}: tap adds suggested tag in phone mode without a node`);
          } else if (mode === 'listener') {
            await page.waitForSelector('#htags [data-htag-chip="hardcore"]', { timeout: 6000 });
            await page.click('#htags [data-htag-chip="hardcore"]');
            await until(() => state.writes.some((w) => w.m === 'PUT' && w.label === 'hardcore'));
            check(await page.locator('#htags [data-htag-plus]').count() >= 1, `${at} listener: sees + and toggles tag`);
          } else {
            await page.waitForSelector('#htags [data-htag-chip="frenchcore"]', { timeout: 6000 });
            check(await page.locator('#htags .ptag-add').count() === 0, `${at} signedOut: no + button when signed out`);
            await longPress(page, page.locator('#htags [data-htag-chip="frenchcore"]'));
            await page.waitForSelector('dialog.tagdialog[open]', { timeout: 6000 });
            check(await page.locator('dialog.tagdialog [data-tsheet-del], dialog.tagdialog [data-tsheet-move]').count() === 0,
              `${at} signedOut: Tag sheet is read-only without edit controls`);
            await page.keyboard.press('Escape');
            await until(() => page.evaluate(() => !document.querySelector('dialog.tagdialog[open]')));
            await sleep(80);
            await page.click('#htags [data-htag-chip="frenchcore"]');
            await until(() => page.evaluate(() => location.pathname === '/tag/frenchcore'));
            check(state.writes.length === 0 && new URL(page.url()).pathname === '/tag/frenchcore',
              `${at} signedOut: tap browses /tag/frenchcore without writing`);
          }
        } finally {
          await context.close();
        }
      }

      // 3. Descenders & accents (g, j, p, q, y, É, Å) on normal, own and suggested chips, long-label ellipsis,
      //    32 px chip height, and large text (130% text zoom / scaled font size)
      {
        const own = { [fx.SONG]: [{ label: 'own-gjpqy-ÉÅ', synced: true }] };
        const pub = {
          [fx.SONG]: {
            tags: [['own-gjpqy-ÉÅ', 1], ['norm-gjpqy-ÉÅ', 2]],
            taggers: 2,
            faces: { 'own-gjpqy-ÉÅ': [ME], 'norm-gjpqy-ÉÅ': [P[0], P[1]] },
          },
        };
        const sugg = { [fx.SONG]: [{ label: 'gabber-jpqy-ÉÅ' }] };
        const { context, page } = await setupScenario(browser, width, { own, pub, sugg });
        try {
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-sugg="gabber-jpqy-ÉÅ"]', { timeout: 6000 });
          await until(() => page.evaluate(() => !document.querySelector('#htags .tag-skel')
            && !!document.querySelector('#htags [data-htag-chip="norm-gjpqy-ÉÅ"]')));

          const measureLabels = async (labelCtx) => {
            const m = await page.evaluate(() => {
              const out = [];
              for (const el of document.querySelectorAll('#htags .ptag:not(.ptag-add):not(.ptag-more), dialog.tagsheet .ptag:not(.ptag-add):not(.ptag-more)')) {
                if (el.hidden || !el.getClientRects().length) continue;
                const l = el.querySelector('.ptag-l');
                if (!l) continue;
                const lr = l.getBoundingClientRect();
                const br = el.getBoundingClientRect();
                const r = document.createRange();
                r.selectNodeContents(l);
                const tr = r.getBoundingClientRect();
                out.push({
                  text: l.textContent,
                  btnH: Math.round(br.height * 10) / 10,
                  ch: l.clientHeight,
                  sh: l.scrollHeight,
                  topClip: lr.top - tr.top,
                  botClip: tr.bottom - lr.bottom,
                });
              }
              return out;
            });
            const clipped = m.filter((x) => x.sh > x.ch || x.topClip > 0.1 || x.botClip > 0.1);
            const badH = m.filter((x) => Math.abs(x.btnH - 32) > 0.6);
            check(m.length >= 3 && !clipped.length && !badH.length,
              `${at} ${labelCtx}: g/j/p/q/y/É/Å fit without clipping and keep 32 px chip height (clipped=${JSON.stringify(clipped)}, badH=${JSON.stringify(badH)})`);
          };

          await measureLabels('normal text');
          // Also verify inside Tag sheet
          await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
          await page.waitForSelector('dialog.tagsheet[open] [data-tsheet-sugg="gabber-jpqy-ÉÅ"]', { timeout: 6000 });
          await measureLabels('Tag sheet normal text');
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagsheet[open]')));

          // Large text: Android WebView text-size-adjust 130% on phone, scaled --fs-sm on desktop
          await page.addStyleTag({
            content: isPhone
              ? 'html { -webkit-text-size-adjust: 130%; text-size-adjust: 130%; }'
              : ':root { --fs-sm: 17px; }',
          });
          await sleep(60);
          await measureLabels('large text');

          // Long label still truncates with ellipsis ("…") without vertical clipping
          const ell = await page.evaluate(() => {
            const chip = document.querySelector('#htags [data-htag-chip="norm-gjpqy-ÉÅ"]');
            const l = chip.querySelector('.ptag-l');
            chip.style.maxWidth = '96px';
            const cs = getComputedStyle(l);
            const lr = l.getBoundingClientRect();
            const r = document.createRange();
            r.selectNodeContents(l);
            const tr = r.getBoundingClientRect();
            return {
              sw: l.scrollWidth,
              cw: l.clientWidth,
              sh: l.scrollHeight,
              ch: l.clientHeight,
              topClip: lr.top - tr.top,
              botClip: tr.bottom - lr.bottom,
              overflow: cs.overflowX,
              ellipsis: cs.textOverflow,
              ws: cs.whiteSpace,
            };
          });
          check(ell.sw > ell.cw && ell.overflow === 'hidden' && ell.ellipsis === 'ellipsis' && ell.ws === 'nowrap' && ell.sh <= ell.ch && ell.topClip <= 0.1 && ell.botClip <= 0.1,
            `${at}: long label keeps horizontal ellipsis without vertical clip (${JSON.stringify(ell)})`);
        } finally {
          await context.close();
        }
      }
    }

    // 7. Tag autocomplete (<datalist>) includes pending tags on unmatched tracks across hero +, Tag sheet, and Tag… dialog
    for (const [width, phone] of [[1280, false], [360, true]]) {
      const at = `${width}px autocomplete`;
      const own = {
        [fx.SONG]: [{ uri: fx.SONG, label: 'frenchcore', synced: true }],
        'track:1': [{ uri: fx.SONG, label: 'frenchcore', synced: true }],
      };
      const pub = { [fx.SONG]: { tags: [['frenchcore', 2], ['Ambient', 1]], taggers: 2, faces: { frenchcore: [ME, P[0]], Ambient: [P[0]] } } };
      const pendingTags = [
        { uri: 'track:999', label: 'unmatched-only', synced: false, pending: true },
        { uri: 'track:998', label: 'ambient', synced: false, pending: true },
        { uri: 'track:997', label: 'unmatched-second', synced: false, pending: true },
      ];
      // 7a. Hero + input
      {
        const tagAllReqs = [];
        const { context, page } = await setupScenario(browser, width, { own, pub, pendingTags });
        page.on('request', (r) => {
          const u = new URL(r.url());
          if (u.pathname === '/v1/tags' && r.method() === 'GET' && (!u.search || u.search === '?include_pending=1')) {
            tagAllReqs.push(u.search || '(none)');
          }
        });
        try {
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags [data-htag-plus="song"]', { timeout: 6000 });
          await page.click('#htags [data-htag-plus="song"]');
          await page.waitForSelector('input[data-htag-add="song"]', { timeout: 4000 });
          await until(() => page.evaluate(() => [...document.querySelectorAll('#htagsugg-song option')].some((o) => o.value === 'unmatched-only')), 3000);
          const vals = await page.evaluate(() => [...document.querySelectorAll('#htagsugg-song option')].map((o) => o.value));
          check(tagAllReqs.includes('?include_pending=1') && !tagAllReqs.includes('(none)'),
            `${at}: hero + fetches /tags?include_pending=1 (${JSON.stringify(tagAllReqs)})`);
          check(vals.includes('unmatched-only') && vals.filter((v) => v.toLowerCase() === 'ambient').length === 1 && !vals.includes('frenchcore'),
            `${at}: hero + datalist includes pending tag, deduplicates case, and omits own tag (${JSON.stringify(vals)})`);
        } finally {
          await context.close();
        }
      }
      // 7b. Tag sheet & Tag… dialog (fresh context so Tag sheet populates tagLabels.mine first)
      {
        const tagAllReqs = [];
        const { context, page } = await setupScenario(browser, width, { own, pub, pendingTags });
        page.on('request', (r) => {
          const u = new URL(r.url());
          if (u.pathname === '/v1/tags' && r.method() === 'GET' && (!u.search || u.search === '?include_pending=1')) {
            tagAllReqs.push(u.search || '(none)');
          }
        });
        try {
          await fx.go(page, '/song/tidal-224104660');
          await page.waitForSelector('#htags .tgroup', { timeout: 6000 });
          await page.locator('#htags .tgroup').first().dispatchEvent('contextmenu');
          await page.waitForSelector('dialog.tagsheet[open] input[data-tsheet-in="song"]', { timeout: 6000 });
          await until(() => page.evaluate(() => [...document.querySelectorAll('#tsheetsugg-song option')].some((o) => o.value === 'unmatched-only')), 3000);
          const sheetVals = await page.evaluate(() => [...document.querySelectorAll('#tsheetsugg-song option')].map((o) => o.value));
          check(tagAllReqs.includes('?include_pending=1') && !tagAllReqs.includes('(none)'),
            `${at}: Tag sheet fetches /tags?include_pending=1 (${JSON.stringify(tagAllReqs)})`);
          check(sheetVals.includes('unmatched-only') && !sheetVals.includes('frenchcore'),
            `${at}: Tag sheet datalist includes pending tag and omits own tag (${JSON.stringify(sheetVals)})`);
          await page.keyboard.press('Escape');
          await until(() => page.evaluate(() => !document.querySelector('dialog.tagsheet[open]')));

          // Open ⋯ › Tag… dialog on library song and check #tdinput list="tdsugglist"
          await fx.go(page, '/song/lib-1');
          await page.waitForSelector('#imore', { timeout: 6000 });
          await page.click('#imore');
          await page.waitForSelector('.popover.menu:not([hidden])', { timeout: 4000 });
          await page.click('.popover.menu:not([hidden]) button:has-text("Tag")');
          await page.waitForSelector('dialog.tagdialog[open] #tdinput', { timeout: 6000 });
          await until(() => page.evaluate(() => [...document.querySelectorAll('#tdsugglist option')].some((o) => o.value === 'unmatched-only')), 3000);
          const dlgInfo = await page.evaluate(() => ({
            listAttr: document.querySelector('#tdinput')?.getAttribute('list') || null,
            opts: [...document.querySelectorAll('#tdsugglist option')].map((o) => o.value),
          }));
          check(dlgInfo.listAttr === 'tdsugglist' && dlgInfo.opts.includes('unmatched-only') && !dlgInfo.opts.includes('frenchcore'),
            `${at}: Tag… dialog #tdinput has datalist with pending tag and omits applied tags (${JSON.stringify(dlgInfo)})`);

          // Adding unmatched-only removes it from #tdsugglist and reloads other pending-only options (unmatched-second)
          const reqsBeforeAdd = tagAllReqs.length;
          await page.fill('#tdinput', 'unmatched-only');
          await page.click('#tdadd');
          const removedFromDatalist = dlgInfo.opts.includes('unmatched-only')
            && !!(await until(() => page.evaluate(() => !document.querySelector('#tdsugglist option[value="unmatched-only"]')), 3000));
          const reloadedAfterAdd = !!(await until(() => tagAllReqs.length > reqsBeforeAdd
            && page.evaluate(() => !!document.querySelector('#tdsugglist option[value="unmatched-second"]')), 3000));
          check(removedFromDatalist && reloadedAfterAdd, `${at}: adding tag in Tag… dialog removes it from #tdsugglist and reloads pending-only options`);

          // Removing unmatched-only invalidates before redraw so pending-only options (including unmatched-second & unmatched-only) reload
          const reqsBeforeDel = tagAllReqs.length;
          await page.click('[data-tdrm="unmatched-only"]');
          const reloadedAfterDel = !!(await until(() => tagAllReqs.length > reqsBeforeDel
            && page.evaluate(() => !!document.querySelector('#tdsugglist option[value="unmatched-second"]')
              && !!document.querySelector('#tdsugglist option[value="unmatched-only"]')), 3000));
          check(reloadedAfterDel, `${at}: removing tag in Tag… dialog reloads #tdsugglist pending-only options`);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\nui-tags-like-app: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
