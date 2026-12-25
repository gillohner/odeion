// On a phone every way back and the top bar's Help and Install buttons are full 44 px targets,
// and the larger tap area of Back does not move the page: the button keeps its size and margins.
// Real candidate assets, isolated responses: node tools/ui-phone-back-targets.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-back-targets-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

// One library album page, so the item page's Back (in its bar with the breadcrumbs) is shown.
const album = { uri: null, source: 'library', source_id: '7', plays_from: { service: 'library', label: 'Your library' }, connect: [], reading: false, pending: false, albums: [], versions: [], also_on: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library', image: null, tags: [],
  kind: 'album', id: 'lib-7', target: { album_id: 7 }, title: 'Journey', artist: { name: 'Sefa', id: 'lib-11' }, album: null, year: 2020,
  songs: [{ no: 1, title: fx.track.title, artist: 'Sefa', artist_id: 'lib-11', duration_ms: 240000, uri: null, track_id: 1, id: 'lib-1', page: 'lib-1' }], about: [], about_text: null, image_credit: null };
const fixtures = {
  '/item/album/lib-7': { body: album },
  '/item/album/lib-7/extras': { body: { collections: [], related: [], concerts: [], similar: [] } },
  // An album none of your services has: its songs section offers Connect TIDAL, to TIDAL's own panel
  '/item/album/mb-nowhere': { body: { ...album, id: 'mb-nowhere', source_id: 'musicbrainz', source: 'MusicBrainz', target: { uri: 'https://musicbrainz.org/release-group/5b11f4ce-a62d-471e-81fc-a69a8278c7da' }, title: 'Nowhere Yet', plays_from: null, songs: [], connect: ['tidal'] } },
  '/sources': { body: [{ id: 'tidal', name: 'TIDAL', description: '', status: 'ready', enabled: true }] },
};

const box = (page, selector) => page.locator(selector).first().evaluate((el) => {
  const b = el.getBoundingClientRect();
  return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height };
});
const big = (b) => b.width >= 44 && b.height >= 44;
const size = (b) => `${b.width.toFixed(1)}×${b.height.toFixed(1)}`;

// The span that a touch reaches the button in, through its centre: what the finger can hit, which
// can be larger than the visible button.
const reach = (page, selector) => page.locator(selector).first().evaluate((el) => {
  const b = el.getBoundingClientRect();
  const cx = b.left + b.width / 2;
  const cy = b.top + b.height / 2;
  const on = (x, y) => { const hit = document.elementFromPoint(x, y); return !!hit && (hit === el || el.contains(hit)); };
  const out = (step, x, y) => { let d = 0; while (d < 60 && on(x + step[0] * (d + 0.5), y + step[1] * (d + 0.5))) d += 0.5; return d; };
  return { width: out([-1, 0], cx, cy) + out([1, 0], cx, cy), height: out([0, -1], cx, cy) + out([0, 1], cx, cy), top: cy - out([0, -1], cx, cy), bottom: cy + out([0, 1], cx, cy) };
});

// A real touch at the bottom edge of what the finger can hit, outside the visible button.
async function tapReachEdge(page, selector) {
  const b = await page.locator(selector).first().boundingBox();
  const r = await reach(page, selector);
  await page.touchscreen.tap(b.x + b.width / 2, r.bottom - 1.5);
}

// The button keeps the margins it has on main, so nothing around it moves (tools/ui-setup.js holds
// the item page's bar to the same).
const margins = (page, selector) => page.locator(selector).first().evaluate((el) => { const cs = getComputedStyle(el); return `${cs.marginTop} ${cs.marginBottom}`; });

// The content below a Back button starts where it did with the old button (most: the old distance
// from the top of the button's container, measured on the previous layout), not lower.
async function noPush(page, selector, at, most) {
  const r = await page.locator(selector).first().evaluate((el) => {
    const main = document.querySelector('#main');
    const box = el.parentElement;
    const top = box.getBoundingClientRect().top + parseFloat(getComputedStyle(box).paddingTop);
    const b = el.getBoundingClientRect();
    let next = el.nextElementSibling;
    while (next && !next.getClientRects().length) next = next.nextElementSibling;
    return { below: next ? next.getBoundingClientRect().top - top : null, top: b.top, mainTop: main.getBoundingClientRect().top };
  });
  check(r.below !== null && r.below <= most, `${at}: the page below starts ${r.below.toFixed(1)} px down (at most ${most})`);
  check(r.top >= r.mainTop, `${at}: the button stays inside the page`);
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true, fixtures });
      state.collections = [fx.summary];
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });

        // The top bar: Help (and Install in a browser) match the 44 px account button.
        await fx.go(page, '/library');
        await page.waitForSelector('.topbar .fb-help');
        const top = await page.evaluate(() => [...document.querySelectorAll('.topbar .fb-help, .topbar #installbtn, .topbar #me')]
          .filter((el) => el.getClientRects().length)
          .map((el) => { const b = el.getBoundingClientRect(); return { label: el.getAttribute('aria-label'), width: b.width, height: b.height, left: b.left, right: b.right }; }));
        const want = android ? 2 : 3;
        check(top.length === want, `${at}: ${want} top bar buttons shown (${top.map((b) => b.label).join(', ')})`);
        check(top.every(big), `${at}: top bar buttons at least 44 px (${top.map((b) => `${b.label}: ${size(b)}`).join(', ')})`);
        check(top.every((b) => b.left >= 0 && b.right <= width), `${at}: top bar buttons inside the screen`);
        const search = await box(page, '.topbar .search');
        check(search.width >= 120, `${at}: the search field keeps room to type (${search.width.toFixed(0)} px)`);
        check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways overflow`);
        await page.screenshot({ path: path.join(SHOTS, `topbar-${at}.png`), clip: { x: 0, y: 0, width, height: 80 } });
        // 42 px below its top: past the bottom of the old 36 px button, so this press needs the 44 px one
        // (a mouse press, since a touch there is snapped onto a nearby button anyway).
        const help = await page.locator('.topbar .fb-help').first().boundingBox();
        check(await page.evaluate(([x, y]) => { const h = document.elementFromPoint(x, y); return !!h && !!h.closest('.fb-help'); }, [help.x + help.width / 2, help.y + 42]), `${at}: Help reaches 42 px below its top`);
        await page.mouse.click(help.x + help.width / 2, help.y + 42);
        await page.waitForSelector('.topbar .fb-help[aria-expanded="true"]', { timeout: 3000 }).catch(() => {});
        check(await page.locator('.topbar .fb-help[aria-expanded="true"]').count() === 1, `${at}: one press near Help's bottom edge opens Help`);
        await page.keyboard.press('Escape');

        // A playlist page's Back.
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#main > .back');
        const pl = await reach(page, '#main > .back');
        check(big(pl), `${at} collection: Back takes a 44 px tap (${size(pl)})`);
        check(await margins(page, '#main > .back') === '0px 14px', `${at} collection: Back keeps its margins`);
        await noPush(page, '#main > .back', `${at} collection Back`, 51);
        await page.screenshot({ path: path.join(SHOTS, `playlist-${at}.png`) });
        await tapReachEdge(page, '#main > .back');
        await page.waitForFunction(() => !location.pathname.startsWith('/playlist/'));
        check(true, `${at} collection: one edge tap goes back (${await page.evaluate(() => location.pathname)})`);

        // An item page's Back, in the bar with its breadcrumbs.
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('#main .pagebar > .back');
        const item = await reach(page, '#main .pagebar > .back');
        check(big(item), `${at} album: Back takes a 44 px tap (${size(item)})`);
        check(await margins(page, '#main .pagebar > .back') === '0px 0px', `${at} album: Back keeps its margins`);
        check(await page.evaluate(() => getComputedStyle(document.querySelector('#main .pagebar')).marginBottom) === '14px', `${at} album: the bar keeps its 14 px gap below`);
        await noPush(page, '#main .pagebar', `${at} album bar`, 43);
        await page.screenshot({ path: path.join(SHOTS, `album-${at}.png`) });
        await tapReachEdge(page, '#main .pagebar > .back');
        await page.waitForFunction(() => !location.pathname.startsWith('/album/'));
        check(true, `${at} album: one edge tap goes back (${await page.evaluate(() => location.pathname)})`);

        // A Settings panel's Back.
        await fx.go(page, '/settings/device');
        await page.waitForSelector('#set-device .set-back');
        const set = await reach(page, '#set-device .set-back');
        check(big(set), `${at} settings: Back takes a 44 px tap (${size(set)})`);
        check(await margins(page, '#set-device .set-back') === '0px 8px', `${at} settings: Back keeps its margins`);
        await noPush(page, '#set-device .set-back', `${at} settings Back`, 37);
        await page.screenshot({ path: path.join(SHOTS, `settings-${at}.png`) });
        await tapReachEdge(page, '#set-device .set-back');
        await page.waitForFunction(() => location.pathname !== '/settings/device');
        check(true, `${at} settings: one edge tap goes back (${await page.evaluate(() => location.pathname)})`);
        // Direct entry (navDepth === 0) pushes /settings so system Back returns to the panel instead of exiting
        await page.goBack();
        await page.waitForFunction(() => location.pathname === '/settings/device', null, { timeout: 3000 }).catch(() => {});
        check(await page.evaluate(() => location.pathname) === '/settings/device', `${at} settings direct-entry Back returns to panel (${await page.evaluate(() => location.pathname)})`);

        // A Settings › Music services panel's Back (a phone shows each Settings tab as its own page).
        await fx.go(page, '/settings/services');
        await page.waitForSelector('#set-services [data-tabs-back]');
        const src = await reach(page, '#set-services [data-tabs-back]');
        check(big(src), `${at} settings services: Back takes a 44 px tap (${size(src)})`);
        check(await margins(page, '#set-services [data-tabs-back]') === '0px 8px', `${at} settings services: Back keeps its margins`);
        await noPush(page, '#set-services [data-tabs-back]', `${at} settings services Back`, 37);
        await page.screenshot({ path: path.join(SHOTS, `sources-${at}.png`) });
        await tapReachEdge(page, '#set-services [data-tabs-back]');
        await page.waitForFunction(() => location.pathname === '/settings' && !!document.querySelector('#main .set-nav'));
        check(true, `${at} settings services: one edge tap goes back to the Settings list`);

        // An album's Connect TIDAL opens Settings › Music services with TIDAL expanded, and its "‹ Settings"
        // opens the Settings list in its place so phone Back returns to the album.
        await fx.go(page, '/album/mb-nowhere');
        await page.locator('#isongs').getByText('Connect TIDAL').click();
        await page.waitForSelector('#set-services [data-tabs-back]');
        const depth = await page.evaluate(() => history.length);
        if (width === 360) await page.screenshot({ path: path.join(SHOTS, `connect-tidal-${at}.png`) });
        await page.locator('#set-services [data-tabs-back]').click();
        await page.waitForFunction(() => location.pathname !== '/settings/services');
        await page.waitForSelector('#main .set-nav [data-stab="services"]').catch(() => {});
        const list = await page.evaluate(() => ({ path: location.pathname, tabs: document.querySelectorAll('#main .set-nav [data-stab]').length, panel: !!document.querySelector('#main .settings.has-panel') }));
        check(list.path === '/settings' && list.tabs > 0 && !list.panel, `${at} Connect TIDAL › Settings: opens the Settings list (${list.path}, ${list.tabs} tabs, panel ${list.panel})`);
        check(await page.evaluate(() => history.length) === depth, `${at} Connect TIDAL › Settings: the list takes the panel's place (no new history entry)`);
        if (width === 360) await page.screenshot({ path: path.join(SHOTS, `connect-tidal-back-${at}.png`) });
        await page.goBack();
        await page.waitForFunction(() => location.pathname !== '/settings', null, { timeout: 3000 }).catch(() => {});
        check(await page.evaluate(() => location.pathname) === '/album/mb-nowhere', `${at} Connect TIDAL › Settings › Back: returns to the album (${await page.evaluate(() => location.pathname)})`);

        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // A long name to go back to stays on one line, cut with …: the button keeps its height and its
    // place, the page below doesn't move down, and the button still reads the whole name.
    const LONG = 'Late night drives through the city with the windows down and nowhere to be';
    const longFix = { ...fixtures, '/playlists/c1': { body: { ...fx.detail, summary: { ...fx.summary, name: LONG }, playlist: { ...fx.detail.playlist, name: LONG } } } };
    const oneLine = (page, selector) => page.locator(selector).first().evaluate((el) => {
      const l = el.querySelector('.back-l'); const b = el.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(l || el).lineHeight);
      return { text: el.textContent.trim(), height: b.height, labelHeight: l ? l.getBoundingClientRect().height : b.height, lh, left: b.left, right: b.right, cut: !!l && l.scrollWidth > l.clientWidth && getComputedStyle(l).textOverflow === 'ellipsis', wide: document.documentElement.scrollWidth - innerWidth };
    });
    for (const width of [360, 412]) for (const android of [false, true]) {
      const at = `${android ? 'android' : 'browser'}-${width}`;
      const { page, context, state } = await fx.create(browser, width, { mobile: true, fixtures: longFix });
      try {
        if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#main .srow a[href*="/album/"]');
        // (the row's album name: a tap plays on a phone, so open it as a keyboard or screen reader would)
        await page.locator('#main .srow a[href*="/album/"]').first().evaluate((a) => a.click());
        await page.waitForSelector('#main .pagebar > .back');
        const r = await oneLine(page, '#main .pagebar > .back');
        check(r.text === LONG, `${at} album from a long-named collection: Back reads the whole name (${r.text.slice(0, 30)}…)`);
        check(r.labelHeight <= r.lh * 1.5, `${at} album: Back's name stays on one line (${r.labelHeight.toFixed(1)} px, line ${r.lh} px)`);
        check(r.cut, `${at} album: Back's name is cut with …`);
        check(r.left >= 0 && r.right <= width && r.wide <= 0, `${at} album: Back inside the screen, no sideways overflow (${r.left.toFixed(1)}–${r.right.toFixed(1)}, ${r.wide})`);
        await noPush(page, '#main .pagebar', `${at} album bar under a long Back`, 43);
        await page.screenshot({ path: path.join(SHOTS, `long-back-album-${at}.png`) });
        await page.locator('#main .pagebar > .back').first().click();
        await page.waitForFunction(() => location.pathname.startsWith('/playlist/'));
        check(true, `${at} album: the long Back still goes back (${await page.evaluate(() => location.pathname)})`);
        // A page whose Back sits on its own (a playlist's), with as long a name as a search's "Results for …"
        await page.waitForSelector('#main > .back');
        await page.locator('#main > .back').first().evaluate((b, t) => { const l = b.querySelector('.back-l') || [...b.childNodes].reverse().find((n) => n.nodeType === 3); l.textContent = t; }, `Results for “${LONG}”`);
        const p = await oneLine(page, '#main > .back');
        check(p.labelHeight <= p.lh * 1.5 && p.cut, `${at} collection: a long Back stays on one line, cut with … (${p.labelHeight.toFixed(1)} px)`);
        check(p.left >= 0 && p.right <= width && p.wide <= 0, `${at} collection: Back inside the screen (${p.left.toFixed(1)}–${p.right.toFixed(1)}, ${p.wide})`);
        await noPush(page, '#main > .back', `${at} collection under a long Back`, 51);
        check(!state.errors.length, `${at} long Back: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // At 200 % text size on a phone (both WebView text-size-adjust and inline font scaling),
    // .pagebar .back and .back-l scale their line-height with the text instead of clipping
    // descenders ("Journey" -> "Journev") at a fixed 20 px line-height.
    const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
    const zoomed = await chromium.launch({ args: ZOOM_ARGS });
    try {
      for (const [mode, useTextZoom] of [['text-zoom-200', true], ['font-scale-200', false]]) {
        const b = useTextZoom ? zoomed : browser;
        const { page, context, state } = await fx.create(b, 360, { mobile: true, fixtures });
        try {
          await fx.go(page, '/song/lib-1');
          await page.waitForSelector('#main .pagebar > .back .back-l');
          if (useTextZoom) {
            await page.addStyleTag({ content: 'html { -webkit-text-size-adjust: 200%; text-size-adjust: 200%; }' });
            await page.waitForTimeout(100);
          } else {
            await page.evaluate(() => {
              const all = [document.documentElement, ...document.querySelectorAll('body, body *')];
              const fs = all.map((e) => parseFloat(getComputedStyle(e).fontSize));
              all.forEach((e, i) => { e.style.fontSize = `${fs[i] * 2}px`; });
            });
          }
          const scaled = await page.locator('#main .pagebar > .back').evaluate((btn) => {
            const l = btn.querySelector('.back-l');
            const cs = getComputedStyle(l);
            const rect = l.getBoundingClientRect();
            return { fs: parseFloat(cs.fontSize), lh: parseFloat(cs.lineHeight), h: rect.height, sh: l.scrollHeight, wide: document.documentElement.scrollWidth - innerWidth };
          });
          check(scaled.lh >= scaled.fs * 1.3 && scaled.sh <= scaled.h + 1 && scaled.wide <= 0, `360 at ${mode}: item page Back keeps full line height without clipping descenders (${JSON.stringify(scaled)})`);
          if (!useTextZoom) await page.screenshot({ path: path.join(SHOTS, 'back-360-zoom.png') });
          check(!state.errors.length, `360 at ${mode}: no page errors (${state.errors.join('; ')})`);
        } finally { await context.close(); }
      }
    } finally { await zoomed.close(); }
    // These rules belong to the phone layout: the desktop layout keeps its compact Back and top bar.
    const { page, context } = await fx.create(browser, 1024, { fixtures });
    try {
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#main > .back');
      check((await reach(page, '#main > .back')).height < 44, '1024 px desktop keeps its compact Back');
      check((await box(page, '.topbar .fb-help')).height < 44, '1024 px desktop keeps its compact Help');
    } finally { await context.close(); }
  } finally { await browser.close(); }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
