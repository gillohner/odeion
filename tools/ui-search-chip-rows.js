// Search's source chips (Everywhere, Library, Pubky, a service; on a phone, Filters after them) were
// the only row of chips drawn grey with a faint edge and a bigger word; the library's chips, a collection's summary chips and
// Search's own filter chips under them are white with a clear edge. Now they are the same chips.
// And the filters (Kind, Source, …) stood 28 px under the source chips they narrow while the
// results started only 14 px under the filters, so the filters read as part of the results; now
// they sit 8 px under the source chips and the results start 22 px higher. Without filters the
// results keep their 28 px. A phone folds the filters behind Filters (unchanged).
// On a touch screen every chip's tap area reaches 8 px above and below it, so there the filters sit
// 16 px under the source chips: a tap just under a source chip picks that source, not the filter under it.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-search-chip-rows.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/search-chip-rows-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

const song = (n) => ({ kind: 'song', id: `lib-${n}`, title: `Journey song ${n}`, subtitle: 'Sefa', keys: [`track:${n}`], track_id: n });
// Songs, an artist and an album: the Kind filter shows. Songs only: no filter row
const MIXED = [song(1), song(2), { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: '', keys: ['artist:11'] }, { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'] }];
const SONGS = [song(1), song(2)];

// How a chip is drawn
const LOOK = ['backgroundColor', 'borderTopColor', 'borderTopWidth', 'color', 'fontSize', 'fontWeight', 'paddingLeft', 'paddingRight', 'paddingTop', 'borderTopLeftRadius'];
const looks = (page, sel) => page.evaluate(([sel, keys]) => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length).map((e) => { const s = getComputedStyle(e); return { t: e.textContent.trim(), on: e.classList.contains('on'), h: Math.round(e.getBoundingClientRect().height), ...Object.fromEntries(keys.map((k) => [k, s[k]])) }; }), [sel, LOOK]);
const same = (a, b) => LOOK.every((k) => a[k] === b[k]);
const diff = (a, b) => LOOK.filter((k) => a[k] !== b[k]).map((k) => `${k} ${a[k]} vs ${b[k]}`).join(', ') || 'same';
const box = (page) => page.evaluate(() => {
  const r = (s) => { const e = document.querySelector(s); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
  // (the source row is padded on a touch screen up to 720 px: measure its lowest chip)
  const chips = [...document.querySelectorAll('#scopechips .chip')].filter((e) => e.getClientRects().length);
  const scope = chips.length ? { top: Math.min(...chips.map((e) => e.getBoundingClientRect().top)), bottom: Math.max(...chips.map((e) => e.getBoundingClientRect().bottom)) } : null;
  return { scope, facets: r('#sresults .facets'), results: r('#scontent > .section, #scontent > section'), ow: document.documentElement.scrollWidth - innerWidth };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, touch] of [[1280, false], [1024, false], [768, false], [1024, true], [800, true], [700, true], [412, false], [360, false]]) {
      const at = `${w}${touch ? ' touch' : ''}`;
      const phone = w < 600;
      const { page, context, state } = await fx.create(browser, w, { mobile: phone, touch, searchHits: MIXED });
      try {
        // The library's chips: the row every other row of chips is drawn like
        await fx.go(page, '/library');
        await page.waitForFunction(() => [...document.querySelectorAll('#main .chips .chip')].some((e) => e.getClientRects().length)); await page.waitForTimeout(200);
        const lib = await looks(page, '#main .chips .chip');
        const libOff = lib.find((c) => !c.on); const libOn = lib.find((c) => c.on);
        await fx.go(page, '/search?q=journey');
        await page.waitForSelector('#sresults .section, #sresults section'); await page.waitForTimeout(400);
        const scope = await looks(page, '#scopechips .chip.scope');
        const scopeOn = (await looks(page, '#scopechips .chip.scope.on'))[0];
        const scopeOff = (await looks(page, '#scopechips .chip.scope:not(.on)'));
        check(scope.length >= 3 && scopeOn && scopeOff.length >= 2, `${at}: the source chips show (${scope.map((c) => c.t).join('|')})`);
        if (libOff && scopeOff.length) check(scopeOff.every((c) => same(c, libOff)), `${at}: a source chip is drawn like the library's chips (${diff(scopeOff[0], libOff)})`);
        if (libOn && scopeOn) check(['backgroundColor', 'borderTopColor', 'color', 'fontSize'].every((k) => scopeOn[k] === libOn[k]), `${at}: the chosen source is drawn like the chosen library chip (${diff(scopeOn, libOn)})`);
        // (a phone's library chips are 44 px; its source chips keep their 40 px and a reach past them)
        if (!phone && libOff && scopeOff.length) check(Math.abs(scopeOff[0].h - libOff.h) <= 1, `${at}: as tall as the library's chips (${scopeOff[0].h} vs ${libOff.h} px)`);
        // A phone's Filters ends the source row: the same chip as the ones beside it
        if (phone) { const f = (await looks(page, '#sbar > [data-sfilters]'))[0]; check(!!f && scopeOff.length && ['backgroundColor', 'borderTopColor', 'color', 'fontSize'].every((k) => f[k] === scopeOff[0][k]), `${at}: Filters is drawn like the source chips beside it (${f ? diff(f, scopeOff[0]) : 'no Filters'})`); }
        const b = await box(page);
        check(b.ow <= 0, `${at}: no sideways scroll (${b.ow})`);
        if (!phone) {
          const facet = (await looks(page, '#sresults .facets .chip'))[0];
          check(!!facet && ['backgroundColor', 'borderTopColor'].every((k) => facet[k] === scopeOff[0][k]), `${at}: the filter chips (smaller) and the source chips have one fill and edge (${facet ? `${facet.backgroundColor} ${facet.borderTopColor} vs ${scopeOff[0].backgroundColor} ${scopeOff[0].borderTopColor}` : 'no filters'})`);
          const up = b.facets && b.scope ? Math.round(b.facets.top - b.scope.bottom) : null;
          const down = b.facets && b.results ? Math.round(b.results.top - b.facets.bottom) : null;
          // (a touch screen: both rows' 8 px reaches fit in the gap, and it stays close)
          if (touch) check(up != null && up >= 16 && up <= 18, `${at}: the filters sit 16 px under the source chips, room for both rows' tap reach (${up} px)`);
          else check(up != null && up <= 10 && up < down, `${at}: the filters sit under the source chips (${up} px), closer than the results under them (${down} px)`);
          if (touch) {
            // A tap 1-8 px under a source chip presses that chip (or nothing), never a filter chip
            const wrong = await page.evaluate(() => {
              const bad = [];
              for (const c of [...document.querySelectorAll('#scopechips .chip')].filter((e) => e.getClientRects().length)) {
                const b = c.getBoundingClientRect();
                for (let dy = 1; dy <= 8; dy++) {
                  const x = b.left + b.width / 2; const y = b.bottom + dy;
                  const hit = document.elementFromPoint(x, y); const chip = hit && hit.closest('.chip');
                  if (chip && chip !== c) bad.push(`${dy} px under ${c.textContent.trim()}: ${chip.textContent.trim()}`);
                }
              }
              return bad;
            });
            check(!wrong.length, `${at}: a tap just under a source chip never presses a filter (${wrong.slice(0, 3).join('; ') || 'none'})`);
          }
          await page.screenshot({ path: path.join(shots, `search-rows-${at.replace(' ', '-')}.png`) });
        } else await page.screenshot({ path: path.join(shots, `search-rows-${w}.png`) });
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
      // Songs only: no filters, and the results keep their place under the source chips
      if (!phone) {
        const run = await fx.create(browser, w, { touch, searchHits: SONGS });
        try {
          await fx.go(run.page, '/search?q=journey');
          await run.page.waitForSelector('#sresults .section, #sresults section'); await run.page.waitForTimeout(400);
          const b = await box(run.page);
          const gap = b.results && b.scope ? Math.round(b.results.top - b.scope.bottom) : null;
          check(!b.facets && gap != null && gap >= 20, `${at} songs only: no filter row, the results keep their room under the source chips (${gap} px)`);
        } finally { await run.context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
