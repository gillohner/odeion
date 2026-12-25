// Phone UX regressions for collection card long-press, Add to collection heading ArrowDown,
// collection hero Play on... zone persistence, and empty Genre Play all state:
//   * 360 (Android stub), 412 px phones, and 1280 px desktop;
//   * collection with song + link card: long-press (contextmenu) on [data-card] starts Select and
//     ticks the card; horizontal touch swipe on [data-card] does not slide the card;
//   * iOS (no contextmenu): a finger held on the card's words selects it, held on its link it doesn't;
//     at 820 px with touch a swipe that starts on an artist's name still moves the song's row;
//   * single-card collection and single-card shared collection (Select hidden): long-press on
//     [data-card] opens its [data-cmore] menu; multi-item shared collection starts Select;
//   * Add to collection dialog on phone: opens on h2, ArrowDown moves straight to New collection;
//   * Collection hero #plzone: picking a zone saves pm.zone to localStorage;
//   * Genre page with 0 tracks disables #gplay; Genre page with tracks enables #gplay.
// Real candidate assets, isolated responses: node tools/ui-phone-card-longpress-and-picker.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-card-longpress-and-picker-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const USER = 'pxnu33x7736m798867723466335484417368889226142316371y';
const SHID = '0035WKVKQDHSM';
const SHID_ONE = '0035WKVKQDHSN';

const oneCardSummary = { id: 'c2', name: 'Links only', items: 1, covers: [], visibility: 'private', synced: false, layout: 'list' };
const oneCardDetail = {
  summary: oneCardSummary,
  playlist: { ...oneCardSummary, items: [{ uri: fx.LINK }] },
  tracks: [null],
  entries: [{ kind: 'link', uri: fx.LINK }],
  local_tracks: [],
};
const oneCardPf = {
  order: { order: ['library'], services: [{ id: 'library', name: 'Your library', connected: true }] },
  own_order: false,
  items: [{ index: 0, uri: fx.LINK, plays_from: null, sources: [] }],
};

async function run(browser, width) {
  const phone = width < 600;
  const android = width === 360;
  const at = `${width}${android ? ' Android' : ''}`;
  const kitchenZone = { id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 40, muted: false, now_playing: null };
  const studyZone = { id: 'study', name: 'Study', output: 'upnp:study', transport: 'stopped', queue: [], queue_index: 0, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: 35, muted: false, now_playing: null };
  const fixtures = {
    '/playlists': { body: [fx.summary, oneCardSummary] },
    '/playlists/c2': { body: oneCardDetail },
    '/playlists/c2/play-from': { body: oneCardPf },
    '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent' } }, { id: 'upnp:study', name: 'Study', kind: 'upnp', caps: { hw_volume: 'percent' } }] },
    '/zones': { body: [kitchenZone, studyZone] },
    '/zones/kitchen/queue': { body: { items: [], index: 0, version: 1 } },
    '/zones/kitchen/play': { body: {} },
    '/zones/study/queue': { body: { items: [], index: 0, version: 1 } },
    '/zones/study/play': { body: {} },
    '/playlists/c1/play': { body: {} },
    [`/shared/${USER}/playlists/${SHID}`]: {
      body: {
        summary: { id: SHID, name: 'Shared notes', description: '', link: `pubky://${USER}/pub/social/v1/posts/${SHID}` },
        entries: [{ kind: 'track', uri: fx.SONG }, { kind: 'link', uri: fx.LINK }],
        play_from: {
          items: [
            { uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, duration_ms: 240000, plays_from: { service: 'library', label: 'Your library' } },
            { uri: fx.LINK, plays_from: null },
          ],
        },
      },
    },
    [`/shared/${USER}/playlists/${SHID_ONE}`]: {
      body: {
        summary: { id: SHID_ONE, name: 'Shared link only', description: '', link: `pubky://${USER}/pub/social/v1/posts/${SHID_ONE}` },
        entries: [{ kind: 'link', uri: fx.LINK }],
        play_from: { items: [{ uri: fx.LINK, plays_from: null }] },
      },
    },
    '/library/genres/1': { body: { genre: { id: 1, name: 'Empty Genre', albums: 0, tracks: 0 }, albums: [], tracks: [] } },
    '/library/genres/2': { body: { genre: { id: 2, name: 'Ambient', albums: 1, tracks: 1 }, albums: [{ id: 7, title: 'Journey', album_artist: 'Sefa', year: 2022 }], tracks: [fx.track] } },
  };
  const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures });
  await context.routeWebSocket(/\/v1\/events/, (ws) => {
    ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
    ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [kitchenZone, studyZone] }));
  });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  await context.addInitScript(() => {
    window.__touch = (el, type, x) => { const e = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: 300, identifier: 1, target: el }] }); el.dispatchEvent(e); };
  });
  try {
    // 1. Collection with song + card: long-press on card row + swipe guard
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plsongs [data-srow][data-card]');
    await page.waitForTimeout(250);
    if (phone) {
      await page.evaluate(() => {
        const row = document.querySelector('#plsongs [data-srow][data-card]');
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      await page.waitForTimeout(150);
      const sel = await page.evaluate(() => {
        const sec = document.querySelector('#plsongs');
        const cb = sec.querySelector('[data-srow][data-card] .selbox input');
        const bar = document.querySelector('.selbar .selcount');
        return { selecting: sec.classList.contains('selecting'), checked: !!(cb && cb.checked), count: bar ? bar.textContent.trim() : null };
      });
      check(sel.selecting && sel.checked && sel.count === '1 item selected', `${at} collection card long-press starts Select and ticks card (${JSON.stringify(sel)})`);
      await page.screenshot({ path: path.join(SHOTS, `card-select-${width}.png`) });
      await page.click('.selbar [data-sel="cancel"]');
      await page.waitForTimeout(100);

      // Horizontal touch swipe on [data-card] must NOT slide the card
      const swipe = await page.evaluate(() => {
        const slide = (row) => {
          window.__touch(row, 'touchstart', 200); window.__touch(row, 'touchmove', 140);
          const mid = { swiping: row.classList.contains('swiping'), transform: row.style.transform, label: row.dataset.swipeLabel || null };
          window.__touch(row, 'touchmove', 200); window.__touch(row, 'touchend');
          return mid;
        };
        return { song: slide(document.querySelector('#plsongs [data-srow]:not([data-card])')), card: slide(document.querySelector('#plsongs [data-srow][data-card]')) };
      });
      check(swipe.song.swiping && swipe.song.label === 'Add to collection', `${at} the same swipe slides a song's row (${JSON.stringify(swipe.song)})`);
      check(!swipe.card.swiping && !swipe.card.transform && !swipe.card.label, `${at} horizontal swipe on [data-card] does not slide (${JSON.stringify(swipe.card)})`);

      // A finger held (no contextmenu, as on iOS): on the card's link nothing, on its words Select
      await page.evaluate(() => window.__touch(document.querySelector('#plsongs [data-srow][data-card] a[href]'), 'touchstart', 200));
      await page.waitForTimeout(900);
      const onLink = await page.evaluate(() => { window.__touch(document.querySelector('#plsongs [data-srow][data-card] a[href]'), 'touchend'); return { selecting: !!document.querySelector('.selecting'), menu: !!document.querySelector('.popover.menu:not([hidden])') }; });
      check(!onLink.selecting && !onLink.menu, `${at} a finger held on a card's link leaves the row alone (${JSON.stringify(onLink)})`);
      await page.evaluate(() => window.__touch(document.querySelector('#plsongs [data-srow][data-card]'), 'touchstart', 200));
      const held = await page.waitForFunction(() => { const c = document.querySelector('#plsongs.selecting [data-card] .selbox input'); return !!c && c.checked; }, null, { timeout: 5000 }).then(() => true, () => false);
      await page.evaluate(() => window.__touch(document.querySelector('#plsongs [data-srow][data-card]'), 'touchend'));
      check(held, `${at} a finger held on a card starts Select with it ticked`);
      await page.click('.selbar [data-sel="cancel"]');

      // Single-card collection (Select hidden): contextmenu opens [data-cmore] menu
      await fx.go(page, '/playlist/c2');
      await page.waitForSelector('#plsongs [data-srow][data-card]');
      await page.waitForTimeout(200);
      await page.evaluate(() => {
        document.querySelector('#plsongs [data-srow][data-card]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      await page.waitForSelector('.popover.menu:not([hidden])');
      const oneMenu = await page.evaluate(() => [...document.querySelectorAll('.popover.menu .pop-item')].map((x) => x.textContent.trim()));
      check(oneMenu.includes('Open') && oneMenu.includes('Copy link') && oneMenu.includes('Remove from collection'), `${at} single-card collection long-press opens [data-cmore] menu (${JSON.stringify(oneMenu)})`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);

      // Multi-item shared collection card: contextmenu starts Select and ticks card
      await fx.go(page, `/shared/${USER}/${SHID}`);
      await page.waitForSelector('#shsongs [data-srow][data-card]');
      await page.waitForTimeout(200);
      await page.evaluate(() => {
        document.querySelector('#shsongs [data-srow][data-card]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      await page.waitForFunction(() => /selected/.test(document.querySelector('.selbar .selcount')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
      const shSel = await page.evaluate(() => {
        const sec = document.querySelector('#shsongs');
        const cb = sec.querySelector('[data-srow][data-card] .selbox input');
        const bar = document.querySelector('.selbar .selcount');
        return { selecting: sec.classList.contains('selecting'), checked: !!(cb && cb.checked), count: bar ? bar.textContent.trim() : null };
      });
      check(shSel.selecting && shSel.checked && !!shSel.count, `${at} shared collection card long-press starts Select and ticks card (${JSON.stringify(shSel)})`);
      await page.click('.selbar [data-sel="cancel"]');
      await page.waitForFunction(() => !document.querySelector('.selbar'), null, { timeout: 5000 });

      // Single-card shared collection (Select hidden): contextmenu opens [data-cmore] menu
      await fx.go(page, `/shared/${USER}/${SHID_ONE}`);
      await page.waitForSelector('#shsongs [data-srow][data-card]');
      await page.waitForTimeout(200);
      await page.evaluate(() => {
        document.querySelector('#shsongs [data-srow][data-card]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      await page.waitForSelector('.popover.menu:not([hidden])');
      const shMenu = await page.evaluate(() => [...document.querySelectorAll('.popover.menu .pop-item')].map((x) => x.textContent.trim()));
      check(shMenu.includes('Open') && shMenu.includes('Copy link'), `${at} single-card shared collection long-press opens [data-cmore] menu (${JSON.stringify(shMenu)})`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
    }

    // 2. Add to collection picker: ArrowDown from h2 on phone (and from #ppq on desktop)
    await fx.go(page, '/playlist/c1');
    await page.waitForSelector('#plsongs [data-smore="0"]');
    await page.click('#plsongs [data-smore="0"]');
    await page.waitForSelector('.popover.menu:not([hidden])');
    await page.click('.popover.menu .pop-item:has-text("Add to collection")');
    await page.waitForSelector('dialog[open] #pplist [data-ppnew]');
    const beforeDown = await page.evaluate(() => ({ tag: document.activeElement?.tagName, id: document.activeElement?.id || null }));
    check(phone ? beforeDown.tag === 'H2' : beforeDown.id === 'ppq', `${at} Add to collection starts focus on ${phone ? 'h2' : '#ppq'} (${JSON.stringify(beforeDown)})`);
    await page.keyboard.press('ArrowDown');
    const afterDown = await page.evaluate(() => ({ ppnew: !!document.activeElement?.matches('[data-ppnew]') }));
    check(afterDown.ppnew, `${at} ArrowDown from ${phone ? 'h2' : '#ppq'} moves to New collection (${JSON.stringify(afterDown)})`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    // 3. Collection hero #plzone persists pm.zone
    await page.click('#plzone');
    await page.waitForSelector('.popover.menu:not([hidden])');
    await page.click('.popover.menu .pop-item:has-text("Study")');
    await page.waitForTimeout(150);
    const savedZone = await page.evaluate(() => localStorage.getItem('pm.zone'));
    check(savedZone === 'study', `${at} #plzone persists chosen zone in localStorage (${savedZone})`);

    // 4. Genre page: 0 tracks disables #gplay, >0 tracks enables #gplay
    await fx.go(page, '/genre/1');
    await page.waitForSelector('#gplay');
    check(await page.locator('#gplay').isDisabled(), `${at} empty genre disables #gplay`);
    await fx.go(page, '/genre/2');
    await page.waitForSelector('#gplay');
    check(!(await page.locator('#gplay').isDisabled()), `${at} populated genre enables #gplay`);
    await page.screenshot({ path: path.join(SHOTS, `genre-${width}.png`) });

    check(!state.errors.length, `${at} zero page errors (${JSON.stringify(state.errors)})`);
    await fx.cleanCopy(page);
  } finally {
    await context.close();
  }
}

// The desktop layout on a touch screen: a song's names are links there, and a swipe can start on one
async function tablet(browser) {
  const { context, page, state } = await fx.create(browser, 820, { mobile: true, touch: true });
  try {
    await fx.go(page, '/tracks');
    await page.waitForSelector('.track [data-artist-credit]');
    const r = await page.evaluate(() => {
      const a = document.querySelector('.track [data-artist-credit]'); const row = a.closest('.track');
      const touch = (type, x) => { const e = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: 300, identifier: 1, target: a }] }); a.dispatchEvent(e); };
      touch('touchstart', 200); touch('touchmove', 260);
      const mid = { swiping: row.classList.contains('swiping'), label: row.dataset.swipeLabel || null };
      touch('touchmove', 200); touch('touchend');
      return mid;
    });
    check(r.swiping && r.label === 'Play next', `820 touch: a swipe from the artist's name moves the row (${JSON.stringify(r)})`);
    check(!state.errors.length, `820 touch: no page errors (${JSON.stringify(state.errors)})`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [360, 412, 1280]) await run(browser, w);
    await tablet(browser);
  } finally {
    await browser.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
