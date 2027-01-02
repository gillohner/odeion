// Search draws the Top result once. When the Top result was an artist (or album) and it was the
// only one found, the Artists (Albums) row under it drew the same artist again as its one cover:
// on a phone a whole screen of the same artist before the songs. Now that row is left out, as a
// row with nothing found is. At 360 and 412 px (also in the Android app) and 1280 px:
//   * the Top result an artist, the only artist: no Artists row; the Albums row (one album, not the
//     Top result) and the Songs stay (the log says where the first song is);
//   * the Top result an album, the only album: no Albums row; the Artists row stays;
//   * two artists: the Artists row stays with both;
//   * Pubky has more artists than came: the row stays and says "more on Pubky";
//   * the Top result a song, the only song: the Songs row stays (its ⋯ and Select are there);
//   * the Kind filter on Artists (Albums) with that one artist (album) found: its row stays under
//     the pressed chip and no Top result card draws it a second time above (the tile has its Play);
//     with the filter off again the row goes and the Top result comes back;
//   * the Kind filter on Artists with two found, the Top result listed second: no Top result card,
//     the Top result leads the row and Down then Enter in the search field opens it; the Kind
//     filter on Songs keeps its Top result;
//   * the Kind filter on Artists (Albums) while a source answers: the first tile drawn stays first
//     when a late source brings an exact match (it comes second; the keyboard's row stays; a
//     library album without keys too), the Source filter hiding it for a while doesn't change that,
//     and the filter pressed again once all answered starts from the Top result;
//   * the same with the row already full (13 tiles) and a lower-ranked late source (Spotify)
//     bringing the exact match: it is the second tile, not left out past the row's 12;
//   * an artist named without a-z or 0-9 (Кино, "!!!") stays first when the library answers late
//     with another such artist (坂本龍一, "???");
//   * a source still answering: the Artists row keeps its place with a placeholder tile (never the
//     Top result's cover); when the source answers with no other artist the row goes, and when it
//     brings one the row shows both covers where the placeholder was;
//   * one artist from four sources opens your library's page, whichever source answered first;
//   * no sideways scroll, no page errors.
// Real candidate assets, isolated responses: node tools/ui-search-top-once.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'search-top-once-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const tracks = [1, 2].map((i) => ({ ...fx.track, id: i, title: ['Journey Through Time', 'Second Light'][i - 1] }));
const sefa = { kind: 'artist', id: 'lib-11', title: 'Sefa', subtitle: '', keys: ['artist:11'], exact: true };
const ensemble = { kind: 'artist', id: 'mb-artist-2', title: 'Sefa Ensemble', subtitle: '', keys: ['artist:mb2'] };
const album = { kind: 'album', id: 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['album:7'] };
const songs = tracks.map((t) => ({ kind: 'song', id: `lib-${t.id}`, title: t.title, subtitle: 'Sefa', keys: [`track:${t.id}`], track_id: t.id }));
const line = (source, hits, counts = []) => JSON.stringify({ source, status: 'ok', hits, counts });

// The search answer as a stream: the lines given at once, and more pushed (or the end) later
const streamed = (context, sources, lines) => context.addInitScript(([sources, lines]) => {
  const real = window.fetch; const enc = new TextEncoder();
  window.fetch = (u, o) => {
    if (!String(u).includes('/v1/search?')) return real(u, o);
    const body = new ReadableStream({ start(c) { for (const l of lines) c.enqueue(enc.encode(l + '\n')); window.pmPush = (l) => c.enqueue(enc.encode(l + '\n')); window.pmEnd = () => c.close(); if (!sources.includes(',')) c.close(); } });
    return Promise.resolve(new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'x-pm-sources': sources } }));
  };
}, [sources, lines]);

const read = (page) => page.evaluate(() => {
  const sec = (k) => {
    const s = document.querySelector(`#sresults [data-skind="${k}"]`); if (!s) return null;
    return {
      tiles: [...s.querySelectorAll('.tile:not(.sk-tile) .t')].map((t) => t.textContent.trim()), waiting: s.querySelectorAll('.sk-tile').length,
      rows: s.querySelectorAll('.srow').length, count: (s.querySelector('.section-head .muted') || {}).textContent || '',
      head: Math.round(s.getBoundingClientRect().top + document.querySelector('#main').scrollTop), h: Math.round(s.getBoundingClientRect().height),
    };
  };
  const top = document.querySelector('#stop .toprow .name');
  const firstSong = document.querySelector('#sresults [data-skind="song"] .srow');
  return {
    top: top ? top.textContent.trim() : null, artist: sec('artist'), album: sec('album'), song: sec('song'),
    songY: firstSong ? Math.round(firstSong.getBoundingClientRect().top + document.querySelector('#main').scrollTop) : null,
    over: document.documentElement.scrollWidth - innerWidth,
  };
});
const settle = (page, sel) => page.waitForSelector(sel, { timeout: 6000 }).then(() => page.waitForTimeout(400), () => {});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [1280, false]]) {
      const at = `${w}${android ? ' android' : ''}`; const tag = `${w}${android ? '-android' : ''}`;
      const phone = w < 600;
      const open = async (q, sources, lines, fixtures) => {
        const run = await fx.create(browser, w, { mobile: phone, tracks, ...(fixtures ? { fixtures } : {}) });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        await streamed(run.context, sources, lines);
        await fx.go(run.page, `/search?q=${encodeURIComponent(q)}`);
        return run;
      };
      const done = async (run, what) => { check(!run.state.errors.length, `${at} ${what}: no page errors (${run.state.errors.join('; ')})`); await run.context.close(); };

      // The Top result an artist, the only one found
      {
        const run = await open('sefa', 'library', [line('library', [sefa, album, ...songs])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const r = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `artist-top-${tag}.png`) });
        check(r.top === 'Sefa', `${at} artist: the Top result is the artist (${r.top})`);
        check(!r.artist, `${at} artist: no Artists row drawing the Top result again (${r.artist ? r.artist.tiles.join(', ') : 'none'})`);
        check(!!r.album && r.album.tiles.join() === 'Journey', `${at} artist: the Albums row, one album that isn't the Top result, stays (${r.album ? r.album.tiles.join(', ') : 'none'})`);
        check(!!r.song && r.song.rows === 2, `${at} artist: both songs are listed (${r.song ? r.song.rows : 0}; the first at y ${r.songY} px)`);
        check(r.over <= 0, `${at} artist: no sideways scroll (${r.over})`);
        await done(run, 'artist');
      }
      // The same artist from four sources is one Top result, and it opens your library's page,
      // whichever answered first; without a library copy TIDAL's, and a source nobody ranked after both
      for (const [what, sources, want] of [['library', ['qobuz', 'pubky', 'tidal', 'library'], '/artist/lib-11'], ['services', ['newservice', 'pubky', 'qobuz', 'tidal'], '/artist/tidal-8992']]) {
        const ids = { library: 'lib-11', tidal: 'tidal-8992', qobuz: 'qobuz-43821', pubky: 'mb-sefa', newservice: 'new-1' };
        const run = await open('sefa', sources.join(','), sources.map((x) => line(x, [{ kind: 'artist', id: ids[x], title: 'Sefa', subtitle: '', keys: [] }])));
        await settle(run.page, '#stop [data-sopen="top"]');
        const r = await run.page.evaluate(() => ({ href: document.querySelector('#stop [data-sopen="top"]')?.getAttribute('href') || '', badges: document.querySelectorAll('#stop .src-badges > *').length }));
        check(r.href.endsWith(want), `${at} one artist, four sources (${what}): opens ${want} (${r.href})`);
        check(r.badges === 0, `${at} one artist, four sources (${what}): the card has no row of badges (${r.badges})`);
        await done(run, `four sources (${what})`);
      }
      // Joined by a shared id, the library's copy without a cover keeps the one a service has
      for (const kind of ['song', 'album']) {
        const mine = { kind, id: kind === 'song' ? 'lib-1' : 'lib-7', title: 'Journey', subtitle: 'Sefa', keys: ['same:1'], ...(kind === 'song' ? { track_id: 1 } : {}) };
        const run = await open('journey', 'qobuz,library', [line('qobuz', [{ kind, id: 'qobuz-9', title: 'Journey', subtitle: 'Sefa', keys: ['same:1'], image: '/icon-192.png' }]), line('library', [mine])]);
        await settle(run.page, '#stop [data-sopen="top"]');
        const r = await run.page.evaluate(() => ({ href: document.querySelector('#stop [data-sopen="top"]')?.getAttribute('href') || '', img: document.querySelector('#stop .art img')?.getAttribute('src') || '' }));
        check(r.href.endsWith(`/${mine.id}`) && r.img.includes('icon-192'), `${at} ${kind} in the library without a cover: its page, the service's cover (${r.href}, ${r.img || 'no picture'})`);
        await done(run, `${kind} with a service's cover`);
      }
      // The Top result an album, the only one found
      {
        const run = await open('journey', 'library', [line('library', [{ ...album, exact: true }, ensemble, ...songs])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const r = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `album-top-${tag}.png`) });
        check(r.top === 'Journey', `${at} album: the Top result is the album (${r.top})`);
        check(!r.album, `${at} album: no Albums row drawing the Top result again (${r.album ? r.album.tiles.join(', ') : 'none'})`);
        check(!!r.artist && r.artist.tiles.join() === 'Sefa Ensemble', `${at} album: the Artists row stays (${r.artist ? r.artist.tiles.join(', ') : 'none'})`);
        await done(run, 'album');
      }
      // Two artists: the row stays with both
      {
        const run = await open('sefa', 'library', [line('library', [sefa, ensemble, ...songs])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const r = await read(run.page);
        check(r.top === 'Sefa' && !!r.artist && r.artist.tiles.join() === 'Sefa,Sefa Ensemble', `${at} two artists: the Artists row shows both (${r.artist ? r.artist.tiles.join(', ') : 'none'})`);
        await done(run, 'two artists');
      }
      // Pubky knows more artists than came: the row stays and says so
      {
        const run = await open('sefa', 'library', [line('library', [sefa, ...songs], [['artist', 5]])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const r = await read(run.page);
        check(!!r.artist && r.artist.tiles.join() === 'Sefa' && /^1 · more on Pubky$/.test(r.artist.count), `${at} more on Pubky: the Artists row stays and says so (${r.artist ? `${r.artist.tiles} "${r.artist.count}"` : 'none'})`);
        await done(run, 'more on Pubky');
      }
      // The Top result a song, the only song: its row stays
      {
        const run = await open('journey through time', 'library', [line('library', [{ ...songs[0], exact: true }])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const r = await read(run.page);
        check(r.top === 'Journey Through Time' && !!r.song && r.song.rows === 1, `${at} song: the Songs row stays under a song's Top result (${r.top}; ${r.song ? r.song.rows : 0} rows)`);
        await done(run, 'song');
      }
      // The Kind filter on Artists (Albums), one found and the Top result: its row stays under the
      // pressed chip, as Songs does; with the filter off again the row goes
      for (const [kind, label, q, hits, name] of [['artist', 'Artists', 'sefa', [sefa, album, ...songs], 'Sefa'], ['album', 'Albums', 'journey', [{ ...album, exact: true }, ensemble, ...songs], 'Journey']]) {
        const run = await open(q, 'library', [line('library', hits)]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const chip = async () => {
          const fb = run.page.locator('#sbar > [data-sfilters]');
          if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
          await run.page.locator(`#sresults [data-facet="kind:${kind}"]`).click();
        };
        await chip();
        await run.page.waitForFunction((k) => (document.querySelector(`#sresults [data-facet="kind:${k}"]`) || {}).getAttribute?.('aria-pressed') === 'true', kind, { timeout: 4000 }).catch(() => {});
        await run.page.waitForTimeout(300);
        const r = await read(run.page);
        const pressed = await run.page.evaluate((k) => { const b = document.querySelector(`#sresults [data-facet="kind:${k}"]`); return b ? `${b.getAttribute('aria-pressed')} "${b.textContent.trim()}"` : 'none'; }, kind);
        await run.page.screenshot({ path: path.join(SHOTS, `kind-${kind}-${tag}.png`) });
        check(/^true /.test(pressed), `${at} Kind ${label}: its chip is pressed (${pressed})`);
        check(!!r[kind] && r[kind].tiles.join() === name, `${at} Kind ${label}: the ${label} row lists the one ${kind} under the pressed chip (${r[kind] ? r[kind].tiles.join(', ') : 'none'}; Top result ${r.top})`);
        check(r.top === null, `${at} Kind ${label}: no Top result card drawing the one ${kind} a second time (${r.top})`);
        const tplay = await run.page.locator(`#sresults [data-skind="${kind}"] .tile [data-tileplay]`).count();
        check(tplay === 1, `${at} Kind ${label}: its tile keeps a Play (${tplay})`);
        check(!r.song, `${at} Kind ${label}: the songs are filtered out (${r.song ? r.song.rows : 0} rows)`);
        check(r.over <= 0, `${at} Kind ${label}: no sideways scroll (${r.over})`);
        await chip();
        await run.page.waitForFunction((k) => (document.querySelector(`#sresults [data-facet="kind:${k}"]`) || {}).getAttribute?.('aria-pressed') === 'false', kind, { timeout: 4000 }).catch(() => {});
        await run.page.waitForTimeout(300);
        const b = await read(run.page);
        const foc = await run.page.evaluate(() => (document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.facet : null) || (document.activeElement || {}).tagName);
        check(foc === `kind:${kind}`, `${at} Kind ${label} off again: the keyboard stays on its chip (${foc})`);
        check(!b[kind] && b.top === name && !!b.song && b.song.rows === 2, `${at} Kind ${label} off again: the row goes, the Top result comes back and the songs stay (${b[kind] ? b[kind].tiles.join(', ') : 'no row'}; ${b.top}; ${b.song ? b.song.rows : 0} rows)`);
        await done(run, `Kind ${label}`);
      }
      // The Kind filter on Artists with two found, the Top result (the exact one) listed second: it
      // leads the row and no card draws it again; Down then Enter in the field opens it. The Kind
      // filter on Songs keeps the song's Top result.
      {
        const run = await open('sefa', 'library', [line('library', [{ ...ensemble }, sefa, ...songs])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const a = await read(run.page);
        check(a.top === 'Sefa' && !!a.artist && a.artist.tiles.join() === 'Sefa,Sefa Ensemble', `${at} two artists: without a filter the Top result, and the one named exactly so first in the row (${a.top}; ${a.artist ? a.artist.tiles.join(', ') : 'none'})`);
        const press = async (kind) => {
          const fb = run.page.locator('#sbar > [data-sfilters]');
          if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
          await run.page.locator(`#sresults [data-facet="kind:${kind}"]`).click();
          await run.page.waitForFunction((k) => (document.querySelector(`#sresults [data-facet="kind:${k}"]`) || {}).getAttribute?.('aria-pressed') === 'true', kind, { timeout: 4000 }).catch(() => {});
          await run.page.waitForTimeout(300);
        };
        await press('artist');
        const r = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `kind-artist-two-${tag}.png`) });
        check(r.top === null, `${at} Kind Artists, two found: no Top result card (${r.top})`);
        check(!!r.artist && r.artist.tiles.join() === 'Sefa,Sefa Ensemble', `${at} Kind Artists, two found: the Top result leads the row (${r.artist ? r.artist.tiles.join(', ') : 'none'})`);
        await run.page.locator('#search').focus();
        await run.page.keyboard.press('ArrowDown');
        await run.page.keyboard.press('Enter');
        await run.page.waitForFunction(() => !/^\/search/.test(location.pathname), null, { timeout: 4000 }).catch(() => {});
        const where = await run.page.evaluate(() => location.pathname);
        check(where.includes('lib-11'), `${at} Kind Artists, two found: Down then Enter in the field opens the Top result (${where})`);
        await done(run, 'Kind Artists, two found');
      }
      {
        const run = await open('journey through time', 'library', [line('library', [{ ...songs[0], exact: true }, ensemble])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const fb = run.page.locator('#sbar > [data-sfilters]');
        if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
        await run.page.locator('#sresults [data-facet="kind:song"]').click();
        await run.page.waitForFunction(() => (document.querySelector('#sresults [data-facet="kind:song"]') || {}).getAttribute?.('aria-pressed') === 'true', null, { timeout: 4000 }).catch(() => {});
        await run.page.waitForTimeout(300);
        const r = await read(run.page);
        check(r.top === 'Journey Through Time' && !!r.song && r.song.rows === 1 && !r.artist, `${at} Kind Songs: the song's Top result stays above its row (${r.top}; ${r.song ? r.song.rows : 0} rows; artists ${r.artist ? 'shown' : 'filtered out'})`);
        await done(run, 'Kind Songs');
      }
      // The Kind filter on Artists while a source still answers: the first tile drawn stays first.
      // A late source's exact match (the new Top result) takes the next place instead of pushing the
      // tile under the pointer aside; the keyboard's row stays on what it was. Pressed again after
      // everything answered, the row starts from the Top result.
      for (const kind of ['artist', 'album']) {
        const label = kind === 'artist' ? 'Artists' : 'Albums';
        // (a library album without a UPC has no keys: it is followed by its id)
        const first = kind === 'artist' ? { ...ensemble } : { ...album, id: 'lib-8', title: 'Journey Home', keys: [] };
        const late = kind === 'artist' ? { ...sefa, id: 'dz-artist-9', keys: ['artist:dz9'] } : { ...album, id: 'dz-album-9', title: 'Journey', keys: ['album:dz9'], exact: true };
        const q = kind === 'artist' ? 'sefa' : 'journey';
        const run = await open(q, 'library,deezer', [line('library', [first, ...songs])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const fb = run.page.locator('#sbar > [data-sfilters]');
        const press = async () => {
          if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
          await run.page.locator(`#sresults [data-facet="kind:${kind}"]`).click();
          await run.page.waitForTimeout(300);
        };
        await press();
        const a = await read(run.page);
        check(!!a[kind] && a[kind].tiles.join() === first.title, `${at} Kind ${label}, a source answering: the row shows the one found so far (${a[kind] ? a[kind].tiles.join(', ') : 'none'})`);
        await run.page.locator('#search').focus();
        await run.page.keyboard.press('ArrowDown');
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('deezer', [late]));
        await run.page.waitForFunction((k) => { const s = document.querySelector(`#sresults [data-skind="${k}"]`); return !!s && s.querySelectorAll('.tile:not(.sk-tile)').length >= 2; }, kind, { timeout: 6000 }).catch(() => {});
        await run.page.waitForTimeout(300);
        const b = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `kind-${kind}-late-${tag}.png`) });
        check(!!b[kind] && b[kind].tiles.join() === `${first.title},${late.title}`, `${at} Kind ${label}, a late exact match: the first tile stays first and the new one comes after it (${b[kind] ? b[kind].tiles.join(', ') : 'none'})`);
        check(b.top === null, `${at} Kind ${label}, a late exact match: still no Top result card (${b.top})`);
        const hl = await run.page.evaluate(() => { const el = document.querySelector('#sresults .kfocus'); const t = el && (el.querySelector('.t') || el); return t ? t.textContent.trim() : null; });
        check(hl === first.title, `${at} Kind ${label}, a late exact match: the keyboard's row is still ${first.title} (${hl})`);
        await run.page.locator('#search').blur();
        // The Source filter on Deezer hides the first tile for a while; off again, it leads again
        const src = async () => {
          if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
          await run.page.locator('#sresults [data-facet="service:deezer"]').click();
          await run.page.waitForTimeout(300);
        };
        await src();
        const d = await read(run.page);
        check(!!d[kind] && d[kind].tiles.join() === late.title, `${at} Kind ${label}, Source Deezer: only Deezer's (${d[kind] ? d[kind].tiles.join(', ') : 'none'})`);
        await src();
        const e = await read(run.page);
        check(!!e[kind] && e[kind].tiles.join() === `${first.title},${late.title}`, `${at} Kind ${label}, Source Deezer off again: the first tile leads again (${e[kind] ? e[kind].tiles.join(', ') : 'none'})`);
        await press(); await press();
        const c = await read(run.page);
        check(!!c[kind] && c[kind].tiles.join() === `${late.title},${first.title}`, `${at} Kind ${label} pressed again once all answered: the Top result leads the row (${c[kind] ? c[kind].tiles.join(', ') : 'none'})`);
        check(c.over <= 0, `${at} Kind ${label}, a late exact match: no sideways scroll (${c.over})`);
        await done(run, `Kind ${label}, a late exact match`);
      }
      // A row already full (13 tiles from the library) when a lower-ranked late source (Spotify)
      // brings the exact match: it is the second tile, not past the 12 drawn (where it was left
      // out, with no Top result card either)
      for (const kind of ['artist', 'album']) {
        const label = kind === 'artist' ? 'Artists' : 'Albums';
        const many = Array.from({ length: 13 }, (_, i) => (kind === 'artist'
          ? { kind, id: `lib-a${i + 1}`, title: `Band ${String.fromCharCode(65 + i)}`, subtitle: '', keys: [`artist:a${i + 1}`] }
          : { kind, id: `lib-b${i + 1}`, title: `Record ${String.fromCharCode(65 + i)}`, subtitle: 'Band A', keys: [] }));
        const late = kind === 'artist' ? { ...sefa, id: 'sp-artist-9', keys: ['artist:sp9'] } : { ...album, id: 'sp-album-9', title: 'Journey', keys: ['album:sp9'], exact: true };
        const q = kind === 'artist' ? 'sefa' : 'journey';
        const run = await open(q, 'library,spotify', [line('library', [...many, ...songs])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const fb = run.page.locator('#sbar > [data-sfilters]');
        if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
        await run.page.locator(`#sresults [data-facet="kind:${kind}"]`).click();
        await run.page.waitForTimeout(300);
        const a = await read(run.page);
        check(!!a[kind] && a[kind].tiles[0] === many[0].title && a[kind].tiles.length >= 12, `${at} Kind ${label}, a full row while a source answers: ${many[0].title} first, ${a[kind] ? a[kind].tiles.length : 0} tiles`);
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('spotify', [late]));
        await run.page.waitForFunction(([k, t]) => { const s = document.querySelector(`#sresults [data-skind="${k}"]`); return !!s && [...s.querySelectorAll('.tile:not(.sk-tile) .t')].some((e) => e.textContent.trim() === t); }, [kind, late.title], { timeout: 4000 }).catch(() => {});
        await run.page.waitForTimeout(300);
        const b = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `kind-${kind}-late-full-${tag}.png`) });
        check(!!b[kind] && b[kind].tiles[0] === many[0].title && b[kind].tiles[1] === late.title, `${at} Kind ${label}, a full row, Spotify's late exact match: the first tile stays and the match is the second (${b[kind] ? b[kind].tiles.slice(0, 3).join(', ') : 'none'}${b[kind] && b[kind].tiles.length > 3 ? ', ...' : ''})`);
        check(!!b[kind] && b[kind].tiles.filter((t) => t === late.title).length === 1 && b[kind].tiles.length === 12, `${at} Kind ${label}, a full row, a late exact match: listed once, the row still 12 tiles (${b[kind] ? b[kind].tiles.length : 0})`);
        check(b.top === null, `${at} Kind ${label}, a full row, a late exact match: no Top result card (${b.top})`);
        check(b.over <= 0, `${at} Kind ${label}, a full row, a late exact match: no sideways scroll (${b.over})`);
        await done(run, `Kind ${label}, a full row, a late exact match`);
      }
      // An artist whose name has no a-z or 0-9 once accents come off (Кино, 坂本龍一, "!!!") leads the row
      // under the Kind filter and stays first when a higher-ranked source (the library) answers late
      // with another such artist: an empty name is no name to follow it by (it "matched" them all,
      // and the late one took the first place)
      for (const [q, firstName, lateName] of [['кино', 'Кино', '坂本龍一'], ['!!!', '!!!', '???']]) {
        const first = { kind: 'artist', id: 'dz-artist-21', title: firstName, subtitle: '', keys: ['artist:dz21'] };
        const late = { kind: 'artist', id: 'lib-21', title: lateName, subtitle: '', keys: ['artist:21'] };
        // (a song too: with one kind found there is no Kind filter)
        const run = await open(q, 'library,deezer', [line('deezer', [first, { ...songs[0], id: 'dz-song-21', keys: ['track:dz21'], subtitle: firstName }])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const fb = run.page.locator('#sbar > [data-sfilters]');
        if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
        await run.page.locator('#sresults [data-facet="kind:artist"]').click();
        await run.page.waitForTimeout(300);
        const a = await read(run.page);
        check(!!a.artist && a.artist.tiles.join() === firstName, `${at} Kind Artists, "${firstName}" while the library answers: the row shows it (${a.artist ? a.artist.tiles.join(', ') : 'none'})`);
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('library', [late]));
        await run.page.waitForFunction((t) => { const s = document.querySelector('#sresults [data-skind="artist"]'); return !!s && [...s.querySelectorAll('.tile:not(.sk-tile) .t')].some((e) => e.textContent.trim() === t); }, lateName, { timeout: 4000 }).catch(() => {});
        await run.page.waitForTimeout(300);
        const b = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `kind-artist-noword-${q === '!!!' ? 'punct' : 'script'}-${tag}.png`) });
        check(!!b.artist && b.artist.tiles.join() === `${firstName},${lateName}`, `${at} Kind Artists, "${firstName}" then the library's late "${lateName}": the first tile stays first (${b.artist ? b.artist.tiles.join(', ') : 'none'})`);
        check(b.over <= 0, `${at} Kind Artists, "${firstName}": no sideways scroll (${b.over})`);
        await done(run, `Kind Artists, "${firstName}"`);
      }
      // A source still answering: the row keeps its place, then goes or fills
      for (const late of [[], [ensemble]]) {
        const what = late.length ? 'a late artist' : 'nothing late';
        // (Pubky's count of artists is the one that came: nothing more to say over the placeholder)
        const run = await open('sefa', 'library,deezer', [line('library', [sefa, ...songs], [['artist', 1]])]);
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const a = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `waiting-${late.length ? 'more' : 'none'}-${tag}.png`) });
        check(!!a.artist && a.artist.waiting >= 1 && a.artist.tiles.length === 0, `${at} ${what}: while a source answers, Artists waits as a placeholder, not the Top result's cover (${a.artist ? `${a.artist.waiting} placeholders, tiles ${a.artist.tiles.join(', ') || 'none'}` : 'no row'})`);
        check(!!a.artist && !a.artist.count.trim(), `${at} ${what}: the placeholder's heading counts nothing ("${a.artist ? a.artist.count : ''}")`);
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('deezer', late.map((h) => ({ ...h, keys: ['artist:dz2'] }))));
        await run.page.waitForFunction((n) => { const s = document.querySelector('#sresults [data-skind="artist"]'); return n ? !!s && !s.querySelector('.sk-tile') : !s; }, late.length, { timeout: 6000 }).catch(() => {});
        await run.page.waitForTimeout(300);
        const b = await read(run.page);
        await run.page.screenshot({ path: path.join(SHOTS, `answered-${late.length ? 'more' : 'none'}-${tag}.png`) });
        if (late.length) {
          check(!!b.artist && b.artist.tiles.join() === 'Sefa,Sefa Ensemble', `${at} ${what}: the row shows both covers (${b.artist ? b.artist.tiles.join(', ') : 'none'})`);
          if (phone) check(!!b.artist && Math.abs(b.artist.head - a.artist.head) <= 1 && Math.abs(b.artist.h - a.artist.h) <= 1, `${at} ${what}: in the placeholder's place, as tall (${a.artist && a.artist.head}/${a.artist && a.artist.h} -> ${b.artist && b.artist.head}/${b.artist && b.artist.h} px)`);
        } else {
          check(!b.artist, `${at} ${what}: the row goes once every source has answered (${b.artist ? `${b.artist.waiting} placeholders, ${b.artist.tiles.join(', ')}` : 'gone'})`);
          check(b.top === 'Sefa' && !!b.song && b.song.rows === 2, `${at} ${what}: the Top result and songs stay (${b.top}; ${b.song ? b.song.rows : 0} rows)`);
        }
        check(b.over <= 0, `${at} ${what}: no sideways scroll (${b.over})`);
        await done(run, what);
      }

      // Narrowing non-empty results down to 0 via facets shows "Nothing matches these filters" + Clear filters
      if (w === 360 || w === 1280) {
        const pubCol = { kind: 'playlist', id: 'pl-pub-1', title: 'Alice Rock Picks', subtitle: 'Alice · 4 items', keys: ['pubky:pl1'] };
        let releaseTags = null;
        const run = await fx.create(browser, w, { mobile: phone, tracks });
        await streamed(run.context, 'library,pubky', [line('library', [songs[0]]), line('pubky', [pubCol])]);
        await run.page.route('**/v1/search/tags?*', async (r) => {
          await Promise.race([
            new Promise((res) => { releaseTags = res; }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('search/tags read timed out')), 15000)),
          ]);
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mine: [], others: ['ambient'] }) });
        });
        await fx.go(run.page, '/search?q=journey');
        await settle(run.page, '#sresults [data-skind="song"] .srow');
        const fb = run.page.locator('#sbar > [data-sfilters]');
        if (await fb.count() && (await fb.getAttribute('aria-expanded')) !== 'true') await fb.click();
        await run.page.locator('#sresults [data-facet="kind:song"]').click();
        await run.page.locator('#sresults [data-facet="service:pubky"]').click();
        await run.page.waitForSelector('#sclearfacets', { timeout: 6000 });
        const emptyInfo = await run.page.evaluate(() => {
          const emp = document.querySelector('#sresults .empty');
          return {
            title: emp?.querySelector('h3')?.textContent?.trim() || '',
            clear: document.querySelector('#sclearfacets')?.textContent?.trim() || '',
            over: document.documentElement.scrollWidth - innerWidth,
          };
        });
        check(emptyInfo.title === 'Nothing matches these filters' && emptyInfo.clear === 'Clear filters' && emptyInfo.over <= 0, `${at} empty facet intersection: shows "Nothing matches these filters" with Clear filters (${JSON.stringify(emptyInfo)})`);
        await run.page.locator('#sclearfacets').focus();
        await fx.landed(run.page, /\/v1\/search\/tags$/, () => releaseTags());
        const keptClearFocus = await run.page.evaluate(() => ({
          id: document.activeElement?.id || '',
          tags: document.querySelectorAll('#stags [data-stag]').length,
          gap: (() => {
            const emp = document.querySelector('#sresults .empty');
            const stags = document.querySelector('#stags');
            return emp && stags ? Math.round(stags.getBoundingClientRect().top - emp.getBoundingClientRect().bottom) : null;
          })(),
        }));
        check(keptClearFocus.id === 'sclearfacets' && keptClearFocus.tags === 1 && (!phone || keptClearFocus.gap >= 28), `${at} Clear filters keeps focus across late /search/tags redraw (${JSON.stringify(keptClearFocus)})`);
        await run.page.keyboard.press('Enter');
        await run.page.waitForSelector('#sresults [data-skind="playlist"]', { timeout: 6000 });
        const afterClear = await run.page.evaluate(() => ({
          songs: document.querySelectorAll('#sresults [data-skind="song"] .srow').length,
          playlists: document.querySelectorAll('#sresults [data-skind="playlist"] [data-sother]').length,
          focused: !!document.activeElement?.matches('#sresults [data-facet]'),
        }));
        check(afterClear.songs === 1 && afterClear.playlists === 1 && afterClear.focused, `${at} Clear filters restores all results and moves focus cleanly (${JSON.stringify(afterClear)})`);
        // Late source bringing a match while Clear filters is focused (including with Filters collapsed on phone)
        await run.page.locator('#sresults [data-facet="kind:song"]').click();
        await run.page.locator('#sresults [data-facet="service:pubky"]').click();
        await run.page.waitForSelector('#sclearfacets', { timeout: 6000 });
        if (phone) await fb.click();
        await run.page.locator('#sclearfacets').focus();
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('pubky', [pubCol, { ...songs[1], id: 'pub-s-2', keys: ['pubky:s2'] }]));
        await run.page.waitForFunction(() => !document.querySelector('#sclearfacets'), null, { timeout: 6000 });
        const lateMatchFocus = await run.page.evaluate(() => ({
          tag: document.activeElement?.tagName || '',
          isFacet: !!document.activeElement?.matches('#sresults [data-facet]'),
          isFilters: !!document.activeElement?.matches('#sbar > [data-sfilters]'),
          notBody: document.activeElement !== document.body,
        }));
        check(lateMatchFocus.notBody && (phone ? lateMatchFocus.isFilters : lateMatchFocus.isFacet), `${at} Clear filters moves focus cleanly when a late source resolves the empty intersection (${JSON.stringify(lateMatchFocus)})`);
        if (phone) {
          await fb.click();
          await run.page.locator('#sresults [data-facet="kind:playlist"]').click();
          await run.page.locator('#sresults [data-facet="service:library"]').click();
          await run.page.waitForSelector('#sclearfacets', { timeout: 6000 });
          await fb.click();
          await run.page.locator('#sclearfacets').focus();
          await run.page.keyboard.press('Enter');
          await run.page.waitForSelector('#sresults [data-skind="song"] .srow', { timeout: 6000 });
          const fbFocused = await run.page.evaluate(() => !!document.activeElement?.matches('#sbar > [data-sfilters]'));
          check(fbFocused, `${at} Clear filters with collapsed Filters focuses Filters button`);
        }
        await done(run, 'empty facet intersection');
      }

      // Top result Play spinner survives a late streaming source redraw when Top result stays the same item,
      // and #stags deduplicates tags listed in both mine and others
      if (w === 1280) {
        let releaseItem = null;
        const run = await fx.create(browser, w, {
          tracks,
          fixtures: {
            '/search/tags': { body: { mine: [{ label: 'rock', count: 5 }], others: ['rock', 'ambient'] } },
            '/library/tracks/2': { body: tracks[1] },
          },
        });
        // (the album's songs do play in the end: that ends the spinner)
        await run.context.addInitScript(() => { HTMLMediaElement.prototype.play = async function () { this.dispatchEvent(new Event('playing')); }; });
        await streamed(run.context, 'library,deezer', [line('library', [{ ...album, exact: true }, ...songs])]);
        await run.page.route('**/v1/item/album/lib-7', async (route) => {
          await Promise.race([
            new Promise((res) => { releaseItem = res; }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('item album read timed out')), 15000)),
          ]);
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify(fx.itemPage('album', 'lib-7', tracks)) });
        });
        await fx.go(run.page, '/search?q=journey');
        await settle(run.page, '#stop [data-splaytop]');
        const tagLabels = await run.page.$$eval('#stags [data-stag]', (els) => els.map((e) => e.dataset.stag));
        check(tagLabels.length === 2 && tagLabels.join() === 'rock,ambient', `${at} #stags deduplicates mine and others (${tagLabels.join(',')})`);
        await run.page.locator('#stop [data-splaytop]').click();
        await run.page.waitForSelector('#stop [data-splaytop].starting', { timeout: 4000 });
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('deezer', [{ kind: 'playlist', id: 'dz-pl-1', title: 'Journey Mix', subtitle: 'Deezer', keys: ['pl:dz1'] }]));
        await run.page.waitForSelector('#sresults [data-skind="playlist"]', { timeout: 6000 });
        const keptSpin = await run.page.evaluate(() => !!document.querySelector('#stop [data-splaytop].starting'));
        check(keptSpin, `${at} Top result Play keeps .starting spinner across late source redraw`);
        if (releaseItem) releaseItem();
        await run.page.waitForFunction(() => !document.querySelector('#stop [data-splaytop].starting'), null, { timeout: 6000 });
        await done(run, 'Top result Play spinner across redraw');
      }

      // If a late source promotes a different Top result, the new Play button must NOT inherit .starting
      if (w === 1280) {
        let releaseItem = null;
        const run = await fx.create(browser, w, { tracks });
        await streamed(run.context, 'library,deezer', [line('library', [album, songs[1]])]);
        await run.page.route('**/v1/item/album/lib-7', async (route) => {
          await Promise.race([
            new Promise((res) => { releaseItem = res; }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('item album read timed out')), 15000)),
          ]);
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify(fx.itemPage('album', 'lib-7', tracks)) });
        });
        await fx.go(run.page, '/search?q=journey');
        await settle(run.page, '#stop [data-splaytop]');
        await run.page.locator('#stop [data-splaytop]').click();
        await run.page.waitForSelector('#stop [data-splaytop].starting', { timeout: 4000 });
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('deezer', [{ ...songs[0], id: 'dz-song-1', keys: ['dz:1'], exact: true }]));
        await run.page.waitForFunction(() => /Song/.test(document.querySelector('#stop .sub')?.textContent || ''), null, { timeout: 6000 });
        const spunOther = await run.page.evaluate(() => !!document.querySelector('#stop [data-splaytop].starting'));
        check(!spunOther, `${at} changed Top result does not inherit .starting spinner (${spunOther})`);
        if (releaseItem) releaseItem();
        await done(run, 'changed Top result does not inherit spinner');
      }

      // A song Top result falling through to discoverPlay while a late source redraws #stop still
      // anchors its "Not on your services" menu to the redrawn [data-splaytop] button (not at (0,0))
      if (w === 1280) {
        let releaseDisc = null;
        const discSong = { kind: 'song', id: 'mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69', title: 'Journey Through Time', subtitle: 'Sefa', page: fx.SONG, keys: ['mb:1'], exact: true };
        const run = await fx.create(browser, w, { tracks });
        await streamed(run.context, 'library,deezer', [line('library', [discSong])]);
        await run.page.route('**/v1/discover/play?*', async (route) => {
          await Promise.race([
            new Promise((res) => { releaseDisc = res; }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('discover play timed out')), 15000)),
          ]);
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ plays_from: null, connect: ['tidal'], items: [] }) });
        });
        await fx.go(run.page, '/search?q=journey');
        await settle(run.page, '#stop [data-splaytop]');
        await run.page.locator('#stop [data-splaytop]').click();
        await run.page.waitForSelector('#stop [data-splaytop].starting', { timeout: 4000 });
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('deezer', [{ kind: 'playlist', id: 'dz-pl-1', title: 'Journey Mix', subtitle: 'Deezer', keys: ['pl:dz1'] }]));
        await run.page.waitForSelector('#sresults [data-skind="playlist"]', { timeout: 6000 });
        if (releaseDisc) releaseDisc();
        await run.page.waitForSelector('.popover.menu:not([hidden])', { timeout: 5000 });
        const geom = await run.page.evaluate(() => {
          const b = document.querySelector('#stop [data-splaytop]')?.getBoundingClientRect();
          const m = document.querySelector('.popover.menu:not([hidden])')?.getBoundingClientRect();
          return { b: b ? { left: Math.round(b.left), top: Math.round(b.top), bottom: Math.round(b.bottom) } : null, m: m ? { left: Math.round(m.left), top: Math.round(m.top) } : null };
        });
        check(!!geom.b && !!geom.m && geom.m.top >= geom.b.top && geom.m.left > 100, `${at} song Top result discoverPlay menu anchors near redrawn Play button (${JSON.stringify(geom)})`);
        await run.page.keyboard.press('Escape');
        await done(run, 'song Top result discoverPlay menu anchor across redraw');
      }

      // Pressing #toggle while /discover/play is pending and a late source replaces Top result
      // must NOT anchor "Not on your services" onto #toggle in the player bar
      if (w === 1280) {
        let releaseDisc = null;
        const discSong = { kind: 'song', id: 'mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69', title: 'Journey Through Time', subtitle: 'Sefa', page: fx.SONG, keys: ['mb:1'] };
        const run = await fx.create(browser, w, { tracks });
        await streamed(run.context, 'library,deezer', [line('library', [discSong])]);
        await run.page.route('**/v1/discover/play?*', async (route) => {
          await Promise.race([
            new Promise((res) => { releaseDisc = res; }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('discover play timed out')), 15000)),
          ]);
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ plays_from: null, connect: ['tidal'], items: [] }) });
        });
        await fx.go(run.page, '/search?q=journey');
        await settle(run.page, '#stop [data-splaytop]');
        await run.page.locator('#stop [data-splaytop]').click();
        await run.page.waitForSelector('#stop [data-splaytop].starting', { timeout: 4000 });
        await run.page.locator('#toggle').click();
        await run.page.evaluate((l) => { window.pmPush(l); window.pmEnd(); }, line('deezer', [{ ...album, id: 'dz-alb-1', keys: ['dz:alb1'], exact: true }]));
        await run.page.waitForFunction(() => /Album/.test(document.querySelector('#stop .sub')?.textContent || ''), null, { timeout: 6000 });
        if (releaseDisc) releaseDisc();
        await run.page.waitForTimeout(250);
        const res = await run.page.evaluate(() => ({
          menuOpen: !!document.querySelector('.popover.menu:not([hidden])'),
          toast: document.querySelector('#toast')?.textContent?.trim() || '',
        }));
        check(!res.menuOpen && /Not on your services/.test(res.toast), `${at} replaced Top result after #toggle falls back to toast instead of anchoring on #toggle (${JSON.stringify(res)})`);
        await done(run, 'replaced Top result after #toggle');
      }

      // Overtaken speaker-zone discoverPlay must NOT pop "Not on your services" over a newer Play
      if (w === 1280) {
        let releaseDisc = null;
        const linn = { id: 'linn', name: 'Linn', output: 'upnp:linn', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: null };
        const discSong = { kind: 'song', id: 'mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69', title: 'Journey Through Time', subtitle: 'Sefa', page: fx.SONG, keys: ['mb:1'], exact: true };
        const run = await fx.create(browser, w, {
          tracks,
          zone: 'linn',
          fixtures: {
            '/zones': { body: [linn] },
            '/zones/linn/queue': { body: [] },
            '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
            '/zones/linn/shuffle': { body: linn },
            '/zones/linn/queue/load': { body: linn },
          },
        });
        await run.context.routeWebSocket(/\/v1\/events/, (ws) => {
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [linn] }));
        });
        await streamed(run.context, 'library', [line('library', [discSong, songs[0]])]);
        await run.page.route('**/v1/discover/play?*', async (route) => {
          await Promise.race([
            new Promise((res) => { releaseDisc = res; }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('discover play timed out')), 15000)),
          ]);
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ plays_from: null, connect: ['tidal'], items: [] }) });
        });
        await fx.go(run.page, '/search?q=journey');
        await settle(run.page, '#stop [data-splaytop]');
        await run.page.locator('#stop [data-splaytop]').click();
        for (let i = 0; i < 125 && !releaseDisc; i++) await new Promise((r) => setTimeout(r, 40));
        check(!!releaseDisc, `${at} overtaken speaker-zone discoverPlay started`);
        await run.page.locator('#sresults [data-srow="0"] [data-splay]').click();
        releaseDisc();
        await run.page.waitForTimeout(300);
        const menuOpen = await run.page.evaluate(() => !!document.querySelector('.popover.menu:not([hidden])'));
        check(!menuOpen, `${at} overtaken speaker-zone discoverPlay does not pop Not on your services over newer Play (menuOpen=${menuOpen})`);
        await done(run, 'overtaken speaker-zone discoverPlay');
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
