// Search: a slow source's line ("TIDAL didn't answer · Retry") comes 5 s into a search and goes when
// the source answers. It was drawn before the filters (Kind, Source, …), so the filters jumped down
// and back up with it, 20 px further than the line itself (the filters' 8 px under the source chips
// holds only while they lead the results). The line now comes after the filters, so the filters stay
// put under the source chips and only the results below move. With no filter row (songs only) the
// line still leads the results. A phone folds the filters behind Filters: the line leads there while
// they are folded; with Filters open they stay put above it, as wider.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-search-note-place.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/search-note-place-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

const song = (n) => ({ kind: 'song', id: `lib-${n}`, title: `Journey song ${n}`, subtitle: 'Sefa', keys: [`track:${n}`], track_id: n });
const MIXED = [song(1), song(2), { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: '', keys: ['artist:11'] }, { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'] }];
const SONGS = [song(1), song(2)];

// The search's stream: the library answers at once, TIDAL's line waits for window.pmTestRelease(line)
async function setup(browser, width, opts) {
  const run = await fx.create(browser, width, { mobile: width < 600, touch: !!opts.touch });
  const { context } = run;
  await context.addInitScript(() => {
    const real = window.fetch;
    window.fetch = async (input, init) => {
      const r = await real(input, init);
      if (!String((input && input.url) || input).includes('/v1/search?')) return r;
      const lines = (await r.text()).split('\n').filter(Boolean); const enc = new TextEncoder();
      const held = new Promise((res) => { window.pmTestRelease = res; });
      const body = new ReadableStream({ async start(c) { c.enqueue(enc.encode(lines[0] + '\n')); const late = await held; if (late) c.enqueue(enc.encode(JSON.stringify(late) + '\n')); c.close(); } });
      return new Response(body, { status: r.status, headers: r.headers });
    };
  });
  await context.route(/\/v1\/search\?/, (route) => route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'library,tidal' }, body: JSON.stringify({ source: 'library', status: 'ok', hits: opts.hits, counts: [] }) + '\n' }));
  return run;
}

// Where the rows are: the filters, the source line, the first result section (visible ones only)
const place = (page) => page.evaluate(() => {
  const r = (e) => { if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { top: Math.round(b.top * 10) / 10, bottom: Math.round(b.bottom * 10) / 10 }; };
  const c = document.querySelector('#scontent');
  const kids = c ? [...c.children].filter((e) => e.getClientRects().length) : [];
  const chips = [...document.querySelectorAll('#scopechips .chip')].filter((e) => e.getClientRects().length);
  return {
    scope: chips.length ? Math.round(Math.max(...chips.map((e) => e.getBoundingClientRect().bottom)) * 10) / 10 : null,
    facets: r(document.querySelector('#sresults .facets')),
    note: r(document.querySelector('#scontent > .snotes')),
    noteText: ((document.querySelector('#scontent > .snotes') || {}).innerText || '').replace(/\s+/g, ' '),
    results: r(document.querySelector('#scontent > section.section')),
    order: kids.map((e) => e.classList.contains('snotes') ? 'note' : e.classList.contains('facets') || e.id === 'sfacets' ? 'filters' : e.classList.contains('section') ? 'results' : e.id || e.className),
    ow: document.documentElement.scrollWidth - innerWidth,
  };
});
const near = (a, b) => a != null && b != null && Math.abs(a - b) <= 0.5;

async function scene(browser, w, opts) {
  const at = `${w}${opts.touch ? ' touch' : ''}${opts.hits === SONGS ? ' songs only' : ''}${opts.open ? ' Filters open' : ''} (${opts.end})`;
  const phone = w < 600; const filters = opts.hits !== SONGS && (!phone || !!opts.open);
  const run = await setup(browser, w, opts);
  const { page, state } = run;
  try {
    await fx.go(page, '/search?q=journey');
    await page.waitForSelector('#scontent > section.section'); await page.waitForTimeout(300);
    // (a phone's Filters opens the folded filters under the source chips)
    if (opts.open) { await page.locator('[data-sfilters]').click(); await page.waitForSelector('#sfacets:not([hidden]) .facets'); await page.waitForTimeout(200); }
    const before = await place(page);
    check(!before.note, `${at}: no source line while TIDAL is still inside its 5 s (${before.noteText})`);
    check(filters ? !!before.facets : !before.facets, `${at}: the filter row is ${filters ? 'there' : 'not drawn'} (${before.order.join(' > ')})`);
    if (opts.end === 'error' && w === 1280) await page.screenshot({ path: path.join(shots, `before-note-${w}.png`) });
    // 5 s in: the line comes
    await page.waitForSelector('#scontent > .snotes', { timeout: 8000 });
    await page.waitForTimeout(200);
    const slow = await place(page);
    check(/TIDAL/.test(slow.noteText), `${at}: the line names TIDAL (${slow.noteText.trim()})`);
    if (filters) {
      check(near(slow.facets && slow.facets.top, before.facets && before.facets.top), `${at}: the filters stay put when the line comes (${before.facets && before.facets.top} → ${slow.facets && slow.facets.top})`);
      check(slow.order.indexOf('filters') === 0 && slow.order.indexOf('note') === 1, `${at}: the line comes after the filters, before the results (${slow.order.join(' > ')})`);
      check(slow.note && slow.facets && slow.note.top >= slow.facets.bottom && slow.results && slow.results.top >= slow.note.bottom, `${at}: the line is drawn between the filters and the results`);
    } else check(slow.order[0] === 'note' || (phone && slow.order.indexOf('note') === slow.order.findIndex((x) => x !== 'sfilters')), `${at}: the line leads the results (${slow.order.join(' > ')})`);
    // Results move down by the line and its gap only, never more
    const gap = slow.note && slow.results ? slow.results.top - slow.note.bottom : null;
    check(gap != null && gap >= 8 && gap <= 16, `${at}: the results start just under the line (${gap} px)`);
    check(slow.ow <= 0, `${at}: no sideways scroll (${slow.ow})`);
    if (opts.end === 'error' && w === 1280) await page.screenshot({ path: path.join(shots, `after-note-${w}.png`) });
    // A filter pressed while the line is up: the same line node stays (its Retry keeps focus), after the filters
    if (filters && !phone && opts.end === 'error') {
      await page.evaluate(() => { document.querySelector('#scontent > .snotes').pmMark = 1; });
      const songs = page.locator('#sresults .facets [data-facet]').filter({ hasText: /^Songs/ }).first();
      if (await songs.count()) {
        await songs.click(); await page.waitForTimeout(300);
        const kept = await page.evaluate(() => { const n = document.querySelector('#scontent > .snotes'); return { same: !!(n && n.pmMark), order: [...document.querySelector('#scontent').children].map((e) => e.classList.contains('snotes') ? 'note' : e.classList.contains('facets') || e.id === 'sfacets' ? 'filters' : 'x').slice(0, 2).join(' > ') }; });
        check(kept.same && kept.order === 'filters > note', `${at}: a filter press keeps the same line after the filters (${kept.order}, same node ${kept.same})`);
        await songs.click(); await page.waitForTimeout(300);
      } else check(false, `${at}: a Songs filter to press`);
    }
    // TIDAL answers: ok (the line goes) or an error (the line says why, with Retry)
    await page.evaluate((end) => window.pmTestRelease(end === 'ok' ? { source: 'tidal', status: 'ok', hits: [], counts: [] } : { source: 'tidal', status: 'error', error: 'TIDAL timed out' }), opts.end);
    await page.waitForFunction((end) => window.pmLastSearch && !window.pmLastSearch.pending && (end === 'ok' ? !document.querySelector('#scontent > .snotes') : /too long|timed out/i.test((document.querySelector('#scontent > .snotes') || {}).innerText || '')), opts.end, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(200);
    const end = await place(page);
    if (opts.end === 'ok') check(!end.note, `${at}: TIDAL answered: the line goes (${end.noteText.trim()})`);
    else check(/too long|timed out/i.test(end.noteText) && /Retry|Try again/.test(end.noteText), `${at}: TIDAL failed: the line says why, with a way to try again (${end.noteText.trim()})`);
    if (filters) check(near(end.facets && end.facets.top, before.facets && before.facets.top), `${at}: the filters stay put when the line ${opts.end === 'ok' ? 'goes' : 'changes'} (${before.facets && before.facets.top} → ${end.facets && end.facets.top})`);
    if (opts.end === 'ok') check(near(end.results && end.results.top, before.results && before.results.top), `${at}: the results go back where they were (${before.results && before.results.top} → ${end.results && end.results.top})`);
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally { await run.context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    const all = [];
    for (const [w, touch] of [[1280, false], [1024, false], [768, false], [1024, true], [360, false]]) {
      for (const end of ['error', 'ok']) all.push(() => scene(browser, w, { touch, hits: MIXED, end }));
    }
    all.push(() => scene(browser, 360, { hits: MIXED, end: 'error', open: true }), () => scene(browser, 412, { hits: MIXED, end: 'ok', open: true }));
    all.push(() => scene(browser, 1280, { hits: SONGS, end: 'ok' }), () => scene(browser, 768, { hits: SONGS, end: 'error' }));
    // (each waits 5 s for the slow line: run them side by side)
    for (let i = 0; i < all.length; i += 4) await Promise.all(all.slice(i, i + 4).map((f) => f()));
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
