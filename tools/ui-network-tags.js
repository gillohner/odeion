// My network (wot / wot_2) across collection editor, unknown reach, tag picker, and Discover/Home.
//   node tools/ui-network-tags.js [repo] [shots]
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
      let savedBody = null;
      const savedWot = {
        id: 's-wot-1',
        name: 'Network Dub',
        reach: 'wot',
        tags: ['dub'],
        match: 'any',
        rules: [],
        matches: 'all',
        sort: 'random',
        limit: 100,
      };
      const futureCol = {
        id: 's-fut-1',
        name: 'Future Choice',
        reach: 'future_reach',
        tags: ['dub'],
        match: 'any',
        rules: [],
        matches: 'all',
        sort: 'random',
        limit: 100,
      };
      const fixtures = {
        ...(mobile ? { '/info': { body: { name: 'Phone', version: '0', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'suggested-tags'] } } } : {}),
        '/discover/tags/dub': { body: { count: 1, taggers: 1, items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Kiasmos', kind: 'track', taggers: 1, plays_from: { service: 'library', kind: 'track', id: '1' } }] } },
        '/discover/co-tags': { body: { tags: [] } },
        '/tags': { body: { tags: [{ label: 'house', count: 1 }] } },
        '/tags/suggestions': {
          body: {
            mine: [{ label: 'chill', origin: 'mine', count: 2, by: [] }],
            following: [{ label: 'dub', origin: 'following', count: 1, by: ['o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy'] }],
            network: [
              { label: 'house', origin: 'network', count: 1, by: ['bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo'] },
              { label: 'idm', origin: 'network', count: 1, by: ['bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo'] },
            ],
            suggested: [
              { label: 'chill', origin: 'suggested:song', count: 0, by: [] },
              { label: 'house', origin: 'suggested:song', count: 0, by: [] },
              { label: 'idm', origin: 'suggested:song', count: 0, by: [] },
              { label: 'frenchcore', origin: 'suggested:song', count: 0, by: [] },
            ],
            genres: [{ label: 'ambient', origin: 'genre', count: 0, by: [] }],
          },
        },
        '/tags/suggested': { body: { uri: fx.SONG, tags: [], credits: [] } },
        '/discover/uri': { body: { uri: fx.SONG, indexed: false, tags: [], taggers: 0, faces: {} } },
        '/discover/explore/following': {
          body: {
            section: 'following',
            items: [{
              uri: fx.SONG,
              title: fx.track.title,
              artist: 'Kiasmos',
              kind: 'track',
              reason: 'tagged #dub by Ana',
              plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' },
            }],
            collections: [],
          },
        },
        '/smart': { body: [savedWot, futureCol] },
        '/smart/s-wot-1': { body: savedWot },
        '/smart/s-wot-1/tracks': {
          body: {
            playlist: savedWot,
            matched: 1,
            tracks: [fx.track],
            items: [{
              uri: fx.SONG,
              title: fx.track.title,
              artist: 'Kiasmos',
              track: fx.track,
              track_id: 1,
              plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' },
              tagged_by: [{ key: 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy', name: 'Ana', labels: ['dub'] }],
              tags: ['dub'],
            }],
          },
        },
        '/smart/s-fut-1/tracks': {
          body: {
            playlist: futureCol,
            matched: 0,
            tracks: [],
            items: [],
            network_note: 'This version of Odeion can\u2019t fill collections with that choice yet.',
          },
        },
      };

      const { context, page } = await fx.create(browser, width, { mobile, tracks: [fx.track], fixtures });
      await page.route('**/v1/smart/preview', async (route) => {
        previewCalls++;
        const body = JSON.parse(route.request().postData() || '{}');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            matched: 1,
            unchecked: 0,
            tracks: [fx.track],
            items: [{
              uri: fx.SONG,
              title: fx.track.title,
              artist: 'Kiasmos',
              track: fx.track,
              track_id: 1,
              plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library' },
              tagged_by: body.reach === 'wot' ? [{ key: 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy', name: 'Ana', labels: ['dub'] }] : [],
              tags: body.tags || ['dub'],
            }],
          }),
        });
      });
      await page.route('**/v1/smart', async (route) => {
        if (route.request().method() === 'POST') {
          savedBody = JSON.parse(route.request().postData() || '{}');
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ...savedWot, ...savedBody }),
          });
        }
        return route.fallback();
      });

      // 1. Collection editor: "My network" (`wot`) between friends and everyone, no preview per name keystroke
      await fx.go(page, '/tag/dub');
      await page.waitForSelector('#tagmkcol');
      await page.click('#tagmkcol');
      await page.waitForSelector('[data-smreach="wot"]');
      const order = await page.$$eval('[data-smreach]', (els) => els.map((e) => e.dataset.smreach));
      const lbls = await page.$$eval('[data-smreach] .reach-lbl', (els) => els.map((e) => e.textContent.trim()));
      check(
        JSON.stringify(order) === JSON.stringify(['me', 'following', 'friends', 'wot', 'all', 'suggested'])
        && lbls[3] === 'My network',
        `${at}: My network option is strictly between friends and everyone (${JSON.stringify(order)} / ${lbls[3]})`,
      );
      if (mobile) {
        const box = await page.locator('[data-smreach="wot"]').boundingBox();
        check(!!box && box.height >= 44, `${at}: My network reach target >= 44px (${box && box.height})`);
      }

      await page.click('[data-smreach="wot"]');
      await page.waitForTimeout(450);
      const beforeTyping = previewCalls;
      await page.fill('#smname', 'Network');
      await page.fill('#smname', 'Network Dub');
      await page.waitForTimeout(450);
      check(previewCalls === beforeTyping, `${at}: typing collection name fires zero preview requests (${beforeTyping} -> ${previewCalls})`);
      const ov = await page.evaluate(() => {
        const m = document.getElementById('main');
        return Math.max(m.scrollWidth - m.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth);
      });
      check(ov <= 0, `${at}: editor fits viewport width (${ov})`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pr3-editor-${width}.png`), fullPage: true });

      await page.click('#smsave');
      await page.waitForSelector('#smsongs [data-srow]');
      check(savedBody && savedBody.reach === 'wot', `${at}: saved smart collection with reach='wot'`);
      const smartText = await page.textContent('#main') || '';
      check(smartText.includes('tagged by My network') && smartText.includes('tagged by Ana'), `${at}: smart page shows My network and named tagger`);

      // 2. Collection with unknown future reach shows note instead of guessing 'me'
      await fx.go(page, '/smart/s-fut-1');
      await page.waitForSelector('#main .hero');
      const futText = await page.textContent('#main') || '';
      check(futText.includes('can\u2019t fill') && !futText.includes('tagged by me'), `${at}: unknown reach stays named cleanly and notes why (${futText.slice(0, 120)})`);

      // 3. Tag picker: mine -> following -> network (plain chip, no text/heading) -> suggested -> genres
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('[data-htag-plus]');
      await page.click('[data-htag-plus]');
      await page.waitForSelector('.htag-sugg [data-tsugg="idm"]');
      const pickOrder = await page.$$eval('.htag-sugg [data-tsugg]', (els) => els.map((e) => e.dataset.tsugg));
      const ownCount = await page.$$eval('.htag-sugg [data-tsugg="house"]', (els) => els.length);
      const chillCount = await page.$$eval('.htag-sugg [data-tsugg="chill"]', (els) => els.length);
      const idmCount = await page.$$eval('.htag-sugg [data-tsugg="idm"]', (els) => els.length);
      check(
        JSON.stringify(pickOrder) === JSON.stringify(['chill', 'dub', 'idm', 'frenchcore', 'ambient'])
        && ownCount === 0 && chillCount === 1 && idmCount === 1,
        `${at}: picker lists mine -> following -> network -> suggested -> genre, drops own and deduplicates mine/network/suggested (${JSON.stringify(pickOrder)}, house=${ownCount}, chill=${chillCount}, idm=${idmCount})`,
      );
      const idmAttr = await page.evaluate(() => {
        const b = document.querySelector('.htag-sugg [data-tsugg="idm"]');
        const grp = b.closest('.tag-sugg-group');
        return { cls: b.className, title: b.getAttribute('title'), hasHeading: !!grp, h: b.getBoundingClientRect().height };
      });
      check(
        !idmAttr.hasHeading && !idmAttr.cls.includes('tag-sugg') && idmAttr.title === '#idm',
        `${at}: network chip in picker uses normal chip without heading or origin text (${JSON.stringify(idmAttr)})`,
      );
      if (mobile) {
        check(idmAttr.h >= 44, `${at}: network chip target height >= 44px (${idmAttr.h})`);
      }

      // 4. Discover explore row surfaces "tagged #dub by Ana" on node
      if (!mobile) {
        await fx.go(page, '/search');
        await page.waitForSelector('#ex-following .srow');
        const exText = await page.textContent('#ex-following') || '';
        check(exText.includes('tagged #dub by Ana'), `${at}: Discover following row shows true reason`);
      }

      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed > 0) process.exit(1);
})();
