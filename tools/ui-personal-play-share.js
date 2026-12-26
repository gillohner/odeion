// Isolated candidate assets; synthetic sharing writes only, no live node.
const {chromium}=require(require.resolve('playwright',{paths:[process.cwd(),__dirname]}));
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {create,go,cleanCopy,detail}=require('./ui-fixture');
(async()=>{const browser=await chromium.launch();try{for(const width of [1280,820,390]){
 const {page,context,state}=await create(browser,width);let pub=false;const changes=[];
 await context.route('**/v1/pubky',r=>r.fulfill({json:{user:'fixture-key'}}));
 await context.route('**/v1/playlists/c1',r=>r.fulfill({json:{...detail,summary:{...detail.summary,visibility:pub?'public':'private',synced:!pub}}}));
 await context.route('**/v1/playlists/c1/visibility',r=>{pub=JSON.parse(r.request().postData()).public;changes.push(pub);return r.fulfill({json:{}});});
 await go(page,'/playlist/c1');await page.locator('#plplay').waitFor();
 assert.equal(await page.locator('#plorder,#plownorder,#plorderopen,#plpubky').count(),0,'no collection order editor or lower sharing block');
 await page.locator('.hero #plshare[aria-pressed="false"]').waitFor();assert.deepEqual(changes,[],'opening never publishes');
 await page.locator('#plshare').click();await page.getByRole('button',{name:'Share',exact:true}).waitFor();assert.deepEqual(changes,[],'confirmation required');await page.keyboard.press('Escape');assert.deepEqual(changes,[]);
 await page.locator('#plshare').click();await page.getByRole('button',{name:'Share',exact:true}).click();await page.locator('.hero #plshare[aria-pressed="true"]').waitFor();assert.deepEqual(changes,[true]);
 assert.match(await page.locator('.hero').innerText(),/next sync/);await cleanCopy(page);
 fs.mkdirSync(process.argv[3],{recursive:true});await page.screenshot({path:path.join(process.argv[3],`${width}-shared-top-card.png`),fullPage:true});
 await page.locator('#plshare').click();await page.locator('.popover.menu:not([hidden]) button',{hasText:'Make private'}).click();await page.locator('.hero #plshare[aria-pressed="false"]').waitFor();assert.deepEqual(changes,[true,false]);
 await go(page,'/settings/playfrom');await page.locator('#gorder .porder-row').first().waitFor();
 assert.ok(await page.locator('[data-set-panel="playfrom"]').count() || await page.locator('#gorder').count());
 await cleanCopy(page);await page.screenshot({path:path.join(process.argv[3],`${width}-personal-settings.png`),fullPage:true});assert.deepEqual(state.errors,[]);await context.close();
 const l=await create(browser,width,{role:'listener'});await go(l.page,'/settings/playback');await l.page.locator('#gorder').waitFor();assert.match(await l.page.locator('#main').innerText(),/Where songs play from/i);assert.deepEqual(l.state.errors,[]);await l.context.close();
 console.log(`PASS ${width}: settings for owner/listener, top-card private/public/pending, confirmation/cancel/unshare, no collection order/overflow`);
}
// Listener Shuffle on a collection takes the zone's turn before reading albums, passes press navGen,
// and checks needZone before starting album reads
{
  const Z = (id, name) => ({ id, name, output: `upnp:${id}`, transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 40, muted: false }, now_playing: null });
  const zones = [Z('kitchen', 'Kitchen'), Z('living', 'Living room')];
  const outputs = zones.map((z) => ({ id: z.output, name: z.name, kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }));
  const col = {
    summary: { ...detail.summary, id: 'c1', name: 'Listener Mix', items: 1 },
    playlist: { name: 'Listener Mix', items: [{ uri: 'https://musicbrainz.org/release-group/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', added_at: 1 }], created_at: 1, updated_at: 2 },
    tracks: [null],
    entries: [{ index: 0, uri: 'https://musicbrainz.org/release-group/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', kind: 'album', album: { id: 7, title: 'Journey' }, added_at: 1 }],
    local_tracks: [],
  };
  let albumReads = 0; let holdAlbum = null; let releaseAlbum = null; let ws = null; const loads = [];
  const { page, context, state } = await create(browser, 1280, {
    role: 'listener', zone: 'kitchen',
    fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/playlists/c1': { body: col } },
  });
  await context.routeWebSocket(/\/v1\/events/, (w) => {
    ws = w;
    w.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: state.fixtures['/zones'].body }));
  });
  await context.route('**/v1/library/albums/7/tracks', async (r) => {
    albumReads++;
    if (holdAlbum) await holdAlbum;
    return r.fulfill({ json: { tracks: [{ id: 1, title: 'Journey Through Time', artists: [{ id: 1, name: 'Sefa' }], album: { id: 7, title: 'Journey' }, duration_ms: 240000 }] } });
  });
  await context.route('**/v1/zones/*/load', async (r) => {
    loads.push(new URL(r.request().url()).pathname);
    return r.fulfill({ json: zones[0] });
  });
  await go(page, '/playlist/c1');
  await page.locator('#plshuffle').waitFor();
  holdAlbum = new Promise((res) => { releaseAlbum = res; });
  await page.locator('#plshuffle').click();
  for (let t = 0; t < 150 && !albumReads; t++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(albumReads > 0, 'listener Shuffle started reading album tracks');
  // Switch to Living room while album tracks are still loading: Shuffle must still load Kitchen
  await page.locator('#zonebtn').click();
  await page.locator('#zonepop:not([hidden]) [data-zone="living"]').click();
  releaseAlbum(); holdAlbum = null;
  for (let t = 0; t < 150 && !loads.length; t++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(loads, ['/v1/zones/kitchen/load'], `listener Shuffle keeps pressed zone Kitchen (${loads.join(',')})`);

  // Leave page while album tracks are loading and Kitchen disappears: no #zonepop over /albums
  await page.locator('#zonebtn').click();
  await page.locator('#zonepop:not([hidden]) [data-zone="kitchen"]').click();
  holdAlbum = new Promise((res) => { releaseAlbum = res; });
  const loadsBefore2 = albumReads;
  await page.locator('#plshuffle').click();
  for (let t = 0; t < 150 && albumReads === loadsBefore2; t++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(albumReads > loadsBefore2, 'listener Shuffle started reading album tracks before nav');
  await page.locator('.nav-item[data-view="library"]').click();
  await page.waitForFunction(() => location.pathname === '/library');
  state.fixtures['/zones'].body = [zones[1]];
  ws.send(JSON.stringify({ type: 'zone_removed', seq: 1, zone: 'kitchen' }));
  await page.waitForTimeout(100);
  releaseAlbum(); holdAlbum = null;
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#zonepop:not([hidden])').count(), 0, 'late listener Shuffle refusal does not open #zonepop over /library');

  assert.deepEqual(state.errors, []);
  await context.close();

  // Overtaken listener Shuffle suppresses stale empty/left-out toast when another Play starts meanwhile
  let holdOv = null; let relOv = null; const ovLoads = [];
  const { page: pOv, context: cOv, state: sOv } = await create(browser, 1280, {
    role: 'listener', zone: 'kitchen', tracks: [{ id: 2, title: 'Track Two', artists: [{ id: 1, name: 'Sefa' }], album: { id: 8, title: 'Other' }, duration_ms: 180000 }],
    fixtures: {
      '/zones': { body: zones },
      '/outputs': { body: outputs },
      '/playlists/c1': { body: col },
      '/library/tracks/2': { body: { id: 2, title: 'Track Two', artists: [{ id: 1, name: 'Sefa' }], album: { id: 8, title: 'Other' }, duration_ms: 180000 } },
    },
  });
  await cOv.routeWebSocket(/\/v1\/events/, (w) => {
    w.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
  });
  let ovAlbumSeen = false;
  await cOv.route('**/v1/library/albums/7/tracks', async (r) => {
    ovAlbumSeen = true;
    if (holdOv) await holdOv;
    return r.fulfill({ json: { tracks: [] } });
  });
  await cOv.route('**/v1/zones/kitchen/queue', async (r) => {
    if (r.request().method() === 'POST') {
      ovLoads.push(JSON.parse(r.request().postData() || '{}'));
      return r.fulfill({ json: zones[0] });
    }
    return r.fulfill({ json: [] });
  });
  await go(pOv, '/playlist/c1');
  await pOv.locator('#plshuffle').waitFor();
  holdOv = new Promise((res) => { relOv = res; });
  await pOv.locator('#plshuffle').click();
  for (let t = 0; t < 150 && !ovAlbumSeen; t++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ovAlbumSeen, 'overtaken listener Shuffle started album read');
  await pOv.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; window.pmPlayer.play([{ uri: 'track:2', title: 'Track Two' }]); });
  relOv(); holdOv = null;
  for (let t = 0; t < 150 && !ovLoads.length; t++) await new Promise((r) => setTimeout(r, 20));
  await pOv.waitForTimeout(100);
  const ovToast = (await pOv.locator('#toast').innerText()).trim();
  assert.equal(ovToast, '', `overtaken listener Shuffle shows no stale empty toast (${ovToast})`);
  assert.equal(ovLoads.length, 1, 'only the overtaking Play loaded Kitchen');
  assert.deepEqual(sOv.errors, []);
  await cOv.close();

  // Unavailable speaker at press (phone remote mode) opens #zonepop at once without fetching album tracks
  let phoneAlbumReads = 0;
  const { page: p2, context: c2, state: s2 } = await create(browser, 412, {
    mobile: true, role: 'listener', zone: 'kitchen',
    fixtures: { '/zones': { body: [zones[1]] }, '/outputs': { body: outputs }, '/playlists/c1': { body: col } },
  });
  await c2.addInitScript(() => localStorage.setItem('pm.zoneName', 'Kitchen'));
  await c2.route('**/v1/library/albums/7/tracks', async (r) => {
    phoneAlbumReads++;
    return r.fulfill({ json: { tracks: [{ id: 1, title: 'Journey Through Time', artists: [{ id: 1, name: 'Sefa' }], album: { id: 7, title: 'Journey' }, duration_ms: 240000 }] } });
  });
  await go(p2, '/playlist/c1');
  await p2.locator('#plshuffle').waitFor();
  await p2.locator('#zonebtn', { hasText: 'unavailable' }).waitFor({ state: 'attached' });
  await p2.locator('#plshuffle').click();
  await p2.locator('#zonepop:not([hidden])').waitFor({ timeout: 3000 });
  assert.equal(phoneAlbumReads, 0, 'unavailable zone at listener Shuffle press skips album reads');
  assert.deepEqual(s2.errors, []);
  await c2.close();
  console.log('PASS listener collection Shuffle keeps turn, press navGen, and checks needZone first');
}
}finally{await browser.close();}})().catch(e=>{console.error(e);process.exit(1);});
