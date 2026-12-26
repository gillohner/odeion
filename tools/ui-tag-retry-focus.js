// Tag page (/tag/<labels>): Try again focus safety, blur-cleaned tabindex="-1",
// and solo/remove focus restoration without stealing focus when the user acts elsewhere.
//   node tools/ui-tag-retry-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || '/tmp/tag-retry-focus-shots');
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768]) {
      const at = `${width}px`;
      // 1. User interacts elsewhere (#search) while /home/tag Try again is in flight -> no focus steal;
      //    retry without acting -> cleans up tabindex="-1" on #tagbody after blur;
      //    solo chip -> focuses h2 temporarily and cleans up tabindex="-1" on blur.
      {
        let plan = { status: 502, body: { error: 'Pubky did not answer' } };
        let open = () => {}; const gate = () => new Promise((res) => { open = res; }); // (an answer waits until the test opens it)
        const { context, page, state } = await fx.create(browser, width);
        await page.route('**/v1/home/tag**', async (r) => {
          const p = { ...plan };
          if (p.hold) await p.hold;
          return r.fulfill({ status: p.status, contentType: 'application/json', body: JSON.stringify(p.body) });
        });
        try {
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('#tagbody [data-hretry]');
          plan = { status: 200, body: { tag: 'music,live', items: [{ kind: 'track', title: 'On music and live', artist: 'Sefa', uri: fx.SONG, id: 'lib-1', in_library: { id: 1 } }], tags: [['chill', 2]] }, hold: gate() };
          await page.focus('#tagbody [data-hretry]');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#tagbody .skeleton');
          await page.focus('#search');
          open();
          await page.waitForSelector('#tagbody [data-srow="0"]');
          const keptSearch = await page.evaluate(() => document.activeElement?.id === 'search');
          check(keptSearch, `${at} Try again while user moves to #search keeps focus on #search`);

          // Retry without acting elsewhere -> focuses #tagbody, and blurring removes tabindex="-1"
          plan = { status: 502, body: { error: 'Pubky down' } };
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('#tagbody [data-hretry]');
          plan = { status: 200, body: { tag: 'music,live', items: [{ kind: 'track', title: 'On music and live', artist: 'Sefa', uri: fx.SONG, id: 'lib-1', in_library: { id: 1 } }], tags: [] } };
          await page.focus('#tagbody [data-hretry]');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#tagbody [data-srow="0"]');
          const onBody = await page.evaluate(() => document.activeElement?.id === 'tagbody');
          check(onBody, `${at} Try again without acting focuses #tagbody on success`);
          await page.focus('#search');
          const bodyAttrAfterBlur = await page.evaluate(() => document.querySelector('#tagbody')?.getAttribute('tabindex'));
          check(bodyAttrAfterBlur === null, `${at} #tagbody tabindex="-1" is cleaned up on blur (${bodyAttrAfterBlur})`);

          // Solo chip -> focuses h2 temporarily and cleans up tabindex="-1" on blur
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('[data-tag-solo="music"]');
          await page.focus('[data-tag-solo="music"]');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => location.pathname === '/tag/music' && document.activeElement?.matches('.page-head h2'));
          await page.focus('#search');
          const h2AttrAfterBlur = await page.evaluate(() => document.querySelector('.page-head h2')?.getAttribute('tabindex'));
          check(h2AttrAfterBlur === null, `${at} solo chip heading tabindex="-1" is cleaned up on blur (${h2AttrAfterBlur})`);

          // Remove × chip -> moves focus to h2 temporarily and cleans up tabindex="-1" on blur
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('[data-tag-rm="live"]');
          await page.focus('[data-tag-rm="live"]');
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => location.pathname === '/tag/music' && document.activeElement?.matches('.page-head h2'));
          await page.focus('#search');
          const rmH2AttrAfterBlur = await page.evaluate(() => document.querySelector('.page-head h2')?.getAttribute('tabindex'));
          check(rmH2AttrAfterBlur === null, `${at} remove × heading tabindex="-1" is cleaned up on blur (${rmH2AttrAfterBlur})`);

          // Acting while picked-tag redraw is pending (with a transient layer open so popPending defers setView)
          // keeps focus dropped to document.body instead of stealing focus onto h2 or [data-tag-rm]
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('#tagbody [data-srow="0"]');
          await page.evaluate(() => {
            window.__old = document.querySelector('#tagbody [data-srow="0"]');
            history.pushState({ transient: true, layer: true }, '', location.pathname);
            const rm = document.querySelector('[data-tag-rm="live"]');
            rm.focus();
            rm.click();
            // Fire pointerdown and blur synchronously while popPending is still waiting
            document.querySelector('.sidebar .brand').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            rm.blur();
          });
          await page.waitForFunction(() => { const r = document.querySelector('#tagbody [data-srow="0"]'); return location.pathname === '/tag/music' && !!r && r !== window.__old; });
          const keptLost = await page.evaluate(() => !document.activeElement || document.activeElement === document.body);
          check(keptLost, `${at} acting on non-focusable area during picked-tag redraw does not steal focus onto h2`);

          // Acting on a non-focusable area AFTER the deferred page begins (once popPending finishes and
          // navigate() has aborted the old navCtl, before drawn.then runs) also keeps focus off h2
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('#tagbody [data-srow="0"]');
          await page.evaluate(() => {
            window.__old = document.querySelector('#tagbody [data-srow="0"]');
            const main = document.querySelector('#main');
            const mo = new MutationObserver(() => {
              if (location.pathname === '/tag/music') {
                mo.disconnect();
                document.querySelector('.sidebar .brand').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
              }
            });
            mo.observe(main, { childList: true });
            history.pushState({ transient: true, layer: true }, '', location.pathname);
            const rm = document.querySelector('[data-tag-rm="live"]');
            rm.focus();
            rm.click();
            rm.blur();
          });
          await page.waitForFunction(() => { const r = document.querySelector('#tagbody [data-srow="0"]'); return location.pathname === '/tag/music' && !!r && r !== window.__old; });
          const keptDeferredLost = await page.evaluate(() => !document.activeElement || document.activeElement === document.body);
          check(keptDeferredLost, `${at} acting on non-focusable area after deferred tag redraw begins keeps focus off h2`);

          // Non-deferred (normal) tag removal while user clicks a non-focusable area during redraw
          // also keeps focus off h2
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('#tagbody [data-srow="0"]');
          await page.evaluate(() => {
            window.__old = document.querySelector('#tagbody [data-srow="0"]');
            const main = document.querySelector('#main');
            const mo = new MutationObserver(() => {
              if (location.pathname === '/tag/music') {
                mo.disconnect();
                document.querySelector('.sidebar .brand').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
              }
            });
            mo.observe(main, { childList: true });
            const rm = document.querySelector('[data-tag-rm="live"]');
            rm.focus();
            rm.click();
            rm.blur();
          });
          await page.waitForFunction(() => { const r = document.querySelector('#tagbody [data-srow="0"]'); return location.pathname === '/tag/music' && !!r && r !== window.__old; });
          const keptNormalLost = await page.evaluate(() => !document.activeElement || document.activeElement === document.body);
          check(keptNormalLost, `${at} acting on non-focusable area during normal tag redraw keeps focus off h2`);

          // Home section Try again: cleans up tabindex="-1" on #hsfull after blur
          let hsCalls = 0;
          await page.route('**/v1/discover/explore/trending-songs**', async (r) => {
            hsCalls++;
            if (hsCalls === 1) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Pubky down' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ section: 'trending-songs', items: [{ kind: 'track', title: 'Song One', artist: 'Sefa', uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111188' }], tags: [] }) });
          });
          await fx.go(page, '/home/trending-songs');
          await page.waitForSelector('#hsfull [data-hretry]');
          await page.focus('#hsfull [data-hretry]');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#hsfull [data-srow="0"]');
          const onHs = await page.evaluate(() => document.activeElement?.id === 'hsfull');
          check(onHs, `${at} home-section Try again focuses #hsfull on success`);
          await page.focus('#search');
          const hsAttrAfterBlur = await page.evaluate(() => document.querySelector('#hsfull')?.getAttribute('tabindex'));
          check(hsAttrAfterBlur === null, `${at} #hsfull tabindex="-1" is cleaned up on blur (${hsAttrAfterBlur})`);

          // Home (/) library Try again: does not steal focus if user clicks elsewhere while loading,
          // and cleans up tabindex="-1" on blur when retried without acting
          let homeLibCalls = 0; let libHold = null;
          await page.route('**/v1/library/home**', async (r) => {
            homeLibCalls++;
            if (homeLibCalls === 1 || homeLibCalls === 3) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Library down' }) });
            if (libHold) await libHold;
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ recently_played: [{ id: 7, title: 'Journey', artists: [{ id: 11, name: 'Sefa' }] }], recently_added: [], forgotten: [] }) });
          });
          await fx.go(page, '/');
          await page.waitForSelector('#h-played [data-hretry]');
          libHold = gate();
          await page.focus('#h-played [data-hretry]');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#h-played .skeleton');
          await page.click('.sidebar .brand');
          open(); libHold = null;
          await page.waitForSelector('#h-played .tile');
          const keptHomeLost = await page.evaluate(() => !document.activeElement || document.activeElement === document.body);
          check(keptHomeLost, `${at} Home Try again while user clicks elsewhere keeps focus off #h-played`);

          await fx.go(page, '/');
          await page.waitForSelector('#h-played [data-hretry]');
          await page.focus('#h-played [data-hretry]');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#h-played .tile');
          const onHomePlayed = await page.evaluate(() => document.activeElement?.id === 'h-played');
          check(onHomePlayed, `${at} Home Try again without acting focuses #h-played`);
          await page.focus('#search');
          const homeAttrAfterBlur = await page.evaluate(() => document.querySelector('#h-played')?.getAttribute('tabindex'));
          check(homeAttrAfterBlur === null, `${at} #h-played tabindex="-1" is cleaned up on blur (${homeAttrAfterBlur})`);

          await page.screenshot({ path: path.join(SHOTS, `tag-retry-${width}.png`) });
          await fx.cleanCopy(page);
          check(!state.errors.length, `${at} no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
