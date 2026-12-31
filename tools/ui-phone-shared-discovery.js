// Opening and playing shared Pubky collections and external tiles from Tag pages, Home, Item
// Tagged alike on Pubky, Search, and Bookmarks -> From other services across node-connected phone,
// Android, desktop, and collections-capable phone-mode fixtures.
// Real candidate assets, isolated API fixtures; no live node or external network required.
//   node tools/ui-phone-shared-discovery.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-shared-discovery-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (ok) passed++; else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(40);
  }
};

const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const SH = '0035WKVKQDHSP';
const SH_EMPTY = '0035WKVKQDHSR';
const POST_URI = `pubky://${PK}/pub/social/v1/posts/${SH}`;
const EMPTY_URI = `pubky://${PK}/pub/social/v1/posts/${SH_EMPTY}`;
const POD_URL = 'https://example.com/synth-cast';

const sharedBody = {
  summary: { id: SH, name: 'Dub Vibes', items: 1, tracks_only: true, visibility: 'public', synced: true, link: POST_URI },
  entries: [{ kind: 'track', uri: fx.SONG }],
  play_from: {
    items: [{
      index: 0,
      uri: fx.SONG,
      title: fx.track.title,
      artist: 'Sefa, Dr. Peacock',
      duration_ms: 240000,
      track_id: 1,
      plays_from: { service: 'library', label: 'Your library' },
    }],
  },
};

const emptySharedBody = {
  summary: { id: SH_EMPTY, name: 'Empty Shared', items: 1, tracks_only: false, visibility: 'public', synced: true, link: EMPTY_URI },
  entries: [{ kind: 'link', uri: fx.LINK }],
  play_from: { items: [{ index: 0, uri: fx.LINK, plays_from: null, sources: [] }] },
};

const connectThenTrackBody = {
  summary: { id: SH_EMPTY, name: 'Connect Mix', items: 2, tracks_only: true, visibility: 'public', synced: true, link: EMPTY_URI },
  entries: [{ kind: 'track', uri: 'https://open.spotify.com/track/1' }, { kind: 'track', uri: fx.SONG }],
  play_from: {
    items: [
      { index: 0, uri: 'https://open.spotify.com/track/1', title: 'Connect Only', artist: 'Artist', duration_ms: 180000, plays_from: { service: 'spotify', mode: 'connect', label: 'Spotify' } },
      { index: 1, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: 240000, track_id: 1, plays_from: { service: 'library', label: 'Your library' } },
    ],
  },
};

// (each page starts with an empty queue, so what plays after a press is that press's)
const startEmpty = (context) => context.addInitScript(() => { localStorage.removeItem('pm.browserQueue'); localStorage.removeItem('pm.browserAt'); });
const nothingYet = async (page, label) => {
  const had = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length);
  check(had === 0, `${label}: nothing in the queue before the press (${had})`);
};

const playedTrack = (page, title) => until(() => page.evaluate((t) => {
  const playerText = document.querySelector('.player')?.textContent || '';
  const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]');
  return playerText.includes(t) && q.some((x) => x.title === t);
}, title));

// One table of shared links (tools/service-links.json) for the page, the node and the phone's own backend: what each
// names, and one address per item with nothing of the share in it. Read from the app's own source.
const checkLinkTable = () => {
  const src = String(require('./ui-src').read(path.join(path.resolve(process.argv[2] || path.join(__dirname, '..')), 'crates/pm-web/static'), 'app.js'));
  const from = src.indexOf('  const b64u = '); const to = src.indexOf('  // The song page for a queue item', from);
  const app = new Function('phoneMode', 'offers', `${src.slice(from, to)}; return { idOf, svcLink, discoverLinkKind, linkSeg };`)(() => false, () => true);
  const wrong = [];
  for (const r of JSON.parse(fs.readFileSync(path.join(__dirname, 'service-links.json'), 'utf8'))) {
    const l = app.svcLink(r.url); const got = l ? [l.svc, l.kind, l.id].join(' ') : 'none'; const want = r.service ? [r.service, r.kind, r.id].join(' ') : 'none';
    if (got !== want || app.discoverLinkKind(r.url) !== (r.kind || 'other')) wrong.push(`${r.url}: ${got}, not ${want}`);
    if (app.linkSeg('other', r.url) !== ({ album: 'album', artist: 'artist' }[r.kind] || 'song')) wrong.push(`${r.url}: of kind other opens /${app.linkSeg('other', r.url)}/`);
    if (r.service && app.idOf(r.url) !== app.idOf(r.page)) wrong.push(`${r.url}: page ${app.idOf(r.url)}, its own link's ${app.idOf(r.page)}`);
    if (r.service && app.idOf(r.page) !== (r.service === 'qobuz' || r.page.includes('//music.youtube.') ? 'u-' + Buffer.from(r.page).toString('base64url') : `${r.service}-${r.id}`)) wrong.push(`${r.page}: page ${app.idOf(r.page)}`);
  }
  check(!wrong.length, `shared links name their item and one page each (${wrong.join('; ') || 'tools/service-links.json'})`);
};
const checkPhoneFitsAndTargets = async (page, label, selectors) => {
  const res = await page.evaluate((sels) => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const targets = sels.map((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { sel, missing: true };
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const cx = Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2));
      const cy = Math.min(innerHeight - 1, Math.max(1, r.top + r.height / 2));
      const on = (x, y) => {
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
        const hit = document.elementFromPoint(x, y);
        return !!hit && (hit === el || el.contains(hit));
      };
      const run = (dx, dy) => {
        let d = 0;
        while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5;
        return d;
      };
      const reachW = Math.round(run(-1, 0) + run(1, 0));
      const reachH = Math.round(run(0, -1) + run(0, 1));
      const ok = on(cx, cy) && (r.width >= 44 || reachW >= 43.5) && (r.height >= 44 || reachH >= 43.5);
      return { sel, w: Math.round(r.width), h: Math.round(r.height), reachW, reachH, ok };
    });
    return { overflow, targets };
  }, selectors);
  check(res.overflow <= 0, `${label}: no horizontal overflow (${res.overflow})`);
  for (const t of res.targets) check(!t.missing && t.ok, `${label} ${t.sel}: touch target >= 44 px (${t.w}x${t.h}, reach ${t.reachW}x${t.reachH})`);
};

(async () => {
  checkLinkTable();
  const browser = await chromium.launch();
  try {
    // 1. Node-connected flows across phone, Android stub, and desktop
    for (const [label, width, height, mobile, android] of [
      ['360-phone', 360, 640, true, false],
      ['412-android', 412, 915, true, true],
      ['1280-desktop', 1280, 900, false, false],
    ]) {
      let describeKind = 'other'; // what /discover/describe returns while a post is unindexed or pending
      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        touch: mobile,
        fixtures: {
          '/pubky': { body: { user: PK, sync: { running: false } } },
          '/discover/explore/new': {
            body: {
              items: [{ kind: 'Collection', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI }],
              tags: [],
            },
          },
          '/home/tag': {
            body: {
              items: [
                { kind: 'playlist', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI },
                { kind: 'other', title: 'Dub Vibes Row', site: 'Pubky', page: POST_URI, uri: POST_URI },
              ],
              tags: [['ambient', 3]],
            },
          },
          '/item/song/lib-1/extras': {
            body: {
              related: [{ kind: 'Collection', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI }],
              concerts: [],
              similar: [],
            },
          },
          [`/shared/${PK}/playlists/${SH}`]: { body: sharedBody },
          [`/shared/${PK}/playlists/${SH_EMPTY}`]: { body: connectThenTrackBody },
          '/bookmarks': { body: { uris: [POST_URI], tracks: [], albums: [], artists: [], other: [POST_URI] } },
          '/favourites': { body: { uris: [POST_URI], tracks: [], albums: [], artists: [], other: [POST_URI] } },
        },
      });
      await context.route('**/v1/discover/describe', (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ uri: POST_URI, kind: describeKind, title: 'Dub Vibes', artist: 'Ada', site: 'Pubky' }]),
      }));
      await context.route('**/v1/search?*', (r) => r.fulfill({
        status: 200,
        contentType: 'application/x-ndjson',
        body: JSON.stringify({
          source: 'pubky',
          status: 'ok',
          hits: [{ kind: 'playlist', id: SH, title: 'Dub Vibes', subtitle: 'Ada', sources: ['pubky'], page: POST_URI }],
          counts: [],
        }) + '\n',
      }));
      await startEmpty(context);
      await page.setViewportSize({ width, height });
      if (android) {
        await context.addInitScript(() => {
          window.pmDesktop = { platform: 'android', version: '1.0.0' };
        });
      }

      // 1a. Tag page playlist tile Play & Open + node-connected /search Discover Collection tile
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-new [data-tile="0"]');
      if (mobile) {
        await checkPhoneFitsAndTargets(page, `${label} /search`, ['#ex-new [data-tile="0"]', '#ex-new [data-tileplay="0"]']);
        await page.locator('#ex-new [data-tile="0"]').tap();
      } else {
        await page.locator('#ex-new [data-tile="0"]').click();
      }
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /search Collection tile: opens /shared/${PK}/${SH}`,
      );

      await fx.go(page, '/tag/dub');
      await page.waitForSelector('#tagbody [data-tile="0"]');
      if (mobile) await checkPhoneFitsAndTargets(page, `${label} /tag/dub`, ['#tagbody [data-tile="0"]', '#tagbody [data-tileplay="0"]', '#tagbody [data-hopen="0"]']);
      await nothingYet(page, label);
      const sharedBeforeTagPlay = state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length;
      if (mobile) await page.locator('#tagbody [data-tileplay="0"]').tap();
      else await page.locator('#tagbody [data-tileplay="0"]').click();
      check(!!(await playedTrack(page, fx.track.title)), `${label} /tag/dub Play: plays shared collection (${fx.track.title})`);
      check(
        state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length > sharedBeforeTagPlay,
        `${label} /tag/dub Play: fetches /shared/${PK}/playlists/${SH} instead of /discover/play`,
      );

      if (mobile) await page.locator('#tagbody [data-tile="0"]').tap();
      else await page.locator('#tagbody [data-tile="0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /tag/dub: tapping shared collection tile opens /shared/${PK}/${SH}`,
      );
      await fx.cleanCopy(page);
      if (label === '360-phone') await page.screenshot({ path: path.join(SHOTS, 'tag-shared-open-360.png') });

      await fx.go(page, '/tag/dub');
      await page.waitForSelector('#tagbody [data-hopen="0"]');
      const tagRowA11y = await page.evaluate(() => {
        const r = document.querySelector('#tagbody [data-hopen="0"]');
        return !!r && r.getAttribute('role') === 'button' && r.getAttribute('tabindex') === '0' && !!r.querySelector('use[href="#i-chevron"]');
      });
      check(tagRowA11y, `${label} /tag/dub: kind=other shared collection row has role=button, tabindex=0, and chevron`);
      if (mobile) await page.locator('#tagbody [data-hopen="0"]').tap();
      else await page.locator('#tagbody [data-hopen="0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /tag/dub: tapping kind=other shared collection row opens /shared/${PK}/${SH}`,
      );

      // 1b. Item page Tagged alike on Pubky playlist tile Play & Open
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#isimilar [data-tile="0"]');
      await nothingYet(page, label);
      const sharedBeforeSimPlay = state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length;
      if (mobile) await page.locator('#isimilar [data-tileplay="0"]').tap();
      else await page.locator('#isimilar [data-tileplay="0"]').click();
      check(!!(await playedTrack(page, fx.track.title)), `${label} /song/lib-1 #isimilar Play: plays shared collection`);
      check(
        state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length > sharedBeforeSimPlay,
        `${label} /song/lib-1 #isimilar Play: fetches /shared/${PK}/playlists/${SH}`,
      );

      if (mobile) await page.locator('#isimilar [data-tile="0"]').tap();
      else await page.locator('#isimilar [data-tile="0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} /song/lib-1 #isimilar: tapping shared collection tile opens /shared/${PK}/${SH}`,
      );

      // 1c. Search Collections result for public Pubky collection
      await fx.go(page, '/search?q=dub');
      await page.waitForSelector('[data-sother="playlist:0"]');
      const searchHasChevron = await page.evaluate(() => {
        const r = document.querySelector('[data-sother="playlist:0"]');
        return !!r && r.getAttribute('role') === 'button' && !!r.querySelector('use[href="#i-chevron"]');
      });
      check(searchHasChevron, `${label} Search Collections: Pubky collection row has role=button and chevron`);
      if (mobile) await page.locator('[data-sother="playlist:0"]').tap();
      else await page.locator('[data-sother="playlist:0"]').click();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} Search Collections: tapping Pubky collection opens /shared/${PK}/${SH}`,
      );

      // (a link with words after it is searched as text)
      await page.locator('#search').fill(`${POST_URI}/ and more`);
      await page.locator('#search').press('Enter');
      const asText = await until(() => page.evaluate(() => (location.pathname === '/search' && new URLSearchParams(location.search).get('q')) || location.pathname.startsWith('/shared/') && 'opened'));
      check(asText === `${POST_URI}/ and more`, `${label} a collection's link with words after it is searched (${asText})`);

      // 1d. Bookmarks -> From other services Play, row tap, and ... menu (both kind='other' and kind='playlist')
      for (const dk of ['other', 'playlist']) {
        describeKind = dk;
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="0"]');
        if (dk === 'playlist') {
          const kindWords = await page.evaluate(() => ({
            rowkind: document.querySelector('#favother [data-ditem="0"] .rowkind')?.textContent?.trim() || '',
            subkind: document.querySelector('#favother [data-ditem="0"] .subkind')?.textContent?.trim() || '',
            badge: document.querySelector('#favother [data-ditem="0"] .src-badge')?.textContent?.trim() || '',
            sub: document.querySelector('#favother [data-ditem="0"] .sub')?.textContent?.trim() || '',
          }));
          check(
            kindWords.rowkind === 'collection'
              && /collection$/.test(kindWords.subkind)
              && kindWords.badge === 'PUBKY'
              && kindWords.sub.includes('Ada'),
            `${label} #favother (kind=playlist): labels shared collection as "collection" with Pubky badge and creator (${JSON.stringify(kindWords)})`,
          );
          await fx.cleanCopy(page);
        }
        if (mobile) {
          await checkPhoneFitsAndTargets(
            page,
            `${label} /favourites (kind=${dk})`,
            ['#favother [data-ditem="0"]', '#favother [data-dplay="0"]', '#favother [data-dmore="0"]'],
          );
        }
        if (dk === 'other') {
          await nothingYet(page, label);
          const sharedBeforeFavPlay = state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length;
          if (mobile) await page.locator('#favother [data-dplay="0"]').tap();
          else await page.locator('#favother [data-dplay="0"]').click();
          check(!!(await playedTrack(page, fx.track.title)), `${label} #favother (kind=${dk}) Play: plays shared collection`);
          check(
            state.hits.filter((h) => h.v === `/shared/${PK}/playlists/${SH}`).length > sharedBeforeFavPlay,
            `${label} #favother (kind=${dk}) Play: fetches /shared/${PK}/playlists/${SH}`,
          );
        }
        if (mobile) await page.locator('#favother [data-dmore="0"]').tap();
        else await page.locator('#favother [data-dmore="0"]').click();
        await page.waitForSelector('.popover.menu .pop-item');
        const menuLabels = await page.locator('.popover.menu .pop-item').allInnerTexts();
        check(
          menuLabels.some((t) => t.trim() === 'Open shared collection')
            && (dk === 'other' ? menuLabels.some((t) => t.trim() === 'Details, tags and notes') : !menuLabels.some((t) => t.trim() === 'Details, tags and notes'))
            && !menuLabels.some((t) => /Open in Pubky/.test(t)),
          `${label} #favother (kind=${dk}) menu: offers "Open shared collection" (${menuLabels.join(', ')})`,
        );
        await page.locator('.popover.menu .pop-item', { hasText: 'Open shared collection' }).click();
        await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
        check(
          await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
          `${label} #favother (kind=${dk}) menu: Open shared collection navigates to /shared/${PK}/${SH}`,
        );
        if (label === '360-phone' && dk === 'playlist') await page.screenshot({ path: path.join(SHOTS, 'favother-shared-open-360.png') });

        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-ditem="0"]');
        if (mobile) await page.locator('#favother [data-ditem="0"]').tap();
        else await page.locator('#favother [data-ditem="0"]').click();
        await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
        check(
          await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
          `${label} #favother (kind=${dk}) row: tapping row opens /shared/${PK}/${SH}`,
        );
      }

      // 1e. Direct /shared/<user>/<id> 422 non-collection post shows non-retryable notice;
      // and Connect-only leading track in shared collection does not hijack remaining songs into discoverPlay
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-new [data-tile="0"]');
      await context.route('**/v1/home/tag?*', (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [{ kind: 'playlist', title: 'Connect Mix', artist: 'Ada', page: EMPTY_URI, uri: EMPTY_URI }],
          tags: [],
        }),
      }));
      await fx.go(page, '/tag/connect');
      await page.waitForSelector('#tagbody [data-tileplay="0"]');
      await nothingYet(page, label);
      if (mobile) await page.locator('#tagbody [data-tileplay="0"]').tap();
      else await page.locator('#tagbody [data-tileplay="0"]').click();
      check(!!(await playedTrack(page, fx.track.title)), `${label} Connect-leading shared collection Play: plays remaining library track`);
      const connectToast = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Spotify Connect; left out/.test(t.textContent || ''))));
      check(!!connectToast, `${label} Connect-leading shared collection Play: explains omitted Spotify Connect track`);

      await context.route(`**/v1/shared/${PK}/playlists/${SH_EMPTY}`, (r) => r.fulfill({
        status: 422,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Not a playlist' }),
      }));
      await fx.go(page, `/shared/${PK}/${SH_EMPTY}`);
      await page.waitForSelector('[data-gone]');
      const gone422 = await page.evaluate(() => ({
        text: document.querySelector('[data-gone]')?.textContent || '',
        retry: !!document.querySelector('[data-retry]'),
      }));
      check(/not a collection/.test(gone422.text) && !gone422.retry, `${label} /shared 422: shows non-retryable notice (${gone422.text})`);

      // 1f. A bookmarked post that is no collection: Play says so (once asked, its row is a plain link's: its details)
      const NOT_ID = '0035WKVKQDHSV'; const NOT_URI = `pubky://${PK}/pub/social/v1/posts/${NOT_ID}`; const GONE_ID = '0035WKVKQDHSW'; const GONE_URI = `pubky://${PK}/pub/social/v1/posts/${GONE_ID}`;
      const posts = [{ uri: NOT_URI, kind: 'other', title: 'Just a post', site: 'Pubky' }, { uri: GONE_URI, kind: 'other', title: 'Private again', site: 'Pubky' }];
      for (const p of ['/bookmarks', '/favourites']) state.fixtures[p] = { body: { uris: posts.map((x) => x.uri), tracks: [], albums: [], artists: [], other: posts.map((x) => x.uri) } };
      await context.route('**/v1/discover/describe', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(posts) }));
      let asks = 0;
      await context.route(`**/v1/shared/${PK}/playlists/${NOT_ID}`, (r) => { asks++; return r.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'raw words' }) }); });
      await context.route(`**/v1/shared/${PK}/playlists/${GONE_ID}`, (r) => r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'raw words' }) }));
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="1"]');
      const press = (sel) => (mobile ? page.locator(sel).tap() : page.locator(sel).click());
      const said = (words) => until(() => page.evaluate((w) => document.querySelector('#toast').textContent.includes(w), words));
      await press('#favother [data-dplay="1"]');
      check(!!(await said('This collection isn’t shared any more.')), `${label} Play on one made private again says so (${await page.locator('#toast').innerText()})`);
      await press('#favother [data-dplay="0"]');
      check(!!(await said('This post is not a collection.')) && asks === 1, `${label} Play on a post that is no collection says so (${await page.locator('#toast').innerText()}, asked ${asks} times)`);
      await press('#favother [data-ditem="0"] .name');
      check(!!(await until(() => page.evaluate((id) => !location.pathname.startsWith('/shared/') && location.pathname !== '/favourites', NOT_ID))) && asks === 1, `${label} its row then opens its details, not a collection's page (${await page.evaluate(() => location.pathname)})`);

      check(
        !state.hits.some((h) => h.v === '/discover/play'),
        `${label}: zero /discover/play requests sent for shared collections`,
      );
      check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // 2. Collections-capable phone-mode fixture (mode: 'phone' with 'collections' in capabilities):
    // Home & Bookmarks open & play shared collections and external links (standalone pm-offline omits 'collections').
    for (const [label, width, height, android] of [
      ['360-phone-mode', 360, 640, false],
      ['412-android-mode', 412, 915, true],
    ]) {
      const { context, page, state } = await fx.create(browser, width, {
        mobile: true,
        touch: true,
        fixtures: {
          '/info': {
            body: {
              name: 'Fixture phone',
              mode: 'phone',
              capabilities: ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'listens', 'reviews', 'tags', 'add-songs', 'homeserver-files', 'service-library', 'home'],
              library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 },
            },
          },
          '/discover/explore/new': {
            body: {
              items: [
                { kind: 'playlist', title: 'Dub Vibes', artist: 'Ada', page: POST_URI, uri: POST_URI },
                { kind: 'playlist', title: 'Empty Shared', artist: 'Ada', page: EMPTY_URI, uri: EMPTY_URI },
                { kind: 'podcast', title: 'Synth Cast', artist: 'Host', page: POD_URL, uri: POD_URL },
                { kind: 'podcast', title: 'Local Cast', artist: 'Host', page: 'urn:cast:1', uri: 'urn:cast:1' },
                { kind: 'album', title: 'External MB Album', artist: 'Ada', page: 'https://musicbrainz.org/release-group/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d07', uri: 'https://musicbrainz.org/release-group/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d07' },
                { kind: 'artist', title: 'External MB Artist', page: 'https://musicbrainz.org/artist/8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11', uri: 'https://musicbrainz.org/artist/8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11' },
                { kind: 'album', title: 'Local MB Album', artist: 'Sefa', page: 'https://musicbrainz.org/release-group/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d08', uri: 'https://musicbrainz.org/release-group/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d08', in_library: true },
              ],
              tags: [],
            },
          },
          '/item/album/mb-0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d08': { body: { ...fx.itemPage('album', 'lib-7', [fx.track]), id: 'mb-0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d08' } },
          [`/shared/${PK}/playlists/${SH}`]: { body: sharedBody },
          [`/shared/${PK}/playlists/${SH_EMPTY}`]: { body: emptySharedBody },
          '/bookmarks': { body: { uris: [POST_URI, POD_URL], tracks: [], albums: [], artists: [], other: [POST_URI, POD_URL] } },
          '/favourites': { body: { uris: [POST_URI, POD_URL], tracks: [], albums: [], artists: [], other: [POST_URI, POD_URL] } },
          '/discover/describe': { body: [
            { uri: POST_URI, kind: 'other', title: 'Dub Vibes', artist: 'Ada', site: 'Pubky' },
            { uri: POD_URL, kind: 'other', title: 'Synth Cast', site: 'example.com', playable: true },
          ] },
        },
      });
      await startEmpty(context);
      await page.setViewportSize({ width, height });
      if (android) {
        await context.addInitScript(() => {
          window.pmDesktop = { platform: 'android', version: '1.0.0' };
        });
      }
      await page.addInitScript(() => {
        window.__opened = [];
        window.open = (u, t, f) => { window.__opened.push({ u, t, f }); return null; };
      });

      await fx.go(page, '/search');
      await page.waitForSelector('#ex-new [data-tile="0"]');
      await checkPhoneFitsAndTargets(page, label, ['#ex-new [data-tile="0"]', '#ex-new [data-tileplay="0"]']);

      // 2a. Shared Pubky collection tile Play -> fetches /v1/shared/... & plays
      await nothingYet(page, label);
      await page.locator('#ex-new [data-tileplay="0"]').tap();
      check(!!(await playedTrack(page, fx.track.title)), `${label} #ex-new shared collection Play: starts playback (${fx.track.title})`);
      check(
        state.hits.some((h) => h.v === `/shared/${PK}/playlists/${SH}`),
        `${label} #ex-new shared collection Play: fetches /shared/${PK}/playlists/${SH}`,
      );

      // 2b. Unplayable shared collection Play -> plain message
      await page.locator('#ex-new [data-tileplay="1"]').tap();
      const unavailMsg = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing in “Empty Shared” plays here/.test(t.textContent || ''))));
      check(!!unavailMsg, `${label} #ex-new empty shared collection Play: shows plain message`);

      // 2c. External podcast Play -> opens web link instead of 400 /item/podcast/...
      await page.locator('#ex-new [data-tileplay="2"]').tap();
      await until(() => page.evaluate(() => window.__opened.length > 0));
      const opened = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(opened.includes(POD_URL), `${label} #ex-new external podcast Play: opens web URL (${opened.join(', ')})`);

      // 2d. Non-HTTP podcast Play -> shows plain message instead of 400 /item/podcast/...
      await page.locator('#ex-new [data-tileplay="3"]').tap();
      const noPlayMsg = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing here plays on your services/.test(t.textContent || ''))));
      check(!!noPlayMsg, `${label} #ex-new non-HTTP podcast Play: shows plain message`);
      await page.locator('#ex-new [data-tile="3"]').tap({ position: { x: 12, y: 12 } });
      const noOpenMsg = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing to open here/.test(t.textContent || ''))));
      check(!!noOpenMsg, `${label} #ex-new non-HTTP podcast tile tap: shows plain message instead of silent no-op`);
      const MB_ALB = 'https://musicbrainz.org/release-group/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d07';
      const MB_ART = 'https://musicbrainz.org/artist/8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11';
      await page.evaluate(() => { window.__opened = []; });
      await page.locator('#ex-new [data-tile="4"]').tap({ position: { x: 12, y: 12 } });
      const mbAlbOpened = await until(() => page.evaluate((a) => window.__opened.some((x) => x.u === a), MB_ALB), 2000);
      if (mbAlbOpened && await page.evaluate(() => location.pathname === '/search')) {
        await page.locator('#ex-new [data-tile="5"]').tap({ position: { x: 12, y: 12 } });
      }
      check(
        !!mbAlbOpened
          && !!(await until(() => page.evaluate((b) => window.__opened.some((x) => x.u === b), MB_ART), 2000))
          && await page.evaluate(() => location.pathname === '/search')
          && !state.hits.some((h) => /^\/item\/(album|artist)\/mb-/.test(h.v)),
        `${label} #ex-new MusicBrainz album and artist tiles open externally even when library is offered`,
      );
      if (!await page.evaluate(() => location.pathname === '/search')) await fx.go(page, '/search');
      await page.waitForSelector('#ex-new [data-tile="6"]');
      await page.locator('#ex-new [data-tile="6"]').tap({ position: { x: 12, y: 12 } });
      check(!!(await until(() => page.evaluate(() => location.pathname === '/album/mb-0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d08'))), `${label} #ex-new in_library MusicBrainz album tile opens its album page here`);
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-new [data-tile="0"]');
      if (label === '360-phone-mode') await page.screenshot({ path: path.join(SHOTS, 'phone-mode-discover-play-360.png') });

      // 2e. Tapping shared collection tile in mode: 'phone' opens /shared/<user>/<id>, and pasting link in #search opens it too
      await page.locator('#ex-new [data-tile="0"]').tap();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} #ex-new tile tap: opens /shared/${PK}/${SH} in mode: phone`,
      );

      await fx.go(page, '/home');
      await page.waitForSelector('#search');
      await page.locator('#search').fill(POST_URI);
      await page.locator('#search').press('Enter');
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} #search paste: opens /shared/${PK}/${SH} in collections-capable mode: phone`,
      );

      // 2f. Bookmarks #favother in mode: 'phone' plays & opens shared collection and opens kind='other' https link
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="1"]');
      await checkPhoneFitsAndTargets(page, `${label} /favourites`, ['#favother [data-ditem="0"]', '#favother [data-dplay="0"]', '#favother [data-dmore="0"]']);
      await page.locator('#favother [data-dmore="0"]').tap();
      await page.waitForSelector('.popover.menu .pop-item');
      const phoneFavMenu = await page.locator('.popover.menu .pop-item').allInnerTexts();
      check(
        phoneFavMenu.some((t) => t.trim() === 'Open shared collection')
          && !phoneFavMenu.some((t) => /Details, tags and notes/.test(t)),
        `${label} #favother menu: omits broken Details, tags and notes in mode: phone (${phoneFavMenu.join(', ')})`,
      );
      await page.keyboard.press('Escape');
      await page.locator('.popover.menu').waitFor({ state: 'hidden' });
      await page.locator('#favother [data-dplay="1"]').tap();
      await until(() => page.evaluate(() => window.__opened.length > 0));
      const openedOther = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(
        openedOther.includes(POD_URL) && !state.hits.some((h) => h.v.startsWith('/item/other/')),
        `${label} #favother kind=other https Play: opens web URL without /item/other/ 400`,
      );
      await page.evaluate(() => { window.__opened = []; });
      await page.locator('#favother [data-ditem="1"]').tap({ position: { x: 12, y: 12 } });
      await until(() => page.evaluate(() => window.__opened.length > 0));
      const openedOtherRow = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(
        openedOtherRow.includes(POD_URL) && !state.hits.some((h) => h.v.startsWith('/item/other/')),
        `${label} #favother kind=other https row tap: opens web URL without /item/other/ 400`,
      );
      await page.evaluate(() => { window.__opened = []; });
      await page.locator('#favother [data-dmore="1"]').tap();
      await page.waitForSelector('.popover.menu .pop-item');
      const otherMenuLabels = await page.locator('.popover.menu .pop-item').allInnerTexts();
      check(
        !otherMenuLabels.some((t) => /Details, tags and notes/.test(t))
          && !otherMenuLabels.some((t) => /Play on example\.com/.test(t))
          && otherMenuLabels.some((t) => t.trim() === 'Open in example.com'),
        `${label} #favother kind=other menu: offers single Open in example.com without duplicate Play or Details in mode: phone (${otherMenuLabels.join(', ')})`,
      );
      await page.locator('.popover.menu .pop-item', { hasText: 'Open in example.com' }).click();
      await until(() => page.evaluate(() => window.__opened.length > 0));
      const openedFromMenu = await page.evaluate(() => window.__opened.map((x) => x.u));
      check(
        openedFromMenu.includes(POD_URL) && !state.hits.some((h) => h.v === '/discover/play'),
        `${label} #favother menu "Open in example.com": opens link cleanly instead of /discover/play`,
      );
      await nothingYet(page, label);
      await page.locator('#favother [data-dplay="0"]').tap();
      check(!!(await playedTrack(page, fx.track.title)), `${label} #favother Play: starts playback in mode: phone`);
      await page.locator('#favother [data-ditem="0"]').tap();
      await until(() => page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`));
      check(
        await page.evaluate((sh) => location.pathname.endsWith(sh) && /Dub Vibes/.test(document.querySelector('h1')?.textContent || ''), `/shared/${PK}/${SH}`),
        `${label} #favother row tap: opens /shared/${PK}/${SH} in mode: phone`,
      );

      // 2g. Superseded shared collection fetch does not toast or steal playback after newer Play
      await fx.go(page, '/search');
      await page.waitForSelector('#ex-new [data-tile="1"]');
      await nothingYet(page, label);
      let letSlow; const slowHeld = new Promise((res) => { letSlow = res; }); let slowAsked = false;
      const slowRoute = new RegExp(`/v1/shared/${PK}/playlists/${SH_EMPTY}$`);
      await page.route(slowRoute, async (route) => {
        slowAsked = true; await slowHeld;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(emptySharedBody) }).catch(() => {});
      });
      await page.locator('#ex-new [data-tileplay="1"]').tap();
      check(!!(await until(async () => slowAsked)), `${label} superseded shared collection Play: the first Play asks for its collection`);
      // (attach before the second Play so an early abort of the first read is never missed on slow runs)
      const reached = (e) => page.waitForEvent(e, { predicate: (q) => slowRoute.test(q.url()), timeout: 20000 }).then(() => true, () => false);
      const over = Promise.race([reached('requestfinished'), reached('requestfailed')]);
      await page.locator('#ex-new [data-tileplay="0"]').tap();
      check(!!(await playedTrack(page, fx.track.title)), `${label} superseded shared collection Play: newer Play starts playback`);
      // (the late answer has reached the page, or its request was ended, and what it starts has run)
      letSlow();
      check(await over, `${label} superseded shared collection Play: its late answer reached the page`);
      await page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 100)), 100); }));
      const staleToast = await page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Nothing in “Empty Shared” plays here/.test(t.textContent || '')));
      check(!staleToast, `${label} superseded shared collection Play: late empty response does not show stale toast`);
      await page.unroute(slowRoute);

      const finalBad = state.hits.filter((h) => /^\/item\/(playlist|podcast|other|concert)\//.test(h.v) || h.v === '/discover/play');
      check(!finalBad.length, `${label}: zero /item/playlist, /item/podcast, /item/other, /item/concert, or /discover/play requests sent`);
      check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // 3. A phone without a node as it is today (CAPABILITIES in crates/pm-offline/src/phone/mod.rs): no collections, no
    // /discover/describe, so every bookmark is only its link.
    // A TIDAL or Qobuz song/album/artist link (including with query params or Qobuz /interpreter/<slug>/<id>)
    // keeps its own page and plays from it; non-ID sub-pages and non-TIDAL/Qobuz links (Spotify/YouTube) open externally
    {
      const label = '360-phone-alone'; const SONG = 'https://tidal.com/track/12345'; const ALBUM = 'https://tidal.com/album/98765'; const QOBUZ_ALB = 'https://open.qobuz.com/album/abc123def';
      const TIDAL_Q = 'https://tidal.com/track/12345?u=1';
      const QOBUZ_TRACK_Q = 'https://open.qobuz.com/track/55?si=1';
      const QOBUZ_INT = 'https://www.qobuz.com/gb-en/interpreter/daft-punk/12345';
      const QOBUZ_SUB = 'https://www.qobuz.com/gb-en/interpreter/daft-punk/download-streaming-albums';
      const SPOTIFY_Q = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=share123';
      const YT_Q = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s';
      const SPOTIFY = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC';
      const uId = (u) => 'u-' + Buffer.from(u).toString('base64url');
      const links = { body: { uris: [SONG, POD_URL, POST_URI, ALBUM, QOBUZ_ALB, TIDAL_Q, QOBUZ_TRACK_Q, QOBUZ_INT, QOBUZ_SUB, SPOTIFY_Q, YT_Q, SPOTIFY], tracks: [], albums: [], artists: [], other: [SONG, POD_URL, POST_URI, ALBUM, QOBUZ_ALB, TIDAL_Q, QOBUZ_TRACK_Q, QOBUZ_INT, QOBUZ_SUB, SPOTIFY_Q, YT_Q, SPOTIFY] } };
      const qobuzId = uId(QOBUZ_ALB);
      // (what the share added is not in the address, and the store's page of an artist is the artist's own)
      const tidalQId = 'tidal-12345';
      const qobuzTrackQId = uId('https://open.qobuz.com/track/55');
      const qobuzIntId = uId('https://open.qobuz.com/artist/12345');
      const { context, page, state } = await fx.create(browser, 360, {
        mobile: true, touch: true,
        fixtures: {
          '/info': { body: { name: 'Fixture phone', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'service-downloads'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } },
          '/bookmarks': links, '/favourites': links,
          '/item/song/tidal-12345': { body: { ...fx.itemPage('song', 'lib-1', [fx.track]), id: 'tidal-12345' } },
          '/item/album/tidal-98765': { body: { ...fx.itemPage('album', 'lib-7', [fx.track]), id: 'tidal-98765' } },
          [`/item/album/${qobuzId}`]: { body: { ...fx.itemPage('album', 'lib-7', [fx.track]), id: qobuzId } },
          [`/item/song/${qobuzTrackQId}`]: { body: { ...fx.itemPage('song', 'lib-1', [fx.track]), id: qobuzTrackQId } },
          [`/item/artist/${qobuzIntId}`]: { body: { ...fx.itemPage('artist', 'lib-11', [fx.track]), id: qobuzIntId } },
        },
      });
      await startEmpty(context);
      await context.route('**/v1/discover/describe', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'This needs an Odeion node' }) }));
      await page.addInitScript(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }; });
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="11"]');
      await nothingYet(page, label);
      await page.locator('#favother [data-dplay="0"]').tap();
      check(!!(await playedTrack(page, fx.track.title)) && state.hits.some((h) => h.v === '/item/song/tidal-12345'), `${label} Play on a bookmarked TIDAL song plays it from its page`);
      await page.locator('#favother [data-dmore="0"]').tap();
      await page.waitForSelector('.popover.menu .pop-item');
      const items = await page.locator('.popover.menu .pop-item').allInnerTexts();
      check(items.some((t) => t.trim() === 'Details, tags and notes'), `${label} its menu keeps Details, tags and notes (${items.join(', ')})`);
      await page.keyboard.press('Escape');
      await page.locator('.popover.menu').waitFor({ state: 'hidden' });
      const kindOfRow = (idx) => page.evaluate((k) => { const row = document.querySelector(`#favother [data-ditem="${k}"]`); const el = row && row.querySelector('.subkind'); return !row ? 'no row' : el ? el.innerText : ''; }, idx);
      check(/song/i.test(await kindOfRow(5)) && /song/i.test(await kindOfRow(6)) && /artist/i.test(await kindOfRow(7)) && (await kindOfRow(8)) === '' && (await kindOfRow(9)) === '' && (await kindOfRow(10)) === '' && (await kindOfRow(11)) === '', `${label} TIDAL/Qobuz links keep their music kind while sub-pages and Spotify/YouTube stay webOnly (${await kindOfRow(5)}, ${await kindOfRow(6)}, ${await kindOfRow(7)}, ${JSON.stringify(await kindOfRow(8))}, ${JSON.stringify(await kindOfRow(9))}, ${JSON.stringify(await kindOfRow(10))})`);
      await page.locator('#favother [data-dmore="7"]').tap();
      await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
      const intMenu = (await page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts()).map((t) => t.trim());
      // (its music kind is checked above, by the row's kind; phone mode has no Copy link to its own pages)
      check(intMenu.includes('Details, tags and notes') && !intMenu.includes('Copy link'), `${label} Qobuz /interpreter/ menu keeps Details, tags and notes, with no Copy link to this phone's page (${intMenu.join(' · ')})`);
      await page.keyboard.press('Escape'); await page.waitForSelector('.popover.menu', { state: 'hidden' });
      await page.locator('#favother [data-ditem="1"] .name').tap();
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), POD_URL))), `${label} another link opens its site`);
      await page.locator('#favother [data-ditem="8"] .name').tap();
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), QOBUZ_SUB))), `${label} Qobuz /interpreter/ sub-page without numeric ID opens its site`);
      await page.locator('#favother [data-ditem="9"] .name').tap();
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), SPOTIFY_Q))), `${label} Spotify ?si= link opens externally without a node`);
      await page.locator('#favother [data-ditem="10"] .name').tap();
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), YT_Q))), `${label} YouTube &t= link opens externally without a node`);
      await page.locator('#favother [data-ditem="11"] .name').tap();
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), SPOTIFY))) && await page.evaluate(() => location.pathname === '/favourites'), `${label} a Spotify link without extras opens its site too, not a page this phone can't read (${await page.evaluate(() => location.pathname)})`);
      await page.locator('#favother [data-ditem="2"] .name').tap();
      check(!!(await until(() => page.evaluate(() => /Nothing to open here/.test(document.querySelector('#toast').textContent)))) && await page.evaluate(() => location.pathname === '/favourites'), `${label} a collection's link, which this phone can't open, says so`);
      // (it has no /discover/play, so an album's ⋯ offers nothing that would only fail)
      await page.locator('#favother [data-dmore="3"]').tap();
      await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
      const albumMenu = (await page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts()).map((t) => t.trim());
      check(albumMenu.includes('Details, tags and notes') && !albumMenu.some((t) => /^(Play next|Add to queue)$/.test(t)), `${label} a bookmarked album's ⋯ has no Play next or Add to queue (${albumMenu.join(' · ')})`);
      await page.keyboard.press('Escape'); await page.waitForSelector('.popover.menu', { state: 'hidden' });
      await page.locator('#favother [data-ditem="3"] .name').tap();
      check(!!(await until(() => page.evaluate(() => location.pathname === '/album/tidal-98765'))), `${label} a bookmarked TIDAL album opens its album page here (${await page.evaluate(() => location.pathname)})`);
      check((await page.evaluate(() => window.__opened)).length === 5, `${label} and no site beside POD_URL, QOBUZ_SUB, SPOTIFY_Q, YT_Q, SPOTIFY (${await page.evaluate(() => window.__opened.join(', '))})`);
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="4"]');
      await page.locator('#favother [data-ditem="4"] .name').tap();
      check(!!(await until(() => page.evaluate((id) => location.pathname === `/album/${id}`, qobuzId))), `${label} a bookmarked Qobuz album opens its album page here (${await page.evaluate(() => location.pathname)})`);
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="5"]');
      await page.locator('#favother [data-ditem="5"] .name').tap();
      check(!!(await until(() => page.evaluate((id) => location.pathname === `/song/${id}`, tidalQId))), `${label} TIDAL ?u=1 link opens its song page here (${await page.evaluate(() => location.pathname)})`);
      check((await page.evaluate(() => window.__opened)).length === 0, `${label} and opening TIDAL ?u=1 link opens no site`);
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="6"]');
      await page.locator('#favother [data-ditem="6"] .name').tap();
      check(!!(await until(() => page.evaluate((id) => location.pathname === `/song/${id}`, qobuzTrackQId))), `${label} Qobuz ?si=1 link opens its song page here (${await page.evaluate(() => location.pathname)})`);
      check((await page.evaluate(() => window.__opened)).length === 0, `${label} and opening Qobuz ?si=1 link opens no site`);
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="7"]');
      await page.locator('#favother [data-ditem="7"] .name').tap();
      check(!!(await until(() => page.evaluate((id) => location.pathname === `/artist/${id}`, qobuzIntId))), `${label} Qobuz /interpreter/ link opens its artist page here (${await page.evaluate(() => location.pathname)})`);
      check((await page.evaluate(() => window.__opened)).length === 0, `${label} and opening Qobuz /interpreter/ link opens no site`);
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="0"]');
      await page.locator('#favother [data-ditem="0"] .name').tap();
      check(!!(await until(() => page.evaluate(() => location.pathname === '/song/tidal-12345'))), `${label} a bookmarked TIDAL song opens its page here (${await page.evaluate(() => location.pathname)})`);
      check((await page.evaluate(() => window.__opened)).length === 0, `${label} and opening the song opens no site beside it`);
      // Pasting Spotify or YouTube links into Search on a phone without a node opens the site once on submit instead of a 404 item page or double-opening from debounce
      await fx.go(page, '/favourites');
      await page.evaluate(() => { window.__opened = []; });
      await page.locator('#search').fill(SPOTIFY_Q);
      await page.waitForTimeout(350);
      check((await page.evaluate(() => window.__opened.length)) === 0, `${label} pasting Spotify link does not auto-open before Enter`);
      await page.locator('#search').press('Enter');
      await page.locator('#search').fill(YT_Q);
      await page.locator('#search').press('Enter');
      const searchOpened = await until(() => page.evaluate(([s, y]) => window.__opened.filter((u) => u === s).length === 1 && window.__opened.filter((u) => u === y).length === 1, [SPOTIFY_Q, YT_Q]));
      check(!!searchOpened && await page.evaluate(() => location.pathname === '/favourites'), `${label} pasting Spotify/YouTube link in Search opens site once externally without navigating to a broken item page (${await page.evaluate(() => location.pathname)})`);
      // Pasting links into Search on a phone without a node: Spotify/YouTube/external/MB-artist links
      // open their site instead of failing on /song/..., while TIDAL, Qobuz, and MB recording links
      // still open their item pages here, and #search clears after opening an external site.
      await fx.go(page, '/favourites');
      await page.waitForSelector('#search');
      const SPOTIFY_PL = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M';
      const MB_ARTIST = 'https://musicbrainz.org/artist/8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11';
      const MB_SONG = fx.SONG;
      await page.locator('#search').fill(SPOTIFY);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), SPOTIFY))) && await page.evaluate(() => location.pathname === '/favourites' && document.querySelector('#search').value === ''), `${label} pasting Spotify link in Search opens its site and clears the box (${await page.evaluate(() => location.pathname)})`);
      await page.locator('[data-bnav="search"]').tap();
      check(!!(await until(() => page.evaluate(() => location.pathname === '/search' && location.search === ''))), `${label} tapping Discover afterwards opens empty Search instead of searching the URL (${await page.evaluate(() => location.pathname + location.search)})`);
      await fx.go(page, '/favourites');
      await page.waitForSelector('#search');
      await page.locator('#search').fill(SPOTIFY_PL);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), SPOTIFY_PL))) && await page.evaluate(() => location.pathname === '/favourites'), `${label} pasting Spotify playlist link in Search opens its site (${await page.evaluate(() => location.pathname)})`);
      // (typing or pasting alone opens nothing: the app waits 250 ms after the last letter, so look after a timer set later)
      const typedOnly = async (u) => { const n = await page.evaluate(() => window.__opened.length); await page.locator('#search').fill(u); await page.evaluate(() => new Promise((res) => setTimeout(res, 400))); return (await page.evaluate(() => window.__opened.length)) === n && await page.evaluate((x) => location.pathname === '/favourites' && document.querySelector('#search').value === x, u); };
      check(await typedOnly(MB_ARTIST), `${label} a MusicBrainz artist link in Search opens nothing before Enter`);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate((u) => window.__opened.includes(u), MB_ARTIST))) && await page.evaluate(() => location.pathname === '/favourites'), `${label} pasting MusicBrainz artist link in Search opens its site (${await page.evaluate(() => location.pathname)})`);
      check(await typedOnly(POD_URL), `${label} any other site's link in Search opens nothing before Enter`);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate((u) => window.__opened.filter((x) => x === u).length === 1, POD_URL))) && await page.evaluate(() => location.pathname === '/favourites' && document.querySelector('#search').value === ''), `${label} any other site's link opens there once on Enter (${await page.evaluate(() => location.pathname + ' ' + window.__opened.length)})`);
      await page.screenshot({ path: path.join(SHOTS, 'phone-alone-search-paste.png') });
      // Over a search on screen: its words come back into the box, the results stay its own
      await fx.go(page, '/search?q=dub');
      await until(() => page.evaluate(() => location.pathname === '/search' && document.querySelector('#search').value === 'dub'));
      await page.locator('#search').fill(SPOTIFY);
      await page.locator('#search').press('Enter');
      const over = await until(() => page.evaluate((u) => (window.__opened.includes(u) ? { q: new URLSearchParams(location.search).get('q'), box: document.querySelector('#search').value } : null), SPOTIFY));
      check(!!over && over.q === 'dub' && over.box === 'dub', `${label} a link opened over a search leaves that search and its words (${JSON.stringify(over)})`);
      // Such a link in the address (a reload): it stays in the field, no search for its text, nothing opens by itself
      await page.evaluate(() => { window.__opened = []; });
      await fx.go(page, `/search?q=${encodeURIComponent(SPOTIFY_Q)}`);
      const again = await until(() => page.evaluate((q) => (location.pathname === '/search' && !location.search && document.querySelector('#search').value === q ? true : null), SPOTIFY_Q));
      check(!!again && await page.evaluate(() => (window.__opened || []).length) === 0, `${label} a Spotify link in Search's address stays in the field, without a search for its text (${await page.evaluate(() => location.pathname + location.search)})`);
      await page.locator('#search').fill(MB_SONG);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate(() => location.pathname === '/song/mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69'))) && (await page.evaluate(() => window.__opened)).length === 0, `${label} pasting MusicBrainz recording link in Search still opens its song page here (${await page.evaluate(() => location.pathname)})`);
      await page.waitForSelector('[data-gone]', { timeout: 8000 }).catch(() => null);
      const mbMissing = await page.evaluate((u) => {
        const g = document.querySelector('[data-gone]');
        const a = g && g.querySelector(`a.btn[href="${u}"]`);
        const r = a && a.getBoundingClientRect();
        return {
          text: g ? g.textContent.trim() : '',
          retry: !!document.querySelector('[data-retry]'),
          link: !!a,
          h: r ? Math.round(r.height * 10) / 10 : 0,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      }, MB_SONG);
      check(/My songs on this phone/.test(mbMissing.text) && !mbMissing.retry && mbMissing.link && mbMissing.h >= 44 && mbMissing.overflow <= 0, `${label} missing MusicBrainz song notice offers Open on MusicBrainz without Try again (${JSON.stringify(mbMissing)})`);
      await page.screenshot({ path: path.join(SHOTS, 'phone-alone-mb-missing-360.png') });
      const ISRC_SONG = 'https://musicbrainz.org/isrc/GBUM71029604';
      await page.locator('#search').fill(ISRC_SONG);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate(() => location.pathname === '/song/isrc-GBUM71029604'))) && (await page.evaluate(() => window.__opened)).length === 0, `${label} pasting ISRC link in Search opens its song page here (${await page.evaluate(() => location.pathname)})`);
      await page.waitForSelector('[data-gone]', { timeout: 8000 }).catch(() => null);
      const isrcMissing = await page.evaluate((u) => {
        const g = document.querySelector('[data-gone]');
        const a = g && g.querySelector(`a.btn[href="${u}"]`);
        return { text: g ? g.textContent.trim() : '', retry: !!document.querySelector('[data-retry]'), link: !!a };
      }, ISRC_SONG);
      check(/My songs on this phone/.test(isrcMissing.text) && !isrcMissing.retry && isrcMissing.link, `${label} missing ISRC song notice offers Open on MusicBrainz without Try again (${JSON.stringify(isrcMissing)})`);
      await page.locator('#search').fill(TIDAL_Q);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate((id) => location.pathname === `/song/${id}`, tidalQId))) && (await page.evaluate(() => window.__opened)).length === 0, `${label} pasting TIDAL ?u=1 in Search still opens its song page here (${await page.evaluate(() => location.pathname)})`);
      await page.locator('#search').fill(QOBUZ_INT);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate((id) => location.pathname === `/artist/${id}`, qobuzIntId))) && (await page.evaluate((id) => location.pathname === `/artist/${id}` && window.__opened.length === 0, qobuzIntId)), `${label} pasting Qobuz /interpreter/ in Search still opens its artist page here (${await page.evaluate(() => location.pathname)})`);
      check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }

    // 4. Connected node returning 200 /discover/describe with kind='other' still recovers query/interpreter kinds,
    // and pasting Qobuz /interpreter/ into Search opens /artist/ rather than /song/
    {
      const label = '360-describe-200-and-search-paste';
      const SPOTIFY_Q = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=share123';
      const YT_Q = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s';
      const QOBUZ_INT = 'https://www.qobuz.com/gb-en/interpreter/daft-punk/12345';
      const qobuzIntId = 'u-' + Buffer.from('https://open.qobuz.com/artist/12345').toString('base64url');
      const ALBUM_Q = 'https://tidal.com/album/98765?u=1';
      const { context, page, state } = await fx.create(browser, 360, {
        mobile: true, touch: true,
        fixtures: {
          '/favourites': { body: { tracks: [], albums: [], artists: [], other: [SPOTIFY_Q, YT_Q, QOBUZ_INT, ALBUM_Q] } },
          '/discover/describe': {
            body: [
              { uri: SPOTIFY_Q, page: SPOTIFY_Q, title: null, site: null, kind: 'other', also_on: [] },
              { uri: YT_Q, page: YT_Q, title: null, site: null, kind: 'other', also_on: [] },
              { uri: QOBUZ_INT, page: QOBUZ_INT, title: null, site: null, kind: 'other', also_on: [] },
              { uri: ALBUM_Q, page: ALBUM_Q, title: null, site: null, kind: 'other', also_on: [] },
            ],
          },
          [`/item/artist/${qobuzIntId}`]: { body: { ...fx.itemPage('artist', 'lib-11', [fx.track]), id: qobuzIntId } },
        },
      });
      await startEmpty(context);
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favother [data-ditem="2"] .subkind');
      const k0 = await page.locator('#favother [data-ditem="0"] .subkind').innerText().catch(() => '');
      const k1 = await page.locator('#favother [data-ditem="1"] .subkind').innerText().catch(() => '');
      const k2 = await page.locator('#favother [data-ditem="2"] .subkind').innerText().catch(() => '');
      check(/song/i.test(k0) && /song/i.test(k1) && /artist/i.test(k2), `${label} 200 describe kind=other falls back to music kinds (${k0}, ${k1}, ${k2})`);

      await page.locator('#search').fill(QOBUZ_INT);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate((id) => location.pathname === `/artist/${id}`, qobuzIntId))), `${label} pasting Qobuz /interpreter/ in Search opens /artist/ (${await page.evaluate(() => location.pathname)})`);
      await page.locator('#search').fill(SPOTIFY_Q);
      await page.locator('#search').press('Enter');
      check(!!(await until(() => page.evaluate(() => location.pathname === '/song/spotify-4uLU6hMCjMI75M1A2tKUQC'))), `${label} a pasted link's ?si= is not in the address (${await page.evaluate(() => location.pathname + location.search)})`);
      await fx.go(page, '/favourites');
      await page.locator('#favother [data-ditem="3"] .name').tap();
      check(!!(await until(() => page.evaluate(() => location.pathname === '/album/tidal-98765'))), `${label} an album's shared link opens the album (${await page.evaluate(() => location.pathname)})`);
      check(!state.errors.length, `${label}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
