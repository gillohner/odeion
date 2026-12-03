// Forced colours (Windows contrast themes, high contrast on a phone's browser): the chosen item of a row of
// choices (side menu, the phone's bottom bar, Library chips, Settings tabs, a menu's ticked line, Now
// playing's tabs, the copy dialog's picked album) is marked by a single line inside it, and that mark hid
// the keyboard ring when the chosen item had the focus; the side menu's, the bottom bar's and Now playing's
// rings were that same single line inside, so a focused item there looked chosen as well. The ring on these
// is now a double line inside: for each such item reached by Tab, chosen or not, the ring is a double line
// at least 4 px wide, and the chosen item without the focus keeps its single line. The chosen item's words
// are underlined too (the side menu showing only icons: a line under the chosen icon), with the focus or
// without, so a focused chosen item differs from a focused other one. At 360 and 412 px (a browser, and
// the Android app's stub), 1024 px (side menu of icons) and 1280 px (side menu with names), and as chosen
// with ☰ (1280 px icons only, 1024 px names): the chosen item has one mark (names: underlined, no line under
// its icon), drawn (its pixels change without it), and neither the marks nor the rings move any item or
// icon (each measured in normal colours, in forced colours, and with the chosen item focused). A menu's
// lines, Now playing's tabs and the copy dialog's rows, not reached on these pages, are checked on items with the page's classes.
// Real app assets, isolated API fixtures; no node or network.
//   node tools/ui-forced-focus-chosen.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'forced-focus-chosen-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KINDS = ['nav-item', 'bnav', 'chip', 'set-tab', 'pop-item', 'np-stab', 'cpitem', 'az'];
const albums = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, title: `Album ${i + 1}`, album_artist: `Band ${i + 1}`, year: 2000, tracks: 1 }));
const fixtures = { '/library/albums': { body: albums }, '/library/albums/formats': { body: [] },
  '/library/stats': { body: { tracks: 6, albums: 6, artists: 6, files: 6, missing_files: 0, total_duration_ms: 0 } } };

// Whether an item's chosen mark beside the ring shows: its words underlined where it shows words (the
// computed style says underline even when its words are hidden), or a line under its icon where it shows
// only the icon (the side menu up to 1100 px or collapsed). Put in the page before its own script.
const markInit = () => {
  window.__marked = (e) => {
    const s = getComputedStyle(e);
    const words = [...e.childNodes].some((n) => n.nodeType === 3 ? n.textContent.trim() : n.nodeType === 1 && !n.matches('svg') && n.textContent.trim() && n.getClientRects().length);
    if (words) return s.textDecorationLine.includes('underline');
    const ic = e.querySelector(':scope > .ic'); if (!ic) return false;
    const i = getComputedStyle(ic);
    return i.borderBottomStyle === 'solid' && parseFloat(i.borderBottomWidth) >= 2;
  };
};
// The focused element's ring, if it is one of the kinds
const focused = (kinds) => {
  const a = document.activeElement; const k = a && kinds.find((c) => a.classList.contains(c));
  if (!k) return null;
  const s = getComputedStyle(a);
  return { k, on: a.classList.contains('on'), style: s.outlineStyle, w: parseFloat(s.outlineWidth) || 0, off: parseFloat(s.outlineOffset) || 0,
    ul: window.__marked(a),
    name: (a.getAttribute('aria-label') || a.textContent || '').trim().slice(0, 20) };
};
const good = (r) => r.style === 'double' && r.w >= 4 && r.off <= -r.w;
// (and only the chosen one is underlined, with the focus or without: that tells a focused chosen item from a focused other one)
const told = (r) => r.ul === r.on;
// Every chosen item of the kinds that is shown and has no focus: its mark is the single line
const marks = (kinds) => [...document.querySelectorAll(kinds.map((c) => `.${c}.on`).join(','))]
  .filter((e) => e !== document.activeElement && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')
  .map((e) => { const s = getComputedStyle(e); return `${[...e.classList].join('.')} ${s.outlineStyle} ${s.outlineWidth}${window.__marked(e) ? ' underlined' : ''}`; });

// Where the shown items of the kinds and their icons are (left, top, width, height), by a key per item
const places = (kinds) => [...document.querySelectorAll(kinds.map((c) => `.${c}`).join(','))]
  .filter((e) => e.getClientRects().length && !e.closest('#fxkinds'))
  .flatMap((e, i) => [[`${[...e.classList].join('.')}#${i}`, e], [`${[...e.classList].join('.')}#${i} .ic`, e.querySelector(':scope > .ic')]])
  .filter(([, e]) => e && e.getClientRects().length)
  .map(([k, e]) => {
    // (an icon by its drawn glyph's box: the line under the chosen one is padding and border below it)
    const b = e.getBoundingClientRect(); const s = getComputedStyle(e); const px = (p) => parseFloat(s[p]) || 0;
    const h = e.matches('.ic') ? b.height - px('paddingTop') - px('paddingBottom') - px('borderTopWidth') - px('borderBottomWidth') : b.height;
    return [k, [b.left, b.top, b.width, h].map((v) => Math.round(v * 2) / 2)];
  });
const diff = (a, b) => { const m = new Map(b); const was = new Map(a);
  return [...a.filter(([k, v]) => !m.has(k) || m.get(k).some((x, j) => Math.abs(x - v[j]) > 0.5)).map(([k, v]) => `${k} ${v.join(' ')} -> ${(m.get(k) || ['gone']).join(' ')}`),
    ...b.filter(([k]) => !was.has(k)).map(([k]) => `${k} new`)]; };
// The places once two readings in a row agree (the page's lists may still be settling after a fixed wait)
const settled = async (page) => { let a = await page.evaluate(places, KINDS);
  for (let i = 0; i < 20; i++) { await sleep(100); const b = await page.evaluate(places, KINDS); if (!diff(a, b).length) return b; a = b; }
  return a; };

// Tab through the page (at most n stops); the rings of the kinds met, by kind and chosen-or-not
async function walk(page, n) {
  const met = {};
  for (let i = 0; i < n; i++) {
    await page.keyboard.press('Tab'); await sleep(20);
    const r = await page.evaluate(focused, KINDS);
    if (!r) continue;
    const key = `${r.k}${r.on ? '.on' : ''}`;
    if (!met[key]) met[key] = [];
    met[key].push(r);
  }
  return met;
}

(async () => {
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
  try {
    const runs = [[360, false, '/albums', ['bnav', 'bnav.on', 'chip', 'chip.on']], [360, true, '/albums', ['bnav', 'bnav.on', 'chip', 'chip.on']],
      [412, false, '/albums', ['bnav', 'bnav.on', 'chip', 'chip.on']], [360, false, '/settings', ['set-tab']],
      [1024, false, '/albums', ['nav-item', 'nav-item.on']], [1024, false, '/settings', ['nav-item', 'nav-item.on', 'set-tab', 'set-tab.on']],
      [1280, false, '/albums', ['nav-item', 'nav-item.on']],
      // (the side menu as chosen with ☰: icons only above 1100 px, names up to 1100 px)
      [1280, false, '/albums', ['nav-item', 'nav-item.on'], 'icons'], [1024, false, '/albums', ['nav-item', 'nav-item.on'], 'names']];
    for (const [width, android, url, want, side] of runs) {
      const at = `${width} ${android ? 'Android' : 'browser'} ${url}${side ? ` (side menu: ${side})` : ''}`;
      const { context, page } = await fx.create(browser, width, { mobile: width < 600, fixtures });
      try {
        await context.addInitScript(markInit);
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (side) await context.addInitScript((m) => { try { localStorage.setItem('pm.sidebar', m); } catch { /* none */ } }, side);
        await fx.go(page, url);
        await page.waitForSelector(width < 600 ? '.bnav.on' : '.nav-item.on', { timeout: 8000 }).catch(() => {});
        await sleep(500);
        if (side) {
          const shell = await page.evaluate(() => { const s = document.querySelector('.shell'); return { collapsed: s.classList.contains('collapsed'), expanded: s.classList.contains('expanded'), words: !!document.querySelector('.nav-item.on span')?.getClientRects().length }; });
          check(side === 'icons' ? shell.collapsed && !shell.words : shell.expanded && shell.words, `${at}: the side menu shows ${side === 'icons' ? 'only its icons' : 'its names'} (${JSON.stringify(shell)})`);
        }
        // (where the items and their icons are in normal colours: the marks and rings must not move them)
        const before = await settled(page);
        await page.emulateMedia({ forcedColors: 'active' });
        await sleep(100);
        const moved = diff(before, await page.evaluate(places, KINDS));
        check(before.length && !moved.length, `${at}: in forced colours no item or icon moves (${before.length} measured${moved.length ? `; ${moved.join(', ')}` : ''})`);
        if (side) {
          // (one mark for the chosen item: with names its words are underlined and its icon has no line; with icons only, the line under the icon)
          const mk = await page.evaluate(() => { const e = document.querySelector('.nav-item.on'); const i = getComputedStyle(e.querySelector(':scope > .ic')); return { ul: getComputedStyle(e).textDecorationLine.includes('underline'), icLine: i.borderBottomStyle !== 'none' && parseFloat(i.borderBottomWidth) > 0 }; });
          check(side === 'names' ? mk.ul && !mk.icLine : mk.icLine, `${at}: the chosen item is marked ${side === 'names' ? 'by its underlined name only, no line under its icon' : 'by the line under its icon'} (${JSON.stringify(mk)})`);
        }
        if (width >= 1024) {
          // The chosen side-menu item's mark is drawn: its words' underline (names) or the line under its icon
          // (icons only) changes its pixels; checked by drawing it once without the mark
          const words = await page.evaluate(() => !!document.querySelector('.nav-item.on span')?.getClientRects().length);
          const clip = await page.evaluate(() => { const b = document.querySelector('.nav-item.on').getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height + 4 }; });
          const marked = await page.screenshot({ clip });
          await page.addStyleTag({ content: '.nav-item.on { text-decoration: none !important; } .nav-item.on .ic { border-bottom-color: transparent !important; }', }).then((h) => h.evaluate((e) => { e.id = 'fxnomark'; }));
          await sleep(60);
          const bare = await page.screenshot({ clip });
          await page.evaluate(() => document.getElementById('fxnomark')?.remove());
          await sleep(60);
          check(!marked.equals(bare), `${at}: the chosen side-menu item's ${words ? 'underline' : 'line under its icon'} is drawn (its pixels change without it)`);
          await page.screenshot({ path: path.join(SHOTS, `chosen-nav-mark-${width}${side ? `-${side}` : ''}.png`), clip: { ...clip, x: 0, width: Math.min(clip.x + clip.width + 20, width) } });
        }
        const met = await walk(page, 100);
        // (and the focus ring doesn't move them: the chosen item focused, then measured)
        // (measured against the page as the walk left it, with no focus: Tab may have scrolled a row)
        await page.evaluate(() => document.activeElement?.blur()); await sleep(60);
        const rest = await page.evaluate(places, KINDS);
        await page.keyboard.press('Shift');
        // (the first kind this run wants a chosen one of, else its first kind: 360 px Settings has no chosen tab)
        const kind = (want.find((k) => k.endsWith('.on')) || want[0]);
        const sel = `.${kind}`;
        const ring = await page.evaluate((s) => { const e = document.querySelector(s); if (!e) return null; e.focus({ preventScroll: true });
          return document.activeElement === e && e.matches(':focus-visible') ? getComputedStyle(e).outlineStyle : null; }, sel);
        await sleep(60);
        const focusMoved = diff(rest, await page.evaluate(places, KINDS));
        check(ring === 'double' && !focusMoved.length, `${at}: with ${kind.endsWith('.on') ? 'the chosen ' : 'a '}${kind.replace('.on', '')} focused (ring: ${ring}), no item or icon moves${focusMoved.length ? ` (${focusMoved.join(', ')})` : ''}`);
        for (const key of want) {
          const rs = met[key] || [];
          const bad = rs.filter((r) => !good(r));
          check(rs.length && !bad.length, `${at}: a focused ${key.replace('.on', ' (the chosen one)')} shows a double ring inside (${rs.length} met${bad.length ? `; ${bad.map((r) => `${r.name}: ${r.style} ${r.w}px ${r.off}px`).join(', ')}` : ''})`);
        }
        for (const key of want) {
          const rs = met[key] || [];
          const bad = rs.filter((r) => !told(r));
          check(rs.length && !bad.length, `${at}: a focused ${key.replace('.on', ' (the chosen one)')} is ${key.endsWith('.on') ? '' : 'not '}underlined (${rs.length} met${bad.length ? `; ${bad.map((r) => r.name).join(', ')}` : ''})`);
        }
        const other = Object.entries(met).filter(([k]) => !want.includes(k)).flatMap(([, rs]) => rs.filter((r) => !good(r) || !told(r)));
        check(!other.length, `${at}: every other such item reached shows the double ring too, underlined only if chosen${other.length ? ` (${other.map((r) => `${r.k}${r.on ? '.on' : ''} ${r.name}: ${r.style}${r.ul ? ' underlined' : ''}`).join(', ')})` : ''}`);
        // (the focus left on the page body: the chosen items' marks are the single line)
        await page.evaluate(() => document.activeElement?.blur());
        const m = await page.evaluate(marks, KINDS);
        if (want.some((k) => k.endsWith('.on'))) check(m.length && m.every((s) => / solid 2px underlined$/.test(s)), `${at}: the chosen items without the focus keep the single line and the underline (${m.join(', ')})`);
        if (width === 360 && !android && url === '/albums') {
          await page.evaluate(() => document.querySelector('.main > .libnav .chip.on')?.focus());
          await sleep(150);
          const box = await page.evaluate(() => { const b = document.querySelector('.main > .libnav').getBoundingClientRect(); return { x: 0, y: Math.max(0, b.top - 20), width: innerWidth, height: b.height + 40 }; });
          await page.screenshot({ path: path.join(SHOTS, `chosen-chip-focus-${width}.png`), clip: box });
        }
        if (width >= 1024 && url === '/albums') {
          // the side menu's chosen item with the focus, for the eye
          await page.keyboard.press('Shift'); await page.evaluate(() => document.querySelector('.nav-item.on')?.focus()); await sleep(150);
          const nb = await page.evaluate(() => { const b = document.querySelector('.nav-item.on').getBoundingClientRect(); return { x: 0, y: Math.max(0, b.top - 60), width: Math.min(innerWidth, b.right + 20), height: b.height + 120 }; });
          await page.screenshot({ path: path.join(SHOTS, `chosen-nav-focus-${width}${side ? `-${side}` : ''}.png`), clip: nb });
        }
        if (width === 1024 && url === '/albums' && !side) {
          // A menu's ticked line, Now playing's tabs and the copy dialog's rows (not reached on this page): the
          // page's classes in their own kinds of parent
          await page.evaluate(() => {
            const d = document.createElement('div'); d.id = 'fxkinds';
            d.innerHTML = '<div class="pop" role="menu"><button class="pop-item on" role="menuitemradio">First</button><button class="pop-item" role="menuitemradio">Second</button></div><div role="tablist"><button class="np-stab on">Up next</button><button class="np-stab">Lyrics</button></div><div class="list compact cplist"><button class="list-row cpitem on" type="button">One</button><button class="list-row cpitem" type="button">Two</button></div>';
            document.querySelector('.main').prepend(d);
          });
          for (const sel of ['.pop-item.on', '.pop-item:not(.on)', '.np-stab.on', '.np-stab:not(.on)', '.cpitem.on', '.cpitem:not(.on)']) {
            await page.keyboard.press('Shift'); await page.evaluate((s) => document.querySelector(`#fxkinds ${s}`).focus(), sel); await sleep(40);
            const r = await page.evaluate(focused, KINDS);
            check(r && good(r) && told(r), `${at}: ${sel} with the focus shows the double ring, ${sel.endsWith('.on') ? '' : 'not '}underlined (${r && `${r.style} ${r.w}px ${r.off}px${r.ul ? ' underlined' : ''}`})`);
          }
          await page.evaluate(() => document.activeElement?.blur());
          const left = await page.evaluate(() => [...document.querySelectorAll('#fxkinds .on')].map((e) => { const s = getComputedStyle(e); return `${s.outlineStyle} ${s.outlineWidth}${window.__marked(e) ? ' underlined' : ''}`; }));
          check(left.length === 3 && left.every((s) => s === 'solid 2px underlined'), `${at}: those chosen without the focus keep the single line and the underline (${left.join(', ')})`);
        }
        // Outside forced colours nothing changes: the usual accent ring, one line
        await page.emulateMedia({ forcedColors: 'none' });
        const plain = await walk(page, 40);
        const odd = Object.values(plain).flat().filter((r) => r.style !== 'solid' || r.w !== 2 || Math.abs(r.off) !== 2 || r.ul);
        check(Object.keys(plain).length && !odd.length, `${at} normal colours: the rings are the usual single 2 px line, nothing underlined (${Object.keys(plain).join(' ')}${odd.length ? `; ${odd.map((r) => `${r.k} ${r.name}: ${r.style} ${r.w}px ${r.off}px`).join(', ')}` : ''})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
