// Phone layout and 44 px touch targets for Radio station rows, Confirm matches release links
// and Not this buttons, and Settings › Play from drag grips, keeping desktop compact.
// Real candidate assets, isolated responses: node tools/ui-phone-radio-identify-playfrom.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-radio-identify-playfrom-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const REL = '1a5b6a49-4c4f-4d18-9e3d-1c4d1b0a7a3e';
const rec = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const idTrack = (id, no, title, folder) => ({ id, title, artists: [{ name: 'Band' }], track_no: no, disc_no: null, duration_ms: (200 + no) * 1000, file: { path: `/music/${folder}/${String(no).padStart(2, '0')} ${title}.flac` } });
const idOpt = (id, trackId, recording, source, score, release, title) => ({ id, track_id: trackId, recording_mbid: recording, release_mbid: release, title, artist: 'Band', release_title: release ? 'Album' : null, score, source });

const stations = [
  { id: 'st1', name: 'SomaFM Groove Salad: Ambient & Downtempo Beats', country: 'US', codec: 'MP3', bitrate: 128, url: 'https://somafm.com/groovesalad.pls', homepage: 'https://somafm.com/groovesalad/', tags: ['ambient', 'electronic'] },
  { id: 'st2', name: 'FIP Radio', country: 'FR', codec: 'AAC', bitrate: 192, url: 'https://fip.fr/stream', homepage: '', tags: ['eclectic'] },
];
const searchStations = [
  { id: 'st3', name: 'Radio Paradise Main Mix (FLAC)', country: 'US', codec: 'FLAC', bitrate: 0, url: 'https://radioparadise.com/flac', homepage: 'https://radioparadise.com', tags: ['eclectic', 'rock'] },
  stations[0],
];
const services = [
  { id: 'library', name: 'Your library', connected: true },
  { id: 'qobuz', name: 'Qobuz', connected: true },
  { id: 'spotify', name: 'Spotify', connected: true, note: 'plays on a Spotify Connect device' },
  { id: 'jamendo', name: 'Jamendo', connected: false, note: 'not connected' },
];

const fixtures = {
  '/radio/stations': { body: { stations } },
  '/radio/search': { body: { stations: searchStations } },
  '/radio/play': { body: {} },
  '/library/suggestions/albums': {
    body: {
      songs: 2, files: 2,
      albums: [{
        key: '/music/Band/Album', album: 'Album', artist: 'Band', release: { mbid: REL, title: 'Journey Through Time: The Complete Collected Recordings', songs: 2 }, ready: 1, conflicts: 1,
        songs: [
          { track: idTrack(11, 1, 'Song 1', 'Band/Album'), options: [idOpt(101, 11, rec(1), 'album', 0.95, REL, 'Song 1')], status: 'single', pick: 101 },
          { track: idTrack(13, 3, 'Song 3', 'Band/Album'), options: [idOpt(104, 13, rec(9), 'fingerprint', 0.96, null, 'Song 3 (Live)'), idOpt(103, 13, rec(3), 'album', 0.95, REL, 'Song 3')], status: 'conflict', pick: null },
        ],
      }],
      next: null,
    },
  },
  '/library/identify': { body: { phase: 'needs_review', progress: { running: false, total: 30, done: 30, identified: 20, suggested: 6, unknown: 4, errors: 0, finished_at: 1 }, counts: { total: 120, identified: 90, suggested: 6, unknown: 4, unchecked: 0, by: { tags: 10, album: 60, fingerprint: 8, you: 2, title_artist: 10 } }, acoustid: true, acoustid_own: true, acoustid_state: 'ok', write_ids: false } },
  '/play-order': { body: { order: services.map((s) => s.id), services } },
};

// How far anything is too wide: the page (against the layout's width: a phone's innerWidth grows with an
// overflow), its scroller and the lists and cards that cut off what sticks out
const wideScript = () => { window.tooWide = () => { const de = document.documentElement; const m = document.querySelector('main'); return Math.max(de.scrollWidth - de.clientWidth, ...[m, ...document.querySelectorAll('main .list, main .card, main .set-rows')].filter((e) => e && e.getClientRects().length).map((e) => e.scrollWidth - e.clientWidth)); }; };

async function openContext(browser, width, opts = {}) {
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, touch: !!opts.touch || width < 600, fixtures });
  await context.addInitScript(wideScript);
  if (opts.layoutPhone) await context.addInitScript(() => localStorage.setItem('pm.layout', 'phone'));
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
  return { context, page, state };
}
async function applyZoom(page, zoom, wideFont) {
  if (zoom) await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${zoom}%; text-size-adjust: ${zoom}%; }` });
  // (digits 0.8 em wide in whichever font this machine draws; DejaVu Sans, 0.64 em, still fits one row at 360 px)
  if (wideFont) await page.addStyleTag({ content: '* { font-size-adjust: ch-width 0.8 !important; }' });
}

// (the words' own height, to show that the enlarged text is on)
const textH = (page, sel) => page.evaluate((q) => { const r = document.createRange(); r.selectNodeContents(document.querySelector(q)); return Math.max(...[...r.getClientRects()].map((x) => x.height)); }, sel);

async function testRadio(browser, label, width, opts = {}) {
  const { context, page, state } = await openContext(browser, width, opts);
  try {
    await fx.go(page, '/radio');
    await page.waitForSelector('#rq');
    await applyZoom(page, opts.zoom, opts.wideFont);
    if (opts.zoom) { const h = await textH(page, '#rsearch'); check(h >= 24, `${label} radio: the text is enlarged (${h.toFixed(1)} px high)`); }
    await page.fill('#rq', 'paradise');
    await page.click('#rsearch');
    await page.waitForFunction(() => document.querySelectorAll('[data-st-row]').length === 4);
    await page.waitForTimeout(100);
    const phone = width < 600 || !!opts.layoutPhone;
    const data = await page.evaluate(() => {
      const list = document.querySelector('.list:has(> [data-st-row])');
      const probe = document.createElement('div');
      probe.style.cssText = 'position:absolute;visibility:hidden;width:calc(160px + 19ch)';
      list.appendChild(probe);
      const switchW = probe.getBoundingClientRect().width;
      const listW = list.clientWidth;
      probe.remove();
      const rows = [...document.querySelectorAll('[data-st-row]')];
      const overflow = tooWide();
      const out = [];
      for (const r of rows) {
        r.scrollIntoView({ block: 'center' });
        const play = r.querySelector('[data-st-play]');
        const grow = r.querySelector('.grow');
        const act = r.querySelector('[data-st-del], [data-st-save], .pill');
        const home = r.querySelector('a.icon-btn');
        const box = (el) => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          const bf = getComputedStyle(el, '::before');
          const hasBf = bf.content && bf.content !== 'none' && bf.position === 'absolute';
          const effW = hasBf ? b.width - Math.min(0, parseFloat(bf.left) || 0) - Math.min(0, parseFloat(bf.right) || 0) : b.width;
          const effH = hasBf ? b.height - Math.min(0, parseFloat(bf.top) || 0) - Math.min(0, parseFloat(bf.bottom) || 0) : b.height;
          const cx = b.left + b.width / 2;
          const cy = b.top + b.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return { w: b.width, h: b.height, effW, effH, top: b.top, bottom: b.bottom, left: b.left, right: b.right, selfHit: !!hit && (hit === el || el.contains(hit)) };
        };
        out.push({
          id: r.dataset.stRow,
          play: box(play),
          grow: box(grow),
          act: act ? { isBtn: act.tagName === 'BUTTON', ...box(act) } : null,
          home: box(home),
        });
      }
      return { overflow, listW, switchW, switched: listW < switchW, rows: out };
    });
    check(data.overflow <= 0, `${label} radio: no horizontal overflow (${data.overflow})`);
    check(data.rows.length === 4, `${label} radio: 4 station rows rendered (${data.rows.length})`);
    if (opts.wideFont) check(data.switched, `${label} radio: a wide font triggers the two-row switch (${data.listW.toFixed(1)} < ${data.switchW.toFixed(1)})`);
    if (phone) {
      const twoRow = width <= 340 || !!opts.zoom || !!opts.wideFont;
      for (const [idx, r] of data.rows.entries()) {
        if (twoRow) check(r.grow.w >= 155, `${label} radio (${idx} ${r.id}): .grow width ${r.grow.w.toFixed(1)} >= 155`);
        check(r.play.effW >= 43.5 && r.play.effH >= 43.5 && r.play.selfHit, `${label} radio (${idx} ${r.id}): Play ${r.play.effW.toFixed(1)}x${r.play.effH.toFixed(1)} >= 44, selfHit=${r.play.selfHit}`);
        if (r.act && r.act.isBtn) {
          check(r.act.effH >= 43.5 && r.act.effW >= 43.5 && r.act.selfHit, `${label} radio (${idx} ${r.id}): action btn ${r.act.effW.toFixed(1)}x${r.act.effH.toFixed(1)} >= 44, selfHit=${r.act.selfHit}`);
        }
        check(!!r.act, `${label} radio (${idx} ${r.id}): has Remove, Save or the saved mark`);
        if (width === 360 && !twoRow && r.act) check(r.act.top < r.grow.bottom, `${label} radio (${idx} ${r.id}): one row at 360 px (${r.act.top.toFixed(1)} < ${r.grow.bottom.toFixed(1)})`);
        if (twoRow && r.act) check(r.act.top >= r.grow.bottom - 1, `${label} radio (${idx} ${r.id}): action or saved mark sits cleanly below .grow (${r.act.top.toFixed(1)} >= ${r.grow.bottom.toFixed(1)})`);
        if (r.home) {
          check(r.home.effW >= 43.5 && r.home.effH >= 43.5 && r.home.selfHit, `${label} radio (${idx} ${r.id}): Homepage ${r.home.effW.toFixed(1)}x${r.home.effH.toFixed(1)} >= 44, selfHit=${r.home.selfHit}`);
          if (r.act) check(r.home.left >= r.act.right - 1, `${label} radio (${idx} ${r.id}): Homepage clear of action btn (${r.home.left.toFixed(1)} >= ${r.act.right.toFixed(1)})`);
        }
      }
      if (width === 320 || width === 360) {
        await page.evaluate(() => { const m = document.querySelector('#main'); if (m) m.scrollTop = 0; window.scrollTo(0, 0); });
        await page.screenshot({ path: path.join(SHOTS, `radio-${label.replace(/\s+/g, '-')}.png`) });
      }
    } else {
      const r0 = data.rows[0];
      check(r0.act.top < r0.grow.bottom && r0.home.top < r0.grow.bottom, `${label} radio: desktop keeps actions on the same row`);
    }
    check(!state.errors.length, `${label} radio: no page errors`);
  } finally { await context.close(); }
}

async function testIdentify(browser, label, width, opts = {}) {
  const { context, page, state } = await openContext(browser, width, opts);
  try {
    await fx.go(page, '/identify');
    await page.waitForSelector('.idalbum p a[href*="musicbrainz.org/release/"]');
    await applyZoom(page, opts.zoom);
    await page.waitForTimeout(100);
    const phone = width < 600 || !!opts.layoutPhone;
    const data = await page.evaluate(() => {
      const a = document.querySelector('.idalbum p a[href*="musicbrainz.org/release/"]');
      a.scrollIntoView({ block: 'center' });
      const ab = a.getBoundingClientRect();
      // (a long title wraps: each line of the link is a 44 px tap, near its start and its end)
      const lines = [...a.getClientRects()].filter((q) => q.width > 8).map((q) => {
        const cy = q.top + q.height / 2;
        const hits = [q.left + 4, q.right - 4].flatMap((x) => [cy - 21, cy, cy + 21].map((y) => { const el = document.elementFromPoint(x, y); return !!el && (el === a || a.contains(el)); }));
        return { w: Math.round(q.width), h: +q.height.toFixed(1), hits: hits.filter(Boolean).length };
      });
      const relHit = { ab: { w: ab.width, h: ab.height }, lines };
      const rejects = [...document.querySelectorAll('.idpick > [data-reject]')].map((b) => {
        b.scrollIntoView({ block: 'center' });
        const br = b.getBoundingClientRect();
        const mb = b.parentElement.querySelector('.idmb').getBoundingClientRect();
        const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
        return { w: br.width, h: br.height, clearOfMb: br.left >= mb.right - 1 || br.top >= mb.bottom - 1, selfHit: !!hit && (hit === b || b.contains(hit)) };
      });
      return {
        overflow: tooWide(),
        ...relHit,
        rejects,
      };
    });
    check(data.overflow <= 0, `${label} identify: no horizontal overflow (${data.overflow})`);
    if (phone) {
      check(data.lines.length > 0 && data.lines.every((l) => l.h >= 43.5 && l.hits === 6), `${label} identify: each line of the release link is a 44 px tap (${JSON.stringify(data.lines)})`);
      if (width < 600) check(data.lines.length > 1, `${label} identify: the long title does wrap (${data.lines.length} lines)`);
      check(data.rejects.length > 0 && data.rejects.every((r) => r.w >= 43.5 && r.h >= 43.5 && r.clearOfMb && r.selfHit), `${label} identify: Not this buttons >= 44 px and clear (${JSON.stringify(data.rejects)})`);
      if (width === 360) {
        await page.evaluate(() => { const m = document.querySelector('#main'); if (m) m.scrollTop = 0; window.scrollTo(0, 0); });
        await page.screenshot({ path: path.join(SHOTS, `identify-${label.replace(/\s+/g, '-')}.png`) });
      }
    } else {
      check(data.ab.h < 44 && data.rejects.every((r) => r.h < 44), `${label} identify: desktop stays compact`);
    }
    check(!state.errors.length, `${label} identify: no page errors`);
  } finally { await context.close(); }
}

async function testPlayFrom(browser, label, width, opts = {}) {
  const { context, page, state } = await openContext(browser, width, opts);
  try {
    await fx.go(page, '/settings/playfrom');
    await page.waitForSelector('.porder-grip');
    await applyZoom(page, opts.zoom);
    await page.waitForTimeout(100);
    const phone = width < 600 || !!opts.layoutPhone;
    const data = await page.evaluate(() => {
      const grips = [...document.querySelectorAll('.porder-row')].map((row) => {
        row.scrollIntoView({ block: 'center' });
        const g = row.querySelector('.porder-grip');
        const up = row.querySelector('[data-oup]');
        const gr = g.getBoundingClientRect();
        const ur = up.getBoundingClientRect();
        const hit = document.elementFromPoint(gr.left + gr.width / 2, gr.top + gr.height / 2);
        return { w: gr.width, h: gr.height, rowH: row.getBoundingClientRect().height, selfHit: !!hit && (hit === g || g.contains(hit)), clearOfUp: gr.right <= ur.left };
      });
      return { overflow: tooWide(), grips };
    });
    check(data.overflow <= 0, `${label} playfrom: no horizontal overflow (${data.overflow})`);
    if (phone) {
      check(data.grips.every((g) => g.w >= 43.5 && g.h >= 43.5 && g.selfHit && g.clearOfUp), `${label} playfrom: drag grips >= 44x44 px (${data.grips.map((g) => `${g.w.toFixed(1)}x${g.h.toFixed(1)}`).join(', ')})`);
      if (width === 360) {
        await page.evaluate(() => { const m = document.querySelector('#main'); if (m) m.scrollTop = 0; window.scrollTo(0, 0); });
        await page.screenshot({ path: path.join(SHOTS, `playfrom-${label.replace(/\s+/g, '-')}.png`) });
      }
    } else {
      check(data.grips.every((g) => g.w < 40 && g.h < 40), `${label} playfrom: desktop grip stays compact (${data.grips[0].w.toFixed(1)}x${data.grips[0].h.toFixed(1)})`);
    }
    check(!state.errors.length, `${label} playfrom: no page errors`);
  } finally { await context.close(); }
}

async function testRadioLeaveAndStale(browser) {
  // 1. Failing /radio/search after leaving Radio does not show an error toast on the new page
  {
    const at = '360-android radio leave on error';
    const { context, page, state } = await openContext(browser, 360, { android: true });
    try {
      let releaseErr;
      const errHeld = new Promise((r) => { releaseErr = r; });
      await context.route('**/v1/radio/search?*', async (route) => {
        await Promise.race([errHeld, new Promise((res) => setTimeout(res, 10000))]);
        await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Directory unreachable' }) }).catch(() => {});
      });
      await fx.go(page, '/radio');
      await page.waitForSelector('#rq');
      await page.fill('#rq', 'jazz');
      await page.click('#rsearch');
      await page.waitForTimeout(100);
      await page.click('.bottomnav [data-bnav="zones"]');
      await page.waitForSelector('[data-zcard]');
      releaseErr();
      await page.waitForTimeout(300);
      const toastMsg = await page.evaluate(() => {
        const t = document.querySelector('#toast');
        return t && t.classList.contains('show') ? t.textContent.trim() : '';
      });
      check(!toastMsg, `${at}: no error toast shown on Zones after leaving Radio ("${toastMsg}")`);
      check(!state.errors.length, `${at}: no page errors`);
    } finally { await context.close(); }
  }

  // 2. Late /radio/search from an earlier visit does not overwrite a newer /radio?q= visit even after leaving Radio again
  {
    const at = '360-android radio stale search';
    const { context, page, state } = await openContext(browser, 360, { android: true });
    try {
      let releaseJazz;
      const jazzHeld = new Promise((r) => { releaseJazz = r; });
      let jazzSeen;
      const jazzReq = new Promise((r) => { jazzSeen = r; });
      await context.route('**/v1/radio/search?*', async (route) => {
        const q = new URL(route.request().url()).searchParams.get('q');
        if (q === 'jazz') {
          jazzSeen();
          await Promise.race([jazzHeld, new Promise((res) => setTimeout(res, 10000))]);
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stations: [{ id: 'st-jazz', name: 'Old Jazz Station', country: 'US', codec: 'MP3', bitrate: 128, url: 'https://example.com/jazz', homepage: '', tags: ['jazz'] }] }) }).catch(() => {});
        } else {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stations: [{ id: 'st-rock', name: 'New Rock Station', country: 'UK', codec: 'AAC', bitrate: 192, url: 'https://example.com/rock', homepage: '', tags: ['rock'] }] }) }).catch(() => {});
        }
      });
      await fx.go(page, '/radio');
      await page.waitForSelector('#rq');
      await page.fill('#rq', 'jazz');
      await page.click('#rsearch');
      await Promise.race([jazzReq, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout waiting for jazz search')), 5000))]);
      // Leave Radio, open Radio via a ?q=rock link (history state), then leave Radio again BEFORE 'jazz' answers
      await page.click('.bottomnav [data-bnav="library"]');
      await page.waitForSelector('.libnav');
      await page.evaluate(() => {
        history.replaceState({ v: 'radio', arg: { q: 'rock' } }, '', '/radio?q=rock');
        history.pushState({ v: 'library' }, '', '/library');
        history.back();
      });
      await page.waitForSelector('#rresults');
      await page.click('.bottomnav [data-bnav="zones"]');
      await page.waitForSelector('[data-zcard]');
      releaseJazz();
      await page.waitForTimeout(300);
      await page.click('.bottomnav [data-bnav="library"]');
      await page.waitForSelector('.libnav');
      await page.click('.libnav [data-libnav="radio"]');
      await page.waitForSelector('#rresults');
      const headText = await page.textContent('#rresults h3');
      const hasRock = await page.locator('#rresults [data-st-row="st-rock"]').count();
      const hasJazz = await page.locator('#rresults [data-st-row="st-jazz"]').count();
      check(/rock/.test(headText || '') && hasRock === 1 && hasJazz === 0, `${at}: newer "rock" results preserved ("${headText}", rock=${hasRock}, jazz=${hasJazz})`);
      check(!state.errors.length, `${at}: no page errors`);
    } finally { await context.close(); }
  }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    const cases = [
      ['320', 320, {}],
      ['360', 360, {}],
      ['412', 412, {}],
      ['360-android', 360, { android: true }],
      ['360-zoom170', 360, { zoom: 170 }],
      ['412-zoom170', 412, { zoom: 170 }],
      ['800-layout-phone', 800, { layoutPhone: true }],
      ['1280-desktop', 1280, {}],
    ];
    for (const [label, w, opts] of cases) {
      await testRadio(browser, label, w, opts);
      await testIdentify(browser, label, w, opts);
      await testPlayFrom(browser, label, w, opts);
    }
    await testRadio(browser, '360-wide-font', 360, { wideFont: true });
    await testRadioLeaveAndStale(browser);
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
