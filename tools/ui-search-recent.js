// Search remembers: "Recent" lists what the person opened or played from a search and the searches they
// ran, newest first, at most 10, without doubles: in the empty Search page, under the empty search box on
// any other page, and while typing the earlier searches that match, over the results. Kept only when meant
// (Enter, a result opened or played, an earlier search picked), never half-typed words, a link, a key or a
// code. × and Clear all have Undo, Settings switches it off. It stays in this browser, for the person
// logged in: no request carries it, it goes at log out, and another person never sees it. The same in phone
// mode, and nothing breaks in a browser that keeps nothing for the page.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-search-recent.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/search-recent-shots');
fs.mkdirSync(shots, { recursive: true });

let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(40); } };

const ANNA = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const BEN = 'bbkdkhm97pytrb785rdpornkjpcxi331hpq446ckn6rhb4abiguy';
const HITS = [
  { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: '', keys: ['artist:11'] },
  { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'] },
  { kind: 'song', id: 'lib-1', title: 'Journey Through Time', subtitle: 'Sefa, Dr. Peacock', keys: ['track:1'], track_id: 1, image: '/v1/library/albums/7/cover?token=fixture-owner' },
  { kind: 'song', id: 'tidal-5', title: 'Journey Home', subtitle: 'Sefa', keys: ['tidal:5'], page: 'https://tidal.com/track/5' },
];
const node = (key, more = {}) => ({ '/me': { body: { role: 'owner', key, zones: null } }, '/me/token': { body: {} }, '/auth/pubky/renewal': { body: {} }, '/search/tags': { body: { mine: [], others: [] } }, ...more });
const listener = () => node(BEN, { '/me': { body: { role: 'listener', key: BEN, zones: null } } });
const phone = (caps) => ({
  '/info': { body: { name: 'This phone', mode: 'phone', capabilities: caps, offline: false, library: { tracks: 1, albums: 0, artists: 0, files: 1, missing_files: 0 } } },
  '/me': { body: { role: 'owner', zones: [], pubky: ANNA } }, '/search/tags': { body: { mine: [], others: [] } },
});

// The list as it reads, in the Search page or under the box: "name|line under it"
const PAGE = '#srecent'; const POP = '#recentpop';
const rows = (page, at = PAGE) => page.evaluate((at) => [...document.querySelectorAll(`${at} [data-recent]`)].filter((e) => e.getClientRects().length).map((e) => [e.querySelector('.name'), e.querySelector('.sub')].filter(Boolean).map((x) => x.textContent.trim()).join('|')), at);
const reads = async (page, want, msg, at = PAGE) => { let got = []; await until(async () => { got = await rows(page, at); return JSON.stringify(got) === JSON.stringify(want); }); return check(JSON.stringify(got) === JSON.stringify(want), `${msg} (${got.join(' / ') || 'nothing'})`); };
// (every list in the browser, whoever's: nothing of it may stay behind)
const kept = (page) => page.evaluate(() => { try { return Object.keys(localStorage).filter((k) => k.startsWith('pm.searches.')).map((k) => localStorage.getItem(k)).join('\n'); } catch { return 'no storage'; } });
const list = (page, who) => page.evaluate((who) => JSON.parse(localStorage.getItem(`pm.searches.${who}`) || '[]').map((e) => e.t).join(), who);
// (a press that finds nothing to press says so and goes on: the page without Recent fails every check by itself)
const press = async (page, sel, msg) => { const el = page.locator(sel).first(); const there = await until(async () => (await el.count()) > 0 && (await el.isVisible()), 2500); if (!there) { check(false, `${msg}: nothing to press (${sel})`); return false; } await el.click({ timeout: 5000 }); return true; };
// (a page that never draws fails the next check, not this wait)
// (a phone's song row has no Play of its own: a tap on the row plays it)
const playSong = async (page, msg) => { const row = page.locator('#sresults [data-skind="song"] [data-srow="0"]'); if (await row.locator('[data-splay]').isVisible()) await press(page, '#sresults [data-skind="song"] [data-splay="0"]', msg); else await row.click({ position: { x: 8, y: 8 } }); };
const empty = async (page) => { await fx.go(page, '/search'); await page.locator('#main .page-head h2, #main .empty h3').first().waitFor({ timeout: 8000 }).catch(() => {}); };
const type = async (page, words) => { await page.locator('#search').fill(words); await until(() => page.evaluate((w) => new URLSearchParams(location.search).get('q') === w && !!document.querySelector('#sresults [data-skind]'), words)); };
const run = async (page, words) => { await page.locator('#search').fill(words); await page.locator('#search').press('Enter'); await until(() => page.evaluate((w) => new URLSearchParams(location.search).get('q') === w, words)); };
const where = (page) => page.evaluate(() => location.pathname + location.search);
const undo = (page, msg) => press(page, '#toast.show .toast-act', `${msg}: Undo`);
const lit = (page) => page.evaluate(() => { const e = document.querySelector('.kfocus'); return e ? { name: e.querySelector('.name') ? e.querySelector('.name').textContent : e.textContent.trim(), said: document.querySelector('#search').getAttribute('aria-activedescendant') === e.id && !!e.id } : null; });

async function keeps(browser, width) {
  const at = `${width}`; const mobile = width < 600;
  const { context, page, state } = await fx.create(browser, width, { mobile, searchHits: HITS, fixtures: node(ANNA) });
  try {
    await empty(page);
    check((await rows(page)).length === 0 && !(await page.locator('.recent').count()), `${at}: nothing searched yet: no Recent`);
    // Half-typed words are searched, not kept; Enter keeps them
    await type(page, 'jour'); await empty(page);
    check((await rows(page)).length === 0, `${at}: words only typed are not kept`);
    await run(page, 'journey'); await empty(page);
    await reads(page, ['journey'], `${at}: Enter keeps the search`);
    // A result opened, a result played: newest first, and not the words typed to find it
    await type(page, 'sef');
    await press(page, '#sresults [data-skind="artist"] [data-tile], #sresults [data-sopen="top"]', `${at}: the artist found`);
    await until(async () => (await where(page)).startsWith('/artist/')); await empty(page);
    await reads(page, ['Sefa|Artist', 'journey'], `${at}: an artist opened from a search comes first, the half-typed "sef" is not kept`);
    await type(page, 'time');
    await playSong(page, `${at}: the song's Play`); await empty(page);
    await reads(page, ['Journey Through Time|Song · Sefa, Dr. Peacock', 'Sefa|Artist', 'journey'], `${at}: a song played from a search comes first`);
    check(!/token|fixture-owner/.test(await kept(page)) && /albums\/7\/cover/.test(await kept(page)), `${at}: its cover is kept without the sign-in token`);
    await type(page, 'jo');
    await press(page, '#sresults [data-skind="album"] [data-tile]', `${at}: the album found`); await until(async () => (await where(page)).startsWith('/album/')); await empty(page);
    await reads(page, ['Journey|Album', 'Journey Through Time|Song · Sefa, Dr. Peacock', 'Sefa|Artist', 'journey'], `${at}: an album reads "Album"`);
    await page.screenshot({ path: path.join(shots, `${at}-page.png`) });
    // The same again moves up, whatever its case
    await run(page, 'Journey'); await empty(page);
    await reads(page, ['Journey', 'Journey|Album', 'Journey Through Time|Song · Sefa, Dr. Peacock', 'Sefa|Artist'], `${at}: the same search again moves up, no double`);
    // Opens again: an artist's page, and a search with the source it went to
    await press(page, `${PAGE} [data-recent="3"]`, `${at}: Sefa in Recent`);
    check(await until(async () => (await where(page)) === '/artist/lib-11'), `${at}: a tap opens it again (${await where(page)})`);
    await empty(page);
    check((await rows(page))[0] === 'Sefa|Artist', `${at}: opened again, it moves up`);
    await fx.go(page, '/search?q=dub&in=library'); await page.locator('#sresults [data-skind]').first().waitFor();
    await page.locator('#search').press('Enter'); await empty(page);
    check((await rows(page))[0] === 'dub|in Library', `${at}: a search of one source says which (${(await rows(page))[0]})`);
    state.hits.length = 0; await press(page, `${PAGE} [data-recent="0"]`, `${at}: dub in Recent`);
    check(await until(() => state.hits.some((h) => h.v === '/search' && /q=dub&in=library/.test(h.q))) && (await where(page)) === '/search?q=dub&in=library' && (await page.inputValue('#search')) === 'dub', `${at}: and runs again in that source (${await where(page)})`);
    // At most 10
    await empty(page); for (let n = 1; n <= 9; n++) await run(page, `mix ${n}`);
    await empty(page);
    await reads(page, ['mix 9', 'mix 8', 'mix 7', 'mix 6', 'mix 5', 'mix 4', 'mix 3', 'mix 2', 'mix 1', 'dub|in Library'], `${at}: ten at most, the oldest go`);
    await fx.cleanCopy(page);

    // × and Clear all, each with Undo
    const ten = await rows(page);
    await press(page, `${PAGE} [data-recentx="2"]`, `${at}: mix 7's ×`);
    await reads(page, ten.filter((r) => r !== 'mix 7'), `${at}: × takes one out`);
    await undo(page, `${at}: after ×`); await reads(page, ten, `${at}: Undo brings it back to its place`);
    await press(page, `${PAGE} [data-recentclear]`, `${at}: Clear all`);
    check(await until(async () => !(await page.locator('.recent').count()) && !(await kept(page))) && ten.length === 10, `${at}: Clear all takes all of them out, of the browser too`);
    await undo(page, `${at}: after Clear all`); await reads(page, ten, `${at}: Undo brings them all back`);

    await press(page, `${PAGE} [data-recentx="1"]`, `${at}: mix 8's ×`); await run(page, 'mix 5'); await undo(page, `${at}: after a search in between`); await empty(page);
    check((await rows(page)).slice(0, 4).join() === 'mix 5,mix 9,mix 8,mix 7', `${at}: Undo after another search: both in their places (${(await rows(page)).slice(0, 4)})`);
    await run(page, 'mix 6'); await run(page, 'mix 7'); await run(page, 'mix 8'); await run(page, 'mix 9'); await empty(page);
    ten.splice(0, 5, 'mix 9', 'mix 8', 'mix 7', 'mix 6', 'mix 5');

    // The keyboard, from the box: arrows, Delete, Enter; every row and × has its name
    await page.locator('#search').focus(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
    let on = await lit(page); check(on && on.name === 'mix 8' && on.said, `${at}: ↓ ↓ stands on the second, named for a screen reader (${JSON.stringify(on)})`);
    await page.keyboard.press('Delete'); await reads(page, ten.filter((r) => r !== 'mix 8'), `${at}: Delete takes it out`);
    on = await lit(page); check(on && on.name === 'mix 7', `${at}: the next one is then the one stood on (${JSON.stringify(on)})`);
    await page.keyboard.press('Enter');
    check(await until(async () => (await where(page)) === '/search?q=mix%207'), `${at}: Enter runs it (${await where(page)})`);
    const names = async () => page.evaluate((at) => [...document.querySelectorAll(`${at} [data-recent]`)].slice(-1).flatMap((e) => [`${e.getAttribute('role')}: ${e.getAttribute('aria-label')}`, e.querySelector('[data-recentx]').getAttribute('aria-label')]), PAGE);
    await empty(page); const said = await names();
    check(said[0] === 'button: Search “dub” in Library' && said[1] === 'Remove Search “dub” in Library from Recent', `${at}: names for a screen reader (${said.join(' / ')})`);
    // … and from a row itself
    if (await page.locator(`${PAGE} [data-recent="0"]`).count()) { await page.locator('#search').focus(); await page.locator(`${PAGE} [data-recent="0"]`).focus(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Delete'); }
    check(await until(() => page.evaluate(() => { const a = document.activeElement; return !!a && a.dataset.recent === '1' && a.querySelector('.name').textContent === 'mix 6'; })), `${at}: ↓ and Delete on a row itself, the focus goes to the next`);

    // While typing: the earlier searches that match come first, gone once Enter is pressed
    await type(page, 'mi');
    const early = () => page.evaluate(() => { const b = document.querySelector('#searlier'); const r = document.querySelector('#scopechips'); return b ? { chips: [...b.querySelectorAll('.chip')].map((c) => c.textContent.trim()), first: b.getBoundingClientRect().bottom <= r.getBoundingClientRect().top + 1, h: Math.min(...[...b.querySelectorAll('.chip')].map((c) => c.getBoundingClientRect().height)) } : null; });
    let e = await early();
    check(e && e.first && e.chips.join() === 'mix 7,mix 6,mix 5,mix 4', `${at}: typing "mi", the newest earlier searches that match stand over the results (${JSON.stringify(e)})`);
    if (mobile) check(e && e.h >= 44, `${at}: 44 px to tap (${e && e.h})`);
    await page.screenshot({ path: path.join(shots, `${at}-typing.png`) });
    await page.locator('#search').press('Enter');
    check(!!e && (await until(async () => !(await early()))), `${at}: Enter on the words typed: only their results`);
    await type(page, 'mix'); await press(page, '#searlier [data-earlier="1"]', `${at}: an earlier search`);
    check(await until(async () => (await where(page)) === '/search?q=mix%206'), `${at}: a tap runs the earlier search (${await where(page)})`);
    await empty(page); check((await rows(page)).slice(0, 2).join() === 'mix 6,mi', `${at}: and it moves up, "mix" is not kept (${(await rows(page)).slice(0, 2)})`);

    // No request carries it: only what was searched, to the search itself
    state.hits.length = 0; await empty(page); await press(page, '#me', `${at}: the account button`); await page.keyboard.press('Escape');
    const told = state.hits.filter((h) => /mix|journey|sefa/i.test(`${h.q} ${h.body || ''}`) || /mix/i.test(h.v));
    check((await rows(page)).length > 5 && !told.length, `${at}: showing Recent sends nothing of it to the node (${told.map((h) => h.v)})`);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// Under the empty box on any other page
async function under(browser, width) {
  const at = `${width} under the box`; const mobile = width < 600;
  const { context, page, state } = await fx.create(browser, width, { mobile, searchHits: HITS, fixtures: node(ANNA) });
  try {
    await empty(page); await run(page, 'dub'); await run(page, 'acid'); await type(page, 'sef');
    await press(page, '#sresults [data-skind="artist"] [data-tile], #sresults [data-sopen="top"]', `${at}: the artist found`); await until(async () => (await where(page)).startsWith('/artist/'));
    const three = ['Sefa|Artist', 'acid', 'dub'];
    await fx.go(page, '/playlists'); await page.locator('#main .page-head h2').first().waitFor();
    check(!(await rows(page, POP)).length, `${at}: not there before the box is used`);
    await page.locator('#search').click();
    await reads(page, three, `${at}: the empty box focused shows Recent`, POP);
    const m = await page.evaluate(() => { const p = document.querySelector('#recentpop'); if (!p || p.hidden) return null; const r = p.getBoundingClientRect(); const s = document.querySelector('.search').getBoundingClientRect(); const x = [...p.querySelectorAll('[data-recentx], [data-recentclear]')].map((b) => b.getBoundingClientRect()); return { gap: Math.round(r.top - s.bottom), left: r.left, right: innerWidth - r.right, w: Math.min(...x.map((b) => b.width)), h: Math.min(...x.map((b) => b.height)), rows: Math.min(...[...p.querySelectorAll('[data-recent]')].map((b) => b.getBoundingClientRect().height)), open: document.querySelector('#search').getAttribute('aria-expanded') }; });
    check(m && m.gap >= 0 && m.gap <= 16 && m.left >= 0 && m.right >= 0 && m.open === 'true', `${at}: it hangs under the box, inside the window (${JSON.stringify(m)})`);
    if (mobile) check(m && m.w >= 44 && m.h >= 44 && m.rows >= 44, `${at}: ×, Clear all and the rows are 44 px to tap`);
    await page.screenshot({ path: path.join(shots, `${width}-under.png`) });
    await press(page, `${POP} [data-recentx="1"]`, `${at}: acid's ×`);
    await reads(page, ['Sefa|Artist', 'dub'], `${at}: × takes one out and the list stays`, POP);
    await page.locator('#search').press('Escape');
    check(three.length === 3 && (await until(async () => !(await rows(page, POP)).length)) && (await where(page)) === '/playlists', `${at}: Escape closes it, the page stays`);
    await page.locator('#search').click(); await page.keyboard.press('ArrowDown');
    const on = await lit(page); check(on && on.name === 'Sefa' && on.said, `${at}: ↓ stands on the first (${JSON.stringify(on)})`);
    await page.keyboard.press('Enter');
    check((await until(async () => (await where(page)) === '/artist/lib-11')) && !(await rows(page, POP)).length, `${at}: Enter opens it and the list is gone (${await where(page)})`);
    await page.evaluate(() => document.querySelector('#search').focus()); await until(async () => (await rows(page, POP)).length > 0); await page.keyboard.press('ArrowDown');
    const open = (await rows(page, POP)).length; await page.evaluate(() => history.back()); await until(async () => (await where(page)) === '/playlists');
    check(open === 2 && (await until(async () => !(await rows(page, POP)).length)), `${at}: Back to another page closes it (${open} rows before)`);
    await page.keyboard.press('Enter'); await sleep(200); check(open === 2 && (await where(page)) === '/playlists', `${at}: and Enter then opens nothing unseen`);
    await page.evaluate(() => history.forward()); await until(async () => (await where(page)) === '/artist/lib-11'); await page.evaluate(() => document.activeElement.blur());
    // Typed words close it; the box emptied on Search goes back to the page with Recent under the box
    await page.locator('#search').click(); await reads(page, ['Sefa|Artist', 'dub'], `${at}: there again on the artist's page`, POP);
    await page.keyboard.type('jo'); await until(async () => (await where(page)).startsWith('/search'));
    check(!(await rows(page, POP)).length, `${at}: gone while typing`);
    await page.locator('#search').fill('');
    if (mobile) await reads(page, ['Sefa|Artist', 'dub'], `${at}: emptied, the phone's Search tab lists them`);
    else { check(await until(async () => (await where(page)) === '/artist/lib-11'), `${at}: emptied, back on the page it was typed on`); await reads(page, ['Sefa|Artist', 'dub'], `${at}: with Recent under the empty box`, POP); }
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// Never written down: links, keys, invites, codes and tokens, also those that are searched as words
async function secrets(browser) {
  const { context, page, state } = await fx.create(browser, 1280, { searchHits: HITS, fixtures: node(ANNA) });
  try {
    await empty(page); await run(page, 'AC/DC'); await run(page, 'will.i.am 1999-2000'); await run(page, 'deadmau5');
    await empty(page); await reads(page, ['deadmau5', 'will.i.am 1999-2000', 'AC/DC'], 'names with marks and numbers in them are kept');
    for (const q of [BEN, `pk:${BEN}`, `pubky${BEN}`, `https://pubky.app/profile/${BEN}`, 'https://tidal.com/track/5', 'tidal.com/track/5', `look pubky://${BEN}/pub/x`, 'pubkyauth:///?caps=x&secret=abc', 'J4KX-9QWE-ZZ2P', 'ABCD-EFGH-JKLM', 'my code: 4821', 'token=abc', '482913', 'pmo_8fj3k20dk3lqpz0x', 'Zk3pQ9xW2v']) {
      await empty(page); await page.locator('#search').fill(q); await page.locator('#search').press('Enter'); await sleep(350);
      const s = await kept(page); check(s && !s.includes(q.replace(/^.*(pubky:|pk:)/, '')) && JSON.parse(s).length === 3, `not kept: ${q.slice(0, 34)}${q.length > 34 ? '…' : ''}`);
    }
    for (const [end, left] of [['?%74oken=s3cr3t', true], ['?jwt=s3cr3t', true], ['?size=1;token=s3cr3t', true], ['?size=s3cr3t', false]]) {
      state.searchHits = HITS.map((h) => (h.id === 'tidal-5' ? { ...h, image: `https://covers.example/5.jpg${end}` } : h));
      await empty(page); await page.evaluate(() => localStorage.removeItem('pm.searches.owner')); await type(page, 'home'); await press(page, '#sresults [data-ssong="1"]', 'the second song'); await until(async () => (await where(page)).startsWith('/song/')); await empty(page);
      check((await rows(page))[0] === 'Journey Home|Song · Sefa' && /s3cr3t/.test(await kept(page)) !== left, `a cover at 5.jpg${end} is ${left ? 'left out of what is kept' : 'kept'}`);
    }
    check(!state.errors.length, `links and keys: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// Settings' switch, log out, and another person in the same browser
async function person(browser, width) {
  const at = `${width} person`;
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, searchHits: HITS, fixtures: node(ANNA) });
  try {
    await empty(page); await run(page, 'dub'); await empty(page); await reads(page, ['dub'], `${at}: Anna's search is kept`);
    state.fixtures = node(null); await empty(page); await reads(page, ['dub'], `${at}: still hers when the node can't say her key for now`);
    state.fixtures = node(ANNA); await empty(page); await reads(page, ['dub'], `${at}: and when it can again`);
    await fx.go(page, '/settings/accounts'); const sw = page.locator('#setsearches');
    if (check(await until(async () => (await sw.count()) > 0 && (await sw.isVisible())), `${at}: Settings has Remember searches`)) {
      check(await sw.isChecked(), `${at}: on by default`);
      await sw.scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(shots, `${width}-settings.png`) });
      await sw.click(); check(await until(async () => !(await kept(page))), `${at}: switched off, the list is cleared`);
      await empty(page); await run(page, 'acid'); await empty(page);
      check(!(await rows(page)).length && !(await kept(page)), `${at}: off, nothing is kept, after a reload too`);
      await fx.go(page, '/settings/accounts'); await sw.waitFor(); check(!(await sw.isChecked()), `${at}: and the switch still reads off`);
      await sw.click(); await empty(page); await run(page, 'dub'); await empty(page); await reads(page, ['dub'], `${at}: on again, searches are kept again`);
    }
    // Another person logged in here (the list left behind, as after a browser that was closed)
    state.fixtures = listener(); await fx.go(page, '/'); await page.locator('#main h2, #main h3').first().waitFor();
    check((await until(async () => !(await kept(page)))), `${at}: Ben logged in: Anna's list is gone from the browser`);
    await empty(page); check(!(await rows(page)).length, `${at}: and Ben sees none of it`);
    await run(page, 'acid'); await empty(page); await reads(page, ['acid'], `${at}: Ben's own are kept`);
    // Anna's list still in the browser when Ben opens Search: never shown
    await page.evaluate((a) => ['owner', a].forEach((who) => localStorage.setItem(`pm.searches.${who}`, JSON.stringify([{ k: 'q', t: 'anna only', in: 'everywhere', at: 1 }]))), ANNA);
    await empty(page); check((await rows(page)).join() === 'acid' && !/anna only/.test(await kept(page)), `${at}: another person's list is never shown, only removed (${await rows(page)})`);
    await run(page, 'acid'); await empty(page); await reads(page, ['acid'], `${at}: Ben's search before log out`);
    await press(page, '#me', `${at}: the account menu`); await page.getByText('Log out', { exact: true }).first().click();
    check(await until(async () => state.hits.some((h) => h.v === '/me/token' && h.m === 'DELETE') && !(await kept(page).catch(() => 'moving'))), `${at}: gone at log out`);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// Two people in two tabs of one browser, and a session the node ended
async function tabs(browser) {
  const { context, page, state } = await fx.create(browser, 1280, { searchHits: HITS, fixtures: node(ANNA) });
  try {
    await empty(page); await run(page, 'dub'); await empty(page); await reads(page, ['dub'], 'two tabs: Anna (the owner) in the first');
    const ben = await context.newPage(); ben.setDefaultTimeout(15000);
    await ben.addInitScript(() => localStorage.setItem('pm.token', 'ben-token'));
    await ben.route('**/v1/me', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(listener()['/me'].body) }));
    await empty(ben); check(!(await rows(ben)).length, 'two tabs: Ben logs in in the second and sees none of hers');
    await run(ben, 'acid'); await sleep(300); await empty(ben);
    await reads(ben, ['acid'], "two tabs: Ben's list stands though Anna's tab is open on Search");
    check(!(await rows(page)).some((r) => r === 'acid'), `two tabs: and Anna's tab shows nothing of Ben's (${await rows(page)})`);
    await run(page, 'anna two'); await sleep(200);
    check((await list(page, BEN)) === 'acid' && (await list(page, 'owner')).startsWith('anna two'), "two tabs: a search in Anna's tab goes to her own list");
    await page.locator('#me').click(); await page.getByText('Log out', { exact: true }).first().click();
    check(await until(async () => state.hits.some((h) => h.v === '/me/token' && h.m === 'DELETE') && !/anna two/.test(await kept(ben))), 'two tabs: Anna logs out: her list is gone though the browser is now Ben’s');
    check((await list(ben, BEN)) === 'acid', "two tabs: and Ben's stays");
    check(!state.errors.length, `two tabs: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
  const s = await fx.create(browser, 1280, { searchHits: HITS, fixtures: node(ANNA) });
  try {
    await empty(s.page); await run(s.page, 'dub'); await empty(s.page); const had = await rows(s.page);
    s.state.fixtures = { ...node(ANNA), '/playlists': { status: 401, body: { error: 'missing or wrong bearer token' } } };
    await s.page.evaluate(() => document.querySelector('[data-view="playlists"]').click());
    check(had.length === 1 && (await until(async () => !(await kept(s.page).catch(() => 'moving')))), 'a session the node ended: the list is gone');
  } finally { await s.context.close(); }
}

// The app without a node, with a Home and without one; and a browser that keeps nothing for the page
async function others(browser) {
  for (const [what, caps] of [['phone mode', ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'home', 'discover']], ['phone mode, search only', ['search', 'items', 'sources']]]) {
    const { context, page, state } = await fx.create(browser, 412, { mobile: true, searchHits: HITS, fixtures: phone(caps) });
    try {
      await empty(page); await run(page, 'dub'); await type(page, 'jour');
      await playSong(page, `${what}: the song's Play`); await empty(page);
      await reads(page, ['Journey Through Time|Song · Sefa, Dr. Peacock', 'dub'], `${what}: played and searched, newest first`);
      await page.screenshot({ path: path.join(shots, `${what.replace(/\W+/g, '-')}.png`) });
      await press(page, `${PAGE} [data-recent="1"]`, `${what}: dub`); check(await until(async () => (await where(page)) === '/search?q=dub'), `${what}: runs again`);
      await empty(page); await press(page, `${PAGE} [data-recentclear]`, `${what}: Clear all`); check(await until(async () => !(await kept(page))), `${what}: Clear all`);
      await fx.go(page, '/settings/accounts'); check(await until(async () => (await page.locator('#setsearches').count()) > 0), `${what}: Settings has Remember searches`);
      check(!state.errors.length, `${what}: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }
  { // Someone listening on another person's node
    const { context, page, state } = await fx.create(browser, 1280, { searchHits: HITS, role: 'listener', fixtures: listener() });
    try {
      await empty(page); await run(page, 'dub'); await empty(page); await reads(page, ['dub'], 'listener: their own search is kept');
      await fx.go(page, '/settings/accounts'); check(await until(async () => (await page.locator('#setsearches').count()) > 0), 'listener: Settings has Remember searches');
      check(!state.errors.length, `listener: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }
  const { context, page, state } = await fx.create(browser, 1280, { searchHits: HITS, fixtures: node(ANNA) });
  try {
    await context.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } }));
    await empty(page); await run(page, 'dub'); check((await page.locator('#sresults [data-skind]').count()) > 0, 'no storage: search works'); await type(page, 'sef');
    await press(page, '#sresults [data-skind="artist"] [data-tile], #sresults [data-sopen="top"]', 'no storage: the artist found'); check(await until(async () => (await where(page)) === '/artist/lib-11'), 'no storage: a result opens');
    await empty(page); check(!(await rows(page)).length, 'no storage: nothing is remembered');
    await fx.go(page, '/settings/accounts'); const sw = page.locator('#setsearches');
    check((await until(async () => (await sw.count()) > 0)) && (await sw.isDisabled()) && !(await sw.isChecked()), 'no storage: Settings says so, the switch is off and can’t be pressed');
    check(!state.errors.length, `no storage: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

// A feed-only Pubky podcast result (whose sources lack "podcasts") is remembered and reopens /podcast/...
async function podcasts(browser) {
  const feedUrl = 'https://podcast.example/pubky.xml';
  const feedId = 'feed:' + Buffer.from(feedUrl).toString('base64url');
  const podHit = {
    kind: 'podcast',
    id: feedId,
    title: 'Pubky Cast',
    subtitle: 'Mina Reid',
    sources: ['pubky'],
    feed_url: feedUrl,
    keys: [],
  };
  const { context, page, state } = await fx.create(browser, 1280, {
    searchHits: [podHit],
    fixtures: node(ANNA, {
      '/sources': { body: [{ id: 'library', name: 'Your library', enabled: true, healthy: true, features: ['search', 'play'], status: 'ready' }, { id: 'podcasts', name: 'Podcasts', enabled: true, healthy: true, features: ['search', 'play'], status: 'ready' }] },
      '/podcasts/subscriptions': { body: { subscriptions: [] } },
      '/podcasts/new': { body: { episodes: [] } },
      [`/podcasts/shows/${encodeURIComponent(feedId)}`]: {
        body: {
          source: 'Podcasts',
          id: feedId,
          title: 'Pubky Cast',
          creator: 'Mina Reid',
          url: feedUrl,
          feed_id: null,
          feed_url: feedUrl,
          subscribed: false,
          description: 'Independent feed on Pubky',
          tracks: [],
        },
      },
    }),
  });
  try {
    await empty(page);
    await type(page, 'pubky');
    await press(page, '#sresults [data-sother="podcast:0"]', 'Pubky podcast search result');
    const wantPath = `/podcast/${encodeURIComponent(feedId)}`;
    check(await until(async () => (await where(page)) === wantPath), `Pubky podcast opens in-app (${await where(page)})`);
    await empty(page);
    await reads(page, ['Pubky Cast|Podcast'], 'Pubky podcast without "podcasts" source is kept in Recent');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.searches.owner') || '[]')[0] || null);
    check(saved && saved.v === 'podcast' && saved.a && saved.a.id === feedId && saved.a.feed === feedUrl, `Pubky podcast Recent stores podcast route (${JSON.stringify(saved)})`);
    await press(page, `${PAGE} [data-recent="0"]`, 'Pubky podcast in Recent');
    check(await until(async () => (await where(page)) === wantPath && page.evaluate(() => /Pubky Cast/.test(document.querySelector('#main h1')?.textContent || ''))), `Pubky podcast Recent reopens Show page (${await where(page)})`);
    check(!state.errors.length, `Pubky podcast Recent: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [412, 1280]) { await keeps(browser, w); await under(browser, w); await person(browser, w); }
    await secrets(browser); await tabs(browser); await others(browser); await podcasts(browser);
  } finally { await browser.close(); }
  console.log(`${ok} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
