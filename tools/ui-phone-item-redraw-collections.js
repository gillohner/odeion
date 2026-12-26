// Item page in-place redraws keep In collections, Upcoming concerts, expanded About blurb,
// and opened Details instead of collapsing or dropping them while /extras loads or fails,
// and keep keyboard focus inside In collections / Upcoming concerts if /extras shrinks or clears.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-item-redraw-collections.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-item-redraw-collections-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0; let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { let v = null; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t0 > ms) return null; await new Promise((r) => setTimeout(r, 40)); } };

const ALICE = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const COLLS_TWO = {
  count: 2,
  items: [
    { id: '0035WKVKQDHSP', author: ALICE, name: 'Ambient favourites', mine: true },
    { id: '0035WKVKQDHSR', author: ALICE, name: 'Late night', mine: false },
  ],
};
const COLLS_ONE = {
  count: 1,
  items: [{ id: '0035WKVKQDHSP', author: ALICE, name: 'Ambient favourites', mine: true }],
};
const CONCERT = [{ title: 'Live in Utrecht', description: 'Sat 20:00', site: 'example.com', page: 'https://example.com/concert' }];
const CONCERTS_TWO = [
  ...CONCERT,
  { title: 'Festival in Ghent', description: 'Sun 21:00', site: 'example.com', page: 'https://example.com/ghent' },
];
const COLLS_PREPEND = {
  count: 1003,
  items: [
    { id: '0035WKVKQDHXX', author: ALICE, name: 'Added first', mine: false },
    ...COLLS_TWO.items,
  ],
};

const SIZES = [
  ['360-phone', 360, 640, true, false],
  ['412-android', 412, 915, true, true],
  ['1280-desktop', 1280, 900, false, false],
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [label, w, h, mobile, android] of SIZES) {
      const baseSong = fx.itemPage('song', 'lib-1', [fx.track]);
      baseSong.about_text = { text: 'Long song description '.repeat(40), lang: 'en', source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Test' };
      baseSong.about = [{ label: 'MusicBrainz', value: 'mb-1', href: 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69', kind: 'ref' }];

      let curExtras = { similar: [], related: [], concerts: CONCERT, collections: COLLS_TWO };
      let extrasStatus = 200;
      let extrasGate = null;
      let extrasCalls = 0;

      const { context, page, state } = await fx.create(browser, w, {
        mobile,
        fixtures: {
          '/item/song/lib-1': { body: baseSong },
        },
      });
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      await page.setViewportSize({ width: w, height: h });

      await page.route(/\/v1\/reviews(\?.*)?$/, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reviews: [{ rating: 8, text: 'Long personal notes '.repeat(40) }] }) }));
      await page.route('**/v1/item/song/lib-1/extras', async (r) => {
        extrasCalls++;
        if (extrasGate) { const g = extrasGate; await g.promise; }
        if (extrasStatus !== 200) return r.fulfill({ status: extrasStatus, contentType: 'application/json', body: JSON.stringify({ error: 'Extras unavailable' }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(curExtras) });
      });

      const gate = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#icollections [data-icoll="1"]');
      await page.waitForSelector('#iconcerts [data-iconcert="0"]');

      // Expand About blurb, review notes, and toggle Details away from its viewport default (closed on phone -> open; open on desktop -> closed)
      await page.click('#iblurbmore');
      await page.click('#notesmore');
      const detOpen0 = await page.evaluate(() => !!document.querySelector('#idetails')?.open);
      const wantDetailsOpen = !detOpen0;
      await page.locator('#idetails > summary').scrollIntoViewIfNeeded();
      await page.click('#idetails > summary');
      check(await page.evaluate((want) => !!document.querySelector('#idetails')?.open === want && !document.querySelector('#iblurb')?.classList.contains('clamp') && !document.querySelector('#notes')?.classList.contains('clamp'), wantDetailsOpen), `${label}: blurb, notes expanded and Details toggled before redraw (${wantDetailsOpen})`);

      // 1. Trigger in-place redraw via #ifav while /extras is held: sections, Details, blurb, and notes stay intact
      extrasGate = gate();
      const beforeCalls = extrasCalls;
      await page.locator('#ifav').scrollIntoViewIfNeeded();
      await page.click('#ifav');
      const midOk = await until(() => page.evaluate(() => document.querySelector('#ifav')?.classList.contains('on')).then((x) => x && extrasCalls > beforeCalls, () => false));
      await page.waitForTimeout(80);
      const mid = await page.evaluate(() => ({
        hasColls: document.querySelectorAll('#icollections [data-icoll]').length,
        hasConcerts: document.querySelectorAll('#iconcerts [data-iconcert]').length,
        detailsOpen: !!document.querySelector('#idetails')?.open,
        blurbOpen: !document.querySelector('#iblurb')?.classList.contains('clamp') && document.querySelector('#iblurbmore')?.textContent === 'Less',
        notesOpen: !document.querySelector('#notes')?.classList.contains('clamp') && document.querySelector('#notesmore')?.textContent === 'Less',
      }));
      check(mid.hasColls === 2, `${label}: In collections stays visible while /extras refreshes (${mid.hasColls})`);
      check(mid.hasConcerts === 1, `${label}: Upcoming concerts stays visible while /extras refreshes (${mid.hasConcerts})`);
      check(mid.detailsOpen === wantDetailsOpen, `${label}: Details keeps toggled state across in-place redraw (${mid.detailsOpen})`);
      check(mid.blurbOpen, `${label}: expanded About blurb stays open across in-place redraw`);
      check(mid.notesOpen, `${label}: expanded rating notes stay open across in-place redraw`);
      if (label === '360-phone') {
        await page.locator('#icollections').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, 'after-360-item-redraw.png') });
      }

      // Release /extras with 1 collection and verify refresh
      curExtras = { similar: [], related: [], concerts: CONCERT, collections: COLLS_ONE };
      const g1 = extrasGate; extrasGate = null; g1.resolve();
      const updated = await until(() => page.evaluate(() => document.querySelectorAll('#icollections [data-icoll]').length === 1));
      check(!!updated && !!midOk, `${label}: In collections updates once /extras resolves`);

      // 2. Focus #icollections [data-icoll="0"], trigger redraw with 500 on /extras -> stays visible & keeps focus
      await page.locator('#icollections [data-icoll="0"]').focus();
      extrasStatus = 500;
      const errBefore = extrasCalls; const refused = page.waitForResponse((r) => /\/extras$/.test(r.url()) && r.status() === 500);
      await page.evaluate(() => document.querySelector('#ifav').click());
      await until(() => extrasCalls > errBefore); await refused;
      await page.waitForTimeout(100);
      const afterErr = await page.evaluate(() => ({
        colls: document.querySelectorAll('#icollections [data-icoll]').length,
        concerts: document.querySelectorAll('#iconcerts [data-iconcert]').length,
        active: document.activeElement?.dataset?.icoll ?? null,
      }));
      check(afterErr.colls === 1 && afterErr.concerts === 1, `${label}: In collections and concerts stay visible when /extras fails on redraw`);
      check(afterErr.active === '0', `${label}: focus stays on #icollections [data-icoll="0"] after failed /extras (${afterErr.active})`);

      // 3. Restore 2 collections, focus [data-icoll="1"], then shrink to 1 on redraw -> focus moves to [data-icoll="0"]
      extrasStatus = 200;
      curExtras = { similar: [], related: [], concerts: CONCERT, collections: COLLS_TWO };
      const c2Before = extrasCalls;
      await page.evaluate(() => document.querySelector('#ifav').click());
      check(!!(await until(async () => extrasCalls > c2Before && (await page.locator('#icollections [data-icoll]').count()) === 2)), `${label}: both collections are listed again`);
      await page.locator('#icollections [data-icoll="1"]').focus();
      extrasGate = gate();
      curExtras = { similar: [], related: [], concerts: CONCERT, collections: COLLS_ONE };
      const shBefore = extrasCalls;
      await page.evaluate(() => document.querySelector('#ifav').click());
      await until(() => extrasCalls > shBefore);
      const g2 = extrasGate; extrasGate = null; g2.resolve();
      const shrunkFocus = await until(() => page.evaluate(() => {
        if (document.querySelectorAll('#icollections [data-icoll]').length !== 1) return null;
        return document.activeElement?.dataset?.icoll === '0' ? '0' : (document.activeElement?.id || document.activeElement?.tagName || 'none');
      }));
      check(shrunkFocus === '0', `${label}: shrinking In collections moves focus to remaining [data-icoll="0"] (${shrunkFocus})`);

      // 3b. Reordering / prepending In collections & Upcoming concerts keeps focus on the same item by identity
      extrasStatus = 200;
      curExtras = { similar: [], related: [], concerts: CONCERTS_TWO, collections: COLLS_TWO };
      const c2Before2 = extrasCalls;
      await page.evaluate(() => document.querySelector('#ifav').click());
      check(!!(await until(async () => extrasCalls > c2Before2 && (await page.locator('#icollections [data-icoll]').count()) === 2 && (await page.locator('#iconcerts [data-iconcert]').count()) === 2)), `${label}: both collections and concerts are loaded for reorder check`);
      await page.locator('#icollections [data-icoll="1"]').focus();
      extrasGate = gate();
      curExtras = { similar: [], related: [], concerts: CONCERTS_TWO, collections: COLLS_PREPEND };
      const preBefore = extrasCalls;
      await page.evaluate(() => document.querySelector('#ifav').click());
      await until(() => extrasCalls > preBefore);
      const gPre = extrasGate; extrasGate = null; gPre.resolve();
      const collIdFocus = await until(() => page.evaluate(() => {
        if (document.querySelectorAll('#icollections [data-icoll]').length !== 3) return null;
        return { idx: document.activeElement?.dataset?.icoll || null, text: document.activeElement?.textContent || '' };
      }));
      check(collIdFocus && collIdFocus.idx === '2' && /Late night/.test(collIdFocus.text), `${label}: prepending to In collections keeps focus on Late night at [data-icoll="2"] (${JSON.stringify(collIdFocus)})`);
      const collCounts = await page.evaluate(() => ({
        note: document.querySelector('#icollections .section-head .muted')?.textContent?.trim() || '',
        more: document.querySelector('#icollections .icoll-more')?.textContent?.trim() || '',
      }));
      check(collCounts.note === '1,003 public collections on Pubky' && collCounts.more === 'and 1,000 more',
        `${label}: In collections formats large collection counts (${JSON.stringify(collCounts)})`);

      await page.locator('#iconcerts [data-iconcert="0"]').focus();
      extrasGate = gate();
      curExtras = { similar: [], related: [], concerts: [CONCERTS_TWO[1], CONCERTS_TWO[0]], collections: COLLS_PREPEND };
      const conBefore = extrasCalls;
      await page.evaluate(() => document.querySelector('#ifav').click());
      await until(() => extrasCalls > conBefore);
      const gCon = extrasGate; extrasGate = null; gCon.resolve();
      const concertIdFocus = await until(() => page.evaluate(() => {
        const rows = document.querySelectorAll('#iconcerts [data-iconcert]');
        if (rows.length !== 2 || !/Festival in Ghent/.test(rows[0].textContent || '')) return null;
        return { idx: document.activeElement?.dataset?.iconcert || null, text: document.activeElement?.textContent || '' };
      }));
      check(concertIdFocus && concertIdFocus.idx === '1' && /Live in Utrecht/.test(concertIdFocus.text), `${label}: reordering Upcoming concerts keeps focus on Live in Utrecht (${JSON.stringify(concertIdFocus)})`);

      // 4. Focus [data-icoll="0"], then remove all collections on redraw -> focus moves to #imore (never document.body)
      await page.locator('#icollections [data-icoll="0"]').focus();
      extrasGate = gate();
      curExtras = { similar: [], related: [], concerts: CONCERT, collections: { count: 0, items: [] } };
      const rmBefore = extrasCalls;
      await page.evaluate(() => document.querySelector('#ifav').click());
      await until(() => extrasCalls > rmBefore);
      const g3 = extrasGate; extrasGate = null; g3.resolve();
      const goneCollsFocus = await until(() => page.evaluate(() => {
        if (document.querySelector('#icollections')) return null;
        return document.activeElement?.id || document.activeElement?.tagName || 'none';
      }));
      check(goneCollsFocus === 'imore', `${label}: removing In collections while focused falls back to #imore (${goneCollsFocus})`);

      // 5. Focus #iconcerts [data-iconcert="0"], then remove concerts on redraw -> focus moves to #imore
      await page.locator('#iconcerts [data-iconcert="0"]').focus();
      extrasGate = gate();
      curExtras = { similar: [], related: [], concerts: [], collections: { count: 0, items: [] } };
      const rcBefore = extrasCalls;
      await page.evaluate(() => document.querySelector('#ifav').click());
      await until(() => extrasCalls > rcBefore);
      const g4 = extrasGate; extrasGate = null; g4.resolve();
      const goneConcertsFocus = await until(() => page.evaluate(() => {
        if (document.querySelector('#iconcerts')) return null;
        return document.activeElement?.id || document.activeElement?.tagName || 'none';
      }));
      check(goneConcertsFocus === 'imore', `${label}: removing Upcoming concerts while focused falls back to #imore (${goneConcertsFocus})`);

      // 6. about_pending arriving with an article keeps Details toggled and About blurb expanded
      let pendingItem = true;
      await page.route('**/v1/item/song/lib-pending', (r) => r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          ...baseSong,
          id: 'lib-pending',
          about_pending: pendingItem,
          about_text: pendingItem
            ? { text: 'Initial article '.repeat(40), lang: 'en', source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Test' }
            : { text: 'Updated longer article from open sources '.repeat(40), lang: 'en', source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Test' },
          about: pendingItem
            ? baseSong.about
            : [...baseSong.about, { label: 'Discogs', value: 'release-2', href: 'https://www.discogs.com/release/2', kind: 'ref' }],
        }),
      }));
      await page.route('**/v1/item/song/lib-pending/extras', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ similar: [], related: [], concerts: [], collections: { count: 0, items: [] } }) }));
      await fx.go(page, '/song/lib-pending');
      await page.waitForSelector('#iblurbmore');
      await page.click('#iblurbmore');
      const pendDet0 = await page.evaluate(() => !!document.querySelector('#idetails')?.open);
      const wantPendDet = !pendDet0;
      await page.locator('#idetails > summary').scrollIntoViewIfNeeded();
      await page.click('#idetails > summary');
      pendingItem = false;
      const aboutSettled = await until(() => page.evaluate(() => /Updated longer article/.test(document.querySelector('#iblurb')?.textContent || '')), 7000);
      const pendState = await page.evaluate(() => ({
        blurbOpen: !document.querySelector('#iblurb')?.classList.contains('clamp') && document.querySelector('#iblurbmore')?.textContent === 'Less',
        detailsOpen: !!document.querySelector('#idetails')?.open,
        hasDiscogs: /Discogs/.test(document.querySelector('#idetails')?.textContent || ''),
      }));
      check(!!aboutSettled && pendState.blurbOpen && pendState.detailsOpen === wantPendDet && pendState.hasDiscogs, `${label}: about_pending article update keeps About expanded and Details toggled (${JSON.stringify(pendState)}, want ${wantPendDet})`);

      await fx.cleanCopy(page);
      check(!state.errors.length, `${label}: zero page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
