// An item page whose own tags the node couldn't read (GET /v1/tags failed) says so with Try again in
// the hero's tag group. It said "No tags yet" beside "Your tags didn't load", with no + and nothing to
// press, so the only way on was to reload the page.
//   * a song and an album page with a failed /tags read (500): the group says "Your tags didn't
//     load", has a Try again (named for the group) and no "No tags yet", and no + to add a tag;
//   * Try again (keyboard) with /tags failing again: the focus is on the group's new Try again, and
//     stays there when Pubky's late answer draws the tags again;
//   * Try again with /tags answering now: the group gets its +, the notice and Try again are gone,
//     and the focus is on the group's +, also after Pubky's late answer draws the tags again;
//   * a 4xx answer (a link the node keeps no tags on: asking again can't help): no "didn't load" and
//     no Try again, the group says No tags yet;
//   * on a phone the Try again is a full 44 px target, as every other Try again;
//   * while the page read waits (held): Try again spins; Pubky's late answer draws the group again with
//     a Try again that spins too and keeps the focus; Enter twice and a tap on it ask nothing more:
//     exactly one more page read and one more read of your tags once it is let go;
//   * a second redraw of the page while it waits (a rating saved): it spins until that newest draw is in
//     (also when it started later and its read came first);
//   * a second redraw with no pointer or key event (a rating saved by a click alone, as a screen
//     reader's activate sends), the focus fallen to the page meanwhile: it spins until that newest
//     draw is in, and then the focus comes back to the new Try again;
//   * another page opened before the answer: its click and key listeners are gone as it opens, the
//     page stays as it is when the late answer comes (a guard: that answer is dropped by the page
//     load's own abort), and on the next visit Try again asks again;
//   * many public tags behind "+N more": "Your tags didn't load" and Try again stay in the two rows shown;
//   * at 360 and 412 px (a phone shell) and 1280 px; no horizontal overflow, no page errors.
// Pubky's answer (GET /v1/discover/uri) comes 700 ms late and differs on each ask (none the first
// time, then the tag "jazz" from n people), so the tags are drawn again while the + or Try again has the focus.
// Real candidate assets on the fixture origin (tools/ui-fixture.js).
//   node tools/ui-hero-tags-retry.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'hero-tags-retry-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const GROUP = '#htags .tgroup[data-tag-scope="song"]';

// What one group of the hero's tags shows
const groupState = (page) => page.evaluate((sel) => {
  const g = document.querySelector(sel);
  if (!g) return null;
  const retry = g.querySelector('[data-htag-retry]');
  const a = document.activeElement;
  return {
    text: g.textContent,
    retry: retry ? { label: retry.getAttribute('aria-label'), text: retry.textContent.trim() } : null,
    plus: !!g.querySelector('[data-htag-plus]'),
    jazz: g.querySelector('.ptag[data-htag-chip="jazz"]')?.textContent.trim() || null,
    focus: a && a !== document.body ? `${a.tagName.toLowerCase()}${a.dataset.htagRetry ? '[data-htag-retry]' : a.dataset.htagPlus ? '[data-htag-plus]' : ''} "${(a.getAttribute('aria-label') || a.textContent || '').trim().slice(0, 40)}"` : 'body',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}, GROUP);
// Waits (up to 4 s) until the focus is on an element matching sel; false if it never came
const focusOn = (page, sel) => page.waitForFunction((sel) => document.activeElement && document.activeElement.matches(sel), sel, { timeout: 4000 }).then(() => true, () => false);
// Marks the group drawn now, then waits (up to 4 s) for Pubky's answer to draw it again
const markGroup = (page) => page.evaluate((sel) => { window.__group = document.querySelector(sel); }, GROUP);
const redrawn = (page) => page.waitForFunction((sel) => { const g = document.querySelector(sel); return g && g !== window.__group && !!g.querySelector('.ptag[data-htag-chip="jazz"]'); }, GROUP, { timeout: 4000 }).then(() => true, () => false);

// The document's capture listeners for pointerdown and keydown, each with an id: which are still there
const LISTENERS = () => {
  const add = EventTarget.prototype.addEventListener; const rem = EventTarget.prototype.removeEventListener;
  const ids = new WeakMap(); let next = 0; const on = new Map(); // id -> [type, fn]
  const capture = (o) => (typeof o === 'boolean' ? o : !!(o && o.capture));
  const idOf = (fn) => { if (!ids.has(fn)) ids.set(fn, ++next); return ids.get(fn); };
  EventTarget.prototype.addEventListener = function (type, fn, o) {
    if (this === document && fn && (type === 'pointerdown' || type === 'keydown') && capture(o) && !(o && o.signal && o.signal.aborted)) {
      const k = `${type}:${idOf(fn)}`; on.set(k, [type, fn]);
      if (o && o.signal) o.signal.addEventListener('abort', () => on.delete(k), { once: true });
    }
    return add.call(this, type, fn, o);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, o) {
    if (this === document && fn && capture(o) && ids.has(fn)) on.delete(`${type}:${ids.get(fn)}`);
    return rem.call(this, type, fn, o);
  };
  window.__caps = () => [...on.keys()];
};

async function setup(browser, width, kind, id, tagsStatus, opts = {}) {
  const ctx = await fx.create(browser, width, { mobile: width < 600 });
  await ctx.context.addInitScript(LISTENERS);
  // GET /v1/item/<kind>/<id> (the page's own read): counted in ctx.items; read n waits for
  // ctx.holds[n] when there is one (a promise)
  ctx.items = 0; ctx.holds = {}; ctx.itemStatus = 200;
  await ctx.context.route(/\/v1\/item\/(song|album|artist)\/[^/?]+(\?|$)/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const n = ++ctx.items; if (ctx.holds[n]) await ctx.holds[n];
    if (ctx.itemStatus !== 200) return r.fulfill({ status: ctx.itemStatus, contentType: 'application/json', body: JSON.stringify({ error: 'node busy' }) });
    return r.fallback();
  });
  if (opts.reviews) await ctx.context.route(/\/v1\/reviews/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(r.request().method() === 'GET' ? { reviews: [] } : {}) }));
  // GET /v1/tags?<item> (the owner's tags of one item): ctx.tagsStatus, 200 once set to it; the plain
  // /tags (all of them) answers as the fixture does
  ctx.tagsStatus = tagsStatus; ctx.ownTags = opts.ownTags || []; ctx.asks = 0; let pubAsks = 0;
  await ctx.context.route(/\/v1\/tags\?/, (r) => {
    if (r.request().method() === 'DELETE') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    if (r.request().method() !== 'GET') return r.fallback();
    ctx.asks++;
    return ctx.tagsStatus === 200 ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tags: ctx.ownTags, uri: fx.SONG }) })
      : r.fulfill({ status: ctx.tagsStatus, contentType: 'application/json', body: JSON.stringify({ error: ctx.tagsStatus >= 500 ? 'database is locked' : 'not a link tags can go on' }) });
  });
  ctx.pubHolds = opts.pubHold ? { 1: opts.pubHold } : {}; // (Pubky's ask n waits for ctx.pubHolds[n] too, when there is one)
  await ctx.context.route(/\/v1\/discover\/uri\?/, async (r) => {
    const n = ++pubAsks; await new Promise((res) => setTimeout(res, 700)); if (ctx.pubHolds[n]) await ctx.pubHolds[n];
    const tags = opts.pubTags || (n === 1 ? [] : [['jazz', n]]);
    return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tags, faces: {} }) });
  });
  await fx.go(ctx.page, `/${kind}/${id}`);
  await ctx.page.waitForSelector(GROUP);
  if (!opts.early) await ctx.page.waitForTimeout(1200); // (Pubky's first answer is in)
  return ctx;
}
// A read held until let go: ctx.holds[n] = gate.p; gate.go()
const gate = () => { let go; const p = new Promise((res) => { go = res; }); return { p, go }; };
// The group's Try again now: busy, spinning, focused, its height
const retryNow = (page) => page.evaluate((sel) => {
  const b = document.querySelector(`${sel} [data-htag-retry]`);
  return b ? { busy: b.getAttribute('aria-busy') === 'true', spin: b.classList.contains('is-spinning'), focus: document.activeElement === b, h: b.getBoundingClientRect().height, el: (window.__retries = window.__retries || []).indexOf(b) < 0 ? (window.__retries.push(b), window.__retries.length) : window.__retries.indexOf(b) + 1 } : null;
}, GROUP);
// Waits (up to 2 s) until the group's Try again is busy and spinning (the spinner comes from a 150 ms
// timer of busy(): one look after a fixed wait can come before it on a slow machine)
const spinning = (page) => page.waitForFunction((sel) => { const b = document.querySelector(`${sel} [data-htag-retry]`); return !!b && b.getAttribute('aria-busy') === 'true' && b.classList.contains('is-spinning'); }, GROUP, { timeout: 2000 }).then(() => true, () => false);
// Waits (up to 4 s) for the group to be drawn again (a new element), whatever it shows
const regrouped = (page) => page.waitForFunction((sel) => { const g = document.querySelector(sel); return g && g !== window.__group; }, GROUP, { timeout: 4000 }).then(() => true, () => false);

async function run(browser, width, kind, id) {
  const where = `${kind} ${width}px`;
  const ctx = await setup(browser, width, kind, id, 500);
  const { page, state } = ctx;
  let s = await groupState(page);
  check(!!s && /Your tags didn.t load/.test(s.text), `${where}: the group says your tags didn't load (${s && s.text})`);
  check(!!s && !/No tags yet/.test(s.text), `${where}: no "No tags yet" beside it (${s && s.text})`);
  check(!!s && !!s.retry && s.retry.text === 'Try again', `${where}: the group has a Try again (${JSON.stringify(s && s.retry)})`);
  check(!!s && !!s.retry && /^Try again: your tags on this (song|album)$/.test(s.retry.label), `${where}: Try again is named for the group (${s && s.retry && s.retry.label})`);
  check(!!s && !s.plus, `${where}: no + while your tags are unknown`);
  check(!!s && s.overflow <= 0, `${where}: no horizontal overflow (${s && s.overflow})`);
  if (width < 600) { const r = await retryNow(page); check(!!r && r.h >= 44, `${where}: Try again is a 44 px target on a phone (${r && r.h})`); }
  await page.screenshot({ path: path.join(SHOTS, `failed-${kind}-${width}.png`) });
  if (!s || !s.retry) { check(false, `${where}: nothing to press, the rest is not tested`); await ctx.context.close(); return; }

  // Failing again: the focus goes to the new Try again, and stays when Pubky's answer redraws
  // (holding Enter down on Try again does not count repeats as acting elsewhere and only tries once)
  let before = ctx.asks; const itemsBefore = ctx.items;
  await page.focus(`${GROUP} [data-htag-retry]`);
  const hold = gate(); ctx.holds[ctx.items + 1] = hold.p;
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  hold.go();
  check(await focusOn(page, '[data-htag-retry="song"]:not([aria-busy])'), `${where}: failed again: the focus is on the new Try again (${(await groupState(page))?.focus})`);
  await page.keyboard.down('Enter');
  await page.waitForTimeout(100);
  await page.keyboard.up('Enter');
  check(ctx.asks === before + 1 && ctx.items === itemsBefore + 1, `${where}: holding Enter on Try again asks once (${ctx.asks - before} tags, ${ctx.items - itemsBefore} page)`);
  check(ctx.asks > before, `${where}: Try again asks the node for your tags again (${ctx.asks - before} asks)`);
  await markGroup(page);
  check(await redrawn(page), `${where}: failed again: Pubky's late answer draws the tags again`);
  s = await groupState(page);
  check(!!s && !!s.retry, `${where}: failed again: Try again is still there`);
  check(!!s && /data-htag-retry/.test(s.focus), `${where}: failed again: the focus stays on Try again after Pubky's answer (${s && s.focus})`);

  // Answering now: the + comes, the notice goes, the focus is on the +
  ctx.tagsStatus = 200; before = ctx.asks;
  await page.keyboard.press('Enter');
  check(await focusOn(page, '[data-htag-plus="song"]'), `${where}: read now: the focus is on the group's + (${(await groupState(page))?.focus})`);
  check(ctx.asks > before, `${where}: the second Try again asked again`);
  await markGroup(page);
  check(await redrawn(page), `${where}: read now: Pubky's late answer draws the tags again`);
  s = await groupState(page);
  check(!!s && !/didn.t load/.test(s.text) && !s.retry, `${where}: read now: no notice, no Try again (${s && s.text})`);
  check(!!s && s.plus, `${where}: read now: the group has its + (${s && s.text})`);
  check(!!s && /data-htag-plus/.test(s.focus), `${where}: the focus stays on the + after Pubky's answer (${s && s.focus})`);
  await page.screenshot({ path: path.join(SHOTS, `read-${kind}-${width}.png`) });
  // If the item read itself fails while Enter is still held on Try again (#htags goes away), the key's
  // repeats don't count as going elsewhere: the focus is on the page's Try again. And when a tag edit
  // (removing or adding a tag) hits a 404 redraw (item gone), focus moves to [data-back].
  if (kind === 'song' && width === 1280) {
    ctx.tagsStatus = 500;
    await fx.go(page, `/${kind}/${id}`);
    await page.waitForSelector(`${GROUP} [data-htag-retry]`);
    const failHold = gate(); ctx.holds[ctx.items + 1] = failHold.p; ctx.itemStatus = 502;
    await page.focus(`${GROUP} [data-htag-retry]`);
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    failHold.go();
    await page.keyboard.up('Enter');
    check(await focusOn(page, '[data-failed] [data-retry]'), `${where}: held Enter during failing item redraw moves focus to [data-failed] [data-retry]`);

    ctx.itemStatus = 200; ctx.tagsStatus = 200; ctx.ownTags = [{ label: 'ambient', synced: true }];
    await fx.go(page, `/${kind}/${id}`);
    await page.waitForSelector(`${GROUP} [data-htag-chip="ambient"].own`);
    await page.focus(`${GROUP} [data-htag-chip="ambient"].own`);
    const goneDelHold = gate(); ctx.holds[ctx.items + 1] = goneDelHold.p; ctx.itemStatus = 404;
    await page.keyboard.press('Enter');
    goneDelHold.go();
    check(await focusOn(page, '[data-back]') && await page.locator('[data-gone]').count() === 1, `${where}: tag remove hitting 404 redraw moves focus to [data-back]`);

    ctx.itemStatus = 200; ctx.tagsStatus = 200; ctx.ownTags = [];
    await ctx.context.route(/\/v1\/tags$/, (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }) : r.fallback()));
    await fx.go(page, `/${kind}/${id}`);
    await page.waitForSelector(`${GROUP} [data-htag-plus="song"]`);
    await page.focus(`${GROUP} [data-htag-plus="song"]`);
    await page.keyboard.press('Enter');
    await page.waitForSelector(`${GROUP} input[data-htag-add="song"]`);
    await page.fill(`${GROUP} input[data-htag-add="song"]`, 'ambient');
    const goneAddHold = gate(); ctx.holds[ctx.items + 1] = goneAddHold.p; ctx.itemStatus = 404;
    await page.keyboard.press('Enter');
    goneAddHold.go();
    check(await focusOn(page, '[data-back]') && await page.locator('[data-gone]').count() === 1, `${where}: tag add hitting 404 redraw moves focus to [data-back]`);
    ctx.itemStatus = 200;
  }
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// A 4xx: the node keeps no tags there, so there is nothing to try again
async function run4xx(browser, width) {
  const where = `song ${width}px, a 400`;
  const ctx = await setup(browser, width, 'song', 'lib-1', 400);
  const s = await groupState(ctx.page);
  check(!!s && !/didn.t load/.test(s.text) && !s.retry, `${where}: no "didn't load" and no Try again (${s && s.text})`);
  check(!!s && /No tags yet/.test(s.text), `${where}: the group says No tags yet (${s && s.text})`);
  check(!ctx.state.errors.length, `${where}: no page errors (${ctx.state.errors.join('; ')})`);
  await ctx.context.close();
}

// The read waits: Try again spins, the Try again Pubky's answer draws meanwhile spins too and asks nothing
async function runWait(browser, width) {
  const where = `song ${width}px, the read waits`;
  const pub = gate(); // (Pubky's first answer comes once the first Try again is seen spinning)
  const ctx = await setup(browser, width, 'song', 'lib-1', 500, { early: true, pubHold: pub.p });
  const { page, state } = ctx;
  const hold = gate(); ctx.holds[ctx.items + 1] = hold.p;
  const items = ctx.items; const asks = ctx.asks;
  await markGroup(page);
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  const r0 = await retryNow(page);
  check(!!r0 && r0.el === 1, `${where}: the first Try again (${r0 && r0.el})`);
  check(await spinning(page), `${where}: Try again spins while the read waits (${JSON.stringify(await retryNow(page))})`);
  await page.screenshot({ path: path.join(SHOTS, `waiting-${width}.png`) });
  pub.go();
  check(await regrouped(page), `${where}: Pubky's late answer draws the group again meanwhile`);
  check(await spinning(page), `${where}: the new Try again spins too (${JSON.stringify(await retryNow(page))})`);
  let r = await retryNow(page);
  check(!!r && r.el === 2, `${where}: it is a new Try again (${r && r.el})`);
  check(!!r && r.focus, `${where}: the new Try again has the focus (${(await groupState(page))?.focus})`);
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  check(await page.click(`${GROUP} [data-htag-retry]`, { timeout: 3000 }).then(() => true, () => false), `${where}: the new Try again can be clicked`);
  await page.waitForTimeout(300);
  check(ctx.items === items + 1, `${where}: pressed again while it waits: one page read (${ctx.items - items})`);
  hold.go();
  check(await focusOn(page, '[data-htag-retry="song"]:not([aria-busy])'), `${where}: failed again: the focus is on the Try again, not busy (${(await groupState(page))?.focus})`);
  await page.waitForTimeout(1200); // (Pubky's answer to that draw is in; nothing else asked)
  check(ctx.items === items + 1, `${where}: let go: exactly one more page read (${ctx.items - items})`);
  check(ctx.asks === asks + 1, `${where}: let go: exactly one more read of your tags (${ctx.asks - asks})`);
  r = await retryNow(page);
  check(!!r && !r.busy && !r.spin, `${where}: done: Try again doesn't spin (${JSON.stringify(r)})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// The page drawn again while Try again waits (a rating saved): it spins until that newest draw is in
async function runRedraw(browser, width) {
  const where = `song ${width}px, drawn again meanwhile`;
  const ctx = await setup(browser, width, 'song', 'lib-1', 500, { reviews: true });
  const { page, state } = ctx;
  if (!(await page.$('#stars [data-rate="8"]'))) { check(false, `${where}: no rating stars, not tested`); await ctx.context.close(); return; }
  const first = gate(); const second = gate(); const items = ctx.items;
  ctx.holds[items + 1] = first.p; ctx.holds[items + 2] = second.p;
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  await page.waitForTimeout(250);
  await page.click('#stars [data-rate="8"]');
  // (the rating's redraw has asked for the page: then the first read is let go)
  for (let k = 0; k < 80 && ctx.items < items + 2; k++) await page.waitForTimeout(50);
  check(ctx.items === items + 2, `${where}: the rating draws the page again while Try again waits (${ctx.items - items} reads)`);
  first.go(); // (that draw ends early: a newer one is on its way)
  await page.waitForTimeout(400);
  check(await spinning(page), `${where}: the first read in, the newer draw not yet: Try again still spins (${JSON.stringify(await retryNow(page))})`);
  second.go();
  await page.waitForFunction((sel) => { const b = document.querySelector(`${sel} [data-htag-retry]`); return b && !b.getAttribute('aria-busy'); }, GROUP, { timeout: 4000 }).catch(() => {});
  const r = await retryNow(page);
  check(!!r && !r.busy && !r.spin, `${where}: the newest draw in: Try again doesn't spin (${JSON.stringify(r)})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// The same, the rating's read answering first: the wait ends with that newest draw, not the older read
async function runRedrawFirst(browser, width) {
  const where = `song ${width}px, the newer draw in first`;
  const ctx = await setup(browser, width, 'song', 'lib-1', 500, { reviews: true });
  const { page, state } = ctx;
  if (!(await page.$('#stars [data-rate="8"]'))) { check(false, `${where}: no rating stars, not tested`); await ctx.context.close(); return; }
  const first = gate(); const second = gate(); const items = ctx.items;
  ctx.holds[items + 1] = first.p; ctx.holds[items + 2] = second.p;
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  await page.waitForTimeout(250);
  await page.click('#stars [data-rate="8"]');
  for (let k = 0; k < 80 && ctx.items < items + 2; k++) await page.waitForTimeout(50);
  check(ctx.items === items + 2, `${where}: the rating draws the page again while Try again waits (${ctx.items - items} reads)`);
  check(await spinning(page), `${where}: both reads held: Try again spins (${JSON.stringify(await retryNow(page))})`);
  second.go();
  const done = await page.waitForFunction((sel) => { const b = document.querySelector(`${sel} [data-htag-retry]`); return b && !b.getAttribute('aria-busy') && !b.classList.contains('is-spinning'); }, GROUP, { timeout: 3000 }).then(() => true, () => false);
  check(done, `${where}: the newest draw in, the older read not yet: Try again doesn't spin (${JSON.stringify(await retryNow(page))})`);
  first.go();
  await page.waitForTimeout(500);
  check(ctx.items === items + 2, `${where}: no more page reads (${ctx.items - items})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// The page drawn again while Try again waits with no pointer or key event of theirs (a rating saved by
// a click alone, as a screen reader's activate sends: the click and key listeners see nothing): it
// spins until that newest draw is in, and then the focus comes back to the new Try again
async function runQuietRedraw(browser, width) {
  const where = `song ${width}px, drawn again with no press meanwhile`;
  const ctx = await setup(browser, width, 'song', 'lib-1', 500, { reviews: true });
  const { page, state } = ctx;
  if (!(await page.$('#stars [data-rate="8"]'))) { check(false, `${where}: no rating stars, not tested`); await ctx.context.close(); return; }
  const first = gate(); const second = gate(); const items = ctx.items;
  ctx.holds[items + 1] = first.p; ctx.holds[items + 2] = second.p;
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  check(await spinning(page), `${where}: Try again spins while the read waits (${JSON.stringify(await retryNow(page))})`);
  await page.evaluate(() => document.querySelector('#stars [data-rate="8"]').click());
  for (let k = 0; k < 80 && ctx.items < items + 2; k++) await page.waitForTimeout(50);
  check(ctx.items === items + 2, `${where}: the rating draws the page again while Try again waits (${ctx.items - items} reads)`);
  first.go(); // (that draw ends early: a newer one is on its way)
  await page.waitForTimeout(400);
  check(await spinning(page), `${where}: the first read in, the newer draw not yet: Try again still spins (${JSON.stringify(await retryNow(page))})`);
  // (the focus falls to the page meanwhile, with no pointer or key event: a page redraw keeps a focus
  // that is on Try again by itself, so only the wait's end can bring it back now)
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  check(await page.evaluate(() => document.activeElement === document.body), `${where}: the focus fell to the page before the newest draw`);
  second.go();
  check(await focusOn(page, '[data-htag-retry="song"]:not([aria-busy])'), `${where}: the newest draw in: the focus comes back to the new Try again, not busy (${(await groupState(page))?.focus})`);
  check(ctx.items === items + 2, `${where}: no more page reads (${ctx.items - items})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// Another page before the answer: the press's listeners go with the page; the next visit asks again
async function runLeave(browser, width) {
  const where = `song ${width}px, left before the answer`;
  const ctx = await setup(browser, width, 'song', 'lib-1', 500);
  const { page, state } = ctx;
  const hold = gate(); ctx.holds[ctx.items + 1] = hold.p;
  const before = await page.evaluate(() => window.__caps());
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  const mine = (await page.evaluate(() => window.__caps())).filter((k) => !before.includes(k));
  // (two of its own, and two of the page being drawn again, whose read is this one)
  check(mine.length === 4, `${where}: Try again listens for a click or key meanwhile (${mine.join(', ')})`);
  // (looked at in the same task as the click that opens the artist: the page's own clean-up of them
  // after its answer comes later, on a 100 ms timer)
  const songH1 = await page.evaluate(() => document.querySelector('#main .item-hero h1')?.textContent.trim() || null);
  check(!!songH1, `${where}: the song's heading is there before the artist is opened (${songH1})`);
  const left = await page.evaluate((mine) => { document.querySelector('#iartist').click(); return window.__caps().filter((k) => mine.includes(k)); }, mine);
  check(!left.length, `${where}: another page opened: those listeners are gone at once (${left.join(', ') || 'none'})`);
  // (the address changes at once, while the song's h1 is still in #main: wait for the artist's own
  // hero, drawn, with no loading placeholder left)
  await page.waitForFunction((song) => { const h = document.querySelector('#main .item-hero h1'); return /\/artist\//.test(location.pathname) && !!h && h.textContent.trim() !== song && !document.querySelector('#main .navskel'); }, songH1, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(300);
  const there = () => page.evaluate(() => { const a = document.activeElement; return { path: location.pathname, h1: document.querySelector('#main h1')?.textContent.trim() || null, focus: a ? `${a.tagName.toLowerCase()}#${a.id}` : null }; });
  const was = await there();
  check(/\/artist\//.test(was.path) && !!was.h1 && !!songH1 && was.h1 !== songH1, `${where}: the artist page is open, its own heading drawn (${JSON.stringify(was)}, the song's was ${songH1})`);
  hold.go();
  await page.waitForTimeout(500);
  const now = await there();
  check(now.path === was.path && now.h1 === was.h1, `${where}: the late answer draws nothing on the artist page (${JSON.stringify(now)})`);
  check(now.focus === was.focus, `${where}: the late answer doesn't move the focus (${was.focus} -> ${now.focus})`);
  await page.goBack();
  await page.waitForSelector(`${GROUP} [data-htag-retry]`);
  await page.waitForTimeout(1200);
  const asks = ctx.asks;
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  check(await focusOn(page, '[data-htag-retry="song"]:not([aria-busy])'), `${where}: back again: Try again works (${(await groupState(page))?.focus})`);
  check(ctx.asks === asks + 1, `${where}: back again: Try again asks again (${ctx.asks - asks})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// Many public tags: the ones past two rows wait behind "+N more"; your tags' notice and Try again stay shown
async function runFold(browser, width) {
  const where = `song ${width}px, many tags`;
  const pubTags = Array.from({ length: 30 }, (_, k) => [`tag number ${k + 1}`, 30 - k]);
  const ctx = await setup(browser, width, 'song', 'lib-1', 500, { pubTags });
  const { page, state } = ctx;
  const f = await page.evaluate((sel) => {
    const g = document.querySelector(sel); if (!g) return null;
    const more = g.querySelector('[data-htag-more]:not([hidden])');
    const vis = (el) => !!el && el.getClientRects().length > 0;
    const tops = [...g.querySelectorAll('.ptag[data-htag-chip]:not([hidden]), [data-htag-retry], .tgroup > .muted.small, [data-htag-more]:not([hidden])')].filter(vis).map((el) => el.getBoundingClientRect().top).sort((a, b) => a - b);
    const rows = tops.filter((t, k) => k === 0 || t - tops[k - 1] > 8).length;
    return { more: more ? more.textContent.trim() : null, retry: vis(g.querySelector('[data-htag-retry]')), note: /Your tags didn.t load/.test(g.textContent), rows, hidden: g.querySelectorAll('.ptag[data-htag-chip][hidden]').length };
  }, GROUP);
  check(!!f && /^\+\d+$/.test(f.more || '') && f.hidden > 0, `${where}: the rest wait behind "+N" (${JSON.stringify(f)})`);
  check(!!f && f.retry && f.note, `${where}: "Your tags didn't load" and Try again are shown (${JSON.stringify(f)})`);
  check(!!f && f.rows <= 2, `${where}: all in two rows (${f && f.rows})`);
  await page.screenshot({ path: path.join(SHOTS, `fold-${width}.png`) });
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

// Recovery with an open tag draft restores focus to the visible draft input instead of hidden +
async function runDraftRecovery(browser, width) {
  const where = `song ${width}px, open draft recovery`;
  const ctx = await setup(browser, width, 'song', 'lib-1', 200);
  const { page, state } = ctx;
  await page.click(`${GROUP} [data-htag-plus="song"]`);
  await page.waitForSelector(`${GROUP} input[data-htag-add="song"]`);
  await page.fill(`${GROUP} input[data-htag-add="song"]`, 'keepdraft');
  await page.click('#iartist');
  await page.waitForFunction(() => /\/artist\//.test(location.pathname));
  ctx.tagsStatus = 500;
  await page.goBack();
  await page.waitForSelector(`${GROUP} [data-htag-retry="song"]`);
  ctx.tagsStatus = 200;
  await page.focus(`${GROUP} [data-htag-retry="song"]`);
  await page.keyboard.press('Enter');
  check(await focusOn(page, `${GROUP} input[data-htag-add="song"]`), `${where}: Try again with open draft focuses input[data-htag-add] (${(await groupState(page))?.focus})`);
  const val = await page.evaluate(() => document.querySelector('#htags input[data-htag-add="song"]')?.value || '');
  check(val === 'keepdraft', `${where}: draft value preserved (${JSON.stringify(val)})`);
  check(!state.errors.length, `${where}: no page errors (${state.errors.join('; ')})`);
  await ctx.context.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) await run(browser, w, 'song', 'lib-1');
    await run(browser, 360, 'album', 'lib-7');
    await run4xx(browser, 360);
    for (const w of [360, 1280]) await runWait(browser, w);
    await runRedraw(browser, 412);
    await runRedrawFirst(browser, 412);
    await runQuietRedraw(browser, 412);
    await runLeave(browser, 412);
    for (const w of [360, 1280]) await runFold(browser, w);
    await runDraftRecovery(browser, 1280);
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
