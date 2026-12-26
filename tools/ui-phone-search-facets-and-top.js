// On phones, Search's Top result card opens on a tap anywhere outside Play, wrapped facet chips
// under Filters keep 8 px vertical row gaps and 46 px touch areas without stealing taps from rows
// above, stacked source-note buttons stay clear of each other (including notes without leading "the"),
// and "See all N songs" keeps 12 px breathing room and a 44 px target.
// Real candidate assets, isolated responses: node tools/ui-phone-search-facets-and-top.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-search-facets-and-top-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const tracks = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1,
  title: `Song ${i + 1}`,
  track_no: i + 1,
  artists: [{ id: 11, name: 'Sefa' }],
  album: { id: 7, title: 'Journey', year: 1970 + (i % 6) * 10 },
  duration_ms: 195000,
  mbid: SONG.split('/').pop(),
  canonical_uri: SONG,
  file: { container: 'flac', format: { kind: 'pcm', bits: 16, rate_hz: 44100, channels: 2 } },
}));

const searchBody = [
  JSON.stringify({
    source: 'library',
    status: 'ok',
    hits: tracks.map((t, i) => ({
      kind: i === 0 ? 'song' : i % 3 === 0 ? 'album' : 'song',
      id: `lib-${t.id}`,
      title: t.title,
      subtitle: 'Sefa',
      year: 1970 + (i % 6) * 10,
      quality: ['lossless', 'hi_res', 'lossy'][i % 3],
      keys: [`k-${t.id}`],
      ...(i === 0 ? { exact: true, track_id: t.id, uri: `track:${t.id}` } : {}),
    })),
    counts: [['song', 9], ['album', 3]],
  }),
  JSON.stringify({
    source: 'pubky',
    status: 'error',
    error: 'Upstream contact (Settings) needed',
    hits: [],
  }),
  JSON.stringify({
    source: 'tidal',
    status: 'error',
    error: 'TIDAL gateway timed out right now',
    hits: [],
  }),
].join('\n') + '\n';

const measure = (page) => page.evaluate(() => {
  const facetsEl = document.querySelector('#sfacets .facets, #sresults .facets');
  const facetEl = facetsEl && facetsEl.querySelector('.facet');
  const chips = [...document.querySelectorAll('#sfacets [data-facet], #sresults .facets [data-facet]')].filter((c) => c.getClientRects().length);
  const badChips = [];
  const smallChips = [];
  const reachBox = (el) => {
    const r = el.getBoundingClientRect();
    let top = r.top, bottom = r.bottom, left = r.left, right = r.right;
    const ps = getComputedStyle(el, '::before');
    if (ps.content !== 'none' && ps.position === 'absolute') {
      const cs = getComputedStyle(el);
      const t = parseFloat(ps.top), b = parseFloat(ps.bottom), l = parseFloat(ps.left), ri = parseFloat(ps.right);
      if (!Number.isNaN(t) && !Number.isNaN(b)) { top += parseFloat(cs.borderTopWidth) + t; bottom -= parseFloat(cs.borderBottomWidth) + b; }
      if (!Number.isNaN(l) && !Number.isNaN(ri)) { left += parseFloat(cs.borderLeftWidth) + l; right -= parseFloat(cs.borderRightWidth) + ri; }
    }
    return { w: right - left, h: bottom - top, boxH: r.height };
  };
  for (const c of chips) {
    const r = c.getBoundingClientRect();
    const rb = reachBox(c);
    if (rb.w < 43.5 || rb.h < 43.5) smallChips.push(`${c.textContent.trim()} (${Math.round(rb.w)}x${Math.round(rb.h)})`);
    for (const [label, x, y] of [
      ['top', r.left + r.width / 2, r.top + 1],
      ['bottom', r.left + r.width / 2, r.bottom - 1],
      ['left', r.left + 1, r.top + r.height / 2],
      ['right', r.right - 1, r.top + r.height / 2],
      ['above', r.left + r.width / 2, r.top - 2],
      ['below', r.left + r.width / 2, r.bottom + 2],
    ]) {
      const hit = document.elementFromPoint(x, y);
      const got = hit && hit.closest('[data-facet]');
      if (got && got !== c) badChips.push(`${c.textContent.trim()}@${label}->${got.textContent.trim()}`);
    }
  }
  const snotes = document.querySelector('.snotes');
  const noteBtns = [...document.querySelectorAll('.snotes .snote button')].filter((b) => b.getClientRects().length);
  const badNoteBtns = [];
  for (const b of noteBtns) {
    const r = b.getBoundingClientRect();
    for (const [label, y] of [['top', r.top + 1], ['bottom', r.bottom - 1], ['above', r.top - 2], ['below', r.bottom + 2]]) {
      const hit = document.elementFromPoint(r.left + r.width / 2, y);
      const got = hit && hit.closest('button');
      if (got && got !== b) badNoteBtns.push(`${b.textContent.trim()}@${label}->${got.textContent.trim()}`);
    }
  }
  const sallsongs = document.querySelector('[data-sallsongs]');
  const songList = document.querySelector('[data-skind="song"] .list');
  const sar = sallsongs ? sallsongs.getBoundingClientRect() : null;
  const slr = songList ? songList.getBoundingClientRect() : null;
  const topTabStops = [...document.querySelectorAll('#stop [tabindex], #stop a[href], #stop button')].length;
  const topRow = document.querySelector('#stop .toprow');
  const topArt = topRow?.querySelector('.art')?.getBoundingClientRect();
  const topGrow = topRow?.querySelector('.grow')?.getBoundingClientRect();
  const topPlay = topRow?.querySelector('[data-splaytop]')?.getBoundingClientRect();
  const topLayout = topRow && topArt && topGrow && topPlay ? {
    cardW: Math.round(topRow.getBoundingClientRect().width),
    artB: Math.round(topArt.bottom),
    growW: Math.round(topGrow.width),
    growT: Math.round(topGrow.top),
    growB: Math.round(topGrow.bottom),
    playT: Math.round(topPlay.top),
  } : null;
  const snoteRows = [...document.querySelectorAll('.snotes .snote')].map((n) => {
    const b = n.querySelector('button');
    const m = n.querySelector('.snote-main');
    const nr = n.getBoundingClientRect();
    const br = b ? b.getBoundingClientRect() : null;
    const mr = m ? m.getBoundingClientRect() : null;
    return {
      wrap: getComputedStyle(n).flexWrap,
      hasMain: !!m,
      nW: Math.round(nr.width),
      mW: mr ? Math.round(mr.width) : null,
      mB: mr ? Math.round(mr.bottom) : null,
      bT: br ? Math.round(br.top) : null,
      bW: br ? Math.round(br.width) : null,
    };
  });
  return {
    shell: document.documentElement.dataset.shell || '',
    over: document.documentElement.scrollWidth - innerWidth,
    facetsRowGap: facetsEl ? Math.round(parseFloat(getComputedStyle(facetsEl).rowGap)) : null,
    facetRowGap: facetEl ? Math.round(parseFloat(getComputedStyle(facetEl).rowGap)) : null,
    snotesGap: snotes ? Math.round(parseFloat(getComputedStyle(snotes).gap)) : null,
    badChips,
    smallChips,
    badNoteBtns,
    noteTexts: [...document.querySelectorAll('.snotes .snote')].map((n) => n.textContent.replace(/\s+/g, ' ').trim()),
    sallsongsGap: sar && slr ? Math.round(sar.top - slr.bottom) : null,
    sallsongsH: sar ? Math.round(sar.height) : null,
    sallsongsReachH: sallsongs ? Math.round(reachBox(sallsongs).h) : null,
    topTabStops,
    topLayout,
    snoteRows,
  };
});

(async () => {
  const browser = await chromium.launch();
  const zoomed = await chromium.launch({ args: ZOOM_ARGS });
  try {
    const cases = [
      { name: '320', w: 320, mobile: true, phone: true },
      { name: '360', w: 360, mobile: true, phone: true },
      { name: '360-android', w: 360, mobile: true, phone: true, android: true },
      { name: '412', w: 412, mobile: true, phone: true },
      { name: '320-z200', w: 320, mobile: true, phone: true, zoom: 2 },
      { name: '360-z200', w: 360, mobile: true, phone: true, zoom: 2 },
      { name: '800-layout-phone', w: 800, mobile: false, phone: true, layoutPhone: true },
      { name: '1280', w: 1280, mobile: false, phone: false },
    ];
    for (const c of cases) {
      const run = await fx.create(c.zoom ? zoomed : browser, c.w, { mobile: c.mobile, touch: c.mobile, tracks });
      if (c.android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
      if (c.layoutPhone) await run.context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
      await run.context.route('**/v1/search?*', (r) => r.fulfill({
        status: 200,
        headers: { 'x-pm-sources': 'library,pubky,tidal', 'content-type': 'application/x-ndjson' },
        body: searchBody,
      }));
      const { page, context, state } = run;
      try {
        await fx.go(page, '/search?q=Song');
        if (c.zoom) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${c.zoom * 100}%; text-size-adjust: ${c.zoom * 100}%; }` });
        await page.waitForSelector('#stop .toprow [data-splaytop]');
        if (c.phone) {
          await page.waitForSelector('[data-sfilters]');
          await page.click('[data-sfilters]');
          await page.waitForSelector('#sfacets:not([hidden]) [data-facet]');
        } else {
          await page.waitForSelector('#sresults .facets [data-facet]');
        }
        await page.waitForTimeout(150);
        const r = await measure(page);
        await page.screenshot({ path: path.join(SHOTS, `search-${c.name}.png`) });

        check(r.shell === (c.phone ? 'phone' : 'desktop'), `${c.name}: expected shell ${c.phone ? 'phone' : 'desktop'} (got ${r.shell})`);
        check(r.over <= 0, `${c.name}: no horizontal overflow (${r.over})`);
        check(r.topTabStops === 2, `${c.name}: Top result keeps 2 keyboard Tab stops without duplicating link (${r.topTabStops})`);
        check(r.noteTexts.some((t) => /your email or website/.test(t) && !/upstream|\(Settings\)/i.test(t)), `${c.name}: upstream contact note without leading "the" translates cleanly (${r.noteTexts.join(' | ')})`);
        check(r.sallsongsGap != null && r.sallsongsGap >= 11, `${c.name}: "See all N songs" sits >= 12 px below song list (${r.sallsongsGap} px)`);

        if (c.phone) {
          check(r.facetsRowGap >= 8 && r.facetRowGap >= 8, `${c.name}: phone facet row gaps >= 8 px (facets ${r.facetsRowGap}, group ${r.facetRowGap})`);
          check(!r.badChips.length, `${c.name}: wrapped facet chips do not steal neighbor taps (${r.badChips.join(', ') || 'none'})`);
          if (c.mobile) check(!r.smallChips.length, `${c.name}: coarse-touch facet chips reach >= 44 px (${r.smallChips.join(', ') || 'all >= 44'})`);
          check(r.snotesGap >= 8, `${c.name}: phone source notes gap >= 8 px (${r.snotesGap})`);
          check(!r.badNoteBtns.length, `${c.name}: stacked source note buttons keep own taps (${r.badNoteBtns.join(', ') || 'none'})`);
          check(r.sallsongsH >= 44, `${c.name}: phone "See all N songs" >= 44 px tall (${r.sallsongsH} px)`);
          check(r.snoteRows.length >= 2 && r.snoteRows.every((x) => x.wrap === 'wrap' && x.hasMain), `${c.name}: phone source notes wrap cleanly (${JSON.stringify(r.snoteRows)})`);
          if (c.zoom) {
            check(!!r.topLayout && r.topLayout.artB <= r.topLayout.growT + 1 && r.topLayout.growB <= r.topLayout.playT + 1 && r.topLayout.growW >= r.topLayout.cardW - 40,
              `${c.name}: enlarged text stacks Top result cover above title and Play (${JSON.stringify(r.topLayout)})`);
            check(r.snoteRows.every((x) => !x.bW || (x.mW >= x.nW - 8 && x.bT >= x.mB - 1)),
              `${c.name}: enlarged text wraps wide source note button below message (${JSON.stringify(r.snoteRows)})`);
          } else if (c.w >= 360) {
            check(!!r.topLayout && r.topLayout.growT < r.topLayout.artB && r.topLayout.growW >= 180,
              `${c.name}: standard-size Top result keeps cover beside title (${JSON.stringify(r.topLayout)})`);
            // (two words, so the note is one line in any font)
            const short = await page.evaluate(() => {
              const n = [...document.querySelectorAll('.snotes .snote')].find((x) => x.querySelector('button')); const t = n.querySelector('.snote-text'); const was = t.innerHTML;
              t.textContent = 'No answer';
              const [nr, br, mr, tr, all] = [n, n.querySelector('button'), n.querySelector('.snote-main'), t, n.closest('.snotes')].map((x) => x.getBoundingClientRect());
              t.innerHTML = was;
              return { oneLine: br.top < mr.bottom && br.width > 0, note: Math.round(nr.width), all: Math.round(all.width), gap: Math.round(br.left - tr.right) };
            });
            check(short.oneLine && short.note < short.all - 10 && short.gap <= 24, `${c.name}: one-line source note keeps its button beside the message (${JSON.stringify(short)})`);
          }

          // Tapping the bottom edge of row-1 facet chip activates that chip, not row-2 below it
          const firstChip = page.locator('#sfacets [data-facet="kind:song"]');
          const box = await firstChip.boundingBox();
          if (c.mobile) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 1);
          else await page.mouse.click(box.x + box.width / 2, box.y + box.height - 1);
          await page.waitForTimeout(150);
          const pressed = await page.locator('#sfacets [data-facet="kind:song"]').getAttribute('aria-pressed');
          check(pressed === 'true', `${c.name}: tapping bottom edge of "Songs 9" toggles Songs facet (aria-pressed=${pressed})`);
          // Toggle back off
          if (c.mobile) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await page.waitForTimeout(150);
        } else {
          check(r.sallsongsH < 44, `${c.name}: desktop "See all N songs" stays compact (${r.sallsongsH} px)`);
        }

        // Ctrl-click on Top result card body does not navigate
        await page.locator('#stop .toprow .art').click({ modifiers: ['Control'] });
        await page.waitForTimeout(100);
        check(new URL(page.url()).pathname === '/search', `${c.name}: Ctrl-click on Top result card background stays on /search`);

        // Clicking/tapping Top result cover art navigates to /song/lib-1
        const artBox = await page.locator('#stop .toprow .art').boundingBox();
        if (c.mobile) await page.touchscreen.tap(artBox.x + artBox.width / 2, artBox.y + artBox.height / 2);
        else await page.mouse.click(artBox.x + artBox.width / 2, artBox.y + artBox.height / 2);
        await page.waitForFunction(() => location.pathname === '/song/lib-1', null, { timeout: 5000 });
        check(new URL(page.url()).pathname === '/song/lib-1', `${c.name}: tapping Top result cover opens /song/lib-1`);

        // Go back and verify Play button on Top result still plays without navigating away
        await page.goBack();
        await page.waitForSelector('#stop .toprow [data-splaytop]');
        if (c.mobile) await page.locator('#stop .toprow [data-splaytop]').tap();
        else await page.locator('#stop .toprow [data-splaytop]').click();
        await page.waitForFunction(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').some((q) => q.title === 'Song 1'), null, { timeout: 5000 });
        check(new URL(page.url()).pathname === '/search', `${c.name}: tapping Play on Top result stays on /search`);
        const queued = await page.evaluate(() => JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((q) => q.title));
        check(queued.includes('Song 1'), `${c.name}: Top result Play queues Song 1 (${JSON.stringify(queued)})`);

        check(!state.errors.length, `${c.name}: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
    await zoomed.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
