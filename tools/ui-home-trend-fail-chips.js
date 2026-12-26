// A Home Trending row that didn't answer shows only its error line and Try again: its Today / This
// week / This month chips are hidden until it answers (they switch the window of every Trending row
// and asked the whole Home again, a second way to retry under a row with nothing to show). On
// another window a failed row keeps them: the way back to This week (with every row failed, Home had
// no chips left). A row that answered keeps its chips, and they still switch the window. Try again that answers brings the
// chips back. A row's See all page keeps its chips (there they are the page's own control).
// Trending rows that fail together say so once, in the first of them (the others wait hidden): on
// another window that row keeps its chips, still the way back.
// On This month, the one Try again that every row answers leaves the keyboard on the line's row, with
// no page error; with From people you follow above Trending, its line waits while Trending still asks.
// Phone (360 with the Android app, 412) and desktop (1280, 768).
// Real candidate assets, isolated responses: node tools/ui-home-trend-fail-chips.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'home-trend-fail-chips-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const BUSY = { status: 503, body: { error: 'busy' } };
const items = (kind) => Array.from({ length: 3 }, (_, i) => ({ kind, uri: `https://musicbrainz.org/${kind === 'track' ? 'recording' : 'release-group'}/00000000-0000-4000-8000-00000000000${i}`, title: `${kind} ${i + 1}`, artist: 'Sefa' }));
const ALBUMS = { body: { section: 'trending-albums', items: items('album'), tags: [] } };
const SONGS = { body: { section: 'trending-songs', items: items('track'), tags: [] } };
const OTHERS = ['following', 'new-collections', 'tags', 'similar-people', 'concerts', 'podcasts', 'new']; // (answered: only the Trending rows fail here)
const ANDROID = () => { window.pmDesktop = { platform: 'android' }; };
const PUBKY_TRIES = ['trending-songs', 'trending-albums', 'trending-artists', ...OTHERS].map((k) => `#ex-${k}:not([hidden]) [data-hretry]`).join(', ');
const shown = (page, name) => page.evaluate((n) => { const s = document.getElementById('ex-' + n); return !!s && !s.hidden && s.getClientRects().length > 0; }, name);
const okOther = (k) => (k === 'tags' ? { body: { section: k, items: [], tags: [['dub', 1]] } } : { body: { section: k, items: [{ kind: 'track', uri: 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000099', title: `Row ${k}`, artist: 'Sefa' }], tags: [] } });

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile, android] of [[360, true, true], [412, true, false], [1280, false, false]]) {
      const at = `${width}${android ? ' Android' : ''}`;
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/discover/explore/trending-songs': BUSY, '/discover/explore/trending-albums': ALBUMS, '/discover/explore/trending-artists': BUSY, ...Object.fromEntries(OTHERS.map((k) => [`/discover/explore/${k}`, okOther(k)])) } });
      if (android) await context.addInitScript(ANDROID);
      const asked = (v, q) => state.hits.filter((h) => h.v === v && h.m === 'GET' && (!q || h.q.includes(q))).length;
      const press = (loc) => (mobile ? loc.tap() : loc.click());
      const shown = (name) => page.evaluate((n) => { const s = document.getElementById('ex-' + n); return !!s && !s.hidden && s.getClientRects().length > 0; }, name);
      const chipsShown = (name) => page.evaluate((n) => [...document.querySelectorAll(`#ex-${n} .section-head [data-win]`)].filter((b) => b.getClientRects().length).length, name);
      try {
        await fx.go(page, '/search');
        await page.locator('#ex-trending-songs [data-hretry]').waitFor();
        await page.locator('#ex-trending-albums .tile').first().waitFor();
        await page.waitForSelector('#ex-trending-artists[hidden]', { state: 'attached' }).catch(() => {});
        check(!(await shown('trending-artists')) && await page.locator('[id^="ex-trending-"] [data-hretry]').count() === 1, `${at}: Trending songs and artists failed: one line, in Trending songs; Trending artists waits hidden`);
        await page.locator('#ex-trending-songs').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `home-failed-${width}.png`) });
        check(await chipsShown('trending-songs') === 0, `${at}: Trending songs, not answering, shows no window chips (${await chipsShown('trending-songs')} shown)`);
        check(await chipsShown('trending-artists') === 0, `${at}: Trending artists, not answering, shows no window chips (${await chipsShown('trending-artists')} shown)`);
        check(await chipsShown('trending-albums') === 3, `${at}: Trending albums, answered, keeps its three window chips (${await chipsShown('trending-albums')})`);
        check(await page.locator('#ex-trending-songs h3').isVisible() && await page.locator('#ex-trending-songs [data-hretry]').isVisible(), `${at}: …the failed row keeps its title and Try again`);
        await fx.cleanCopy(page);

        // Try again that answers brings the row's chips back, on the window it was asked for
        state.fixtures['/discover/explore/trending-songs'] = SONGS;
        const s0 = asked('/discover/explore/trending-songs'); const a0 = asked('/discover/explore/trending-artists');
        await press(page.locator('#ex-trending-songs [data-hretry]'));
        await page.locator('#ex-trending-songs .srow').first().waitFor().catch(() => {});
        await page.waitForTimeout(150);
        check(asked('/discover/explore/trending-songs') === s0 + 1 && asked('/discover/explore/trending-artists') === a0 + 1, `${at}: the one Try again asks Trending songs and Trending artists once each (${asked('/discover/explore/trending-songs') - s0}, ${asked('/discover/explore/trending-artists') - a0})`);
        check(await chipsShown('trending-songs') === 3, `${at}: answered, Trending songs shows its window chips again (${await chipsShown('trending-songs')})`);
        check(await page.locator('#ex-trending-songs .section-head .chip.on[data-win="7d"]').isVisible(), `${at}: …with This week picked`);
        await page.locator('#ex-trending-artists [data-hretry]').waitFor().catch(() => {});
        check(await shown('trending-artists') && await chipsShown('trending-artists') === 0, `${at}: Trending artists, still not answering, now has the line, and still shows no chips`);
        await page.screenshot({ path: path.join(SHOTS, `home-retried-${width}.png`) });

        // An answered row's chip still switches the window (every Trending row asked for This month)
        const m0 = asked('/discover/explore/trending-albums', 'window=30d');
        await press(page.locator('#ex-trending-albums [data-win="30d"]'));
        await page.locator('#ex-trending-albums .chip.on[data-win="30d"]').waitFor().catch(() => {});
        await page.locator('#ex-trending-artists [data-hretry]').waitFor().catch(() => {});
        check(asked('/discover/explore/trending-albums', 'window=30d') === m0 + 1 && await page.locator('#ex-trending-albums .chip.on[data-win="30d"]').isVisible(), `${at}: This month on Trending albums asks for this month`);
        check(await chipsShown('trending-artists') === 3, `${at}: …and Trending artists, not answering this month, keeps its chips (the way back to This week; ${await chipsShown('trending-artists')})`);
        // Every Trending row failing on This month (a fresh Discover: no answer kept for this month): each
        // keeps its chips, and This week brings Discover back
        state.fixtures['/discover/explore/trending-songs'] = BUSY;
        await fx.go(page, '/search');
        await page.locator('#ex-trending-albums .tile').first().waitFor();
        state.fixtures['/discover/explore/trending-albums'] = BUSY;
        const f0 = ['songs', 'albums', 'artists'].map((k) => asked(`/discover/explore/trending-${k}`, 'window=30d'));
        await press(page.locator('#ex-trending-albums [data-win="30d"]'));
        await page.locator('#ex-trending-songs [data-hretry]').waitFor().catch(() => {});
        for (let i = 0; i < 30 && f0.some((n, j) => asked(`/discover/explore/trending-${['songs', 'albums', 'artists'][j]}`, 'window=30d') === n); i++) await page.waitForTimeout(100);
        await page.waitForTimeout(200);
        const f1 = ['songs', 'albums', 'artists'].map((k, i) => asked(`/discover/explore/trending-${k}`, 'window=30d') - f0[i]);
        const tries = await page.locator('#ex-trending-songs [data-hretry], #ex-trending-albums [data-hretry], #ex-trending-artists [data-hretry]').count();
        const all = [await chipsShown('trending-songs'), await chipsShown('trending-albums'), await chipsShown('trending-artists')];
        check(tries === 1 && f1.every((n) => n === 1), `${at}: all three Trending rows asked for this month, none answering: one line (${f1.join('/')} asked, ${tries} Try again)`);
        check(all[0] === 3 && !(await shown('trending-albums')) && !(await shown('trending-artists')), `${at}: …Trending songs, with the line, keeps its chips (the way back); the other two wait hidden (${all.join('/')})`);
        await page.screenshot({ path: path.join(SHOTS, `home-month-failed-${width}.png`) });
        state.fixtures['/discover/explore/trending-albums'] = ALBUMS; state.fixtures['/discover/explore/trending-songs'] = SONGS;
        await press(page.locator('#ex-trending-songs [data-win="7d"]')); // (the row with the line: the others are hidden)
        await page.locator('#ex-trending-albums .chip.on[data-win="7d"]').waitFor().catch(() => {});
        await page.locator('#ex-trending-albums .tile').first().waitFor().catch(() => {});
        await page.locator('#ex-trending-songs .srow').first().waitFor().catch(() => {});
        await page.locator('#ex-trending-artists [data-hretry]').waitFor().catch(() => {});
        await page.waitForTimeout(150);
        const wk = [await chipsShown('trending-songs'), await chipsShown('trending-albums'), await chipsShown('trending-artists')];
        check(await page.locator('#ex-trending-albums .tile').count() === 3, `${at}: …This week brings back Trending albums`);
        check(wk[0] === 3 && wk[1] === 3 && wk[2] === 0, `${at}: …and on This week the rows that answer have chips, the one still not answering none (${wk.join('/')})`);

        // Discover opened again: while a row that failed last time is asked again, its placeholder has no
        // chips either, so failing again moves nothing; a row that answered last time keeps them
        let holdArtists = true; state.delay = (v) => (holdArtists && v === '/discover/explore/trending-artists' ? 900 : 0);
        await fx.go(page, '/search');
        await page.locator('#ex-trending-artists .skeleton').waitFor();
        check(await chipsShown('trending-artists') === 0, `${at}: Discover again, Trending artists (failed last time) waits without window chips (${await chipsShown('trending-artists')})`);
        check(await chipsShown('trending-songs') === 3, `${at}: …Trending songs (answered last time) waits with them (${await chipsShown('trending-songs')})`);
        const headH = () => page.evaluate(() => Math.round(document.querySelector('#ex-trending-artists .section-head').getBoundingClientRect().height));
        const h0 = await headH();
        await page.locator('#ex-trending-artists [data-hretry]').waitFor();
        check(await headH() === h0, `${at}: …failing again, its head keeps its height (${h0} → ${await headH()})`);
        holdArtists = false; state.delay = 0;

        // See all of a row that didn't answer keeps the page's chips
        await fx.go(page, '/home/trending-artists');
        await page.locator('#hsfull [data-hretry]').waitFor().catch(() => {});
        const seeAllChips = await page.evaluate(() => [...document.querySelectorAll('#main [data-win]')].filter((b) => b.getClientRects().length).length);
        check(seeAllChips === 3, `${at}: See all of a row that didn't answer keeps its window chips (${seeAllChips})`);
        await fx.cleanCopy(page);
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // Edit Discover put From people you follow above the Trending rows, and every Pubky row fails on This
    // month: the line still goes in a Trending row, so its chips (the way back) stay on Discover; a
    // keyboard on those chips stays there when a later failure comes in
    for (const [width, mobile] of [[360, true], [1280, false]]) {
      const at = `${width} following first`;
      const layout = { body: { discover_layout: { value: { order: ['following', 'trending-songs', 'trending-albums', 'trending-artists'], hidden: [] } } } };
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/me/prefs': layout, '/discover/explore/trending-albums': ALBUMS, '/discover/explore/trending-songs': BUSY, '/discover/explore/trending-artists': BUSY, '/discover/explore/following': BUSY, ...Object.fromEntries(OTHERS.slice(1).map((k) => [`/discover/explore/${k}`, BUSY])) } });
      const shown = (name) => page.evaluate((n) => { const s = document.getElementById('ex-' + n); return !!s && !s.hidden && s.getClientRects().length > 0; }, name);
      const chipsShown = (name) => page.evaluate((n) => [...document.querySelectorAll(`#ex-${n} .section-head [data-win]`)].filter((b) => b.getClientRects().length).length, name);
      try {
        await fx.go(page, '/search');
        await page.locator('#ex-trending-albums .tile').first().waitFor();
        await page.locator('#ex-following [data-hretry]').waitFor();
        check(await shown('following') && !(await shown('trending-songs')), `${at}: on This week the line is in the first failed row on the page, From people you follow`);
        state.fixtures['/discover/explore/trending-albums'] = BUSY;
        let holdArtists = true; state.delay = (v) => (holdArtists && v === '/discover/explore/trending-artists' ? 1200 : 0);
        const press = (loc) => (mobile ? loc.tap() : loc.click());
        await press(page.locator('#ex-trending-albums [data-win="30d"]'));
        await page.locator('#ex-trending-songs [data-hretry]').waitFor().catch(() => {});
        if (!mobile) await page.locator('#ex-trending-songs [data-win="7d"]').focus();
        await page.waitForTimeout(1500); // (Trending artists' failure has come in)
        holdArtists = false; state.delay = 0;
        const tries = await page.locator(['trending-songs', 'trending-albums', 'trending-artists', ...OTHERS].map((k) => `#ex-${k} [data-hretry]`).join(', ')).count();
        check(tries === 1 && await shown('trending-songs') && !(await shown('following')) && !(await shown('trending-albums')) && !(await shown('trending-artists')), `${at}: This month, all failing: one line, in Trending songs; the others wait hidden (${tries} Try again)`);
        check(await chipsShown('trending-songs') === 3, `${at}: …Trending songs keeps its window chips, the way back (${await chipsShown('trending-songs')})`);
        if (!mobile) check(await page.evaluate(() => document.activeElement && document.activeElement.matches('#ex-trending-songs [data-win="7d"]')), `${at}: …the keyboard on its This week chip stays there when a later failure comes in`);
        state.fixtures['/discover/explore/trending-albums'] = ALBUMS;
        await press(page.locator('#ex-trending-songs [data-win="7d"]'));
        await page.locator('#ex-trending-albums .tile').first().waitFor().catch(() => {});
        check(await page.locator('#ex-trending-albums .chip.on[data-win="7d"]').isVisible(), `${at}: …and This week brings Trending albums back`);
        await page.screenshot({ path: path.join(SHOTS, `home-following-first-${width}.png`) });
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // This month, every Pubky row failing: Try again by keyboard, and this time every row answers.
    // The line goes and the keyboard is left on the row it was in (as on This week), with no page
    // error (the rows' answers drew no line; before, the empty list of failed rows threw)
    for (const width of [1280, 768]) {
      const at = `${width} This month, Try again answers`;
      const { context, page, state } = await fx.create(browser, width, { fixtures: { '/discover/explore/trending-albums': ALBUMS, '/discover/explore/trending-songs': BUSY, '/discover/explore/trending-artists': BUSY, ...Object.fromEntries(OTHERS.map((k) => [`/discover/explore/${k}`, BUSY])) } });
      try {
        await fx.go(page, '/search');
        await page.locator('#ex-trending-albums .tile').first().waitFor();
        state.fixtures['/discover/explore/trending-albums'] = BUSY;
        await page.locator('#ex-trending-albums [data-win="30d"]').click();
        await page.locator('#ex-trending-songs .chip.on[data-win="30d"]').waitFor();
        await page.locator('#ex-trending-songs [data-hretry]').waitFor();
        await page.waitForSelector('#ex-trending-albums[hidden]', { state: 'attached' });
        await page.waitForSelector('#ex-trending-artists[hidden]', { state: 'attached' });
        const tries = await page.locator(PUBKY_TRIES).count();
        check(tries === 1, `${at}: every Pubky row failing this month: one Try again (${tries})`);
        state.fixtures['/discover/explore/trending-songs'] = SONGS; state.fixtures['/discover/explore/trending-albums'] = ALBUMS; state.fixtures['/discover/explore/trending-artists'] = ALBUMS;
        for (const k of OTHERS) state.fixtures[`/discover/explore/${k}`] = okOther(k);
        await page.locator('#ex-trending-songs [data-hretry]').focus();
        await page.keyboard.press('Enter');
        await page.locator('#ex-trending-songs .srow').first().waitFor();
        await page.locator('#ex-trending-artists .tile').first().waitFor();
        await page.locator('#ex-new .srow, #ex-new .tile').first().waitFor();
        await page.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 2000 }).catch(() => {});
        const focus = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName}${a.id ? '#' + a.id : ''}` : 'none'; });
        check(focus === 'SECTION#ex-trending-songs', `${at}: …the keyboard is left on Trending songs, the row the line was in (${focus})`);
        check(await page.locator(PUBKY_TRIES).count() === 0 && await shown(page, 'trending-albums') && await shown(page, 'trending-artists') && await shown(page, 'following'), `${at}: …no line left, every row shows again`);
        check(await page.locator('#ex-trending-songs .chip.on[data-win="30d"]').isVisible(), `${at}: …still on This month, its chips back`);
        await page.screenshot({ path: path.join(SHOTS, `home-month-retried-${width}.png`) });
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
    // This month, Edit Discover put From people you follow above the Trending rows, and it fails while the
    // Trending rows still ask: its line waits for them, so it doesn't show in From people you follow
    // and then hop down to Trending songs when they fail too
    for (const [width, mobile] of [[1280, false], [360, true]]) {
      const at = `${width} following first, Trending asks`;
      const layout = { body: { discover_layout: { value: { order: ['following', 'trending-songs', 'trending-albums', 'trending-artists'], hidden: [] } } } };
      const { context, page, state } = await fx.create(browser, width, { mobile, fixtures: { '/me/prefs': layout, '/discover/explore/trending-albums': ALBUMS, '/discover/explore/trending-songs': SONGS, '/discover/explore/trending-artists': ALBUMS, ...Object.fromEntries(OTHERS.map((k) => [`/discover/explore/${k}`, BUSY])) } });
      try {
        await fx.go(page, '/search');
        await page.locator('#ex-trending-albums .tile').first().waitFor();
        await page.locator('#ex-following [data-hretry]').waitFor();
        for (const k of ['songs', 'albums', 'artists']) state.fixtures[`/discover/explore/trending-${k}`] = BUSY;
        // (the Trending rows answer 4 s late; From people you follow, asked again with Discover, at once)
        let hold = true; state.delay = (v) => (hold && v.startsWith('/discover/explore/trending-') ? 4000 : 0);
        const followed = page.waitForResponse((r) => r.url().includes('/discover/explore/following'));
        await (mobile ? page.locator('#ex-trending-albums [data-win="30d"]').tap() : page.locator('#ex-trending-albums [data-win="30d"]').click());
        await followed;
        await page.locator('#ex-trending-songs .chip.on[data-win="30d"]').waitFor();
        await page.waitForTimeout(150); // (its failure drawn, if it were to draw a line)
        const early = await page.locator('#ex-following [data-hretry]').count();
        const asking = await page.locator('#ex-trending-songs .skeleton').count();
        check(asking === 1 && early === 0, `${at}: From people you follow failed first: no line in it while Trending still asks (${early} Try again there, Trending songs ${asking ? 'asking' : 'answered'})`);
        hold = false;
        await page.locator('#ex-trending-songs [data-hretry]').waitFor();
        await page.waitForTimeout(200);
        const tries = await page.locator(PUBKY_TRIES).count();
        check(tries === 1 && !(await shown(page, 'following')), `${at}: …then all failing: one line, in Trending songs; From people you follow waits hidden (${tries} Try again)`);
        await page.screenshot({ path: path.join(SHOTS, `home-following-asks-${width}.png`) });
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      } catch (e) { check(false, `${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
