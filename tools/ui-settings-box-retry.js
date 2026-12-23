// Settings › My accounts: the ListenBrainz and Last.fm boxes when their read fails.
// ListenBrainz showed only the reason, with nothing to press but a reload of Settings, while Last.fm's
// box under it showed a notice with Try again (whose press dropped the focus to the page, as the box
// was drawn again). Now both show the same notice (role=alert, the reason, a Try again button), and
// Try again by keyboard keeps the keyboard in the box (retryBox, 21-setup-nav-render.js):
//   * still failing: the focus is on the new Try again, and Enter asks again;
//   * once it answers: the box draws its content, and the focus is on the box, without a focus ring;
//   * a click elsewhere during a slow read: the focus is left alone (1280, 1024, 768 px);
//   * Settings left during a slow read that then answers: the answer draws nothing into the box that
//     was left, and there is no error toast;
//   * Settings drawn again during a Try again read that answers last: the old answer draws nothing
//     into the box that was replaced, and the new box keeps its own answer;
//   * another page opened by Back/Forward (no click or key) during a read that fails again, the next
//     page still loading: the outgoing box's new Try again doesn't take the focus (retryBox: navGen;
//     1280, 1024, 768 px);
//   * on a phone, both boxes' Try again is a full 44 px target, as a failed page's (.notice.retry).
// Sources › Spotify's sign-in box (the same code as Last.fm's): fails, Try again, then answers
// (Connect Spotify), at 1280 and 360 px.
// Also Search's "Results for …" title: 12 px over its source chips, as every other page head over
// its chips (Your library's), where it was 4 px; a phone (which hides that title) is unchanged.
// Real candidate assets on the fixture origin (tools/ui-fixture.js), at 1280, 1024, 768 and 360 px
// (Search also at 640 and 700 px with a mouse and with touch).
//   node tools/ui-settings-box-retry.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'settings-box-retry-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

// A connected Last.fm, as the node's sign-in answer has it (as tools/ui-identify-switches.js)
const lastfm = { source: 'lastfm', chosen: 'own', in_use: 'own', line: 'Signed in', imports: [], places: [], ways: [],
  details: { lastfm: { configured: true, connected: true, user: 'gil', submit: true, pending: 0, app_from: 'config' } } };
const BOXES = [
  { name: 'ListenBrainz', box: 'lbbody', read: '/listenbrainz', retry: '[data-lb="retry"]', reason: 'ListenBrainz is busy', healed: { connected: false }, drawn: '#lbform' },
  { name: 'Last.fm', box: 'lfbody', read: '/sources/lastfm/signin', retry: '[data-sg="retry"]', reason: 'Last.fm is busy', healed: lastfm, drawn: null },
];
const reads = (state, v) => state.hits.filter((h) => h.v === v && h.m === 'GET').length;

// Where the focus is: the box's Try again, the box, or something else
const focusNow = (page, bx) => page.evaluate(([id, retry]) => {
  const a = document.activeElement;
  if (!a || a === document.body) return 'body';
  if (a.matches(`#${id} ${retry}`)) return 'retry';
  if (a.id === id) return 'box';
  return `${a.tagName.toLowerCase()}${a.id ? '#' + a.id : ''}`;
}, [bx.box, bx.retry]);
const boxNow = (page, bx) => page.evaluate(([id, retry, drawn]) => {
  const b = document.getElementById(id); if (!b) return null;
  const n = b.querySelector('.notice'); const r = b.querySelector(retry);
  return { notice: n ? n.className : null, alert: n ? n.getAttribute('role') : null, text: b.textContent.replace(/\s+/g, ' ').trim(), retry: r ? r.textContent.trim() : null, button: r ? r.className : null, h: r ? Math.round(r.getBoundingClientRect().height) : 0, drawn: drawn ? !!b.querySelector(drawn) : !b.querySelector('.skeleton, .notice') && b.textContent.trim().length > 0 };
}, [bx.box, bx.retry, bx.drawn]);

(async () => {
  const browser = await chromium.launch();
  for (const width of [1280, 1024, 768, 360]) {
    const at = `${width}px`; const phone = width < 600;
    const fixtures = Object.fromEntries(BOXES.map((bx) => [bx.read, { status: 500, body: { error: bx.reason } }]));
    let slow = 0; let slowPl = 0; let slowLib = 0;
    const { page, context, state } = await fx.create(browser, width, { ...(phone ? { mobile: true } : {}), fixtures, delay: (v) => (v.startsWith('/library') ? slowLib : v === '/listenbrainz/playlists' ? slowPl : BOXES.some((bx) => bx.read === v) ? slow : 0) });
    await fx.go(page, '/settings/accounts');
    const failedAs = {};
    for (const bx of BOXES) {
      const b = await until(async () => { const x = await boxNow(page, bx); return x && x.retry ? x : null; });
      failedAs[bx.name] = b && [b.notice, b.alert, b.button].join(' | ');
      if (phone) check(!!b && b.h >= 44, `${at} ${bx.name}: Try again is a 44 px target on a phone (${b && b.h} px)`);
      else check(!!b && b.h > 0 && b.h < 44, `${at} ${bx.name}: Try again keeps its small height off the phone (${b && b.h} px)`);
      check(!!b && /\bnotice warn\b/.test(b.notice) && b.alert === 'alert' && b.retry === 'Try again' && b.text.includes(bx.reason), `${at} ${bx.name}: a failed read is the notice (role=alert) with the reason and Try again (${JSON.stringify(b)})`);
    }
    check(!!failedAs['ListenBrainz'] && failedAs['ListenBrainz'] === failedAs['Last.fm'], `${at} both boxes draw the same notice and button (${JSON.stringify(failedAs)})`);
    await page.screenshot({ path: path.join(SHOTS, `failed-${width}.png`) });

    for (const bx of BOXES) {
      const of = `${at} ${bx.name}:`;
      // (a tree with no Try again here fails these checks once, and the next box runs)
      try {
        // still failing: Enter on Try again asks again, and the focus is on the new Try again
        let n0 = reads(state, bx.read);
        await page.focus(`#${bx.box} ${bx.retry}`); await page.keyboard.press('Enter');
        await until(async () => reads(state, bx.read) > n0 && (await boxNow(page, bx))?.retry);
        await sleep(150);
        check(reads(state, bx.read) === n0 + 1, `${of} Try again asks ${bx.read} again (${reads(state, bx.read) - n0} reads)`);
        let f = await focusNow(page, bx);
        check(f === 'retry', `${of} still failing: the focus is on the new Try again (${f})`);
        n0 = reads(state, bx.read); await page.keyboard.press('Enter');
        await until(async () => reads(state, bx.read) > n0); await sleep(150);
        check(reads(state, bx.read) === n0 + 1, `${of} Enter again asks again (${reads(state, bx.read) - n0} reads)`);

        // a click elsewhere during a slow read (the sidebar's empty foot, which takes no focus: the
        // focus falls to the body, as after the redraw) leaves the focus alone. (Desktop widths: a
        // phone has no such spot beside the page)
        if (!phone) {
          slow = 600; n0 = reads(state, bx.read);
          await page.focus(`#${bx.box} ${bx.retry}`); await page.keyboard.press('Enter');
          await until(async () => reads(state, bx.read) > n0);
          const [sx, sy] = await page.evaluate(() => { const r = document.querySelector('aside.sidebar').getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; });
          await page.mouse.click(sx, sy);
          await sleep(900);
          f = await focusNow(page, bx);
          check(f === 'body', `${of} a click during the read: the focus is left on the body, not moved back to the box (${f})`);
          slow = 0;
        }

        // once it answers: the box's content, and the focus is on the box (no ring)
        state.fixtures[bx.read] = { body: bx.healed };
        n0 = reads(state, bx.read);
        await page.focus(`#${bx.box} ${bx.retry}`); await page.keyboard.press('Enter');
        const b = await until(async () => { const x = await boxNow(page, bx); return x && x.drawn ? x : null; });
        await sleep(150);
        check(!!b && !b.notice && !b.retry, `${of} it answers: its content, no notice (${JSON.stringify(b)})`);
        f = await focusNow(page, bx);
        check(f === 'box', `${of} it answers: the focus is on the box (${f})`);
        const ring = await page.evaluate((id) => { const b = document.getElementById(id); return `${b.matches(':focus-visible')} ${getComputedStyle(b).outlineStyle}`; }, bx.box);
        check(/ none$/.test(ring), `${of} the box draws no focus ring, it is not a control (focus-visible, outline: ${ring})`);
        await page.keyboard.press('Tab');
        f = await page.evaluate((id) => document.getElementById(id).contains(document.activeElement), bx.box);
        check(f, `${of} Tab goes on into the box`);
        const tab = await page.evaluate((id) => { const b = document.getElementById(id); return [b.getAttribute('tabindex'), b.hasAttribute('data-navfocus')].join(' '); }, bx.box);
        check(tab === ' false', `${of} the box gives up its tabindex once left (${tab})`);
      } catch (e) { check(false, `${of} Try again: ${String(e.message).split('\n')[0]}`); }
    }
    await page.screenshot({ path: path.join(SHOTS, `answered-${width}.png`) });

    // Settings left during a slow read that then answers (not connected: the token form; connected:
    // the switch and buttons; connected, left while its playlists are read): the answer draws nothing,
    // as the box is gone. Before, it looked the box's
    // controls up on the page, found none, and Try again's press showed a red "Cannot set properties of
    // null" toast on the page opened meanwhile.
    const linked = { connected: true, user: 'gil', submit: true, pending: 0 };
    for (const [kind, answer, during] of [['not connected', { connected: false }, '/listenbrainz'], ['connected', linked, '/listenbrainz'], ['connected, during the playlists read', linked, '/listenbrainz/playlists']]) {
      const of = `${at} Settings left during a read that answers (${kind}):`;
      try {
        const bx = BOXES[0];
        state.fixtures[bx.read] = { status: 500, body: { error: bx.reason } };
        await fx.go(page, '/settings/accounts');
        await until(async () => (await boxNow(page, bx))?.retry);
        await page.evaluate(() => {
          window.__redToasts = [];
          const t = document.getElementById('toast');
          new MutationObserver(() => { if (t.getAttribute('role') === 'alert' && t.textContent) window.__redToasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
        });
        state.fixtures[bx.read] = { body: answer };
        if (during === bx.read) slow = 600; else slowPl = 600;
        const n0 = reads(state, during);
        await page.focus(`#${bx.box} ${bx.retry}`); await page.keyboard.press('Enter');
        await until(async () => reads(state, during) > n0);
        await page.evaluate(() => { window.__oldBox = document.getElementById('lbbody'); history.pushState(null, '', '/queue'); dispatchEvent(new PopStateEvent('popstate')); });
        await sleep(1000); slow = 0; slowPl = 0;
        const after = await page.evaluate(() => ({ path: location.pathname, box: !!document.getElementById('lbbody'), red: window.__redToasts, drawn: !!window.__oldBox.querySelector('#lbform, #lbsubmit, #lbimport') }));
        check(after.path === '/queue' && !after.box, `${of} the queue shows (${after.path}, box ${after.box})`);
        check(after.red.length === 0, `${of} no error toast (${JSON.stringify(after.red)})`);
        check(!after.drawn, `${of} nothing is drawn into the box that was left (its controls: ${after.drawn})`);
      } catch (e) { check(false, `${of} ${String(e.message).split('\n')[0]}`); }
    }

    // Settings drawn again (the same page opened anew) while Try again reads, and that read answers
    // last (held here): the new Settings' own read has drawn its box (connected), and the old
    // answer (not connected) draws nothing, not into the box it was asked for (gone) and not into
    // the new one. Without loadLb's check that its box is still on the page, it drew the token form
    // into the replaced box.
    {
      const of = `${at} Settings drawn again during a Try again read that answers last:`;
      const bx = BOXES[0]; let held = null;
      const hold = (r) => { if (!held) held = r; else r.fallback(); };
      try {
        state.fixtures[bx.read] = { status: 500, body: { error: bx.reason } };
        await fx.go(page, '/settings/accounts');
        await until(async () => (await boxNow(page, bx))?.retry);
        await page.evaluate(() => {
          window.__redToasts = [];
          const t = document.getElementById('toast');
          new MutationObserver(() => { if (t.getAttribute('role') === 'alert' && t.textContent) window.__redToasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
        });
        await page.route('**/v1/listenbrainz', hold);
        await page.focus(`#${bx.box} ${bx.retry}`); await page.keyboard.press('Enter');
        await until(async () => held);
        state.fixtures[bx.read] = { body: linked };
        await page.evaluate(() => { window.__oldBox = document.getElementById('lbbody'); history.pushState(null, '', '/settings/accounts'); dispatchEvent(new PopStateEvent('popstate')); });
        const fresh = await until(() => page.evaluate(() => { const b = document.getElementById('lbbody'); return !!b && b !== window.__oldBox && !!b.querySelector('#lbsubmit'); }));
        check(!!fresh, `${of} (the case) the new Settings draws its own box, connected, while the old read waits`);
        await held.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: false }) });
        await sleep(400);
        const r = await page.evaluate(() => { const b = document.getElementById('lbbody'); return { replaced: !window.__oldBox.isConnected, old: !!window.__oldBox.querySelector('#lbform, #lbsubmit, #lbimport'), now: b ? [...b.querySelectorAll('#lbform, #lbsubmit')].map((e) => e.id).join(' ') : null, red: window.__redToasts }; });
        check(r.replaced && !r.old, `${of} the old answer draws nothing into the box it was asked for (replaced ${r.replaced}, drawn into ${r.old})`);
        check(r.now === 'lbsubmit', `${of} the new box keeps its own answer, the switch, not the token form (${r.now})`);
        check(r.red.length === 0, `${of} no error toast (${JSON.stringify(r.red)})`);
      } catch (e) { check(false, `${of} ${String(e.message).split('\n')[0]}`); }
      await page.unroute('**/v1/listenbrainz', hold).catch(() => {});
    }

    // Back/Forward with no click or key while Try again reads (the read held here), the next page
    // still loading: the read fails again while the outgoing box is still on the page. It draws its
    // Try again there, but that doesn't take the focus (it did: the focus went into the page being left).
    // (Desktop widths: on a phone this run did not move the focus there even without the check)
    if (!phone) {
      const of = `${at} another page opened during a Try again read that fails again:`;
      const bx = BOXES[0]; let held = null; const hold = (r) => { held = r; };
      try {
        state.fixtures[bx.read] = { status: 500, body: { error: bx.reason } };
        await fx.go(page, '/settings/accounts');
        await until(async () => (await boxNow(page, bx))?.retry);
        await page.route('**/v1/listenbrainz', hold);
        slowLib = 3000;
        await page.focus(`#${bx.box} ${bx.retry}`); await page.keyboard.press('Enter');
        await until(async () => held);
        const left = await page.evaluate(() => {
          window.__oldBox = document.getElementById('lbbody'); window.__intoOld = [];
          document.addEventListener('focusin', (e) => { if (window.__oldBox.contains(e.target)) window.__intoOld.push(e.target.outerHTML.slice(0, 60)); }, true);
          history.pushState(null, '', '/library'); dispatchEvent(new PopStateEvent('popstate'));
          return window.__oldBox.isConnected;
        });
        await held.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: bx.reason }) });
        await until(() => page.evaluate(() => !!window.__oldBox.querySelector('[data-lb="retry"]')), 2000);
        await sleep(60);
        const r = await page.evaluate(() => ({ connected: window.__oldBox.isConnected, redrawn: !!window.__oldBox.querySelector('[data-lb="retry"]'), into: window.__intoOld }));
        check(left && r.redrawn, `${of} (the case) the box being left is still on the page when the read fails, and draws Try again again (on the page ${left}, Try again ${r.redrawn}; a draw needs the box on the page)`);
        check(r.into.length === 0, `${of} nothing in the page being left takes the focus (${JSON.stringify(r.into)})`);
      } catch (e) { check(false, `${of} ${String(e.message).split('\n')[0]}`); }
      await page.unroute('**/v1/listenbrainz', hold).catch(() => {}); slowLib = 0;
    }
    check(!state.errors.length, `${at} no page errors (${state.errors.join('; ')})`);
    await context.close();
  }

  // Sources › Spotify: its sign-in box (the same signinChooser as Last.fm's) when its read fails, then
  // answers: the notice with Try again (44 px on a phone), Enter while still failing keeps the focus
  // on the new Try again, and once it answers the box draws Connect Spotify with the focus on the box
  const spotify = { id: 'spotify', name: 'Spotify', description: '', status: 'ready', enabled: true };
  // (the node's answer when its app is set and nobody is signed in: SpotifySignIn::describe)
  const spotifySignin = { source: 'spotify', line: 'Not signed in', imports: [], places: [], in_use: null,
    ways: [{ id: 'app', label: 'Your own Spotify app', note: 'Official API', action: 'browser', recommended: true, advanced: false, available: true }],
    details: { status: { configured: true, signed_in: false, redirect_uri: 'http://127.0.0.1/v1/sources/spotify/callback', requested_scopes: '', app_from: 'settings', client_id: '0123456789abcdef0123456789abcdef' } } };
  const sbx = { box: 'signin-spotify', read: '/sources/spotify/signin', retry: '[data-sg="retry"]', reason: 'Spotify is busy', drawn: '#spotin' };
  for (const width of [1280, 360]) {
    const of = `${width}px Sources › Spotify sign-in:`; const phone = width < 600;
    const { page, context, state } = await fx.create(browser, width, { ...(phone ? { mobile: true } : {}), fixtures: { '/sources': { body: [spotify] }, '/sources/spotify/status': { body: { configured: true, signed_in: false } }, [sbx.read]: { status: 500, body: { error: sbx.reason } } } });
    try {
      await fx.go(page, '/sources/spotify');
      let b = await until(async () => { const x = await boxNow(page, sbx); return x && x.retry ? x : null; });
      check(!!b && /\bnotice warn\b/.test(b.notice) && b.alert === 'alert' && b.retry === 'Try again' && b.text.includes(sbx.reason), `${of} a failed read is the notice (role=alert) with the reason and Try again (${JSON.stringify(b)})`);
      if (phone) check(!!b && b.h >= 44, `${of} Try again is a 44 px target on a phone (${b && b.h} px)`);
      else check(!!b && b.h > 0 && b.h < 44, `${of} Try again keeps its small height off the phone (${b && b.h} px)`);
      let n0 = reads(state, sbx.read);
      await page.evaluate(([id, retry]) => { document.querySelector(`#${id} ${retry}`).dataset.old = ''; }, [sbx.box, sbx.retry]);
      await page.focus(`#${sbx.box} ${sbx.retry}`); await page.keyboard.press('Enter');
      await until(() => page.evaluate(([id, retry]) => { const r = document.querySelector(`#${id} ${retry}`); return !!r && !('old' in r.dataset); }, [sbx.box, sbx.retry]));
      await sleep(60);
      check(reads(state, sbx.read) === n0 + 1, `${of} Try again asks ${sbx.read} again (${reads(state, sbx.read) - n0} reads)`);
      let f = await focusNow(page, sbx);
      check(f === 'retry', `${of} still failing: the focus is on the new Try again (${f})`);
      state.fixtures[sbx.read] = { body: spotifySignin };
      n0 = reads(state, sbx.read);
      await page.focus(`#${sbx.box} ${sbx.retry}`); await page.keyboard.press('Enter');
      b = await until(async () => { const x = await boxNow(page, sbx); return x && x.drawn ? x : null; });
      await sleep(150);
      check(reads(state, sbx.read) === n0 + 1 && !!b && !b.retry && b.text.includes('Connect Spotify'), `${of} it answers: Connect Spotify, no Try again (${reads(state, sbx.read) - n0} reads, drawn ${!!b}, Try again ${b && b.retry})`);
      f = await focusNow(page, sbx);
      check(f === 'box', `${of} it answers: the focus is on the box (${f})`);
      const ring = await page.evaluate((id) => { const x = document.getElementById(id); return `${x.matches(':focus-visible')} ${getComputedStyle(x).outlineStyle}`; }, sbx.box);
      check(/ none$/.test(ring), `${of} the box draws no focus ring, it is not a control (focus-visible, outline: ${ring})`);
      await page.keyboard.press('Tab');
      check(await page.evaluate((id) => document.getElementById(id).contains(document.activeElement), sbx.box), `${of} Tab goes on into the box`);
      const tab = await page.evaluate((id) => { const x = document.getElementById(id); return [x.getAttribute('tabindex'), x.hasAttribute('data-navfocus')].join(' '); }, sbx.box);
      check(tab === ' false', `${of} the box gives up its tabindex once left (${tab})`);
      await page.screenshot({ path: path.join(SHOTS, `spotify-answered-${width}.png`) });
    } catch (e) { check(false, `${of} Try again: ${String(e.message).split('\n')[0]}`); }
    check(!state.errors.length, `${of} no page errors (${state.errors.join('; ')})`);
    await context.close();
  }

  // Search's title over its source chips, beside Your library's title over its chips
  const searchHits = [{ kind: 'song', id: 'lib-1', track_id: 1, title: 'Journey Through Time', subtitle: 'Sefa', album: 'Journey', sources: ['library'] }];
  for (const [width, touch] of [[1280, false], [1024, false], [768, false], [700, false], [700, true], [640, false], [640, true], [1024, true], [360, true]]) {
    const at = `${width}px${touch ? ' touch' : ''}`; const phone = width < 600;
    const { page, context, state } = await fx.create(browser, width, { searchHits, ...(phone ? { mobile: true } : touch ? { touch: true } : {}) });
    const gap = (title, chips) => page.evaluate(([t, c]) => { const h = document.querySelector(t); const ch = document.querySelector(c); if (!h || !ch) return null; const s = getComputedStyle(h.parentElement); return { gap: Math.round(ch.getBoundingClientRect().top - h.parentElement.getBoundingClientRect().bottom), hidden: s.position === 'absolute', margin: getComputedStyle(ch.parentElement).marginTop, coarse: matchMedia('(pointer: coarse)').matches }; }, [title, chips]);
    await fx.go(page, '/library');
    const lib = await until(() => gap('#main > .page-head h2', '#main > .page-head + .chips > .chip'));
    await fx.go(page, '/search?q=journey');
    const srch = await until(() => gap('#main > .page-head.shead h2', '#scopechips > .chip'));
    if (phone) check(!!srch && srch.hidden && srch.margin === '-4px', `${at} phone: the title is hidden and the chips' margin is as before (${JSON.stringify(srch)})`);
    else check(!!lib && !!srch && Math.abs(srch.gap - lib.gap) <= 1 && srch.gap >= 10 && srch.coarse === touch, `${at} Search's title is as far over its chips as Your library's (search ${srch && srch.gap} px, library ${lib && lib.gap} px, coarse pointer ${srch && srch.coarse})`);
    await page.screenshot({ path: path.join(SHOTS, `search-head-${width}${touch ? '-touch' : ''}.png`), clip: { x: 0, y: 0, width, height: 260 } });
    check(!state.errors.length, `${at} search: no page errors (${state.errors.join('; ')})`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
