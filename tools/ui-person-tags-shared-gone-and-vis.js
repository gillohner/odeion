// Person › Tags they use & Discover › Tags to explore tag normalization, shared collection
// 404/422 retry Back focus, and collection visibility summary/homeCache sync.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-person-tags-shared-gone-and-vis.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const shots = path.resolve(process.argv[3] || '/tmp/person-tags-shared-gone-and-vis-shots');
fs.mkdirSync(shots, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  if (ok) { passed++; console.log(`ok   ${what}`); }
  else { failed++; console.log(`FAIL ${what}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await sleep(40);
  }
};
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const PK1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const PK2 = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const PK_EMPTY = 'ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u';
const SH_GONE = '0035WKVKQDHSP';
const SH_NONE = '0035WKVKQDHSN';

const runViewport = async (browser, w, mobile) => {
  const at = `${w}${mobile ? '-phone' : ''}`;
  let personCalls = 0;
  let sharedErrMode = 'down';
  let sharedGate = null;
  let visPublic = false;
  let homeYoursCalls = 0;
  let playlistsGets = 0;
  let plHold = false;
  let releasePl = null;
  let discoverTagsMode = 'normal';
  let discoverEmptyServed = false;

  const colSummary = () => ({
    id: 'c1',
    name: 'Music and notes',
    items: 2,
    tracks_only: true,
    visibility: visPublic ? 'public' : 'private',
    synced: true,
  });

  const { page, context, state } = await fx.create(browser, w, {
    mobile,
    role: 'owner',
    collections: [colSummary()],
    fixtures: {
      '/pubky': { body: { user: PK1, sync: { running: false } } },
      '/discover/explore/tags': {
        body: {
          section: 'tags',
          tags: [['Ambient', 2], ['ambient', 5], ['#chill', 3], [' CHILL ', 1], ['#', 4], ['  ', 2]],
          items: [],
        },
      },
      '/home/tag': {
        body: { tag: 'ambient', tags: [], items: [{ uri: fx.SONG, kind: 'track', title: fx.track.title, artist: 'Sefa', track_id: 1 }] },
      },
      [`/shared/${PK2}/playlists`]: { body: [] },
      [`/shared/${PK_EMPTY}/playlists`]: { body: [] },
    },
  });

  try {
    await page.route(/\/v1\/discover\/explore\/tags(?:\?.*)?$/, async (r) => {
      if (discoverTagsMode === 'empty') {
        discoverEmptyServed = true;
        return json(r, { section: 'tags', tags: [['#', 4], ['  ', 2]], items: [] });
      }
      return r.fallback();
    });

    await page.route(/\/v1\/playlists$/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      playlistsGets++;
      const snap = colSummary();
      if (plHold) {
        plHold = false;
        await new Promise((res) => { releasePl = res; });
      }
      return json(r, [snap]);
    });

    await page.route(/\/v1\/playlists\/c1$/, async (r) => {
      if (r.request().method() !== 'GET') return r.continue();
      const s = colSummary();
      return json(r, { ...fx.detail, summary: s, playlist: { ...fx.detail.playlist, visibility: s.visibility, synced: s.synced } });
    });

    await page.route(/\/v1\/playlists\/c1\/visibility$/, async (r) => {
      const body = JSON.parse(r.request().postData() || '{}');
      visPublic = !!body.public;
      return json(r, { summary: colSummary() });
    });

    await page.route(/\/v1\/home\/yours(?:\?.*)?$/, async (r) => {
      homeYoursCalls++;
      return json(r, {
        id: 'yours',
        title: 'Yours on Pubky',
        items: [{ uri: fx.SONG, kind: 'track', title: fx.track.title, artist: 'Sefa', track_id: 1 }],
      });
    });

    await page.route(/\/v1\/profiles\/[^/]+$/, async (r) => {
      const id = new URL(r.request().url()).pathname.split('/').pop();
      if (id === PK_EMPTY) {
        return json(r, {
          id,
          name: 'Empty Tags',
          known: true,
          following: false,
          follow_known: true,
          tags: [['#', 2], ['   ', 1]],
          tagged: [],
        });
      }
      personCalls++;
      if (personCalls === 1) {
        return json(r, {
          id,
          name: 'Bob',
          known: true,
          following: false,
          follow_known: true,
          tags: [['Ambient', 2], ['ambient', 4], ['#Techno', 1]],
          tagged: [],
          tagged_error: 'Pubky did not answer.',
        });
      }
      return json(r, {
        id,
        name: 'Bob',
        known: true,
        following: false,
        follow_known: true,
        tags: [['Ambient', 2], ['ambient', 4], ['#Techno', 1], ['techno', 3], ['#', 1]],
        tagged: [],
      });
    });

    await page.route(new RegExp(`/v1/shared/${PK2}/playlists/(${SH_GONE}|${SH_NONE})$`), async (r) => {
      const id = new URL(r.request().url()).pathname.split('/').pop();
      if (sharedGate) await sharedGate;
      if (sharedErrMode === 'down') return json(r, { error: 'their homeserver did not answer' }, 502);
      if (id === SH_GONE) return json(r, { error: 'no shared playlist with that id' }, 404);
      return json(r, { error: 'not a collection' }, 422);
    });

    // 1. Discover › Tags to explore deduplicates & normalizes tags
    await fx.go(page, '/discover');
    const discChips = page.locator('#main .chips [data-tag-open]');
    await discChips.first().waitFor({ timeout: 10000 });
    const discInfo = await discChips.evaluateAll((els) => els.map((e) => ({
      open: e.dataset.tagOpen,
      label: e.querySelector('.ptag-l')?.textContent?.trim(),
      count: e.querySelector('.ptag-n')?.textContent?.trim(),
    })));
    check(
      discInfo.length === 2
      && discInfo[0].open === 'ambient' && discInfo[0].label === 'ambient' && discInfo[0].count === '5'
      && discInfo[1].open === 'chill' && discInfo[1].label === 'chill' && discInfo[1].count === '3',
      `${at}: Discover Tags to explore normalizes & deduplicates (${JSON.stringify(discInfo)})`,
    );
    if (w === 1280 || w === 360) await page.screenshot({ path: path.join(shots, `discover-tags-${w}.png`) });
    await discChips.first().click();
    check(!!await until(() => page.evaluate(() => location.pathname === '/tag/ambient')), `${at}: Discover normalized chip opens /tag/ambient`);

    // 2. Person › Tags they use normalizes & deduplicates on initial render and after #ptagretry
    await fx.go(page, `/person/${PK2}`);
    await page.locator('#ptags [data-ptag]').first().waitFor({ timeout: 10000 });
    const ptagsBefore = await page.locator('#ptags [data-ptag]').evaluateAll((els) => els.map((e) => ({
      tag: e.dataset.ptag,
      label: e.querySelector('.ptag-l')?.textContent?.trim(),
      count: e.querySelector('.ptag-n')?.textContent?.trim(),
    })));
    check(
      ptagsBefore.length === 2
      && ptagsBefore[0].tag === 'ambient' && ptagsBefore[0].count === '4'
      && ptagsBefore[1].tag === 'techno' && ptagsBefore[1].count === '1',
      `${at}: Person #ptags deduplicates initial tags (${JSON.stringify(ptagsBefore)})`,
    );
    await page.locator('#ptagretry').click();
    await until(() => page.locator('#ptags [data-ptag]').evaluateAll((els) => els.some((e) => e.dataset.ptag === 'techno' && e.querySelector('.ptag-n')?.textContent?.trim() === '3')));
    const ptagsAfter = await page.locator('#ptags [data-ptag]').evaluateAll((els) => els.map((e) => ({
      tag: e.dataset.ptag,
      label: e.querySelector('.ptag-l')?.textContent?.trim(),
      count: e.querySelector('.ptag-n')?.textContent?.trim(),
    })));
    check(
      ptagsAfter.length === 2
      && ptagsAfter[0].tag === 'ambient' && ptagsAfter[0].count === '4'
      && ptagsAfter[1].tag === 'techno' && ptagsAfter[1].count === '3',
      `${at}: Person #ptags deduplicates after #ptagretry (${JSON.stringify(ptagsAfter)})`,
    );
    if (w === 1280 || w === 360) await page.screenshot({ path: path.join(shots, `person-tags-${w}.png`) });
    await page.locator('#ptags [data-ptag="techno"]').first().click();
    check(!!await until(() => page.evaluate(() => location.pathname === '/tag/techno')), `${at}: Person normalized chip opens /tag/techno`);

    // Person whose tags are all empty after cleanTag hides #ptags
    await fx.go(page, `/person/${PK_EMPTY}`);
    await page.locator('#main .hero.person h1', { hasText: 'Empty Tags' }).waitFor({ timeout: 10000 });
    check(await page.locator('#ptags').isHidden() && await page.locator('#pnothing').isVisible(), `${at}: Person with only empty-after-cleanTag tags hides #ptags and shows #pnothing`);

    // 3. Shared collection 404 & 422 retry focuses Back button (and does not steal focus if user acted)
    for (const [id, label] of [[SH_GONE, '404'], [SH_NONE, '422']]) {
      sharedErrMode = 'down';
      await fx.go(page, `/shared/${PK2}/${id}`);
      await page.locator('#main [data-failed] [data-retry]').waitFor({ timeout: 10000 });
      sharedErrMode = 'gone';
      await page.focus('#main [data-failed] [data-retry]');
      await page.keyboard.press('Enter');
      await page.locator('#main [data-gone]').waitFor({ timeout: 10000 });
      await sleep(100);
      const activeInfo = await page.evaluate(() => {
        const a = document.activeElement;
        const b = document.querySelector('#main [data-back]');
        return { isBack: !!b && a === b, id: a ? a.id : null, tag: a ? a.tagName : null };
      });
      check(activeInfo.isBack, `${at}: Shared ${label} retry moves keyboard focus to [data-back] (got ${JSON.stringify(activeInfo)})`);
    }
    if (w === 1280 || w === 360) await page.screenshot({ path: path.join(shots, `shared-gone-focus-${w}.png`) });

    // User clicking search while shared retry is in flight does not have focus stolen to [data-back]
    sharedErrMode = 'down';
    await fx.go(page, `/shared/${PK2}/${SH_GONE}`);
    await page.locator('#main [data-failed] [data-retry]').waitFor({ timeout: 10000 });
    let releaseShared;
    sharedGate = new Promise((res) => { releaseShared = res; });
    sharedErrMode = 'gone';
    await page.focus('#main [data-failed] [data-retry]');
    await page.keyboard.press('Enter');
    await sleep(60);
    if (!mobile) {
      await page.click('#search');
      const onSearch = await page.evaluate(() => document.activeElement?.id === 'search');
      releaseShared();
      sharedGate = null;
      await page.locator('#main [data-gone]').waitFor({ timeout: 10000 });
      await sleep(100);
      const stillOnSearch = await page.evaluate(() => document.activeElement?.id === 'search');
      check(onSearch && stillOnSearch, `${at}: Shared 404 retry does not steal focus from #search`);
    } else {
      await page.click('#bottomnav button[data-bnav="search"]');
      releaseShared();
      sharedGate = null;
      await sleep(150);
      const onSearchView = await page.evaluate(() => location.pathname === '/search');
      check(onSearchView, `${at}: Navigating away during shared retry cancels stale focus`);
    }

    // 4. Collection visibility toggle keeps state.playlists and homeCache in sync
    await fx.go(page, '/');
    await until(() => homeYoursCalls >= 1 && playlistsGets >= 1);
    const yoursBefore = homeYoursCalls;
    await page.click(mobile ? '#bottomnav button[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
    await page.locator('#pllist [data-pl="c1"]').waitFor({ timeout: 10000 });
    await page.click('#pllist [data-pl="c1"] .t');
    await page.locator('#plshare').waitFor({ timeout: 10000 });
    check((await page.locator('#plshare').getAttribute('aria-pressed')) === 'false', `${at}: Collection opens private`);

    // Start an in-flight GET /v1/playlists before toggling, then go back to c1 and toggle visibility
    plHold = true;
    await page.click(mobile ? '#bottomnav button[data-bnav="home"]' : '.nav-item[data-view="home"]');
    await until(() => typeof releasePl === 'function', 4000);
    await page.goBack();
    await page.locator('#plshare[aria-pressed="false"]').waitFor({ timeout: 10000 });
    await page.click('#plshare');
    await page.locator('dialog[open] button.primary').click();
    await page.locator('#plshare[aria-pressed="true"]').waitFor({ timeout: 10000 });
    // Releasing the stale private GET /v1/playlists must trigger a re-fetch because editPlaylists bumped playlistsChanged
    const getsBeforeRelease = playlistsGets;
    const rel = releasePl;
    releasePl = null;
    if (rel) rel();
    const refetchedPlaylists = await until(() => playlistsGets > getsBeforeRelease, 4000);
    check(!!refetchedPlaylists, `${at}: Stale in-flight GET /v1/playlists triggers re-fetch via editPlaylists (${getsBeforeRelease} -> ${playlistsGets})`);

    // Home must re-fetch Yours on Pubky (homeCache.clear() ran)
    const yoursMid = homeYoursCalls;
    await page.click(mobile ? '#bottomnav button[data-bnav="home"]' : '.nav-item[data-view="home"]');
    const refetchedHome = await until(() => homeYoursCalls > yoursMid, 4000);
    check(!!refetchedHome, `${at}: Visibility change clears homeCache so Home re-fetches Yours on Pubky (${yoursBefore} -> ${homeYoursCalls})`);
    // Returning to Collections shows Public pill
    await page.click(mobile ? '#bottomnav button[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
    await page.locator('#pllist [data-pl="c1"] .tile-pill').waitFor({ timeout: 10000 });
    const pillText = await page.locator('#pllist [data-pl="c1"] .tile-pill').textContent();
    check(pillText.trim() === 'Public', `${at}: Collections tile shows Public after visibility change (${pillText.trim()})`);

    // Switching back to private clears homeCache again; Discover with only '#'/blank tags removes #ex-tags
    discoverTagsMode = 'empty';
    await page.click('#pllist [data-pl="c1"] .t');
    await page.locator('#plshare[aria-pressed="true"]').waitFor({ timeout: 10000 });
    await page.click('#plshare');
    await page.locator('.menu button', { hasText: 'Make private' }).click();
    await page.locator('#plshare[aria-pressed="false"]').waitFor({ timeout: 10000 });
    await page.click(mobile ? '#bottomnav button[data-bnav="search"]' : '.nav-item[data-view="search"]');
    await until(() => discoverEmptyServed, 4000);
    const hiddenExTags = await until(async () => (await page.locator('#ex-tags').count()) === 0, 4000);
    check(!!hiddenExTags, `${at}: Discover with only empty-after-cleanTag tags removes #ex-tags`);

    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[1280, false], [768, false], [360, true]]) {
      await runViewport(browser, w, mobile);
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
