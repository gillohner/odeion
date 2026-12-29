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
      let delMode = 'ok';
      let holdDel = false;
      let releaseDel = null;
      let holdSugg = false;
      let releaseSugg = null;
      let dupSugg = false;
      let hsOff = false;
      let suggAsked = 0;
      let holdGet = false;
      const releaseGets = [];
      const nextGet = () => releaseGets.shift() || null;
      // (a snapshot draws Now playing at once and again when the zone's queue has come, so a newer read can be asked after
      // the test took a release: every held read is let go here, its answer is the one that is drawn)
      const openGets = () => { holdGet = false; while (releaseGets.length) releaseGets.shift()(); };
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
        ...Object.fromEntries([1, 2].map((id) => [`/item/song/lib-${id}`, { body: { kind: 'song', id: `lib-${id}`, target: { track_id: id }, source: 'Your library', section: 'albums', songs: [], albums: [], versions: [], about: [], open_on: [], also_on: [{ source: 'library', label: 'The other file', uri: 'track:9', url: 'https://example.com/other' }] } }])),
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
          return json(r, dupSugg
            ? {
                mine: [{ label: 'ambient', count: 2 }],
                following: [{ label: 'live', by: [PERSON] }],
                genres: [{ label: 'Ambient' }, { label: 'Live' }],
              }
            : {
                mine: [{ label: 'electronic', count: 4 }, { label: 'ambient', count: 2 }],
                following: [{ label: 'live', by: [PERSON] }],
                genres: [{ label: 'Hardstyle' }],
              });
        }
        if (m === 'GET' && u.search) {
          if (holdGet) await new Promise((res) => { releaseGets.push(res); });
          if (getFail) return json(r, { error: 'Node read failed' }, 500);
          return json(r, { uri: fx.SONG, tags, homeserver: { connected: !hsOff, lost: false } });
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
          if (delMode === 'fail') return json(r, { error: 'Homeserver rejected delete' }, 500);
          const lbl = String(u.searchParams.get('label') || '').trim().toLowerCase();
          tags = tags.filter((t) => t.label !== lbl);
          return json(r, { ok: true });
        }
        return r.fallback();
      });

      let queueAsked = 0; let queueDone = 0;
      const isQueue = (q) => new URL(q.url()).pathname === '/v1/zones/kitchen/queue';
      page.on('request', (q) => { if (isQueue(q)) queueAsked++; });
      for (const e of ['requestfinished', 'requestfailed']) page.on(e, (q) => { if (isQueue(q)) queueDone++; });

      await fx.go(page, '/');
      await page.waitForSelector('.player #np .np-art');
      await page.click('.player #np .np-art');
      await page.waitForSelector('#nowplaying:not([hidden])');

      const drawn = () => page.waitForFunction(() => { const b = document.querySelector('#nppubky'); return b && !b.dataset.before && b.querySelector('#nptagadd, #nptagretry'); });
      // (the zone's queue has come and what that draws is on screen: a step that starts before it loses its box, its focus or a held read)
      const settled = async () => {
        await until(() => queueDone === queueAsked);
        await page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 0)), 30); }));
        await drawn();
      };
      const openSheet = async () => {
        const sel = cfg.phoneShell ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]';
        await page.click(sel);
        await page.waitForSelector('#nppubky #nptagadd');
        await settled();
        await page.waitForSelector('#nptagsugg .tag-sugg');
      };
      await openSheet();
      // The node says something new about the song: Now playing is drawn again (a new #nppubky, its tags read)
      const redraw = async (seq, now) => {
        await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
        wsRef.send(JSON.stringify({ type: 'snapshot', seq, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...now } }] }));
        await drawn();
        await settled();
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
        await page.click(`#nppubky [data-np-tag="${rm}"].own`);
        await until(() => page.evaluate((l) => !document.querySelector(`#nppubky [data-np-tag="${l}"]`), rm));
      }

      // Remove middle tag (ambient) -> focus should move to next tag chip (dusk)
      await page.locator('#nppubky [data-np-tag="ambient"].own').focus();
      await page.keyboard.press('Enter');
      const afterDelMid = await until(() => page.evaluate(() => (
        !document.querySelector('#nppubky [data-np-tag="ambient"]') && document.querySelector('#nptagsugg [data-tsugg="ambient"]')
          ? { rm: document.activeElement?.dataset?.npTag || null }
          : null
      )));
      check(afterDelMid && afterDelMid.rm === 'dusk', `${at}: deleting middle tag restores +#ambient and advances focus to next [data-np-tag] (${JSON.stringify(afterDelMid)})`);

      // Delete remaining two tags -> focus lands on #nptagadd
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="dusk"]')));
      await page.locator('#nppubky [data-np-tag="electronic"].own').focus();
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

      // 6c. In-flight [data-np-tag] removal across redraw keeps busy mark, focus, and cancels second Enter
      holdDel = true;
      await page.locator('#nppubky [data-np-tag="late"].own').focus();
      await page.keyboard.press('Enter');
      const goDel = await until(() => releaseDel); releaseDel = null;
      await redraw(110, { stream_title: 'After rm redraw' });
      const rmDuringRedraw = await page.evaluate(() => {
        const b = document.querySelector('#nppubky [data-np-tag="late"]');
        window.__npSecondRmPrevented = null;
        b?.addEventListener('click', (e) => { window.__npSecondRmPrevented = e.defaultPrevented; }, { once: true });
        return { ad: b?.getAttribute('aria-disabled'), ab: b?.getAttribute('aria-busy'), busy: !!b?.classList.contains('is-busy'), on: document.activeElement === b };
      });
      await page.keyboard.press('Enter');
      await sleep(60);
      const rmSecondPrevented = await page.evaluate(() => window.__npSecondRmPrevented);
      check(rmDuringRedraw.ad === 'true' && rmDuringRedraw.ab === 'true' && rmDuringRedraw.busy && rmDuringRedraw.on && rmSecondPrevented === true, `${at}: [data-np-tag="late"] keeps busy mark across redraw and cancels second Enter (${JSON.stringify(rmDuringRedraw)}, prevented=${rmSecondPrevented})`);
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
      // (a tag both songs have: the focus on it doesn't go to the other song's)
      getFail = false; tags = [{ label: 'ambient', synced: true }];
      await redraw(13, { ...second, stream_title: 'Tags read' });
      await page.locator('#nppubky [data-np-tag="ambient"].own').focus();
      await redraw(14, {});
      await page.waitForSelector('#nppubky [data-np-tag="ambient"].own');
      const otherSong = await page.evaluate(() => document.activeElement?.dataset?.npTag || '');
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
      const go3 = await until(nextGet); if (go3) go3();
      const retryDone = await until(() => page.evaluate(() => (
        !document.querySelector('#nptagretry') && document.querySelector('#nppubky [data-np-tag="ambient"]')
          ? { open: document.activeElement?.dataset?.npTag || null }
          : null
      )));
      check(retryDone && retryDone.open === 'ambient', `${at}: successful #nptagretry moves focus to loaded tag (${JSON.stringify(retryDone)})`);

      // 8. saveNpTag keeps job until GET /tags draws new list (blocks duplicate PUT after redraw while allowing another tag)
      getFail = false; holdGet = false; putMode = 'ok'; holdPut = false;
      tags = [{ label: 'ambient', synced: true }];
      await redraw(20, { ...second, stream_title: 'Tag job wait' });
      await page.waitForSelector('#nppubky #nptagadd');
      holdGet = true;
      const putBeforeHold = putCalls;
      await page.fill('#nptagadd', 'dusk');
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      const goGet1 = await until(nextGet);
      // Redraw overtakes GET /tags after PUT succeeded: form is unlocked for another tag, yet #dusk is blocked until list is drawn
      await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 21, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second, stream_title: 'Tag job redraw' } }] }));
      const goGet2 = await until(nextGet);
      openGets();
      if (goGet2) goGet2();
      await page.waitForFunction(() => { const b = document.querySelector('#nppubky'); return b && !b.dataset.before && !!b.querySelector('#nptagadd'); }, null, { timeout: 5000 });
      await settled();
      const roBetween = await page.evaluate(() => document.querySelector('#nptagadd')?.readOnly);
      await page.fill('#nptagadd', 'dusk');
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      await sleep(80);
      const putDup = putCalls;
      // (that first read still unanswered: taken off, and typed again while the removal is on its way: one PUT after the
      // DELETE, and the form stays shut until it is answered)
      holdDel = true; holdPut = true;
      await page.focus('#nppubky [data-np-tag="dusk"].own');
      await page.keyboard.press('Enter');
      const goQueuedDel = await until(() => releaseDel); releaseDel = null; holdDel = false;
      await page.fill('#nptagadd', 'dusk');
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      if (goQueuedDel) goQueuedDel();
      const goQueuedPut = await until(() => releasePut); releasePut = null; holdPut = false;
      const shut = await until(() => page.evaluate(() => (document.querySelector('#nppubky [data-np-tag="dusk"]') ? null : { ro: !!document.querySelector('#nptagadd')?.readOnly, busy: document.querySelector('#nptagbtn')?.getAttribute('aria-busy') })));
      if (goQueuedPut) goQueuedPut();
      const queuedBack = await until(() => page.evaluate(() => !!document.querySelector('#nppubky [data-np-tag="dusk"]') && !document.querySelector('#nptagadd').readOnly));
      check(!!goQueuedDel && !!goQueuedPut && !!shut && shut.ro && shut.busy === 'true' && queuedBack && putCalls === putDup + 1, `${at}: a tag just saved can be taken off and typed again meanwhile: saved once after that, the form shut until then (${JSON.stringify(shut)}, ${queuedBack}, ${putCalls - putDup})`);
      // (typed though it is there, and chip pressed before that is saved: it comes off after it, and can be typed again while
      // that save's own read is unanswered)
      holdPut = true; const putsBeforeOver = putCalls;
      await page.fill('#nptagadd', 'dusk');
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      const goOverPut = await until(() => releasePut); releasePut = null; holdPut = false;
      await page.focus('#nppubky [data-np-tag="dusk"].own');
      await page.keyboard.press('Enter');
      holdDel = true; holdGet = true;
      if (goOverPut) goOverPut();
      const goOverGet = await until(nextGet); holdGet = false;
      const goOverDel = await until(() => releaseDel); releaseDel = null; holdDel = false;
      if (goOverDel) goOverDel();
      const overOff = await until(() => page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="dusk"]') && document.querySelector('#nptagadd')?.readOnly === false));
      await page.fill('#nptagadd', 'dusk');
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      const overBack = await until(() => page.evaluate(() => !!document.querySelector('#nppubky [data-np-tag="dusk"]')));
      check(!!goOverPut && !!goOverGet && !!goOverDel && overOff && overBack && putCalls === putsBeforeOver + 2, `${at}: a tag taken off while it is being saved can be typed again while that save's read is unanswered (${overOff}, ${overBack}, ${putCalls - putsBeforeOver})`);
      if (goOverGet) goOverGet();
      if (goGet1) goGet1();
      await sleep(80);
      check(!roBetween && putDup === putBeforeHold + 1, `${at}: saveNpTag unlocks form for new tags while blocking duplicate #dusk until its read finishes (ro=${roBetween}, puts=${putDup - putBeforeHold})`);

      // 9. Redraw overtaking GET /tags after saving a suggestion or removing a tag still advances focus (no drop to body)
      await redraw(22, { ...second, stream_title: 'Sugg overtake' });
      await page.waitForSelector('#nptagsugg [data-tsugg="electronic"]');
      holdGet = true;
      await page.locator('#nptagsugg [data-tsugg="electronic"]').focus();
      await page.keyboard.press('Enter');
      const goSugGet = await until(nextGet);
      await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 23, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second, stream_title: 'Sugg overtake 2' } }] }));
      const goSugGet2 = await until(nextGet);
      openGets();
      if (goSugGet) goSugGet();
      if (goSugGet2) goSugGet2();
      const sugOvertake = await until(() => page.evaluate(() => {
        const b = document.querySelector('#nppubky');
        return b && !b.dataset.before && b.querySelector('[data-np-tag="electronic"]') ? {
          tsugg: document.activeElement?.dataset?.tsugg || null,
          id: document.activeElement?.id || null,
          body: document.activeElement === document.body,
        } : null;
      }));
      check(sugOvertake && !sugOvertake.body && (sugOvertake.tsugg === 'live' || sugOvertake.tsugg === 'Hardstyle'), `${at}: redraw overtaking suggestion save still moves focus to next chip (${JSON.stringify(sugOvertake)})`);
      await settled();

      holdGet = true;
      await page.locator('#nppubky [data-np-tag="electronic"].own').focus();
      await page.keyboard.press('Enter');
      const goRmGet = await until(nextGet);
      await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 24, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second, stream_title: 'Rm overtake 2' } }] }));
      const goRmGet2 = await until(nextGet);
      openGets();
      if (goRmGet) goRmGet();
      if (goRmGet2) goRmGet2();
      const rmOvertake = await until(() => page.evaluate(() => {
        const b = document.querySelector('#nppubky');
        return b && !b.dataset.before && b.querySelector('[data-np-tag]') && !b.querySelector('[data-np-tag="electronic"]') ? {
          rm: document.activeElement?.dataset?.npTag || null,
          id: document.activeElement?.id || null,
          body: document.activeElement === document.body,
        } : null;
      }));
      check(rmOvertake && !rmOvertake.body && rmOvertake.rm === 'dusk', `${at}: redraw overtaking tag removal still moves focus to next chip (${JSON.stringify(rmOvertake)})`);
      await settled();

      // 10. Failed tag removal: (a) player drawn again after DELETE fails while retry GET /tags is in flight restores focus; (b) song changed leaves new song alone
      delMode = 'fail'; holdDel = true;
      await page.locator('#nppubky [data-np-tag="dusk"].own').focus();
      await page.keyboard.press('Enter');
      const goFailDel = await until(() => releaseDel); releaseDel = null;
      holdGet = true;
      await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 25, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second, stream_title: 'Del fail redraw' } }] }));
      const goDelRedrawGet = await until(nextGet);
      // Fail DELETE before GET /tags draws #dusk's chip, then overtake the retry GET /tags with another redraw
      if (goFailDel) goFailDel();
      const goDelRetryGet = await until(nextGet, 1200);
      check(!!goDelRetryGet, `${at}: failed tag removal during redraw triggers retry GET /tags`);
      if (goDelRetryGet) {
        wsRef.send(JSON.stringify({ type: 'snapshot', seq: 125, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second, stream_title: 'Del fail redraw 2' } }] }));
        const goDelRetryGet2 = await until(nextGet, 1200);
        openGets();
        if (goDelRedrawGet) goDelRedrawGet();
        goDelRetryGet();
        if (goDelRetryGet2) goDelRetryGet2();
      } else {
        openGets();
        if (goDelRedrawGet) goDelRedrawGet();
      }
      const delFailRefocus = await until(() => page.evaluate(() => {
        const t = document.querySelector('#toast')?.textContent || '';
        const rm = document.activeElement?.dataset?.npTag || null;
        return t.includes('rejected') && rm === 'dusk' ? rm : null;
      }));
      check(delFailRefocus === 'dusk', `${at}: failed tag removal during redraw restores focus to [data-np-tag="dusk"] (${delFailRefocus})`);
      await settled();
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });

      // (b) Song changed while DELETE is in flight: new song keeps its own focus
      await page.locator('#nppubky [data-np-tag="dusk"].own').focus();
      await page.keyboard.press('Enter');
      const goFailDel2 = await until(() => releaseDel); releaseDel = null;
      await redraw(26, { stream_title: 'Song 1 again' });
      await page.focus('#nptagadd');
      if (goFailDel2) goFailDel2();
      await until(() => page.evaluate(() => (document.querySelector('#toast')?.textContent || '').includes('rejected')));
      const afterSongDelFail = await page.evaluate(() => document.activeElement?.id || null);
      check(afterSongDelFail === 'nptagadd', `${at}: failed tag removal after song changed leaves new song focus on #nptagadd (${afterSongDelFail})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      delMode = 'ok'; holdDel = false;

      // 11. Tag field focus does NOT carry over a song without a tag form (stream) to the next song within 3 s, and !keep.inside / 3 s limit on #nptagretry
      await page.focus('#nptagadd');
      const streamSong = { item: { id: 99, uri: '', stream: true, title: 'Live Radio', artist: 'FM', album: 'Internet radio', duration_ms: 0 }, position_ms: 0, duration_ms: 0 };
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 27, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: streamSong }] }));
      await page.waitForFunction(() => /live stream/i.test(document.querySelector('#nppubky')?.textContent || ''), null, { timeout: 5000 });
      await redraw(28, { ...second, stream_title: 'Back to song 2' });
      await page.waitForSelector('#nppubky #nptagadd');
      const carriedAcrossStream = await page.evaluate(() => document.activeElement?.id || null);
      check(carriedAcrossStream !== 'nptagadd', `${at}: #nptagadd focus is not carried over a stream song to the next song (${carriedAcrossStream || 'none'})`);

      // !keep.inside in pendingWant: activate #nptagretry so npTagWait is armed, then move focus
      // to an untracked element inside overlay (keep.focus === null, keep.inside === true) while
      // GET /tags is pending and verify focus stays on untrackedSel
      getFail = true;
      await redraw(29, { ...second });
      await page.waitForSelector('#nptagretry');
      await page.focus('#nptagretry');
      holdGet = true;
      await page.keyboard.press('Enter');
      const goInsideTry = await until(nextGet);
      await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 30, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second } }] }));
      const goInsideGet1 = await until(nextGet);
      const untrackedSel = cfg.phoneShell ? '#npsources a.icon-btn' : '#nowplaying [data-np-song]';
      await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
          el.focus();
        }
      }, untrackedSel);
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 31, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second } }] }));
      const goInsideGet2 = await until(nextGet);
      openGets();
      if (goInsideTry) goInsideTry();
      if (goInsideGet1) goInsideGet1();
      if (goInsideGet2) goInsideGet2();
      await settled();
      await page.waitForSelector('#nptagretry');
      const stayedInside = await page.evaluate(() => document.activeElement?.id !== 'nptagretry');
      check(stayedInside, `${at}: pendingWant respects !keep.inside when npTagWait active and focus moved inside overlay (${untrackedSel})`);

      // 3 s limit on #nptagretry waiting focus: within 3 s restores #nptagretry across seq 32; past 3 s does not steal focus
      await page.evaluate(() => {
        window.__npOrigNow = Date.now;
        window.__npClock = window.__npOrigNow();
        Date.now = () => window.__npClock;
      });
      await page.focus('#nptagretry');
      holdGet = true;
      await page.keyboard.press('Enter');
      const goRetryWithin = await until(nextGet);
      await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 32, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second, stream_title: 'Retry 1.5s' } }] }));
      const goWithinGet = await until(nextGet);
      await page.evaluate(() => { window.__npClock += 1500; });
      openGets();
      if (goRetryWithin) goRetryWithin();
      if (goWithinGet) goWithinGet();
      await page.waitForFunction(() => { const b = document.querySelector('#nppubky'); return b && !b.dataset.before && !!b.querySelector('#nptagretry'); }, null, { timeout: 5000 });
      const withinRetryFocus = await page.evaluate(() => document.activeElement?.id || null);
      check(withinRetryFocus === 'nptagretry', `${at}: within 3 s #nptagretry waiting focus restores #nptagretry across redraw (${withinRetryFocus || 'none'})`);

      await page.focus('#nptagretry');
      holdGet = true;
      await page.keyboard.press('Enter');
      const goRetryTry = await until(nextGet);
      await page.evaluate(() => { document.querySelector('#nppubky').dataset.before = '1'; });
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 320, boot: 'fixture-boot', library_rev: 0, zones: [{ ...zoneBase, now_playing: { ...zoneBase.now_playing, ...second, stream_title: 'Retry 3s' } }] }));
      const goLateGet = await until(nextGet);
      await page.evaluate(() => { window.__npClock += 3500; });
      openGets();
      if (goRetryTry) goRetryTry();
      if (goLateGet) goLateGet();
      await page.waitForFunction(() => { const b = document.querySelector('#nppubky'); return b && !b.dataset.before && !!b.querySelector('#nptagretry'); }, null, { timeout: 5000 });
      const lateRetryFocus = await page.evaluate(() => document.activeElement?.id || null);
      await page.evaluate(() => { if (window.__npOrigNow) { Date.now = window.__npOrigNow; delete window.__npOrigNow; delete window.__npClock; } });
      check(lateRetryFocus !== 'nptagretry', `${at}: expired (>3 s) #nptagretry waiting focus does not steal focus (${lateRetryFocus || 'none'})`);
      getFail = false;
      await redraw(33, { ...second, stream_title: 'Back to song 2' });
      await page.waitForSelector('#nppubky #nptagadd');

      // 12. A background /tags/suggestions or /tags answer landing while a chip/remove button is pressed waits for release so the tap isn't lost
      holdGet = false; holdSugg = true; tags = [{ label: 'ambient', synced: true }];
      await redraw(34, { ...second, stream_title: 'Press holds sugg' });
      // (the sheet can be back at its top: a press at a place below the screen's edge hits nothing)
      await page.locator('#nptagsugg [data-tsugg="live"]').scrollIntoViewIfNeeded();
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
      await page.click('#nppubky [data-np-tag="live"].own');
      const goHoldGet = await until(nextGet);
      await page.locator('#nppubky [data-np-tag="ambient"].own').scrollIntoViewIfNeeded();
      const rmBtn = await page.locator('#nppubky [data-np-tag="ambient"].own').boundingBox();
      check(!!rmBtn, `${at}: tag chip visible before held /tags read finishes`);
      if (rmBtn) {
        await page.mouse.move(rmBtn.x + rmBtn.width / 2, rmBtn.y + rmBtn.height / 2);
        await page.mouse.down();
        if (goHoldGet) await fx.landed(page, /\/v1\/tags$/, goHoldGet);
        holdGet = false;
        await page.mouse.up();
        const rmDone = await until(() => {
          openGets();
          return !tags.some((t) => t.label === 'ambient') && page.evaluate(() => !document.querySelector('#nppubky [data-np-tag="ambient"]'));
        }, 2500);
        check(!!rmDone, `${at}: remove tap during in-flight /tags read is not lost`);
      }
      holdGet = false;
      tags = [{ label: 'ambient', synced: true }];
      await redraw(35, { ...second, stream_title: 'After press checks' });

      // Swiping > 10 px off a button inside Now playing while /tags is in flight still flushes waitNpPress
      if (cfg.phoneShell) {
        holdGet = true;
        await page.click('#nppubky [data-np-tag="ambient"].own');
        const goSwipeGet = await until(nextGet);
        await page.locator('#nppubky [data-np-tag="ambient"].own').scrollIntoViewIfNeeded();
        const rmBox = await page.locator('#nppubky [data-np-tag="ambient"].own').boundingBox();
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
        // Let the 400 ms post-swipe click guard expire before starting real clicks below.
        await page.waitForFunction(() => Date.now() - Number(document.querySelector('#nowplaying')?.dataset?.swiped || 0) >= 420, null, { timeout: 2000 });
        holdGet = false;
        tags = [{ label: 'ambient', synced: true }];
        await redraw(36, { ...second, stream_title: 'After swipe flush' });
      }

      // (Play from here belongs to its song too)
      if (!cfg.phoneShell) {
        await page.click('.np-sheet-tabs [data-npsheet="sources"]');
        await page.locator('[data-npswitch="0"]').focus();
        await page.evaluate(() => { document.querySelector('[data-npswitch="0"]').dataset.before = '1'; });
        wsRef.send(JSON.stringify({ type: 'snapshot', seq: 37, boot: 'fixture-boot', library_rev: 0, zones: [zoneBase] }));
        await page.waitForSelector('[data-npswitch="0"]:not([data-before])');
        const src = await page.evaluate(() => document.activeElement?.dataset?.npswitch || '');
        check(!src, `${at}: another song's Play from here doesn't take the focus (${src || 'none'})`);
        await page.click('.np-sheet-tabs [data-npsheet="tags"]');
        await page.waitForSelector('#nppubky #nptagadd');
      }
      // 13. Duplicate/case-variant suggestion chips mark busy together immediately on chip tap and typed form submit, and duplicate typed submit says it is saving
      tags = [];
      dupSugg = true;
      await redraw(38, { ...second, stream_title: 'Dup suggs' });
      await page.waitForSelector('#nptagsugg [data-tsugg="Ambient"]');
      const putsBeforeCaseDup = putCalls;
      holdPut = true; putMode = 'ok';
      await page.locator('#nptagsugg [data-tsugg="ambient"]').scrollIntoViewIfNeeded();
      await page.locator('#nptagsugg [data-tsugg="ambient"]').click();
      const goDup1 = await until(() => releasePut); releasePut = null;
      const dupImmediate = await page.evaluate(() => [...document.querySelectorAll('#nptagsugg [data-tsugg="ambient" i]')].map((b) => ({
        lbl: b.dataset.tsugg,
        ad: b.getAttribute('aria-disabled'),
        ab: b.getAttribute('aria-busy'),
        busy: b.classList.contains('is-busy'),
      })));
      check(dupImmediate.length === 2 && dupImmediate.every((x) => x.ad === 'true' && x.ab === 'true' && x.busy), `${at}: tapping #ambient immediately marks case-variant suggestion chips busy (${JSON.stringify(dupImmediate)})`);
      await page.locator('#nptagsugg [data-tsugg="Ambient"]').click({ force: true });
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.fill('#nptagadd', 'Ambient');
      await page.locator('#nptagbtn').click();
      const dupTypedToast = await until(() => page.evaluate(() => {
        const t = document.querySelector('#toast')?.textContent || '';
        return /#ambient is being saved/.test(t) ? t : null;
      }), 2000);
      check(!!dupTypedToast, `${at}: typing in-flight #ambient says it is being saved (${dupTypedToast})`);
      await page.fill('#nptagadd', '');
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      holdPut = false;
      if (goDup1) goDup1();
      await page.waitForFunction(() => !!document.querySelector('#nppubky [data-np-tag="ambient"]') && !document.querySelector('#nptagsugg [data-tsugg="ambient" i]'), null, { timeout: 5000 });
      // (counted once the tag is saved: while its PUT is held, a second one would wait behind it unseen)
      check(putCalls === putsBeforeCaseDup + 1, `${at}: #ambient tapped, tapped again as #Ambient and typed is saved with one PUT (${putCalls - putsBeforeCaseDup})`);

      holdPut = true;
      await page.fill('#nptagadd', 'live');
      await page.locator('#nptagbtn').click();
      const goDup2 = await until(() => releasePut); releasePut = null;
      const formImmediate = await page.evaluate(() => [...document.querySelectorAll('#nptagsugg [data-tsugg="live" i]')].map((b) => ({
        lbl: b.dataset.tsugg,
        ad: b.getAttribute('aria-disabled'),
        ab: b.getAttribute('aria-busy'),
        busy: b.classList.contains('is-busy'),
      })));
      check(formImmediate.length === 2 && formImmediate.every((x) => x.ad === 'true' && x.ab === 'true' && x.busy), `${at}: submitting typed #live immediately marks matching suggestion chips busy (${JSON.stringify(formImmediate)})`);
      await redraw(39, { ...second, stream_title: 'Dup typed redraw' });
      const formAcrossRedraw = await page.evaluate(() => [...document.querySelectorAll('#nptagsugg [data-tsugg="live" i]')].map((b) => ({
        lbl: b.dataset.tsugg,
        ad: b.getAttribute('aria-disabled'),
        ab: b.getAttribute('aria-busy'),
        busy: b.classList.contains('is-busy'),
      })));
      check(formAcrossRedraw.length === 2 && formAcrossRedraw.every((x) => x.ad === 'true' && x.ab === 'true' && x.busy), `${at}: matching suggestion chips stay busy across redraw while typed #live saves (${JSON.stringify(formAcrossRedraw)})`);
      holdPut = false;
      if (goDup2) goDup2();
      await page.waitForFunction(() => !!document.querySelector('#nppubky [data-np-tag="live"]') && !document.querySelector('#nptagsugg [data-tsugg="live" i]'), null, { timeout: 5000 });
      dupSugg = false;

      if (cfg.phoneShell) {
        await page.locator('#nptagadd').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `after-${at}-np-tags.png`) });
      }
      if (cfg.mobile && cfg.phoneShell) {
        hsOff = true;
        tags = [{ label: 'ambient', synced: true }];
        await redraw(40, { ...second, stream_title: 'Disconnected reach' });
        await page.waitForSelector('.np-pubky [data-hsconnect]');
        const reachInfo = await page.evaluate(() => {
          const reachBox = (el) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el, '::before');
            let top = r.top; let bottom = r.bottom;
            if (st.content && st.content !== 'none' && st.position === 'absolute') {
              const it = parseFloat(st.top); const ib = parseFloat(st.bottom);
              if (!Number.isNaN(it)) top = Math.min(top, r.top + it);
              if (!Number.isNaN(ib)) bottom = Math.max(bottom, r.bottom - ib);
            }
            return { h: r.height, w: r.width, top, bottom, before: st.content };
          };
          const hc = document.querySelector('.np-pubky [data-hsconnect]');
          const chip = document.querySelector('.np-pubky .np-tags .ptag[data-np-tag]');
          const add = document.querySelector('#nptagbtn');
          return { hc: hc && reachBox(hc), chip: chip && reachBox(chip), add: add && reachBox(add) };
        });
        check(
          !!reachInfo.hc && !!reachInfo.chip && !!reachInfo.add
          && reachInfo.hc.h >= 43.5 && reachInfo.hc.before === 'none'
          && reachInfo.add.h >= 43.5 && reachInfo.add.w >= 43.5 && reachInfo.add.before === 'none'
          && reachInfo.chip.top - reachInfo.hc.bottom >= 2,
          `${at}: .np-pubky buttons drop extra ::before reach and clear .ptag::before (${JSON.stringify(reachInfo)})`,
        );
        hsOff = false;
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
