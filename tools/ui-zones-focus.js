// Play to popover (#zonepop), Home's Listening now (#h-listenwrap), and the bar's Leave (#alongleave):
// keyboard navigation, focus retention across redraws/moves, and error/retry recovery.
// Real UI in Chromium against fixtures (no node), at 1280, 1024, 768 and 360 px.
//   node tools/ui-zones-focus.js [repo] [screenshot directory]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const shots = path.resolve(process.argv[3] || '/tmp/zones-focus-shots');
fs.mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await sleep(40);
  }
};

const q = [{ uri: fx.SONG, title: 'Journey Through Time', artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 }];
const outputs = [
  { id: 'upnp:k', name: 'Living room', kind: 'upnp', caps: { hw_volume: 'percent' } },
  { id: 'upnp:l', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } },
];
const mkZone = (id, name, output, more = {}) => ({
  id, name, output, transport: 'stopped', now_playing: null, queue: [], queue_index: null,
  queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 0,
  volume: { percent: 40 }, ...more,
});
const Z1 = mkZone('z1', 'Living room', 'upnp:k', {
  transport: 'paused',
  now_playing: { item: q[0], index: 0, position_ms: 30000, duration_ms: 240000 },
  queue: q, queue_index: 0,
});
const Z2 = mkZone('z2', 'Kitchen', 'upnp:l');
const Z3 = mkZone('z3', 'Studio', 'upnp:s');
const K_ALICE = 'a'.repeat(52);
const K_BOB = 'b'.repeat(52);
const K_CAROL = 'c'.repeat(52);

(async () => {
  const browser = await chromium.launch();
  let fails = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log('ok  ', name); }
    catch (e) { fails++; console.log('FAIL', name, '-', e.message.split('\n')[0]); }
  };

  for (const w of [1280, 1024, 768]) {
    const label = `${w} px`;
    await check(`${label}: #zonepop keyboard open, arrow navigation, Move here fail/retry/success focus`, async () => {
      let transferCalls = 0;
      let allowTransfer = false;
      let releaseTransfer;
      let wsSend = null;
      const zones = [Z1, Z2];
      const { context, page, state } = await fx.create(browser, w, {
        zone: 'z1',
        fixtures: {
          '/zones': { body: zones },
          '/zones/z1': { body: Z1 },
          '/zones/z2': { body: Z2 },
          '/outputs': { body: outputs },
          '/zones/z1/queue': { body: q },
          '/zones/z2/queue': { body: [] },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSend = (msg) => ws.send(JSON.stringify(msg));
        ws.onMessage((m) => {
          let j; try { j = JSON.parse(m); } catch { return; }
          if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
        });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      await page.route('**/v1/zones/z1/transfer', async (r) => {
        transferCalls++;
        await new Promise((res) => { releaseTransfer = res; });
        if (!allowTransfer) {
          return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Speaker offline' }) });
        }
        const moved = { ...Z2, transport: 'paused', now_playing: Z1.now_playing, queue: q, queue_index: 0 };
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(moved) });
      });

      try {
        await fx.go(page, '/');
        await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Living room'));

        // Open #zonepop by keyboard
        await page.focus('#zonebtn');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#zonepop:not([hidden])');
        const initial = await page.evaluate(() => ({
          inPop: document.querySelector('#zonepop')?.contains(document.activeElement),
          zone: document.activeElement?.getAttribute('data-zone'),
        }));
        assert.ok(initial.inPop, 'opening by keyboard focuses inside #zonepop');
        assert.equal(initial.zone, 'z1', 'active zone focused first');
        assert.equal(await page.getAttribute('#zonepop', 'role'), 'dialog', '#zonepop role=dialog');
        assert.equal(await page.getAttribute('#zonepop', 'aria-label'), 'Play to', '#zonepop aria-label');
        assert.equal(await page.getAttribute('#zonebtn', 'aria-expanded'), 'true', 'aria-expanded true');

        // Arrow navigation (ArrowDown, ArrowUp, End, Home), Tab wrap, and ArrowLeft/Right isolation
        await page.keyboard.press('ArrowDown');
        const afterDown = await page.evaluate(() => document.activeElement?.getAttribute('data-zone') || document.activeElement?.getAttribute('data-move') || document.activeElement?.id);
        assert.ok(afterDown && afterDown !== 'z1', `ArrowDown moves focus (${afterDown})`);
        await page.keyboard.press('End');
        const afterEnd = await page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('data-zone'));
        assert.equal(afterEnd, 'zpvisible', `End moves focus to last item (${afterEnd})`);
        await page.keyboard.press('Tab');
        const afterTabWrap = await page.evaluate(() => ({
          inPop: document.querySelector('#zonepop')?.contains(document.activeElement),
          zone: document.activeElement?.getAttribute('data-zone'),
        }));
        assert.ok(afterTabWrap.inPop && afterTabWrap.zone === 'browser', `Tab wraps inside #zonepop (${JSON.stringify(afterTabWrap)})`);
        await page.keyboard.press('Shift+Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'zpvisible', 'Shift+Tab wraps back to last item in #zonepop');
        await page.keyboard.press('Home');
        const afterHome = await page.evaluate(() => document.activeElement?.getAttribute('data-zone'));
        assert.equal(afterHome, 'browser', `Home moves focus to first item (${afterHome})`);
        const controls = () => state.hits.filter((h) => h.m === 'POST' && /^\/zones\//.test(h.v)).length;
        const hitsBefore = controls();
        await page.keyboard.press('ArrowLeft');
        await sleep(60);
        assert.equal(controls(), hitsBefore, 'ArrowLeft in #zonepop does not skip track');

        // Move to [data-move="z2"] and press Enter while transfer fails + WS redraws meanwhile
        await page.focus('#zonepop [data-move="z2"]');
        await page.keyboard.press('Enter');
        await until(() => transferCalls === 1);
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'zonepop', 'focus stays in #zonepop while move is in flight');
        await page.keyboard.press('Space');
        await page.keyboard.press('ArrowLeft');
        await sleep(60);
        wsSend({ type: 'zone', seq: 1, state: { ...Z1, transport: 'playing' } });
        assert.ok(await until(() => page.evaluate(() => /playing/i.test(document.querySelector('#zonepop [data-zone="z1"] .state')?.textContent || ''))), 'the menu is drawn again while the move is in flight');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'zonepop', 'WS redraw while move is in flight keeps focus in #zonepop');
        releaseTransfer();
        await page.waitForSelector('#zonepop .pop-err');
        const errFocus = await page.evaluate(() => ({
          move: document.activeElement?.getAttribute('data-move'),
          inPop: document.querySelector('#zonepop')?.contains(document.activeElement),
          err: document.querySelector('#zonepop .pop-err')?.textContent,
        }));
        assert.match(errFocus.err || '', /Speaker offline/, 'error shown in #zonepop');
        assert.ok(errFocus.inPop && errFocus.move === 'z2', `focus returns to Move here retry button (${JSON.stringify(errFocus)})`);
        if (w === 1280) await page.screenshot({ path: path.join(shots, 'after-zonepop-err-1280.png') });

        assert.equal(controls(), hitsBefore, 'Space and the arrows during the move did not control the player');
        // Retry with Enter and succeed -> focus moves to newly active [data-zone="z2"]
        allowTransfer = true;
        await page.keyboard.press('Enter');
        await until(() => transferCalls === 2);
        releaseTransfer();
        await until(() => page.evaluate(() => document.querySelector('#zonepop [data-zone="z2"]')?.classList.contains('on')));
        const okFocus = await page.evaluate(() => ({
          zone: document.activeElement?.getAttribute('data-zone'),
          inPop: document.querySelector('#zonepop')?.contains(document.activeElement),
        }));
        assert.ok(okFocus.inPop && okFocus.zone === 'z2', `focus moves to moved zone z2 (${JSON.stringify(okFocus)})`);

        // Escape closes #zonepop and restores focus to #zonebtn
        await page.keyboard.press('Escape');
        await until(() => page.evaluate(() => document.querySelector('#zonepop').hidden));
        assert.equal(await page.getAttribute('#zonebtn', 'aria-expanded'), 'false', 'aria-expanded false on close');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'zonebtn', 'Escape returns focus to #zonebtn');

        // Deliberate user focus move via Tab while transfer is in flight is respected (tracker.acted=true)
        await page.focus('#zonebtn');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#zonepop:not([hidden])');
        await page.focus('#zonepop [data-move="z1"]');
        allowTransfer = false;
        // reset to z2 as active zone via route
        let backCalls = 0;
        await page.route('**/v1/zones/z2/transfer', async (r) => {
          backCalls++;
          await new Promise((res) => { releaseTransfer = res; });
          return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Busy' }) });
        });
        await page.keyboard.press('Enter');
        await until(() => page.evaluate(() => document.activeElement?.id === 'zonepop'));
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-zone')), 'browser', 'Tab during move lands on first zone');
        assert.ok(await until(() => backCalls === 1), 'the move back is on its way');
        releaseTransfer();
        await page.waitForSelector('#zonepop .pop-err');
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-zone')), 'browser', 'focus not stolen if user tabbed during transfer');
        await fx.cleanCopy(page);
        assert.deepEqual(state.errors, [], `no page errors: ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    });

    await check(`${label}: Listening now & Leave along keyboard focus, poll stability, error/retry, success`, async () => {
      let presence = [
        { key: 'owner', you: true, name: 'You' },
        { key: K_ALICE, name: 'Alice', you: false, mine: false, playing: true, title: 'Afterglow', artist: 'Wilkinson', zone: { id: 'z3', name: 'Studio' }, can_join: true },
        { key: K_BOB, name: 'Bob', you: false, mine: false, playing: true, title: 'Horizon', artist: 'Bicep', zone: { id: 'z4', name: 'Den' }, can_join: true },
      ];
      let presenceReads = 0;
      let joinCalls = 0;
      let joinMode = 'fail500';
      let leaveCalls = 0;
      let allowLeave = false;
      let leaveGate = null;
      let wsSend = null;
      const zones = [Z1, Z2];
      const GROUP = { ...Z1, id: 'group:upnp:k+alice', name: 'Studio + Living room', output: 'group:upnp:k+alice' };

      const { context, page, state } = await fx.create(browser, w, {
        zone: 'z1',
        fixtures: {
          '/zones': { body: zones },
          '/zones/z1': { body: Z1 },
          '/zones/z2': { body: Z2 },
          '/outputs': { body: outputs },
          '/me/presence': { body: { visible: 'hidden' } },
        },
      });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        wsSend = (msg) => ws.send(JSON.stringify(msg));
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      await page.route('**/v1/presence', (r) => { presenceReads++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presence) }); });
      await page.route('**/v1/presence/along', async (r) => {
        if (r.request().method() === 'POST') {
          joinCalls++;
          if (joinMode === 'fail500') return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Presence error' }) });
          presence = presence.map((p) => (p.key === K_ALICE ? { ...p, mine: true, your_zone: 'z1' } : p));
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(GROUP) });
        }
        leaveCalls++;
        if (leaveGate) await leaveGate;
        if (!allowLeave) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Could not leave' }) });
        presence = presence.map((p) => ({ ...p, mine: false }));
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Z1) });
      });

      const alongBtn = (name) => page.locator('#h-listening .list-row', { hasText: name }).locator('[data-alongjoin]');
      const activeAlongName = () => page.evaluate(() => {
        const a = document.activeElement;
        if (!a || !a.hasAttribute('data-alongjoin')) return '';
        return a.closest('.list-row')?.querySelector('.name')?.textContent || '';
      });
      try {
        await fx.go(page, '/');
        await alongBtn('Alice').waitFor();

        // Focus Alice's Listen along via keyboard (Shift+Tab/Tab ensures keyedLast=true) and trigger a
        // presence poll redraw with Carol inserted above Alice -> focus stays on Alice
        await alongBtn('Bob').focus();
        await page.keyboard.press('Shift+Tab');
        assert.match(await activeAlongName(), /^Alice\b/, 'focused Alice via Shift+Tab');
        const readsBefore = presenceReads;
        presence = [
          presence[0],
          { key: K_CAROL, name: 'Carol', you: false, mine: false, playing: true, title: 'Midnight', artist: 'M83', zone: { id: 'z5', name: 'Loft' }, can_join: true },
          ...presence.slice(1),
        ];
        wsSend({ type: 'zone', seq: 1, state: Z3 });
        await until(() => presenceReads > readsBefore && page.evaluate(() => /Carol/.test(document.querySelector('#h-listening')?.textContent || '')));
        assert.match(await activeAlongName(), /^Alice\b/, 'poll redraw keeps focus on Alice Listen along');

        // Unchanged presence poll skips rewriting #h-listening DOM nodes
        const readsSame = presenceReads;
        await page.evaluate(() => { const el = document.querySelector('#h-listening'); if (el) el._kept = 1; });
        wsSend({ type: 'snapshot', seq: 101, boot: 'fixture-boot', library_rev: 0, zones: [Z1, Z2, Z3] });
        assert.ok(await until(() => presenceReads > readsSame), 'presence read fired on snapshot');
        await page.evaluate(() => new Promise((r) => setTimeout(r, 150))); // (the read's answer is in the page by then)
        assert.equal(await page.evaluate(() => document.querySelector('#h-listening')?._kept), 1, 'unchanged presence poll keeps #h-listening DOM intact');

        // When the focused listener (Carol) disappears on poll redraw -> the heading, never someone else's button
        // (a press meant for Carol would join Alice, and stop what plays here)
        await page.keyboard.press('Shift+Tab');
        assert.match(await activeAlongName(), /^Carol\b/, 'focused Carol via Shift+Tab');
        const readsBeforeDrop = presenceReads;
        presence = presence.filter((p) => p.key !== K_CAROL);
        wsSend({ type: 'zone', seq: 2, state: mkZone('z4', 'Den', 'upnp:d') });
        await until(() => presenceReads > readsBeforeDrop && page.evaluate(() => !/Carol/.test(document.querySelector('#h-listening')?.textContent || '')));
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Listening now', 'poll redraw goes to the heading when Carol disappears');
        await page.keyboard.press('Enter');
        await sleep(100);
        assert.equal(joinCalls, 0, 'Enter there joins nobody');
        const readsHead = presenceReads;
        presence = presence.map((p) => (p.key === K_BOB ? { ...p, title: 'Glue' } : p));
        wsSend({ type: 'zone', seq: 3, state: mkZone('z6', 'Attic', 'upnp:t') });
        assert.ok(await until(() => presenceReads > readsHead && page.evaluate(() => /Glue/.test(document.querySelector('#h-listening')?.textContent || ''))), 'drawn once more');
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Listening now', 'the heading keeps the focus in the next redraw');
        await page.keyboard.press('Tab');
        assert.match(await activeAlongName(), /^Alice\b/, 'Tab goes on to Alice');

        // Focus Alice's Listen along and fail -> focus returns to Alice's button
        await page.keyboard.press('Enter');
        await until(() => joinCalls === 1);
        await until(() => alongBtn('Alice').evaluate((b) => !b.disabled && b.getAttribute('aria-busy') !== 'true').catch(() => false));
        const afterJoinErr = await activeAlongName();
        assert.match(afterJoinErr, /^Alice\b/, `focus returns to Alice Listen along on failure (${afterJoinErr})`);

        // Succeed -> focus moves to #alongleave in bar
        joinMode = 'ok';
        await page.keyboard.down('Enter');
        await until(() => joinCalls === 2);
        await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
        const afterJoinOk = await page.evaluate(() => document.activeElement?.id);
        assert.equal(afterJoinOk, 'alongleave', `focus moves to #alongleave after joining (${afterJoinOk})`);
        // (Enter still held from Listen along: it must not press Leave)
        await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await sleep(200); await page.keyboard.up('Enter');
        assert.equal(leaveCalls, 0, 'an Enter still held from Listen along does not leave');
        if (w === 1280) await page.screenshot({ path: path.join(shots, 'after-along-1280.png') });

        // Fail Leave via keyboard -> stays focusable with aria-busy/aria-disabled while in flight, keeps focus on #alongleave on failure
        let relLeave; leaveGate = new Promise((res) => { relLeave = res; });
        await page.keyboard.press('Enter');
        await until(() => leaveCalls === 1);
        const midLeave = await page.evaluate(() => {
          const b = document.querySelector('#alongleave');
          return b ? { active: document.activeElement?.id, dis: b.disabled, busy: b.getAttribute('aria-busy'), ariaDis: b.getAttribute('aria-disabled') } : null;
        });
        assert.equal(midLeave?.active, 'alongleave', `Leave keeps focus on #alongleave while in flight (${JSON.stringify(midLeave)})`);
        assert.ok(midLeave && !midLeave.dis && midLeave.busy === 'true' && midLeave.ariaDis === 'true', `Leave marks aria-busy/aria-disabled without disabling (${JSON.stringify(midLeave)})`);
        await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await sleep(120);
        assert.equal(leaveCalls, 1, 'held Enter on busy #alongleave sends no duplicate leave');
        relLeave(); leaveGate = null;
        await until(() => page.evaluate(() => { const b = document.querySelector('#alongleave'); return !!b && !b.disabled && b.getAttribute('aria-busy') !== 'true'; }));
        await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await sleep(200); await page.keyboard.up('Enter');
        assert.equal(leaveCalls, 1, 'Enter still held once Leave failed does not send it again');
        const afterLeaveErr = await page.evaluate(() => document.activeElement?.id);
        assert.equal(afterLeaveErr, 'alongleave', `focus returns to #alongleave on failure (${afterLeaveErr})`);

        // Succeed Leave via keyboard -> #along hides and focus moves to #zonebtn
        allowLeave = true;
        await page.keyboard.press('Enter');
        await until(() => leaveCalls === 2);
        await until(() => page.evaluate(() => document.querySelector('#along').hidden));
        const afterLeaveOk = await page.evaluate(() => document.activeElement?.id);
        assert.equal(afterLeaveOk, 'zonebtn', `focus moves to #zonebtn after leaving (${afterLeaveOk})`);

        // Mouse click on Listen along and Leave must NOT steal focus (Space must not re-fire)
        await alongBtn('Alice').click();
        assert.ok(await until(() => joinCalls === 3 && page.evaluate(() => !document.querySelector('#along').hidden)), 'joined by mouse');
        assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'alongleave', 'mouse click on Listen along does not move focus to #alongleave');
        await page.click('#alongleave');
        assert.ok(await until(() => leaveCalls === 3 && page.evaluate(() => document.querySelector('#along').hidden)), 'left by mouse');
        assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'zonebtn', 'mouse click on Leave does not move focus to #zonebtn');

        // Keyboard "Listen from" menu when active zone is browser, with a presence poll redraw while
        // the menu is open, then a slow join: focus stays on Joining… (no second join, no Space
        // playback toggle) and moves to #alongleave when settled
        let releaseJoin;
        let slowJoin = true;
        await page.route('**/v1/presence/along', async (r) => {
          if (r.request().method() === 'POST') {
            joinCalls++;
            const body = r.request().postDataJSON();
            if (slowJoin) {
              slowJoin = false;
              await new Promise((res) => { releaseJoin = res; });
              presence = presence.map((p) => (p.key === K_ALICE ? { ...p, mine: true, your_zone: 'z1' } : p));
              return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(GROUP) });
            }
            if (body && body.zone === 'z1') {
              return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Someone else is listening on Living room' }) });
            }
            presence = presence.map((p) => (p.key === K_ALICE ? { ...p, mine: true, your_zone: 'z2' } : p));
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...GROUP, id: 'group:upnp:k+alice+z2', name: 'Studio + Kitchen' }) });
          }
          leaveCalls++;
          presence = presence.map((p) => ({ ...p, mine: false }));
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Z1) });
        });
        await page.click('#zonebtn');
        await page.waitForSelector('#zonepop:not([hidden]) [data-zone="browser"]');
        await page.click('#zonepop [data-zone="browser"]');
        await until(() => page.evaluate(() => localStorage.getItem('pm.zone') === 'browser'));
        await page.focus(`[data-alongjoin][data-alongkey="${K_BOB}"]`);
        await page.keyboard.press('Shift+Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-alongkey')), K_ALICE, 'focused Alice via Shift+Tab on browser zone');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.popover.menu:not([hidden]) [data-mi]');
        const readsMenu = presenceReads;
        presence = [
          presence[0],
          { key: K_CAROL, name: 'Carol', you: false, mine: false, playing: true, title: 'Midnight', artist: 'M83', zone: { id: 'z5', name: 'Loft' }, can_join: true },
          ...presence.slice(1),
        ];
        wsSend({ type: 'zone', seq: 4, state: Z3 });
        await until(() => presenceReads > readsMenu && page.evaluate(() => /Carol/.test(document.querySelector('#h-listening')?.textContent || '')));
        await page.keyboard.press('Enter');
        await until(() => joinCalls === 4);
        const joiningFocus = await page.evaluate(() => ({
          key: document.activeElement?.getAttribute('data-alongkey'),
          busy: document.activeElement?.getAttribute('aria-busy'),
          ariaDisabled: document.activeElement?.getAttribute('aria-disabled'),
          disabled: document.activeElement?.disabled,
        }));
        assert.equal(joiningFocus.key, K_ALICE, `focus stays on Alice button while joining (${JSON.stringify(joiningFocus)})`);
        assert.equal(joiningFocus.busy, 'true', 'joining button has aria-busy=true');
        assert.equal(joiningFocus.ariaDisabled, 'true', 'joining button has aria-disabled=true');
        assert.equal(joiningFocus.disabled, false, 'joining button stays focusable (not disabled)');
        assert.equal(await page.evaluate((k) => document.querySelector(`[data-alongjoin][data-alongkey="${k}"]`)?.getAttribute('aria-disabled'), K_BOB), 'true', 'the others wait too, and say so');
        const hitsJoin = state.hits.length;
        await page.keyboard.press('Space');
        await page.keyboard.press('Enter');
        await sleep(60);
        assert.equal(joinCalls, 4, 'Enter/Space while joining does not send a second join');
        assert.equal(state.hits.length, hitsJoin, 'Space while joining does not toggle playback or re-send');
        // Joined, but who listens isn't read again yet: still "Joining…", and Enter opens no menu
        let releaseRead; const heldRead = new Promise((res) => { releaseRead = res; });
        const holdRead = async (r) => { if (r.request().method() === 'GET') await heldRead; return r.fallback(); };
        await page.route(/\/v1\/presence(\?|$)/, holdRead);
        releaseJoin();
        await until(() => page.evaluate(() => /Listening along with/.test(document.querySelector('#toast')?.textContent || '')));
        await page.keyboard.press('Enter');
        await sleep(60);
        const between = await page.evaluate((k) => ({ busy: document.querySelector(`[data-alongjoin][data-alongkey="${k}"]`)?.getAttribute('aria-busy'), menu: !!document.querySelector('.popover.menu:not([hidden]) [data-mi]') }), K_ALICE);
        assert.deepEqual([between.busy, between.menu, joinCalls], ['true', false, 4], `still joining until who listens is read (${JSON.stringify(between)})`);
        releaseRead();
        await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
        await page.unroute(/\/v1\/presence(\?|$)/, holdRead);
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'alongleave', 'focus moves to #alongleave after Listen from menu + slow join');

        // Leave back to z1, then hit a 409 ("Someone else is listening") -> Listen from menu opens
        // in keyboard focus -> picking Kitchen moves focus to #alongleave
        await page.keyboard.press('Enter');
        await until(() => leaveCalls === 4 && page.evaluate(() => document.querySelector('#along').hidden));
        assert.equal(await page.evaluate(() => localStorage.getItem('pm.zone')), 'z1', 'returned to z1 after leaving');
        await page.focus(`[data-alongjoin][data-alongkey="${K_BOB}"]`);
        await page.keyboard.press('Shift+Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-alongkey')), K_ALICE, 'focused Alice before 409');
        await page.keyboard.press('Enter');
        await until(() => joinCalls === 5);
        await page.waitForSelector('.popover.menu:not([hidden]) [data-mi]');
        assert.ok(await page.evaluate(() => document.querySelector('.popover.menu')?.contains(document.activeElement)), '409 Listen from menu opens in keyboard focus');
        await page.keyboard.press('Enter');
        await until(() => joinCalls === 6 && page.evaluate(() => !document.querySelector('#along').hidden));
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'alongleave', 'focus moves to #alongleave after 409 Listen from pick');

        await fx.cleanCopy(page);
        assert.deepEqual(state.errors, [], `no page errors: ${state.errors.join(' | ')}`);
      } finally { await context.close(); }
    });
  }

  // A long menu scrolls: the item with the focus is in sight. The button says which popup is open.
  await check('1280×420 with 16 zones: the focused item is always in sight; Sleep timer is said as a menu', async () => {
    const many = [Z1, ...Array.from({ length: 15 }, (_, i) => mkZone(`m${i}`, `Room ${i}`, `upnp:m${i}`, i === 12 ? { transport: 'paused', now_playing: Z1.now_playing, queue: q, queue_index: 0 } : {}))];
    const { context, page, state } = await fx.create(browser, 1280, { zone: 'm12', fixtures: { '/zones': { body: many }, '/outputs': { body: outputs }, '/me/presence': { body: { visible: 'hidden' } } } });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: many }));
    });
    const seen = () => page.evaluate(() => { const p = document.querySelector('#zonepop'); const a = document.activeElement; const b = a.getBoundingClientRect(); const c = p.getBoundingClientRect(); return { in: p.contains(a) && a !== p, ok: b.height > 20 && b.top >= c.top - 1 && b.bottom <= c.bottom + 1, scrolls: p.scrollHeight > p.clientHeight + 100, what: a.dataset.zone || a.dataset.move || a.id }; });
    try {
      await page.setViewportSize({ width: 1280, height: 420 });
      await fx.go(page, '/');
      assert.ok(await until(() => page.evaluate(() => document.querySelector('#zonename')?.textContent === 'Room 12')), 'zone shown');
      await page.focus('#zonebtn');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#zonepop:not([hidden])');
      const at = [await seen()];
      for (const k of ['ArrowDown', 'ArrowDown', 'Home', 'ArrowUp', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Home', ...Array(9).fill('Tab')]) { await page.keyboard.press(k); at.push({ k, ...(await seen()) }); }
      assert.ok(at[0].scrolls && at[0].what === 'm12', `the menu is longer than its box and opens at the zone in use (${JSON.stringify(at[0])})`);
      assert.deepEqual(at.filter((x) => !x.in || !x.ok), [], 'each focused item is in the menu and in sight');
      // (a click on the menu's own blank part gives it the focus: Space still plays)
      await page.evaluate(() => { document.querySelector('#zonepop').scrollTop = 0; });
      await page.click('#zonepop .pop-title');
      await page.keyboard.press('Space');
      assert.ok(await until(() => state.hits.some((h) => h.m === 'POST' && /^\/zones\/m12\//.test(h.v)), 3000), 'Space plays after a click on a blank part of the menu');
      await page.focus('#zpsleep');
      await page.keyboard.press('Enter');
      await page.locator('.popover.menu .pop-item').first().waitFor();
      assert.equal(await page.getAttribute('#zonebtn', 'aria-haspopup'), 'menu', 'while Sleep timer is open the button says menu');
      await page.keyboard.press('Escape');
      assert.ok(await until(async () => (await page.getAttribute('#zonebtn', 'aria-haspopup')) === 'dialog' && (await page.getAttribute('#zonebtn', 'aria-expanded')) === 'false'), 'and a closed dialog again after');
      assert.deepEqual(state.errors, [], 'no page errors');
    } finally { await context.close(); }
  });

  // Phone/narrow Now playing -> #zonepop via #npzone, and Leave fallback in phone mini player at 360 px
  await check('360 px: #npzone opens #zonepop into keyboard focus, Leave in mini player falls back to #toggle', async () => {
    const zones = [Z1, Z2];
    let presence = [
      { key: 'owner', you: true, name: 'You' },
      { key: K_ALICE, name: 'Alice', you: false, mine: true, your_zone: 'z1', playing: true, title: 'Afterglow', artist: 'Wilkinson', zone: { id: 'z3', name: 'Studio' }, can_join: true },
    ];
    const { context, page, state } = await fx.create(browser, 360, {
      mobile: true,
      zone: 'z1',
      fixtures: {
        '/zones': { body: zones }, '/zones/z1': { body: Z1 }, '/zones/z2': { body: Z2 },
        '/outputs': { body: outputs }, '/zones/z1/queue': { body: q },
        '/me/presence': { body: { visible: 'hidden' } },
      },
    });
    let send = null;
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      send = (m) => ws.send(JSON.stringify(m));
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
    });
    await page.route('**/v1/presence', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presence) }));
    await page.route('**/v1/presence/along', (r) => {
      presence = presence.map((p) => ({ ...p, mine: false }));
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Z1) });
    });
    try {
      await fx.go(page, '/');
      await until(() => page.evaluate(() => /Journey Through Time/.test(document.querySelector('#np .np-title')?.textContent || '')));
      await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
      // Alice stops by herself while the keyboard is on Leave: Now playing, not Play (Enter would start the music)
      await page.focus('#alongleave');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'alongleave', 'the keyboard is on Leave');
      const all = presence; presence = [all[0]];
      send({ type: 'zone', seq: 1, state: mkZone('z7', 'Hall', 'upnp:h') });
      assert.ok(await until(() => page.evaluate(() => document.querySelector('#along').hidden)), 'Leave goes when Alice stops');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'np', 'then the keyboard is on Now playing');
      presence = all;
      send({ type: 'zone', seq: 2, state: mkZone('z8', 'Porch', 'upnp:p') });
      assert.ok(await until(() => page.evaluate(() => !document.querySelector('#along').hidden)), 'Leave is back');

      await page.focus('#alongleave');
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => document.querySelector('#along').hidden));
      const phoneLeaveNext = await page.evaluate(() => document.activeElement?.id);
      assert.equal(phoneLeaveNext, 'toggle', `phone Leave falls back to #toggle (${phoneLeaveNext})`);

      await page.locator('#np .np-art').click();
      await until(() => page.isVisible('#npzone'));
      assert.equal(await page.getAttribute('#npzone', 'aria-haspopup'), 'dialog', '#npzone aria-haspopup=dialog');
      assert.equal(await page.getAttribute('#npzone', 'aria-controls'), 'zonepop', '#npzone aria-controls=zonepop');
      assert.equal(await page.getAttribute('#npzone', 'aria-expanded'), 'false', '#npzone aria-expanded=false before open');
      await page.focus('#npzone');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#zonepop:not([hidden])');
      assert.equal(await page.getAttribute('#npzone', 'aria-expanded'), 'true', '#npzone aria-expanded=true while open');
      assert.equal(await page.getAttribute('#zonebtn', 'aria-expanded'), 'false', '#zonebtn stays aria-expanded=false when opened from #npzone');
      await fx.cleanCopy(page);
      const inPop = await page.evaluate(() => document.querySelector('#zonepop')?.contains(document.activeElement));
      assert.ok(inPop, 'opening #zonepop from #npzone by keyboard moves focus into #zonepop');
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => document.querySelector('#zonepop').hidden));
      assert.equal(await page.getAttribute('#npzone', 'aria-expanded'), 'false', '#npzone aria-expanded=false after close');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'npzone', 'Escape returns focus to #npzone');
      await fx.cleanCopy(page);
      assert.deepEqual(state.errors, [], 'no page errors');
    } finally { await context.close(); }
  });

  // 15 s limit on the post-join GET /presence read: hung /presence stays "Joining…" before 15 s and clears at 15 s
  await check('1280: 15 s limit on post-join GET /presence clears Joining… and focuses Listening now', async () => {
    const zones = [Z1, Z2];
    const GROUP = { ...Z1, id: 'group:upnp:k+alice', name: 'Studio + Living room', output: 'group:upnp:k+alice' };
    let presence = [
      { key: 'owner', you: true, name: 'You' },
      { key: K_ALICE, name: 'Alice', you: false, mine: false, playing: true, title: 'Afterglow', artist: 'Wilkinson', zone: { id: 'z3', name: 'Studio' }, can_join: true },
    ];
    let hangPresence = false; let hung = 0; let send = null; let first = null;
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: 'z1',
      fixtures: {
        '/zones': { body: zones }, '/zones/z1': { body: Z1 }, '/zones/z2': { body: Z2 },
        '/outputs': { body: outputs }, '/zones/z1/queue': { body: q },
        '/me/presence': { body: { visible: 'hidden' } },
      },
    });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      send = (o) => ws.send(JSON.stringify(o));
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
    });
    await page.route('**/v1/presence', (r) => {
      if (hangPresence) { if (!hung++) first = r; return; } // (never answered, but for the first, below)
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presence) });
    });
    await page.route('**/v1/presence/along', (r) => {
      presence = presence.map((p) => (p.key === K_ALICE ? { ...p, mine: true, your_zone: 'z1' } : p));
      hangPresence = true;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(GROUP) });
    });
    await page.clock.install();
    try {
      await fx.go(page, '/');
      const btn = page.locator(`[data-alongjoin][data-alongkey="${K_ALICE}"]`);
      await btn.waitFor();
      await btn.focus();
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => /Listening along with/.test(document.querySelector('#toast')?.textContent || '')));
      // (a zone that comes meanwhile has the list read again. The join's own read is answered then, its answer
      // dropped for the newer one, and that newer read ends the wait no sooner)
      assert.ok(await until(() => hung >= 1), 'who listens is read after the join');
      send({ type: 'zone', seq: 1, state: mkZone('z7', 'Hall', 'upnp:h') });
      assert.ok(await until(() => hung >= 2), 'and read again when a zone comes');
      const got = page.waitForResponse('**/v1/presence');
      await first.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presence) });
      await (await got).finished();
      await page.evaluate(() => fetch('/app.css').then((x) => x.text())); // (a round trip: that answer has been read)
      assert.equal(await btn.getAttribute('aria-busy'), 'true', 'still Joining… with the older answer in');
      await page.clock.fastForward(10000);
      assert.equal(await btn.getAttribute('aria-busy'), 'true', 'still Joining… before 15 s when GET /presence hangs');
      await page.clock.fastForward(6000);
      assert.ok(await until(async () => (await page.evaluate((k) => document.querySelector(`[data-alongjoin][data-alongkey="${k}"]`)?.getAttribute('aria-busy'), K_ALICE)) === null), 'Joining… clears after 15 s');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Listening now', 'focus moves to Listening now heading when #along is not shown yet after 15 s');
      assert.deepEqual(state.errors, [], `no page errors: ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  });

  // Leave while an older GET /presence read is still in flight clears alongInFlight so a later fallback poll reads /presence immediately
  await check('1280: leaveAlong clears alongInFlight so fallback poll reads /presence immediately', async () => {
    const zones = [Z1, Z2];
    let presence = [
      { key: 'owner', you: true, hosting: true, name: 'You' },
      { key: K_ALICE, name: 'Alice', you: false, mine: true, your_zone: 'z1', playing: true, title: 'Afterglow', artist: 'Wilkinson', zone: { id: 'z3', name: 'Studio' }, can_join: true },
    ];
    let holdPresence = false;
    let holdLeave = false;
    let releaseLeave = null;
    let heldRoutes = [];
    let presenceHits = 0;
    let failZonesOnce = false;
    let caps = ['along'];
    let infoReads = 0;
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: 'z1',
      fixtures: {
        '/zones/z1': { body: Z1 }, '/zones/z2': { body: Z2 },
        '/outputs': { body: outputs }, '/zones/z1/queue': { body: q },
        '/me/presence': { body: { visible: 'hidden' } },
      },
    });
    // Close WS immediately without snapshot so link.boot stays null and HTTP fallback polling starts within ~2 s
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.close({ code: 1006, reason: 'down' }); });
    await page.route('**/v1/info', (r) => {
      infoReads++;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'Fixture node', offline: false, capabilities: caps, library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } }) });
    });
    await page.route('**/v1/zones', (r) => {
      if (failZonesOnce) { failZonesOnce = false; return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) }); }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(zones) });
    });
    await page.route('**/v1/presence', (r) => {
      presenceHits++;
      if (holdPresence) { heldRoutes.push(r); return; }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presence) });
    });
    await page.route('**/v1/presence/along', async (r) => {
      if (holdLeave) await new Promise((res) => { releaseLeave = res; });
      presence = presence.map((p) => ({ ...p, mine: false }));
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Z1) });
    });
    try {
      await fx.go(page, '/queue');
      await until(() => page.evaluate(() => !document.querySelector('#along').hidden));
      // Wait for HTTP fallback poll to start an in-flight GET /presence and hold it
      holdPresence = true;
      const beforeInFlight = presenceHits;
      assert.ok(await until(() => presenceHits > beforeInFlight, 8000), 'fallback poll started in-flight GET /presence');
      const staleReq = heldRoutes[0];
      holdLeave = true;
      await page.click('#alongleave');
      assert.ok(await until(() => typeof releaseLeave === 'function'), 'DELETE /presence/along in flight');
      // Refresh state.info with capabilities: [] while Leave is in flight so leaveAlong's trailing refreshAlong() returns early on !offers('along')
      caps = [];
      const infoBeforeOff = infoReads;
      failZonesOnce = true;
      assert.ok(await until(() => infoReads > infoBeforeOff, 6000), 'GET /info read capabilities=[] before Leave settled');
      await sleep(50);
      holdPresence = false;
      releaseLeave();
      await until(() => page.evaluate(() => document.querySelector('#along').hidden));
      // Restore capabilities: ['along'] via one failing /zones poll, then confirm the very next 2.5 s poll calls GET /presence
      caps = ['along'];
      const infoBeforeOn = infoReads;
      const hitsBeforeOn = presenceHits;
      failZonesOnce = true;
      assert.ok(await until(() => infoReads > infoBeforeOn, 6000), 'GET /info restored capabilities=[along]');
      assert.ok(await until(() => presenceHits > hitsBeforeOn, 6000), `next 2.5 s fallback poll started fresh GET /presence (${presenceHits} > ${hitsBeforeOn}) despite older read still held`);
      await staleReq.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presence) }).catch(() => {});
      assert.deepEqual(state.errors, [], `no page errors: ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  });

  // applyZoneSyncUi skips refreshQueue and Now playing redraws for This browser when !zoneChanged, and renderListening skips unchanged DOM rewrites
  await check('1280: This browser Now playing and unchanged Listening now keep DOM across syncs', async () => {
    let zones = [Z1, Z2];
    let presence = [
      { key: 'owner', you: true, name: 'You' },
      { key: K_ALICE, name: 'Alice', you: false, mine: false, playing: true, title: 'Afterglow', artist: 'Wilkinson', zone: { id: 'z3', name: 'Studio' }, can_join: true },
    ];
    let wsRef = null;
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: 'browser',
      fixtures: {
        '/zones': { body: zones }, '/zones/z1': { body: Z1 }, '/zones/z2': { body: Z2 },
        '/outputs': { body: outputs }, '/me/presence': { body: { visible: 'hidden' } },
      },
    });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      wsRef = ws;
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
    });
    await page.route('**/v1/presence', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(presence) }));
    try {
      await fx.go(page, '/');
      await page.waitForSelector('#h-listening [data-alongjoin]');
      await page.evaluate(() => { window.__listenSec = document.querySelector('#h-listening'); });
      const hitsBeforeSame = state.hits.filter((h) => h.v === '/presence' && h.m === 'GET').length;
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 1, boot: 'fixture-boot', library_rev: 0, zones }));
      await until(() => state.hits.filter((h) => h.v === '/presence' && h.m === 'GET').length > hitsBeforeSame);
      await sleep(100);
      assert.ok(await page.evaluate(() => document.querySelector('#h-listening') === window.__listenSec), 'unchanged presence keeps #h-listening DOM node');

      // When only zone.id changes (same rendered name/song), cached click handler still opens the Listen from picker dynamically
      presence = [
        presence[0],
        { ...presence[1], zone: { id: 'z4', name: 'Studio' } },
      ];
      const hitsBeforeZoneId = state.hits.filter((h) => h.v === '/presence' && h.m === 'GET').length;
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 2, boot: 'fixture-boot', library_rev: 0, zones }));
      await until(() => state.hits.filter((h) => h.v === '/presence' && h.m === 'GET').length > hitsBeforeZoneId);
      await sleep(100);
      assert.ok(await page.evaluate(() => document.querySelector('#h-listening') === window.__listenSec), 'zone.id-only change still keeps #h-listening DOM node');
      await page.click('#h-listening [data-alongjoin]');
      await page.waitForSelector('.popover.menu:not([hidden])');
      await page.keyboard.press('Escape');

      presence = [
        presence[0],
        { ...presence[1], title: 'New Song' },
      ];
      const hitsBeforeDiff = state.hits.filter((h) => h.v === '/presence' && h.m === 'GET').length;
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 3, boot: 'fixture-boot', library_rev: 0, zones }));
      await until(() => state.hits.filter((h) => h.v === '/presence' && h.m === 'GET').length > hitsBeforeDiff);
      assert.ok(await until(() => page.evaluate(() => /New Song/.test(document.querySelector('#h-listening')?.textContent || ''))), 'changed presence updates #h-listening');

      // Start playback in This browser and open Now playing; snapshot & wake must not rebuild #nowplaying DOM
      await fx.go(page, '/album/lib-7');
      await page.click('#iplay');
      await until(() => page.evaluate(() => /Journey Through Time/.test(document.querySelector('#np .np-title')?.textContent || '')));
      await page.locator('#np .np-art').click();
      await page.waitForSelector('#nowplaying:not([hidden]) #npclose');
      await page.evaluate(() => { window.__npTitle = document.querySelector('#nowplaying .np-titles h1'); });
      assert.ok(await page.evaluate(() => !!window.__npTitle), 'Now playing title element captured');
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 4, boot: 'fixture-boot', library_rev: 0, zones }));
      await sleep(150);
      assert.ok(await page.evaluate(() => document.querySelector('#nowplaying .np-titles h1') === window.__npTitle), 'This browser Now playing DOM node is preserved across snapshot');
      const zHitsBeforeWake = state.hits.filter((h) => h.v === '/zones' && h.m === 'GET').length;
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pageshow'));
      });
      assert.ok(await until(() => state.hits.filter((h) => h.v === '/zones' && h.m === 'GET').length > zHitsBeforeWake, 5000), 'wake triggered GET /zones');
      await sleep(150);
      assert.ok(await page.evaluate(() => document.querySelector('#nowplaying .np-titles h1') === window.__npTitle), 'This browser Now playing DOM node is preserved across wake');

      // Queue page on This browser still updates Move to… (#qtransfer) via queueShown() when node zones go away
      await page.click('#npclose');
      await fx.go(page, '/queue');
      await page.waitForSelector('#qtransfer');
      zones = [];
      wsRef.send(JSON.stringify({ type: 'snapshot', seq: 5, boot: 'fixture-boot', library_rev: 0, zones }));
      assert.ok(await until(() => page.evaluate(() => !document.querySelector('#qtransfer'))), 'This browser Queue updates #qtransfer when node zones go away');
      assert.deepEqual(state.errors, [], `no page errors: ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  });

  // The app's Zones page: Play on This phone's own card leaves the speaker in use, and the bar goes on naming it
  await check('390 app: Play on the This phone card leaves the bar on the speaker in use', async () => {
    const { context, page, state } = await fx.create(browser, 390, {
      mobile: true, touch: true, zone: 'z1',
      fixtures: { '/zones': { body: [Z1, Z2] }, '/zones/z1': { body: Z1 }, '/zones/z2': { body: Z2 }, '/outputs': { body: outputs }, '/zones/z1/queue': { body: q }, '/presence': { body: [] }, '/me/presence': { body: { visible: 'hidden' } } },
    });
    await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z1, Z2] })); });
    try {
      await fx.go(page, '/zones');
      await page.waitForSelector('[data-zcard="browser"] [data-zt="toggle"]');
      const name = () => page.evaluate(() => document.querySelector('#zonename').textContent);
      assert.ok(await until(async () => await name() === Z1.name), `the bar names ${Z1.name} (${await name()})`);
      await page.click('[data-zcard="browser"] [data-zt="toggle"]');
      await sleep(200);
      assert.equal(await name(), Z1.name, 'after Play on the This phone card');
      assert.deepEqual(state.errors, [], `no page errors: ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  });

  // Zones page keeps an actively dragged volume slider intact across WebSocket zone redraws and applies the redraw on release
  await check('1280 px: /zones keeps dragged volume slider across WebSocket zone redraw and applies redraw on release', async () => {
    let wsSend = null;
    const { context, page, state } = await fx.create(browser, 1280, {
      zone: 'z1',
      fixtures: { '/zones': { body: [Z1, Z2] }, '/zones/z1': { body: Z1 }, '/zones/z2': { body: Z2 }, '/outputs': { body: outputs }, '/zones/z1/queue': { body: q }, '/zones/z1/volume': { body: {} }, '/zones/z2/volume': { body: {} } },
    });
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      wsSend = (m) => ws.send(JSON.stringify(m));
      ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z1, Z2] }));
    });
    try {
      await fx.go(page, '/zones');
      const sliderSel = '[data-zcard="z1"] [data-zvol="z1"]';
      await page.waitForSelector(sliderSel);
      const box = await page.locator(sliderSel).boundingBox();
      await page.evaluate((sel) => { window.__dragSlider = document.querySelector(sel); }, sliderSel);
      await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.65, box.y + box.height / 2);
      assert.ok(await page.evaluate(() => !!window.__dragSlider?.dataset.dragging), 'slider has dataset.dragging during pointer drag');
      wsSend({ type: 'zone', seq: 1, state: { ...Z1, transport: 'playing' } });
      assert.ok(await until(() => page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Pause')), 'the zone event is in the page');
      await sleep(150);
      assert.equal(await page.evaluate(() => window.__dragSlider.isConnected && !!window.__dragSlider.dataset.dragging), true, 'slider stays connected while dragging during WS zone update');
      wsSend({ type: 'snapshot', seq: 2, boot: 'fixture-boot', library_rev: 0, zones: [{ ...Z1, transport: 'playing' }, Z2, Z3] });
      await sleep(150);
      assert.equal(await page.evaluate(() => window.__dragSlider.isConnected && !!window.__dragSlider.dataset.dragging), true, 'slider stays connected while dragging during WS snapshot');
      await page.mouse.up();
      assert.ok(await until(() => page.evaluate(() => document.querySelector('[data-zcard="z1"] [data-zt="toggle"]')?.title === 'Pause' && !!document.querySelector('[data-zcard="z3"]'))), 'deferred zone and snapshot redraws apply after slider release');
      // Let go with a redraw waiting, `change` 30 ms after pointerup (as a finger's can come): the level still goes to the speaker
      const vols = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/z1/volume').map((h) => h.body);
      const sent = vols().length;
      await page.evaluate((sel) => {
        const el = document.querySelector(sel); window.__dragSlider = el;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, pointerType: 'mouse', isPrimary: true }));
        el.value = '71'; el.dispatchEvent(new Event('input', { bubbles: true }));
      }, sliderSel);
      // (nothing but the snapshot asks for the redraw; the outputs it asks for are in, they set the sliders too)
      await fx.landed(page, /\/v1\/outputs$/, () => wsSend({ type: 'snapshot', seq: 3, boot: 'fixture-boot', library_rev: 0, zones: [{ ...Z1, transport: 'paused', error: 'waiting' }, Z2] }));
      assert.ok(await until(() => page.evaluate(() => /waiting/.test(document.querySelector('#np .np-sub')?.textContent || ''))), 'the event is in the page while the slider is held');
      await page.evaluate((sel) => new Promise((res) => {
        const at = () => document.querySelector(sel);
        at().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 7, pointerType: 'mouse', isPrimary: true }));
        setTimeout(() => { at().dispatchEvent(new Event('change', { bubbles: true })); res(); }, 30);
      }), sliderSel);
      assert.ok(await until(() => vols().slice(sent).some((b) => /71/.test(b))), `the level let go is the one sent (${vols().slice(sent).join()})`);
      assert.ok(await until(() => page.evaluate(() => !window.__dragSlider.isConnected && document.querySelector('[data-zcard="z1"] [data-zt="toggle"]')?.title === 'Play' && !document.querySelector('[data-zcard="z3"]'))), 'the waiting redraw comes after it');
      // Two sliders held at once and released 50 ms apart while a redraw waits (and a snapshot arrives mid-settle):
      // even if the first slider's change fires immediately, the second slider's change at +80 ms still sends
      const z1Vols = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/z1/volume').map((h) => h.body);
      const z2Vols = () => state.hits.filter((h) => h.m === 'POST' && h.v === '/zones/z2/volume').map((h) => h.body);
      // (the app waits 100 ms for a released slider's `change`: here as long as it takes, so a slow machine doesn't end the wait)
      await page.evaluate(() => { const st = window.setTimeout; window.__st = st; window.setTimeout = (f, ms, ...a) => st(f, ms === 100 ? 20000 : ms, ...a); });
      const sent1 = z1Vols().length;
      const sent2 = z2Vols().length;
      const s1Sel = '[data-zcard="z1"] [data-zvol="z1"]';
      const s2Sel = '[data-zcard="z2"] [data-zvol="z2"]';
      await page.evaluate(([a, b]) => {
        const s1 = document.querySelector(a); const s2 = document.querySelector(b);
        window.__z2Slider = s2;
        s1.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 11, pointerType: 'touch', isPrimary: true }));
        s2.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 12, pointerType: 'touch', isPrimary: true }));
        s1.value = '55'; s1.dispatchEvent(new Event('input', { bubbles: true }));
        s2.value = '63'; s2.dispatchEvent(new Event('input', { bubbles: true }));
      }, [s1Sel, s2Sel]);
      await fx.landed(page, /\/v1\/outputs$/, () => wsSend({ type: 'snapshot', seq: 4, boot: 'fixture-boot', library_rev: 0, zones: [{ ...Z1, transport: 'playing' }, Z2, Z3] }));
      await until(() => page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Pause'));
      // Immediate change on s1 while s2 is still settling must keep s2 intact across WS snapshot and allow s2's change
      await page.evaluate(([a, b]) => {
        const s1 = document.querySelector(a); const s2 = document.querySelector(b);
        s1.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 11, pointerType: 'touch', isPrimary: true }));
        return new Promise((res) => setTimeout(() => {
          s2.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 12, pointerType: 'touch', isPrimary: true }));
          s1.value = '55';
          s1.dispatchEvent(new Event('change', { bubbles: true }));
          setTimeout(res, 15);
        }, 25));
      }, [s1Sel, s2Sel]);
      assert.equal(await page.evaluate((b) => {
        const el = document.querySelector(b);
        return !!el && el === window.__z2Slider && el.dataset.settling === '1';
      }, s2Sel), true, 's1 change while s2 is settling does not tear down s2');
      // A live WS zone snapshot arriving while s2 is settling must also defer instead of tearing down s2 before change
      wsSend({ type: 'snapshot', seq: 5, boot: 'fixture-boot', library_rev: 0, zones: [{ ...Z1, transport: 'paused' }, Z2, Z3] });
      const endWait = Date.now() + 3000;
      while (Date.now() < endWait) {
        if (await page.evaluate(() => document.querySelector('#toggle')?.getAttribute('aria-label') === 'Play')) break;
        await sleep(5);
      }
      assert.equal(await page.evaluate((b) => {
        const live2 = document.querySelector(b);
        if (!live2 || live2 !== window.__z2Slider) return false;
        live2.value = '63';
        live2.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, s2Sel), true, 's2 slider still connected after mid-settle WS snapshot');
      assert.ok(await until(() => z1Vols().slice(sent1).some((b) => /55/.test(b)), 3000), `two sliders released within 100 ms: first slider change sends (${z1Vols().slice(sent1).join()})`);
      assert.ok(await until(() => z2Vols().slice(sent2).some((b) => /63/.test(b)), 3000), `two sliders released within 100 ms: second slider change still sends (${z2Vols().slice(sent2).join()})`);
      assert.ok(await until(() => page.evaluate(() => !!document.querySelector('[data-zcard="z3"]'))), 'deferred snapshot redraw applies after both sliders settle');
      await page.evaluate(() => { window.setTimeout = window.__st; });
      assert.deepEqual(state.errors, [], `no page errors: ${state.errors.join(' | ')}`);
    } finally { await context.close(); }
  });

  await browser.close();
  console.log(fails ? `${fails} FAIL` : 'all ok');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
