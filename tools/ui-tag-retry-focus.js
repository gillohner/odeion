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
    for (const cfg of [
      { width: 1280, mobile: false },
      { width: 768, mobile: false },
      { width: 360, mobile: true, android: true },
    ]) {
      const { width, mobile, android } = cfg;
      const at = `${width}px${android ? '-android' : ''}`;
      // 1. User interacts elsewhere (#search) while /home/tag Try again is in flight -> no focus steal;
      //    retry without acting -> cleans up tabindex="-1" on #tagbody after blur;
      //    solo chip -> focuses h2 temporarily and cleans up tabindex="-1" on blur.
      //    Also verify pressing Try again on /tag and /home-section does not leak document pointerdown/keydown listeners.
      {
        let plan = { status: 502, body: { error: 'Pubky did not answer' } };
        let open = () => {}; const gate = () => new Promise((res) => { open = res; }); // (an answer waits until the test opens it)
        const { context, page, state } = await fx.create(browser, width, { mobile });
        if (android) {
          await page.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        }
        await page.addInitScript(() => {
          let nextId = 1;
          const live = new Map();
          const origAdd = EventTarget.prototype.addEventListener;
          const origRem = EventTarget.prototype.removeEventListener;
          EventTarget.prototype.addEventListener = function (type, fn, opts) {
            if (this === document && (type === 'pointerdown' || type === 'keydown')) {
              const id = nextId++;
              const entry = { type, fn, capture: typeof opts === 'boolean' ? opts : !!(opts && opts.capture) };
              live.set(id, entry);
              if (opts && typeof opts === 'object' && opts.signal) {
                opts.signal.addEventListener('abort', () => live.delete(id), { once: true });
              }
            }
            return origAdd.call(this, type, fn, opts);
          };
          EventTarget.prototype.removeEventListener = function (type, fn, opts) {
            if (this === document && (type === 'pointerdown' || type === 'keydown')) {
              const cap = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
              for (const [id, e] of live) {
                if (e.type === type && e.fn === fn && e.capture === cap) { live.delete(id); break; }
              }
            }
            return origRem.call(this, type, fn, opts);
          };
          window.__docActListeners = () => live.size;
        });
        if (mobile) await page.setViewportSize({ width, height: 640 });
        await page.route('**/v1/home/tag**', async (r) => {
          const p = { ...plan };
          if (p.hold) await p.hold;
          return r.fulfill({ status: p.status, contentType: 'application/json', body: JSON.stringify(p.body) });
        });
        try {
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('#tagbody [data-hretry]');
          await fx.cleanCopy(page);
          if (mobile) {
            const btnH = await page.locator('#tagbody [data-hretry]').evaluate((el) => Math.round(el.getBoundingClientRect().height));
            check(btnH >= 44, `${at} /tag Try again is >= 44 px tall (${btnH})`);
          }
          plan = { status: 200, body: { tag: 'music,live', items: [{ kind: 'track', title: 'On music and live', artist: 'Sefa', uri: fx.SONG, id: 'lib-1', in_library: { id: 1 } }], tags: [['chill', 2]] }, hold: gate() };
          await page.focus('#tagbody [data-hretry]');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#tagbody .skeleton');
          await page.focus('#search');
          open();
          await page.waitForSelector('#tagbody [data-srow="0"]');
          const keptSearch = await page.evaluate(() => document.activeElement?.id === 'search');
          check(keptSearch, `${at} Try again while user moves to #search keeps focus on #search`);

          // Retry without acting elsewhere -> focuses #tagbody, cleans up tabindex="-1" on blur, and leaks 0 document listeners
          plan = { status: 502, body: { error: 'Pubky down' } };
          await fx.go(page, '/tag/music,live');
          await page.waitForSelector('#tagbody [data-hretry]');
          plan = { status: 200, body: { tag: 'music,live', items: [{ kind: 'track', title: 'On music and live', artist: 'Sefa', uri: fx.SONG, id: 'lib-1', in_library: { id: 1 } }], tags: [] } };
          await page.focus('#tagbody [data-hretry]');
          const tagListenersBefore = await page.evaluate(() => window.__docActListeners());
          await page.keyboard.press('Enter');
          await page.waitForSelector('#tagbody [data-srow="0"]');
          await fx.cleanCopy(page);
          const tagListenersAfter = await page.evaluate(() => window.__docActListeners());
          check(tagListenersAfter <= tagListenersBefore, `${at} /tag Try again does not leak document listeners (${tagListenersBefore} -> ${tagListenersAfter})`);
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
            document.querySelector('.topbar').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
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
                document.querySelector('.topbar').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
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
                document.querySelector('.topbar').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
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

          // Home section Try again: cleans up tabindex="-1" on #hsfull after blur and leaks 0 document listeners
          let hsCalls = 0;
          await page.route('**/v1/discover/explore/trending-songs**', async (r) => {
            hsCalls++;
            if (hsCalls === 1) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Pubky down' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ section: 'trending-songs', items: [{ kind: 'track', title: 'Song One', artist: 'Sefa', uri: 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111188' }], tags: [] }) });
          });
          await fx.go(page, '/home/trending-songs');
          await page.waitForSelector('#hsfull [data-hretry]');
          await page.focus('#hsfull [data-hretry]');
          const hsListenersBefore = await page.evaluate(() => window.__docActListeners());
          await page.keyboard.press('Enter');
          await page.waitForSelector('#hsfull [data-srow="0"]');
          const hsListenersAfter = await page.evaluate(() => window.__docActListeners());
          check(hsListenersAfter <= hsListenersBefore, `${at} home-section Try again does not leak document listeners (${hsListenersBefore} -> ${hsListenersAfter})`);
          const onHs = await page.evaluate(() => document.activeElement?.id === 'hsfull');
          check(onHs, `${at} home-section Try again focuses #hsfull on success`);
          await page.focus('#search');
          const hsAttrAfterBlur = await page.evaluate(() => document.querySelector('#hsfull')?.getAttribute('tabindex'));
          check(hsAttrAfterBlur === null, `${at} #hsfull tabindex="-1" is cleaned up on blur (${hsAttrAfterBlur})`);

          // Home (/) library Try again: skip desktop-only Home retry on mobile (phone Home renders Discover rows)
          if (!mobile) {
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
          }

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
