// A service's song kept in this browser's queue without a name ("Untitled on Qobuz", or "Open Qobuz",
// what Qobuz calls its pages) gets the name the node knows: in the bar and on Queue, and it is kept so.
// A song nobody can name stays "Untitled on Qobuz" and isn't asked for again and again; a library song
// and a song with a name are never asked for.
// Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-browser-queue-names.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'browser-queue-names-shots'));
fs.mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kept = [
  { uri: 'qobuz:track:159861566' },
  { uri: 'qobuz:track:260776758', title: 'Open Qobuz' },
  { uri: 'qobuz:track:404' },
  { uri: 'tidal:track:1', title: 'Named already', artist: 'Sefa' },
];
const NAMES = { 159861566: ['Illusion of Time', 'Dr. Peacock'], 260776758: ['La dune aux épaves', 'Dudu.wav'] };

async function run(browser, width) {
  const { page, context, state } = await fx.create(browser, width, { ...(width < 600 ? { mobile: true } : {}) });
  const asked = [];
  await context.addInitScript((q) => { if (localStorage.getItem('pm.browserQueue')) return; localStorage.setItem('pm.zone', 'browser'); localStorage.setItem('pm.browserQueue', JSON.stringify(q)); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, pos: 0 })); }, kept);
  await page.route(/\/v1\/discover\/describe$/, (r) => {
    const { uris } = r.request().postDataJSON();
    asked.push(...uris);
    return r.fulfill({ contentType: 'application/json', body: JSON.stringify(uris.map((u) => { const n = NAMES[u.split('/').pop()]; return { uri: u, page: u, kind: 'track', site: 'Qobuz', ...(n ? { title: n[0], artist: n[1], image: null } : {}) }; })) });
  });
  const names = () => page.evaluate(() => [...document.querySelectorAll('.queue [data-qrow] .name')].map((x) => x.textContent.trim()));
  try {
    await fx.go(page, '/queue');
    await page.waitForFunction(() => /Illusion of Time/.test(document.querySelector('.queue')?.textContent || ''), null, { timeout: 7000 });
    assert.deepEqual(await names(), ['Illusion of Time', 'La dune aux épaves', 'Untitled on Qobuz', 'Named already'], `${width}: the queue's names`);
    assert.match(await page.evaluate(() => document.querySelector('#np')?.textContent || ''), /Illusion of Time/, `${width}: the bar's name`);
    await page.screenshot({ path: path.join(shots, `queue-${width}.png`) });
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue')).map((it) => it.title || null));
    assert.deepEqual(saved, ['Illusion of Time', 'La dune aux épaves', null, 'Named already'], `${width}: kept with their names`);
    await sleep(1000);
    const of = (id) => asked.filter((u) => u.endsWith(`/${id}`)).length;
    assert.equal(of('1'), 0, `${width}: a song with a name is not asked for`);
    assert.ok(of('404') <= 2, `${width}: a song nobody can name is not asked for again and again (${of('404')})`);
    assert.deepEqual(state.errors, [], `${width}: no page errors`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  try {
    for (const width of (process.env.UI_WIDTHS ? process.env.UI_WIDTHS.split(',').map(Number) : [1280, 412])) {
      try { await run(browser, width); console.log(`PASS ${width}`); } catch (e) { failed++; console.log(`FAIL ${width}: ${e.message}`); }
    }
  } finally { await browser.close(); }
  if (failed) process.exit(1);
  console.log('all passed');
})();
