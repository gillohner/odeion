// Settings › Play from on a phone: each service's note ("plays on a Spotify Connect device", "not
// connected") sat in the ~85 px name column at 360 px beside the grip, number, badge and two arrows,
// so "Spotify · plays / on a Spotify / Connect device" took three lines and "Jamendo ·" broke before
// "not connected". Now the note is its own line under the name, from the name's start to the row's
// end (no "·"); the name stays on one line. Wider screens keep the note after the name, with "·".
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-play-from-notes.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/phone-play-from-notes-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

// The notes GET /play-order sends (crates/pm-api/src/play_from.rs play_order)
const services = [
  { id: 'library', name: 'Your library', connected: true },
  { id: 'qobuz', name: 'Qobuz', connected: true },
  { id: 'spotify', name: 'Spotify', connected: true, note: 'plays on a Spotify Connect device' },
  { id: 'deezer', name: 'Deezer', connected: false, note: '30 s previews only' },
  { id: 'jamendo', name: 'Jamendo', connected: false, note: 'not connected' },
  { id: 'tidal', name: 'TIDAL', connected: false, note: 'turned off in Settings › Music services' },
];
const SIZES = [[360, { mobile: true }, '360 phone', true], [412, { mobile: true }, '412 phone', true], [1280, {}, '1280', false]];

// Each row's name and note as drawn: the text's own boxes (a Range over its words), so this reads
// the same on any markup. lines: how many lines the text takes.
const read = () => [...document.querySelectorAll('#gorder .porder-row')].map((r) => {
  const grow = r.querySelector('.grow');
  const texts = []; const w = document.createTreeWalker(grow, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) if (n.textContent.trim()) texts.push(n);
  const box = (nodes) => {
    if (!nodes.length) return null;
    const rg = document.createRange(); rg.setStart(nodes[0], 0); const last = nodes[nodes.length - 1]; rg.setEnd(last, last.textContent.length);
    const rs = [...rg.getClientRects()].filter((x) => x.width > 0.5);
    const tops = [...new Set(rs.map((x) => Math.round(x.top / 4)))];
    return { left: Math.round(Math.min(...rs.map((x) => x.left))), right: Math.round(Math.max(...rs.map((x) => x.right))), top: Math.round(Math.min(...rs.map((x) => x.top))), bottom: Math.round(Math.max(...rs.map((x) => x.bottom))), lines: tops.length };
  };
  const name = texts[0]; const note = texts.filter((n) => n !== name && !/^\s*·\s*$/.test(n.textContent));
  const dot = texts.find((n) => /·/.test(n.textContent));
  // Seen: its box is wider than a 1 px screen-reader-only one (a hidden one is still read out)
  const dotShown = !!dot && dot.parentElement.getBoundingClientRect().width > 1;
  const up = r.querySelector('[data-oup]').getBoundingClientRect(); const down = r.querySelector('[data-odown]').getBoundingClientRect();
  return { text: grow.textContent.replace(/\s+/g, ' ').trim(), name: box([name]), note: box(note), dotShown, up: { left: Math.round(up.left), right: Math.round(up.right) }, down: { left: Math.round(down.left) }, row: Math.round(r.getBoundingClientRect().height) };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, opts, name, phone] of SIZES) {
      const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: { '/play-order': { body: { order: services.map((s) => s.id), services } } } });
      try {
        await fx.go(page, '/settings/playfrom');
        await page.waitForSelector('#gorder .porder-row');
        const rows = await page.evaluate(read);
        check(rows.length === services.length, `${name}: the order lists every service (${rows.length})`);
        for (const [k, r] of rows.entries()) {
          const sv = services[k]; const what = `${name} ${sv.name}`;
          // Screen readers still get "Spotify · plays on a Spotify Connect device", with its "·"
          check(r.text === (sv.note ? `${sv.name} · ${sv.note}` : sv.name), `${what}: the row says "${r.text}"`);
          if (sv.note) {
            const said = (await page.locator('#gorder .porder-row').nth(k).ariaSnapshot()).replace(/\s+/g, ' ');
            check(said.includes(`${sv.name} · ${sv.note}`), `${what}: a screen reader hears the name, "·" and the note (${said.slice(0, 120)})`);
          }
          check(!!r.name && r.name.lines === 1, `${what}: the name is on one line (${JSON.stringify(r.name)})`);
          if (!sv.note) continue;
          if (phone) {
            check(!!r.note && r.note.top >= r.name.bottom - 1, `${what}: the note is on its own line under the name (name ${JSON.stringify(r.name)}, note ${JSON.stringify(r.note)})`);
            check(!!r.note && Math.abs(r.note.left - r.name.left) <= 1, `${what}: the note starts where the name starts (${r.note && r.note.left} vs ${r.name.left})`);
            check(!r.dotShown, `${what}: no "·" between the name and its own line`);
            // It may run under the arrows: one line where it fits there (412: every note; 360: all
            // but a font wider than the fixture's might wrap the longest, so only the short ones)
            const fits = w >= 412 || sv.note.length <= 22;
            if (fits) check(!!r.note && r.note.lines === 1, `${what}: the note is one line (${JSON.stringify(r.note)})`);
            check(!!r.note && r.note.lines <= 2, `${what}: the note takes at most two lines (${r.note && r.note.lines})`);
          } else {
            check(!!r.note && r.note.top < r.name.bottom && r.note.left >= r.name.right, `${what}: the note follows the name on its line (name ${JSON.stringify(r.name)}, note ${JSON.stringify(r.note)})`);
            check(r.dotShown, `${what}: "·" stands between the name and the note`);
          }
        }
        // The two arrows keep their 10 px apart (their 6 px touch reach doesn't grow into each other more)
        check(rows.every((r) => r.down.left - r.up.right >= 10), `${name}: Earlier and Later stay 10 px apart (${rows.map((r) => r.down.left - r.up.right).join(',')})`);
        if (phone) {
          const sp = rows[2];
          check(sp.row <= 72, `${name}: Spotify's row is a name line and a note line (${sp.row} px)`);
        }
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(over <= 0, `${name}: no horizontal overflow (${over})`);
        check(!state.errors.length, `${name}: no page errors (${state.errors.join('; ')})`);
        await page.locator('#gordercard').screenshot({ path: path.join(shots, `play-from-notes-${w}.png`) });
      } finally { await context.close(); }
    }
    // At 200 % text size on a 360 px phone (both WebView text-size-adjust and inline font scaling),
    // service names span full remaining row width instead of squeezing beside Earlier/Later, while
    // keeping >= 10 px between buttons and 0 overflow.
    const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
    const zoomed = await chromium.launch({ args: ZOOM_ARGS });
    try {
      for (const [mode, useTextZoom] of [['text-zoom-200', true], ['font-scale-200', false]]) {
        const b = useTextZoom ? zoomed : browser;
        const { page, context, state } = await fx.create(b, 360, { mobile: true, fixtures: { '/play-order': { body: { order: services.map((s) => s.id), services } } } });
        try {
          await fx.go(page, '/settings/playfrom');
          await page.waitForSelector('#gorder .porder-row');
          if (useTextZoom) {
            await page.addStyleTag({ content: 'html { -webkit-text-size-adjust: 200%; text-size-adjust: 200%; }' });
          } else {
            await page.evaluate(() => {
              const all = [document.documentElement, ...document.querySelectorAll('body, body *')];
              const fs = all.map((e) => parseFloat(getComputedStyle(e).fontSize));
              all.forEach((e, i) => { e.style.fontSize = `${fs[i] * 2}px`; });
            });
          }
          await page.waitForTimeout(100);
          const scaled = await page.evaluate(() => {
            const reachH = (el) => {
              const bb = el.getBoundingClientRect();
              const cx = bb.left + bb.width / 2, cy = bb.top + bb.height / 2;
              const on = (y) => { const h = document.elementFromPoint(cx, y); return !!h && (h === el || el.contains(h)); };
              let up = 0; while (up < 40 && on(cy - up - 0.5)) up += 0.5;
              let dn = 0; while (dn < 40 && on(cy + dn + 0.5)) dn += 0.5;
              return up + dn;
            };
            const rows = [...document.querySelectorAll('#gorder .porder-row')].map((r) => {
              r.scrollIntoView({ block: 'center', behavior: 'instant' });
              const name = r.querySelector('.porder-name').getBoundingClientRect();
              const upEl = r.querySelector('[data-oup]');
              const downEl = r.querySelector('[data-odown]');
              const up = upEl.getBoundingClientRect();
              const down = downEl.getBoundingClientRect();
              return { nameW: Math.round(name.width), nameTop: Math.round(name.top), upTop: Math.round(up.top), upReach: reachH(upEl), downReach: reachH(downEl), gap: Math.round(down.left - up.right) };
            });
            return { rows, over: document.documentElement.scrollWidth - innerWidth };
          });
          check(scaled.over <= 0, `360 at ${mode}: no horizontal overflow (${scaled.over})`);
          check(scaled.rows.every((r) => r.nameW >= 150 && r.upTop > r.nameTop && r.gap >= 10 && r.upReach >= 44 && r.downReach >= 44), `360 at ${mode}: Play from names keep full width and arrows stay below (${JSON.stringify(scaled.rows[0])})`);
          if (!useTextZoom) await page.locator('#gordercard').screenshot({ path: path.join(shots, 'play-from-notes-360-zoom.png') });
          check(!state.errors.length, `360 at ${mode}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    } finally { await zoomed.close(); }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
