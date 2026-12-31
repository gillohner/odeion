// On phones, Collections and Smart collections rows put their status pill under the summary and let
// collection titles wrap so names aren't cut off to a few letters at 320 px or under Android text
// zoom; the shared-collection link hint stays readable, zoomed Create/Open toolbars wrap cleanly,
// Tag page "Also tagged:" centers against its chips, and Person external link chips drop underlines.
// A person's shared collections are tiles: a long name stays inside its tile and is said whole in its label.
// Real candidate assets, isolated responses: node tools/ui-phone-collections-rows.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-collections-rows-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const PK1 = 'pk:o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const SHARED_ID = '0035WKVKQDHSM';

const PLAYLISTS = [
  { id: 'c1', name: 'Music and notes', description: 'Tracks and liner notes', items: 3, covers: [], visibility: 'private', synced: false, layout: 'list' },
  { id: 'c2', name: 'Public Ambient Mix with a Very Long Title', description: 'https://example.com/collections/ambient-mix-with-no-spaces-for-wrapping', items: 5, covers: [], visibility: 'public', synced: true, layout: 'list' },
];
const SMARTS = [
  { id: 's1', name: 'Late Night Ambient Collection', rules: [{ kind: 'tag', label: 'ambient', reach: 'following' }] },
];
const PERSON = {
  name: 'Ana Collector',
  bio: 'Ambient & dub collector',
  avatar: null,
  status: 'Listening',
  profile_url: `https://pubky.app/profile/${PK1.slice(3)}`,
  following: false,
  followed_by: false,
  followers: 12,
  following_count: 5,
  links: [{ title: '', url: 'https://example.com/users/ana-collector/ambient-and-dub-archive-notes' }],
  tags: [['ambient', 7]],
  tagged: [],
};
const SHARED_LISTS = [
  { id: SHARED_ID, name: 'Long Shared Ambient Collection Name', items: 4, description: 'Shared mix' },
];

const SHARED_DETAIL = {
  summary: { id: SHARED_ID, name: 'Long Shared Ambient Collection Name With Many Words', items: 1, tracks_only: true, visibility: 'public', synced: true, link: `pubky://${PK1.slice(3)}/pub/social/v1/posts/${SHARED_ID}` },
  entries: [{ kind: 'track', uri: fx.SONG }],
  play_from: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
};

const fixtures = {
  '/playlists': { body: PLAYLISTS },
  '/smart': { body: SMARTS },
  [`/profiles/${PK1.slice(3)}`]: { body: PERSON },
  [`/shared/${PK1.slice(3)}/playlists`]: { body: SHARED_LISTS },
  [`/shared/${PK1.slice(3)}/playlists/${SHARED_ID}`]: { body: SHARED_DETAIL },
};

const measureTile = (page, sel) => page.evaluate((sel) => {
  const tile = document.querySelector(sel);
  if (!tile) return null;
  const art = tile.querySelector('.art');
  const title = tile.querySelector('.t');
  const pill = tile.querySelector('.tile-pill');
  const play = tile.querySelector('.tile-play');
  const tb = tile.getBoundingClientRect();
  const ab = art.getBoundingClientRect();
  const nb = title.getBoundingClientRect();
  const pb = pill ? pill.getBoundingClientRect() : null;
  const plb = play ? play.getBoundingClientRect() : null;
  const cs = getComputedStyle(title);
  return {
    tile: { l: tb.left, r: tb.right, t: tb.top, b: tb.bottom },
    art: { l: ab.left, r: ab.right, t: ab.top, b: ab.bottom },
    name: { whiteSpace: cs.whiteSpace, overflow: cs.overflowX, textOverflow: cs.textOverflow, top: nb.top },
    pill: pb ? { l: pb.left, r: pb.right, t: pb.top, b: pb.bottom } : null,
    play: plb ? { l: plb.left, r: plb.right, t: plb.top, b: plb.bottom } : null,
  };
}, sel);

async function checkPhone(browser, { width, android = false, zoom = 1, layout = 'auto' }) {
  const at = `${width}${android ? '-android' : ''}${zoom !== 1 ? `-z${Math.round(zoom * 100)}` : ''}${layout === 'phone' ? '-layout-phone' : ''}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: width < 600, fixtures });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  if (layout === 'phone') await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
  await context.route('**/v1/home/tag?*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], tags: [['ambient', 5], ['live', 3]] }) }));
  try {
    await fx.go(page, '/playlists');
    await page.waitForSelector('[data-pl="c2"]');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    await page.waitForTimeout(80);

    const over = await page.evaluate(() => {
      const m = document.querySelector('#main');
      return { doc: document.documentElement.scrollWidth - innerWidth, main: m ? m.scrollWidth - m.clientWidth : 0 };
    });
    check(over.doc <= 0 && over.main <= 0, `${at} /playlists: no horizontal overflow (doc=${over.doc}, main=${over.main})`);

    for (const [sel, kind] of [['[data-pl="c1"]', 'collection c1'], ['[data-pl="c2"]', 'collection c2'], ['[data-smart="s1"]', 'smart s1']]) {
      const r = await measureTile(page, sel);
      check(!!r, `${at} /playlists: ${kind} rendered`);
      if (!r) continue;
      check(r.pill && r.pill.t >= r.art.t - 1 && r.pill.l >= r.art.l - 1 && r.pill.r <= r.art.r + 1, `${at} /playlists: ${kind} pill sits cleanly inside cover art`);
      check(r.name.overflow === 'hidden' && r.name.textOverflow === 'ellipsis' && r.name.top >= r.art.b - 1 && r.tile.r <= width + 1, `${at} /playlists: ${kind} title fits below art with clean ellipsis (${r.name.textOverflow}, tile right=${r.tile.r.toFixed(0)}/${width})`);
      if (r.play) {
        check(r.play.l >= r.art.l - 1 && r.play.r <= r.art.r + 1 && r.play.b <= r.art.b + 1, `${at} /playlists: ${kind} play stays inside cover art`);
      }
    }

    const nb = await page.locator('#plnew').boundingBox();
    check(!!nb && nb.x >= 0 && nb.x + nb.width <= width + 1, `${at} /playlists: #plnew button fits cleanly inside viewport`);
    await page.screenshot({ path: path.join(SHOTS, `${at}-playlists.png`) });

    // Person page: external link chip without underline + a long shared collection name stays inside its tile
    await fx.go(page, `/person/${PK1.slice(3)}`);
    await page.waitForSelector('[data-pshared]');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    const person = await page.evaluate(() => {
      const m = document.querySelector('#main');
      const linkChip = document.querySelector('.hero.person .chips a.chip');
      const tile = document.querySelector('[data-pshared]'); const rowName = tile && tile.querySelector('.t');
      return {
        deco: linkChip ? getComputedStyle(linkChip).textDecorationLine : null,
        chipRight: linkChip ? linkChip.getBoundingClientRect().right : 0,
        vw: innerWidth,
        inTile: !!rowName && rowName.getBoundingClientRect().right <= tile.getBoundingClientRect().right + 0.5,
        label: tile ? tile.getAttribute('aria-label') : null,
        overDoc: document.documentElement.scrollWidth - innerWidth,
        overMain: m ? m.scrollWidth - m.clientWidth : 0,
      };
    });
    check(person.deco === 'none' && person.chipRight <= person.vw + 1, `${at} /person: link chip has no underline and fits (${person.deco}, right=${person.chipRight.toFixed(0)}/${person.vw})`);
    check(person.inTile && (person.label || '').startsWith('Long Shared Ambient Collection Name,') && person.overDoc <= 0 && person.overMain <= 0, `${at} /person: a long shared collection title stays inside its tile and is said whole (${person.label}, doc=${person.overDoc}, main=${person.overMain})`);

    // Shared list page: long collection name wraps
    await fx.go(page, `/shared/${PK1.slice(3)}`);
    await page.waitForSelector('[data-shpl]');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    const shList = await page.evaluate(() => {
      const m = document.querySelector('#main');
      const t = document.querySelector('[data-shpl]'); const n = t.querySelector('.t');
      return { inTile: !!n && n.getBoundingClientRect().right <= t.getBoundingClientRect().right + 0.5, label: t.getAttribute('aria-label'), overDoc: document.documentElement.scrollWidth - innerWidth, overMain: m ? m.scrollWidth - m.clientWidth : 0 };
    });
    check(shList.inTile && (shList.label || '').startsWith('Long Shared Ambient Collection Name,') && shList.overDoc <= 0 && shList.overMain <= 0, `${at} /shared: a long collection title stays inside its tile and is said whole (${shList.label}, doc=${shList.overDoc}, main=${shList.overMain})`);

    // Tag page: "Also tagged:" aligns vertically with chip (when on same row) and never overflows
    await fx.go(page, '/tag/ambient');
    await page.waitForSelector('#tagcotags .ptag');
    if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    const tagAlign = await page.evaluate(() => {
      const m = document.querySelector('#main');
      const lbl = document.querySelector('#tagcotags .chips > .muted');
      const chip = document.querySelector('#tagcotags .chips > .ptag');
      const lb = lbl.getBoundingClientRect();
      const cb = chip.getBoundingClientRect();
      const sameRow = lb.bottom > cb.top && cb.bottom > lb.top;
      return { sameRow, dy: Math.abs((lb.top + lb.height / 2) - (cb.top + cb.height / 2)), align: getComputedStyle(document.querySelector('#tagcotags .chips')).alignItems, overDoc: document.documentElement.scrollWidth - innerWidth, overMain: m ? m.scrollWidth - m.clientWidth : 0 };
    });
    check(tagAlign.align === 'center' && (!tagAlign.sameRow || tagAlign.dy <= 2) && tagAlign.overDoc <= 0 && tagAlign.overMain <= 0, `${at} /tag/ambient: "Also tagged:" centered with chip (align=${tagAlign.align}, sameRow=${tagAlign.sameRow}, dy=${tagAlign.dy.toFixed(1)}, doc=${tagAlign.overDoc}, main=${tagAlign.overMain})`);

    // Shared collection page: hero cover sits beside title at 1x and stacks above title at 200% text size on phone
    if (width === 360) {
      await fx.go(page, `/shared/${PK1.slice(3)}/${SHARED_ID}`);
      await page.waitForSelector('#shplay');
      if (zoom !== 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
      await page.waitForTimeout(80);
      const shHero = await page.evaluate(() => {
        const m = document.querySelector('#main');
        const hero = document.querySelector('#main > .hero');
        const artEl = hero?.querySelector('.art');
        const art = artEl?.getBoundingClientRect();
        const h1 = hero?.querySelector('h1')?.getBoundingClientRect();
        const span = hero?.querySelector('.art > span:first-child:not([class])');
        const sr = span ? span.getBoundingClientRect() : null;
        return {
          art: art ? { l: art.left, r: art.right, t: art.top, b: art.bottom, w: art.width } : null,
          h1: h1 ? { l: h1.left, r: h1.right, t: h1.top, w: h1.width } : null,
          initFits: !!art && (artEl.classList.contains('mosaic') ? !sr : !!sr && sr.left >= art.left - 1 && sr.right <= art.right + 1 && sr.top >= art.top - 1 && sr.bottom <= art.bottom + 1),
          overDoc: document.documentElement.scrollWidth - innerWidth,
          overMain: m ? m.scrollWidth - m.clientWidth : 0,
        };
      });
      if (zoom > 1) {
        check(shHero.art && shHero.h1 && Math.abs(shHero.art.w - 96) <= 1 && shHero.art.b <= shHero.h1.t + 1 && shHero.h1.l <= shHero.art.l + 1 && shHero.initFits && shHero.overDoc <= 0 && shHero.overMain <= 0,
          `${at} /shared/${SHARED_ID}: hero cover stacks at 96 px above full-width title (${JSON.stringify(shHero)})`);
      } else {
        check(shHero.art && shHero.h1 && Math.abs(shHero.art.w - 112) <= 1 && shHero.h1.l >= shHero.art.r - 1 && shHero.overDoc <= 0 && shHero.overMain <= 0,
          `${at} /shared/${SHARED_ID}: hero cover sits beside title at 1x (${JSON.stringify(shHero)})`);
      }
      await page.screenshot({ path: path.join(SHOTS, `${at}-shared-hero.png`) });
    }

    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function checkDesktop(browser) {
  const { page, context, state } = await fx.create(browser, 1280, { fixtures });
  try {
    await fx.go(page, '/playlists');
    await page.waitForSelector('[data-pl="c2"]');
    const r = await measureTile(page, '[data-pl="c2"]');
    check(!!r && r.pill && r.pill.t >= r.art.t - 1, `1280 desktop /playlists: tile pill renders on cover art`);
    await page.setViewportSize({ width: 360, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone');
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `1280->360 resize /playlists: no horizontal overflow`);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop');
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `360->1280 resize /playlists: no horizontal overflow`);
    check(!state.errors.length, `1280 desktop: no page errors`);
  } finally {
    await context.close();
  }
}

async function checkPhoneSyncAndItems(browser, { width, android = false }) {
  const at = `${width}${android ? '-android' : ''}-phone-sync`;
  const TIDAL_URI = 'https://tidal.com/track/12345';
  let syncError = null;
  let synced = false;
  let pub = true;
  let pfGate = null;
  let pfReturnEmpty = false;
  let pfReturnBlank = false;
  let syncGate = null;
  let syncHits = 0;
  let syncStatus = 200;
  let syncBody = { ok: true };
  let infoFail = false;
  let infoGate = null;
  let infoAsked = 0;
  let cSyncGets = 0;

  const { page, context, state } = await fx.create(browser, width, {
    mobile: true,
    touch: true,
    tracks: [fx.track],
    fixtures: {
      '/me': { body: { role: 'owner', key: null, zones: null, pubky: PK1 } },
      '/pubky': { body: { user: { pubky: PK1.slice(3), name: 'Ana Collector' } } },
    },
  });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  await page.route('**/v1/info', async (r) => {
    infoAsked++;
    const snapErr = syncError;
    if (infoGate) await infoGate;
    if (infoFail) return r.fulfill({ status: 503, json: { error: 'busy' } });
    return r.fulfill({
      json: {
        mode: 'phone',
        capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'tags', 'home'],
        sync_error: snapErr,
      },
    });
  });
  await page.route('**/v1/playlists/c_tidal', (r) => r.fulfill({
    json: {
      summary: { id: 'c_tidal', name: 'Phone Tidal Mix', items: 1, covers: [], visibility: 'private', synced: true, layout: 'list' },
      playlist: { id: 'c_tidal', name: 'Phone Tidal Mix', items: [{ uri: TIDAL_URI }], updated_at: 10 },
      tracks: [{ title: 'Cached Tidal Track', artist: 'Tidal Artist', image: 'https://example.com/cover.jpg', duration_ms: 190000 }],
      entries: [{ index: 0, uri: TIDAL_URI, kind: 'track' }],
      local_tracks: [],
    },
  }));
  await page.route('**/v1/playlists/c_tidal/play-from', async (r) => {
    if (pfGate) await pfGate;
    return r.fulfill({
      json: pfReturnEmpty
        ? { order: { order: ['tidal'], services: [] }, own_order: false, items: [] }
        : { order: { order: ['tidal'], services: [] }, own_order: false, items: [{ index: 0, uri: TIDAL_URI, ...(pfReturnBlank ? {} : { title: 'Cached Tidal Track', artist: 'Tidal Artist' }), plays_from: null, reason: 'Not on your connected services' }] },
    });
  });
  await page.route('**/v1/item/song/tidal-12345*', (r) => r.fulfill({
    json: { kind: 'song', id: 'tidal-12345', source: 'TIDAL', source_id: 'tidal', title: 'Cached Tidal Track', uri: TIDAL_URI, song_uri: TIDAL_URI, link: TIDAL_URI, songs: [], albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [] },
  }));
  await page.route('**/v1/playlists/c_sync', (r) => {
    if (r.request().method() === 'GET') cSyncGets++;
    return r.fulfill({
      json: {
        summary: { id: 'c_sync', name: 'Syncing Mix', items: 0, covers: [], visibility: pub ? 'public' : 'private', synced, layout: 'list' },
        playlist: { id: 'c_sync', name: 'Syncing Mix', items: [], updated_at: 10 },
        tracks: [],
        entries: [],
        local_tracks: [],
      },
    });
  });
  let cSyncPlayPfGate = null;
  let cSyncPlayGets = 0; let cSyncPlaySongs = [fx.track];
  await page.route('**/v1/playlists/c_sync/visibility', async (r) => {
    const body = JSON.parse(r.request().postData() || '{}');
    pub = !!body.public;
    return r.fulfill({
      json: {
        summary: { id: 'c_sync', name: 'Syncing Mix', items: 0, covers: [], visibility: pub ? 'public' : 'private', synced, layout: 'list' },
      },
    });
  });
  await page.route('**/v1/playlists/c_sync_play', (r) => {
    if (r.request().method() === 'GET') cSyncPlayGets++;
    return r.fulfill({
      json: {
        summary: { id: 'c_sync_play', name: 'Sync Play Mix', items: cSyncPlaySongs.length, covers: [], visibility: pub ? 'public' : 'private', synced, layout: 'list' },
        playlist: { id: 'c_sync_play', name: 'Sync Play Mix', items: cSyncPlaySongs.map((t) => ({ uri: t.canonical_uri })), updated_at: 10 },
        tracks: cSyncPlaySongs,
        entries: cSyncPlaySongs.map((t, index) => ({ index, uri: t.canonical_uri, kind: 'track' })),
        local_tracks: [],
      },
    });
  });
  await page.route('**/v1/playlists/c_sync_play/play-from', async (r) => {
    if (cSyncPlayPfGate) await cSyncPlayPfGate;
    return r.fulfill({
      json: {
        order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
        own_order: false,
        items: cSyncPlaySongs.map((t, index) => ({ index, uri: t.canonical_uri, title: t.title, artist: 'Sefa, Dr. Peacock', track_id: t.id, plays_from: { service: 'library', label: 'Your library' }, sources: [] })),
      },
    });
  });
  await page.route('**/v1/playlists/c_sync/play-from', (r) => r.fulfill({ json: { order: { order: [], services: [] }, own_order: false, items: [] } }));
  await page.route('**/v1/pubky/sync', async (r) => {
    syncHits++;
    if (syncGate) await syncGate;
    return r.fulfill({ status: syncStatus, json: syncBody }).catch(() => {});
  });

  // Opens the TIDAL collection with its play-from answer held, then waits for the row drawn with that answer
  const openWithAnswer = async () => {
    let free; pfGate = new Promise((res) => { free = res; });
    await fx.go(page, '/playlist/c_tidal');
    await page.locator('#plsongs [data-ssong="0"]').waitFor({ timeout: 5000 });
    await page.evaluate(() => { window.pendingRow = document.querySelector('#plsongs [data-srow="0"]'); });
    pfGate = null; free();
    await page.waitForFunction(() => { const r = document.querySelector('#plsongs [data-srow="0"]'); return !!r && r !== window.pendingRow && !document.querySelector('.plsummary[aria-hidden]'); }, null, { timeout: 15000 });
  };

  try {
    // 1. Cached TIDAL song without t.id keeps /song/tidal-12345 href while play-from is pending and when play-from has no item
    let freePf;
    pfGate = new Promise((res) => { freePf = res; });
    await fx.go(page, '/playlist/c_tidal');
    await page.locator('#plsongs [data-ssong="0"]').waitFor({ timeout: 5000 });
    const pendingRow = await page.evaluate(() => ({
      href: document.querySelector('#plsongs [data-ssong="0"]')?.getAttribute('href'),
      text: document.querySelector('#plsongs [data-srow="0"]')?.innerText || '',
      hasImg: !!document.querySelector('#plsongs [data-srow="0"] img.thumb'),
    }));
    check(pendingRow.href === '/song/tidal-12345' && pendingRow.text.includes('Tidal Artist') && pendingRow.hasImg, `${at}: cached TIDAL song without t.id keeps /song/tidal-12345, artist, and cover while pending (${JSON.stringify(pendingRow)})`);
    await page.locator('#plsongs [data-smore="0"]').click();
    const goItem = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Go to song page' });
    await goItem.waitFor({ timeout: 3000 });
    await goItem.click();
    await page.waitForURL('**/song/tidal-12345', { timeout: 5000 });
    check(new URL(page.url()).pathname === '/song/tidal-12345', `${at}: row menu Go to song page opens /song/tidal-12345 (${new URL(page.url()).pathname})`);

    pfReturnEmpty = true;
    pfGate = null;
    freePf();
    await openWithAnswer();
    const emptyPfRow = await page.evaluate(() => ({
      href: document.querySelector('#plsongs [data-ssong="0"]')?.getAttribute('href'),
      text: document.querySelector('#plsongs [data-srow="0"]')?.innerText || '',
      hasImg: !!document.querySelector('#plsongs [data-srow="0"] img.thumb'),
    }));
    check(emptyPfRow.href === '/song/tidal-12345' && emptyPfRow.text.includes('Tidal Artist') && emptyPfRow.hasImg, `${at}: cached TIDAL song without t.id keeps /song/tidal-12345, artist, and cover when play-from has no item (${JSON.stringify(emptyPfRow)})`);

    pfReturnEmpty = false;
    pfReturnBlank = true;
    await openWithAnswer();
    const blankPfRow = await page.evaluate(() => ({
      href: document.querySelector('#plsongs [data-ssong="0"]')?.getAttribute('href'),
      text: document.querySelector('#plsongs [data-srow="0"]')?.innerText || '',
      hasImg: !!document.querySelector('#plsongs [data-srow="0"] img.thumb'),
    }));
    check(blankPfRow.href === '/song/tidal-12345' && blankPfRow.text.includes('Cached Tidal Track') && blankPfRow.text.includes('Tidal Artist') && blankPfRow.hasImg, `${at}: cached TIDAL song without t.id falls back to cached t title/artist/cover when play-from item lacks metadata (${JSON.stringify(blankPfRow)})`);
    pfReturnBlank = false;

    // 2. #plsyncretry keeps focus via viaBusy (not disabled), ignores repeat Enter, has >= 44 px phone touch target, and moves focus to #plshare when cleared
    syncError = 'Network offline';
    synced = false;
    await fx.go(page, '/playlist/c_sync');
    await page.locator('#plsyncretry').waitFor({ timeout: 5000 });
    const retryHit = await page.locator('#plsyncretry').evaluate((el) => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const b = el.getBoundingClientRect();
      const cx = b.left + b.width / 2;
      const cy = b.top + b.height / 2;
      const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
      const out = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
      const acts = document.querySelector('#main > .hero .actions')?.getBoundingClientRect();
      const tags = document.querySelector('#pltags')?.getBoundingClientRect();
      const topHit = cy - out(0, -1);
      const botHit = cy + out(0, 1);
      return {
        hitW: out(-1, 0) + out(1, 0),
        hitH: out(0, -1) + out(0, 1),
        clearActs: !acts || topHit >= acts.bottom - 0.5,
        clearTags: !tags || botHit <= tags.top + 0.5,
      };
    });
    check(retryHit.hitW >= 43.5 && retryHit.hitH >= 43.5 && retryHit.clearActs && retryHit.clearTags, `${at}: #plsyncretry reaches >= 44 px without overlapping actions/tags (${JSON.stringify(retryHit)})`);
    let freeSync;
    syncGate = new Promise((res) => { freeSync = res; });
    await page.locator('#plsyncretry').focus();
    await page.keyboard.press('Enter');
    for (let i = 0; i < 100 && syncHits < 1; i++) await page.waitForTimeout(20);
    await page.keyboard.press('Enter');
    check(syncHits === 1, `${at}: #plsyncretry sends /pubky/sync once while busy (${syncHits})`);
    const retryMid = await page.evaluate(() => {
      const b = document.querySelector('#plsyncretry');
      return b ? { focused: document.activeElement === b, disabled: b.disabled, busy: b.getAttribute('aria-busy'), ariaDis: b.getAttribute('aria-disabled') } : null;
    });
    check(!!retryMid && retryMid.focused && !retryMid.disabled && retryMid.busy === 'true' && retryMid.ariaDis === 'true', `${at}: #plsyncretry stays focused and busy without disabled (${JSON.stringify(retryMid)})`);
    syncError = null;
    syncGate = null;
    freeSync();
    await page.waitForFunction(() => !document.querySelector('#plsyncretry'), null, { timeout: 5000 });
    // (the focus moves once the redraw has ended, a moment after the note is gone)
    await page.waitForFunction(() => document.activeElement?.id === 'plshare', null, { timeout: 15000 }).catch(() => {});
    const afterRetryId = await page.evaluate(() => document.activeElement?.id || null);
    check(afterRetryId === 'plshare', `${at}: clearing #plsyncretry moves focus to #plshare (${afterRetryId})`);

    // 3. pollSync ignores failed GET /info while paused, and defers redraw while #plmore menu is open, not for a button that has the keyboard's focus
    syncError = '507 storage full';
    synced = false;
    await fx.go(page, '/playlist/c_sync');
    await page.locator('#plsyncretry').waitFor({ timeout: 5000 });
    await page.evaluate(() => { window.__syncNoteNode = document.querySelector('#plsyncnote'); });
    const getsBeforeFail = cSyncGets;
    infoFail = true;
    // (the poll's two reads have gone out, then a moment for what it would draw; the next poll is 2 s away)
    for (let i = 0; i < 100 && cSyncGets === getsBeforeFail; i++) await page.waitForTimeout(100);
    await page.waitForTimeout(300);
    const sameAfterFail = await page.evaluate(() => document.querySelector('#plsyncnote') === window.__syncNoteNode && /507 storage full/.test(document.querySelector('#plsyncnote')?.textContent || ''));
    check(sameAfterFail && cSyncGets === getsBeforeFail + 1, `${at}: pollSync skips redraw when GET /info fails (sameNode=${sameAfterFail}, gets=${cSyncGets - getsBeforeFail})`);
    infoFail = false;
    await page.locator('#plmore').click();
    await page.locator('.popover.menu:not([hidden])').waitFor({ timeout: 3000 });
    syncError = null;
    synced = true;
    const getsAtMenu = cSyncGets;
    // (the page's own timer, set after the poll's 2 s one and longer: the poll has come round when it fires. Under the menu it asks nothing)
    await page.evaluate(() => new Promise((r) => setTimeout(r, 2700)));
    const menuKept = await page.evaluate(() => !document.querySelector('.popover.menu')?.hidden && /Sync paused/.test(document.querySelector('#plsyncnote')?.textContent || ''));
    check(menuKept && cSyncGets === getsAtMenu, `${at}: pollSync defers redraw while #plmore menu is open (${menuKept}, gets=${cSyncGets - getsAtMenu})`);
    await page.evaluate(() => { window.oldMore = document.querySelector('#plmore'); });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.popover.menu')?.hidden === true, null, { timeout: 3000 });
    await page.locator('#plmore').focus();
    await page.waitForFunction(() => !/Sync paused/.test(document.querySelector('#plsyncnote')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
    const landed = await page.waitForFunction(() => document.activeElement?.id === 'plmore' && document.activeElement !== window.oldMore, null, { timeout: 15000 }).then(() => true, () => false);
    const noteNow = await page.locator('#plsyncnote').innerText();
    check(landed && /Public on Pubky/.test(noteNow), `${at}: once the menu is closed the note is up to date, though a button has the keyboard's focus, and the focus is on that button again (${landed}, ${noteNow})`);

    // 4. A menu opened while the poll's answer is on its way: the page is not drawn again under it
    syncError = '507 storage full';
    synced = false;
    await fx.go(page, '/playlist/c_sync');
    await page.locator('#plsyncretry').waitFor({ timeout: 5000 });
    let freeInfo;
    infoGate = new Promise((res) => { freeInfo = res; });
    const askedBefore = infoAsked;
    for (let i = 0; i < 100 && infoAsked === askedBefore; i++) await page.waitForTimeout(100);
    await page.locator('#plmore').click();
    await page.locator('.popover.menu:not([hidden])').waitFor({ timeout: 3000 });
    await page.evaluate(() => { window.oldNote = document.querySelector('#plsyncnote'); });
    syncError = null;
    synced = true;
    infoGate = null;
    await fx.landed(page, /\/v1\/info$/, freeInfo);
    await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
    const under = await page.evaluate(() => ({ same: document.querySelector('#plsyncnote') === window.oldNote, menu: !document.querySelector('.popover.menu').hidden }));
    check(infoAsked > askedBefore && under.same && under.menu, `${at}: an answer that comes under an open menu draws nothing yet (${JSON.stringify(under)})`);
    await page.keyboard.press('Escape');
    const caughtUp = await page.waitForFunction(() => /Public on Pubky/.test(document.querySelector('#plsyncnote')?.textContent || ''), null, { timeout: 15000 }).then(() => true, () => false);
    check(caughtUp, `${at}: and the note is up to date once the menu is closed (${caughtUp})`);

    // 4b. An older bindSyncRetry GET /info landing after a newer applyVis GET /info is dropped instead of restoring an old sync_error
    syncError = 'Old stale error';
    synced = false;
    pub = false;
    await fx.go(page, '/playlist/c_sync');
    await page.locator('#plsyncretry').waitFor({ timeout: 5000 });
    let freeStaleInfo;
    infoGate = new Promise((res) => { freeStaleInfo = res; });
    const askedAtStale = infoAsked;
    await page.locator('#plsyncretry').click();
    for (let i = 0; i < 100 && infoAsked === askedAtStale; i++) await page.waitForTimeout(20);
    // Let applyVis's newer GET /info answer immediately while bindSyncRetry's older GET /info stays held on freeStaleInfo
    infoGate = null;
    syncError = null;
    await page.locator('#plshare').click();
    await page.locator('dialog[open] button.primary').waitFor({ timeout: 5000 });
    await page.locator('dialog[open] button.primary').click();
    await page.waitForFunction(() => /Sharing…/.test(document.querySelector('#plsyncnote')?.textContent || ''), null, { timeout: 5000 });
    freeStaleInfo();
    await page.waitForTimeout(300);
    const staleReapplied = await page.evaluate(() => ({
      hasRetry: !!document.querySelector('#plsyncretry'),
      note: document.querySelector('#plsyncnote')?.textContent || '',
    }));
    check(!staleReapplied.hasRetry && /Sharing…/.test(staleReapplied.note), `${at}: older bindSyncRetry GET /info after newer GET /info does not restore old sync_error (${JSON.stringify(staleReapplied)})`);
    pub = true;
    syncError = null;

    // 5. The poll's own redraw takes Try again away while it has the focus: Share has it then
    syncError = '507 storage full';
    synced = false;
    await fx.go(page, '/playlist/c_sync');
    await page.locator('#plsyncretry').focus({ timeout: 5000 });
    syncError = null;
    synced = true;
    const onShare = await page.waitForFunction(() => !document.querySelector('#plsyncretry') && document.activeElement?.id === 'plshare', null, { timeout: 15000 }).then(() => true, () => false);
    check(onShare, `${at}: a sync that gets through by itself moves the focus from Try again to Share (${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)})`);

    // 6. bindSyncRetry keeps its answer and spinner across a late play-from redraw
    syncError = '507 storage full';
    synced = false;
    syncHits = 0;
    let freePlayPf;
    cSyncPlayPfGate = new Promise((res) => { freePlayPf = res; });
    await fx.go(page, '/playlist/c_sync_play');
    await page.locator('#plsyncretry').waitFor({ timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('.plsummary[aria-hidden]') !== null, null, { timeout: 5000 });
    let freeRetrySync;
    syncGate = new Promise((res) => { freeRetrySync = res; });
    await page.locator('#plsyncretry').click();
    for (let i = 0; i < 100 && syncHits < 1; i++) await page.waitForTimeout(20);
    // (from here on the page's own look after 2 s doesn't run, so only the press can bring the answer)
    await page.evaluate(() => { const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => (ms === 2000 ? 0 : st(f, ms, ...a)); });
    cSyncPlayPfGate = null;
    freePlayPf();
    await page.waitForFunction(() => !document.querySelector('.plsummary[aria-hidden]'), null, { timeout: 10000 });
    await page.waitForFunction(() => document.querySelector('#plsyncretry')?.classList.contains('is-spinning'), null, { timeout: 5000 }).catch(() => {});
    const retryAfterPf = await page.evaluate(() => {
      const b = document.querySelector('#plsyncretry');
      return b ? { busy: b.getAttribute('aria-busy'), ariaDis: b.getAttribute('aria-disabled'), cls: b.className } : null;
    });
    check(!!retryAfterPf && retryAfterPf.busy === 'true' && retryAfterPf.ariaDis === 'true' && retryAfterPf.cls.includes('is-busy') && retryAfterPf.cls.includes('is-spinning'),
      `${at}: #plsyncretry stays busy and spinning after late play-from redraw (${JSON.stringify(retryAfterPf)})`);
    syncError = null;
    synced = true;
    syncGate = null;
    freeRetrySync();
    const retryAppliedAtOnce = await page.waitForFunction(() => !document.querySelector('#plsyncretry') && /Public on Pubky/.test(document.querySelector('#plsyncnote')?.textContent || ''), null, { timeout: 6000 }).then(() => true, () => false);
    check(retryAppliedAtOnce, `${at}: bindSyncRetry applies its answer itself after a late play-from redraw (${retryAppliedAtOnce})`);

    // 7. pollSync defers and bindSyncRetry keeps the spinner on a Play button waiting for play-from
    syncError = '507 storage full';
    synced = false;
    cSyncPlayPfGate = new Promise((res) => { freePlayPf = res; });
    await fx.go(page, '/playlist/c_sync_play');
    await page.locator('#plplay').waitFor({ timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('.plsummary[aria-hidden]') !== null, null, { timeout: 5000 });
    await page.locator('#plplay').click();
    await page.waitForFunction(() => document.querySelector('#plplay')?.classList.contains('is-spinning'), null, { timeout: 5000 }).catch(() => {});
    const spinStart = await page.evaluate(() => {
      const b = document.querySelector('#plplay');
      return b ? { cls: b.className } : null;
    });
    check(!!spinStart && spinStart.cls.includes('is-busy') && spinStart.cls.includes('is-spinning'), `${at}: waiting #plplay spins while play-from is pending (${JSON.stringify(spinStart)})`);
    syncError = null;
    synced = true;
    const getsBeforePoll = cSyncPlayGets;
    // Wait past pollSync's 2 s interval (plus the 1.2 s initial pf race) and past applySyncRedraw's 1.2 s race so pollSync would have redrawn if not held
    for (let i = 0; i < 40 && cSyncPlayGets === getsBeforePoll; i++) await page.waitForTimeout(100);
    await page.waitForTimeout(1500);
    const heldDuringPoll = await page.evaluate(() => ({
      hasRetry: !!document.querySelector('#plsyncretry'),
      cls: document.querySelector('#plplay')?.className || '',
    }));
    check(heldDuringPoll.hasRetry && heldDuringPoll.cls.includes('is-spinning'), `${at}: pollSync defers redraw while #plplay waits for play-from (${JSON.stringify(heldDuringPoll)}, gets=${cSyncPlayGets - getsBeforePoll})`);
    await page.locator('#plsyncretry').click();
    await page.waitForFunction(() => !document.querySelector('#plsyncretry') && /Public on Pubky/.test(document.querySelector('#plsyncnote')?.textContent || ''), null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('#plplay')?.classList.contains('is-spinning'), null, { timeout: 5000 }).catch(() => {});
    const spinAfterRetry = await page.evaluate(() => {
      const b = document.querySelector('#plplay');
      return b ? { busy: b.getAttribute('aria-busy'), ariaDis: b.getAttribute('aria-disabled'), cls: b.className } : null;
    });
    check(!!spinAfterRetry && spinAfterRetry.busy === 'true' && spinAfterRetry.ariaDis === 'true' && spinAfterRetry.cls.includes('is-spinning'),
      `${at}: redrawn #plplay keeps its spinner when bindSyncRetry redraws while waiting (${JSON.stringify(spinAfterRetry)})`);
    cSyncPlayPfGate = null;
    freePlayPf();
    await page.waitForFunction(() => !document.querySelector('.plsummary[aria-hidden]') && !document.querySelector('#plplay')?.classList.contains('is-busy'), null, { timeout: 10000 });
    const qLen = await page.evaluate(() => window.pmPlayer ? window.pmPlayer.queue().length : 0);
    check(qLen === 1, `${at}: waiting #plplay finishes queuing once play-from arrives (${qLen})`);

    // 8. A row's Play that waits keeps its spinner on its own song when the song above it is removed elsewhere
    for (const [what, press, left, want] of [['the song pressed moves up', 1, [fx.track2], 0], ['the song pressed is gone', 0, [fx.track2], -1]]) {
      cSyncPlaySongs = [fx.track, fx.track2]; syncError = '507 storage full'; synced = false;
      cSyncPlayPfGate = new Promise((res) => { freePlayPf = res; });
      await fx.go(page, '/playlist/c_sync_play');
      await page.waitForFunction(() => document.querySelector('#plsyncretry') && document.querySelector('.plsummary[aria-hidden]') && document.querySelectorAll('#plsongs [data-srow]').length === 2, null, { timeout: 5000 });
      await page.evaluate((k) => document.querySelector(`#plsongs [data-splay="${k}"]`).click(), press);
      const began = await page.waitForFunction((k) => document.querySelector(`#plsongs [data-splay="${k}"]`)?.classList.contains('is-spinning'), press, { timeout: 5000 }).then(() => true, () => false);
      cSyncPlaySongs = left; syncError = null; synced = true;
      await page.locator('#plsyncretry').click();
      const drawn = await page.waitForFunction(() => !document.querySelector('#plsyncretry') && document.querySelectorAll('#plsongs [data-srow]').length === 1, null, { timeout: 8000 }).then(() => true, () => false);
      const spins = await page.evaluate(() => [...document.querySelectorAll('#plsongs [data-srow]')].findIndex((r) => r.matches('.is-busy') || !!r.querySelector('.is-busy')));
      check(began && drawn && spins === want, `${at}: a waiting row Play after a removal, ${what}: the spinner is on ${want < 0 ? 'no other row' : 'its own song'} (${JSON.stringify({ began, drawn, spins })})`);
      cSyncPlayPfGate = null; freePlayPf();
      await page.waitForFunction(() => !document.querySelector('.plsummary[aria-hidden]') && !document.querySelector('#plsongs .is-busy'), null, { timeout: 10000 });
    }
    cSyncPlaySongs = [fx.track];

    // 9. #plsyncretry wraps unbroken sync errors, surfaces POST /pubky/sync failures and timeouts via toast, and keeps focus
    let releaseHangSync = null;
    try {
      syncError = 'https://homeserver.example.org/' + 'x'.repeat(80);
      synced = false;
      syncStatus = 502;
      syncBody = { error: 'Homeserver refused sync' };
      await fx.go(page, '/playlist/c_sync');
      await page.locator('#plsyncretry').waitFor({ timeout: 5000 });
      const wrapOk = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      check(wrapOk, `${at}: unbroken sync_error wraps cleanly in #plsyncnote`);
      await page.locator('#plsyncretry').focus();
      await page.keyboard.press('Enter');
      const errToast = await page.waitForFunction(() => {
        const t = document.querySelector('#toast.show');
        const b = document.querySelector('#plsyncretry');
        return t && t.classList.contains('error') && /Homeserver refused sync/.test(t.textContent || '') && b && b.getAttribute('aria-busy') !== 'true' ? t.textContent : null;
      }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
      const afterFail = await page.evaluate(() => {
        const b = document.querySelector('#plsyncretry');
        return b ? { focused: document.activeElement === b, busy: b.getAttribute('aria-busy') } : null;
      });
      check(!!errToast && !!afterFail && afterFail.focused && afterFail.busy !== 'true', `${at}: #plsyncretry surfaces POST /pubky/sync error toast and restores focus (${JSON.stringify({ errToast, afterFail })})`);

      // Unanswered POST /pubky/sync aborts at the 1-minute guard and frees #plsyncretry with its toast
      syncStatus = 200;
      syncBody = { ok: true };
      syncGate = new Promise((res) => { releaseHangSync = res; });
      await page.evaluate(() => { const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms === 60000 ? 800 : ms, ...a); });
      await page.keyboard.press('Enter');
      const timedOut = await page.waitForFunction(() => {
        const t = document.querySelector('#toast.show');
        const b = document.querySelector('#plsyncretry');
        return !!t && t.classList.contains('error') && /Pubky sync didn’t answer in a minute/.test(t.textContent || '') && !!b && b.getAttribute('aria-busy') !== 'true' && document.activeElement === b;
      }, null, { timeout: 6000 }).then(() => true, () => false);
      check(timedOut, `${at}: #plsyncretry times out unanswered /pubky/sync with error toast and frees button`);
    } finally {
      syncStatus = 200;
      syncBody = { ok: true };
      syncGate = null;
      if (releaseHangSync) releaseHangSync();
    }

    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function checkPhoneAskPlaylistsTimeout(browser) {
  const { page, context, state } = await fx.create(browser, 360, { mobile: true, touch: true, tracks: [fx.track] });
  await context.route('**/v1/info', (r) => r.fulfill({
    json: { mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'tags', 'home'] },
  }));
  let asks = 0;
  await page.route('**/v1/playlists', (r) => {
    if (r.request().method() === 'GET') { asks++; return; }
    return r.fallback();
  });
  try {
    await fx.go(page, '/song/lib-1');
    await page.locator('#imore').waitFor({ timeout: 5000 });
    await page.clock.install();
    await page.locator('[data-bnav="playlists"]').click();
    for (let i = 0; i < 40 && asks === 0; i++) await page.clock.fastForward(100);
    await page.clock.fastForward(15500);
    await page.locator('#main [data-failed]').waitFor({ timeout: 5000 });
    const failText = await page.locator('#main [data-failed]').innerText();
    check(asks >= 1 && /this phone didn’t answer in time/i.test(failText), `360-phone askPlaylists timeout says "this phone" (${failText.trim()})`);
    check(!state.errors.length, `360-phone askPlaylists timeout: no page errors`);
  } finally {
    await context.close();
  }
}

async function checkPhonePlWriteTimeout(browser) {
  const { page, context, state } = await fx.create(browser, 360, { mobile: true, touch: true, tracks: [fx.track] });
  await context.route('**/v1/info', (r) => r.fulfill({
    json: { mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'tags', 'home'] },
  }));
  let rmHits = 0;
  let hangColRead = false;
  await page.route('**/v1/playlists/c_write', (r) => {
    if (hangColRead) return;
    return r.fulfill({
      json: {
        summary: { id: 'c_write', name: 'Write Timeout Mix', items: 1, covers: [], visibility: 'private', synced: true, layout: 'list' },
        playlist: { id: 'c_write', name: 'Write Timeout Mix', items: [{ uri: 'https://tidal.com/track/999' }], updated_at: 10 },
        tracks: [{ title: 'Track One', artist: 'Artist One', duration_ms: 180000 }],
        entries: [{ index: 0, uri: 'https://tidal.com/track/999', kind: 'track' }],
        local_tracks: [],
      },
    });
  });
  await page.route('**/v1/playlists/c_write/play-from', (r) => r.fulfill({ json: { order: { order: [], services: [] }, own_order: false, items: [] } }));
  await page.route('**/v1/playlists/c_write/items/0', (r) => {
    if (r.request().method() === 'DELETE') { rmHits++; return; }
    return r.fallback();
  });
  try {
    await fx.go(page, '/playlist/c_write');
    await page.locator('#plsongs [data-smore="0"]').waitFor({ timeout: 5000 });
    await page.locator('#plsongs [data-smore="0"]').click();
    const rmItem = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from collection' });
    await rmItem.waitFor({ timeout: 5000 });
    await page.clock.install();
    hangColRead = true;
    await rmItem.click();
    for (let i = 0; i < 40 && rmHits === 0; i++) await page.clock.fastForward(100);
    await page.clock.fastForward(29500);
    await page.clock.fastForward(1000);
    const toastLoc = page.locator('.toast', { hasText: /didn’t answer in time/i }).last();
    await toastLoc.waitFor({ timeout: 5000 });
    const writeToast = await toastLoc.innerText();
    check(rmHits === 1 && /this phone didn’t answer in time/i.test(writeToast), `360-phone plWrite timeout says "this phone" (${writeToast.trim()})`);
    await page.clock.fastForward(15500);
    await page.locator('#main [data-failed]').waitFor({ timeout: 5000 });
    const colReadFail = await page.locator('#main [data-failed]').innerText();
    check(/Couldn’t load this collection: this phone didn’t answer in time/i.test(colReadFail), `360-phone plCut reload timeout says "this phone" (${colReadFail.trim()})`);
    check(!state.errors.length, `360-phone plWrite timeout: no page errors`);
  } finally {
    await context.close();
  }
}

async function checkPhoneAskPfTimeout(browser) {
  const TIDAL_URI = 'https://tidal.com/track/12345';
  const { page, context, state } = await fx.create(browser, 360, { mobile: true, touch: true, tracks: [] });
  let syncError = '507 storage full';
  let synced = false;
  await context.route('**/v1/info', (r) => r.fulfill({
    json: { mode: 'phone', capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'tags', 'home'], sync_error: syncError },
  }));
  await context.route('**/v1/playlists/c_pf_to', (r) => r.fulfill({
    json: {
      summary: { id: 'c_pf_to', name: 'Slow PF Mix', items: 1, covers: [], visibility: 'public', synced, layout: 'list' },
      playlist: { id: 'c_pf_to', name: 'Slow PF Mix', items: [{ uri: TIDAL_URI }], updated_at: 10 },
      tracks: [null],
      entries: [{ index: 0, uri: TIDAL_URI, kind: 'track' }],
      local_tracks: [],
    },
  }));
  let pfHits = 0;
  let releaseHangPf = null;
  await context.route('**/v1/playlists/c_pf_to/play-from', async (r) => {
    pfHits++;
    if (pfHits === 1) {
      await new Promise((res) => { releaseHangPf = res; });
      return r.abort().catch(() => {});
    }
    return r.fulfill({ json: { order: { order: ['tidal'], services: [] }, own_order: false, items: [{ index: 0, uri: TIDAL_URI, title: 'Tidal Track', artist: 'Artist', plays_from: null, reason: 'Not on your connected services' }] } });
  });
  try {
    await fx.go(page, '/playlists');
    await page.waitForSelector('#plnew', { timeout: 5000 });
    await page.clock.install();
    await page.evaluate(() => { const st = { v: 'playlist', arg: 'c_pf_to' }; history.pushState(st, '', '/playlist/c_pf_to'); dispatchEvent(new PopStateEvent('popstate', { state: st })); });
    for (let i = 0; i < 40 && pfHits === 0; i++) await page.clock.fastForward(100);
    await page.clock.fastForward(1500);
    await page.locator('#plplay').waitFor({ timeout: 5000 });
    await page.locator('#plplay').click();
    await page.clock.fastForward(200);
    const spinningBefore = await page.locator('#plplay').evaluate((b) => b.classList.contains('is-spinning'));
    // Clear sync error on backend while Play is waiting; pollSync must stay held while Play spins, then catch up once play-from times out
    syncError = null;
    synced = true;
    await page.clock.fastForward(2500);
    const heldWhileSpinning = await page.locator('#plsyncnote').innerText();
    await page.clock.fastForward(15500);
    await page.clock.fastForward(1200);
    for (let i = 0; i < 40; i++) {
      const ready = await page.evaluate(() => !!document.querySelector('#pfretry')
        && !document.querySelector('#plplay')?.classList.contains('is-busy')
        && /Public on Pubky/.test(document.querySelector('#plsyncnote')?.textContent || ''));
      if (ready) break;
      await page.clock.fastForward(250);
    }
    const afterTimeout = await page.evaluate(() => ({
      hasRetry: !!document.querySelector('#pfretry'),
      playBusy: !!document.querySelector('#plplay')?.classList.contains('is-busy'),
      note: document.querySelector('#plsyncnote')?.textContent || '',
    }));
    check(spinningBefore && /Sync paused/.test(heldWhileSpinning) && afterTimeout.hasRetry && !afterTimeout.playBusy && /Public on Pubky/.test(afterTimeout.note),
      `360-phone askPf timeout unblocks Play, syncHeld, and shows #pfretry (${JSON.stringify({ spinningBefore, heldWhileSpinning, afterTimeout })})`);
    check(!state.errors.length, '360-phone askPf timeout: no page errors');
  } finally {
    if (releaseHangPf) releaseHangPf();
    await context.close();
  }
}

async function checkListenerCollectionLibGen(browser) {
  let wsSend = null;
  let curTitle = 'Old Collection Track';
  let t1Calls = 0;
  let colCalls = 0;
  let holdNextCol = false;
  let releaseCol = null;
  const { page, context, state } = await fx.create(browser, 360, {
    mobile: true,
    touch: true,
    role: 'listener',
    zone: 'browser',
    tracks: [{ ...fx.track, id: 1, title: 'Old Collection Track' }],
  });
  await context.routeWebSocket(/\/v1\/events/, (w) => {
    wsSend = (m) => w.send(JSON.stringify(m));
    w.onMessage((m0) => { let j; try { j = JSON.parse(m0); } catch { return; } if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
  });
  await context.route('**/v1/playlists/c_list', async (r) => {
    colCalls++;
    if (holdNextCol) {
      holdNextCol = false;
      await new Promise((res) => { releaseCol = res; });
    }
    return r.fulfill({
      json: {
        summary: { id: 'c_list', name: 'Listener Mix', items: 1, covers: [], visibility: 'private', synced: true, layout: 'list' },
        playlist: { id: 'c_list', name: 'Listener Mix', items: [{ uri: fx.SONG }], updated_at: 10 },
        tracks: [{ ...fx.track, id: 1, title: 'Old Collection Track' }],
        entries: [{ index: 0, uri: fx.SONG, kind: 'track' }],
        local_tracks: [],
      },
    });
  });
  await context.route('**/v1/library/tracks/1', (r) => {
    t1Calls++;
    return r.fulfill({ json: { ...fx.track, id: 1, title: curTitle } });
  });
  try {
    await fx.go(page, '/playlist/c_list');
    await page.locator('#plplay').waitFor({ timeout: 5000 });
    const infoBefore = state.hits.filter((h) => h.m === 'GET' && h.v === '/info').length;
    curTitle = 'Renamed Collection Track';
    holdNextCol = true;
    wsSend({ type: 'library_changed', library_rev: 2 });
    for (let i = 0; i < 100 && state.hits.filter((h) => h.m === 'GET' && h.v === '/info').length === infoBefore; i++) await page.waitForTimeout(20);
    await page.locator('#plplay').click();
    await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0] || {}).title, null, { timeout: 5000 }).catch(() => {});
    const playedTitle = await page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]')[0] || {}).title || '');
    check(t1Calls >= 1 && playedTitle === 'Renamed Collection Track', `360-listener playAll re-reads tracks after library_changed instead of marking stale d.tracks fresh (t1Calls=${t1Calls}, colCalls=${colCalls}, playedTitle="${playedTitle}")`);
    check(!state.errors.length, '360-listener playAll libGen: no page errors');
  } finally {
    if (releaseCol) releaseCol();
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await checkPhone(browser, { width: 320 });
    await checkPhone(browser, { width: 320, zoom: 1.7 });
    await checkPhone(browser, { width: 360 });
    await checkPhone(browser, { width: 360, android: true });
    await checkPhone(browser, { width: 412 });
    await checkPhone(browser, { width: 360, zoom: 1.7 });
    await checkPhone(browser, { width: 360, zoom: 2 });
    await checkPhone(browser, { width: 800, layout: 'phone' });
    await checkDesktop(browser);
    await checkPhoneSyncAndItems(browser, { width: 360 });
    await checkPhoneSyncAndItems(browser, { width: 412, android: true });
    await checkPhoneAskPlaylistsTimeout(browser);
    await checkPhonePlWriteTimeout(browser);
    await checkPhoneAskPfTimeout(browser);
    await checkListenerCollectionLibGen(browser);
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
