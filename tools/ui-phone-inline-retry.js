// A Try again at the end of a line of words (not in a notice box) is a full 44 px target on a phone,
// as a notice's Try again is (.notice.retry, app.css) and the tags' one in an item page's hero. A Home
// row's "did not answer" (Recently played/added, a Pubky row, a See all page), Comments' "couldn't be
// read just now", a drive's folder list, TIDAL's collection and the copy dialog's totals were 40 px.
//   * source check: every small Try again button in the UI parts (one put in as a ${const} too) is in
//     a notice with .retry or data-failed, is the hero tags' (data-htag-retry, data-htag-pubretry), or carries .again (the
//     class app.css makes 44 px on a phone), so a Try again added later is not missed;
//   * Home with the library and a Pubky row failing, and an item page's Comments that Nexus didn't
//     give: at 360 and 412 px (phone shell) each Try again is >= 44 px tall and still on one line
//     with its words; at 1280 px it keeps its desktop size.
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

// The source check, one template line at a time
const PARTS = path.join(ROOT, 'crates/pm-web/ui/app');
// a button whose words end in Try again, its attributes in any order (an icon before the words too)
const BUTTON = /<button\b([^>]*)>([^<]*)Try again<\/button>/;
const CONST = new RegExp(`const (\\w+) = ['\`](${BUTTON.source})['\`]`, 'g');
let small = 0; let inline = 0; // (how many it found: a markup reformat that finds none must not pass)
for (const f of fs.readdirSync(PARTS).filter((n) => n.endsWith('.js')).sort()) {
  const lines = fs.readFileSync(path.join(PARTS, f), 'utf8').split('\n');
  // a Try again kept in a const: where it is put in as ${name} is where it is drawn
  const consts = new Map();
  lines.forEach((line) => { for (const c of line.matchAll(CONST)) consts.set(c[1], c[2]); });
  lines.forEach((line, i) => {
    // (the const's own line defines it, draws nothing; where ${name} is put in draws it)
    let drawn = line.replace(CONST, '');
    for (const [name, html] of consts) drawn = drawn.split('${' + name + '}').join(html);
    const re = new RegExp(BUTTON.source, 'g'); let m;
    while ((m = re.exec(drawn))) {
      const cls = (/\bclass="([^"]*)"/.exec(m[1]) || [])[1] || '';
      if (!/\bbtn\b/.test(cls) || !/\bsm\b/.test(cls)) continue; // (a full-size .btn, a link: not this rule's)
      small++;
      const before = drawn.slice(0, m.index);
      // (the last notice opened before it, and not closed again before it)
      const opened = [...before.matchAll(/<(?:div|p) class="([^"]*\bnotice\b[^"]*)"([^>]*)>/g)].pop();
      const shut = Math.max(before.lastIndexOf('</div>'), before.lastIndexOf('</p>'));
      const inNotice = !!opened && opened.index > shut && (/\bretry\b/.test(opened[1]) || /data-failed/.test(opened[2]));
      const tags = /data-htag-(?:pub)?retry/.test(m[1]); // (your tags' or Pubky tags' Try again in the hero)
      const again = /\bagain\b/.test(cls);
      if (!inNotice && !tags) inline++;
      check(inNotice || tags || again, `${f}:${i + 1} a small Try again is in a .retry notice, the hero tags' or .again (class "${cls}"${inNotice ? ', in a notice' : ''})`);
    }
  });
}
check(small >= 20, `the scan found the small Try again buttons (${small}, at least 20)`);
check(inline >= 7, `…and the ones at the end of a line of words (${inline}, at least 7)`);

const BUSY = { status: 503, body: { error: 'busy' } };
const WHY = { body: { section: 'trending-songs', items: [], tags: [], error: 'transport: error sending request' } };
const UNREAD = { body: { parent: fx.SONG, comments: [], indexed: false } };
const base = { '/reviews': { body: { reviews: [] } }, '/tags': { body: { tags: [], uri: fx.SONG } }, '/node/settings': { body: { contact: 'me@example.com', discovery: true, token_replaceable: true } } };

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
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
