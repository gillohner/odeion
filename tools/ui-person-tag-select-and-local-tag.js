// Person Recently tagged Select & artist fallback, mixed Tag page Songs Select, and Collection ⋯
// including "On this node only" (local_tracks) songs.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-person-tag-select-and-local-tag.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'person-tag-select-local-tag-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++; else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, name, timeout = 12000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${name}`);
    await sleep(50);
  }
};

const PK = 'pk' + 'a'.repeat(50);
const MB2 = 'https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333';
const ME = { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] };
const PUBKY = { user: 'pb' + 'o'.repeat(50) };

const person = {
  id: PK,
  name: 'Alice',
  known: true,
  you: false,
  following: false,
  followed_by: false,
  follow_known: true,
  followers: 3,
  following_count: 5,
  bio: 'Synth listener',
  profile_url: `https://pubky.app/profile/${PK}`,
  links: [],
  tags: [['ambient', 4]],
  tagged: [
    { kind: 'song', id: 'lib-1', track_id: 1, title: 'Journey Through Time', artist: 'Sefa, Dr. Peacock' },
    { kind: 'song', title: 'MB Recording', subtitle: 'Someone', uri: MB2 },
  ],
};

const tagAnswer = {
  items: [
    { kind: 'track', title: 'Journey Through Time', artist: 'Sefa', uri: fx.SONG },
    { kind: 'track', title: 'MB Recording', artist: 'Someone', uri: MB2 },
    { kind: 'album', id: 'lib-7', title: 'Journey', artist: 'Sefa' },
  ],
  tags: [['ambient', 3], ['chill', 2]],
};
const songsOnlyTagAnswer = {
  items: [
    { kind: 'track', title: 'Journey Through Time', artist: 'Sefa', uri: fx.SONG },
    { kind: 'track', title: 'MB Recording', artist: 'Someone', uri: MB2 },
  ],
  tags: [['ambient', 2]],
};
const oneSongTagAnswer = {
  items: [
    { kind: 'track', title: 'Journey Through Time', artist: 'Sefa', uri: fx.SONG },
  ],
  tags: [],
};

const localTrack2 = { ...fx.track2, id: 2, mbid: null, canonical_uri: null };
const mixedSummary = { ...fx.summary, id: 'c1', name: 'Music and notes', items: 2 };
const mixedDetail = {
  summary: mixedSummary,
  playlist: { ...mixedSummary, items: [{ uri: fx.SONG }] },
  tracks: [fx.track],
  entries: [{ kind: 'track', uri: fx.SONG }],
  local_tracks: [localTrack2],
};
const localOnlySummary = { ...fx.summary, id: 'c2', name: 'Node only mix', items: 2 };
const localOnlyDetail = {
  summary: localOnlySummary,
  playlist: { ...localOnlySummary, items: [] },
  tracks: [],
  entries: [],
  local_tracks: [fx.track, localTrack2],
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[1280, false], [768, false], [412, true], [360, true]]) {
      const at = `${w}${mobile ? '-phone' : ''}`;
      const puts = [];
      const bulkTags = [];
      const colAdds = [];
      const { context, page, state } = await fx.create(browser, w, {
        role: 'owner',
        mobile,
        tracks: [fx.track, localTrack2],
        collections: [mixedSummary, localOnlySummary],
        fixtures: {
          '/me': { body: ME },
          '/pubky': { body: PUBKY },
          [`/profiles/${PK}`]: { body: person },
          [`/shared/${PK}/playlists`]: { body: [] },
          '/home/tag': { body: tagAnswer },
          '/discover/explore/trending-songs': { body: songsOnlyTagAnswer },
          '/discover/explore/mixed-section': { body: tagAnswer },
          '/playlists/c1': { body: mixedDetail },
          '/playlists/c1/play-from': { body: { ...fx.pf2, items: [fx.pf2.items[0]] } },
          '/playlists/c2': { body: localOnlyDetail },
          '/playlists/c2/play-from': { body: { ...fx.pf2, items: [] } },
        },
      });
      try {
        await page.route(/\/v1\/home\/tag(\?|$)/, (r) => {
          const labels = new URL(r.request().url()).searchParams.get('labels') || '';
          const body = labels === 'songs-only' ? songsOnlyTagAnswer : labels === 'one-song' ? oneSongTagAnswer : tagAnswer;
          return r.fulfill({ json: body });
        });
        await page.route(/\/v1\/tags(\/tracks)?(\?|$)/, (r) => {
          const u = new URL(r.request().url());
          if (r.request().method() === 'POST' && u.pathname.endsWith('/tags/tracks')) {
            const b = r.request().postDataJSON();
            bulkTags.push(b);
            return r.fulfill({ json: { tagged: (b.track_ids || []).length, already: 0, waiting_match: 0, refused: 0, waiting: 0, skipped_no_identity: 0 } });
          }
          if (r.request().method() === 'PUT') {
            const b = r.request().postDataJSON();
            puts.push(b);
            return r.fulfill({ json: { ...b, tagged: true } });
          }
          return r.fulfill({ json: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } });
        });
        await page.route(/\/v1\/playlists\/[^/]+\/items$/, (r) => {
          if (r.request().method() !== 'POST') return r.fallback();
          const b = r.request().postDataJSON();
          colAdds.push({ path: new URL(r.request().url()).pathname, body: b });
          return r.fulfill({ json: { added: 2, already: 0 } });
        });

        // 1. Person page: artist fallback + Select in Recently tagged
        await fx.go(page, `/person/${PK}`);
        await until(() => page.evaluate(() => document.querySelectorAll('#ptaggedSec [data-srow]').length === 2), 'person Recently tagged rows');
        const pInfo = await page.evaluate(() => {
          const subs = [...document.querySelectorAll('#ptaggedSec [data-srow] .sub')].map((el) => el.textContent.trim());
          const sel = document.querySelector('#ptaggedSec [data-selstart]');
          const sr = sel ? sel.getBoundingClientRect() : null;
          return {
            subs,
            hasSel: !!sel && sel.getClientRects().length > 0 && !sel.classList.contains('selone'),
            selH: sr ? sr.height : 0,
            wide: Math.max(document.documentElement.scrollWidth - innerWidth, (document.querySelector('#main')?.scrollWidth || 0) - (document.querySelector('#main')?.clientWidth || 0)),
          };
        });
        check(pInfo.subs[0].includes('Sefa, Dr. Peacock') && pInfo.subs[1].includes('Someone'), `${at}: Person Recently tagged shows artist from artist or subtitle (${JSON.stringify(pInfo.subs)})`);
        check(pInfo.hasSel, `${at}: Person Recently tagged shows Select button`);
        if (mobile) check(pInfo.selH >= 44, `${at}: Person Select touch height >= 44 px (${pInfo.selH.toFixed(0)})`);
        check(pInfo.wide <= 0, `${at}: Person page has no horizontal overflow (${pInfo.wide})`);

        await page.click('#ptaggedSec [data-selstart]');
        await until(() => page.evaluate(() => !!document.querySelector('.selbar [data-sel="all"]')), 'person selection toolbar');
        await page.click('.selbar [data-sel="all"]');
        await page.click('.selbar [data-sel="tag"]');
        await until(() => page.evaluate(() => !!document.querySelector('.tagdialog #tdinput')), 'person selection tag dialog');
        await page.fill('.tagdialog #tdinput', 'calm');
        await page.click('.tagdialog #tdadd');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), 'person tag dialog closes');
        const pBulk = bulkTags.find((b) => b.label === 'calm');
        const pPut = puts.find((p) => p.label === 'calm');
        check(!!pBulk && pBulk.track_ids.length === 1 && pBulk.track_ids[0] === 1 && !!pPut && pPut.uri === MB2, `${at}: Person Select › Tag… tags both songs (${JSON.stringify({ bulkTags, puts })})`);
        await page.screenshot({ path: path.join(SHOTS, `after-person-select-${at}.png`) });

        // 2. Mixed Tag page: Select in #hsongs
        await fx.go(page, '/tag/ambient');
        await until(() => page.evaluate(() => document.querySelectorAll('#hsongs [data-srow]').length === 2), 'tag page #hsongs rows');
        const tInfo = await page.evaluate(() => {
          const sel = document.querySelector('#hsongs [data-selstart]');
          const sr = sel ? sel.getBoundingClientRect() : null;
          return {
            hasSel: !!sel && sel.getClientRects().length > 0 && !sel.classList.contains('selone'),
            selH: sr ? sr.height : 0,
            wide: Math.max(document.documentElement.scrollWidth - innerWidth, (document.querySelector('#main')?.scrollWidth || 0) - (document.querySelector('#main')?.clientWidth || 0)),
          };
        });
        check(tInfo.hasSel, `${at}: mixed Tag page Songs section shows Select button`);
        if (mobile) check(tInfo.selH >= 44, `${at}: Tag page Select touch height >= 44 px (${tInfo.selH.toFixed(0)})`);
        check(tInfo.wide <= 0, `${at}: Tag page has no horizontal overflow (${tInfo.wide})`);

        await page.click('#hsongs [data-selstart]');
        await until(() => page.evaluate(() => !!document.querySelector('.selbar [data-sel="all"]')), 'tag page selection toolbar');
        await page.click('.selbar [data-sel="all"]');
        await page.screenshot({ path: path.join(SHOTS, `after-tag-select-${at}.png`) });
        await page.click('.selbar [data-sel="playlist"]');
        await until(() => page.evaluate(() => document.querySelectorAll('.picker .list-row').length > 0), 'collection picker from tag page');
        await page.locator('.picker .list-row', { hasText: 'Music and notes' }).click();
        await until(() => Promise.resolve(colAdds.some((c) => c.path === '/v1/playlists/c1/items')), 'tag page Add to collection POST');
        const tagAdd = colAdds.find((c) => c.path === '/v1/playlists/c1/items');
        check(!!tagAdd && tagAdd.body.uris.length === 2, `${at}: Tag page Select › Collection adds both songs (${JSON.stringify(tagAdd)})`);

        // 2b. Songs-only Tag page & Songs-only Discover section: Select in #hsongs without kind heading
        await fx.go(page, '/tag/songs-only');
        await until(() => page.evaluate(() => document.querySelectorAll('#tagbody [data-srow]').length === 2), 'songs-only tag rows');
        const soInfo = await page.evaluate(() => {
          const hs = document.querySelector('#tagbody #hsongs');
          const sel = hs && hs.querySelector('[data-selstart]');
          const sr = sel ? sel.getBoundingClientRect() : null;
          const row0 = hs && hs.querySelector('[data-srow="0"]');
          const rr = row0 ? row0.getBoundingClientRect() : null;
          return {
            hasHs: !!hs,
            headings: document.querySelectorAll('#tagbody h3, #tagbody .hkind').length,
            hasSel: !!sel && sel.getClientRects().length > 0 && !sel.classList.contains('selone'),
            selH: sr ? sr.height : 0,
            clearsRow0: !sr || !rr || sr.bottom <= rr.top + 1,
            wide: Math.max(document.documentElement.scrollWidth - innerWidth, (document.querySelector('#main')?.scrollWidth || 0) - (document.querySelector('#main')?.clientWidth || 0)),
          };
        });
        check(soInfo.hasHs && soInfo.headings === 0 && soInfo.hasSel, `${at}: songs-only Tag page has #hsongs Select without kind heading (${JSON.stringify(soInfo)})`);
        if (mobile) check(soInfo.selH >= 44, `${at}: songs-only Tag page Select touch height >= 44 px (${soInfo.selH.toFixed(0)})`);
        check(soInfo.clearsRow0 && soInfo.wide <= 0, `${at}: songs-only Tag page Select clears row 0 and has no horizontal overflow (${JSON.stringify(soInfo)})`);
        if (soInfo.hasSel) {
          await page.click('#hsongs [data-selstart]');
          await until(() => page.evaluate(() => !!document.querySelector('.selbar [data-sel="all"]')), 'songs-only tag selection toolbar');
          await page.click('.selbar [data-sel="all"]');
          await page.screenshot({ path: path.join(SHOTS, `after-songs-only-tag-select-${at}.png`) });
          await page.click('.selbar [data-sel="tag"]');
          await until(() => page.evaluate(() => !!document.querySelector('.tagdialog #tdinput')), 'songs-only tag dialog');
          await page.fill('.tagdialog #tdinput', 'solo');
          await page.click('.tagdialog #tdadd');
          await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), 'songs-only tag dialog closes');
          const soPuts = puts.filter((p) => p.label === 'solo');
          check(soPuts.some((p) => p.uri === fx.SONG) && soPuts.some((p) => p.uri === MB2), `${at}: songs-only Tag Select › Tag… tags both songs (${JSON.stringify(soPuts)})`);
        }

        // Single-song Tag page keeps Select hidden/absent
        await fx.go(page, '/tag/one-song');
        await until(() => page.evaluate(() => document.querySelectorAll('#tagbody [data-srow]').length === 1), 'one-song tag row');
        const oneSel = await page.evaluate(() => {
          const sel = document.querySelector('#tagbody [data-selstart]');
          return !!sel && sel.getClientRects().length > 0 && !sel.classList.contains('selone');
        });
        check(!oneSel, `${at}: single-song Tag page hides Select`);

        // Songs-only Discover section page: Select in #hsfull #hsongs without kind heading
        await fx.go(page, '/home/trending-songs');
        await until(() => page.evaluate(() => document.querySelectorAll('#hsfull [data-srow]').length === 2), 'songs-only Discover section rows');
        const discInfo = await page.evaluate(() => {
          const hs = document.querySelector('#hsfull #hsongs');
          const sel = hs && hs.querySelector('[data-selstart]');
          return {
            hasHs: !!hs,
            headings: document.querySelectorAll('#hsfull h3, #hsfull .hkind').length,
            hasSel: !!sel && sel.getClientRects().length > 0 && !sel.classList.contains('selone'),
          };
        });
        check(discInfo.hasHs && discInfo.headings === 0 && discInfo.hasSel, `${at}: songs-only Discover section has #hsongs Select without kind heading (${JSON.stringify(discInfo)})`);

        // Mixed Discover section page: #hsongs Select › Add to collection…
        await fx.go(page, '/home/mixed-section');
        await until(() => page.evaluate(() => document.querySelectorAll('#hsfull #hsongs [data-srow]').length === 2), 'mixed Discover section #hsongs rows');
        await page.click('#hsfull #hsongs [data-selstart]');
        await until(() => page.evaluate(() => !!document.querySelector('.selbar [data-sel="all"]')), 'mixed Discover selection toolbar');
        await page.click('.selbar [data-sel="all"]');
        const addsBeforeMixed = colAdds.length;
        await page.click('.selbar [data-sel="playlist"]');
        await until(() => page.evaluate(() => document.querySelectorAll('.picker .list-row').length > 0), 'collection picker from mixed Discover section');
        await page.locator('.picker .list-row', { hasText: 'Music and notes' }).click();
        await until(() => Promise.resolve(colAdds.length > addsBeforeMixed), 'mixed Discover Add to collection POST');
        const mixedSecAdd = colAdds[colAdds.length - 1];
        check(!!mixedSecAdd && mixedSecAdd.path === '/v1/playlists/c1/items' && mixedSecAdd.body.uris.length === 2, `${at}: mixed Discover section #hsongs Select › Collection adds both songs (${JSON.stringify(mixedSecAdd)})`);

        // 3. Collection ⋯ includes On this node only (local_tracks) songs
        await fx.go(page, '/playlist/c1');
        await until(() => page.evaluate(() => !!document.querySelector('#plmore') && !!document.querySelector('#pllocal [data-srow]')), 'mixed collection #plmore + #pllocal');
        await page.click('#plmore');
        await until(() => page.evaluate(() => !!document.querySelector('.popover.menu:not([hidden]) .pop-item')), 'mixed collection ⋯ menu');
        const mixedMenu = await page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
        check(mixedMenu.includes('Tag 2 songs…'), `${at}: mixed collection ⋯ says "Tag 2 songs…" including local track (${JSON.stringify(mixedMenu)})`);
        await page.screenshot({ path: path.join(SHOTS, `after-collection-menu-${at}.png`) });
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: /^Tag 2 songs…$/ }).click();
        await until(() => page.evaluate(() => !!document.querySelector('.tagdialog #tdinput')), 'mixed collection Tag 2 songs dialog');
        await page.fill('.tagdialog #tdinput', 'lush');
        await page.click('.tagdialog #tdadd');
        await until(() => page.evaluate(() => !document.querySelector('.tagdialog')), 'mixed collection tag dialog closes');
        const bulk1 = bulkTags[bulkTags.length - 1];
        check(!!bulk1 && bulk1.label === 'lush' && bulk1.track_ids.length === 2 && bulk1.track_ids.includes(1) && bulk1.track_ids.includes(2), `${at}: mixed collection ⋯ tags both synced and node-only tracks (${JSON.stringify(bulk1)})`);

        // Node-only collection (0 synced, 2 local) still offers Tag 2 songs… and Add to collection…
        await fx.go(page, '/playlist/c2');
        await until(() => page.evaluate(() => !!document.querySelector('#plmore') && !!document.querySelector('#pllocal [data-srow]')), 'local-only collection #plmore + #pllocal');
        await page.click('#plmore');
        await until(() => page.evaluate(() => !!document.querySelector('.popover.menu:not([hidden]) .pop-item')), 'local-only collection ⋯ menu');
        const localMenu = await page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
        check(localMenu.includes('Tag 2 songs…') && localMenu.includes('Add to collection…'), `${at}: node-only collection ⋯ offers Tag 2 songs… and Add to collection… (${JSON.stringify(localMenu)})`);
        const addsBeforeC2 = colAdds.length;
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: /^Add to collection…$/ }).click();
        await until(() => page.evaluate(() => document.querySelectorAll('.picker .list-row').length > 0), 'c2 collection picker');
        await page.locator('.picker .list-row', { hasText: 'Music and notes' }).click();
        await until(() => Promise.resolve(colAdds.length > addsBeforeC2), 'c2 Add to collection POST');
        const c2Add = colAdds[colAdds.length - 1];
        check(!!c2Add && c2Add.path === '/v1/playlists/c1/items' && Array.isArray(c2Add.body.track_ids) && c2Add.body.track_ids.includes(1) && c2Add.body.track_ids.includes(2), `${at}: node-only collection ⋯ › Add to collection… sends track_ids (${JSON.stringify(c2Add)})`);

        check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      } finally {
        await context.close();
      }
    }

    // 4. Phone mode (mode: 'phone', 'songs' offered without 'library'):
    // MusicBrainz and ISRC songs on Person Recently tagged, Tag pages, and Bookmarks stay in-app
    // (song rows, /song/mb-... / /song/isrc-..., 1-tap Play via /item/song/...), while MB albums/artists
    // and external non-MB song sites (e.g. SoundCloud) still open externally, and unplayable songs
    // show unavailable reason + Open on MusicBrainz (including from Bookmarks From other services).
    const MB_ALB = 'https://musicbrainz.org/release-group/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d07';
    const ISRC_URI = 'https://musicbrainz.org/isrc/USRC17607839';
    const EXT_SONG = 'https://soundcloud.com/artist/ext-song';
    const mbSongId = `mb-${MB2.split('/').pop()}`;
    const isrcSongId = 'isrc-USRC17607839';
    for (const [w, android] of [[360, false], [412, true]]) {
      const at = `${w}-phone-mode${android ? '-android' : ''}`;
      const phonePerson = {
        ...person,
        tagged: [
          { kind: 'song', title: 'MB Recording', subtitle: 'Someone', uri: MB2 },
          { kind: 'song', title: 'ISRC Track', subtitle: 'Guest', uri: ISRC_URI },
          { kind: 'album', title: 'MB Album', subtitle: 'Someone', uri: MB_ALB },
          { kind: 'song', title: 'External Cut', subtitle: 'Indies', uri: EXT_SONG },
        ],
      };
      const phoneTag = {
        items: [
          { kind: 'track', title: 'MB Recording', artist: 'Someone', uri: MB2, page: MB2 },
        ],
        tags: [['ambient', 2]],
      };
      const phoneFavs = {
        uris: [MB2, ISRC_URI],
        tracks: [],
        albums: [],
        artists: [],
        other: [MB2, ISRC_URI],
      };
      const { context, page, state } = await fx.create(browser, w, {
        role: 'owner',
        mobile: true,
        touch: true,
        fixtures: {
          '/info': {
            body: {
              name: 'This phone',
              mode: 'phone',
              offline: false,
              capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home'],
              library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 },
            },
          },
          '/me': { body: { role: 'owner', zones: [], pubky: PUBKY.user } },
          '/pubky': { body: PUBKY },
          [`/profiles/${PK}`]: { body: phonePerson },
          [`/shared/${PK}/playlists`]: { body: [] },
          '/home/tag': { body: phoneTag },
          '/bookmarks': { body: phoneFavs },
          '/favourites': { body: phoneFavs },
          [`/item/song/${mbSongId}`]: {
            body: {
              kind: 'song',
              id: mbSongId,
              uri: MB2,
              song_uri: MB2,
              target: { uri: MB2 },
              title: 'MB Recording',
              artist: { name: 'Someone' },
              source: 'All sources',
              source_id: 'global',
              plays_from: { service: 'tidal', id: 'tidal:track:999', label: 'TIDAL', url: 'https://tidal.com/track/999', mode: 'full' },
              songs: [{ no: 1, title: 'MB Recording', artist: 'Someone', duration_ms: 180000, uri: 'tidal:track:999', page: MB2, id: mbSongId }],
              also_on: [{ source: 'tidal', id: 'tidal:track:999', label: 'TIDAL', url: 'https://tidal.com/track/999', available: true }],
              open_on: [{ source: 'tidal', id: 'tidal:track:999', label: 'TIDAL', url: 'https://tidal.com/track/999' }],
              albums: [],
              versions: [],
              about: [],
            },
          },
          [`/item/song/${isrcSongId}`]: {
            body: {
              kind: 'song',
              id: isrcSongId,
              uri: ISRC_URI,
              song_uri: ISRC_URI,
              target: { uri: ISRC_URI },
              title: 'ISRC Track',
              artist: { name: 'Guest' },
              source: 'All sources',
              source_id: 'global',
              plays_from: null,
              songs: [],
              also_on: [],
              open_on: [],
              albums: [],
              versions: [],
              about: [],
              unavailable: 'Sign in to TIDAL or Qobuz in Settings › Music services to play this',
            },
          },
          '/sources/tidal/stream/999': { body: { url: '/v1/library/tracks/1/file' } },
        },
      });
      try {
        await context.addInitScript((isAndroid) => {
          window.__opened = [];
          window.open = (u) => { window.__opened.push(String(u)); return null; };
          localStorage.removeItem('pm.browserQueue');
          if (isAndroid) window.pmDesktop = { platform: 'android', version: '0.2.4' };
        }, android);

        // 4a. Person page Recently tagged keeps MB + ISRC songs as playable song rows, MB album & external song as external rows
        await fx.go(page, `/person/${PK}`);
        await until(() => page.evaluate(() => document.querySelectorAll('#ptaggedSec [data-srow]').length === 2), `${at}: Person Recently tagged renders MB + ISRC songs as song rows`);
        const pInfo = await page.evaluate(() => {
          const rows = [...document.querySelectorAll('#ptaggedSec [data-srow]')];
          const more = rows[0]?.querySelector('[data-smore]')?.getBoundingClientRect();
          const row0 = rows[0]?.getBoundingClientRect();
          const ext = document.querySelector('#ptaggedSec [data-ptagged="3"]');
          const extR = ext?.getBoundingClientRect();
          return {
            names: rows.map((r) => r.querySelector('.name')?.textContent.trim()),
            wide: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            rowH: row0 ? Math.round(row0.height) : 0,
            moreH: more ? Math.round(more.height) : 0,
            extRole: ext?.getAttribute('role'),
            extH: extR ? Math.round(extR.height) : 0,
          };
        });
        check(pInfo.names.length === 2 && pInfo.names[0] === 'MB Recording' && pInfo.names[1] === 'ISRC Track' && pInfo.wide <= 0 && pInfo.rowH >= 44 && pInfo.moreH >= 44 && pInfo.extRole === 'link' && pInfo.extH >= 44,
          `${at}: Person Recently tagged layout, targets, and external song link (${JSON.stringify(pInfo)})`);

        // MB album and external non-MB song still open externally (never hit /v1/item/song/u-...)
        await page.waitForSelector('#ptaggedSec [data-ptagged="2"]');
        await page.locator('#ptaggedSec [data-ptagged="2"]').tap();
        const albOpened = await until(() => page.evaluate((u) => window.__opened.includes(u), MB_ALB), `${at}: MB album opens externally`);
        await page.locator('#ptaggedSec [data-ptagged="3"]').tap();
        const extSongOpened = await until(() => page.evaluate((u) => window.__opened.includes(u), EXT_SONG), `${at}: external song opens externally`);
        check(!!albOpened && !!extSongOpened && await page.evaluate((p) => location.pathname === p, `/person/${PK}`) && !state.hits.some((h) => /^\/item\/song\/u-/.test(h.v)), `${at}: MB album and external non-MB song stay external in phone mode`);

        // 1-tap Play on MB Recording fetches /item/song/mb-... and queues it
        await page.locator('#ptaggedSec [data-srow="0"]').tap();
        const played = await until(() => page.evaluate(() => {
          const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
          return q.some((x) => x.title === 'MB Recording');
        }), `${at}: MB Recording plays via /item/song/...`);
        check(!!played && state.hits.some((h) => h.v === `/item/song/${mbSongId}`), `${at}: 1-tap Play on Person MB song resolves /item/song/${mbSongId}`);

        // 1-tap Play on unplayable ISRC Track shows pg.unavailable + Open on MusicBrainz toast action (>= 44 px)
        await page.evaluate(() => { window.__opened = []; });
        await page.locator('#ptaggedSec [data-srow="1"]').tap();
        const toastAction = await until(() => page.evaluate(() => {
          const t = document.querySelector('#toast');
          const btn = t && t.querySelector('button');
          const br = btn && btn.getBoundingClientRect();
          return t && t.classList.contains('show') && btn ? { text: t.textContent, btn: btn.textContent.trim(), btnH: br ? Math.round(br.height) : 0 } : null;
        }), `${at}: unavailable ISRC song toast`);
        check(!!toastAction && /Sign in to TIDAL or Qobuz/.test(toastAction.text) && /Open on MusicBrainz/.test(toastAction.btn) && toastAction.btnH >= 44, `${at}: unplayable song shows unavailable reason + >= 44 px Open on MusicBrainz (${JSON.stringify(toastAction)})`);
        await page.locator('#toast button').tap();
        const mbFallbackOpened = await until(() => page.evaluate((u) => window.__opened.includes(u), ISRC_URI), `${at}: Open on MusicBrainz toast button`);
        check(!!mbFallbackOpened, `${at}: Open on MusicBrainz toast button opens ISRC URI`);

        // Opening an unplayable ISRC song page via ⋯ › Go to song page shows #iunavail reason + >= 44 px Open on MusicBrainz link
        await page.evaluate(() => { window.__opened = []; });
        await page.locator('#ptaggedSec [data-srow="1"] [data-smore]').tap();
        await page.getByRole('menuitem', { name: 'Go to song page' }).click({ timeout: 5000 });
        const wentIsrc = await until(() => page.evaluate((id) => location.pathname === `/song/${id}` && !!document.querySelector('#iunavail'), isrcSongId), `${at}: unplayable /song/${isrcSongId} opens with #iunavail`);
        const unavailFit = await page.evaluate(() => {
          const box = document.querySelector('#iunavail');
          const link = box && box.querySelector('a');
          const lr = link && link.getBoundingClientRect();
          return {
            wide: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            text: box ? box.textContent.trim() : '',
            role: box ? box.getAttribute('role') : null,
            disabledPlay: !!document.querySelector('#iplay')?.disabled,
            href: link ? link.getAttribute('href') : null,
            linkText: link ? link.textContent.trim() : '',
            linkTarget: link ? link.getAttribute('target') : null,
            linkH: lr ? Math.round(lr.height) : 0,
          };
        });
        check(!!wentIsrc && unavailFit.wide <= 0 && unavailFit.role === 'status' && unavailFit.disabledPlay && /Sign in to TIDAL or Qobuz/.test(unavailFit.text) && unavailFit.href === ISRC_URI && /Open on MusicBrainz/.test(unavailFit.linkText) && unavailFit.linkTarget === '_blank' && unavailFit.linkH >= 44, `${at}: unplayable song page shows reason + Open on MusicBrainz (${JSON.stringify(unavailFit)})`);
        await page.screenshot({ path: path.join(SHOTS, `after-${at}-song-unavail.png`) });
        await page.goBack();
        await until(() => page.evaluate((p) => location.pathname === p && !!document.querySelector('#ptaggedSec [data-srow="0"]'), `/person/${PK}`), `${at}: back to person page`);

        // Opening song page from Person row ⋯ › Go to song page opens /song/mb-... in-app with no overflow and >= 44 px hero controls
        await page.evaluate(() => { window.__opened = []; });
        await page.locator('#ptaggedSec [data-srow="0"] [data-smore]').tap();
        await page.getByRole('menuitem', { name: 'Go to song page' }).click({ timeout: 5000 });
        const wentMb = await until(() => page.evaluate((id) => location.pathname === `/song/${id}` && !!document.querySelector('#iplay'), mbSongId), `${at}: /song/${mbSongId} opens in-app`);
        const songFit = await page.evaluate(() => ({
          wide: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
          playH: Math.round(document.querySelector('#iplay')?.getBoundingClientRect().height || 0),
          favH: Math.round(document.querySelector('#ifav')?.getBoundingClientRect().height || 0),
          moreH: Math.round(document.querySelector('#imore')?.getBoundingClientRect().height || 0),
        }));
        check(!!wentMb && !(await page.evaluate(() => window.__opened.length)) && songFit.wide <= 0 && songFit.playH >= 44 && songFit.favH >= 44 && songFit.moreH >= 44, `${at}: Go to song page opens /song/${mbSongId} cleanly (${JSON.stringify(songFit)})`);
        await page.screenshot({ path: path.join(SHOTS, `after-${at}-song-page.png`) });

        // 4b. Tag page Play on MB Recording plays in-app via /item/song/mb-...
        await page.evaluate(() => { localStorage.removeItem('pm.browserQueue'); window.__opened = []; });
        await fx.go(page, '/tag/ambient');
        await until(() => page.evaluate(() => document.querySelectorAll('#tagbody [data-srow]').length === 1), `${at}: Tag page song row`);
        await page.locator('#tagbody [data-srow="0"]').tap();
        const tagPlayed = await until(() => page.evaluate(() => {
          const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
          return q.some((x) => x.title === 'MB Recording');
        }), `${at}: Tag page MB Recording plays in-app`);
        check(!!tagPlayed && !(await page.evaluate(() => window.__opened.length)), `${at}: Tag page 1-tap Play resolves /song/mb-... without external open`);

        // 4c. Bookmarks From other services plays unplayable ISRC song with Open on MusicBrainz toast, uses plays_from service label in ⋯, and opens /song/mb-... in-app
        await page.evaluate(() => { window.__opened = []; });
        await page.route('**/v1/discover/describe', (r) => r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { uri: MB2, status: 'found', kind: 'track', title: 'MB Recording', artist: 'Someone', site: 'MusicBrainz', playable: 'tidal:track:101', plays_from: { service: 'tidal', kind: 'track', id: 'tidal:track:101', label: 'TIDAL' } },
            { uri: ISRC_URI, status: 'found', kind: 'track', title: 'ISRC Track', artist: 'Guest', site: 'MusicBrainz' },
          ]),
        }));
        await fx.go(page, '/favourites');
        await until(() => page.evaluate(() => {
          const r = document.querySelector('#favother [data-ditem="1"]');
          return !!r && /ISRC Track/.test(r.textContent || '');
        }), `${at}: Bookmarks other rows hydrated`);
        await page.locator('#favother [data-dmore="0"]').tap();
        await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor();
        const menuLabels = await page.locator('.popover.menu:not([hidden]) .pop-item').allTextContents();
        check(menuLabels.some((l) => l.trim() === 'Play on TIDAL') && !menuLabels.some((l) => l.trim() === 'Play on MusicBrainz'), `${at}: Bookmarks ⋯ uses plays_from service name (${JSON.stringify(menuLabels)})`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.popover.menu:not([hidden])') && !(history.state && history.state.transient));
        await page.locator('#favother [data-dplay="1"]').tap();
        const favToast = await until(() => page.evaluate(() => {
          const t = document.querySelector('#toast');
          const btn = t && t.querySelector('button');
          return t && t.classList.contains('show') && btn ? { text: t.textContent, btn: btn.textContent.trim() } : null;
        }), `${at}: Bookmarks unplayable ISRC toast`);
        check(!!favToast && /Sign in to TIDAL or Qobuz/.test(favToast.text) && /Open on MusicBrainz/.test(favToast.btn), `${at}: Bookmarks unplayable ISRC Play shows unavailable reason + Open on MusicBrainz (${JSON.stringify(favToast)})`);
        await page.locator('#favother [data-ditem="0"] .name').tap();
        const favOpened = await until(() => page.evaluate((id) => location.pathname === `/song/${id}`, mbSongId), `${at}: Bookmarks row opens /song/${mbSongId}`);
        check(!!favOpened && !(await page.evaluate(() => window.__opened.length)), `${at}: Bookmarks MB song opens /song/${mbSongId} in-app`);

        check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
