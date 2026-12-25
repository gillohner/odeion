// While a song plays, the player bar is told the position four times a second. A tick writes the
// time and the seek bar and nothing else: the mini player's cover, title and artists stay the same
// elements between two songs. Real candidate assets on the fixture origin (tools/ui-fixture.js), a
// node zone playing, its events sent by the test:
//   * 20 ticks of one song: nothing in the mini player is added or removed, its cover and the Play
//     button's icon are the elements they were, a keyboard's place on the title stays, and the
//     page itself (600 songs listed) sees no change;
//   * the ticks still do their job: the time, the seek bar and the phone's progress line move;
//   * another zone's ticks change nothing in the bar;
//   * a pause, a new song, an error and "Nothing playing" each show at once, and the playing song's
//     mark moves with the song;
//   * rows drawn later (a page opened while the song plays or is paused) get the mark without a tick;
//   * a volume change still reaches the sliders, shuffle and repeat changed elsewhere the bar's buttons.
// It prints what 40 ticks cost (layouts, style passes, script time at a quarter of the speed).
//   node tools/ui-bar-ticks.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'bar-ticks-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const tracks = Array.from({ length: 600 }, (_, i) => ({ ...fx.track, id: i + 1, title: `Song number ${i + 1}`, track_no: (i % 12) + 1 }));
const item = (n) => ({ id: n, uri: `track:${n}`, title: `Song number ${n}`, artist: 'Sefa, Dr. Peacock', album: 'Journey', album_id: 7, duration_ms: 240000 });
const playing = (n, pos) => ({ item: item(n), index: n - 1, position_ms: pos, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } });
const zone = (id, name, transport, np, extra = {}) => ({ id, name, output: `upnp:${id}`, transport, queue: [item(1), item(2)], queue_index: np ? np.index : null, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np, ...extra });
const outputs = ['kitchen', 'study'].map((id) => ({ id: `upnp:${id}`, name: id, kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }));

const open = async (browser, width, start) => {
  const zones = [zone('kitchen', 'Kitchen', start.transport, start.np), zone('study', 'Study', 'playing', playing(2, 5000))];
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, zone: 'kitchen', tracks, fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  const sock = { ws: null, seq: 0 };
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock.ws = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  const send = async (z) => { sock.ws.send(JSON.stringify({ type: 'zone', seq: ++sock.seq, state: z })); await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); };
  return { context, page, state, send };
};
// What changes under an element from now on (child lists only: elements and text nodes added or removed)
const watch = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); window.__w = window.__w || {}; const w = window.__w[s] = { n: 0 }; w.mo = new MutationObserver((recs) => { w.n += recs.length; }); w.mo.observe(el, { childList: true, subtree: true }); }, sel);
const seen = (page, sel) => page.evaluate((s) => { const w = window.__w[s]; w.n += w.mo.takeRecords().length; return w.n; }, sel);

(async () => {
  const browser = await chromium.launch();
  for (const width of [1280, 390]) {
    const at = `${width}px`;
    const { context, page, state, send } = await open(browser, width, { transport: 'playing', np: playing(1, 61000) });
    await fx.go(page, '/tracks');
    await page.waitForSelector('#main .track');
    await page.waitForFunction(() => /Song number 1/.test(document.querySelector('#np').innerText), null, { timeout: 5000 }).catch(() => {});
    await sleep(400);
    check(await page.evaluate(() => /Song number 1$/.test(document.querySelector('#np .np-title').innerText.trim())), `${at}: the bar names the song`);
    check(await page.evaluate(() => document.querySelector('#main .track[data-tid="1"]').classList.contains('cur') && document.querySelectorAll('#main .track.cur').length === 1), `${at}: the playing song is marked in the list`);

    // 20 ticks of the same song
    const link = width >= 600 ? await page.evaluate(() => { const a = document.querySelector('#np .np-title [data-np-song], #np .np-title a, #np .np-title button'); if (!a) return false; a.focus(); return document.activeElement === a; }) : null;
    await page.evaluate(() => { window.__cover = document.querySelector('#np .np-art'); window.__icon = document.querySelector('#toggle .ic'); window.__title = document.querySelector('#np .np-title'); window.__posNode = document.querySelector('#pos').firstChild; });
    await watch(page, '#np'); await watch(page, '#toggle'); await watch(page, '#main'); await watch(page, '#quality'); await watch(page, '#pos');
    const before = await page.evaluate(() => ({ pos: document.querySelector('#pos').textContent, seek: document.querySelector('#seek').value, mini: getComputedStyle(document.querySelector('#miniprog')).getPropertyValue('--p') }));
    for (let i = 1; i <= 20; i++) await send(zone('kitchen', 'Kitchen', 'playing', playing(1, 61000 + i * 250)));
    check(await seen(page, '#np') === 0, `${at}: 20 ticks add or remove nothing in the mini player (${await seen(page, '#np')} changes)`);
    check(await seen(page, '#pos') === 0 && await page.evaluate(() => window.__posNode === document.querySelector('#pos').firstChild), `${at}: #pos keeps the same text node across ticks (${await seen(page, '#pos')} changes)`);
    if (width >= 600) check(await page.evaluate(() => document.querySelector('#np .np-sub').classList.contains('has-album')), `${at}: .np-sub carries .has-album when the album link shows`);
    check(await page.evaluate(() => window.__cover === document.querySelector('#np .np-art') && window.__cover.isConnected && window.__title.isConnected), `${at}: its cover and title are the elements they were`);
    check(await seen(page, '#toggle') === 0 && await page.evaluate(() => window.__icon === document.querySelector('#toggle .ic')), `${at}: the Play button's icon is the element it was`);
    check(await seen(page, '#quality') === 0, `${at}: the sound pill is not written again (${await seen(page, '#quality')} changes)`);
    check(await seen(page, '#main') === 0, `${at}: the page sees no change (${await seen(page, '#main')})`);
    if (link !== null) check(link && await page.evaluate(() => !!document.activeElement && !!document.activeElement.closest('#np')), `${at}: a keyboard's place on the bar's title stays through the ticks`);
    const after = await page.evaluate(() => ({ pos: document.querySelector('#pos').textContent, seek: document.querySelector('#seek').value, mini: getComputedStyle(document.querySelector('#miniprog')).getPropertyValue('--p') }));
    check(before.pos === '1:01' && after.pos === '1:06' && Number(after.seek) > Number(before.seek), `${at}: the time and the seek bar move (${before.pos} → ${after.pos}, ${before.seek} → ${after.seek})`);
    check(parseFloat(after.mini) > parseFloat(before.mini), `${at}: the progress line moves (${before.mini} → ${after.mini})`);

    // another zone's ticks
    const np0 = await seen(page, '#np');
    for (let i = 1; i <= 8; i++) await send(zone('study', 'Study', 'playing', playing(2, 5000 + i * 250)));
    check(await seen(page, '#np') === np0 && await page.evaluate(() => document.querySelector('#pos').textContent) === after.pos, `${at}: another zone's ticks change nothing in the bar`);

    // what the ticks cost (printed, for the record)
    {
      const cdp = await context.newCDPSession(page); await cdp.send('Performance.enable'); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      const read = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
      const a = await read();
      for (let i = 21; i <= 60; i++) await send(zone('kitchen', 'Kitchen', 'playing', playing(1, 61000 + i * 250)));
      const b = await read(); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      console.log(`     ${at}: 40 ticks, 600 songs listed: ${b.LayoutCount - a.LayoutCount} layouts, ${b.RecalcStyleCount - a.RecalcStyleCount} style passes, ${Math.round((b.ScriptDuration - a.ScriptDuration) * 1000)} ms script, ${Math.round((b.LayoutDuration - a.LayoutDuration + b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000)} ms style and layout (4× slower CPU)`);
    }

    // Now playing's #nppos updates in place without replacing its text node
    await page.locator(width >= 600 ? '#np .np-art' : '#np').click();
    await page.waitForSelector('#nowplaying:not([hidden]) #nppos', { state: 'attached' });
    await page.evaluate(() => { window.__npPosNode = document.querySelector('#nppos').firstChild; });
    await watch(page, '#nppos');
    await send(zone('kitchen', 'Kitchen', 'playing', playing(1, 77000)));
    await page.waitForFunction(() => document.querySelector('#nppos').textContent === '1:17', null, { timeout: 10000 }).catch(() => {});
    check(await seen(page, '#nppos') === 0 && await page.evaluate(() => document.querySelector('#nppos').textContent === '1:17' && window.__npPosNode === document.querySelector('#nppos').firstChild), `${at}: #nppos updates to 1:17 without replacing its text node (${await seen(page, '#nppos')} changes)`);
    await page.click('#npclose');
    await page.waitForFunction(() => document.querySelector('#nowplaying').hidden);

    // pause
    await send(zone('kitchen', 'Kitchen', 'paused', playing(1, 80000)));
    check(await page.evaluate(() => document.querySelector('#toggle').getAttribute('aria-label') === 'Play' && /#i-play$/.test(document.querySelector('#toggle use').getAttribute('href'))), `${at}: a pause shows Play at once`);
    await send(zone('kitchen', 'Kitchen', 'playing', playing(1, 80250)));
    check(await page.evaluate(() => document.querySelector('#toggle').getAttribute('aria-label') === 'Pause' && /#i-pause$/.test(document.querySelector('#toggle use').getAttribute('href'))), `${at}: playing again shows Pause`);

    // the next song
    await send(zone('kitchen', 'Kitchen', 'playing', playing(2, 0)));
    check(await page.evaluate(() => /Song number 2$/.test(document.querySelector('#np .np-title').innerText.trim()) && document.querySelector('#pos').textContent === '0:00'), `${at}: the next song is named at once, from 0:00`);
    check(await page.evaluate(() => document.querySelector('#main .track[data-tid="2"]').classList.contains('cur') && document.querySelector('#main .track[data-tid="2"]').getAttribute('aria-current') === 'true' && !document.querySelector('#main .track[data-tid="1"]').classList.contains('cur') && document.querySelectorAll('#main .track.cur').length === 1), `${at}: the mark moves to the next song`);

    // rows drawn later: another page and back, while it plays
    await page.evaluate(() => history.pushState({}, '', '/albums')); await fx.go(page, '/albums'); await page.waitForSelector('#main .page-head');
    await fx.go(page, '/tracks'); await page.waitForSelector('#main .track');
    await sleep(150);
    check(await page.evaluate(() => { const r = document.querySelector('#main .track[data-tid="1"]'); return !!r && r.classList.contains('cur'); }), `${at}: a list opened while the song plays has it marked`);

    // paused by a lost device: said where the artist is; then an error stop; then nothing
    await send(zone('kitchen', 'Kitchen', 'paused', playing(1, 90000), { error: 'The USB DAC went away' }));
    check(await page.evaluate(() => /The USB DAC went away/.test(document.querySelector('#np .np-sub').innerText)), `${at}: a pause by a lost device says why`);
    if (width >= 600) check(await page.evaluate(() => !document.querySelector('#np .np-sub').classList.contains('has-album')), `${at}: pausedBy removes .has-album from .np-sub`);
    await send(zone('kitchen', 'Kitchen', 'paused', playing(1, 90000)));
    check(await page.evaluate(() => !/USB DAC/.test(document.querySelector('#np .np-sub').innerText) && /Sefa/.test(document.querySelector('#np .np-sub').innerText)), `${at}: the artist is back once the reason is gone`);
    if (width >= 600) check(await page.evaluate(() => document.querySelector('#np .np-sub').classList.contains('has-album')), `${at}: .has-album returns once pausedBy clears`);
    await send(zone('kitchen', 'Kitchen', 'stopped', null, { error: 'The device refused' }));
    check(await page.evaluate(() => /Stopped/.test(document.querySelector('#np .np-title').innerText) && /The device refused/.test(document.querySelector('#np .np-sub').innerText) && document.querySelectorAll('#main .track.cur').length === 0), `${at}: a stop on an error says so, and no song is marked`);
    await send(zone('kitchen', 'Kitchen', 'stopped', null));
    check(await page.evaluate(() => /Nothing playing/.test(document.querySelector('#np .np-title').innerText) && document.querySelector('#pos').textContent === '0:00'), `${at}: "Nothing playing" after it`);

    // a volume change still reaches the bar's slider
    if (width >= 600) {
      await send(zone('kitchen', 'Kitchen', 'stopped', null, { volume: { percent: 55, muted: false } }));
      check(await page.evaluate(() => Number(document.querySelector('#vol').value)) === 55, `${at}: a volume change reaches the bar's slider`);
      // shuffle and repeat changed elsewhere (another client) still reach the bar's buttons, and go off again
      const modes = () => page.evaluate(() => ['#shufflebtn', '#repeatbtn'].map((q) => document.querySelector(q).getAttribute('aria-pressed')).join(' '));
      await send(zone('kitchen', 'Kitchen', 'stopped', null, { volume: { percent: 55, muted: false }, repeat: 'all', shuffle: true }));
      check(await modes() === 'true true', `${at}: shuffle and repeat switched on elsewhere light the bar's buttons (${await modes()})`);
      await send(zone('kitchen', 'Kitchen', 'stopped', null, { volume: { percent: 55, muted: false } }));
      check(await modes() === 'false false', `${at}: and go out again (${await modes()})`);
    }
    check(!state.errors.length, `${at}: no page error (${state.errors.join(' | ') || 'none'})`);
    check(await page.evaluate(() => {
      const ra = document.querySelector('#main .track .row-actions');
      const add = ra && ra.querySelector('[data-act="add"]');
      const more = ra && ra.querySelector('[data-act="more"]');
      return !!ra && ra.classList.contains('has-more') && !!add && !!more && (innerWidth > 720 || (getComputedStyle(add).display === 'none' && getComputedStyle(more).display !== 'none'));
    }), `${at}: track row-actions uses .has-more and hides extra actions on narrow screens`);
    await page.screenshot({ path: path.join(SHOTS, `bar-${width}.png`) });
    await context.close();
  }
  {
    // rapid double press on #toggle while the first transport request is still in flight
    const { context, page, state, send } = await open(browser, 1280, { transport: 'playing', np: playing(1, 61000) });
    const sent = []; let releaseFirst = null;
    const letGo = async () => { for (let k = 0; k < 100 && !releaseFirst; k++) await sleep(50); if (releaseFirst) releaseFirst(); };
    await page.route('**/v1/zones/kitchen/transport', async (r) => {
      const body = JSON.parse(r.request().postData() || '{}');
      sent.push(body.action);
      if (sent.length === 1) await new Promise((res) => { releaseFirst = res; });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zone('kitchen', 'Kitchen', body.action === 'pause' ? 'paused' : 'playing', playing(1, 61000))) });
    });
    await fx.go(page, '/tracks'); await page.waitForSelector('#main .track');
    await page.waitForFunction(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Pause', null, { timeout: 5000 });
    await page.click('#toggle');
    await page.locator('#toggle').click({ force: true });
    await letGo();
    const deadline = Date.now() + 3000;
    while (sent.length < 2 && Date.now() < deadline) await sleep(50);
    await page.waitForFunction(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Pause' && !document.querySelector('#toggle')?.classList.contains('is-busy'), null, { timeout: 5000 }).catch(() => {});
    check(sent.length === 2 && sent[0] === 'pause' && sent[1] === 'play' && await page.evaluate(() => document.querySelector('#toggle').getAttribute('aria-label') === 'Pause'), `rapid #toggle while in flight sends both pause and play (${JSON.stringify(sent)})`);
    // rapid double press on Now Playing's [data-npt="toggle"] while redraw is deferred (#npseek dragging)
    sent.length = 0; releaseFirst = null;
    await page.setViewportSize({ width: 768, height: 800 });
    await page.click('#np .np-art');
    await page.waitForSelector('#nowplaying:not([hidden]) .np-transport [data-npt="toggle"]');
    const npAllRepeat = await page.evaluate(() => [...document.querySelectorAll('#nowplaying [data-npt="toggle"]')].every((b) => b.hasAttribute('data-repeat')));
    await page.evaluate(() => { const sk = document.querySelector('#npseek'); if (sk) sk.dataset.dragging = '1'; });
    await page.click('#nowplaying .np-transport [data-npt="toggle"]');
    const npDisabledWhileBusy = await page.evaluate(() => document.querySelector('#nowplaying .np-transport [data-npt="toggle"]').getAttribute('aria-disabled'));
    const npMidLabels = await page.evaluate(() => [...document.querySelectorAll('#nowplaying [data-npt="toggle"]')].map((b) => b.getAttribute('aria-label')).join());
    await page.click('#nowplaying .np-transport [data-npt="toggle"]');
    await page.evaluate(() => { const sk = document.querySelector('#npseek'); if (sk) delete sk.dataset.dragging; });
    await letGo();
    const npDeadline = Date.now() + 3000;
    while (sent.length < 2 && Date.now() < npDeadline) await sleep(50);
    await page.waitForFunction(() => !document.querySelector('#nowplaying .np-transport [data-npt="toggle"]')?.classList.contains('is-busy'), null, { timeout: 5000 }).catch(() => {});
    check(npAllRepeat && npMidLabels === 'Play,Play' && npDisabledWhileBusy === null && JSON.stringify(sent) === '["pause","play"]', `rapid Now Playing [data-npt="toggle"] while redraw deferred changes every Play button there, does not disable and sends both presses (${npAllRepeat}, ${npMidLabels}, ${npDisabledWhileBusy}, ${JSON.stringify(sent)})`);
    await page.click('#npclose');
    await page.waitForFunction(() => document.querySelector('#nowplaying').hidden);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'phone', null, { timeout: 3000 });
    await page.click('#np');
    await page.waitForSelector('#nowplaying:not([hidden]) .np-bsheet [data-npt="toggle"]', { state: 'attached' });
    const npCompactRepeat = await page.evaluate(() => [...document.querySelectorAll('#nowplaying [data-npt="toggle"]')].every((b) => b.hasAttribute('data-repeat')));
    check(npCompactRepeat, `Now Playing compact phone [data-npt="toggle"] buttons also carry data-repeat`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('#nowplaying').hidden);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop', null, { timeout: 3000 });
    // rapid double press on Zones card's [data-zt="toggle"], from the keyboard, including a stale pre-press tick (the focus stays) and pause WS event
    sent.length = 0; releaseFirst = null;
    await fx.go(page, '/zones');
    await page.waitForSelector('[data-zcard="kitchen"] [data-zt="toggle"]');
    await page.focus('[data-zcard="kitchen"] [data-zt="toggle"]');
    await page.keyboard.press('Space');
    const zMidPill = await page.evaluate(() => document.querySelector('[data-zcard="kitchen"] .zc-head .pill:not([data-zmembers])')?.textContent || '');
    await send(zone('kitchen', 'Kitchen', 'playing', playing(1, 61250)));
    const zMidFocus = await page.evaluate(() => {
      const b = document.querySelector('[data-zcard="kitchen"] [data-zt="toggle"]');
      return { title: b?.title || '', focused: document.activeElement === b };
    });
    await page.keyboard.press('Space');
    await send(zone('kitchen', 'Kitchen', 'paused', playing(1, 61250)));
    await letGo();
    const zDeadline = Date.now() + 3000;
    while (sent.length < 2 && Date.now() < zDeadline) await sleep(50);
    await page.waitForFunction(() => document.querySelector('[data-zcard="kitchen"] [data-zt="toggle"]')?.title === 'Pause' && !document.querySelector('[data-zcard="kitchen"] [data-zt="toggle"]')?.classList.contains('is-busy'), null, { timeout: 5000 }).catch(() => {});
    check(zMidPill === 'paused' && zMidFocus.title === 'Play' && zMidFocus.focused && sent.length === 2 && sent[0] === 'pause' && sent[1] === 'play' && await page.evaluate(() => document.querySelector('[data-zcard="kitchen"] [data-zt="toggle"]').title === 'Pause'), `rapid Zones [data-zt="toggle"] updates pill, keeps focus across stale tick, and sends both keyboard presses (${zMidPill}, ${JSON.stringify(zMidFocus)}, ${JSON.stringify(sent)})`);
    check(!state.errors.length, `rapid #toggle: no page error (${state.errors.join(' | ') || 'none'})`);
    await context.close();
  }
  for (const width of [1280, 390]) {
    // Zones: a press on the card and one on the bar are one row of presses, a held Enter is one press, the focus stays
    const { context, page, state, send } = await open(browser, width, { transport: 'playing', np: playing(1, 61000) });
    const asked = [];
    await page.route('**/v1/zones/kitchen/transport', async (r) => {
      const { action } = JSON.parse(r.request().postData() || '{}'); let go; const wait = new Promise((res) => { go = res; });
      const mine = { action, go }; asked.push(mine); await wait;
      if (mine.fail) return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"the speaker is gone"}' }).catch(() => {});
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zone('kitchen', 'Kitchen', action === 'pause' ? 'paused' : 'playing', playing(1, 61000))) }).catch(() => {});
    });
    const until = async (n) => { for (let k = 0; k < 100 && asked.length < n; k++) await sleep(50); return asked.length; };
    const land = (k) => fx.landed(page, /\/zones\/kitchen\/transport$/, asked[k].go);
    const card = '[data-zcard="kitchen"] [data-zt="toggle"]';
    const words = () => page.evaluate((c) => [document.querySelector(c).title, document.querySelector('#toggle').getAttribute('aria-label')].join('/'), card);
    await fx.go(page, '/zones'); await page.waitForSelector(card);
    await page.waitForFunction((c) => document.querySelector(c)?.title === 'Pause' && document.querySelector('#toggle')?.getAttribute('aria-label') === 'Pause', card, { timeout: 5000 });
    await page.click(card); await until(1);
    await page.click('#toggle');
    // (the app sends the second once the first is answered)
    await land(0); const mid = await words();
    await until(2); await land(1); const end = await words();
    check(asked.map((a) => a.action).join() === 'pause,play' && mid === 'Pause/Pause' && end === 'Pause/Pause', `${width}: Pause on the card, then Play on the bar: the card's answer doesn't bring Play back (${asked.map((a) => a.action)}, ${mid}, ${end})`);
    // twice on the card itself, the speaker still saying "playing" in between: the page stays as it is, both count
    await page.click(card); await until(3);
    await page.evaluate((c) => { window.__zt = document.querySelector(c); }, card);
    for (const pos of [61250, 61500]) await send(zone('kitchen', 'Kitchen', 'playing', playing(1, pos)));
    const same = await page.evaluate((c) => window.__zt === document.querySelector(c), card);
    await page.click(card); await land(2); await until(4); await land(3);
    check(same && asked.slice(2).map((a) => a.action).join() === 'pause,play' && await words() === 'Pause/Pause', `${width}: Pause and Play on the card in a row, its button never drawn anew (${same}, ${asked.slice(2).map((a) => a.action)}, ${await words()})`);
    // the first of two works, the second fails: back to what the speaker is after the first
    for (const [one, two] of [[card, card], ['#toggle', '#toggle']]) {
      const n = asked.length; await page.click(one); await until(n + 1); await page.click(two);
      await land(n); await until(n + 2); asked[n + 1].fail = true; await land(n + 1);
      check(await words() === 'Play/Play', `${width}: ${one === card ? 'card' : 'bar'}: Pause worked, the Play after it failed: Play is shown (${await words()})`);
      await page.click(card); await until(n + 3); await land(n + 2);
    }
    // Next on the card, and the speaker stops on an error before the answer comes: the answer is the older word
    { const n = asked.length; await page.click('[data-zcard="kitchen"] [data-zt="next"]'); await until(n + 1);
      await send(zone('kitchen', 'Kitchen', 'stopped', null, { error: 'the speaker is gone' })); const off = await words();
      await land(n); check(off === 'Play/Play' && await words() === off, `${width}: a card's Next answered after the speaker stopped changes nothing (${off}, ${await words()})`);
      await send(zone('kitchen', 'Kitchen', 'playing', playing(1, 62000))); }
    const base = asked.length;
    // (keyboard: Enter goes down on the card's button and repeats)
    await page.focus(card); for (let k = 0; k < 4; k++) await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
    await until(base + 1); await land(base); await sleep(150);
    check(asked.length === base + 1, `${width}: Enter held on a card's Pause is one press (${asked.length > base + 1 ? 'more' : asked.length - base})`);
    check(await page.evaluate((c) => document.activeElement === document.querySelector(c), card), `${width}: the focus is on the card's button after its answer`);
    if (width === 1280) {
      // (Now playing not drawn again meanwhile, so the key stays on the same button)
      await page.setViewportSize({ width: 768, height: 800 }); await page.click('#np .np-art');
      const npt = '#nowplaying:not([hidden]) .np-transport [data-npt="toggle"]'; await page.waitForSelector(npt);
      await page.evaluate(() => { document.querySelector('#npseek').dataset.dragging = '1'; });
      const was = asked.length; await page.focus(npt); for (let k = 0; k < 4; k++) await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
      await until(was + 1); await land(was); await sleep(150);
      check(asked.length === was + 1, `768: Enter held on Now playing's Play is one press (${asked.length > was + 1 ? 'more' : asked.length - was})`);
    }
    asked.forEach((a) => a.go());
    check(!state.errors.length, `${width}: card and bar: no page error (${state.errors.join(' | ') || 'none'})`);
    await context.close();
  }
  {
    // Zones opened while /zones is still out: This browser's card plays at once, a second press counts, Kitchen stays in use
    const { context, page, state } = await open(browser, 1280, { transport: 'paused', np: playing(1, 61000) });
    let go; const gate = new Promise((res) => { go = res; }); let asked = false;
    await context.addInitScript(() => { localStorage.setItem('pm.zoneName', 'Kitchen'); localStorage.setItem('pm.browserQueue', JSON.stringify([{ id: 1, uri: 'track:1', title: 'Song 1', artist: 'Sefa', duration_ms: 240000 }])); });
    await context.routeWebSocket(/\/v1\/events/, () => {});
    await page.route(/\/v1\/zones$/, async (r) => { asked = true; await gate; return r.fallback(); });
    await fx.go(page, '/'); await page.click('[data-view="zones"]:visible'); const here = '[data-zcard="browser"] [data-zt="toggle"]'; await page.waitForSelector(here);
    for (let k = 0; k < 100 && !asked; k++) await sleep(50);
    await page.evaluate(() => { const a = document.querySelector('audio'); window.__p = []; for (const k of ['play', 'pause']) { const f = a[k].bind(a); a[k] = () => { window.__p.push(k); return f(); }; } });
    await page.click(here); const first = await page.evaluate(() => window.__p.join());
    await page.click(here); const second = await page.evaluate(() => window.__p.join());
    const said = await page.locator('#toast').innerText();
    await fx.landed(page, /\/v1\/zones$/, go);
    await page.waitForSelector('[data-zcard="kitchen"]');
    const at = await page.evaluate(() => ({ bar: document.querySelector('#zonename').textContent, on: [...document.querySelectorAll('.zone-card.on')].map((c) => c.dataset.zcard).join() }));
    check(asked && first === 'play' && second.split(',').length > 1 && !/press again|Still connecting/i.test(said), `This browser's card before /zones: the first press plays, the second counts too (${second}, "${said.trim()}")`);
    check(at.bar === 'Kitchen' && at.on === 'kitchen', `and Kitchen stays the zone in use after both (${JSON.stringify(at)})`);
    check(!state.errors.length, `This browser's card: no page error (${state.errors.join(' | ') || 'none'})`);
    await context.close();
  }
  // /zones still out: a press waits for it, then This browser's card is pressed and plays at once. The older press is dropped
  // when it was for This browser (no zone ever picked), and still goes to the speaker when it was for that one.
  for (const [zone0, key, press] of [['', 'Space', 'toggle'], ['', 'Space', 'next'], ['', 'ArrowRight', 'toggle'], ['kitchen', 'Space', 'toggle']]) {
    const { context, page, state } = await fx.create(browser, 1280, { zone: zone0, tracks, fixtures: { '/zones': { body: [zone('kitchen', 'Kitchen', 'paused', playing(1, 61000))] }, '/outputs': { body: outputs } } });
    let go; const gate = new Promise((res) => { go = res; }); let asked = false; const sent = [];
    await context.addInitScript((z) => { if (!z) localStorage.removeItem('pm.zone'); localStorage.setItem('pm.browserQueue', JSON.stringify([1, 2, 3].map((id) => ({ id, uri: `track:${id}`, title: `Song ${id}`, artist: 'Sefa', duration_ms: 240000 }))));
      window.__p = []; for (const k of ['play', 'pause']) { const f = HTMLMediaElement.prototype[k]; HTMLMediaElement.prototype[k] = function () { window.__p.push(k); return f.call(this); }; } }, zone0);
    await context.routeWebSocket(/\/v1\/events/, () => {});
    await page.route(/\/v1\/zones$/, async (r) => { asked = true; await gate; return r.fallback(); });
    await page.route(/\/v1\/zones\/kitchen\/transport$/, async (r) => { sent.push(r.request().postDataJSON().action); return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zone('kitchen', 'Kitchen', 'playing', playing(1, 61000))) }); });
    await fx.go(page, '/'); await page.click('[data-view="zones"]:visible'); const here = `[data-zcard="browser"] [data-zt="${press}"]`; await page.waitForSelector(here);
    for (let k = 0; k < 100 && !asked; k++) await sleep(50);
    await page.evaluate(() => { document.activeElement.blur(); window.__p.length = 0; }); await page.keyboard.press(key);
    const waits = await page.evaluate(() => window.__p.join());
    await page.click(here); await page.waitForFunction(() => window.__p.includes('play'), null, { timeout: 5000 }); const one = await page.evaluate(() => window.__p.join());
    await fx.landed(page, /\/v1\/zones$/, go); await page.waitForSelector('[data-zcard="kitchen"]'); await sleep(300);
    const all = await page.evaluate(() => window.__p.join());
    check(asked && waits === '' && all === one && sent.join() === (zone0 ? 'play' : ''), `${key} waits for /zones (${zone0 || 'This browser'}), then ${press} on This browser's card: ${zone0 ? 'both count' : "only the card's press counts"} (${waits || 'nothing'}, ${one}, ${all}; to Kitchen: ${sent.join() || 'nothing'})`);
    check(!state.errors.length, `${key}, then ${press} on the card: no page error (${state.errors.join(' | ') || 'none'})`);
    await context.close();
  }
  {
    // renderBar() on connect before /zones arrives also keeps Play when pm.zone is unset and pm.bar names This browser
    const { context, page } = await fx.create(browser, 1280);
    await context.addInitScript(() => {
      localStorage.removeItem('pm.zone');
      localStorage.setItem('pm.bar', JSON.stringify({ zone: 'This browser', title: 'Kept Song', sub: 'Artist', transport: 'playing' }));
    });
    let releaseZones = null;
    await page.route('**/v1/zones', (r) => new Promise((res) => { releaseZones = () => res(r.fulfill({ status: 200, contentType: 'application/json', body: '[]' })); }));
    await fx.go(page, '/');
    // (the app's own drawing, not index.html's first paint: renderBar notes the icon it drew)
    await page.waitForFunction(() => document.querySelector('#toggle')._barIcon && document.querySelector('.player').dataset.stale === '1');
    const beforeZones = await page.evaluate(() => ({ label: document.querySelector('#toggle')?.getAttribute('aria-label'), href: document.querySelector('#toggle use')?.getAttribute('href') }));
    if (releaseZones) releaseZones();
    check(beforeZones.label === 'Play' && beforeZones.href === '#i-play', `stale renderBar with unset pm.zone and This browser pm.bar keeps Play (${JSON.stringify(beforeZones)})`);
    await context.close();
  }
  {
    // inline pm.bar boot script never paints Pause for This browser across a reload, while keeping Pause for a room
    for (const [zId, zName, wantLabel, wantHref] of [['browser', 'This browser', 'Play', '#i-play'], ['', 'This browser', 'Play', '#i-play'], ['kitchen', '', 'Play', '#i-play'], ['browser', 'Kitchen', 'Play', '#i-play'], ['kitchen', 'Kitchen', 'Pause', '#i-pause']]) {
      const { context, page } = await fx.create(browser, 1280, { zone: zId });
      await context.addInitScript(([id, name]) => {
        localStorage.setItem('pm.zone', id);
        localStorage.setItem('pm.bar', JSON.stringify({ zone: name, title: 'Kept Song', sub: 'Artist', transport: 'playing' }));
      }, [zId, zName]);
      await page.route('**/app.js', (r) => r.abort());
      await fx.go(page, '/');
      await page.waitForSelector('#toggle use');
      const boot = await page.evaluate(() => ({ label: document.querySelector('#toggle')?.getAttribute('aria-label'), href: document.querySelector('#toggle use')?.getAttribute('href') }));
      check(boot.label === wantLabel && boot.href === wantHref, `inline pm.bar boot for "${zId}" / "${zName}": #toggle starts as ${wantLabel} (${JSON.stringify(boot)})`);
      await context.close();
    }
  }
  {
    // paused before the page opened: no tick ever comes, the list still has its mark
    const { context, page, state } = await open(browser, 1280, { transport: 'paused', np: playing(3, 30000) });
    await fx.go(page, '/tracks'); await page.waitForSelector('#main .track'); await sleep(300);
    check(await page.evaluate(() => { const r = document.querySelector('#main .track[data-tid="3"]'); return !!r && r.classList.contains('cur') && r.getAttribute('aria-current') === 'true'; }), 'paused, no tick: the list has the song marked');
    check(!state.errors.length, `paused: no page error (${state.errors.join(' | ') || 'none'})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
