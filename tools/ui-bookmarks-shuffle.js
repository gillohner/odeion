// Bookmarks, a genre and a tag page have Shuffle beside their Play, as an album, an artist and a collection do.
// Before, Bookmarks had only "Play songs" and a genre only "Play all": shuffling them took Play, then
// the bar's shuffle (two presses, and the first song was always the list's first). A tag page had neither:
// its songs played one row at a time, or through Select › Play.
//   * Bookmarks with songs: Play songs (primary) then Shuffle (outline, the shuffle icon) on one row,
//     level with each other; Shuffle starts the bookmarked songs with shuffle on, Play songs with it off;
//   * a genre: Play all then Shuffle, the same; a tag page: Play songs then Shuffle, the same;
//   * a tag page with a song that plays nowhere here: the others play and the toast says what was left out;
//     no song that plays here (or Pubky didn't answer, or asks for a sign-in): no Play songs, no Shuffle; Try again on
//     a page with some songs missing: both are off until the new answer is drawn, then play that one's songs; a redraw that leaves one
//     song takes Shuffle away, and the keyboard on it goes to Play songs;
//   * one bookmarked song (or a genre of one song): no Shuffle, Play alone;
//   * Shuffle spins while the music starts, as every page's Play;
//   * nothing wider than the screen; on the narrowest phones Shuffle is its word only, as elsewhere.
//   * a tag page's Make a collection is "+ Collection" on a phone (its name stays Make a collection), so the head
//     keeps Play songs, Shuffle and it on one row at 360 and 412 px; before, it took a second row.
//     It is as tall as Play songs everywhere, and on a computer its text is Play songs' size too; before, it was
//     a small button (31 px, smaller text) beside the 38 px Play songs.
// At 1280, 1024 and 768 px, and the phone shell at 412 and 360 px. Isolated API fixtures; no node needed.
//   node tools/ui-bookmarks-shuffle.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'bookmarks-shuffle-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const tracks = Array.from({ length: 6 }, (_, i) => ({ ...fx.track, id: i + 1, title: i ? `Song ${i + 1}` : fx.track.title, canonical: `https://example.com/song/${i + 1}` }));
const favs = (ts) => ({ '/favourites': { body: { uris: ts.map((t) => `track:${t.id}`), tracks: ts, albums: [], artists: [], other: [] } } });
const genre = (ts) => ({ '/library/genres/5': { body: { genre: { id: 5, name: 'Jazz', albums: 1, tracks: ts.length }, albums: [], tracks: ts } } });
// (a tag page's songs as Pinakes and the node answer them: in the library by id, or known only by a link)
const taggedSong = (t) => ({ kind: 'track', title: t.title, artist: 'Fixture Artist', uri: t.canonical, page: t.canonical, in_library: { id: t.id }, plays_from: { service: 'library' } });
const elsewhere = { kind: 'track', title: 'Only on Pubky', artist: 'Someone', uri: 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000001', page: 'https://musicbrainz.org/recording/00000000-0000-4000-8000-000000000001' };
const tagAnswer = (items, more = {}) => ({ items, tags: [], ...more });
// (the page has only the songs' ids: Play reads each from the library, as the node answers it)
const trackReads = (ts) => Object.fromEntries(ts.map((t) => [`/library/tracks/${t.id}`, { body: t }]));
const tagged = (ts) => ({ '/home/tag': { body: tagAnswer(ts.map(taggedSong)) }, ...trackReads(ts) });

// The head's Play and Shuffle: where they are and how they look
const head = (page, play, shuffle) => page.evaluate(([play, shuffle]) => {
  const one = (sel) => { const b = document.querySelector(sel); if (!b || b.hidden) return null; const r = b.getBoundingClientRect(); const ic = b.querySelector(':scope > svg.ic'); return { primary: b.classList.contains('primary'), icon: ic && getComputedStyle(ic).display !== 'none' ? (ic.querySelector('use') || {}).getAttribute?.('href') : null, text: b.textContent.trim(), left: r.left, right: r.right, mid: r.top + r.height / 2, next: b.nextElementSibling ? b.nextElementSibling.id : null }; };
  return { play: one(play), shuffle: one(shuffle), sw: document.documentElement.scrollWidth, iw: innerWidth };
}, [play, shuffle]);
const shuffleOn = (page) => page.evaluate(() => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b ? b.getAttribute('aria-pressed') === 'true' : null; });
const queued = (page) => page.evaluate(() => { try { return (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length; } catch { return -1; } });

const PAGES = [
  ['Bookmarks', '/favourites', '#favplay', '#favshuffle', 'Play songs', favs],
  ['the genre', '/genre/5', '#gplay', '#gshuffle', 'Play all', genre],
  ['the tag page', '/tag/chill', '#tagplay', '#tagshuffle', 'Play songs', tagged],
];
const queuedIds = (page) => page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id).join(','));
// (a tag page drawn; `Play songs` and `Shuffle` as they stand once its rows are there)
const tagPage = async (page) => {
  const drawn = await page.waitForFunction(() => { const b = document.querySelector('#tagbody'); return !!b && b.children.length > 0 && !b.querySelector('.skeleton'); }, null, { timeout: 8000 }).then(() => true, () => false);
  if (!drawn) check(false, 'the tag page drew its answer');
  return head(page, '#tagplay', '#tagshuffle');
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 412, 360]) {
      for (const [what, route, play, shuffle, playWords, fixtures] of PAGES) {
        const at = `${width} ${what}`;
        // Six songs: Play and Shuffle
        {
          const { page, context, state } = await fx.create(browser, width, { tracks, mobile: width < 600, fixtures: fixtures(tracks) });
          try {
            await fx.go(page, route);
            const found = await page.locator(play).waitFor({ timeout: 5000 }).then(() => true, () => false);
            check(found, `${at}: ${playWords} is there`);
            if (!found) continue;
            const h = await head(page, play, shuffle);
            await page.screenshot({ path: path.join(SHOTS, `${what.replace(/\W+/g, '-')}-${width}.png`) });
            check(h.play.primary && h.play.text === playWords, `${at}: ${playWords} is the primary button (${h.play.text})`);
            check(!!h.shuffle, `${at}: Shuffle is beside it`);
            if (!h.shuffle) continue;
            check(!h.shuffle.primary, `${at}: Shuffle is an outline button, one primary per head`);
            check(h.shuffle.text === 'Shuffle', `${at}: its label is "Shuffle" (${h.shuffle.text})`);
            check(h.shuffle.icon === (width >= 380 ? '#i-shuffle' : null), `${at}: ${width >= 380 ? 'the shuffle icon' : 'its word only on the narrowest phones'} (${h.shuffle.icon})`);
            check(h.play.next === shuffle.slice(1) && Math.abs(h.play.mid - h.shuffle.mid) <= 1 && h.shuffle.left > h.play.right, `${at}: Shuffle comes right after ${playWords}, on its row (${h.play.mid} / ${h.shuffle.mid})`);
            check(h.shuffle.right <= width && h.sw <= h.iw, `${at}: nothing wider than the screen (right ${h.shuffle.right}, scrollWidth ${h.sw} / ${h.iw})`);
            // A tag page's Make a collection: "+ Collection" on a phone, on Play songs' row; its whole words elsewhere
            if (play === '#tagplay') {
              const mk = await page.evaluate(() => {
                const b = document.querySelector('#tagmkcol'); const p = document.querySelector('#tagplay'); if (!b || !p) return null;
                const r = b.getBoundingClientRect(); const pr = p.getBoundingClientRect();
                const seen = [...b.querySelectorAll(':scope > span')].filter((x) => getComputedStyle(x).display !== 'none').map((x) => x.textContent).join('') || b.textContent.trim();
                return { seen, name: b.getAttribute('aria-label') || b.textContent.trim(), icon: !!b.querySelector(':scope > svg.ic use[href="#i-plus"]'), mid: Math.round(r.top + r.height / 2), pmid: Math.round(pr.top + pr.height / 2), right: Math.round(r.right), h: Math.round(r.height), ph: Math.round(pr.height), fs: getComputedStyle(b).fontSize, pfs: getComputedStyle(p).fontSize };
              });
              const phone = width < 600;
              check(!!mk, `${at}: Make a collection is in the head`);
              if (mk) {
                check(mk.seen === (phone ? 'Collection' : 'Make a collection') && mk.icon, `${at}: Make a collection reads "${phone ? '+ Collection' : '+ Make a collection'}" (${mk.seen})`);
                check(mk.name === 'Make a collection', `${at}: its name is Make a collection (${mk.name})`);
                if (phone) {
                  check(Math.abs(mk.mid - mk.pmid) <= 1 && mk.right <= width, `${at}: it is on Play songs' row, inside the screen (${mk.mid} / ${mk.pmid}, right ${mk.right})`);
                  check(mk.h >= 44, `${at}: it is 44 px tall, level with them (${mk.h})`);
                }
                // One size of button in the head: as tall as Play songs everywhere, and its text on a computer
                check(Math.abs(mk.h - mk.ph) <= 1, `${at}: it is as tall as Play songs (${mk.h} / ${mk.ph})`);
                if (!phone) check(mk.fs === mk.pfs && Math.abs(mk.mid - mk.pmid) <= 1, `${at}: its text is Play songs' size, on its row (${mk.fs} / ${mk.pfs}, ${mk.mid} / ${mk.pmid})`);
              }
            }
            // Shuffle: the songs, shuffle on, and it spins while they start
            await page.click(shuffle);
            const spun = await page.waitForFunction((s) => { const el = document.querySelector(s); return el && el.classList.contains('starting'); }, shuffle, { timeout: 2000 }).then(() => true, () => false);
            check(spun, `${at}: Shuffle spins while the music starts`);
            await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length > 0, null, { timeout: 3000 }).catch(() => {});
            check(await queued(page) === tracks.length, `${at}: Shuffle queues the ${tracks.length} songs (${await queued(page)})`);
            check(await shuffleOn(page) === true, `${at}: Shuffle turns shuffle on`);
            // Play: the same songs, in order (shuffle off)
            await page.click(play);
            await page.waitForFunction(() => { const b = document.querySelector('#shufflebtn, [data-npt="shuffle"]'); return b && b.getAttribute('aria-pressed') === 'false'; }, null, { timeout: 3000 }).catch(() => {});
            check(await shuffleOn(page) === false, `${at}: ${playWords} plays in order (shuffle off)`);
            // (the queue is saved a moment after the press: wait for the list's order, up to 3 s)
            await page.waitForFunction((want) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id).join(',') === want, tracks.map((t) => t.id).join(','), { timeout: 3000 }).catch(() => {});
            const order = await page.evaluate(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id).join(','));
            check(order === tracks.map((t) => t.id).join(','), `${at}: ${playWords} queues the songs in the list's order (${order})`);
            check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
        // One song: Play alone
        {
          const { page, context } = await fx.create(browser, width, { tracks: tracks.slice(0, 1), mobile: width < 600, fixtures: fixtures(tracks.slice(0, 1)) });
          try {
            await fx.go(page, route);
            await page.locator(play).waitFor({ timeout: 5000 }).catch(() => {});
            const h = await head(page, play, shuffle);
            check(!!h.play && !h.shuffle, `${at}, one song: ${playWords} alone, no Shuffle`);
          } finally { await context.close(); }
        }
      }
      // A tag page: what plays here, what doesn't is said; nothing that plays, no head buttons
      {
        const at = `${width} the tag page`;
        const ts = tracks.slice(0, 3);
        {
          const { page, context, state } = await fx.create(browser, width, { tracks: ts, mobile: width < 600, fixtures: { '/home/tag': { body: tagAnswer([taggedSong(ts[0]), elsewhere, taggedSong(ts[1]), taggedSong(ts[2])]) }, ...trackReads(ts) } });
          try {
            await fx.go(page, '/tag/chill');
            const h = await tagPage(page);
            check(!!h.play && !!h.shuffle, `${at}, a song that plays nowhere here among three: Play songs and Shuffle are there`);
            await page.screenshot({ path: path.join(SHOTS, `tag-mixed-${width}.png`) });
            if (h.play) {
              await page.click('#tagplay');
              const told = await page.waitForFunction(() => /left out/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).then(() => page.textContent('#toast'), () => '');
              check(/1 song that can’t join this queue left out/.test(told), `${at}: the toast says the one left out (${told})`);
              await page.waitForFunction((want) => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).map((it) => it.track_id ?? it.id).join(',') === want, ts.map((t) => t.id).join(','), { timeout: 3000 }).catch(() => {});
              const order = await queuedIds(page);
              check(order === ts.map((t) => t.id).join(','), `${at}: Play songs queues the three that play, in the page's order (${order})`);
            }
            check(!state.errors.length, `${at}: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
        for (const [what, body] of [['only songs that play nowhere here', tagAnswer([elsewhere])], ['Pubky did not answer', { error: 'Pinakes: 502', items: [], tags: [] }], ['an error beside songs', { error: 'Pinakes: 502', items: ts.map(taggedSong), tags: [] }], ['a sign-in asked for beside songs', tagAnswer(ts.map(taggedSong), { needs: 'pubky', note: 'Sign in with Pubky Ring to see this.' })], ['no songs, an album only', tagAnswer([{ kind: 'album', title: 'An album', artist: 'Someone', uri: 'https://example.com/album/1' }])]]) {
          const { page, context, state } = await fx.create(browser, width, { tracks: ts, mobile: width < 600, fixtures: { '/home/tag': { body } } });
          try {
            await fx.go(page, '/tag/chill');
            const h = await tagPage(page);
            check(!h.play && !h.shuffle, `${at}, ${what}: no Play songs, no Shuffle`);
            check(!state.errors.length, `${at}, ${what}: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
        // Some of it missing, Try again: off while it asks (a press plays nothing), then on for the new answer's songs
        {
          const { page, context, state } = await fx.create(browser, width, { tracks: ts, mobile: width < 600, fixtures: trackReads(ts) });
          try {
            let n = 0; let release; const gate = new Promise((r) => { release = r; });
            await context.route('**/v1/home/tag?*', async (r) => {
              const first = ++n === 1;
              if (!first) await Promise.race([gate, sleep(10000)]);
              const body = first ? tagAnswer([taggedSong(ts[0]), taggedSong(ts[1])], { partial: true }) : tagAnswer([taggedSong(ts[2]), taggedSong(ts[1])]);
              r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
            });
            const off = () => page.evaluate(() => ['tagplay', 'tagshuffle'].map((id) => { const b = document.getElementById(id); return !!b && !b.hidden && b.disabled; }).join(','));
            await fx.go(page, '/tag/chill');
            const h = await tagPage(page);
            check(!!h.play && !!h.shuffle && (await off()) === 'false,false', `${at}, some of it missing: Play songs and Shuffle are there for what came`);
            await page.click('#tagbody [data-hretry]');
            await page.waitForSelector('#tagbody .skeleton', { timeout: 5000 }).catch(() => {});
            check((await off()) === 'true,true', `${at}, Try again: Play songs and Shuffle are off while it asks (${await off()})`);
            // (a press that is taken marks its button busy at once; seen by an observer, it can be over before the next look)
            const taken = await page.evaluate(async () => { const b = document.querySelector('#tagplay'); if (!b) return false; let seen = false; const o = new MutationObserver(() => { seen = seen || b.classList.contains('is-busy') || b.classList.contains('starting'); }); o.observe(b, { attributes: true }); b.click(); await new Promise((r) => setTimeout(r, 300)); o.disconnect(); return seen; });
            check(!taken, `${at}: a press while it asks is not taken`);
            release();
            await tagPage(page);
            check((await off()) === 'false,false', `${at}, Try again answered: both are on again (${await off()})`);
            await page.click('#tagplay', { timeout: 5000 }).catch(() => {});
            await page.waitForFunction(() => (JSON.parse(localStorage.getItem('pm.browserQueue') || '[]') || []).length > 0, null, { timeout: 5000 }).catch(() => {});
            const order = await queuedIds(page);
            check(order === '3,2', `${at}: Play songs then queues the new answer's songs (${order})`);
            check(!state.errors.length, `${at}, Try again: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
        // Redrawn in place (Pubky still finding the songs): two songs, then one. Shuffle goes; the keyboard on it is on Play songs
        if (width >= 600) {
          const { page, context, state } = await fx.create(browser, width, { tracks: ts, fixtures: trackReads(ts) });
          try {
            let n = 0; let release; const gate = new Promise((r) => { release = r; });
            await context.route('**/v1/home/tag?*', async (r) => {
              n++;
              if (n > 1) await Promise.race([gate, sleep(10000)]);
              const body = n === 1 ? tagAnswer([taggedSong(ts[0]), taggedSong(ts[1])], { identity_pending: true }) : tagAnswer([taggedSong(ts[0])]);
              r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
            });
            await fx.go(page, '/tag/chill');
            const h = await tagPage(page);
            check(!!h.shuffle, `${at}, redraw: two songs first, Shuffle is there`);
            await page.focus('#tagshuffle').catch(() => {});
            release();
            const moved = await page.waitForFunction(() => { const s = document.querySelector('#tagshuffle'); return !!s && s.hidden && !!document.activeElement && document.activeElement.id === 'tagplay'; }, null, { timeout: 5000 }).then(() => true, () => false);
            const now = await page.evaluate(() => (document.activeElement || {}).id || document.activeElement.tagName);
            check(moved, `${at}, redraw to one song: Shuffle goes and the keyboard is on Play songs (${now})`);
            check(!state.errors.length, `${at}, redraw: no page errors ${state.errors.join(' | ')}`);
          } finally { await context.close(); }
        }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${passed} ok, ${failed} FAIL` : `${passed} ok, all ok`);
  process.exit(failed ? 1 : 0);
})();
