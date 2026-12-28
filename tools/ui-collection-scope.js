// Tags on albums and artists in collection editor and collection page.
//   node tools/ui-collection-scope.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname, '/tmp/pw/node_modules', '/scratch/cache/pw149/node_modules'] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [412, true]]) {
      const at = `${width}px`;
      let previewCalls = 0;
      let lastPreview = null;
      let savedBody = null;
      const savedLegacy = {
        id: 's-legacy',
        name: 'Legacy Dub',
        reach: 'me',
        tags: ['dub'],
        match: 'any',
        rules: [],
        matches: 'all',
        sort: 'random',
        limit: 100,
      };
      const items = [
        {
          uri: fx.SONG,
          title: fx.track.title,
          artist: 'Kiasmos',
          track: fx.track,
          track_id: 1,
          plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' },
        },
        {
          uri: 'https://tidal.com/track/70001',
          title: 'Deep Dub Track',
          artist: 'Tidal Creator',
          why: 'album tagged #dub by Ana',
          plays_from: { service: 'tidal', kind: 'track', id: '70001', label: 'TIDAL' },
        },
      ];
      const fixtures = {
        ...(mobile ? { '/info': { body: { name: 'Phone', version: '0', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'suggested-tags'] } } } : {}),
        '/tags': { body: { tags: [{ label: 'dub', count: 2 }] } },
        '/search/tags': { body: { mine: [{ label: 'dub', count: 2 }], others: [] } },
        '/smart': { body: [savedLegacy] },
        '/smart/s-legacy': { body: savedLegacy },
        '/smart/s-legacy/tracks': {
          body: {
            playlist: savedLegacy,
            matched: 1,
            tracks: [fx.track],
            items: [items[0]],
          },
        },
        '/smart/s-saved': {
          body: {
            id: 's-saved',
            name: 'Dub Everything',
            reach: 'me',
            tags: ['dub'],
            match: 'any',
            tag_albums: true,
            tag_artists: true,
            rules: [],
            matches: 'all',
            sort: 'random',
            limit: 100,
          },
        },
        '/smart/s-saved/tracks': {
          body: {
            playlist: {
              id: 's-saved',
              name: 'Dub Everything',
              reach: 'following',
              tags: ['dub'],
              match: 'any',
              tag_albums: true,
              tag_artists: true,
              rules: [],
              matches: 'all',
              sort: 'random',
              limit: 100,
            },
            matched: 2,
            tracks: [fx.track],
            items,
          },
        },
      };

      const { context, page } = await fx.create(browser, width, { mobile, tracks: [fx.track], fixtures });
      await page.route('**/v1/smart/preview', async (route) => {
        previewCalls++;
        lastPreview = JSON.parse(route.request().postData() || '{}');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            matched: lastPreview.tag_albums || lastPreview.tag_artists ? 2 : 1,
            unchecked: 0,
            tracks: [fx.track],
            items: lastPreview.tag_albums || lastPreview.tag_artists ? items : [items[0]],
          }),
        });
      });
      await page.route('**/v1/smart', async (route) => {
        if (route.request().method() === 'POST') {
          savedBody = JSON.parse(route.request().postData() || '{}');
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ id: 's-saved', ...savedBody }),
          });
        }
        return route.fallback();
      });

      // 1. Existing saved collection without switches stays unchecked until edited
      await fx.go(page, '/smart/s-legacy');
      await page.waitForSelector('#smedit');
      await page.click('#smedit');
      await page.waitForSelector('#smtagalbums');
      const legacyAlb = await page.isChecked('#smtagalbums');
      const legacyArt = await page.isChecked('#smtagartists');
      check(!legacyAlb && !legacyArt, `${at}: existing collection keeps tag_albums and tag_artists unchecked (${legacyAlb}, ${legacyArt})`);

      // 2. New collection defaults Albums ON and Artists OFF
      await fx.go(page, '/playlists');
      await page.waitForSelector('#smartnew');
      await page.click('#smartnew');
      await page.waitForSelector('#smtagalbums');
      const newAlb = await page.isChecked('#smtagalbums');
      const newArt = await page.isChecked('#smtagartists');
      check(newAlb && !newArt, `${at}: new collection defaults Albums ON and Artists OFF (${newAlb}, ${newArt})`);

      // Typing name or tag search triggers zero preview requests; pressing Enter on tag adds it and previews
      const beforeTyping = previewCalls;
      await page.fill('#smname', 'Dub Everything');
      await page.fill('#smtagq', 'du');
      await page.waitForTimeout(450);
      check(previewCalls === beforeTyping, `${at}: typing name or tag filter triggers zero preview requests`);

      await page.fill('#smtagq', 'dub');
      await page.press('#smtagq', 'Enter');
      await page.waitForTimeout(450);
      await page.click('[data-smreach="suggested"]');
      await page.waitForTimeout(450);
      const hiddenOnSuggested = await page.isHidden('#smtagalbums');
      check(hiddenOnSuggested, `${at}: scope checkboxes are hidden under Suggested reach`);
      await page.click('[data-smreach="me"]');
      await page.waitForTimeout(450);
      await page.check('#smtagartists');
      await page.waitForTimeout(450);
      check(lastPreview && lastPreview.tag_albums === true && lastPreview.tag_artists === true, `${at}: checking Artists updates preview payload (${JSON.stringify(lastPreview && { tag_albums: lastPreview.tag_albums, tag_artists: lastPreview.tag_artists })})`);
      if (mobile) {
        const heights = await page.$$eval('.smscope', (els) => els.map((e) => e.getBoundingClientRect().height));
        check(heights.length === 2 && heights.every((h) => h >= 44), `${at}: scope targets >= 44px (${JSON.stringify(heights)})`);
      }
      const ov = await page.evaluate(() => Math.max(document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth));
      check(ov <= 0, `${at}: editor fits viewport width (${ov})`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pr1-editor-${width}.png`), fullPage: true });

      // 3. Saving persists switches and smart page displays album/artist reasons + scope meta
      await page.click('#smsave');
      await page.waitForSelector('#smsongs [data-srow]');
      check(savedBody && savedBody.tag_albums === true && savedBody.tag_artists === true, `${at}: POST /smart sends tag_albums and tag_artists`);
      const text = await page.textContent('#main') || '';
      check(text.includes('including albums and artists') && text.includes('album tagged #dub by Ana'), `${at}: smart collection shows scope line and truthful song reason`);
      const colOv = await page.evaluate(() => Math.max(document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth));
      check(colOv <= 0, `${at}: collection page fits viewport width (${colOv})`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pr1-collection-${width}.png`), fullPage: true });

      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed > 0) process.exit(1);
})();
