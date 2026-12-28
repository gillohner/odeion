// A song played from a service says "Playing from <service>" only when it plays. On This browser, a
// Bookmarks row's Play for a song not in the library first asks where it plays from (5 s here, 1.5 s alone);
// Bookmarks' Play pressed meanwhile is the last word, so the song found late starts nothing, and now
// it says nothing either (before: "Playing from TIDAL" while Bookmarks' songs played on). With no
// later press the song plays and the toast says so, as before.
// On Kitchen: a Bookmarks album's Play, then the row's Play, then the zone switched to This browser
// while the album is read: the row's song plays on Kitchen and says so, and the album, pressed before
// anything on This browser, still starts there once read (the row's Play on Kitchen gave This browser
// no number of its own, which would have made the album's songs count as late).
// On Kitchen, "Playing from TIDAL" shows once Kitchen has the song (before: as soon as it was found,
// while the queue was still on its way), not at all when Kitchen refuses it (before: "Playing from
// TIDAL", then the error), not for YouTube Kitchen can't play (its menu opens; before, the toast said it
// played), and not for a Home song's Add to queue (it says "Added to queue"; before, "Playing from
// TIDAL" first, while the add was on its way). On This browser, a song found on Deezer keeps
// Deezer's once-only note that it plays 30 s previews (no "Playing from Deezer" over it). On Kitchen,
// a switch to This browser while Kitchen takes the song: the toast names Kitchen, "Playing from TIDAL
// on Kitchen" (before: "Playing from TIDAL", with This browser on show though Kitchen played it).
// At 1280, 1024 and 768 px. Real candidate assets, isolated API fixtures; no node needed.
//   node tools/ui-discover-late-toast.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'discover-late-toast-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ELSE = 'https://sefa.bandcamp.com/track/elsewhere';
const saved = [21, 22].map((id) => ({ ...fx.track, id, title: `Saved ${id}`, mbid: null, canonical_uri: null }));
const fixtures = {
  '/favourites': { body: { uris: [...saved.map((t) => `track:${t.id}`), ELSE], tracks: saved, albums: [], artists: [], other: [ELSE] } },
  '/discover/describe': { body: [{ uri: ELSE, page: ELSE, title: 'Elsewhere', artist: 'Sefa', kind: 'track', site: 'bandcamp', also_on: [], connect: [] }] },
  // (found on TIDAL: one song, not in the library)
  '/discover/play': { body: { uri: ELSE, plays_from: { service: 'tidal', label: 'TIDAL' }, items: [{ uri: 'tidal:track:55', title: 'Elsewhere', artist: 'Sefa', album: '', duration_ms: 200000, image: null }], track_ids: [], connect: [] } },
};
for (const t of saved) fixtures[`/library/tracks/${t.id}`] = { body: t };
// Every toast said, in order (a toast's text and its show class are two changes: one toast is one entry)
const logToasts = (page) => page.addInitScript(() => {
  window.__toasts = [];
  document.addEventListener('DOMContentLoaded', () => {
    const t = document.getElementById('toast'); if (!t) return;
    let shown = false; new MutationObserver(() => { const on = t.classList.contains('show'); const s = (t.firstChild && t.firstChild.nodeType === 3 ? t.firstChild.data : t.textContent).trim(); if (s && on && (!shown || s !== window.__toasts[window.__toasts.length - 1])) window.__toasts.push(s); shown = on && !!s; }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
});
const src = (page) => page.evaluate(() => (document.querySelector('audio') && document.querySelector('audio').getAttribute('src')) || '');

async function run(browser, width, later) {
  const at = `${width} ${later ? "Bookmarks' Play pressed while the row's song is found" : 'the row\'s Play alone'}`;
  const { page, context, state } = await fx.create(browser, width, { fixtures, zone: 'browser', delay: (v) => (v === '/discover/play' ? (later ? 7000 : 1500) : 0) });
  await logToasts(page);
  let answered = 0; page.on('requestfinished', (r) => { if (new URL(r.url()).pathname === '/v1/discover/play') answered++; });
  try {
    await fx.go(page, '/favourites');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    const there = await play.waitFor({ timeout: 15000 }).then(() => true, () => false) && await page.locator('#favplay').waitFor({ timeout: 6000 }).then(() => true, () => false);
    check(there, `${at}: the row's Play and Bookmarks' Play are there`);
    if (!there) return;
    await page.waitForTimeout(300);
    const t0 = Date.now();
    await play.click();
    if (later) {
      await page.click('#favplay');
      const ms = Date.now() - t0;
      const first = await page.waitForFunction(() => /\/library\/tracks\/21\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 6000 }).then(() => true, () => false);
      check(first && ms < 6700, `${at}: Bookmarks' Play, ${ms} ms after the row's, plays Bookmarks' songs (${await src(page)})`);
    }
    for (let k = 0; k < 200 && !answered; k++) await page.waitForTimeout(50);
    check(answered === 1, `${at}: where the song plays from is answered (${answered})`);
    await page.waitForTimeout(800); // (what it starts, and says, once found)
    const said = await page.evaluate(() => window.__toasts);
    const now = await src(page);
    await page.screenshot({ path: path.join(SHOTS, `${later ? 'late' : 'alone'}-${width}.png`) });
    if (later) {
      check(/\/library\/tracks\/21\//.test(now), `${at}: once the song is found, Bookmarks' songs still play (${now})`);
      check(!said.some((s) => /^Playing from/.test(s)), `${at}: no "Playing from TIDAL" for the song that starts nothing (${JSON.stringify(said)})`);
    } else {
      check(/\/sources\/tidal\/stream\/55/.test(now), `${at}: the song plays from TIDAL (${now})`);
      check(said.includes('Playing from TIDAL'), `${at}: the toast says "Playing from TIDAL" (${JSON.stringify(said)})`);
    }
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

const kitchen = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, shuffle: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
const kitchenFixtures = { '/zones': { body: [kitchen] }, '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }] }, '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } }, '/zones/kitchen/load': { body: kitchen } };
const kitchenEvents = (context) => context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchen] })); });

async function runKitchen(browser, width) {
  const at = `${width} Kitchen, a Bookmarks album's Play, the row's Play, then This browser`;
  const albumSongs = [31, 32, 33].map((id) => ({ ...fx.track, id, title: `Album song ${id}`, mbid: null, canonical_uri: null }));
  const album = { ...fx.track.album, id: 7, title: 'Album Seven', album_artist: 'Sefa', year: 2020, tracks: 3 };
  const kfix = { ...fixtures, ...kitchenFixtures, '/favourites': { body: { ...fixtures['/favourites'].body, uris: [...fixtures['/favourites'].body.uris, 'album:7'], albums: [album] } }, '/library/albums/7/tracks': { body: { tracks: albumSongs } } };
  for (const t of albumSongs) kfix[`/library/tracks/${t.id}`] = { body: t };
  const { page, context, state } = await fx.create(browser, width, { fixtures: kfix, zone: 'kitchen', delay: (v) => (v === '/library/albums/7/tracks' ? 7000 : 0) });
  await kitchenEvents(context);
  await logToasts(page);
  try {
    await fx.go(page, '/favourites');
    const tile = page.locator('.tile[data-album="7"] [data-tileplay]');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    const there = await tile.waitFor({ state: 'attached', timeout: 15000 }).then(() => true, () => false) && await play.waitFor({ timeout: 15000 }).then(() => true, () => false);
    check(there, `${at}: the album's Play and the row's Play are there`);
    if (!there) return;
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
    const t0 = Date.now();
    const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v) && h.at >= t0).length;
    await tile.click();
    await play.click();
    const toKitchen = await page.waitForFunction(() => (window.__toasts || []).includes('Playing from TIDAL'), null, { timeout: 5000 }).then(() => true, () => false);
    for (let k = 0; k < 20 && !sent(); k++) await page.waitForTimeout(50); // (the toast shows once the queue is in)
    check(toKitchen && sent() > 0, `${at}: the row's song is sent to Kitchen and says "Playing from TIDAL" (${sent()} sent, ${JSON.stringify(await page.evaluate(() => window.__toasts))})`);
    await page.click('#zonebtn');
    await page.click('#zonepop [data-zone="browser"]');
    const switched = await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'browser', null, { timeout: 5000 }).then(() => true, () => false);
    const ms = Date.now() - t0;
    check(switched && ms < 6700, `${at}: the zone is This browser before the album is read (${ms} ms)`);
    const started = await page.waitForFunction(() => /\/library\/tracks\/31\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 12000 }).then(() => true, () => false);
    await page.screenshot({ path: path.join(SHOTS, `kitchen-then-browser-${width}.png`) });
    check(started, `${at}: once read, the album plays on This browser (${await src(page)})`);
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

// What a song found on a service says on Kitchen: `how` is 'slow' (Kitchen answers the queue after
// 5 s), 'refused' (it answers with an error), 'youtube' (found on YouTube, which Kitchen can't play)
// or 'add' (a Home song's Add to queue, answered after 5 s); 'deezer' is the row's Play on This
// browser for a song found on Deezer; 'switch' is 'slow' with the zone switched to This browser
// while Kitchen takes the song
const YT = 'youtube:video:dQw4w9WgXcQ';
async function runZoneSays(browser, width, how) {
  const at = `${width} ${how === 'deezer' ? 'This browser' : 'Kitchen'}, ${{ slow: "the row's Play, Kitchen slow to take it", refused: "the row's Play, Kitchen refuses it", youtube: "the row's Play for a song on YouTube", add: "a Home song's Add to queue", deezer: "the row's Play for a song on Deezer", switch: "the row's Play, then This browser while Kitchen takes it" }[how]}`;
  const ELSE_ADD = 'https://sefa.bandcamp.com/track/elsewhere-discover';
  const kfix = { ...fixtures, ...kitchenFixtures, '/discover/explore/trending-songs': { body: { section: 'trending-songs', items: [{ kind: 'track', title: 'Elsewhere', artist: 'Sefa', uri: how === 'add' ? ELSE_ADD : ELSE, page: how === 'add' ? ELSE_ADD : ELSE }], tags: [] } } };
  if (how === 'youtube') kfix['/discover/play'] = { body: { uri: ELSE, plays_from: { service: 'youtube', label: 'YouTube' }, items: [{ uri: YT, title: 'Elsewhere', artist: 'Sefa', album: '', duration_ms: 200000, image: null }], track_ids: [], connect: [] } };
  if (how === 'deezer') kfix['/discover/play'] = { body: { uri: ELSE, plays_from: { service: 'deezer', label: 'Deezer' }, items: [{ uri: 'deezer:track:77', title: 'Elsewhere', artist: 'Sefa', album: '', duration_ms: 30000, image: null }], track_ids: [], connect: [] } };
  const slow = how === 'slow' || how === 'add' || how === 'switch';
  const { page, context, state } = await fx.create(browser, width, { fixtures: kfix, zone: how === 'deezer' ? 'browser' : 'kitchen', delay: (v, m) => (slow && m === 'POST' && v === '/zones/kitchen/queue' ? 5000 : 0) });
  await kitchenEvents(context);
  if (how === 'refused') await page.route('**/v1/zones/kitchen/queue', (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Kitchen is not answering' }) }) : r.fallback()));
  await logToasts(page);
  let answered = 0; page.on('requestfinished', (r) => { const u = new URL(r.url()); if (u.pathname === '/v1/zones/kitchen/queue' && r.method() === 'POST') answered++; });
  const said = () => page.evaluate(() => window.__toasts);
  try {
    await fx.go(page, how === 'add' ? '/home/trending-songs' : '/favourites');
    const press = how === 'add' ? page.locator('[data-srow] [data-smore]').first() : page.locator('#favother .list-row [data-dplay]').first();
    const there = await press.waitFor({ timeout: 15000 }).then(() => true, () => false);
    check(there, `${at}: the ${how === 'add' ? "song's menu" : "row's Play"} is there`);
    if (!there) return;
    if (how !== 'deezer') await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
    const t0 = Date.now();
    const sent = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/kitchen/queue' && h.at >= t0).length;
    await press.click();
    if (how === 'deezer') {
      const started = await page.waitForFunction(() => /deezer/.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 10000 }).then(() => true, () => false);
      await page.waitForTimeout(400);
      const all = await said();
      await page.screenshot({ path: path.join(SHOTS, `browser-deezer-${width}.png`) });
      check(started, `${at}: the song plays from Deezer (${await src(page)})`);
      check(/30-second preview/.test(all[all.length - 1] || '') && !all.some((s) => /^Playing from/.test(s)), `${at}: Deezer's preview note stays, no "Playing from Deezer" over it (${JSON.stringify(all)})`);
      check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      return;
    }
    if (how === 'add') await page.getByRole('menuitem', { name: 'Add to queue' }).click();
    if (how === 'youtube') {
      const menu = await page.getByText(/YouTube plays only/).first().waitFor({ timeout: 10000 }).then(() => true, () => false);
      await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(SHOTS, `kitchen-youtube-${width}.png`) });
      check(menu, `${at}: the menu says YouTube plays only in this browser`);
      check(!(await said()).some((s) => /^Playing from/.test(s)) && !sent(), `${at}: no "Playing from YouTube" and nothing sent to Kitchen (${sent()} sent, ${JSON.stringify(await said())})`);
    } else {
      for (let k = 0; k < 40 && !sent() && !answered; k++) await page.waitForTimeout(50); // (a refused POST is answered by its own route: not in state.hits)
      if (slow) {
        await page.waitForTimeout(700); // (Kitchen still has the queue: 5 s)
        const before = await said();
        check(sent() === 1 && !answered && !before.some((s) => /^Playing from/.test(s)), `${at}: while Kitchen takes the song, no "Playing from TIDAL" yet (${sent()} sent, ${answered} answered, ${JSON.stringify(before)})`);
      }
      if (how === 'switch') {
        await page.click('#zonebtn');
        await page.click('#zonepop [data-zone="browser"]');
        const switched = await page.waitForFunction(() => localStorage.getItem('pm.zone') === 'browser', null, { timeout: 5000 }).then(() => true, () => false);
        check(switched && !answered, `${at}: the zone is This browser before Kitchen has the song (${answered} answered)`);
      }
      for (let k = 0; k < 200 && !answered; k++) await page.waitForTimeout(50);
      await page.waitForTimeout(400);
      const all = await said();
      await page.screenshot({ path: path.join(SHOTS, `kitchen-${how}-${width}.png`) });
      if (how === 'switch') check(answered === 1 && all.includes('Playing from TIDAL on Kitchen') && !all.includes('Playing from TIDAL'), `${at}: once Kitchen has it, the toast says "Playing from TIDAL on Kitchen" (${JSON.stringify(all)})`);
      if (how === 'slow') check(answered === 1 && all.includes('Playing from TIDAL'), `${at}: once Kitchen has it, the toast says "Playing from TIDAL" (${JSON.stringify(all)})`);
      if (how === 'refused') check(answered === 1 && !all.some((s) => /^Playing from/.test(s)) && all.some((s) => /Kitchen is not answering/.test(s)), `${at}: only the error, no "Playing from TIDAL" (${JSON.stringify(all)})`);
      if (how === 'add') check(answered === 1 && !all.some((s) => /^Playing from/.test(s)) && all.includes('Added to queue'), `${at}: only "Added to queue", no "Playing from TIDAL" (${JSON.stringify(all)})`);
    }
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

// (`add`: a saved song added to the queue meanwhile, while the song is found ('found') or while Spotify's
// devices are read ('devices'). Spotify plays on its own device, so it still starts)
async function runSpotifyStale(browser, width, add) {
  const at = `${width} This browser, slow Spotify Connect ${add ? `with a song added to the queue meanwhile (${add})` : "overtaken by Bookmarks' Play"}`;
  const spFix = {
    ...fixtures,
    '/discover/play': { body: { uri: ELSE, plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' }, spotify_uris: ['spotify:track:99'], items: [], track_ids: [], connect: [] } },
    '/sources/spotify/devices': { body: [{ id: 'sp1', name: 'Speaker', type: 'Speaker', is_active: true }] },
    '/sources/spotify/play': { body: {} },
  };
  const { page, context, state } = await fx.create(browser, width, { fixtures: spFix, zone: 'browser', delay: () => 0 });
  await logToasts(page);
  // (the answer it waits for is held until the other press is in)
  let devices = 0; let finds = 0; let go; const held = new Promise((r) => { go = r; }); const found = add === 'found';
  await page.route('**/v1/sources/spotify/devices', async (r) => { devices++; if (!found) await held; return r.fallback(); });
  if (found) await page.route('**/v1/discover/play*', async (r) => { finds++; await held; return r.fallback(); });
  try {
    await fx.go(page, '/favourites');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    await play.waitFor({ timeout: 15000 });
    await page.locator('#favplay').waitFor({ timeout: 6000 });
    await page.waitForTimeout(200);
    await play.click();
    const asked = () => devices;
    if (add !== 'found') { for (let k = 0; k < 40 && !asked(); k++) await page.waitForTimeout(50); check(asked() === 1, `${at}: Spotify's devices are asked for first (${asked()})`); }
    if (found) for (let k = 0; k < 80 && !finds; k++) await page.waitForTimeout(50);
    if (add) {
      const row = page.locator('#favsongs .track').first(); await row.hover();
      await row.locator('[data-act="more"]').click();
      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Add to queue' }).click();
      await page.waitForFunction(() => (window.__toasts || []).includes('Added to queue'), null, { timeout: 6000 });
      const sp = () => state.hits.filter((h) => h.v === '/sources/spotify/play').length;
      check(sp() === 0 && asked() === (add === 'found' ? 0 : 1), `${at}: the song is in before Spotify is asked to play (${asked()} asks for its devices)`);
      go();
      for (let k = 0; k < 120 && !sp(); k++) await page.waitForTimeout(50);
      check(sp() === 1, `${at}: Spotify still starts (${sp()})`);
      check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
      return;
    }
    await page.click('#favplay');
    await page.waitForFunction(() => /\/library\/tracks\/21\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 6000 });
    const read = page.waitForResponse((r) => /spotify\/devices/.test(r.url())); go(); await (await read).finished(); await page.waitForTimeout(400);
    const spCalls = state.hits.filter((h) => h.v === '/sources/spotify/play').length;
    const said = await page.evaluate(() => window.__toasts);
    check(spCalls === 0 && !said.includes('Playing on Spotify'), `${at}: superseded Spotify Connect plan does not start Spotify (${spCalls} calls, ${JSON.stringify(said)})`);
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

// `how`: 'next' and 'back' (Previous within 3 s) start the paused Kitchen, from the bar, 'zones' and 'zonesback' from its
// card, 'radio' too (Next on the last song, its radio goes on): they call the Spotify start off. The Kitchen starts nothing
// for 'past' and 'zonespast' (Previous past 3 s), 'first' (Previous on the first song) and 'last', 'one', 'station' (Next on
// the last one: no radio, repeat one, a station the radio can't go on from), nor for 'other' (Next on the Office): Spotify starts
async function runSpotifyPausedNext(browser, width, how) {
  const fromZones = how.startsWith('zones') || how === 'other'; const back = /back|past|first/.test(how); const silent = /past|first|last|one$|station/.test(how); const off = !silent && how !== 'other'; const near = /back|first/.test(how);
  const on = how === 'other' ? 'office' : 'kitchen'; const step = back ? 'previous' : 'next';
  const at = `${width} Kitchen paused, ${on === 'office' ? 'the Office\'s ' : fromZones ? 'Zones card ' : ''}${back ? `Previous ${near ? 'within' : 'past'} 3 s` : 'Next'}${{ first: ' on the first song', last: ' on the last song', one: ' on the last song, radio and repeat one on,', station: ' on a station, radio on,', radio: ' on the last song, radio on,', radio_qobuz: ' on the last Qobuz song, radio on,', radio_track: ' on the last library song, radio on,' }[how] || ''} while Spotify Connect devices wait`;
  const lastUri = how === 'station' ? 'https://radio.example/live' : how === 'radio_qobuz' ? 'qobuz:track:2' : how === 'radio_track' ? 'track:2' : 'tidal:track:2';
  const pausedKitchen = { ...kitchen, transport: 'paused', queue: [{ id: 1, uri: 'track:1', title: 'Paused song' }, { id: 2, uri: lastUri, title: 'Next song' }], repeat: how === 'one' ? 'one' : 'off', queue_index: /back|past|last|radio|one$|station/.test(how) ? 1 : 0, radio: /radio|one$|station/.test(how), now_playing: { item: { title: 'Paused song' }, duration_ms: 180000, position_ms: near ? 1500 : 10000 } };
  const office = { ...pausedKitchen, id: 'office', name: 'Office' }; const zonesNow = on === 'office' ? [pausedKitchen, office] : [pausedKitchen];
  const after = (z) => (/last|one$|station/.test(how) ? { ...z, transport: 'stopped', now_playing: null } : silent ? { ...z, now_playing: { ...z.now_playing, position_ms: 0 } } : { ...z, transport: 'playing', queue_index: 1, now_playing: { item: { title: 'Next song' }, duration_ms: 180000, position_ms: 0 } });
  const spFix = {
    ...fixtures,
    ...kitchenFixtures,
    '/zones': { body: zonesNow },
    '/zones/kitchen/transport': { body: after(pausedKitchen) },
    '/zones/office/transport': { body: after(office) },
    '/discover/play': { body: { uri: ELSE, plays_from: { service: 'spotify', label: 'Spotify', mode: 'connect' }, spotify_uris: ['spotify:track:99'], items: [], track_ids: [], connect: [] } },
    '/sources/spotify/devices': { body: [{ id: 'sp1', name: 'Speaker', type: 'Speaker', is_active: true }] },
    '/sources/spotify/play': { body: {} },
  };
  const { page, context, state } = await fx.create(browser, width, { fixtures: spFix, zone: 'kitchen', delay: () => 0 });
  await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: zonesNow })); });
  await logToasts(page);
  let devices = 0; let go; const held = new Promise((r) => { go = r; });
  await page.route('**/v1/sources/spotify/devices', async (r) => { devices++; await held; return r.fallback(); });
  try {
    await fx.go(page, '/favourites');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    await play.waitFor({ timeout: 15000 });
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
    await play.click();
    for (let k = 0; k < 200 && !devices; k++) await page.waitForTimeout(50);
    check(devices === 1, `${at}: Spotify devices asked first (${devices})`);
    if (fromZones) {
      await page.locator('.nav-item[data-view="zones"]').first().click();
      const stepBtn = page.locator(`[data-zcard="${on}"] [data-zt="${step}"]`);
      await stepBtn.waitFor({ timeout: 6000 });
      await fx.landed(page, new RegExp(`/zones/${on}/transport$`), () => { stepBtn.click().catch(() => {}); });
    } else await fx.landed(page, /\/zones\/kitchen\/transport$/, () => { page.click(back ? '#prev' : '#next').catch(() => {}); });
    if (!silent) await page.waitForFunction((q) => /Next song/.test(document.querySelector(q)?.textContent || ''), fromZones ? `[data-zcard="${on}"]` : '.player', { timeout: 6000 });
    await fx.landed(page, /\/sources\/spotify\/devices$/, go);
    if (off) await page.waitForTimeout(300); else await page.waitForFunction(() => window.__toasts.includes('Playing on Spotify'), null, { timeout: 6000 }).catch(() => {});
    const spCalls = state.hits.filter((h) => h.v === '/sources/spotify/play').length;
    const said = await page.evaluate(() => window.__toasts);
    check(off ? spCalls === 0 && !said.includes('Playing on Spotify') : spCalls === 1 && said.includes('Playing on Spotify'), `${at}: ${off ? 'the speaker plays, Spotify starts nothing' : 'calls nothing off, Spotify starts'} (${spCalls} calls, ${JSON.stringify(said)})`);
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

async function runLibraryMissing(browser, width) {
  // (`kept`: a song this page has shown already, song 21 of Bookmarks, and that is gone since)
  for (const [multi, kept] of [[false, false], [true, false], [false, true]]) {
    const at = `${width} discoverPlay library ${multi ? 'album with 1 missing track' : kept ? 'single missing track the page had shown' : 'single missing track'}`;
    const found92 = { ...fx.track, id: 92, title: 'Found 92', mbid: null, canonical_uri: null };
    const mFix = {
      ...fixtures,
      '/discover/play': { body: { uri: ELSE, plays_from: { service: 'library', label: 'Your library' }, items: [], track_ids: multi ? [92, 93] : [kept ? 21 : 91], connect: [] } },
      '/library/tracks/92': { body: found92 },
    };
    const { page, context, state } = await fx.create(browser, width, { fixtures: mFix, zone: 'browser', delay: () => 0 });
    await page.route(kept ? /\/library\/tracks\/21(\?|$)/ : /\/library\/tracks\/(91|93)(\?|$)/, (r) => r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no track' }) }));
    await logToasts(page);
    try {
      await fx.go(page, '/favourites');
      const play = page.locator('#favother .list-row [data-dplay]').first();
      await play.waitFor({ timeout: 15000 });
      await page.waitForTimeout(200);
      await play.click();
      if (multi) {
        const started = await page.waitForFunction(() => /\/library\/tracks\/92\//.test((document.querySelector('audio') || {}).getAttribute?.('src') || ''), null, { timeout: 6000 }).then(() => true, () => false);
        const left = await page.waitForFunction(() => (window.__toasts || []).some((s) => /1 song no longer in the library left out/.test(s)), null, { timeout: 6000 }).then(() => true, () => false);
        check(started && left, `${at}: plays remaining track and reports missing track (${JSON.stringify(await page.evaluate(() => window.__toasts))})`);
        // Add to queue: one toast that says both, not "Added to queue" and then the rest
        const n = await page.evaluate(() => { document.getElementById('toast').textContent = ''; return window.__toasts.length; });
        await page.locator('#favother .list-row [data-dmore]').first().click();
        await page.getByRole('menuitem', { name: 'Add to queue' }).click();
        const both = await page.waitForFunction((k) => window.__toasts.slice(k).some((s) => /left out/.test(s)), n, { timeout: 6000 }).then(() => true, () => false);
        const added = await page.evaluate((k) => window.__toasts.slice(k), n);
        check(both && added.length === 1 && added[0] === 'Added to queue (1 song no longer in the library left out)', `${at}: Add to queue says in one toast what went in and what didn't (${JSON.stringify(added)})`);
      } else {
        const msg = await page.waitForFunction(() => (window.__toasts || []).find((s) => /isn’t in the library any more/.test(s)), null, { timeout: 6000 }).then(() => true, () => false);
        const all = await page.evaluate(() => window.__toasts);
        check(msg && !all.some((s) => /no track/.test(s)) && !(await src(page)), `${at}: shows plain removed-song message and plays nothing (${JSON.stringify(all)}, ${await src(page)})`);
      }
      check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  }
}

// On Kitchen: the row's Play for a song that is gone, and Bookmarks' Play pressed while the node is asked
// for it: Bookmarks' songs go in, and nothing is said about the song nobody waits for any more
async function runGoneOvertaken(browser, width) {
  const at = `${width} Kitchen, the row's Play for a removed song, then Bookmarks' Play`;
  const kfix = { ...fixtures, ...kitchenFixtures, '/discover/play': { body: { uri: ELSE, plays_from: { service: 'library', label: 'Your library' }, items: [], track_ids: [91], connect: [] } } };
  const { page, context, state } = await fx.create(browser, width, { fixtures: kfix, zone: 'kitchen', delay: () => 0 });
  await kitchenEvents(context);
  let asked = false; let free; const held = new Promise((r) => { free = r; });
  await page.route(/\/library\/tracks\/91(\?|$)/, async (r) => { asked = true; await held; return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no track' }) }); });
  await logToasts(page);
  try {
    await fx.go(page, '/favourites');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    await play.waitFor({ timeout: 15000 });
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
    const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v)).length;
    await play.click();
    for (let k = 0; k < 200 && !asked; k++) await page.waitForTimeout(50);
    await page.click('#favplay');
    free();
    for (let k = 0; k < 200 && !sent(); k++) await page.waitForTimeout(50);
    await page.waitForTimeout(300);
    const all = await page.evaluate(() => window.__toasts);
    check(asked && sent() === 1 && !all.some((s) => /in the library|no track/.test(s)), `${at}: Bookmarks' songs go in and the removed song isn't mentioned (${sent()} sent, ${JSON.stringify(all)})`);
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { free(); await context.close(); }
}

async function runDiscoverFailOvertaken(browser, width) {
  const at = `${width} Kitchen, failed /discover/play overtaken by Bookmarks' Play`;
  const kfix = { ...fixtures, ...kitchenFixtures };
  const { page, context, state } = await fx.create(browser, width, { fixtures: kfix, zone: 'kitchen', delay: () => 0 });
  await kitchenEvents(context);
  let asked = false; let free; const held = new Promise((r) => { free = r; });
  await page.route(/\/discover\/play(\?|$)/, async (r) => { asked = true; await held; return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Upstream timeout' }) }); });
  await logToasts(page);
  try {
    await fx.go(page, '/favourites');
    const play = page.locator('#favother .list-row [data-dplay]').first();
    await play.waitFor({ timeout: 15000 });
    await page.waitForFunction(() => /Kitchen/.test(document.querySelector('.player')?.textContent || ''), null, { timeout: 15000 });
    const sent = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\/kitchen\/(queue|load)$/.test(h.v)).length;
    await play.click();
    for (let k = 0; k < 200 && !asked; k++) await page.waitForTimeout(50);
    await page.click('#favplay');
    free();
    for (let k = 0; k < 200 && !sent(); k++) await page.waitForTimeout(50);
    await page.waitForTimeout(300);
    const all = await page.evaluate(() => window.__toasts);
    check(asked && sent() === 1 && !all.some((s) => /took too long|Upstream timeout|502/.test(s)), `${at}: overtaken /discover/play error stays quiet (${sent()} sent, ${JSON.stringify(all)})`);
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { free(); await context.close(); }
}

async function runDiscoverReadWaitGuard(browser, width) {
  const at = `${width} readAndPlay-pinned BROWSER discoverPlay after switching to Kitchen`;
  let freeAlbum; const albumHeld = new Promise((r) => { freeAlbum = r; });
  let freeDp; const dpHeld = new Promise((r) => { freeDp = r; });
  const gFix = {
    ...fixtures,
    ...kitchenFixtures,
    '/item/artist/tidal-1': {
      body: {
        kind: 'artist', id: 'tidal-1', title: 'Sefa', source: 'TIDAL', source_id: 'tidal', section: 'artists',
        plays_from: { service: 'library', label: 'Your library' }, pending: false,
        songs: [{ no: 1, title: saved[0].title, artist: 'Sefa', duration_ms: 200000, track_id: 21, id: 'lib-21', uri: null, page: null }],
        albums: [{ id: 'tidal-77', title: 'Elsewhere Album', year: 2024, page: 'tidal-77' }],
        versions: [], also_on: [], connect: [], open_on: [], about: [],
      },
    },
    '/item/album/tidal-77': {
      body: {
        kind: 'album', id: 'tidal-77', title: 'Elsewhere Album', source: 'TIDAL', source_id: 'tidal', section: 'albums',
        plays_from: { service: 'tidal', label: 'TIDAL' }, pending: false,
        songs: [{ no: 1, title: 'Elsewhere', artist: 'Sefa', duration_ms: 200000, track_id: null, uri: null, page: ELSE }],
        albums: [], versions: [], also_on: [], connect: [], open_on: [], about: [],
      },
    },
    '/library/tracks/21': { body: saved[0] },
  };
  const { page, context, state } = await fx.create(browser, width, { fixtures: gFix, zone: 'browser', delay: () => 0 });
  await kitchenEvents(context);
  await page.route('**/v1/item/album/tidal-77*', async (r) => { await albumHeld; return r.fallback(); });
  await page.route('**/v1/discover/play*', async (r) => { await dpHeld; return r.fallback(); });
  await page.route('**/v1/library/tracks/21*', async (r) => { await dpHeld; return r.fallback(); });
  try {
    await fx.go(page, '/artist/tidal-1');
    await page.locator('[data-tileplay="0"]').waitFor({ timeout: 8000 });
    await page.locator('[data-tileplay="0"]').click();
    await page.click('#zonebtn');
    await page.waitForSelector('#zonepop:not([hidden]) [data-zone="kitchen"]');
    await page.click('#zonepop [data-zone="kitchen"]');
    await page.keyboard.press('Escape');
    await page.locator('#iplay').click();
    const kStarting = await page.waitForFunction(() => /Starting on Kitchen/.test(document.querySelector('.np-title')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false);
    const dpSent = page.waitForRequest((r) => /\/v1\/discover\/play/.test(r.url()), { timeout: 6000 });
    freeAlbum();
    await dpSent;
    await page.waitForTimeout(200);
    const stillKitchen = await page.evaluate(() => document.querySelector('.np-title')?.textContent || '');
    check(kStarting && /Starting on Kitchen/.test(stillKitchen), `${at}: Kitchen's Starting spinner stays intact (${stillKitchen})`);
    freeDp();
    check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of (process.env.UI_WIDTHS ? process.env.UI_WIDTHS.split(',').map(Number) : [1280, 1024, 768])) {
      for (const later of [true, false]) {
        try { await run(browser, width, later); } catch (e) { failed++; console.log(`FAIL ${width} ${later ? 'late' : 'alone'}: ${e.message}`); }
      }
      try { await runKitchen(browser, width); } catch (e) { failed++; console.log(`FAIL ${width} kitchen: ${e.message}`); }
      try { await runLibraryMissing(browser, width); } catch (e) { failed++; console.log(`FAIL ${width} library missing: ${e.message}`); }
      try { await runGoneOvertaken(browser, width); } catch (e) { failed++; console.log(`FAIL ${width} gone, overtaken: ${e.message}`); }
      try { await runDiscoverFailOvertaken(browser, width); } catch (e) { failed++; console.log(`FAIL ${width} discover fail overtaken: ${e.message}`); }
      if (width === 1280) { try { await runDiscoverReadWaitGuard(browser, width); } catch (e) { failed++; console.log(`FAIL ${width} readWait guard: ${e.message}`); } }
      for (const add of ['', 'found', 'devices']) { try { await runSpotifyStale(browser, width, add); } catch (e) { failed++; console.log(`FAIL ${width} spotify stale${add ? ' add' : ''}: ${e.message}`); } }
      for (const how of width === 1280 ? ['next', 'zones', 'back', 'zonesback', 'radio', 'radio_qobuz', 'radio_track', 'past', 'zonespast', 'first', 'last', 'one', 'station', 'other'] : ['next', 'zones']) { try { await runSpotifyPausedNext(browser, width, how); } catch (e) { failed++; console.log(`FAIL ${width} spotify paused step ${how}: ${e.message}`); } }
      for (const how of ['slow', 'refused', 'youtube', 'add', 'deezer', 'switch']) {
        try { await runZoneSays(browser, width, how); } catch (e) { failed++; console.log(`FAIL ${width} kitchen ${how}: ${e.message}`); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
