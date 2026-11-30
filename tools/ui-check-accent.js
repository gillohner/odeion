// Every checkbox and radio button is drawn in the app's accent colour. Import's Roon options and the
// DSP editor's (dither, resample, crossfeed) had no accent-color and showed the browser's own blue,
// while a song list's Select boxes, Fix match's and Identify's choices and People's zones were purple.
// Real candidate assets on the fixture origin (tools/ui-fixture.js), at 360 and 412 px phone and
// 1280 px, in the dark and the light theme:
//   * Your library › Import: the three Roon checkboxes take --accent;
//   * Settings › Playback: a zone's DSP editor's checkboxes take --accent;
//   * a plain checkbox and radio put on the page (label.check, as the app draws them) take --accent;
//   * a song list's Select box still does (it had its own rule);
//   * an on/off switch (.switch) still draws itself (appearance: none), not as a checkbox.
//   node tools/ui-check-accent.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'check-accent-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const zone = { id: 'dac', name: 'Living room DAC', output: 'null', transport: 'stopped', now_playing: null, queue: [], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: null };
const dsp = { headroom_db: null, volume_db: null, max_volume_db: null, dither: true, dsd_mode: 'auto', resample: true, eq: [], loudness: 'off', convolution: null, crossfeed: null };

// The accent as the page resolves it, and each matching input's accent-color, both as rgb().
const read = (page, sel) => page.evaluate((sel) => {
  const probe = document.createElement('span'); probe.style.color = 'var(--accent)'; document.body.append(probe);
  const accent = getComputedStyle(probe).color; probe.remove();
  return { accent, boxes: [...document.querySelectorAll(sel)].map((e) => ({ id: e.id || e.className || e.type, color: getComputedStyle(e).accentColor })) };
}, sel);
const allAccent = (r) => r.boxes.length > 0 && r.boxes.every((b) => b.color === r.accent);
const said = (r) => `accent ${r.accent}; ${r.boxes.map((b) => `${b.id} ${b.color}`).join(', ') || 'none found'}`;

async function run(browser, width, scheme) {
  const at = `${width}px ${scheme}`;
  const t = await fx.create(browser, width, { mobile: width < 600, zone: zone.id, fixtures: { '/zones': { body: [zone] }, '/zones/dac': { body: zone } } });
  const { context, page } = t;
  await page.emulateMedia({ colorScheme: scheme });
  await context.route(/\/v1\/zones\/dac\/dsp$/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(dsp) }));
  await page.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });

  // 1. Import's Roon options
  await fx.go(page, '/library/import'); await page.waitForSelector('#roonfav');
  let r = await read(page, '#roonfav, #roonpl, #roontags');
  check(r.boxes.length === 3 && allAccent(r), `${at}: Import's Roon checkboxes are in the accent colour (${said(r)})`);
  await page.locator('#roonfav').evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: path.join(SHOTS, `roon-options-${width}-${scheme}.png`) });

  // 2. A plain checkbox and radio drawn as the app draws them, and a switch beside them
  await page.evaluate(() => {
    const box = document.createElement('div'); box.id = 'accentprobe';
    box.innerHTML = '<label class="check"><input type="checkbox" id="pcheck" checked> A</label><label class="check"><input type="radio" id="pradio" name="pr" checked> B</label><input type="checkbox" class="switch" id="pswitch" checked>';
    document.querySelector('#main').prepend(box);
  });
  r = await read(page, '#pcheck, #pradio');
  check(r.boxes.length === 2 && allAccent(r), `${at}: a plain checkbox and radio button are in the accent colour (${said(r)})`);
  const sw = await page.evaluate(() => { const s = getComputedStyle(document.querySelector('#pswitch')); return { appearance: s.appearance, w: document.querySelector('#pswitch').getBoundingClientRect().width }; });
  check(sw.appearance === 'none' && Math.round(sw.w) === 34, `${at}: an on/off switch still draws itself, not a checkbox (appearance ${sw.appearance}, ${Math.round(sw.w)} px wide)`);
  await page.evaluate(() => document.querySelector('#accentprobe').remove());

  // 3. The DSP editor's checkboxes
  await fx.go(page, '/settings/playback'); await page.waitForSelector('[data-dsp="dac"]');
  await page.locator('[data-dsp="dac"]').click(); await page.waitForSelector('#dspbox #d-dither');
  r = await read(page, '#d-dither, #d-resample, #d-cf');
  check(r.boxes.length === 3 && allAccent(r), `${at}: the DSP editor's checkboxes are in the accent colour (${said(r)})`);
  await page.locator('#dspbox #d-dither').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, `dsp-editor-${width}-${scheme}.png`) });
  await page.keyboard.press('Escape');

  // 4. A song list's Select boxes (they had a rule of their own) stay in the accent colour
  await fx.go(page, '/playlist/c1'); await page.waitForSelector('#plsongs .srow');
  await page.click('#plsongs [data-selstart]'); await page.waitForSelector('.selbox input');
  r = await read(page, '.selbox input');
  check(allAccent(r), `${at}: a song list's Select boxes are in the accent colour (${said(r)})`);
  check(t.state.errors.length === 0, `${at}: no page errors (${t.state.errors.join('; ')})`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) for (const scheme of ['dark', 'light']) await run(browser, width, scheme);
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
