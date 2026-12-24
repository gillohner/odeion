// No overlap, anywhere (STEWARD-UX-SETTINGS.md): every screen at 1440, 1024 and 390 px, light and
// dark, fails when
//   * the page scrolls sideways;
//   * an element's box spills out of its card, row or container (unless a box between them clips
//     it on purpose: overflow hidden/auto, ellipsis);
//   * two neighbours overlap (siblings in the same row or column; badges and overlays placed on
//     purpose with position absolute/fixed are left out; so is padding that paints nothing on a
//     box that is not a control and hands it back with a negative margin, as song rows do to fit
//     the focus ring inside their "…" clip).
// Screens: Home, the library pages, an album, a song, an artist, search, playlists, queue, zones,
// sources, radio, favourites, every Settings tab, every Sources tab, the now-playing overlay and a dialog.
//   npm install playwright@1.49.1 && npx playwright install chromium   (anywhere; run from there)
//   node tools/ui-overlap.js <api token> [http://127.0.0.1:7788]   (UI_SCHEMES=dark|light for one scheme)
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const TOKEN = process.argv[2] || ''; const BASE = process.argv[3] || 'http://127.0.0.1:7788';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// UI_SCHEMES=dark or light: one colour scheme only (CI runs each on its own runner); both by default
const SCHEMES = (process.env.UI_SCHEMES || 'dark,light').split(',').map((s) => s.trim()).filter(Boolean);
if (!SCHEMES.length || SCHEMES.some((s) => s !== 'dark' && s !== 'light')) { console.log(`UI_SCHEMES must be dark, light or both, not ${process.env.UI_SCHEMES}`); process.exit(2); }
const SETTINGS = ['accounts', 'home', 'quality', 'appearance', 'apps', 'nodehome', 'library', 'playback', 'discover', 'backup', 'import', 'about'];

const inspect = () => {
  const out = { scroll: document.documentElement.scrollWidth - innerWidth, spill: [], overlap: [] };
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;
  const text = (el) => (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30);
  const shown = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; const st = getComputedStyle(el); return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05 && !el.closest('[hidden],[aria-hidden="true"]'); };
  const placed = (el) => ['absolute', 'fixed', 'sticky'].includes(getComputedStyle(el).position);
  const clips = (el) => { const st = getComputedStyle(el); return /(hidden|auto|scroll|clip)/.test(st.overflowX + st.overflow) || st.textOverflow === 'ellipsis'; };
  // The box a neighbour can be seen (or clicked) in. A box that is not a control and paints nothing
  // in its padding (no background, border or shadow) may pad itself and hand the room back with an
  // equal negative margin: song rows do that so a link's focus ring fits inside their "…" clip,
  // and that padding reaches into the next line while the text does not. Only such a side is
  // measured at the content edge; every other box is measured whole. A pointer cursor makes a box a
  // control only where its parent's cursor is not a pointer too: the one a clickable row hands down
  // (a library song row plays on a click) doesn't make the row's name lines controls.
  const seenBox = (el) => {
    const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
    const ownPointer = st.cursor === 'pointer' && !(el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer');
    const control = ownPointer || el.matches('a, button, input, select, textarea, label, summary, [role], [tabindex], [contenteditable]');
    const paints = st.backgroundImage !== 'none' || !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(st.backgroundColor) || st.boxShadow !== 'none'
      || ['Top', 'Right', 'Bottom', 'Left'].some((k) => parseFloat(st[`border${k}Width`]) > 0);
    if (control || paints) return r;
    const given = (k) => { const p = parseFloat(st[`padding${k}`]) || 0; return p > 0 && (parseFloat(st[`margin${k}`]) || 0) <= -p + 0.5 ? p : 0; };
    return { left: r.left + given('Left'), right: r.right - given('Right'), top: r.top + given('Top'), bottom: r.bottom - given('Bottom') };
  };
  const CONTAINERS = '.card, .set-rows, .set-row, .list-row, .track, .tile, .notice, .player, .chip, .btn, .dialog, .popover, .np-page, .set-nav, .toolbar, .section-head';
  const roots = [document.querySelector('#main'), document.querySelector('.player'), document.querySelector('#overlay:not([hidden])'), ...document.querySelectorAll('dialog[open], .popover')].filter(Boolean);
  const seen = new Set();
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      if (seen.has(el) || !shown(el) || el.closest('svg') || placed(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      // 1. spill out of the nearest container (unless something between them clips)
      let c = el.parentElement; let clipped = false;
      while (c && c !== document.body) { if (clips(c)) { clipped = true; break; } if (c.matches(CONTAINERS)) break; c = c.parentElement; }
      if (!clipped && c && c !== document.body && c.matches(CONTAINERS)) {
        const cr = c.getBoundingClientRect();
        if (r.right > cr.right + 1.5 || r.left < cr.left - 1.5) out.spill.push(`${name(el)} “${text(el)}” spills ${Math.round(Math.max(r.right - cr.right, cr.left - r.left))} px out of ${name(c)}`);
      }
      // 2. neighbours that overlap
      const kids = [...el.children].filter((k) => shown(k) && !placed(k) && !k.closest('svg') && k.tagName !== 'BR');
      const boxes = kids.map(seenBox);
      for (let i = 0; i < kids.length; i++) {
        const a = boxes[i];
        for (let j = i + 1; j < kids.length; j++) {
          const b = boxes[j];
          const w = Math.min(a.right, b.right) - Math.max(a.left, b.left); const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (w > 2 && h > 2) out.overlap.push(`${name(kids[i])} “${text(kids[i])}” and ${name(kids[j])} “${text(kids[j])}” overlap (${Math.round(w)}×${Math.round(h)})`);
        }
      }
    }
  }
  out.spill = [...new Set(out.spill)].slice(0, 12); out.overlap = [...new Set(out.overlap)].slice(0, 12);
  return out;
};

(async () => {
  const api = async (path) => { const r = await fetch(BASE + '/v1' + path, { headers: TOKEN ? { authorization: 'Bearer ' + TOKEN } : {} }); return r.ok ? r.json() : null; };
  const albums = (await api('/library/albums?limit=1')) || []; const artists = (await api('/library/artists')) || []; const tracks = ((await api('/library/tracks?limit=1')) || { tracks: [] }).tracks;
  const screens = [['Home', '/'], ['Albums', '/albums'], ['Artists', '/artists'], ['Tracks', '/tracks'], ['Genres', '/genres'], ['Collections', '/playlists'], ['Bookmarks', '/favourites'], ['Queue', '/queue'], ['Zones', '/zones'], ['Sources', '/sources'], ['Radio', '/radio'], ['Search', '/search?q=love&in=library'],
    ...(albums[0] ? [['Album', `/album/lib-${albums[0].id}`]] : []), ...(artists[0] ? [['Artist', `/artist/lib-${artists[0].id}`]] : []), ...(tracks[0] ? [['Song', `/song/lib-${tracks[0].id}`]] : []),
    ['Settings', '/settings'], ...SETTINGS.map((t) => [`Settings › ${t}`, `/settings/${t}`]),
    // Every Sources tab (STEWARD-UX-SOURCES.md)
    ...['library', ...((await api('/sources')) || []).map((x) => x.id)].map((id) => [`Sources › ${id}`, `/sources/${id}`])];
  const browser = await chromium.launch();
  const problems = [];
  for (const scheme of SCHEMES) {
    for (const [w, h] of [[1440, 900], [1024, 768], [390, 844]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, reducedMotion: 'reduce' });
      await ctx.addInitScript((t) => { localStorage.setItem('pm.token', t); localStorage.setItem('pm.zone', 'browser'); HTMLMediaElement.prototype.play = async function () {}; }, TOKEN);
      const p = await ctx.newPage();
      const check = async (label) => {
        await p.evaluate(() => { document.querySelectorAll('details.set-adv').forEach((d) => { d.open = true; }); }); // (Settings' Advanced parts too)
        const r = await p.evaluate(inspect); const at = `${label} ${w} ${scheme}`;
        if (r.scroll > 1) problems.push(`${at}: the page scrolls sideways by ${r.scroll} px`);
        for (const x of r.spill) problems.push(`${at}: ${x}`);
        for (const x of r.overlap) problems.push(`${at}: ${x}`);
      };
      for (const [label, path] of screens) {
        await p.goto(BASE + path); await p.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await sleep(900);
        await check(label);
      }
      // The now-playing overlay and a dialog
      await p.goto(BASE + '/tracks'); await sleep(1200);
      const play = await p.$('.track [data-act="play"]'); if (play) { await p.hover('.track'); await play.dispatchEvent('click').catch(() => {}); /* (a phone's row play button takes only the keyboard: pressed directly) */ await sleep(700); await p.keyboard.press('n'); await sleep(900); await check('Now playing'); await p.keyboard.press('Escape'); await sleep(300); }
      const more = await p.$('.track [data-act="more"]'); if (more) { await p.hover('.track'); await more.click().catch(() => {}); await sleep(500); await check('Track menu'); await p.keyboard.press('Escape'); }
      await ctx.close();
    }
  }
  await browser.close();
  for (const x of problems) console.log('OVERLAP ' + x);
  if (problems.length) { console.log(`${problems.length} problems`); process.exit(1); }
  console.log(`no overlap, no spill, no sideways scroll (${SCHEMES.join(' and ')})`);
})();
