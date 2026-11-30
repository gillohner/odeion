// The Genres page's "Publish my files’ genres as tags" switch. It showed to everyone on
// every Genres page: to a listener, whose change the node refuses ("that is the owner's"), and to
// an owner whose library has no songs, above "No genres yet" and its Add music, with nothing to
// publish. Now it shows only to the owner, and only when the library has songs or genres, when the
// setting is already on (so it can be turned off), or when the node didn't say how many songs it
// has. Turning it on or off still sends genre_tags. At 1280, 1024, 768, 412 and 360 px (and in the
// Android app). It saves at once, so it is a switch row as in Settings (its name, a short help line,
// the switch at the row's end), not a 13 px checkbox before a sentence; screen readers hear a switch
// named "Publish my files’ genres as tags". On a phone the switch takes a 44 px tap like every other
// switch: a thumb 20 px below its middle still turns it on.
// It saves where it stands, as Settings' switches do: Space with the keyboard leaves the focus on it
// and the page is not drawn again (it was: the focus fell to the page's top). Turned on, the
// genres the node just made tags show under "Your Pubky tags" at once (only those chips drawn
// again), and two quick changes whose first save fails late leave the switch on the node's value.
// Those tags read again: only the newest answer draws (an older one coming in last is dropped), a
// chip that has the focus keeps it, and a read that fails says so under the chips with Try again.
// The page's own notice that the tags couldn't be read: its Try again reads them again in place too.
//   node tools/ui-genres-publish.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'genres-publish-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const stats = (tracks) => ({ body: { tracks, albums: 0, artists: 0, files: tracks, missing_files: 0, total_duration_ms: 0 } });
const genres = { body: [{ id: 3, name: 'Jazz', albums: 1, tracks: 4 }] };
const settings = (on) => ({ body: { contact: '', discovery: false, token_replaceable: true, genre_tags: on } });
const CASES = [
  { name: 'owner-genres', fixtures: { '/library/genres': genres }, box: true, toggle: true },
  { name: 'owner-songs-no-genres', fixtures: { '/library/stats': stats(4) }, box: true },
  { name: 'owner-no-songs', fixtures: { '/library/stats': stats(0) }, box: false },
  { name: 'owner-no-songs-on', fixtures: { '/library/stats': stats(0), '/node/settings': settings(true) }, box: true, checked: true, toggle: true },
  { name: 'owner-stats-fail', fixtures: { '/library/stats': { body: { error: 'busy' }, status: 503 } }, box: true },
  { name: 'listener-genres', role: 'listener', fixtures: { '/library/genres': genres }, box: false },
  { name: 'listener-no-songs', role: 'listener', fixtures: { '/library/stats': stats(0) }, box: false },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[1280, false], [1024, false], [768, false], [412, false], [360, false], [360, true]]) {
      const phone = width < 600; const at = `${width}${android ? ' android' : ''}`;
      for (const c of CASES) {
        const { page, context, state } = await fx.create(browser, width, { fixtures: c.fixtures, ...(c.role ? { role: c.role } : {}), ...(phone ? { mobile: true } : {}) });
        try {
          if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
          await fx.go(page, '/genres');
          const drawn = await page.waitForFunction(() => [...document.querySelectorAll('.main h3')].some((h) => h.textContent === 'From your files'), null, { timeout: 8000 }).then(() => true, () => false);
          check(drawn, `${at} ${c.name}: the Genres page is drawn`);
          if (!drawn) continue;
          const g = await page.evaluate(() => {
            const box = document.querySelector('#genretags');
            const row = box && box.closest('.set-row');
            return { box: !!box && !!box.offsetParent, checked: !!box && box.checked, tags: [...document.querySelectorAll('.main h3')].some((h) => h.textContent === 'Your Pubky tags'),
              sw: !!box && box.classList.contains('switch') && getComputedStyle(box).appearance === 'none', end: !!row && !!box && Math.abs(row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight) - (box.getBoundingClientRect().right + parseFloat(getComputedStyle(box).marginRight))) < 1.5,
              card: !!row && !!row.closest('.set-rows') };
          });
          check(g.box === c.box, `${at} ${c.name}: the publish switch is ${c.box ? 'shown' : 'not shown'} (${g.box ? 'shown' : 'not shown'})`);
          if (c.box) {
            check(g.checked === !!c.checked, `${at} ${c.name}: it is ${c.checked ? 'on' : 'off'}, as the setting says`);
            check(g.sw && g.card && g.end, `${at} ${c.name}: it is a switch at the end of a Settings-style row (switch ${g.sw}, row ${g.card}, at its end ${g.end})`);
            const named = await page.getByRole('switch', { name: 'Publish my files’ genres as tags', exact: true }).count();
            check(named === 1, `${at} ${c.name}: a screen reader hears a switch named "Publish my files’ genres as tags" (${named})`);
          }
          if (!c.role) check(g.tags, `${at} ${c.name}: Your Pubky tags still shows`);
          const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          check(o <= 0, `${at} ${c.name}: nothing wider than the screen (${o})`);
          await page.screenshot({ path: path.join(SHOTS, `${c.name}-${width}${android ? '-android' : ''}.png`) });
          let row = null;
          if (phone && g.box) {
            row = await page.evaluate(() => { const b = document.querySelector('#genretags').getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2; return { x, y, low: document.elementFromPoint(x, y + 20)?.id, high: document.elementFromPoint(x, y - 20)?.id }; });
            check(row.low === 'genretags' && row.high === 'genretags', `${at} ${c.name}: the switch takes a 44 px tap (20 px below its middle: ${row.low}, above: ${row.high})`);
          }
          if (c.toggle && g.box) {
            const want = !c.checked;
            // On a phone: a press 20 px below the switch's middle (inside its 44 px reach, outside its
            // 20 px box). A mouse press, not touchscreen.tap: Chromium's touch adjustment would snap a
            // tap that misses onto the nearby switch and hide a short reach.
            if (row) await page.mouse.click(row.x, row.y + 20); else await page.locator('#genretags').setChecked(want);
            let sent; for (let i = 0; i < 40 && !sent; i++) { sent = state.hits.find((h) => h.v === '/node/settings' && h.m === 'PUT'); if (!sent) await page.waitForTimeout(100); }
            check(!!sent && JSON.parse(sent.body).genre_tags === want, `${at} ${c.name}: ${row ? 'a tap 20 px below the switch turning' : 'turning'} it ${want ? 'on' : 'off'} sends genre_tags ${want} (${sent && sent.body})`);
          }
          if (c.toggle && g.box && !phone) {
            // With the keyboard: Space turns it back, the page is not drawn again (no flash, no second
            // read of the genres) and the focus stays on the switch, as on Settings' switches
            const puts = state.hits.filter((h) => h.v === '/node/settings' && h.m === 'PUT').length;
            const reads = state.hits.filter((h) => h.v === '/library/genres').length;
            await page.focus('#genretags'); await page.keyboard.press('Space');
            for (let i = 0; i < 40 && state.hits.filter((h) => h.v === '/node/settings' && h.m === 'PUT').length === puts; i++) await page.waitForTimeout(100);
            await page.waitForTimeout(800);
            const k = await page.evaluate(() => ({ focus: document.activeElement && document.activeElement.id, on: document.querySelector('#genretags')?.checked }));
            const again = state.hits.filter((h) => h.v === '/library/genres').length - reads;
            check(k.focus === 'genretags' && k.on === !!c.checked && again === 0, `${at} ${c.name}: Space with the keyboard turns it back, keeps the focus on it and draws nothing again (focus ${k.focus}, on ${k.on}, reads again ${again})`);
          }
          check(!state.errors.length, `${at} ${c.name}: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }
    // After a save, nothing on the page goes stale or wrong (at 1280 and on a phone):
    // (a) turning it on makes the genres tags on the node at once: "Your Pubky tags" shows them
    // without reopening the page (it kept "No tags yet"); (b) on, then off again quickly, the first
    // save failing slowly after the second was saved: the switch ends on what the node has (off),
    // not flipped to the opposite (on)
    for (const [width, phone] of [[1280, false], [360, true]]) {
      {
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': genres }, ...(phone ? { mobile: true } : {}) });
        try {
          await page.route((u) => u.pathname === '/v1/node/settings', (r) => {
            if (r.request().method() !== 'PUT') return r.fallback();
            // (the node publishes the genres while it saves: /tags lists them from now on)
            state.fixtures['/tags'] = { body: { tags: [{ label: 'jazz', uri: 'pubky://fixture/pub/pubky.app/tags/1' }] } };
            return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
          });
          await fx.go(page, '/genres');
          await page.waitForSelector('#genretags', { timeout: 8000 });
          const before = await page.locator('[data-mytag]').count();
          await page.locator('#genretags').click();
          const shown = await page.waitForSelector('[data-mytag="jazz"]', { timeout: 3000 }).then(() => true, () => false);
          const reads = state.hits.filter((h) => h.v === '/library/genres').length;
          const f = await page.evaluate(() => document.activeElement && document.activeElement.id);
          check(before === 0 && shown && reads === 1 && f === 'genretags', `${width}: turning it on shows the genres just made tags under Your Pubky tags, the rest of the page not drawn again (chips before ${before}, jazz shown ${shown}, genres read ${reads}, focus ${f})`);
          if (shown) { await page.locator('[data-mytag="jazz"]').click(); const v = await page.waitForFunction(() => location.pathname === '/tag/jazz', null, { timeout: 3000 }).then(() => true, () => false); const at = await page.evaluate(() => location.pathname); check(v, `${width}: the new chip opens its tag, as the others do (${at})`); }
          check(!state.errors.length, `${width} chips after a save: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      {
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': genres }, ...(phone ? { mobile: true } : {}) });
        try {
          let puts = 0; let failAt = Infinity;
          await page.route((u) => u.pathname === '/v1/node/settings', async (r) => {
            if (r.request().method() !== 'PUT') return r.fallback();
            const n = ++puts;
            // the first save (on) fails, slowly, after the second (off) was saved
            if (n === 1) { await new Promise((res) => setTimeout(res, 1200)); failAt = Date.now(); return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) }); }
            state.fixtures['/node/settings'] = settings(false);
            return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
          });
          await fx.go(page, '/genres');
          await page.waitForSelector('#genretags', { timeout: 8000 });
          await page.locator('#genretags').click(); await page.waitForTimeout(150); await page.locator('#genretags').click();
          // (until the switch was set after the failed save: the page read the setting again, or 4 s)
          for (let i = 0; i < 40 && !state.hits.some((h) => h.v === '/node/settings' && h.m === 'GET' && h.at >= failAt); i++) await page.waitForTimeout(100);
          await page.waitForTimeout(400);
          const on = await page.evaluate(() => document.querySelector('#genretags')?.checked);
          check(puts === 2 && on === false, `${width}: on and off again quickly, the first save failing after the second was saved: the switch ends off, as the node has it (saves ${puts}, on ${on})`);
          check(!state.errors.length, `${width} two quick saves: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      {
        // (c) Genres drawn again while a slow save turning it on is on its way (Home, then Back):
        // the page reads the setting before the save is in and draws the switch off; once the save
        // is in, the switch on screen shows on, as the node has it
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': genres }, ...(phone ? { mobile: true } : {}) });
        try {
          let doneAt = Infinity;
          await page.route((u) => u.pathname === '/v1/node/settings', async (r) => {
            if (r.request().method() !== 'PUT') return r.fallback();
            await new Promise((res) => setTimeout(res, 1500)); doneAt = Date.now();
            return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
          });
          await fx.go(page, '/genres');
          await page.waitForSelector('#genretags', { timeout: 8000 });
          await page.locator('#genretags').click();
          const home = await page.evaluate(() => { const b = [...document.querySelectorAll('a, button')].find((e) => e.textContent.trim() === 'Home' && e.offsetParent); if (b) b.click(); return !!b; });
          await page.waitForFunction(() => location.pathname !== '/genres', null, { timeout: 3000 }).catch(() => {});
          await page.goBack();
          const back = await page.waitForSelector('#genretags', { timeout: 3000 }).then(() => true, () => false);
          const early = back && await page.evaluate(() => document.querySelector('#genretags').checked);
          for (let i = 0; i < 40 && Date.now() < doneAt + 500; i++) await page.waitForTimeout(100);
          const on = await page.evaluate(() => document.querySelector('#genretags')?.checked);
          check(home && back && early === false && on === true, `${width}: Genres drawn again during a slow save turning it on: the switch on screen ends on (Home ${home}, back ${back}, drawn off ${early === false}, on ${on})`);
          check(!state.errors.length, `${width} drawn again during a save: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      {
        // (d) The tags read again after quick changes (on, off, on) answered out of order: the older
        // read comes in last and is dropped (it drew the older chips over the newer ones), and the
        // chip the keyboard is on keeps the focus when the chips are drawn again (it fell to the page)
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': genres }, ...(phone ? { mobile: true } : {}) });
        try {
          const tag = (label, n) => ({ label, uri: `pubky://fixture/pub/pubky.app/tags/${n}` });
          let reads = 0;
          await page.route((u) => u.pathname === '/v1/tags', async (r) => {
            if (r.request().method() !== 'GET') return r.fallback();
            const n = ++reads;
            if (n === 2) await new Promise((res) => setTimeout(res, 1500));
            if (n === 3) await new Promise((res) => setTimeout(res, 400));
            const tags = n === 1 ? [tag('chill', 1), tag('rock', 4)] : n === 2 ? [tag('chill', 1), tag('rock', 4), tag('jazz', 2)] : [tag('chill', 1), tag('rock', 4), tag('jazz', 2), tag('blues', 3)];
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags }) });
          });
          await page.route((u) => u.pathname === '/v1/node/settings', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) : r.fallback()));
          await fx.go(page, '/genres');
          await page.waitForSelector('[data-mytag="rock"]', { timeout: 8000 });
          for (let i = 0; i < 3; i++) { await page.locator('#genretags').click(); await page.waitForTimeout(60); }
          // (the second chip, so focusing the first chip after each draw wouldn't pass)
          await page.focus('[data-mytag="rock"]');
          for (let i = 0; i < 30 && reads < 3; i++) await page.waitForTimeout(100);
          await page.waitForTimeout(2000);
          const d = await page.evaluate(() => ({ chips: [...document.querySelectorAll('#mytags [data-mytag]')].map((c) => c.dataset.mytag).join(','), focus: document.activeElement?.dataset?.mytag || document.activeElement?.tagName }));
          check(reads === 3 && d.chips === 'chill,rock,jazz,blues', `${width}: on, off and on again quickly, the older tags read answering last: the newest chips stay (reads ${reads}, chips ${d.chips})`);
          check(d.focus === 'rock', `${width}: the chip the keyboard is on keeps the focus when the chips are drawn again (focus ${d.focus})`);
          check(!state.errors.length, `${width} tags read out of order: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      {
        // (e) The tags read again after turning it on fails: the chips shown stay, a notice under
        // them says the tags couldn't be read, with Try again (it said nothing); Try again with the
        // keyboard reads them again, the new chip shows, the notice goes and the focus is on a chip
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': genres }, ...(phone ? { mobile: true } : {}) });
        try {
          const tag = (label, n) => ({ label, uri: `pubky://fixture/pub/pubky.app/tags/${n}` });
          let reads = 0;
          await page.route((u) => u.pathname === '/v1/tags', (r) => {
            if (r.request().method() !== 'GET') return r.fallback();
            const n = ++reads;
            if (n === 2) return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'the node is busy' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: n === 1 ? [tag('chill', 1)] : [tag('chill', 1), tag('jazz', 2)] }) });
          });
          await page.route((u) => u.pathname === '/v1/node/settings', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) : r.fallback()));
          await fx.go(page, '/genres');
          await page.waitForSelector('[data-mytag="chill"]', { timeout: 8000 });
          await page.locator('#genretags').click();
          const said = await page.waitForSelector('#mytags [data-failed] [data-retry]', { timeout: 3000 }).then(() => true, () => false);
          const e = await page.evaluate(() => ({ text: document.querySelector('#mytags [data-failed]')?.textContent.replace(/\s+/g, ' ').trim(), chips: [...document.querySelectorAll('#mytags [data-mytag]')].map((c) => c.dataset.mytag).join(',') }));
          check(said && /Couldn’t read your Pubky tags: the node is busy/.test(e.text || '') && e.chips === 'chill', `${width}: the tags read again failing says so under the chips, with Try again (notice "${e.text}", chips ${e.chips})`);
          if (said) {
            await page.focus('#mytags [data-retry]'); await page.keyboard.press('Enter');
            const shown = await page.waitForSelector('#mytags [data-mytag="jazz"]', { timeout: 3000 }).then(() => true, () => false);
            const t = await page.evaluate(() => ({ notice: !!document.querySelector('#mytags [data-failed]'), focus: document.activeElement?.dataset?.mytag || document.activeElement?.tagName }));
            check(shown && !t.notice && reads === 3 && ['chill', 'jazz'].includes(t.focus), `${width}: Try again reads the tags again: the new chip shows, the notice goes, the focus is on a chip (jazz ${shown}, notice ${t.notice}, reads ${reads}, focus ${t.focus})`);
          }
          check(!state.errors.length, `${width} tags read failing: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      {
        // (f) The page drawn with its tags unread: its Try again reads them again in place, as after a
        // save (it drew the whole page again from its skeleton): the chips show, Genres isn't read again
        const { page, context, state } = await fx.create(browser, width, { fixtures: { '/library/genres': genres }, ...(phone ? { mobile: true } : {}) });
        try {
          let reads = 0;
          await page.route((u) => u.pathname === '/v1/tags', (r) => {
            if (r.request().method() !== 'GET') return r.fallback();
            if (++reads === 1) return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'the node is busy' }) });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [{ label: 'chill', uri: 'pubky://fixture/pub/pubky.app/tags/1' }] }) });
          });
          await fx.go(page, '/genres');
          const said = await page.waitForSelector('#mytags [data-failed] [data-retry]', { timeout: 8000 }).then(() => true, () => false);
          const genresRead = state.hits.filter((h) => h.v === '/library/genres').length;
          if (said) await page.locator('#mytags [data-retry]').click();
          const shown = said && await page.waitForSelector('#mytags [data-mytag="chill"]', { timeout: 3000 }).then(() => true, () => false);
          await page.waitForTimeout(300);
          const again = state.hits.filter((h) => h.v === '/library/genres').length - genresRead;
          check(said && shown && again === 0, `${width}: the page's own "Couldn’t read your Pubky tags" Try again reads them again in place (notice ${said}, chip ${shown}, Genres read again ${again})`);
          check(!state.errors.length, `${width} Try again in place: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
