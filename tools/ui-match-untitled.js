// A song with no title (a file without a title tag) is "Untitled" on its row in Songs. On the
// match pages and in Which song is this? it had no name at all: Confirm matches and Wrong match?
// drew an empty line above its artists, with an unnamed choice group and "Search MusicBrainz for "
// as the search field's name; Which song is this? said Looking up “” on MusicBrainz… and “” by Band, a choice
// with no title of its own was " · Band", and the toast after it "Identified: ". Now each says
// "Untitled", as the row does. A MusicBrainz suggestion with no title of its own was "Recording" on
// the match pages but took the song's name in Which song is this?; now it is "Untitled recording" in
// all three. Remove from the library? asked about “This song” for it; now “Untitled”, as its row.
// At 360 and 412 px (phone) and 1280 px. Real UI assets, isolated API fixtures; no node or network.
//   node tools/ui-match-untitled.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'match-untitled-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };

const rec = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
// Songs: 1 is matched (Wrong match? in its menu), 2 is not (Which song is this?); neither has a title
const matched = { ...fx.track, id: 1, title: '', canonical: { kind: 'recording', mbid: rec(1) } };
const unmatched = { ...fx.track, id: 2, title: '', canonical: null, canonical_uri: undefined, mbid: undefined };
const named = { ...fx.track, id: 3, title: 'Named Song', canonical: { kind: 'recording', mbid: rec(3) } };
const idTrack = (id, no, title) => ({ id, title, artists: [{ id: 31, name: 'Band' }], track_no: no, disc_no: null, duration_ms: 200000, file: { path: `/music/Band/Album/0${no} track.flac` } });
const opt = (id, trackId, recording, title) => ({ id, track_id: trackId, recording_mbid: recording, release_mbid: null, title, artist: 'Band', release_title: null, score: 0.9, source: 'fingerprint' });
const reviewPage = { albums: [{ key: '/music/Band/Album', album: 'Album', artist: 'Band', release: null, ready: 1, conflicts: 1, songs: [
  { track: idTrack(11, 1, ''), options: [opt(101, 11, rec(11), 'Found Song')], status: 'single', pick: 101 },
  { track: idTrack(12, 2, 'Song 2'), options: [opt(102, 12, rec(12), 'Song 2'), opt(103, 12, rec(13), '')], status: 'conflict', pick: 102 },
] }], songs: 2, total_albums: 1, offset: 0, next: null };
const fixPage = { albums: [{ key: '/music/Band/Album', album: 'Album', artist: 'Band', release: null, ready: 0, conflicts: 0, songs: [
  { track: idTrack(1, 1, ''), options: [opt(1, 1, rec(2), 'Other Song'), opt(2, 1, rec(4), '')], status: 'current', pick: null, current: { recording_mbid: rec(1), release_mbid: null, source: 'fingerprint', score: 0.9, auto: false, from_tags: false } },
] }], next_after: null, songs: 1, total_albums: 1, offset: 0, next: null };
const status = { phase: 'needs_review', acoustid: true, acoustid_own: true, acoustid_state: 'ok', write_ids: false, auto_match: false,
  progress: { running: false, total: 2, done: 2, identified: 0, suggested: 2, unknown: 0, errors: 0, finished_at: 1 },
  counts: { total: 3, identified: 1, suggested: 2, unknown: 0, unchecked: 0, skipped: 0, outdated: 0, by: { tags: 0, album: 0, fingerprint: 1, you: 0 } } };
const fixtures = {
  '/library/identify': { body: status },
  '/library/suggestions/albums': { body: reviewPage },
  '/library/identify/fix': { body: fixPage },
  // a suggestion with no title of its own (the choice is named by the song's)
  '/library/tracks/2/candidates': { body: { track: unmatched, suggestions: [{ id: 9, track_id: 2, recording_mbid: rec(9), title: '', artist: 'Band', score: 0.8, source: 'search' }], needs_contact: false, found: [] } },
  '/library/suggestions/9/accept': { body: { ...unmatched, canonical: { kind: 'recording', mbid: rec(9) } } },
};
const rowOf = async (page, id) => page.evaluate((tid) => {
  const row = document.querySelector(`#main .idrow[data-track="${tid}"]`);
  if (!row) return null;
  const find = row.querySelector('form[data-find] input');
  const opts = [...row.querySelectorAll('.idopt.idpick')].filter((o) => o.querySelector('label .name') && o.querySelector('.idmb')).map((o) => ({ name: o.querySelector('label .name').textContent.replace(/\s+/g, ' ').trim(), mb: o.querySelector('.idmb').getAttribute('aria-label') }));
  return { opts, name: row.querySelector('.idfile .name').textContent.replace(/\s+/g, ' ').trim(), group: row.querySelector('.idopts[role=radiogroup]').getAttribute('aria-label'), find: find ? find.getAttribute('aria-label') : null };
}, id);
const menuItem = (page, text) => page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: text }).first();

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) {
      const at = `${w}`;
      const { page, context, state } = await fx.create(browser, w, { tracks: [matched, unmatched, named], fixtures, touch: w < 600,
        // (the lookup takes a moment, so its "Looking up …" toast shows)
        delay: (v) => (v === '/library/tracks/2/candidates' ? 900 : 0) });
      try {
        // Confirm matches (Your library › Node library › Review)
        await fx.go(page, '/identify');
        check(await until(async () => (await page.locator('#main .idrow').count()) === 2), `${at}: Confirm matches lists the two songs`);
        let r = await rowOf(page, 11);
        check(!!r && /^1\. Untitled$/.test(r.name), `${at}: Confirm matches names the untitled song "Untitled" (${r && JSON.stringify(r.name)})`);
        check(!!r && r.group === 'Untitled', `${at}: and its choices are the group "Untitled" (${r && JSON.stringify(r.group)})`);
        r = await rowOf(page, 12);
        check(!!r && /^2\. Song 2$/.test(r.name) && r.group === 'Song 2', `${at}: a song with a title keeps it (${r && JSON.stringify(r)})`);
        let o = r && r.opts.find((x) => /^Untitled recording\b/.test(x.name));
        check(!!o && o.mb === 'Untitled recording on MusicBrainz' && r.opts.some((x) => /^Song 2\b/.test(x.name)), `${at}: Confirm matches names a suggestion with no title "Untitled recording" (${r && JSON.stringify(r.opts)})`);
        if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `confirm-${w}.png`) });
        await fx.cleanCopy(page);

        // Wrong match? from the matched song's ⋯ in Songs
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track[data-tid="1"]');
        check((await page.locator('.track[data-tid="1"] .title .lnk').textContent()).trim() === 'Untitled', `${at}: Songs already names it "Untitled"`);
        await page.locator('.track[data-tid="1"] [data-act="more"]').click();
        await menuItem(page, 'Wrong match?').click();
        check(await until(async () => (await page.locator('#main .idrow[data-track="1"]').count()) === 1), `${at}: Wrong match? opens the song's matches`);
        r = await rowOf(page, 1);
        check(!!r && /^1\. Untitled$/.test(r.name), `${at}: Wrong match? names it "Untitled" (${r && JSON.stringify(r.name)})`);
        check(!!r && r.group === 'Untitled', `${at}: and its choices are the group "Untitled" (${r && JSON.stringify(r.group)})`);
        o = r && r.opts.find((x) => /^Untitled recording\b/.test(x.name));
        check(!!o && o.mb === 'Untitled recording on MusicBrainz' && r.opts.some((x) => /^Other Song\b/.test(x.name)), `${at}: Wrong match? names a suggestion with no title "Untitled recording" (${r && JSON.stringify(r.opts)})`);
        check(!!r && r.find === 'Search MusicBrainz for Untitled', `${at}: its search field is "Search MusicBrainz for Untitled" (${r && JSON.stringify(r.find)})`);
        if (w !== 1280) await page.screenshot({ path: path.join(SHOTS, `wrong-match-${w}.png`) });
        await fx.cleanCopy(page);

        // Which song is this? for the unmatched song (phones: its ⋯; wider: the row's Match chip)
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track[data-tid="2"]');
        if (w < 600) { await page.locator('.track[data-tid="2"] [data-act="more"]').click(); await menuItem(page, 'Which song is this?').click(); }
        else { await page.locator('.track[data-tid="2"]').hover(); await page.locator('.track[data-tid="2"] .idmark').click(); }
        let looking = '';
        check(await until(async () => { looking = await page.evaluate(() => document.querySelector('#toast').textContent.trim()); return /Looking up/.test(looking); }, 3000) && looking === 'Looking up “Untitled” on MusicBrainz…', `${at}: while it looks, the toast says Looking up “Untitled” (${JSON.stringify(looking)})`);
        const dlg = page.locator('dialog.dialog[open]');
        await dlg.waitFor();
        const text = (await dlg.locator('p').first().innerText()).replace(/\s+/g, ' ');
        check(/the one that is “Untitled” by /.test(text) && !/“”/.test(text), `${at}: Which song is this? asks about “Untitled” (${JSON.stringify(text.slice(text.indexOf('Pick')))})`);
        const choice = (await dlg.locator('.choice').first().innerText()).replace(/\s+/g, ' ').trim();
        check(/^Untitled recording · Band/.test(choice), `${at}: a suggestion with no title is "Untitled recording", as on the match pages (${JSON.stringify(choice)})`);
        if (w !== 1280) await dlg.screenshot({ path: path.join(SHOTS, `which-song-${w}.png`) });
        await dlg.locator('.choice').first().click();
        const accepted = await until(() => state.hits.some((h) => h.v === '/library/suggestions/9/accept'));
        check(accepted, `${at}: the choice is sent`);
        let said = '';
        check(await until(async () => { said = await page.evaluate(() => [...document.querySelectorAll('#toast')].map((t) => t.textContent.trim()).join(' | ')); return /Identified: Untitled/.test(said); }), `${at}: the toast says "Identified: Untitled" (${JSON.stringify(said)})`);
        await fx.cleanCopy(page);

        // Remove from the library? for the untitled song (its ⋯ in Songs)
        await fx.go(page, '/tracks');
        await page.waitForSelector('.track[data-tid="1"]');
        await page.locator('.track[data-tid="1"] [data-act="more"]').click();
        await menuItem(page, 'Remove from library').click();
        await dlg.waitFor();
        const ask = (await dlg.locator('p').first().innerText()).replace(/\s+/g, ' ');
        check(/^“Untitled” leaves the library/.test(ask), `${at}: Remove from the library? asks about “Untitled”, as its row (${JSON.stringify(ask.slice(0, 40))})`);
        if (w !== 1280) await dlg.screenshot({ path: path.join(SHOTS, `remove-${w}.png`) });
        await page.keyboard.press('Escape');
        check(await until(async () => (await page.locator('dialog.dialog[open]').count()) === 0, 3000), `${at}: Escape closes the question`);
        await sleep(300);
        check(!state.hits.some((h) => h.m === 'DELETE'), `${at}: closing the question removes nothing`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
