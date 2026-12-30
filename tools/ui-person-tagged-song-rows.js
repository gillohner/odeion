// A person's Recently tagged: the songs they tagged that have a page here are song rows, as on a tag
// page or in Search (▶ plays it, ⋯ queues it, tags it or adds it to a collection); albums, artists,
// collections and links stay rows that open where they lead, under the songs. At 1280, 768 and 412 px (phone):
//   * a library song and a MusicBrainz song are [data-srow] rows with ⋯ (▶ on desktop; a phone's row plays),
//     the album and the link keep their [data-ptagged] numbers, the link its external mark;
//   * ▶ (a phone: the row) plays the song: the player shows it; ▶ on a song known only by its MusicBrainz
//     address asks the node where it plays (/discover/play), it never queues the web address;
//   * ⋯ has Play next, Add to queue, Add to collection… and Tag…; Add to queue queues the song;
//   * 12 px between the songs and the rows under them;
//   * a song's title opens its page; the album row opens the album page; the link opens on the web;
//   * the section drawn again after Try again (its first read failed) has working song rows too;
//   * nothing is wider than the screen.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-person-tagged-song-rows.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'person-tagged-song-rows-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 12000) => { const end = Date.now() + timeout; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

const PK = 'pk' + 'a'.repeat(50);
const MB = 'https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333';
const LINK = 'https://example.com/notes';
const tagged = [
  { kind: 'song', id: 'lib-1', track_id: 1, title: 'Journey Through Time', subtitle: 'Sefa, Dr. Peacock', album: 'Journey' },
  { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa' },
  { kind: 'song', title: 'MB Recording', subtitle: 'Someone', uri: MB },
  { kind: 'other', title: 'Liner Notes', page: LINK },
  { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: 'Hardcore' },
  { kind: 'Collection', title: 'Night Mix', page: `pubky://${'b'.repeat(52)}/pub/social/v1/posts/0035WKVKQDHSC` },
];
const person = { id: PK, name: 'Alice', known: true, you: false, following: false, followed_by: false, follow_known: true, followers: 3, following_count: 5, bio: 'Synth and classical.', profile_url: `https://pubky.app/profile/${PK}`, links: [], tags: [['ambient', 4]], tagged };
const ME = { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'collections'] };

const rows = (page) => page.evaluate(() => {
  const sec = document.querySelector('#ptaggedSec');
  const all = (s) => [...(sec ? sec.querySelectorAll(s) : [])];
  const vis = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  return {
    songs: all('[data-srow]').map((r) => ({ name: r.querySelector('.name')?.textContent.trim(), play: vis(r.querySelector('[data-splay]')), more: vis(r.querySelector('[data-smore]')), link: r.querySelector('[data-ssong]')?.getAttribute('href') || null })),
    others: all('[data-ptagged]').map((r) => ({
      k: r.dataset.ptagged,
      name: r.querySelector('.name')?.textContent.trim(),
      ext: !!r.querySelector('svg') && r.lastElementChild?.tagName.toLowerCase() === 'svg',
      pubkyBadge: !!r.querySelector('.src-badge, [title="pubky"]'),
      mono: !!r.querySelector('.thumb.mono'),
      roundMono: !!r.querySelector('.thumb.mono.round'),
      avatarSvg: !!r.querySelector('.avatar svg'),
    })),
    gap: (() => { const l = sec ? [...sec.querySelectorAll(':scope > .list')] : []; return l.length === 2 ? Math.round(l[1].getBoundingClientRect().top - l[0].getBoundingClientRect().bottom) : null; })(),
    songsFirst: (() => { const s = all('[data-srow]').pop(); const o = all('[data-ptagged]')[0]; return !s || !o || !!(s.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_FOLLOWING); })(),
    wide: Math.max(document.documentElement.scrollWidth - innerWidth, (document.querySelector('#main')?.scrollWidth || 0) - (document.querySelector('#main')?.clientWidth || 0)),
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, mobile] of [[1280, false], [768, false], [412, true]]) {
      const at = `${w}${mobile ? '-phone' : ''}`;
      let fail = false; // the first read of the person fails, for the Try again check
      const { context, page, state } = await fx.create(browser, w, {
        role: 'owner', mobile, tracks: [fx.track, fx.track2], collections: [fx.summary],
        fixtures: { '/me': { body: ME }, '/pubky': { body: { user: 'pb' + 'o'.repeat(50) } }, [`/shared/${PK}/playlists`]: { body: [] } },
      });
      try {
        await context.addInitScript(() => { window.__opened = []; window.open = (u) => { window.__opened.push(String(u)); return null; }; });
        await context.route(`**/v1/profiles/${PK}`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fail ? { ...person, tagged: [], tagged_error: 'Pubky did not answer.' } : person) }));

        await fx.go(page, `/person/${PK}`);
        await until(() => page.evaluate(() => document.querySelectorAll('#ptaggedSec [data-srow]').length === 2));
        await page.locator('#ptaggedSec').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `person-tagged-${at}.png`) });
        const r = await rows(page);
        check(r.songs.length === 2 && r.songs[0].name === 'Journey Through Time' && r.songs[1].name === 'MB Recording', `${at}: both tagged songs are song rows (${JSON.stringify(r.songs.map((s) => s.name))})`);
        check(r.songs.every((s) => s.more), `${at}: every tagged song row has ⋯`);
        if (!mobile) check(r.songs.every((s) => s.play), `${at}: every tagged song row has ▶`);
        check(r.songs[0].link === '/song/lib-1' && /^\/song\/mb-33333333/.test(r.songs[1].link || ''), `${at}: song titles link to their pages (${r.songs.map((s) => s.link)})`);
        check(JSON.stringify(r.others.map((o) => [o.k, o.name])) === JSON.stringify([['1', 'Journey'], ['3', 'Liner Notes'], ['4', 'Sefa'], ['5', 'Night Mix']]), `${at}: album, link, artist, and collection stay rows with their own numbers (${JSON.stringify(r.others)})`);
        check(r.others[1] && r.others[1].ext && !r.others[0].ext && !r.others[2].ext && !r.others[3].ext, `${at}: only the link has the external mark`);
        check(r.others.every((o) => !o.pubkyBadge), `${at}: non-song tagged rows without art do not show a stray music-note pubky badge (${JSON.stringify(r.others)})`);
        check(r.others[0].mono && !r.others[0].roundMono && r.others[2].roundMono && r.others[3].avatarSvg && r.others[1].avatarSvg, `${at}: album/artist/collection/link rows without art show kind-appropriate thumbs/avatars (${JSON.stringify(r.others)})`);
        check(r.songsFirst, `${at}: the songs come first, the other rows under them`);
        check(r.gap === 12, `${at}: 12 px between the songs and the rows under them (${r.gap})`);
        check(r.wide <= 0, `${at}: nothing wider than the screen (${r.wide})`);

        // ⋯: the song's menu, as anywhere else
        await page.locator('#ptaggedSec [data-srow="0"] [data-smore]').click();
        const menu = await until(() => page.evaluate(() => { const m = [...document.querySelectorAll('[role="menu"], .menu, .sheet')].find((x) => x.getClientRects().length); return m ? [...m.querySelectorAll('button, [role="menuitem"]')].map((b) => b.textContent.trim()) : null; }), 12000);
        check(!!menu && ['Play next', 'Add to queue'].every((w) => menu.includes(w)) && menu.some((t) => /^Add to collection/.test(t)) && menu.some((t) => /^Tag/.test(t)), `${at}: ⋯ has Play next, Add to queue, Add to collection… and Tag… (${JSON.stringify(menu)})`);
        await page.getByRole('menuitem', { name: 'Add to queue' }).click({ timeout: 12000 });
        const queued = await until(() => page.evaluate(() => [...document.querySelectorAll('.toast, [role="status"], [role="alert"]')].some((el) => /queue/i.test(el.textContent))), 15000);
        check(!!queued, `${at}: ⋯ › Add to queue queues the tagged song`);
        await sleep(200);

        // ▶ (a phone: the row) plays it
        if (mobile) await page.locator('#ptaggedSec [data-srow="0"] .grow').click({ position: { x: 4, y: 4 } });
        else await page.locator('#ptaggedSec [data-srow="0"] [data-splay]').click();
        const playing = await until(() => page.evaluate(() => /Journey Through Time/.test(document.querySelector('.player, #player, footer')?.textContent || '')), 15000);
        check(!!playing, `${at}: ${mobile ? 'a tap on the row' : '▶'} plays the tagged song`);

        // ▶ on the song known only by its MusicBrainz address: the node is asked where it plays
        if (!mobile) {
          const n0 = state.hits.length;
          const dpResp = page.waitForResponse((r) => new URL(r.url()).pathname === '/v1/discover/play', { timeout: 15000 });
          await page.locator('#ptaggedSec [data-srow="1"] [data-splay]').click();
          const asked = await until(async () => state.hits.slice(n0).find((h) => h.v === '/discover/play'), 15000);
          check(!!asked && decodeURIComponent(asked.q).includes(MB), `${at}: ▶ on a MusicBrainz-only song asks /discover/play (${asked ? asked.q : 'not asked'})`);
          check(!state.hits.slice(n0).some((h) => (h.body || '').includes(MB) && h.v !== '/discover/play'), `${at}: the MusicBrainz address is never queued as a stream`);
          await dpResp;
          const settled = await until(() => page.evaluate(() => {
            const b = document.querySelector('#ptaggedSec [data-srow="1"] [data-splay]');
            return !!b && !b.classList.contains('is-busy') && !b.classList.contains('is-spinning') && b.getAttribute('aria-busy') !== 'true';
          }), 15000);
          check(settled, `${at}: ▶ settles after /discover/play answers`);
          await page.keyboard.press('Escape');
          await sleep(300);
        }

        // The title opens the song page; Back; the album row opens the album; the link opens on the web
        // (a phone's title is no target of its own, the row plays: its ⋯ › Go to song page opens it)
        if (mobile) {
          await page.locator('#ptaggedSec [data-srow="1"] [data-smore]').click();
          await page.getByRole('menuitem', { name: 'Go to song page' }).click({ timeout: 12000 });
        } else await page.locator('#ptaggedSec [data-srow="1"] [data-ssong]').click();
        check(!!(await until(() => page.evaluate(() => /^\/song\/mb-33333333/.test(location.pathname)))), `${at}: the MusicBrainz song's ${mobile ? '⋯ › Go to song page' : 'title'} opens its page`);
        await fx.go(page, `/person/${PK}`);
        await page.waitForSelector('#ptaggedSec [data-ptagged="1"]', { timeout: 10000 });
        await page.locator('#ptaggedSec [data-ptagged="3"]').click();
        await sleep(100);
        check(await page.evaluate((u) => (window.__opened || []).includes(u) && location.pathname.startsWith('/person/'), LINK), `${at}: the link row opens on the web, the page stays`);
        await page.locator('#ptaggedSec [data-ptagged="1"]').click();
        check(!!(await until(() => page.evaluate(() => location.pathname === '/album/lib-7'))), `${at}: the album row opens the album page`);

        // First read fails: Try again draws the section again, its song rows work
        fail = true;
        await fx.go(page, `/person/${PK}`);
        await page.waitForSelector('#ptagretry', { timeout: 10000 });
        fail = false;
        await page.locator('#ptagretry').click();
        const redrawn = await until(() => page.evaluate(() => document.querySelectorAll('#ptaggedSec [data-srow]').length === 2));
        check(!!redrawn, `${at}: after Try again the songs are song rows`);
        const before = state.hits.length;
        await page.locator('#ptaggedSec [data-srow="0"] [data-smore]').click();
        const menu2 = await until(() => page.evaluate(() => { const m = [...document.querySelectorAll('[role="menu"], .menu, .sheet')].find((x) => x.getClientRects().length); return m ? [...m.querySelectorAll('button, [role="menuitem"]')].map((b) => b.textContent.trim()) : null; }), 12000);
        check(!!menu2 && menu2.some((t) => /^Add to collection/.test(t)), `${at}: after Try again a song row's ⋯ opens its menu (${state.hits.length - before} requests)`);
        await page.keyboard.press('Escape');
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
