// Genres' "Your Pubky tags" when the node couldn't read the owner's tags (GET /tags failed) said
// "No tags yet. Add them on any song, album or artist page.", as if there were none. Now it says
// "Couldn’t read your Pubky tags: <reason>" with Try again; Try again draws the page again (focus on
// the new Try again when it fails again), and the tags the node now answers show. The genres from
// the files and the publish checkbox stay. A node with no tags still says "No tags yet", and a
// listener (always refused /tags) sees the page as before. At 1280, 1024 and 768 px.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-genres-tags-unread.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/genres-tags-unread-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const BUSY = { status: 500, body: { error: 'the node is busy' } };
const REFUSED = { status: 403, body: { error: 'that is the owner\'s: a listener\'s own are their bookmarks and collections' } };
const GENRES = { body: [{ id: 3, name: 'Jazz', albums: 1, tracks: 4 }] };
const TAGS = { body: { tags: [{ uri: 'track:1', label: 'chill', created_at: 1, synced: true, pending: false }, { uri: 'track:2', label: 'chill', created_at: 2, synced: true, pending: false }, { uri: 'album:7', label: 'road trip', created_at: 3, synced: false, pending: false }] } };

// The Your Pubky tags section and the page around it
const genresPage = (page) => page.evaluate(() => {
  const secs = [...document.querySelectorAll('#main .section')];
  const sec = secs.find((s) => (s.querySelector('h3') || {}).textContent === 'Your Pubky tags');
  const files = secs.find((s) => (s.querySelector('h3') || {}).textContent === 'From your files');
  if (!sec || !files) return null;
  const n = sec.querySelector('[data-failed]');
  return {
    text: sec.innerText.replace(/\s+/g, ' ').trim(),
    failed: n ? n.textContent.replace(/\s+/g, ' ').trim() : null,
    retry: !!(n && n.querySelector('[data-retry]')),
    chips: [...sec.querySelectorAll('[data-mytag]')].map((c) => c.dataset.mytag),
    genres: [...files.querySelectorAll('[data-genre]')].map((g) => g.querySelector('h3').textContent),
    box: !!document.querySelector('#genretags'),
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 1024, 768]) {
      // ---- the node reads the tags: they show, no failed notice ----
      {
        const what = `${w} read`;
        const { page, context, state } = await fx.create(browser, w, { fixtures: { '/library/genres': GENRES, '/tags': TAGS } });
        try {
          await fx.go(page, '/genres');
          const g = await until(() => genresPage(page));
          check(!!g, `${what}: Genres drew Your Pubky tags and From your files`);
          check(!!g && !g.failed, `${what}: no failed notice`);
          check(!!g && g.chips.join() === 'chill,road trip', `${what}: the tags show, most used first (${g && g.chips})`);
          await fx.cleanCopy(page);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- a node with none (the fixture's own answer): "No tags yet" ----
      {
        const what = `${w} none`;
        const { page, context, state } = await fx.create(browser, w, { fixtures: { '/library/genres': GENRES } });
        try {
          await fx.go(page, '/genres');
          const g = await until(() => genresPage(page));
          check(!!g && !g.failed, `${what}: no failed notice`);
          check(!!g && /No tags yet/.test(g.text), `${what}: "No tags yet" when there are none (${g && g.text})`);
          check(state.hits.some((x) => x.v === '/tags' && x.m === 'GET' && x.q === '?include_pending=1'), `${what}: the page asked for the tags (including pending)`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- the node couldn't read them: says so with Try again; Try again shows them ----
      {
        const what = `${w} unread`;
        const { page, context, state } = await fx.create(browser, w, { fixtures: { '/library/genres': GENRES, '/tags': BUSY } });
        try {
          await fx.go(page, '/genres');
          const g = await until(() => genresPage(page));
          check(!!g, `${what}: Genres drew`);
          check(!!g && g.failed === 'Couldn’t read your Pubky tags: the node is busy Try again', `${what}: Your Pubky tags says it couldn't be read (${g && JSON.stringify(g.failed)})`);
          check(!!g && g.retry, `${what}: it offers Try again`);
          check(!!g && !/No tags yet/.test(g.text), `${what}: no "No tags yet" for tags it couldn't read`);
          check(!!g && g.genres.join() === 'Jazz', `${what}: the genres from the files still show`);
          check(!!g && g.box, `${what}: the publish checkbox stays`);
          await page.screenshot({ path: path.join(shots, `unread-${w}.png`), fullPage: true });
          await fx.cleanCopy(page);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
          // Still failing: Enter on Try again draws the page again, the focus on the new Try again
          const asked = () => state.hits.filter((x) => x.v === '/tags' && x.m === 'GET').length;
          let n = asked();
          await page.locator('#main [data-failed] [data-retry]').focus();
          await page.keyboard.press('Enter');
          const again = await until(async () => (asked() > n ? page.evaluate(() => { const a = document.activeElement; return a && a.matches('#main [data-failed] [data-retry]') && a.isConnected ? a.textContent : null; }) : null));
          check(asked() > n, `${what}: Try again asked the node again`);
          check(again === 'Try again', `${what}: after a failed Try again the focus is on the new Try again (${JSON.stringify(again)})`);
          // The node answers again: Try again shows the tags
          state.fixtures['/tags'] = TAGS; n = asked();
          await page.locator('#main [data-failed] [data-retry]').click();
          const after = await until(async () => { const x = await genresPage(page); return x && x.chips.length ? x : null; });
          check(asked() > n, `${what}: the second Try again asked the node again`);
          check(!!after && !after.failed && after.chips.join() === 'chill,road trip', `${what}: Try again shows the tags (${after && after.chips})`);
          check(!state.errors.length, `${what}: no page errors after Try again ${state.errors.join('; ')}`);
          if (w === 1280) await page.screenshot({ path: path.join(shots, `retried-${w}.png`), fullPage: true });
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- a node that doesn't offer tags (its capabilities leave them out): nothing to read, as before ----
      {
        const what = `${w} no tags offered`;
        const info = { body: { name: 'Fixture node', offline: false, capabilities: ['library'], library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } };
        const { page, context, state } = await fx.create(browser, w, { fixtures: { '/info': info, '/library/genres': GENRES, '/tags': BUSY } });
        try {
          await fx.go(page, '/genres');
          const g = await until(() => genresPage(page));
          check(!!g && !g.failed, `${what}: no failed notice (${g && JSON.stringify(g.failed)})`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      // ---- a listener has tags of their own: a read that failed is said, and an empty one reads cleanly ----
      {
        const what = `${w} listener failed`;
        const { page, context, state } = await fx.create(browser, w, { role: 'listener', fixtures: { '/library/genres': GENRES, '/tags': BUSY } });
        try {
          await fx.go(page, '/genres');
          const g = await until(() => genresPage(page));
          check(!!g && !!g.failed, `${what}: the failed read is said (${g && JSON.stringify(g.failed)})`);
          check(!!g && !/No tags yet/.test(g.text), `${what}: not taken for having no tags`);
          check(!!g && g.genres.join() === 'Jazz', `${what}: the genres show`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
      {
        const what = `${w} listener empty`;
        const { page, context, state } = await fx.create(browser, w, { role: 'listener', fixtures: { '/library/genres': GENRES, '/tags': { body: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } } } });
        try {
          await fx.go(page, '/genres');
          const g = await until(() => genresPage(page));
          check(!!g && !g.failed, `${what}: no failed notice for a listener (${g && JSON.stringify(g.failed)})`);
          check(!!g && /No tags yet/.test(g.text), `${what}: Your Pubky tags reads cleanly`);
          check(!!g && g.genres.join() === 'Jazz', `${what}: the genres show`);
          check(!state.errors.length, `${what}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${what}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
