// Collection Select mode on phones (card rows hide Open/More and toggle on row tap, and Layout > Phone
// hides row actions like narrow phones), On this node only Remove reach on Layout > Phone without
// More stealing its edge, and item page "N more" sources 44 px target + non-breaking arrow before ->.
//   node tools/ui-phone-collection-select-and-sources.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-collection-select-and-sources-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const SONG = fx.SONG;
const SONG2 = fx.SONG2;
const LINK = fx.LINK;

const col = { ...fx.summary, id: 'c1', name: 'Music and notes', items: 3 };
const detail = {
  summary: col,
  playlist: { ...col, items: [{ uri: SONG }, { uri: SONG2 }, { uri: LINK }] },
  tracks: [fx.track, fx.track2, null],
  entries: [{ kind: 'track', uri: SONG }, { kind: 'track', uri: SONG2 }, { kind: 'link', uri: LINK }],
  local_tracks: [fx.track],
};
const playFrom = {
  order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
  own_order: false,
  items: [
    { index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
    { index: 1, uri: SONG2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', track_id: 2, plays_from: null, reason: 'Not on your connected services', sources: [] },
    { index: 2, uri: LINK, plays_from: null, sources: [] },
  ],
};

const songPg = {
  ...fx.itemPage('song', 'lib-1', [fx.track]),
  link: 'https://example.com/song/lib-1',
  also_on: [
    { source: 'qobuz', label: 'Qobuz', page: 'qobuz-123', uri: 'https://play.qobuz.com/track/123', url: 'https://play.qobuz.com/track/123' },
    { source: 'tidal', label: 'TIDAL', page: 'tidal-123', uri: 'https://tidal.com/track/123', url: 'https://tidal.com/track/123' },
    { source: 'deezer', label: 'Deezer', page: 'deezer-123', uri: 'https://www.deezer.com/track/123', url: 'https://www.deezer.com/track/123' },
  ],
};

const fixtures = {
  '/playlists': { body: [col] },
  '/playlists/c1': { body: detail },
  '/playlists/c1/play-from': { body: playFrom },
  '/sources': { body: [{ id: 'qobuz', name: 'Qobuz', enabled: true, healthy: true }] },
  '/play-order': { body: { order: ['library', 'qobuz'], services: [{ id: 'library', name: 'Your library', connected: true }, { id: 'qobuz', name: 'Qobuz', connected: true }] } },
  '/favourites': { body: { uris: [`track:${fx.track.id}`, `track:${fx.track2.id}`], tracks: [fx.track, fx.track2], albums: [], artists: [], other: [] } },
  '/item/song/lib-1': { body: songPg },
};

const reachOf = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el || !el.getClientRects().length) return null;
  const r = el.getBoundingClientRect();
  let w = r.width;
  let h = r.height;
  for (const p of ['::before', '::after']) {
    const b = getComputedStyle(el, p);
    if (b && b.content && b.content !== 'none' && b.position === 'absolute') {
      const pw = parseFloat(b.width);
      const ph = parseFloat(b.height);
      const cw = !isNaN(pw) && b.width.endsWith('px') ? pw : r.width - (parseFloat(b.left) || 0) - (parseFloat(b.right) || 0);
      const ch = !isNaN(ph) && b.height.endsWith('px') ? ph : r.height - (parseFloat(b.top) || 0) - (parseFloat(b.bottom) || 0);
      if (cw > w) w = cw;
      if (ch > h) h = ch;
    }
  }
  return { w, h, dw: r.width, dh: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
}, sel);

async function runPhone(browser, { width, android = false, zoom = 100, layout = null }) {
  const at = `${width}${android ? ' Android' : ''}${zoom !== 100 ? ` zoom ${zoom}%` : ''}${layout ? ` Layout>${layout}` : ''}`;
  const isTouch = !layout;
  const { context, page, state } = await fx.create(browser, width, {
    mobile: isTouch,
    touch: isTouch,
    fixtures,
    tracks: [fx.track, fx.track2],
    collections: [col],
  });
  try {
    if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
    if (layout) await context.addInitScript((l) => { localStorage.setItem('pm.layout', l); }, layout);

    // 1. Collection detail: Select hides card Open/More and row tap toggles card checkbox; #pllocal Remove reach
    await fx.go(page, '/playlist/c1');
    if (zoom !== 100) await page.addStyleTag({ content: `html { text-size-adjust: ${zoom}% !important; -webkit-text-size-adjust: ${zoom}% !important; }` });
    await page.waitForSelector('#plsongs .card-row');
    await page.waitForSelector('#pllocal [data-lrm]');
    if (width === 360 && !android && !layout) {
      const plHero = await page.evaluate(() => {
        const art = document.querySelector('#main > .hero > .art')?.getBoundingClientRect();
        const h1 = document.querySelector('#main > .hero h1')?.getBoundingClientRect();
        return art && h1 ? { artW: Math.round(art.width), beside: h1.left >= art.right - 1, stacked: h1.top >= art.bottom - 1, ov: document.documentElement.scrollWidth - document.documentElement.clientWidth } : null;
      });
      check(plHero && plHero.ov <= 0 && (zoom === 200 ? (plHero.artW === 96 && plHero.stacked) : (plHero.artW === 112 && plHero.beside)), `${at}: collection hero ${zoom === 200 ? 'stacks cover above title at 200%' : 'keeps 112 px side-by-side layout'} (${JSON.stringify(plHero)})`);
    }

    await page.locator('#pllocal [data-lrm]').scrollIntoViewIfNeeded();
    const lrmReach = await page.evaluate(() => {
      const el = document.querySelector('#pllocal [data-lrm]');
      if (!el || !el.getClientRects().length) return null;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const b = el.getBoundingClientRect();
      const cx = b.left + b.width / 2;
      const cy = b.top + b.height / 2;
      const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
      const out = (sx, sy) => { let d = 0; while (d < 60 && on(cx + sx * (d + 0.5), cy + sy * (d + 0.5))) d += 0.5; return d; };
      return { w: +(out(-1, 0) + out(1, 0)).toFixed(1), h: +(out(0, -1) + out(0, 1)).toFixed(1), dw: b.width, dh: b.height };
    });
    check(!!lrmReach && lrmReach.w >= 44 && lrmReach.h >= 44, `${at}: #pllocal Remove button reaches >= 44x44 (${lrmReach ? `${lrmReach.w}x${lrmReach.h}` : 'missing'})`);
    const lrmHits = await page.evaluate(() => {
      const lrm = document.querySelector('#pllocal [data-lrm]');
      const smore = document.querySelector('#pllocal [data-smore]');
      lrm.scrollIntoView({ block: 'center', behavior: 'instant' });
      const lr = lrm.getBoundingClientRect();
      const sr = smore.getBoundingClientRect();
      const y = (lr.top + lr.bottom) / 2;
      const hitAt = (x, py) => {
        const el = document.elementFromPoint(x, py);
        const btn = el && el.closest('button');
        return btn ? (btn === lrm ? 'lrm' : btn === smore ? 'smore' : 'other') : 'none';
      };
      return {
        ownRight: hitAt(lr.right - 1, y),
        gapLeft: hitAt(lr.right + 1, y),
        smoreLeft: hitAt(sr.left + 1, y),
        smoreGap: hitAt(sr.left - 1, y),
      };
    });
    check(lrmHits.ownRight === 'lrm' && lrmHits.smoreLeft === 'smore' && lrmHits.gapLeft !== 'smore' && lrmHits.smoreGap !== 'smore', `${at}: #pllocal Remove edge and gap are not stolen by More (${JSON.stringify(lrmHits)})`);

    await page.click('#plsongs [data-selstart]');
    await page.waitForSelector('.selbar');
    const cardDuringSel = await page.evaluate(() => {
      const card = document.querySelector('#plsongs .card-row');
      const open = card && card.querySelector('a.btn');
      const cmore = card && card.querySelector('[data-cmore]');
      const smore = document.querySelector('#plsongs [data-smore]');
      return {
        openShown: !!(open && open.getClientRects().length),
        cmoreShown: !!(cmore && cmore.getClientRects().length),
        smoreShown: !!(smore && smore.getClientRects().length),
        // (the list may clip a row that is too wide, so the row and its parts are measured too)
        over: Math.round(Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth), ...[card, ...card.children].filter((n) => n.getClientRects().length).map((n) => n.getBoundingClientRect().right - document.documentElement.clientWidth))),
      };
    });
    check(!cardDuringSel.openShown && !cardDuringSel.cmoreShown && !cardDuringSel.smoreShown && cardDuringSel.over <= 0, `${at}: collection Select hides card Open/More and song More without overflow (${JSON.stringify(cardDuringSel)})`);

    // Tap/click the card row name area to toggle its checkbox
    await page.locator('#plsongs .card-row .name').click();
    const count1 = (await page.locator('.selbar .selcount').textContent()).trim();
    check(count1 === '1 item selected', `${at}: tapping card row body selects it (${count1})`);
    await page.locator('#plsongs .card-row .name').click();
    const count0 = (await page.locator('.selbar .selcount').textContent()).trim();
    check(count0 === '0 songs selected', `${at}: tapping card row body again unselects it (${count0})`);

    await page.screenshot({ path: path.join(SHOTS, `collection-select-${at.replace(/[^a-z0-9]+/gi, '-')}.png`) });
    await page.click('.selbar [data-sel="cancel"]');

    // Bookmarks .track rows in Layout > Phone during Select hide .row-actions without wrapping columns
    if (layout === 'phone') {
      await fx.go(page, '/favourites');
      await page.waitForSelector('#favsongs [data-selstart]');
      await page.click('#favsongs [data-selstart]');
      await page.waitForSelector('.selbar');
      const favTrack = await page.evaluate(() => {
        const row = document.querySelector('#favsongs .track');
        const acts = row && row.querySelector('.row-actions');
        const main = row && row.querySelector('.main-col');
        const fmt = row && row.querySelector('.fmt-col');
        const dur = row && row.querySelector('.dur');
        const mr = main && main.getBoundingClientRect();
        const fr = fmt && fmt.getBoundingClientRect();
        const dr = dur && dur.getBoundingClientRect();
        return {
          hasActs: !!acts,
          actsHidden: !!acts && !acts.getClientRects().length,
          sameRow: !!mr && !!dr && Math.abs((mr.top + mr.bottom) / 2 - (dr.top + dr.bottom) / 2) < 12 && (!fr || !fr.height || Math.abs((mr.top + mr.bottom) / 2 - (fr.top + fr.bottom) / 2) < 12),
          over: Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)),
        };
      });
      check(favTrack.hasActs && favTrack.actsHidden && favTrack.sameRow && favTrack.over <= 0, `${at}: Bookmarks Select hides .track .row-actions on one row (${JSON.stringify(favTrack)})`);
      await page.click('.selbar [data-sel="cancel"]');
    }

    // 2. Song item page: [data-srcmore] 44x44 unobstructed reach + no neighbour stealing + #iglobal arrow stays attached
    await fx.go(page, '/song/lib-1');
    if (zoom !== 100) await page.addStyleTag({ content: `html { text-size-adjust: ${zoom}% !important; -webkit-text-size-adjust: ${zoom}% !important; }` });
    await page.waitForSelector('[data-srcmore]');
    await page.waitForSelector('#iglobal');
    await page.waitForSelector('#iartist[data-credit-id]');

    const srcMoreReach = await reachOf(page, '[data-srcmore]');
    check(!!srcMoreReach && srcMoreReach.w >= 44 && srcMoreReach.h >= 44, `${at}: "2 more" sources button reaches >= 44x44 (${srcMoreReach ? `${srcMoreReach.w.toFixed(1)}x${srcMoreReach.h.toFixed(1)}` : 'missing'})`);

    const heroHits = await page.evaluate(() => {
      const hitIs = (el, x, y) => {
        const a = document.elementFromPoint(x, y);
        return !!a && (a === el || el.contains(a));
      };
      const sm = document.querySelector('[data-srcmore]');
      sm.scrollIntoView({ block: 'center', behavior: 'instant' });
      const sr = sm.getBoundingClientRect();
      const cy = (sr.top + sr.bottom) / 2;
      const cx = (sr.left + sr.right) / 2;
      const srcLinks = [...document.querySelectorAll('#ialso > .src :is(a, button)')].filter((el) => el.getClientRects().length);
      const srcRowAbove = [...document.querySelectorAll('#ialso > .src')].some((el) => { const r = el.getBoundingClientRect(); return cx >= r.left - 2 && cx <= r.right + 2 && r.bottom <= sr.top + 1; });
      const srcmoreCenter = hitIs(sm, cx, cy);
      const srcmoreTop = srcRowAbove || hitIs(sm, cx, cy - 21);
      const srcmoreBottom = hitIs(sm, cx, cy + 21);
      const srcmoreLeft = hitIs(sm, cx - 21, cy);
      const srcmoreRight = hitIs(sm, cx + 21, cy);
      const srcOwnLinks = srcLinks.every((el) => { el.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return hitIs(el, (r.left + r.right) / 2, (r.top + r.bottom) / 2); });
      const g = document.querySelector('#iglobal');
      g.scrollIntoView({ block: 'center', behavior: 'instant' });
      const gr = g.getClientRects()[0];
      const iglobalCenter = hitIs(g, (gr.left + gr.right) / 2, (gr.top + gr.bottom) / 2);
      const iglobalTopReach = hitIs(g, (gr.left + gr.right) / 2, gr.top - 4);
      const arEl = document.querySelector('#iartist');
      arEl.scrollIntoView({ block: 'center', behavior: 'instant' });
      const ar = arEl.getClientRects()[0];
      const artistCenter = hitIs(arEl, (ar.left + ar.right) / 2, (ar.top + ar.bottom) / 2);
      const alEl = document.querySelector('#ialbum');
      alEl.scrollIntoView({ block: 'center', behavior: 'instant' });
      const al = alEl.getClientRects()[0];
      const albumCenter = hitIs(alEl, (al.left + al.right) / 2, (al.top + al.bottom) / 2);
      return {
        srcmoreCenter,
        srcmoreTop,
        srcmoreBottom,
        srcmoreLeft,
        srcmoreRight,
        srcOwnLinks,
        iglobalCenter,
        iglobalTopReach,
        artistCenter,
        albumCenter,
      };
    });
    check(heroHits.srcmoreCenter && heroHits.srcmoreTop && heroHits.srcmoreBottom && heroHits.srcmoreLeft && heroHits.srcmoreRight && heroHits.srcOwnLinks && heroHits.iglobalCenter && heroHits.iglobalTopReach && heroHits.artistCenter && heroHits.albumCenter, `${at}: "2 more" has full 44x44 unobstructed reach and leaves .src/All about/Artist/Album taps intact (${JSON.stringify(heroHits)})`);

    // Verify arrow never wraps alone onto its own line
    const arrowCheck = await page.evaluate(() => {
      const g = document.querySelector('#iglobal');
      const range = document.createRange();
      range.selectNodeContents(g);
      const rects = [...range.getClientRects()];
      const last = rects[rects.length - 1];
      const text = g.textContent;
      // Check trailing non-breaking space + arrow in source text and that last line isn't just the 1-char arrow width
      return { hasNbsp: /\u00a0→$/.test(text), lastWidth: last ? last.width : 0, lines: rects.length };
    });
    check(arrowCheck.hasNbsp && arrowCheck.lastWidth > 26, `${at}: "All about this song" keeps non-breaking space before arrow (${JSON.stringify(arrowCheck)})`);

    await page.screenshot({ path: path.join(SHOTS, `song-sources-${at.replace(/[^a-z0-9]+/gi, '-')}.png`) });
    await page.click('[data-srcmore]');
    await page.waitForSelector('#ialso .srcrest:not([hidden])');
    const restCount = await page.locator('#ialso .srcrest .src').count();
    check(restCount === 2, `${at}: tapping "2 more" expands remaining ${restCount} sources`);

    if (width === 360 && !android && !layout) {
      const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
      await context.route(`**/v1/profiles/${PK}`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: PK, name: 'Bob Listener With Long Name', known: true, you: false, following: false, followers: 12, following_count: 5, bio: 'Ambient collector.', profile_url: `https://pubky.app/profile/${PK}`, links: [], tags: [['ambient', 5]], tagged: [] }) }));
      await context.route(`**/v1/shared/${PK}/playlists`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: '0035WKVKQDHSM', name: 'Night Tapes', items: 2 }]) }));
      await fx.go(page, `/person/${PK}`);
      if (zoom !== 100) await page.addStyleTag({ content: `html { text-size-adjust: ${zoom}% !important; -webkit-text-size-adjust: ${zoom}% !important; }` });
      await page.waitForSelector('#pfollow');
      const ph = await page.evaluate(() => {
        const artEl = document.querySelector('#main > .hero.person > .art');
        const art = artEl?.getBoundingClientRect();
        const txt = artEl?.querySelector('span')?.firstChild;
        let gr = null;
        if (txt) { const range = document.createRange(); range.selectNodeContents(txt); gr = range.getBoundingClientRect(); }
        const h1 = document.querySelector('#main > .hero.person h1')?.getBoundingClientRect();
        const fol = document.querySelector('#pfollow')?.getBoundingClientRect();
        const sh = document.querySelector('#pshared')?.getBoundingClientRect();
        return art && h1 && fol && sh ? { artW: Math.round(art.width), monoFits: !gr || (gr.top >= art.top + 4 && gr.bottom <= art.bottom - 4 && gr.left >= art.left + 4 && gr.right <= art.right - 4), beside: h1.left >= art.right - 1, stacked: h1.top >= art.bottom - 1, followBottom: Math.round(fol.bottom), sharedTop: Math.round(sh.top), ov: document.documentElement.scrollWidth - document.documentElement.clientWidth } : null;
      });
      check(ph && ph.ov <= 0 && ph.monoFits && (zoom === 200 ? (ph.artW === 96 && ph.stacked) : (ph.artW === 112 && ph.beside && ph.followBottom <= 500 && ph.sharedTop <= 540)), `${at}: person hero ${zoom === 200 ? 'stacks avatar above name at 200%' : 'uses compact 112 px hero keeping Follow and Shared on first screen'} (${JSON.stringify(ph)})`);
    }

    check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function runDesktop(browser) {
  const { context, page, state } = await fx.create(browser, 1280, {
    fixtures,
    tracks: [fx.track, fx.track2],
    collections: [col],
  });
  try {
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plsongs .card-row');
    await page.click('#plsongs [data-selstart]');
    await page.waitForSelector('.selbar');
    const desktopCard = await page.evaluate(() => {
      const card = document.querySelector('#plsongs .card-row');
      return {
        openShown: !!(card.querySelector('a.btn') && card.querySelector('a.btn').getClientRects().length),
        cmoreShown: !!(card.querySelector('[data-cmore]') && card.querySelector('[data-cmore]').getClientRects().length),
      };
    });
    check(desktopCard.openShown && desktopCard.cmoreShown, `1280 desktop: collection Select keeps card Open and More visible (${JSON.stringify(desktopCard)})`);
    await page.click('.selbar [data-sel="cancel"]');
    check(!state.errors.length, `1280 desktop: no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
  try {
    await runPhone(browser, { width: 320 });
    await runPhone(browser, { width: 360 });
    await runPhone(browser, { width: 360, android: true });
    await runPhone(browser, { width: 412 });
    await runPhone(browser, { width: 360, zoom: 200 });
    await runPhone(browser, { width: 800, layout: 'phone' });
    await runDesktop(browser);
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
