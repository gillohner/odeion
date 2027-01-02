// Phone Select mode checkboxes, card rows, and Select pill padding:
//   * On phones and Settings > Layout > Phone, .selbox checkboxes in Collections (.srow) and
//     Bookmarks/Genres (.track) reach >= 44x44 px without clipping inside .list/.tracks
//     (overflow: hidden) or overlapping the row's title;
//   * Tapping a link/post card row ([data-card]) in Select mode toggles its checkbox (Open and
//     ⋯ step aside on a phone and work without toggling on a wide window), and outside Select mode tapping a card does nothing;
//   * Phone Select button ([data-selstart]) keeps symmetric 8 px right padding so its active
//     pill clears "Select" and stays inside #main.
// Real candidate assets, isolated responses: node tools/ui-phone-select-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-select-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];

const fixtures = {
  '/playlists/c1': {
    body: {
      summary: { ...fx.summary, items: 3 },
      playlist: { ...fx.summary, items: [{ uri: fx.SONG }, { uri: fx.SONG2 }, { uri: fx.LINK }] },
      tracks: [fx.track, fx.track2, null],
      entries: [{ kind: 'track', uri: fx.SONG }, { kind: 'track', uri: fx.SONG2 }, { kind: 'link', uri: fx.LINK }],
      local_tracks: [],
    },
  },
  '/playlists/c1/play-from': {
    body: {
      order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
      own_order: false,
      items: [
        { index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
        { index: 1, uri: fx.SONG2, title: fx.track2.title, artist: 'Sefa, Dr. Peacock', track_id: 2, duration_ms: 210000, plays_from: { service: 'library', label: 'Your library' }, sources: [] },
        { index: 2, uri: fx.LINK, plays_from: null, sources: [] },
      ],
    },
  },
  '/favourites': {
    body: {
      uris: [fx.SONG, fx.SONG2],
      tracks: [fx.track, fx.track2],
      albums: [],
      artists: [],
      other: [],
    },
  },
};

// The page's foot has the room of the Select bar as it is now: larger text makes the bar higher, and the
// app gives the page that height (--selbar) a frame later. Until then the last row can stay under the bar
const barRoom = (page) => page.waitForFunction(() => { const b = document.querySelector('.selbar'); return !!b && b.offsetHeight > 0 && parseFloat(document.documentElement.style.getPropertyValue('--selbar')) === b.offsetHeight; });

const boxReach = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) return null;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const hits = (dx, dy) => {
    const h = document.elementFromPoint(cx + dx, cy + dy);
    return !!h && (h === el || el.contains(h));
  };
  const row = el.closest('.list-row, .srow, .track');
  const titleEl = row && row.querySelector('.grow .name, .main-col .title');
  const tr = titleEl ? titleEl.getBoundingClientRect() : null;
  const titleLeft = tr ? +(tr.left + parseFloat(getComputedStyle(titleEl).paddingLeft)).toFixed(1) : null;
  const rightReach = +(cx + 21).toFixed(1);
  return {
    w: Math.round(r.width),
    h: Math.round(r.height),
    top: hits(0, -21),
    bot: hits(0, 21),
    left: hits(-21, 0),
    right: hits(21, 0),
    rightReach,
    titleLeft,
    pt: { x: cx, y: cy - 21 },
  };
}, sel);

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    const cases = [
      { name: '320-phone', w: 320, mobile: true, android: false, zoom: 1, phone: true },
      { name: '360-android', w: 360, mobile: true, android: true, zoom: 1, phone: true },
      { name: '412-phone', w: 412, mobile: true, android: false, zoom: 1, phone: true },
      { name: '360-z200', w: 360, mobile: true, android: true, zoom: 2, phone: true },
      { name: '800-layout-phone', w: 800, mobile: false, android: false, zoom: 1, phone: true, layoutPhone: true },
      { name: '700-coarse-tablet', w: 700, mobile: true, touch: true, android: false, zoom: 1, phone: false, coarse: true },
      { name: '1280-desktop', w: 1280, mobile: false, android: false, zoom: 1, phone: false },
    ];

    for (const cfg of cases) {
      const { context, page, state } = await fx.create(browser, cfg.w, {
        mobile: cfg.mobile,
        touch: !!cfg.touch,
        tracks: [fx.track, fx.track2],
        fixtures,
      });
      if (cfg.android) {
        await context.addInitScript(() => {
          window.pmDesktop = { platform: 'android', version: '1.0', setVolume() {}, mediaState() {} };
        });
      }
      if (cfg.layoutPhone) {
        await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
      }

      try {
        await fx.go(page, '/playlist/c1');
        if (cfg.zoom > 1) {
          await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${cfg.zoom * 100}%; text-size-adjust: ${cfg.zoom * 100}%; }` });
        }
        await page.waitForSelector('#plsongs [data-srow="2"]');
        if (cfg.coarse) {
          const isCoarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches && document.documentElement.dataset.shell === 'desktop');
          check(isCoarse, `${cfg.name}: @media (pointer: coarse) active in desktop shell`);
        }

        // Outside Select mode, clicking a card row does nothing (neither opens Select nor starts playback)
        const hitsBefore = state.hits.length;
        await page.locator('#plsongs [data-srow="2"] .grow').click();
        await page.waitForTimeout(80);
        const cardIdle = await page.evaluate(() => ({
          selbar: document.querySelectorAll('.selbar').length,
          q: localStorage.getItem('pm.browserQueue'),
          title: (document.getElementById('btitle')?.textContent || '').trim(),
        }));
        const playHits = state.hits.slice(hitsBefore).filter((h) => h.v.startsWith('/library/tracks'));
        check(cardIdle.selbar === 0 && !cardIdle.q && !cardIdle.title && !playHits.length, `${cfg.name}: clicking card outside Select does nothing (${JSON.stringify(cardIdle)})`);

        // Enter Select mode
        await page.locator('#plsongs [data-selstart]').click();
        await page.waitForSelector('.selbar');
        if (cfg.zoom > 1) {
          await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${cfg.zoom * 100}%; text-size-adjust: ${cfg.zoom * 100}%; }` });
        }
        await barRoom(page);

        // Check Select pill right padding on phone
        const selInfo = await page.evaluate(() => {
          const b = document.querySelector('#plsongs [data-selstart]');
          const m = document.getElementById('main');
          const cs = getComputedStyle(b);
          const br = b.getBoundingClientRect();
          const mr = m.getBoundingClientRect();
          return {
            padR: parseFloat(cs.paddingRight),
            padL: parseFloat(cs.paddingLeft),
            inside: br.right <= mr.right + 0.5,
            overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m.scrollWidth - m.clientWidth),
          };
        });
        check(selInfo.overflow <= 0, `${cfg.name}: no horizontal overflow in collection Select (${selInfo.overflow})`);
        if (cfg.phone) {
          check(selInfo.padR >= 8 && selInfo.padL >= 8 && selInfo.inside, `${cfg.name}: Select pill has symmetric >= 8 px padding inside #main (${selInfo.padL}/${selInfo.padR})`);
        }

        // Check .selbox reach on .srow (song row 0 and card row 2)
        const s0 = await boxReach(page, '#plsongs [data-srow="0"] .selbox');
        const s2 = await boxReach(page, '#plsongs [data-srow="2"] .selbox');
        if (cfg.phone || cfg.coarse) {
          check(s0 && s0.top && s0.bot && s0.left && s0.right && s0.rightReach < s0.titleLeft, `${cfg.name}: collection song .selbox reaches >= 44x44 px without entering title (${JSON.stringify(s0)})`);
          check(s2 && s2.top && s2.bot && s2.left && s2.right && s2.rightReach < s2.titleLeft, `${cfg.name}: collection card .selbox reaches >= 44x44 px without entering title (${JSON.stringify(s2)})`);
          // Tap top edge of .selbox on song row 0 and card row 2
          const s0Now = await boxReach(page, '#plsongs [data-srow="0"] .selbox'); // (reading row 2 scrolled the page)
          await page.mouse.click(s0Now.pt.x, s0Now.pt.y);
          check(await page.locator('#plsongs [data-srow="0"] .selbox input').isChecked(), `${cfg.name}: tapping top edge of song .selbox ticks song 0`);
          check((await page.locator('.selbar .selcount').textContent()).trim() === '1 song selected', `${cfg.name}: 1 song selected says "1 song selected"`);
          const s2Now = await boxReach(page, '#plsongs [data-srow="2"] .selbox');
          await page.mouse.click(s2Now.pt.x, s2Now.pt.y);
          check(await page.locator('#plsongs [data-srow="2"] .selbox input').isChecked(), `${cfg.name}: tapping top edge of card .selbox ticks card 2`);
          check((await page.locator('.selbar .selcount').textContent()).trim() === '2 items selected', `${cfg.name}: song + link selected says "2 items selected"`);
          // Uncheck card 2 via row tap
          await page.locator('#plsongs [data-srow="2"] .grow').click();
          check(!(await page.locator('#plsongs [data-srow="2"] .selbox input').isChecked()), `${cfg.name}: tapping card row in Select unticks card 2`);
        } else {
          check(s0 && s0.h < 44, `${cfg.name}: desktop .selbox stays compact (${s0 && s0.h} px)`);
        }

        // Tap card row to select it, verify count updates, and verify More button still does not toggle selection
        await page.locator('#plsongs [data-srow="2"] .grow').click();
        check(await page.locator('#plsongs [data-srow="2"] .selbox input').isChecked(), `${cfg.name}: tapping card row in Select mode ticks its checkbox`);
        const wantCount = (cfg.phone || cfg.coarse) ? '2 items selected' : '1 item selected';
        check((await page.locator('.selbar .selcount').textContent()).trim() === wantCount, `${cfg.name}: link selection count says "${wantCount}"`);
        if (cfg.phone || cfg.coarse) {
          await page.locator('#plsongs [data-srow="0"] .selbox input').uncheck();
          check((await page.locator('.selbar .selcount').textContent()).trim() === '1 item selected', `${cfg.name}: 1 link alone says "1 item selected"`);
        }
        // (on a phone, and up to 720 px, Open and More step aside while selecting)
        if (cfg.phone || cfg.w <= 720) check(!(await page.locator('#plsongs [data-srow="2"] [data-cmore]').isVisible()), `${cfg.name}: a card's More steps aside while selecting`);
        else {
          await page.locator('#plsongs [data-srow="2"] [data-cmore]').click();
          await page.waitForSelector('.popover.menu:not([hidden])');
          await page.keyboard.press('Escape');
          check(await page.locator('#plsongs [data-srow="2"] .selbox input').isChecked(), `${cfg.name}: card More button keeps selection unchanged`);
        }

        if (cfg.name === '360-android') {
          await page.screenshot({ path: path.join(SHOTS, 'after-playlist-select-360.png') });
          // Taking the link out says item too (the last step on this page)
          await page.route('**/v1/playlists/c1/items/*', (r) => (r.request().method() === 'DELETE' ? r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) : r.fallback()));
          await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
          await page.locator('.selbar [data-sel="remove"]').click();
          const removed = await page.waitForFunction(() => {
            const t = document.querySelector('#toast');
            if (!t) return false;
            const msg = [...t.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
            const act = t.querySelector('button.toast-act');
            return /^Removed /.test(msg) ? { msg, act: act ? act.textContent.trim() : '' } : false;
          }, null, { timeout: 8000 }).then((h) => h.jsonValue(), () => null);
          check(!!removed && removed.msg === 'Removed 1 item' && removed.act === 'Undo', `${cfg.name}: removing a link says "Removed 1 item" with Undo (${JSON.stringify(removed)})`);
        }

        // Check Bookmarks .track.seq .selbox
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favsongs [data-i="1"]');
        await page.locator('#favsongs [data-selstart]').click();
        await page.waitForSelector('.selbar');
        if (cfg.zoom > 1) {
          await page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${cfg.zoom * 100}%; text-size-adjust: ${cfg.zoom * 100}%; }` });
        }
        await barRoom(page);

        const t0 = await boxReach(page, '#favsongs [data-i="0"] .selbox');
        const t1 = await boxReach(page, '#favsongs [data-i="1"] .selbox');
        const favOverflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth));
        check(favOverflow <= 0, `${cfg.name}: no overflow in Bookmarks Select (${favOverflow})`);
        if (cfg.phone || cfg.coarse) {
          check(t0 && t0.top && t0.bot && t0.left && t0.right && t0.rightReach < t0.titleLeft, `${cfg.name}: Bookmarks .track .selbox 0 reaches >= 44x44 px without entering title (${JSON.stringify(t0)})`);
          check(t1 && t1.top && t1.bot && t1.left && t1.right && t1.rightReach < t1.titleLeft, `${cfg.name}: Bookmarks .track .selbox 1 reaches >= 44x44 px without entering title (${JSON.stringify(t1)})`);
          const t0Now = await boxReach(page, '#favsongs [data-i="0"] .selbox');
          await page.mouse.click(t0Now.pt.x, t0Now.pt.y);
          check(await page.locator('#favsongs [data-i="0"] .selbox input').isChecked(), `${cfg.name}: tapping top edge of Bookmarks .selbox ticks song 0`);
        }

        check(!state.errors.length, `${cfg.name}: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
