// Search Site filter chips normalize lowercase/host site names (merging "tidal", "TIDAL", and
// "listen.tidal.com" into one "TIDAL" chip, "www.example.com" / "Example.com" / "example.com"
// into "example.com", capitalizing "qobuz" -> "Qobuz" and "subsonic" -> "Your server"), Search
// #stags deduplicates mixed-case/#-prefixed tags, and shared/public collection #shtags/#pltags
// deduplicate tag chips.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-search-site-facet-and-shared-tags.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/search-site-facet-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

const PK1 = 'pk' + 'a'.repeat(50);
const PK2 = 'pk' + 'b'.repeat(50);
const SH_ID = '0035WKVKQDHSM';
const SH_URI = `pubky://${PK2}/pub/social/v1/posts/${SH_ID}`;
const PUB_COL_ID = 'c-pub';
const PUB_COL_URI = `pubky://${PK1}/pub/social/v1/posts/${PUB_COL_ID}`;

const HITS = [
  { kind: 'song', id: 'u-t1', title: 'Tidal Node Hit', subtitle: 'Sefa', keys: ['t:1'], site: 'tidal', sources: ['library'], suggested: '#ambient' },
  { kind: 'song', id: 'u-t2', title: 'Tidal Pinakes Hit', subtitle: 'Sefa', keys: ['t:2'], site: 'TIDAL', sources: ['pubky'] },
  { kind: 'song', id: 'u-t3', title: 'Tidal Host Hit', subtitle: 'Sefa', keys: ['t:3'], site: 'listen.tidal.com', sources: ['pubky'] },
  { kind: 'song', id: 'u-q1', title: 'Qobuz Node Hit', subtitle: 'Sefa', keys: ['q:1'], site: 'qobuz', sources: ['library'], suggested: '#ambient' },
  { kind: 'song', id: 'u-s1', title: 'Subsonic Hit', subtitle: 'Sefa', keys: ['s:1'], site: 'subsonic', sources: ['library'] },
  { kind: 'song', id: 'u-e1', title: 'Example Hit 1', subtitle: 'Sefa', keys: ['e:1'], site: 'example.com', sources: ['pubky'] },
  { kind: 'song', id: 'u-e2', title: 'Example Hit 2', subtitle: 'Sefa', keys: ['e:2'], site: 'www.example.com', sources: ['pubky'] },
  { kind: 'song', id: 'u-e3', title: 'Example Hit 3', subtitle: 'Sefa', keys: ['e:3'], site: 'Example.com', sources: ['pubky'] },
];

const layoutMetrics = (page, chipSel) => page.evaluate((sel) => {
  const doc = document.documentElement;
  const chips = [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length).map((e) => {
    const r = e.getBoundingClientRect();
    return { text: e.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) };
  });
  return { over: doc.scrollWidth - window.innerWidth, innerW: window.innerWidth, chips };
}, chipSel);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 390]) {
      const phone = w < 600;
      const pubSummary = { id: PUB_COL_ID, name: 'Public Mix', items: 1, tracks_only: true, visibility: 'public', synced: true, link: PUB_COL_URI };
      const { context, page, state } = await fx.create(browser, w, {
        mobile: phone,
        role: 'owner',
        searchHits: HITS,
        collections: [pubSummary],
        fixtures: {
          '/me': { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] } },
          '/pubky': { body: { user: PK1, sync: { running: false } } },
          '/search/tags': {
            body: {
              mine: [{ label: 'Ambient', count: 3 }],
              others: ['ambient', '#ambient', 'Chill', 'chill', '#chill'],
            },
          },
          [`/playlists/${PUB_COL_ID}`]: {
            body: {
              summary: pubSummary,
              playlist: { ...pubSummary, items: [{ uri: fx.SONG }] },
              entries: [{ kind: 'track', uri: fx.SONG }],
              tracks: [fx.track],
              local_tracks: [],
            },
          },
          [`/playlists/${PUB_COL_ID}/play-from`]: {
            body: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
          },
          [`/shared/${PK2}/playlists/${SH_ID}`]: {
            body: {
              summary: { id: SH_ID, name: 'Late night mix', items: 1, tracks_only: true, visibility: 'public', synced: true, link: SH_URI },
              entries: [{ kind: 'track', uri: fx.SONG }],
              play_from: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', duration_ms: fx.track.duration_ms, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
            },
          },
          '/tags': {
            body: {
              tags: [
                { label: 'Ambient', uri: SH_URI },
                { label: 'ambient', uri: SH_URI },
                { label: '#chill', uri: SH_URI },
                { label: 'chill', uri: SH_URI },
              ],
            },
          },
        },
      });
      try {
        await fx.go(page, '/search?q=%23ambient');
        await page.waitForSelector('#sresults .srow', { timeout: 10000 });
        await page.waitForSelector('#stags .ptag', { timeout: 10000 });
        if (phone) {
          const fbtn = page.locator('#sbar > [data-sfilters]');
          await fbtn.waitFor({ state: 'visible', timeout: 10000 });
          await fbtn.click();
          await page.waitForSelector('#sfacets:not([hidden]) [data-facet^="site:"]', { timeout: 10000 });
        } else {
          await page.waitForSelector('#sresults [data-facet^="site:"]', { timeout: 10000 });
        }

        const siteChips = await page.$$eval('#sresults [data-facet^="site:"]', (els) => els.map((e) => ({
          key: e.dataset.facet,
          text: e.textContent.replace(/\s+/g, ' ').trim(),
        })));
        check(
          siteChips.length === 4
            && siteChips.some((c) => c.key === 'site:TIDAL' && c.text === 'TIDAL 3')
            && siteChips.some((c) => c.key === 'site:example.com' && c.text === 'example.com 3')
            && siteChips.some((c) => c.key === 'site:Qobuz' && c.text === 'Qobuz 1')
            && siteChips.some((c) => c.key === 'site:Your server' && c.text === 'Your server 1'),
          `${w}: Site facet merges tidal/TIDAL/listen.tidal.com -> TIDAL 3, hosts -> example.com 3, Qobuz 1, Your server 1 (${JSON.stringify(siteChips)})`,
        );

        const stagChips = await page.$$eval('#stags .ptag', (els) => els.map((e) => ({
          label: e.dataset.stag,
          own: e.classList.contains('own'),
        })));
        check(
          stagChips.length === 2
            && stagChips[0].label === 'ambient' && stagChips[0].own
            && stagChips[1].label === 'chill' && !stagChips[1].own,
          `${w}: Search #stags deduplicates normalized labels (${JSON.stringify(stagChips)})`,
        );

        const searchLayout = await layoutMetrics(page, '#sresults [data-facet], #stags .ptag');
        check(
          searchLayout.over <= 0 && searchLayout.chips.every((c) => c.h > 0 && c.right <= searchLayout.innerW),
          `${w}: Search facets & #stags stay inside viewport (${JSON.stringify(searchLayout)})`,
        );

        await page.screenshot({ path: path.join(shots, `search-site-${w}.png`) });

        await page.locator('#sresults [data-facet="site:TIDAL"]').click();
        await page.waitForFunction(
          () => document.querySelector('#sresults [data-facet="site:TIDAL"]')?.getAttribute('aria-pressed') === 'true',
          null,
          { timeout: 10000 },
        );
        const filteredTitles = await page.$$eval('#sresults [data-skind="song"] .srow .name', (els) => els.map((e) => e.textContent.trim()));
        check(
          filteredTitles.length === 3
            && filteredTitles.includes('Tidal Node Hit')
            && filteredTitles.includes('Tidal Pinakes Hit')
            && filteredTitles.includes('Tidal Host Hit'),
          `${w}: clicking TIDAL chip keeps all 3 TIDAL hits (${JSON.stringify(filteredTitles)})`,
        );

        await page.locator('#sresults [data-facet="site:example.com"]').click();
        await page.waitForFunction(
          () => document.querySelector('#sresults [data-facet="site:example.com"]')?.getAttribute('aria-pressed') === 'true',
          null,
          { timeout: 10000 },
        );
        const exTitles = await page.$$eval('#sresults [data-skind="song"] .srow .name', (els) => els.map((e) => e.textContent.trim()));
        check(
          exTitles.length === 3
            && exTitles.includes('Example Hit 1')
            && exTitles.includes('Example Hit 2')
            && exTitles.includes('Example Hit 3'),
          `${w}: clicking example.com chip keeps all 3 host variants (${JSON.stringify(exTitles)})`,
        );

        await page.locator('#sresults [data-facet="site:example.com"]').click();
        await page.waitForFunction(
          () => document.querySelectorAll('#sresults [data-skind="song"] .srow').length === 6 && !!document.querySelector('#sresults [data-sallsongs]'),
          null,
          { timeout: 10000 },
        );
        check(
          (await page.locator('#sresults [data-skind="song"] .srow').count()) === 6 && (await page.locator('#sresults [data-sallsongs]').isVisible()),
          `${w}: clicking example.com chip again restores all 8 hits (6 shown + See all)`,
        );

        await fx.go(page, `/playlist/${PUB_COL_ID}`);
        await page.waitForSelector('#pltags [data-pltag-open]', { timeout: 10000 });
        const plTags = await page.$$eval('#pltags [data-pltag-open]', (els) => els.map((e) => ({
          open: e.dataset.pltagOpen,
          label: e.querySelector('.ptag-l')?.textContent.trim(),
          count: e.querySelector('.ptag-n')?.textContent.trim(),
        })));
        check(
          plTags.length === 2
            && plTags[0].open === 'ambient' && plTags[0].label === 'ambient' && plTags[0].count === '1'
            && plTags[1].open === 'chill' && plTags[1].label === 'chill' && plTags[1].count === '1',
          `${w}: public collection #pltags deduplicates normalized labels (${JSON.stringify(plTags)})`,
        );

        await fx.go(page, `/shared/${PK2}/${SH_ID}`);
        await page.waitForSelector('#shtags [data-shtag-open]', { timeout: 10000 });
        const shTags = await page.$$eval('#shtags [data-shtag-open]', (els) => els.map((e) => ({
          open: e.dataset.shtagOpen,
          label: e.querySelector('.ptag-l')?.textContent.trim(),
          count: e.querySelector('.ptag-n')?.textContent.trim(),
        })));
        check(
          shTags.length === 2
            && shTags[0].open === 'ambient' && shTags[0].label === 'ambient' && shTags[0].count === '1'
            && shTags[1].open === 'chill' && shTags[1].label === 'chill' && shTags[1].count === '1',
          `${w}: shared collection #shtags deduplicates normalized labels (${JSON.stringify(shTags)})`,
        );
        const shLayout = await layoutMetrics(page, '#shtags .ptag');
        check(
          shLayout.over <= 0 && shLayout.chips.every((c) => c.h > 0 && c.right <= shLayout.innerW),
          `${w}: shared collection #shtags stays inside viewport (${JSON.stringify(shLayout)})`,
        );
        await page.screenshot({ path: path.join(shots, `shared-tags-${w}.png`) });

        await page.locator('#shtags [data-shtag-open="ambient"]').dispatchEvent('contextmenu');
        await page.waitForSelector('dialog.tagsheet[open] [data-tsheet-open="ambient"]', { timeout: 10000 });
        await page.locator('dialog.tagsheet [data-tsheet-open="ambient"]').click();
        await page.waitForFunction(() => location.pathname === '/tag/ambient', null, { timeout: 10000 });
        check(page.url().endsWith('/tag/ambient'), `${w}: opening ambient in Tag sheet goes to /tag/ambient`);

        check(!state.errors.length, `${w}: no page errors (${state.errors.join(' | ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
