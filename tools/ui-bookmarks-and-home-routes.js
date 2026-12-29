// Direct opens and reloads of /bookmarks and /home:
//   * /bookmarks routes to Bookmarks (/favourites) without a "No page at /bookmarks" toast;
//   * /home routes to Home (/) without a "No page at /home" toast;
//   * sw.js PAGES matches /bookmarks and /home (and rejects nested/trailing-slash paths).
// At 1280, 768, and 360 px.
//   node tools/ui-bookmarks-and-home-routes.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'bookmarks-home-routes-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let ok = 0;
let fail = 0;
const check = (cond, msg) => {
  if (cond) { ok++; console.log(`ok   ${msg}`); }
  else { fail++; console.log(`FAIL ${msg}`); }
};

(async () => {
  // Check sw.js PAGES regex directly against the active repo tree
  const sw = fs.readFileSync(path.join(ROOT, 'crates/pm-web/static/sw.js'), 'utf8');
  const pm = sw.match(/^const PAGES = \/(.+)\/;$/m);
  const pagesRe = pm ? new RegExp(pm[1]) : null;
  check(!!pagesRe && pagesRe.test('/bookmarks'), 'sw.js PAGES accepts /bookmarks');
  check(!!pagesRe && pagesRe.test('/home'), 'sw.js PAGES accepts /home');
  check(!!pagesRe && !pagesRe.test('/bookmarks/x') && !pagesRe.test('/bookmarks/'), 'sw.js PAGES rejects /bookmarks/x and /bookmarks/');
  check(!!pagesRe && !pagesRe.test('/home/x/y') && !pagesRe.test('/home/'), 'sw.js PAGES rejects /home/x/y and /home/');

  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [768, false], [360, true]]) {
      const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        tracks: [fx.track],
        fixtures: {
          '/favourites': { body: { uris: [], tracks: [fx.track], albums: [], artists: [], other: [] } },
          '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
        },
      });
      await page.addInitScript(() => {
        window.__seenToasts = [];
        const watch = () => {
          const el = document.querySelector('#toast');
          if (!el || el.__watched) return;
          el.__watched = true;
          const note = () => {
            const t = (el.textContent || '').trim();
            if (t) window.__seenToasts.push(t);
          };
          note();
          new MutationObserver(note).observe(el, { childList: true, subtree: true, characterData: true });
        };
        if (document.readyState !== 'loading') watch();
        document.addEventListener('DOMContentLoaded', watch);
      });
      try {
        // 1. Direct open of /bookmarks
        const bmHits0 = state.hits.length;
        await fx.go(page, '/bookmarks');
        await page.waitForFunction(() => {
          const h2 = document.querySelector('#main .page-head h2')?.textContent.trim() || '';
          return location.pathname === '/favourites' && h2.startsWith('Bookmarks') && !document.querySelector('#main .skeleton');
        }, null, { timeout: 5000 });
        await page.evaluate(() => new Promise((r) => queueMicrotask(() => setTimeout(r, 0))));
        const bmLoaded = state.hits.slice(bmHits0).some((h) => h.m === 'GET' && h.v === '/favourites');
        const bmState = await page.evaluate(() => ({
          heading: document.querySelector('#main .page-head h2')?.textContent.trim() || '',
          path: location.pathname,
          toasts: [...new Set([...(window.__seenToasts || []), ...[...document.querySelectorAll('.toast, #toast')].map((el) => el.textContent.trim()).filter(Boolean)])],
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        }));
        check(
          bmLoaded && bmState.heading.startsWith('Bookmarks') && bmState.path === '/favourites' && !bmState.toasts.some((t) => /No page at/i.test(t)) && !bmState.overflow,
          `${at}: /bookmarks opens Bookmarks cleanly (${JSON.stringify({ bmLoaded, ...bmState })})`,
        );
        await page.screenshot({ path: path.join(SHOTS, `bookmarks-${width}.png`) });

        // 2. Direct open of /home
        const homeHits0 = state.hits.length;
        await fx.go(page, '/home');
        await page.waitForFunction(() => {
          const h2 = document.querySelector('#main .page-head h2')?.textContent.trim() || '';
          return location.pathname === '/' && h2 === 'Home' && !document.querySelector('#main .skeleton');
        }, null, { timeout: 5000 });
        await page.evaluate(() => new Promise((r) => queueMicrotask(() => setTimeout(r, 0))));
        const homeLoaded = state.hits.slice(homeHits0).some((h) => h.m === 'GET' && h.v === '/library/home');
        const homeState = await page.evaluate(() => ({
          heading: document.querySelector('#main .page-head h2')?.textContent.trim() || '',
          path: location.pathname,
          toasts: [...new Set([...(window.__seenToasts || []), ...[...document.querySelectorAll('.toast, #toast')].map((el) => el.textContent.trim()).filter(Boolean)])],
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        }));
        check(
          homeLoaded && homeState.heading === 'Home' && homeState.path === '/' && !homeState.toasts.some((t) => /No page at/i.test(t)) && !homeState.overflow,
          `${at}: /home opens Home cleanly (${JSON.stringify({ homeLoaded, ...homeState })})`,
        );
        await page.screenshot({ path: path.join(SHOTS, `home-${width}.png`) });

        check(state.errors.length === 0, `${at}: no page errors (${JSON.stringify(state.errors)})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${ok} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
