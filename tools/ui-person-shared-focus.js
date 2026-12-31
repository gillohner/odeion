// Person, shared collection, and collection visibility focus/retry/stale-draw checks:
//   1. Person page (#pfollow): stays busy without disabling, keeps focus on failure and across
//      Follow/Unfollow redraws without skeleton flash or scroll jump, skips redraw when navigated
//      away in flight; Collections they share failure shows Try again (#pshretry, >= 44 px on phone)
//      preserving focus across failures/success/disconnects and opens loaded rows by keyboard;
//      failed in-place Follow redraw moves focus to Try again.
//   2. Shared collection (/shared/<user>/<id>): stickyHead Play appears on scroll, Save a copy
//      (#shcopy) doesn't hijack navigation if left in flight.
//   3. Collection visibility (#plshare <-> #plunshare): keyboard toggle keeps focus on the new
//      button (falling back to Try again on redraw failure), and leaves focus alone if user acted.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-person-shared-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || '/tmp/person-shared-focus-shots');
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(40); } };
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const PK1 = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const PK2 = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const PK3 = 'a'.repeat(52);
const SH1 = '0035WKVKQDHSP';
const SH2 = '0035WKVKQDHSR';
const SH_NOLINK = '0035WKVKQDHSN';
const SH_PLAYWAIT = '0035WKVKQDHST';

const makePerson = (id, name, following) => ({
  id,
  name,
  known: true,
  you: false,
  following,
  followed_by: false,
  followers: following ? 13 : 12,
  following_count: 5,
  bio: 'Listener of synth and classical.',
  profile_url: id === PK3 ? 'javascript:alert(1)' : `https://pubky.app/profile/${id}`,
  links: id === PK3 ? [{ title: 'Good', url: 'https://example.org/ok' }, { title: 'Bad', url: 'javascript:alert(1)' }, { title: 'Empty', url: '' }, { title: 'No scheme', url: 'example.org/me' }] : [],
  tags: [['ambient', 4], ['techno', 2]],
  tagged: Array.from({ length: 12 }, (_, k) => ({ kind: 'song', id: 'lib-1', title: `Tagged song ${k + 1}`, subtitle: 'Sefa' })),
});

const makeShared = (id, name, n = 20, opts = {}) => ({
  summary: { id, name, items: n, tracks_only: true, visibility: 'public', synced: true, link: opts.noLink ? null : `pubky://${PK1}/pub/social/v1/posts/${id}` },
  entries: Array.from({ length: n }, () => ({ kind: 'track', uri: fx.SONG })),
  play_from: {
    items: Array.from({ length: n }, (_, k) => ({
      index: k,
      uri: fx.SONG,
      title: `${fx.track.title} ${k + 1}`,
      artist: 'Sefa, Dr. Peacock',
      duration_ms: fx.track.duration_ms,
      track_id: opts.unplayable ? null : k + 1,
      plays_from: opts.unplayable ? null : { service: 'library', label: 'Your library' },
    })),
  },
});

const SIZES = [[1280, false], [1024, false], [768, false], [360, true]];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of SIZES) {
      const tag = `${w}${mobile ? '-phone' : ''}`;
      let following = false;
      let followGate = null;
      let followRefetchGate = null;
      let profileGate = null;
      let followStatus = 200;
      let profileStatus = 200;
      let followCalls = 0;
      let profileCalls = 0;
      let sharedStatus = 502;
      let sharedCalls = 0;
      let copyCalls = 0;
      let copyGate = null;
      let copySeen = null;
      let copyNextId = 'c1';
      let shPfGate = null;
      let shPfPlayable = false;
      let shPhoneMode = false;
      let plPublic = false;
      let plFail = false;
      let addedToCol = [];
      let shTagList = [];
      let shTagPutDone = false;
      let shTagPutGate = null;
      let shTagPutSeen = null;
      let shTagsRefreshGate = null;
      let shTagsRefreshSeen = null;
      let shTagsRefreshGate2 = null;
      let shTagsRefreshStatus = 200;
      let shTagsRefreshCount = 0;
      let shTagsStaleReq = null;
      let bmStatus = 200;
      let bmGate = null;
      let bmSeen = null;
      let bmWriteGate = null;
      let bmWriteSeen = null;
      let followingCols = [];
      let followingDone = null;
      let goneShared = false;
      let bmPosts = [];
      let zoneQueues = [];

      const { page, context, state } = await fx.create(browser, w, {
        mobile,
        collections: [fx.summary],
        fixtures: {
          '/pubky': { body: { user: PK2, sync: { running: false } } },
          '/smart': { body: [{ id: 's1', name: 'High energy', tags: ['ambient'] }] },
          '/smart/s1/tracks': {
            body: {
              playlist: { id: 's1', name: 'High energy', count: 20, tags: ['ambient'], match: 'any', reach: 'all' },
              tracks: Array.from({ length: 20 }, (_, k) => ({ ...fx.track, title: `${fx.track.title} ${k + 1}` })),
              matched: 20,
            },
          },
        },
      });

      await context.route('**/v1/info', (r) => json(r, {
        name: shPhoneMode ? 'This phone' : 'Fixture node',
        ...(shPhoneMode ? { mode: 'phone', capabilities: ['search', 'items', 'sources', 'songs', 'bookmarks', 'collections', 'tags', 'home'] } : {}),
        offline: false,
        library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 },
      }));
      await page.route(/\/v1\/profiles\/[^/]+$/, async (r) => {
        profileCalls++;
        const id = new URL(r.request().url()).pathname.split('/').pop();
        if (id === PK1 && followRefetchGate) await followRefetchGate;
        if (id === PK1 && profileGate) await profileGate;
        if (id === PK1 && profileStatus !== 200) return json(r, { error: 'profile server error' }, profileStatus);
        const name = id === PK1 ? 'Ada Lovelace' : id === PK3 ? 'Bad Links' : 'Grace Hopper';
        return json(r, makePerson(id, name, id === PK1 ? following : false));
      });
      await page.route(/\/v1\/profiles\/[^/]+\/follow$/, async (r) => {
        followCalls++;
        if (followGate) await followGate;
        if (followStatus !== 200) return json(r, { error: 'homeserver unreachable' }, followStatus);
        following = r.request().method() === 'PUT';
        return json(r, { ok: true });
      });
      await page.route(/\/v1\/shared\/[^/]+\/playlists$/, async (r) => {
        sharedCalls++;
        const id = new URL(r.request().url()).pathname.split('/')[3];
        if (id === PK2) return json(r, []);
        if (sharedStatus !== 200) return json(r, { error: 'their homeserver did not answer' }, sharedStatus);
        return json(r, [{ id: SH1, name: 'Late Night Dub', items: 20, tracks_only: true, visibility: 'public', synced: true }]);
      });
      await page.route(/\/v1\/shared\/[^/]+\/playlists\/[^/]+\/play-from$/, async (r) => {
        if (shPfGate) await shPfGate;
        return json(r, { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: shPfPlayable ? 1 : null, plays_from: shPfPlayable ? { service: 'library', label: 'Your library' } : null }] });
      });
      await page.route(/\/v1\/shared\/[^/]+\/playlists\/[^/]+$/, async (r) => {
        const parts = new URL(r.request().url()).pathname.split('/');
        const id = parts[parts.length - 1];
        if (goneShared) return json(r, { error: 'collection gone' }, 404);
        if (id === SH_NOLINK) return json(r, makeShared(id, 'No Link Shared', 2, { noLink: true }));
        if (id === SH_PLAYWAIT) return json(r, makeShared(id, 'Pending Shared', 1, { noLink: true }));
        return json(r, makeShared(id, id === SH1 ? 'Late Night Dub' : 'Older Shared'));
      });
      await page.route(/\/v1\/shared\/[^/]+\/collections\/[^/]+\/duplicate$/, async (r) => {
        copyCalls++;
        if (copySeen) copySeen();
        if (copyGate) await copyGate;
        const sum = { ...fx.summary, id: copyNextId, name: 'Late Night Dub' };
        if (copyNextId !== 'c1' && !state.collections.some((x) => x.id === copyNextId)) {
          state.collections = [sum, ...state.collections];
        }
        return json(r, { summary: sum });
      });
      await page.route('**/v1/shared/following*', async (r) => {
        const res = json(r, followingCols);
        if (followingDone) followingDone();
        return res;
      });
      await page.route('**/v1/zones', (r) => json(r, [
        { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', queue: [], queue_index: 0, queue_version: 1, transport: 'stopped', shuffle: false, repeat: 'off', volume: 50, outputs: [] },
        { id: 'bedroom', name: 'Bedroom', output: 'upnp:bedroom', queue: [], queue_index: 0, queue_version: 1, transport: 'stopped', shuffle: false, repeat: 'off', volume: 50, outputs: [] },
      ]));
      await page.route(/\/v1\/zones\/[^/]+\/queue$/, async (r) => {
        const zid = new URL(r.request().url()).pathname.split('/')[3];
        zoneQueues.push(zid);
        return json(r, { ok: true, queue_version: 2 });
      });
      await page.route('**/v1/tags**', async (r) => {
        if (r.request().method() === 'PUT') {
          if (shTagPutSeen) shTagPutSeen();
          if (shTagPutGate) await shTagPutGate;
          const b = JSON.parse(r.request().postData() || '{}');
          if (b.label && !shTagList.some((t) => t.label === b.label)) shTagList.push({ label: b.label, mine: true, count: 1 });
          shTagPutDone = true;
          return json(r, { uri: `pubky://${PK1}/pub/social/v1/posts/${SH1}`, label: b.label });
        }
        if (r.request().method() === 'DELETE') {
          const lbl = new URL(r.request().url()).searchParams.get('label');
          shTagList = shTagList.filter((t) => t.label !== lbl);
          return json(r, { ok: true });
        }
        if (shTagPutDone && shTagsRefreshGate2) {
          const idx = ++shTagsRefreshCount;
          if (idx === 1) {
            shTagsStaleReq = r.request();
            const snap = [...shTagList];
            await shTagsRefreshGate2;
            return json(r, { uri: `pubky://${PK1}/pub/social/v1/posts/${SH1}`, tags: snap });
          }
          return json(r, { uri: `pubky://${PK1}/pub/social/v1/posts/${SH1}`, tags: [...shTagList] });
        }
        if (shTagPutDone && shTagsRefreshSeen) shTagsRefreshSeen();
        if (shTagPutDone && shTagsRefreshGate) await shTagsRefreshGate;
        if (shTagPutDone && shTagsRefreshStatus !== 200) return json(r, { error: 'tags unavailable' }, shTagsRefreshStatus);
        return json(r, { uri: `pubky://${PK1}/pub/social/v1/posts/${SH1}`, tags: [...shTagList] });
      });
      await page.route('**/v1/bookmarks**', async (r) => {
        const m = r.request().method();
        if (m === 'PUT' || m === 'DELETE') {
          if (bmWriteSeen) bmWriteSeen();
          if (bmWriteGate) await bmWriteGate;
          if (m === 'PUT') {
            const b = JSON.parse(r.request().postData() || '{}');
            if (b.uri && !bmPosts.includes(b.uri)) bmPosts.push(b.uri);
            if (b.uri === `pubky://${PK1}/pub/social/v1/posts/${SH1}` && !followingCols.some((x) => x.id === SH1)) {
              followingCols.push({ id: SH1, name: 'Late Night Dub', link: b.uri, items: 20, user: PK1 });
            }
            return json(r, { uri: b.uri || '' });
          }
          const u = new URL(r.request().url()).searchParams.get('uri');
          bmPosts = bmPosts.filter((x) => x !== u);
          followingCols = followingCols.filter((x) => x.link !== u);
          return json(r, { ok: true });
        }
        if (r.request().method() !== 'GET') return r.fallback();
        if (bmSeen) bmSeen();
        if (bmGate) await bmGate;
        if (bmStatus !== 200) return json(r, { error: 'bookmarks unavailable' }, bmStatus);
        return json(r, { uris: [], tracks: [], albums: [], artists: [], posts: bmPosts });
      });
      await page.route('**/v1/tags/suggestions**', (r) => json(r, { mine: [], following: [], network: [], suggested: [], genres: [] }));
      await page.route('**/v1/playlists/c1/visibility', async (r) => {
        const b = JSON.parse(r.request().postData() || '{}');
        plPublic = !!b.public;
        return json(r, { summary: { ...fx.summary, id: 'c1', visibility: plPublic ? 'public' : 'private', synced: false } });
      });
      await page.route('**/v1/playlists/c1/items', async (r) => {
        addedToCol.push(JSON.parse(r.request().postData() || '{}'));
        return json(r, fx.detail);
      });
      await page.route('**/v1/playlists/c1', (r) => (plFail
        ? json(r, { error: 'collection unavailable' }, 502)
        : json(r, {
          ...fx.detail,
          summary: { ...fx.summary, id: 'c1', visibility: plPublic ? 'public' : 'private', synced: false },
          playlist: { ...fx.detail.playlist, visibility: plPublic ? 'public' : 'private', synced: false },
        })));

      try {
        // ---- 1. Person page: Follow busy, failure focus, success focus/scroll/no-skeleton, Retry shared ----
        await fx.go(page, `/person/${PK1}`);
        await page.waitForSelector('#pfollow');
        const followerGap = await page.evaluate(() => getComputedStyle(document.querySelector('.hero.person #pfollowArea + p.muted')).marginTop);
        check(followerGap === '10px', `${tag}: Person follower count keeps 10 px gap below Follow (${followerGap})`);
        await page.evaluate(() => {
          window.__sawSkeleton = false;
          new MutationObserver(() => {
            if (document.querySelector('#main .navskel, #main .sk-grid')) window.__sawSkeleton = true;
          }).observe(document.querySelector('#main'), { childList: true, subtree: true });
          const m = document.querySelector('#main');
          m.scrollTop = 120;
        });

        // Hold PUT /follow and press Enter: stays busy without disabled=true, blocks duplicate press
        let relFollow; followGate = new Promise((res) => { relFollow = res; }); followStatus = 502;
        await page.focus('#pfollow');
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => document.querySelector('#pfollow')?.getAttribute('aria-busy') === 'true'));
        const busyState = await page.evaluate(() => {
          const b = document.querySelector('#pfollow');
          return { busy: b?.getAttribute('aria-busy'), dis: b?.getAttribute('aria-disabled'), nativeDis: b?.disabled, active: document.activeElement?.id };
        });
        check(busyState.busy === 'true' && busyState.dis === 'true' && !busyState.nativeDis, `${tag}: Follow sets aria-busy/aria-disabled without disabling`);
        check(busyState.active === 'pfollow', `${tag}: Follow keeps focus while in flight (${busyState.active})`);
        await page.click('#pfollow', { force: true });
        check(followCalls === 1, `${tag}: second click while Follow in flight ignored (${followCalls})`);
        relFollow(); followGate = null;
        await until(() => page.evaluate(() => document.querySelector('#pfollow')?.getAttribute('aria-busy') !== 'true'));
        check(await page.evaluate(() => document.activeElement?.id === 'pfollow'), `${tag}: failed Follow keeps focus on #pfollow`);

        // Succeed Follow: stays busy while render() re-fetches, no skeleton flash, scroll preserved, focus stays on #pfollow
        followStatus = 200;
        let relRefetch; followRefetchGate = new Promise((res) => { relRefetch = res; });
        const scrollBefore = await page.evaluate(() => document.querySelector('#main').scrollTop);
        await page.evaluate(() => { window.__sawSkeleton = false; });
        await page.focus('#pfollow');
        await page.keyboard.press('Enter');
        await until(() => Promise.resolve(followCalls >= 2));
        await sleep(60);
        const busyDuringRedraw = await page.evaluate(() => document.querySelector('#pfollow')?.getAttribute('aria-busy'));
        check(busyDuringRedraw === 'true', `${tag}: Follow stays aria-busy while render() re-fetches (${busyDuringRedraw})`);
        await page.click('#pfollow', { force: true });
        check(followCalls === 2, `${tag}: second click during Follow redraw ignored (${followCalls})`);
        relRefetch(); followRefetchGate = null;
        const followed = await until(() => page.evaluate(() => document.querySelector('#pfollow')?.getAttribute('aria-pressed') === 'true'));
        check(!!followed, `${tag}: Follow updates button to Following`);
        const afterFollow = await page.evaluate(() => ({
          sk: window.__sawSkeleton,
          top: document.querySelector('#main').scrollTop,
          active: document.activeElement?.id,
        }));
        check(!afterFollow.sk, `${tag}: Follow redraw does not flash whole-page skeleton`);
        check(scrollBefore > 0 && Math.abs(afterFollow.top - scrollBefore) <= 2, `${tag}: Follow redraw preserves scroll (${scrollBefore} -> ${afterFollow.top})`);
        check(afterFollow.active === 'pfollow', `${tag}: Follow redraw keeps focus on #pfollow (${afterFollow.active})`);

        // Retry Collections they share (#pshretry): 44 px on phone, fail keeps focus on #pshretry, succeed opens [data-pshared] by keyboard
        await page.waitForSelector('#pshretry');
        if (mobile) {
          const retryRect = await page.locator('#pshretry').boundingBox();
          check(!!retryRect && retryRect.height >= 44, `${tag}: #pshretry touch target >= 44 px (${retryRect && retryRect.height})`);
        }
        const sharedBefore = sharedCalls;
        await page.focus('#pshretry');
        await page.keyboard.press('Enter');
        await until(() => Promise.resolve(sharedCalls > sharedBefore));
        await until(() => page.evaluate(() => document.querySelector('#pshretry') && document.querySelector('#pshretry').getAttribute('aria-busy') !== 'true'));
        check(await page.evaluate(() => document.activeElement?.id === 'pshretry'), `${tag}: failed shared retry keeps focus on #pshretry`);
        sharedStatus = 200;
        await page.keyboard.press('Enter');
        await page.waitForSelector('[data-pshared]');
        const secFocus = await page.evaluate(() => {
          const a = document.activeElement;
          const row = document.querySelector('[data-pshared]');
          return { inSec: a?.id === 'pshared', tab: row?.getAttribute('tabindex') };
        });
        check(secFocus.inSec && secFocus.tab === '0', `${tag}: succeeded shared retry moves focus to #pshared and rows are keyboard-reachable (${JSON.stringify(secFocus)})`);
        await page.screenshot({ path: path.join(SHOTS, `person-after-${tag}.png`) });
        await fx.cleanCopy(page);

        // A held Enter unfollows once: the button drawn with the answer isn't pressed by the same key
        const callsHeld = followCalls;
        await page.focus('#pfollow');
        await page.keyboard.down('Enter');
        await until(() => page.evaluate(() => { const b = document.querySelector('#pfollow'); return b && b.getAttribute('aria-pressed') === 'false' && b.getAttribute('aria-busy') !== 'true' && document.activeElement === b; }));
        for (let i = 0; i < 4; i++) { await page.keyboard.down('Enter'); await sleep(80); }
        await page.keyboard.up('Enter');
        await sleep(150);
        check(followCalls === callsHeld + 1 && !following, `${tag}: a held Enter on Following unfollows once (${followCalls - callsHeld} sent)`);
        // Left and opened again before Follow is answered: the page then shows what it became
        const goTo = (id) => page.evaluate((u) => { history.pushState({}, '', u); dispatchEvent(new PopStateEvent('popstate')); }, `/person/${id}`);
        let relBack; followGate = new Promise((res) => { relBack = res; });
        await page.focus('#pfollow');
        await page.keyboard.press('Enter');
        await until(() => Promise.resolve(followCalls === callsHeld + 2));
        await goTo(PK2);
        await until(() => page.evaluate(() => document.querySelector('#main h1')?.textContent.trim() === 'Grace Hopper'));
        await goTo(PK1);
        await until(() => page.evaluate(() => document.querySelector('#main h1')?.textContent.trim() === 'Ada Lovelace' && !!document.querySelector('#pfollow')));
        relBack(); followGate = null;
        const backShows = await until(() => page.evaluate(() => document.querySelector('#pfollow')?.getAttribute('aria-pressed') === 'true'), 3000);
        check(!!backShows, `${tag}: Follow answered after leaving and coming back shows Following`);
        await page.waitForSelector('#pshared [data-pshared]');

        // Navigate to PK2 while Unfollow on PK1 is in flight -> stays on PK2 and fires no extra profile re-fetch
        const homeBtn = mobile ? '#bottomnav [data-bnav="home"]' : '.nav-item[data-view="home"]';
        const profilesBeforeLeave = profileCalls;
        let relUnfollow; followGate = new Promise((res) => { relUnfollow = res; });
        await page.focus('#pfollow');
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => document.querySelector('#pfollow')?.getAttribute('aria-busy') === 'true'));
        await page.evaluate((u) => { history.pushState({}, '', u); dispatchEvent(new PopStateEvent('popstate')); }, `/person/${PK2}`);
        await until(() => page.evaluate(() => document.querySelector('#main h1')?.textContent.trim() === 'Grace Hopper'));
        const profilesAtPK2 = profileCalls;
        relUnfollow(); followGate = null;
        await sleep(250);
        check(await page.evaluate(() => document.querySelector('#main h1')?.textContent.trim() === 'Grace Hopper'), `${tag}: leaving PK1 for PK2 during Unfollow stays on PK2`);
        check(profileCalls === profilesAtPK2 && profilesAtPK2 === profilesBeforeLeave + 1, `${tag}: leaving person page during Unfollow fires no profile re-fetch (${profilesAtPK2} -> ${profileCalls})`);

        // In-place Follow redraw failing on GET /profiles moves focus to Try again (not BODY)
        sharedStatus = 200;
        await page.evaluate((u) => { history.pushState({}, '', u); dispatchEvent(new PopStateEvent('popstate')); }, `/person/${PK1}`);
        await page.waitForSelector('#pfollow');
        profileStatus = 502;
        await page.focus('#pfollow');
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => !!document.querySelector('#main [data-failed] [data-retry]')));
        check(await page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]')), `${tag}: failed in-place Follow redraw focuses Try again (${await page.evaluate(() => document.activeElement?.tagName)})`);
        profileStatus = 200;
        await page.keyboard.press('Enter');
        await page.waitForSelector('[data-pshared]');
        // (the keyboard went on to the next control meanwhile: that one goes with the page, too)
        {
          let go; followRefetchGate = new Promise((res) => { go = res; }); profileStatus = 502;
          const calls = profileCalls;
          await page.focus('#pfollow');
          await page.keyboard.press('Enter');
          await until(async () => profileCalls > calls);
          await page.keyboard.press('Tab');
          const onNext = await page.evaluate(() => { const a = document.activeElement; return !!a && a.id !== 'pfollow' && a.id !== 'main' && document.querySelector('#main').contains(a); });
          go(); followRefetchGate = null;
          await until(() => page.evaluate(() => !!document.querySelector('#main [data-failed] [data-retry]')));
          const onRetry = await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]')), 2000);
          check(onNext && !!onRetry, `${tag}: Tab to the next control during a failing Follow redraw: the focus goes to Try again (${onNext}, ${onRetry})`);
          profileStatus = 200;
          await page.focus('[data-failed] [data-retry]');
          await page.keyboard.press('Enter');
          await page.waitForSelector('[data-pshared]');
        }

        // Parallel fetch: /person/<id> starts GET /shared/<id>/playlists without waiting for GET /profiles/<id>
        await fx.go(page, `/person/${PK2}`);
        await page.waitForSelector('.hero.person');
        let relProf; profileGate = new Promise((res) => { relProf = res; });
        const shBeforeProf = sharedCalls;
        await page.evaluate((u) => { history.pushState({}, '', u); dispatchEvent(new PopStateEvent('popstate')); }, `/person/${PK1}`);
        const parallelShared = await until(() => Promise.resolve(sharedCalls > shBeforeProf), 2000);
        check(!!parallelShared, `${tag}: /person starts /shared/.../playlists in parallel with /profiles/... (${shBeforeProf} -> ${sharedCalls})`);
        relProf(); profileGate = null;
        await page.waitForSelector('[data-pshared]');

        // Enter on [data-pshared] opens /shared/<pk>/<id>
        await page.focus('#pshared [data-pshared]');
        await page.keyboard.press('Enter');
        const openedShared = await until(() => page.evaluate((want) => location.pathname === want, `/shared/${PK1}/${SH1}`));
        check(!!openedShared, `${tag}: Enter on [data-pshared] opens shared collection`);

        // ---- 2. Shared collection: stickyHead, Save a copy navigation guard ----
        await page.waitForSelector('#shcopy');
        // #shsongs section-head alignment + Select multi-select
        const shHead = await page.evaluate(() => {
          const head = document.querySelector('#shsongs .section-head');
          const h3 = head?.querySelector('h3')?.getBoundingClientRect();
          const sub = head?.querySelector('.muted')?.getBoundingClientRect() || null;
          const sel = head?.querySelector('[data-selstart]')?.getBoundingClientRect();
          return { h3, sub, sel, over: document.documentElement.scrollWidth - innerWidth };
        });
        check(!!shHead.sel && !shHead.sub && shHead.over <= 0, `${tag}: shared collection has Select without explanation note or overflow (${JSON.stringify(shHead)})`);
        if (mobile) {
          check(shHead.h3.top >= shHead.sel.top && shHead.h3.bottom <= shHead.sel.bottom, `${tag}: phone #shsongs aligns Songs + Select on one row (${JSON.stringify(shHead)})`);
        }
        // Select 2 songs -> Add to collection…
        addedToCol = [];
        const chipsShown = () => page.evaluate(() => [...document.querySelectorAll('#shsongs .srow .srcchip')].filter((el) => getComputedStyle(el).display !== 'none').length);
        const chipsBefore = await chipsShown();
        await page.click('#shsongs [data-selstart]');
        await page.waitForSelector('.selbar');
        if (mobile) {
          const chipsNow = await chipsShown();
          check(chipsBefore === 20 && chipsNow === 0, `${tag}: phone Select hides shared source chips so titles keep width (${chipsBefore} before, ${chipsNow} now)`);
        }
        await page.click('#shsongs .srow[data-srow="0"] .grow');
        await page.click('#shsongs .srow[data-srow="1"] .grow');
        const selCount = await page.locator('.selbar .selcount').textContent();
        check(/2 songs selected/.test(selCount || ''), `${tag}: shared Select counts 2 songs (${selCount})`);
        if (mobile) await page.screenshot({ path: path.join(SHOTS, `after-shared-select-${tag}.png`) });
        await page.click('.selbar [data-sel="playlist"]');
        await page.waitForSelector('dialog[open] [data-ppi="0"]');
        await page.click('dialog[open] [data-ppi="0"]');
        const addedDone = await until(async () => addedToCol.length > 0 && await page.evaluate(() => !document.querySelector('.selbar')));
        const sentIds = addedToCol.flatMap((x) => x.track_ids || x.uris || []);
        check(!!addedDone && sentIds.join() === '1,2', `${tag}: shared Select Add to collection adds the two selected songs and closes Select (${JSON.stringify(addedToCol)})`);
        // Keyboard Escape closes Select and returns focus to #shsongs [data-selstart]
        await page.focus('#shsongs [data-selstart]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.selbar');
        await page.keyboard.press('Escape');
        const backSel = await until(() => page.evaluate(() => !document.querySelector('.selbar') && document.activeElement?.matches('#shsongs [data-selstart]')));
        check(!!backSel, `${tag}: Escape closes shared Select and restores focus to Select`);
        // stickyHead on scroll
        await page.evaluate(() => { const m = document.querySelector('#main'); m.scrollTop = 600; });
        const stickyShown = await until(() => page.evaluate(() => { const s = document.querySelector('.stickyhead'); return s && !s.hidden; }));
        check(!!stickyShown, `${tag}: shared collection shows stickyHead Play on scroll`);
        await page.screenshot({ path: path.join(SHOTS, `shared-sticky-${tag}.png`) });

        // Save a copy: busy + doesn't hijack SPA navigation if left in flight
        let relCopy; copyGate = new Promise((res) => { relCopy = res; });
        const copyBefore = copyCalls;
        await page.evaluate(() => { document.querySelector('#main').scrollTop = 0; });
        await page.click('#shcopy');
        const copyBusy = await until(async () => copyCalls === copyBefore + 1 && await page.evaluate(() => document.querySelector('#shcopy')?.getAttribute('aria-busy') === 'true'));
        check(!!copyBusy, `${tag}: Save a copy calls duplicate endpoint and sets aria-busy`);
        await page.click(homeBtn);
        await until(() => page.evaluate(() => location.pathname === '/'));
        relCopy(); copyGate = null;
        await sleep(250);
        check(await page.evaluate(() => location.pathname === '/'), `${tag}: leaving shared page in-SPA during Save a copy does not hijack navigation`);

        // Navigating to /playlists while #shfollow or #shcopy is in flight updates Following / Your collections once it settles
        await fx.go(page, `/shared/${PK1}/${SH1}`);
        await page.waitForSelector('#shfollow[aria-pressed="false"]');
        let relFollowWrite; bmWriteGate = new Promise((res) => { bmWriteSeen = null; relFollowWrite = res; });
        const seenFollowWrite = new Promise((res) => { bmWriteSeen = res; });
        await page.click('#shfollow');
        await Promise.race([seenFollowWrite, sleep(5000).then(() => { throw new Error('PUT /bookmarks not sent'); })]);
        const colNav = mobile ? '#bottomnav [data-bnav="playlists"]' : '.nav [data-view="playlists"]';
        const waitFollowingEmpty = new Promise((res) => { followingDone = res; });
        await page.click(colNav);
        await until(() => page.evaluate(() => location.pathname === '/playlists'));
        await page.locator('#pllist [data-pl="c1"]').waitFor();
        await Promise.race([waitFollowingEmpty, sleep(5000).then(() => { throw new Error('GET /shared/following not sent'); })]);
        await page.waitForFunction(() => !document.querySelector('#flloading'), null, { timeout: 5000 });
        followingDone = null;
        bmWriteGate = null; bmWriteSeen = null;
        relFollowWrite();
        const folUpdated = await until(() => page.evaluate(() => !!document.querySelector('#plfollowed [data-followed="0"]')), 4000);
        check(!!folUpdated, `${tag}: leaving /shared to /playlists while Follow is in flight refreshes Following once saved`);
        // Clean up follow state for later tests
        bmPosts = []; followingCols = [];

        await fx.go(page, `/shared/${PK1}/${SH1}`);
        await page.waitForSelector('#shcopy');
        copyNextId = 'c2';
        let relCopy2; copyGate = new Promise((res) => { copySeen = null; relCopy2 = res; });
        const seenCopy2 = new Promise((res) => { copySeen = res; });
        await page.click('#shcopy');
        await Promise.race([seenCopy2, sleep(5000).then(() => { throw new Error('POST duplicate not sent'); })]);
        await page.click(colNav);
        await until(() => page.evaluate(() => location.pathname === '/playlists'));
        await page.locator('#pllist [data-pl="c1"]').waitFor();
        copyGate = null; copySeen = null;
        relCopy2();
        const dupUpdated = await until(() => page.evaluate(() => !!document.querySelector('#pllist [data-pl="c2"]')), 4000);
        check(!!dupUpdated, `${tag}: leaving /shared to /playlists while Duplicate is in flight refreshes Your collections once saved`);
        copyNextId = 'c1';
        state.collections = [fx.summary];

        // Shared collection without link omits #shtag
        await fx.go(page, `/shared/${PK1}/${SH_NOLINK}`);
        await page.waitForSelector('#shfollow[aria-pressed]');
        check(await page.locator('#shtags #shtag').count() === 0, `${tag}: shared collection without link omits #shtag`);

        // Shared collection #shtag: clicking elsewhere while post-dialog GET /tags is in flight does not steal focus back,
        // while closing via keyboard without acting elsewhere restores focus to #shtag
        shTagList = [];
        shTagPutDone = false;
        let relRefreshTags; shTagsRefreshGate = new Promise((res) => { relRefreshTags = res; });
        await fx.go(page, `/shared/${PK1}/${SH1}`);
        await page.waitForSelector('#shtag');
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog #tdinput');
        await page.fill('dialog.tagdialog #tdinput', 'dub');
        await page.click('dialog.tagdialog #tdadd');
        await page.waitForSelector('dialog.tagdialog [data-tdrm="dub"]');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        // Click outside while onDone's GET /tags is still in flight
        await page.mouse.click(2, 2);
        relRefreshTags(); shTagsRefreshGate = null;
        await page.waitForSelector('#shtags [data-shtag-open="dub"]', { timeout: 5000 });
        const afterOutsideFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(afterOutsideFocus !== 'shtag', `${tag}: #shtag post-dialog refresh does not steal focus back after outside click (${afterOutsideFocus})`);
        // Now reopen #shtag via keyboard, remove #dub, and press Escape without clicking elsewhere -> focus returns to #shtag
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog [data-tdrm="dub"]');
        await page.click('dialog.tagdialog [data-tdrm="dub"]');
        await page.waitForFunction(() => !document.querySelector('dialog.tagdialog [data-tdrm="dub"]'));
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForFunction(() => !document.querySelector('#shtags [data-shtag-open="dub"]'), null, { timeout: 5000 });
        const kbRestoreFocus = await until(() => page.evaluate(() => document.activeElement?.id === 'shtag'));
        check(!!kbRestoreFocus, `${tag}: #shtag keyboard Escape without outside activity restores focus to #shtag`);

        // Late onDone after early dialog close (watchAct already stopped): must not steal focus back after outside click
        shTagList = [];
        shTagPutDone = false;
        shTagsRefreshCount = 0;
        let relPutA; shTagPutGate = new Promise((res) => { relPutA = res; });
        const seenPutA = new Promise((res) => { shTagPutSeen = res; });
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog #tdinput');
        await page.fill('dialog.tagdialog #tdinput', 'dub');
        await page.click('dialog.tagdialog #tdadd');
        await Promise.race([seenPutA, sleep(5000).then(() => { throw new Error('PUT /tags A not sent'); })]);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.mouse.click(2, 2);
        shTagPutGate = null; shTagPutSeen = null;
        relPutA();
        await page.waitForSelector('#shtags [data-shtag-open="dub"]', { timeout: 5000 });
        const lateDoneFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(lateDoneFocus !== 'shtag', `${tag}: late #shtag onDone after watchAct stopped does not steal focus back (${lateDoneFocus})`);

        // Late onDone after early dialog close WITHOUT outside click: focus returned to #shtag when the dialog closed,
        // so the delayed refresh must restore focus to the replacement #shtag instead of leaving it on body.
        shTagPutDone = false;
        shTagsRefreshCount = 0;
        let relPutB; shTagPutGate = new Promise((res) => { relPutB = res; });
        const seenPutB = new Promise((res) => { shTagPutSeen = res; });
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog #tdinput');
        await page.fill('dialog.tagdialog #tdinput', 'calm');
        await page.click('dialog.tagdialog #tdadd');
        await Promise.race([seenPutB, sleep(5000).then(() => { throw new Error('PUT /tags B not sent'); })]);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForFunction(() => document.activeElement?.id === 'shtag', null, { timeout: 3000 });
        shTagPutGate = null; shTagPutSeen = null;
        relPutB();
        await page.waitForSelector('#shtags [data-shtag-open="calm"]', { timeout: 5000 });
        const lateKeepFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(lateKeepFocus === 'shtag', `${tag}: late #shtag onDone without outside click keeps focus on #shtag (${lateKeepFocus})`);

        // Out-of-order post-dialog GET /tags reads: slow GET #1 must not overwrite newer GET #2 tags
        shTagPutDone = false;
        shTagsRefreshCount = 0;
        shTagsStaleReq = null;
        let relPut1; shTagPutGate = new Promise((res) => { relPut1 = res; });
        const seenPut1 = new Promise((res) => { shTagPutSeen = res; });
        let relRefresh1; shTagsRefreshGate2 = new Promise((res) => { relRefresh1 = res; });
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog #tdinput');
        await page.fill('dialog.tagdialog #tdinput', 'late');
        await page.click('dialog.tagdialog #tdadd');
        await Promise.race([seenPut1, sleep(5000).then(() => { throw new Error('PUT /tags #1 not sent'); })]);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.evaluate(() => {
          window.__staleTagsApplied = false;
          const orig = window.fetch.bind(window);
          let hooked = false;
          window.__restoreStaleTagsFetch = () => { if (window.fetch !== orig) window.fetch = orig; };
          window.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
            const prom = orig(input, init);
            if (!hooked && method === 'GET' && /\/v1\/tags(\?|$)/.test(url)) {
              hooked = true;
              window.fetch = orig;
              return prom.then((res) => {
                const origText = res.text.bind(res);
                res.text = () => origText().then((t) => {
                  queueMicrotask(() => setTimeout(() => { window.__staleTagsApplied = true; }, 0));
                  return t;
                });
                return res;
              });
            }
            return prom;
          };
        });
        shTagPutGate = null; shTagPutSeen = null;
        relPut1();
        await until(async () => shTagsRefreshCount >= 1 && !!shTagsStaleReq);
        const staleRes = shTagsStaleReq.response().then((res) => (res ? res.finished() : null));
        await page.click('#shtag');
        await page.waitForSelector('dialog.tagdialog #tdinput');
        await page.fill('dialog.tagdialog #tdinput', 'ambient');
        await page.click('dialog.tagdialog #tdadd');
        await page.waitForSelector('dialog.tagdialog [data-tdrm="ambient"]');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await page.waitForSelector('#shtags [data-shtag-open="ambient"]', { timeout: 5000 });
        relRefresh1(); shTagsRefreshGate2 = null;
        try {
          await Promise.race([staleRes, sleep(5000).then(() => { throw new Error('Stale GET /tags response timed out'); })]);
          await page.waitForFunction(() => window.__staleTagsApplied === true, null, { timeout: 5000 });
        } finally {
          await page.evaluate(() => { if (window.__restoreStaleTagsFetch) window.__restoreStaleTagsFetch(); }).catch(() => {});
        }
        const keptNewer = await page.evaluate(() => ({
          hasDub: !!document.querySelector('#shtags [data-shtag-open="dub"]'),
          hasLate: !!document.querySelector('#shtags [data-shtag-open="late"]'),
          hasAmbient: !!document.querySelector('#shtags [data-shtag-open="ambient"]'),
        }));
        check(keptNewer.hasDub && keptNewer.hasLate && keptNewer.hasAmbient, `${tag}: stale #shtag GET /tags never overwrites newer tags (${JSON.stringify(keptNewer)})`);

        // #shtag no-change close (ch === false) keeps focus on #shtag
        shTagPutDone = false;
        await fx.go(page, `/shared/${PK1}/${SH1}`);
        await page.waitForSelector('#shtag');
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog #tdclose');
        await page.click('dialog.tagdialog #tdclose');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        const noChangeFocus = await until(() => page.evaluate(() => document.activeElement?.id === 'shtag'));
        check(!!noChangeFocus, `${tag}: #shtag no-change close keeps focus on #shtag (${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)})`);

        // #shtag failed post-dialog GET /tags refresh keeps focus on #shtag when user did not act elsewhere,
        // and does not steal focus when user clicked outside while the failing refresh was in flight.
        shTagList = [];
        shTagPutDone = false;
        shTagsRefreshStatus = 500;
        let relFailTags; shTagsRefreshGate = new Promise((res) => { relFailTags = res; });
        const seenFailTags = new Promise((res) => { shTagsRefreshSeen = res; });
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog #tdinput');
        await page.fill('dialog.tagdialog #tdinput', 'dub');
        await page.click('dialog.tagdialog #tdadd');
        await page.waitForSelector('dialog.tagdialog [data-tdrm="dub"]');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await Promise.race([seenFailTags, sleep(5000).then(() => { throw new Error('Failed GET /tags refresh 1 not sent'); })]);
        shTagsRefreshSeen = null; shTagsRefreshGate = null;
        relFailTags();
        await sleep(100);
        const failRestoreFocus = await until(() => page.evaluate(() => document.activeElement?.id === 'shtag'));
        check(!!failRestoreFocus, `${tag}: #shtag failed post-dialog GET /tags keeps focus on #shtag (${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)})`);

        // Clicking outside while failing post-dialog GET /tags is in flight must not steal focus back
        shTagPutDone = false;
        let relFailTags2; shTagsRefreshGate = new Promise((res) => { relFailTags2 = res; });
        const seenFailTags2 = new Promise((res) => { shTagsRefreshSeen = res; });
        await page.focus('#shtag');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.tagdialog #tdinput');
        await page.fill('dialog.tagdialog #tdinput', 'calm');
        await page.click('dialog.tagdialog #tdadd');
        await page.waitForSelector('dialog.tagdialog [data-tdrm="calm"]');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        await Promise.race([seenFailTags2, sleep(5000).then(() => { throw new Error('Failed GET /tags refresh 2 not sent'); })]);
        const clickTopbarGap = async () => {
          const pt = await page.evaluate(() => {
            const tb = document.querySelector('.topbar');
            const r = tb.getBoundingClientRect();
            for (let x = r.left + 2; x < r.right - 2; x += 4) {
              if (document.elementFromPoint(x, r.top + 2) === tb) return { x, y: r.top + 2 };
            }
            return null;
          });
          if (!pt) throw new Error('no non-focusable .topbar pixel found');
          await page.mouse.click(pt.x, pt.y);
          return page.evaluate(() => document.activeElement === document.body);
        };
        const outsideBody = await clickTopbarGap();
        check(outsideBody, `${tag}: outside click before failing GET /tags lands on document.body`);
        shTagsRefreshSeen = null; shTagsRefreshGate = null;
        relFailTags2();
        await sleep(150);
        const failOutsideFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(failOutsideFocus !== 'shtag', `${tag}: #shtag failed post-dialog GET /tags does not steal focus after outside click (${failOutsideFocus})`);
        shTagsRefreshStatus = 200;

        // #shfollowRetry: outside click to non-focusable topbar gap (document.body) while GET /bookmarks
        // is in flight does not steal focus back to #shfollowRetry / #shfollow
        bmStatus = 502;
        await fx.go(page, `/shared/${PK1}/${SH1}`);
        await page.waitForSelector('#shfollowRetry');
        let relBmRetry; bmGate = new Promise((res) => { bmSeen = null; relBmRetry = res; });
        const seenBmRetry = new Promise((res) => { bmSeen = res; });
        await page.focus('#shfollowRetry');
        await page.keyboard.press('Enter');
        await Promise.race([seenBmRetry, sleep(5000).then(() => { throw new Error('GET /bookmarks retry not sent'); })]);
        const bmOutsideBody = await clickTopbarGap();
        check(bmOutsideBody, `${tag}: outside click during #shfollowRetry lands on document.body`);
        bmGate = null; bmSeen = null;
        relBmRetry();
        await sleep(150);
        const bmOutsideFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(bmOutsideFocus !== 'shfollowRetry' && bmOutsideFocus !== 'shfollow', `${tag}: #shfollowRetry does not steal focus after outside click (${bmOutsideFocus})`);
        bmStatus = 200;

        // #shunfollowRetry (gone shared collection): outside click to document.body while GET /bookmarks is
        // in flight does not steal focus back, and keyboard retry succeeding moves focus to #shunfollow.
        goneShared = true; bmStatus = 502; bmPosts = [`pubky://${PK1}/pub/social/v1/posts/${SH1}`];
        await fx.go(page, `/shared/${PK1}/${SH1}`);
        await page.waitForSelector('#shunfollowRetry');
        let relGoneBm; bmGate = new Promise((res) => { bmSeen = null; relGoneBm = res; });
        const seenGoneBm = new Promise((res) => { bmSeen = res; });
        await page.focus('#shunfollowRetry');
        await page.keyboard.press('Enter');
        await Promise.race([seenGoneBm, sleep(5000).then(() => { throw new Error('GET /bookmarks gone retry not sent'); })]);
        const goneOutsideBody = await clickTopbarGap();
        check(goneOutsideBody, `${tag}: outside click during #shunfollowRetry lands on document.body`);
        bmGate = null; bmSeen = null;
        relGoneBm();
        await sleep(150);
        const goneOutsideFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(goneOutsideFocus !== 'shunfollowRetry' && goneOutsideFocus !== 'shunfollow', `${tag}: #shunfollowRetry does not steal focus after outside click (${goneOutsideFocus})`);

        bmStatus = 200;
        await page.focus('#shunfollowRetry');
        await page.keyboard.press('Enter');
        const toShunfollow = await until(() => page.evaluate(() => document.activeElement?.id === 'shunfollow'));
        check(!!toShunfollow, `${tag}: succeeded #shunfollowRetry moves focus to #shunfollow (${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)})`);
        goneShared = false; bmPosts = [];

        // #shunfollow (gone shared collection): leaving for /playlists while DELETE /bookmarks is in flight
        // drops the collection from Following once it is done, without leaving and coming back.
        {
          const goneLink = `pubky://${PK1}/pub/social/v1/posts/${SH1}`;
          goneShared = true; bmPosts = [goneLink];
          followingCols = [{ id: SH1, name: 'Late Night Dub', link: goneLink, items: 20, user: PK1 }];
          await fx.go(page, `/shared/${PK1}/${SH1}`);
          await page.waitForSelector('#shunfollow');
          let relGoneDel; bmWriteGate = new Promise((res) => { relGoneDel = res; });
          const seenGoneDel = new Promise((res) => { bmWriteSeen = res; });
          await page.click('#shunfollow');
          await Promise.race([seenGoneDel, sleep(5000).then(() => { throw new Error('DELETE /bookmarks (gone Unfollow) not sent'); })]);
          const waitFollowingGone = new Promise((res) => { followingDone = res; });
          await page.click(mobile ? '#bottomnav [data-bnav="playlists"]' : '.nav [data-view="playlists"]');
          await until(() => page.evaluate(() => location.pathname === '/playlists'));
          await Promise.race([waitFollowingGone, sleep(5000).then(() => { throw new Error('GET /shared/following not sent'); })]);
          const staleShown = await until(() => page.evaluate(() => !!document.querySelector('#plfollowed [data-followed="0"]')), 4000);
          followingDone = null; bmWriteGate = null; bmWriteSeen = null;
          relGoneDel();
          const goneDropped = await until(() => page.evaluate(() => !document.querySelector('#plfollowed [data-followed]')), 4000);
          const goneStayed = await page.evaluate(() => location.pathname === '/playlists');
          check(!!staleShown && !!goneDropped && goneStayed, `${tag}: leaving a gone shared collection for /playlists while Unfollow is in flight drops it from Following once done (${!!staleShown}, ${!!goneDropped}, ${goneStayed})`);
          await page.screenshot({ path: path.join(SHOTS, `gone-unfollow-playlists-${tag}.png`) });
          goneShared = false; bmPosts = []; followingCols = [];
        }

        if (mobile) {
          // Phone mode: playSharedAt non-add overtaken by This browser add stays silent
          shPhoneMode = true;
          let relShPf2; shPfGate = new Promise((res) => { relShPf2 = res; }); shPfPlayable = false;
          await fx.go(page, `/shared/${PK1}/${SH_PLAYWAIT}`);
          await page.waitForSelector('#shplay');
          await page.click('#shplay');
          await page.click('#bottomnav [data-bnav="library"]');
          await page.waitForSelector('[data-list="all"] .track [data-act="more"]');
          await page.click('[data-list="all"] .track [data-act="more"]');
          await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Add to queue' }).click();
          await page.locator('#toast').waitFor({ state: 'visible' });
          await page.evaluate(() => { window.__shToasts = []; const t = document.querySelector('#toast'); if (t) { new MutationObserver(() => { if (t.textContent) window.__shToasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true }); } });
          relShPf2(); shPfGate = null;
          await sleep(300);
          const staleShToast = await page.evaluate(() => (window.__shToasts || []).join(' | '));
          check(!/None of these songs/.test(staleShToast), `${tag}: playSharedAt non-add overtaken by This browser add stays silent (${staleShToast})`);
          shPhoneMode = false;
        }

        // ---- 3. Playlist visibility toggle keeps keyboard focus on #plshare ----
        plPublic = false; plFail = false;
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plshare');
        await page.focus('#plshare');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] .choice.primary');
        await page.keyboard.down('Enter');
        const toPublic = await until(() => page.evaluate(() => document.activeElement?.id === 'plshare' && document.activeElement.getAttribute('aria-pressed') === 'true'));
        for (let i = 0; i < 3; i++) { await page.keyboard.down('Enter'); await sleep(80); }
        await page.keyboard.up('Enter');
        check(plPublic, `${tag}: Enter held on Share does not make the collection private again`);
        check(!!toPublic, `${tag}: Share on Pubky via keyboard keeps focus on #plshare (${await page.evaluate(() => document.activeElement?.id)} pressed=${await page.evaluate(() => document.activeElement?.getAttribute?.('aria-pressed'))})`);
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Make private' }).focus();
        await page.keyboard.press('Enter');
        const toShare = await until(() => page.evaluate(() => document.activeElement?.id === 'plshare' && document.activeElement.getAttribute('aria-pressed') === 'false'));
        check(!!toShare, `${tag}: Make private via keyboard moves focus back to #plshare (${await page.evaluate(() => document.activeElement?.id)})`);

        // Failed redraw after Share on Pubky falls back to Try again
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog[open] .choice.primary');
        plFail = true;
        await page.keyboard.press('Enter');
        const toVisRetry = await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]')));
        check(!!toVisRetry, `${tag}: failed visibility redraw moves focus to Try again`);
        plFail = false;

        // Invalid/empty profile_url and links on Person omit broken href="" links
        if (w === 1280) {
          await fx.go(page, `/person/${PK3}`);
          await page.waitForSelector('.hero.person h1');
          const badHrefs = await page.evaluate(() => [...document.querySelectorAll('.hero.person a')].map((a) => a.getAttribute('href')));
          check(badHrefs.length === 1 && badHrefs[0] === 'https://example.org/ok', `${tag}: Person profile omits invalid/empty profile_url and links (${JSON.stringify(badHrefs)})`);
        }

        // Signed-out Person: Try again on "Recently tagged" updates tagged_error BEFORE drawing Follow area
        // so #pfollowNote hides when the retry reveals missing Pubky contact settings
        if (w === 360) {
          let signedOutTaggedErr = 'Pubky did not answer.';
          await page.route('**/v1/pubky', (r) => json(r, { user: null, sync: { running: false } }));
          await page.route(`**/v1/profiles/${PK2}`, (r) => json(r, {
            ...makePerson(PK2, 'Grace Hopper', false),
            follow_known: false,
            tagged: [],
            tagged_error: signedOutTaggedErr,
          }));
          await fx.go(page, `/person/${PK2}`);
          await page.waitForSelector('#ptagretry');
          const noteBefore = await page.locator('#pfollowNote').count();
          signedOutTaggedErr = 'Set a Pubky contact in Settings';
          await page.click('#ptagretry');
          await until(() => page.evaluate(() => /Settings/.test(document.querySelector('#ptaggedSec')?.textContent || '')));
          const noteAfter = await page.locator('#pfollowNote').count();
          check(noteBefore === 1 && noteAfter === 0, `${tag}: signed-out Recently tagged retry updates Follow note after tagged_error (before=${noteBefore}, after=${noteAfter})`);
          await page.unroute(`**/v1/profiles/${PK2}`);
          await page.unroute('**/v1/pubky');
          shPhoneMode = false;

          // Phone without node (standard phone capabilities including 'songs'): Recently tagged links that
          // have no page here (non-library MusicBrainz album/artist, Spotify, external sites) open their site
          // instead of 404 item pages, while MusicBrainz recordings, TIDAL/Qobuz, and library songs stay in-app.
          shPhoneMode = true;
          const mbAlb = 'https://musicbrainz.org/release-group/11111111-1111-4111-8111-111111111111';
          const mbArt = 'https://musicbrainz.org/artist/22222222-2222-4222-8222-222222222222';
          const mbRec = 'https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333';
          const spTrk = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC';
          const tdTrk = 'https://tidal.com/browse/track/987654321';
          await page.route(`**/v1/profiles/${PK2}`, (r) => json(r, {
            ...makePerson(PK2, 'Grace Hopper', false),
            tagged: [
              { id: 'mb-11111111-1111-4111-8111-111111111111', kind: 'album', title: 'MB Album', subtitle: 'Artist' },
              { id: 'mb-22222222-2222-4222-8222-222222222222', kind: 'artist', title: 'MB Artist', uri: mbArt },
              { kind: 'song', title: 'MB Recording', uri: mbRec },
              { kind: 'song', title: 'Spotify Cut', page: spTrk },
              { kind: 'song', title: 'TIDAL Cut', page: tdTrk },
              { id: 'lib-1', track_id: 1, kind: 'song', title: 'Library Cut' },
            ],
          }));
          await page.route('**/v1/item/**', (r) => {
            const url = new URL(r.request().url());
            if (url.pathname.includes('/song/mb-')) {
              return json(r, {
                kind: 'song',
                id: 'mb-33333333-3333-4333-8333-333333333333',
                title: 'MB Recording',
                artist: { name: 'Artist' },
                uri: mbRec,
                songs: [{ no: 1, title: 'MB Recording', artist: 'Artist', uri: 'tidal:track:333', page: mbRec, id: 'mb-33333333-3333-4333-8333-333333333333' }],
                plays_from: { service: 'tidal', label: 'TIDAL' },
              });
            }
            return json(r, {
              kind: 'song',
              id: 'tidal-track:987654321',
              title: 'TIDAL Cut',
              artist: 'Sefa',
              canonical_uri: tdTrk,
              plays_from: { service: 'tidal', label: 'TIDAL' },
            });
          });
          await fx.go(page, `/person/${PK2}`);
          await page.waitForSelector('[data-ptagged="3"]');
          await page.evaluate(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }; });
          const roles = await page.$$eval('#ptaggedSec [data-ptagged]', (els) => els.map((el) => ({ role: el.getAttribute('role'), ext: el.lastElementChild?.tagName?.toLowerCase() === 'svg' })));
          check(
            roles[0].role === 'link' && roles[0].ext
              && roles[1].role === 'link' && roles[1].ext
              && roles[2].role === 'link' && roles[2].ext
              && roles.length === 3,
            `${tag}: phone without node/discover marks external vs internal Recently tagged rows (${JSON.stringify(roles)})`,
          );
          // (the songs that have a page here, MusicBrainz recording, TIDAL's and the library's, are song rows)
          const inSongs = await page.$$eval('#ptaggedSec [data-srow]', (els) => els.map((r) => [r.querySelector('.name')?.textContent.trim(), r.querySelector('[data-ssong]')?.getAttribute('href') || '']));
          check(inSongs.length === 3 && inSongs[0][0] === 'MB Recording' && /^\/song\/mb-/.test(inSongs[0][1]) && inSongs[1][0] === 'TIDAL Cut' && /^\/song\/tidal/.test(inSongs[1][1]) && inSongs[2][0] === 'Library Cut' && inSongs[2][1] === '/song/lib-1',
            `${tag}: phone Recently tagged draws the MB recording, TIDAL, and library songs as song rows (${JSON.stringify(inSongs)})`);
          for (const k of [0, 1, 3]) {
            await page.locator(`[data-ptagged="${k}"]`).click({ timeout: 2000 }).catch(() => {});
          }
          await sleep(60);
          const extCheck = await page.evaluate(() => ({ path: location.pathname, opened: window.__opened }));
          check(
            extCheck.path === `/person/${PK2}`
              && extCheck.opened[0] === mbAlb
              && extCheck.opened[1] === mbArt
              && extCheck.opened[2] === spTrk,
            `${tag}: phone Recently tagged opens MB album/artist and Spotify externally without 404 navigation (${JSON.stringify(extCheck)})`,
          );
          await page.locator('#ptaggedSec [data-srow="0"] [data-smore]').click();
          await page.getByRole('menuitem', { name: 'Go to song page' }).click({ timeout: 5000 });
          const keptMbInternal = await until(() => page.evaluate(() => /^\/song\/mb-/.test(location.pathname)));
          check(!!keptMbInternal, `${tag}: phone Recently tagged keeps MB recording song internal`);
          await fx.go(page, `/person/${PK2}`);
          await page.waitForSelector('#ptaggedSec [data-srow="1"] [data-smore]');
          await page.locator('#ptaggedSec [data-srow="1"] [data-smore]').click();
          await page.getByRole('menuitem', { name: 'Go to song page' }).click({ timeout: 5000 });
          const keptTidalInternal = await until(() => page.evaluate(() => /^\/song\/tidal/.test(location.pathname)));
          check(!!keptTidalInternal, `${tag}: phone Recently tagged keeps TIDAL song internal`);
          await page.unroute('**/v1/item/**');
          await page.unroute(`**/v1/profiles/${PK2}`);
          shPhoneMode = false;
        }

        // ---- 4. Smart collection: stickyHead Play appears on scroll ----
        await fx.go(page, '/smart/s1');
        await page.waitForSelector('#smplay');
        await page.evaluate(() => { const m = document.querySelector('#main'); m.scrollTop = 600; });
        const smartSticky = await until(() => page.evaluate(() => { const s = document.querySelector('.stickyhead'); return s && !s.hidden && !!s.querySelector('[data-sticky-play]'); }));
        check(!!smartSticky, `${tag}: smart collection shows stickyHead Play on scroll`);
        if (mobile) await page.screenshot({ path: path.join(SHOTS, `after-smart-sticky-${tag}.png`) });

        check(!state.errors.length, `${tag}: no page errors ${state.errors.join('; ')}`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
