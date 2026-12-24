// The apps never say "browser" (TASK-android-no-browser-wording; owner, Android with a USB DAC:
// "this browser should not use this wording when playing on android"). Real candidate assets on
// the fixture origin (tools/ui-fixture.js) at 390 px, a node zone present, the page's own player
// chosen, three ways: as the Android app (window.pmDesktop.platform 'android', set before app.js as
// pm-desktop does), as the desktop app ('linux'), and as the plain web UI (no pmDesktop):
//   * the zone button, the zone picker, the Sound panel and Now playing name the player "This
//     phone" / "This computer" / "This browser", and the picker puts the in-app player last in the
//     apps (the phone's own zone comes first) and first on the web;
//   * the Sound panel says what plays the sound: "Android mixes it to the system rate" in the Android
//     app, "decodes the file itself" on the web; no bit-perfect claim in the apps;
//   * with a song in the in-app player (its saved queue), Now playing › Details says "Played by
//     Android" / "Played by the app" / "Played by this browser";
//   * in the Android app, Details' Output line says Android's mixer plays it (usually 48 kHz) and
//     why it is not bit-perfect: without the phone's own zone (remote access), where bit-perfect
//     plays; once the app says which output is its own (with a USB DAC on it), the paused bar moves
//     to the phone's own zone with a note, and with "This phone" chosen again, the DAC's name and
//     that zone's name. The desktop app and the web UI show no Output line;
//   * in the apps, none of those screens (bar, picker, Sound panel, the Queue page, Now playing)
//     shows the word "browser";
// and, from app.js's own text, every "this browser" phrase is on a helper's line, a comment line, or
// the else branch of an `appPlatform() ?` conditional on its line: a new "this browser" toast fails here.
//   node tools/ui-here-name.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const REPO = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'here-name-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The phone's own zone on the node (the app's player registered as an endpoint), idle
const fmt = { kind: 'pcm', rate_hz: 48000, bits: 16, channels: 2 };
const outputs = [{ id: 'net:10.0.0.5:7790/cpal:default', name: 'Pixel 8 · Speaker or headphones', kind: 'net', caps: { hw_volume: 'percent' } }];
const zone = { id: 'pixel-8-speaker-or-headphones', name: 'Pixel 8 · Speaker or headphones', output: 'net:10.0.0.5:7790/cpal:default', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 40, muted: false }, now_playing: null };
const fixtures = { '/zones': { body: [zone] }, '/outputs': { body: outputs }, '/library/tracks/101': { body: { ...fx.track, id: 101, title: 'Song 1' } } };
// The in-app player's saved queue: a library song, paused at 12 s (restoreBrowserQueue puts it in the bar)
const SAVED = JSON.stringify([{ id: 1, uri: 'track:101', track_id: 101, title: 'Song 1', artist: 'Sefa', album: 'Journey', duration_ms: 200000 }]);
const CASES = [['android', { platform: 'android', version: '0.0.0' }, 'This phone', 'Played by Android'], ['desktop', { platform: 'linux', version: '0.0.0' }, 'This computer', 'Played by the app'], ['web', null, 'This browser', 'Played by this browser']];
const open = async (browser, desktop, w = 390) => {
  const run = await fx.create(browser, w, { touch: w < 600, fixtures });
  await run.page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
  await run.context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] })); });
  await run.context.addInitScript(([d, saved]) => { localStorage.setItem('pm.zone', 'browser'); localStorage.setItem('pm.browserQueue', saved); localStorage.setItem('pm.browserAt', JSON.stringify({ index: 0, pos: 12 })); if (d) window.pmDesktop = d; }, [desktop, SAVED]);
  return run;
};
const text = (page, sel) => page.$eval(sel, (el) => el.innerText || el.textContent || '').catch(() => '');
// Close Now playing whole: on a phone, Escape first closes its open sheet (More, Up next), then the page
const closeNp = async (page) => { for (let i = 0; i < 4 && await page.$('#nowplaying:not([hidden])'); i++) { await page.keyboard.press('Escape'); await sleep(300); } };
const hasBrowser = (t) => /\bbrowser\b/i.test(t);

(async () => {
  const browser = await chromium.launch();
  for (const [tag, desktop, name, played] of CASES) {
    const { page, context, state } = await open(browser, desktop);
    await fx.go(page, '/library'); await page.waitForSelector('#zonename', { state: 'attached' }); await sleep(400);
    const inApp = !!desktop; const at = `${tag}`;
    const seen = [];
    check((await text(page, '#zonename')).trim() === name, `${at}: the zone button says "${name}" (${(await text(page, '#zonename')).trim()})`);
    seen.push(await text(page, '.player'));
    // The picker: the in-app player last in the apps (the phone's own zone first), first on the web
    // (a phone's bar has no zone button: Now playing's zone label presses it)
    await page.$eval('#zonebtn', (b) => b.click()); await page.waitForSelector('#zonepop:not([hidden])'); await sleep(200);
    const rows = (await page.$$eval('#zonepop .name', (ns) => ns.map((n) => n.textContent.trim()))).filter((r) => r === name || r === zone.name);
    seen.push(await text(page, '#zonepop'));
    check(rows.includes(name) && rows.includes(zone.name) && (inApp ? rows[rows.length - 1] === name : rows[0] === name), `${at}: the picker lists "${name}" ${inApp ? 'last, after the phone\'s own zone' : 'first'} (${rows.join(' · ')})`);
    await page.screenshot({ path: path.join(SHOTS, `picker-${tag}.png`) });
    await page.keyboard.press('Escape'); await sleep(200);
    // The Sound panel: what plays the sound
    const pill = await page.$('#quality');
    const pillShown = pill && await pill.evaluate((q) => q.getClientRects().length > 0);
    if (pillShown) {
      await page.$eval('#quality', (q) => q.click()); await page.waitForSelector('#qpanel:not([hidden])'); await sleep(200);
      const panel = await text(page, '#qpanel'); seen.push(panel);
      check(inApp ? (tag === 'android' ? /Android mixes it to the system rate/.test(panel) : /the system mixes it/.test(panel)) && !/bit-perfect|decodes the file itself/i.test(panel) : /decodes the file itself/.test(panel), `${at}: the Sound panel says what plays the sound (${panel.replace(/\s+/g, ' ').slice(0, 120)})`);
      await page.screenshot({ path: path.join(SHOTS, `sound-${tag}.png`) });
      await page.keyboard.press('Escape'); await sleep(200);
    } else {
      // A phone hides the pill while nothing plays: the panel is checked in a desktop-wide window
      const wide = await open(browser, desktop, 1280);
      await fx.go(wide.page, '/library'); await wide.page.waitForSelector('#quality'); await sleep(400);
      await wide.page.$eval('#quality', (q) => q.click()); await wide.page.waitForSelector('#qpanel:not([hidden])'); await sleep(200);
      const panel = await text(wide.page, '#qpanel'); seen.push(panel);
      check(inApp ? (tag === 'android' ? /Android mixes it to the system rate/.test(panel) : /the system mixes it/.test(panel)) && !/bit-perfect|decodes the file itself/i.test(panel) : /decodes the file itself/.test(panel), `${at} (1280): the Sound panel says what plays the sound (${panel.replace(/\s+/g, ' ').slice(0, 120)})`);
      await wide.page.screenshot({ path: path.join(SHOTS, `sound-${tag}.png`) });
      await wide.context.close();
    }
    // The Queue page is headed by the zone's name; the Zones page has its card; Now playing names it too
    await fx.go(page, '/queue'); await page.waitForSelector('#main'); await sleep(400);
    const queuePage = await text(page, '#main'); seen.push(queuePage);
    check(queuePage.includes(name), `${at}: the Queue page is headed "${name}"`);
    await fx.go(page, '/zones'); await page.waitForSelector('#main'); await sleep(400);
    const zonesPage = await page.$eval('#main', (el) => `${el.innerText} ${[...el.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).join(' ')}`); seen.push(zonesPage);
    check(zonesPage.includes(`Volume of ${name}`), `${at}: the Zones page has the player's card and slider ("Volume of ${name}")`);
    // Now playing with the saved song in the bar: its Details line says who plays it
    await fx.go(page, '/library'); await page.waitForSelector('#npart'); await sleep(500);
    await page.click('#npart'); await page.waitForSelector('#nowplaying:not([hidden])', { timeout: 5000 }); await sleep(400);
    const np = await text(page, '#nowplaying'); seen.push(np);
    // (Details: its tab beside the player, or in More on a phone)
    const details = page.locator('#nowplaying .np-tabs [data-npsheet="details"], #nowplaying .np-dock [data-npsheet="more"]');
    if (await details.count()) { await details.first().click(); await sleep(500); seen.push(await text(page, '#nowplaying')); }
    const npAll = seen[seen.length - 1];
    check(npAll.includes(played), `${at}: Now playing says "${played}"`);
    // Details' Output line: where the sound goes, and why it is not bit-perfect
    const outLine = () => page.evaluate(() => { const d = document.querySelector('#nowplaying .np-output'); return d ? d.textContent : null; });
    const out0 = await outLine();
    if (tag === 'android') {
      check(out0 && out0.startsWith('Android mixer · usually 48 kHz') && /Not bit-perfect: This phone always plays through Android’s mixer\. Bit-perfect plays on the phone’s own zone, which the node adds when it can reach this phone directly \(on the same network, not through remote access\)\./.test(out0), `${at}: Details' Output line, no own zone (remote access): "${out0}"`);
    } else check(out0 === null, `${at}: no Output line (${out0})`);
    if (out0 !== null) await page.locator('#nowplaying .np-output').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, `nowplaying-${tag}.png`) });
    if (tag === 'android') {
      // The app registered its player, a USB DAC on it: the DAC's name, and the zone to play on instead
      state.fixtures['/outputs'] = { body: [{ ...outputs[0], device: { name: 'FiiO KA17', kind: 'usb_dac', mode: 'shared', modes: ['shared'], confirmed: false } }] };
      await closeNp(page);
      await page.evaluate((id) => { window.pmDesktop.outputs = [id]; window.pmDesktop.output = id; window.dispatchEvent(new Event('pmdesktop:output')); }, outputs[0].id);
      // With the page's player paused, the bar moves to the phone's own zone, the path that reaches
      // the DAC unchanged, and says so (once per DAC)
      const moved = async () => (await text(page, '#zonename')).trim() === zone.name && (await text(page, 'body')).includes(`FiiO KA17: this phone plays through ${zone.name}, straight to the DAC`);
      for (let i = 0; i < 30 && !(await moved()); i++) await sleep(100);
      check(await moved(), `${at}: a DAC on the app's output moves the paused bar to ${zone.name}, with a note (${(await text(page, '#zonename')).trim()})`);
      // Chosen again, "This phone" stays (the move is once per DAC): its Output line names the DAC and that zone
      await page.$eval('#zonebtn', (b) => b.click()); await page.waitForSelector('#zonepop:not([hidden])'); await sleep(200);
      await page.click('#zonepop [data-zone="browser"]'); await page.waitForSelector('#npart', { timeout: 5000 }); await sleep(500);
      check((await text(page, '#zonename')).trim() === name, `${at}: "${name}" chosen again stays chosen (${(await text(page, '#zonename')).trim()})`);
      await page.click('#npart'); await page.waitForSelector('#nowplaying:not([hidden])', { timeout: 5000 }); await sleep(400);
      if (await details.count()) { await details.first().click(); await sleep(500); }
      const out1 = await outLine(); seen.push(await text(page, '#nowplaying'));
      check(out1 && out1.startsWith('FiiO KA17 · Android mixer · usually 48 kHz') && out1.endsWith(`For bit-perfect, play on ${zone.name}.`), `${at}: with the phone's own zone and its DAC: "${out1}"`);
      await page.locator('#nowplaying .np-output').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `nowplaying-${tag}-own-zone.png`) });
    }
    await closeNp(page);
    const where = seen.map((t) => (t.match(/[^.\n]*\bbrowser\b[^.\n]*/i) || [''])[0]).filter(Boolean);
    if (inApp) check(!seen.some(hasBrowser), `${at}: no "browser" on the bar, the picker, the Sound panel, the Queue and Zones pages or Now playing${where.length ? ': ' + where.slice(0, 2).join(' | ') : ''}`);
    else check(seen.some(hasBrowser), `${at}: the web UI still says browser`);
    check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
    await context.close();
  }
  // app.js's own text, a guard against the common slip (not a parser; a contrived line, such as a
  // phrase split by a block comment or quotes mixed around a ` // `, can get past it): every occurrence of the
  // phrases "this browser", "the browser", "in a browser", or a quoted word starting "Browser", must be
  // on a helper's line, on a comment line, or be the else branch of an `appPlatform() ?` conditional
  // written on the same line as ` : '…'` (the pattern every guarded sentence uses). Anything else,
  // such as a new toast saying "this browser", fails here. Sentences about real browsers ("your
  // browser", "other browsers", "every browser of yours") are not guarded words.
  const srcText = require('./ui-src').appJs(path.join(REPO, 'crates/pm-web/static')).toString('utf8');
  const lines = srcText.split('\n');
  const HELPER = /const (hereName|hereIn|hereOnly|playedBy|decodedBy|decodeNote|wordHere|isHereLabel) =/;
  const PHRASES = [/\b(this|the|in a)(\s|&nbsp;|\u00a0)browser\b/gi, /['"`>\s·]Browser\b/g];
  const bad = [];
  let inBlock = false; // the file's head comment runs over several lines without a leading *
  lines.forEach((l, i) => {
    const was = inBlock; if (/^\s*\/\*/.test(l) && !/\*\//.test(l)) inBlock = true; if (/\*\//.test(l)) inBlock = false;
    if (was || HELPER.test(l) || /^\s*(\/\/|\*|\/\*)/.test(l)) return;
    // A trailing comment: ` // ` with an even number of quotes before it (so not inside a literal)
    const cm = l.match(/\s\/\/ /); const code = cm && ((l.slice(0, cm.index).match(/['"`]/g) || []).length % 2 === 0) ? l.slice(0, cm.index) : l;
    for (const m of PHRASES.flatMap((re) => [...code.matchAll(re)])) {
      const before = code.slice(0, m.index);
      // The else branch: `appPlatform() ? '…' : '<here>` on this line, the phrase inside that literal
      // (a simple one: nothing negates or joins the condition, and no nested `?` before the ` : `)
      const q = before.lastIndexOf('appPlatform() ?');
      const simple = q >= 0 && /(^|[(\[{,:]\s*|(?:^|[^=!<>])=\s*|(?:^|[^?])\?\s*|\$\{\s*|\breturn\s+|=>\s*)$/.test(before.slice(0, q)) && !/\?/.test(before.slice(q + 15).replace(/\s:\s['"`][^'"`]{0,80}$/, ''));
      const elseBranch = simple && /\s:\s['"`][^'"`]{0,80}$/.test(before.slice(q));
      if (!elseBranch) bad.push(`${i + 1}: …${code.slice(Math.max(0, m.index - 30), m.index + 24).trim()}…`);
    }
  });
  check(!bad.length, `app.js: every "this browser" the page can show goes through the helpers${bad.length ? ': ' + bad.slice(0, 5).join(' | ') : ''}`);
  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
