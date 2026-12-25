// Now playing More > Tags (phone) & Tags sheet (desktop):
//   1. #nptagadd has enterkeyhint="done" and autocomplete="off"; already-applied tags are omitted
//      from #nptagsugg suggestions, and reappear if removed.
//   2. Empty or "#"-only submit shows "Enter a tag", sends nothing, and focuses #nptagadd.
//   3. #nptagbtn stays focusable (aria-disabled / aria-busy, not disabled) while saving and keeps
//      focus across failures (preserving input text) and successes; repeated Enter sends once.
//   4. One-tap [data-tsugg] moves focus to the next remaining suggestion (or #nptagadd);
//      [data-nptagrm] advances focus to the next remaining tag's remove button (or #nptagadd when
//      the last tag is removed), and leaves focus alone if the user acted elsewhere in flight.
//   5. GET /tags failure renders #nptagretry ("Try again", >= 44 px on phone and Layout > Phone),
//      which stays focusable while retrying and hands focus to the loaded tag or #nptagadd.
//   6. #nptagadd preserves caret selection across renderNowPlaying() redraws.
//   7. After a tap on a touch phone the focus doesn't go to #nptagadd (its keyboard would come up);
//      a tag's button that had the focus doesn't hand it to the next song's button of the same tag.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-np-tags.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-np-tags-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await Promise.resolve(fn()).catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(40); } };
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const PERSON = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const track2 = { ...fx.track2 };

const CONFIGS = [
  { name: '360-phone', w: 360, h: 640, mobile: true, touch: true, phoneShell: true, android: false },
  { name: '412-android', w: 412, h: 915, mobile: true, touch: true, phoneShell: true, android: true },
  { name: '800-layout-phone', w: 800, h: 900, mobile: false, touch: false, phoneShell: true, android: false },
  { name: '1280-desktop', w: 1280, h: 900, mobile: false, touch: false, phoneShell: false, android: false },
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of CONFIGS) {
      const at = cfg.name;
      let tags = [{ label: 'electronic', synced: true }];
      let getFail = false;
      let putMode = 'ok';
      let putCalls = 0;
      let holdPut = false;
      let releasePut = null;
      let holdDel = false;
      let releaseDel = null;
      let holdSugg = false;
      let releaseSugg = null;
      let suggAsked = 0;
      let holdGet = false;
      let releaseGet = null;
      let wsRef = null;

      const zoneBase = {
        id: 'kitchen',
        name: 'Kitchen',
        kind: 'speaker',
        output: 'upnp:kitchen',
        transport: 'playing',
        volume: 50,
        muted: false,
        repeat: 'off',
        radio: false,
        queue_version: 1,
        queue_index: 0,
        now_playing: {
          item: { id: 1, uri: `track:${fx.track.id}`, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: fx.track.album.title, album_id: fx.track.album.id, duration_ms: fx.track.duration_ms },
          position_ms: 12000,
          duration_ms: fx.track.duration_ms,
        },
        queue: [
          { id: 1, uri: `track:${fx.track.id}`, title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: fx.track.album.title, duration_ms: fx.track.duration_ms },
        ],
      };

      const fixtures = {
        '/me': { body: { role: 'owner', key: PERSON, zones: null } },
        '/pubky': { body: { user: { pubky: PERSON, name: 'Alice' } } },
        '/zones': { body: [zoneBase] },
        '/zones/kitchen/queue': { body: zoneBase.queue },
        '/zones/kitchen/sleep': { body: {} },
        '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', state: 'ok' }] },
        '/library/tracks/2': { body: track2 },
        '/library/tracks/1/lyrics': { body: null },
        ...Object.fromEntries([1, 2].map((id) => [`/item/song/lib-${id}`, { body: { kind: 'song', id: `lib-${id}`, target: { track_id: id }, source: 'Your library', section: 'albums', songs: [], albums: [], versions: [], about: [], open_on: [], also_on: [{ source: 'library', label: 'The other file', uri: 'track:9', url: '' }] } }])),
      };

      const { context, page, state } = await fx.create(browser, cfg.w, {
        mobile: cfg.mobile,
        touch: cfg.touch,
        tracks: [fx.track, track2],
        fixtures,
        zone: 'kitchen',
      });
      await context.addInitScript(([android, phoneShell, layoutOnly]) => {
        if (android) window.pmDesktop = { platform: 'android', version: '0.2.4' };
        if (layoutOnly) localStorage.setItem('pm.layout', 'phone');
        else if (!phoneShell) localStorage.removeItem('pm.layout');
      }, [cfg.android, cfg.phoneShell, cfg.phoneShell && !cfg.mobile]);
      await page.setViewportSize({ width: cfg.w, height: cfg.h });

      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsRef = ws;
        ws.onMessage((m) => {
          let j; try { j = JSON.parse(m); } catch { return; }
          if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
        });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zoneBase] }));
      });

      await context.route(/\/v1\/tags(\/suggestions)?(\?|$)/, async (r) => {
        const req = r.request();
        const u = new URL(req.url());
        const m = req.method();
        if (u.pathname === '/v1/tags/suggestions') {
          suggAsked++;
          if (holdSugg) await new Promise((res) => { releaseSugg = res; });
          return json(r, {
            mine: [{ label: 'electronic', count: 4 }, { label: 'ambient', count: 2 }],
            following: [{ label: 'live', by: [PERSON] }],
            genres: [{ label: 'Hardstyle' }],
          });
        }
        if (m === 'GET' && u.search) {
          if (holdGet) await new Promise((res) => { releaseGet = res; });
          if (getFail) return json(r, { error: 'Node read failed' }, 500);
          return json(r, { uri: fx.SONG, tags, homeserver: { connected: true, lost: false } });
        }
        if (m === 'PUT') {
          putCalls++;
          const body = JSON.parse(req.postData() || '{}');
          if (holdPut) await new Promise((res) => { releasePut = res; });
          if (putMode === 'fail') return json(r, { error: 'Homeserver rejected tag' }, 500);
          const lbl = String(body.label || '').trim().toLowerCase();
          if (lbl && !tags.some((t) => t.label === lbl)) tags.push({ label: lbl, synced: true });
          return json(r, { ok: true });
        }
        if (m === 'DELETE') {
          if (holdDel) await new Promise((res) => { releaseDel = res; });
          const lbl = String(u.searchParams.get('label') || '').trim().toLowerCase();
          tags = tags.filter((t) => t.label !== lbl);
          return json(r, { ok: true });
        }
        return r.fallback();
      });

      await fx.go(page, '/');
      await page.waitForSelector('.player #np .np-art');
      await page.click('.player #np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');

      const openSheet = async () => {
        const sel = cfg.phoneShell ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]';
        await page.click(sel);
        await page.waitForSelector('#nppubky #nptagadd');
        await page.waitForSelector('#nptagsugg .tag-sugg');
      };
      await openSheet();
      // The node says something new about the song: Now playing is drawn again (a new #nppubky, its tags read)
      const redraw = async (seq, now) => {
        await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
        wsRef.send(JSON.stringify({ type: 'snapshot', seq, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...now } }] }));
        await page.waitForFunction(() => { const b = document.querySelector('#nppubky'); return b && !b.dataset.before && b.querySelector('#nptagadd, #nptagretry'); });
      };

      // 1. Input attributes & filtered suggestions
      const init = await page.evaluate(() => ({
        ekh: document.querySelector('#nptagadd')?.getAttribute('enterkeyhint'),
        ac: document.querySelector('#nptagadd')?.getAttribute('autocomplete'),
        suggs: [...document.querySelectorAll('#nptagsugg [data-tsugg]')].map((b) => b.dataset.tsugg),
      }));
      check(init.ekh === 'done' && init.ac === 'off', `${at}: #nptagadd has enterkeyhint=done and autocomplete=off (${JSON.stringify(init)})`);
      check(!init.suggs.includes('electronic') && init.suggs.includes('ambient') && init.suggs.includes('live'), `${at}: already-applied #electronic filtered out of #nptagsugg (${init.suggs.join(',')})`);

      // 2. Empty / #-only submit warns and focuses #nptagadd
      await page.fill('#nptagadd', '#  ');
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      const emptyToast = await until(() => page.evaluate(() => {
        const t = document.querySelector('#toast')?.textContent || '';
        return t.includes('Enter a tag') ? document.activeElement?.id || '' : null;
      }));
      check(putCalls === 0 && emptyToast === 'nptagadd', `${at}: #-only submit sends nothing, toasts, and focuses #nptagadd (${putCalls}, ${emptyToast})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });

      // 3. #nptagbtn keeps focus during in-flight PUT, on error, and on success
      await page.fill('#nptagadd', 'dusk');
      holdPut = true; putMode = 'fail';
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      const inFlight = await until(() => page.evaluate(() => {
        const b = document.querySelector('#nptagbtn');
        return b && b.getAttribute('aria-busy') === 'true' ? {
          disabled: b.disabled,
          ariaDisabled: b.getAttribute('aria-disabled'),
          active: document.activeElement?.id,
        } : null;
      }));
      await page.keyboard.press('Enter');
      await sleep(60);
      check(putCalls === 1 && inFlight && !inFlight.disabled && inFlight.ariaDisabled === 'true' && inFlight.active === 'nptagbtn', `${at}: #nptagbtn stays focusable while saving and blocks duplicate Enter (${putCalls}, ${JSON.stringify(inFlight)})`);
      const go1 = await until(() => releasePut); releasePut = null; if (go1) go1();
      const errState = await until(() => page.evaluate(() => {
        const b = document.querySelector('#nptagbtn');
        const t = document.querySelector('#toast')?.textContent || '';
        return b && b.getAttribute('aria-busy') !== 'true' && t.includes('rejected') ? {
          val: document.querySelector('#nptagadd')?.value,
          active: document.activeElement?.id,
        } : null;
      }));
      check(errState && errState.val === 'dusk' && errState.active === 'nptagbtn', `${at}: failed PUT keeps draft and focus on #nptagbtn (${JSON.stringify(errState)})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });

      putMode = 'ok'; holdPut = false;
      await page.keyboard.press('Enter');
      const addedBtn = await until(() => page.evaluate(() => (
        document.querySelector('#nppubky [data-np-tag="dusk"]') ? document.activeElement?.id : null
      )));
      check(addedBtn === 'nptagbtn', `${at}: successful #nptagbtn submit draws #dusk and keeps focus on #nptagbtn (${addedBtn})`);

      // 4. Suggestion chip one-tap advances focus to next suggestion (and #nptagadd when last tapped); delete advances focus
      await page.locator('#nptagsugg [data-tsugg="ambient"]').focus();
      await page.keyboard.press('Enter');
      const afterSugg = await until(() => page.evaluate(() => {
        const chip = document.querySelector('#nppubky [data-np-tag="ambient"]');
        const sugAmbient = document.querySelector('#nptagsugg [data-tsugg="ambient"]');
        if (!chip || sugAmbient) return null;
        return { tsugg: document.activeElement?.dataset?.tsugg || null, id: document.activeElement?.id || null };
      }));
      check(afterSugg && afterSugg.tsugg === 'live', `${at}: suggestion tap adds #ambient, hides +#ambient, and moves focus to next suggestion (${JSON.stringify(afterSugg)})`);

      // Tap remaining two suggestions -> tapping the final suggestion moves focus to #nptagadd
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => !!document.querySelector('#nppubky [data-np-tag="live"]')));
      const lastSugg = page.locator('#nptagsugg [data-tsugg="Hardstyle"]');
      if (cfg.touch) await lastSugg.tap(); else { await lastSugg.focus(); await page.keyboard.press('Enter'); }
      const afterLastSugg = await until(() => page.evaluate(() => (
        document.querySelector('#nppubky [data-np-tag="hardstyle"]') && document.querySelectorAll('#nptagsugg [data-tsugg]').length === 0
          ? document.activeElement?.id || (document.activeElement?.dataset?.npTag ? 'tag' : 'none')
          : null
      )));
      check(afterLastSugg === (cfg.touch ? 'tag' : 'nptagadd'), `${at}: the final suggestion ${cfg.touch ? 'tapped moves focus to a tag, not into the field' : 'pressed moves focus to #nptagadd'} (${afterLastSugg})`);
      for (const rm of ['live', 'hardstyle']) {
        await page.click(`#nppubky [data-nptagrm="${rm}"]`);
        await until(() => page.evaluate((l) => !document.querySelector(`#nppubky [data-np-tag="${l}"]`), rm));
      }

      // Remove middle tag (ambient) -> focus should move to next tag's remove button (dusk)
      await page.locator('#nppubky [data-nptagrm="ambient"]').focus();
      await page.keyboard.press('Enter');
      const afterDelMid = await until(() => page.evaluate(() => (
        !document.querySelector('#nppubky [data-np-tag="ambient"]') && document.querySelector('#nptagsugg [data-tsugg="ambient"]')
          ? { rm: document.activeElement?.dataset?.nptagrm || null }
          : null
      )));
      check(afterDelMid && afterDelMid.rm === 'dusk', `${at}: deleting middle tag restores +#ambient and advances focus to next [data-nptagrm] (${JSON.stringify(afterDelMid)})`);

      // Delete remaining two tags -> focus lands on #nptagadd
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="dusk"]')));
      await page.locator('#nppubky [data-nptagrm="electronic"]').focus();
      await page.keyboard.press('Enter');
      const afterDelLast = await until(() => page.evaluate(() => (
        !document.querySelector('#nppubky [data-np-tag]') ? document.activeElement?.id || null : null
      )));
      check(afterDelLast === 'nptagadd', `${at}: deleting last tag moves focus to #nptagadd (${afterDelLast})`);

      // 5. #nptagadd caret selection preserved across renderNowPlaying() redraw (snapshot stream_title update)
      await page.fill('#nptagadd', 'abcd');
      await page.evaluate(() => { const el = document.getElementById('nptagadd'); el.focus(); el.setSelectionRange(1, 3); });
      await redraw(1, { stream_title: 'Live mix' });
      const caretKept = await until(() => page.evaluate(() => {
        const el = document.getElementById('nptagadd');
        return el && document.activeElement === el && el.value === 'abcd' ? [el.selectionStart, el.selectionEnd] : null;
      }));
      check(caretKept && caretKept[0] === 1 && caretKept[1] === 3, `${at}: renderNowPlaying redraw keeps #nptagadd caret selection (${JSON.stringify(caretKept)})`);

      // 6. Away-act guard: clicking outside #nppubky while #nptagbtn PUT is in flight does not pull focus back
      await page.fill('#nptagadd', 'late');
      holdPut = true;
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => document.querySelector('#nptagbtn')?.getAttribute('aria-busy') === 'true'));
      await page.click('.np-sheet-tabs [aria-selected="true"]');
      await page.evaluate(() => document.activeElement.blur()); // (on nothing now: only what the person did says to leave it)
      const go2 = await until(() => releasePut); releasePut = null; if (go2) go2();
      await until(() => page.evaluate(() => !!document.querySelector('#nppubky [data-np-tag="late"]')));
      const awayFocus = await page.evaluate(() => document.activeElement === document.body ? 'page' : document.activeElement.id || document.activeElement.className);
      check(awayFocus === 'page', `${at}: a press outside #nppubky during the save keeps the focus from coming back (${awayFocus})`);

      // 6b. Suggestion PUT across redraw & late /tags/suggestions keeps busy mark/focus and blocks second Enter; failure keeps #nptagadd editable
      holdPut = true; putMode = 'fail'; holdSugg = true;
      const askedBeforeSugg = suggAsked;
      await page.locator('#nptagsugg [data-tsugg="ambient"]').focus();
      await page.keyboard.press('Enter');
      const go2b = await until(() => releasePut); releasePut = null;
      await redraw(11, { stream_title: 'After sug redraw' });
      const sugDuringRedraw = await page.evaluate(() => {
        const b = document.querySelector('#nptagsugg [data-tsugg="ambient"]');
        return { ad: b?.getAttribute('aria-disabled'), ab: b?.getAttribute('aria-busy'), busy: !!b?.classList.contains('is-busy'), on: document.activeElement === b };
      });
      check(sugDuringRedraw.ad === 'true' && sugDuringRedraw.ab === 'true' && sugDuringRedraw.busy && sugDuringRedraw.on, `${at}: [data-tsugg="ambient"] keeps busy mark and focus across redraw (${JSON.stringify(sugDuringRedraw)})`);
      for (let k = 0; k < 100 && suggAsked === askedBeforeSugg; k++) await sleep(40);
      await page.evaluate(() => { document.querySelector('#nptagsugg [data-tsugg="ambient"]').dataset.before = '1'; });
      const goSugg = await until(() => releaseSugg); releaseSugg = null; holdSugg = false; if (goSugg) goSugg();
      await page.waitForFunction(() => { const b = document.querySelector('#nptagsugg [data-tsugg="ambient"]'); return !!b && !b.dataset.before; });
      const sugAfterLate = await page.evaluate(() => {
        const b = document.querySelector('#nptagsugg [data-tsugg="ambient"]');
        window.__npSecondPrevented = null;
        b?.addEventListener('click', (e) => { window.__npSecondPrevented = e.defaultPrevented; }, { once: true });
        return { ad: b?.getAttribute('aria-disabled'), ab: b?.getAttribute('aria-busy'), busy: !!b?.classList.contains('is-busy'), on: document.activeElement === b };
      });
      await page.keyboard.press('Enter');
      await sleep(60);
      const sugSecondPrevented = await page.evaluate(() => window.__npSecondPrevented);
      check(sugAfterLate.ad === 'true' && sugAfterLate.ab === 'true' && sugAfterLate.busy && sugAfterLate.on && sugSecondPrevented === true, `${at}: [data-tsugg="ambient"] keeps busy mark across late suggestions and cancels second Enter (${JSON.stringify(sugAfterLate)}, prevented=${sugSecondPrevented})`);
      if (go2b) go2b();
      const sugFailForm = await until(() => page.evaluate(() => {
        const inp = document.querySelector('#nptagadd');
        const btn = document.querySelector('#nptagbtn');
        const t = document.querySelector('#toast')?.textContent || '';
        return inp && btn && t.includes('rejected') ? { ro: inp.readOnly, dis: btn.getAttribute('aria-disabled') } : null;
      }));
      check(sugFailForm && !sugFailForm.ro && !sugFailForm.dis, `${at}: failed suggestion tap across redraw keeps form editable (${JSON.stringify(sugFailForm)})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });

      // 6c. In-flight [data-nptagrm] across redraw keeps busy mark, focus, and cancels second Enter
      holdDel = true;
      await page.locator('#nppubky [data-nptagrm="late"]').focus();
      await page.keyboard.press('Enter');
      const goDel = await until(() => releaseDel); releaseDel = null;
      await redraw(110, { stream_title: 'After rm redraw' });
      const rmDuringRedraw = await page.evaluate(() => {
        const b = document.querySelector('#nppubky [data-nptagrm="late"]');
        window.__npSecondRmPrevented = null;
        b?.addEventListener('click', (e) => { window.__npSecondRmPrevented = e.defaultPrevented; }, { once: true });
        return { ad: b?.getAttribute('aria-disabled'), ab: b?.getAttribute('aria-busy'), busy: !!b?.classList.contains('is-busy'), on: document.activeElement === b };
      });
      await page.keyboard.press('Enter');
      await sleep(60);
      const rmSecondPrevented = await page.evaluate(() => window.__npSecondRmPrevented);
      check(rmDuringRedraw.ad === 'true' && rmDuringRedraw.ab === 'true' && rmDuringRedraw.busy && rmDuringRedraw.on && rmSecondPrevented === true, `${at}: [data-nptagrm="late"] keeps busy mark across redraw and cancels second Enter (${JSON.stringify(rmDuringRedraw)}, prevented=${rmSecondPrevented})`);
      holdDel = false; if (goDel) goDel();
      await until(() => page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="late"]')));

      // (refused with no redraw meanwhile: the same suggestion can be pressed again)
      holdPut = false; putMode = 'fail';
      const again = page.locator('#nptagsugg [data-tsugg="ambient"]');
      const refused = [];
      for (let i = 0; i < 2; i++) {
        const before = putCalls;
        await again.focus();
        await page.keyboard.press('Enter');
        const said = await until(() => page.evaluate(() => (document.querySelector('#toast')?.textContent || '').includes('rejected')), 3000);
        const free = await until(() => page.evaluate(() => { const b = document.querySelector('#nptagsugg [data-tsugg="ambient"]'); return !!b && !b.hasAttribute('aria-busy') && !b.hasAttribute('aria-disabled'); }), 3000);
        refused.push(`${putCalls - before} sent, ${said ? 'said' : 'not said'}, ${free ? 'free' : 'busy'}`);
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      }
      check(refused.every((x) => x === '1 sent, said, free'), `${at}: a refused suggestion can be pressed again (${refused.join(' / ')})`);
      // (Enter held down on it is one press)
      await page.evaluate(() => { window.__sugPresses = 0; document.querySelector('#nptagsugg').addEventListener('click', () => { window.__sugPresses++; }, true); });
      await again.focus();
      await page.keyboard.down('Enter');
      await until(() => page.evaluate(() => (document.querySelector('#toast')?.textContent || '').includes('rejected') && !document.querySelector('#nptagsugg [aria-busy]')));
      await page.keyboard.down('Enter');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      const held = await page.evaluate(() => window.__sugPresses);
      check(held === 1, `${at}: Enter held down on a refused suggestion presses it once (${held})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });

      await page.fill('#nptagadd', 'stale');
      holdPut = true; putMode = 'fail';
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      const go2c = await until(() => releasePut); releasePut = null;
      const second = { item: { id: 2, uri: `track:${track2.id}`, title: track2.title, artist: 'Sefa, Dr. Peacock', album: track2.album.title, album_id: track2.album.id, duration_ms: track2.duration_ms }, position_ms: 0, duration_ms: track2.duration_ms };
      await redraw(12, second);
      const awayId = 'nptagadd'; // (the new song's own field)
      await page.focus('#' + awayId);
      if (go2c) go2c();
      await until(() => page.evaluate(() => (document.querySelector('#toast')?.textContent || '').includes('rejected')));
      const songSwitchedFocus = await page.evaluate(() => document.activeElement?.id || null);
      check(songSwitchedFocus === awayId, `${at}: failed PUT from previous song does not steal focus on new song (${songSwitchedFocus})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      putMode = 'ok'; holdPut = false;

      // 7. GET /tags failure -> #nptagretry (44 px on phone / Layout > Phone), focusable retry, moves focus on success
      getFail = true;
      tags = [{ label: 'ambient', synced: true }];
      // (a tag both songs have: the focus on its remove button doesn't go to the other song's)
      getFail = false; tags = [{ label: 'ambient', synced: true }];
      await redraw(13, { ...second, stream_title: 'Tags read' });
      await page.locator('#nppubky [data-nptagrm="ambient"]').focus();
      await redraw(14, {});
      await page.waitForSelector('#nppubky [data-nptagrm="ambient"]');
      const otherSong = await page.evaluate(() => document.activeElement?.dataset?.nptagrm || '');
      check(!otherSong, `${at}: another song's button for the same tag doesn't take the focus (${otherSong || 'none'})`);
      // (the same song with its suggestions first: they go when its tags can't be read)
      await redraw(15, { ...second, stream_title: 'Tags read again' });
      await page.waitForSelector('#nptagsugg [data-tsugg]');
      getFail = true;
      await redraw(16, { ...second, stream_title: 'Tags unread' });
      await page.waitForSelector('#nptagretry');
      const errSugg = await page.locator('#nptagsugg [data-tsugg]').count();
      check(errSugg === 0, `${at}: GET /tags error hides #nptagsugg suggestions (${errSugg})`);
      // (Try again belongs to its song: the next song's doesn't take the focus)
      await page.focus('#nptagretry');
      await redraw(17, {});
      await page.waitForSelector('#nptagretry');
      const otherRetry = await page.evaluate(() => document.activeElement?.id || '');
      check(otherRetry !== 'nptagretry', `${at}: another song's Try again doesn't take the focus (${otherRetry || 'none'})`);
      await redraw(18, { ...second, stream_title: 'Tags unread' });
      await page.waitForSelector('#nptagretry');
      const retryBox = await page.locator('#nptagretry').boundingBox();
      if (cfg.phoneShell) check(retryBox && retryBox.height >= 44, `${at}: #nptagretry height >= 44 px (${retryBox && retryBox.height})`);
      getFail = false; holdGet = true;
      await page.focus('#nptagretry');
      await page.keyboard.press('Enter');
      const retryBusy = await until(() => page.evaluate(() => {
        const b = document.querySelector('#nptagretry');
        return b && b.getAttribute('aria-busy') === 'true' ? { disabled: b.disabled, active: document.activeElement?.id } : null;
      }));
      check(retryBusy && !retryBusy.disabled && retryBusy.active === 'nptagretry', `${at}: #nptagretry keeps focus while retrying (${JSON.stringify(retryBusy)})`);
      const go3 = await until(() => releaseGet); releaseGet = null; if (go3) go3();
      const retryDone = await until(() => page.evaluate(() => (
        !document.querySelector('#nptagretry') && document.querySelector('#nppubky [data-np-tag="ambient"]')
          ? { open: document.activeElement?.dataset?.npTag || null }
          : null
      )));
      check(retryDone && retryDone.open === 'ambient', `${at}: successful #nptagretry moves focus to loaded tag (${JSON.stringify(retryDone)})`);

      // 8. A background /tags/suggestions or /tags answer landing while a chip/remove button is pressed waits for release so the tap isn't lost
      holdGet = false; holdSugg = true;
      await redraw(19, { ...second, stream_title: 'Press holds sugg' });
      const liveBtn = await page.locator('#nptagsugg [data-tsugg="live"]').boundingBox();
      check(!!liveBtn, `${at}: cached #live suggestion visible before held read finishes`);
      if (liveBtn) {
        const putBefore = putCalls;
        await page.mouse.move(liveBtn.x + liveBtn.width / 2, liveBtn.y + liveBtn.height / 2);
        await page.mouse.down();
        const goSugg = await until(() => releaseSugg); releaseSugg = null;
        if (goSugg) await fx.landed(page, /\/v1\/tags\/suggestions/, goSugg);
        await page.mouse.up();
        const addedLive = await until(() => page.evaluate((b) => document.querySelector('#nppubky [data-np-tag="live"]') ? true : false, putBefore), 2500);
        check(!!addedLive && putCalls > putBefore, `${at}: suggestion tap during in-flight /tags/suggestions is not lost (${putBefore} -> ${putCalls})`);
      }
      holdSugg = false;
      holdGet = true;
      await page.click('#nppubky [data-nptagrm="live"]');
      const goHoldGet = await until(() => releaseGet); releaseGet = null;
      const rmBtn = await page.locator('#nppubky [data-nptagrm="ambient"]').boundingBox();
      check(!!rmBtn, `${at}: remove button visible before held /tags read finishes`);
      if (rmBtn) {
        await page.mouse.move(rmBtn.x + rmBtn.width / 2, rmBtn.y + rmBtn.height / 2);
        await page.mouse.down();
        if (goHoldGet) await fx.landed(page, /\/v1\/tags$/, goHoldGet);
        holdGet = false;
        await page.mouse.up();
        const rmDone = await until(() => {
          if (releaseGet) { const g = releaseGet; releaseGet = null; g(); }
          return !tags.some((t) => t.label === 'ambient') && page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="ambient"]'));
        }, 2500);
        check(!!rmDone, `${at}: remove tap during in-flight /tags read is not lost`);
      }
      holdGet = false;
      tags = [{ label: 'ambient', synced: true }];
      await redraw(21, { ...second, stream_title: 'After press checks' });

      // Swiping > 10 px off a button inside Now playing while /tags is in flight still flushes waitNpPress
      if (cfg.phoneShell) {
        holdGet = true;
        await page.click('#nppubky [data-nptagrm="ambient"]');
        const goSwipeGet = await until(() => releaseGet); releaseGet = null;
        const rmBox = await page.locator('#nppubky [data-nptagrm="ambient"]').boundingBox();
        check(!!rmBox, `${at}: remove button visible before swipe-scroll`);
        if (rmBox) {
          await page.evaluate(({ x, y }) => {
            const t = document.elementFromPoint(x, y);
            window.__swipeT = t;
            const ev = (type, yy) => t.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: x, clientY: yy }));
            ev('pointerdown', y);
            ev('pointermove', y - 24);
          }, { x: rmBox.x + rmBox.width / 2, y: rmBox.y + rmBox.height / 2 });
          holdGet = false;
          if (goSwipeGet) await fx.landed(page, /\/v1\/tags$/, goSwipeGet);
          check(await page.evaluate(() => !!document.querySelector('#nppubky [data-np-tag="ambient"]')), `${at}: held /tags read waits while swipe is still down`);
          await page.evaluate(({ x, y }) => {
            const t = window.__swipeT;
            delete window.__swipeT;
            if (t) t.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y - 24 }));
          }, { x: rmBox.x + rmBox.width / 2, y: rmBox.y + rmBox.height / 2 });
          const flushed = await until(() => page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="ambient"]')), 2500);
          check(!!flushed, `${at}: swiping off a pressed button flushes waitNpPress so tags finish painting`);
        }
        holdGet = false;
        tags = [{ label: 'ambient', synced: true }];
        await redraw(22, { ...second, stream_title: 'After swipe flush' });
      }

      // (Play from here belongs to its song too)
      if (!cfg.phoneShell) {
        await page.click('.np-sheet-tabs [data-npsheet="sources"]');
        await page.locator('[data-npswitch="0"]').focus();
        await page.evaluate(() => { document.querySelector('[data-npswitch="0"]').dataset.before = '1'; });
        wsRef.send(JSON.stringify({ type: 'snapshot', seq: 23, boot: 'fixture-boot', library_rev: 0, zones: [zoneBase] }));
        await page.waitForSelector('[data-npswitch="0"]:not([data-before])');
        const src = await page.evaluate(() => document.activeElement?.dataset?.npswitch || '');
        check(!src, `${at}: another song's Play from here doesn't take the focus (${src || 'none'})`);
        await page.click('.np-sheet-tabs [data-npsheet="tags"]');
        await page.waitForSelector('#nppubky #nptagadd');
      }
      if (cfg.phoneShell) {
        await page.locator('#nptagadd').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `after-${at}-np-tags.png`) });
      }
      const sheetOv = await page.evaluate(() => {
        const b = document.querySelector('.np-sheet-body');
        return b ? b.scrollWidth - b.clientWidth : 0;
      });
      check(sheetOv <= 0, `${at}: no horizontal overflow inside Now playing sheet (${sheetOv})`);
      await fx.cleanCopy(page);
      check(state.errors.length === 0, `${at}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
