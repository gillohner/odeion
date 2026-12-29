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
const pagedAlbums = Array.from({ length: 60 }, (_, i) => ({
  id: `alb-${i + 1}`, title: `Release ${i + 1}`, artist: 'Synthetic paged artist', year: 2024 - (i % 10),
  kind: 'album', release_type: 'album', compilation: false, section: 'albums', source: 'TIDAL', source_id: 'tidal', image: null,
}));
const artists = {
  '/item/artist/tidal-1': { body: artistPage('tidal-1', { catalogue: { source: 'tidal', complete: false, error: 'tidal answered 502 Bad Gateway' } }) },
  '/item/artist/tidal-2': { status: 502, body: { error: 'TIDAL answered 502 Bad Gateway' } },
  '/item/artist/tidal-paged': { body: artistPage('tidal-paged', { title: 'Synthetic paged artist', albums: pagedAlbums }) },
  '/item/artist/tidal-404': { status: 404, body: { error: 'not found' } },
  '/item/artist/lib-11': { status: 404, body: { error: 'not found' } },
  '/item/artist/lib-12': { body: artistPage('lib-12', { title: 'Library paged artist', source: 'Library', source_id: 'library', plays_from: { service: 'library', kind: 'artist', id: 'lib-12', label: 'Library', mode: 'full' }, albums: pagedAlbums }) },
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
  '/discover/explore/following': { body: { section: 'following', items: [], note: 'Nobody you follow has tagged music lately.' } },
  '/discover/explore/new-collections': { body: { section: 'new-collections', items: [], note: 'No public collections yet.' } },
  '/discover/explore/tags': { body: { section: 'tags', items: [], tags: [] } },
  '/discover/explore/similar-people': { body: { section: 'similar-people', items: [], note: 'Tag a few songs.' } },
  '/discover/explore/trending-albums': { body: { section: 'trending-albums', items: [] } },
  '/discover/explore/trending-artists': { body: { section: 'trending-artists', items: [] } },
  '/discover/explore/concerts': { body: { section: 'concerts', items: [] } },
  '/discover/explore/podcasts': { body: { section: 'podcasts', items: [] } },
  '/home/yours': { body: { section: 'yours', items: [] } },
  '/discover/explore/new': { body: { section: 'new', items: [] } },
};

const measureBtn = (page, sel) => page.evaluate((q) => {
  const b = document.querySelector(q); if (!b) return null;
  const p = b.parentElement; const r = b.getBoundingClientRect(); const pr = p.getBoundingClientRect();
  const words = [...p.childNodes].filter((n) => n !== b && n.textContent.trim());
  const range = document.createRange(); if (words.length) { range.setStartBefore(words[0]); range.setEndAfter(words[words.length - 1]); }
  const rects = words.length ? [...range.getClientRects()].filter((x) => x.width && x.height) : [pr];
  const lines = [];
  for (const x of rects) {
    const cur = lines.find((l) => Math.abs(l.top - x.top) < 6);
    if (cur) { cur.top = Math.min(cur.top, x.top); cur.bottom = Math.max(cur.bottom, x.bottom); cur.left = Math.min(cur.left, x.left); }
    else lines.push({ top: x.top, bottom: x.bottom, left: x.left });
  }
  lines.sort((a, b2) => a.top - b2.top);
  const first = lines[0] || pr;
  const last = lines[lines.length - 1] || pr;
  let maxLineGap = 0;
  for (let i = 1; i < lines.length; i++) maxLineGap = Math.max(maxLineGap, Math.round(lines[i].top - lines[i - 1].bottom));
  const cs = getComputedStyle(b);
  const alpha = (c) => { const m = /^rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/.exec(c || ''); return m ? (m[1] === undefined ? 1 : Number(m[1])) : 0; };
  const hasPill = parseFloat(cs.borderTopWidth) >= 1 && cs.borderTopStyle !== 'none' && alpha(cs.borderTopColor) > 0 && alpha(cs.backgroundColor) > 0;
  return { h: Math.round(r.height * 10) / 10, sameLine: last.top < r.bottom && last.bottom > r.top, gap: Math.round(r.top - last.bottom), lines: lines.length, maxLineGap, leftSkew: Math.round(r.left - first.left), shell: document.documentElement.dataset.shell || '', before: getComputedStyle(b, '::before').content, hasPill };
}, sel);

const checkBtnLayout = (page, width, sel, what, oneLine, stacked = false) => measureBtn(page, sel).then((m) => {
  const at = `${width}px`; const phone = width < 600;
  if (!m) { check(false, `${at}: ${what} is drawn`); return; }
  if (phone) {
    check(m.h >= 44, `${at}: ${what} is a 44 px target on a phone (${m.h} px, shell ${m.shell})`);
    if (!oneLine) check(m.before === 'none', `${at}: ${what} drops extra ::before touch reach on a phone (${m.before})`);
  }
  else check(m.h < 44, `${at}: ${what} keeps its desktop size (${m.h} px)`);
  if (oneLine) check(m.sameLine, `${at}: ${what} is on one line with its words`);
  else if (phone && stacked) {
    check(!m.sameLine && m.gap >= 8 && (m.lines < 2 || m.maxLineGap <= 6) && m.leftSkew <= 2, `${at}: ${what} stacks cleanly beneath evenly spaced text (sameLine=${m.sameLine}, gap=${m.gap}, lines=${m.lines}, maxLineGap=${m.maxLineGap}, leftSkew=${m.leftSkew})`);
    check(m.hasPill, `${at}: ${what} shows a visible button pill instead of floating ghost text on a phone`);
  }
  else check(m.sameLine || m.gap >= 2, `${at}: ${what} is beside its words or under them, not touching (${m.sameLine ? 'beside' : `${m.gap} px under`})`);
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      const { context, page } = await fx.create(browser, width, { mobile: phone, fixtures: { ...base, '/library/home': BUSY, '/discover/explore/trending-songs': WHY, '/comments': UNREAD } });
      // (oneLine: its words and it on one line, as a Home row is; stacked: phone wrapped prose above a separated button; else beside or under, not touching)
      const measure = (sel) => measureBtn(page, sel);
      const look = (m, what, oneLine, stacked = false) => {
        if (!m) { check(false, `${at}: ${what} is drawn`); return; }
        if (phone) {
          check(m.h >= 44, `${at}: ${what} is a 44 px target on a phone (${m.h} px, shell ${m.shell})`);
          if (!oneLine) check(m.before === 'none', `${at}: ${what} drops extra ::before touch reach on a phone (${m.before})`);
        }
        else check(m.h < 44, `${at}: ${what} keeps its desktop size (${m.h} px)`);
        if (oneLine) check(m.sameLine, `${at}: ${what} is on one line with its words`);
        else if (phone && stacked) check(!m.sameLine && m.gap >= 8 && (m.lines < 2 || m.maxLineGap <= 6) && m.leftSkew <= 2, `${at}: ${what} stacks cleanly beneath evenly spaced text (sameLine=${m.sameLine}, gap=${m.gap}, lines=${m.lines}, maxLineGap=${m.maxLineGap}, leftSkew=${m.leftSkew})`);
        else check(m.sameLine || m.gap >= 2, `${at}: ${what} is beside its words or under them, not touching (${m.sameLine ? 'beside' : `${m.gap} px under`})`);
      };
      try {
        await fx.go(page, '/');
        await page.locator('#h-played [data-hretry]').waitFor({ timeout: 8000 }).catch(() => {});
        look(await measure('#h-played [data-hretry]'), 'Recently played\'s Try again ("The library did not answer.")', true);
        await page.locator('#h-played').screenshot({ path: path.join(SHOTS, `home-row-${width}.png`) }).catch(() => {});
        await fx.go(page, '/search');
        await page.locator('#ex-trending-songs [data-hretry]').waitFor({ timeout: 8000 }).catch(() => {});
        look(await measure('#ex-trending-songs [data-hretry]'), 'Trending songs\' Try again ("Pubky did not answer.")', true);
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
        look(await measure('#ialbums #irelretry'), 'an artist\'s releases\' Try again ("TIDAL didn’t list the releases")', false, true);
        await page.locator('#ialbums').screenshot({ path: path.join(SHOTS, `artist-releases-${width}.png`) }).catch(() => {});
        // A View all page whose artist can't be read: one box, its Try again
        await fx.go(page, '/artist/tidal-2/releases/albums');
        await page.locator('#main .notice #irelretry').waitFor({ timeout: 8000 }).catch(() => {});
        check(await label('#main .notice #irelretry') === 'Try again', `${at}: a View all page that couldn't be read says Try again (${JSON.stringify(await label('#main .notice #irelretry'))})`);
        look(await measure('#main .notice #irelretry'), 'a View all page\'s Try again ("The service isn’t answering right now")', false, true);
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
    // View all releases pager: >= 44 px on phone (both coarse pointer at 360 and Layout > Phone at
    // 800 with fine pointer), desktop size at 1280; Enter on Next/Previous lands focus on the new
    // heading at the top of the page instead of document.body, never steals focus moved while the
    // page is loading, and a 404 on a library artist shows a gone notice with focus on Back.
    const pagerCfgs = [
      { width: 360, mobile: true, phone: true, layoutPhone: false, label: '360' },
      { width: 800, mobile: false, phone: true, layoutPhone: true, label: '800-layout-phone' },
      { width: 1280, mobile: false, phone: false, layoutPhone: false, label: '1280' },
    ];
    for (const cfg of pagerCfgs) {
      const { width, mobile, phone, layoutPhone, label } = cfg;
      const { context, page } = await fx.create(browser, width, { mobile, fixtures: { ...base } });
      if (layoutPhone) await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
      try {
        await fx.go(page, '/artist/tidal-paged/releases/albums');
        await page.locator('.pager [data-relpage="next"]').waitFor({ timeout: 8000 }).catch(() => {});
        const pager = await page.evaluate(() => {
          const prev = document.querySelector('.pager [data-relpage="prev"]');
          const next = document.querySelector('.pager [data-relpage="next"]');
          return {
            shell: document.documentElement.dataset.shell || '',
            prevH: prev ? Math.round(prev.getBoundingClientRect().height * 10) / 10 : null,
            nextH: next ? Math.round(next.getBoundingClientRect().height * 10) / 10 : null,
            over: document.documentElement.scrollWidth - innerWidth,
          };
        });
        check(pager.over <= 0, `${label}: View all releases pager has no horizontal overflow (${pager.over} px)`);
        for (const [name, h] of [['Previous', pager.prevH], ['Next', pager.nextH]]) {
          if (phone) check(h !== null && h >= 44, `${label}: pager ${name} is >= 44 px in phone shell (${h} px, shell ${pager.shell})`);
          else check(h !== null && h < 44, `${label}: pager ${name} keeps desktop size (${h} px)`);
        }
        await page.locator('.pager').scrollIntoViewIfNeeded().catch(() => {});
        if (layoutPhone || width === 360) await page.screenshot({ path: path.join(SHOTS, `after-${label}-releases-pager.png`) }).catch(() => {});
        // Scroll down and activate Next via Enter: focus must move to H1 (data-navfocus), not body
        await page.locator('.pager [data-relpage="next"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => /Page 2 of 2/.test(document.querySelector('.pager .pageinfo')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
        const p2 = await page.evaluate(() => {
          const a = document.activeElement;
          const m = document.getElementById('main');
          return { tag: a ? a.tagName : null, navfocus: a ? a.hasAttribute('data-navfocus') : false, scrollTop: m ? m.scrollTop : -1, info: document.querySelector('.pager .pageinfo')?.textContent?.trim() || '' };
        });
        check(/Page 2 of 2/.test(p2.info), `${label}: Enter on Next advances to Page 2 (${p2.info})`);
        check(p2.tag === 'H1' && p2.navfocus, `${label}: paging to Page 2 moves focus to H1[data-navfocus] (${p2.tag}, navfocus=${p2.navfocus})`);
        check(p2.scrollTop >= 0 && p2.scrollTop < 2, `${label}: paging to Page 2 scrolls #main to top (scrollTop=${p2.scrollTop})`);
        // Enter on Previous back to Page 1 also restores focus to H1[data-navfocus]
        await page.locator('.pager [data-relpage="prev"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => /Page 1 of 2/.test(document.querySelector('.pager .pageinfo')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
        const p1 = await page.evaluate(() => {
          const a = document.activeElement;
          return { tag: a ? a.tagName : null, navfocus: a ? a.hasAttribute('data-navfocus') : false, info: document.querySelector('.pager .pageinfo')?.textContent?.trim() || '' };
        });
        check(/Page 1 of 2/.test(p1.info), `${label}: Enter on Previous returns to Page 1 (${p1.info})`);
        check(p1.tag === 'H1' && p1.navfocus, `${label}: paging back to Page 1 moves focus to H1[data-navfocus] (${p1.tag}, navfocus=${p1.navfocus})`);
        // Focus moved elsewhere while Page 2 fetch is in flight is not stolen
        let releaseFetch;
        const holdFetch = new Promise((r) => { releaseFetch = r; });
        const holdHandler = async (route) => {
          await holdFetch;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(artists['/item/artist/tidal-paged'].body) });
        };
        await page.route('**/v1/item/artist/tidal-paged*', holdHandler);
        await page.locator('.pager [data-relpage="next"]').focus();
        await page.keyboard.press('Enter');
        const keepSel = phone ? '[data-bnav="library"]' : '#search';
        await page.locator(keepSel).focus();
        releaseFetch();
        await page.waitForFunction(() => /Page 2 of 2/.test(document.querySelector('.pager .pageinfo')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
        const kept = await page.evaluate((s) => document.activeElement === document.querySelector(s) && /Page 2 of 2/.test(document.querySelector('.pager .pageinfo')?.textContent || ''), keepSel);
        check(kept, `${label}: focus moved to ${keepSel} during slow page load is preserved`);
        await page.unroute('**/v1/item/artist/tidal-paged*', holdHandler);
        // 404 on a library artist renders gone notice without Try again, and moves focus to Back on paging
        await fx.go(page, '/artist/lib-11/releases/albums');
        await page.locator('#main [data-gone]').waitFor({ timeout: 8000 }).catch(() => {});
        const gone = await page.evaluate(() => ({ hasGone: !!document.querySelector('#main [data-gone]'), hasRetry: !!document.querySelector('#main #irelretry') }));
        check(gone.hasGone && !gone.hasRetry, `${label}: 404 on library artist releases shows [data-gone] without #irelretry`);
        // (a service's 404 may only mean signed out, or not read yet: Try again, not gone)
        await fx.go(page, '/artist/tidal-404/releases/albums');
        await page.locator('#main :is([data-gone], #irelretry)').first().waitFor({ timeout: 8000 }).catch(() => {});
        const svc404 = await page.evaluate(() => ({ gone: !!document.querySelector('#main [data-gone]'), retry: !!document.querySelector('#main #irelretry') }));
        check(!svc404.gone && svc404.retry, `${label}: a 404 for a service's artist keeps Try again (${JSON.stringify(svc404)})`);
        await fx.go(page, '/artist/lib-12/releases/albums');
        await page.locator('.pager [data-relpage="next"]').waitFor({ timeout: 8000 }).catch(() => {});
        const failHandler = (route) => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
        await page.route('**/v1/item/artist/lib-12*', failHandler);
        await page.locator('.pager [data-relpage="next"]').focus();
        await page.keyboard.press('Enter');
        await page.locator('#main [data-gone]').waitFor({ timeout: 8000 }).catch(() => {});
        const goneFocus = await page.evaluate(() => {
          const a = document.activeElement;
          return { hasGone: !!document.querySelector('#main [data-gone]'), hasRetry: !!document.querySelector('#main #irelretry'), onBack: !!(a && a.matches('[data-back]')) };
        });
        check(goneFocus.hasGone && !goneFocus.hasRetry && goneFocus.onBack, `${label}: 404 reached via pager moves focus to [data-back]`);
        await page.unroute('**/v1/item/artist/lib-12*', failHandler);
        // 502 reached via pager renders #irelretry and moves focus onto it
        await fx.go(page, '/artist/tidal-paged/releases/albums');
        await page.locator('.pager [data-relpage="next"]').waitFor({ timeout: 8000 }).catch(() => {});
        const badHandler = (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'TIDAL answered 502 Bad Gateway' }) });
        await page.route('**/v1/item/artist/tidal-paged*', badHandler);
        await page.locator('.pager [data-relpage="next"]').focus();
        await page.keyboard.press('Enter');
        await page.locator('#main #irelretry').waitFor({ timeout: 8000 }).catch(() => {});
        const retryFocus = await page.evaluate(() => document.activeElement === document.querySelector('#main #irelretry'));
        check(retryFocus, `${label}: 502 reached via pager moves focus to #irelretry`);
        await page.unroute('**/v1/item/artist/tidal-paged*', badHandler);
      } finally { await context.close(); }
    }
    // Your tags (#hsnote #ytagain) and Now playing > More > Tags (.np-pubky [data-hsconnect])
    // stack their 44 px phone buttons beneath wrapped prose instead of stretching a line.
    const npQueue = [{ id: 1, track_id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 }];
    const npPlaying = { item: npQueue[0], index: 0, position_ms: 12000, duration_ms: 240000, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
    const npZone = { id: 'linn', name: 'Kitchen', output: 'upnp:linn', transport: 'playing', queue: npQueue, queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: npPlaying };
    for (const width of [360, 412, 1280]) {
      const phone = width < 600;
      const hsFixtures = {
        ...base,
        '/zones': { body: [npZone] },
        '/outputs': { body: [{ id: 'upnp:linn', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        '/zones/linn/queue': { body: npQueue },
      };
      const { context, page } = await fx.create(browser, width, { mobile: phone, zone: 'linn', fixtures: hsFixtures });
      try {
        await context.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.onMessage((msg) => { try { const j = JSON.parse(msg); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [npZone] }));
        });
        let npLost = false;
        await page.route(/\/v1\/tags(\?|$)/, (route) => {
          const u = new URL(route.request().url());
          if (u.searchParams.has('include_pending')) {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [{ label: 'ambient', count: 2, pending: 1 }], homeserver: { connected: true, stale: true, pending: 1, lost: false } }) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, tags: [], homeserver: { connected: false, stale: false, pending: 0, lost: npLost } }) });
        });
        await fx.go(page, '/tags');
        await page.locator('#hsnote #ytagain').waitFor({ timeout: 8000 }).catch(() => {});
        await checkBtnLayout(page, width, '#hsnote #ytagain', "Your tags' Look again", false, true);
        await page.locator('#hsnote').screenshot({ path: path.join(SHOTS, `your-tags-hsnote-${width}.png`) }).catch(() => {});
        await page.route('**/v1/ai/library-review*', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Could not inspect library because the review service returned an error.' }) }));
        await fx.go(page, '/ideas');
        await page.locator('#ideas-retry').waitFor({ timeout: 8000 }).catch(() => {});
        await checkBtnLayout(page, width, '#ideas-retry', "Library ideas' Try again", false, true);
        await page.locator('#ideas-body .notice').screenshot({ path: path.join(SHOTS, `ideas-retry-${width}.png`) }).catch(() => {});
        await fx.go(page, '/song/lib-1');
        await page.locator('#imore').waitFor({ timeout: 8000 }).catch(() => {});
        await page.click('#imore');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: /^Tag…$/ }).click();
        await page.locator('.tagdialog [data-tdconnect]').waitFor({ timeout: 8000 }).catch(() => {});
        await checkBtnLayout(page, width, '.tagdialog [data-tdconnect]', "Tag dialog's Connect", false, true);
        await page.locator('.tagdialog').screenshot({ path: path.join(SHOTS, `tagdlg-tdconnect-${width}.png`) }).catch(() => {});
        await page.click('.tagdialog #tdclose');
        await page.waitForFunction(() => !document.querySelector('dialog.tagdialog'), null, { timeout: 5000 }).catch(() => {});
        await page.click('#np .np-art');
        await page.waitForSelector('#nowplaying:not([hidden])', { timeout: 8000 }).catch(() => {});
        await page.click(phone ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]');
        await page.locator('.np-pubky [data-hsconnect]').waitFor({ timeout: 8000 }).catch(() => {});
        await page.locator('.np-pubky [data-hsconnect]').scrollIntoViewIfNeeded().catch(() => {});
        await checkBtnLayout(page, width, '.np-pubky [data-hsconnect]', "Now playing's Connect", false, true);
        await page.locator('.np-pubky').screenshot({ path: path.join(SHOTS, `np-hsconnect-${width}.png`) }).catch(() => {});
        if (phone) {
          npLost = true;
          await page.click('.np-sheet-tabs [data-npsheet="lyrics"]');
          await page.click('.np-sheet-tabs [data-npsheet="more"]');
          await page.waitForFunction(() => /Approve again/.test(document.querySelector('.np-pubky [data-hsconnect]')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
          await page.locator('.np-pubky [data-hsconnect]').scrollIntoViewIfNeeded().catch(() => {});
          await checkBtnLayout(page, width, '.np-pubky [data-hsconnect]', "Now playing's Approve again", false, true);
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
