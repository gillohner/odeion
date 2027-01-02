// Phone: (1) on a person's shared collections list (/shared/<user>), keep the author's short key
// together inside .nowrap without tearing mid-key or overflowing on narrow/zoomed phones, and keep
// shared rows directly focusable; (2) on Bookmarks › From other services (and Discover rows), share
// the 4 px gap between Play and More half and half on phones so More's touch layer never steals
// the gap right beside Play's drawn edge (while keeping 150 px for the title at 360 px).
// Real candidate assets, isolated responses: node tools/ui-phone-shared-list-and-row-actions.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-shared-list-and-row-actions-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const PK = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const LINK = 'https://tidal.com/album/999';
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const fixtures = {
  [`/shared/${PK}/playlists`]: {
    body: [
      { id: '0035WKVKQDHSM', name: 'Alice Ambient Picks With A Long Title', items: 3, description: 'Shared ambient tracks from late night sessions' },
    ],
  },
  // (a long title without a space, and links beside the songs: the header's words at their widest)
  [`/shared/${PK}/playlists/0035WKVKQDHSM`]: {
    body: {
      summary: { id: '0035WKVKQDHSM', name: 'Alice Ambient Picks Donaudampfschifffahrtsgesellschaftskapitaen', description: '', link: `pubky://${PK}/pub/social/v1/posts/0035WKVKQDHSM` },
      entries: [{ kind: 'track', uri: fx.SONG }],
      play_from: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
    },
  },
  '/favourites': {
    body: {
      uris: [fx.SONG, LINK],
      tracks: [fx.track],
      albums: [],
      artists: [],
      other: [LINK],
    },
  },
  '/discover/describe': {
    body: [{ kind: 'album', uri: LINK, page: LINK, title: 'Tidal Album', artist: 'Someone', site: 'tidal.com', also_on: [] }],
  },
  '/discover/play': {
    body: { plays_from: { service: 'library', label: 'Your library' }, track_ids: [1] },
  },
};

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // 1. /shared/<user> list across phone widths, zoom, Layout > Phone, and desktop
    for (const cfg of [
      { name: '320-phone', width: 320, mobile: true, touch: true, zoom: 1 },
      { name: '320-z170', width: 320, mobile: true, touch: true, zoom: 1.7 },
      { name: '360-phone', width: 360, mobile: true, touch: true, zoom: 1 },
      { name: '360-z200', width: 360, mobile: true, touch: true, zoom: 2.0 },
      { name: '412-android', width: 412, mobile: true, touch: true, zoom: 1, android: true },
      { name: '800-layout-phone', width: 800, mobile: false, touch: false, zoom: 1, layoutPhone: true },
      { name: '1280-desktop', width: 1280, mobile: false, touch: false, zoom: 1 },
    ]) {
      const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, fixtures });
      try {
        if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (cfg.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await fx.go(page, `/shared/${PK}`);
        await page.waitForSelector('[data-shpl]');
        if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
        const res = await page.evaluate(() => {
          const nw = document.querySelector('.page-head h2 .nowrap');
          const row = document.querySelector('[data-shpl]');
          const docOv = document.documentElement.scrollWidth - document.documentElement.clientWidth;
          const m = document.querySelector('#main');
          const mainOv = m ? m.scrollWidth - m.clientWidth : 0;
          let keyLines = 0;
          if (nw) {
            // (lines of its text only: the name is a link with a box of its own, whose rect is not a line)
            const tops = new Set();
            const walk = document.createTreeWalker(nw, NodeFilter.SHOW_TEXT);
            for (let t = walk.nextNode(); t; t = walk.nextNode()) {
              const range = document.createRange();
              range.selectNodeContents(t);
              [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).forEach((r) => tops.add(Math.round(r.top / 4)));
            }
            keyLines = tops.size;
          }
          return {
            hasNowrap: !!nw,
            keyText: nw ? nw.textContent.trim() : '',
            keyRects: keyLines,
            spanRects: nw ? nw.getClientRects().length : 0,
            nwTruncated: nw ? nw.scrollWidth > nw.clientWidth + 1 : true,
            h2Overflow: nw ? nw.getBoundingClientRect().right > document.querySelector('.page-head').getBoundingClientRect().right + 1 : true,
            docOv,
            mainOv,
            rowTab: row ? row.getAttribute('tabindex') : null,
            rowRole: row ? row.getAttribute('role') : null,
          };
        });
        check(res.hasNowrap && res.keyText.includes('…') && res.keyText.endsWith('31o') && !res.nwTruncated, `${cfg.name}: /shared/<user> wraps full short key in .nowrap without truncating ("${res.keyText}")`);
        if (cfg.zoom > 1) {
          check(res.keyRects >= 1 && res.keyRects <= 2 && res.spanRects === 1, `${cfg.name}: zoomed short key wraps cleanly inside .nowrap without mid-line split (${res.keyRects} lines, ${res.spanRects} span rect)`);
        } else {
          check(res.keyRects === 1 && res.spanRects === 1, `${cfg.name}: short key stays on one line without splitting mid-key (${res.keyRects} line, ${res.spanRects} span rect)`);
        }
        check(!res.h2Overflow && res.docOv <= 0 && res.mainOv <= 0, `${cfg.name}: /shared/<user> fits viewport without overflow (doc=${res.docOv}, main=${res.mainOv})`);
        check(res.rowTab === '0' && res.rowRole === 'button', `${cfg.name}: [data-shpl] row carries tabindex="0" and role="button"`);
        check(!state.errors.length, `${cfg.name}: no page errors (${state.errors.join('; ')})`);
        if (['320-phone', '320-z170', '360-z200'].includes(cfg.name)) {
          await page.screenshot({ path: path.join(SHOTS, `shared-list-${cfg.name}.png`) });
        }
        if (cfg.name === '360-phone') {
          await page.locator('[data-shpl]').focus();
          await page.keyboard.press('Enter');
          const opened = await page.waitForFunction(() => location.pathname.endsWith('/0035WKVKQDHSM'), null, { timeout: 3000 }).then(() => true, () => false);
          check(opened, `${cfg.name}: Enter on focused [data-shpl] opens the shared collection`);
        }
        // The collection's own page: nothing of its header lies over another part or runs out of the screen, also with a
        // long title and large text; the author's link, Play and the others keep 44 px on a phone
        await page.route(/\/v1\/tags\?uri=/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: ['late night ambient', 'mmmmmmmmmmmmmmmmmmmm', 'drone'].map((label) => ({ label })) }) }));
        await fx.go(page, `/shared/${PK}/0035WKVKQDHSM`);
        await page.waitForSelector('#shsongs [data-srow="0"]');
        await page.waitForSelector('#shtags [data-shtag-open="drone"]');
        if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
        const hero = await page.evaluate(() => {
          const h = document.querySelector('#main > .hero'); const m = document.querySelector('#main'); const hr = h.getBoundingClientRect();
          const box = (e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
          const parts = { art: h.querySelector('.art'), eyebrow: h.querySelector('.eyebrow'), h1: h.querySelector('h1'), sub: h.querySelector('.sub'), tags: h.querySelector('#shtags'), ...Object.fromEntries([...h.querySelectorAll('.actions button')].map((b) => [b.id, b])) };
          const names = Object.keys(parts); const b = Object.fromEntries(names.map((n) => [n, box(parts[n])]));
          const over = []; for (let i = 0; i < names.length; i++) for (let k = i + 1; k < names.length; k++) { const p = b[names[i]]; const q = b[names[k]]; if (Math.min(p.r, q.r) - Math.max(p.l, q.l) > 0.5 && Math.min(p.b, q.b) - Math.max(p.t, q.t) > 0.5) over.push(`${names[i]}/${names[k]}`); }
          const out = names.filter((n) => b[n].l < hr.left - 0.5 || b[n].r > hr.right + 0.5 || (n !== 'eyebrow' && n !== 'tags' && parts[n].scrollWidth > parts[n].clientWidth + 1)); if ([...parts.tags.children].some((c) => { const r = box(c); return r.l < hr.left - 0.5 || r.r > hr.right + 0.5 || c.scrollWidth > c.clientWidth + 5; })) out.push('a tag');
          const a = document.querySelector('#shauthor').getBoundingClientRect(); if (a.left < hr.left - 0.5 || a.right > hr.right + 0.5) out.push('author'); const code = document.querySelector('#shauthor > span'); if (code.scrollWidth > code.clientWidth + 1) out.push('author cut'); const cy = a.top + a.height / 2; const cx = a.left + a.width / 2;
          const on = (y) => { const t = document.elementFromPoint(cx, y); return !!t && !!t.closest('#shauthor'); };
          return { art: Math.round(b.art.r - b.art.l), beside: b.h1.l >= b.art.r, stacked: b.h1.t >= b.art.b - 1 && b.h1.l <= b.art.l + 1, tagsLine: Math.abs(b.tags.l - b.art.l) < 1 && Math.abs(b.tags.r - hr.right) < 1 && b.tags.t >= Math.max(b.art.b, ...names.filter((n) => n.startsWith('sh')).map((n) => b[n].b)), over, out, small: names.filter((n) => n.startsWith('sh') && b[n].b - b[n].t < 43.5), author: on(cy - 21) && on(cy + 21), doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, main: m.scrollWidth - m.clientWidth };
        });
        const phone = cfg.mobile || cfg.layoutPhone;
        const stacked = phone && cfg.zoom > 1;
        check(hero.art === (stacked ? 96 : phone ? 112 : 220) && (stacked ? hero.stacked : hero.beside) && !hero.over.length && !hero.out.length && hero.doc <= 0 && hero.main <= 0, `${cfg.name}: a shared collection's header with a long title fits, no part over another (${JSON.stringify(hero)})`);
        if (phone) check(hero.tagsLine, `${cfg.name}: its tags have a line of their own under the buttons, as wide as the header (${JSON.stringify(hero)})`);
        // (the tags stand in several lines at 320 px: each reaches 44 px, at most half of the 12 px to the line above and under it)
        const tagReach = await page.evaluate(() => [...document.querySelectorAll('#shtags .ptag:not(.ptag-add)')].map((c) => {
          c.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = c.getBoundingClientRect(); const x = r.left + r.width / 2; const on = (y) => { const t = document.elementFromPoint(x, y); return !!t && c.contains(t); };
          let up = 0; while (up < 40 && on(r.top - up - 0.5)) up += 0.5; let down = 0; while (down < 40 && on(r.bottom + down + 0.5)) down += 0.5;
          return { top: Math.round(r.top + scrollY), all: on(r.top + 1) && on(r.bottom - 0.75), h: r.height + up + down, up, down };
        }));
        if (phone) check(tagReach.length === 3 && tagReach.every((t) => t.all && t.h >= 43.5 && t.up <= 6.5 && t.down <= 6.5) && (cfg.name !== '320-phone' || new Set(tagReach.map((t) => t.top)).size > 1), `${cfg.name}: every tag takes a press on all of its height and reaches 44 px, also in several lines (${JSON.stringify(tagReach)})`);
        const shPlus = phone ? await page.evaluate(() => { const p = document.querySelector('#shtags .ptag-add'); if (!p) return null; p.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = p.getBoundingClientRect(); const cx = r.left + r.width / 2, cy = r.top + r.height / 2; const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === p || p.contains(h)); }; const out = (sx, sy) => { let d = 0; while (d < 40 && on(cx + sx * (d + 0.5), cy + sy * (d + 0.5))) d += 0.5; return d; }; return { rw: out(-1, 0) + out(1, 0), rh: out(0, -1) + out(0, 1) }; }) : null;
        if (phone) check(shPlus && shPlus.rw >= 43.5 && shPlus.rh >= 43.5, `${cfg.name}: #shtags + button reaches 44x44 px (${JSON.stringify(shPlus)})`);
        if (phone) check(!hero.small.length && hero.author, `${cfg.name}: its buttons and the author's link are 44 px (${JSON.stringify(hero)})`);
        await page.screenshot({ path: path.join(SHOTS, `shared-one-${cfg.name}.png`) });
      } finally { await context.close(); }
    }

    // 2. Bookmarks › From other services (.list-row > .row-actions:not(.q-actions)) symmetric reach
    for (const cfg of [
      { name: '320-phone', width: 320, mobile: true, touch: true, zoom: 1 },
      { name: '360-phone', width: 360, mobile: true, touch: true, zoom: 1 },
      { name: '360-z170', width: 360, mobile: true, touch: true, zoom: 1.7 },
      { name: '412-android', width: 412, mobile: true, touch: true, zoom: 1, android: true },
      { name: '800-layout-phone', width: 800, mobile: false, touch: false, zoom: 1, layoutPhone: true },
    ]) {
      const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, fixtures });
      try {
        if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (cfg.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await fx.go(page, '/favourites');
        await page.waitForSelector('#favother [data-dplay]');
        if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
        const hit = await page.evaluate(() => {
          const acts = document.querySelector('#favother .row-actions');
          const play = document.querySelector('#favother [data-dplay]');
          const more = document.querySelector('#favother [data-dmore]');
          play.scrollIntoView({ block: 'center', behavior: 'instant' });
          const pr = play.getBoundingClientRect();
          const mr = more.getBoundingClientRect();
          const cx = pr.left + pr.width / 2;
          const cy = pr.top + pr.height / 2;
          const mcx = mr.left + mr.width / 2;
          const mcy = mr.top + mr.height / 2;
          const on = (el, x, y) => {
            const t = document.elementFromPoint(x, y);
            return !!t && (t === el || el.contains(t));
          };
          return {
            gap: Math.round((mr.left - pr.right) * 10) / 10,
            cssGap: getComputedStyle(acts).columnGap,
            playLeftHit: on(play, cx - 21, cy),
            playRightHit: on(play, cx + 21, cy),
            playTopHit: on(play, cx, cy - 21),
            playBotHit: on(play, cx, cy + 21),
            moreLeftHit: on(more, mcx - 21, mcy),
            moreRightHit: on(more, mcx + 21, mcy),
            moreTopHit: on(more, mcx, mcy - 21),
            moreBotHit: on(more, mcx, mcy + 21),
            docOv: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        check(hit.gap >= 3.5, `${cfg.name}: Bookmarks other row-actions gap is >= 4 px (got ${hit.gap} px, css ${hit.cssGap})`);
        check(hit.playLeftHit && hit.playRightHit && hit.playTopHit && hit.playBotHit, `${cfg.name}: Play has symmetric >= 44 px reach (${JSON.stringify(hit)})`);
        check(hit.moreLeftHit && hit.moreRightHit && hit.moreTopHit && hit.moreBotHit, `${cfg.name}: More has symmetric >= 44 px reach (${JSON.stringify(hit)})`);
        check(hit.docOv <= 0, `${cfg.name}: Bookmarks fits without overflow (${hit.docOv})`);
        if (cfg.name === '360-phone') {
          const hitsBefore = state.hits.length;
          const pt = await page.evaluate(() => {
            const p = document.querySelector('#favother [data-dplay]').getBoundingClientRect();
            return { x: p.left + p.width / 2 + 21, y: p.top + p.height / 2 };
          });
          await page.mouse.move(pt.x, pt.y);
          await page.mouse.down();
          await page.waitForTimeout(400); // (pressed for longer than the press takes to show)
          const held = await page.evaluate(({ x, y }) => { const p = document.querySelector('#favother [data-dplay]'); const t = document.elementFromPoint(x, y); return { on: !!t && (t === p || p.contains(t)), active: p.matches(':active') }; }, pt);
          check(held.active && held.on, `${cfg.name}: held down, Play keeps its reach under the finger (${JSON.stringify(held)})`);
          await page.mouse.up();
          let askedPlay = false;
          for (let i = 0; i < 40 && !askedPlay; i++) {
            askedPlay = state.hits.slice(hitsBefore).some((h) => h.v === '/discover/play');
            if (!askedPlay) await new Promise((r) => setTimeout(r, 50));
          }
          const menuOpen = await page.locator('.popover.menu:not([hidden])').count();
          check(askedPlay && menuOpen === 0, `${cfg.name}: tapping 1 px right of Play's box starts playback instead of opening More`);
          await page.screenshot({ path: path.join(SHOTS, 'bookmarks-other-360.png') });
        }
        if (cfg.name === '800-layout-phone') {
          const rp = await page.evaluate(() => {
            const b = document.querySelector('#favsongs .track .no .rowplay');
            if (!b) return null;
            b.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = b.getBoundingClientRect();
            const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
            const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === b || b.contains(h)); };
            const run = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
            const row = b.closest('.track').getBoundingClientRect(); const name = document.querySelector('#favsongs .track .main-col .title').getBoundingClientRect();
            return { w: r.width, h: r.height, reachW: run(-1, 0) + run(1, 0), reachH: run(0, -1) + run(0, 1), toName: name.left - (cx + 22), inRow: cy - 22 >= row.top - 0.5 && cy + 22 <= row.bottom + 0.5 };
          });
          check(!!rp && rp.reachW >= 43.5 && rp.reachH >= 43.5, `${cfg.name}: Bookmarks .rowplay has >= 44 px reach (${JSON.stringify(rp)})`);
          check(!!rp && rp.toName >= 0 && rp.inRow, `${cfg.name}: that reach stays in its row and clear of the song's name (${JSON.stringify(rp)})`);
        }
        check(!state.errors.length, `${cfg.name}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
