// A Home row that didn't answer (the library's Recently played / added and Forgotten favourites,
// any Pubky row, and a row's See all page) says so with Try again. The library's three rows come in
// one answer, so the first of them on the page says it once, with one Try again, and the others are
// hidden and emptied (no skeleton left) until the library answers (also when Edit Home put Recently
// added first). Try again asks for that row again and draws it in place under a placeholder of the row's height (nothing below moves): no reload of the
// whole page, no other row asked again. A keyboard that pressed Try again is on the new Try again if
// the row fails again, else on the row. A late See all answer for a window since left draws nothing.
// Pubky rows that failed together (Pubky down) say so once too: the first of them on the page (also
// when its answer comes last) says "Pubky did not answer." with one Try again that asks every failed
// Pubky row again (not the library, not the rows that answered); the others wait hidden and empty.
// Before, each said the same with its own Try again. While they are asked, nothing below moves; a row
// that answers shows again; the line goes to the first row still failing, and the keyboard with it.
// The reasons (the node's own words: a request URL, an HTTP body) are the line's tooltip, not on
// screen (a rate limit on any: "Pubky is busy. Wait a minute.").
// Pubky still down on the next visit: the rows that waited hidden are drawn hidden while Home loads,
// so Home doesn't move when they fail again; they show again once Pubky answers.
// Phone (360, 412) and desktop (1280).
// Real candidate assets, isolated responses: node tools/ui-home-retry.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'home-retry-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const BUSY = { status: 503, body: { error: 'busy' } };
const HOME = { body: { recently_played: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2020 }], recently_added: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2020 }], forgotten: [] } };
// (the node answers a Pubky row that failed with 200 and the Pinakes client's error)
const WHY = 'transport: error sending request for url (https://pinakes.example.org/v1/search?kind=artist&sort=trending&window=7d&limit=12&collapse=group)';
const REAL = { body: { section: 'trending-artists', items: [], tags: [], error: WHY } };
const SLOW = { body: { section: 'following', items: [], tags: [], error: 'Pubky is busy (429). Wait a minute.' } };
const SLOW_RAW = { body: { section: 'following', items: [], tags: [], error: 'rate limited; retry after Some(30s)' } };
const QUIET = { body: { section: 'trending-songs', items: [{ kind: 'track', uri: 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000010', title: 'Trending Song 1', artist: 'Sefa' }], tags: [] } };
const OK = (section) => {
  if (section === 'tags') return { body: { section, items: [], tags: [['dub', 1]] } };
  if (section === 'new-collections') return { body: { section, collections: [{ user: 'pk1', id: 'c1', link: '/collection/pk1/c1', name: 'Sample Col', items: 1 }], items: [], tags: [] } };
  if (section === 'similar-people') return { body: { section, people: [{ id: 'pk1', name: 'Ben', known: true, following: false, follow_known: false, reason: 'Tagged #dub' }], items: [], tags: [] } };
  return { body: { section, items: [{ kind: section === 'trending-albums' ? 'album' : section === 'trending-artists' ? 'artist' : 'track', uri: `https://musicbrainz.org/recording/00000000-0000-4000-8000-00000000001${section.length % 9}`, title: `Sample ${section}`, artist: 'Sefa' }], tags: [] } };
};
const PUB = ['following', 'trending-songs', 'trending-albums', 'trending-artists'];
const OTHERS = ['new-collections', 'tags', 'similar-people', 'concerts', 'podcasts', 'new'];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[360, true], [412, true], [1280, false]]) {
      const at = `${width}`;
      // Library retry tests on Home (/)
      {
        const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/library/home': BUSY, '/home/yours': OK('yours') } });
        const asked = (v) => state.hits.filter((h) => h.v === v && h.m === 'GET').length;
        const hold = new Set(); state.delay = (v) => (hold.has(v) ? 900 : 0);
        try {
          await fx.go(page, '/');
          const played = page.locator('#h-played .hbody');
          await played.getByText('The library did not answer.').waitFor();
          const lib = () => page.evaluate(() => ['played', 'added', 'forgotten'].map((k) => { const s = document.getElementById('h-' + k); return s ? `${k}:${s.hidden || !s.getClientRects().length ? 'hidden' : s.querySelectorAll('[data-hretry]').length}` : `${k}:none`; }).join(' '));
          const said = (await page.locator('#main').innerText()).split('The library did not answer.').length - 1;
          const rows = await lib();
          check(rows === 'played:1 added:hidden forgotten:hidden' && said === 1, `${at}: the library's one answer failed: Recently played says so once, with one Try again; Recently added and Forgotten bookmarks wait hidden (${rows}; said ${said}x)`);
          const libSkel = () => page.locator('#h-played .skeleton, #h-added .skeleton, #h-forgotten .skeleton').count();
          check(await libSkel() === 0, `${at}: …no library row is left on its loading skeleton, hidden or not (${await libSkel()})`);
          await fx.cleanCopy(page);
          const go = async (loc) => { if (mobile) await loc.tap(); else { await loc.focus(); await page.keyboard.press('Enter'); } };
          const focused = (sel) => page.evaluate((q) => !!document.activeElement && document.activeElement.matches(q), sel);
          const topOf = (sel) => page.evaluate((q) => Math.round((document.querySelector(q).getBoundingClientRect().top - document.querySelector('#main .page-head').getBoundingClientRect().top) * 10) / 10, sel);

          hold.add('/library/home');
          const lib0 = asked('/library/home');
          const y0 = await topOf('#h-discover-link');
          await go(page.locator('#h-played [data-hretry]'));
          await page.waitForTimeout(250);
          const y1 = await topOf('#h-discover-link');
          check(Math.abs(y1 - y0) <= 1 && await page.locator('#h-played .skeleton').count() === 1, `${at}: while the library is asked again, the rows below stay where they were (${y0} → ${y1})`);
          await page.locator('#h-played [data-hretry]').waitFor().catch(() => {});
          const again = await lib();
          check(again === 'played:1 added:hidden forgotten:hidden' && asked('/library/home') === lib0 + 1, `${at}: failing again, Recently played says so once again, the others still hidden (${again}; ${asked('/library/home') - lib0} asked)`);
          check(await libSkel() === 0, `${at}: …and none is left on its skeleton (${await libSkel()})`);
          check(Math.abs(await topOf('#h-discover-link') - y0) <= 1, `${at}: …and the rows below are where they were`);
          if (!mobile) check(await focused('#h-played [data-hretry]'), `${at}: failing again, the keyboard is on Recently played's new Try again`);
          if (!mobile) {
            await page.locator('#h-played [data-hretry]').focus();
            await page.keyboard.press('Enter');
            await page.locator('#h-played .skeleton').waitFor();
            await page.locator('.topbar').click({ position: { x: 10, y: 10 } });
            await page.locator('#h-played [data-hretry]').waitFor().catch(() => {});
            check(!await focused('#h-played [data-hretry]'), `${at}: tapping/clicking elsewhere during library retry does not steal focus back (g L1)`);
          }
          hold.delete('/library/home');

          state.fixtures['/library/home'] = HOME;
          const lib1 = asked('/library/home');
          await go(page.locator('#h-played [data-hretry]'));
          await page.locator('#h-played .tile').first().waitFor().catch(() => {});
          check(await page.locator('#h-played .tile').count() === 1 && await page.locator('#h-added .tile').count() === 1 && await page.locator('#h-added').isVisible(), `${at}: Try again draws Recently played and Recently added (shown again)`);
          check(asked('/library/home') === lib1 + 1, `${at}: …asking the library once (${asked('/library/home') - lib1})`);
          check(await page.locator('#h-played [data-hretry], #h-added [data-hretry]').count() === 0 && await page.locator('#h-forgotten').count() === 0, `${at}: …with no Try again left, and Forgotten bookmarks (none) gone`);
          if (!mobile) check(await focused('#h-played'), `${at}: answered, the keyboard is on the Recently played row`);
          check(state.errors.length === 0, `${at}: Home no page errors (${state.errors.join(' | ')})`);
        } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // Pubky retry tests on Discover (/search)
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/library/home': HOME, '/discover/explore/trending-songs': BUSY, '/discover/explore/trending-albums': BUSY, '/discover/explore/trending-artists': REAL, '/discover/explore/following': SLOW, ...Object.fromEntries(OTHERS.map((k) => [`/discover/explore/${k}`, OK(k)])) } });
      const asked = (v) => state.hits.filter((h) => h.v === v && h.m === 'GET').length;
      const press = (loc) => (mobile ? loc.tap() : loc.click());
      const hold = new Set(); state.delay = (v) => (hold.has(v) ? 900 : 0);
      try {
        hold.add('/discover/explore/following'); // (its failure comes last: the line still goes to it, the first on the page)
        await fx.go(page, '/search');
        await page.locator('#ex-following [data-hretry]').waitFor().catch(() => {});
        hold.delete('/discover/explore/following');
        await page.waitForTimeout(300);
        const pub = () => page.evaluate((ks) => ks.map((k) => { const s = document.getElementById('ex-' + k); if (!s) return `${k}:none`; if (s.hidden || !s.getClientRects().length) return `${k}:${s.querySelector('.hbody').children.length ? 'hidden-full' : 'hidden'}`; return `${k}:${s.querySelectorAll('[data-hretry]').length}`; }).join(' '), PUB);
        const line = (k) => page.evaluate((q) => {
          const p = document.querySelector(`#ex-${q} .hfail`); if (!p) return null;
          const b = p.querySelector('[data-hretry]').getBoundingClientRect(); const r = p.getBoundingClientRect();
          const t = p.querySelector('[title]');
          return { text: p.innerText.replace(/\s+/g, ' ').trim(), why: (t || {}).title || '', lines: t ? t.getClientRects().length : 0, h: Math.round(r.height), bh: Math.round(b.height) };
        }, k);
        const pubSaid = async () => ((await page.locator('#main').innerText()).match(/Pubky (did not answer|is busy)/g) || []).length;
        const rowsP = await pub();
        check(rowsP === 'following:1 trending-songs:hidden trending-albums:hidden trending-artists:hidden' && await pubSaid() === 1, `${at}: four Pubky rows failed: From people you follow (first on the page, answered last) says so once, with one Try again; the other three wait hidden and empty (${rowsP}; said ${await pubSaid()}x)`);
        const others = await page.evaluate((ks) => ks.filter((k) => { const s = document.getElementById('ex-' + k); return s && !s.hidden && s.querySelectorAll('.hbody .tile, .hbody .srow, .hbody .tchip, .hbody [data-tag-open], .hbody .hperson-row, .hbody .list-row').length > 0; }), OTHERS);
        check(others.length === OTHERS.length, `${at}: …the Pubky rows that answered show their answer (${others.length}/${OTHERS.length}: ${OTHERS.filter((k) => !others.includes(k)).join(',')})`);
        const l = await line('following');
        check(l && l.text === 'Pubky is busy. Wait a minute. Try again', `${at}: one of them was rate limited: the line says to wait a minute (${l && l.text})`);
        check(l && l.h <= l.bh + 1 && l.lines === 1, `${at}: …on one line with its Try again (${l && l.h} px for a ${l && l.bh} px button, ${l && l.lines} line)`);
        check(l && l.why.includes(WHY) && l.why.includes(SLOW.body.error), `${at}: the node's reasons are the line's tooltip (${l && l.why.slice(0, 40)})`);
        check(!(await page.locator('#main').innerText()).includes('http'), `${at}: no request URL on Discover`);
        await page.screenshot({ path: path.join(SHOTS, `failed-${at}.png`) });
        await fx.cleanCopy(page);
        const go = async (loc) => { if (mobile) await loc.tap(); else { await loc.focus(); await page.keyboard.press('Enter'); } };
        const focused = (sel) => page.evaluate((q) => !!document.activeElement && document.activeElement.matches(q), sel);
        const topOf = (sel) => page.evaluate((q) => Math.round((document.querySelector(q).getBoundingClientRect().top - document.querySelector('#main .page-head').getBoundingClientRect().top) * 10) / 10, sel);

        // Second rate-limit case (`g M2`): old raw "rate limited; retry after Some(30s)" also shows "Pubky is busy. Wait a minute."
        state.fixtures['/discover/explore/following'] = SLOW_RAW;
        await go(page.locator('#ex-following [data-hretry]'));
        await page.locator('#ex-following .hfail').waitFor().catch(() => {});
        const lRaw = await line('following');
        check(lRaw && lRaw.text === 'Pubky is busy. Wait a minute. Try again', `${at}: old raw rate-limit text also shows busy (${lRaw && lRaw.text})`);

        // The Pubky line's Try again: every failed Pubky row is asked again, once, and nothing below
        // moves while they are; Trending songs and From people you follow answer now
        state.fixtures['/discover/explore/trending-songs'] = QUIET; state.fixtures['/discover/explore/following'] = OK('following');
        PUB.forEach((k) => hold.add(`/discover/explore/${k}`));
        const pub0 = Object.fromEntries([...PUB, 'tags'].map((k) => [k, asked(`/discover/explore/${k}`)]));
        const z0 = await topOf('#ex-tags h3');
        await go(page.locator('#ex-following [data-hretry]'));
        await page.waitForTimeout(250);
        const z1 = await topOf('#ex-tags h3');
        check(Math.abs(z1 - z0) <= 1 && await page.locator('#ex-following .skeleton').count() === 1, `${at}: while the failed Pubky rows are asked again, the rows below stay where they were (${z0} → ${z1})`);
        PUB.forEach((k) => hold.delete(`/discover/explore/${k}`));
        await page.locator('#ex-trending-songs .srow').first().waitFor().catch(() => {});
        await page.locator('#ex-trending-albums [data-hretry]').waitFor().catch(() => {});
        await page.waitForTimeout(200);
        const more = PUB.map((k) => asked(`/discover/explore/${k}`) - pub0[k]);
        check(more.every((n) => n === 1) && asked('/discover/explore/tags') === pub0.tags, `${at}: …asking each failed Pubky row once (${more.join(',')}), not Tags (answered) (${asked('/discover/explore/tags') - pub0.tags})`);
        check(await page.locator('#ex-trending-songs .srow').first().isVisible() && await page.locator('#ex-following .srow').first().isVisible(), `${at}: …Trending songs and From people you follow (shown again) draw their answers`);
        const rowsQ = await pub();
        check(rowsQ === 'following:0 trending-songs:0 trending-albums:1 trending-artists:hidden' && await pubSaid() === 1, `${at}: …the line goes to Trending albums, the first row still failing, once (${rowsQ}; said ${await pubSaid()}x)`);
        const l2 = await line('trending-albums');
        check(l2 && l2.text === 'Pubky did not answer. Try again', `${at}: …no rate limit left: "Pubky did not answer." (${l2 && l2.text})`);
        if (!mobile) check(await focused('#ex-trending-albums [data-hretry]'), `${at}: …and the keyboard goes with it, to its Try again`);
        if (mobile) {
          const box = await page.locator('#ex-trending-albums [data-hretry]').boundingBox();
          check(box && box.height >= 40, `${at}: Try again is a full touch (${box && Math.round(box.height)} px tall)`);
        }
        if (!mobile) {
          const alb1 = asked('/discover/explore/trending-albums'); const art1 = asked('/discover/explore/trending-artists'); const song1 = asked('/discover/explore/trending-songs');
          await go(page.locator('#ex-trending-albums [data-hretry]'));
          await page.waitForFunction(() => document.activeElement && document.activeElement.matches('#ex-trending-albums [data-hretry]'), null, { timeout: 3000 }).catch(() => {});
          check(asked('/discover/explore/trending-albums') === alb1 + 1 && asked('/discover/explore/trending-artists') === art1 + 1 && asked('/discover/explore/trending-songs') === song1, `${at}: Enter on Try again asks the two failed rows again, not Trending songs (${asked('/discover/explore/trending-albums') - alb1}, ${asked('/discover/explore/trending-artists') - art1}, ${asked('/discover/explore/trending-songs') - song1})`);
          check(await focused('#ex-trending-albums [data-hretry]'), `${at}: failing again, the keyboard is on the line's new Try again`);
        }
        // They answer: both drawn and shown, no line left; the keyboard is on the row it pressed in
        state.fixtures['/discover/explore/trending-albums'] = OK('trending-albums'); state.fixtures['/discover/explore/trending-artists'] = OK('trending-artists');
        await go(page.locator('#ex-trending-albums [data-hretry]'));
        await page.locator('#ex-trending-artists .tile').first().waitFor().catch(() => {});
        await page.waitForTimeout(200);
        const rowsR = await pub();
        check(rowsR === 'following:0 trending-songs:0 trending-albums:0 trending-artists:0' && await page.locator('#ex-trending-albums .tile').first().isVisible(), `${at}: answered, Trending albums and Trending artists (shown again) draw their answers, no Try again left (${rowsR})`);
        if (!mobile) check(await focused('#ex-trending-albums'), `${at}: answered, the keyboard is on the Trending albums row`);
        await page.screenshot({ path: path.join(SHOTS, `retried-${at}.png`) });

        // A row's See all page: Try again draws in place (the page itself stays), and an answer for a
        // window since left draws nothing
        const seeAll = { '7d': BUSY, '30d': BUSY }; let holdWin = null;
        await page.route(/\/v1\/discover\/explore\/trending-songs/, async (r) => {
          const w = new URL(r.request().url()).searchParams.get('window') || '7d';
          const ans = seeAll[w]; if (holdWin === w) await new Promise((res) => setTimeout(res, 900));
          await r.fulfill({ status: ans.status || 200, contentType: 'application/json', body: JSON.stringify(ans.body) });
        });
        await fx.go(page, '/home/trending-songs');
        await page.locator('#hsfull [data-hretry]').waitFor().catch(() => {});
        check(await page.locator('#hsfull [data-hretry]').isVisible(), `${at}: See all's page that did not answer has Try again`);
        await page.evaluate(() => { window.__head = document.querySelector('#main .page-head h2'); });
        if (!mobile) {
          await go(page.locator('#hsfull [data-hretry]'));
          await page.waitForTimeout(300);
          check(await focused('#hsfull [data-hretry]'), `${at}: See all failing again, the keyboard is on its new Try again`);
        }
        seeAll['7d'] = QUIET;
        await go(page.locator('#hsfull [data-hretry]'));
        await page.locator('#hsfull .srow').first().waitFor().catch(() => {});
        check(await page.locator('#hsfull .srow').first().isVisible() && new URL(page.url()).pathname === '/home/trending-songs', `${at}: …which draws its answer on the same page`);
        check(await page.evaluate(() => !!window.__head && window.__head.isConnected), `${at}: …in place (the page's head is not drawn again)`);
        if (!mobile) check(await focused('#hsfull'), `${at}: answered, the keyboard is on See all's list`);
        seeAll['7d'] = BUSY;
        await fx.go(page, '/home/trending-songs');
        await page.locator('#hsfull [data-hretry]').waitFor().catch(() => {});
        seeAll['7d'] = QUIET; seeAll['30d'] = { body: { section: 'trending-songs', items: [{ kind: 'track', uri: 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000030', title: 'Monthly Song', artist: 'Sefa' }], tags: [] } }; holdWin = '7d';
        await go(page.locator('#hsfull [data-hretry]'));
        await press(page.locator('[data-win="30d"]'));
        await page.locator('#hsfull').getByText('Monthly Song').waitFor().catch(() => {});
        await page.waitForTimeout(1200);
        check(await page.locator('#hsfull').getByText('Monthly Song').isVisible() && !(await page.locator('#hsfull').getByText('Trending Song 1').count()), `${at}: a late answer for This week doesn't draw over This month`);
        holdWin = null;
        await fx.cleanCopy(page);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Edit Home put Recently added first: the line and its Try again are in Recently added, the
    // first library row on the page; its Try again fills all three
    for (const [width, mobile] of [[360, true], [1280, false]]) {
      const at = `${width} Recently added first`;
      const order = ['added', 'forgotten', 'played'];
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/library/home': BUSY, '/me/prefs': { body: { home_layout: { value: { order, hidden: [] } } } } } });
      try {
        await fx.go(page, '/');
        await page.locator('#h-added').getByText('The library did not answer.').waitFor();
        const rows = await page.evaluate(() => ['added', 'forgotten', 'played'].map((k) => { const s = document.getElementById('h-' + k); return `${k}:${!s ? 'none' : s.hidden ? 'hidden' : s.querySelectorAll('[data-hretry]').length}`; }).join(' '));
        const said = (await page.locator('#main').innerText()).split('The library did not answer.').length - 1;
        check(rows === 'added:1 forgotten:hidden played:hidden' && said === 1, `${at}: the first library row on the page says so, once (${rows}; said ${said}x)`);
        const skel = await page.locator('#h-played .skeleton, #h-added .skeleton, #h-forgotten .skeleton').count();
        check(skel === 0, `${at}: …and the hidden rows are not left on their skeleton (${skel})`);
        state.fixtures['/library/home'] = { body: { ...HOME.body, forgotten: [{ ...fx.track, id: 1 }] } };
        const b = page.locator('#h-added [data-hretry]');
        if (mobile) await b.tap(); else await b.click();
        await page.locator('#h-played .tile').first().waitFor().catch(() => {});
        const after = await page.evaluate(() => ['added', 'forgotten', 'played'].map((k) => { const s = document.getElementById('h-' + k); return `${k}:${!s ? 'none' : s.hidden ? 'hidden' : s.querySelectorAll('.tile, .srow').length}`; }).join(' '));
        check(after === 'added:1 forgotten:1 played:1' && !(await page.locator('#h-added [data-hretry], #h-forgotten [data-hretry], #h-played [data-hretry]').count()), `${at}: its Try again fills and shows all three (${after})`);
        await fx.cleanCopy(page);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Pubky still down on the next visit to Discover: the rows that waited hidden are drawn hidden while Discover
    // loads, so nothing moves; once Pubky answers they show again
    for (const [width, mobile] of [[360, true], [1280, false]]) {
      const at = `${width} next visit`;
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/library/home': HOME, ...Object.fromEntries([...PUB, ...OTHERS].map((k) => [`/discover/explore/${k}`, BUSY])) } });
      const shown = () => page.evaluate((ks) => ks.map((k) => { const s = document.getElementById('ex-' + k); return `${k}:${!s ? 'none' : s.hidden || !s.getClientRects().length ? 'hidden' : 'shown'}`; }).join(' '), [...PUB, ...OTHERS]);
      const heads = () => page.evaluate(() => [...document.querySelectorAll('#sexplore .section')].filter((s) => !s.hidden && s.getClientRects().length).map((s) => `${s.id}@${Math.round(s.getBoundingClientRect().top + document.querySelector('#main').scrollTop)}`).join(' '));
      const want = ['following:shown', ...[...PUB, ...OTHERS].slice(1).map((k) => `${k}:hidden`)].join(' ');
      try {
        await fx.go(page, '/search');
        await page.locator('#ex-following').getByText('Pubky did not answer.').waitFor();
        await page.waitForTimeout(300);
        check(await shown() === want, `${at}: the first visit, Pubky down: From people you follow says so, the other Pubky rows wait hidden (${await shown()})`);
        state.delay = (v) => (v === '/discover/explore/following' ? 3000 : v.startsWith('/discover/explore/') ? 300 : 0);
        await fx.go(page, '/albums'); await page.waitForSelector('#main');
        await fx.go(page, '/search'); await page.waitForSelector('#ex-following .skeleton');
        await page.waitForTimeout(200);
        const loading = await shown(); const y0 = await heads();
        check(loading === want, `${at}: opened again, while Pubky is asked, only From people you follow's placeholder shows; the rows that waited are hidden from the start (${loading})`);
        await page.waitForTimeout(700);
        const mid = await shown(); const ym = await heads(); const early = await page.locator('#sexplore .hfail').count();
        check(mid === want && ym === y0 && early === 0 && await page.locator('#ex-following .skeleton').count() === 1, `${at}: …the other rows failing first, nothing moves and no line shows before From people you follow answers (${mid}; ${early} line${ym === y0 ? '' : `; ${y0} → ${ym}`})`);
        await page.locator('#ex-following').getByText('Pubky did not answer.').waitFor();
        await page.waitForTimeout(300);
        const y1 = await heads();
        check(y0 === y1 && await shown() === want, `${at}: …failing again, Discover doesn't move (${y0 === y1 ? 'same rows, same places' : `${y0} → ${y1}`})`);
        for (const k of [...PUB, ...OTHERS]) state.fixtures[`/discover/explore/${k}`] = OK(k);
        await fx.go(page, '/albums'); await page.waitForSelector('#main');
        await fx.go(page, '/search'); await page.locator('#ex-new .srow, #ex-new .tile').first().waitFor().catch(() => {});
        await page.waitForTimeout(300);
        const back = await shown();
        check(back === [...PUB, ...OTHERS].map((k) => `${k}:shown`).join(' ') && !(await page.locator('#sexplore [data-hretry]').count()), `${at}: Pubky answering on the next visit, every row shows again (${back})`);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Setup shown + /library/home recovers with empty lists (all 3 local rows removed): focus stays in #main
    {
      const at = '1280 setupShown empty library recovery';
      const { context, page, state } = await fx.create(browser, 1280, {
        fixtures: {
          '/library/home': BUSY,
          '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'music', done: false, optional: false }] } },
        },
      });
      try {
        await fx.go(page, '/');
        await page.locator('#h-played [data-hretry]').waitFor();
        await page.locator('#h-setup [data-step="music"]').waitFor();
        state.fixtures['/library/home'] = { body: { recently_played: [], recently_added: [], forgotten: [] } };
        await page.locator('#h-played [data-hretry]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('#h-played') && !document.querySelector('#h-added') && !document.querySelector('#h-forgotten'));
        await page.waitForTimeout(100);
        const focusInfo = await page.evaluate(() => {
          const a = document.activeElement;
          const m = document.getElementById('main');
          return { tag: a ? a.tagName : null, id: a ? a.id : null, inMain: !!(a && m && m.contains(a)) };
        });
        check(focusInfo.inMain && focusInfo.id === 'h-setup', `${at}: focus goes to Get started instead of dropping to body (${JSON.stringify(focusInfo)})`);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Try again on a Home row, then Back by the browser before the answer: trackHomeAct listeners go with navCtl
    {
      const at = '360 back-cancels-trackHomeAct';
      const { context, page, state } = await fx.create(browser, 360, { mobile: true, fixtures: { '/library/home': BUSY } });
      try {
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
              if (opts && typeof opts === 'object' && opts.signal) opts.signal.addEventListener('abort', () => live.delete(id), { once: true });
            }
            return origAdd.call(this, type, fn, opts);
          };
          EventTarget.prototype.removeEventListener = function (type, fn, opts) {
            if (this === document && (type === 'pointerdown' || type === 'keydown')) {
              const cap = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
              for (const [id, e] of live) if (e.type === type && e.fn === fn && e.capture === cap) { live.delete(id); break; }
            }
            return origRem.call(this, type, fn, opts);
          };
          window.__docActListeners = () => live.size;
        });
        await fx.go(page, '/albums');
        await page.waitForSelector('#main');
        const albumsBase = await page.evaluate(() => window.__docActListeners());
        await page.click('#bottomnav [data-bnav="home"]');
        await page.locator('#h-played [data-hretry]').waitFor();
        const baseListeners = await page.evaluate(() => window.__docActListeners());
        let relLib; const libGate = new Promise((res) => { relLib = res; });
        await page.route('**/v1/library/home*', async (r) => { await libGate; return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) }); });
        await page.locator('#h-played [data-hretry]').focus();
        await page.keyboard.press('Enter');
        await page.locator('#h-played .skeleton').waitFor({ state: 'attached' });
        const duringListeners = await page.evaluate(() => window.__docActListeners());
        await page.goBack();
        await page.waitForFunction(() => location.pathname === '/albums', null, { timeout: 4000 });
        const afterBackListeners = await page.evaluate(() => window.__docActListeners());
        check(duringListeners > baseListeners && afterBackListeners <= albumsBase, `${at}: browser Back while Home row Try again is in flight cleans up trackHomeAct listeners (${albumsBase} -> ${baseListeners} -> ${duringListeners} -> ${afterBackListeners})`);
        relLib();
        await page.unroute('**/v1/library/home*');
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Partial Yours on Pubky row on Home retries in place (phone 360 and desktop 1280)
    for (const [width, mobile] of [[360, true], [1280, false]]) {
      const at = `${width} partial-yours`;
      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        fixtures: {
          '/me': { body: { role: 'owner', key: 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy', can: ['owner_music', 'library_manage', 'collections', 'tags', 'playback'], zones: [] } },
          '/pubky': { body: { user: 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy' } },
          '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
          '/home/yours': { body: { section: 'yours', items: [{ kind: 'playlist', uri: 'pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/0030M90R4B9Y0', title: 'Alice Collection' }], partial: true } },
        },
      });
      const asked = (v) => state.hits.filter((h) => h.v === v && h.m === 'GET').length;
      const go = async (loc) => { if (mobile) await loc.tap(); else { await loc.focus(); await page.keyboard.press('Enter'); } };
      const focused = (sel) => page.evaluate((q) => !!document.activeElement && document.activeElement.matches(q), sel);
      try {
        await fx.go(page, '/');
        await page.locator('#h-yours [data-hretry]').waitFor({ timeout: 5000 });
        await page.waitForTimeout(200);
        check(await page.locator('.connect-music-card').count() === 0, `${at}: partial Yours on Pubky with items does not show Connect your music`);
        const yours0 = asked('/home/yours');
        state.fixtures['/home/yours'] = OK('yours');
        await go(page.locator('#h-yours [data-hretry]'));
        await page.waitForFunction(() => !document.querySelector('#h-yours [data-hretry]'), null, { timeout: 5000 });
        check(asked('/home/yours') === yours0 + 1 && await page.locator('#h-yours .srow').count() === 1, `${at}: partial Yours on Pubky row retries in place and draws recovered items`);
        if (!mobile) check(await focused('#h-yours'), `${at}: partial Yours on Pubky retry moves keyboard focus to #h-yours`);

        // Partial Yours on Pubky retrying into empty items removes #h-yours and moves focus out of body
        state.fixtures['/home/yours'] = { body: { section: 'yours', items: [{ kind: 'playlist', uri: 'pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/0030M90R4B9Y0', title: 'Alice Collection' }], partial: true } };
        await fx.go(page, '/');
        await page.locator('#h-yours [data-hretry]').waitFor({ timeout: 5000 });
        state.fixtures['/home/yours'] = { body: { section: 'yours', items: [] } };
        await go(page.locator('#h-yours [data-hretry]'));
        await page.waitForFunction(() => !document.querySelector('#h-yours'), null, { timeout: 5000 });
        if (!mobile) check(await page.evaluate(() => !!document.activeElement && document.activeElement !== document.body && document.querySelector('#main').contains(document.activeElement)), `${at}: empty Yours on Pubky retry moves keyboard focus into #main`);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
