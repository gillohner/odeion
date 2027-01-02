// On a phone the buttons in an action row (a playlist's Play, Shuffle, Play on…, Share and ⋯; the
// Songs page's Play all) are 44 px taps and a playlist's row stays one row at 360 px, as an album's
// does, also at 320 px and with a larger font size; its Play on…, Share and ⋯ are plain icons on the
// right of the row, as an album's are (they were outlined boxes); a checkbox's whole line (Import's Roon options) is
// a 44 px tap. A playlist has the album page's compact header (the cover beside its name), so its first
// song shows on the first screen, and its eyebrow there is just "Playlist" (the sharing note under the buttons
// says where it is kept, once). A queue row's Move up / Move down / Remove are in its ⋯ (no hidden
// buttons a finger could press unseen), and its drag grip is a 44 px tap. Desktop keeps its rows (its
// playlist eyebrow is "Playlist" too: ui-playlist-said-once.js).
// Real candidate assets, isolated responses: node tools/ui-phone-action-rows.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-action-rows-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// An album page from the library, to compare with: its row keeps its own 48 px buttons.
const album = { kind: 'album', id: 'lib-7', title: 'Journey', section: 'albums', source: 'Your library', source_id: 'library', target: { album_id: 7 }, uri: null, song_uri: null, link: null,
  songs: [{ id: 'lib-1', track_id: 1, title: 'Journey Through Time', artist: 'Sefa', duration_ms: 240000, no: 1 }, { id: 'lib-2', track_id: 2, title: 'Road Home', artist: 'Sefa', duration_ms: 200000, no: 2 }], albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [],
  artist: { id: 'lib-2', name: 'Sefa' }, year: 2024, on_pubky: null };
// (the album and the collection have two songs: Shuffle shows from two)
const fixtures = { '/item/album/lib-7': { body: album }, ...fx.twoSongs };
const ICONS = ['plzone', 'plshare', 'plunshare', 'plcopylink', 'plmore'];

// The visible buttons of the first action row under `scope`: box, words, and whether they take a
// second row (a button starting 20 px or more below the first; heights differ by a few px).
const row = (page, scope) => page.evaluate(([scope, icons]) => {
  const bs = [...document.querySelectorAll(`${scope} .actions > .btn`)].filter((b) => b.getClientRects().length);
  const r = bs.map((b) => { const x = b.getBoundingClientRect(); return { id: b.id, w: x.width, h: x.height, top: x.top, right: x.right, text: b.textContent.trim(), name: b.getAttribute('aria-label') || b.textContent.trim(), icon: icons.includes(b.id), shufIcon: b.id === 'plshuffle' ? getComputedStyle(b.querySelector('.ic')).display : null }; });
  const first = Math.min(...r.map((b) => b.top));
  return { buttons: r, rows: r.some((b) => b.top > first + 20) ? 2 : 1, sw: document.documentElement.scrollWidth, vw: innerWidth };
}, [scope, ICONS]);
// The playlist hero's eyebrow as shown (its visible words and line count) and the sharing note's words
const eyebrow = (page) => page.evaluate(() => { const e = document.querySelector('#main > .hero .eyebrow'); const n = document.querySelector('#main > .hero .actions + p.muted'); const lh = parseFloat(getComputedStyle(e).lineHeight) || parseFloat(getComputedStyle(e).fontSize) * 1.2; return { text: e.innerText.trim().replace(/\s+/g, ' ').replace(/^COLLECTION/, 'Collection'), lines: Math.round(e.getBoundingClientRect().height / lh), note: n ? n.textContent.trim() : '' }; });
const fmt = (r) => r.buttons.map((b) => `${b.id || b.text}:${b.w.toFixed(0)}×${b.h.toFixed(0)}`).join(' ');
// How icon buttons look: border, fill, colour, glyph size, and where the row's last one ends
const look = (page, ids) => page.evaluate((ids) => ids.map((id) => document.getElementById(id)).filter((b) => b && b.getClientRects().length).map((b) => { const cs = getComputedStyle(b); const ic = b.querySelector('.ic'); return { id: b.id, border: cs.borderTopWidth, bg: cs.backgroundColor, color: cs.color, glyph: ic ? Math.round(ic.getBoundingClientRect().width) : 0, right: b.getBoundingClientRect().right, left: b.getBoundingClientRect().left }; }), ids);
const looks = (l) => l.map((b) => `${b.id}:${b.border}/${b.bg}/${b.glyph}px`).join(' ');

async function phone(browser, width, android) {
  const at = `${android ? 'android' : 'browser'} ${width}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: true, tracks: [fx.track, fx.track2], fixtures: { ...fixtures } });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  state.collections = [fx.summary];

  // A playlist: Play, Shuffle, Play on…, Share on Pubky and ⋯, at least 44 px (48, as an album's), on one row
  await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plsongs .srow'); await page.waitForTimeout(300);
  const pl = await row(page, '#main > .hero');
  check(pl.buttons.length === 5 && pl.buttons.every((b) => b.h >= 44), `${at}: a collection's five buttons are 44 px tall (${fmt(pl)})`);
  check(pl.buttons.filter((b) => b.icon).length === 3 && pl.buttons.filter((b) => b.icon).every((b) => b.w >= 44), `${at}: its icon buttons (Play on…, Share, ⋯) are 44 px wide`);
  check(pl.rows === 1 && pl.sw <= pl.vw, `${at}: they stay on one row, ⋯ included (${pl.rows} rows, page ${pl.sw} of ${pl.vw})`);
  const shuf = pl.buttons.find((b) => b.id === 'plshuffle');
  check(shuf && shuf.text === 'Shuffle' && shuf.shufIcon === (width < 380 ? 'none' : 'block'), `${at}: Shuffle keeps its word${width < 380 ? ', not its icon (as on an album)' : ' and its icon'} (icon ${shuf && shuf.shufIcon})`);
  // Its icons look like an album's (plain icons on the right, not outlined boxes): no border, no fill,
  // a 24 px glyph, and ⋯ ends at the row's right edge; compared with the album page below
  const plLook = await look(page, ICONS);
  const [shufR, rowR] = await page.evaluate(() => [document.getElementById('plshuffle').getBoundingClientRect().right, document.querySelector('#main > .hero .actions').getBoundingClientRect().right]);
  check(plLook.length === 3 && plLook.every((b) => b.border === '0px' && b.bg === 'rgba(0, 0, 0, 0)' && b.glyph === 24), `${at}: a collection's Play on…, Share and ⋯ are plain icons, as on an album (${looks(plLook)})`);
  // (apart: Play on… is further from Shuffle than the icons are from each other; the row has the album's 4 px gaps)
  check(plLook.length === 3 && Math.abs(plLook[2].right - rowR) < 1.5 && plLook[0].left - shufR > plLook[1].left - plLook[0].right + 4, `${at}: they sit on the right of the row, apart from Shuffle (⋯ ends at ${plLook[2] && plLook[2].right.toFixed(0)}, Play on… ${plLook[0] && (plLook[0].left - shufR).toFixed(0)} px after Shuffle, ${plLook[1] && (plLook[1].left - plLook[0].right).toFixed(0)} px between the icons)`);
  // its sharing note keeps some air under the row
  const gap = await page.evaluate(() => { const a = document.querySelector('#main > .hero .actions'); const p = a.nextElementSibling; return p ? p.getBoundingClientRect().top - Math.max(...[...a.children].filter((b) => b.getClientRects().length).map((b) => b.getBoundingClientRect().bottom)) : null; });
  check(gap != null && gap >= 6, `${at}: the sharing note sits ${gap != null ? gap.toFixed(1) : '?'} px under the row (at least 6)`);
  await page.screenshot({ path: path.join(SHOTS, `playlist-${android ? 'android' : 'browser'}-${width}.png`) });
  // The album page's compact header: a 112 px cover beside the kind, name and count, the row under it, and
  // on a 360x640 / 412x732 phone the first song starts on the first screen (it started at y 634 under the
  // 180 px cover on a row of its own, below the visible area at 519 / 611)
  await page.setViewportSize({ width, height: width === 360 ? 640 : 732 }); await page.waitForTimeout(200);
  const hd = await page.evaluate(() => { const b = (q) => { const e = document.querySelector(q); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: r.width }; }; const s = document.querySelector('#plsongs .srow'); return { art: b('#main > .hero > .art'), h1: b('#main > .hero h1'), eyebrow: b('#main > .hero .eyebrow'), sub: b('#main > .hero .sub'), play: b('#plplay'), note: b('#main > .hero .actions + p.muted'), main: b('#main'), song: s && b('#plsongs .srow'), songName: s && s.querySelector('.name').textContent.trim() }; });
  const beside = hd.art && [hd.eyebrow, hd.h1, hd.sub].every((e) => e && e.left >= hd.art.right + 8 && e.top < hd.art.bottom);
  check(hd.art && Math.round(hd.art.w) === 112 && beside, `${at}: a collection's header is compact, its kind, name and count beside its 112 px cover (cover ${hd.art && hd.art.w.toFixed(0)} px, name at x ${hd.h1 && hd.h1.left.toFixed(0)})`);
  check(hd.play && hd.play.top >= hd.art.bottom && hd.note && Math.abs(hd.note.left - hd.art.left) < 1 && hd.note.top > hd.play.bottom, `${at}: Play's row and the sharing note sit under the cover, full width`);
  check(hd.song && hd.song.top < hd.main.bottom, `${at}: its first song ("${hd.songName}") starts on the first screen (y ${hd.song && hd.song.top.toFixed(0)}, visible to ${hd.main.bottom.toFixed(0)})`);
  // The kind alone beside the cover, on one line: where it is kept and who sees it is said once, by the sharing
  // note under the buttons (the eyebrow said "PLAYLIST · PRIVATE · ON THIS NODE" on two lines, and the note again)
  const eb = await eyebrow(page);
  check(eb.text === 'Collection' && eb.lines === 1, `${at}: a collection's eyebrow is "Collection" on one line ("${eb.text}", ${eb.lines} lines)`);
  check(/^Private on this node/.test(eb.note), `${at}: the sharing note under the buttons says where it is ("${eb.note}")`);
  await page.screenshot({ path: path.join(SHOTS, `playlist-header-${android ? 'android' : 'browser'}-${width}.png`) });
  await page.setViewportSize({ width, height: 900 }); await page.waitForTimeout(100);
  // still one tap: ⋯ opens the playlist's menu
  // the menu opens once the sign-in check is back (and the collections list, if not loaded yet), so wait
  // for it (up to 5 s) rather than a fixed 200 ms, which a busy machine can miss
  await page.locator('#plmore').tap(); await page.locator('.popover.menu:not([hidden])').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  check(await page.locator('.popover.menu:not([hidden])').count() === 1, `${at}: one tap on ⋯ opens the collection's menu`);
  await page.keyboard.press('Escape');

  // A public collection (one Share button with aria-pressed="true"): still 5 buttons, stays on one row
  // even when signed in to Pubky (Copy link & Make private live inside #plshare's menu).
  const pub = { ...fx.summary, visibility: 'public', synced: true };
  state.fixtures['/playlists/c1'] = { body: { ...fx.detail2, summary: { ...pub, items: 3 } } }; state.collections = [pub];
  await fx.go(page, '/playlists'); await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plshare[aria-pressed="true"]'); await page.waitForTimeout(300);
  const pp = await row(page, '#main > .hero');
  check(pp.buttons.length === 5 && pp.buttons.every((b) => b.h >= 44) && pp.rows === 1, `${at}: a public collection's row too (${fmt(pp)}, ${pp.rows} rows)`);
  const ppLook = await look(page, ICONS);
  check(ppLook.length === 3 && ppLook.some((b) => b.id === 'plshare') && ppLook.every((b) => b.border === '0px' && b.bg === 'rgba(0, 0, 0, 0)' && b.glyph === 24), `${at}: its public Share button is a plain icon too (${looks(ppLook)})`);
  const peb = await eyebrow(page);
  check(peb.text === 'Collection' && peb.lines === 1 && /^Public/.test(peb.note), `${at}: a public collection's eyebrow is "Collection" too, its note says public ("${peb.text}"; "${peb.note}")`);
  state.fixtures['/pubky'] = { body: { user: 'o'.repeat(52) } };
  await fx.go(page, '/playlists'); await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plshare[aria-pressed="true"]'); await page.waitForTimeout(300);
  const six = await look(page, ['plzone', 'plshare', 'plmore']);
  check(six.length === 3 && six.every((b) => b.border === '0px' && b.glyph === 24) && (await row(page, '#main > .hero')).rows === 1, `${at}: signed in to Pubky, a public collection stays on one row with plain icons (${looks(six)})`);
  await page.screenshot({ path: path.join(SHOTS, `playlist-copylink-${android ? 'android' : 'browser'}-${width}.png`) });
  delete state.fixtures['/pubky'];
  state.fixtures['/playlists/c1'] = fx.twoSongs['/playlists/c1']; state.collections = [fx.summary];

  // An album keeps its 48 px row
  await fx.go(page, '/album/lib-7'); await page.waitForSelector('#iplay'); await page.waitForTimeout(300);
  const al = await row(page, '#main > .hero');
  check(al.buttons.length >= 4 && al.buttons.every((b) => b.h >= 48) && al.rows === 1, `${at}: an album's row keeps its 48 px buttons (${fmt(al)})`);
  const alLook = await look(page, ['izone', 'ifav', 'imore']);
  check(alLook.length === 3 && plLook.length === 3 && plLook.every((b) => b.color === alLook[0].color && b.border === alLook[0].border && b.bg === alLook[0].bg && b.glyph === alLook[0].glyph) && Math.abs(alLook[2].right - plLook[2].right) < 1.5, `${at}: the collection's icons match the album's (album ${looks(alLook)}, ⋯ ends at ${alLook[2] && alLook[2].right.toFixed(0)})`);

  // Songs: Play all is 44 px, as Add music beside it
  await fx.go(page, '/tracks'); await page.waitForSelector('#shuffle'); await page.waitForTimeout(300);
  const so = await row(page, '#main .page-head');
  const all = so.buttons.find((b) => b.id === 'shuffle');
  check(all && all.h >= 44, `${at}: Songs' Play all is 44 px tall (${fmt(so)})`);

  // Import › Move from Roon: each option's line is a 44 px tap, and a press 40 px below its top ticks it
  await fx.go(page, '/library/import'); await page.waitForSelector('#roonfav'); await page.waitForTimeout(300);
  const boxes = await page.evaluate(() => [...document.querySelectorAll('#main label.check:has(#roonfav, #roonpl, #roontags)')].map((l) => { l.scrollIntoView({ block: 'center', behavior: 'instant' }); const b = l.getBoundingClientRect(); return { id: l.querySelector('input').id, h: b.height, top: b.top, bottom: b.bottom }; }));
  check(boxes.length === 3 && boxes.every((b) => b.h >= 44), `${at}: Roon's three options are 44 px lines (${boxes.map((b) => `${b.id}:${b.h.toFixed(0)}`).join(' ')})`);
  for (const id of ['roonfav', 'roontags']) {
    const before = await page.locator(`#${id}`).isChecked();
    const b = await page.evaluate((id) => { const l = document.querySelector(`#${id}`).closest('label'); l.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = l.getBoundingClientRect(); return { x: r.left + 120, y: r.top + 40, hit: document.elementFromPoint(r.left + 120, r.top + 40) === l }; }, id);
    await page.mouse.click(b.x, b.y);
    const after = await page.locator(`#${id}`).isChecked();
    check(b.hit && after === !before, `${at}: a press 40 px below the top of "${id}"'s line ticks it (${before} → ${after})`);
  }
  await page.screenshot({ path: path.join(SHOTS, `import-${android ? 'android' : 'browser'}-${width}.png`), fullPage: true });
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: Import fits the screen`);
  await context.close();
}

// A playlist's row on a narrower phone (320 px: Android's larger display size on a 360 px phone; 277 and
// 313 px: Android's font size as Chrome's page zoom) or with a larger font size (Android's 115 % and 130 %): Shuffle drops its icon, then the gaps and Play's and
// Shuffle's sides tighten, then Play drops its icon, and ⋯ stays on the row. Every button keeps its 44 px;
// at 360 and 412 px with the normal font size the row is an album's. The font size is checked two ways:
// every font size scaled inline (em grows with it), and as the app's WebView applies it, as text zoom (the
// text grows, em does not; text-size-adjust takes the same path in Chromium).
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
// 10em and 10ch in the playlist row's container, in px
const units = (page) => page.evaluate(() => { const h = document.querySelector('#main > .hero:has(> div > .actions > #plplay)'); const w = (v) => { const p = document.createElement('div'); p.style.cssText = `display:block;position:absolute;visibility:hidden;height:0;width:${v}`; h.append(p); const r = p.getBoundingClientRect().width; p.remove(); return r; }; return { em: w('10em'), ch: w('10ch') }; });
const scale = (page, k) => page.evaluate((k) => { const all = [document.documentElement, ...document.querySelectorAll('body, body *')]; const fs = all.map((e) => parseFloat(getComputedStyle(e).fontSize)); all.forEach((e, i) => { e.style.fontSize = `${fs[i] * k}px`; }); }, k);
async function narrow(browser, width, android, k, zoom) {
  const at = `${android ? 'android' : 'browser'} ${width} at ${Math.round(k * 100)} %${zoom ? ' text zoom' : ''}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: true, tracks: [fx.track, fx.track2], fixtures: { ...fx.twoSongs } }); // (two songs: Shuffle shows)
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  state.collections = [fx.summary];
  await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plsongs .srow'); await page.waitForTimeout(300);
  const units0 = zoom && await units(page);
  if (k !== 1) { await (zoom ? textZoom : scale)(page, k); await page.waitForTimeout(100); }
  // text zoom is what the steps are written for: the text and ch grow with it, em stays as it was (if a later
  // Chromium scaled em too, these cases would no longer test the app's path)
  if (zoom) {
    const u = await units(page);
    check(u.em === units0.em && Math.abs(u.ch / units0.ch - k) < 0.05, `${at}: em stays (10em ${units0.em} → ${u.em} px) and ch grows with the text (10ch ${units0.ch} → ${u.ch} px)`);
  }
  const r = await row(page, '#main > .hero');
  const look = await page.evaluate(() => { const ic = (id) => getComputedStyle(document.querySelector(`#${id} > .ic`)).display !== 'none'; return { fs: parseFloat(getComputedStyle(document.querySelector('#plplay')).fontSize), gap: parseFloat(getComputedStyle(document.querySelector('#main > .hero .actions')).columnGap), play: ic('plplay'), shuffle: ic('plshuffle'), pad: parseFloat(getComputedStyle(document.querySelector('#plplay')).paddingLeft), shufPad: parseFloat(getComputedStyle(document.querySelector('#plshuffle')).paddingLeft) }; });
  check(Math.abs(look.fs - 14 * k) < 0.1, `${at}: Play's words are ${look.fs.toFixed(1)} px (the scaled size held)`);
  check(r.buttons.length === 5 && r.rows === 1 && r.sw <= r.vw, `${at}: a collection's five buttons stay on one row, ⋯ included (${fmt(r)}, ${r.rows} rows, page ${r.sw} of ${r.vw})`);
  check(r.buttons.every((b) => b.h >= 44 && b.w >= 44), `${at}: every button is still a 44 px tap`);
  const neb = await eyebrow(page);
  check(neb.text === 'Collection' && neb.lines === 1, `${at}: the eyebrow is still "Collection" on one line ("${neb.text}", ${neb.lines} lines)`);
  check(r.buttons.find((b) => b.id === 'plplay').text === 'Play' && r.buttons.find((b) => b.id === 'plshuffle').text === 'Shuffle', `${at}: Play and Shuffle keep their words`);
  // what gives way, in order: [the row's gap, Play's and Shuffle's sides, Play's icon shown, Shuffle's icon
  // shown]. The normal font size at 360/412 px has the album's row: 4 px gaps, 14 px sides.
  const want = { 277: { 1: [2, 6, false] }, 300: { 1.3: [2, 6, false] }, 313: { 1: [4, 10, false] }, 320: { 1: [4, 10, true], 1.15: [4, 10, false], 1.3: [4, 10, false] }, 340: { 1: [4, 10, true], 1.15: [4, 10, true], 1.3: [4, 10, false] }, 360: { 1: [4, 14, true], 1.15: [4, 10, true], 1.3: [4, 10, true] }, 385: { 1.3: [4, 14, true, false] }, 412: { 1: [4, 14, true], 1.15: [4, 14, true], 1.3: [4, 14, true] } }[width][k];
  const shuffle = want[3] ?? width >= 380;
  const pad = want[1];
  want.splice(1, 1);
  check(look.gap === want[0] && look.play === want[1] && look.shuffle === shuffle && look.pad === pad && look.shufPad === pad, `${at}: gap ${look.gap} px (want ${want[0]}), Play's and Shuffle's sides ${look.pad}/${look.shufPad} px (want ${pad}), Play's icon ${look.play ? 'shown' : 'hidden'} (want ${want[1] ? 'shown' : 'hidden'}), Shuffle's icon ${look.shuffle ? 'shown' : 'hidden'} (want ${shuffle ? 'shown' : 'hidden'})`);
  if (k !== 1.15) await page.locator('#main > .hero').screenshot({ path: path.join(SHOTS, `playlist-row-${android ? 'android' : 'browser'}-${width}-${Math.round(k * 100)}${zoom ? '-textzoom' : ''}.png`) });
  // still one tap: ⋯ opens the playlist's menu
  // the menu opens once the sign-in check is back (and the collections list, if not loaded yet), so wait
  // for it (up to 5 s) rather than a fixed 200 ms, which a busy machine can miss
  await page.locator('#plmore').tap(); await page.locator('.popover.menu:not([hidden])').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  check(await page.locator('.popover.menu:not([hidden])').count() === 1, `${at}: one tap on ⋯ opens the collection's menu`);
  await context.close();
}

// A collection with one song has no Shuffle (it would play the same as Play): its Play, Play on…, Share (or
// Make private) and ⋯ fit on the row at any of these sizes, so the steps above (written for Play + Shuffle)
// don't apply: Play keeps its icon, its sides and the row's gaps (before, at 160 % on a 360 px phone it
// dropped its icon with room to spare). A public one with Copy link too has four icons: the steps stay for
// it, so its five buttons stay on one row, as before.
async function oneSong(browser, width, android, k, zoom, kind = 'private') {
  const at = `one song, ${kind}, ${android ? 'android' : 'browser'} ${width} at ${Math.round(k * 100)} %${zoom ? ' text zoom' : ''}`;
  const sum = kind === 'private' ? fx.summary : { ...fx.summary, visibility: 'public', synced: true };
  const fixtures = { ...(kind !== 'private' ? { '/playlists/c1': { body: { ...fx.detail, summary: sum } } } : {}), ...(kind === 'copylink' ? { '/pubky': { body: { user: 'o'.repeat(52) } } } : {}) };
  const { page, context, state } = await fx.create(browser, width, { mobile: true, fixtures });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  state.collections = [sum];
  await fx.go(page, '/playlist/c1'); await page.waitForSelector(kind !== 'private' ? '#plshare[aria-pressed="true"]' : '#plsongs .srow'); await page.waitForSelector('#plsongs .srow'); await page.waitForTimeout(300);
  if (k !== 1) { await textZoom(page, k); await page.waitForTimeout(100); }
  const fs0 = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#plplay')).fontSize));
  check(Math.abs(fs0 - 14 * k) < 0.1, `${at}: Play's words are ${fs0.toFixed(1)} px (the size took)`);
  const r = await row(page, '#main > .hero');
  const look = await page.evaluate(() => { const p = document.querySelector('#plplay'); return { icon: getComputedStyle(p.querySelector('.ic')).display !== 'none', pad: parseFloat(getComputedStyle(p).paddingLeft), gap: parseFloat(getComputedStyle(document.querySelector('#main > .hero .actions')).columnGap) }; });
  const n = 4;
  check(!r.buttons.some((b) => b.id === 'plshuffle') && r.buttons.length === n && r.rows === 1 && r.sw <= r.vw, `${at}: its ${n} buttons on one row, ⋯ included, no Shuffle (${fmt(r)}, ${r.rows} rows, page ${r.sw} of ${r.vw})`);
  check(r.buttons.every((b) => b.h >= 44 && b.w >= 44), `${at}: every button is a 44 px tap`);
  if (kind !== 'copylink') check(look.icon && look.pad === 14 && look.gap === 4, `${at}: Play keeps its icon (${look.icon ? 'shown' : 'hidden'}), its 14 px sides (${look.pad}) and the row's 4 px gap, as an album's (${look.gap})`);
  if (k === 2 || width === 277) await page.locator('#main > .hero').screenshot({ path: path.join(SHOTS, `playlist-one-song-${kind}-${android ? 'android' : 'browser'}-${width}-${Math.round(k * 100)}${zoom ? '-textzoom' : ''}.png`) });
  await context.close();
}

// The Queue page: a row shows what a finger can press (the grip, Play from here, ⋯) and nothing else; Move
// up / Move down / Remove are in the row's ⋯ (they were invisible until hovered, yet tappable, and Remove
// had no visible way at all). The grip and ⋯ are 44 px taps, and the row keeps its height.
const QUEUE = ['Journey Through Time', 'Rambling On My Mind', 'The Beginning', 'Last One Standing'].map((title, i) => ({ uri: `file:///music/${i}.flac`, title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 + i * 1000 }));
// what a tap at each x along the row's middle line presses (grip, play, more or -), as runs
const qrow = (page, n) => page.evaluate((n) => {
  const row = document.querySelectorAll('.list.queue .list-row')[n]; const rb = row.getBoundingClientRect(); const y = rb.top + rb.height / 2;
  const who = (x, yy) => { const e = document.elementFromPoint(x, yy); const c = e && row.contains(e) && e.closest('[data-qgrip], [data-qi], [data-qmore], .q-actions button'); return !c ? '-' : c.dataset.qgrip != null ? 'grip' : c.dataset.qi != null ? 'play' : c.dataset.qmore != null ? 'more' : 'hidden'; };
  const runs = {}; for (let x = Math.ceil(rb.left); x < rb.right; x++) { const w = who(x, y); runs[w] = (runs[w] || 0) + 1; }
  const tall = (q) => { const b = row.querySelector(q).getBoundingClientRect(); let h = 0; for (let yy = Math.floor(rb.top); yy < rb.bottom; yy++) if (who(b.left + b.width / 2, yy) === (q === '[data-qgrip]' ? 'grip' : 'more')) h++; return h; };
  const acts = row.querySelector('.q-actions');
  return { h: rb.height, runs, gripH: tall('[data-qgrip]'), moreH: row.querySelector('[data-qmore]')?.getClientRects().length ? tall('[data-qmore]') : 0,
    acts: acts.getClientRects().length > 0, title: row.querySelector('.grow').getBoundingClientRect().width,
    moreName: row.querySelector('[data-qmore]')?.getAttribute('aria-label'), sw: document.documentElement.scrollWidth, vw: innerWidth };
}, n);
const names = (page) => page.locator('.list.queue .name').allInnerTexts();
const sheet = async (page, n) => { await page.locator('.list.queue .list-row').nth(n).locator('[data-qmore]').tap(); await page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor(); return (await page.locator('.popover.menu:not([hidden]) .pop-item').allInnerTexts()).map((t) => t.trim()); };
async function queue(browser, width, android) {
  const at = `${android ? 'android' : 'browser'} ${width} queue`;
  const { page, context } = await fx.create(browser, width, { mobile: true });
  await context.addInitScript((q) => { localStorage.setItem('pm.browserQueue', JSON.stringify(q)); }, QUEUE);
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  await fx.go(page, '/queue'); await page.waitForSelector('.list.queue .list-row'); await page.waitForTimeout(300);
  for (const n of [0, 2]) {
    const r = await qrow(page, n);
    check(!r.acts && !r.runs.hidden, `${at}: row ${n + 1} has no hidden Move/Remove buttons a finger could press unseen (${JSON.stringify(r.runs)})`);
    check(r.runs.grip >= 44 && r.gripH >= 44, `${at}: row ${n + 1}'s drag grip is a 44 px tap (${r.runs.grip}×${r.gripH})`);
    check(r.runs.more >= 44 && r.moreH >= 44, `${at}: row ${n + 1}'s ⋯ is a 44 px tap (${r.runs.more || 0}×${r.moreH}), named "${r.moreName}"`);
    check(r.runs.play >= 44, `${at}: row ${n + 1}'s Play from here is a 44 px tap (${r.runs.play || 0} wide)`);
    check(r.h <= 52 && r.title >= (width === 360 ? 130 : 180) && r.sw <= r.vw, `${at}: row ${n + 1} keeps its height (${r.h.toFixed(1)} px) and its title has more room (${r.title.toFixed(0)} px); page ${r.sw} of ${r.vw}`);
  }
  await page.screenshot({ path: path.join(SHOTS, `queue-${android ? 'android' : 'browser'}-${width}.png`) });
  if (!(await page.locator('.list.queue [data-qmore]').first().isVisible())) { check(false, `${at}: a row has a ⋯ to open`); await context.close(); return; }
  // ⋯ offers only what applies: the first row can't move up, the last can't move down
  const first = await sheet(page, 0); await page.keyboard.press('Escape'); await page.waitForTimeout(150);
  const last = await sheet(page, 3); await page.keyboard.press('Escape'); await page.waitForTimeout(150);
  check(first.join('|') === 'Move down|Remove from queue' && last.join('|') === 'Move up|Remove from queue', `${at}: ⋯ on the first row offers ${first.join(', ')}; on the last ${last.join(', ')}`);
  // two taps: ⋯ → Remove from queue
  const mid = await sheet(page, 1);
  check(mid.join('|') === 'Move up|Move down|Remove from queue', `${at}: ⋯ on a middle row offers ${mid.join(', ')}`);
  await page.screenshot({ path: path.join(SHOTS, `queue-menu-${android ? 'android' : 'browser'}-${width}.png`) });
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from queue' }).tap(); await page.waitForFunction((n) => document.querySelectorAll('.list.queue .list-row').length === n, QUEUE.length - 1, { timeout: 5000 }).catch(() => {});
  let got = await names(page);
  check(got.join('|') === [QUEUE[0], QUEUE[2], QUEUE[3]].map((x) => x.title).join('|'), `${at}: ⋯ → Remove from queue takes that song out (${got.join(' / ')})`);
  await sheet(page, 0); await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Move down' }).tap(); await page.waitForFunction((t) => document.querySelector('.list.queue .name')?.textContent.trim() !== t, QUEUE[0].title, { timeout: 5000 }).catch(() => {});
  got = await names(page);
  check(got.join('|') === [QUEUE[2], QUEUE[0], QUEUE[3]].map((x) => x.title).join('|'), `${at}: ⋯ → Move down moves it one place (${got.join(' / ')})`);
  await context.close();
}

// A bookmarked song on a phone: its row's heart button is hidden there (two controls a row), so a small
// filled heart follows its title, in Songs' rows and in every other song list, and goes when ⋯ removes
// the bookmark. It is a mark, not a button; a screen reader hears "Bookmarked". Not on desktop, and not on
// Bookmarks itself.
const BTRACKS = [{ ...fx.track, id: 1, title: 'Journey Through Time (Extended Anniversary Remaster 2024)' }, ...['Second Song', 'Third Song', 'Fourth Song'].map((title, i) => ({ ...fx.track, id: i + 2, title, mbid: null, canonical_uri: null }))];
// an album whose songs have no pages of their own (no id): the titles are plain text
const BFIX = { '/item/album/lib-9': { body: { ...album, id: 'lib-9', songs: [{ track_id: 1, title: 'Journey Through Time (Extended Anniversary Remaster 2024)', artist: 'Sefa', duration_ms: 240000, no: 1 }, { track_id: 2, title: 'Second Song', artist: 'Sefa', duration_ms: 240000, no: 2 }] } } };
const marks = (page, rows, title) => page.evaluate(([rows, title]) => [...document.querySelectorAll(rows)].map((row) => {
  const t = row.querySelector(title); const a = t.querySelector('.lnk, .ntext') || t; const m = getComputedStyle(t, '::after'); const tr = t.getBoundingClientRect(); const ar = a.getBoundingClientRect();
  const shown = m.content !== 'none' && m.display !== 'none' && parseFloat(m.width) >= 10;
  return { name: a.textContent.trim().slice(0, 14), shown, content: m.content, w: parseFloat(m.width), aw: ar.width, inside: ar.right + 6 + parseFloat(m.width || 0) <= tr.right + 0.5, clipped: a.scrollWidth > a.clientWidth + 1, rowH: Math.round(row.getBoundingClientRect().height) };
}), [rows, title]);
async function bookmarked(browser, width, android) {
  const at = `${android ? 'android' : 'browser'} ${width}`;
  const { page, context, state } = await fx.create(browser, width, { mobile: true, tracks: BTRACKS, favs: ['track:1', 'track:3'], fixtures: { ...fixtures, ...BFIX } });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  await fx.go(page, '/tracks'); await page.waitForSelector('#tracklist .track .heart.on', { state: 'attached' }); await page.waitForTimeout(300);
  let m = await marks(page, '#tracklist .track', '.title');
  const songsLong = m[0].aw; // (for Bookmarks, below)
  check(m.map((x) => x.shown).join() === 'true,false,true,false', `${at}: Songs: the two bookmarked songs show a heart after the title, the others none (${m.map((x) => `${x.name}:${x.shown}`).join(' ')})`);
  check(m[0].inside && m[0].clipped && m[2].inside, `${at}: a long title gives way to the heart (title cut ${m[0].clipped}, heart inside the row ${m[0].inside})`);
  check(m.every((x) => x.rowH === m[1].rowH), `${at}: rows keep one height (${m.map((x) => x.rowH).join(' ')})`);
  check(/Bookmarked/.test(m[0].content), `${at}: a screen reader hears "Bookmarked" (${m[0].content})`);
  const hb = await page.evaluate(() => [...document.querySelectorAll('#tracklist .track [data-act="fav"]')].filter((b) => b.getClientRects().length).length);
  const ov = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  check(hb === 0 && ov[0] <= ov[1], `${at}: still no heart button in the row (${hb}), nothing wider than the screen (${ov[0]} of ${ov[1]})`);
  await page.screenshot({ path: path.join(SHOTS, `bookmarked-songs-${android ? 'android' : 'browser'}-${width}.png`) });
  // another song list (an album page's rows): the same mark
  await fx.go(page, '/album/lib-7'); await page.waitForSelector('.srow'); await page.waitForTimeout(400);
  const s = await marks(page, '.srow', '.name');
  check(s.length === 2 && s[0].shown && s[0].inside && !s[1].shown, `${at}: an album page's bookmarked song shows the same heart, the other none (${JSON.stringify(s)})`);
  // a song with no page of its own has its title as plain text: it gives way to the heart the same way
  await fx.go(page, '/album/lib-9'); await page.waitForSelector('.srow'); await page.waitForTimeout(400);
  const p = await marks(page, '.srow', '.name');
  check(p.length === 2 && p[0].shown && p[0].inside && p[0].clipped && !p[1].shown, `${at}: a bookmarked song without a page (its title plain text) shows the heart too, its long title cut (${JSON.stringify(p[0])})`);
  await fx.go(page, '/tracks'); await page.waitForSelector('#tracklist .track .heart.on', { state: 'attached' }); await page.waitForTimeout(300);
  // the song playing: its moving bars before the title keep their 12 px beside the heart
  const eq = await page.evaluate(() => { const r = document.querySelector('#tracklist .track'); r.classList.add('cur'); const w = getComputedStyle(r.querySelector('.title'), '::before').width; r.classList.remove('cur'); return w; });
  check(eq === '12px', `${at}: a bookmarked song playing keeps its 12 px bars before the title (${eq})`);
  // ⋯ → Remove from favourites: the mark goes
  await page.locator('#tracklist .track').nth(2).locator('[data-act="more"]').tap();
  await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Remove from Bookmarks' }).tap();
  // the list redraws after the change: wait for its third row to be back (a throwing wait counts as a page error)
  await page.waitForFunction(() => { const r = document.querySelectorAll('#tracklist .track')[2]; return !!r && !r.querySelector('.heart.on'); }, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(200);
  m = await marks(page, '#tracklist .track', '.title');
  check(!m[2].shown, `${at}: ⋯ → Remove from Bookmarks takes its heart away (${m.map((x) => `${x.name}:${x.shown}`).join(' ')})`);
  // Bookmarks itself: every song there is bookmarked (one taken off leaves the list), so no row shows the mark,
  // and a long title has the mark's room back
  const favRoute = (u) => /^\/v1\/(favourites|bookmarks)$/.test(u.pathname);
  await page.route(favRoute, (r) => (r.request().method() === 'GET' ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uris: ['track:1', 'track:3'], tracks: [BTRACKS[0], BTRACKS[2]], albums: [], artists: [], other: [] }) }) : r.fallback()));
  await fx.go(page, '/favourites'); await page.waitForSelector('#favsongs .track .heart.on', { state: 'attached', timeout: 10000 }); await page.waitForTimeout(300);
  const f = await marks(page, '#favsongs .track', '.title');
  check(f.length === 2 && f.every((x) => !x.shown), `${at}: Bookmarks: its songs show no mark after the title (${f.map((x) => `${x.name}:${x.shown}`).join(' ')})`);
  check(f.length === 2 && f[0].aw >= songsLong + 17, `${at}: Bookmarks: a long title takes the mark's room (${f[0] && Math.round(f[0].aw)} px, ${Math.round(songsLong)} px in Songs)`);
  await page.unroute(favRoute);
  check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
  await context.close();
}

// A song playing in Songs: the moving bars before its title keep their 12 px (and 6 px gap), also
// when the song isn't matched yet (its title holds the Match mark, which makes it a flex line) and the
// title is long; before, the bars were squeezed to 5-8 px there. The room is read from where the
// title's words start, since a pseudo element's computed width stays 12px however wide it is drawn.
const UTRACKS = [{ ...fx.track, id: 1, title: 'Journey Through Time (Extended Anniversary Remaster 2024) Part One', mbid: null, canonical_uri: null }, { ...fx.track, id: 2, title: 'Second Song', mbid: null, canonical_uri: null }];
async function playingBars(browser, width, mobile) {
  const at = `${mobile ? 'phone' : 'desktop'} ${width}`;
  const { page, context, state } = await fx.create(browser, width, { mobile, tracks: UTRACKS });
  await fx.go(page, '/tracks'); await page.waitForSelector('#tracklist .track .idmark', { state: 'attached' }); await page.waitForTimeout(300);
  const r = await page.evaluate(() => [...document.querySelectorAll('#tracklist .track')].map((row) => {
    row.classList.add('cur'); const t = row.querySelector('.title'); const a = t.querySelector('.lnk');
    const room = a.getBoundingClientRect().left - t.getBoundingClientRect().left; row.classList.remove('cur');
    return { name: a.textContent.slice(0, 12), mark: !!t.querySelector('.idmark'), room: Math.round(room * 10) / 10 };
  }));
  check(r.length === 2 && r.every((x) => x.mark && x.room >= 17.5), `${at}: a playing song not matched yet keeps its 12 px bars before the title, long title or not (${r.map((x) => `${x.name}: ${x.room} px`).join(', ')})`);
  check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join(' | ') : ''}`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) await playingBars(browser, width, true);
    await playingBars(browser, 1280, false);
    for (const width of [360, 412]) for (const android of [false, true]) await phone(browser, width, android);
    for (const width of [360, 412]) for (const android of [false, true]) await queue(browser, width, android);
    for (const width of [360, 412]) for (const android of [false, true]) await bookmarked(browser, width, android);
    for (const width of [320, 340, 360, 412]) for (const k of [1, 1.15, 1.3]) for (const android of [false, true]) await narrow(browser, width, android, k);
    // Android's font size as page zoom (Chrome) on a 360 px phone lays the page out narrower: 130 % 277 px, 115 % 313 px
    for (const width of [277, 313]) for (const android of [false, true]) await narrow(browser, width, android, 1);
    for (const width of [277, 313, 360]) for (const kind of ['private', 'public', 'copylink']) await oneSong(browser, width, false, 1, false, kind);
    // Android's font size as the app's WebView applies it, as text zoom: the same steps as above
    const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
    try {
      for (const width of [320, 340, 360, 412]) for (const k of [1.15, 1.3]) await narrow(zoomed, width, true, k, true);
      // a wide phone at 130 %: only Shuffle's icon gives way
      await narrow(zoomed, 385, true, 1.3, true);
      // a narrow phone (300 px) at 130 %: the fourth step, as for the 277 px page zoom above
      await narrow(zoomed, 300, true, 1.3, true);
      // one song (no Shuffle): no steps, up to 200 %
      for (const width of [320, 360, 412]) for (const k of [1.3, 1.6, 2]) for (const kind of ['private', 'public', 'copylink']) await oneSong(zoomed, width, true, k, true, kind);
    } finally { await zoomed.close(); }
    // Desktop with a mouse: the same rows as before (no 44 px rule, Roon options stay one line of text;
    // Delete collection… lives in ⋯ everywhere)
    const { page, context, state } = await fx.create(browser, 1280, {});
    state.collections = [fx.summary];
    await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plsongs .srow'); await page.waitForTimeout(300);
    const d = await row(page, '#main > .hero');
    check(d.buttons.length === 4 && !d.buttons.some((b) => b.id === 'pldel') && d.buttons.every((b) => b.h < 44) && d.rows === 1, `desktop 1280: a collection's row keeps its compact non-44 px buttons without Delete (${fmt(d)})`);
    const dart = await page.evaluate(() => { const a = document.querySelector('#main > .hero > .art').getBoundingClientRect(); const h = document.querySelector('#main > .hero h1').getBoundingClientRect(); return { w: a.width, beside: h.left > a.right }; });
    check(dart.w === 220 && dart.beside, `desktop 1280: a collection's header keeps its 220 px cover beside the words (${dart.w} px)`);
    const deb = await eyebrow(page);
    check(deb.text === 'Collection' && /^Private on this node/.test(deb.note), `desktop 1280: a collection's eyebrow is "Collection" there too, its note says where ("${deb.text}"; "${deb.note}")`);
    await fx.go(page, '/library/import'); await page.waitForSelector('#roonfav'); await page.waitForTimeout(300);
    const dh = await page.evaluate(() => [...document.querySelectorAll('#main label.check:has(#roonfav, #roonpl, #roontags)')].map((l) => l.getBoundingClientRect().height));
    check(dh.length === 3 && dh.every((h) => h < 30), `desktop 1280: Roon's options stay lines of text (${dh.map((h) => h.toFixed(0)).join(' ')})`);
    await context.close();
    // Desktop: a queue row keeps its Move up / Move down / Remove (shown on hover), and its ⋯ (the
    // song's menu, as on Songs; ui-queue-row-menu.js checks what is in it)
    const dq = await fx.create(browser, 1280, {});
    await dq.context.addInitScript((q) => { localStorage.setItem('pm.browserQueue', JSON.stringify(q)); }, QUEUE);
    await fx.go(dq.page, '/queue'); await dq.page.waitForSelector('.list.queue .list-row'); await dq.page.waitForTimeout(300);
    await dq.page.locator('.list.queue .list-row').nth(1).hover(); await dq.page.waitForTimeout(250);
    const dqr = await dq.page.evaluate(() => { const row = document.querySelectorAll('.list.queue .list-row')[1]; const a = row.querySelector('.q-actions'); return { acts: a.getClientRects().length > 0 && getComputedStyle(a).opacity === '1', buttons: a.querySelectorAll('button').length, more: row.querySelector('[data-qmore]')?.getClientRects().length ?? 0 }; });
    check(dqr.acts && dqr.buttons === 3 && dqr.more === 1, `desktop 1280: a hovered queue row shows Move up / Move down / Remove and its ⋯ (${JSON.stringify(dqr)})`);
    await dq.context.close();
    // Settings › Layout › Phone on an 800 px window: the mark, and no heart button beside it
    const wide = await fx.create(browser, 800, { tracks: BTRACKS, favs: ['track:1'] });
    await wide.page.mouse.move(790, 5); // (the pointer off the rows: nothing hovered)
    await wide.context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
    await fx.go(wide.page, '/tracks'); await wide.page.waitForSelector('#tracklist .track .heart.on', { state: 'attached' }); await wide.page.waitForTimeout(300);
    const wm = await marks(wide.page, '#tracklist .track', '.title');
    const wb = await wide.page.evaluate(() => [document.documentElement.dataset.shell, [...document.querySelectorAll('#tracklist .track [data-act="fav"]')].filter((b) => b.getClientRects().length).length]);
    check(wb[0] === 'phone' && wm[0].shown && wb[1] === 0, `phone layout at 800: the heart mark (${wm[0].shown}) and no heart button beside it (${wb[1]} shown, shell ${wb[0]})`);
    // …and every row's ⋯ is there without a hover, as on a phone, bookmarked song or not, with Play
    // next and Add to queue in it rather than beside it (before, a row showed nothing until hovered)
    const wr = await wide.page.evaluate(() => [...document.querySelectorAll('#tracklist .track')].map((row) => { const m = row.querySelector('[data-act="more"]'); const ra = row.querySelector('.row-actions'); return { fav: !!row.querySelector('.heart.on'), see: getComputedStyle(ra).opacity === '1' && getComputedStyle(m).opacity === '1' && m.getClientRects().length > 0 && !row.matches(':hover'), shown: [...ra.querySelectorAll('.icon-btn')].filter((b) => b.getClientRects().length).map((b) => b.dataset.act).join('+') }; }));
    check(wr.length === 4 && wr[0].fav && wr.every((x) => x.see && x.shown === 'more'), `phone layout at 800: every row shows ⋯ without a hover, and only ⋯ (${wr.map((x) => `${x.fav ? '♥' : ''}${x.see ? 'seen' : 'unseen'}:${x.shown}`).join(' ')})`);
    await wide.page.locator('#tracklist .track').nth(1).locator('[data-act="more"]').click();
    await wide.page.locator('.popover.menu:not([hidden]) .pop-item').first().waitFor();
    const items = await wide.page.locator('.popover.menu:not([hidden]) .pop-item').allTextContents();
    check(items.some((t) => /Play next/.test(t)) && items.some((t) => /Add to queue/.test(t)), `phone layout at 800: ⋯ holds Play next and Add to queue (${items.map((t) => t.trim()).join(' | ')})`);
    await wide.context.close();
    // Desktop: a bookmarked song keeps its heart button in the row, and no mark after the title
    const dbm = await fx.create(browser, 1280, { tracks: BTRACKS, favs: ['track:1'] });
    await fx.go(dbm.page, '/tracks'); await dbm.page.waitForSelector('#tracklist .track .heart.on'); await dbm.page.waitForTimeout(300);
    const dm = await marks(dbm.page, '#tracklist .track', '.title');
    check(dm.every((x) => !x.shown), `desktop 1280: no heart mark after a title (${dm.map((x) => `${x.name}:${x.shown}`).join(' ')}); the row's heart button shows`);
    await dbm.context.close();
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
