// Phone dialog actions fit inside their sheet and have at least 44 px touch targets; so do the
// items of a row's ⋯ sheet and the rows of the collection picker. The picker, Edit song info and Add a
// WebDAV share open on a phone with no keyboard (their heading has the first focus).
// node tools/ui-phone-dialog-actions.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-dialog-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0, failed = 0;
const check = (ok, label) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); ok ? passed++ : failed++; };
const fixtures = { '/library/tracks/1/edit': { body: { file: { title: fx.track.title, artist: 'Sefa', album: 'Journey' }, edit: {} } } };
const writes = (state) => state.hits.filter((h) => h.v === '/library/tracks/1/edit' && h.m !== 'GET');
const closed = (page) => page.locator('dialog[open]').waitFor({ state: 'detached' });

async function openTags(page) {
  await page.locator('.track [data-act="more"]').first().tap();
  await page.locator('.popover.menu .pop-item').filter({ hasText: 'Edit song info' }).tap();
  await page.locator('dialog[open] [data-save]').waitFor();
}

async function tapEdge(page, selector) {
  const button = page.locator(selector);
  await button.scrollIntoViewIfNeeded();
  const b = await button.boundingBox();
  await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height - 2);
}

async function measure(page, label) {
  const m = await page.locator('dialog[open]').evaluate((dialog) => {
    const footer = dialog.querySelector('.dialog-actions').getBoundingClientRect();
    const buttons = [...dialog.querySelectorAll('.dialog-actions .btn')];
    const boxes = buttons.map((b) => b.getBoundingClientRect());
    return {
      sizes: boxes.map((b) => `${b.width.toFixed(1)}×${b.height.toFixed(1)}`).join(', '),
      targets: boxes.length > 0 && boxes.every((b) => b.width >= 44 && b.height >= 44),
      contained: boxes.every((b) => b.left >= footer.left - 0.5 && b.right <= footer.right + 0.5 && b.top >= 0 && b.bottom <= innerHeight),
      separate: boxes.every((a, i) => boxes.slice(i + 1).every((b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top)),
      reachable: buttons.every((button, i) => {
        const b = boxes[i];
        return [b.left + 2, b.right - 2].every((x) => button.contains(document.elementFromPoint(x, b.y + b.height / 2)));
      }),
      overflow: document.documentElement.scrollWidth > innerWidth || dialog.scrollWidth > dialog.clientWidth,
    };
  });
  check(m.targets, `${label}: targets at least 44 px (${m.sizes})`);
  check(m.contained && m.separate && m.reachable, `${label}: every action fits, without clipping, overlap or blocked edges`);
  check(!m.overflow, `${label}: no horizontal overflow`);
}

// A stack of flush rows (a menu sheet's items, the collection picker's rows): each is at least
// 44 px tall, and nothing (such as a neighbour's tap reach) covers its top or bottom edge. Each row
// is scrolled into its own list first (on a short screen the sheet scrolls).
async function measureRows(page, selector, label) {
  await page.locator(selector).first().waitFor();
  const m = await page.evaluate((selector) => {
    const rows = [...document.querySelectorAll(selector)].filter((r) => r.offsetParent);
    const out = rows.map((r) => {
      r.scrollIntoView({ block: 'nearest' });
      const b = r.getBoundingClientRect();
      return { h: b.height, hit: [b.top + 1, b.bottom - 1].every((y) => r.contains(document.elementFromPoint(b.left + b.width / 2, y))) };
    });
    return {
      sizes: out.map((o) => o.h.toFixed(1)).join(', '),
      tall: out.length > 0 && out.every((o) => o.h >= 44),
      hit: out.length > 0 && out.every((o) => o.hit),
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  }, selector);
  check(m.tall, `${label}: every row at least 44 px tall (${m.sizes})`);
  check(m.hit, `${label}: each row's top and bottom edge are its own`);
  check(!m.overflow, `${label}: no horizontal overflow`);
}

// Every element the focus goes to from now on (an id, else data-k, else the tag name; a text
// field is marked `field:`)
const watchFocus = (page) => page.evaluate(() => {
  window.focusSeen = [];
  if (!window.focusWatched) document.addEventListener('focusin', (e) => window.focusSeen.push((e.target.matches('input, textarea') ? 'field:' : '') + (e.target.id || e.target.dataset.k || e.target.tagName)), true);
  window.focusWatched = true;
});
// On a phone a dialog with text fields (the collection picker, Edit song info, Add a WebDAV share)
// gives its heading the first focus, so neither a keyboard comes up over it nor the Android app
// shows a field focused with no keyboard.
async function headingFirst(page, label, field) {
  const f = await page.evaluate(() => ({ seen: window.focusSeen.join(' '), now: document.activeElement.matches('dialog[open] h2[tabindex="-1"]') }));
  check(f.now && !/\bfield:/.test(f.seen), `${label}: the heading has the first focus, no field (${field}) ever had it (${f.seen})`);
}
async function pickerFirstFocus(page, at) {
  await headingFirst(page, `${at} collection picker`, 'ppq');
  await page.locator('dialog[open] #ppq').tap();
  await page.keyboard.type('Road');
  const after = await page.evaluate(() => ({ field: document.activeElement.id === 'ppq', row: document.querySelector('dialog[open] [data-ppnew]').textContent }));
  check(after.field && /Road/.test(after.row), `${at} collection picker: a tap on the field focuses it and filters (${after.row.trim()})`);
  await page.locator('dialog[open] #ppq').fill('');
}

// Add music › Add a folder or network share › A WebDAV share: the heading first on a phone, a
// tap on Folder address types there, Cancel adds nothing.
async function openWebdav(page, at) {
  const tap = async (sel, text) => { await page.locator(sel).filter({ hasText: text }).tap(); };
  await page.locator('#libadd').tap();
  await tap('dialog[open] .choice', 'Add a folder or network share');
  await watchFocus(page);
  await tap('dialog[open] .choice', 'A WebDAV share');
  await page.locator('dialog[open] #wdurl').waitFor();
  await headingFirst(page, `${at} Add a WebDAV share`, 'wdurl');
  await measure(page, `${at} Add a WebDAV share`);
  await page.screenshot({ path: path.join(SHOTS, `webdav-${at}.png`) });
  await page.locator('dialog[open] #wdurl').tap();
  await page.keyboard.type('https://nas.test/dav/');
  check(await page.evaluate(() => document.activeElement.id === 'wdurl' && document.activeElement.value === 'https://nas.test/dav/'), `${at} Add a WebDAV share: a tap on Folder address focuses it and types there`);
  await page.locator('dialog[open] [data-wdclose]').tap();
  await closed(page);
}

// Keys pressed on a phone dialog's focused heading stay in the dialog, and a character goes to its
// first field (Edit song info and Add a WebDAV share, in a 500 px keyboard window).
async function auditFieldDialogKeys(browser) {
  const { page, context, state } = await fx.create(browser, 500, { fixtures });
  try {
    await fx.go(page, '/tracks');
    await page.evaluate(() => { window.reached = []; document.addEventListener('keydown', (e) => { if (e.target.matches('dialog h2')) window.reached.push(e.key); }); });
    await page.locator('.track [data-act="more"]').first().click();
    await page.locator('.popover.menu .pop-item').filter({ hasText: 'Edit song info' }).click();
    await page.locator('dialog[open] [data-save]').waitFor();
    check(await page.evaluate(() => document.activeElement.matches('dialog[open] h2')), '500 px keyboard window: Edit song info opens on its heading');
    const before = state.hits.length;
    // (Space, like any character, moves into Title: it types a space there, as in the picker)
    for (const key of ['ArrowRight', 'ArrowLeft', 'n', 'Space', '?']) { await page.locator('dialog[open] h2').focus(); await page.keyboard.press(key); }
    const t = await page.evaluate(() => ({ reached: window.reached.join(' '), title: document.querySelector('dialog[open] [data-k="title"]').value, focus: document.activeElement.dataset.k, np: !document.querySelector('#nowplaying').hidden, dialogs: document.querySelectorAll('dialog[open]').length }));
    check(!t.reached && !t.np && t.dialogs === 1 && state.hits.length === before, `500 px keyboard window: the arrows, N, Space and ? on the Edit song info heading reach no shortcut (${t.reached || 'none'})`);
    check(t.title === 'n ?' && t.focus === 'title', `500 px keyboard window: characters typed on the Edit song info heading go to Title (“${t.title}”)`);
    await page.locator('dialog[open] h2').focus();
    await page.keyboard.press('Escape');
    await closed(page);
    check(!writes(state).length, '500 px keyboard window: Escape closes Edit song info and changes nothing');
    await fx.go(page, '/library');
    await page.locator('#libadd').click();
    await page.locator('dialog[open] .choice').filter({ hasText: 'Add a folder or network share' }).click();
    await page.locator('dialog[open] .choice').filter({ hasText: 'A WebDAV share' }).click();
    await page.locator('dialog[open] #wdurl').waitFor();
    check(await page.evaluate(() => document.activeElement.matches('dialog[open] h2')), '500 px keyboard window: Add a WebDAV share opens on its heading');
    await page.keyboard.type('h');
    check(await page.evaluate(() => document.activeElement.id === 'wdurl' && document.activeElement.value === 'h'), '500 px keyboard window: a letter typed on the WebDAV heading goes to Folder address');
    await page.locator('dialog[open] #wdurl').fill('');
    await page.locator('dialog[open] h2').focus();
    // (copied with the keyboard from a scratch field in the dialog: the fixture's http page has no
    // navigator.clipboard)
    await page.locator('dialog[open]').evaluate((d) => { const t = document.createElement('textarea'); t.id = 'scratch'; t.value = 'https://nas.test/dav/'; d.append(t); t.select(); });
    await page.keyboard.press('ControlOrMeta+C');
    await page.locator('dialog[open] #scratch').evaluate((t) => t.remove());
    await page.locator('dialog[open] h2').focus();
    await page.keyboard.press('ControlOrMeta+V');
    check(await page.evaluate(() => document.activeElement.id === 'wdurl' && document.activeElement.value === 'https://nas.test/dav/'), '500 px keyboard window: an address pasted on the WebDAV heading goes to Folder address');
    await page.locator('dialog[open] h2').focus();
    await page.keyboard.press('Escape');
    await closed(page);
    check(!state.hits.some((h) => h.v === '/library/webdav'), '500 px keyboard window: Escape closes Add a WebDAV share and adds nothing');
  } finally { await context.close(); }
}

// A narrow window used with a keyboard has the phone layout too. Keys pressed on the picker's
// heading stay in the dialog (no play/pause, next, Now playing or a second dialog behind it), a
// character typed there goes to the field, and Escape still closes the picker.
async function auditPickerKeys(browser) {
  const { page, context, state } = await fx.create(browser, 500);
  try {
    await fx.go(page, '/tracks');
    check(await page.evaluate(() => document.documentElement.dataset.shell === 'phone'), '500 px keyboard window: phone layout');
    await page.evaluate(() => { window.reached = []; document.addEventListener('keydown', (e) => { if (e.target.matches('dialog h2')) window.reached.push(e.key); }); });
    await page.locator('.track [data-act="more"]').first().click();
    await page.locator('.popover.menu .pop-item').filter({ hasText: /^Add to (playlist|collection)/ }).click();
    await page.locator('dialog[open] #pplist .list-row').first().waitFor();
    check(await page.evaluate(() => document.activeElement.matches('dialog[open] h2')), '500 px keyboard window: the picker opens on its heading');
    const before = state.hits.length;
    await page.evaluate(() => { window.reached = []; });
    for (const key of ['Space', 'ArrowRight', 'ArrowLeft']) { await page.locator('dialog[open] h2').focus(); await page.keyboard.press(key); }
    const k = await page.evaluate(() => ({ reached: window.reached.join(' '), np: !document.querySelector('#nowplaying').hidden }));
    check(!k.reached && !k.np && state.hits.length === before, `500 px keyboard window: Space and the arrows on the heading reach no shortcut (${k.reached || 'none'})`);
    await page.locator('dialog[open] #ppq').fill('');
    await page.locator('dialog[open] h2').focus();
    await page.keyboard.type('n?');
    const t = await page.evaluate(() => ({ reached: window.reached.join(' '), field: document.querySelector('dialog[open] #ppq').value, focus: document.activeElement.id, np: !document.querySelector('#nowplaying').hidden, dialogs: document.querySelectorAll('dialog[open]').length, row: document.querySelector('dialog[open] [data-ppnew]').textContent.trim() }));
    check(t.field === 'n?' && t.focus === 'ppq' && /n\?/.test(t.row), `500 px keyboard window: typing on the heading types into the field (“${t.field}”, ${t.row})`);
    check(!t.np && t.dialogs === 1 && !t.reached, `500 px keyboard window: N and ? open nothing behind the picker (reached: ${t.reached || 'none'})`);
    await page.locator('dialog[open] h2').focus();
    await page.keyboard.press('Escape');
    await closed(page);
    check(!state.hits.some((h) => h.v.startsWith('/playlists') && h.m !== 'GET'), '500 px keyboard window: Escape on the heading closes the picker and changes nothing');
  } finally { await context.close(); }
}

// Read geometry as it is. In particular, no locator action may scroll the target
// between a resize/reflow and this measurement (that would conceal a clipped focus).
const focusedAction = (page) => page.locator('dialog[open]').evaluate((dialog) => {
  const action = document.activeElement, b = action.getBoundingClientRect(), d = dialog.getBoundingClientRect();
  const scale = d.height / dialog.offsetHeight;
  const top = Math.max(0, d.top + dialog.clientTop * scale), bottom = Math.min(innerHeight, d.bottom - dialog.clientTop * scale);
  return {
    action: ['save', 'close', 'undo'].find((key) => action.hasAttribute(`data-${key}`)),
    visible: b.top >= Math.max(0, top) && b.bottom <= Math.min(innerHeight, bottom)
      && b.left >= d.left && b.right <= d.right,
    outline: b.top - 4 * scale >= top && b.bottom + 4 * scale <= bottom,
    hit: action.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)),
    scroll: dialog.scrollTop, mainScroll: document.querySelector('#main').scrollTop,
    overflow: document.documentElement.scrollWidth > innerWidth || dialog.scrollWidth > dialog.clientWidth,
    rect: `${b.top.toFixed(1)}–${b.bottom.toFixed(1)} in ${top.toFixed(1)}–${bottom.toFixed(1)}`,
  };
});
const settle = (page) => page.waitForTimeout(200);
async function focusAction(page, action) {
  // Start at Title (on a phone the dialog opens on its heading, and Tab goes from there to
  // Title) and use the actual keyboard tab order.
  if (await page.evaluate(() => document.activeElement.matches('dialog[open] h2'))) await page.keyboard.press('Tab');
  for (let i = 0; i < { undo: 4, close: 5, save: 6 }[action]; i++) await page.keyboard.press('Tab');
  check((await focusedAction(page)).action === action, `Tab reaches ${action}`);
}
function visibleFocus(m, action, label) {
  check(m.action === action && m.visible && m.hit, `${label}: ${action} keeps visible, hit-testable focus (${m.rect})`);
  check(!m.overflow, `${label}: no horizontal overflow`);
}
async function auditFocusedReflow(browser) {
  for (const android of [false, true]) {
    const { page, context, state } = await fx.create(browser, 412, { mobile: true, fixtures });
    try {
      await context.addInitScript((android) => {
        localStorage.setItem('pm.theme', android ? 'dark' : 'light');
        if (android) window.pmDesktop = { platform: 'android', version: 'fixture' };
      }, android);
      await fx.go(page, '/tracks');
      const mode = android ? 'android' : 'browser';
      for (const [from, to] of [
        [[412, 480], [360, 480]], [[599, 480], [412, 480]],
        [[360, 900], [360, 480]], [[360, 900], [412, 480]],
        [[600, 480], [599, 480]], [[360, 480], [320, 480]],
      ]) {
        const label = `${mode} ${from.join('×')} → ${to.join('×')}`;
        await page.setViewportSize({ width: from[0], height: from[1] });
        await openTags(page); await page.locator('dialog [data-k="title"]').fill(label);
        await focusAction(page, 'save');
        const before = await focusedAction(page);
        visibleFocus(before, 'save', label + ' before');
        await page.setViewportSize({ width: to[0], height: to[1] }); await settle(page);
        const after = await focusedAction(page);
        visibleFocus(after, 'save', label + ' after');
        check(after.mainScroll === before.mainScroll, `${label}: the page behind the dialog stays put`);
        await page.screenshot({ path: path.join(SHOTS, `focus-${mode}-${from.join('x')}-to-${to.join('x')}.png`) });
        const previous = writes(state).length;
        await page.keyboard.press('Enter'); await closed(page);
        check(writes(state).length === previous + 1 && JSON.parse(writes(state).at(-1).body).title === label, `${label}: Enter saves once`);
      }
      for (const action of ['save', 'close', 'undo']) {
        await page.setViewportSize({ width: 412, height: 480 }); await openTags(page);
        await focusAction(page, action);
        await page.setViewportSize({ width: 360, height: 480 }); await settle(page);
        visibleFocus(await focusedAction(page), action, `${mode} ${action} after resize`);
        for (const font of ['18.2px', '28px']) {
          await page.evaluate((font) => document.documentElement.style.setProperty('--fs-md', font), font);
          await settle(page);
          visibleFocus(await focusedAction(page), action, `${mode} ${action} after text ${font}`);
        }
        // A person can scroll back to the fields without an unrelated redraw snapping back.
        const manual = await page.locator('dialog').evaluate((d) => { d.scrollTop = 0; d.querySelector('h2').dataset.audit = 'unrelated'; return d.scrollTop; });
        await settle(page);
        check((await focusedAction(page)).scroll === manual, `${mode} ${action}: unrelated updates preserve manual scrolling`);
        // Move focus out of the footer, then reflow: the observer must leave the field alone.
        for (let i = 0; i < { undo: 4, close: 5, save: 6 }[action]; i++) await page.keyboard.press('Shift+Tab');
        await page.evaluate(() => document.documentElement.style.removeProperty('--fs-md')); await settle(page);
        check(await page.locator('dialog [data-k="title"]').evaluate((e) => e === document.activeElement), `${mode}: text input keeps focus after reflow`);
        const previous = writes(state).length;
        await page.keyboard.press('Escape'); await closed(page);
        check(writes(state).length === previous, `${mode}: Escape after reflow changes no tags`);
      }
      // Closing with a pending resize must not act on a stale button or steal focus.
      await openTags(page); await focusAction(page, 'save');
      await page.evaluate(() => { dispatchEvent(new Event('resize')); document.querySelector('dialog [data-close]').click(); });
      await closed(page); await settle(page);

      // Pause the real opening animation so this edge cannot pass just because a slow
      // runner has already finished animating. Measure both during and after its scale.
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const pause = await page.addStyleTag({ content: '.dialog[open] { animation-play-state: paused; }' });
      await page.setViewportSize({ width: 412, height: 480 }); await openTags(page);
      await focusAction(page, 'save');
      check(await page.locator('dialog').evaluate((d) => getComputedStyle(d).transform !== 'none'), `${mode}: opening animation is active`);
      await page.setViewportSize({ width: 360, height: 480 }); await settle(page);
      const during = await focusedAction(page);
      check(during.action === 'save' && during.visible && during.outline && during.hit, `${mode}: resize during opening keeps the entire focused Save and its outline visible`);
      await page.locator('dialog').evaluate((d) => d.getAnimations().forEach((a) => a.finish())); await settle(page);
      const after = await focusedAction(page);
      check(after.action === 'save' && after.visible && after.outline && after.hit, `${mode}: Save and its focus outline stay visible when the opening animation ends`);
      await page.screenshot({ path: path.join(SHOTS, `focus-${mode}-after-opening.png`) });
      await page.keyboard.press('Escape'); await closed(page); await pause.evaluate((e) => e.remove());
      check(!state.errors.length, `${mode}: repeated reflows and close have no page errors (${state.errors.join('; ')})`);
    } finally { await context.close(); }
  }
}

// Connect your homeserver (listener) and A folder on Google Drive (owner): footer actions use
// .dialog-actions (>= 44 px on phone), Open in Pubky Ring / Try again are >= 44 px on phone, and
// keyboard retries on Try again keep focus inside the dialog instead of dropping to document.body.
async function auditHomeserverAndDrive(browser) {
  const ALICE = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
  let hsCalls = 0; let pollState = 'pending';
  const hs = await fx.create(browser, 360, {
    mobile: true,
    fixtures: {
      '/me': { body: { role: 'listener', key: ALICE, zones: null } },
      '/favourites': { body: { uris: [], tracks: [], albums: [], artists: [], other: [], homeserver: { connected: false } } },
    },
  });
  try {
    await hs.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await hs.page.setViewportSize({ width: 360, height: 640 });
    await hs.page.route('**/v1/me/homeserver/connect', async (r) => {
      hsCalls++;
      if (hsCalls <= 2) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Pubky Ring unavailable' }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'hs1', url: 'pubkyring://auth?id=1', qr_svg: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>' }) });
    });
    await hs.page.route('**/v1/me/homeserver/connect/poll?*', (r) => {
      if (pollState === 'failed') { pollState = 'expired'; return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'the relay took too long' }) }); } // (said once, as the node does)
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: pollState, reason: pollState === 'denied' ? 'Denied in Pubky Ring' : undefined }) });
    });

    await fx.go(hs.page, '/favourites');
    await hs.page.locator('[data-hsconnect]').tap();
    await hs.page.locator('dialog[open] h2').waitFor();
    const hsHeadFirst = await hs.page.evaluate(() => ({
      h2Focused: document.activeElement?.matches('dialog[open] h2[tabindex="-1"]'),
      h2Top: document.querySelector('dialog[open] h2').getBoundingClientRect().top,
    }));
    check(hsHeadFirst.h2Focused && hsHeadFirst.h2Top >= 0, `360-android Connect homeserver: opens with h2[tabindex=-1] focused and in view (${JSON.stringify(hsHeadFirst)})`);
    await hs.page.locator('dialog[open] [data-hsagain]').waitFor();
    await measure(hs.page, '360-android Connect homeserver (error)');
    const errAgainH = await hs.page.locator('dialog[open] [data-hsagain]').evaluate((b) => b.getBoundingClientRect().height);
    check(errAgainH >= 44, `360-android Connect homeserver (error): Try again >= 44 px (${errAgainH.toFixed(1)})`);

    // Keyboard retry fails again (held Enter fires only once) -> old button is replaced and focus moves to the new Try again
    const oldAgain = await hs.page.locator('dialog[open] [data-hsagain]').evaluateHandle((b) => b);
    await hs.page.locator('dialog[open] [data-hsagain]').focus();
    const callsBeforeHold = hsCalls;
    await hs.page.keyboard.down('Enter');
    for (let k = 0; k < 4; k++) { await hs.page.keyboard.down('Enter'); await hs.page.waitForTimeout(40); }
    await hs.page.keyboard.up('Enter');
    await hs.page.waitForFunction((b) => !b.isConnected, oldAgain, { timeout: 3000 });
    await hs.page.waitForTimeout(150);
    check(hsCalls === callsBeforeHold + 1 && await hs.page.evaluate(() => document.activeElement?.matches('dialog[open] [data-hsagain]')), `360-android Connect homeserver: held Enter on Try again sends once and keeps focus on new Try again (${hsCalls - callsBeforeHold})`);

    // Focus moved to Not now while Try again runs stays on Not now when QR/error arrives
    let holdHsRetry = null;
    await hs.page.route('**/v1/me/homeserver/connect', async (r) => {
      if (holdHsRetry) await holdHsRetry;
      return r.fallback();
    });
    let relHsRetry; holdHsRetry = new Promise((res) => { relHsRetry = res; });
    await hs.page.locator('dialog[open] [data-hsagain]').focus();
    await hs.page.keyboard.press('Enter');
    await hs.page.locator('dialog[open] [data-hsclose]').focus();
    relHsRetry(); holdHsRetry = null;
    await hs.page.locator('dialog[open] .qrbox .btn').waitFor();
    check(await hs.page.evaluate(() => document.activeElement?.hasAttribute('data-hsclose')), '360-android Connect homeserver: focus moved to Not now while Try again runs stays on Not now');

    // Keyboard retry after denied keeps focus on QR button (Open in Pubky Ring >= 44 px, includes return URLs)
    pollState = 'denied';
    await hs.page.locator('dialog[open] [data-hsagain]').waitFor();
    const deniedH = await hs.page.locator('dialog[open] [data-hsagain]').evaluate((b) => b.getBoundingClientRect().height);
    check(deniedH >= 44, `360-android Connect homeserver (denied): Try again >= 44 px (${deniedH.toFixed(1)})`);
    pollState = 'pending';
    await hs.page.locator('dialog[open] [data-hsagain]').focus();
    await hs.page.keyboard.press('Enter');
    await hs.page.locator('dialog[open] .qrbox .btn').waitFor();
    await measure(hs.page, '360-android Connect homeserver (QR)');
    await hs.page.screenshot({ path: path.join(SHOTS, 'after-homeserver-qr.png') });
    const qrBtn = await hs.page.locator('dialog[open] .qrbox .btn').evaluate((b) => ({ h: b.getBoundingClientRect().height, focused: document.activeElement === b, href: b.getAttribute('href') || '' }));
    check(qrBtn.h >= 44 && qrBtn.focused && /x-success=/.test(qrBtn.href), `360-android Connect homeserver (QR): Open in Pubky Ring >= 44 px, returns to app, and focused after retry (${JSON.stringify(qrBtn)})`);

    // Large text in Connect homeserver (QR): Open in Pubky Ring wraps cleanly without overflowing the dialog
    await hs.page.evaluate(() => document.documentElement.style.setProperty('--fs-md', '28px'));
    const qrLarge = await hs.page.locator('dialog[open]').evaluate((d) => {
      const b = d.querySelector('.qrbox .btn').getBoundingClientRect();
      return { h: b.height, overflow: document.documentElement.scrollWidth > innerWidth || d.scrollWidth > d.clientWidth };
    });
    check(qrLarge.h >= 44 && !qrLarge.overflow, `360-android Connect homeserver (QR large text): no horizontal overflow (${JSON.stringify(qrLarge)})`);
    await hs.page.evaluate(() => document.documentElement.style.removeProperty('--fs-md'));

    // Ended long before its 10 minutes (another tab asked again): it says so and asks nothing by itself
    const asks = hsCalls; pollState = 'expired';
    const ended = await hs.page.locator('dialog[open] [data-hsagain]').waitFor({ timeout: 8000 }).then(() => hs.page.textContent('dialog[open] #hsbody'), () => '');
    check(/has ended/.test(ended) && hsCalls === asks, `360-android Connect homeserver: a request that ended early isn't asked again by itself (${hsCalls - asks} more, "${ended}")`);

    // A 502 followed by pending clears why so a later expiry before 9 min says "has ended", not the stale 502 message
    pollState = 'failed';
    await hs.page.locator('dialog[open] [data-hsagain]').tap();
    await hs.page.locator('dialog[open] .qrbox .btn').waitFor();
    await hs.page.waitForFunction(() => !!document.querySelector('dialog[open] [data-hsagain]'), null, { timeout: 10000 }).catch(() => {});
    // Now run 502 -> pending -> expired on a fresh attempt
    pollState = 'failed_once_then_pending';
    let failedOnce = false;
    await hs.page.route('**/v1/me/homeserver/connect/poll?*', (r) => {
      if (pollState === 'failed_once_then_pending') {
        if (!failedOnce) { failedOnce = true; return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'transient gateway' }) }); }
        pollState = 'pending';
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'pending' }) });
      }
      return r.fallback();
    });
    await hs.page.locator('dialog[open] [data-hsagain]').tap();
    await hs.page.locator('dialog[open] .qrbox .btn').waitFor();
    // (the 502 told, and the pending after it has reached the page)
    const t5 = Date.now(); while (pollState !== 'pending' && Date.now() - t5 < 20000) await hs.page.waitForTimeout(50);
    check(failedOnce && pollState === 'pending', '360-android Connect homeserver: a 502, then pending, were asked for');
    await hs.page.waitForTimeout(500);
    pollState = 'expired';
    const afterPending = await hs.page.locator('dialog[open] [data-hsagain]').waitFor({ timeout: 8000 }).then(() => hs.page.textContent('dialog[open] #hsbody'), () => '');
    check(/has ended/.test(afterPending) && !/transient gateway/i.test(afterPending), `360-android Connect homeserver: 502 followed by pending clears why ("${afterPending}")`);

    // After the 9th minute: expired without why auto-restarts; a 502 failure after 9 minutes says why instead of restarting
    pollState = 'pending';
    await hs.page.locator('dialog[open] [data-hsagain]').tap();
    await hs.page.locator('dialog[open] .qrbox .btn').waitFor();
    const oldQr = await hs.page.locator('dialog[open] .qrbox .btn').evaluateHandle((b) => b);
    const callsBefore9m = hsCalls;
    await hs.page.evaluate(() => { window.__origDateNow = Date.now; const off = 9 * 60 * 1000 + 5000; Date.now = () => window.__origDateNow() + off; });
    pollState = 'expired';
    const t9 = Date.now();
    while (hsCalls <= callsBefore9m && Date.now() - t9 < 15000) await hs.page.waitForTimeout(100);
    const oldQrGone = await hs.page.waitForFunction((b) => !b.isConnected, oldQr, { timeout: 8000 }).then(() => true, () => false);
    const qr9 = oldQrGone && await hs.page.locator('dialog[open] .qrbox .btn').waitFor({ timeout: 8000 }).then(() => true, () => false);
    check(hsCalls > callsBefore9m && qr9, `360-android Connect homeserver: expired after 9 min auto-restarts (${hsCalls - callsBefore9m} new)`);
    pollState = 'failed';
    const why9m = await hs.page.locator('dialog[open] [data-hsagain]').waitFor({ timeout: 12000 }).then(() => hs.page.textContent('dialog[open] #hsbody'), () => '');
    await hs.page.evaluate(() => { if (window.__origDateNow) { Date.now = window.__origDateNow; delete window.__origDateNow; } });
    check(/relay took too long/i.test(why9m), `360-android Connect homeserver: 502 failure after 9 min says why instead of restarting ("${why9m}")`);
    await tapEdge(hs.page, 'dialog[open] [data-hsclose]');
    await closed(hs.page);
  } finally { await hs.context.close(); }

  // Desktop keeps compact Connect homeserver buttons (< 44 px)
  const hsDesk = await fx.create(browser, 1280, {
    fixtures: {
      '/me': { body: { role: 'listener', key: ALICE, zones: null } },
      '/favourites': { body: { uris: [], tracks: [], albums: [], artists: [], other: [], homeserver: { connected: false } } },
      '/me/homeserver/connect': { body: { id: 'hs2', url: 'https://pubkyring.app/auth?id=2', qr_svg: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>' } },
      '/me/homeserver/connect/poll?id=hs2': { body: { state: 'pending' } },
    },
  });
  try {
    await fx.go(hsDesk.page, '/favourites');
    await hsDesk.page.locator('[data-hsconnect]').click();
    await hsDesk.page.locator('dialog[open] .qrbox .btn').waitFor();
    const dHeights = await hsDesk.page.evaluate(() => ({
      ring: document.querySelector('dialog[open] .qrbox .btn').getBoundingClientRect().height,
      close: document.querySelector('dialog[open] [data-hsclose]').getBoundingClientRect().height,
    }));
    check(dHeights.ring < 44 && dHeights.close < 44, `1280 px desktop keeps compact Connect homeserver buttons (${JSON.stringify(dHeights)})`);
    await hsDesk.page.keyboard.press('Escape');
    await closed(hsDesk.page);
  } finally { await hsDesk.context.close(); }

  // Cloud drive folder picker dialog on phone
  const drv = await fx.create(browser, 360, {
    mobile: true,
    fixtures: {
      '/library/drives': { body: { providers: [{ id: 'google', name: 'Google Drive', configured: true, connected: true, user: 'alice@example.org' }], roots: [] } },
    },
  });
  try {
    await drv.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    await drv.page.setViewportSize({ width: 360, height: 640 });
    let dfFails = 0;
    await drv.page.route('**/v1/library/drives/google/folders*', (r) => {
      const parent = new URL(r.request().url()).searchParams.get('parent');
      if (parent === 'f1') { dfFails++; return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Drive unavailable' }) }); }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'f1', name: 'Music' }]) });
    });
    await fx.go(drv.page, '/library/node');
    await drv.page.locator('[data-dr-add="google"]').tap();
    await drv.page.locator('dialog[open] [data-dfopen="0"]').waitFor();
    const dfHeadFirst = await drv.page.evaluate(() => ({
      h2Focused: document.activeElement?.matches('dialog[open] h2[tabindex="-1"]'),
      h2Top: document.querySelector('dialog[open] h2').getBoundingClientRect().top,
    }));
    check(dfHeadFirst.h2Focused && dfHeadFirst.h2Top >= 0, `360-android A folder on Google Drive: opens with h2[tabindex=-1] focused and in view (${JSON.stringify(dfHeadFirst)})`);
    await measure(drv.page, '360-android A folder on Google Drive');
    await drv.page.screenshot({ path: path.join(SHOTS, 'after-drive-dialog.png') });
    await drv.page.locator('dialog[open] [data-dfopen="0"]').tap();
    await drv.page.locator('dialog[open] [data-dfretry]').waitFor();
    const dfRetryH = await drv.page.locator('dialog[open] [data-dfretry]').evaluate((b) => b.getBoundingClientRect().height);
    check(dfRetryH >= 44, `360-android A folder on Google Drive (error): Try again >= 44 px (${dfRetryH.toFixed(1)})`);
    const oldDfRetry = await drv.page.locator('dialog[open] [data-dfretry]').evaluateHandle((b) => b);
    await drv.page.locator('dialog[open] [data-dfretry]').focus();
    const dfBeforeHold = dfFails;
    await drv.page.keyboard.down('Enter');
    for (let k = 0; k < 4; k++) { await drv.page.keyboard.down('Enter'); await drv.page.waitForTimeout(40); }
    await drv.page.keyboard.up('Enter');
    await drv.page.waitForFunction((b) => !b.isConnected, oldDfRetry, { timeout: 3000 });
    await drv.page.waitForTimeout(150);
    check(dfFails === dfBeforeHold + 1, `360-android A folder on Google Drive: held Enter on Try again sends once (${dfFails - dfBeforeHold})`);
    await tapEdge(drv.page, 'dialog[open] [data-dfclose]');
    await closed(drv.page);
  } finally { await drv.context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) for (const theme of ['light', 'dark']) {
      const at = `${android ? 'android' : 'browser'}-${width}-${theme}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true, fixtures });
      try {
        await context.addInitScript(({ android, theme }) => {
          localStorage.setItem('pm.theme', theme);
          if (android) window.pmDesktop = { platform: 'android', version: 'fixture' };
        }, { android, theme });
        await fx.go(page, '/library');
        await page.locator('#libadd').tap();
        await measure(page, `${at} Add music`);
        await page.screenshot({ path: path.join(SHOTS, `add-music-${at}.png`) });
        await tapEdge(page, 'dialog[open] [data-ci="-1"]');
        await closed(page);
        check(new URL(page.url()).pathname === '/library', `${at}: one edge tap cancels Add music on the same page`);
        await openWebdav(page, at);

        await fx.go(page, '/tracks');
        // At the default text size: the row's ⋯ sheet, then the collection picker it opens
        // (a fresh install's picker has one row, New playlist)
        await page.locator('.track [data-act="more"]').first().tap();
        await measureRows(page, '.popover.menu.sheet:not([hidden]) .pop-item', `${at} row menu sheet`);
        await watchFocus(page);
        await page.locator('.popover.menu .pop-item').filter({ hasText: /^Add to (playlist|collection)/ }).tap();
        await measureRows(page, 'dialog[open] #pplist .list-row', `${at} collection picker rows`);
        await page.screenshot({ path: path.join(SHOTS, `picker-${at}.png`) });
        await pickerFirstFocus(page, at);
        await page.locator('dialog[open] [data-ppclose]').tap();
        await closed(page);

        await watchFocus(page);
        await openTags(page);
        await headingFirst(page, `${at} Edit song info`, 'title');
        await page.locator('dialog[open] [data-k="artist"]').tap();
        await page.keyboard.type('Sefa X');
        check(await page.evaluate(() => document.activeElement.dataset.k === 'artist' && document.activeElement.value === 'Sefa X'), `${at} Edit song info: a tap on Artist focuses it and types there`);
        await page.locator('dialog [data-k="artist"]').fill('');
        await measure(page, `${at} Edit song info`);
        await page.screenshot({ path: path.join(SHOTS, `edit-tags-${at}.png`) });
        await page.locator('dialog [data-k="title"]').fill('An unsaved title');
        await tapEdge(page, 'dialog[open] [data-close]');
        await closed(page);
        check(writes(state).length === 0, `${at}: Cancel leaves tags unchanged`);

        await openTags(page);
        await page.locator('dialog [data-k="title"]').fill('A saved title');
        await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/library/tracks/1/edit') && r.request().method() === 'PUT'),
          tapEdge(page, 'dialog[open] [data-save]'),
        ]);
        await closed(page);
        check(writes(state).length === 1 && JSON.parse(writes(state)[0].body).title === 'A saved title', `${at}: one edge tap saves once`);

        await openTags(page);
        await Promise.all([
          page.waitForResponse((r) => r.url().endsWith('/library/tracks/1/edit') && r.request().method() === 'DELETE'),
          tapEdge(page, 'dialog[open] [data-undo]'),
        ]);
        await closed(page);
        check(writes(state).length === 2 && writes(state)[1].m === 'DELETE', `${at}: one edge tap restores the file's tags once`);

        // Existing text tokens, increased by 30%; wrapping keeps all three actions in view.
        await page.evaluate(() => document.documentElement.style.setProperty('--fs-md', '18.2px'));
        await openTags(page);
        check(await page.locator('dialog [data-save]').evaluate((b) => parseFloat(getComputedStyle(b).fontSize) >= 18.2), `${at}: larger text applied`);
        await measure(page, `${at} larger text`);
        await page.screenshot({ path: path.join(SHOTS, `large-text-${at}.png`) });
        await page.locator('dialog [data-close]').focus();
        await page.keyboard.press('Enter');
        await closed(page);
        check(writes(state).length === 2, `${at}: keyboard Cancel leaves tags unchanged`);
        await openTags(page);
        await page.keyboard.press('Escape');
        await closed(page);
        check(writes(state).length === 2, `${at}: Escape leaves tags unchanged`);

        await page.locator('.track [data-act="more"]').first().tap();
        await page.locator('.popover.menu .pop-item').filter({ hasText: /^Add to (playlist|collection)/ }).tap();
        await measure(page, `${at} collection picker`);
        await tapEdge(page, 'dialog[open] [data-ppclose]');
        await closed(page);
        check(!state.hits.some((h) => h.v.startsWith('/playlists') && h.m !== 'GET'), `${at}: cancelling the picker changes no collections`);

        // A reduced viewport stands in for the space left above a phone keyboard.
        await page.setViewportSize({ width, height: 480 });
        await openTags(page);
        // This layout check explicitly scrolls the footer; focus/reflow checks below never do.
        await page.locator('dialog[open] .dialog-actions').scrollIntoViewIfNeeded();
        await measure(page, `${at} short viewport`);
        await tapEdge(page, 'dialog[open] [data-close]');
        await closed(page);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    await auditFocusedReflow(browser);
    await auditPickerKeys(browser);
    await auditFieldDialogKeys(browser);
    await auditHomeserverAndDrive(browser);
    const { page, context } = await fx.create(browser, 599, { mobile: true });
    try {
      await fx.go(page, '/library');
      await page.locator('#libadd').tap();
      await measure(page, '599 px phone');
      await page.setViewportSize({ width: 600, height: 900 });
      await page.waitForFunction(() => document.documentElement.dataset.shell === 'desktop');
      check(await page.locator('dialog .dialog-actions .btn').evaluate((b) => b.getBoundingClientRect().height < 44), '600 px desktop keeps its compact dialog actions');
      await page.evaluate(() => document.documentElement.dataset.shell = 'phone');
      await measure(page, 'forced phone layout');
    } finally { await context.close(); }
    // A short phone screen: the row's ⋯ sheet scrolls, and every item is still 44 px and its own
    for (const android of [false, true]) {
      const short = await fx.create(browser, 360, { mobile: true });
      try {
        await short.context.addInitScript((a) => { if (a) window.pmDesktop = { platform: 'android', version: 'fixture' }; }, android);
        await short.page.setViewportSize({ width: 360, height: 568 });
        await fx.go(short.page, '/tracks');
        await short.page.locator('.track [data-act="more"]').first().tap();
        const label = `${android ? 'android' : 'browser'}-360x568 row menu sheet`;
        await measureRows(short.page, '.popover.menu.sheet:not([hidden]) .pop-item', label);
        check(await short.page.locator('.popover.menu.sheet:not([hidden])').evaluate((s) => s.scrollHeight > s.clientHeight && s.scrollTop > 0), `${label}: scrolls to reach its last item`);
      } finally { await short.context.close(); }
    }
    // A mouse window keeps its compact menu and picker rows
    const desk = await fx.create(browser, 1280, { collections: [fx.summary] });
    try {
      await fx.go(desk.page, '/tracks');
      await desk.page.locator('.track').first().hover();
      await desk.page.locator('.track [data-act="more"]').first().click();
      const item = desk.page.locator('.popover.menu:not([hidden]) .pop-item').first();
      await item.waitFor();
      check(await item.evaluate((b) => !b.closest('.popover').classList.contains('sheet') && b.getBoundingClientRect().height < 44), '1280 px desktop keeps its compact menu items');
      await desk.page.locator('.popover.menu .pop-item').filter({ hasText: /^Add to (playlist|collection)/ }).click();
      check(await desk.page.locator('dialog[open] #pplist .list-row').first().evaluate((r) => r.getBoundingClientRect().height < 44), '1280 px desktop keeps its compact picker rows');
      check(await desk.page.evaluate(() => document.activeElement.id === 'ppq'), '1280 px desktop: the picker opens with the focus in Find a collection');
    } finally { await desk.context.close(); }
    // Desktop and tablet keep the first field focused in Edit song info and Add a WebDAV share
    for (const width of [1280, 768]) {
      const w = await fx.create(browser, width, { fixtures });
      try {
        await fx.go(w.page, '/tracks');
        await w.page.locator('.track').first().hover();
        await w.page.locator('.track [data-act="more"]').first().click();
        await w.page.locator('.popover.menu .pop-item').filter({ hasText: 'Edit song info' }).click();
        await w.page.locator('dialog[open] [data-save]').waitFor();
        check(await w.page.evaluate(() => document.activeElement.dataset.k === 'title' && !document.querySelector('dialog[open] h2').hasAttribute('tabindex')), `${width} px: Edit song info opens with the focus in Title`);
        await w.page.keyboard.press('Escape'); await closed(w.page);
        await fx.go(w.page, '/library');
        await w.page.locator('#libadd').click();
        await w.page.locator('dialog[open] .choice').filter({ hasText: 'Add a folder or network share' }).click();
        await w.page.locator('dialog[open] .choice').filter({ hasText: 'A WebDAV share' }).click();
        await w.page.locator('dialog[open] #wdurl').waitFor();
        check(await w.page.evaluate(() => document.activeElement.id === 'wdurl'), `${width} px: Add a WebDAV share opens with the focus in Folder address`);
      } finally { await w.context.close(); }
    }
    // Back while Edit song info is fetching initial track info leaves /tracks and never opens the dialog on the previous page
    {
      const bt = await fx.create(browser, 360, { mobile: true, fixtures });
      try {
        let relEdit; const holdEdit = new Promise((res) => { relEdit = res; });
        await bt.page.route('**/v1/library/tracks/1/edit', async (r) => { await holdEdit; return r.fallback(); });
        await fx.go(bt.page, '/library');
        // (Songs opened inside the app, not loaded anew: Back must land in the page whose answer is still out)
        await bt.page.waitForSelector('#main .libnav [data-libnav="tracks"]', { state: 'attached' });
        await bt.page.evaluate(() => { window.__samePage = true; document.querySelector('#main .libnav [data-libnav="tracks"]').click(); });
        await bt.page.waitForFunction(() => location.pathname === '/tracks');
        await bt.page.locator('.track [data-act="more"]').first().tap();
        await bt.page.locator('.popover.menu .pop-item').filter({ hasText: 'Edit song info' }).tap();
        await bt.page.goBack();
        await bt.page.waitForFunction(() => location.pathname === '/library', null, { timeout: 3000 });
        await fx.landed(bt.page, /\/library\/tracks\/1\/edit$/, relEdit);
        const stay = await bt.page.evaluate(() => ({ path: location.pathname, dialogs: document.querySelectorAll('dialog[open]').length, same: !!window.__samePage }));
        check(stay.path === '/library' && stay.dialogs === 0 && stay.same, `360 phone: Back while Edit song info loads leaves /tracks without opening dialog (${JSON.stringify(stay)})`);
        // Not left meanwhile, the dialog takes the menu's history entry: one pushed that late, with no tap since,
        // is one Android's WebView skips (its Back would leave the page). Back closes the dialog, the page stays
        let relLate; const holdLate = new Promise((res) => { relLate = res; });
        await bt.page.unroute('**/v1/library/tracks/1/edit');
        await bt.page.route('**/v1/library/tracks/1/edit', async (r) => { await holdLate; return r.fallback(); });
        await fx.go(bt.page, '/tracks');
        await bt.page.evaluate(() => { window.__pushes = 0; const push = history.pushState.bind(history); history.pushState = (...x) => { window.__pushes += 1; return push(...x); }; });
        await bt.page.locator('.track [data-act="more"]').first().tap();
        await bt.page.locator('.popover.menu .pop-item').filter({ hasText: 'Edit song info' }).tap();
        const opened = await bt.page.evaluate(() => window.__pushes);
        relLate();
        await bt.page.waitForSelector('dialog[open]', { timeout: 4000 });
        const late = await bt.page.evaluate(() => ({ pushes: window.__pushes, transient: !!(history.state && history.state.transient) }));
        check(opened === 1 && late.pushes === 1 && late.transient, `360 phone: a dialog that opens late takes the menu's history entry (${opened} pushed for the menu, ${JSON.stringify(late)})`);
        await bt.page.goBack();
        await bt.page.waitForSelector('dialog[open]', { state: 'detached', timeout: 3000 });
        const closedOnly = await bt.page.evaluate(() => ({ path: location.pathname, transient: !!(history.state && history.state.transient) }));
        check(closedOnly.path === '/tracks' && !closedOnly.transient, `360 phone: Back closes that dialog and the page stays (${JSON.stringify(closedOnly)})`);
      } finally { await bt.context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed; ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
