// A song row with only its title line (an album's songs): the track number and the length sit on
// the title's baseline. They are 12 px words beside the 14 px title, each centred in the row on its
// own, so they sat 1.5 px above the title's line. At 360 and 412 px (also in the Android app, and
// at 360 px with Android's font size at 130 %, which the app's WebView applies as text zoom) and
// 1280 px:
//   * on an album page, each row's number and length share the title's baseline (within 0.5 px),
//     and are still the small words (12 px, times the text zoom);
//   * the fix doesn't make a row taller (the number and length are no taller than the title's box,
//     a row stays 61 px at the normal font size);
//   * a row with a second line (an artist's songs: title, then artists and album) keeps its length
//     centred on both lines, as before;
//   * no sideways scroll, no stray words, no page errors.
// Real candidate assets, isolated responses: node tools/ui-row-baseline.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'row-baseline-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const titles = ['Night Record', 'Tears Of Time', 'A Very Long Song Title That Goes On And On Past The Edge', 'Journey Through Time'];
const tracks = titles.map((title, i) => ({ ...fx.track, id: i + 1, title, track_no: i + 1, album: { id: 7, title: 'Journey', year: 2019 }, duration_ms: 180000 + i * 61000 }));
const fixtures = Object.fromEntries(tracks.map((t) => [`/library/tracks/${t.id}`, { body: t }]));

// Each shown row's baselines: the title's, the number's and the length's (a zero-size inline-block
// put at the end of the words sits on their baseline), and the boxes' heights and middles.
const read = (page) => page.evaluate(() => [...document.querySelectorAll('#main .srow')].filter((r) => r.getClientRects().length).map((r) => {
  const base = (el) => { const s = document.createElement('span'); s.style.cssText = 'display:inline-block;width:0;height:0'; el.appendChild(s); const y = s.getBoundingClientRect().bottom; s.remove(); return y; };
  const title = r.querySelector(':scope > .grow > .name .lnk') || r.querySelector(':scope > .grow > .name');
  const grow = r.querySelector(':scope > .grow').getBoundingClientRect();
  const part = (el) => {
    if (!el || !el.getClientRects().length || !el.textContent.trim()) return null;
    const b = el.getBoundingClientRect();
    return { base: base(el), h: b.height, mid: b.top + b.height / 2, fs: getComputedStyle(el).fontSize };
  };
  return { title: title.textContent, base: base(title), titleH: title.closest('.name').getBoundingClientRect().height, growMid: grow.top + grow.height / 2, two: !!r.querySelector(':scope > .grow > .sub'), num: part(r.querySelector(':scope > .num')), len: part(r.querySelector(':scope > .muted.small:not(.num)')), rowH: r.getBoundingClientRect().height };
}));

// Android's font size as the app's WebView applies it: text zoom (every font grows by k, em lengths
// stay); text-size-adjust takes the same path in Chromium (as tools/ui-phone-item-hero-row.js)
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

(async () => {
  const plain = await chromium.launch();
  const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
  const cases = [[360, 640, false, 1], [360, 640, true, 1], [360, 640, true, 1.3], [412, 732, false, 1], [412, 732, true, 1], [1280, 900, false, 1]];
  for (const [w, h, android, k] of cases) {
    const at = `${w}${android ? ' android' : ''}${k !== 1 ? ` text zoom ${Math.round(k * 100)} %` : ''}`;
    const { context, page, state } = await fx.create(k !== 1 ? zoomed : plain, w, { mobile: w < 600, tracks, fixtures });
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await page.setViewportSize({ width: w, height: h });

    // An album's songs: one line each
    await fx.go(page, '/album/lib-7');
    if (k !== 1) {
      await textZoom(page, k);
      const grown = await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
      check(Math.abs(grown - 14 * k) < 0.2, `${at}: the text zoom applies (body ${grown} px)`);
    }
    await page.locator('#main .srow').nth(titles.length - 1).waitFor();
    await page.evaluate(() => document.fonts.ready);
    let rows = await read(page);
    check(rows.length === titles.length && rows.every((r) => !r.two), `${at}: album: ${titles.length} one-line song rows (${rows.length})`);
    const off = (a, b) => (a ? Math.abs(a.base - b).toFixed(2) : 'none');
    check(rows.every((r) => r.num && Math.abs(r.num.base - r.base) <= 0.5), `${at}: album: each track number sits on its title's baseline (${rows.map((r) => off(r.num, r.base)).join(', ')} px off)`);
    check(rows.every((r) => r.len && Math.abs(r.len.base - r.base) <= 0.5), `${at}: album: each length sits on its title's baseline (${rows.map((r) => off(r.len, r.base)).join(', ')} px off)`);
    check(rows.every((r) => r.num && r.len && Math.abs(parseFloat(r.num.fs) - 12 * k) < 0.2 && Math.abs(parseFloat(r.len.fs) - 12 * k) < 0.2), `${at}: album: number and length stay the small words (${rows[0]?.num?.fs}, ${rows[0]?.len?.fs})`);
    check(rows.every((r) => r.num && r.len && r.num.h <= r.titleH + 0.5 && r.len.h <= r.titleH + 0.5), `${at}: album: number and length are no taller than the title's line (${rows[0]?.num?.h.toFixed(1)}/${rows[0]?.len?.h.toFixed(1)} vs ${rows[0]?.titleH.toFixed(1)} px)`);
    if (k === 1) check(rows.every((r) => r.rowH <= 61.5), `${at}: album: rows keep their height (${[...new Set(rows.map((r) => r.rowH.toFixed(1)))].join(', ')} px)`);
    await page.screenshot({ path: path.join(SHOTS, `album-${at.replace(/\W+/g, '-')}.png`) });
    try { await fx.cleanCopy(page); check(true, `${at}: album: clean copy, no sideways scroll`); } catch (e) { check(false, `${at}: album: ${e.message}`); }

    // An artist's songs: title, then artists and album; the length stays centred on both lines
    await fx.go(page, '/artist/lib-11');
    if (k !== 1) await textZoom(page, k);
    await page.locator('#main .srow').first().waitFor();
    rows = (await read(page)).filter((r) => r.two);
    check(rows.length > 0 && rows.every((r) => r.len && Math.abs(r.len.mid - r.growMid) <= 1), `${at}: artist: a two-line row's length is centred on both lines (${rows.map((r) => (r.len ? Math.abs(r.len.mid - r.growMid).toFixed(1) : 'none')).join(', ')} px off)`);
    await page.screenshot({ path: path.join(SHOTS, `artist-${at.replace(/\W+/g, '-')}.png`) });
    check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
    await context.close();
  }
  await plain.close();
  await zoomed.close();
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
