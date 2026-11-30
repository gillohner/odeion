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
    jazz: g.querySelector('.tagitem[data-label="jazz"]')?.textContent.trim() || null,
    focus: a && a !== document.body ? `${a.tagName.toLowerCase()}${a.dataset.htagRetry ? '[data-htag-retry]' : a.dataset.htagPlus ? '[data-htag-plus]' : ''} "${(a.getAttribute('aria-label') || a.textContent || '').trim().slice(0, 40)}"` : 'body',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}, GROUP);
// Waits (up to 4 s) until the focus is on an element matching sel; false if it never came
const focusOn = (page, sel) => page.waitForFunction((sel) => document.activeElement && document.activeElement.matches(sel), sel, { timeout: 4000 }).then(() => true, () => false);
// Marks the group drawn now, then waits (up to 4 s) for Pubky's answer to draw it again
const markGroup = (page) => page.evaluate((sel) => { window.__group = document.querySelector(sel); }, GROUP);
const redrawn = (page) => page.waitForFunction((sel) => { const g = document.querySelector(sel); return g && g !== window.__group && !!g.querySelector('.tagitem[data-label="jazz"]'); }, GROUP, { timeout: 4000 }).then(() => true, () => false);

async function setup(browser, width, kind, id, tagsStatus) {
  const ctx = await fx.create(browser, width, { mobile: width < 600 });
  // GET /v1/tags?<item> (the owner's tags of one item): ctx.tagsStatus, 200 once set to it; the plain
  // /tags (all of them) answers as the fixture does
  ctx.tagsStatus = tagsStatus; ctx.asks = 0; let pubAsks = 0;
  await ctx.context.route(/\/v1\/tags\?/, (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    ctx.asks++;
    return ctx.tagsStatus === 200 ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tags: [], uri: fx.SONG }) })
      : r.fulfill({ status: ctx.tagsStatus, contentType: 'application/json', body: JSON.stringify({ error: ctx.tagsStatus >= 500 ? 'database is locked' : 'not a link tags can go on' }) });
  });
  await ctx.context.route(/\/v1\/discover\/uri\?/, async (r) => {
    const n = ++pubAsks; await new Promise((res) => setTimeout(res, 700));
    return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ tags: n === 1 ? [] : [['jazz', n]], faces: {} }) });
  });
  await fx.go(ctx.page, `/${kind}/${id}`);
  await ctx.page.waitForSelector(GROUP);
  await ctx.page.waitForTimeout(1200); // (Pubky's first answer is in)
  return ctx;
}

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
  await page.screenshot({ path: path.join(SHOTS, `failed-${kind}-${width}.png`) });
  if (!s || !s.retry) { check(false, `${where}: nothing to press, the rest is not tested`); await ctx.context.close(); return; }

  // Failing again: the focus goes to the new Try again, and stays when Pubky's answer redraws
  let before = ctx.asks;
  await page.focus(`${GROUP} [data-htag-retry]`); await page.keyboard.press('Enter');
  check(await focusOn(page, '[data-htag-retry="song"]:not([aria-busy])'), `${where}: failed again: the focus is on the new Try again (${(await groupState(page))?.focus})`);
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

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) await run(browser, w, 'song', 'lib-1');
    await run(browser, 360, 'album', 'lib-7');
    await run4xx(browser, 360);
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
