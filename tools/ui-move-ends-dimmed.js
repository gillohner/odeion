// A list you put in order with ↑/↓ buttons: the first row's ↑ and the last row's ↓ can't move it
// (they are disabled). The queue drew them dimmed; Settings › Play from, Edit Home's rows and a
// collection's songs drew them as the ones that move, so a tap on them did nothing. At 360 and 412 px
// (also in the Android app) and 1280 px:
//   * in each of those lists, the first ↑ and the last ↓ are disabled and dimmed (opacity <= 0.4,
//     no pointer cursor); every other ↑/↓ is enabled and drawn whole (opacity 1);
//   * a dimmed one doesn't answer a hover or a press (no grey circle, no brighter icon, no press-in);
//   * an enabled ↑ still moves its row (Play from saves the new order);
//   * no sideways scroll, no page errors.
// A collection's ↑/↓ are hidden on a phone (its rows have ⋯ there), so they are checked where drawn.
// Real candidate assets, isolated responses: node tools/ui-move-ends-dimmed.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'move-ends-dimmed-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// The node's answer: every service it knows, in the person's order, with what each can do here
// (crates/pm-api/src/play_from.rs play_order)
const PLAY_ORDER = { order: ['library', 'tidal', 'qobuz', 'spotify', 'jamendo'], services: [
  { id: 'library', name: 'Your library', connected: true },
  { id: 'tidal', name: 'TIDAL', connected: true },
  { id: 'qobuz', name: 'Qobuz', connected: true },
  { id: 'spotify', name: 'Spotify', connected: true, note: 'plays on a Spotify Connect device' },
  { id: 'jamendo', name: 'Jamendo', connected: false, note: 'not connected' }] };

// The list's ↑/↓ buttons in order, with how each is drawn
const read = (page, up, down) => page.evaluate(([up, down]) => [...document.querySelectorAll(`[${up}], [${down}]`)].filter((b) => b.getClientRects().length).map((b) => {
  const cs = getComputedStyle(b);
  return { up: b.hasAttribute(up), off: b.disabled, op: Number(cs.opacity), cursor: cs.cursor };
}), [up, down]);

const judge = (at, what, bs) => {
  if (!bs.length) { check(false, `${at}: ${what} has ↑/↓ buttons`); return; }
  const ups = bs.filter((b) => b.up), downs = bs.filter((b) => !b.up);
  const ends = [ups[0], downs[downs.length - 1]];
  const rest = bs.filter((b) => !ends.includes(b));
  check(ends.every((b) => b && b.off), `${at}: ${what}: the first ↑ and the last ↓ are disabled (${ends.map((b) => b && b.off)})`);
  check(ends.every((b) => b && b.op <= 0.4 && b.cursor !== 'pointer'), `${at}: ${what}: and drawn dimmed, no pointer (opacity ${ends.map((b) => b && b.op)}, cursor ${ends.map((b) => b && b.cursor)})`);
  check(rest.length > 0 && rest.every((b) => !b.off && b.op === 1), `${at}: ${what}: the other ${rest.length} ↑/↓ are enabled and drawn whole (${[...new Set(rest.map((b) => `${b.off ? 'disabled' : 'enabled'} ${b.op}`))]})`);
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const at = `${w}${android ? ' android' : ''}`;
      const phone = w < 600;
      const open = async () => {
        const run = await fx.create(browser, w, { mobile: phone, fixtures: { '/play-order': { body: PLAY_ORDER } } });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        return run;
      };
      // ---- Settings › Play from ----
      {
        const { page, context, state } = await open();
        try {
          await fx.go(page, '/settings/playfrom');
          await page.waitForSelector('.porder-row', { timeout: 6000 }).catch(() => {});
          await page.waitForTimeout(300);
          judge(at, 'Play from', await read(page, 'data-oup', 'data-odown'));
          await page.locator('.porder').screenshot({ path: path.join(SHOTS, `playfrom-${at.replace(' ', '-')}.png`) });
          // TIDAL's ↑ (enabled) still puts it first
          await page.click('[data-oup="1"]');
          const puts = () => state.hits.filter((h) => h.v === '/play-order' && h.m === 'PUT').map((h) => JSON.parse(h.body || '{}').order);
          for (let i = 0; i < 40 && !puts().length; i++) await page.waitForTimeout(50);
          const put = puts();
          check(put.length === 1 && JSON.stringify(put[0]) === JSON.stringify(['tidal', 'library', 'qobuz', 'spotify', 'jamendo']), `${at}: Play from: TIDAL's ↑ saves TIDAL first (${JSON.stringify(put)})`);
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          check(over <= 0 && state.errors.length === 0, `${at}: Play from: no sideways scroll (${over}), no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      // ---- Home › Edit Home ----
      {
        const { page, context, state } = await open();
        try {
          await fx.go(page, '/');
          await page.waitForSelector('#hedit', { timeout: 6000 }).catch(() => {});
          await page.click('#hedit');
          await page.waitForSelector('#h-edit [data-hup]', { timeout: 6000 }).catch(() => {});
          judge(at, 'Edit Home', await read(page, 'data-hup', 'data-hdown'));
          await page.locator('#h-edit .list-row').first().screenshot({ path: path.join(SHOTS, `edit-home-${at.replace(' ', '-')}.png`) });
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          check(over <= 0 && state.errors.length === 0, `${at}: Edit Home: no sideways scroll (${over}), no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      // ---- a collection's songs (drawn on a computer) ----
      if (!phone) {
        const { page, context, state } = await open();
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsongs [data-pup]', { timeout: 6000 }).catch(() => {});
          await page.waitForTimeout(300);
          judge(at, 'a collection', await read(page, 'data-pup', 'data-pdown'));
          // With the mouse on it and pressed, a dimmed ↑ stays as it is drawn: no grey circle, no
          // brighter icon, no press-in, as if it could act
          const up = page.locator('#plsongs [data-pup]').first();
          const look = () => up.evaluate((b) => { const cs = getComputedStyle(b); return `${cs.backgroundColor} ${cs.color} ${cs.transform}`; });
          const still = await look();
          const box = await up.boundingBox();
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.waitForTimeout(250);
          const hover = await look();
          await page.mouse.down();
          await page.waitForTimeout(250);
          const pressed = await look();
          await page.mouse.up();
          check(hover === still && pressed === still, `${at}: a collection: the dimmed ↑ doesn't answer a hover or a press (${still} / ${hover} / ${pressed})`);
          await page.locator('#plsongs').screenshot({ path: path.join(SHOTS, `collection-${at}.png`) });
          check(state.errors.length === 0, `${at}: a collection: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
