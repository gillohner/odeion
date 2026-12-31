// Phase 4: Home social rows (From people you follow, New collections, People with similar taste),
// desktop Search Discover Explore per-section loading + partial-failure retry, phoneSearch skipping
// Explore, phone tapping reason actor opening Person page instead of playing, Person page retry on
// tagged_error, Follow/Unfollow keyboard focus preservation, and listener Discover isolation.
//   node tools/ui-phase4-discover-home.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phase4-discover-shots'));
fs.mkdirSync(shots, { recursive: true });

let passed = 0; let failed = 0;
const check = (cond, msg) => { if (cond) { console.log(`ok   ${msg}`); passed++; } else { console.log(`FAIL ${msg}`); failed++; } };

const ANA = 'bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo';
const BEN = 'dgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo';

const genreTrack = {
  ...fx.track,
  id: 99,
  title: 'Autobahn Groove',
  album_artist: 'Elektronische Musik',
  genres: ['Krautrock'],
};

const folItem = {
  uri: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69',
  page: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69',
  title: 'King Tubby Meets Rockers Uptown',
  artist: 'Augustus Pablo',
  kind: 'track',
  reason: 'tagged #dub by Ana',
  actor: { id: ANA, name: 'Ana', following: true, known: true },
};

const anaCol = {
  user: ANA,
  id: '0000000000001',
  link: `pubky://${ANA}/pub/social/v1/posts/0000000000001`,
  name: 'Sunday Dub',
  items: 6,
  covers: [],
  updated_at: 1734900000,
  owner: { id: ANA, name: 'Ana', following: true, known: true },
  reason: 'shared by Ana',
};

const benCol = {
  user: BEN,
  id: '0000000000002',
  link: `pubky://${BEN}/pub/social/v1/posts/0000000000002`,
  name: 'Late Night Dub',
  items: 4,
  covers: [],
  updated_at: 1734800000,
  owner: { id: BEN, name: 'Ben', following: false, known: true },
  reason: 'shared by Ben',
};

const benPerson = {
  id: BEN,
  name: 'Ben',
  following: false,
  known: true,
  tags: ['dub', 'roots'],
  reason: 'Tagged #dub too',
};

// Real API omits empty arrays (collections, people, tags) where inapplicable.
const secTags = { section: 'tags', tags: [['dub', 7], ['roots', 3]] };
const secFollowing = { section: 'following', items: [folItem], collections: [anaCol] };
const secNewCols = { section: 'new-collections', collections: [benCol] };
const secPeople = { section: 'similar-people', people: [benPerson] };

const quietSec = (section, note) => ({ body: { section, note } });

function homeAndExploreFixtures() {
  return {
    '/library/home': { body: { recently_played: [genreTrack], recently_added: [genreTrack], forgotten: [] } },
    '/discover/explore/tags': { body: secTags },
    '/discover/explore/following': { body: secFollowing },
    '/discover/explore/new-collections': { body: secNewCols },
    '/discover/explore/similar-people': { body: secPeople },
    '/discover/explore/trending-songs': quietSec('trending-songs', 'Nothing trending this week.'),
    '/discover/explore/trending-albums': quietSec('trending-albums', 'Nothing trending this week.'),
    '/discover/explore/trending-artists': quietSec('trending-artists', 'Nothing trending this week.'),
    '/discover/explore/concerts': quietSec('concerts', 'No concerts near you.'),
    '/discover/explore/podcasts': quietSec('podcasts', 'No podcasts yet.'),
    '/home/yours': quietSec('yours', 'Nothing tagged yet.'),
    '/discover/explore/new': quietSec('new', 'Nothing new yet.'),
    [`/profiles/${ANA}`]: {
      body: {
        id: ANA, name: 'Ana', known: true, following: true, followers: 3, following_count: 2,
        profile_url: `https://pubky.app/profile/${ANA}`,
        tags: [['dub', 4]],
        tagged: [{ id: 't-1', uri: folItem.uri, title: 'King Tubby Meets Rockers Uptown', subtitle: 'Augustus Pablo', kind: 'song' }],
      },
    },
    [`/profiles/${BEN}`]: {
      body: {
        id: BEN, name: 'Ben', known: true, following: false, followers: 1, following_count: 1,
        profile_url: `https://pubky.app/profile/${BEN}`,
        tags: [['dub', 2]],
        tagged: [],
      },
    },
    [`/shared/${ANA}/playlists`]: { body: [anaCol] },
    [`/shared/${BEN}/playlists`]: { body: [benCol] },
    [`/shared/${BEN}/playlists/0000000000002`]: {
      body: { summary: benCol, play_from: { items: [] } },
    },
  };
}

const overflowX = (page) => page.evaluate(() => {
  const m = document.getElementById('main');
  return Math.max(document.documentElement.scrollWidth - window.innerWidth, m ? m.scrollWidth - m.clientWidth : 0);
});

const shotFull = async (page, filePath) => {
  const sz = page.viewportSize() || { width: 1280, height: 900 };
  const needed = await page.evaluate(() => {
    const m = document.getElementById('main');
    const top = document.querySelector('.topbar')?.getBoundingClientRect().height || 64;
    const foot = (document.querySelector('.player')?.getBoundingClientRect().height || 72) + (document.querySelector('#bottomnav')?.getBoundingClientRect().height || 0);
    return Math.ceil((m ? m.scrollHeight : document.body.scrollHeight) + top + foot + 32);
  });
  await page.setViewportSize({ width: sz.width, height: Math.max(sz.height, needed) });
  await page.screenshot({ path: filePath, fullPage: true });
  await page.setViewportSize(sz);
};

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Desktop (1280px): Home social rows, Follow/Unfollow + failed Follow + keyboard focus,
    //    clicking actor in reason, opening collection tile, Person tagged_error retry,
    //    and Discover Explore per-section loading + partial failure retry.
    {
      const tag = '1280 desktop';
      const fixtures = homeAndExploreFixtures();
      let failFollowOnce = false;
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [genreTrack], fixtures });
      await page.route(`**/v1/profiles/${BEN}/follow`, async (route) => {
        const m = route.request().method();
        state.hits.push({ v: `/profiles/${BEN}/follow`, m });
        if (failFollowOnce && m === 'PUT') {
          failFollowOnce = false;
          return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Homeserver busy' }) });
        }
        if (state.fixtures[`/profiles/${BEN}`]) {
          state.fixtures[`/profiles/${BEN}`] = {
            body: { ...state.fixtures[`/profiles/${BEN}`].body, following: m === 'PUT' },
          };
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: BEN, following: m === 'PUT' }) });
      });

      await fx.go(page, '/search');
      await page.locator('#ex-similar-people .hperson-row').first().waitFor();
      await page.locator('#ex-following [data-hcol]').first().waitFor();
      await page.locator('#ex-new-collections [data-hcol]').first().waitFor();

      const tagsHead = await page.locator('#ex-tags .section-head h3').innerText();
      check(tagsHead === 'Tags to explore', `${tag}: Tags row titled "Tags to explore" (${tagsHead})`);
      check(await page.locator('#ex-following .hreason').innerText() === 'tagged #dub by Ana', `${tag}: From people you follow shows song reason`);
      check((await page.locator('#ex-following [data-hcol]').innerText()).includes('Sunday Dub') && (await page.locator('#ex-following [data-hcol]').innerText()).includes('shared by Ana'), `${tag}: From people you follow shows followed collection + author`);
      check((await page.locator('#ex-new-collections [data-hcol]').innerText()).includes('Late Night Dub') && (await page.locator('#ex-new-collections [data-hcol]').innerText()).includes('shared by Ben'), `${tag}: New collections shows public collection + author`);
      const followBtn = page.locator(`#ex-similar-people [data-hfollow="${BEN}"]`);
      const rowLabel = await page.locator(`#ex-similar-people [data-hperson="${BEN}"]`).getAttribute('aria-label');
      const btnLabel = await followBtn.getAttribute('aria-label');
      check(rowLabel && rowLabel.includes('Ben') && rowLabel.includes('Tagged #dub too'), `${tag}: person row aria-label includes reason (${rowLabel})`);
      check(btnLabel === 'Follow Ben', `${tag}: Follow button aria-label names person (${btnLabel})`);
      check((await overflowX(page)) <= 0, `${tag}: Discover has no horizontal overflow`);
      await shotFull(page, path.join(shots, '1280-discover-social.png'));

      // Partial Discover row (`partial: true`) is NOT kept in homeCache (`g N2`)
      state.fixtures['/discover/explore/similar-people'] = { body: { section: 'similar-people', partial: true, people: [{ ...benPerson, follow_known: false }] } };
      await fx.go(page, '/search');
      await page.locator(`#ex-similar-people [data-hperson="${BEN}"]`).waitFor();
      check((await page.locator(`#ex-similar-people [data-hfollow="${BEN}"]`).count()) === 0, `${tag}: follow_known === false omits Follow button`);
      state.fixtures['/discover/explore/similar-people'] = { body: secPeople };
      await page.locator('.sidebar .nav-item[data-view="library"]').click();
      await page.locator('#main').waitFor();
      await page.locator('.sidebar .nav-item[data-view="search"]').click();
      await page.locator(`#ex-similar-people [data-hfollow="${BEN}"]`).waitFor();
      check(true, `${tag}: partial row is not kept in homeCache across menu round trip`);

      // Fresh Discover load -> open Ben -> follow on Person page -> return via Discover menu -> cache cleared! (`t 3`)
      await fx.go(page, '/search');
      await page.locator(`#ex-similar-people [data-hfollow="${BEN}"]`).waitFor();
      await page.locator('#ex-similar-people .hperson-row .name').first().click();
      await page.locator('#main h1').filter({ hasText: 'Ben' }).waitFor();
      state.fixtures['/discover/explore/similar-people'] = { body: { section: 'similar-people', people: [{ ...benPerson, following: true }] } };
      await page.locator('#pfollow').click();
      await page.waitForFunction(() => document.querySelector('#pfollow')?.getAttribute('aria-pressed') === 'true');
      await page.locator('.sidebar .nav-item[data-view="search"]').click();
      await page.locator(`#ex-similar-people [data-hfollow="${BEN}"][aria-pressed="true"]`).waitFor();
      check(true, `${tag}: fresh Discover -> Person #pfollow clears Home cache so returning by menu shows Following without reload`);

      // Separate round trip testing Discover's own Follow/Unfollow button (`t 3`, `t 5`): Enter unfollows, Space refollows, menu round trip proves homeCache cleared, failed Follow keeps Follow
      state.fixtures['/discover/explore/similar-people'] = { body: secPeople };
      const homeFollowBtn = page.locator(`#ex-similar-people [data-hfollow="${BEN}"]`);
      await homeFollowBtn.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction((id) => {
        const b = document.querySelector(`[data-hfollow="${id}"]`);
        return b && b.getAttribute('aria-pressed') === 'false';
      }, BEN);
      check(await page.evaluate((id) => document.activeElement?.dataset?.hfollow === id, BEN), `${tag}: Unfollow via Enter on Discover keeps keyboard focus`);
      check((await homeFollowBtn.getAttribute('aria-label')) === 'Follow Ben', `${tag}: aria-label switches to Follow Ben`);
      await page.keyboard.press('Space');
      await page.waitForFunction((id) => {
        const b = document.querySelector(`[data-hfollow="${id}"]`);
        return b && b.getAttribute('aria-pressed') === 'true';
      }, BEN);
      // Update fixture to the OPPOSITE state (`following: false`) and navigate away & back via sidebar menu: must NOT serve stale `homeCache`
      state.fixtures['/discover/explore/similar-people'] = { body: { section: 'similar-people', people: [{ ...benPerson, following: false }] } };
      await page.locator('.sidebar .nav-item[data-view="library"]').click();
      await page.locator('#main h1, #main h2').first().waitFor();
      await page.locator('.sidebar .nav-item[data-view="search"]').click();
      await page.locator(`#ex-similar-people [data-hfollow="${BEN}"][aria-pressed="false"]`).waitFor();
      check(true, `${tag}: Discover Follow clears homeCache across menu round trip (Albums -> Discover)`);
      // Re-follow on Discover -> unfollow -> failed Follow keeps Follow
      state.fixtures['/discover/explore/similar-people'] = { body: secPeople };
      const homeFollowAfter = page.locator(`#ex-similar-people [data-hfollow="${BEN}"]`);
      await homeFollowAfter.focus();
      failFollowOnce = true;
      await page.keyboard.press('Enter');
      await page.locator('.toast.error').waitFor();
      check((await homeFollowAfter.getAttribute('aria-pressed')) === 'false' && (await homeFollowAfter.innerText()).includes('Follow'), `${tag}: failed Follow stays Follow with toast error`);

      // Pointer-focused collection tile ignores Space; keyboard-focused opens Shared collection
      {
        const tile = page.locator('#ex-new-collections [data-hcol]').first();
        const box = await tile.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await tile.focus();
        await page.mouse.move(2, 2);
        await page.mouse.up();
        await page.keyboard.press('Space');
        await page.waitForTimeout(150);
        check(new URL(page.url()).pathname === '/search', `${tag}: pointer-focused collection tile ignores Space (${new URL(page.url()).pathname})`);
        if (new URL(page.url()).pathname !== '/search') {
          await page.goBack();
          await page.locator('#ex-new-collections [data-hcol]').first().waitFor();
        }
        await page.locator('#ex-new-collections [data-hcol]').first().evaluate((el) => el.blur());
        await page.locator('#ex-new-collections [data-hcol]').first().focus();
        await page.keyboard.press('Space');
        await page.locator('#main h1').filter({ hasText: 'Late Night Dub' }).waitFor();
        check(new URL(page.url()).pathname === `/shared/${BEN}/0000000000002`, `${tag}: keyboard Space on collection tile opens Shared collection`);
      }

      // 1-click Play button on Discover & Tag page shared collection tiles plays in place without navigating
      {
        const libItem = { uri: genreTrack.canonical_uri, title: genreTrack.title, artist: genreTrack.album_artist, album: genreTrack.album.title, duration_ms: genreTrack.duration_ms, track_id: genreTrack.id, plays_from: { service: 'library', label: 'Your library' } };
        state.fixtures[`/library/tracks/${genreTrack.id}`] = { body: genreTrack };
        state.fixtures[`/shared/${BEN}/playlists/0000000000002`] = { body: { summary: benCol, entries: [{ kind: 'track', uri: libItem.uri }], play_from: { items: [libItem] } } };
        state.fixtures[`/shared/${ANA}/playlists/0000000000001`] = { body: { summary: anaCol, entries: [{ kind: 'track', uri: libItem.uri }], play_from: { items: [libItem] } } };
        state.fixtures['/home/tag'] = { body: { section: 'tag', items: [folItem], collections: [anaCol], tags: [['dub', 7]] } };
        await fx.go(page, '/search');
        const playBtn = page.locator('#ex-new-collections [data-hcol="0"] [data-hcolplay="0"]');
        const hasBtn = await playBtn.waitFor({ state: 'attached', timeout: 3000 }).then(() => true, () => false);
        check(hasBtn, `${tag}: Discover shared collection tile has 1-click Play button`);
        if (hasBtn) {
          const hits0 = state.hits.length;
          await page.locator('#ex-new-collections [data-hcol="0"]').hover();
          await playBtn.click();
          await page.waitForFunction(() => (document.querySelector('#np')?.innerText || '').includes('Autobahn Groove'), null, { timeout: 5000 });
          const fetched = state.hits.slice(hits0).some((h) => h.m === 'GET' && h.v === `/shared/${BEN}/playlists/0000000000002`);
          check(fetched && new URL(page.url()).pathname === '/search', `${tag}: Discover shared collection Play starts playback without leaving /search`);
        }
        await fx.go(page, '/tag/dub');
        const tagPlayBtn = page.locator('#tagbody [data-hcol="0"] [data-hcolplay="0"]');
        const hasTagBtn = await tagPlayBtn.waitFor({ state: 'attached', timeout: 3000 }).then(() => true, () => false);
        check(hasTagBtn, `${tag}: Tag page shared collection tile has 1-click Play button`);
        if (hasTagBtn) {
          const hits1 = state.hits.length;
          await tagPlayBtn.focus();
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => (document.querySelector('#np')?.innerText || '').includes('Autobahn Groove'), null, { timeout: 5000 });
          const fetchedTag = state.hits.slice(hits1).some((h) => h.m === 'GET' && h.v === `/shared/${ANA}/playlists/0000000000001`);
          check(fetchedTag && new URL(page.url()).pathname === '/tag/dub', `${tag}: Tag page shared collection Play activates on keyboard Enter without leaving /tag/dub`);
        }
        state.fixtures[`/shared/${BEN}/playlists/0000000000002`] = { body: { summary: benCol, play_from: { items: [] } } };
      }

      // Person page #pfollow clears Home cache & sets aria-pressed cleanly
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#pfollow').waitFor();
      let anaFollowing = false;
      await page.route(`**/v1/profiles/${ANA}/follow`, async (route) => {
        const m = route.request().method();
        anaFollowing = m === 'PUT';
        state.fixtures[`/profiles/${ANA}`] = {
          body: {
            id: ANA, name: 'Ana', known: true, following: anaFollowing, followers: 3, following_count: 2,
            profile_url: `https://pubky.app/profile/${ANA}`,
            tags: [['dub', 4]],
            tagged: [{ id: 't-1', uri: folItem.uri, title: 'King Tubby Meets Rockers Uptown', subtitle: 'Augustus Pablo', kind: 'song' }],
          },
        };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: ANA, following: anaFollowing }) });
      });
      await page.locator('#pfollow').click();
      await page.waitForFunction(() => document.querySelector('#pfollow')?.getAttribute('aria-pressed') === 'false');
      check(true, `${tag}: Person #pfollow toggles Following cleanly`);
      state.fixtures[`/profiles/${ANA}`] = homeAndExploreFixtures()[`/profiles/${ANA}`];

      // Person page with follow_known: false keeps Follow button + Try again note, and Retry updates actions & tags (`g N1`, `t 13`)
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          id: ANA, name: 'Ana', known: true, following: false, follow_known: false, followers: 3, following_count: 2,
          profile_url: `https://pubky.app/profile/${ANA}`,
          tags: [], tagged: [], tagged_error: 'Pinakes timed out',
        },
      };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#pfollow[aria-pressed="false"]').waitFor();
      await page.locator('#pfollowNote', { hasText: 'Could not check whether you follow them.' }).waitFor();
      await page.locator('#pfollowRetry').waitFor();
      check(true, `${tag}: Person page with follow_known=false keeps neutral Follow + Could not check note`);
      state.fixtures[`/profiles/${ANA}`] = homeAndExploreFixtures()[`/profiles/${ANA}`];
      await page.locator('#ptagretry').focus();
      await page.keyboard.press('Enter');
      await page.locator('#ptaggedSec').getByText('King Tubby Meets Rockers Uptown').waitFor();
      await page.locator('#pfollow[aria-pressed="true"]').waitFor();
      check((await page.locator('#pfollowNote').count()) === 0, `${tag}: Person #ptagretry redraws actions alongside tagged section`);
      check(await page.evaluate(() => !!document.activeElement?.closest('#ptaggedSec')), `${tag}: Person #ptagretry keeps focus on tagged section`);

      // Press on #pfollowRetry directly when follow_known=false and tags are loaded: updates to Following without clobbering tags (`t 15`, `g L2`)
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          ...homeAndExploreFixtures()[`/profiles/${ANA}`].body,
          following: false,
          follow_known: false,
        },
      };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#pfollowRetry').waitFor();
      state.fixtures[`/profiles/${ANA}`] = homeAndExploreFixtures()[`/profiles/${ANA}`];
      await page.locator('#pfollowRetry').click();
      await page.locator('#pfollow[aria-pressed="true"]').waitFor();
      check((await page.locator('#pfollowNote').count()) === 0 && await page.locator('#ptaggedSec').getByText('King Tubby Meets Rockers Uptown').isVisible(), `${tag}: clicking #pfollowRetry restores Following & keeps healthy tags`);

      // Retry when known=false -> known=true triggers full render(); retry where tags fail while Following was known preserves Following (`g L2`, `g L3`)
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          id: ANA, name: 'bgjx…xexo', known: false, following: false, follow_known: false, followers: 0, following_count: 0,
          profile_url: `https://pubky.app/profile/${ANA}`,
          tags: [], tagged: [], tagged_error: 'Pubky did not answer.',
        },
      };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#main').getByText('No Pubky profile found.').waitFor();
      state.fixtures[`/profiles/${ANA}`] = homeAndExploreFixtures()[`/profiles/${ANA}`];
      await page.locator('#pfollowRetry').click();
      await page.locator('#main h1').filter({ hasText: 'Ana' }).waitFor();
      check((await page.locator('#main').getByText('No Pubky profile found.').count()) === 0 && await page.locator('#pfollow[aria-pressed="true"]').isVisible(), `${tag}: Person known=false -> known=true retry re-renders full profile`);
      // Known Following stays Following when tag retry gets follow_known=false (`g L2` Case a)
      state.fixtures[`/profiles/${ANA}`] = {
        body: { ...homeAndExploreFixtures()[`/profiles/${ANA}`].body, tags: [], tagged: [], tagged_error: 'Pinakes timed out' },
      };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#ptagretry').waitFor();
      state.fixtures[`/profiles/${ANA}`] = {
        body: { ...homeAndExploreFixtures()[`/profiles/${ANA}`].body, following: false, follow_known: false },
      };
      await page.locator('#ptagretry').click();
      await page.locator('#ptaggedSec').getByText('King Tubby Meets Rockers Uptown').waitFor();
      check((await page.locator('#pfollow').getAttribute('aria-pressed')) === 'true' && (await page.locator('#pfollowNote').count()) === 0, `${tag}: tag retry with follow_known=false keeps existing Following button`);

      // Signed-out owner without a contact sees NO #pfollowNote (`g L4`), also while the node hasn't said yet who is signed in
      let whoIs = fx.held(); state.delay = (v) => (v === '/pubky' ? whoIs.wait : 0);
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          id: ANA, name: 'bgjx…xexo', known: false, following: false, follow_known: false, followers: 0, following_count: 0,
          profile_url: `https://pubky.app/profile/${ANA}`,
          tags: [], tagged: [], tagged_error: 'Set the upstream contact in Settings to load tags from Pubky.',
        },
      };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#ptaggedSec').getByText('Set the upstream contact in Settings').waitFor();
      check((await page.locator('#pfollowNote').count()) === 0, `${tag}: signed-out owner without contact omits #pfollowNote before it is known who is signed in`);
      await fx.landed(page, /\/v1\/pubky$/, whoIs.go);
      check((await page.locator('#pfollowNote').count()) === 0, `${tag}: signed-out owner without contact omits #pfollowNote`);
      // Signed in, the same page has the note once that is known
      whoIs = fx.held(); state.fixtures['/pubky'] = { body: { user: BEN } };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#ptaggedSec').getByText('Set the upstream contact in Settings').waitFor();
      await fx.landed(page, /\/v1\/pubky$/, whoIs.go);
      check(await page.locator('#pfollowNote').waitFor({ timeout: 5000 }).then(() => true, () => false), `${tag}: signed-in owner without contact gets #pfollowNote`);
      delete state.fixtures['/pubky']; state.delay = 0;
      state.fixtures[`/profiles/${ANA}`] = homeAndExploreFixtures()[`/profiles/${ANA}`];

      // Change 6: Try again on the person page brings counts and picture when follow_known was already true or known changed
      const anaPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
      await page.route(`**/v1/profiles/${ANA}/avatar*`, (r) => r.fulfill({ contentType: 'image/png', body: anaPng }));
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          ...homeAndExploreFixtures()[`/profiles/${ANA}`].body,
          tags: [], tagged: [], tagged_error: 'Pinakes timed out',
        },
      };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#ptagretry').waitFor();
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          ...homeAndExploreFixtures()[`/profiles/${ANA}`].body,
          avatar: `/v1/profiles/${ANA}/avatar`,
          followers: 12,
          following_count: 7,
        },
      };
      await page.locator('#ptagretry').click();
      await page.locator('#main').getByText('12 followers · 7 following').waitFor();
      const hasPic = await page.locator('.hero.person .art img').count();
      check(hasPic === 1, `${tag}: Try again on the person page brings counts and picture`);
      // r8 Change 3: Try again that gets a poorer answer (without Nexus: counts 0, no picture, follow_known: false)
      // keeps name, picture, counts, and Following while redrawing the tags section that succeeded.
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          ...homeAndExploreFixtures()[`/profiles/${ANA}`].body,
          avatar: `/v1/profiles/${ANA}/avatar`,
          followers: 12,
          following_count: 7,
          following: true,
          follow_known: true,
          tags: [], tagged: [], tagged_error: 'Pinakes timed out',
        },
      };
      await fx.go(page, `/person/${ANA}`);
      await page.locator('#ptagretry').waitFor();
      state.fixtures[`/profiles/${ANA}`] = {
        body: {
          ...homeAndExploreFixtures()[`/profiles/${ANA}`].body,
          name: 'Ana',
          known: true,
          avatar: null,
          followers: 0,
          following_count: 0,
          following: false,
          follow_known: false,
        },
      };
      await page.locator('#ptagretry').click();
      await page.locator('#ptaggedSec').getByText('King Tubby Meets Rockers Uptown').waitFor();
      check(
        (await page.locator('#main').innerText()).includes('12 followers · 7 following')
          && (await page.locator('.hero.person .art img').count()) === 1
          && (await page.locator('#pfollow').getAttribute('aria-pressed')) === 'true',
        `${tag}: Try again that gets a poorer answer keeps name, picture, counts and Following`,
      );
      await page.unroute(`**/v1/profiles/${ANA}/avatar*`);
      state.fixtures[`/profiles/${ANA}`] = homeAndExploreFixtures()[`/profiles/${ANA}`];

      // Change 5 + r8 Change 4: one partial line ("Some of this could not be loaded."), including on empty partial rows
      state.fixtures['/discover/explore/new-collections'] = { body: { ...secNewCols, partial: true } };
      state.fixtures['/discover/explore/similar-people'] = { body: { ...secPeople, partial: true } };
      state.fixtures['/discover/explore/following'] = { body: { section: 'following', items: [], collections: [], note: 'Nobody you follow has tagged music lately.', partial: true } };
      await fx.go(page, '/search');
      await page.locator('#ex-new-collections .hfail', { hasText: 'Some of this could not be loaded.' }).waitFor();
      await page.locator('#ex-similar-people .hfail', { hasText: 'Some of this could not be loaded.' }).waitFor();
      await page.locator('#ex-following .hfail', { hasText: 'Some of this could not be loaded.' }).waitFor();
      check(await page.locator('#ex-following [data-hretry]').isVisible(), `${tag}: an empty partial row offers Try again`);
      state.fixtures['/discover/explore/new-collections'] = { body: secNewCols };
      await page.locator('#ex-new-collections [data-hretry]').click();
      await page.locator('#ex-new-collections .hfail').waitFor({ state: 'detached' });
      check(true, `${tag}: a partial row says that something is missing, with Try again`);
      state.fixtures['/discover/explore/similar-people'] = { body: secPeople };
      state.fixtures['/discover/explore/following'] = homeAndExploreFixtures()['/discover/explore/following'];

      // Desktop Search Discover Explore: checks all 4 populated sections, then partial failure single-row retry
      await fx.go(page, '/search');
      await page.locator('#ex-similar-people .hperson-row').first().waitFor();
      await page.locator('#ex-following [data-hcol]').first().waitFor();
      await page.locator('#ex-new-collections [data-hcol]').first().waitFor();
      await page.locator('#ex-tags [data-tag-open="dub"]').waitFor(); // (every row is read by itself, in any order)
      check(await page.locator('#ex-tags [data-tag-open="dub"]').isVisible(), `${tag}: Discover tags shows #dub`);
      check((await page.locator('#ex-following').innerText()).includes('King Tubby') && (await page.locator('#ex-following').innerText()).includes('Sunday Dub'), `${tag}: Discover following shows track + collection`);
      check((await page.locator('#ex-new-collections').innerText()).includes('Late Night Dub'), `${tag}: Discover new-collections shows collection`);
      check((await page.locator('#ex-similar-people').innerText()).includes('Tagged #dub too'), `${tag}: Discover similar-people shows Ben + reason`);
      await shotFull(page, path.join(shots, '1280-discover.png'));

      // Reload Search with ONLY following failing: other 3 rows remain visible, Try again reloads ONLY following
      state.fixtures['/discover/explore/following'] = { status: 502, body: { error: 'Pinakes down' } };
      await fx.go(page, '/albums'); await page.locator('#main').waitFor();
      await fx.go(page, '/search');
      await page.locator('#ex-following [data-hretry]').waitFor();
      await page.locator('#ex-similar-people .hperson-row').first().waitFor();
      await page.locator('#ex-tags [data-tag-open="dub"]').waitFor();
      await page.locator('#ex-new-collections [data-hcol]').first().waitFor();
      check(await page.locator('#ex-tags [data-tag-open="dub"]').isVisible() && await page.locator('#ex-new-collections [data-hcol]').isVisible() && await page.locator('#ex-similar-people [data-hperson]').isVisible(), `${tag}: partial Discover failure keeps the three healthy rows visible`);
      await page.screenshot({ path: path.join(shots, '1280-discover-partial-error.png') });
      const hitsBefore = (k) => state.hits.filter((h) => h.v === `/discover/explore/${k}` && h.m === 'GET').length;
      const before = Object.fromEntries(['tags', 'following', 'new-collections', 'similar-people'].map((k) => [k, hitsBefore(k)]));
      await page.locator('#ex-following [data-hretry]').focus();
      await page.keyboard.press('Enter');
      await page.locator('#ex-following [data-hretry]').waitFor();
      await page.waitForTimeout(150);
      check(hitsBefore('following') === before.following + 1 && hitsBefore('tags') === before.tags && hitsBefore('new-collections') === before['new-collections'] && hitsBefore('similar-people') === before['similar-people'], `${tag}: Discover Try again retries ONLY the failed section`);
      check(await page.evaluate(() => !!document.activeElement?.matches('#ex-following [data-hretry]')), `${tag}: Discover Try again failing keeps focus on retry button`);
      state.fixtures['/discover/explore/following'] = { body: secFollowing };
      await page.keyboard.press('Enter');
      await page.locator('#ex-following').getByText('King Tubby Meets Rockers Uptown').waitFor();
      check(await page.evaluate(() => !!document.activeElement?.closest('#ex-following')), `${tag}: Discover Try again succeeding focuses section`);
      check(state.errors.length === 0, `${tag}: zero console/page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 2. Listener view on Discover Explore: sees populated Tags, Collections & People with NO Follow buttons
    {
      const tag = 'listener Discover';
      const fixtures = {
        ...homeAndExploreFixtures(),
        '/me': { body: { id: 'listener-1', name: 'Listener', role: 'listener', key: 'rgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo' } },
      };
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [genreTrack], fixtures });
      await fx.go(page, '/search');
      await page.locator('#ex-tags [data-tag-open="dub"]').waitFor();
      await page.locator('#ex-new-collections [data-hcol]').first().waitFor();
      await page.locator('#ex-similar-people .hperson-row').first().waitFor();
      check((await page.locator('#ex-similar-people [data-hfollow]').count()) === 0, `${tag}: listener sees no Follow buttons even when People row is populated`);
      check(state.errors.length === 0, `${tag}: zero page errors`);
      await context.close();
    }

    // 2b. Listener without `library` capability hides 1-click Play on shared collection tiles
    {
      const tag = 'listener without library';
      const fixtures = {
        ...homeAndExploreFixtures(),
        '/me': { body: { id: 'listener-nolib', name: 'Listener', role: 'listener', key: 'rgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo', can: ['session', 'zone_list', 'zone_use', 'collections', 'own'] } },
      };
      const { context, page, state } = await fx.create(browser, 1280, { tracks: [genreTrack], fixtures });
      await fx.go(page, '/search');
      await page.locator('#ex-new-collections [data-hcol]').first().waitFor();
      check((await page.locator('#ex-new-collections [data-hcolplay]').count()) === 0, `${tag}: Discover shared collection tile hides Play without library capability`);
      check(state.errors.length === 0, `${tag}: zero page errors`);
      await context.close();
    }

    // 3. Phone (360px): social Discover spacing, long 40-letter name wraps inside reason without overlapping ⋯ button,
    //    tapping .hactor opens Person without queuing/playing.
    {
      const tag = '360 phone';
      const fixtures = homeAndExploreFixtures();
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, tracks: [genreTrack], fixtures });
      await fx.go(page, '/search');
      await page.locator('#ex-similar-people .hperson-row').first().waitFor();
      await page.locator('#ex-following .hactor').first().waitFor();
      const actorBox = await page.locator('#ex-following .hactor').first().boundingBox();
      check(actorBox && actorBox.height >= 44 && actorBox.width >= 44, `${tag}: reason actor .hactor has 44x44 tap box (${actorBox && Math.round(actorBox.width)}x${actorBox && Math.round(actorBox.height)})`);
      const reasonGap = await page.evaluate(() => {
        const row = document.querySelector('#ex-following .srow');
        const sub = row && row.querySelector('.sub:not(.hreason)');
        const rs = row && row.querySelector('.sub.hreason');
        if (!sub || !rs) return null;
        const sr = sub.getBoundingClientRect();
        const rr = rs.getBoundingClientRect();
        return { artistToReason: Math.round(rr.top - sr.bottom), reasonHeight: Math.round(rr.height), rowBottomGap: Math.round(row.getBoundingClientRect().bottom - rr.bottom) };
      });
      check(reasonGap && reasonGap.reasonHeight <= 24 && reasonGap.artistToReason >= 0 && reasonGap.artistToReason <= 6 && reasonGap.rowBottomGap <= 18, `${tag}: reason row keeps normal line distance without empty strip (${JSON.stringify(reasonGap)})`);
      check((await overflowX(page)) <= 0, `${tag}: phone Discover has no horizontal overflow`);
      await shotFull(page, path.join(shots, '360-discover-social.png'));

      // Tap near top edge of .hactor: opens Ana without hitting /queue, /play, /discover/play, or /zones/*/load, and keeps #np idle
      const playReqCount = () => state.hits.filter((h) => h.v.startsWith('/queue') || h.v.startsWith('/play') || h.v === '/discover/play' || /^\/zones\/[^/]+\/(queue|load)/.test(h.v)).length;
      const queueHitsBefore = playReqCount();
      await page.touchscreen.tap(actorBox.x + actorBox.width / 2, actorBox.y + 4);
      await page.locator('#main h1').filter({ hasText: 'Ana' }).waitFor();
      const queueHitsAfter = playReqCount();
      const playerEmpty = await page.evaluate(() => document.querySelector('#np .np-title')?.textContent?.trim() === 'Nothing playing');
      check(new URL(page.url()).pathname === `/person/${ANA}` && queueHitsAfter === queueHitsBefore && playerEmpty, `${tag}: tapping upper edge of .hactor on phone opens Ana without queuing or playing`);
      const personGap = await page.evaluate(() => {
        const btn = document.querySelector('#pfollowArea #pfollow');
        const st = document.querySelector('.hero.person #pfollowArea + p.muted');
        return btn && st ? Math.round(st.getBoundingClientRect().top - btn.getBoundingClientRect().bottom) : null;
      });
      check(personGap != null && personGap >= 8, `${tag}: Person follower stats stay clear of Following button (gap=${personGap}px)`);
      await page.screenshot({ path: path.join(shots, '360-person.png') });

      // 40-letter name in reason wraps inside row column and never overlaps row ⋯ menu button at 360px
      const longActor = 'W'.repeat(40);
      state.fixtures['/discover/explore/following'] = {
        body: {
          section: 'following',
          items: [{ ...folItem, reason: `tagged #dub by ${longActor}`, actor: { id: ANA, name: longActor, following: true, known: true } }],
        },
      };
      await fx.go(page, '/tracks'); await page.locator('.tracks').waitFor();
      await fx.go(page, '/search');
      await page.locator('#ex-following .hactor').first().waitFor();
      const longBoxes = await page.evaluate(() => {
        const a = document.querySelector('#ex-following .hactor')?.getBoundingClientRect();
        const m = document.querySelector('#ex-following [data-smore]')?.getBoundingClientRect();
        return a && m ? { actorRight: a.right, moreLeft: m.left, overlap: a.right > m.left } : null;
      });
      check(longBoxes && !longBoxes.overlap && (await overflowX(page)) <= 0, `${tag}: 40-char reason actor does not overlap ⋯ menu at 360px (${JSON.stringify(longBoxes)})`);

      await page.locator('#ex-tags [data-tag-open="dub"]').waitFor();
      await page.locator('#ex-similar-people .hperson-row').first().waitFor();
      check(await page.locator('#ex-tags [data-tag-open="dub"]').isVisible() && await page.locator('#ex-similar-people .hperson-row').first().isVisible(), `${tag}: responsive phone connected to node sees Discover Explore`);
      await shotFull(page, path.join(shots, '360-discover.png'));
      check(state.errors.length === 0, `${tag}: zero page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 4. Standalone phone mode without a node (`mode: 'phone'`): Search now shows Discover Explore rows cleanly
    {
      const tag = 'standalone phoneMode';
      const fixtures = {
        ...homeAndExploreFixtures(),
        '/info': { body: { name: 'Odeion Phone', version: 'test', mode: 'phone', capabilities: ['songs', 'search', 'downloads', 'home'], sources: ['tidal'], counts: {} } },
      };
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, tracks: [genreTrack], fixtures });
      await fx.go(page, '/');
      await page.locator('[data-bnav="search"]').tap();
      await page.locator('#main p').filter({ hasText: 'your music services at once' }).waitFor();
      check((await page.locator('#sexplore').count()) === 1, `${tag}: phoneMode Search shows #sexplore Discover page`);
      await page.locator('#ex-tags [data-tag-open="dub"]').waitFor();
      check(!(await page.locator('#main').innerText()).includes('Odeion node'), `${tag}: phoneMode Search has no 503 node error`);
      await page.screenshot({ path: path.join(shots, '360-search-phone.png') });
      check(state.errors.length === 0, `${tag}: zero page errors (${state.errors.join(' | ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
