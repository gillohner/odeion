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
      await page.locator('#nptagsugg [data-tsugg="Hardstyle"]').focus();
      await page.keyboard.press('Enter');
      const afterLastSugg = await until(() => page.evaluate(() => (
        document.querySelector('#nppubky [data-np-tag="hardstyle"]') && document.querySelectorAll('#nptagsugg [data-tsugg]').length === 0
          ? document.activeElement?.id || null
          : null
      )));
      check(afterLastSugg === 'nptagadd', `${at}: tapping final suggestion moves focus to #nptagadd (${afterLastSugg})`);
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
      if (wsRef) {
        const z2 = { ...zoneBase, now_playing: { ...zoneBase.now_playing, stream_title: 'Live mix' } };
        wsRef.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 0, zones: [z2] }));
      }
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
      const go2 = await until(() => releasePut); releasePut = null; if (go2) go2();
      await until(() => page.evaluate(() => !!document.querySelector('#nppubky [data-np-tag="late"]')));
      const awayFocus = await page.evaluate(() => document.activeElement?.getAttribute('role') === 'tab' ? document.activeElement.id : null);
      check(awayFocus === (cfg.phoneShell ? 'nptab-more' : 'nptab-tags'), `${at}: moving focus outside #nppubky during save prevents focus theft (${awayFocus})`);

      // 6b. Failed suggestion PUT across redraw leaves #nptagadd editable; failed form PUT after song change doesn't steal focus
      holdPut = true; putMode = 'fail';
      await page.locator('#nptagsugg [data-tsugg="ambient"]').focus();
      await page.keyboard.press('Enter');
      const go2b = await until(() => releasePut); releasePut = null;
      if (wsRef) {
        const z2b = { ...zoneBase, now_playing: { ...zoneBase.now_playing, stream_title: 'After sug redraw' } };
        wsRef.send(JSON.stringify({ type: 'snapshot', seq: 11, boot: 'fixture-boot', library_rev: 0, zones: [z2b] }));
        await page.waitForTimeout(100);
      }
      if (go2b) go2b();
      const sugFailForm = await until(() => page.evaluate(() => {
        const inp = document.querySelector('#nptagadd');
        const btn = document.querySelector('#nptagbtn');
        const t = document.querySelector('#toast')?.textContent || '';
        return inp && btn && t.includes('rejected') ? { ro: inp.readOnly, dis: btn.getAttribute('aria-disabled') } : null;
      }));
      check(sugFailForm && !sugFailForm.ro && !sugFailForm.dis, `${at}: failed suggestion tap across redraw keeps form editable (${JSON.stringify(sugFailForm)})`);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });

      await page.fill('#nptagadd', 'stale');
      holdPut = true; putMode = 'fail';
      await page.focus('#nptagbtn');
      await page.keyboard.press('Enter');
      const go2c = await until(() => releasePut); releasePut = null;
      if (wsRef) {
        const z2c = { ...zoneBase, queue_index: 0, now_playing: { item: { id: 2, uri: `track:${track2.id}`, title: track2.title, artist: 'Sefa, Dr. Peacock', album: track2.album.title, album_id: track2.album.id, duration_ms: track2.duration_ms }, position_ms: 0, duration_ms: track2.duration_ms } };
        wsRef.send(JSON.stringify({ type: 'snapshot', seq: 12, boot: 'fixture-boot', library_rev: 0, zones: [z2c] }));
        await until(() => page.evaluate(() => document.querySelector('#nowplaying h1')?.textContent.includes(track2.title) && !!document.querySelector('#nppubky #nptagadd')));
      }
      const awayId = cfg.phoneShell ? 'npgrab' : 'npclose';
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
      if (wsRef) {
        const z3 = { ...zoneBase, queue_index: 0, now_playing: { item: { id: 2, uri: `track:${track2.id}`, title: track2.title, artist: 'Sefa, Dr. Peacock', album: track2.album.title, album_id: track2.album.id, duration_ms: track2.duration_ms }, position_ms: 0, duration_ms: track2.duration_ms } };
        wsRef.send(JSON.stringify({ type: 'snapshot', seq: 2, boot: 'fixture-boot', library_rev: 0, zones: [z3] }));
      }
      await page.waitForSelector('#nptagretry');
      const errSugg = await page.locator('#nptagsugg [data-tsugg]').count();
      check(errSugg === 0, `${at}: GET /tags error hides #nptagsugg suggestions (${errSugg})`);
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
