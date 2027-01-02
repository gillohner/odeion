// Search on phones (< 600 px or Layout -> Phone): when Songs is the first result section,
// Select's -12 px upward reach must stay clear of source notes ("Add it" / "Try again"),
// "Search couldn't finish", and open Filters chips (including their -4 px touch reach),
// without pushing source notes more than 16 px above the Songs heading.
// Real candidate assets, isolated responses; no node or network required:
//   node tools/ui-phone-search-select-gap.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-search-select-gap-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++;
  else failed++;
};

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const songs = Array.from({ length: 4 }, (_, i) => ({
  id: i + 1,
  title: `Quiet Song ${i + 1}`,
  track_no: i + 1,
  artists: [{ id: 10 + i, name: `Artist ${i + 1}` }],
  album: { id: 20 + i, title: `Album ${i + 1}`, year: 2020 + (i % 2) * 10 },
  duration_ms: 195000,
  canonical_uri: `https://musicbrainz.org/recording/00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  file: { container: 'flac', format: { kind: 'pcm', bits: 16, rate_hz: 44100, channels: 2 } },
}));

const libraryHitBody = JSON.stringify({
  source: 'library',
  status: 'ok',
  hits: songs.map((t, i) => ({
    kind: 'song',
    id: `lib-${t.id}`,
    title: t.title,
    subtitle: t.artists[0].name,
    year: t.album.year,
    quality: i % 2 ? 'lossless' : 'hi_res',
    keys: [`k-${t.id}`],
    track_id: t.id,
    tagged: 'you',
  })),
  counts: [['song', 4]],
});

const measure = (page) => page.evaluate(() => {
  const rect = (el) => {
    if (!el || !el.getClientRects().length || el.closest('[hidden]')) return null;
    const r = el.getBoundingClientRect();
    return {
      top: Math.round(r.top * 10) / 10,
      bottom: Math.round(r.bottom * 10) / 10,
      left: Math.round(r.left * 10) / 10,
      right: Math.round(r.right * 10) / 10,
      width: Math.round(r.width * 10) / 10,
      height: Math.round(r.height * 10) / 10,
    };
  };
  const reachBottom = (el) => {
    if (!el || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect();
    const ps = getComputedStyle(el, '::before');
    if (ps.content !== 'none' && ps.position === 'absolute') {
      const b = parseFloat(ps.bottom);
      const cs = getComputedStyle(el);
      if (!Number.isNaN(b)) return Math.round((r.bottom - parseFloat(cs.borderBottomWidth) - b) * 10) / 10;
    }
    return Math.round(r.bottom * 10) / 10;
  };
  const sel = document.querySelector('[data-skind="song"] [data-selstart]:not(.selone)');
  const sec = document.querySelector('#scontent > [data-skind="song"]');
  const notes = document.querySelector('#scontent > .snotes:not(#sfailure)');
  const failure = document.querySelector('#scontent > #sfailure');
  const noteBtn = [...document.querySelectorAll('#scontent > .snotes button')].filter((b) => b.getClientRects().length).pop() || null;
  const noteBtnRect = rect(noteBtn);
  let noteBtnEdgeHits = [];
  if (noteBtn && noteBtnRect) {
    const r = Math.ceil(noteBtnRect.height / 2);
    const flatRight = Math.max(noteBtnRect.left + noteBtnRect.width / 2, noteBtnRect.right - r);
    const flatLeft = Math.min(noteBtnRect.left + noteBtnRect.width / 2, noteBtnRect.left + r);
    noteBtnEdgeHits = [
      [flatLeft, noteBtnRect.bottom - 2],
      [noteBtnRect.left + noteBtnRect.width / 2, noteBtnRect.bottom - 1],
      [flatRight, noteBtnRect.bottom - 2],
    ].map(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      return el ? (el.closest('button')?.textContent || el.tagName).trim() : null;
    });
  }
  const facets = document.querySelector('#sfacets:not([hidden])');
  const facetChips = facets ? [...facets.querySelectorAll('[data-facet]')].filter((c) => c.getClientRects().length) : [];
  const lastRowMaxBottom = facetChips.length ? Math.max(...facetChips.map((c) => c.getBoundingClientRect().bottom)) : null;
  const bottomChips = lastRowMaxBottom != null ? facetChips.filter((c) => Math.abs(c.getBoundingClientRect().bottom - lastRowMaxBottom) < 2) : [];
  const chipMaxReachBottom = bottomChips.length ? Math.max(...bottomChips.map((c) => reachBottom(c))) : null;
  const chipReachHits = bottomChips.map((c) => {
    const r = c.getBoundingClientRect();
    const rb = reachBottom(c);
    const y = Math.min(rb - 1, r.bottom + 2);
    const el = document.elementFromPoint(r.left + r.width / 2, y);
    return {
      chip: c.dataset.facet,
      got: el ? (el.closest('[data-facet]')?.dataset.facet || el.closest('button')?.textContent?.trim() || el.tagName) : null,
    };
  });
  return {
    shell: document.documentElement.dataset.shell || '',
    over: document.documentElement.scrollWidth - innerWidth,
    sel: rect(sel),
    sec: rect(sec),
    notes: rect(notes),
    failure: rect(failure),
    noteBtn: noteBtnRect ? { ...noteBtnRect, text: noteBtn.textContent.trim(), contact: noteBtn.hasAttribute('data-scontact') } : null,
    noteBtnEdgeHits,
    facetsBox: rect(facets),
    chipMaxBottom: lastRowMaxBottom != null ? Math.round(lastRowMaxBottom * 10) / 10 : null,
    chipMaxReachBottom,
    chipReachHits,
    sbarReachBottom: (() => {
      const btns = [...document.querySelectorAll('#sbar .chip')].filter((c) => c.getClientRects().length);
      return btns.length ? Math.max(...btns.map((b) => reachBottom(b))) : null;
    })(),
    sbarFilterHit: (() => {
      const fb = document.querySelector('#sbar > [data-sfilters]');
      if (!fb || !fb.getClientRects().length) return null;
      const r = fb.getBoundingClientRect();
      const rb = reachBottom(fb);
      const y = Math.min(rb - 1, r.bottom + 2);
      const el = document.elementFromPoint(r.left + r.width / 2, y);
      return el ? (el.closest('button')?.textContent?.trim() || el.tagName) : null;
    })(),
  };
});

async function runNotesCase(browser, { name, w, zoom = 1, mobile = true, layoutPhone = false, withFailure = false, streamWait = false, onlyPubky = false }) {
  const run = await fx.create(browser, w, { mobile, touch: mobile, tracks: songs });
  if (mobile) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.2.4' }; });
  if (layoutPhone) await run.context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
  if (streamWait) {
    await run.context.addInitScript(() => {
      const real = window.fetch;
      window.fetch = async (input, init) => {
        const r = await real(input, init);
        if (!String((input && input.url) || input).includes('/v1/search?')) return r;
        const text = await r.text();
        const enc = new TextEncoder();
        const held = new Promise((res) => { window.pmReleaseSearch = res; });
        const body = new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode(text));
            await held;
            c.close();
          },
        });
        return new Response(body, { status: r.status, headers: r.headers });
      };
    });
  }
  await run.context.route('**/v1/search?*', (route) => {
    const lines = [libraryHitBody];
    if (!withFailure) {
      lines.push(JSON.stringify({ source: 'pubky', status: 'error', error: 'Upstream contact (Settings) needed', hits: [] }));
      if (!onlyPubky) lines.push(JSON.stringify({ source: 'tidal', status: 'error', error: 'TIDAL timed out', hits: [] }));
    }
    return route.fulfill({
      status: 200,
      headers: { 'x-pm-sources': withFailure ? 'library,tidal' : onlyPubky ? 'library,pubky' : 'library,pubky,tidal', 'content-type': 'application/x-ndjson' },
      body: lines.join('\n') + '\n',
    });
  });
  const { page, state } = run;
  try {
    await fx.go(page, '/search?q=%23ambient');
    if (zoom > 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    await page.waitForSelector('[data-skind="song"] [data-selstart]:not(.selone)', { timeout: 10000 });
    if (streamWait) await page.evaluate(() => window.pmReleaseSearch && window.pmReleaseSearch());
    await page.waitForSelector(withFailure ? '#sfailure' : '#scontent > .snotes:not(#sfailure)', { timeout: 10000 });
    await page.waitForTimeout(150);
    const m = await measure(page);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    const above = withFailure ? m.failure : m.notes;
    check(m.shell === 'phone', `${name}: phone shell (${m.shell})`);
    check(m.over <= 0, `${name}: no horizontal overflow (${m.over})`);
    check(!!m.sel && !!above && !!m.sec, `${name}: Select and ${withFailure ? '#sfailure' : '.snotes'} rendered`);
    if (m.sel && above && m.sec) {
      const selGap = Math.round((m.sel.top - above.bottom) * 10) / 10;
      const headGap = Math.round((m.sec.top - above.bottom) * 10) / 10;
      check(selGap >= 3, `${name}: Select stays clear below ${withFailure ? '#sfailure' : '.snotes'} (gap=${selGap} px)`);
      check(headGap >= 8 && headGap <= 16, `${name}: Songs heading stays 8-16 px below ${withFailure ? '#sfailure' : '.snotes'} (gap=${headGap} px)`);
    }
    if (m.noteBtn) {
      const btnGap = Math.round((m.sel.top - m.noteBtn.bottom) * 10) / 10;
      check(btnGap >= 3, `${name}: Select stays clear below "${m.noteBtn.text}" (gap=${btnGap} px)`);
      check(m.noteBtnEdgeHits.length === 3 && m.noteBtnEdgeHits.every((h) => h === m.noteBtn.text), `${name}: bottom edge of "${m.noteBtn.text}" hits itself, not Select (got ${JSON.stringify(m.noteBtnEdgeHits)})`);
      if (mobile && w <= 360 && zoom === 1 && !withFailure) {
        // Real touch tap on the flat bottom-right pill edge must hit the note button, never Select
        const tx = Math.max(m.noteBtn.left + m.noteBtn.width / 2, m.noteBtn.right - Math.ceil(m.noteBtn.height / 2));
        const ty = m.noteBtn.bottom - 2;
        await page.touchscreen.tap(tx, ty);
        await page.waitForTimeout(150);
        if (m.noteBtn.contact) {
          await page.waitForFunction(() => location.pathname !== '/search', null, { timeout: 3000 }).catch(() => {});
          const leftSearch = new URL(page.url()).pathname !== '/search';
          const sel = page.locator('[data-skind="song"] [data-selstart]');
          const selPressed = (await sel.count()) ? await sel.getAttribute('aria-pressed') : 'gone';
          check(leftSearch && selPressed !== 'true', `${name}: tapping bottom-right edge of "${m.noteBtn.text}" opens Settings instead of Select (url=${page.url()}, sel=${selPressed})`);
        } else {
          const selPressed = await page.locator('[data-skind="song"] [data-selstart]').getAttribute('aria-pressed');
          check(selPressed === 'false', `${name}: tapping bottom edge of "${m.noteBtn.text}" does not activate Select (aria-pressed=${selPressed})`);
        }
      }
    }
    check(!state.errors.length, `${name}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await run.context.close();
  }
}

async function runFacetsOnlyCase(browser, { name, w, zoom = 1, mobile = true }) {
  const run = await fx.create(browser, w, { mobile, touch: mobile, tracks: songs });
  if (mobile) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.2.4' }; });
  await run.context.route('**/v1/search?*', (route) => route.fulfill({
    status: 200,
    headers: { 'x-pm-sources': 'library', 'content-type': 'application/x-ndjson' },
    body: libraryHitBody + '\n',
  }));
  const { page, state } = run;
  try {
    await fx.go(page, '/search?q=%23ambient');
    if (zoom > 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    await page.waitForSelector('[data-sfilters]', { timeout: 10000 });
    await page.click('[data-sfilters]');
    await page.waitForSelector('#sfacets:not([hidden]) [data-facet]', { timeout: 10000 });
    await page.waitForTimeout(150);
    const m = await measure(page);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    check(m.shell === 'phone', `${name}: phone shell (${m.shell})`);
    check(m.over <= 0, `${name}: no horizontal overflow (${m.over})`);
    check(!!m.sel && m.chipMaxReachBottom != null, `${name}: open #sfacets and Select rendered`);
    if (m.sel && m.chipMaxReachBottom != null) {
      const reachGap = Math.round((m.sel.top - m.chipMaxReachBottom) * 10) / 10;
      check(reachGap >= 3, `${name}: Select stays clear below facet chip touch reach (gap=${reachGap} px, chipBot=${m.chipMaxBottom}, reachBot=${m.chipMaxReachBottom}, selTop=${m.sel.top})`);
    }
    check(m.chipReachHits.every((x) => x.got === x.chip), `${name}: bottom touch reach of facet chips hits the chip, not Select (${JSON.stringify(m.chipReachHits)})`);
    check(!state.errors.length, `${name}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await run.context.close();
  }
}

async function runBareCase(browser, { name, w, zoom = 1 }) {
  const run = await fx.create(browser, w, { mobile: true, touch: true, tracks: songs });
  await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.2.4' }; });
  await run.context.route('**/v1/search?*', (route) => route.fulfill({
    status: 200,
    headers: { 'x-pm-sources': 'library', 'content-type': 'application/x-ndjson' },
    body: libraryHitBody + '\n',
  }));
  const { page, state } = run;
  try {
    await fx.go(page, '/search?q=%23ambient');
    if (zoom > 1) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(zoom * 100)}%; text-size-adjust: ${Math.round(zoom * 100)}%; }` });
    await page.waitForSelector('[data-skind="song"] [data-selstart]:not(.selone)', { timeout: 10000 });
    await page.waitForTimeout(150);
    const m = await measure(page);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    check(m.shell === 'phone', `${name}: phone shell (${m.shell})`);
    check(m.over <= 0, `${name}: no horizontal overflow (${m.over})`);
    check(!!m.sel && m.sbarReachBottom != null, `${name}: source bar and Select rendered`);
    if (m.sel && m.sbarReachBottom != null) {
      const gap = Math.round((m.sel.top - m.sbarReachBottom) * 10) / 10;
      check(gap >= 3, `${name}: Select stays clear below source bar touch reach (gap=${gap} px, sbarReach=${m.sbarReachBottom}, selTop=${m.sel.top})`);
    }
    if (m.sbarFilterHit != null) {
      check(/^Filters/.test(m.sbarFilterHit), `${name}: bottom touch reach of Filters button hits Filters, not Select (got ${JSON.stringify(m.sbarFilterHit)})`);
    }
    check(!state.errors.length, `${name}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await run.context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  const zoomed = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await runNotesCase(browser, { name: 'notes-320', w: 320 });
    await runNotesCase(browser, { name: 'notes-360', w: 360 });
    await runNotesCase(browser, { name: 'notes-addit-360', w: 360, onlyPubky: true });
    await runNotesCase(browser, { name: 'notes-412', w: 412 });
    await runNotesCase(zoomed, { name: 'notes-360-z130', w: 360, zoom: 1.3 });
    await runNotesCase(zoomed, { name: 'notes-360-z200', w: 360, zoom: 2 });
    await runNotesCase(browser, { name: 'notes-800-layout-phone', w: 800, mobile: false, layoutPhone: true });
    await runNotesCase(browser, { name: 'failure-360', w: 360, withFailure: true, streamWait: true });
    await runFacetsOnlyCase(browser, { name: 'facets-only-360', w: 360 });
    await runFacetsOnlyCase(zoomed, { name: 'facets-only-360-z200', w: 360, zoom: 2 });
    await runBareCase(browser, { name: 'bare-360', w: 360 });
    await runBareCase(zoomed, { name: 'bare-360-z200', w: 360, zoom: 2 });
  } finally {
    await browser.close();
    await zoomed.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
