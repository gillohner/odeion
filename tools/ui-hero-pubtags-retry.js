// An item page whose public tags Pubky couldn't give (GET /v1/discover/uri failed: network, 5xx) says
// "Pubky tags didn't load" in the hero's tag group with a Try again. It had only the words, nothing to
// press: the way on was to leave the page and come back, or reload it.
//   * a song page (1280, 768, 360 px) and an album page (1024 px), Pubky failing: the group says
//     "Pubky tags didn't load", has a Try again named for the group ("Try again: Pubky tags on this
//     song") and no "No tags yet"; your own tags read fine, so the + to add one stays;
//   * Try again (keyboard) with Pubky failing again, its answer held: it spins (aria-busy) while it
//     asks; Enter again and a click on it ask nothing more; it asks Pubky once more and nothing else
//     (no page read, no read of your tags, the page isn't drawn again); then the focus is on the
//     group's new Try again;
//   * Try again with Pubky answering now: its tag (jazz) is drawn, the words and Try again are gone,
//     the focus is on the group's +;
//   * your tags and Pubky's both failing: one Try again in the group (the page's read, which asks
//     Pubky again too), saying "Tags didn't load", not two;
//   * a page with two groups (the song and its link): the link group's answer, coming while the
//     song group's Try again waits, draws the tags again; the new Try again spins too, keeps the
//     focus, and Enter on it asks nothing more;
//   * a listener (no +): after Pubky answers, the focus is on the group's first tag, or on the group
//     itself when Pubky has no tags for it; the other group's answer coming after draws the tags
//     again and the focus stays on that group;
//   * Pubky answering while a tag you typed is being sent (that redraw waits for the send): Try again
//     spins until the answer is drawn, not only until it came;
//   * on a phone the Try again is a 44 px target; no horizontal overflow, no page errors.
// Real candidate assets on the fixture origin (tools/ui-fixture.js).
//   node tools/ui-hero-pubtags-retry.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'hero-pubtags-retry-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const GROUP = '#htags .tgroup[data-tag-scope="song"]';
const PUB = `${GROUP} [data-htag-pubretry]`;
const LINK = 'https://tidal.com/browse/track/77001';

const groupState = (page) => page.evaluate((sel) => {
  const g = document.querySelector(sel);
  if (!g) return null;
  const b = (q) => { const x = g.querySelector(q); return x ? { label: x.getAttribute('aria-label'), text: x.textContent.trim(), h: x.getBoundingClientRect().height, busy: x.getAttribute('aria-busy') === 'true' } : null; };
  const a = document.activeElement;
  return {
    text: g.textContent,
    pub: b('[data-htag-pubretry]'), mine: b('[data-htag-retry]'),
    tries: g.querySelectorAll('[data-htag-pubretry], [data-htag-retry]').length,
    plus: !!g.querySelector('[data-htag-plus]'),
    jazz: !!g.querySelector('.tagitem[data-label="jazz"]'),
    focus: a && a !== document.body ? `${a.tagName.toLowerCase()}${a.dataset.htagPubretry ? '[data-htag-pubretry]' : a.dataset.htagRetry ? '[data-htag-retry]' : a.dataset.htagPlus ? '[data-htag-plus]' : a.dataset.htagOpen ? `[data-htag-open=${a.dataset.htagOpen}]` : ''} "${(a.getAttribute('aria-label') || a.textContent || '').trim().slice(0, 40)}"` : 'body',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}, GROUP);
const focusOn = (page, sel) => page.waitForFunction((sel) => document.activeElement && document.activeElement.matches(sel), sel, { timeout: 4000 }).then(() => true, () => false);
const gate = () => { let go; const p = new Promise((res) => { go = res; }); return { p, go }; };

// ctx.pub: Pubky's answer now (500, or 200 with the tag jazz); ctx.pubHold: a promise the next asks wait for.
// Counted: ctx.pubAsks (GET /discover/uri), ctx.items (the page's own read), ctx.asks (your tags)
async function setup(browser, width, kind, id, opts = {}) {
  const ctx = await fx.create(browser, width, { mobile: width < 600, ...(opts.listener ? { role: 'listener' } : {}) });
  ctx.items = 0; ctx.asks = 0; ctx.pubAsks = 0; ctx.pub = 500; ctx.pubHold = null; ctx.pubTags = opts.pubTags || [['jazz', 3]]; ctx.tagsStatus = opts.tagsStatus || 200;
  ctx.linkAsks = 0; ctx.linkHold = opts.linkHold || null;
  await ctx.context.route(/\/v1\/item\/(song|album|artist)\/[^/?]+(\?|$)/, (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    ctx.items++;
    // (opts.link: the song has a link too, so the hero has a second group, asked of Pubky on its own)
    if (!opts.link) return r.fallback();
    return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...fx.itemPage(kind, id, [fx.track]), link: LINK }) });
  });
  await ctx.context.route(/\/v1\/tags\?/, (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    ctx.asks++;
    return ctx.tagsStatus === 200 ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tags: [], uri: fx.SONG }) })
      : r.fulfill({ status: ctx.tagsStatus, contentType: 'application/json', body: JSON.stringify({ error: 'database is locked' }) });
  });
  await ctx.context.route(/\/v1\/discover\/uri\?/, async (r) => {
    if (new URL(r.request().url()).searchParams.get('uri') === LINK) {
      ctx.linkAsks++; if (ctx.linkHold) await ctx.linkHold;
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tags: [['dub', 2]], faces: {} }) });
    }
    ctx.pubAsks++; await new Promise((res) => setTimeout(res, 300)); if (ctx.pubHold) await ctx.pubHold;
    return ctx.pub === 200 ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tags: ctx.pubTags, faces: {} }) })
      : r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Pubky didn’t answer' }) });
  });
  await fx.go(ctx.page, `/${kind}/${id}`);
  await ctx.page.waitForSelector(GROUP);
  await ctx.page.waitForFunction(() => !document.querySelector('#htags .tag-skel'), null, { timeout: 4000 }).catch(() => {});
  return ctx;
}
const counts = (ctx) => ({ pub: ctx.pubAsks, items: ctx.items, asks: ctx.asks });
const markBox = (page) => page.evaluate(() => { window.__box = document.querySelector('#htags'); });
const sameBox = (page) => page.evaluate(() => window.__box === document.querySelector('#htags'));

async function run(browser, width, kind, id) {
  const where = `${kind} ${width}px`;
  const ctx = await setup(browser, width, kind, id);
  const { page, state } = ctx;
  let s = await groupState(page);
  check(!!s && /Pubky tags didn.t load/.test(s.text), `${where}: the group says Pubky tags didn't load (${s && s.text})`);
  check(!!s && !/No tags yet/.test(s.text), `${where}: no "No tags yet" beside it (${s && s.text})`);
  check(!!s && !!s.pub && s.pub.text === 'Try again', `${where}: the group has a Try again (${JSON.stringify(s && s.pub)})`);
  check(!!s && !!s.pub && /^Try again: Pubky tags on this (song|album)$/.test(s.pub.label), `${where}: Try again is named for the group (${s && s.pub && s.pub.label})`);
  check(!!s && s.plus, `${where}: your tags read fine, so the + stays`);
  check(!!s && s.overflow <= 0, `${where}: no horizontal overflow (${s && s.overflow})`);
  if (width < 600) check(!!s && !!s.pub && s.pub.h >= 44, `${where}: Try again is a 44 px target on a phone (${s && s.pub && s.pub.h})`);
  await page.screenshot({ path: path.join(SHOTS, `failed-${kind}-${width}.png`) });
  if (!s || !s.pub) { check(false, `${where}: nothing to press, the rest is not tested`); await ctx.context.close(); return; }

  // Failing again, held: it spins, a second press asks nothing, then the focus is on the new Try again
  const g = gate(); ctx.pubHold = g.p; await markBox(page);
  let was = counts(ctx);
  await page.focus(PUB); await page.keyboard.press('Enter');
  const spun = await page.waitForFunction((sel) => { const b = document.querySelector(sel); return b && b.getAttribute('aria-busy') === 'true'; }, PUB, { timeout: 2000 }).then(() => true, () => false);
  check(spun, `${where}: Try again spins while Pubky is asked again`);
  await page.waitForTimeout(400);
  await page.keyboard.press('Enter');
  const clicked = await page.click(PUB, { force: true, timeout: 2000 }).then(() => true, () => false);
  check(clicked, `${where}: the busy Try again takes a click`);
  await page.waitForTimeout(400);
  check(ctx.pubAsks - was.pub === 1, `${where}: Enter twice and a click ask Pubky once (${ctx.pubAsks - was.pub})`);
  ctx.pubHold = null; g.go();
  check(await focusOn(page, '[data-htag-pubretry="song"]:not([aria-busy])'), `${where}: failed again: the focus is on the new Try again (${(await groupState(page))?.focus})`);
  let n = counts(ctx);
  check(n.pub - was.pub === 1 && n.items === was.items && n.asks === was.asks, `${where}: it asks Pubky only, not the page or your tags (${JSON.stringify({ was, n })})`);
  check(await sameBox(page), `${where}: the page isn't drawn again`);
  s = await groupState(page);
  check(!!s && /Pubky tags didn.t load/.test(s.text) && !!s.pub, `${where}: failed again: the words and Try again are there`);

  // Answering now: its tag is drawn, the focus goes to the +
  ctx.pub = 200; was = counts(ctx);
  await page.focus(PUB); await page.keyboard.press('Enter');
  check(await page.waitForSelector(`${GROUP} .tagitem[data-label="jazz"]`, { timeout: 4000 }).then(() => true, () => false), `${where}: Pubky's tag is drawn`);
  check(await focusOn(page, '[data-htag-plus="song"]'), `${where}: the focus is on the group's + (${(await groupState(page))?.focus})`);
  s = await groupState(page); n = counts(ctx);
  check(!!s && !/didn.t load/.test(s.text) && !s.pub, `${where}: the words and Try again are gone (${s && s.text})`);
  check(n.pub - was.pub === 1 && n.items === was.items, `${where}: one more ask of Pubky, no page read (${JSON.stringify({ was, n })})`);
  check(!!s && s.overflow <= 0, `${where}: no horizontal overflow after (${s && s.overflow})`);
  await page.screenshot({ path: path.join(SHOTS, `answered-${kind}-${width}.png`) });
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// Your tags and Pubky's both failed: one Try again, the page's read, which asks Pubky again
async function runBoth(browser, width) {
  const where = `song ${width}px, both failed`;
  const ctx = await setup(browser, width, 'song', 'lib-1', { tagsStatus: 500 });
  const { page, state } = ctx;
  let s = await groupState(page);
  check(!!s && s.tries === 1 && !!s.mine && !s.pub, `${where}: one Try again in the group (${s && s.tries})`);
  check(!!s && /Tags didn.t load/.test(s.text) && !/Pubky tags didn.t load|Your tags didn.t load/.test(s.text), `${where}: it says Tags didn't load once (${s && s.text})`);
  check(!!s && !!s.mine && s.mine.label === 'Try again: tags on this song', `${where}: Try again is named for the group (${s && s.mine && s.mine.label})`);
  await page.screenshot({ path: path.join(SHOTS, `both-${width}.png`) });
  ctx.pub = 200; ctx.tagsStatus = 200; const was = counts(ctx);
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  check(await page.waitForSelector(`${GROUP} .tagitem[data-label="jazz"]`, { timeout: 4000 }).then(() => true, () => false), `${where}: Try again brings Pubky's tag too`);
  const n = counts(ctx);
  check(n.items > was.items && n.asks > was.asks && n.pub > was.pub, `${where}: it reads the page, your tags and Pubky again (${JSON.stringify({ was, n })})`);
  s = await groupState(page);
  check(!!s && !/didn.t load/.test(s.text) && s.plus, `${where}: then the words are gone and the + is there (${s && s.text})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// Two groups: the link group's late answer draws the tags again while the song group's Try again waits
async function runTwo(browser, width) {
  const where = `song ${width}px, two groups`;
  const lg = gate();
  const ctx = await setup(browser, width, 'song', 'lib-1', { link: true, linkHold: lg.p });
  const { page, state } = ctx;
  const linkShown = await page.waitForSelector('#htags .tgroup[data-tag-scope="link"]', { timeout: 4000 }).then(() => true, () => false);
  check(linkShown, `${where}: the link has its own group`);
  let s = await groupState(page);
  check(!!s && !!s.pub, `${where}: the song group has its Pubky Try again while the link group waits`);
  if (!s || !s.pub || !linkShown) { await ctx.context.close(); return; }
  const g = gate(); ctx.pubHold = g.p; const was = ctx.pubAsks;
  await page.focus(PUB); await page.keyboard.press('Enter');
  await page.waitForFunction((sel) => document.querySelector(sel)?.getAttribute('aria-busy') === 'true', PUB, { timeout: 2000 }).catch(() => {});
  await page.evaluate((sel) => { window.__old = document.querySelector(sel); }, PUB);
  ctx.linkHold = null; lg.go();
  const redrawn = await page.waitForSelector('#htags .tgroup[data-tag-scope="link"] .tagitem[data-label="dub"]', { timeout: 4000 }).then(() => true, () => false);
  check(redrawn, `${where}: the link group's answer draws the tags again`);
  const nb = await page.evaluate((sel) => { const b = document.querySelector(sel); return b ? { fresh: b !== window.__old, busy: b.getAttribute('aria-busy') === 'true', focus: document.activeElement === b } : null; }, PUB);
  check(!!nb && nb.fresh, `${where}: the song group's Try again is drawn again (${JSON.stringify(nb)})`);
  check(!!nb && nb.busy, `${where}: the Try again drawn meanwhile spins too (${JSON.stringify(nb)})`);
  check(!!nb && nb.focus, `${where}: and keeps the focus (${JSON.stringify(nb)})`);
  await page.keyboard.press('Enter'); await page.waitForTimeout(500);
  check(ctx.pubAsks - was === 1, `${where}: Enter on it asks Pubky nothing more (${ctx.pubAsks - was})`);
  ctx.pubHold = null; g.go();
  check(await focusOn(page, '[data-htag-pubretry="song"]:not([aria-busy])'), `${where}: failed again: the focus is on the new Try again (${(await groupState(page))?.focus})`);
  await page.screenshot({ path: path.join(SHOTS, `two-groups-${width}.png`) });
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// A listener's group has + (listeners tag on their own homeserver): the link group's answer
// coming after draws the tags again, and the focus stays on the song group's +
async function runListenerTwo(browser, width) {
  const where = `song ${width}px, listener, two groups`;
  const lg = gate();
  const ctx = await setup(browser, width, 'song', 'lib-1', { listener: true, pubTags: [], link: true, linkHold: lg.p });
  const { page, state } = ctx;
  const s = await groupState(page);
  const linkShown = !!(await page.$('#htags .tgroup[data-tag-scope="link"]'));
  check(linkShown && !!s && !!s.pub, `${where}: the song group has its Pubky Try again while the link group waits (${JSON.stringify(s && s.pub)})`);
  if (!linkShown || !s || !s.pub) { await ctx.context.close(); return; }
  ctx.pub = 200;
  await page.focus(PUB); await page.keyboard.press('Enter');
  check(await focusOn(page, `${GROUP} [data-htag-plus]`), `${where}: the focus is on the song group's + (${(await groupState(page))?.focus})`);
  await page.evaluate((sel) => { window.__oldGroup = document.querySelector(sel); }, GROUP);
  lg.go();
  check(await page.waitForSelector('#htags .tgroup[data-tag-scope="link"] .tagitem[data-label="dub"]', { timeout: 4000 }).then(() => true, () => false), `${where}: the link group's answer draws the tags again`);
  const f = await page.evaluate((sel) => { const g = document.querySelector(sel); const a = document.activeElement; return { fresh: !!g && g !== window.__oldGroup, on: !!g && a === g.querySelector('[data-htag-plus]'), at: a === document.body ? 'body' : `${a.tagName.toLowerCase()}.${a.className}` }; }, GROUP);
  check(f.fresh && f.on, `${where}: the focus stays on the song group's + drawn again (${JSON.stringify(f)})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// Pubky's answer coming while a typed tag is sent: the redraw waits for the send, and the Try again
// spins until the answer is drawn (it stopped when the answer came, the row still saying it didn't load)
// (status: the send's answer; 200 draws the page again, which asks Pubky again)
async function runSending(browser, width, status = 500) {
  const where = `song ${width}px, a tag being sent${status === 200 ? ', landing' : ''}`;
  const ctx = await setup(browser, width, 'song', 'lib-1');
  const { page, state } = ctx;
  const sent = gate(); let puts = 0;
  await ctx.context.route(/\/v1\/tags$/, async (r) => {
    if (r.request().method() !== 'PUT') return r.fallback();
    puts++; await sent.p;
    return status === 200 ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) })
      : r.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver is busy' }) });
  });
  const s = await groupState(page);
  if (!s || !s.pub || !s.plus) { check(false, `${where}: Try again and + to start from (${JSON.stringify(s)})`); await ctx.context.close(); return; }
  await page.click(`${GROUP} [data-htag-plus]`);
  await page.fill(`${GROUP} input[data-htag-add]`, 'swing'); await page.press(`${GROUP} input[data-htag-add]`, 'Enter');
  check(await page.waitForFunction((sel) => { const inp = document.querySelector(`${sel} input[data-htag-add]`); return !!inp && !inp.disabled && inp.readOnly && inp.getAttribute('aria-busy') === 'true'; }, GROUP, { timeout: 2000 }).then(() => puts === 1, () => false), `${where}: the tag is being sent`);
  ctx.pub = 200; const was = ctx.pubAsks;
  const answered = page.waitForResponse((r) => /\/v1\/discover\/uri\?/.test(r.url()), { timeout: 4000 });
  await page.focus(PUB); await page.keyboard.press('Enter');
  await answered.catch(() => {}); await page.waitForTimeout(300);
  let g = await groupState(page);
  check(ctx.pubAsks - was === 1 && !!g && /Pubky tags didn.t load/.test(g.text) && !g.jazz, `${where}: Pubky answered, its redraw waits for the send (${JSON.stringify(g && { asks: ctx.pubAsks - was, text: g.text })})`);
  check(!!g && !!g.pub && g.pub.busy, `${where}: Try again still spins while its answer waits to be drawn (${JSON.stringify(g && g.pub)})`);
  if (status !== 200) await page.screenshot({ path: path.join(SHOTS, `sending-${width}.png`) });
  // (the old Try again stops spinning only once it is off the page or the answer is drawn)
  await page.evaluate((sel) => { const b = document.querySelector(sel); window.__early = false; new MutationObserver(() => { if (b.isConnected && b.getAttribute('aria-busy') !== 'true') window.__early = true; }).observe(b, { attributes: true }); }, PUB);
  sent.go();
  check(await page.waitForSelector(`${GROUP} .tagitem[data-label="jazz"]`, { timeout: 4000 }).then(() => true, () => false), `${where}: ${status === 200 ? 'the page drawn again' : 'the send failed'}: Pubky's tag is drawn`);
  g = await groupState(page);
  check(!!g && !/Pubky tags didn.t load/.test(g.text) && !g.pub, `${where}: the words and Try again are gone (${g && g.text})`);
  check(!(await page.evaluate(() => window.__early)), `${where}: Try again didn't stop spinning while the row still said it didn't load`);
  if (status !== 200) check(await page.evaluate((sel) => document.querySelector(`${sel} input[data-htag-add]`)?.value === 'swing', GROUP), `${where}: what you typed is still there to send again`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// A listener tags too: the group has a +, and after Pubky answers the focus is on it, as for the owner
async function runListener(browser, width) {
  const where = `song ${width}px, listener`;
  const ctx = await setup(browser, width, 'song', 'lib-1', { listener: true });
  const { page, state } = ctx;
  let s = await groupState(page);
  check(!!s && !!s.pub && s.plus, `${where}: Try again and + (${JSON.stringify(s && { pub: s.pub, plus: s.plus })})`);
  if (!s || !s.pub) { await ctx.context.close(); return; }
  ctx.pub = 200;
  await page.focus(PUB); await page.keyboard.press('Enter');
  check(await page.waitForSelector('[data-htag-open="jazz"]', { timeout: 4000 }).then(() => true, () => false) && await focusOn(page, `${GROUP} [data-htag-plus]`), `${where}: Pubky's tag is drawn and the focus is on + (${(await groupState(page))?.focus})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
  // Pubky has no tags for it
  const c2 = await setup(browser, width, 'song', 'lib-1', { listener: true, pubTags: [] });
  c2.pub = 200;
  await c2.page.focus(PUB).catch(() => {}); await c2.page.keyboard.press('Enter');
  check(await focusOn(c2.page, `${GROUP} [data-htag-plus]`), `${where}, no tags: the focus is on + (${(await groupState(c2.page))?.focus})`);
  s = await groupState(c2.page);
  check(!!s && /No tags yet/.test(s.text), `${where}, no tags: the group says No tags yet (${s && s.text})`);
  check(!c2.state.errors.length, `${where}, no tags: no page errors (${c2.state.errors.join('; ')})`);
  await c2.context.close();
}

// The keyboard is on + while Pubky's tags are read, and Pubky doesn't answer: + keeps it, so Enter opens the tag box
async function runPlusKept(browser, width) {
  const where = `song ${width}px, on + while Pubky fails`;
  const ctx = await setup(browser, width, 'song', 'lib-1', { pubTags: [] });
  const { page, state } = ctx;
  const g = gate(); ctx.pubHold = g.p; const was = ctx.pubAsks;
  await page.reload();
  await page.waitForSelector(`${GROUP} [data-htag-plus]`);
  for (let i = 0; i < 100 && ctx.pubAsks === was; i++) await page.waitForTimeout(50);
  check(!(await groupState(page)).pub, `${where}: Pubky hasn't answered yet`);
  await page.focus(`${GROUP} [data-htag-plus]`);
  g.go();
  await page.waitForSelector(PUB);
  check(await focusOn(page, `${GROUP} [data-htag-plus]`), `${where}: the focus is on + still (${(await groupState(page)).focus})`);
  await page.keyboard.press('Enter');
  check(await focusOn(page, `${GROUP} input[data-htag-add="song"]`), `${where}: Enter opens the tag box (${(await groupState(page)).focus})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// A draft input open in the group hides `+`: when Pubky Try again is pressed via keyboard and
// disappears, focus must land on the newly loaded tag (or on the visible draft input when no tags
// came back), never on the hidden `+`.
async function runDraftPubRetry(browser, width) {
  for (const [label, pubTags, expectSel] of [
    ['empty', [], `${GROUP} input[data-htag-add="song"]`],
    ['loaded', [['jazz', 3]], `${GROUP} [data-htag-open="jazz"]`],
  ]) {
    const where = `song ${width}px, draft + pubretry (${label})`;
    const ctx = await setup(browser, width, 'song', 'lib-1', { pubTags });
    const { page, state } = ctx;
    await page.click(`${GROUP} [data-htag-plus]`);
    await page.fill(`${GROUP} input[data-htag-add="song"]`, 'chill');
    ctx.pub = 200;
    await page.focus(PUB);
    await page.keyboard.press('Enter');
    check(await focusOn(page, expectSel), `${where}: focus lands on ${expectSel} (got ${(await groupState(page))?.focus})`);
    check(await page.evaluate((sel) => document.querySelector(`${sel} input[data-htag-add="song"]`)?.value === 'chill', GROUP), `${where}: open draft text stays`);
    check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
    await ctx.context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 768, 360]) await run(browser, w, 'song', 'lib-1');
    await run(browser, 1024, 'album', 'lib-7');
    await runBoth(browser, 1280);
    await runTwo(browser, 1280);
    await runListener(browser, 1280);
    await runListenerTwo(browser, 1280);
    await runSending(browser, 1280);
    await runSending(browser, 768);
    await runSending(browser, 1280, 200);
    await runDraftPubRetry(browser, 1280);
    await runPlusKept(browser, 1280);
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
