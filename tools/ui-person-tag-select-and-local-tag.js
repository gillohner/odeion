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
        await page.keyboard.press('Escape');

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
