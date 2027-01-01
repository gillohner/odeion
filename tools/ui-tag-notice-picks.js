// The Tag dialog's first-time note says tags are public, and says "Nothing is added until you tap one" only
// while there are suggestions to tap. With none (a new account, no genre, suggestions that couldn't be read, or
// a song that needs a match first), that sentence pointed at nothing.
// On a node not signed in with Pubky, tags wait until the sign-in, and the note says so (Now playing's tags too).
//   node tools/ui-tag-notice-picks.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tag-notice-picks-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const owner = { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks'] } };
const pubky = { body: { user: 'pb' + 'o'.repeat(50) } };
const PUBLIC = 'Tags are public on Pubky so others can find your picks.';
const TAP = 'Nothing is added until you tap one.';
const note = (page) => page.evaluate(() => document.querySelector('.tagdialog .tag-d1')?.textContent.trim() ?? null);
// (every wait has an end: an answer that never comes reads as false, and the check says which)
const suggAnswer = (page) => page.waitForResponse((r) => new URL(r.url()).pathname === '/v1/tags/suggestions', { timeout: 15000 }).then(() => true, () => false);
const settle = (page) => page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 100)), 50); }));
const chips = (page) => page.$$eval('.tagdialog #tdsugg [data-tsugg]', (els) => els.length);

// sugg: the /v1/tags/suggestions answer, or a status to fail with
const CASES = [
  ['picks', { status: 200, body: { ranked: [{ label: 'calm' }, { label: 'road trip' }] } }, 2, true],
  ['none', { status: 200, body: { ranked: [] } }, 0, false],
  ['failed', { status: 503, body: { error: 'Pinakes did not answer' } }, 0, false],
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[360, true], [1280, false]]) {
      for (const [name, sugg, want, tap] of CASES) {
        const at = `${w}px ${name}`;
        const { context, page, state } = await fx.create(browser, w, { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { '/me': owner, '/pubky': pubky, ...fx.twoSongs } });
        if (mobile) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await page.route(/\/v1\/tags\/suggestions(\?|$)/, (r) => r.fulfill({ status: sugg.status, json: sugg.body }));
        await page.route(/\/v1\/tags(\?|$)/, (r) => r.fulfill({ json: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } }));
        try {
          // One song: a Songs row's ⋯ › Tag…
          await fx.go(page, '/tracks');
          await page.locator('#main [aria-label^="More for"]').first().click();
          const sugOne = suggAnswer(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: /^Tag…$/ }).click();
          await page.waitForSelector('.tagdialog #tdinput', { timeout: 10000 });
          const read = await page.waitForFunction(() => !document.querySelector('.tagdialog #tdbody .spin'), null, { timeout: 10000 }).then(() => true, () => false);
          const askedOne = await sugOne;
          await settle(page);
          const one = await note(page); const n1 = await chips(page);
          check(read && askedOne, `${at}: the dialog read the song's tags and its suggestions' answer came (${read}, ${askedOne})`);
          check(n1 === want, `${at}: ${want} suggestions on screen (${n1})`);
          check(one !== null && one.startsWith(PUBLIC), `${at}: the note still says tags are public (${one})`);
          check(one !== null && one.includes(TAP) === tap, `${at}: "${TAP}" ${tap ? 'is there beside the suggestions' : 'is left out with nothing to tap'} (${one})`);
          await page.screenshot({ path: path.join(SHOTS, `song-${w}-${name}.png`) });
          await page.click('#tdclose');
          await page.waitForFunction(() => !document.querySelector('.tagdialog'), null, { timeout: 10000 });

          // Several songs: a collection's ⋯ › Tag 2 songs…
          await fx.go(page, '/playlist/c1');
          await page.click('#plmore');
          const sugMany = suggAnswer(page);
          await page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: /^Tag 2 songs…$/ }).click();
          await page.waitForSelector('.tagdialog #tdinput', { timeout: 10000 });
          const askedMany = await sugMany;
          await settle(page);
          const many = await note(page); const n2 = await chips(page);
          check(askedMany && n2 === want, `${at}: Tag 2 songs' suggestions' answer came and ${want} are on screen (${askedMany}, ${n2})`);
          check(many !== null && many.startsWith(PUBLIC) && many.includes(TAP) === tap, `${at}: Tag 2 songs' note ${tap ? 'says' : 'leaves out'} "${TAP}" (${many})`);
          await page.screenshot({ path: path.join(SHOTS, `songs-${w}-${name}.png`) });
          check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
          await fx.cleanCopy(page).then(() => check(true, `${at}: clean copy, no overflow`), (e) => check(false, `${at}: ${e.message}`));
        } finally { await context.close(); }
      }
    }

    // On a node not signed in with Pubky, a tag waits there and goes public with the sync after the sign-in: the note
    // says so instead of "Tags are public on Pubky". The node is asked as the note is shown (`then`: its answer by
    // then, after the page heard the first one), so a sign-in from another device counts. No answer: the public line.
    const KEY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
    const PHONE_CAPS = ['search', 'items', 'sources', 'radio', 'podcasts', 'bookmarks', 'collections', 'tags', 'listens', 'songs', 'add-songs', 'homeserver-files', 'service-library', 'home', 'collection-undo'];
    const phoneInfo = { id: null, name: 'This phone', api: 'v1', mode: 'phone', capabilities: PHONE_CAPS, offline: false, sync_pending: 0, sync_error: null, library: { tracks: 2, albums: 1, artists: 1, files: 2, missing_files: 0 } };
    const WAIT = 'Your tags stay on this node until you sign in with Pubky. Then they are public, so others can find your picks.';
    const nobody = { body: { user: null } }; const someone = { body: { user: KEY } }; const noAnswer = { status: 503, body: { error: 'the node did not answer' } };
    const listener = { body: { role: 'listener', key: KEY, zones: [], can: ['session', 'library', 'tags', 'bookmarks'] } };
    const SIGNIN = [
      ['node signed in', { '/me': owner, '/pubky': someone }, someone, PUBLIC],
      ['node not signed in', { '/me': owner, '/pubky': nobody }, nobody, WAIT],
      ['node signed in from another device since', { '/me': owner, '/pubky': nobody }, someone, PUBLIC],
      ['node that no longer answers', { '/me': owner, '/pubky': nobody }, noAnswer, PUBLIC],
      ['listener on a node not signed in', { '/me': listener, '/pubky': nobody }, null, PUBLIC],
      ['phone mode', { '/info': { body: phoneInfo }, '/me': { body: { role: 'owner', zones: [], pubky: KEY } } }, null, PUBLIC],
      ['phone mode whose account could not be read', { '/info': { body: phoneInfo }, '/me': noAnswer }, null, PUBLIC],
    ];
    const noteIs = (page, sel, want) => page.waitForFunction(([s, w]) => document.querySelector(s)?.textContent.trim() === w, [sel, want], { timeout: 5000 }).then(() => true, () => false);
    const text = (page, sel) => page.evaluate((s) => document.querySelector(s)?.textContent.trim() ?? null, sel);
    const pubkyAnswer = (page) => page.waitForResponse((r) => new URL(r.url()).pathname === '/v1/pubky', { timeout: 15000 }).then(() => true, () => false);
    for (const [w, mobile] of [[360, true], [1280, false]]) {
      for (const [name, fixtures, then, want] of SIGNIN) {
        const at = `${w}px ${name}`;
        const { context, page, state } = await fx.create(browser, w, { mobile, tracks: [fx.track, fx.track2], collections: [fx.summary], fixtures: { ...fixtures, ...fx.twoSongs } });
        if (mobile) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await page.route(/\/v1\/tags\/suggestions(\?|$)/, (r) => r.fulfill({ json: { ranked: [{ label: 'calm' }] } }));
        await page.route(/\/v1\/tags(\?|$)/, (r) => r.fulfill({ json: { tags: [] } }));
        try {
          // (a collection song's ⋯ › Tag…: phone mode's Songs page lists the phone's own songs, not these)
          await fx.go(page, '/playlist/c1');
          await page.locator('#main [aria-label^="More for"]').first().click({ timeout: 10000 });
          const tag = page.locator('.popover.menu:not([hidden]) .pop-item').filter({ hasText: /^Tag…$/ });
          await tag.waitFor({ timeout: 10000 });
          // (the page has heard the first answer by now: the menu waits for it)
          if (then) state.fixtures['/pubky'] = then;
          const asked = state.hits.filter((h) => h.v === '/pubky').length;
          const answer = then ? pubkyAnswer(page) : Promise.resolve(true);
          await tag.click({ timeout: 10000 });
          await page.waitForSelector('.tagdialog #tdsugg [data-tsugg]', { timeout: 10000 });
          check(await answer, `${at}: ${then ? 'the node is asked as the note is shown' : 'no question needed'}`);
          await settle(page);
          if (!then) check(state.hits.filter((h) => h.v === '/pubky').length === asked, `${at}: GET /v1/pubky isn't asked for the note`);
          await noteIs(page, '.tagdialog .tag-d1', `${want} ${TAP}`);
          const got = await note(page);
          check(got === `${want} ${TAP}`, `${at}: the note says "${want}" (${got})`);
          await page.screenshot({ path: path.join(SHOTS, `signin-${w}-${name.replace(/[^a-z]+/g, '-')}.png`) });
          check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
          await fx.cleanCopy(page).then(() => check(true, `${at}: clean copy, no overflow`), (e) => check(false, `${at}: ${e.message}`));
        } finally { await context.close(); }
      }

      // Now playing's tags: the same note, also when the node's answer comes after the tags are drawn
      for (const [name, then, want] of [['not signed in', nobody, WAIT], ['signed in from another device since', someone, PUBLIC]]) {
        const at = `${w}px Now playing, ${name}`;
        const item = { id: 1, uri: `track:${fx.track.id}`, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: fx.track.album.title, album_id: fx.track.album.id, duration_ms: fx.track.duration_ms };
        const zone = { id: 'kitchen', name: 'Kitchen', kind: 'speaker', output: 'upnp:kitchen', transport: 'paused', volume: 5, muted: false, repeat: 'off', radio: false, queue_version: 1, queue_index: 0, now_playing: { item, position_ms: 12000, duration_ms: fx.track.duration_ms }, queue: [item] };
        const { context, page, state } = await fx.create(browser, w, { mobile, tracks: [fx.track], zone: 'kitchen', fixtures: { '/me': owner, '/pubky': nobody, '/zones': { body: [zone] }, '/zones/kitchen/queue': { body: zone.queue }, '/zones/kitchen/sleep': { body: {} }, '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', state: 'ok' }] }, '/library/tracks/1/lyrics': { body: null } } });
        await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage(() => {}); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
        await page.route(/\/v1\/tags\/suggestions(\?|$)/, (r) => r.fulfill({ json: { ranked: [{ label: 'calm' }] } }));
        await page.route(/\/v1\/tags(\?|$)/, (r) => r.fulfill({ json: { tags: [] } }));
        const late = fx.held();
        try {
          const first = pubkyAnswer(page);
          await fx.go(page, '/');
          check(await first, `${at}: the page heard the node's first answer`);
          await settle(page);
          state.fixtures['/pubky'] = then;
          state.delay = (v) => (v === '/pubky' ? late.wait : 0);
          await page.click('.player #np .np-art', { timeout: 10000 });
          await page.click(mobile ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]', { timeout: 10000 });
          await page.waitForSelector('#nptagsugg [data-tsugg]', { timeout: 10000 });
          await settle(page);
          const before = await text(page, '#nppubky .tag-d1');
          check(before === `${PUBLIC} ${TAP}`, `${at}: until the node answers, the note says the public line (${before})`);
          await page.focus('#nptagadd');
          await fx.landed(page, /^\/v1\/pubky$/, late.go);
          await noteIs(page, '#nppubky .tag-d1', `${want} ${TAP}`);
          const got = await text(page, '#nppubky .tag-d1');
          check(got === `${want} ${TAP}`, `${at}: then it says "${want}" (${got})`);
          check(await page.evaluate(() => document.activeElement?.id === 'nptagadd'), `${at}: the focus stays in the field`);
          await page.screenshot({ path: path.join(SHOTS, `np-${w}-${name.replace(/[^a-z]+/g, '-')}.png`) });
          check(!state.errors.length, `${at}: no page errors (${JSON.stringify(state.errors)})`);
        } finally { late.go(); await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : 'All tag notice checks passed');
  process.exit(failed ? 1 : 0);
})();
