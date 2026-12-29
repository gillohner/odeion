// Android's larger font size (the WebView's text zoom) on a phone: Songs' head and Collections'
// Smart collections head stay inside the screen, and the filter's placeholder shows whole.
// - Songs at 360 px / 200 %: the row of filter, Play all and + kept its widest size (360 px) inside a
//   332 px head, so + ran past the screen and the page scrolled sideways.
// - Collections at 360-412 px / 150-200 %: "New smart collection" stayed beside "Smart collections"
//   and ran past the screen (the page 470 px wide); it now goes under the title when there is no room.
//   (Only that head: Downloads' heads are left as they are.)
// - The filter on a phone says "Filter" (the heading above names the list); its name stays
//   "Filter songs" / "Filter albums" / "Filter artists", and a desktop's placeholder is unchanged.
// Real candidate assets, isolated responses: node tools/ui-text-zoom-fit.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'text-zoom-fit-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const many = (n) => Array.from({ length: n }, (_, i) => ({ ...fx.track, id: i + 1, title: `Song ${i + 1}` }));
const albums = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, title: `Album ${i + 1}`, artists: fx.artists, year: 2000 + i, track_count: 3 }));
const artists = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, name: `Artist ${i + 1}`, album_count: 1, track_count: 3 }));
// Android's font size as the app's WebView applies it (text zoom; as ui-phone-library-head.js)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
const pct = (k) => `${Math.round(k * 100)} %`;

// Nothing slides sideways: neither the page nor #main (which scrolls on its own) is wider than the
// screen, and the named controls lie inside #main's padding
const fit = (page, sels) => page.evaluate((sels) => {
  const m = document.querySelector('#main'); const cs = getComputedStyle(m);
  const left = parseFloat(cs.paddingLeft) - 0.5; const right = innerWidth - parseFloat(cs.paddingRight) + 0.5;
  const out = sels.map((s) => { const e = document.querySelector(s); if (!e) return `${s} missing`; const b = e.getBoundingClientRect(); return b.left >= left && b.right <= right ? null : `${s} ${b.left.toFixed(0)}..${b.right.toFixed(0)}`; }).filter(Boolean);
  return { ok: document.documentElement.scrollWidth <= innerWidth && m.scrollWidth <= m.clientWidth && !out.length, why: `page ${document.documentElement.scrollWidth}, main ${m.scrollWidth}/${m.clientWidth}${out.length ? `, out: ${out.join(', ')}` : ''}` };
}, sels);
// The filter's placeholder, its name, and whether the placeholder's words fit in the box
const filterText = (page) => page.evaluate(() => {
  const f = document.querySelector('#filter'); const cs = getComputedStyle(f);
  const c = document.createElement('canvas').getContext('2d'); c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const need = c.measureText(f.placeholder).width; const room = f.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  return { ph: f.placeholder, name: f.getAttribute('aria-label'), need, room, whole: need <= room };
});

async function songs(browser, width, k) {
  const at = `android-${width} at ${pct(k)}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: true, tracks: many(30) });
  try {
    await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await fx.go(page, '/tracks'); await page.waitForSelector('#tracklist > *'); await page.waitForSelector('#filter');
    if (k !== 1) await textZoom(page, k);
    await page.waitForTimeout(300);
    const fs = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#filter')).fontSize));
    check(Math.abs(fs - 14 * k) < 0.6, `${at} Songs: the text zoom applies (the filter's text ${fs} px)`);
    const f = await fit(page, ['#filter', '#shuffle', '#main .page-head [data-addmusic]']);
    check(f.ok, `${at} Songs: filter, Play all and + inside the screen, nothing scrolls sideways (${f.why})`);
    const t = await filterText(page);
    check(t.ph === 'Filter' && t.name === 'Filter songs', `${at} Songs: the filter shows "${t.ph}", named "${t.name}"`);
    check(t.whole, `${at} Songs: "${t.ph}" fits in the filter (${t.need.toFixed(0)} of ${t.room.toFixed(0)} px)`);
    await page.screenshot({ path: path.join(SHOTS, `songs-${at.replace(' at ', '-').replace(' %', 'pct')}.png`) });
    check(!state.errors.length, `${at} Songs: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

async function collections(browser, width, k) {
  const at = `android-${width} at ${pct(k)}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: true });
  try {
    await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await fx.go(page, '/playlists'); await page.waitForSelector('#smartnew');
    if (k !== 1) await textZoom(page, k);
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('#smartnew').scrollIntoView({ block: 'center', behavior: 'instant' }));
    const f = await fit(page, ['#smartnew']);
    check(f.ok, `${at} Collections: New smart collection inside the screen, nothing scrolls sideways (${f.why})`);
    const g = await page.evaluate(() => {
      const h = document.querySelector('#smartnew').closest('.section-head').querySelector('h3').getBoundingClientRect(); const b = document.querySelector('#smartnew').getBoundingClientRect();
      return { beside: b.top < h.bottom, titleLines: Math.round(h.height / parseFloat(getComputedStyle(document.querySelector('#smartnew').closest('.section-head').querySelector('h3')).lineHeight)), h: b.height };
    });
    // With room (100 %) the button stays on the title's row; without, it goes under a one-line title
    // With room (100 %, or 360 px at 130 %, or 412 px up to 150 %) the button stays on the title's row;
    // without, it goes under the title, which keeps one line
    if (k === 1 || (width <= 360 && k <= 1.3) || (width >= 412 && k <= 1.5)) check(g.beside && g.titleLines === 1, `${at} Collections: New smart collection stays beside a one-line Smart collections`);
    else check(!g.beside && g.titleLines === 1, `${at} Collections: New smart collection goes under a one-line Smart collections (beside: ${g.beside}, ${g.titleLines} lines)`);
    check(g.h >= 40, `${at} Collections: New smart collection is still a 40 px tap (${g.h.toFixed(0)} px)`);
    await page.screenshot({ path: path.join(SHOTS, `collections-${at.replace(' at ', '-').replace(' %', 'pct')}.png`) });
    check(!state.errors.length, `${at} Collections: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

async function suggestions(browser, width, k, kind = 'playlist') {
  const at = `android-${width} at ${pct(k)} ${kind === 'smart' ? 'Smart' : 'Collection'} suggestions`;
  const colSummary = { ...fx.summary, id: 'c1', name: 'Evening Set', items: 1, covers: ['/v1/library/albums/7/cover'] };
  const sugs = {
    items: [{
      uri: fx.SONG2,
      title: 'A Very Long Suggested Song Title For Narrow Phone Screens',
      artist: 'Sefa, Dr. Peacock',
      duration_ms: 205000,
      track_id: 2,
      plays_from: { service: 'library', label: 'Your library' },
      reason: 'Same artist and late-night ambient mood',
    }],
    total: 2,
    offset: 0,
    has_more: true,
    next_offset: 1,
  };
  const { page, context, state } = await fx.create(browser, width, {
    mobile: true,
    tracks: [fx.track, fx.track2],
    collections: [colSummary],
    fixtures: {
      '/playlists/c1': { body: { summary: colSummary, playlist: { ...colSummary, items: [{ uri: fx.SONG }] }, tracks: [fx.track], entries: [{ kind: 'track', uri: fx.SONG }], local_tracks: [] } },
      '/playlists/c1/play-from': { body: fx.pf },
      '/playlists/c1/suggestions': { body: sugs },
      '/smart': { body: [{ id: 's1', name: 'Night Ambient Mix', reach: 'me', tags: ['ambient'], rules: [], matches: 'all', sort: 'random', limit: 50 }] },
      '/smart/s1/tracks': { body: { playlist: { id: 's1', name: 'Night Ambient Mix' }, items: [{ uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', label: 'Your library' } }] } },
      '/smart/s1/suggestions': { body: sugs },
    },
  });
  try {
    await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    const boxSel = kind === 'smart' ? '#smsuggest' : '#plsuggest';
    await fx.go(page, kind === 'smart' ? '/smart/s1' : '/playlist/c1');
    await page.waitForSelector(`${boxSel} .suggest-list .srow`, { timeout: 10000 });
    await page.waitForSelector(`${boxSel} #sgsothers`, { timeout: 10000 });
    if (k !== 1) await textZoom(page, k);
    await page.waitForTimeout(300);
    await page.evaluate((sel) => document.querySelector(`${sel} #sgsothers`).scrollIntoView({ block: 'center', behavior: 'instant' }), boxSel);
    const f = await fit(page, [`${boxSel} #sgsothers`, `${boxSel} .suggest-list .srow`]);
    check(f.ok, `${at}: Show others and row fit inside the screen (${f.why})`);
    const m = await page.evaluate((sel) => {
      const box = document.querySelector(sel);
      const h = box.querySelector('.section-head h3');
      const sgs = box.querySelector('#sgsothers');
      const list = box.querySelector('.suggest-list');
      const row = list.querySelector('.srow');
      const grow = row.querySelector('.grow');
      const acts = row.querySelector('.sg-actions');
      const add = row.querySelector('.sg-add');
      const no = row.querySelector('.sg-no');
      const more = row.querySelector('[data-smore]');
      const hr = h.getBoundingClientRect();
      const sr = sgs.getBoundingClientRect();
      const lr = list.getBoundingClientRect();
      const gr = grow.getBoundingClientRect();
      const ar = acts.getBoundingClientRect();
      const addr = add.getBoundingClientRect();
      const nr = no.getBoundingClientRect();
      const mr = more.getBoundingClientRect();
      const csNo = getComputedStyle(no, '::before');
      const csAdd = getComputedStyle(add, '::before');
      const csSgs = getComputedStyle(sgs, '::before');
      const gapHit = document.elementFromPoint((addr.right + nr.left) / 2, (addr.top + addr.bottom) / 2);
      return {
        beside: sr.top < hr.bottom - 1,
        sgsHeight: sr.height,
        sgsClipped: sgs.scrollWidth > sgs.clientWidth + 4,
        sgsSw: sgs.scrollWidth,
        sgsCw: sgs.clientWidth,
        listW: lr.width,
        growW: gr.width,
        wrapped: ar.top >= gr.bottom - 2,
        gapAddNo: nr.left - addr.right,
        gapNoMore: mr.left - nr.right,
        rowOverlap: ar.right > mr.left + 0.5 || mr.top < gr.bottom - 2 && ar.top >= gr.bottom - 2,
        noHasBefore: csNo.content !== 'none' && csNo.content !== '',
        addHasBefore: csAdd.content !== 'none' && csAdd.content !== '',
        sgsHasBefore: csSgs.content !== 'none' && csSgs.content !== '',
        gapClear: !!gapHit && !add.contains(gapHit) && !no.contains(gapHit),
        addH: addr.height,
        noH: nr.height,
        moreH: mr.height,
      };
    }, boxSel);
    check(!m.sgsClipped, `${at}: Show others label fits inside its button (scroll=${m.sgsSw}, client=${m.sgsCw})`);
    check(m.sgsHeight >= 44, `${at}: Show others is >= 44 px tall (${m.sgsHeight.toFixed(1)} px)`);
    if (k === 1 && width >= 360) check(m.beside, `${at}: Show others stays beside Suggested songs`);
    if (k >= 2 && width <= 360) check(!m.beside, `${at}: Show others wraps below Suggested songs at ${pct(k)}`);
    const shouldWrap = width < 360 || k >= 1.3;
    if (shouldWrap) {
      check(m.wrapped && m.growW >= m.listW - 24, `${at}: actions wrap below song title so title gets full width (${m.growW.toFixed(0)}/${m.listW.toFixed(0)} px)`);
    } else {
      check(!m.wrapped, `${at}: row stays compact on one line at 100%`);
    }
    check(m.gapAddNo >= 3.5 && m.gapNoMore >= 5.5 && !m.rowOverlap && !m.noHasBefore && !m.addHasBefore && !m.sgsHasBefore && m.gapClear, `${at}: row buttons stay separated without ::before overlap (add-no=${m.gapAddNo.toFixed(1)}, no-more=${m.gapNoMore.toFixed(1)}, addBefore=${m.addHasBefore}, noBefore=${m.noHasBefore}, sgsBefore=${m.sgsHasBefore}, gapClear=${m.gapClear})`);
    check(m.addH >= 44 && m.noH >= 44 && m.moreH >= 44, `${at}: row buttons >= 44 px (${m.addH.toFixed(0)}, ${m.noH.toFixed(0)}, ${m.moreH.toFixed(0)})`);
    await page.screenshot({ path: path.join(SHOTS, `suggestions-${kind}-${width}-${Math.round(k * 100)}pct.png`) });
    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const width of [360, 412]) for (const k of [1, 1.3, 1.5, 2]) {
      await songs(browser, width, k);
      await collections(browser, width, k);
      await suggestions(browser, width, k, 'playlist');
    }
    await suggestions(browser, 320, 2, 'playlist');
    await suggestions(browser, 360, 2, 'smart');

    // Albums and Artists say "Filter" on a phone too, named for their list
    for (const [route, name, opts] of [['/albums', 'Filter albums', { fixtures: { '/library/albums': { body: albums } } }], ['/artists', 'Filter artists', { fixtures: { '/library/artists': { body: artists } } }]]) {
      const { page, context } = await fx.create(browser, 360, { mobile: true, ...opts });
      try {
        await fx.go(page, route); await page.waitForSelector('#filter'); await page.waitForTimeout(200);
        const t = await filterText(page);
        check(t.ph === 'Filter' && t.name === name, `browser-360 ${route}: the filter shows "${t.ph}", named "${t.name}"`);
      } finally { await context.close(); }
    }
    // A desktop keeps the list's name in the box
    {
      const { page, context } = await fx.create(browser, 1280, { tracks: many(30) });
      try {
        await fx.go(page, '/tracks'); await page.waitForSelector('#filter'); await page.waitForTimeout(200);
        const t = await filterText(page);
        check(t.ph === 'Filter songs' && t.name === 'Filter songs', `desktop-1280 Songs: the filter still shows "${t.ph}"`);
      } finally { await context.close(); }
    }
    // A window resized across 600 px (a tablet turned, a split screen) switches the placeholder with
    // the layout, without a redraw: what was typed and the focus stay
    for (const [route, name, opts, from, to] of [['/tracks', 'Filter songs', { tracks: many(30) }, 1280, 360], ['/albums', 'Filter albums', { fixtures: { '/library/albums': { body: albums } } }, 412, 768]]) {
      const { page, context } = await fx.create(browser, from, opts);
      try {
        await fx.go(page, route); await page.waitForSelector('#filter'); await page.waitForTimeout(200);
        await page.locator('#filter').fill('1'); await page.waitForTimeout(400);
        const before = await page.locator('#filter').elementHandle();
        const atFrom = await filterText(page);
        const wide = (w) => w >= 600;
        check(atFrom.ph === (wide(from) ? name : 'Filter'), `${from} → ${to} ${route}: at ${from} px the filter shows "${atFrom.ph}"`);
        await page.setViewportSize({ width: to, height: 800 }); await page.waitForTimeout(300);
        const shell = await page.evaluate(() => document.documentElement.dataset.shell);
        const t = await filterText(page);
        check((shell === 'phone') === !wide(to), `${from} → ${to} ${route}: the layout switched (${shell})`);
        check(t.ph === (wide(to) ? name : 'Filter') && t.name === name, `${from} → ${to} ${route}: at ${to} px the filter shows "${t.ph}", named "${t.name}"`);
        const same = await page.evaluate((el) => el.isConnected && document.activeElement === el && el.value === '1', before);
        check(same, `${from} → ${to} ${route}: the same box keeps its focus and "1"`);
        await page.setViewportSize({ width: from, height: 800 }); await page.waitForTimeout(300);
        const back = await filterText(page);
        check(back.ph === atFrom.ph, `${from} → ${to} → ${from} ${route}: back at ${from} px it shows "${back.ph}" again`);
        check(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), `${from} → ${to} → ${from} ${route}: no sideways scroll`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
