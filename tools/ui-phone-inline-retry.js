// A Try again at the end of a line of words (not in a notice box) is a full 44 px target on a phone,
// as a notice's Try again is (.notice.retry, app.css) and the tags' one in an item page's hero. A Home
// row's "did not answer" (Recently played/added, a Pubky row, a See all page), Comments' "couldn't be
// read just now", a drive's folder list, TIDAL's collection and the copy dialog's totals were 40 px.
//   * source check: every small Try again button in the UI parts (one put in as a ${const} too; each
//     part read whole, so a button split over source lines is found) is in a notice with .retry or
//     data-failed, is the hero tags' (data-htag-retry, data-htag-pubretry), or carries .again (the
//     class app.css makes 44 px on a phone), so a Try again added later is not missed;
//   * Home with the library and a Pubky row failing, an item page's Comments that Nexus didn't give,
//     and a cloud drive's folders that can't be read (Add a folder): at 360 and 412 px (phone shell)
//     each Try again is >= 44 px tall, on one line with its words (Home) or beside or under them,
//     not touching (Comments, the folder list); at 1280 px it keeps its desktop size;
//   * one word for it: no small button says "Retry" (an artist's releases and its View all page
//     said Retry, 40 px on a phone; Settings' rows that couldn't be read said Retry, already 44 px
//     in their lists; Search's whole-search and per-source ones said Retry, 40 px on a phone) but
//     the one the scan names (a failed download's, which starts the download again); an artist's
//     releases that didn't arrive, a View all page that couldn't be read and People & access with
//     its lists failing: each Try again 44 px at 360/412, its desktop size at 1280.
// Real candidate assets on the fixture origin (tools/ui-fixture.js).
//   node tools/ui-phone-inline-retry.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-inline-retry-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

// The source check, over each part of app.js read whole (not one line at a time), so a button
// whose markup is split over several source lines is found too
const PARTS = path.join(ROOT, 'crates/pm-web/ui/app');
// a button whose words end in Try again, its attributes in any order (an icon before the words too)
const BUTTON = /<button\b([^>]*)>([^<]*)Try\s+again\s*<\/button>/;
const CONST = new RegExp(`const (\\w+) = ['\`](${BUTTON.source})['\`]`, 'g');
// The small Try again buttons in a part's text: [{ line, cls, inNotice, tags, again }]
const scan = (text) => {
  // a Try again kept in a const: where it is put in as ${name} is where it is drawn (the const's
  // own text draws nothing; blanked to spaces, so every offset and line stays where it was)
  const consts = new Map();
  for (const c of text.matchAll(CONST)) consts.set(c[1], c[2].replace(/\n/g, ' '));
  let drawn = text.replace(CONST, (x) => x.replace(/[^\n]/g, ' '));
  for (const [name, html] of consts) drawn = drawn.split('${' + name + '}').join(html);
  const found = [];
  const re = new RegExp(BUTTON.source, 'g'); let m;
  while ((m = re.exec(drawn))) {
    const cls = (/\bclass="([^"]*)"/.exec(m[1]) || [])[1] || '';
    if (!/\bbtn\b/.test(cls) || !/\bsm\b/.test(cls)) continue; // (a full-size .btn, a link: not this rule's)
    // Where its notice may be: on its own line, or back to the start of the template it is in when
    // that began on an earlier line (a notice opened there, the button lines below). A statement
    // ending in between (a line ending in ;) means that backtick closed another template: then
    // only its own line counts (a notice can't be taken from code it isn't in)
    const lineStart = drawn.lastIndexOf('\n', m.index) + 1;
    const tick = drawn.lastIndexOf('`', m.index);
    const multi = tick >= 0 && tick < lineStart && !/;[ \t]*\n/.test(drawn.slice(tick, lineStart));
    const before = drawn.slice(multi ? tick + 1 : lineStart, m.index);
    // (the last notice opened before it, and not closed again before it)
    const opened = [...before.matchAll(/<(?:div|p) class="([^"]*\bnotice\b[^"]*)"([^>]*)>/g)].pop();
    const shut = Math.max(before.lastIndexOf('</div>'), before.lastIndexOf('</p>'));
    found.push({
      line: drawn.slice(0, m.index).split('\n').length, cls,
      inNotice: !!opened && opened.index > shut && (/\bretry\b/.test(opened[1]) || /data-failed/.test(opened[2])),
      tags: /data-htag-(?:pub)?retry/.test(m[1]), // (your tags' or Pubky tags' Try again in the hero)
      again: /\bagain\b/.test(cls),
    });
  }
  return found;
};
// (the scan itself: a button split over lines is found, its notice lines above it counts, and a
// one-line button reads as before)
const probe = (src) => scan(src).map((b) => `${b.line}:${b.inNotice ? 'notice' : b.tags ? 'tags' : b.again ? 'again' : 'bare'}`).join(' ');
const split = probe('x = `<p>Failed. <button class="btn sm"\n  type="button" data-x>Try again</button></p>`;');
check(split === '1:bare', `the scan finds a Try again whose button is split over two lines (${split})`);
const block = probe('x = `<p>Failed.\n  <button class="btn sm" type="button">\n    Try again\n  </button></p>`;');
check(block === '2:bare', `…and one laid out over three lines, its words on their own line (${block})`);
check(probe('x = `<p>Failed. <button class="btn sm again" type="button">Try\n again</button></p>`;') === '1:again', 'the scan finds one whose words are split over two lines, with its .again');
check(probe('x = `<div class="notice retry">Failed.\n  <button class="btn sm" type="button">Try again</button></div>`;') === '2:notice', 'the scan sees the .retry notice opened on the line above');
check(probe('x = `<div class="notice retry">a</div>`;\ny = "<p>b " +\n  "<button class=\"btn sm\">Try again</button></p>";') === '3:bare', 'a notice in another template, closed, does not count for a button on a later line');
check(probe("// a `quoted` word\nconst n = '<div class=\"notice retry\">';\nh = n + '<button class=\"btn sm\">Try again</button></div>';") === '3:bare', 'nor a notice in plain code after a template closed above');
check(probe("const t = '<button class=\"btn sm\" type=\"button\">Try again</button>';\nx = `<p>a ${t}</p>`;") === '2:bare', 'a Try again kept in a const is found where it is put in');
let small = 0; let inline = 0; // (how many it found: a markup reformat that finds none must not pass)
for (const f of fs.readdirSync(PARTS).filter((n) => n.endsWith('.js')).sort()) {
  for (const b of scan(fs.readFileSync(path.join(PARTS, f), 'utf8'))) {
    small++;
    if (!b.inNotice && !b.tags) inline++;
    check(b.inNotice || b.tags || b.again, `${f}:${b.line} a small Try again is in a .retry notice, the hero tags' or .again (class "${b.cls}"${b.inNotice ? ', in a notice' : ''})`);
  }
}
check(small >= 20, `the scan found the small Try again buttons (${small}, at least 20)`);
check(inline >= 7, `…and the ones at the end of a line of words (${inline}, at least 7)`);
// The same action has one word: a small button that says only "Retry" is the one named here (a
// Bandcamp download that failed, data-bcdl, which downloads again), so a Retry added or left
// elsewhere fails here (Search's, data-sretry, says Try again too)
const RETRY = /<button\b([^>]*)>\s*Retry\s*<\/button>/g;
const KEPT = /\bdata-bcdl\b/;
let retries = 0;
for (const f of fs.readdirSync(PARTS).filter((n) => n.endsWith('.js')).sort()) {
  const text = fs.readFileSync(path.join(PARTS, f), 'utf8');
  for (const m of text.matchAll(RETRY)) {
    const cls = (/\bclass="([^"]*)"/.exec(m[1]) || [])[1] || '';
    if (!/\bbtn\b/.test(cls) || !/\bsm\b/.test(cls)) continue;
    retries++;
    check(KEPT.test(m[1]), `${f}:${text.slice(0, m.index).split('\n').length} a small button says Try again, not Retry (${m[1].trim()})`);
  }
}
check(retries >= 1, `the Retry scan finds the one it keeps (${retries}, at least 1)`);

const BUSY = { status: 503, body: { error: 'busy' } };
const WHY = { body: { section: 'trending-songs', items: [], tags: [], error: 'transport: error sending request' } };
const UNREAD = { body: { parent: fx.SONG, comments: [], indexed: false } };
// (Your library › Node library with one cloud drive, whose folders the test makes fail)
const drive = { id: 'google', name: 'Google Drive', configured: true, connected: true, user: 'me@example.com' };
const library = { '/library/folders': { body: [['/srv/music', true]] }, '/library/webdav': { body: [] }, '/library/hidden': { body: [] }, '/library/drives': { body: { providers: [drive], roots: [] } } };
// An artist whose releases didn't arrive (item.rs: albums empty, the catalogue's error), and another
// whose page can't be read at all (its View all page says so)
const artistPage = (id, extra) => ({ kind: 'artist', id, uri: null, target: { uri: `https://example.invalid/${id}` }, title: 'Synthetic artist', artist: null, album: null, year: null, image: null, source: 'TIDAL', source_id: 'tidal', section: 'artists', plays_from: { service: 'tidal', kind: 'artist', id, label: 'TIDAL', mode: 'full' }, connect: [], reading: false, pending: false, songs: [], total_ms: 0, albums: [], versions: [], also_on: [], about: [], open_on: [], related: [], concerts: [], ...extra });
const artists = {
  '/item/artist/tidal-1': { body: artistPage('tidal-1', { catalogue: { source: 'tidal', complete: false, error: 'tidal answered 502 Bad Gateway' } }) },
  '/item/artist/tidal-2': { status: 502, body: { error: 'TIDAL answered 502 Bad Gateway' } },
};
// People & access with its people, its own sign-ins and the apps' passwords failing to read
const people = { '/people': { status: 500, body: { error: 'the people list can’t be read' } }, '/me/sign-ins': { status: 500, body: { error: 'the sign-ins could not be read' } }, '/node/app-passwords': { status: 500, body: { error: 'the apps could not be read' } } };
const base = {
  ...library,
  ...artists,
  ...people,
  '/reviews': { body: { reviews: [] } },
  '/tags': { body: { tags: [], uri: fx.SONG } },
  '/node/settings': { body: { contact: 'me@example.com', discovery: true, token_replaceable: true } },
  '/home/following': { body: { section: 'following', items: [], note: 'Nobody you follow has tagged music lately.' } },
  '/home/new-collections': { body: { section: 'new-collections', items: [], note: 'No public collections yet.' } },
  '/home/tags': { body: { section: 'tags', items: [], tags: [] } },
  '/home/similar-people': { body: { section: 'similar-people', items: [], note: 'Tag a few songs.' } },
  '/home/trending-albums': { body: { section: 'trending-albums', items: [] } },
  '/home/trending-artists': { body: { section: 'trending-artists', items: [] } },
  '/home/concerts': { body: { section: 'concerts', items: [] } },
  '/home/podcasts': { body: { section: 'podcasts', items: [] } },
  '/home/yours': { body: { section: 'yours', items: [] } },
  '/home/new': { body: { section: 'new', items: [] } },
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      const { context, page } = await fx.create(browser, width, { mobile: phone, fixtures: { ...base, '/library/home': BUSY, '/home/trending-songs': WHY, '/comments': UNREAD } });
      // the button's height, and whether its words and it share one line (the line is as tall as it)
      const measure = (sel) => page.evaluate((q) => {
        const b = document.querySelector(q); if (!b) return null;
        const p = b.parentElement; const r = b.getBoundingClientRect(); const pr = p.getBoundingClientRect();
        const words = [...p.childNodes].filter((n) => n !== b && n.textContent.trim());
        const range = document.createRange(); if (words.length) { range.setStartBefore(words[0]); range.setEndAfter(words[words.length - 1]); }
        const rects = words.length ? [...range.getClientRects()].filter((x) => x.width && x.height) : [pr];
        const last = rects.reduce((a, x) => (x.bottom > a.bottom ? x : a), rects[0]);
        return { h: Math.round(r.height * 10) / 10, sameLine: last.top < r.bottom && last.bottom > r.top, gap: Math.round(r.top - last.bottom), shell: document.documentElement.dataset.shell || '' };
      }, sel);
      // (oneLine: its words and it on one line, as a Home row is; else it may go under them, not touching)
      const look = (m, what, oneLine) => {
        if (!m) { check(false, `${at}: ${what} is drawn`); return; }
        if (phone) check(m.h >= 44, `${at}: ${what} is a 44 px target on a phone (${m.h} px, shell ${m.shell})`);
        else check(m.h < 44, `${at}: ${what} keeps its desktop size (${m.h} px)`);
        if (oneLine) check(m.sameLine, `${at}: ${what} is on one line with its words`);
        else check(m.sameLine || m.gap >= 2, `${at}: ${what} is beside its words or under them, not touching (${m.sameLine ? 'beside' : `${m.gap} px under`})`);
      };
      try {
        await fx.go(page, '/');
        await page.locator('#h-played [data-hretry]').waitFor({ timeout: 8000 }).catch(() => {});
        look(await measure('#h-played [data-hretry]'), 'Recently played\'s Try again ("The library did not answer.")', true);
        await page.locator('#h-trending-songs [data-hretry]').waitFor({ timeout: 8000 }).catch(() => {});
        look(await measure('#h-trending-songs [data-hretry]'), 'Trending songs\' Try again ("Pubky did not answer.")', true);
        await page.locator('#h-played').screenshot({ path: path.join(SHOTS, `home-row-${width}.png`) }).catch(() => {});
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(over <= 0, `${at}: Home is no wider than the screen (${over} px over)`);
        await fx.go(page, '/song/lib-1');
        await page.locator('#icomments [data-cagain]').waitFor({ timeout: 8000 }).catch(() => {});
        await page.locator('#icomments [data-cagain]').scrollIntoViewIfNeeded().catch(() => {});
        look(await measure('#icomments [data-cagain]'), 'Comments\' Try again ("couldn’t be read just now")');
        await page.locator('#icomments').screenshot({ path: path.join(SHOTS, `comments-${width}.png`) }).catch(() => {});
        // A drive's folder list that can't be read, in the Add a folder dialog: the Try again after the
        // drive's error is measured too (not only found by the scan), so a dialog rule can't shrink it
        await page.route('**/v1/library/drives/google/folders*', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The drive refused to list its folders' }) }));
        await fx.go(page, '/settings/library');
        await page.locator('[data-dr-add="google"]').click();
        await page.locator('dialog.dialog[open] #dfbox [data-dfretry]').waitFor({ timeout: 8000 }).catch(() => {});
        const said = await page.locator('dialog.dialog[open] #dfbox .hfail').textContent().catch(() => '');
        check(/refused to list/.test(said || ''), `${at}: the folder list says the drive's error (${JSON.stringify((said || '').trim())})`);
        look(await measure('dialog.dialog[open] #dfbox [data-dfretry]'), 'a drive folder list\'s Try again');
        await page.locator('dialog.dialog[open]').screenshot({ path: path.join(SHOTS, `drive-folders-${width}.png`) }).catch(() => {});
        await page.keyboard.press('Escape');
        // The words on the button: Try again, as every other failed read says it
        const label = (sel) => page.evaluate((q) => { const b = document.querySelector(q); return b ? b.textContent.trim() : null; }, sel);
        // An artist's releases that didn't arrive: the error and Try again (the notice under the hero)
        await fx.go(page, '/artist/tidal-1');
        await page.locator('#ialbums #irelretry').waitFor({ timeout: 8000 }).catch(() => {});
        await page.locator('#ialbums #irelretry').scrollIntoViewIfNeeded().catch(() => {});
        check(await label('#ialbums #irelretry') === 'Try again', `${at}: an artist's releases that didn't arrive say Try again (${JSON.stringify(await label('#ialbums #irelretry'))})`);
        look(await measure('#ialbums #irelretry'), 'an artist\'s releases\' Try again ("TIDAL didn’t list the releases")');
        await page.locator('#ialbums').screenshot({ path: path.join(SHOTS, `artist-releases-${width}.png`) }).catch(() => {});
        // A View all page whose artist can't be read: one box, its Try again
        await fx.go(page, '/artist/tidal-2/releases/albums');
        await page.locator('#main .notice #irelretry').waitFor({ timeout: 8000 }).catch(() => {});
        check(await label('#main .notice #irelretry') === 'Try again', `${at}: a View all page that couldn't be read says Try again (${JSON.stringify(await label('#main .notice #irelretry'))})`);
        look(await measure('#main .notice #irelretry'), 'a View all page\'s Try again ("The service isn’t answering right now")');
        await page.screenshot({ path: path.join(SHOTS, `releases-page-${width}.png`) }).catch(() => {});
        // Settings with three lists failing: each row's Try again (sign-ins live in Account, people & app passwords in This node)
        await fx.go(page, '/settings/people');
        await page.locator('#main [data-pa-error] [data-pa-retry]').first().waitFor({ timeout: 8000 }).catch(() => {});
        await page.evaluate(() => document.querySelectorAll('#main details[data-fold]').forEach((d) => { d.open = true; }));
        for (const [sel, what, row] of [['#main [data-pa-error] [data-pa-retry]', 'who else can use this node', 'the people row'], ['#papps [data-ap-error] [data-ap-retry]', 'the apps', 'the apps row']]) {
          await page.locator(sel).first().waitFor({ timeout: 8000 }).catch(() => {});
          await page.locator(sel).first().scrollIntoViewIfNeeded().catch(() => {});
          check(await label(sel) === 'Try again', `${at}: Settings › This node, "Couldn’t read ${what}" says Try again (${JSON.stringify(await label(sel))})`);
          const m = await measure(sel);
          if (!m) { check(false, `${at}: ${row}'s Try again is drawn`); continue; }
          if (phone) check(m.h >= 44, `${at}: ${row}'s Try again is a 44 px target on a phone (${m.h} px, shell ${m.shell})`);
          else check(m.h < 44, `${at}: ${row}'s Try again keeps its desktop size (${m.h} px)`);
        }
        await fx.go(page, '/settings/accounts');
        {
          const sel = '#pmine [data-si-error] [data-si-retry]';
          await page.locator(sel).first().waitFor({ timeout: 8000 }).catch(() => {});
          await page.locator(sel).first().scrollIntoViewIfNeeded().catch(() => {});
          check(await label(sel) === 'Try again', `${at}: Settings › Account, "Couldn’t read the other sign-ins" says Try again (${JSON.stringify(await label(sel))})`);
          const m = await measure(sel);
          if (!m) { check(false, `${at}: the sign-ins row's Try again is drawn`); }
          else if (phone) check(m.h >= 44, `${at}: the sign-ins row's Try again is a 44 px target on a phone (${m.h} px, shell ${m.shell})`);
          else check(m.h < 44, `${at}: the sign-ins row's Try again keeps its desktop size (${m.h} px)`);
        }
        await page.screenshot({ path: path.join(SHOTS, `people-${width}.png`), fullPage: true }).catch(() => {});
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(wide <= 0, `${at}: People & access is no wider than the screen (${wide} px over)`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
