// Play to › "Who sees what you play" and its three choices drew the same one-person icon
// (i-artist: Artists in the sidebar, the account button), so the row and Only you, People you
// follow and Everyone on this node looked alike and like a person's page. Now the row has the
// two-person icon (i-people, as People & access in Settings: other people), and each choice its
// own: Only you eye-off (nobody else sees), People you follow i-people, Everyone on this node eye.
// At 360 and 412 px in the Android app (Now playing › its zone line opens Play to), 360 in a
// phone browser and 1280 px (the zone button):
//   * the row's icon is i-people and the symbol draws;
//   * the three choices have three different icons, none of them i-artist, each one drawn;
//   * the chosen one (Only you) is still marked, and choosing People you follow sends it;
//   * no sideways scroll on the phone.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-zone-visible-icons.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/zone-visible-icons-shots');
fs.mkdirSync(shots, { recursive: true });

let ok = 0; let fail = 0;
const check = (cond, msg) => { if (cond) { ok++; console.log(`ok   ${msg}`); } else { fail++; console.log(`FAIL ${msg}`); } };

// An icon element's sprite symbol and whether it has something to draw
const iconOf = (el) => {
  const use = el && el.querySelector('svg.ic:not(.pop-check) use'); const href = use ? use.getAttribute('href') : null;
  const sym = href && document.querySelector(`symbol${href}`);
  return { href, drawn: !!(sym && sym.children.length) };
};

const SIZES = [[360, true], [412, true], [360, false], [1280, false]];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of SIZES) {
      const at = `${android ? 'android' : 'browser'}-${w}`;
      const phone = w < 600;
      const { page, context, state } = await fx.create(browser, w, phone ? { mobile: true } : {});
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      try {
        // The node's answer for who sees what you play: Only you, and a choice echoed back
        await page.route(/\/v1\/me\/presence$/, (r) => r.fulfill({ json: { visible: r.request().method() === 'PUT' ? JSON.parse(r.request().postData()).visible : 'hidden' } }));
        await fx.go(page, '/tracks');
        await page.waitForSelector('#tracklist .track');
        if (phone) { await page.locator('#np').tap(); await page.locator('#npzone').tap(); } else await page.click('#zonebtn');
        const row = page.locator('#zonepop:not([hidden]) #zpvisible');
        await row.waitFor();
        const r = await row.evaluate((e, f) => (0, eval)(`(${f})`)(e), iconOf.toString());
        check(r.href === '#i-people' && r.drawn, `${at}: "Who sees what you play" has the two-person icon (${r.href}, drawn ${r.drawn})`);
        await page.screenshot({ path: path.join(shots, `zone-pop-${at}.png`) });

        if (phone) await row.tap(); else await row.click();
        await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
        const menu = await page.evaluate((f) => {
          const get = (0, eval)(`(${f})`);
          const m = document.querySelector('.popover.menu:not([hidden])');
          return { title: (m.querySelector('.pop-title') || {}).textContent, items: [...m.querySelectorAll('.pop-item')].map((b) => ({ label: b.querySelector('span').firstChild.textContent.trim(), on: b.getAttribute('aria-checked') === 'true', mark: !!b.querySelector('svg.pop-check'), ...get(b) })), over: document.documentElement.scrollWidth - innerWidth };
        }, iconOf.toString());
        await page.screenshot({ path: path.join(shots, `visible-menu-${at}.png`) });
        const hrefs = menu.items.map((i) => i.href);
        check(menu.title === 'Who sees what you play' && menu.items.length === 3, `${at}: the menu has its heading and three choices (${menu.items.map((i) => i.label).join(', ')})`);
        check(new Set(hrefs).size === 3 && !hrefs.includes('#i-artist') && menu.items.every((i) => i.drawn), `${at}: each choice has its own drawn icon, not the one-person icon (${hrefs.join(', ')})`);
        const want = { 'Only you': '#i-eye-off', 'People you follow': '#i-people', 'Everyone on this node': '#i-eye' };
        check(menu.items.every((i) => want[i.label] === i.href), `${at}: Only you eye-off, People you follow two people, Everyone on this node eye`);
        check(menu.items.filter((i) => i.on).map((i) => i.label).join() === 'Only you' && menu.items.every((i) => i.mark === i.on), `${at}: Only you is still the chosen one, with the check mark beside its icon (and no other)`);
        if (phone) check(menu.over <= 0, `${at}: no sideways scroll (${menu.over})`);

        const sent = page.waitForRequest((q) => q.method() === 'PUT' && /\/v1\/me\/presence$/.test(q.url()), { timeout: 3000 }).catch(() => null);
        const pick = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'People you follow' });
        if (phone) await pick.tap(); else await pick.click();
        const q = await sent;
        check(!!q && /followed/.test(q.postData() || ''), `${at}: choosing People you follow still sends it (${q ? q.postData() : 'nothing sent'})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${ok} ok / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
