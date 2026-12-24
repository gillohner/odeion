// Phone >= 44 px touch targets & non-overlapping spacing on item page source-line actions
// (.srcline [data-also], [data-aplay], a.chiplink), visible "Yours" pill + spacing + keyboard
// Enter/Space on In collections (#icollections) and Upcoming concerts (#iconcerts).
// Real candidate assets, isolated responses: node tools/ui-phone-srcline-and-collections.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-srcline-and-collections-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, pct) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${pct}%; text-size-adjust: ${pct}%; }` });

const PERSON_KEY = 'z6mkhaxgbzdvotdkl5257faiztigic2qtklgpbnnegta2dokabcd';
const PERSON_KEY2 = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const SHARED_ID = '0123456789ABC';

const fixtures = {
  '/sources': {
    body: [
      { id: 'library', name: 'Your library', connected: true, enabled: true, healthy: true },
      { id: 'tidal', name: 'TIDAL', connected: true, enabled: true, healthy: true },
      { id: 'deezer', name: 'Deezer', connected: true, enabled: true, healthy: false },
    ],
  },
  '/play-order': {
    body: {
      order: ['library', 'tidal', 'deezer'],
      services: [
        { id: 'library', name: 'Your library', connected: true },
        { id: 'tidal', name: 'TIDAL', connected: true },
        { id: 'deezer', name: 'Deezer', connected: true },
      ],
    },
  },
  '/item/song/lib-1': {
    body: {
      ...fx.itemPage('song', 'lib-1', [fx.track, fx.track2]),
      uri: fx.SONG,
      song_uri: fx.SONG,
      link: 'https://example.com/lib-track-1',
      also_on: [
        { source: 'tidal', label: 'TIDAL · song', page: 'tidal-1', url: 'https://tidal.com/track/1', uri: 'tidal:track:1' },
        { source: 'deezer', label: 'Deezer · song', page: 'deezer-1', url: 'https://www.deezer.com/track/1', uri: 'deezer:track:1' },
      ],
      versions: [{ page: null, source: 'library', id: '1', label: 'Your library', url: '', uri: 'track:1' }],
    },
  },
  '/item/song/lib-1/extras': {
    body: {
      related: [],
      similar: [],
      collections: {
        count: 4,
        items: [
          { id: SHARED_ID, name: 'My Extremely Long Public Electronic Collection Title That Must Truncate Before Badge', author: PERSON_KEY, mine: true },
          { id: '0123456789ABD', name: 'Alice Late Night Mixes', author: PERSON_KEY2, mine: false },
        ],
      },
      concerts: [
        { title: 'Thunderdome 2026', description: 'Jaarbeurs Utrecht', site: 'thunderdome.com', page: 'https://thunderdome.com/2026' },
      ],
    },
  },
  '/item/song/tidal-1': {
    body: {
      ...fx.itemPage('song', 'lib-1', [fx.track, fx.track2]),
      id: 'tidal-1',
      source: 'TIDAL',
      source_id: 'tidal',
      target: { uri: 'https://tidal.com/track/1' },
      uri: fx.SONG,
      song_uri: fx.SONG,
    },
  },
  '/item/album/tidal-5': {
    body: {
      ...fx.itemPage('album', 'lib-7', [fx.track, fx.track2]),
      id: 'tidal-5',
      source: 'TIDAL',
      source_id: 'tidal',
      target: { uri: 'https://tidal.com/album/5' },
      link: 'https://tidal.com/album/5',
      uri: 'https://musicbrainz.org/release-group/1',
      song_uri: 'https://musicbrainz.org/release-group/1',
    },
  },
  '/item/album/tidal-5/extras': { body: { related: [], similar: [], concerts: [] } },
  '/item/artist/tidal-9': {
    body: {
      ...fx.itemPage('artist', 'lib-11', [fx.track, fx.track2]),
      id: 'tidal-9',
      source: 'TIDAL',
      source_id: 'tidal',
      target: { uri: 'https://tidal.com/artist/9' },
      link: 'https://tidal.com/artist/9',
      uri: 'https://musicbrainz.org/artist/1',
      song_uri: 'https://musicbrainz.org/artist/1',
      also_on: [
        { source: 'deezer', label: 'Deezer · artist', page: 'deezer-9', url: 'https://www.deezer.com/artist/9', uri: 'deezer:artist:9' },
      ],
    },
  },
  '/item/artist/tidal-9/extras': { body: { related: [], similar: [], concerts: [] } },
  [`/shared/${PERSON_KEY}/playlists/${SHARED_ID}`]: {
    body: {
      summary: { id: SHARED_ID, name: 'My Collection', description: '', items: 1 },
      entries: [{ kind: 'track', uri: fx.SONG }],
      play_from: { items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] },
    },
  },
  '/reviews': { body: { reviews: [] } },
  '/tags': { body: { tags: [], uri: fx.SONG } },
  '/comments': { body: { comments: [], indexed: true } },
};

const reach = (page, sel, idx = 0) => page.evaluate(([s, i]) => {
  const e = document.querySelectorAll(s)[i];
  if (!e || !e.getClientRects().length) return null;
  e.scrollIntoView({ block: 'center', behavior: 'instant' });
  const b = e.getBoundingClientRect();
  const cx = b.left + b.width / 2;
  const cy = b.top + b.height / 2;
  const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === e || e.contains(t)); };
  let up = 0; let dn = 0; let l = 0; let r = 0;
  while (up < 40 && on(cx, cy - up - 0.5)) up += 0.5;
  while (dn < 40 && on(cx, cy + dn + 0.5)) dn += 0.5;
  while (l < 80 && on(cx - l - 0.5, cy)) l += 0.5;
  while (r < 80 && on(cx + r + 0.5, cy)) r += 0.5;
  return { w: l + r, h: up + dn, dw: b.width, dh: b.height };
}, [sel, idx]);

const probeBoxHits = (page, sel) => page.evaluate((s) => {
  const els = [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length);
  const bad = [];
  for (const e of els) {
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const b = e.getBoundingClientRect();
    const pts = [
      [b.left + b.width / 2, b.top + b.height / 2],
      [b.left + 2, b.top + b.height / 2],
      [b.right - 2, b.top + b.height / 2],
      [b.left + b.width / 2, b.top + 2],
      [b.left + b.width / 2, b.bottom - 2],
    ];
    for (const [x, y] of pts) {
      const t = document.elementFromPoint(x, y);
      if (!t || !(t === e || e.contains(t))) {
        bad.push(`${e.tagName.toLowerCase()}.${e.className} at (${Math.round(x)},${Math.round(y)}) hit ${t ? `${t.tagName.toLowerCase()}.${t.className}` : 'null'}`);
      }
    }
  }
  return { count: els.length, bad };
}, sel);

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    const configs = [
      { label: '320', width: 320, mobile: true, android: false, zoom: 100, layoutPhone: false },
      { label: '360', width: 360, mobile: true, android: false, zoom: 100, layoutPhone: false },
      { label: '360-android', width: 360, mobile: true, android: true, zoom: 100, layoutPhone: false },
      { label: '360-z200', width: 360, mobile: true, android: true, zoom: 200, layoutPhone: false },
      { label: '412', width: 412, mobile: true, android: false, zoom: 100, layoutPhone: false },
      { label: '800-layout-phone', width: 800, mobile: false, android: false, zoom: 100, layoutPhone: true },
      { label: '1280-desktop', width: 1280, mobile: false, android: false, zoom: 100, layoutPhone: false },
    ];

    for (const cfg of configs) {
      const { context, page, state } = await fx.create(browser, cfg.width, {
        mobile: cfg.mobile,
        touch: cfg.mobile,
        tracks: [fx.track, fx.track2],
        fixtures: JSON.parse(JSON.stringify(fixtures)),
      });
      if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      if (cfg.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
      await context.addInitScript(() => {
        window.__openedUrls = [];
        window.open = (u) => { window.__openedUrls.push(String(u)); return null; };
      });

      try {
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#ialso .srcmore');
        await page.waitForSelector('#icollections [data-icoll]');
        await page.waitForSelector('#iconcerts [data-iconcert]');
        if (cfg.zoom !== 100) { await textZoom(page, cfg.zoom); await sleep(150); }
        await sleep(150);

        const isPhone = cfg.label !== '1280-desktop';
        const shell = await page.evaluate(() => document.documentElement.dataset.shell);
        check(shell === (isPhone ? 'phone' : 'desktop'), `${cfg.label}: expected shell ${isPhone ? 'phone' : 'desktop'} (got ${shell})`);

        // Measure "N more" target before expanding
        if (isPhone) {
          const sm = await reach(page, '#ialso .srcmore');
          check(!!sm && sm.w >= 44 && sm.h >= 44, `${cfg.label}: #ialso .srcmore reaches >= 44x44 px (${sm ? `${sm.w}x${sm.h}` : 'missing'})`);
        }

        // Expand "1 more" so also_on (including Deezer Switch/Play/Open) are all visible
        await page.click('#ialso .srcmore');
        await sleep(100);

        if (isPhone) {
          // Every interactive control in .srcline (including every #ialso .chiplink) reaches >= 44x44 px and keeps its own box
          const srcControls = ['#ialso .src.own a.chiplink', '#ialso [data-also="0"]', '#ialso [data-aplay="0"]', '#ialso .src:not(.own) a.chiplink', '#ialso [data-also="1"]', '#ialso [data-aplay="1"]'];
          for (const sel of srcControls) {
            const r = await reach(page, sel);
            check(!!r && r.w >= 44 && r.h >= 44, `${cfg.label}: ${sel} reaches >= 44x44 px (${r ? `${r.w}x${r.h}` : 'missing'})`);
          }
          const chipCount = await page.locator('#ialso .chiplink').count();
          for (let ci = 0; ci < chipCount; ci++) {
            const r = await reach(page, '#ialso .chiplink', ci);
            check(!!r && r.w >= 44 && r.h >= 44, `${cfg.label}: #ialso .chiplink[${ci}] reaches >= 44x44 px (${r ? `${r.w}x${r.h}` : 'missing'})`);
          }
          const srcHits = await probeBoxHits(page, '#ialso .chiplink, #ialso [data-also], #iartist, #ialbum, #iglobal');
          check(srcHits.count >= 8 && !srcHits.bad.length, `${cfg.label}: source-line controls and nearby links keep distinct tap boxes (${srcHits.bad.join('; ') || `${srcHits.count} ok`})`);

          const gl = await reach(page, '#iglobal');
          check(!!gl && gl.h >= 44, `${cfg.label}: #iglobal keeps >= 44 px height reach (${gl ? gl.h : 'missing'})`);

          if (cfg.label === '360' || cfg.label === '360-z200') {
            await page.evaluate(() => scrollTo(0, 0));
            await page.screenshot({ path: path.join(SHOTS, `after-${cfg.label}-srcline.png`) });
          }
        } else {
          // Desktop stays compact with no ::before reach layer
          const beforeContents = await page.evaluate(() => [...document.querySelectorAll('#ialso .chiplink, #ialso [data-also], #ialso .srcmore')].map((e) => getComputedStyle(e, '::before').content));
          check(beforeContents.length >= 7 && beforeContents.every((c) => c === 'none' || c === 'normal'), `${cfg.label}: desktop source-line keeps no ::before reach layer (${beforeContents.join(', ')})`);
        }

        // In collections: "Yours" pill remains visible & unclipped on long collection names, and "and N more" is spaced
        await page.locator('#icollections').scrollIntoViewIfNeeded();
        await sleep(100);
        const icoll = await page.evaluate(() => {
          const row = document.querySelector('#icollections [data-icoll="0"]');
          const title = row.querySelector('.icoll-name');
          const pill = row.querySelector('.pill.ok');
          const more = document.querySelector('#icollections .icoll-more');
          const list = document.querySelector('#icollections .list');
          const rr = row.getBoundingClientRect();
          const pr = pill ? pill.getBoundingClientRect() : null;
          return {
            titleTruncated: title ? title.scrollWidth > title.clientWidth : false,
            pillVisible: !!pr && pr.width > 10 && pr.height > 10 && pr.right <= rr.right + 1 && pr.right <= innerWidth + 1,
            moreGap: more && list ? more.getBoundingClientRect().top - list.getBoundingClientRect().bottom : null,
            concertTab: document.querySelector('#iconcerts [data-iconcert="0"]')?.getAttribute('tabindex'),
            concertRole: document.querySelector('#iconcerts [data-iconcert="0"]')?.getAttribute('role'),
          };
        });
        check(icoll.pillVisible, `${cfg.label}: In collections "Yours" pill stays visible on long title (${JSON.stringify(icoll)})`);
        if (cfg.width <= 412) {
          check(icoll.titleTruncated, `${cfg.label}: long In collections title truncates cleanly beside Yours pill`);
        }
        check(icoll.moreGap !== null && icoll.moreGap >= 8, `${cfg.label}: "and 2 more" keeps >= 8 px gap below list (${icoll.moreGap})`);
        check(icoll.concertTab === '0' && icoll.concertRole === 'link', `${cfg.label}: Upcoming concerts row has tabindex=0 role=link (${icoll.concertTab}/${icoll.concertRole})`);

        if (cfg.label === '360') {
          await page.screenshot({ path: path.join(SHOTS, 'after-360-icollections.png') });
        }

        // Keyboard Enter on Upcoming concerts row opens concert URL
        await page.locator('#iconcerts [data-iconcert="0"]').focus();
        await page.keyboard.press('Enter');
        await sleep(50);
        const opened = await page.evaluate(() => window.__openedUrls);
        check(opened.includes('https://thunderdome.com/2026'), `${cfg.label}: Enter on Upcoming concerts row opens URL (${opened.join(',')})`);

        // Keyboard Enter on In collections row opens shared collection
        await page.locator('#icollections [data-icoll="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction((u) => location.pathname === u, `/shared/${PERSON_KEY}/${SHARED_ID}`, { timeout: 4000 });
        check(true, `${cfg.label}: Enter on In collections row opens shared collection`);

        // Clicking [data-also="0"] on /song/lib-1 opens /song/tidal-1
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#ialso [data-also="0"]');
        await page.click('#ialso [data-also="0"]');
        await page.waitForFunction(() => location.pathname === '/song/tidal-1', null, { timeout: 4000 });
        check(true, `${cfg.label}: clicking Switch to TIDAL in source line opens /song/tidal-1`);

        // Album page own source link reaches >= 44x44 px on phones
        await fx.go(page, '/album/tidal-5');
        await page.waitForSelector('#ialso .src.own a.chiplink');
        if (cfg.zoom !== 100) { await textZoom(page, cfg.zoom); await sleep(100); }
        if (isPhone) {
          const ar = await reach(page, '#ialso .src.own a.chiplink');
          check(!!ar && ar.w >= 44 && ar.h >= 44, `${cfg.label}: album own source link reaches >= 44x44 px (${ar ? `${ar.w}x${ar.h}` : 'missing'})`);
          const ag = await reach(page, '#iglobal');
          check(!!ag && ag.h >= 44, `${cfg.label}: album #iglobal keeps >= 44 px height reach (${ag ? ag.h : 'missing'})`);
        } else {
          const ab = await page.evaluate(() => getComputedStyle(document.querySelector('#ialso .src.own a.chiplink'), '::before').content);
          check(ab === 'none' || ab === 'normal', `${cfg.label}: desktop album own source link keeps no ::before reach (${ab})`);
        }

        // Artist page source-line & Also on controls (shares #ialso template) reach >= 44x44 px on phones
        await fx.go(page, '/artist/tidal-9');
        await page.waitForSelector('#ialso .src.own a.chiplink');
        if (cfg.zoom !== 100) { await textZoom(page, cfg.zoom); await sleep(100); }
        if (isPhone) {
          const ar = await reach(page, '#ialso .src.own a.chiplink');
          check(!!ar && ar.w >= 44 && ar.h >= 44, `${cfg.label}: artist own source link reaches >= 44x44 px (${ar ? `${ar.w}x${ar.h}` : 'missing'})`);
          const aAlso = await reach(page, '.also-icons .also-ico');
          check(!!aAlso && aAlso.w >= 44 && aAlso.h >= 44, `${cfg.label}: artist .also-icons .also-ico reaches >= 44x44 px (${aAlso ? `${aAlso.w}x${aAlso.h}` : 'missing'})`);
          const ag = await reach(page, '#iglobal');
          check(!!ag && ag.h >= 44, `${cfg.label}: artist #iglobal keeps >= 44 px height reach (${ag ? ag.h : 'missing'})`);
          const aHits = await probeBoxHits(page, '#ialso .chiplink, .also-icons .also-ico, #iglobal');
          check(aHits.count >= 3 && !aHits.bad.length, `${cfg.label}: artist source-line and Also on controls keep distinct tap boxes (${aHits.bad.join('; ') || `${aHits.count} ok`})`);
        } else {
          const ab = await page.evaluate(() => getComputedStyle(document.querySelector('#ialso .src.own a.chiplink'), '::before').content);
          check(ab === 'none' || ab === 'normal', `${cfg.label}: desktop artist own source link keeps no ::before reach (${ab})`);
        }

        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(overflow <= 0, `${cfg.label}: no horizontal overflow (${overflow})`);
        check(!state.errors.length, `${cfg.label}: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
