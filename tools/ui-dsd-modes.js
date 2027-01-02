// DSD on a zone: the DSP editor's choice of how a zone gets it, and what the player says it became.
// Until 2027-01-01 the node could not turn DSD into PCM, so the editor left that choice out and a
// zone saved with it was warned about; now it is one of the four.
// Real candidate assets on the fixture origin (tools/ui-fixture.js), one zone, Settings > Zones and
// outputs with the zone's DSP editor open, then the player with a DSD song on that zone:
//   * the choices are Automatic, Native DSD, DoP and Convert to PCM, saved as auto, native, do_p, to_pcm;
//   * a zone saved with to_pcm shows Convert to PCM, with no warning;
//   * Save sends the choice, unchanged when it was not touched;
//   * the pill and the signal path say what DSD became: PCM (and that it is no longer bit-perfect),
//     DoP, or DSD as it is.
//   node tools/ui-dsd-modes.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'dsd-modes-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const zone = { id: 'dac', name: 'Living room DAC', output: 'null', transport: 'stopped', now_playing: null, queue: [], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: null };
const dsp = (mode) => ({ headroom_db: null, volume_db: null, max_volume_db: null, dither: true, dsd_mode: mode, resample: true, eq: [], loudness: 'off', convolution: null, crossfeed: null });

// A DSD128 song on the zone, as the node describes it for each way an output gets it
const DSD128 = { kind: 'dsd', rate_hz: 5644800, bits: 1, channels: 2 };
const pcm = (rate, bits) => ({ kind: 'pcm', rate_hz: rate, bits, channels: 2 });
const song = { id: 1, uri: 'track:7', title: 'Blue Train', artist: 'A Quartet', album: 'Sessions', duration_ms: 240000 };
const playing = (out, stage, quality, note) => {
  const stages = [{ name: 'decode', in_format: DSD128, out_format: DSD128, quality: 'bit_perfect', note: null }];
  if (stage) stages.push({ name: stage, in_format: DSD128, out_format: out, quality, note });
  stages.push({ name: 'output', in_format: out, out_format: out, quality: 'bit_perfect', note: null });
  return { ...zone, transport: 'playing', queue: [song], now_playing: { item: song, index: 0, position_ms: 30000, duration_ms: 240000, source_format: DSD128, output_format: out, signal_path: { stages }, members: [], stream_title: null, format: { codec: 'DSD', lossless: true, service: 'library', preview: false } } };
};

async function open(browser, width, mode, z = zone) {
  const run = await fx.create(browser, width, { mobile: width < 600, zone: z.id, fixtures: { '/zones': { body: [z] }, '/zones/dac': { body: z } } });
  const { context, page } = run; const puts = [];
  await context.route(/\/v1\/zones\/dac\/dsp$/, (r) => { if (r.request().method() === 'PUT') { puts.push(JSON.parse(r.request().postData() || '{}')); return r.fulfill({ contentType: 'application/json', body: r.request().postData() }); } return r.fulfill({ contentType: 'application/json', body: JSON.stringify(dsp(mode)) }); });
  await page.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [z] })); });
  return { ...run, puts };
}

async function editor(browser, width, mode) {
  const t = await open(browser, width, mode); const { page } = t;
  await fx.go(page, '/settings/playback'); await page.waitForSelector('[data-dsp="dac"]', { timeout: 10000 });
  await page.locator('[data-dsp="dac"]').click(); await page.waitForSelector('#dspbox #d-dsd', { timeout: 10000 });
  const read = () => page.evaluate(() => { const s = document.querySelector('#d-dsd'); const label = s.closest('label'); return { options: [...s.options].map((o) => `${o.value}=${o.textContent.trim()}`), value: s.value, shown: s.selectedOptions[0].textContent.trim(), warns: !!label.querySelector('.warn-text') }; });
  return { ...t, read };
}

(async () => {
  const browser = await chromium.launch();
  for (const width of [390, 1280]) {
    const at = `${width}px`;
    // 1. A zone on the default
    let t = await editor(browser, width, 'auto');
    let a = await t.read();
    check(a.options.join(' | ') === 'auto=Automatic | native=Native DSD | do_p=DoP | to_pcm=Convert to PCM' && a.value === 'auto', `${at}: the DSD choices are Automatic, Native DSD, DoP and Convert to PCM (${a.options.join(' | ')}; set to ${a.shown})`);
    await t.page.locator('#dspbox').screenshot({ path: path.join(SHOTS, `dsp-editor-${width}.png`) });
    await t.page.locator('#d-save').click(); await t.page.waitForTimeout(400);
    check(t.puts.length === 1 && t.puts[0].dsd_mode === 'auto', `${at}: Save sends the choice as it was (${t.puts.map((p) => p.dsd_mode).join()})`);
    for (const mode of ['do_p', 'to_pcm']) {
      await t.page.locator('#d-dsd').selectOption(mode, { timeout: 5000 }).catch(() => {}); await t.page.locator('#d-save').click(); await t.page.waitForTimeout(400);
      check(t.puts.length && t.puts[t.puts.length - 1].dsd_mode === mode, `${at}: ${mode} chosen is what Save sends (${t.puts.map((p) => p.dsd_mode).join()})`);
    }
    check(t.state.errors.length === 0, `${at}: no script errors (${t.state.errors.join(' | ')})`);
    await t.context.close();
    // 2. A zone saved with to_pcm: a choice like the others
    t = await editor(browser, width, 'to_pcm');
    a = await t.read();
    check(a.value === 'to_pcm' && a.shown === 'Convert to PCM' && a.options.length === 4 && !a.warns, `${at}: a zone saved with to_pcm shows Convert to PCM and no warning (${JSON.stringify(a)})`);
    await t.context.close();
  }
  // 3. What the player says of a DSD song
  const ways = [
    ['as PCM', playing(pcm(176400, 24), 'dsd_to_pcm', 'lossy', 'DSD128 → 24/176.4 PCM, 0 dB DSD at -6 dBFS: the output takes no DSD'), 'DSD128 → 24/176.4 PCM · Lossy', ['dsd to pcm', 'the output takes no DSD']],
    ['as DoP', playing(pcm(352800, 24), 'dop', 'lossless', 'DSD128 packed as DoP'), 'DSD128 → 24/352.8 DoP · Lossless', ['dop']],
    ['as it is', playing(DSD128), 'DSD128 → DSD128 · Bit-perfect', ['decode']],
  ];
  for (const [what, z, words, rows] of ways) {
    const { page, context, state } = await open(browser, 1280, 'auto', z);
    await fx.go(page, '/');
    await page.waitForFunction(() => /DSD/.test((document.querySelector('#quality .qtext') || {}).textContent || ''), null, { timeout: 7000 }).catch(() => {});
    const pill = await page.evaluate(() => (document.querySelector('#quality .qtext') || {}).textContent || '');
    check(pill.includes(words), `a DSD song ${what}: the pill says "${words}" ("${pill}")`);
    await page.click('#quality'); await page.waitForSelector('#qpanel .path-row', { timeout: 5000 }).catch(() => {});
    const panel = await page.evaluate(() => (document.querySelector('#qpanel') || {}).textContent || '');
    check(rows.every((r) => panel.includes(r)), `a DSD song ${what}: the signal path names it (${rows.join(', ')})`);
    await page.screenshot({ path: path.join(SHOTS, `player-${what.replace(/ /g, '-')}.png`) });
    check(state.errors.length === 0, `a DSD song ${what}: no script errors (${state.errors.join(' | ')})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
