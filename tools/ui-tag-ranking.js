// Ranked tag picker chips (at most 8, unified flat list, no text/headings, user spelling wins).
//   node tools/ui-tag-ranking.js [repo] [shots]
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
      let putCount = 0;
      let lastPutLabel = null;
      const tagsOnSong = [{ id: 't-existing', label: 'late-night', created_at: 1 }];
      const ranked = [
        { label: 'dnb', origin: 'mine', count: 3, by: [] },
        { label: 'warm', origin: 'mine', count: 2, by: [] },
        { label: 'idm', origin: 'mine', count: 2, by: [] },
        { label: 'dub', origin: 'following', count: 1, by: ['o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy'] },
        { label: 'deep', origin: 'network', count: 1, by: [] },
        { label: 'breakbeat', origin: 'suggested', count: 0, by: [] },
        { label: 'ambient', origin: 'genre', count: 0, by: [] },
        { label: 'acid', origin: 'mine', count: 1, by: [] },
        { label: 'extra-ninth', origin: 'mine', count: 1, by: [] },
      ];
      const fixtures = {
        ...(mobile ? { '/info': { body: { name: 'Phone', version: '0', mode: 'phone', capabilities: ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'songs', 'home', 'suggested-tags'] } } } : {}),
        '/tags/suggested': { body: { uri: fx.SONG, tags: [], credits: [] } },
        '/discover/uri': { body: { uri: fx.SONG, indexed: false, tags: [], taggers: 0, faces: {} } },
      };

      const { context, page } = await fx.create(browser, width, { mobile, tracks: [fx.track], fixtures });
      await page.route('**/v1/tags/suggestions**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ranked,
            mine: [{ label: 'dnb', origin: 'mine', count: 3, by: [] }],
            following: [],
            network: [],
            suggested: [{ label: 'drum-and-bass', origin: 'suggested:song', count: 0, by: [] }],
            genres: [],
          }),
        });
      });
      await page.route('**/v1/tags*', async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (u.pathname !== '/v1/tags') return route.fallback();
        if (req.method() === 'GET') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ uri: fx.SONG, tags: tagsOnSong, other_taggers: 0, homeserver: { connected: true } }),
          });
        }
        if (req.method() === 'PUT') {
          putCount++;
          const body = JSON.parse(req.postData() || '{}');
          lastPutLabel = body.label;
          tagsOnSong.push({ uri: fx.SONG, id: `t-${putCount}`, label: body.label, created_at: putCount + 1, synced: true });
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ uri: fx.SONG, label: body.label, tagged: true, removed: null, kept: 0, tags: tagsOnSong }),
          });
        }
        return route.fallback();
      });

      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('[data-htag-plus]');
      check(putCount === 0, `${at}: zero tags added before a tap`);
      await page.click('[data-htag-plus]');
      await page.waitForSelector('.htag-sugg [data-tsugg="dnb"]');

      const state = await page.evaluate(() => {
        const box = document.querySelector('.htag-sugg');
        const chips = [...box.querySelectorAll('[data-tsugg]')];
        const headings = [...box.querySelectorAll('.tag-sugg-lbl, .tag-sugg-group')];
        return {
          labels: chips.map((c) => c.dataset.tsugg),
          classes: chips.map((c) => c.className),
          headings: headings.length,
          minH: Math.min(...chips.map((c) => c.getBoundingClientRect().height)),
          overflow: Math.max(document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        };
      });
      check(
        state.labels.length === 8
          && !state.labels.includes('extra-ninth')
          && !state.labels.includes('drum-and-bass')
          && state.labels[0] === 'dnb',
        `${at}: renders top 8 ranked chips without duplicates or 9th item (${JSON.stringify(state.labels)})`,
      );
      check(
        state.headings === 0 && state.classes.every((c) => c === 'chip'),
        `${at}: uses flat normal chips with zero group headings or extra text (${state.headings}, ${JSON.stringify(state.classes)})`,
      );
      check(state.overflow <= 0, `${at}: fits viewport width (${state.overflow})`);
      if (mobile) {
        check(state.minH >= 44, `${at}: ranked chips >= 44px on phone (${state.minH})`);
      }
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pr2-picker-${width}.png`), fullPage: true });

      await page.click('.htag-sugg [data-tsugg="dnb"]');
      await page.waitForFunction(() => !document.querySelector('.htag-sugg [data-tsugg="dnb"]'));
      check(putCount === 1 && lastPutLabel === 'dnb', `${at}: tapping #dnb sends one PUT /tags and removes chip`);

      // When modern backend sends ranked: [], picker must NOT fall back to legacy groups/noise chips.
      await page.unroute('**/v1/tags/suggestions**');
      await page.route('**/v1/tags/suggestions**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ranked: [],
            mine: [{ label: '2024', origin: 'mine', count: 5, by: [] }],
            following: [],
            network: [],
            suggested: [],
            genres: [],
          }),
        });
      });
      await page.reload();
      await page.waitForSelector('[data-htag-plus]');
      const sugPromise = page.waitForResponse((r) => r.url().includes('/v1/tags/suggestions'));
      await page.click('[data-htag-plus]');
      await sugPromise;
      await page.waitForTimeout(50);
      const emptyState = await page.evaluate(() => {
        const box = document.querySelector('.htag-sugg');
        return {
          children: box.children.length,
          text: box.textContent.trim(),
        };
      });
      check(
        emptyState.children === 0 && emptyState.text === '',
        `${at}: explicit empty ranked: [] hides legacy noise fallback (${JSON.stringify(emptyState)})`,
      );

      await context.close();
    }
  } finally {
    await browser.close();
  }
  if (failed > 0) process.exit(1);
})();
