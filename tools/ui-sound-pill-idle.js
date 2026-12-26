// The player bar's Sound pill with nothing playing says "Sound", what it opens. Before, on the
// desktop bar (600 px and up) it was an empty pill with a grey dot in it under 1800 px, and a grey
// dot and a dash ("—") above: nothing said what it was. While a song plays the pill is as before
// (its source mark, the quality dot and badge; no word "Sound"). On a phone the idle pill stays
// hidden. Checked at 600/768/1024/1280/1920 px, with a files job's chip beside it at 600/1024/1280/1920,
// and at 360 px (phone).
// Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-sound-pill-idle.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'sound-pill-idle-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 7000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// What the pill shows: its visible words, whether its dot is drawn, its name, and whether it
// stays clear of the transport and seek bar in the middle
const pillState = (page) => page.evaluate(() => {
  const q = document.querySelector('#quality'); const dot = q.querySelector('.qdot');
  const r = q.getBoundingClientRect(); const c = document.querySelector('.player-center').getBoundingClientRect();
  return {
    shown: q.offsetParent !== null && r.width > 0,
    idle: q.classList.contains('idle'),
    words: q.innerText.replace(/\s+/g, ' ').trim(),
    dot: !!dot && getComputedStyle(dot).display !== 'none' && dot.getBoundingClientRect().width > 0,
    label: q.getAttribute('aria-label') || '',
    clear: r.left >= c.right - 0.5 || r.width === 0,
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
});

const song = { uri: 'tidal:track:123', title: 'Journey Through Time', artist: 'Sefa', album: 'Journey', duration_ms: 240000 };
const PLAYING = { id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'playing', now_playing: { item: song, index: 0, position_ms: 30000, duration_ms: 240000, signal_path: { stages: [{ name: 'Source', in_format: { sample_rate: 44100, bits: 16, channels: 2, codec: 'flac' }, out_format: { sample_rate: 44100, bits: 16, channels: 2, codec: 'pcm' }, quality: 'lossless' }] } }, queue: [song], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0, volume: { percent: 40 } };

(async () => {
  const browser = await chromium.launch();
  try {
    // Nothing playing (the fixture's own zone, This browser)
    for (const w of [360, 600, 768, 1024, 1280, 1920]) {
      const { page, context, state } = await fx.create(browser, w, w < 600 ? { mobile: true } : {});
      try {
        await fx.go(page, '/');
        const s = await until(async () => { const v = await pillState(page); return v.idle ? v : null; });
        if (!s) { check(false, `${w}: the Sound pill is drawn idle`); continue; }
        if (w < 600) {
          check(!s.shown, `${w}: a phone hides the idle Sound pill, as before (${JSON.stringify(s)})`);
        } else {
          check(s.shown && s.words === 'Sound', `${w}: with nothing playing the pill says "Sound" (${JSON.stringify(s.words)})`);
          check(!s.dot, `${w}: no grey dot beside it`);
          check(/^Sound\. Nothing playing on .+\. Open the sound panel$/.test(s.label), `${w}: its name says nothing plays and what it opens (${s.label})`);
          check(s.clear && !s.overflow, `${w}: it stays clear of the transport, no sideways scroll (${JSON.stringify({ clear: s.clear, overflow: s.overflow })})`);
          // It still opens the Sound panel
          await page.click('#quality');
          const open = await until(() => page.evaluate(() => { const p = document.querySelector('#qpanel'); return p && !p.hidden; }), 3000);
          check(!!open, `${w}: pressing it opens the Sound panel`);
          await page.keyboard.press('Escape');
          if ([600, 1024, 1280, 1920].includes(w)) {
            // A files job's chip beside it: the pill still says "Sound" and still fits
            await page.evaluate(() => { const j = document.querySelector('#jobchip'); j.hidden = false; j.innerHTML = '<span class="jc-text">Scanning 3 of 12</span>'; });
            await sleep(50);
            const j = await pillState(page);
            check(j.shown && j.words === 'Sound' && !j.dot && j.clear && !j.overflow, `${w}: beside a files job's chip it still says "Sound" and fits (${JSON.stringify(j)})`);
            await page.screenshot({ path: path.join(SHOTS, `idle-job-${w}.png`) });
            await page.evaluate(() => { document.querySelector('#jobchip').hidden = true; });
          }
        }
        await page.screenshot({ path: path.join(SHOTS, `idle-${w}.png`) });
        check(!state.errors.length, `${w}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // A song playing: the pill is its source mark, dot and badge (or line), no word "Sound"
    for (const w of [1280, 1920]) {
      const fixtures = { '/zones': { body: [PLAYING] }, '/zones/z1': { body: PLAYING }, '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] } };
      const { page, context, state } = await fx.create(browser, w, { fixtures });
      await context.addInitScript(() => localStorage.setItem('pm.zone', 'z1'));
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [PLAYING] })); });
      try {
        await fx.go(page, '/');
        const s = await until(async () => { const np = await page.evaluate(() => document.querySelector('#np').textContent); const v = await pillState(page); return v.shown && !v.idle && /Journey/.test(np) ? v : null; });
        check(!!s && !/\bSound\b/.test(s.words) && s.dot, `${w} playing: the pill shows the quality dot, not the word "Sound" (${JSON.stringify(s)})`);
        await page.screenshot({ path: path.join(SHOTS, `playing-${w}.png`) });
        check(!state.errors.length, `${w} playing: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Steady ticks/events do not re-read pm.bar or mutate unchanged #connbar / volume slider / step attributes;
    // and with no zone selected (after group zone_removed in phone mode), idle Sound pill says "No zone selected"
    {
      let zonePolls = 0; let zonePollsIn = 0;
      const singleSpeaker = { ...PLAYING, id: 'z1', name: 'Kitchen', output: 'upnp:k', volume: { percent: 40, muted: false } };
      const { page, context, state } = await fx.create(browser, 1024, {
        zone: 'z1',
        fixtures: {
          '/zones/z1': { body: singleSpeaker },
          '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        },
      });
      await context.route('**/v1/zones', (r) => { zonePolls++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([singleSpeaker]) }); });
      page.on('response', (res) => { if (new URL(res.url()).pathname === '/v1/zones') res.finished().then(() => { zonePollsIn++; }, () => {}); });
      const waitPoll = async (after) => {
        const ok = await until(() => zonePolls > after && zonePollsIn >= zonePolls, 6000);
        if (ok) await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 20))));
        return ok;
      };
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.close();
      });
      try {
        await fx.go(page, '/zones');
        await page.waitForSelector('#volbtn', { timeout: 5000 });
        await page.click('#volbtn');
        await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 5000 });
        check(await page.evaluate(() => document.querySelectorAll('#volpop [data-volstep], #volpop .vol-step').length === 0), '1024 steady state: volume popover has no -/+ step buttons');
        // Wait for HTTP fallback poll (ws.close() triggers startHttpFallback) to settle at connected state
        await until(() => zonePolls >= 2 && page.evaluate(() => document.querySelector('#conn')?.dataset?.state === 'connected' && document.querySelector('#connbar')?.hidden === true), 15000);
        const beforePolls = zonePolls;
        await page.evaluate(() => {
          window.__barReads = 0;
          const orig = Storage.prototype.getItem;
          Storage.prototype.getItem = function (k) {
            if (k === 'pm.bar') window.__barReads++;
            return orig.call(this, k);
          };
          window.__muts = [];
          const mo = new MutationObserver((list) => {
            for (const m of list) window.__muts.push(`${m.target.id || m.target.className}:${m.attributeName}`);
          });
          for (const el of [document.querySelector('#conn'), document.querySelector('#connbar'), document.querySelector('#volpopvol'), document.querySelector('#volpop [data-volmute]'), document.querySelector('[data-zvol="z1"]')]) {
            if (el) mo.observe(el, { attributes: true });
          }
          window.__mo = mo;
        });
        await waitPoll(beforePolls);
        const steady = await page.evaluate(() => { window.__mo.disconnect(); return { barReads: window.__barReads, muts: window.__muts }; });
        check(zonePolls > beforePolls && steady.barReads === 0, `1024 steady state: renderBar does not read pm.bar after zonesSeen (polls ${beforePolls}->${zonePolls}, reads ${steady.barReads})`);
        check(zonePolls > beforePolls && steady.muts.length === 0, `1024 steady state: unchanged HTTP poll causes 0 #connbar/slider/mute attribute mutations (${JSON.stringify(steady.muts)})`);

        // Fractional volume between steps (40.4 with step 1) is not rewritten on every poll
        singleSpeaker.volume = { percent: 40.4, muted: false };
        const fracFirst = zonePolls;
        await waitPoll(fracFirst);
        await page.evaluate(() => {
          window.__valWrites = 0;
          const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
          const el = document.querySelector('#volpopvol');
          Object.defineProperty(el, 'value', {
            configurable: true,
            get: () => desc.get.call(el),
            set: (v) => { window.__valWrites++; return desc.set.call(el, v); },
          });
        });
        const fracPolls = zonePolls;
        await waitPoll(fracPolls);
        const fracWrites = await page.evaluate(() => window.__valWrites);
        check(zonePolls > fracPolls && fracWrites === 0, `1024 fractional volume (40.4 with step 1): steady poll does not rewrite slider value (${fracWrites} writes)`);
        check(!state.errors.length, `1024 steady: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    {
      let wsSend = null;
      const zoneGrp = { ...PLAYING, id: 'grp:1', name: 'Kitchen', output: 'group:grp:1', members: ['upnp:k', 'upnp:l'], sync: 'group', volume: { percent: 40, muted: false } };
      const zonePlain = { ...PLAYING, id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'stopped', now_playing: null, volume: { percent: 40, muted: false } };
      let wsZones = [zoneGrp];
      const { page, context, state } = await fx.create(browser, 412, {
        mobile: true,
        zone: 'grp:1',
        fixtures: {
          '/outputs': { body: [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }, { id: 'upnp:l', name: 'Hall', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
        },
      });
      await context.route('**/v1/zones', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(wsZones) }));
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSend = (m) => ws.send(JSON.stringify(m));
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: wsZones }));
      });
      try {
        await fx.go(page, '/');
        await until(async () => (await pillState(page)).label.includes('Playing on Kitchen'), 5000);
        wsZones = [];
        wsSend({ type: 'zone_removed', seq: 2, zone: 'grp:1' });
        const gone = await until(async () => {
          // The words first, the pill after them: read the other way round, a redraw between the two gives the pill as it was before
          const qdev = await page.evaluate(() => document.querySelector('#quality .qdev')?.textContent.trim() || '');
          const v = await pillState(page);
          return v.idle && qdev === 'Pick a zone' ? { ...v, qdev } : null;
        });
        check(!!gone && gone.label === 'Sound. No zone selected. Open the sound panel', `412 no zone: idle Sound label says No zone selected (${gone && gone.label})`);
        // Unavailable stored zone (state.zone set, !z): still says "Nothing playing on this zone"
        wsZones = [zonePlain];
        await page.evaluate(() => { localStorage.setItem('pm.zone', 'z2'); localStorage.setItem('pm.zoneName', 'Study'); localStorage.removeItem('pm.zoneGone'); });
        await fx.go(page, '/');
        const unavail = await until(async () => {
          const zn = await page.evaluate(() => document.querySelector('#zonename')?.textContent.trim() || '');
          const v = await pillState(page);
          return v.idle && /unavailable/.test(zn) ? v : null;
        });
        check(!!unavail && unavail.label === 'Sound. Nothing playing on this zone. Open the sound panel', `412 unavailable zone: idle Sound label says Nothing playing on this zone (${unavail && unavail.label})`);
        check(!state.errors.length, `412 no-zone: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // The open volume popover follows a speaker that no longer lets its volume be set (outputs_changed)
    {
      let wsSend = null; let hw = 'percent';
      const quiet = { ...PLAYING, transport: 'stopped', now_playing: null, volume: null };
      const { page, context, state } = await fx.create(browser, 1024, { zone: 'z1' });
      await context.route('**/v1/outputs', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: hw } }]) }));
      await context.route('**/v1/zones', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([quiet]) }));
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSend = (m) => ws.send(JSON.stringify(m));
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [quiet] }));
      });
      try {
        await fx.go(page, '/');
        await page.waitForSelector('#volbtn');
        await page.click('#volbtn');
        const had = await page.waitForSelector('#volpop:not([hidden]) #volpopvol', { timeout: 5000 }).then(() => true, () => false);
        hw = null; wsSend({ type: 'outputs_changed', seq: 1 });
        const told = await until(() => page.evaluate(() => { const p = document.querySelector('#volpop'); return !p.hidden && !p.querySelector('#volpopvol') && /sets its volume on the device/.test(p.textContent); }), 5000);
        check(had && !!told, `1024 open volume popover: a speaker whose volume can no longer be set says so (had a slider ${had}, says so ${!!told})`);
        check(!state.errors.length, `1024 volume popover: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Outputs_changed step change snapping el.value redraws --fill (at 1280 desktop bar slider)
    {
      let wsSend = null;
      const zDb = { ...PLAYING, id: 'z1', name: 'Kitchen', output: 'upnp:k', transport: 'stopped', now_playing: null, volume: { db: -31, muted: false } };
      let curStep = 1;
      const dbOutputs = (step) => [{ id: 'upnp:k', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: { kind: 'db', min: -60, max: 0, step } } }];
      const { page, context, state } = await fx.create(browser, 1280, { zone: 'z1' });
      await context.route('**/v1/outputs', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(dbOutputs(curStep)) }));
      await context.route('**/v1/zones', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([zDb]) }));
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSend = (m) => ws.send(JSON.stringify(m));
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zDb] }));
      });
      try {
        await fx.go(page, '/');
        await until(() => page.evaluate(() => document.querySelector('#vol')?.value === '-31' && document.querySelector('#vol')?.step === '1'), 5000);
        const fill1 = await page.evaluate(() => document.querySelector('#vol')?.style.getPropertyValue('--fill'));
        curStep = 2;
        wsSend({ type: 'outputs_changed', seq: 1 });
        await until(() => page.evaluate(() => document.querySelector('#vol')?.step === '2'), 5000);
        await sleep(50);
        const stepRes = await page.evaluate(() => ({ val: document.querySelector('#vol')?.value, fill: document.querySelector('#vol')?.style.getPropertyValue('--fill') }));
        check(Math.abs(parseFloat(fill1) - (29 / 60) * 100) < 0.1 && Math.abs(parseFloat(stepRes.fill) - 50) < 0.1 && stepRes.val === '-30', `1280 step change snapping slider updates --fill (${fill1} -> ${stepRes.fill}, val=${stepRes.val})`);
        // Shrinking step (2 -> 0.5) when value (-30.5) matches last.snap (-30) updates slider to -30.5
        wsSend({ type: 'zone', seq: 2, state: { ...zDb, volume: { db: -30.5, muted: false } } });
        await sleep(100);
        curStep = 0.5;
        wsSend({ type: 'outputs_changed', seq: 3 });
        await until(() => page.evaluate(() => document.querySelector('#vol')?.step === '0.5'), 5000);
        await sleep(50);
        const shrinkRes = await page.evaluate(() => ({ val: document.querySelector('#vol')?.value, fill: document.querySelector('#vol')?.style.getPropertyValue('--fill') }));
        check(shrinkRes.val === '-30.5' && Math.abs(parseFloat(shrinkRes.fill) - (29.5 / 60) * 100) < 0.1, `1280 step shrink (2 -> 0.5) at -30.5 dB unsnaps slider and updates --fill (val=${shrinkRes.val}, fill=${shrinkRes.fill})`);
        check(!state.errors.length, `1280 step change: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
