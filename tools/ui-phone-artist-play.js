// The Android app without a node (phone mode): an artist of TIDAL or Qobuz plays.
//   * its page lists the top songs; Play and Shuffle start them, and nothing asks /discover/play
//     (which only a node has: "This needs an Odeion node");
//   * without top songs, Play, Shuffle, Play next and Add to queue ask the artist for songs to play
//     (?play=1: songs of the releases); the page itself never asks that by being looked at;
//   * while a slow Play next or Add to queue reads its songs, the player bar keeps the song that plays;
//   * songs that are slow come into the page after it is drawn; songs that failed offer Try again;
//   * ▶ on an artist in Search (the Top result, and a cover) plays too;
//   * nothing to play is said in plain words;
//   * a song's row this phone can't play says so and offers its site: it never leaves the app by itself.
// Real candidate assets, isolated responses: node tools/ui-phone-artist-play.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-artist-play-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const CAPS = ['search', 'items', 'sources', 'bookmarks', 'listens', 'songs', 'add-songs', 'service-library', 'home', 'service-downloads'];
const COVER = (c) => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${c}"/><circle cx="32" cy="32" r="18" fill="#f3c677"/></svg>`);
const NEEDS_NODE = 'This needs an Odeion node. Connect one in Settings.';
const SVC = {
  qobuz: { name: 'Qobuz', link: 'https://open.qobuz.com/artist/99', page: 'u-' + Buffer.from('https://open.qobuz.com/artist/99').toString('base64url') },
  tidal: { name: 'TIDAL', link: 'https://tidal.com/browse/artist/99', page: 'tidal-99' },
};
const TITLES = ['Harbour Lights', 'Slow Tide', 'Paper Boats', 'Northern Line', 'Glass Hours'];
const songsOf = (svc, from, titles = TITLES) => titles.map((title, k) => ({ no: null, title, artist: 'Fixture Band', duration_ms: 180000 + k * 7000, uri: `${svc}:track:${from + k}`, page: `${SVC[svc].link.replace(/artist.*/, 'track/')}${from + k}`, image: COVER(['#3a6ea5', '#7a4b8c', '#3f8f6b', '#a5563a', '#5b6370'][k % 5]), id: `${svc}-${from + k}`, album: k % 2 ? 'Second Record' : 'First Record', album_id: null }));
const release = (k) => ({ id: `r${k}`, title: ['First Record', 'Second Record', 'Third Record'][k], year: 2024 - k, image: COVER(['#7a4b8c', '#3f8f6b', '#a5563a'][k]), page: '', release_type: 'album' });
const pageOf = (svc, extra = {}) => ({
  kind: 'artist', id: SVC[svc].page, uri: SVC[svc].link.replace('/browse', ''), target: { uri: SVC[svc].link.replace('/browse', '') }, title: 'Fixture Band', image: COVER('#3a6ea5'),
  source: SVC[svc].name, source_id: svc, songs: [], total_ms: 0, albums: [0, 1, 2].map(release), catalogue: { source: svc, complete: true, total: 3 },
  versions: [], also_on: [], open_on: [{ source: svc, id: 'artist:99', label: SVC[svc].name, url: SVC[svc].link }], link: SVC[svc].link, about: [], section: 'home', suggested_tags: [],
  plays_from: { service: svc, kind: 'artist', id: '99', label: SVC[svc].name, url: SVC[svc].link, mode: 'full' }, pending: false, songs_failed: false, ...extra,
});

// A minute of silence for a song that has to play
const WAV = (() => { const rate = 16000, n = rate * 60, b = Buffer.alloc(44 + n * 2); b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; })();
const serveWav = (r) => {
  const m = /bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
  const a = m ? Number(m[1]) : 0, z = m && m[2] ? Math.min(Number(m[2]), WAV.length - 1) : WAV.length - 1;
  return r.fulfill({ status: m ? 206 : 200, contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes', 'content-length': String(z - a + 1), ...(m ? { 'content-range': `bytes ${a}-${z}/${WAV.length}` } : {}) }, body: WAV.subarray(a, z + 1) });
};

// `item(q)`: the answer to the artist's page (q: its query), in the shape of crates/pm-offline/src/phone/artist.rs
async function open(browser, svc, item, route = `/artist/${SVC[svc].page}`, hits = [], opts = {}) {
  const run = await fx.create(browser, 412, { mobile: true, touch: true, ...opts, fixtures: {
    '/info': { body: { name: 'This phone', mode: 'phone', capabilities: CAPS, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } },
    '/sources': { body: Object.entries(SVC).map(([id, s]) => ({ id, name: s.name, description: '', status: 'signed in', enabled: true, features: ['search', 'play', 'artists'], stage: 'unofficial', healthy: true })) },
    '/play-order': { body: { order: ['tidal', 'qobuz'], services: [] } },
    // (as the phone's own backend answers what only a node has)
    '/discover/play': { status: 503, body: { error: NEEDS_NODE } },
    ...opts.more,
  } });
  await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; for (const k of ['pm.browserQueue', 'pm.browserAt']) localStorage.removeItem(k); });
  run.asked = [];
  await run.page.route((u) => u.pathname === `/v1/item/artist/${SVC[svc].page}`, async (r) => {
    const q = new URL(r.request().url()).searchParams; run.asked.push(q.toString());
    const a = await item(q, run.asked.length); return r.fulfill({ status: a.status || 200, contentType: 'application/json', body: JSON.stringify(a.body || a) });
  });
  await run.page.route((u) => u.pathname === '/v1/search', (r) => r.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': svc }, body: JSON.stringify({ source: svc, status: 'ok', hits, counts: [] }) + '\n' }));
  await fx.go(run.page, route);
  return run;
}
// What waits to play: the queue the page keeps in this browser
const queue = (page) => page.evaluate(() => { try { const q = JSON.parse(localStorage.getItem('pm.browserQueue') || '[]'); return (Array.isArray(q) ? q : q.items || []).map((x) => x.uri); } catch { return []; } });
const queued = async (page, n) => { const end = Date.now() + 6000; for (;;) { const q = await queue(page); if (q.length >= n || Date.now() > end) return q; await page.waitForTimeout(50); } };
const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim()).join(' | '));
const noNode = async (run, tag) => {
  const said = await run.page.evaluate(() => document.body.innerText);
  check(!run.state.hits.some((h) => h.v === '/discover/play') && !/needs an Odeion node/.test(said), `${tag}: nothing asks /discover/play or says it needs a node`);
  check(!run.state.errors.length, `${tag}: no page errors (${run.state.errors.join('; ')})`);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a) => [...a].sort();

(async () => {
  const browser = await chromium.launch();
  try {
    for (const svc of ['qobuz', 'tidal']) {
      const top = songsOf(svc, 100); const uris = top.map((s) => s.uri);
      const more = songsOf(svc, 200, ['Album One', 'Album Two', 'Album Three']); const moreUris = more.map((s) => s.uri);
      // 1. The top songs on the page; Play and Shuffle
      for (const [button, name] of [['#iplay', 'Play'], ['#ishuffle', 'Shuffle']]) {
        const run = await open(browser, svc, () => pageOf(svc, { songs: top, total_ms: 970000 }));
        const { page, context } = run; const tag = `${svc} ${name}`;
        try {
          await page.waitForSelector('#isongs .srow', { timeout: 6000 }).catch(() => {});
          check(await page.locator('#isongs .srow').count() === 5, `${tag}: the page lists the top songs`);
          if (name === 'Play') { await fx.cleanCopy(page); await page.screenshot({ path: path.join(SHOTS, `${svc}-artist-412.png`), fullPage: true }); }
          await page.locator(button).tap();
          const q = await queued(page, 5);
          check(name === 'Play' ? same(q, uris) : same(sorted(q), sorted(uris)), `${tag}: starts the top songs (${q.join(', ')})`);
          check(same(run.asked, ['']), `${tag}: the page was asked for once (${JSON.stringify(run.asked)})`);
          await noNode(run, tag);
        } finally { await context.close(); }
      }
      // 2. No top songs: Play, Shuffle and the ⋯ menu ask for songs of the releases
      for (const name of ['Play', 'Shuffle', 'Play next', 'Add to queue']) {
        const failedTop = name === 'Shuffle';
        const run = await open(browser, svc, (q) => pageOf(svc, q.has('play') ? { songs: more } : { songs_failed: failedTop }));
        const { page, context } = run; const tag = `${svc} without top songs, ${name}`;
        try {
          await page.waitForSelector('#ialbums .tile', { timeout: 6000 });
          const words = await page.locator('#isongs').innerText();
          check(new RegExp(failedTop ? 'didn’t send the top songs' : 'lists no top songs').test(words) && /from the releases below/.test(words), `${tag}: the page says so (${JSON.stringify(words)})`);
          check(same(run.asked, ['']), `${tag}: looking at the page asks nothing more`);
          if (name === 'Play') await page.screenshot({ path: path.join(SHOTS, `${svc}-artist-no-top-songs-412.png`), fullPage: true });
          if (name === 'Play' || name === 'Shuffle') await page.locator(name === 'Play' ? '#iplay' : '#ishuffle').tap();
          else { await page.locator('#imore').tap(); await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: name }).tap(); }
          const q = await queued(page, 3);
          check(name === 'Shuffle' ? same(sorted(q), sorted(moreUris)) : same(q, moreUris), `${tag}: the releases' songs go in (${q.join(', ')})`);
          check(same(run.asked, ['', 'play=1']), `${tag}: asked once for songs to play (${JSON.stringify(run.asked)})`);
          await noNode(run, tag);
        } finally { await context.close(); }
      }
      // 3. Nothing by the artist plays
      {
        const run = await open(browser, svc, () => pageOf(svc, { albums: [] })); const { page, context } = run; const tag = `${svc} nothing to play`;
        try {
          await page.waitForSelector('#iplay', { timeout: 6000 });
          await page.locator('#iplay').tap();
          await page.waitForSelector('.toast', { timeout: 6000 }).catch(() => {});
          const said = await toasts(page);
          check(said.includes(`Nothing by Fixture Band plays on ${SVC[svc].name} here`), `${tag}: said in plain words (${said})`);
          check((await queue(page)).length === 0, `${tag}: nothing is queued`);
          await noNode(run, tag);
        } finally { await context.close(); }
      }
      // 4. ▶ on the artist in Search: the Top result, and its cover among other artists
      for (const [where, sel] of [['Top result', '#stop [data-splaytop]'], ['cover', '#sresults [data-skind="artist"] [data-tileplay]']]) {
        const hits = [{ kind: 'artist', id: SVC[svc].page, title: 'Fixture Band', subtitle: '', keys: [`artist:${svc}99`], sources: [svc] }, ...(where === 'cover' ? [{ kind: 'artist', id: 'tidal-5', title: 'Fixture Other', subtitle: '', keys: ['artist:other'], sources: ['tidal'] }] : [])];
        const run = await open(browser, svc, (q) => pageOf(svc, q.has('play') ? { songs: more } : {}), '/search?q=fixture', hits); const { page, context } = run; const tag = `${svc} Search, ${where}`;
        try {
          await page.waitForSelector(sel, { timeout: 6000 });
          await page.locator(sel).first().dispatchEvent('click');
          const q = await queued(page, 3);
          check(same(q, moreUris) && new URL(page.url()).pathname === '/search', `${tag}: ▶ on the artist plays from here (${q.join(', ')})`);
          await noNode(run, tag);
        } finally { await context.close(); }
      }
    }
    // 4b. An add that is slow: the bar keeps the playing song, nothing says it is starting
    for (const name of ['Play next', 'Add to queue']) {
      const first = songsOf('qobuz', 100, ['Playing Now']); const more = songsOf('qobuz', 200, ['Album One', 'Album Two']);
      const slow = fx.held(); let plays = 0;
      const run = await open(browser, 'qobuz', async (q) => { if (!q.has('play')) return pageOf('qobuz'); plays += 1; if (plays === 1) return pageOf('qobuz', { songs: first }); await slow.wait; return pageOf('qobuz', { songs: more }); }, undefined, [], { realAudio: true });
      const { page, context } = run; const tag = `slow ${name}`;
      await page.route(/\/v1\/sources\/qobuz\/stream\//, serveWav);
      const bar = () => page.evaluate(() => ({ title: [...document.querySelectorAll('.np-title')].map((e) => e.textContent.trim()).join(' | '), wait: document.querySelectorAll('.np-wait').length }));
      try {
        await page.waitForSelector('#iplay', { timeout: 6000 });
        await page.locator('#iplay').tap();
        await queued(page, 1);
        await page.waitForFunction(() => /Playing Now/.test([...document.querySelectorAll('.np-title')].map((e) => e.textContent).join()) && !document.querySelector('.np-wait'), null, { timeout: 6000 }).catch(() => {});
        const before = await bar();
        await page.locator('#imore').tap(); await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: name }).tap();
        const end = Date.now() + 5000; while (plays < 2 && Date.now() < end) await page.waitForTimeout(30);
        await page.waitForTimeout(300);
        const during = await bar();
        check(/Playing Now/.test(before.title) && !before.wait, `${tag}: a song plays before it (${JSON.stringify(before)})`);
        check(plays === 2 && /Playing Now/.test(during.title) && !during.wait, `${tag}: the bar keeps that song while the add is read (${JSON.stringify(during)})`);
        slow.go();
        const q = await queued(page, 3);
        check(same(q, [...first, ...more].map((s) => s.uri)), `${tag}: the songs are added (${q.join(', ')})`);
        await noNode(run, tag);
      } finally { slow.go(); await context.close(); }
    }
    // 5. Slow top songs come into the page after it is drawn
    {
      const top = songsOf('qobuz', 100);
      const run = await open(browser, 'qobuz', (q, n) => pageOf('qobuz', n === 1 ? { pending: true } : { songs: top })); const { page, context } = run;
      try {
        await page.waitForSelector('#ialbums .tile', { timeout: 6000 });
        check(/Getting the top songs/.test(await page.locator('#isongs').innerText()) && await page.locator('#ialbums .tile').count() === 3, 'slow songs: the page is there with its releases and says the songs are coming');
        await page.waitForSelector('#isongs .srow', { timeout: 8000 }).catch(() => {});
        check(await page.locator('#isongs .srow').count() === 5, 'slow songs: they come in by themselves');
        await noNode(run, 'slow songs');
      } finally { await context.close(); }
    }
    // 5b. A song known only by another site's link: said, with the site offered
    for (const [site, link] of [['MusicBrainz', 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000001'], ['Spotify', 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC']]) {
      const mbEmpty = site === 'MusicBrainz' ? { '/item/song/mb-00000000-0000-4000-8000-000000000001': { body: { kind: 'song', id: 'mb-00000000-0000-4000-8000-000000000001', title: 'Far Song', songs: [] } } } : {};
      const run = await open(browser, 'qobuz', () => pageOf('qobuz'), '/search?q=nothing', [], { more: { '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [{ kind: 'track', uri: link, page: link, title: 'Far Song', artist: 'Someone' }], tags: [] } }, ...mbEmpty } });
      const { page, context } = run; const tag = `a song on ${site}`;
      try {
        await fx.go(page, '/search');
        await page.evaluate(() => { window.opened = []; window.open = (u) => { window.opened.push(u); return null; }; });
        await page.waitForSelector('#ex-trending-songs:not([hidden]) [data-srow]', { timeout: 6000 });
        await page.locator('#ex-trending-songs [data-srow]').first().tap();
        await page.waitForSelector('.toast.show', { timeout: 4000 }).catch(() => {});
        const said = await toasts(page);
        check(said.includes('“Far Song” doesn’t play on your services') && said.includes(`Open on ${site}`), `${tag}: said in plain words, with the site offered (${said})`);
        check(same(await page.evaluate(() => window.opened), []), `${tag}: the app is not left without a word`);
        await page.locator('.toast .toast-act').tap({ timeout: 3000 }).catch(() => {});
        check(same(await page.evaluate(() => window.opened), [link]), `${tag}: the button opens it there`);
        await noNode(run, tag);
      } finally { await context.close(); }
    }
    // 6. Top songs that failed: Try again reads them again
    {
      const run = await open(browser, 'qobuz', (q) => pageOf('qobuz', q.has('refresh') ? { songs: songsOf('qobuz', 100) } : { songs_failed: true })); const { page, context } = run;
      try {
        await page.waitForSelector('[data-songsretry]', { timeout: 6000 }).catch(() => {});
        await page.locator('[data-songsretry]').tap();
        await page.waitForSelector('#isongs .srow', { timeout: 6000 }).catch(() => {});
        check(await page.locator('#isongs .srow').count() === 5 && same(run.asked, ['', 'refresh=1']), `failed songs: Try again brings them (${JSON.stringify(run.asked)})`);
        await noNode(run, 'failed songs');
      } finally { await context.close(); }
    }
  } catch (e) { check(false, `the run went to its end (${String(e && e.message).split('\n')[0]})`); } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
