// On a phone, Settings › Playback › Zones actions (DSP, Remove) and the DSP editor's Parametric EQ
// controls (Type, Hz, dB, Q labels and inputs, Add band, Remove band) are at least 44 px tap targets
// with clear labels and no horizontal overflow, while keeping desktop compact.
// Real candidate assets, isolated responses: node tools/ui-phone-dsp-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-dsp-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const zones = [
  { id: 'linn', name: 'Living Room Linn', output: 'upnp:linn', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 25, muted: false }, now_playing: null },
  { id: 'group:all', name: 'Everywhere', output: 'group:all', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: null, now_playing: null },
];
const dspCfg = {
  headroom_db: -3, volume_db: null, max_volume_db: -10, loudness: 'track', dsd_mode: 'to_pcm',
  dither: true, resample: false, crossfeed: { enabled: true, level_db: -6, cutoff_hz: 700, delay_us: 300 },
  eq: [
    { kind: 'peaking', freq_hz: 120, gain_db: -2.5, q: 1.4, enabled: true },
    { kind: 'high_shelf', freq_hz: 8000, gain_db: 1.5, q: 0.7, enabled: false },
  ],
};
const fixtures = {
  '/zones': { body: zones },
  '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { max_pcm_bits: 24, pcm_rates: [44100, 48000, 96000], dsd: true } }] },
  '/zones/linn/dsp': { body: dspCfg },
};

async function openDsp(browser, width, opts = {}) {
  const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, touch: !!opts.touch, fixtures });
  if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
  await context.routeWebSocket(/\/v1\/events/, (ws) => {
    ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
  });
  await fx.go(page, '/settings/playback');
  if (opts.height) await page.setViewportSize({ width, height: opts.height });
  if (opts.zoom) await page.addStyleTag({ content: `html { text-size-adjust: ${opts.zoom}% !important; -webkit-text-size-adjust: ${opts.zoom}% !important; }` });
  await page.waitForSelector('[data-dsp="linn"]');
  return { context, page, state };
}

(async () => {
  const browser = await chromium.launch();
  const zoomed = await chromium.launch({ args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'] });
  try {
    for (const [w, h, android, zoom] of [[320, 568, false, 0], [360, 640, true, 0], [412, 780, false, 0], [360, 640, false, 170]]) {
      const at = `${w}×${h}${android ? ' Android' : ''}${zoom ? ` ${zoom}%` : ''}`;
      const { context, page, state } = await openDsp(zoom ? zoomed : browser, w, { touch: true, android, height: h, zoom });
      const zoneBtns = await page.evaluate(() => [...document.querySelectorAll('[data-dsp], [data-zone-del]')].map((e) => {
        const b = e.getBoundingClientRect();
        return { text: e.textContent.trim(), w: b.width, h: b.height };
      }));
      check(zoneBtns.length === 3 && zoneBtns.every((b) => b.w >= 44 && b.h >= 44), `${at} Zones row buttons >= 44 px (${zoneBtns.map((b) => `${b.text}:${b.w.toFixed(1)}×${b.h.toFixed(1)}`).join(', ')})`);

      await page.locator('[data-dsp="linn"]').click();
      await page.waitForSelector('#dspbox .card.dsp');
      await page.locator('#eq').scrollIntoViewIfNeeded();
      if (!zoom) await page.screenshot({ path: path.join(SHOTS, `after-dsp-eq-${w}x${h}.png`) });

      const m = await page.evaluate(() => {
        const card = document.querySelector('#dspbox .card.dsp');
        const cb = card.getBoundingClientRect();
        const eqRows = [...card.querySelectorAll('.eq-row')];
        const eqLabels = eqRows.map((r) => [...r.querySelectorAll('label > span')].map((s) => s.textContent.trim()).join(','));
        const delBtns = [...card.querySelectorAll('.eq-del')].map((e) => {
          const b = e.getBoundingClientRect();
          const at = document.elementFromPoint(b.left + 2, b.top + 2);
          return { w: b.width, h: b.height, aria: e.getAttribute('aria-label') || '', hit: !!at && (at === e || e.contains(at)), inside: b.right <= cb.right + 0.5 };
        });
        const eqInputs = [...card.querySelectorAll('.eq-row :is(input.input, select.input)')].map((e) => {
          const b = e.getBoundingClientRect();
          return { cls: e.className, w: b.width, h: b.height, inside: b.right <= cb.right + 0.5 };
        });
        const eqGap = eqRows.length > 1 ? eqRows[1].getBoundingClientRect().top - eqRows[0].getBoundingClientRect().bottom : 0;
        const eqBorder = eqRows.length > 1 ? parseFloat(getComputedStyle(eqRows[1]).borderTopWidth) || 0 : 0;
        const eqAdd = document.querySelector('#eq-add').getBoundingClientRect();
        const checks = [...card.querySelectorAll('label.check')].map((e) => e.getBoundingClientRect().height);
        const actions = ['#d-save', '#d-reset', '#d-close'].map((q) => document.querySelector(q).getBoundingClientRect().height);
        const h3Fs = parseFloat(getComputedStyle(card.querySelector('h3')).fontSize);
        return {
          over: document.documentElement.scrollWidth - innerWidth,
          h3Fs,
          eqCount: eqRows.length,
          eqLabels,
          delBtns,
          eqInputs,
          eqGap,
          eqBorder,
          eqAdd: { w: eqAdd.width, h: eqAdd.height },
          checks,
          actions,
        };
      });
      if (zoom) check(m.h3Fs > 24, `${at}: text-size-adjust actually scaled font size (h3 ${m.h3Fs.toFixed(1)} px)`);
      check(m.over <= 0, `${at}: no horizontal overflow (${m.over})`);
      check(m.eqCount === 2 && m.eqLabels.every((l) => l === 'Type,Hz,dB,Q'), `${at}: every EQ row labels Type, Hz, dB, Q (${m.eqLabels.join(' | ')})`);
      check(m.eqGap >= 12 && m.eqBorder > 0, `${at}: consecutive EQ bands separated by gap and top border (gap ${m.eqGap.toFixed(1)}, border ${m.eqBorder})`);
      check(m.delBtns.every((d) => d.w >= 44 && d.h >= 44 && d.aria === 'Remove band' && d.hit && d.inside), `${at}: EQ Remove band buttons >= 44×44, labelled, and reachable (${JSON.stringify(m.delBtns)})`);
      check(m.eqInputs.every((i) => i.h >= 44 && i.inside), `${at}: EQ fields >= 44 px and inside card (${m.eqInputs.map((i) => `${i.h.toFixed(1)}`).join(',')})`);
      check(m.eqAdd.w >= 44 && m.eqAdd.h >= 44, `${at}: Add band >= 44 px (${m.eqAdd.w.toFixed(1)}×${m.eqAdd.h.toFixed(1)})`);
      check(m.checks.every((h) => h >= 44) && m.actions.every((h) => h >= 44), `${at}: checkboxes and Save/Reset/Close >= 44 px`);

      await page.locator('#eq-add').tap();
      await page.waitForFunction(() => document.querySelectorAll('#eq .eq-row').length === 3);
      await page.locator('#eq .eq-row:last-child .eq-del').tap();
      await page.waitForFunction(() => document.querySelectorAll('#eq .eq-row').length === 2);
      check(true, `${at}: Add band and Remove band work on tap`);
      if (!zoom && w === 360) {
        await fx.go(page, '/zones');
        await page.waitForSelector('[data-zone-del="group:all"]');
        const ug = await page.evaluate(() => {
          const e = document.querySelector('[data-zone-del="group:all"]');
          const b = e.getBoundingClientRect();
          const nxt = e.closest('.zc-controls')?.querySelector('[data-zt="next"]');
          const nb = nxt && nxt.getBoundingClientRect();
          const gapHit = nb ? document.elementFromPoint(nb.left + nb.width / 2, nb.bottom + 2) : null;
          return { w: b.width, h: b.height, nextClear: !gapHit || !e.contains(gapHit) };
        });
        check(ug.w >= 44 && ug.h >= 44 && ug.nextClear, `${at} Zones page: Ungroup >= 44 px and clear of Next reach (${ug.w.toFixed(1)}×${ug.h.toFixed(1)}, nextClear ${ug.nextClear})`);
      }
      check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // Layout › Phone on wide windows (900 px narrow container + 1280 px wide container): 44×44 Remove band fits inside card and stays clear of "on"
    for (const w of [900, 1280]) {
      const { context, page, state } = await openDsp(browser, w, { height: 900 });
      await page.evaluate(() => { localStorage.setItem('pm.layout', 'phone'); });
      await fx.go(page, '/settings/playback');
      await page.waitForSelector('[data-dsp="linn"]');
      await page.locator('[data-dsp="linn"]').click();
      await page.waitForSelector('#dspbox .card.dsp');
      await page.locator('#eq').scrollIntoViewIfNeeded();
      const wide = await page.evaluate(() => {
        const card = document.querySelector('#dspbox .card.dsp').getBoundingClientRect();
        const row = document.querySelector('#eq .eq-row');
        const chk = row.querySelector('label.check.small').getBoundingClientRect();
        const delEl = row.querySelector('.eq-del');
        const del = delEl.getBoundingClientRect();
        const at = document.elementFromPoint(del.left + del.width / 2, del.top + del.height / 2);
        return { shell: document.documentElement.dataset.shell, w: del.width, h: del.height, clear: del.left >= chk.right + 4, inside: del.right <= card.right + 0.5, hit: !!at && (at === delEl || delEl.contains(at)), over: document.documentElement.scrollWidth - innerWidth };
      });
      check(wide.shell === 'phone' && wide.w >= 44 && wide.h >= 44 && wide.clear && wide.inside && wide.hit && wide.over <= 0, `${w} Layout › Phone: 44×44 Remove band fits inside card, clickable, and clear of "on" (${JSON.stringify(wide)})`);
      check(!state.errors.length, `${w} Layout › Phone: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // Desktop (1280×900): keeps compact sizes (< 44 px) while keeping Type/Hz/dB/Q labels clean
    {
      const { context, page, state } = await openDsp(browser, 1280, { height: 900 });
      const d = await page.evaluate(async () => {
        const dspBtn = document.querySelector('[data-dsp="linn"]').getBoundingClientRect();
        document.querySelector('[data-dsp="linn"]').click();
        return dspBtn.height;
      });
      await page.waitForSelector('#dspbox .card.dsp');
      const m = await page.evaluate(() => {
        const add = document.querySelector('#eq-add').getBoundingClientRect();
        const del = document.querySelector('.eq-del').getBoundingClientRect();
        const row = document.querySelector('.eq-row');
        const labels = [...row.querySelectorAll('label > span')].map((s) => s.textContent.trim()).join(',');
        return { addH: add.height, delW: del.width, delH: del.height, labels, over: document.documentElement.scrollWidth - innerWidth };
      });
      check(d < 44 && m.addH < 44 && m.delW < 44 && m.delH < 44, `1280: desktop keeps compact button sizes (DSP ${d.toFixed(1)}, Add ${m.addH.toFixed(1)}, Del ${m.delW.toFixed(1)}×${m.delH.toFixed(1)})`);
      check(m.labels === 'Type,Hz,dB,Q' && m.over <= 0, `1280: EQ labels shown without overflow (${m.labels}, over ${m.over})`);
      check(!state.errors.length, `1280: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }
  } finally {
    await zoomed.close();
    await browser.close();
  }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
