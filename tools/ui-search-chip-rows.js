// Search's source chips (Everywhere, Library, Pubky, a service; on a phone, Filters after them) were
// the only row of chips drawn grey with a faint edge and a bigger word; the library's chips, a collection's summary chips and
// Search's own filter chips under them are white with a clear edge. Now they are the same chips.
// And the filters (Kind, Source, …) stood 28 px under the source chips they narrow while the
// results started only 14 px under the filters, so the filters read as part of the results; now
// they sit 8 px under the source chips and the results start 22 px higher. Without filters the
// results keep their 28 px. A phone folds the filters behind Filters (unchanged).
// On a touch screen every chip's tap area reaches 8 px above and below it, so there the filters sit
// 16 px under the source chips: a tap just under a source chip picks that source, not the filter under it.
// Wider than 720 px the source chips wrap, so their lines are 16 px apart on a touch screen for the same
// reason (and at a fractional width such as 720.5 px one of the two width rules still applies).
// A phone layout keeps its own spacing.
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
        check(!!libOff && !!libOn, `${at}: the library page has a chosen and an unchosen chip to compare with (${lib.map((c) => `${c.t}${c.on ? '*' : ''}`).join('|')})`);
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
    // Many services: wider than 720 px the source chips wrap onto a second line. On a touch screen a tap
    // 1-8 px under a first-line chip presses that chip, never the one under it (the lines are 16 px
    // apart there); a mouse keeps the 6 px.
    const SERVICES = [['tidal', 'TIDAL'], ['qobuz', 'Qobuz'], ['spotify', 'Spotify'], ['deezer', 'Deezer'], ['jamendo', 'Jamendo'], ['soundcloud', 'SoundCloud'], ['bandcamp', 'Bandcamp'], ['youtube', 'YouTube Music'], ['applemusic', 'Apple Music']]
      .map(([id, name]) => ({ id, name, enabled: true, status: 'signed in', features: ['search'] }));
    for (const [w, touch] of [[1024, true], [800, true], [768, false]]) {
      const at = `${w}${touch ? ' touch' : ''} wrapped`;
      const run = await fx.create(browser, w, { touch, searchHits: MIXED, fixtures: { '/sources': { body: SERVICES } } });
      try {
        await fx.go(run.page, '/search?q=journey');
        await run.page.waitForSelector('#sresults .section, #sresults section'); await run.page.waitForTimeout(400);
        const lines = await run.page.evaluate(() => {
          const chips = [...document.querySelectorAll('#scopechips .chip')].filter((e) => e.getClientRects().length).map((e) => ({ e, b: e.getBoundingClientRect() }));
          const tops = [...new Set(chips.map((c) => Math.round(c.b.top)))].sort((a, b) => a - b);
          const first = chips.filter((c) => Math.round(c.b.top) === tops[0]);
          const gap = tops.length > 1 ? Math.round(tops[1] - Math.max(...first.map((c) => c.b.bottom))) : null;
          const bad = [];
          for (const c of first) for (let dy = 1; dy <= 8; dy++) {
            const hit = document.elementFromPoint(c.b.left + c.b.width / 2, c.b.bottom + dy); const chip = hit && hit.closest('.chip');
            if (chip && chip !== c.e) bad.push(`${dy} px under ${c.e.textContent.trim()}: ${chip.textContent.trim()}`);
          }
          return { n: chips.length, lines: tops.length, gap, bad, ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(lines.n >= 10 && lines.lines >= 2, `${at}: the source chips wrap onto more than one line (${lines.n} chips, ${lines.lines} lines)`);
        if (touch) {
          check(lines.gap != null && lines.gap >= 16 && lines.gap <= 18, `${at}: the lines are 16 px apart, room for both lines' tap reach (${lines.gap} px)`);
          check(!lines.bad.length, `${at}: a tap just under a first-line chip presses that chip, not the one under it (${lines.bad.slice(0, 3).join('; ') || 'none'})`);
        } else check(lines.gap != null && lines.gap <= 8, `${at}: with a mouse the lines keep their 6 px (${lines.gap} px)`);
        check(lines.ow <= 0, `${at}: no sideways scroll (${lines.ow})`);
        await run.page.screenshot({ path: path.join(shots, `search-rows-${at.replace(/ /g, '-')}.png`) });
        // A touch screen's two width rules for these chips meet exactly: "up to 720 px" and "not up to
        // 720 px", so a fractional width (720.5 px, a zoomed window) gets one of them. min-width: 721px
        // left 720 < width < 721 to neither. (A test window can't be 720.5 px wide, so read the rules.)
        if (touch && w === 1024) {
          const media = await run.page.evaluate(() => {
            const out = [];
            const walk = (rules, coarse) => { for (const r of rules) {
              if (r instanceof CSSMediaRule) walk(r.cssRules, coarse || (/pointer:\s*coarse/.test(r.conditionText) && !/^not all and \(pointer/.test(r.conditionText))) ;
              else if (coarse && r.selectorText && r.selectorText.includes('.scopechips') && r.parentRule instanceof CSSMediaRule && /width/.test(r.parentRule.conditionText)) out.push(r.parentRule.conditionText.replace(/\s+/g, ' '));
            } };
            for (const sh of document.styleSheets) { try { walk(sh.cssRules, false); } catch { /* another origin's sheet */ } }
            return [...new Set(out)];
          });
          check(media.includes('(max-width: 720px)') && media.includes('not all and (max-width: 720px)') && !media.some((m) => /min-width:\s*721px/.test(m)), `${at}: the touch rules for the source chips split at 720 px with no gap between them (${media.join(' | ')})`);
        }
        check(!run.state.errors.length, `${at}: no page errors (${run.state.errors.join('; ')})`);
      } finally { await run.context.close(); }
    }
    // Wrapped filter chips (.facets and .facets .facet) on a tablet: on a touch screen the lines
    // sit 16 px apart so a tap 1-8 px under a first-line chip presses that chip, never the one below.
    const FACET_HITS = [
      { kind: 'song', id: 'lib-1', title: 'Journey 1', subtitle: 'Sefa', keys: ['track:1'], track_id: 1, quality: 'hi_res', year: 2020, sources: ['library', 'tidal'] },
      { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'], quality: 'lossless', year: 2015, sources: ['qobuz'] },
      { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: '', keys: ['artist:11'], quality: 'lossy', year: 1995, sources: ['spotify'] },
      { kind: 'playlist', id: 'c1', title: 'Mix', subtitle: 'Owner', keys: ['pl:1'], year: 2005, sources: ['pubky'] },
      { kind: 'post', id: 'p1', title: 'Note', subtitle: 'User', keys: ['post:1'], site: 'example.com', sources: ['pubky'] },
      { kind: 'concert', id: 'co1', title: 'Live', subtitle: 'Club', keys: ['co:1'], site: 'ra.co', sources: ['pubky'] },
      { kind: 'podcast', id: 'pod1', title: 'Cast', subtitle: 'Host', keys: ['pod:1'], site: 'pod.example', sources: ['archive'] },
      { kind: 'song', id: 's2', title: 'Journey 2', subtitle: 'Sefa', keys: ['track:2'], sources: ['deezer', 'jamendo', 'soundcloud', 'bandcamp', 'youtube', 'applemusic'] },
      ...Array.from({ length: 12 }, (_, k) => ({ kind: 'post', id: `px${k}`, title: `Note ${k}`, subtitle: 'User', keys: [`px:${k}`], site: `long-site-name-${k}.example.com`, sources: ['pubky'] })),
    ];
    for (const [w, touch] of [[1024, true], [800, true], [768, true], [768, false]]) {
      const at = `${w}${touch ? ' touch' : ''} wrapped facets`;
      const run = await fx.create(browser, w, { touch, searchHits: FACET_HITS });
      try {
        await fx.go(run.page, '/search?q=journey');
        await run.page.waitForSelector('#sresults .facets .chip'); await run.page.waitForTimeout(400);
        const res = await run.page.evaluate(() => {
          const checkRow = (els) => {
            const chips = [...els].filter((e) => e.getClientRects().length).map((e) => ({ e, b: e.getBoundingClientRect() }));
            const tops = [...new Set(chips.map((c) => Math.round(c.b.top)))].sort((a, b) => a - b);
            const first = chips.filter((c) => Math.round(c.b.top) === tops[0]);
            const gap = tops.length > 1 ? Math.round(tops[1] - Math.max(...first.map((c) => c.b.bottom))) : null;
            const bad = [];
            for (const c of first) for (let dy = 1; dy <= 8; dy++) {
              const hit = document.elementFromPoint(c.b.left + c.b.width / 2, c.b.bottom + dy); const chip = hit && hit.closest('.chip');
              if (chip && chip !== c.e) bad.push(`${dy} px under ${c.e.textContent.trim()}: ${chip.textContent.trim()}`);
            }
            return { n: chips.length, lines: tops.length, gap, bad };
          };
          const all = checkRow(document.querySelectorAll('#sresults .facets .chip'));
          const inner = [...document.querySelectorAll('#sresults .facets .facet')].map((f) => checkRow(f.querySelectorAll('.chip'))).filter((x) => x.lines >= 2);
          return { all, inner, ow: document.documentElement.scrollWidth - innerWidth };
        });
        check(res.all.lines >= 2 && res.inner.length >= 1, `${at}: facets wrap both across groups and inside a facet (${res.all.lines} lines, ${res.inner.length} wrapped inner facets)`);
        if (touch) {
          check(res.all.gap != null && res.all.gap >= 16 && res.all.gap <= 18, `${at}: facet lines are 16 px apart (${res.all.gap} px)`);
          check(res.inner.every((x) => x.gap >= 16 && x.gap <= 18), `${at}: inner facet lines are 16 px apart (${res.inner.map((x) => x.gap).join(',')})`);
          check(!res.all.bad.length && res.inner.every((x) => !x.bad.length), `${at}: a tap just under a first-line facet chip never presses one below (${res.all.bad.slice(0, 3).join('; ') || 'none'})`);
        } else {
          check(res.all.gap != null && res.all.gap <= 8, `${at}: with a mouse facet lines keep their compact gap (${res.all.gap} px)`);
        }
        check(res.ow <= 0, `${at}: no sideways scroll (${res.ow})`);
        await run.page.screenshot({ path: path.join(shots, `search-facets-${at.replace(/ /g, '-')}.png`) });
        check(!run.state.errors.length, `${at}: no page errors (${run.state.errors.join('; ')})`);
      } finally { await run.context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
