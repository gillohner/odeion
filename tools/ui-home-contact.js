// Home without the node's email or website: every Pubky row (Trending, From people you follow,
// Tags, Concerts, New on Pubky…) has nothing to show and is dropped, leaving "Get started says how".
// With Get started hidden or done, nothing on Home said why the rows were missing or where to fix
// it (a dead end). Now one line takes their place, once, with Add it (Settings › Discover with the
// field ready to type, 1 click). While Get started shows its own contact step, no line.
// Real UI in Chromium against fixtures (no node), at 1280, 1024, 768 and 360 px.
//   node tools/ui-home-contact.js [repo] [screenshot directory]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'home-contact-shots'));
fs.mkdirSync(shots, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const PUBKY = ['trending-songs', 'trending-albums', 'trending-artists', 'following', 'new-collections', 'tags', 'similar-people', 'concerts', 'podcasts', 'new'];
const needs = (name) => ({ section: name, items: [], tags: [], needs: 'contact', note: 'Set the upstream contact in Settings to see what Pubky knows.' });
const steps = (contact) => ({ show: true, hidden: false, steps: [{ id: 'play', done: !!contact, optional: false }, ...(contact ? [{ id: 'contact', done: false, optional: false }] : [])] });
const hidden = { show: false, hidden: true, steps: [{ id: 'play', done: false, optional: false }, { id: 'contact', done: false, optional: false }] };
const fixtures = (fsAnswer) => ({
  '/me/first-steps': { body: fsAnswer },
  '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
  '/listenbrainz': { body: { connected: false } },
  '/library/folders/suggest': { body: [] },
  ...Object.fromEntries(PUBKY.map((n) => [`/discover/explore/${n}`, { body: needs(n) }])),
});
// Discover has drawn: no Pubky row is left waiting
const settled = (page) => page.waitForFunction((names) => document.getElementById('sexplore') && names.every((n) => { const s = document.getElementById('ex-' + n); return !s || !s.querySelector('.skeleton'); }), PUBKY);
const note = (page) => page.evaluate((names) => {
  const all = [...document.querySelectorAll('#ex-needcontact')].filter((x) => x.getClientRects().length);
  const n = all[0];
  const order = [...document.querySelectorAll('#sexplore section[id^="ex-"]')].map((s) => s.id);
  return {
    count: all.length,
    text: n ? n.textContent.trim() : '',
    buttons: n ? [...n.querySelectorAll('button')].map((b) => b.textContent.trim()) : [],
    pubkyLeft: names.filter((x) => document.getElementById('ex-' + x)).length,
    at: n ? order.indexOf('ex-needcontact') : -1,
    order,
  };
}, PUBKY);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360]) {
      // Discover without contact: one line in the Pubky rows' place, with Add it
      {
        const T = `${width} owner, Discover without contact:`;
        const { page, context, state } = await fx.create(browser, width, { fixtures: fixtures(hidden) });
        try {
          await fx.go(page, '/search');
          await settled(page);
          await page.waitForTimeout(300);
          const n = await note(page);
          await page.screenshot({ path: path.join(shots, `owner-hidden-${width}.png`), fullPage: true });
          check(n.pubkyLeft === 0, `${T} the empty Pubky rows are gone (${n.pubkyLeft} left)`);
          check(n.count === 1, `${T} one line says why (${n.count})`);
          check(/email or website/.test(n.text) && /Pubky/.test(n.text), `${T} it says Pubky needs an email or website ("${n.text}")`);
          check(n.buttons.length === 1 && n.buttons[0] === 'Add it', `${T} its one button is Add it (${JSON.stringify(n.buttons)})`);
          check(n.at === 0, `${T} it sits in the Pubky rows' place (${n.order.join(' ')})`);
          if (n.count === 1) {
            const b = page.locator('#ex-needcontact button');
            const box = await b.boundingBox();
            check(box && box.height >= (width < 600 ? 40 : 28), `${T} Add it is a full-size button (${box && box.height})`);
            if (width < 600) {
              const wrap = await page.evaluate(() => {
                const card = document.querySelector('#ex-needcontact .card');
                const btn = card && card.querySelector('button');
                if (!card || !btn) return null;
                const rects = [...card.childNodes]
                  .filter((x) => x.nodeType === 3 && x.textContent.trim())
                  .flatMap((t) => { const r = document.createRange(); r.selectNodeContents(t); return [...r.getClientRects()]; })
                  .filter((r) => r.width > 1 && r.height > 1);
                if (!rects.length) return null;
                const lines = [];
                for (const r of rects) {
                  const prev = lines[lines.length - 1];
                  if (prev && Math.abs(r.top - prev.top) < 4) {
                    prev.top = Math.min(prev.top, r.top);
                    prev.bottom = Math.max(prev.bottom, r.bottom);
                  } else lines.push({ top: r.top, bottom: r.bottom });
                }
                const maxLineGap = lines.slice(1).reduce((m, l, i) => Math.max(m, Math.round(l.top - lines[i].bottom)), 0);
                const br = btn.getBoundingClientRect();
                const last = lines[lines.length - 1];
                return { lineCount: lines.length, maxLineGap, btnGap: Math.round(br.top - last.bottom) };
              });
              check(!!(wrap && wrap.lineCount >= 2 && wrap.maxLineGap <= 6 && wrap.btnGap >= 8), `${T} wrapped text keeps even line spacing and Add it sits below (${JSON.stringify(wrap)})`);
            }
            await b.click();
            const ok = await page.waitForFunction(() => location.pathname === '/settings/discover' && document.activeElement && document.activeElement.id === 'contact').then(() => true, () => false);
            check(ok, `${T} Add it opens Settings › Discover with the field ready to type (1 click)`);
          }
          await fx.cleanCopy(page).then(() => check(true, `${T} clean copy, no overflow`), (e) => check(false, `${T} ${e.message.split('\n')[0]}`));
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Home, Get started showing its contact step: no Pubky needcontact line on Home
      {
        const T = `${width} owner, Home Get started shows the step:`;
        const { page, context, state } = await fx.create(browser, width, { fixtures: fixtures(steps(true)) });
        try {
          await fx.go(page, '/');
          await page.waitForSelector('#h-setup [data-step="contact"]');
          await page.waitForTimeout(200);
          check(await page.locator('#h-needcontact, #ex-needcontact').count() === 0, `${T} no contact line on Home while Get started shows the contact step`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // Discover drawn again while the Pubky rows are on their way (Edit Discover): one line cleanly
      {
        const T = `${width} owner, Discover drawn again mid-load:`;
        const { page, context, state } = await fx.create(browser, width, { fixtures: fixtures(hidden), delay: (v) => (PUBKY.some((n) => v === `/discover/explore/${n}`) ? 500 : 0) });
        try {
          await fx.go(page, '/search');
          await page.waitForSelector('#dedit');
          await page.click('#dedit');
          await page.waitForSelector('#ex-edit');
          await settled(page);
          await page.waitForTimeout(800);
          const n = await note(page);
          check(n.count === 1 && n.pubkyLeft === 0, `${T} one line, no empty rows (${n.count}, ${n.pubkyLeft})`);
          check(state.errors.length === 0, `${T} no page errors ${state.errors.join(' | ')}`);
        } finally { await context.close(); }
      }
      // With a contact the non-empty rows draw as before and there is no line
      {
        const T = `${width} with a contact:`;
        const ok = { ...fixtures(hidden), ...Object.fromEntries(PUBKY.map((n) => [`/discover/explore/${n}`, { body: n === 'tags' ? { section: n, items: [], tags: [['dub', 5]] } : { section: n, items: [{ kind: 'track', uri: `https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000001`, title: `Sample ${n}`, artist: 'Sefa' }], tags: [] } }])) };
        const { page, context } = await fx.create(browser, width, { fixtures: ok });
        try {
          await fx.go(page, '/search');
          await settled(page);
          await page.waitForTimeout(300);
          const n = await note(page);
          check(n.count === 0 && n.pubkyLeft === PUBKY.length, `${T} the rows stay and no line (${n.count}, ${n.pubkyLeft})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
