// On a phone a page's plain buttons (Settings › Library's Add folder and Scan now, Import's Choose Roon export files
// and Import, an empty page's Add music) are 44 px taps, like a dialog's; an icon button stays
// square, Back keeps its height so the page doesn't move, and desktop keeps its compact buttons. On the
// Playlists page each box shares its row with its button, so the playlists start higher.
// Real candidate assets, isolated responses: node tools/ui-phone-page-buttons.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-page-buttons-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// The pages and the buttons each one must show (all of them measure 38 px on a phone without the rule).
const pages = [
  ['/library', ['Sign in']],
  ['/albums', ['Add music']],
  ['/settings/library', ['Add folder', 'Scan now', 'Add share']],
  ['/library/import', ['Choose a playlist file', 'Choose Roon export files', 'Import', 'Open Music services']],
  ['/zones', ['Group outputs']],
];

// Every plain button shown in the page (not a small one, not Back), with its box and whether a touch
// 42 px below its top still lands on it (the old 38 px button ends before that).
const buttons = (page) => page.evaluate(() => [...document.querySelectorAll('#main .btn')]
  .filter((el) => el.getClientRects().length && !el.matches('.sm, .back, .set-back') && !el.closest('[hidden]'))
  .map((el) => {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const b = el.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + 42);
    const name = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').replace(/…$/, '');
    return { name, width: b.width, height: b.height, left: b.left, right: b.right, iconic: el.classList.contains('iconic'), lower: !!hit && (hit === el || el.contains(hit)) };
  }));
const list = (bs) => bs.map((b) => `${b.name} ${b.width.toFixed(0)}×${b.height.toFixed(0)}`).join(', ');

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true });
      state.collections = [fx.summary];
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        for (const [route, want] of pages) {
          await fx.go(page, route);
          await page.waitForFunction((names) => {
            const shown = [...document.querySelectorAll('#main .btn')].filter((el) => el.getClientRects().length).map((el) => (el.getAttribute('aria-label') || el.textContent || '').trim());
            return names.every((n) => shown.some((t) => t.startsWith(n)));
          }, want, { timeout: 5000 }).catch(() => {});
          const bs = await buttons(page);
          const names = bs.map((b) => b.name);
          for (const w of want) check(names.some((n) => n.startsWith(w)), `${at} ${route}: "${w}" is shown`);
          check(bs.length > 0 && bs.every((b) => b.height >= 44), `${at} ${route}: every button is at least 44 px tall (${list(bs)})`);
          check(bs.every((b) => b.lower), `${at} ${route}: a touch 42 px below a button's top still presses it`);
          check(bs.filter((b) => b.iconic).every((b) => b.width >= 44 && Math.abs(b.width - b.height) < 1), `${at} ${route}: icon buttons stay square at 44 px (${list(bs.filter((b) => b.iconic))})`);
          check(bs.every((b) => b.left >= 0 && b.right <= width), `${at} ${route}: buttons inside the screen`);
          check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at} ${route}: no sideways overflow`);
          await page.evaluate(() => document.querySelector('#main').scrollTo(0, 0));
          await page.screenshot({ path: path.join(SHOTS, `${at}-${route.replace(/[^a-z0-9]+/gi, '_')}.png`) });
        }

        // One tap still does the job: Scan now starts a scan.
        await fx.go(page, '/settings/library');
        await page.waitForSelector('#scan');
        const scans = () => state.hits.filter((h) => h.v === '/library/scan' && h.m === 'POST').length;
        const before = scans();
        await page.locator('#scan').scrollIntoViewIfNeeded();
        // 42 px below its top: past the bottom of the old 38 px button. A mouse press, since a touch there
        // is snapped onto the nearest button anyway.
        const b = await page.locator('#scan').boundingBox();
        await page.mouse.click(b.x + b.width / 2, b.y + 42);
        for (let i = 0; i < 30 && scans() === before; i++) await page.waitForTimeout(50);
        check(scans() === before + 1, `${at}: one press near the bottom of Scan now starts a scan`);

        // The Collections page's New button matches 44 px height on phone.
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        const bar = await page.evaluate(() => [...document.querySelectorAll('#plnew')]
          .filter((el) => el.getClientRects().length).map((el) => Math.round(el.getBoundingClientRect().height)));
        check(bar.length === 1 && bar.every((h) => h === 44), `${at} /playlists: the New button is 44 px (${bar.join(', ')})`);

        // A playlist's action row keeps its own sizes: its icon buttons stay square.
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('.hero .actions #plmore');
        const row = await page.evaluate(() => [...document.querySelectorAll('.hero .actions > :is(.hero-zone, #plmore)')]
          .filter((el) => el.getClientRects().length).map((el) => el.getBoundingClientRect()).map((r) => [r.width, r.height]));
        check(row.length >= 2 && row.every(([w, h]) => Math.abs(w - h) < 1), `${at} /playlist/c1: the action row's icon buttons stay square (${row.map(([w, h]) => `${w.toFixed(0)}×${h.toFixed(0)}`).join(', ')})`);

        // Back keeps its height, so the panel under it stays where it was.
        await fx.go(page, '/settings/device');
        await page.waitForSelector('#set-device .set-back');
        const back = await page.locator('#set-device .set-back').evaluate((el) => el.getBoundingClientRect().height);
        check(back < 40, `${at}: Settings Back keeps its height (${back.toFixed(1)} px)`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // On phones, Collections offers a single New menu button (44 px) rather than stacked forms.
    for (const width of [320, 360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true });
      state.collections = [fx.summary];
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/playlists');
        await page.waitForSelector('[data-pl]');
        // New menu offers Empty, From tags, From the queue, Import, Open shared link; Create opens the new collection
        await page.locator('#plnew').tap();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Empty collection' }).click();
        check(await page.locator('dialog.dialog button.primary').isDisabled() && await page.locator('dialog.dialog button.primary').getAttribute('title') === 'Type in “Name” first', `${at} /playlists: Empty collection Create disabled with title when blank`);
        await page.locator('dialog.dialog input').fill('Road trip');
        await page.locator('dialog.dialog button.primary').click();
        for (let i = 0; i < 30 && !state.hits.some((h) => h.v === '/playlists' && h.m === 'POST'); i++) await page.waitForTimeout(50);
        check(state.hits.some((h) => h.v === '/playlists' && h.m === 'POST' && /Road trip/.test(h.body || '')), `${at} /playlists: New -> Empty collection makes the collection`);
        await page.screenshot({ path: path.join(SHOTS, `${at}-playlists-toolbar.png`) });
      } finally { await context.close(); }
    }
    // Every control in New menu & Playlists works on phones for owner (with Import/tags/queue) and listener (tags/queue, no Import)
    for (const role of ['owner', 'listener']) for (const android of [false, true]) {
      const at = `${role}-${android ? 'android' : 'browser'}-360`;
      const { page, context, state } = await fx.create(browser, 360, { mobile: true, role });
      state.collections = [fx.summary];
      const sent = (v, m) => state.hits.filter((h) => h.v === v && h.m === m).length;
      const wait = async (fn) => { for (let i = 0; i < 30 && !fn(); i++) await page.waitForTimeout(50); return fn(); };
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        const newH = await page.locator('#plnew').evaluate((el) => Math.round(el.getBoundingClientRect().height));
        check(newH === 44, `${at} /playlists: #plnew is 44 px tall (${newH})`);
        await page.locator('#plnew').tap();
        await page.locator('.popover.menu:not([hidden])').waitFor();
        const menuText = await page.locator('.popover.menu:not([hidden])').innerText();
        check(role === 'owner' ? /Import/.test(menuText) : (!/Import/.test(menuText) && /From tags/.test(menuText) && /From the queue/.test(menuText)), `${at} /playlists: Import ${role === 'owner' ? 'shown' : 'hidden'}, From tags/queue shown`);
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
        const KEY = 'pubky://8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo/pub/pubky.app/collections/c1';
        let was = sent('/shared/resolve', 'GET');
        await page.locator('dialog.dialog input').fill(KEY);
        await page.locator('dialog.dialog input').press('Enter');
        check(await wait(() => sent('/shared/resolve', 'GET') === was + 1) && state.hits.filter((h) => h.v === '/shared/resolve').pop().q.includes(encodeURIComponent(KEY)), `${at} /playlists: Open shared link resolves via Enter`);
        if (role === 'owner') {
          await fx.go(page, '/playlists');
          was = sent('/playlists/import/file', 'POST');
          await page.locator('#plimport').setInputFiles({ name: 'trip.m3u', mimeType: 'audio/x-mpegurl', buffer: Buffer.from('#EXTM3U\n/music/a.flac\n') });
          check(await wait(() => sent('/playlists/import/file', 'POST') === was + 1) && state.hits.filter((h) => h.v === '/playlists/import/file').pop().q.includes('trip.m3u'), `${at} /playlists: choosing a file in Import sends it`);
        }
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // Open shared link keeps typed text and focus on resolve failure, shows busy while resolving,
    // ignores late answers after Cancel, and resolves pubky.app, pk:, and PUBKY:// links end-to-end.
    for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-360`;
      const KEY = '8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo';
      const SHID = '0035WKVKQDHSM';
      const { page, context, state } = await fx.create(browser, 360, {
        mobile: true,
        fixtures: {
          [`/profiles/${KEY}`]: { body: { key: KEY, name: 'Test Listener', bio: '', image: null, tags: [], tagged: [] } },
          [`/shared/${KEY}/playlists`]: { body: [{ id: SHID, name: 'Shared Dub Mix', items: 1, covers: [] }] },
          [`/shared/${KEY}/playlists/${SHID}`]: { body: { summary: { id: SHID, name: 'Shared Dub Mix', items: 1, covers: [], link: `pubky://${KEY}/pub/social/v1/posts/${SHID}` }, playlist: { id: SHID, name: 'Shared Dub Mix', items: [{ uri: fx.SONG }] }, entries: [{ kind: 'track', uri: fx.SONG }], tracks: [fx.track], play_from: { order: { order: ['library'], services: [] }, items: [{ index: 0, uri: fx.SONG, title: fx.track.title, artist: 'Sefa', track_id: 1, plays_from: { service: 'library', label: 'Your library' } }] } } },
        },
      });
      state.collections = [fx.summary];
      let resolveMode = 'fail';
      let relHeld = null;
      await page.route(/\/v1\/shared\/resolve(\?|$)/, async (r) => {
        const link = new URL(r.request().url()).searchParams.get('link') || '';
        if (resolveMode === 'fail') return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'No collection at that link' }) });
        if (resolveMode === 'hold') await new Promise((res) => { relHeld = res; });
        if (/\/posts\//i.test(link)) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY, id: SHID }) });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: KEY }) });
      });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        await page.locator('#plnew').tap();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
        const inp = page.locator('dialog.dialog input');
        const openBtn = page.locator('dialog.dialog button.primary');
        await inp.fill(`https://pubky.app/profile/${KEY}`);
        await inp.press('Enter');
        await page.waitForFunction(() => /No collection at that link/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 });
        const keptOnErr = await page.evaluate((k) => {
          const d = document.querySelector('dialog.dialog[open]');
          const i = d && d.querySelector('input');
          return { open: !!d, val: i ? i.value : '', ro: i ? i.readOnly : null, focused: i === document.activeElement };
        }, KEY);
        check(keptOnErr.open && keptOnErr.val === `https://pubky.app/profile/${KEY}` && keptOnErr.ro === false && keptOnErr.focused, `${at} /playlists: Open shared link keeps dialog, text, and focus on resolve failure (${JSON.stringify(keptOnErr)})`);

        // Retry with same preserved link succeeds -> opens the person's page, as Search does
        resolveMode = 'ok';
        if (keptOnErr.open) {
          await openBtn.click();
        } else {
          await page.locator('#plnew').tap();
          await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
          await inp.fill(`https://pubky.app/profile/${KEY}`);
          await openBtn.click();
        }
        await page.waitForFunction((k) => location.pathname === `/person/${k}`, KEY, { timeout: 5000 });
        await page.locator('[data-pshared]').first().waitFor({ timeout: 5000 });
        check(await page.locator('[data-pshared]').first().isVisible(), `${at}: https://pubky.app/profile/<key> opens /person/<key>`);

        // pk:<key> -> opens /person/<key>
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        await page.locator('#plnew').tap();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
        await inp.fill(`pk:${KEY}`);
        await openBtn.click();
        await page.waitForFunction((k) => location.pathname === `/person/${k}`, KEY, { timeout: 5000 });
        await page.locator('[data-pshared]').first().waitFor({ timeout: 5000 });
        check(await page.locator('[data-pshared]').first().isVisible(), `${at}: pk:<key> opens /person/<key>`);

        // PUBKY://<key>/pub/social/v1/posts/<id> -> opens /shared/<key>/<id>
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        await page.locator('#plnew').tap();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
        await inp.fill(`PUBKY://${KEY}/pub/social/v1/posts/${SHID}`);
        await openBtn.click();
        await page.waitForFunction(([k, id]) => location.pathname === `/shared/${k}/${id}`, [KEY, SHID], { timeout: 5000 });
        await page.locator('#shplay').waitFor({ timeout: 5000 });
        check(await page.locator('#shplay').isVisible(), `${at}: PUBKY://.../posts/<id> opens Shared collection`);
        await page.screenshot({ path: path.join(SHOTS, `${at}-open-shared-link.png`) });

        // Cancel while resolving ignores late response
        await fx.go(page, '/playlists');
        await page.waitForSelector('#plnew');
        resolveMode = 'hold';
        await page.locator('#plnew').tap();
        await page.locator('.popover.menu:not([hidden]) button', { hasText: 'Open shared link' }).click();
        await inp.fill(`PUBKY://${KEY}/pub/social/v1/posts/${SHID}`);
        await openBtn.click();
        await page.waitForFunction(() => document.querySelector('dialog.dialog button.primary')?.getAttribute('aria-busy') === 'true', null, { timeout: 5000 });
        for (let i = 0; i < 100 && !relHeld; i++) await page.waitForTimeout(20);
        check(!!relHeld, `${at}: held /shared/resolve request reached route`);
        await page.locator('dialog.dialog [data-ci="-1"]').click();
        await fx.landed(page, /\/v1\/shared\/resolve$/, relHeld);
        relHeld = null;
        await page.waitForTimeout(50);
        const pathAfterCancel = await page.evaluate(() => location.pathname);
        check(pathAfterCancel === '/playlists', `${at}: cancelling Open shared link mid-flight stays on /playlists (${pathAfterCancel})`);
        check(!state.errors.length, `${at} openSharedLink: no page errors (${state.errors.join('; ')})`);
      } finally { if (relHeld) relHeld(); await context.close(); }
    }
    // Radio's search box has a name too, an empty one's Search says what to type by that name,
    // and on phones the search row stays on one line, search results appear above saved stations,
    // and station names wrap up to two lines instead of clipping to a dozen characters.
    {
      const { page, context } = await fx.create(browser, 360, { mobile: true, fixtures: { '/radio/stations': { body: { stations: [] } } } });
      try {
        await fx.go(page, '/radio');
        await page.waitForSelector('#rsearch');
        const r = await page.evaluate(() => ({ label: document.querySelector('#rq').getAttribute('aria-label'), off: document.querySelector('#rsearch').disabled, hint: document.querySelector('#rsearch').title }));
        check(r.label === 'Station search' && r.off && r.hint === 'Type in “Station search” first', `360 /radio: the search box is named and an empty one's Search says "${r.hint}"`);
      } finally { await context.close(); }
    }
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const saved = [
        { id: 'st1', name: 'SomaFM Groove Salad', url: 'https://ice.somafm.com/groovesalad', homepage: 'https://somafm.com', tags: ['ambient', 'drum-and-bass-superlong'], country: 'US', bitrate: 128 },
        { id: 'st2', name: 'Radio Paradise Main Mix', url: 'https://stream.radioparadise.com/flac', tags: ['eclectic'], country: 'US', bitrate: 320 },
      ];
      const found = [
        { id: 'st3', name: 'Jazz24 Seattle Public Radio', url: 'https://live.wostreaming.net/jazz24', homepage: 'https://jazz24.org', tags: ['jazz'], country: 'US', bitrate: 128 },
      ];
      const { page, context } = await fx.create(browser, width, { mobile: true, fixtures: { '/radio/stations': { body: { stations: saved } }, '/radio/search': { body: { stations: found } } } });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await page.setViewportSize({ width, height: 640 });
        await fx.go(page, '/radio');
        await page.waitForSelector('[data-st-row]');
        const pre = await page.evaluate(() => {
          const rq = document.querySelector('#rq').getBoundingClientRect();
          const rs = document.querySelector('#rsearch').getBoundingClientRect();
          const savRow = document.querySelector('[data-st-row]');
          const nm = savRow.querySelector('.name');
          const nr = nm.getBoundingClientRect();
          const ns = getComputedStyle(nm);
          const lineH = parseFloat(ns.lineHeight) || parseFloat(ns.fontSize) * 1.35;
          const hit = (el, dx = 0) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const h = document.elementFromPoint(r.left + r.width / 2 + dx, r.top + r.height / 2);
            return !!h && (h === el || el.contains(h));
          };
          const del = savRow.querySelector('[data-st-del]');
          const home = savRow.querySelector('a.icon-btn');
          const grow = savRow.querySelector('.grow');
          const sub = savRow.querySelector('.sub');
          return {
            rqTop: rq.top, rsTop: rs.top, rqH: rq.height, rsH: rs.height,
            whiteSpace: ns.whiteSpace, clamp: ns.webkitLineClamp, nameH: nr.height, lineH,
            subFits: sub.scrollWidth <= grow.clientWidth + 1 && sub.getBoundingClientRect().right <= del.getBoundingClientRect().left + 1,
            savPlay: hit(savRow.querySelector('[data-st-play]')),
            savDel: hit(del) && hit(del, del.getBoundingClientRect().width / 2 + 2),
            savHome: hit(home) && hit(home, -(home.getBoundingClientRect().width / 2 + 4)),
            sw: document.documentElement.scrollWidth, vw: innerWidth,
          };
        });
        check(Math.abs(pre.rqTop - pre.rsTop) <= 4 && pre.rqH >= 44 && pre.rsH >= 44, `${at} /radio: search input and Search share one 44 px row (${pre.rqTop.toFixed(0)} vs ${pre.rsTop.toFixed(0)})`);
        check(pre.whiteSpace === 'normal' && pre.clamp === '2' && pre.nameH > pre.lineH * 1.4 && pre.nameH <= pre.lineH * 2.4 && pre.subFits && pre.sw <= pre.vw, `${at} /radio: station names and tags wrap cleanly without sideways overflow (${pre.nameH.toFixed(1)}/${pre.lineH.toFixed(1)} px, clamp ${pre.clamp}, subFits ${pre.subFits}, ${pre.sw}/${pre.vw})`);
        check(pre.savPlay && pre.savDel && pre.savHome, `${at} /radio: saved station Play, Remove and Homepage keep distinct touch layers`);
        await page.locator('#rq').fill('jazz');
        await page.locator('#rsearch').tap();
        await page.waitForFunction(() => [...document.querySelectorAll('#main .section-head h3')].some((h) => h.textContent.includes('Results for')));
        // Emptying #rq clears the search results
        await page.locator('#rq').fill('');
        await page.waitForFunction(() => ![...document.querySelectorAll('#main .section-head h3')].some((h) => h.textContent.includes('Results for')), null, { timeout: 3000 }).catch(() => {});
        check(!(await page.evaluate(() => [...document.querySelectorAll('#main .section-head h3')].some((h) => h.textContent.includes('Results for')))) && (await page.locator('[data-st-row][data-st-saved]').count()) === 2, `${at} /radio: emptying #rq clears search results`);
        await page.locator('#rq').fill('jazz');
        await page.locator('#rsearch').tap();
        await page.waitForFunction(() => [...document.querySelectorAll('#main .section-head h3')].some((h) => h.textContent.includes('Results for')));
        const after = await page.evaluate(() => {
          const hs = [...document.querySelectorAll('#main .section-head h3')];
          const resH = hs.find((h) => h.textContent.includes('Results for'));
          const savH = hs.find((h) => h.textContent.includes('Saved stations'));
          const resRow = resH.closest('section').querySelector('[data-st-row]');
          const pl = document.querySelector('.player');
          const hit = (el, dx = 0) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const h = document.elementFromPoint(r.left + r.width / 2 + dx, r.top + r.height / 2);
            return !!h && (h === el || el.contains(h));
          };
          const save = resRow.querySelector('[data-st-save]');
          const home = resRow.querySelector('a.icon-btn');
          return {
            resTop: resH.getBoundingClientRect().top,
            savTop: savH.getBoundingClientRect().top,
            rowBottom: resRow.getBoundingClientRect().bottom,
            playerTop: pl ? pl.getBoundingClientRect().top : innerHeight,
            hitPlay: hit(resRow.querySelector('[data-st-play]')),
            hitSave: hit(save) && hit(save, save.getBoundingClientRect().width / 2 + 2),
            hitHome: hit(home) && hit(home, -(home.getBoundingClientRect().width / 2 + 4)),
            sw: document.documentElement.scrollWidth,
            vw: innerWidth,
          };
        });
        check(after.resTop < after.savTop, `${at} /radio: search results appear above Saved stations (${after.resTop.toFixed(0)} < ${after.savTop.toFixed(0)})`);
        check(after.rowBottom <= after.playerTop + 1, `${at} /radio: first search result is visible above the mini player (${after.rowBottom.toFixed(0)} <= ${after.playerTop.toFixed(0)})`);
        check(after.hitPlay && after.hitSave && after.hitHome && after.sw <= after.vw, `${at} /radio: station row controls stay separate tap targets without overflow`);
      } finally { await context.close(); }
    }
    // A saved station that the directory now lists with a new address: its result row plays and saves
    // the new address, its saved row the old one. On a later visit the saved stations are first again.
    {
      const old = { id: 'st1', name: 'Jazz FM', url: 'https://old.example.com/jazz', tags: [], country: 'GB', bitrate: 128 };
      const now = { ...old, url: 'https://new.example.com/jazz' };
      const { page, context } = await fx.create(browser, 360, { mobile: true, fixtures: { '/radio/search': { body: { stations: [now] } } } });
      const puts = [];
      await context.route('**/v1/radio/stations', (r) => { if (r.request().method() === 'PUT') { puts.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true } }); } return r.fulfill({ json: { stations: [old] } }); });
      try {
        await fx.go(page, '/radio');
        await page.waitForSelector('[data-st-row]');
        await page.locator('#rq').fill('jazz');
        await page.locator('#rsearch').tap();
        await page.waitForSelector('[data-st-save]');
        // (Play and the row itself start the row's own address: the result's, then the saved one's)
        const src = () => page.evaluate(() => pmPlayer.now().src);
        const played = async (how, want) => { await how(); for (let i = 0; i < 60 && !(await src()).includes(want); i++) await page.waitForTimeout(50); return (await src()) || 'nothing'; };
        const other = () => page.evaluate(() => { document.querySelector('#browser').src = 'data:,'; });
        const byPlay = await played(() => page.locator('[data-st-row]:not([data-st-saved]) [data-st-play]').tap(), now.url); await other();
        const byRow = await played(() => page.locator('[data-st-row]:not([data-st-saved]) .name').tap(), now.url); await other();
        const bySaved = await played(() => page.locator('[data-st-row][data-st-saved] [data-st-play]').tap(), old.url); await other();
        check(byPlay === now.url && byRow === now.url && bySaved === old.url, `360 /radio: a result plays the result's address, a saved station its own (${[byPlay, byRow, bySaved].join(', ')})`);
        await page.locator('[data-st-save]').tap();
        for (let i = 0; i < 60 && !puts.length; i++) await page.waitForTimeout(50);
        check(puts.length === 1 && puts[0].url === now.url, `360 /radio: Save on a result keeps the result's address, not the saved one's (${puts.map((x) => x.url)})`);
        const heads = () => page.evaluate(() => [...document.querySelectorAll('#main .section-head h3')].map((h) => h.textContent.split(' ')[0]).join(','));
        const searched = await heads();
        await page.evaluate(() => { history.pushState(null, '', '/queue'); dispatchEvent(new PopStateEvent('popstate')); });
        await page.waitForFunction(() => !document.querySelector('#rq'));
        await page.goBack();
        await page.waitForSelector('[data-st-row]');
        const later = await heads();
        check(searched === 'Results,Saved' && later === 'Saved,Results', `360 /radio: results come first after a search, the saved stations on a later visit (${searched} -> ${later})`);
      } finally { await context.close(); }
    }
    {
      const { page, context } = await fx.create(browser, 1024, { collections: [fx.summary], fixtures: { '/radio/stations': { body: { stations: [] } } } });
      try {
        await fx.go(page, '/playlists');
        await page.waitForSelector('#pllist.grid [data-pl]');
        const desktopOk = await page.evaluate(() => !!document.querySelector('#plnew') && !!document.querySelector('#pllist.grid [data-pl]'));
        check(desktopOk, '1024 px desktop renders #plnew and collections in cover grid');
        await fx.go(page, '/radio');
        await page.waitForSelector('#rq');
        const rqW = await page.locator('#rq').evaluate((el) => el.getBoundingClientRect().width);
        check(Math.abs(rqW - 360) <= 1, `1024 px desktop keeps Radio search box at 360 px (${rqW.toFixed(0)} px)`);
      } finally { await context.close(); }
    }
    // Radio keyboard focus across Search, Save, Remove and Escape clear
    {
      let saved = [
        { id: 'st1', name: 'Saved One', url: 'https://one.example.com/s', tags: [], country: 'US', bitrate: 128 },
        { id: 'st2', name: 'Saved Two', url: 'https://two.example.com/s', tags: [], country: 'US', bitrate: 128 },
      ];
      const found = [
        { id: 'st3', name: 'Found Jazz', url: 'https://jazz.example.com/s', tags: [], country: 'US', bitrate: 128 },
      ];
      const { page, context, state } = await fx.create(browser, 1024, { fixtures: { '/radio/search': { body: { stations: found } } } });
      await context.route(/\/v1\/radio\/stations(\/|$)/, (r) => {
        if (r.request().method() === 'PUT') {
          const st = r.request().postDataJSON();
          if (!saved.some((x) => x.id === st.id)) saved = [...saved, st];
          return r.fulfill({ json: { ok: true } });
        }
        if (r.request().method() === 'DELETE') {
          const id = r.request().url().split('/').pop();
          saved = saved.filter((x) => x.id !== id);
          return r.fulfill({ json: { ok: true } });
        }
        return r.fulfill({ json: { stations: saved } });
      });
      try {
        await fx.go(page, '/radio');
        await page.waitForSelector('#rq');
        await page.focus('#rq');
        await page.keyboard.type('jazz');
        const preImeHits = state.hits.filter((h) => h.v === '/radio/search').length;
        await page.evaluate(() => document.getElementById('rq').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })));
        await page.waitForTimeout(80);
        check(state.hits.filter((h) => h.v === '/radio/search').length === preImeHits, '1024 /radio: IME Enter (keyCode 229) in #rq does not search');
        await page.keyboard.press('Enter');
        await page.waitForSelector('[data-st-row="st3"]:not([data-st-saved]) [data-st-save="st3"]');
        check((await page.evaluate(() => document.activeElement?.id)) === 'rq', '1024 /radio: Enter in #rq keeps focus on #rq');
        await page.focus('[data-st-row="st3"]:not([data-st-saved]) [data-st-save="st3"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('[data-st-row="st3"]:not([data-st-saved]) [data-st-save="st3"]'));
        const afterSave = await page.evaluate(() => document.activeElement?.closest('[data-st-row]:not([data-st-saved])')?.dataset.stRow + ':' + document.activeElement?.getAttribute('data-st-play'));
        check(afterSave === 'st3:st3', `1024 /radio: Save moves focus to that result row's Play (${afterSave})`);
        await page.focus('[data-st-row="st1"][data-st-saved] [data-st-del="st1"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('[data-st-row="st1"][data-st-saved] [data-st-del="st1"]'));
        const afterDel = await page.evaluate(() => document.activeElement?.getAttribute('data-st-del'));
        check(afterDel === 'st2', `1024 /radio: Remove moves focus to next saved station's Remove (${afterDel})`);
        // A held Enter on Remove takes one station out, not the next ones; on Save it saves, and starts nothing
        saved = Array.from({ length: 4 }, (_, i) => ({ id: `h${i}`, name: `Held ${i}`, url: `https://h${i}.example.com/s`, tags: [], country: 'US', bitrate: 128 }));
        await page.click('#rsearch');
        await page.waitForSelector('[data-st-del="h3"]');
        const hold = async (sel, gone) => { await page.focus(sel); await page.keyboard.down('Enter'); await page.waitForFunction((s) => !document.querySelector(s), gone, { timeout: 4000 }).catch(() => {}); for (let i = 0; i < 8; i++) { await page.keyboard.down('Enter'); await page.waitForTimeout(40); } await page.keyboard.up('Enter'); await page.waitForTimeout(150); };
        await hold('[data-st-del="h0"]', '[data-st-del="h0"]');
        check(saved.length === 3 && (await page.locator('[data-st-del]').count()) === 3, `1024 /radio: a held Enter on Remove takes one station out (4 -> ${saved.length})`);
        const src = () => page.evaluate(() => pmPlayer.now().src);
        await page.evaluate(() => { document.querySelector('#browser').src = 'data:,'; });
        const before = await src();
        await hold('#rresults [data-st-save="st3"]', '#rresults [data-st-save="st3"]');
        const onPlay = await page.evaluate(() => document.activeElement?.dataset.stPlay);
        check(saved.some((x) => x.id === 'st3') && onPlay === 'st3' && (await src()) === before, `1024 /radio: a held Enter on Save saves the station and starts nothing (${saved.length} saved, on ${onPlay}'s Play, playing ${(await src()) || 'nothing'})`);
        // The box emptied: the results go, the box stays the same one, and a search still running ends:
        // the next one runs at once and the old answer stays away
        await page.evaluate(() => { document.querySelector('#rq').dataset.before = ''; });
        await page.fill('#rq', '');
        await page.waitForFunction(() => !document.querySelector('#rresults'), null, { timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(150);
        check(await page.evaluate(() => !document.querySelector('#rresults') && document.querySelector('#rq').hasAttribute('data-before')), '1024 /radio: emptying the box takes the results away and leaves the box in place');
        let letFound; let asked = 0;
        await context.route(/\/v1\/radio\/search/, async (r) => { if (++asked === 1) await new Promise((res) => { letFound = res; }); return r.fulfill({ json: { stations: found } }).catch(() => {}); });
        await page.fill('#rq', 'late'); await page.press('#rq', 'Enter');
        for (let i = 0; i < 80 && !asked; i++) await page.waitForTimeout(25);
        await page.fill('#rq', 'jazz'); await page.press('#rq', 'Enter');
        const head = () => page.locator('#rresults h3').allTextContents().then((x) => x.join());
        for (let i = 0; i < 80 && !(await head()); i++) await page.waitForTimeout(25);
        const first = await head(); letFound(); await page.waitForTimeout(300);
        check(asked === 2 && /jazz/.test(first) && (await head()) === first, `1024 /radio: a search corrected while the first one runs is the one shown (${asked} asked, ${first} -> ${await head()})`);
        await context.unroute(/\/v1\/radio\/search/);
        await page.fill('#rq', 'jazz'); await page.click('#rsearch'); await page.waitForSelector('#rresults');
        await page.focus('#rq');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => ![...document.querySelectorAll('#main .section-head h3')].some((h) => h.textContent.includes('Results for')));
        check((await page.inputValue('#rq')) === '' && !(await page.evaluate(() => [...document.querySelectorAll('#main .section-head h3')].some((h) => h.textContent.includes('Results for')))) && (await page.evaluate(() => document.activeElement?.id)) === 'rq', '1024 /radio: Escape in #rq clears results and keeps focus on #rq');
        check(!state.errors.length, `1024 /radio keyboard: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // The desktop layout keeps its compact buttons.
    const { page, context } = await fx.create(browser, 1024, {});
    try {
      await fx.go(page, '/settings/library');
      await page.waitForSelector('#scan');
      const h = await page.locator('#scan').evaluate((el) => el.getBoundingClientRect().height);
      check(h < 44, `1024 px desktop keeps its compact Scan now (${h.toFixed(1)} px)`);
    } finally { await context.close(); }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
