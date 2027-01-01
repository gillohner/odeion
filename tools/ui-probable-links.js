// A link Pinakes calls only probable is shown as that on a song's page: behind the "more" of the source
// line, "Apple Music (probably)", with its way out to the service and no Play; it doesn't count as
// another source of the playing song either. A sure link stands as before, with its Play. At 412 px and
// 1280 px. Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-probable-links.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'probable-links-shots'));
fs.mkdirSync(shots, { recursive: true });
const TIDAL = { page: 'tidal-41', source: 'tidal', id: 'track:41', label: 'TIDAL', url: 'https://tidal.com/track/41', uri: 'tidal:track:41', from: 'tidal' };
const APPLE = { source: 'apple-music', id: '', label: 'Apple Music', url: 'https://music.apple.com/song/42', page: 'u-aHR0cHM6Ly9tdXNpYy5hcHBsZS5jb20vc29uZy80Mg', maybe: true, from: 'pinakes' };
const song = { kind: 'song', id: 'lib-1', uri: null, song_uri: null, target: { track_id: 1 }, title: 'Journey', year: 2021, image: null, source: 'Your library', source_id: 'library', section: 'tracks', artist: { id: 'lib-11', name: 'Sefa' }, album: null, plays_from: null, connect: [], reading: false, pending: false, songs: [{ no: 1, title: 'Journey', artist: 'Sefa', track_id: 1, uri: 'track:1', duration_ms: 1000, id: 'lib-1' }], total_ms: 1000, albums: [], versions: [], also_on: [TIDAL, APPLE], open_on: [TIDAL], related: [], concerts: [], about: [] };
const fixtures = {
  '/item/song/lib-1': { body: song },
  '/item/song/lib-1/extras': { body: { related: [], concerts: [], similar: [] } },
  '/sources': { body: [{ id: 'tidal', name: 'TIDAL', enabled: true, healthy: true }] },
  '/play-order': { body: { order: ['library', 'tidal'], services: [{ id: 'library', connected: true }, { id: 'tidal', connected: true }] } },
};

async function run(browser, width) {
  const { page, context, state } = await fx.create(browser, width, { fixtures, ...(width < 600 ? { mobile: true } : {}) });
  try {
    await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#ialso [data-srcmore]');
    const line = () => page.evaluate(() => [...document.querySelectorAll('#ialso .src')].map((e) => ({ text: e.textContent.replace(/\s+/g, ' ').trim(), plays: !!e.querySelector('[data-aplay]'), out: e.querySelector('a[target="_blank"]')?.getAttribute('href') || null, shown: !!e.getClientRects().length })));
    const before = await line();
    assert.ok(before.some((l) => /^TIDAL/.test(l.text) && l.plays && l.shown), `${width}: TIDAL, with its Play (${JSON.stringify(before)})`);
    assert.ok(!before.some((l) => /Apple/.test(l.text) && l.shown), `${width}: the probable link waits behind "more"`);
    await page.click('#ialso [data-srcmore]');
    const apple = (await line()).find((l) => /Apple/.test(l.text));
    assert.equal(apple.text, 'Apple Music (probably)', `${width}: said as probable`);
    assert.equal(apple.plays, false, `${width}: nothing plays from it`);
    assert.equal(apple.out, APPLE.url, `${width}: its way out`);
    assert.equal(apple.shown, true, `${width}: shown after "more"`);
    assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), `${width}: nothing wider than the screen`);
    await page.screenshot({ path: path.join(shots, `song-${width}.png`) });
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  try {
    for (const width of [1280, 412]) {
      try { await run(browser, width); console.log(`PASS ${width}`); } catch (e) { failed++; console.log(`FAIL ${width}: ${e.message}`); }
    }
  } finally { await browser.close(); }
  if (failed) process.exit(1);
  console.log('all passed');
})();
