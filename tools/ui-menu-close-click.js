// A click on a song row that only closes its ⋯ menu doesn't count as the first click of a double
// click. Before, it was remembered as a click on the row, so the next quick click on the row (the
// browser's double click second) was held as one and did nothing: open ⋯, click the row to close it,
// click the row again to play it, and nothing played. Now that click plays the song, on a library song
// row (Songs) and on an album's song row; the menu's closing click still plays nothing, and a real
// double click on a row still starts its song once.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-menu-close-click.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/menu-close-click-shots');
fs.mkdirSync(shots, { recursive: true });
const tracks = Array.from({ length: 4 }, (_, i) => ({ ...fx.track, id: i + 1, title: `Song ${i + 1}`, canonical_uri: `${fx.SONG}?n=${i + 1}` }));
const songs = tracks.map((t, i) => ({ no: i + 1, title: t.title, artist: 'Sefa', artist_id: 'lib-11', duration_ms: 240000, uri: null, track_id: t.id, id: `lib-${t.id}`, page: `lib-${t.id}` }));
const album = { uri: null, source: 'library', source_id: 'library', plays_from: { service: 'library', label: 'Your library' }, connect: [], reading: false, pending: false, albums: [], versions: [], also_on: [], open_on: [], related: [], concerts: [],
  kind: 'album', id: 'lib-7', target: { album_id: 7 }, title: 'Journey', artist: { name: 'Sefa', id: 'lib-11' }, album: null, year: 2020, songs, about: [], about_text: null, image_credit: null };
const fixtures = { '/item/album/lib-7': { body: album }, '/item/album/lib-7/extras': { body: { collections: [], related: [], concerts: [], similar: [] } } };
for (const t of tracks) fixtures[`/library/tracks/${t.id}`] = { body: t };

let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };
const PAGES = [
  { at: '/tracks', name: 'Songs', row: '.tracks[data-list="all"] .track', more: '[data-act="more"]' },
  { at: '/album/lib-7', name: 'Album', row: '#main [data-srow]', more: '[data-smore]' },
];

// Each time the app's player is given a song's file (a fixture's play() is a no-op), by track id
async function open(browser, width) {
  const run = await fx.create(browser, width, { tracks, fixtures });
  await run.context.addInitScript(() => {
    window.__starts = [];
    const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, get() { return d.get.call(this); }, set(v) { const m = /\/library\/tracks\/(\d+)\/file/.exec(v); if (m) window.__starts.push(m[1]); d.set.call(this, v); } });
  });
  return run;
}
const starts = (page) => page.evaluate(() => window.__starts.slice());
const reset = (page) => page.evaluate(() => { window.__starts.length = 0; });
// (a song's menu first reads your collections; a click outside closes it from the next timer on, so one of the
// page's own timers goes first)
const menuOpens = (page) => page.waitForFunction(() => { const m = document.querySelector('.popover.menu'); return !!m && !m.hidden; }, null, { timeout: 5000 }).then(() => page.evaluate(() => new Promise((r) => { setTimeout(() => r(!document.querySelector('.popover.menu').hidden), 50); })), () => false);
const menuOpen = (page) => page.evaluate(() => { const m = document.querySelector('.popover.menu'); return !!m && !m.hidden; });
// A point in the row's middle that is on no link or button (the row's own blank space)
const blankPoint = (row) => row.evaluate((r) => {
  const b = r.getBoundingClientRect(); const y = b.top + b.height / 2;
  for (let x = b.left + b.width * 0.3; x < b.right - 20; x += 4) { const el = document.elementFromPoint(x, y); if (el && r.contains(el) && !el.closest('a, button, input, .dur, .fmt')) return { x, y }; }
  return null;
});
const second = async (page, p) => { await page.mouse.move(p.x, p.y); await page.mouse.down({ clickCount: 2 }); await page.mouse.up({ clickCount: 2 }); };

async function run(browser, width) {
  for (const pg of PAGES) {
    const { context, page, state } = await open(browser, width);
    const label = `${width} ${pg.name}`;
    try {
      await fx.go(page, pg.at);
      const row = page.locator(pg.row).nth(1); await row.waitFor(); await page.waitForTimeout(500);
      const want = String(tracks[1].id);
      const p = await blankPoint(row);
      check(!!p, `${label}: the row has a blank spot to click`);
      if (!p) continue;
      // ⋯, then a click on the row closes the menu (and plays nothing), then a quick second click plays it
      await reset(page);
      await row.hover(); await row.locator(pg.more).click();
      check(await menuOpens(page), `${label}: ⋯ opens the row's menu`);
      await page.mouse.click(p.x, p.y); await page.waitForTimeout(150);
      check(!(await menuOpen(page)), `${label}: a click on the row closes the menu`);
      check((await starts(page)).length === 0, `${label}: the click that closes the menu plays nothing (${JSON.stringify(await starts(page))})`);
      await page.screenshot({ path: path.join(shots, `${pg.name.toLowerCase()}-closed-${width}.png`) });
      await second(page, p); await page.waitForTimeout(600);
      check(JSON.stringify(await starts(page)) === JSON.stringify([want]), `${label}: the next quick click on the row (a double click's second) plays it (${JSON.stringify(await starts(page))}, want [${want}])`);
      await page.screenshot({ path: path.join(shots, `${pg.name.toLowerCase()}-played-${width}.png`) });
      // A real double click on the row, with no menu, still starts its song once
      await page.waitForTimeout(700); await reset(page);
      const q = await blankPoint(page.locator(pg.row).nth(2));
      check(!!q, `${label}: the next row has a blank spot to click`);
      if (!q) continue;
      await page.mouse.click(q.x, q.y); await second(page, q); await page.waitForTimeout(600);
      check(JSON.stringify(await starts(page)) === JSON.stringify([String(tracks[2].id)]), `${label}: a double click on a row starts its song once (${JSON.stringify(await starts(page))})`);
      // A non-menu route change while a ⋯ menu is open (e.g. a debounced search firing) closes the menu
      await row.hover(); await row.locator(pg.more).click();
      check(await menuOpens(page), `${label}: ⋯ opens before non-menu navigation`);
      await page.evaluate(() => { const s = document.getElementById('search'); s.value = 'sefa'; s.dispatchEvent(new Event('input', { bubbles: true })); });
      await page.waitForFunction(() => location.pathname === '/search', null, { timeout: 5000 });
      await page.waitForTimeout(100);
      check(!(await menuOpen(page)), `${label}: non-menu setView closes open ⋯ menu`);
      check(state.errors.length === 0, `${label}: no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }
}

async function runPopovers(browser) {
  const song = { uri: fx.SONG, title: 'Journey Through Time', artist: 'Sefa', album: 'Journey', duration_ms: 240000 };
  const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:k', transport: 'playing', now_playing: { item: song, index: 0, position_ms: 10000, duration_ms: 240000, signal_path: { stages: [{ name: 'Source', in_format: { sample_rate: 44100, bits: 16, channels: 2, codec: 'flac' }, out_format: { sample_rate: 44100, bits: 16, channels: 2, codec: 'pcm' }, quality: 'lossless' }] } }, queue: [song], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40, muted: false } };
  const job = { id: 'j1', kind: 'copy', state: 'running', total: 10, done: 3, failed: 0, skipped: 0, bytes_total: 100e6, bytes_done: 30e6, errors: [], errors_count: 0, current_folder: '/music' };
  const { context, page, state } = await fx.create(browser, 1024, {
    tracks,
    zone: 'kitchen',
    fixtures: {
      ...fixtures,
      '/zones': { body: [kitchen] },
      '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
      '/zones/kitchen/queue': { body: kitchen.queue },
      '/pubky/files/jobs': { body: { current: job, queued: [], last: null } },
    },
  });
  await context.routeWebSocket(/\/v1\/events/, (ws) => {
    ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] }));
  });
  try {
    for (const [name, trigger, panelSel, q] of [
      ['#qpanel', '#quality', '#qpanel', 'sefa-q'],
      ['#volpop', '#volbtn', '#volpop', 'sefa-v'],
      ['#jobpop', '#jobchip', '#jobpop', 'sefa-j'],
    ]) {
      await fx.go(page, '/album/lib-7');
      await page.locator(trigger).waitFor({ state: 'visible', timeout: 5000 });
      await page.locator(trigger).click();
      await page.locator(`${panelSel}:not([hidden])`).waitFor({ timeout: 5000 });
      const opened = await page.evaluate((sel) => ({
        open: !document.querySelector(sel)?.hidden,
        scrim: !document.getElementById('scrim')?.hidden,
        transient: !!history.state?.transient,
      }), panelSel);
      check(opened.open && opened.scrim && opened.transient, `1024 ${name}: opens with scrim and transient history (${JSON.stringify(opened)})`);
      await page.evaluate((val) => { const s = document.getElementById('search'); s.value = val; s.dispatchEvent(new Event('input', { bubbles: true })); }, q);
      await page.waitForFunction(() => location.pathname === '/search', null, { timeout: 5000 });
      await page.waitForTimeout(100);
      const after = await page.evaluate((sel) => ({
        hidden: !!document.querySelector(sel)?.hidden,
        scrimHidden: !!document.getElementById('scrim')?.hidden,
        transient: !!history.state?.transient,
      }), panelSel);
      check(after.hidden && after.scrimHidden && !after.transient, `1024 ${name}: non-menu setView closes panel and hides scrim (${JSON.stringify(after)})`);
    }
    check(state.errors.length === 0, `1024 popovers: no page errors (${state.errors.join('; ')})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try { for (const w of [1280, 1024, 768]) await run(browser, w); await runPopovers(browser); } finally { await browser.close(); }
  console.log(`\n${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
