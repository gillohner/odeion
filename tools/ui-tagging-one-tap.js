// Phase 2: Tagging in one tap (suggestions ordered mine -> following -> genre, D1 first-tag public
// notice, delete on homeserver, song/album/artist menu + multi-select, Listener own tags, and /tags
// Your tags page with rename/merge/remove + atomic error preservation).
//   node tools/ui-tagging-one-tap.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tagging-one-tap-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const holdTagPut = async (page) => {
  let seenRes; let relRes;
  const seen = new Promise((r) => { seenRes = r; });
  const hold = new Promise((r) => { relRes = r; });
  const handler = async (route) => {
    if (route.request().method() === 'PUT' && new URL(route.request().url()).pathname === '/v1/tags') {
      seenRes();
      await hold;
      await page.unroute('**/v1/tags**', handler);
      return route.fallback();
    }
    return route.fallback();
  };
  await page.route('**/v1/tags**', handler);
  return {
    release: async () => {
      await Promise.race([seen, new Promise((_, rej) => setTimeout(() => rej(new Error('PUT /v1/tags not seen')), 15000))]);
      relRes();
    },
  };
};

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const npItem = { id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa', album: 'Journey', duration_ms: 240000 };
const npState = { item: npItem, index: 0, position_ms: 30000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const zones = [{ id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: [npItem], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: npState }];
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Desktop (1280px) & Phone (360px): Now playing 1-tap tagging, D1 notice once, ordered suggestions,
    // remove via X, song/album/artist Tag..., multi-select Tag..., and /tags page rename/merge/remove + error keep.
    for (const [width, phone] of [[1280, false], [360, true]]) {
      const at = `${width}px`;
      let tags = [
        { id: 't-late', uri: 'https://musicbrainz.org/recording/other', label: 'late-night', created_at: 10, synced_at: 10 },
        { id: 't-acid', uri: 'https://musicbrainz.org/recording/other2', label: 'acid', created_at: 11, synced_at: 11 },
      ];
      let writeLog = [];
      let failNextRename = false;
      let failNextPut = null;
      const suggestions = {
        mine: [{ label: 'late-night', origin: 'mine', count: 3, by: [] }],
        following: [{ label: 'hypnotic', origin: 'following', count: 2, by: ['abc123def456'] }],
        genres: [{ label: 'hardcore', origin: 'genre', count: 0, by: [] }],
      };
      const fixtures = {
        '/zones': { body: zones },
        '/outputs': { body: outputs },
        '/zones/kitchen/queue': { body: zones[0].queue },
        '/library/genres': { body: [{ id: 1, name: 'Hardcore', albums: 1, tracks: 2 }] },
        '/library/albums': { body: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2024, tracks: 2 }] },
        '/library/artists': { body: [{ id: 11, name: 'Sefa', albums: 1, tracks: 2 }] },
      };
      const tracks = [fx.track, fx.track2];
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, zone: 'kitchen', tracks, fixtures });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      await page.route('**/v1/tags/suggestions**', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mine: suggestions.mine.filter((s) => !tags.some((t) => t.uri === fx.SONG && t.label === s.label)),
          following: suggestions.following.filter((s) => !tags.some((t) => t.uri === fx.SONG && t.label === s.label)),
          // (the file's genres in their own spelling: the page leaves one out whose tag is there)
          genres: [...suggestions.genres.filter((s) => !tags.some((t) => t.uri === fx.SONG && t.label === s.label)), ...['Hypnotic', 'Late-Night', '#Ambient', 'Électro', '#Deep-House'].map((label) => ({ label, origin: 'genre', count: 0, by: [] }))],
        }),
      }));
      await page.route('**/v1/tags/rename', (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        writeLog.push({ op: 'rename', ...body });
        if (failNextRename) {
          failNextRename = false;
          return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver write failed' }) });
        }
        const from = String(body.from || '').toLowerCase();
        const to = String(body.to || '').toLowerCase();
        let updated = 0;
        tags = tags.map((t) => { if (t.label === from) { updated++; return { ...t, label: to }; } return t; });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ to, updated, added: 1, removed: updated }) });
      });
      await page.route('**/v1/tags/merge', (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        writeLog.push({ op: 'merge', ...body });
        const sources = new Set((body.sources || []).map((x) => String(x).toLowerCase()));
        const to = String(body.to || '').toLowerCase();
        let removed = 0;
        tags = tags.map((t) => { if (sources.has(t.label)) { removed++; return { ...t, label: to }; } return t; });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ to, updated: removed, added: 1, removed }) });
      });
      let heldTracks = null; let refuseTracks = null;
      await page.route('**/v1/tags/bulk', (route) => { writeLog.push({ op: 'WHOLE LIBRARY' }); return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
      await page.route('**/v1/tags/tracks', async (route) => {
        if (heldTracks) await heldTracks;
        if (refuseTracks) return route.fulfill({ status: refuseTracks, contentType: 'application/json', body: JSON.stringify({ error: refuseTracks === 404 ? 'not found' : 'homeserver down' }) });
        const body = JSON.parse(route.request().postData() || '{}');
        const label = String(body.label || '').toLowerCase();
        writeLog.push({ op: 'bulk', label, count: (body.track_ids || []).length });
        for (const id of (body.track_ids || [])) {
          tags.push({ id: `b-${id}-${label}`, uri: `https://musicbrainz.org/recording/${id}`, label, created_at: 20, synced_at: 20 });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label, tagged: (body.track_ids || []).length, already: 0, skipped_no_identity: 0 }) });
      });
      await page.route('**/v1/tags**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname !== '/v1/tags') return route.fallback();
        const m = route.request().method();
        if (m === 'GET') {
          const trackId = url.searchParams.get('track_id');
          const albumId = url.searchParams.get('album_id');
          const artistId = url.searchParams.get('artist_id');
          const uri = url.searchParams.get('uri');
          const wantUri = trackId ? fx.SONG : albumId ? 'album:7' : artistId ? 'artist:11' : uri;
          const out = wantUri ? tags.filter((t) => t.uri === wantUri) : tags;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: wantUri, tags: out, homeserver: null }) });
        }
        if (m === 'PUT') {
          if (failNextPut) {
            const msg = failNextPut;
            failNextPut = null;
            return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: msg }) });
          }
          const body = JSON.parse(route.request().postData() || '{}');
          const label = String(body.label || '').toLowerCase();
          const wantUri = body.track_id ? fx.SONG : body.album_id ? 'album:7' : body.artist_id ? 'artist:11' : body.uri;
          writeLog.push({ op: 'put', label, uri: wantUri });
          tags.push({ id: `t-${tags.length + 1}`, uri: wantUri, label, created_at: 30, synced_at: 30 });
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: wantUri, label, tagged: true, synced: true, pending: false }) });
        }
        if (m === 'DELETE') {
          const lbl = String(url.searchParams.get('label') || '').toLowerCase();
          const trackId = url.searchParams.get('track_id');
          const wantUri = trackId ? fx.SONG : url.searchParams.get('uri');
          writeLog.push({ op: 'del', label: lbl, uri: wantUri });
          tags = tags.filter((t) => !(t.label === lbl && (!wantUri || t.uri === wantUri)));
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: wantUri || '', label: lbl, tagged: false }) });
        }
        return route.fallback();
      });

      // Open Now playing -> Tags sheet; verify D1 notice shown BEFORE first tag AND zero writes until tap
      await fx.go(page, '/genres');
      await page.waitForSelector('#np .np-art');
      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await page.evaluate((m) => {
        const btn = document.querySelector(m ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]') || document.querySelector('[data-npsheet="tags"]') || document.querySelector('[data-npsheet="more"]');
        if (btn) btn.click();
      }, phone);
      await page.waitForSelector('#nptagsugg .tag-sugg');

      check(writeLog.length === 0, `${at}: nothing tagged without a tap`);
      check(await page.$('.tag-d1') !== null, `${at}: D1 first-tag public notice visible before first tag`);
      const order = await page.$$eval('#nptagsugg .tag-sugg-group', (gs) => gs.map((g) => g.dataset.torigin));
      check(order.join(',') === 'mine,following,genre', `${at}: suggestion order mine -> following -> genre (${order.join(',')})`);
      if (phone) {
        const box = await page.locator('#nptagsugg .tag-sugg').first().boundingBox();
        check(box && box.height >= 44, `${at}: suggestion chip tap height >= 44px (${box && box.height})`);
      }

      // One tap on "hypnotic" adds it immediately and hides D1 notice afterwards
      await page.click('#nptagsugg [data-tsugg="hypnotic"]');
      await page.waitForSelector('[data-np-tag="hypnotic"]');
      check(writeLog.some((w) => w.op === 'put' && w.label === 'hypnotic'), `${at}: one tap wrote tag #hypnotic`);
      check(await page.$('.tag-d1') === null, `${at}: D1 public notice shows once and hides after first tag`);

      // The suggestions asked again leave it out in every spelling
      check(await page.waitForFunction(() => !document.querySelector('#nptagsugg [data-tsugg="hypnotic"]') && document.querySelector('#nptagsugg [data-tsugg="hardcore"]'), null, { timeout: 15000 }).then(() => true, () => false)
        && await page.$('#nptagsugg [data-tsugg="Hypnotic"]') === null, `${at}: Now playing offers no tag that is there already, also spelled Hypnotic`);

      // Tap own tag chip in Now playing removes via DELETE /tags (with Undo)
      await page.click('[data-np-tag="hypnotic"].own');
      await page.waitForFunction(() => !document.querySelector('[data-np-tag="hypnotic"]'));
      check(writeLog.some((w) => w.op === 'del' && w.label === 'hypnotic'), `${at}: tapping own chip removed tag via DELETE /tags`);
      await page.keyboard.press('Escape');

      // Song row menu -> Tag… -> held/IME Enter ignored, focus stays on suggestion while saving, one-tap suggestion
      await fx.go(page, '/tracks');
      await page.waitForSelector('#tracklist .track');
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, `${at}: song row menu offers Tag…`);
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-tsugg="late-night"]');
      const putsBeforeKey = writeLog.filter((w) => w.op === 'put').length;
      // Enter pressed on the heading and still held when the box gets the focus: its repeats send nothing; pressed anew it sends
      const puts = () => writeLog.filter((w) => w.op === 'put').length - putsBeforeKey;
      await page.fill('#tdinput', 'held-ime');
      await page.evaluate(() => { const h = document.querySelector('.tagdialog h2'); h.tabIndex = -1; h.focus(); });
      await page.keyboard.down('Enter');
      await page.focus('#tdinput');
      await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); // (trusted repeats)
      const heldNow = await page.$eval('#tdinput', (el) => ({ val: el.value, ro: el.readOnly }));
      await page.keyboard.up('Enter');
      check(heldNow.val === 'held-ime' && !heldNow.ro && puts() === 0, `${at}: a held Enter in the tag dialog does not submit (${JSON.stringify(heldNow)})`);
      await page.keyboard.press('Enter');
      await page.waitForSelector('.tagdialog [data-tdopen="held-ime"]');
      check(puts() === 1, `${at}: Enter pressed anew sends the tag once (${puts()})`);
      const ime = await page.evaluate(() => { const inp = document.querySelector('#tdinput'); const send = (extra) => { const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...extra }); inp.dispatchEvent(e); return e.defaultPrevented; }; return [send({ isComposing: true }), send({ keyCode: 229 })]; });
      check(ime.every(Boolean), `${at}: the Enter that ends a word of an input method sends nothing (${ime})`);
      await page.waitForFunction(() => !document.querySelector('#tdinput').readOnly);
      // Focus stays on suggestion chip (aria-disabled, not disabled) while tag is being saved
      const put1 = await holdTagPut(page);
      await page.focus('.tagdialog [data-tsugg="late-night"]');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('.tagdialog [data-tsugg="late-night"]')?.getAttribute('aria-busy') === 'true');
      const whileSaving = await page.evaluate(() => {
        const b = document.querySelector('.tagdialog [data-tsugg="late-night"]');
        return { focused: document.activeElement === b, disabled: b.disabled, ariaDisabled: b.getAttribute('aria-disabled'), ariaBusy: b.getAttribute('aria-busy') };
      });
      check(whileSaving.focused && !whileSaving.disabled && whileSaving.ariaDisabled === 'true' && whileSaving.ariaBusy === 'true', `${at}: suggestion chip keeps focus (aria-disabled/aria-busy) while tag is saving (${JSON.stringify(whileSaving)})`);
      await page.keyboard.press('Enter'); // duplicate press while busy is ignored
      await page.focus('#tdinput'); // (the person goes on to the box: it keeps the focus)
      await put1.release();
      await page.waitForSelector('.tagdialog [data-tdopen="late-night"]');
      check(writeLog.filter((w) => w.op === 'put' && w.label === 'late-night').length === 1, `${at}: duplicate Enter while saving sends only one PUT`);
      check(await page.evaluate(() => document.activeElement?.id === 'tdinput'), `${at}: the box keeps the focus moved to it while the tag was saved`);
      check(await page.$$eval('.tagdialog [data-tsugg]', (b) => b.map((x) => x.dataset.tsugg)).then((l) => l.includes('Hypnotic') && !l.includes('Late-Night')), `${at}: the Tag dialog offers no tag that is there already, also spelled Late-Night`);
      // Typing the same tag while a suggestion is saving says it is being saved and sends no second PUT;
      // and submitting a tag via the form marks a matching suggestion chip busy and deduplicates clicks
      const putsBeforeDup = writeLog.filter((w) => w.op === 'put').length;
      const put2 = await holdTagPut(page);
      await page.click('.tagdialog [data-tsugg="Hypnotic"]');
      await page.waitForFunction(() => document.querySelector('.tagdialog [data-tsugg="Hypnotic"]')?.getAttribute('aria-busy') === 'true');
      await page.fill('#tdinput', 'hypnotic');
      await page.click('#tdadd');
      const dupMsg = await page.textContent('#tdmsg');
      check(/#hypnotic is being saved/.test(dupMsg || ''), `${at}: typing a tag while its suggestion saves says it is being saved (${dupMsg})`);
      await put2.release();
      await page.waitForSelector('.tagdialog [data-tdopen="hypnotic"]');
      check(writeLog.filter((w) => w.op === 'put').length - putsBeforeDup === 1 && await page.$eval('#tdinput', (el) => el.value) === 'hypnotic', `${at}: typing while suggestion saves sends only one PUT (${writeLog.filter((w) => w.op === 'put').length - putsBeforeDup})`);
      await page.fill('#tdinput', '');

      const putsBeforeForm = writeLog.filter((w) => w.op === 'put').length;
      const put3 = await holdTagPut(page);
      await page.fill('#tdinput', 'hardcore');
      await page.click('#tdadd');
      await page.waitForFunction(() => document.querySelector('.tagdialog [data-tsugg="hardcore"]')?.getAttribute('aria-busy') === 'true', null, { timeout: 2000 }).catch(() => {});
      const chipBusyOnForm = await page.$eval('.tagdialog [data-tsugg="hardcore"]', (el) => ({
        ariaBusy: el.getAttribute('aria-busy'),
        ariaDisabled: el.getAttribute('aria-disabled'),
      }));
      check(chipBusyOnForm.ariaBusy === 'true' && chipBusyOnForm.ariaDisabled === 'true', `${at}: submitting #tdform marks matching suggestion chip busy (${JSON.stringify(chipBusyOnForm)})`);
      await page.click('.tagdialog [data-tsugg="hardcore"]', { force: true });
      await put3.release();
      await page.waitForSelector('.tagdialog [data-tdopen="hardcore"]');
      check(writeLog.filter((w) => w.op === 'put').length - putsBeforeForm === 1, `${at}: clicking suggestion while #tdform saves sends only one PUT (${writeLog.filter((w) => w.op === 'put').length - putsBeforeForm})`);

      // Suggestions with leading `#` or non-ASCII uppercase still mark busy from both #tdform and one-tap click
      for (const [typed, suggAttr] of [['ambient', '#Ambient'], ['électro', 'Électro']]) {
        const putNorm = await holdTagPut(page);
        await page.fill('#tdinput', typed);
        await page.click('#tdadd');
        await page.waitForFunction((s) => document.querySelector(`.tagdialog [data-tsugg="${CSS.escape(s)}"]`)?.getAttribute('aria-busy') === 'true', suggAttr, { timeout: 2000 }).catch(() => {});
        const normBusy = await page.$eval(`.tagdialog [data-tsugg="${suggAttr}"]`, (el) => ({
          ariaBusy: el.getAttribute('aria-busy'),
          ariaDisabled: el.getAttribute('aria-disabled'),
        }));
        check(normBusy.ariaBusy === 'true' && normBusy.ariaDisabled === 'true', `${at}: submitting ${typed} marks suggestion ${suggAttr} busy (${JSON.stringify(normBusy)})`);
        await putNorm.release();
        await page.waitForSelector(`.tagdialog [data-tdopen="${typed}"]`);
      }

      // Wait for loadSugg() triggered by deleting #ambient while #Deep-House PUT is in flight -> paint() redraws #tdsugg
      let suggSeen; let suggRel;
      const waitSugg = new Promise((r) => { suggSeen = r; });
      const holdSugg = new Promise((r) => { suggRel = r; });
      const suggGate = async (route) => {
        suggSeen();
        await holdSugg;
        await page.unroute('**/v1/tags/suggestions**', suggGate);
        return route.fallback();
      };
      await page.route('**/v1/tags/suggestions**', suggGate);
      await page.click('.tagdialog [data-tdrm="ambient"]');
      await page.waitForFunction(() => !document.querySelector('.tagdialog [data-tdrm="ambient"]'), null, { timeout: 5000 });
      await Promise.race([waitSugg, new Promise((_, rej) => setTimeout(() => rej(new Error('GET /tags/suggestions not seen')), 15000))]);
      const putTapNorm = await holdTagPut(page);
      await page.click('.tagdialog [data-tsugg="#Deep-House"]');
      await page.evaluate(() => { window.__suggBeforeRedraw = document.querySelector('.tagdialog [data-tsugg="#Deep-House"]'); });
      suggRel();
      await page.waitForFunction(() => {
        const cur = document.querySelector('.tagdialog [data-tsugg="#Deep-House"]');
        return !!cur && cur !== window.__suggBeforeRedraw;
      }, null, { timeout: 5000 });
      const tapNormBusy = await page.$eval('.tagdialog [data-tsugg="#Deep-House"]', (el) => ({
        ariaBusy: el.getAttribute('aria-busy'),
        ariaDisabled: el.getAttribute('aria-disabled'),
      }));
      check(tapNormBusy.ariaBusy === 'true' && tapNormBusy.ariaDisabled === 'true', `${at}: clicking #Deep-House suggestion keeps it busy across redraw (${JSON.stringify(tapNormBusy)})`);
      await putTapNorm.release();
      await page.waitForSelector('.tagdialog [data-tdopen="deep-house"]');

      // Failed suggestion-chip PUT /tags inside open .tagdialog reports inside #tdmsg (role="alert"), not behind the modal backdrop
      failNextPut = 'homeserver rejected tag';
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.focus('.tagdialog [data-tsugg="Hypnotic"], .tagdialog [data-tsugg]');
      const errSugg = await page.evaluate(() => document.activeElement?.dataset?.tsugg || '');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /homeserver rejected tag/.test(document.querySelector('.tagdialog #tdmsg')?.textContent || ''), null, { timeout: 2000 }).catch(() => {});
      const dlgErr = await page.evaluate(() => ({
        msg: document.querySelector('.tagdialog #tdmsg')?.textContent?.trim() || '',
        role: document.querySelector('.tagdialog #tdmsg')?.getAttribute('role') || '',
        toast: document.querySelector('#toast')?.textContent?.trim() || '',
        focusedSugg: document.activeElement?.dataset?.tsugg || '',
      }));
      check(/homeserver rejected tag/.test(dlgErr.msg) && dlgErr.role === 'alert' && !dlgErr.toast && dlgErr.focusedSugg === errSugg,
        `${at}: failed suggestion-chip tap shows error inside #tdmsg instead of hidden toast (${JSON.stringify(dlgErr)})`);

      await page.click('#tdclose');

      // Album page #imore -> Tag…
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('#imore');
      await page.click('#imore');
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, `${at}: album #imore offers Tag…`);
      await page.keyboard.press('Escape');

      // Artist page #imore -> Tag…
      await fx.go(page, '/artist/lib-11');
      await page.waitForSelector('#imore');
      await page.click('#imore');
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, `${at}: artist #imore offers Tag…`);
      await page.keyboard.press('Escape');

      // Multi-select several songs (on album /album/lib-7 with 2 songs) -> Tag… dialog
      await fx.go(page, '/album/lib-7');
      await page.waitForSelector('[data-selstart]');
      await page.click('[data-selstart]');
      await page.click('.selbar [data-sel="all"]');
      await page.click('.selbar [data-sel="tag"]');
      await page.waitForSelector('.tagdialog #tdinput');
      await page.fill('#tdinput', 'warm');
      await page.click('#tdadd');
      await page.waitForFunction(() => !document.querySelector('.tagdialog') && !document.querySelector('.selbar'));
      const said = await page.textContent('#toast');
      check(/Tagged 2 songs #warm/.test(said), `${at}: it says how many songs were tagged (${said})`);
      check(writeLog.some((w) => w.op === 'bulk' && w.label === 'warm' && w.count === 2), `${at}: multi-select bulk tagged 2 songs`);

      // Genres -> Manage tags -> /tags page: failed rename preserves old tag; succeeding rename + merge + remove work
      await fx.go(page, '/genres');
      await page.waitForSelector('#openmytags');
      await page.click('#openmytags');
      await page.waitForSelector('#yourtags [data-ytrow="acid"]');

      failNextRename = true;
      await page.click('[data-ytrename="acid"]');
      await page.waitForSelector('dialog .input');
      await page.fill('dialog .input', 'acid-2');
      await page.click('dialog .btn.primary');
      await page.waitForFunction(() => /homeserver|write failed/i.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      check(writeLog.some((w) => w.op === 'rename' && w.from === 'acid' && w.to === 'acid-2') && /homeserver|write failed/i.test(await page.textContent('#toast')), `${at}: a rename the node refuses says so (${await page.textContent('#toast')})`);
      await page.waitForSelector('[data-ytrow="acid"]');
      check(await page.$('[data-ytrow="acid-2"]') === null, `${at}: …and the old tag is still there`);
      // Blank/#-only input in Rename dialog shows inline validation inside the modal dialog (not behind backdrop)
      await page.click('[data-ytrename="acid"]');
      await page.waitForSelector('dialog .input');
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.fill('dialog .input', '###');
      await page.click('dialog .btn.primary');
      await page.waitForTimeout(150);
      const blankRename = await page.evaluate(() => ({
        open: !!document.querySelector('dialog[open] .input'),
        msg: document.querySelector('dialog[open] p.muted[role="alert"]')?.textContent?.trim() || '',
        toast: document.querySelector('#toast')?.textContent?.trim() || '',
      }));
      check(blankRename.open && /Enter a tag\./.test(blankRename.msg) && /All items with this tag get the new tag before the old tag is removed\./.test(blankRename.msg) && !blankRename.toast, `${at}: #-only Rename shows Enter a tag while keeping explanation inside modal dialog (${JSON.stringify(blankRename)})`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));

      // The same rename when the node takes it
      const rename = async (from, to) => { await page.click(`[data-ytrename="${from}"]`); await page.waitForSelector('dialog .input'); await page.fill('dialog .input', to); await page.click('dialog .btn.primary'); };
      await rename('acid', '#Acid-2');
      check(await page.waitForSelector('[data-ytrow="acid-2"]', { timeout: 5000 }).then(() => true, () => false) && await page.$('[data-ytrow="acid"]') === null, `${at}: a rename shows the new tag in the old one's place`);
      // Onto itself with a #: nothing to do
      const before = writeLog.length;
      await rename('acid-2', '#acid-2');
      await page.waitForFunction(() => !document.querySelector('dialog'));
      check(writeLog.length === before, `${at}: a tag renamed to itself sends nothing`);
      // Onto one there is already: asked first, as the two can't be told apart afterwards
      await rename('acid-2', 'warm');
      const asks = await page.waitForFunction(() => /Merge #acid-2 into #warm/.test(document.querySelector('dialog h2')?.textContent || ''), null, { timeout: 3000 }).then(() => true, () => false);
      check(asks && writeLog.length === before, `${at}: a rename onto a tag you have asks before it merges them`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog'));
      check(writeLog.length === before, `${at}: …and Cancel leaves both`);
      await rename('acid-2', 'acid');
      await page.waitForSelector('[data-ytrow="acid"]');

      // Merge "acid" + "warm" -> "rave"
      await page.check('[data-ytpick="acid"]');
      await page.check('[data-ytpick="warm"]');
      await page.click('#ytmerge');
      await page.waitForSelector('dialog .input');
      await page.fill('dialog .input', 'rave');
      await page.click('dialog .btn.primary');
      await page.waitForSelector('[data-ytrow="rave"]');
      check(await page.$('[data-ytrow="acid"]') === null && await page.$('[data-ytrow="warm"]') === null, `${at}: merged tags replaced by #rave`);

      const overflow = await page.evaluate(() => { const m = document.getElementById('main'); return m.scrollWidth > m.clientWidth || document.documentElement.scrollWidth > document.documentElement.clientWidth; });
      check(!overflow, `${at}: no horizontal overflow on /tags`);

      // Remove #rave
      await page.click('[data-ytdel="rave"]');
      await page.waitForSelector('dialog .btn.danger');
      await page.click('dialog .btn.danger');
      await page.waitForFunction(() => !document.querySelector('[data-ytrow="rave"]'));

      // The dialog closed while its songs are being tagged: what came of it is still said
      const pick = async () => { await fx.go(page, '/album/lib-7'); await page.click('[data-selstart]'); await page.click('.selbar [data-sel="all"]'); await page.click('.selbar [data-sel="tag"]'); await page.waitForSelector('.tagdialog #tdinput'); await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); };
      let go; heldTracks = new Promise((res) => { go = res; }); refuseTracks = 500;
      await pick(); await page.fill('#tdinput', 'gone'); await page.click('#tdadd');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.tagdialog'));
      go();
      check(await page.waitForFunction(() => document.querySelector('#toast')?.textContent.trim(), null, { timeout: 5000 }).then(() => true, () => false), `${at}: a tag that failed after the dialog was closed is said (${await page.textContent('#toast')})`);
      // A node from before this has no such path: song by song, never its whole library
      heldTracks = null; refuseTracks = 404; writeLog = [];
      await pick(); await page.fill('#tdinput', 'older'); await page.click('#tdadd');
      await page.waitForFunction(() => !document.querySelector('.tagdialog'));
      check(writeLog.filter((w) => w.op === 'put' && w.label === 'older').length === 2 && !writeLog.some((w) => w.op === 'WHOLE LIBRARY'), `${at}: an older node gets the songs one by one (${JSON.stringify(writeLog)})`);

      // A tag typed while the dialog still loads: it stays when the older answer comes
      let answer; const slow = new Promise((res) => { answer = res; }); let first = true;
      const old = JSON.stringify({ uri: fx.SONG, tags: [], homeserver: null });
      const late = async (route) => { if (!first || route.request().method() !== 'GET') return route.fallback(); first = false; await slow; return route.fulfill({ status: 200, contentType: 'application/json', body: old }); };
      await page.route(/\/v1\/tags\?track_id=/, late);
      await fx.go(page, '/tracks');
      await page.locator('#tracklist [data-act="more"]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog #tdinput');
      await page.fill('#tdinput', 'quick'); await page.click('#tdadd');
      await page.waitForFunction(() => /Tagged #quick/.test(document.querySelector('#tdmsg')?.textContent || ''));
      answer();
      check(await page.waitForSelector('.tagdialog [data-tdopen="quick"]', { timeout: 5000 }).then(() => true, () => false), `${at}: a tag added while the dialog loads is shown once it has loaded`);
      await page.unroute(/\/v1\/tags\?track_id=/, late);
      check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }

    // 2. Listener: sees Tag… in song menu + Now playing Tags + /tags homeserver tags without touching owner
    {
      let hsPut = 0;
      const { context, page } = await fx.create(browser, 1280, {
        role: 'listener',
        zone: 'kitchen',
        tracks: [fx.track],
        fixtures: {
          '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null } },
          '/zones': { body: zones },
          '/outputs': { body: outputs },
          '/zones/kitchen/queue': { body: zones[0].queue },
          '/tags/suggestions': { body: { mine: [{ label: 'my-vibe', origin: 'mine', count: 1, by: [] }], following: [], genres: [] } },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      await page.route('**/v1/tags**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/v1/tags/suggestions') return route.fallback();
        const m = route.request().method();
        if (m === 'PUT') {
          hsPut++;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: fx.SONG, label: 'my-vibe', tagged: true, synced: true, pending: false }) });
        }
        if (m === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ uri: null, tags: hsPut ? [{ id: 'l1', uri: fx.SONG, label: 'my-vibe', created_at: 1, synced_at: 1 }] : [], homeserver: { connected: true, lost: false, pending: 0, stale: false } }) });
        }
        return route.fallback();
      });

      await fx.go(page, '/tracks');
      await page.waitForSelector('#tracklist .track');
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.waitForSelector('.menu');
      check(await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).count() > 0, 'listener: song row menu offers Tag…');
      await page.keyboard.press('Escape');

      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await page.click('.np-sheet-tabs [data-npsheet="tags"]');
      await page.waitForSelector('#nptagsugg [data-tsugg="my-vibe"]');
      await page.click('#nptagsugg [data-tsugg="my-vibe"]');
      await page.waitForSelector('[data-np-tag="my-vibe"]');
      check(hsPut === 1, 'listener: one-tap in Now playing tags on own homeserver');

      await fx.go(page, '/tags');
      await page.waitForSelector('[data-ytrow="my-vibe"]');
      await page.click('[data-ytopen="my-vibe"]');
      await page.waitForFunction(() => location.pathname === '/tag/my-vibe');
      await context.close();
    }

    // 3. A listener without a homeserver here picks several streamed songs: asked to connect once, not once a song
    {
      const songs = [1, 2, 3].map((n) => ({ no: n, title: `Stream ${n}`, artist: 'Sefa', uri: `tidal:track:${n}`, page: `https://tidal.com/track/${n}`, id: `tidal-${n}` }));
      const album = { kind: 'album', id: 'tidal-5', title: 'Streams', source_id: 'tidal', source: 'TIDAL', target: { uri: 'https://tidal.com/album/5' }, artist: { name: 'Sefa' }, songs, albums: [], releases: [], links: [], also_on: [], tags: [], connect: [], open_on: [], versions: [] };
      const { context, page } = await fx.create(browser, 1280, { role: 'listener', zone: 'kitchen', tracks: [fx.track], fixtures: { '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null } }, '/zones': { body: zones }, '/outputs': { body: outputs }, '/item/album/tidal-5': { body: album } } });
      let puts = 0;
      await page.route(/\/v1\/tags(\?|$)/, (r) => { if (r.request().method() !== 'PUT') return r.fulfill({ json: { tags: [], homeserver: { connected: false, lost: false, pending: 0, stale: false } } }); puts++; return r.fulfill({ status: 409, json: { error: 'Connect your homeserver first', needs_connect: true, lost: false } }); });
      await page.route('**/v1/me/homeserver/connect', (r) => r.fulfill({ json: { id: 'x', url: 'pubkyring://x', qr_svg: '' } }));
      await fx.go(page, '/album/tidal-5');
      await page.click('[data-selstart]'); await page.click('.selbar [data-sel="all"]'); await page.click('.selbar [data-sel="tag"]');
      await page.waitForSelector('.tagdialog #tdinput');
      check(await page.$('.tagdialog .tag-d1') !== null, 'listener: the dialog says tags are public before the first one');
      await page.fill('#tdinput', 'mine'); await page.click('#tdadd');
      await page.waitForSelector('[data-hsclose]'); await page.click('[data-hsclose]');
      await page.waitForFunction(() => document.querySelector('.tagdialog #tdmsg')?.textContent.trim());
      check(puts === 1 && await page.$('[data-hsclose]') === null, `listener without a homeserver: asked once, not for every song (${puts})`);
      // Approved on the way: the tag is there and the note about connecting is gone
      let on = false;
      await page.unroute(/\/v1\/tags(\?|$)/);
      await page.route(/\/v1\/tags(\?|$)/, (r) => { const m = r.request().method(); if (m === 'PUT') return on ? r.fulfill({ json: { uri: 'https://tidal.com/track/1', label: 'mine', tagged: true } }) : r.fulfill({ status: 409, json: { error: 'Connect your homeserver first', needs_connect: true, lost: false } }); return r.fulfill({ json: { tags: on ? [{ uri: 'https://tidal.com/track/1', label: 'mine', created_at: 1, synced: true }] : [], homeserver: { connected: on, lost: false, pending: 0, stale: false } } }); });
      await page.route('**/v1/me/homeserver/connect/poll**', (r) => { on = true; return r.fulfill({ json: { state: 'ok' } }); });
      await page.click('#tdclose'); await fx.go(page, '/album/tidal-5');
      await page.locator('#main [data-act="more"], #main .srow [aria-haspopup]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-tdconnect]');
      await page.fill('#tdinput', '#'); await page.keyboard.press('Enter');
      await page.fill('#tdinput', 'mine'); await page.click('#tdadd');
      check(await page.waitForSelector('.tagdialog [data-tdopen="mine"]', { timeout: 8000 }).then(() => true, () => false) && await page.waitForFunction(() => !document.querySelector('.tagdialog [data-tdconnect]'), null, { timeout: 5000 }).then(() => true, () => false), 'listener: approved while tagging, the tag is there and nothing asks to connect again');
      await context.close();
    }

    // 3b. Now playing: #nptagsugg chips with leading "#" or non-ASCII letters (İ) keep aria-busy
    // across addTyped and sugAsk redraws without double-marking, and restore focus on redraw.
    for (const [width, phone] of [[1280, false], [360, true]]) {
      const at = `${width}px`;
      let tags = [];
      let putCount = 0;
      let sugDelay = null;
      let tagReadDelay = null;
      let sugList = {
        mine: [{ label: '#Ambient', origin: 'mine', count: 1, by: [] }, { label: 'İndie', origin: 'mine', count: 1, by: [] }],
        following: [],
        genres: [],
      };
      const { context, page, state } = await fx.create(browser, width, {
        mobile: phone,
        zone: 'kitchen',
        tracks: [fx.track],
        fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      await page.route('**/v1/tags/suggestions**', async (route) => {
        if (sugDelay) await sugDelay;
        return route.fulfill({ json: sugList });
      });
      await page.route('**/v1/tags**', async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (u.pathname === '/v1/tags' && req.method() === 'PUT') {
          putCount++;
          const body = req.postDataJSON();
          tags.push({ id: `t-${putCount}`, uri: fx.SONG, label: body.label, created_at: 100 + putCount, synced_at: 100 + putCount });
          return route.fulfill({ json: { uri: fx.SONG, label: body.label, tagged: true } });
        }
        if (u.pathname === '/v1/tags' && req.method() === 'DELETE') {
          const lbl = u.searchParams.get('label');
          tags = tags.filter((t) => t.label !== lbl);
          return route.fulfill({ json: { uri: fx.SONG, label: lbl, removed: true } });
        }
        if (tagReadDelay) await tagReadDelay;
        return route.fulfill({ json: { uri: fx.SONG, tags, homeserver: { connected: true, lost: false, pending: 0, stale: false } } });
      });
      await fx.go(page, '/tracks');
      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await page.click(phone ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]');
      await page.waitForSelector('#nptagsugg [data-tsugg="#Ambient"]');
      await page.waitForSelector('#nptagsugg [data-tsugg="İndie"]');

      // Typing "ambient" in #nptagadd marks #Ambient chip busy and blocks duplicate clicks
      const putA = await holdTagPut(page);
      await page.fill('#nptagadd', 'ambient');
      await page.click('#nptagbtn');
      await page.waitForFunction(() => document.querySelector('#nptagsugg [data-tsugg="#Ambient"]')?.getAttribute('aria-busy') === 'true', null, { timeout: 1500 }).catch(() => {});
      const busyHash = await page.$eval('#nptagsugg [data-tsugg="#Ambient"]', (el) => ({ busy: el.getAttribute('aria-busy'), dis: el.getAttribute('aria-disabled') }));
      check(busyHash.busy === 'true' && busyHash.dis === 'true', `${at} 3b: addTyped "ambient" marks #Ambient chip busy (${JSON.stringify(busyHash)})`);
      await page.click('#nptagsugg [data-tsugg="#Ambient"]', { force: true });
      await putA.release();
      await page.waitForSelector('[data-np-tag="ambient"]');
      check(putCount === 1, `${at} 3b: #Ambient cannot be double-submitted while addTyped saves (${putCount})`);

      // Clicking "İndie" while a cached suggestion list is redrawn by sugAsk keeps aria-busy and focus on İndie
      await page.evaluate(() => document.querySelector('#npclose').click());
      await page.waitForFunction(() => document.querySelector('#nowplaying')?.hidden !== false);
      let relSug; sugDelay = new Promise((r) => { relSug = r; });
      await page.click('#np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');
      await page.click(phone ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]');
      await page.waitForSelector('#nptagsugg [data-tsugg="İndie"]');
      const putI = await holdTagPut(page);
      await page.focus('#nptagsugg [data-tsugg="İndie"]');
      await page.keyboard.press('Enter');
      await page.evaluate(() => { const el = document.querySelector('#nptagsugg [data-tsugg="İndie"]'); if (el) el.dataset.beforeRedraw = '1'; });
      sugDelay = null; relSug();
      await page.waitForFunction(() => {
        const el = document.querySelector('#nptagsugg [data-tsugg="İndie"]');
        return !!el && !el.dataset.beforeRedraw;
      }, null, { timeout: 4000 });
      const redrawnI = await page.evaluate(() => {
        const el = document.querySelector('#nptagsugg [data-tsugg="İndie"]');
        return { busy: el?.getAttribute('aria-busy'), dis: el?.getAttribute('aria-disabled'), focused: document.activeElement === el };
      });
      check(redrawnI.busy === 'true' && redrawnI.dis === 'true' && redrawnI.focused, `${at} 3b: İndie keeps busy and focus across sugAsk redraw (${JSON.stringify(redrawnI)})`);
      await putI.release();
      await page.waitForFunction(() => document.querySelectorAll('[data-np-tag]').length === 2);

      // openTagDialog: typing "ambient" marks #Ambient chip busy and clicking "İndie" keeps aria-busy & focus across loadDlg redraw
      await page.evaluate(() => document.querySelector('#npclose').click());
      await page.waitForFunction(() => document.querySelector('#nowplaying')?.hidden !== false);
      tags = []; putCount = 0;
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-tsugg="#Ambient"]');
      const putDlgA = await holdTagPut(page);
      await page.fill('.tagdialog #tdinput', 'ambient');
      await page.click('.tagdialog #tdadd');
      await page.waitForFunction(() => document.querySelector('.tagdialog [data-tsugg="#Ambient"]')?.getAttribute('aria-busy') === 'true', null, { timeout: 1500 }).catch(() => {});
      const dlgBusyHash = await page.$eval('.tagdialog [data-tsugg="#Ambient"]', (el) => ({ busy: el.getAttribute('aria-busy'), dis: el.getAttribute('aria-disabled') }));
      check(dlgBusyHash.busy === 'true' && dlgBusyHash.dis === 'true', `${at} 3b: Tag dialog typing "ambient" marks #Ambient chip busy (${JSON.stringify(dlgBusyHash)})`);
      await page.click('.tagdialog [data-tsugg="#Ambient"]', { force: true });
      await putDlgA.release();
      await page.waitForSelector('.tagdialog [data-tdopen="ambient"]');
      check(putCount === 1, `${at} 3b: Tag dialog #Ambient cannot be double-submitted (${putCount})`);
      await page.click('#tdclose');
      await page.waitForFunction(() => !document.querySelector('.tagdialog'));

      let relTagRead; tagReadDelay = new Promise((r) => { relTagRead = r; });
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-tsugg="İndie"]');
      const putDlgI = await holdTagPut(page);
      await page.focus('.tagdialog [data-tsugg="İndie"]');
      await page.keyboard.press('Enter');
      await page.evaluate(() => { const el = document.querySelector('.tagdialog [data-tsugg="İndie"]'); if (el) el.dataset.beforeRedraw = '1'; });
      tagReadDelay = null; relTagRead();
      await page.waitForFunction(() => {
        const el = document.querySelector('.tagdialog [data-tsugg="İndie"]');
        return !!el && !el.dataset.beforeRedraw;
      }, null, { timeout: 4000 });
      const dlgRedrawnI = await page.evaluate(() => {
        const el = document.querySelector('.tagdialog [data-tsugg="İndie"]');
        return { busy: el?.getAttribute('aria-busy'), dis: el?.getAttribute('aria-disabled'), focused: document.activeElement === el };
      });
      check(dlgRedrawnI.busy === 'true' && dlgRedrawnI.dis === 'true' && dlgRedrawnI.focused, `${at} 3b: Tag dialog İndie keeps busy and focus across loadDlg redraw (${JSON.stringify(dlgRedrawnI)})`);
      await putDlgI.release();
      await page.waitForSelector('.tagdialog [data-tdopen="i\u0307ndie"], .tagdialog [data-tdopen]');
      await page.click('#tdclose');
      await page.waitForFunction(() => !document.querySelector('.tagdialog'));

      // openTagDialog: when a redraw normalizes a focused suggestion's "#" prefix / casing, focus stays on it and advances cleanly after save
      tags = [{ id: 't-rock', uri: fx.SONG, label: 'rock', created_at: 10, synced_at: 10 }];
      sugList = {
        mine: [{ label: 'Chill', origin: 'mine', count: 1, by: [] }, { label: '#Ambient', origin: 'mine', count: 1, by: [] }, { label: 'İndie', origin: 'mine', count: 1, by: [] }],
        following: [],
        genres: [],
      };
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-tdrm="rock"]');
      await page.waitForSelector('.tagdialog [data-tsugg="#Ambient"]');
      let relSugNorm; sugDelay = new Promise((r) => { relSugNorm = r; });
      await page.click('.tagdialog [data-tdrm="rock"]');
      await page.waitForFunction(() => !document.querySelector('.tagdialog [data-tdrm="rock"]'));
      sugList = {
        mine: [{ label: 'Chill', origin: 'mine', count: 1, by: [] }, { label: 'ambient', origin: 'mine', count: 1, by: [] }, { label: 'İndie', origin: 'mine', count: 1, by: [] }],
        following: [],
        genres: [],
      };
      const putDlgNorm = await holdTagPut(page);
      await page.focus('.tagdialog [data-tsugg="#Ambient"]');
      await page.keyboard.press('Enter');
      sugDelay = null; relSugNorm();
      await page.waitForSelector('.tagdialog [data-tsugg="ambient"]');
      const dlgNormKept = await page.evaluate(() => ({
        focused: document.activeElement?.dataset?.tsugg || null,
        busy: document.querySelector('.tagdialog [data-tsugg="ambient"]')?.getAttribute('aria-busy'),
      }));
      check(dlgNormKept.focused === 'ambient' && dlgNormKept.busy === 'true', `${at} 3b: Tag dialog keeps focus and busy on ambient after #Ambient -> ambient redraw (${JSON.stringify(dlgNormKept)})`);
      await putDlgNorm.release();
      await page.waitForSelector('.tagdialog [data-tdopen="ambient"]');
      const dlgNormNext = await page.evaluate(() => document.activeElement?.dataset?.tsugg || document.activeElement?.id || null);
      check(dlgNormNext === 'İndie', `${at} 3b: Tag dialog advances focus to İndie after #Ambient -> ambient save (${dlgNormNext})`);
      await page.click('#tdclose');
      await page.waitForFunction(() => !document.querySelector('.tagdialog'));

      // Grouped duplicate tag in a later section (exact same label "late-night" in mine and genres): pressing genres advances past genres ("techno"), not back into mine ("chill")
      tags = [];
      sugList = {
        mine: [{ label: 'late-night', origin: 'mine', count: 1, by: [] }, { label: 'chill', origin: 'mine', count: 1, by: [] }],
        following: [],
        genres: [{ label: 'late-night', origin: 'genre', count: 1, by: [] }, { label: 'techno', origin: 'genre', count: 1, by: [] }],
      };
      await page.locator('[data-act="more"]').first().click({ force: true });
      await page.locator('.menu .pop-item', { hasText: /^Tag…$/ }).click();
      await page.waitForSelector('.tagdialog [data-torigin="genre"] [data-tsugg="late-night"]');
      await page.focus('.tagdialog [data-torigin="genre"] [data-tsugg="late-night"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.tagdialog [data-tdopen="late-night"]');
      const dlgDupNext = await page.evaluate(() => document.activeElement?.dataset?.tsugg || document.activeElement?.id || null);
      check(dlgDupNext === 'techno', `${at} 3b: Tag dialog grouped duplicate late-night advances focus to techno (${dlgDupNext})`);
      await page.click('#tdclose');
      await page.waitForFunction(() => !document.querySelector('.tagdialog'));

      check(!state.errors.length, `${at} 3b: no page errors`);
      await context.close();
    }

    // 4. A listener's collection with an album and a link, both picked: the album is tagged, the link can't be
    {
      const REL = 'https://musicbrainz.org/release/11111111-2222-4333-8444-555555555555'; const PAGE = 'https://example.com/liner-notes';
      const sum = { ...fx.summary, id: 'm1', name: 'Mine', items: 2 };
      const { context, page } = await fx.create(browser, 1280, { role: 'listener', zone: 'kitchen', tracks: [fx.track], fixtures: { '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null } }, '/zones': { body: zones }, '/outputs': { body: outputs },
        '/playlists/m1': { body: { summary: sum, playlist: { ...sum, items: [{ uri: REL }, { uri: PAGE }] }, tracks: [null, null], entries: [{ kind: 'album', uri: REL, album: { id: 7, title: 'Journey', album_artist: 'Sefa', tracks: 2 } }, { kind: 'link', uri: PAGE }], local_tracks: [] } },
        '/playlists/m1/play-from': { body: { order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] }, own_order: false, items: [{ index: 0, uri: REL, plays_from: null, sources: [] }, { index: 1, uri: PAGE, plays_from: null, sources: [] }] } } } });
      const puts = [];
      await page.route(/\/v1\/tags(\?|$)/, (r) => { if (r.request().method() !== 'PUT') return r.fulfill({ json: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } }); puts.push(r.request().postDataJSON()); return r.fulfill({ json: { uri: REL, label: 'mine', tagged: true } }); });
      await fx.go(page, '/playlist/m1');
      await page.click('#plsongs [data-selstart]'); await page.click('.selbar [data-sel="all"]'); await page.click('.selbar [data-sel="tag"]');
      const opened = await page.waitForSelector('.tagdialog #tdinput', { timeout: 5000 }).then(() => true, () => false);
      const dlgWords = opened ? await page.evaluate(() => ({ h2: document.querySelector('.tagdialog h2')?.textContent?.trim(), btn: document.querySelector('.tagdialog #tdadd')?.textContent?.trim() })) : {};
      check(dlgWords.h2 === 'Tag 1 item' && dlgWords.btn === 'Tag item', `listener: Tag dialog says item for a listener's album (${JSON.stringify(dlgWords)})`);
      if (opened) { await page.fill('#tdinput', 'mine'); await page.click('#tdadd'); }
      const closed = await page.waitForFunction(() => !document.querySelector('.tagdialog') && !document.querySelector('.selbar'), null, { timeout: 5000 }).then(() => true, () => false);
      const itemToast = await page.textContent('#toast');
      check(opened && closed && puts.length === 1 && puts[0].uri === REL && puts[0].label === 'mine' && /Tagged 1 item #mine/.test(itemToast), `listener: an album and a link picked in a collection: the album gets the tag, toast says item, Select ends (${opened}, ${closed}, ${itemToast}, ${JSON.stringify(puts)})`);
      // The whole collection from its menu: the same
      puts.length = 0;
      await fx.go(page, '/playlist/m1');
      await page.click('#plmore'); await page.locator('.menu .pop-item', { hasText: /^Tag 1 item…$/ }).click();
      await page.waitForSelector('.tagdialog #tdinput', { timeout: 5000 });
      const menuBtnWord = await page.textContent('.tagdialog #tdadd');
      check(menuBtnWord.trim() === 'Tag item', `listener: collection menu Tag… button says Tag item (one album) (${menuBtnWord})`);
      await page.fill('#tdinput', 'mine'); await page.click('#tdadd');
      const done = await page.waitForFunction(() => !document.querySelector('.tagdialog'), null, { timeout: 5000 }).then(() => true, () => false);
      check(done && puts.length === 1 && puts[0].uri === REL, `listener: Tag… in the collection's menu leaves the link out (${done}, ${JSON.stringify(puts)})`);
      // A collection with only links has no Tag… in its #plmore menu
      const sumLinks = { ...fx.summary, id: 'm2', name: 'Links Only', items: 2 };
      const PAGE2 = 'https://example.com/interview';
      await page.route('**/v1/playlists/m2', (r) => r.fulfill({ json: { summary: sumLinks, playlist: { ...sumLinks, items: [{ uri: PAGE }, { uri: PAGE2 }] }, tracks: [null, null], entries: [{ kind: 'link', uri: PAGE }, { kind: 'link', uri: PAGE2 }], local_tracks: [] } }));
      await fx.go(page, '/playlist/m2');
      await page.click('#plmore');
      await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
      const linkMenu = await page.$$eval('.popover.menu:not([hidden]) .pop-item', (els) => els.map((e) => e.textContent.trim()));
      check(linkMenu.length > 0 && !linkMenu.some((t) => /^Tag\b/.test(t)), `listener: link-only collection has no Tag… in #plmore (${JSON.stringify(linkMenu)})`);
      await page.keyboard.press('Escape');
      await context.close();
    }

    // 5. Your tags (/tags): auto-polls while stale/pending, preserves filter caret, defers during dialog, keeps list on poll error, cancels on leave
    {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitUntil = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };
      const baseTags = ['ambient', 'chill', 'deep', 'dub', 'electro', 'house', 'techno', 'trance'].map((label, k) => ({ id: `t${k}`, uri: `https://musicbrainz.org/recording/11111111-1111-4111-8111-00000000000${k}`, label, created_at: 10 + k, synced: true, pending: false }));
      const extraTag = { id: 't9', uri: fx.SONG, label: 'zonal', created_at: 20, synced: true, pending: false };
      let phase = 'stale'; // 'stale' -> 'done' | 'fail' -> 'done'
      let polls = 0;
      const deletedTags = new Set();
      let pollGate = null; let onPollStart = null;
      const { context, page, state } = await fx.create(browser, 1280, { role: 'listener', tracks: [fx.track], fixtures: { '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null } } } });
      await page.route(/\/v1\/tags(\?|$)/, async (r) => {
        const u = new URL(r.request().url());
        if (r.request().method() === 'DELETE') {
          const lbl = String(u.searchParams.get('label') || '').toLowerCase();
          if (lbl) deletedTags.add(lbl);
          return r.fulfill({ json: { label: lbl, removed: 1, kept: 0 } });
        }
        if (r.request().method() !== 'GET' || u.searchParams.get('include_pending') !== '1') return r.fallback();
        polls++;
        if (onPollStart) { const cb = onPollStart; onPollStart = null; cb(); }
        if (pollGate) await pollGate;
        if (phase === 'fail') return r.fulfill({ status: 502, json: { error: 'homeserver busy' } });
        const synced = phase === 'done' || phase === 'ro';
        const tags = (phase === 'ro'
          ? [...baseTags.map((t) => (t.label === 'ambient' ? { ...t, read_only: true } : t)), extraTag]
          : synced ? [...baseTags, extraTag] : phase === 'more' ? [...baseTags, { ...extraTag, id: 't8', label: 'news' }] : baseTags).filter((t) => !deletedTags.has(t.label));
        return r.fulfill({ json: { tags, homeserver: { connected: true, lost: false, pending: synced ? 0 : 1, stale: !synced } } });
      });

      // 5a. Auto-polls while stale/pending and preserves #filter value + middle caret across redraw
      await fx.go(page, '/tags');
      await page.waitForSelector('#ytagain', { timeout: 8000 });
      await page.focus('#filter');
      await page.fill('#filter', 'amb');
      await page.evaluate(() => { const f = document.querySelector('#filter'); f.focus(); f.setSelectionRange(1, 2); });
      const pollsBefore = polls;
      phase = 'done';
      const gotAuto = await page.waitForFunction(() => !document.querySelector('#ytagain') && document.querySelector('.page-head .count')?.textContent?.trim().startsWith('9'), null, { timeout: 8000 }).then(() => true, () => false);
      const afterCarets = await page.evaluate(() => { const f = document.querySelector('#filter'); return { active: document.activeElement === f, val: f?.value, s: f?.selectionStart, e: f?.selectionEnd }; });
      check(gotAuto && polls > pollsBefore, `Your tags: auto-polls while stale/pending without clicking Look again (gotAuto=${gotAuto}, polls=${pollsBefore}->${polls})`);
      check(afterCarets.active && afterCarets.val === 'amb' && afterCarets.s === 1 && afterCarets.e === 2, `Your tags: auto-poll preserves #filter focus and caret (${JSON.stringify(afterCarets)})`);

      // 5a2. A read that brings nothing new leaves the page as it stands; none in a tab not on screen; a word being typed (a phone keyboard's) is not cut off
      phase = 'stale';
      await fx.go(page, '/tags');
      await page.waitForSelector('#ytagain', { timeout: 8000 });
      await page.evaluate(() => { document.querySelector('#yourtags').dataset.same = '1'; });
      const p0 = polls;
      check(await waitUntil(() => polls >= p0 + 2, 12000) && await page.evaluate(() => document.querySelector('#yourtags')?.dataset.same === '1'), `Your tags: a read with nothing new does not draw the page again (${p0}->${polls})`);
      const see = (v) => page.evaluate((s) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s }); document.dispatchEvent(new Event('visibilitychange')); }, v);
      await see('hidden');
      await sleep(3600); const pHid = polls; await sleep(3600);
      check(polls === pHid, `Your tags: a tab not on screen reads nothing (${pHid}->${polls})`);
      await see('visible');
      check(await waitUntil(() => polls > pHid, 8000), 'Your tags: back on screen it reads again');
      // Look again waits for its answer: a second press meanwhile sends nothing
      let relLook; pollGate = new Promise((res) => { relLook = res; });
      const pLook = polls;
      await page.click('#ytagain'); await waitUntil(() => polls > pLook, 8000);
      const looking = await page.evaluate(() => document.querySelector('#ytagain')?.getAttribute('aria-busy'));
      await page.click('#ytagain', { force: true }); await sleep(200);
      check(looking === 'true' && polls === pLook + 1, `Your tags: Look again shows it is reading and sends one read (${looking}, ${pLook}->${polls})`);
      pollGate = null; relLook();
      await page.waitForFunction(() => { const b = document.querySelector('#ytagain'); return b && b.getAttribute('aria-busy') !== 'true'; }, null, { timeout: 8000 });
      // A row's button held down while news lands: the page is drawn after the release, and the click counts
      await page.evaluate(() => { document.querySelector('#yourtags').dataset.held = '1'; });
      const pHeld = polls; const bb = await page.locator('[data-ytrename="dub"]').boundingBox();
      await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2); await page.mouse.down();
      phase = 'more'; await sleep(4500);
      check(await page.evaluate(() => document.querySelector('#yourtags')?.dataset.held === '1'), `Your tags: a button held down is not drawn over (${pHeld}->${polls})`);
      await page.mouse.up();
      check(await page.waitForSelector('dialog[open] .input', { timeout: 5000 }).then(() => true, () => false), 'Your tags: and its click opens Rename');
      await page.click('dialog[open] .btn.ghost'); await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
      check(await page.waitForSelector('[data-ytrow="news"]', { timeout: 8000 }).then(() => true, () => false), 'Your tags: the new tag comes after that');
      await page.focus('#filter');
      await page.evaluate(() => { document.querySelector('#filter').dataset.same = '1'; });
      phase = 'done';
      const typedOn = await page.evaluate(async () => { const f = document.querySelector('#filter'); for (let k = 0; k < 12; k++) { f.value = k % 2 ? 'z' : ''; f.dispatchEvent(new Event('input')); await new Promise((r) => setTimeout(r, 400)); if (document.querySelector('#filter') !== f) return false; } return true; });
      check(typedOn, 'Your tags: the filter box stays the same one while keys are pressed in it');
      await page.evaluate(() => { const f = document.querySelector('#filter'); f.dispatchEvent(new CompositionEvent('compositionstart')); f.value = 'zo'; f.dispatchEvent(new Event('input')); });
      await sleep(4500);
      check(await page.evaluate(() => { const f = document.querySelector('#filter'); return f.dataset.same === '1' && document.activeElement === f; }), 'Your tags: the filter box stays the same one while a word is being typed in it');
      await page.evaluate(() => { document.querySelector('#filter').dispatchEvent(new CompositionEvent('compositionend')); });
      check(await page.waitForFunction(() => !document.querySelector('#ytagain') && !!document.querySelector('[data-ytrow="zonal"]') && document.querySelector('#filter')?.value === 'zo', null, { timeout: 8000 }).then(() => true, () => false), 'Your tags: once the word is done the new tags come, with the filter still set');

      // 5b. Defers auto-poll while Rename dialog is open (also when dialog opens mid-flight), then polls once closed
      phase = 'stale';
      await fx.go(page, '/tags');
      await page.waitForSelector('#ytagain', { timeout: 8000 });
      let relPoll; pollGate = new Promise((res) => { relPoll = res; });
      let inflightStarted = false; onPollStart = () => { inflightStarted = true; };
      check(await waitUntil(() => inflightStarted, 8000), 'Your tags: background auto-poll started');
      await page.focus('[data-ytrename="ambient"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open] .input', { timeout: 5000 });
      phase = 'done';
      await page.evaluate(() => { document.querySelector('#yourtags').dataset.keep = '1'; });
      const polled = page.waitForResponse(/\/v1\/tags\?.*include_pending=1/, { timeout: 8000 }); pollGate = null; relPoll();
      await (await polled).finished(); await sleep(300);
      check(await page.evaluate(() => document.querySelector('#yourtags')?.dataset?.keep === '1' && !!document.querySelector('dialog[open]')), 'Your tags: mid-flight auto-poll does not redraw under open dialog');
      const pollsInDlg = polls;
      await sleep(1400);
      check(polls === pollsInDlg && await page.locator('dialog[open]').count() === 1, `Your tags: defers next auto-poll while dialog stays open (${pollsInDlg}->${polls})`);
      await page.click('dialog[open] .btn.ghost');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 });
      const renBtnFocused = await page.evaluate(() => document.activeElement?.dataset?.ytrename === 'ambient');
      check(renBtnFocused, 'Your tags: cancelling dialog keeps focus on Rename button');
      const syncedAfterDlg = await page.waitForSelector('[data-ytrow="zonal"]', { timeout: 8000 }).then(() => true, () => false);
      check(syncedAfterDlg, 'Your tags: resumes auto-poll after dialog closes');

      // 5c. Failed auto-poll keeps list on screen and recovers automatically once homeserver answers; leaving cancels pending poll
      phase = 'stale';
      await fx.go(page, '/tags');
      await page.waitForSelector('#ytagain', { timeout: 8000 });
      const pollsBeforeFail = polls;
      phase = 'fail';
      const failedPollFired = await waitUntil(() => polls > pollsBeforeFail, 8000);
      await sleep(150);
      check(failedPollFired && await page.locator('[data-ytrow="ambient"]').count() === 1 && await page.locator('#ytagain').count() === 1 && await page.locator('[data-failed]').count() === 0, 'Your tags: failed auto-poll keeps existing list and Look again intact');
      phase = 'done';
      const recoveredAuto = await page.waitForFunction(() => !document.querySelector('#ytagain') && !!document.querySelector('[data-ytrow="zonal"]'), null, { timeout: 8000 }).then(() => true, () => false);
      check(recoveredAuto, 'Your tags: auto-poll recovers automatically after a transient error');

      // 5d. A ticked tag whose last changeable item becomes read_only during a redraw drops from Merge selection
      phase = 'stale';
      await fx.go(page, '/tags');
      await page.waitForSelector('#ytagain', { timeout: 8000 });
      await page.locator('[data-ytpick="ambient"]').check();
      await page.locator('[data-ytpick="chill"]').check();
      check((await page.textContent('#ytmerge')).trim() === 'Merge 2 tags…', 'Your tags: ticking ambient and chill enables Merge 2 tags…');
      let roMergeBody = null;
      await page.route('**/v1/tags/merge', async (r) => {
        roMergeBody = r.request().postDataJSON();
        return r.fulfill({ json: { to: roMergeBody.to, updated: 2, waiting: 0, kept: 0 } });
      });
      phase = 'ro';
      await page.waitForFunction(() => document.querySelector('[data-ytrow="ambient"] [data-ytpick]') === null && !!document.querySelector('[data-ytrow="zonal"]'), null, { timeout: 8000 });
      const mergeAfterRo = await page.evaluate(() => ({ dis: document.querySelector('#ytmerge')?.disabled, text: document.querySelector('#ytmerge')?.textContent?.trim(), chillChecked: !!document.querySelector('[data-ytpick="chill"]')?.checked }));
      check(mergeAfterRo.dis && mergeAfterRo.text === 'Merge…' && mergeAfterRo.chillChecked, `Your tags: tag turning read-only drops from Merge selection without checkbox (${JSON.stringify(mergeAfterRo)})`);
      await page.locator('[data-ytpick="deep"]').check();
      await page.click('#ytmerge');
      await page.waitForSelector('dialog[open] .btn.primary');
      await page.click('dialog[open] .btn.primary');
      await waitUntil(() => !!roMergeBody, 5000);
      check(!!roMergeBody && roMergeBody.sources.join(',') === 'chill,deep', `Your tags: Merge sends only editable checked tags (${JSON.stringify(roMergeBody)})`);
      await page.unroute('**/v1/tags/merge');
      // Removing the only tag matching an active #filter focuses #filter instead of h2
      phase = 'done';
      await fx.go(page, '/tags');
      await page.waitForSelector('#filter', { timeout: 8000 });
      await page.fill('#filter', 'trance');
      await page.waitForFunction(() => document.querySelectorAll('#yourtags [data-ytrow]').length === 1, null, { timeout: 4000 });
      await page.click('[data-ytdel="trance"]');
      await page.waitForSelector('dialog[open] .btn.danger');
      await page.click('dialog[open] .btn.danger');
      await page.waitForFunction(() => /No matching tags/.test(document.querySelector('#yourtags')?.textContent || ''), null, { timeout: 5000 });
      const focusAfterFilteredDel = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
      check(focusAfterFilteredDel === 'filter', `Your tags: deleting last tag matching #filter restores focus to #filter (${focusAfterFilteredDel})`);

      // Deleting the 7th tag while filtered (filter disappears on 6 remaining tags) focuses a remaining tag's Remove button
      await page.fill('#filter', '');
      await page.waitForFunction(() => document.querySelectorAll('#yourtags [data-ytrow]').length === 8, null, { timeout: 4000 });
      await page.click('[data-ytdel="techno"]');
      await page.waitForSelector('dialog[open] .btn.danger');
      await page.click('dialog[open] .btn.danger');
      await page.waitForFunction(() => !document.querySelector('[data-ytrow="techno"]'), null, { timeout: 5000 });
      await page.waitForSelector('#filter');
      await page.fill('#filter', 'electro');
      await page.waitForFunction(() => document.querySelectorAll('#yourtags [data-ytrow]').length === 1, null, { timeout: 4000 });
      await page.click('[data-ytdel="electro"]');
      await page.waitForSelector('dialog[open] .btn.danger');
      await page.click('dialog[open] .btn.danger');
      await page.waitForFunction(() => !document.querySelector('#filter') && document.querySelectorAll('#yourtags [data-ytrow]').length === 6, null, { timeout: 5000 });
      const focusAfterFilterGone = await page.evaluate(() => document.activeElement?.dataset?.ytdel || document.activeElement?.tagName || '');
      check(!!focusAfterFilterGone && focusAfterFilterGone !== 'H2' && focusAfterFilterGone !== 'BODY', `Your tags: deleting 7th tag while filtered focuses remaining Remove button (${focusAfterFilterGone})`);

      phase = 'stale';
      await fx.go(page, '/tags');
      await page.waitForSelector('#ytagain', { timeout: 8000 });
      const pollsAtLeave = polls;
      await page.click('[data-back]');
      await page.waitForFunction(() => location.pathname === '/genres', null, { timeout: 5000 });
      await page.waitForFunction(() => /^Genres/.test(document.querySelector('#main .page-head h2')?.textContent || '') && !!document.querySelector('#main #mytags') && !document.querySelector('#main .sk-grid, #main .navskel'), null, { timeout: 8000 });
      const pollsAfterGenres = polls;
      await page.evaluate(() => { document.querySelector('#main .page-head h2').dataset.same = '1'; });
      await sleep(3400);
      check(pollsAfterGenres === pollsAtLeave + 1 && polls === pollsAfterGenres && await page.evaluate(() => document.querySelector('#main .page-head h2')?.dataset.same === '1'), `Your tags: after leaving, Genres reads tags once and nothing reads or draws again (${pollsAtLeave}->${pollsAfterGenres}->${polls})`);
      check(!state.errors.length, `Your tags: no page errors (${state.errors.join('; ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : 'All Phase 2 tagging-one-tap checks passed');
  process.exit(failed ? 1 : 0);
})();
