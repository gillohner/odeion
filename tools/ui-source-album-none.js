// A service's album (Sources › SoundCloud › a set, archive.org, Bandcamp …) with songs the service gives
// no address for: those can't play. Before, with none playable the album's Play was on and did nothing,
// its ⋯ offered Play next, Add to queue and Add to collection… that did nothing either, and a tap on
// such a song's row (or its + or ▶) put it in the queue, where the player stayed on "Starting…".
// At 360 and 412 px phones (also in the Android app) and at 1280 px:
//   * an album with no song to play: Play and the ⋯ (it holds only Play next, Add to queue, Add to
//     collection…) are greyed out, as Play on an empty Smart collection; the rows have no ▶ or +, a tap
//     on a row queues nothing and says why (a toast: a phone shows no tooltip), a screen reader hears
//     "(can’t play)"; the row's title is quieter than a playable one's (GrayText in forced colours) and
//     its number stays on hover (1280 px);
//   * an album with a song that can't play between two that can: Play is on; a tap on the first row
//     plays the two that can (the one in the middle is left out); a tap on the middle row queues
//     nothing; the playable rows keep their + (1280 px) and ⋯;
//   * no sideways scroll, no page errors.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-source-album-none.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'source-album-none-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const url = 'https://soundcloud.com/sefa/sets/journey';
const svcSong = (title, i, addr = true) => ({ url: addr ? `https://soundcloud.com/sefa/${title.toLowerCase()}` : '', title, track_no: i + 1, duration_ms: 200000, format: 'mp3' });
const albumFor = (tracks) => ({
  '/sources': { body: [{ id: 'soundcloud', name: 'SoundCloud', enabled: true, status: 'signed in' }] },
  '/sources/soundcloud/likes': { body: { tracks: [], playlists: [{ id: 'abc', title: 'Journey', creator: 'Sefa' }] } },
  '/sources/soundcloud/playlists': { body: [] },
  '/sources/soundcloud/items/abc': { body: { title: 'Journey', creator: 'Sefa', year: 2020, url, image: null, tracks } },
  '/favourites': { body: { uris: [], tracks: [], albums: [], artists: [], other: [] } },
});
const queue = (page) => page.evaluate(() => { try { return { q: JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').map((x) => x.title), sh: localStorage.getItem('pm.shuffle') }; } catch { return null; } });
const settleQueue = (page, n) => page.waitForFunction((k) => { try { return JSON.parse(localStorage.getItem('pm.browserQueue') || '[]').length === k; } catch { return false; } }, n, { timeout: 3000 }).catch(() => {});
const rows = (page) => page.$$eval('#main .src-tracks > .track', (rs) => rs.map((r) => { const ra = r.querySelector('.row-actions'); const addBtn = r.querySelector('[data-aadd1]'); const moreBtn = r.querySelector('[data-amore1]'); return { title: r.querySelector('.title').textContent, play: !!r.querySelector('[data-aplay]'), add: !!addBtn, more: !!moreBtn, hasMore: !!(ra && ra.classList.contains('has-more')), addShown: !!(addBtn && getComputedStyle(addBtn).display !== 'none'), moreShown: !!(moreBtn && getComputedStyle(moreBtn).display !== 'none'), text: r.querySelector('.title').textContent, colour: getComputedStyle(r.querySelector('.title')).color, cursor: getComputedStyle(r).cursor, tip: r.title }; }));

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const mobile = width < 600;
      const tag = `${width}${android ? ' android' : ''}`;
      const open = async (tracks) => {
        const run = await fx.create(browser, width, { fixtures: albumFor(tracks), ...(mobile ? { mobile: true } : {}) });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        run.press = (loc) => (mobile ? loc.tap() : loc.click());
        await fx.go(run.page, '/sources/soundcloud');
        await run.press(run.page.locator('[data-sitem="abc"]').first());
        await run.page.waitForSelector('#main .src-tracks .track');
        await run.page.waitForTimeout(200);
        return run;
      };
      // ---- No song it can play
      {
        const at = `${tag} album, no song to play`;
        const run = await open([svcSong('Gone', 0, false), svcSong('Away', 1, false)]);
        const { page: pg, state } = run;
        try {
          check(await pg.$eval('#aplay', (b) => b.disabled), `${at}: Play is greyed out`);
          check(!(await pg.$('#ashuffle')), `${at}: no Shuffle`);
          const rs = await rows(pg);
          check(rs.every((r) => !r.play && !r.add && !r.more && !r.hasMore), `${at}: the rows have no ▶, +, ⋯, or .has-more (${JSON.stringify(rs.map((r) => [r.play, r.add, r.more, r.hasMore]))})`);
          check(rs.every((r) => r.cursor !== 'pointer'), `${at}: the rows don't show a pointer (${rs.map((r) => r.cursor).join()})`);
          check(rs.every((r) => /SoundCloud gives no address/.test(r.tip)), `${at}: a row's tooltip says why it can't play (${rs[0] && rs[0].tip})`);
          check(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways scroll`);
          await pg.screenshot({ path: path.join(SHOTS, `none-${tag.replace(' ', '-')}.png`) });
          const m = await pg.$eval('#amenu', (b) => ({ off: b.disabled, w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height }));
          check(m.off, `${at}: ⋯ (only Play next, Add to queue, Add to collection… in it) is greyed out`);
          if (mobile) check(m.w >= 44 && m.h >= 44, `${at}: ⋯ keeps its size (${Math.round(m.w)}x${Math.round(m.h)})`);
          check(rs.every((r) => /\(can’t play\)$/.test(r.text)), `${at}: a screen reader hears "(can’t play)" after the title (${rs[0] && rs[0].text})`);
          await run.press(pg.locator('#main .src-tracks > .track .title').first());
          await pg.waitForTimeout(1200);
          const q = await queue(pg);
          check(q && q.q.length === 0, `${at}: a tap on a row queues nothing (${JSON.stringify(q)})`);
          const said = await pg.evaluate(() => { const t = document.getElementById('toast'); return t && t.classList.contains('show') ? t.textContent : ''; });
          check(/Can’t play: SoundCloud gives no address for this song/.test(said), `${at}: the tap says why (“${said}”)`);
          await pg.screenshot({ path: path.join(SHOTS, `none-tap-${tag.replace(' ', '-')}.png`) });
          check(!(await pg.$('.np-title.np-wait')), `${at}: the player doesn't sit on "Starting…"`);
          if (!mobile) {
            await pg.locator('#main .src-tracks > .track').first().hover();
            await pg.waitForTimeout(300);
            const num = await pg.$eval('#main .src-tracks > .track .num', (n) => getComputedStyle(n).opacity);
            check(num === '1', `${at}: the row's number stays on hover (opacity ${num})`);
          }
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await run.context.close(); }
      }
      // ---- One it can't play between two it can
      {
        const at = `${tag} album, one song that can't play`;
        const run = await open([svcSong('First', 0), svcSong('Gone', 1, false), svcSong('Second', 2)]);
        const { page: pg, state } = run;
        try {
          check(!(await pg.$eval('#aplay', (b) => b.disabled)), `${at}: Play is on`);
          const rs = await rows(pg);
          check(rs[0].more && rs[0].hasMore && rs[2].more && rs[2].hasMore && (mobile ? (!rs[0].addShown && rs[0].moreShown) : (rs[0].add && rs[0].play && rs[2].add)), `${at}: the playable rows keep their ⋯ (.has-more)${mobile ? ' and hide +' : ', + and ▶'} (${JSON.stringify(rs.map((r) => [r.play, r.add, r.more, r.hasMore]))})`);
          check(!rs[1].play && !rs[1].add && !rs[1].more && !rs[1].hasMore, `${at}: the row that can't play has no ▶, +, ⋯, or .has-more`);
          check(rs[1].colour !== rs[0].colour, `${at}: its title is quieter (${rs[1].colour} vs ${rs[0].colour})`);
          check(rs[0].cursor === 'pointer' && rs[1].cursor !== 'pointer', `${at}: only the playable rows show a pointer (${rs.map((r) => r.cursor).join()})`);
          await pg.screenshot({ path: path.join(SHOTS, `mixed-${tag.replace(' ', '-')}.png`) });
          await run.press(pg.locator('#main .src-tracks > .track .title').nth(1));
          await pg.waitForTimeout(1200);
          let q = await queue(pg);
          check(q && q.q.length === 0, `${at}: a tap on the row that can't play queues nothing (${JSON.stringify(q)})`);
          await run.press(pg.locator('#main .src-tracks > .track .title').first());
          await settleQueue(pg, 2);
          q = await queue(pg);
          check(q && q.q.join() === 'First,Second', `${at}: a tap on the first row plays the two that can, in order (${JSON.stringify(q)})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await run.context.close(); }
      }
    }
    // Forced colours: the title of a song that can't play is GrayText, not the page's text colour
    {
      const run = await fx.create(browser, 1280, { fixtures: albumFor([svcSong('First', 0), svcSong('Gone', 1, false)]) });
      try {
        await run.page.emulateMedia({ forcedColors: 'active' });
        await fx.go(run.page, '/sources/soundcloud');
        await run.page.locator('[data-sitem="abc"]').first().click();
        await run.page.waitForSelector('#main .src-tracks .track');
        const rs = await rows(run.page);
        const gray = await run.page.evaluate(() => { const d = document.createElement('span'); d.style.color = 'GrayText'; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; });
        check(rs[1].colour === gray && rs[0].colour !== gray, `1280 forced colours: the title that can't play is GrayText (${rs[1].colour}; GrayText ${gray}; a playable one ${rs[0].colour})`);
      } finally { await run.context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
