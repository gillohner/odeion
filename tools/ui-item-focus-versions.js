// Item pages: in-place redraw failure focus recovery (500 -> Try again, 404 -> Back, respects
// user focus movement), and library version Play (Versions [data-vplay]) error toast, stale
// This-browser guard, and >1.5 s anchor refresh on node zones.
//   node tools/ui-item-focus-versions.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'item-focus-versions-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v || Date.now() - t0 > ms) return v; await sleep(40); } };

const track1 = { ...fx.track, id: 1, title: 'Journey Through Time' };
const track2 = { ...fx.track2, id: 2, title: 'Road Home' };

function songWithVersion(vTrackId = 2) {
  const base = fx.itemPage('song', 'lib-1', [track1, track2]);
  return {
    ...base,
    versions: [
      { page: null, source: 'library', id: String(vTrackId), label: 'Extended mix · Your library', url: '', uri: `track:${vTrackId}` },
    ],
    also_on: [{ page: null, source: 'library', id: String(vTrackId), label: 'Your library · FLAC', url: '', uri: `track:${vTrackId}` }],
  };
}

async function runWidth(browser, w) {
  // 1. In-place redraw failure on /song/lib-1 restores focus to [data-retry] (500) or [data-back] (404)
  {
    const itemRes = { status: 200, body: songWithVersion(2), gate: null };
    const r = await fx.create(browser, w, { tracks: [track1, track2] });
    const { page, context, state } = r;
    await context.route((u) => u.origin === fx.ORIGIN && u.pathname === '/v1/item/song/lib-1', async (route) => {
      if (itemRes.gate) await itemRes.gate;
      return route.fulfill({ status: itemRes.status, contentType: 'application/json', body: JSON.stringify(itemRes.body) });
    });
    try {
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#ifav');

      // 500 on in-place redraw after #ifav Enter -> focus lands on [data-failed] [data-retry]
      itemRes.status = 500;
      itemRes.body = { error: 'node busy' };
      await page.focus('#ifav');
      await page.keyboard.press('Enter');
      const retryBtn = await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]') && document.activeElement.tagName));
      check(retryBtn === 'BUTTON', `${w}: 500 on in-place #ifav redraw focuses [data-failed] [data-retry] (${retryBtn})`);

      // Succeed retry, then 404 on next #ifav redraw -> focus lands on [data-back]
      itemRes.status = 200;
      itemRes.body = songWithVersion(2);
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => !!document.querySelector('#ifav')));
      itemRes.status = 404;
      itemRes.body = { error: 'no track 1' };
      await page.focus('#ifav');
      await page.keyboard.press('Enter');
      const backBtn = await until(() => page.evaluate(() => document.activeElement?.matches('[data-back]') && document.querySelector('#main [data-gone]') !== null));
      check(!!backBtn, `${w}: 404 on in-place #ifav redraw focuses [data-back]`);

      // If the user clicks non-focusable space outside #main (leaving document.activeElement on body)
      // during a slow failing redraw, focus stays on body instead of jumping to Try again
      itemRes.status = 200;
      itemRes.body = songWithVersion(2);
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#ifav');
      let releaseItem;
      itemRes.gate = new Promise((res) => { releaseItem = res; });
      itemRes.status = 500;
      itemRes.body = { error: 'node busy' };
      await page.focus('#ifav');
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => document.querySelector('#ifav')?.getAttribute('aria-pressed') === 'true'));
      const emptyBox = await page.evaluate(() => {
        const takes = 'button, a[href], input, select, textarea, label, summary, [tabindex], [contenteditable], #main, dialog';
        for (let y = 4; y < innerHeight; y += 12) for (let x = 4; x < innerWidth; x += 12) { const el = document.elementFromPoint(x, y); if (el && !el.closest(takes)) return { x, y }; }
        return null;
      });
      check(!!emptyBox, `${w}: found empty space outside #main to click`);
      if (emptyBox) await page.mouse.click(emptyBox.x, emptyBox.y);
      const midActive = await page.evaluate(() => document.activeElement === document.body);
      check(midActive, `${w}: clicking empty space outside #main puts focus on body while redraw loads`);
      releaseItem();
      await until(() => page.evaluate(() => !!document.querySelector('#main [data-failed] [data-retry]')));
      const activeAfterClick = await page.evaluate(() => document.activeElement === document.body);
      check(activeAfterClick, `${w}: user click during slow failing redraw prevents focus hijack to Try again`);

      // The keyboard went on to another control of the page meanwhile: the failure takes that one away
      // too, so the focus goes to Try again as well, not to the top of the page
      itemRes.gate = null; itemRes.status = 200; itemRes.body = songWithVersion(2);
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('#ifav');
      itemRes.gate = new Promise((res) => { releaseItem = res; }); itemRes.status = 500; itemRes.body = { error: 'node busy' };
      const pressedBefore = await page.evaluate(() => document.querySelector('#ifav').getAttribute('aria-pressed'));
      await page.focus('#ifav');
      await page.keyboard.press('Enter');
      await until(() => page.evaluate((b) => document.querySelector('#ifav')?.getAttribute('aria-pressed') !== b, pressedBefore));
      await page.keyboard.press('Tab');
      const onNext = await page.evaluate(() => { const a = document.activeElement; return !!a && a.id !== 'ifav' && document.querySelector('#main').contains(a) && a.id !== 'main'; });
      releaseItem();
      await until(() => page.evaluate(() => !!document.querySelector('#main [data-failed] [data-retry]')));
      const tabbed = await until(() => page.evaluate(() => document.activeElement?.matches('[data-failed] [data-retry]')), 2000);
      check(onNext && !!tabbed, `${w}: Tab to the next control during a failing redraw: the focus goes to Try again (${onNext}, ${tabbed})`);
      check(state.errors.length === 0, `${w}: no page errors during redraw failure checks`);
    } finally {
      await context.close();
    }
  }

  // 2. Version Play ([data-vplay]) on /song/lib-1: error toast, stale/failing This browser, zone switching, speaker turn order
  {
    let track2Mode = 'fail'; // 'fail' | 'slow-fail-stale' | 'slow-switch' | 'slow-zone'
    let releaseTrack2 = null;
    const zoneQueueTrackIds = [];
    const zones = [{ id: 'z1', name: 'Kitchen', transport: 'stopped', queue: [] }];
    const r = await fx.create(browser, w, { tracks: [track1, track2], zone: 'browser' });
    const { page, context, state } = r;
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch {} });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
    });
    await context.route((u) => u.origin === fx.ORIGIN && u.pathname.startsWith('/v1/'), async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const v = u.pathname.slice(3);
      const json = (b, s = 200) => route.fulfill({ status: s, contentType: 'application/json', body: JSON.stringify(b) });
      if (v === '/item/song/lib-1') return json(songWithVersion(2));
      if (v === '/zones') return json(zones);
      if (v === '/outputs') return json([{ id: 'z1', name: 'Kitchen' }]);
      if (v === '/library/tracks/2') {
        if (track2Mode === 'gone') return json({ error: 'no track 2' }, 404);
        if (track2Mode === 'slow-gone') {
          await new Promise((res) => { releaseTrack2 = res; });
          return json({ error: 'no track 2' }, 404);
        }
        if (track2Mode === 'fail') return json({ error: 'Track 2 disappeared' }, 500);
        if (track2Mode === 'slow-fail-stale' || track2Mode === 'slow-fail-zone') {
          await new Promise((res) => { releaseTrack2 = res; });
          return json({ error: 'Late track 2 failure' }, 500);
        }
        if (track2Mode === 'slow-switch') {
          await new Promise((res) => { releaseTrack2 = res; });
          return json(track2);
        }
        if (track2Mode === 'slow-zone') {
          await sleep(1650);
          return json(track2);
        }
      }
      if ((v === '/zones/z1/queue' || v === '/zones/z1/load') && req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        const id = body.track_ids ? body.track_ids[0] : Number(String(body.items?.[0]?.uri || '').replace('track:', ''));
        zoneQueueTrackIds.push(id);
        await sleep(200);
        return json({ ...zones[0], transport: 'loading' });
      }
      return route.fallback();
    });
    try {
      await fx.go(page, '/song/lib-1');
      await page.waitForSelector('[data-vplay="0"]');
      const vLabel = await page.locator('[data-vplay="0"]').getAttribute('aria-label');
      check(vLabel === 'Play Extended mix', `${w}: [data-vplay="0"] names its version in aria-label (${vLabel})`);

      // 404 on version read -> plain removed-song toast, .starting cleared
      track2Mode = 'gone';
      await page.evaluate(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
      await page.click('[data-vplay="0"]');
      const goneToast = await until(() => page.evaluate(() => {
        const t = document.querySelector('#toast.show');
        return t ? t.textContent.trim() : null;
      }));
      const spinAfterGone = await page.evaluate(() => document.querySelector('[data-vplay="0"]')?.classList.contains('starting'));
      check(/This song isn’t in the library any more/.test(goneToast || '') && !/no track/.test(goneToast || '') && !spinAfterGone, `${w}: 404 version fetch shows plain removed-song toast and clears .starting (${goneToast})`);

      // Failed version read -> toast shown, .starting cleared, no unhandled rejection
      track2Mode = 'fail';
      await page.evaluate(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
      await page.click('[data-vplay="0"]');
      const toastText = await until(() => page.evaluate(() => {
        const t = document.querySelector('#toast.show');
        return t ? t.textContent.trim() : null;
      }));
      const spinAfterFail = await page.evaluate(() => document.querySelector('[data-vplay="0"]')?.classList.contains('starting'));
      check(/Track 2 disappeared/.test(toastText || '') && !spinAfterFail, `${w}: failed version fetch shows error toast and clears .starting (${toastText})`);

      // Wait for earlier toast to clear, then test superseded failing fetch on This browser -> no error toast, .starting cleared
      await page.evaluate(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
      track2Mode = 'slow-fail-stale';
      releaseTrack2 = null;
      await page.click('[data-vplay="0"]');
      await until(() => Promise.resolve(!!releaseTrack2));
      await page.click('#iplay');
      await until(() => page.evaluate(() => /\/library\/tracks\/1\/file/.test(document.querySelector('audio')?.getAttribute('src') || '')));
      const lateIn = page.waitForResponse((x) => new URL(x.url()).pathname === '/v1/library/tracks/2', { timeout: 5000 });
      releaseTrack2();
      await (await lateIn).finished();
      await sleep(200);
      const staleToast = await page.evaluate(() => document.querySelector('#toast.show')?.textContent.trim() || '');
      const staleSpin = await page.evaluate(() => document.querySelector('[data-vplay="0"]')?.classList.contains('starting'));
      const audioSrc1 = await page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || '');
      check(!staleToast && !staleSpin && /\/library\/tracks\/1\/file/.test(audioSrc1), `${w}: superseded failing version fetch shows no toast and leaves newer Play (${staleToast || 'quiet'})`);

      // Switch zone from This browser -> Kitchen mid-fetch: This browser press still plays in This browser
      track2Mode = 'slow-switch';
      releaseTrack2 = null;
      await page.click('[data-vplay="0"]');
      await until(() => Promise.resolve(!!releaseTrack2));
      await page.click('#zonebtn');
      await page.waitForSelector('#zonepop:not([hidden]) [data-zone="z1"]');
      await page.click('#zonepop [data-zone="z1"]');
      await page.keyboard.press('Escape');
      const zBefore = zoneQueueTrackIds.length;
      releaseTrack2();
      const playedBrowser2 = await until(() => page.evaluate(() => /\/library\/tracks\/2\/file/.test(document.querySelector('audio')?.getAttribute('src') || '')));
      check(!!playedBrowser2 && zoneQueueTrackIds.length === zBefore, `${w}: switching to speaker mid-fetch keeps This browser version Play on This browser`);

      // On Kitchen zone: slow (>1.5 s) version fetch keeps .starting into zone queue, and a newer #iplay queues AFTER it
      track2Mode = 'slow-zone';
      await page.click('[data-vplay="0"]');
      const spinAtStart = await page.evaluate(() => document.querySelector('[data-vplay="0"]')?.classList.contains('starting'));
      check(!!spinAtStart, `${w}: slow version fetch on node zone starts spinning immediately`);
      await until(() => Promise.resolve(zoneQueueTrackIds.length > zBefore));
      const spinDuringLoad = await page.evaluate(() => document.querySelector('[data-vplay="0"]')?.classList.contains('starting'));
      check(!!spinDuringLoad, `${w}: >1.5 s version fetch preserves .starting on [data-vplay] during zone load`);
      if (w === 1280) await page.screenshot({ path: path.join(SHOTS, `song-version-starting-${w}.png`) });

      const idlePlay = () => page.waitForFunction(() => !document.querySelector('#iplay')?.hasAttribute('aria-busy'), null, { timeout: 5000 });
      // "Starting on Kitchen…" names the song: a version by its own name, the same song elsewhere by the page's
      const naming = async (sel) => { releaseTrack2 = null; track2Mode = 'slow-switch'; const n = zoneQueueTrackIds.length; await page.click(sel); await until(() => Promise.resolve(!!releaseTrack2)); const t = await until(() => page.evaluate(() => (/Starting on Kitchen/.test(document.querySelector('.np-title')?.textContent || '') ? document.querySelector('.np-sub')?.textContent.trim() || '-' : null)), 3000); releaseTrack2(); await until(() => Promise.resolve(zoneQueueTrackIds.length > n)); return t; };
      const vName = await naming('[data-vplay="0"]'); const aName = await naming('[data-aplay="0"]');
      check(vName === 'Extended mix' && aName === track1.title, `${w}: Starting… names the version, and the page's song for Also on (${vName} / ${aName})`);

      // Superseding on speaker zone + switching to This browser mid-fetch: #iplay queues last on Kitchen and audio does not switch to track 2
      track2Mode = 'slow-switch';
      releaseTrack2 = null;
      const zMid = zoneQueueTrackIds.length;
      const audioBefore = await page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || '');
      await page.click('[data-vplay="0"]');
      await until(() => Promise.resolve(!!releaseTrack2));
      await idlePlay();
      await page.click('#iplay');
      await page.click('#zonebtn');
      await page.waitForSelector('#zonepop:not([hidden]) [data-zone="browser"]');
      await page.click('#zonepop [data-zone="browser"]');
      await page.keyboard.press('Escape');
      releaseTrack2();
      await until(() => Promise.resolve(zoneQueueTrackIds.length >= zMid + 2));
      const tailTwo = zoneQueueTrackIds.slice(zMid);
      const audioAfter = await page.evaluate(() => document.querySelector('audio')?.getAttribute('src') || '');
      check(tailTwo[0] === 2 && tailTwo[1] === 1 && audioAfter === audioBefore, `${w}: speaker version Play keeps speaker turn and newer #iplay finishes last (${tailTwo.join(' -> ')})`);

      // Overtaken 404 version fetch on speaker zone stays quiet over newer #iplay
      track2Mode = 'slow-gone';
      releaseTrack2 = null;
      await page.click('#zonebtn');
      await page.waitForSelector('#zonepop:not([hidden]) [data-zone="z1"]');
      await page.click('#zonepop [data-zone="z1"]');
      await page.keyboard.press('Escape');
      await page.evaluate(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
      await page.click('[data-vplay="0"]');
      await until(() => Promise.resolve(!!releaseTrack2));
      await idlePlay();
      await page.click('#iplay');
      releaseTrack2(); // (#iplay's own songs wait behind this read: one turn at a time on a speaker)
      const newerIn = await until(() => Promise.resolve(zoneQueueTrackIds.length > zMid + 2));
      await sleep(200);
      const overtakenGoneToast = await page.evaluate(() => document.querySelector('#toast.show')?.textContent.trim() || '');
      check(newerIn && !overtakenGoneToast, `${w}: overtaken 404 version fetch on speaker stays quiet and the newer Play goes in (${overtakenGoneToast || 'quiet'}, ${zoneQueueTrackIds.slice(zMid + 2)})`);

      // The same with a read that fails (500): its words don't come over the newer #iplay either
      track2Mode = 'slow-fail-zone';
      releaseTrack2 = null;
      const zFail = zoneQueueTrackIds.length;
      await page.evaluate(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('show'); t.textContent = ''; } });
      await page.click('[data-vplay="0"]');
      const failAsked = await until(() => Promise.resolve(!!releaseTrack2));
      await idlePlay();
      await page.click('#iplay');
      if (releaseTrack2) releaseTrack2();
      const newerAfterFail = await until(() => Promise.resolve(zoneQueueTrackIds.length > zFail));
      await sleep(200);
      const overtakenFailToast = await page.evaluate(() => document.querySelector('#toast.show')?.textContent.trim() || '');
      check(failAsked && newerAfterFail && !overtakenFailToast, `${w}: overtaken failed version fetch on speaker stays quiet and the newer Play goes in (${overtakenFailToast || 'quiet'}, ${zoneQueueTrackIds.slice(zFail)})`);

      check(state.errors.length === 0, `${w}: no page errors during version play checks (${state.errors.join('; ')})`);
    } finally {
      await context.close();
    }
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const w of [1280, 1024, 768]) await runWidth(browser, w);
  } finally {
    await browser.close();
  }
  console.log(`\n${failed ? `${failed} FAILED` : 'all passed'}`);
  process.exit(failed ? 1 : 0);
})();
