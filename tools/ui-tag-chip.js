// One tag chip everywhere, drawn as on pubky.app: 32 px high, its × and move icon close to the label, the + and
// "+N more" as high as the chips. On a phone and on a touch screen a finger's target reaches past what is drawn:
// 44 px high, and no target reaches into another one, whether a tag's, a button beside the tags or the next line's.
// Measured on a song page (your own and others' tags, two groups, faces, folded and whole), Now playing, a tag page,
// Your Pubky tags, a person, Search and a smart collection being edited. With a mouse nothing reaches past the chip.
// Real candidate assets, isolated responses: node tools/ui-tag-chip.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tag-chip-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ME = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const P = Array.from({ length: 6 }, (_, i) => `pppp${String.fromCharCode(97 + i)}`.padEnd(52, 'y'));
const LINK = 'https://tidal.com/track/224104660';
const own = ['a', 'frenchcore', 'melodic hardcore'].map((label) => ({ label, synced: true }));
const pub = [['frenchcore', 7], ['hardcore', 5], ['a', 3], ['uptempo', 2], ['classical', 2], ['dutch', 1], ['festival', 1], ['late night', 1]];
const zone = {
  id: 'kitchen', name: 'Kitchen', kind: 'speaker', output: 'upnp:kitchen', transport: 'playing', volume: 50, muted: false, repeat: 'off', radio: false, queue_version: 1, queue_index: 0,
  now_playing: { item: { id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa', album: fx.track.album.title, album_id: 7, duration_ms: 240000 }, position_ms: 12000, duration_ms: 240000 },
  queue: [{ id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa', duration_ms: 240000 }],
};
const SMART = { id: 's4', name: 'Late night', tags: ['late-night-drones-20', 'dub', 'ambient'], match: 'any', reach: 'me', sort: 'random', rules: [], seeds: [], matches: 'all', limit: 100 };
const fixtures = {
  '/item/song/tidal-224104660': {
    body: {
      source: 'TIDAL', source_id: 'tidal', kind: 'song', id: 'tidal-224104660', title: 'Neon', section: 'tracks', target: { uri: LINK }, uri: LINK, song_uri: fx.SONG, link: LINK,
      plays_from: { service: 'tidal', label: 'TIDAL', mode: 'full' }, songs: [{ no: 1, title: 'Neon', artist: 'Sefa', duration_ms: 200000, uri: 'tidal:track:224104660' }],
      artist: { id: 'tidal-1', name: 'Sefa' }, year: 2022, albums: [], versions: [], also_on: [], about: [], open_on: [], connect: [], on_pubky: null,
    },
  },
  '/item/song/tidal-224104660/extras': { body: { related: [], concerts: [], similar: [] } },
  '/reviews': { body: { reviews: [] } },
  '/tags': { body: { uri: fx.SONG, tags: own, homeserver: { connected: true, lost: false } } },
  '/tags/suggestions': { body: { mine: [{ label: 'ambient', count: 2 }], following: [], genres: [] } },
  '/discover/uri': { body: { uri: fx.SONG, indexed: true, taggers: 9, tags: pub, faces: { frenchcore: P.slice(0, 5), a: [P[0]], hardcore: [P[1]], uptempo: P.slice(2, 4) } } },
  '/profiles': { body: [] },
  '/home/tag': { body: { items: [{ kind: 'other', title: 'Journey', name: 'Journey', site: 'example.com', uri: 'https://example.com/journey' }], tags: [['x', 4], ['electronic', 3], ['hardstyle', 2], ['uptempo', 2], ['late night', 1]] } },
  [`/profiles/${ME}`]: { body: { id: ME, profile: { name: 'Ann' }, name: 'Ann', tags: [['x', 4], ['electronic', 3], ['hardstyle', 2], ['uptempo', 2], ['late night', 1], ['dub', 1]], tagged: [], collections: [], playlists: [] } },
  '/zones': { body: [zone] },
  '/zones/kitchen/queue': { body: zone.queue },
  '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', state: 'ok' }] },
  '/library/tracks/1/lyrics': { body: null },
  '/search/tags': { body: { mine: [{ label: 'hardcore', count: 2 }, { label: 'hard house', count: 1 }], others: ['hardstyle', 'hardtechno'] } },
  '/smart': { body: [SMART] },
  '/smart/s4': { body: SMART },
  '/smart/s4/tracks': { body: { playlist: SMART, tracks: [fx.track], matched: 1 } },
};

// Every tag control under `root`: its chip's drawn height, its target (box and ::before) and whether a press
// just inside each edge of that target is its own; and the pairs of targets that share a place
const measure = (page, root) => page.evaluate(async (sel) => {
  const TAGS = 'button.ptag, .ptag .chiplink, .ptag .chipx, .tagfaces';
  const box = document.querySelector(sel);
  const seen = (e) => e.getClientRects().length && !e.closest('[hidden]');
  const target = (e) => {
    const r = e.getBoundingClientRect(); const b = getComputedStyle(e, '::before');
    const px = (k) => (b.content === 'none' || b.position !== 'absolute' ? 0 : parseFloat(b[k]) || 0);
    const edge = (k) => parseFloat(getComputedStyle(e)[`border${k}Width`]) || 0;
    const out = (k) => { const v = px(k.toLowerCase()); return b.content === 'none' || b.position !== 'absolute' ? 0 : Math.max(0, -v - edge(k)); };
    return { l: r.left - out('Left'), r: r.right + out('Right'), t: r.top - out('Top'), b: r.bottom + out('Bottom') };
  };
  const name = (e) => (e.getAttribute('aria-label') || e.textContent || e.id || e.className).replace(/\s+/g, ' ').trim().slice(0, 30);
  const tags = [...box.querySelectorAll(TAGS)].filter(seen);
  const drawn = [...box.querySelectorAll('.ptag, .tagfaces')].filter(seen).map((e) => Math.round(e.getBoundingClientRect().height * 10) / 10);
  const out = [];
  for (const e of tags) {
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const q = target(e); const cx = (q.l + q.r) / 2; const cy = (q.t + q.b) / 2;
    const own = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === e || e.contains(h)); };
    const miss = [[q.l + 1, cy], [q.r - 1, cy], [cx, q.t + 1], [cx, q.b - 1], [cx, cy]].filter(([x, y]) => !own(x, y)).map(([x, y]) => name(document.elementFromPoint(x, y) || document.body)); const all = !miss.length;
    // (from its middle outwards, how far a press is still its own: at the edge of a list a part of the target can be cut off)
    const bx = e.getBoundingClientRect(); const mx = bx.left + bx.width / 2; const my = bx.top + bx.height / 2;
    const far = (dx, dy) => { let d = 0; while (d < 200 && own(mx + dx * (d + 0.25), my + dy * (d + 0.25))) d += 0.25; return d; };
    const w = far(-1, 0) + far(1, 0); const h = far(0, -1) + far(0, 1);
    out.push({ n: name(e), x: e.classList.contains('chipx'), w, h, all, miss: miss.join(', ') });
  }
  // (one scroll place for the pairs: relative to each other nothing moves)
  const others = [...document.querySelectorAll('#main :is(button, a, input, select), #nowplaying :is(button, a, input, select)')].filter((e) => seen(e) && !e.matches(TAGS) && (box.closest('.np-bsheet, .np-pubky') || document.querySelector('#main')).contains(e));
  const rects = [...tags, ...others].map((e) => ({ e, tag: tags.includes(e), q: target(e) }));
  const over = [];
  rects.forEach((a, i) => { if (a.tag) rects.slice(i + 1).forEach((b) => { const w = Math.min(a.q.r, b.q.r) - Math.max(a.q.l, b.q.l); const h = Math.min(a.q.b, b.q.b) - Math.max(a.q.t, b.q.t); if (w > 0.6 && h > 0.6) over.push(`${name(a.e)} / ${name(b.e)} ${w.toFixed(1)}×${h.toFixed(1)}`); }); });
  return { drawn, out, over };
}, root);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { at: '360 phone', w: 360, mobile: true, touch: true },
      { at: '412 Android', w: 412, mobile: true, touch: true, android: true },
      { at: '800 Layout > Phone', w: 800, layout: true },
      { at: '768 touch', w: 768, touch: true },
      { at: '1280 mouse', w: 1280, mouse: true },
    ]) {
      const { context, page, state } = await fx.create(browser, cfg.w, { mobile: cfg.mobile, touch: cfg.touch, fixtures, zone: 'kitchen' });
      await context.addInitScript(([android, layout]) => { if (android) window.pmDesktop = { platform: 'android', version: '0.2.4' }; if (layout) localStorage.setItem('pm.layout', 'phone'); }, [cfg.android, cfg.layout]);
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
      await page.route((u) => u.pathname === '/v1/search', (r) => r.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'library,pubky' }, body: `${JSON.stringify({ source: 'library', status: 'ok', hits: [], counts: [] })}\n${JSON.stringify({ source: 'pubky', status: 'ok', hits: [], counts: [] })}\n` }));
      const see = async (what, root, least) => {
        await page.waitForTimeout(150);
        const m = await measure(page, root);
        check(m.out.length >= least && m.drawn.length > 0 && m.drawn.every((h) => Math.abs(h - 32) < 0.6), `${cfg.at}, ${what}: every chip is drawn 32 px high (${[...new Set(m.drawn)].join(', ')}; ${m.out.length} controls)`);
        if (cfg.mouse) {
          check(m.out.every((t) => t.h <= 32.5), `${cfg.at}, ${what}: nothing reaches past the chip (${Math.max(...m.out.map((t) => t.h)).toFixed(1)})`);
        } else {
          const small = m.out.filter((t) => t.h < 43.5 || t.w < (t.x ? 27.5 : 43.5));
          check(!small.length, `${cfg.at}, ${what}: each takes a press on 44 px of height, a label, a face pile, + and +N more on 44 px of width, × and move on theirs (${small.map((t) => `${t.n} ${t.w.toFixed(1)}×${t.h.toFixed(1)}${t.all ? '' : ` beside “${t.miss}”`}`).join('; ') || 'all'})`);
        }
        check(!m.over.length, `${cfg.at}, ${what}: no two targets share a place (${m.over.join('; ') || 'none'})`);
      };
      try {
        await fx.go(page, '/song/tidal-224104660');
        await page.waitForFunction(() => document.querySelector('#htags .tagfaces') && document.querySelector('#htags .chipx') && !document.querySelector('#htags .tag-skel'));
        await page.screenshot({ path: path.join(SHOTS, `song-${cfg.w}.png`) });
        await see('song page', '#htags', 8);
        const more = page.locator('#htags [data-htag-more]:visible').first();
        if (await more.count()) { await more.click(); await see('song page, all tags', '#htags', 8); }
        const plus = await page.locator('#htags .ptag-add').first().boundingBox();
        check(Math.abs(plus.height - 32) < 0.6 && Math.abs(plus.width - 36) < 0.6, `${cfg.at}: the + is as high as a chip (${plus.width}×${plus.height})`);
        const group = await page.locator('#htags .tgroup-name').first().evaluate((e) => ({ f: parseFloat(getComputedStyle(e).fontSize), h: e.getBoundingClientRect().height }));
        check(group.f <= 12 && group.h <= 32.5, `${cfg.at}: a group's name is small and no higher than a chip (${group.f} px, ${group.h})`);

        await fx.go(page, '/genres'); await page.waitForSelector('[data-mytag]');
        await see('Your Pubky tags', '#main', 3);
        await fx.go(page, '/tag/a,electronic'); await page.waitForSelector('#tagpicked .ptag'); await page.waitForSelector('#tagcotags .ptag');
        await see('tag page, the tags looked for', '#tagpicked', 4);
        await see('tag page, also tagged', '#tagcotags', 3);
        await fx.go(page, `/person/${ME}`); await page.waitForSelector('[data-ptag]');
        await see('person', '#ptags', 5);
        await fx.go(page, '/search?q=hard'); await page.waitForSelector('#stags .ptag');
        await see('Search', '#stags', 3);
        await fx.go(page, '/smart/s4'); await page.waitForSelector('#smedit'); await page.click('#smedit'); await page.waitForSelector('#smtags .chipx');
        await see('smart collection', '#smtags', 3);
        const rm = await measure(page, '#smtags');
        if (!cfg.mouse) check(rm.out.every((t) => t.w >= 43.5), `${cfg.at}, smart collection: × is 44 px wide too, its label is no button (${rm.out.map((t) => t.w.toFixed(1)).join(', ')})`);

        await fx.go(page, '/'); await page.waitForSelector('.player #np .np-art'); await page.click('.player #np .np-art'); await page.waitForSelector('#nowplaying:not([hidden])');
        await page.locator('.np-dock [data-npsheet="more"]:visible, .np-sheet-tabs [data-npsheet="tags"]:visible').first().click();
        await page.waitForSelector('#nppubky .ptag');
        await see('Now playing', '#nppubky', 6);
        await page.locator('#nppubky').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `now-playing-${cfg.w}.png`) });
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(wide <= 0 && !state.errors.length, `${cfg.at}: nothing wider than the screen, no page errors (${wide}, ${state.errors.join('; ')})`);
      } catch (e) { check(false, `${cfg.at}: ${e.message.split('\n')[0]}`); await page.screenshot({ path: path.join(SHOTS, `stopped-${cfg.w}.png`) }).catch(() => {}); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
