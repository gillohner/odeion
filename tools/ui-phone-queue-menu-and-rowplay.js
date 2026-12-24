// Queue row ⋯ keeps keyboard focus on the same song when another device reorders or removes rows
// while a menu action runs, and phone sequential track rows (.track.seq) keep their .rowplay
// spinner visible and padded when focus moves away while playback is starting.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-phone-queue-menu-and-rowplay.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-queue-menu-and-rowplay-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let passed = 0;
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (ok) passed++;
  else failed++;
};
const withTimeout = (p, ms, label) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`Timed out after ${ms} ms waiting for ${label}`)), ms)),
]);

const tracks = [1, 2, 3].map((id) => ({
  ...fx.track,
  id,
  title: `Song ${id}`,
  mbid: null,
  canonical_uri: null,
}));
const qItems = tracks.map((t, k) => ({
  id: 101 + k,
  uri: `track:${t.id}`,
  track_id: t.id,
  title: t.title,
  artist: 'Sefa',
  album: 'Journey',
  duration_ms: 60000,
}));

async function testQueueMenuReorderFocus(browser, cfg) {
  const Z = {
    id: 'z1',
    name: 'Kitchen',
    output: 'upnp:z1',
    transport: 'paused',
    now_playing: { item: qItems[0], position_ms: 1000, duration_ms: 60000 },
    queue: qItems,
    queue_index: 0,
    queue_version: 1,
    repeat: 'off',
    shuffle: false,
    radio: false,
    error: null,
    acked: 0,
    volume: { percent: 40 },
  };
  const fixtures = {
    '/zones': { body: [Z] },
    '/zones/z1': { body: Z },
    '/zones/z1/queue': { body: qItems },
    '/outputs': { body: [{ id: 'upnp:z1', name: 'Kitchen', kind: 'upnp', caps: {} }] },
    '/library/tracks/1': { body: tracks[0] },
    '/library/tracks/2': { body: tracks[1] },
    '/library/tracks/3': { body: tracks[2] },
  };
  const { context, page, state } = await fx.create(browser, cfg.w, {
    mobile: cfg.mobile,
    touch: !!cfg.mobile,
    zone: 'z1',
    tracks,
    fixtures,
  });
  if (cfg.android) {
    await context.addInitScript(() => {
      window.pmDesktop = { platform: 'android', version: 'fixture' };
    });
  }
  let ws = null;
  await context.routeWebSocket(/\/v1\/events/, (w) => {
    ws = w;
    w.onMessage((m) => {
      let j;
      try { j = JSON.parse(m); } catch { return; }
      if (j.type === 'ping') w.send(JSON.stringify({ type: 'pong', id: j.id }));
    });
    w.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [Z] }));
  });

  let favHold = null;
  let favSeen = null;
  const handleFav = async (r) => {
    const m = r.request().method();
    if (m === 'GET') {
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ uris: [], tracks: [], albums: [], artists: [], other: [] }),
      });
    }
    if (m !== 'PUT' && m !== 'DELETE') return r.fallback();
    if (favSeen) favSeen(m);
    if (favHold) await favHold;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  };
  await context.route(/\/v1\/(bookmarks|favourites)(\?|$)/, handleFav);
  await context.route(/\/v1\/tags(\?|$)/, async (r) => {
    if (r.request().method() === 'GET') {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ own: [], others: [], tags: [] }) });
    }
    return r.fallback();
  });

  const pickMenuItemByKey = async (label) => {
    const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: label });
    await item.waitFor();
    await item.focus();
    await page.keyboard.press('Enter');
  };

  try {
    await fx.go(page, '/queue');
    await page.locator('.list.queue .list-row').nth(2).waitFor();

    // 1. Trigger Song 3's ⋯ via keyboard, open Tag… dialog (moving focus into dialog), reorder
    // Song 3 from row 2 to row 0 while dialog is open, then cancel dialog: focus must follow Song 3 to row 0.
    await page.locator('.list.queue [data-qmore="2"]').focus();
    await page.keyboard.press('Enter');
    await pickMenuItemByKey('Tag…');
    await page.locator('dialog[open]').waitFor();

    const reordered = [qItems[2], qItems[0], qItems[1]];
    fixtures['/zones/z1/queue'].body = reordered;
    ws.send(JSON.stringify({ type: 'zone', seq: 2, state: { ...Z, queue: reordered, queue_version: 2 } }));
    await page.waitForFunction(() => {
      const first = document.querySelector('.list.queue .list-row .name');
      return first && first.textContent.trim() === 'Song 3';
    });

    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    await page.waitForFunction(() => {
      const a = document.activeElement;
      return a && a.dataset && a.dataset.qmore != null;
    });
    const afterReorder = await page.evaluate(() => {
      const a = document.activeElement;
      const row = a && a.closest('.list-row');
      return {
        qmore: a && a.dataset ? a.dataset.qmore : null,
        song: row ? row.querySelector('.name')?.textContent?.trim() : null,
      };
    });
    check(afterReorder.qmore === '0' && afterReorder.song === 'Song 3', `${cfg.name}: Queue menu focus follows Song 3 to row 0 after reorder while Tag dialog was open (${JSON.stringify(afterReorder)})`);

    // 2. Open Tag… on Song 3 (now at row 0), remove Song 3 via WebSocket while dialog is open, then close:
    // focus falls back to remaining row at qIdx 0 (Song 1).
    await page.locator('.list.queue [data-qmore="0"]').focus();
    await page.keyboard.press('Enter');
    await pickMenuItemByKey('Tag…');
    await page.locator('dialog[open]').waitFor();

    const without3 = [qItems[0], qItems[1]];
    fixtures['/zones/z1/queue'].body = without3;
    ws.send(JSON.stringify({ type: 'zone', seq: 3, state: { ...Z, queue: without3, queue_version: 3 } }));
    await page.waitForFunction(() => document.querySelectorAll('.list.queue .list-row').length === 2);

    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    await page.waitForFunction(() => {
      const a = document.activeElement;
      return a && a.dataset && a.dataset.qmore != null;
    });
    const afterRemove = await page.evaluate(() => {
      const a = document.activeElement;
      const row = a && a.closest('.list-row');
      return {
        qmore: a && a.dataset ? a.dataset.qmore : null,
        song: row ? row.querySelector('.name')?.textContent?.trim() : null,
      };
    });
    check(afterRemove.qmore === '0' && afterRemove.song === 'Song 1', `${cfg.name}: Queue menu focus falls back to row 0 when Song 3 leaves (${JSON.stringify(afterRemove)})`);

    // 3. Duplicate song in queue: [Song 1 (101), Song 1 (104), Song 2 (102)]. Open Tag… on row 1 (id 104),
    // remove row 0 (id 101) while open -> focus follows id 104 to row 0 (old qIdx=1 fallback would stay on row 1 Song 2).
    const dupList = [qItems[0], { ...qItems[0], id: 104 }, qItems[1]];
    fixtures['/zones/z1/queue'].body = dupList;
    ws.send(JSON.stringify({ type: 'zone', seq: 4, state: { ...Z, queue: dupList, queue_version: 4 } }));
    await page.waitForFunction(() => {
      const names = [...document.querySelectorAll('.list.queue .list-row .name')].map((n) => n.textContent.trim());
      return names.join(',') === 'Song 1,Song 1,Song 2';
    });

    await page.locator('.list.queue [data-qmore="1"]').focus();
    await page.keyboard.press('Enter');
    await pickMenuItemByKey('Tag…');
    await page.locator('dialog[open]').waitFor();

    const afterDropFirst = [dupList[1], dupList[2]];
    fixtures['/zones/z1/queue'].body = afterDropFirst;
    ws.send(JSON.stringify({ type: 'zone', seq: 5, state: { ...Z, queue: afterDropFirst, queue_version: 5 } }));
    await page.waitForFunction(() => {
      const names = [...document.querySelectorAll('.list.queue .list-row .name')].map((n) => n.textContent.trim());
      return names.join(',') === 'Song 1,Song 2';
    });

    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    await page.waitForFunction(() => {
      const a = document.activeElement;
      return a && a.dataset && a.dataset.qmore != null;
    });
    const afterDupReorder = await page.evaluate(() => ({
      qmore: document.activeElement?.dataset?.qmore || null,
      song: document.activeElement?.closest('.list-row')?.querySelector('.name')?.textContent?.trim() || null,
    }));
    check(afterDupReorder.qmore === '0' && afterDupReorder.song === 'Song 1', `${cfg.name}: Queue menu focus follows duplicate copy id 104 to row 0 (${JSON.stringify(afterDupReorder)})`);

    // 4. Remove duplicate copy id 104 while Tag… dialog is open -> falls back to row 0 (not jumping to 101? wait: row 1 is gone, qIdx=1 clamps to 0; test with 3 items [101, 102, 104] -> remove 104 -> [101, 102], qIdx=1? No, if [101, 104, 102] and 104 is removed -> [101, 102], qIdx=1 stays on Song 2 instead of jumping to Song 1 at row 0!)
    const dupMidList = [qItems[0], { ...qItems[0], id: 104 }, qItems[1]];
    fixtures['/zones/z1/queue'].body = dupMidList;
    ws.send(JSON.stringify({ type: 'zone', seq: 6, state: { ...Z, queue: dupMidList, queue_version: 6 } }));
    await page.waitForFunction(() => {
      const names = [...document.querySelectorAll('.list.queue .list-row .name')].map((n) => n.textContent.trim());
      return names.join(',') === 'Song 1,Song 1,Song 2';
    });

    await page.locator('.list.queue [data-qmore="1"]').focus();
    await page.keyboard.press('Enter');
    await pickMenuItemByKey('Tag…');
    await page.locator('dialog[open]').waitFor();

    const afterDropDup = [qItems[0], qItems[1]];
    fixtures['/zones/z1/queue'].body = afterDropDup;
    ws.send(JSON.stringify({ type: 'zone', seq: 7, state: { ...Z, queue: afterDropDup, queue_version: 7 } }));
    await page.waitForFunction(() => {
      const names = [...document.querySelectorAll('.list.queue .list-row .name')].map((n) => n.textContent.trim());
      return names.join(',') === 'Song 1,Song 2';
    });

    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    await page.waitForFunction(() => {
      const a = document.activeElement;
      return a && a.dataset && a.dataset.qmore != null;
    });
    const afterDupRemove = await page.evaluate(() => ({
      qmore: document.activeElement?.dataset?.qmore || null,
      song: document.activeElement?.closest('.list-row')?.querySelector('.name')?.textContent?.trim() || null,
    }));
    check(afterDupRemove.qmore === '1' && afterDupRemove.song === 'Song 2', `${cfg.name}: removed duplicate copy falls back to qIdx 1 (Song 2) rather than jumping to earlier copy (${JSON.stringify(afterDupRemove)})`);

    // 5. Also verify slow PUT /favourites keeps working without hanging (with 15 s request wait limit)
    let releaseFav;
    favHold = new Promise((res) => { releaseFav = res; });
    const waitFav = new Promise((res) => { favSeen = res; });
    await page.locator('.list.queue [data-qmore="1"]').focus();
    await page.keyboard.press('Enter');
    await pickMenuItemByKey('Add to Bookmarks');
    const m1 = await withTimeout(waitFav, 15000, 'PUT /favourites');
    check(m1 === 'PUT', `${cfg.name}: Add to Bookmarks sent PUT (${m1})`);
    releaseFav();
    await page.waitForTimeout(150);
    check(!state.errors.length, `${cfg.name}: queue menu no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

async function testPhoneSeqRowplaySpinner(browser, cfg) {
  const favFixtures = {
    '/favourites': {
      body: {
        uris: [fx.SONG, fx.SONG2],
        tracks: [fx.track, fx.track2],
        albums: [],
        artists: [],
        other: [],
      },
    },
  };
  const { context, page, state } = await fx.create(browser, cfg.w, {
    mobile: cfg.mobile,
    touch: !!cfg.mobile,
    tracks: [fx.track, fx.track2],
    fixtures: favFixtures,
  });
  if (cfg.android) {
    await context.addInitScript(() => {
      window.pmDesktop = { platform: 'android', version: 'fixture' };
    });
  }
  if (cfg.layoutPhone) {
    await context.addInitScript(() => {
      localStorage.setItem('pm.layout', 'phone');
    });
  }
  try {
    await fx.go(page, '/favourites');
    await page.waitForSelector('#favsongs .track.seq .rowplay');
    const row = page.locator('#favsongs .track.seq').first();
    const rp = row.locator('.rowplay');

    // Focus .rowplay via keyboard and trigger Play with Enter
    await rp.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const b = document.querySelector('#favsongs .track.seq .rowplay');
      return b && b.classList.contains('starting');
    });

    // Move focus away to #favplay so .rowplay is no longer :focus-visible
    await page.locator('#favplay').focus();
    await page.waitForTimeout(100);

    const metrics = await page.evaluate(() => {
      const r = document.querySelector('#favsongs .track.seq');
      const b = r.querySelector('.rowplay');
      const title = r.querySelector('.title');
      const bcs = getComputedStyle(b);
      const rcs = getComputedStyle(r);
      const br = b.getBoundingClientRect();
      const tr = title.getBoundingClientRect();
      const padL = parseFloat(rcs.paddingLeft);
      const titleTextLeft = tr.left + parseFloat(getComputedStyle(title).paddingLeft);
      return {
        starting: b.classList.contains('starting'),
        focusVisible: b.matches(':focus-visible'),
        opacity: parseFloat(bcs.opacity),
        pointerEvents: bcs.pointerEvents,
        padL,
        rowLeft: r.getBoundingClientRect().left,
        btnRight: br.right,
        titleTextLeft,
      };
    });
    check(
      metrics.starting && !metrics.focusVisible && metrics.opacity === 1 && metrics.pointerEvents === 'auto',
      `${cfg.name}: .track.seq .rowplay stays visible & clickable off-focus while .starting (${JSON.stringify(metrics)})`
    );
    check(
      metrics.padL >= 48 && metrics.titleTextLeft >= metrics.btnRight,
      `${cfg.name}: .track.seq pads 48 px so starting spinner clears title text (${JSON.stringify(metrics)})`
    );

    if (cfg.name === '360-android') {
      await page.screenshot({ path: path.join(SHOTS, 'after-rowplay-starting-360.png') });
    }
    // Entering Select mode while .rowplay is .starting must not apply padding-left: 48px over .selecting .track.seq
    await page.locator('#favsongs [data-selstart]').click();
    await page.waitForSelector('.selbar');
    const [selPad, still] = await page.evaluate(() => { const t = document.querySelector('#favsongs .track.seq'); return [parseFloat(getComputedStyle(t).paddingLeft), !!t.querySelector('.rowplay.starting')]; });
    check(still && selPad <= 12, `${cfg.name}: .selecting .track.seq keeps compact left padding while .rowplay is .starting (${selPad} px, starting ${still})`);
    check(!state.errors.length, `${cfg.name}: rowplay spinner no page errors (${state.errors.join('; ')})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { name: '360-android', w: 360, mobile: true, android: true },
      { name: '412-phone', w: 412, mobile: true, android: false },
      { name: '1280-desktop', w: 1280, mobile: false, android: false },
    ]) {
      try {
        await testQueueMenuReorderFocus(browser, cfg);
      } catch (e) {
        check(false, `${cfg.name}: queue menu reorder test threw: ${e && e.message ? e.message : e}`);
      }
    }
    for (const cfg of [
      { name: '360-android', w: 360, mobile: true, android: true },
      { name: '412-phone', w: 412, mobile: true, android: false },
      { name: '700-layout-phone', w: 700, mobile: false, android: false, layoutPhone: true },
    ]) {
      try {
        await testPhoneSeqRowplaySpinner(browser, cfg);
      } catch (e) {
        check(false, `${cfg.name}: rowplay spinner test threw: ${e && e.message ? e.message : e}`);
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
