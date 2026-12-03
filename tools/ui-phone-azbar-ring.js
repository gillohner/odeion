// Albums and Artists: under 720 px the A–Z row scrolls sideways, and its scroll box cut the keyboard
// focus ring drawn 2 px outside a letter: the ring's top was gone on every letter (at 650 px its
// bottom too, the row being only as tall as a letter), and its left side on A, its right side on Z.
// The ring is now drawn inside the letter at every width, as the side menu's. For each letter reached
// by Tab: the ring is drawn and lies wholly inside the row's box (sideways only when the letter
// itself is whole there). At 360 and 412 px (phone, in a browser and with the Android app's stub),
// 650 px (a narrow desktop window, the row scrolls) and 1024 px (the row wraps).
// Real app assets, isolated API fixtures; no node or network.
//   node tools/ui-phone-azbar-ring.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-azbar-ring-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 52 names, two for each letter: the A–Z row shows all 26
const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const names = L.flatMap((l) => [`${l}lpha ${l}`, `${l}eta ${l}`]);
const artists = names.map((n, i) => ({ id: i + 1, name: n, albums: 1, tracks: 1 }));
const albums = names.map((t, i) => ({ id: i + 1, title: t, album_artist: `Band ${i + 1}`, year: 2000, tracks: 1 }));
const fixtures = { '/library/albums': { body: albums }, '/library/albums/formats': { body: [] }, '/library/artists': { body: artists },
  '/library/stats': { body: { tracks: 52, albums: 52, artists: 52, files: 52, missing_files: 0, total_duration_ms: 0 } } };

// The focused letter's ring against the row's box (a scroll box clips at its padding box; the row has no border)
const ring = () => {
  const a = document.activeElement, row = document.querySelector('.azbar');
  if (!a || !row || a.parentElement !== row) return null;
  const cs = getComputedStyle(a), rs = getComputedStyle(row);
  const w = parseFloat(cs.outlineWidth) || 0, out = w + (parseFloat(cs.outlineOffset) || 0);
  const c = a.getBoundingClientRect(), b = row.getBoundingClientRect();
  const clips = rs.overflowX !== 'visible';
  const whole = c.left >= b.left - 0.5 && c.right <= b.right + 0.5;
  const cut = !clips ? [] : [c.top - out < b.top - 0.5 && 'top', c.bottom + out > b.bottom + 0.5 && 'bottom',
    whole && c.left - out < b.left - 0.5 && 'left', whole && c.right + out > b.right + 0.5 && 'right'].filter(Boolean);
  return { l: a.dataset.az, drawn: cs.outlineStyle !== 'none' && w >= 2, clips, cut, out };
};

(async () => {
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
  try {
    const runs = [[360, false], [360, true], [412, false], [412, true], [650, false], [1024, false]];
    for (const [width, android] of runs) for (const view of ['albums', 'artists']) {
      const at = `${width} ${android ? 'Android' : 'browser'} ${view}`;
      const { context, page } = await fx.create(browser, width, { mobile: width < 600, fixtures });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, `/${view}`);
        const drawn = await page.waitForSelector('.azbar .az', { timeout: 8000 }).then(() => true, () => false);
        check(drawn, `${at}: the A–Z row is drawn`);
        if (!drawn) continue;
        await sleep(300);
        const row = await page.evaluate(() => { const r = document.querySelector('.azbar'); return { shell: document.documentElement.dataset.shell, n: r.children.length, clips: getComputedStyle(r).overflowX !== 'visible' }; });
        // (the case is real: under 720 px the row is a scroll box that cuts what is outside it)
        check(row.n === 26 && row.clips === (width <= 720) && (row.shell === 'phone') === (width < 600), `${at}: 26 letters, a scroll box ${width <= 720 ? '' : 'not '}(${JSON.stringify(row)})`);

        for (let i = 0; i < 80; i++) { await page.keyboard.press('Tab'); if (await page.evaluate(() => document.activeElement?.matches('.azbar .az'))) break; }
        let r = await page.evaluate(ring);
        check(r?.l === 'A', `${at}: Tab reaches the row's first letter (${r?.l})`);
        if (width === 360 && !android) {
          // the row's first letter with its ring, for the eye
          await sleep(200);
          const box = await page.evaluate(() => { const b = document.querySelector('.azbar').getBoundingClientRect(); return { x: 0, y: Math.max(0, b.top - 60), width: innerWidth, height: 120 }; });
          await page.screenshot({ path: path.join(SHOTS, `ring-a-${width}-${view}.png`), clip: box });
        }
        const bad = []; const plain = []; const seq = []; let shot = false;
        for (let i = 0; i < 26 && r; i++) {
          seq.push(r.l);
          if (!r.drawn) plain.push(r.l);
          if (r.cut.length) {
            bad.push(`${r.l} ${r.cut.join('/')}`);
            if (!shot) { shot = true; await page.screenshot({ path: path.join(SHOTS, `cut-${width}-${android ? 'android' : 'browser'}-${view}.png`) }); }
          }
          await page.keyboard.press('Tab'); await sleep(40);
          r = await page.evaluate(ring);
        }
        // (each Tab lands on the next letter: a Tab that stays put would count 26 too)
        check(seq.join('') === L.join(''), `${at}: Tab goes through all 26 letters, A to Z in turn (${seq.join('')})`);
        check(!plain.length, `${at}: every letter reached shows a focus ring${plain.length ? ` (none on ${plain.join(' ')})` : ''}`);
        check(!bad.length, `${at}: no letter's focus ring is cut by the row${bad.length ? ` (${bad.join(', ')})` : ''}`);
        if (!android && width !== 1024) {
          // Forced colours (Windows contrast themes): the chosen letter is marked by a ring inside it as
          // well, so the focus ring is a double line there, and the chosen letter with the focus shows it
          await page.emulateMedia({ forcedColors: 'active' });
          await page.click('.azbar .az[data-az="B"]'); await sleep(200);
          await page.evaluate(() => document.querySelector('.azbar .az[data-az="B"]').focus());
          await page.keyboard.press('Tab'); await sleep(100);
          const style = (l) => page.evaluate((l) => { const s = getComputedStyle(document.querySelector(`.azbar .az[data-az="${l}"]`)); return `${s.outlineStyle} ${s.outlineWidth}${s.textDecorationLine.includes('underline') ? ' underlined' : ''}`; }, l);
          const c = await page.evaluate(ring); const b = await style('B'); const cs = await style('C');
          check(c?.l === 'C' && cs.startsWith('double') && !cs.endsWith('underlined') && !c.cut.length && b.startsWith('solid'), `${at} forced colours: the focused letter's ring is a whole double line, the chosen letter's mark a single one (C ${cs} ${JSON.stringify(c?.cut)}, B ${b})`);
          check(b.endsWith('underlined'), `${at} forced colours: the chosen letter is underlined (B ${b})`);
          await page.keyboard.press('Shift+Tab'); await sleep(100);
          const bf = await page.evaluate(ring); const bs = await style('B');
          check(bf?.l === 'B' && bs.startsWith('double') && !bf.cut.length, `${at} forced colours: the chosen letter with the focus shows the double line (${bf?.l} ${bs})`);
          // (and stays underlined, so a focused chosen letter differs from the focused C above)
          check(bf?.l === 'B' && bs.endsWith('underlined'), `${at} forced colours: the chosen letter with the focus keeps its underline (${bs})`);
          await page.emulateMedia({ forcedColors: 'none' });
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
