// Search: when the search's stream breaks after your library answered, "Search couldn't finish ·
// Try again" comes. It was drawn above the whole results box, before the filters (Kind, Source, …), so
// the filters jumped down by the line and its gap, and the 8 px the filters keep under the source
// chips stopped holding (another 20 px). It now comes after the filters, as a slow source's line
// does: the filters stay put under the source chips and only the results move. With no filter row
// (songs only), or a phone's folded Filters, it still leads the results. A source's own line
// ("TIDAL took too long to answer · Try again") comes after it. The same line node stays when a
// filter is pressed, so its Try again keeps the keyboard focus.
// Both buttons say Try again (as every other one in the app does; they said Retry) and on a phone
// each is a full 44 px target (the whole search's was 40 px, a source's a 40 px box with a wider
// reach), on the page; desktop keeps its size. A source's line no longer says it twice ("TIDAL took
// too long to answer; try again" and then its button).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-search-failure-place.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/search-failure-place-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

const song = (n) => ({ kind: 'song', id: `lib-${n}`, title: `Journey song ${n}`, subtitle: 'Sefa', keys: [`track:${n}`], track_id: n });
const MIXED = [song(1), song(2), { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: '', keys: ['artist:11'] }, { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'] }];
const SONGS = [song(1), song(2)];

// The library answers at once; window.pmTestRelease(lines) sends those lines and ends the stream,
// leaving a named source unanswered: the search couldn't finish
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
      const body = new ReadableStream({ async start(c) { c.enqueue(enc.encode(lines[0] + '\n')); const late = await held; for (const l of late || []) c.enqueue(enc.encode(JSON.stringify(l) + '\n')); c.close(); } });
      return new Response(body, { status: r.status, headers: r.headers });
    };
  });
  // (tags answer late, on cue: a redraw while Retry has the focus)
  let releaseTags; const tagsGate = new Promise((res) => { releaseTags = res; }); run.releaseTags = releaseTags;
  await context.route(/\/v1\/search\/tags\?/, async (route) => { await tagsGate; return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ mine: [], others: ['late arrival'] }) }); });
  await context.route(/\/v1\/search\?/, (route) => route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': opts.sources || 'library,tidal' }, body: JSON.stringify({ source: 'library', status: 'ok', hits: opts.hits, counts: [] }) + '\n' }));
  return run;
}

const kindOf = (e) => e.id === 'sfailure' ? 'failure' : e.classList.contains('snotes') ? 'note' : e.classList.contains('facets') || e.id === 'sfacets' ? 'filters' : e.classList.contains('section') ? 'results' : e.id || e.className;
const place = (page) => page.evaluate((kindSrc) => {
  const kindOf = new Function(`return ${kindSrc}`)();
  const r = (e) => { if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { top: Math.round(b.top * 10) / 10, bottom: Math.round(b.bottom * 10) / 10 }; };
  const box = document.querySelector('#sresults'); const c = document.querySelector('#scontent');
  return {
    facets: r(document.querySelector('#sresults .facets')),
    failure: r(document.querySelector('#sfailure')),
    failureText: ((document.querySelector('#sfailure') || {}).innerText || '').replace(/\s+/g, ' ').trim(),
    note: r(document.querySelector('#scontent > .snotes:not(#sfailure)')),
    noteText: ((document.querySelector('#scontent > .snotes:not(#sfailure)') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
    results: r(document.querySelector('#scontent > section.section')),
    order: c ? [...c.children].filter((e) => e.getClientRects().length).map(kindOf) : [],
    boxKids: box ? [...box.children].map((e) => e.id || e.className) : [],
    ow: document.documentElement.scrollWidth - innerWidth,
    // each Try again: its words, its own box's height (not a wider reach), inside the page
    btns: ['#sfailure [data-sretry]', '#scontent > .snotes:not(#sfailure) [data-sretry]'].map((q) => { const b = document.querySelector(q); if (!b) return null; const x = b.getBoundingClientRect(); return { q, text: b.textContent.trim(), h: Math.round(x.height * 10) / 10, inside: x.left >= 0 && x.right <= innerWidth + 0.5 }; }).filter(Boolean),
  };
}, kindOf.toString());
const near = (a, b) => a != null && b != null && Math.abs(a - b) <= 0.5;

async function scene(browser, w, opts) {
  const at = `${w}${opts.touch ? ' touch' : ''}${opts.hits === SONGS ? ' songs only' : ''}${opts.open ? ' Filters open' : ''}${opts.late ? ' + TIDAL line' : ''}`;
  const phone = w < 600; const filters = opts.hits !== SONGS && (!phone || !!opts.open);
  const run = await setup(browser, w, opts);
  const { page, state } = run;
  try {
    await fx.go(page, '/search?q=journey');
    await page.waitForSelector('#scontent > section.section'); await page.waitForTimeout(300);
    if (opts.open) { await page.locator('[data-sfilters]').click(); await page.waitForSelector('#sfacets:not([hidden]) .facets'); await page.waitForTimeout(200); }
    const before = await place(page);
    check(!before.failure, `${at}: no failure line while the search is still going`);
    check(filters ? !!before.facets : !before.facets, `${at}: the filter row is ${filters ? 'there' : 'not drawn'} (${before.order.join(' > ')})`);
    if (w === 1280 && !opts.late && opts.hits !== SONGS) await page.screenshot({ path: path.join(shots, `going-${w}.png`) });
    // The stream ends with a source unanswered (and, with late, TIDAL's own error first)
    await page.evaluate((late) => window.pmTestRelease(late ? [{ source: 'tidal', status: 'error', error: 'TIDAL timed out' }] : []), !!opts.late);
    await page.waitForSelector('#sfailure', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(250);
    const end = await place(page);
    check(/Search couldn.t finish/.test(end.failureText) && /Try again/.test(end.failureText) && !/Retry/.test(end.failureText), `${at}: "Search couldn't finish" with Try again (${end.failureText})`);
    check(end.btns.length === (opts.late ? 2 : 1), `${at}: ${opts.late ? 'the search and TIDAL each have' : 'the search has'} its Try again (${end.btns.map((b) => b.q).join(', ')})`);
    for (const b of end.btns) {
      const own = b.q.startsWith('#sfailure') ? 'the search' : 'TIDAL';
      check(b.text === 'Try again', `${at}: ${own}'s button says Try again ("${b.text}")`);
      check(phone ? b.h >= 44 : b.h < 44, `${at}: ${own}'s Try again is ${phone ? 'a full 44 px target on a phone' : 'its desktop size'} (${b.h} px)`);
      check(b.inside, `${at}: ${own}'s Try again is on the page`);
    }
    check(end.boxKids.length === 1 && end.boxKids[0] === 'scontent', `${at}: the results box holds only its content, so the filters' gap rules still match (${end.boxKids.join(', ')})`);
    if (filters) {
      check(near(end.facets && end.facets.top, before.facets && before.facets.top), `${at}: the filters stay put when the search fails (${before.facets && before.facets.top} → ${end.facets && end.facets.top})`);
      check(end.order[0] === 'filters' && end.order[1] === 'failure', `${at}: the failure comes after the filters (${end.order.join(' > ')})`);
      check(end.failure && end.facets && end.failure.top >= end.facets.bottom, `${at}: the failure is drawn under the filters`);
    } else check(end.order[0] === 'failure', `${at}: the failure leads the results (${end.order.join(' > ')})`);
    if (opts.late) check(/TIDAL took too long to answer Try again$/.test(end.noteText), `${at}: TIDAL's line says why once, then its button (not "…; try again Try again": ${end.noteText})`);
    if (opts.late) check(end.order.indexOf('note') === end.order.indexOf('failure') + 1 && end.note && end.note.top >= end.failure.bottom, `${at}: TIDAL's own line comes right after the failure (${end.order.join(' > ')})`);
    const last = opts.late ? end.note : end.failure;
    const gap = last && end.results ? end.results.top - last.bottom : null;
    check(gap != null && gap >= 8 && gap <= 16, `${at}: the results start just under the line (${gap} px)`);
    check(end.ow <= 0, `${at}: no sideways scroll (${end.ow})`);
    if (w === 1280 || w === 360) await page.screenshot({ path: path.join(shots, `failed-${w}${opts.hits === SONGS ? '-songs' : ''}${opts.late ? '-tidal' : ''}${opts.open ? '-open' : ''}.png`) });
    // A filter pressed while it shows: the same node stays (its Retry keeps the focus), after the filters
    if (filters && !phone) {
      await page.evaluate(() => { document.querySelector('#sfailure').pmMark = 1; });
      const songs = page.locator('#sresults .facets [data-facet]').filter({ hasText: /^Songs/ }).first();
      if (await songs.count()) {
        await songs.click(); await page.waitForTimeout(300);
        const kept = await place(page); const same = await page.evaluate(() => !!(document.querySelector('#sfailure') || {}).pmMark);
        check(same && kept.order[0] === 'filters' && kept.order[1] === 'failure', `${at}: a filter press keeps the same failure line after the filters (${kept.order.join(' > ')}, same node ${same})`);
        await songs.click(); await page.waitForTimeout(300);
      } else check(false, `${at}: a Songs filter to press`);
      // Retry focused, then the page redrawn by late tags: the same Retry keeps the focus, after the filters
      await page.locator('#sfailure [data-sretry]').focus();
      await page.evaluate(() => { document.querySelector('#sfailure').pmMark = 2; });
      run.releaseTags();
      await page.waitForSelector('#stags [data-stag="late arrival"]', { timeout: 3000 }).catch(() => {});
      const tagged = await place(page);
      const focus = await page.evaluate(() => ({ same: (document.querySelector('#sfailure') || {}).pmMark === 2, focused: !!(document.activeElement && document.activeElement.matches('#sfailure [data-sretry]')), tags: !!document.querySelector('#stags') }));
      check(focus.tags && focus.same && focus.focused && tagged.order[0] === 'filters' && tagged.order[1] === 'failure', `${at}: late tags redraw the page and Retry keeps the focus (tags ${focus.tags}, same node ${focus.same}, focused ${focus.focused}, ${tagged.order.join(' > ')})`);
      // Retry: the line goes and the search runs again
      await page.locator('#sfailure [data-sretry]').click();
      await page.waitForFunction(() => !document.querySelector('#sfailure'), null, { timeout: 3000 }).catch(() => {});
      check(await page.locator('#sfailure').count() === 0, `${at}: Retry takes the line away while it searches again`);
    }
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally { await run.context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    const all = [];
    for (const [w, touch] of [[1280, false], [1024, false], [768, false], [1024, true], [412, false], [360, false]]) all.push(() => scene(browser, w, { touch, hits: MIXED }));
    all.push(() => scene(browser, 1280, { hits: MIXED, late: true, sources: 'library,tidal,deezer' }), () => scene(browser, 768, { hits: MIXED, late: true, sources: 'library,tidal,deezer' }));
    all.push(() => scene(browser, 360, { hits: MIXED, late: true, sources: 'library,tidal,deezer' }), () => scene(browser, 412, { hits: MIXED, late: true, touch: true, sources: 'library,tidal,deezer' }));
    all.push(() => scene(browser, 360, { hits: MIXED, open: true }), () => scene(browser, 1280, { hits: SONGS }), () => scene(browser, 360, { hits: SONGS }));
    for (let i = 0; i < all.length; i += 4) await Promise.all(all.slice(i, i + 4).map((f) => f()));
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
