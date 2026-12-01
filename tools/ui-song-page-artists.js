// A library song by several artists: its page's line under the title links each artist to their own
// page ("Sefa" and "Dr. Peacock"), as song rows and the player do. The node's song page names them
// as one credit with the first artist's page, so the page reads the song's track once for who they
// are; until that answers (or when it fails) the one link stays. A song by one artist reads nothing.
// Isolated API fixtures (tools/ui-fixture.js); no node or external network.
//   node tools/ui-song-page-artists.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/song-page-artists-shots');
fs.mkdirSync(shots, { recursive: true });
let failed = 0;
const check = (ok, what) => { if (ok) console.log(`ok ${what}`); else { failed++; console.log(`FAIL ${what}`); } };
const HERO = '#main .item-hero';
const reads = (state) => state.hits.filter((h) => h.m === 'GET' && h.v === '/library/tracks/1').length;
const heroLinks = (page) => page.evaluate((hero) => [...document.querySelectorAll(`${hero} a.lnk`)].filter((a) => !/album|global/.test(a.id)).map((a) => ({ id: a.id, text: a.textContent.trim(), href: a.getAttribute('href') })), HERO);
const settle = (page) => page.waitForTimeout(400);
const runs = [[360, { mobile: true }], [412, { mobile: true }], [1280, {}]];

// Two artists: two links, the first keeps #iartist; one read; Dr. Peacock opens his own page
async function several(browser, width, opts) {
  const where = `${width} two artists`;
  const { context, page, state } = await fx.create(browser, width, opts);
  try {
    await fx.go(page, '/song/lib-1');
    await page.waitForFunction((hero) => document.querySelectorAll(`${hero} [data-artist-credit]`).length === 2, HERO, { timeout: 4000 }).catch(() => {});
    const links = await heroLinks(page);
    check(links.length === 2, `${where}: two artist links under the title (${JSON.stringify(links)})`);
    check(links[0] && links[0].text === 'Sefa' && links[0].href === '/artist/lib-11', `${where}: Sefa opens Sefa's page`);
    check(links[1] && links[1].text === 'Dr. Peacock' && links[1].href === '/artist/lib-22', `${where}: Dr. Peacock opens Dr. Peacock's page`);
    check(links[0] && links[0].id === 'iartist', `${where}: the first artist keeps the page's artist link id`);
    const line = await page.evaluate((hero) => document.querySelector('#iartist')?.closest('p.sub')?.textContent.trim(), HERO);
    check(/^Sefa, Dr\. Peacock · Journey$/.test(line || ''), `${where}: the line reads as before (${line})`);
    check(reads(state) === 1, `${where}: the song's track is read once (${reads(state)})`);
    if (width !== 1280) await page.screenshot({ path: path.join(shots, `after-song-artists-${width}.png`) });
    await page.locator(`${HERO} [data-artist-credit="Dr. Peacock"]`).click({ timeout: 2000 }).catch(() => {});
    await page.waitForFunction(() => location.pathname === '/artist/lib-22' && (document.querySelector('#main .item-hero h1') || {}).textContent === 'Dr. Peacock', null, { timeout: 4000 }).catch(() => {});
    check(await page.evaluate(() => location.pathname === '/artist/lib-22'), `${where}: a click on Dr. Peacock opens /artist/lib-22 (${await page.evaluate(() => location.pathname)})`);
    const before = reads(state);
    await page.goBack();
    await page.waitForFunction((hero) => document.querySelectorAll(`${hero} [data-artist-credit]`).length === 2, HERO, { timeout: 4000 }).catch(() => {});
    await settle(page);
    check((await heroLinks(page)).length === 2, `${where}: Back to the song: two links again`);
    check(reads(state) === before, `${where}: Back reads nothing more (the track is known: ${reads(state) - before})`);
    await fx.cleanCopy(page);
    check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// The read takes its time: the one link stays meanwhile; focus on it moves to the first new link
async function slow(browser, width, opts) {
  const where = `${width} slow read`;
  const { context, page, state } = await fx.create(browser, width, { ...opts, delay: (v, m) => (m === 'GET' && v === '/library/tracks/1' ? 3000 : 0) });
  try {
    await fx.go(page, '/song/lib-1');
    await page.locator('#iartist').waitFor();
    await page.waitForTimeout(300);
    const meanwhile = await heroLinks(page);
    check(meanwhile.length === 1 && meanwhile[0].href === '/artist/lib-11' && meanwhile[0].text === 'Sefa, Dr. Peacock', `${where}: before the answer, the one link (${JSON.stringify(meanwhile)})`);
    await page.focus('#iartist');
    const held = await page.evaluate(() => document.activeElement.textContent.trim());
    check(held === 'Sefa, Dr. Peacock', `${where}: the focus is on the one link while the read waits (${held})`);
    await page.waitForFunction((hero) => document.querySelectorAll(`${hero} [data-artist-credit]`).length === 2, HERO, { timeout: 6000 }).catch(() => {});
    const focus = await page.evaluate(() => ({ id: document.activeElement.id, text: document.activeElement.textContent.trim() }));
    check(focus.id === 'iartist' && focus.text === 'Sefa', `${where}: the focus is on the first artist after the answer (${JSON.stringify(focus)})`);
    check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// The read fails: the one link stays, working; nothing breaks
async function fails(browser, width, opts) {
  const where = `${width} read fails`;
  const { context, page, state } = await fx.create(browser, width, { ...opts, fixtures: { '/library/tracks/1': { status: 404, body: { error: 'no track 1' } } } });
  try {
    await fx.go(page, '/song/lib-1');
    await page.locator('#iartist').waitFor();
    await page.waitForTimeout(800);
    const links = await heroLinks(page);
    check(links.length === 1 && links[0].id === 'iartist' && links[0].href === '/artist/lib-11', `${where}: the one link stays (${JSON.stringify(links)})`);
    check(reads(state) === 1, `${where}: a refusal is not asked again (${reads(state)})`);
    await page.locator('#iartist').click();
    await page.waitForFunction(() => location.pathname === '/artist/lib-11', null, { timeout: 4000 }).catch(() => {});
    check(await page.evaluate(() => location.pathname === '/artist/lib-11'), `${where}: it still opens the first artist`);
    check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// One artist: nothing to split, no read
async function single(browser, width, opts) {
  const where = `${width} one artist`;
  const one = { ...fx.track, artists: [fx.artists[0]] };
  const { context, page, state } = await fx.create(browser, width, { ...opts, tracks: [one] });
  try {
    await fx.go(page, '/song/lib-1');
    await page.locator('#iartist').waitFor();
    await page.waitForTimeout(800);
    const links = await heroLinks(page);
    check(links.length === 1 && links[0].text === 'Sefa' && links[0].href === '/artist/lib-11', `${where}: one link (${JSON.stringify(links)})`);
    check(reads(state) === 0, `${where}: the song's track is not read (${reads(state)})`);
    check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, o] of runs) { await several(browser, w, o); await slow(browser, w, o); await fails(browser, w, o); await single(browser, w, o); }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
