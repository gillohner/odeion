// A song, album or artist page for a library item the node doesn't have any more (a rescan removed
// or merged it, an old link or bookmark, the page open while it went) showed the node's raw words
// ("no album 99", "no track 99") with a Try again that could never bring it back, and a song's Back
// was named "Albums". Now it says "This album isn't in the library any more." with no Try again, and
// Back is named for the kind (Songs, Albums, Artists) and goes there. A read that failed for another
// reason keeps its Try again, and one that turns into "gone" on Try again says so.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-item-gone.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/item-gone-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };
const DOWN = { status: 500, body: { error: 'the node is busy' } };

// What the page shows after a failed read: its notice, whether it offers Try again, and Back
const shown = (page) => page.evaluate(() => {
  const n = document.querySelector('#main .notice'); if (!n) return null;
  const b = document.querySelector('#main [data-back]');
  return { text: n.textContent.replace(/\s+/g, ' ').trim(), role: n.getAttribute('role'), retry: !!document.querySelector('#main [data-retry]'), back: b ? b.textContent.trim() : null };
});

// [width, fixture options, name]
const SIZES = [[1280, {}, '1280'], [768, {}, '768'], [412, { mobile: true }, '412 phone']];
// [kind, the page's address, Back's name, where Back goes]
const KINDS = [['song', 'Songs', '/tracks'], ['album', 'Albums', '/albums'], ['artist', 'Artists', '/artists']];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, opts, name] of SIZES) {
      // ---- an item the node doesn't have: said in words, no Try again, Back named for the kind ----
      for (const [kind, label, list] of KINDS) {
        const what = `${name} ${kind}`;
        const { page, context, state } = await fx.create(browser, w, opts);
        try {
          await fx.go(page, `/${kind}/lib-99`);
          const n = await until(() => shown(page));
          check(!!n && n.text === `This ${kind} isn’t in the library any more.`, `${what}: says the ${kind} isn't in the library any more (${n ? JSON.stringify(n.text) : 'no notice'})`);
          check(!!n && !/no (track|album|artist) \d/.test(n.text), `${what}: not the node's raw words`);
          check(!!n && !n.retry, `${what}: no Try again (asking again can't bring it back)`);
          check(!!n && n.role === 'status', `${what}: told calmly, as a status (${n && n.role})`);
          check(!!n && n.back === label, `${what}: Back is named ${label} (${n && n.back})`);
          await sleep(300);
          const asked = state.hits.filter((h) => h.v === `/item/${kind}/lib-99`).length;
          check(asked === 1, `${what}: asked the node once (${asked})`);
          if (kind === 'album' || w === 1280) await page.screenshot({ path: path.join(shots, `${kind}-gone-${w}.png`) });
          await fx.cleanCopy(page);
          await page.click('#main [data-back]');
          const went = await until(() => page.evaluate((p) => location.pathname === p, list));
          check(!!went, `${what}: Back goes to ${list} (${await page.evaluate(() => location.pathname)})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- another failure keeps Try again; Try again on an item gone meanwhile says it's gone ----
      {
        const what = `${name} album, the node busy`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: { '/item/album/lib-7': DOWN } });
        try {
          await fx.go(page, '/album/lib-7');
          const n = await until(() => shown(page));
          check(!!n && /the node is busy/.test(n.text) && n.retry, `${what}: says what went wrong, with Try again (${n ? JSON.stringify(n.text) : 'no notice'})`);
          state.fixtures['/item/album/lib-7'] = { status: 404, body: { error: 'no album 7' } };
          await page.click('#main [data-retry]');
          const g = await until(async () => { const s = await shown(page); return s && !s.retry ? s : null; });
          check(!!g && g.text === 'This album isn’t in the library any more.', `${what}: Try again, once it's gone, says so (${g ? JSON.stringify(g.text) : 'no notice'})`);
          // a page that isn't a library one keeps the node's words and Try again (a service's answer)
          state.fixtures['/item/album/tidal-5'] = { status: 404, body: { error: 'no album 5 on this source' } };
          await fx.go(page, '/album/tidal-5');
          const s = await until(() => page.evaluate(() => location.pathname === '/album/tidal-5' && document.querySelector('#main .notice') && !!document.querySelector('#main [data-retry]')));
          check(!!s, `${what}: a service's page keeps Try again`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
