// Someone's shared collection that its owner deleted or made private again (an old link or
// bookmark: the node answers 404) showed the node's raw words ("no shared playlist with that id
// (it may be private again)") as an alert with a Try again that could never bring it back. Now it
// says "This collection isn't shared any more." with Back to Collections and no Try again. A
// homeserver that doesn't answer keeps its Try again, and one that turns into "gone" on Try again
// says so (the focus kept on the page). A link pasted into search that names such a collection
// opens the same page.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-shared-gone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/shared-gone-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const KEY = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const GONE = '0035WKVKQDHSP'; const DOWN_ID = '0035WKVKQDHSS';
const AT = (id) => `/shared/${KEY}/playlists/${id}`;
const RAW = 'no shared playlist with that id (it may be private again)';
const NOT_FOUND = { status: 404, body: { error: RAW } };
const DOWN = { status: 502, body: { error: 'their homeserver: the homeserver doesn’t answer' } };
const WORDS = 'This collection isn’t shared any more.';

// What the page shows after a failed read: its notice, whether it offers Try again, Back, the focus
const shown = (page) => page.evaluate(() => {
  const n = document.querySelector('#main .notice'); if (!n) return null;
  const b = document.querySelector('#main [data-back]');
  return { text: n.textContent.replace(/\s+/g, ' ').trim(), role: n.getAttribute('role'), retry: !!document.querySelector('#main [data-retry]'), back: b ? b.textContent.trim() : null };
});
const where = (page) => page.evaluate(() => location.pathname);

// [width, fixture options, name]
const SIZES = [[1280, {}, '1280'], [1024, {}, '1024'], [768, {}, '768'], [412, { mobile: true }, '412 phone']];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, opts, name] of SIZES) {
      // ---- deleted or private again: said in words, no Try again, Back to Collections ----
      for (const [who, role] of [['owner', 'owner'], ['listener', 'listener']]) {
        if (who === 'listener' && w !== 1280) continue;
        const what = `${name} ${who}`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, role, fixtures: { [AT(GONE)]: NOT_FOUND } });
        try {
          await fx.go(page, `/shared/${KEY}/${GONE}`);
          const n = await until(() => shown(page));
          check(!!n && n.text === WORDS, `${what}: says the collection isn't shared any more (${n ? JSON.stringify(n.text) : 'no notice'})`);
          check(!!n && n.role === 'status', `${what}: a calm status, not an alert (${n && n.role})`);
          check(!!n && !n.retry, `${what}: no Try again`);
          check(!!n && n.back === 'Collections', `${what}: Back is named Collections (${n && n.back})`);
          check(!/no shared playlist|private again/.test(await page.locator('#main').innerText()), `${what}: not the node's own words`);
          await sleep(300);
          const asked = state.hits.filter((h) => h.v === AT(GONE)).length;
          check(asked === 1, `${what}: asked the node once (${asked})`);
          const over = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
          check(over, `${what}: no sideways overflow`);
          await page.screenshot({ path: path.join(shots, `gone-${who}-${w}.png`) });
          await fx.cleanCopy(page);
          await page.click('#main [data-back]');
          const went = await until(() => page.evaluate(() => location.pathname === '/playlists'));
          check(!!went, `${what}: Back goes to Collections (${await where(page)})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- a homeserver that doesn't answer keeps Try again; Try again once it's gone says so ----
      {
        const what = `${name} their homeserver down`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: { [AT(DOWN_ID)]: DOWN } });
        try {
          await fx.go(page, `/shared/${KEY}/${DOWN_ID}`);
          const n = await until(() => shown(page));
          check(!!n && /doesn’t answer/.test(n.text) && n.retry, `${what}: says what went wrong, with Try again (${n ? JSON.stringify(n.text) : 'no notice'})`);
          check(!!n && n.role === 'alert', `${what}: still an alert (${n && n.role})`);
          state.fixtures[AT(DOWN_ID)] = NOT_FOUND;
          await page.focus('#main [data-retry]'); await page.keyboard.press('Enter');
          const g = await until(async () => { const s = await shown(page); return s && !s.retry ? s : null; });
          check(!!g && g.text === WORDS && g.back === 'Collections', `${what}: Try again, once it's gone, says so with Back (${g ? JSON.stringify(g) : 'no notice'})`);
          await sleep(200);
          // (Try again draws the page from the start: the focus stays on the page, retryPage)
          const inPage = await page.evaluate(() => { const a = document.activeElement; const m = document.querySelector('#main'); return !!a && (a === m || (m.contains(a) && a.matches('[data-back]'))); });
          check(inPage, `${what}: the focus that was on Try again stays on the page (${await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName))})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
    // ---- its link pasted into search opens the same page (desktop: the search box in the top bar) ----
    {
      const what = '1280 pasted link';
      const { page, context, state } = await fx.create(browser, 1280, { fixtures: { [AT(GONE)]: NOT_FOUND } });
      try {
        await fx.go(page, '/');
        await page.fill('#search', `pubky://${KEY}/pub/social/v1/posts/${GONE}`); await page.keyboard.press('Enter');
        const at = await until(async () => (await where(page)) === `/shared/${KEY}/${GONE}`);
        check(!!at, `${what}: opens the collection's page (at ${await where(page)})`);
        const n = await until(() => shown(page));
        check(!!n && n.text === WORDS && !n.retry, `${what}: which says it isn't shared any more (${n ? JSON.stringify(n.text) : 'no notice'})`);
        const searched = state.hits.filter((h) => h.v === '/search').length;
        check(searched === 0, `${what}: nothing is searched (${searched})`);
        check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
      } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
