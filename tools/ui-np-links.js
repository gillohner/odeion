// The song and album names in the player bar and in Now playing are real links, like the artist
// names beside them and a song row's title and album: a plain click opens the page inside the app,
// a Ctrl/⌘-click or a middle click opens it in a new tab and leaves this page, the bar and Now
// playing as they were. A Ctrl/⌘-click on the bar's artist opens a tab and does not open Now
// playing. The links keep the boxes the buttons had (the line does not move); a narrow bar cuts
// the artists and the album each in its own box, so the album stays on screen and clickable. On a phone the bar
// stays one tap target and Now playing's song name, tapped, opens the song in the app.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-np-links.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'np-links-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let retried = 0; // (retried: setup loads done again, said in the last line)
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const WIDTHS = [1280, 1024, 768];

const fmt = { kind: 'pcm', rate_hz: 44100, bits: 16, channels: 2 };
const item = { id: 1, uri: 'track:1', title: fx.track.title, artist: 'Sefa, Dr. Peacock', album: 'Journey', duration_ms: 240000 };
const np = { item, index: 0, position_ms: 61000, duration_ms: 240000, source_format: fmt, output_format: fmt, signal_path: { stages: [] }, format: { codec: 'FLAC', lossless: true, service: 'library', preview: false } };
const zones = [{ id: 'kitchen', name: 'Kitchen', output: 'upnp:kitchen', transport: 'playing', queue: [item], queue_index: 0, queue_version: 1, repeat: 'off', shuffle: false, radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 20, muted: false }, now_playing: np }];
const outputs = [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', caps: { hw_volume: 'percent', max_pcm_bits: 24, pcm_rates: [44100] } }];
const SONG_PATH = '/song/lib-1';
const ALBUM_PATH = '/album/lib-7';
// (near a name's start: a narrow bar cuts a long name with "…", and the "…" is the line's, not the link's)
const NEAR_START = { x: 15, y: 6 };
// a new-tab click's own wait for its link, and the time its tab gets after the click
const CLICK_MS = 3000; const TAB_MS = 4000;

const open = async (browser, width) => {
  const { context, page, state } = await fx.create(browser, width, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
  return { context, page, state };
};
const where = (page) => new URL(page.url()).pathname;
const npOpen = (page) => page.evaluate(() => !document.getElementById('nowplaying').hidden);
// (marked before a click: a full reload would lose the mark)
const mark = (page) => page.evaluate(() => { window.__stayed = true; });
const stayed = (page) => page.evaluate(() => window.__stayed === true);
// What the bar shows: its title and line, whether the album link is there, and the page's path
const barSays = (page) => page.evaluate(() => {
  const np = document.querySelector('#np'); const t = np && np.querySelector('.np-title'); const sub = np && np.querySelector('.np-sub');
  return `title "${t ? t.textContent.trim() : '-'}", line "${sub ? sub.textContent.trim() : '-'}", ${document.querySelector('#np [data-np-album]') ? 'album link' : 'no album link'}, at ${location.pathname}`;
}).catch((e) => `unread (${e.message})`);
// once: the page the checks below read (a bar not drawn there fails them). setup: a way back to the
// library between clicks; a bar not drawn in 8 s is noted with what it showed and the page loaded once
// more (a CI runner once had it undrawn for 15 s at 768 px, then the click's wait threw and every
// check after it went unrun)
const toLibrary = async (page, setup = true) => {
  for (let k = 0; k < (setup ? 2 : 1); k++) {
    await fx.go(page, '/library/songs');
    const drawn = await page.waitForSelector('#np [data-np-album]', { timeout: 8000 }).then(() => true, () => false);
    if (drawn) break;
    if (setup && !k) retried++;
    console.log(`note the bar has no album link 8 s after loading the library (${await barSays(page)})${setup && !k ? '; loading it once more' : ''}`);
  }
  await page.waitForTimeout(400);
};
// Whether a link takes a click where the clicks below land (NEAR_START): '' when it does, else why
// not (not drawn, drawn but not shown, disabled, or under something else). Asked again for up to 2 s, as
// Playwright's own click waits: something over the link a moment (a toast fading, the connection
// bar moving, Now playing still sliding in) is not a fail; the reason it last saw is.
const whyNoClick = async (page, sel) => {
  const until = Date.now() + 2000;
  for (;;) {
    const why = await whyNoClickNow(page, sel);
    if (!why || Date.now() >= until) return why;
    await page.waitForTimeout(100);
  }
};
const whyNoClickNow = async (page, sel) => {
  const first = page.locator(sel).first();
  if (!await first.count()) return 'not drawn';
  await first.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
  return page.evaluate(([sel, at]) => {
    const e = document.querySelector(sel); if (!e) return 'not drawn';
    const b = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    if (!e.getClientRects().length || !b.width || !b.height || cs.visibility === 'hidden') return 'drawn but not shown';
    // (Playwright waits for an enabled control too: a disabled one, or one in a disabled part, times out)
    // (the nearest aria-disabled="true"/"false" says it: "false" there ends the walk up, other values don't, as Playwright's does)
    const ad = e.closest('[aria-disabled="true"], [aria-disabled="false"]');
    if (e.matches(':disabled') || (ad && ad.getAttribute('aria-disabled') === 'true')) return 'disabled';
    // (Playwright clicks at exactly this point: a box smaller than it would be missed)
    if (b.width <= at.x || b.height <= at.y) return `smaller than the click's point (${Math.round(b.width)}×${Math.round(b.height)})`;
    const x = b.left + at.x; const y = b.top + at.y;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return `off screen (${Math.round(x)},${Math.round(y)})`;
    const hit = document.elementFromPoint(x, y);
    if (hit && (hit === e || e.contains(hit))) return '';
    const name = (el) => el ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : ''}` : 'nothing';
    return `under ${name(hit)}`;
  }, [sel, NEAR_START]);
};
// a click on a bar or Now playing link that takes it; one that doesn't fails here, with why and what
// the bar shows
const linkThere = async (page, sel, what) => {
  const why = await whyNoClick(page, sel);
  if (why) check(false, `${what}: the link to click takes a click (${why}; ${await barSays(page)})`);
  return !why;
};
// A click or tap that the checks above found possible. Something can still come over the link
// between that check and the click; Playwright then waits 7 s and throws, which ended the script
// (every check after it went unrun). Here it is a fail with what the bar shows, and the run goes on.
const press = async (page, sel, how, opts, what) => {
  try { await page.locator(sel).first()[how](opts); return true; } catch (e) {
    check(false, `${what}: the ${how} goes through (${String(e.message).split('\n')[0]}; ${await barSays(page)})`);
    return false;
  }
};
const openNp = async (page, at) => {
  if (!await linkThere(page, '#np .np-art', `${at}: the bar's cover (it opens Now playing)`)) return;
  if (!await press(page, '#np .np-art', 'click', { position: NEAR_START }, `${at}: the bar's cover (it opens Now playing)`)) return; // the cover opens Now playing
  await page.waitForFunction(() => !document.getElementById('nowplaying').hidden && document.querySelector('#nowplaying [data-np-album]'), null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(300);
};
// A click the browser takes to a new tab: the tab's address, and this page as it was
async function newTab(context, page, sel, how, at) {
  const before = where(page); const wasOpen = await npOpen(page);
  // (a link that does not take a click: no tab, so the check fails, as the rest still run)
  const why = await whyNoClick(page, sel);
  if (why) { console.log(`note ${at}: ${sel} does not take a click: ${why} (${await barSays(page)})`); return { got: null, same: false, before, wasOpen }; }
  await mark(page);
  // The click waits at most CLICK_MS for the link, and the tab gets TAB_MS after the latest click,
  // so a click that goes through late still has its tab caught (and closed), not left open in the
  // context for the checks after it. (Was: a 4 s tab wait beside the page's 7 s click wait.)
  const popup = context.waitForEvent('page', { timeout: CLICK_MS + TAB_MS }).catch(() => null);
  // (a click that does not go through is noted, as above, and fails in the caller's check: no tab)
  const opts = how === 'middle' ? { button: 'middle', position: NEAR_START, timeout: CLICK_MS } : { modifiers: ['Control'], position: NEAR_START, timeout: CLICK_MS };
  let clicked = true;
  try { await page.locator(sel).first().click(opts); } catch (e) {
    clicked = false;
    console.log(`note ${at}: the ${how === 'middle' ? 'middle click' : 'Ctrl+click'} on ${sel} did not go through: ${String(e.message).split('\n')[0]} (${await barSays(page)})`);
  }
  // (waited for also when the click threw: a click that times out may still have pressed the
  // mouse just before, and its tab then comes late; it is caught and closed here, not by the
  // next try's wait. Such a try still fails: `same` needs the click to have gone through)
  const tab = await popup;
  if (tab) await tab.waitForLoadState('domcontentloaded').catch(() => {});
  if (clicked) await page.waitForTimeout(500);
  const got = tab ? where(tab) : null;
  const same = clicked && where(page) === before && await stayed(page) && await npOpen(page) === wasOpen;
  await closeOthers(context, page);
  return { got, same, before, wasOpen };
}
// every tab but the app's own: a click's tab, and any that came late
const closeOthers = async (context, page) => { for (const p of context.pages()) if (p !== page) await p.close().catch(() => {}); };

// Enter as the browser sends it (only a real key press sends a form), held down: the first press went to
// something else, only its repeats reach the box
const heldEnter = async (page) => {
  await page.evaluate(() => { document.activeElement.blur(); });
  await page.keyboard.down('Enter');
  await page.focus('#nptagadd');
  for (let i = 0; i < 3; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
};
// …and one an input method takes to end a word: a real press whose event says so
const enterWhile = async (page, how) => {
  await page.evaluate((h) => document.addEventListener('keydown', (e) => { for (const [k, v] of Object.entries(h)) Object.defineProperty(e, k, { get: () => v }); }, { capture: true, once: true }), how);
  await page.keyboard.press('Enter');
};

// A library change (an import: one per file) leaves the bar's song as it was: its cover, its album's link and its
// artists come from what the page has read of the song. The next draw (paused on the speaker) still has them, and
// the song isn't read again for that (from the change on, the fake node no longer has it)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const keepsOnLibraryChange = async (browser) => {
  const { context, page } = await fx.create(browser, 1280, { zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
  let gone = false; let reads = 0; let sock; let open; const opened = new Promise((res) => { open = res; });
  const snap = (seq, transport, rev) => sock.send(JSON.stringify({ type: 'snapshot', seq, boot: 'fixture-boot', library_rev: rev, zones: [{ ...zones[0], transport }] }));
  await context.route(/\/v1\/library\/albums\/7\/cover/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await context.route(/\/v1\/library\/tracks\/1$/, (r) => { if (!gone) return r.fallback(); reads++; return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no track 1' }) }); });
  await context.routeWebSocket(/\/v1\/events/, (ws) => { sock = ws; ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); snap(0, 'playing', 0); open(); });
  try {
    await toLibrary(page);
    // (a page that doesn't read the library's songs again)
    await page.click('.nav-item[data-view="settings"]');
    await page.waitForFunction(() => location.pathname.startsWith('/settings'), null, { timeout: 5000 }).catch(() => {});
    await Promise.race([opened, page.waitForTimeout(8000)]);
    const bar = () => page.evaluate(() => ({ paused: document.querySelector('#toggle').getAttribute('aria-label') === 'Play', album: !!document.querySelector('#np [data-np-album]'), cover: !!document.querySelector('#npart img[src*="/albums/7/cover"]'), artists: document.querySelectorAll('#np [data-artist-credit]').length }));
    const before = await bar();
    // (one socket: the snapshot is applied after the library change, and turns the button in the draw looked at)
    gone = true; sock.send(JSON.stringify({ type: 'library_changed' })); snap(1, 'paused', 1);
    await page.waitForFunction(() => document.querySelector('#toggle').getAttribute('aria-label') === 'Play', null, { timeout: 5000 }).catch(() => {});
    const after = await bar();
    check(!before.paused && before.album && before.cover && before.artists === 2, `1280px: before a library change the bar has the cover, the album link and both artists (${JSON.stringify(before)})`);
    check(after.paused && after.album && after.cover && after.artists === 2 && reads === 0, `1280px: after a library change it still has them, without reading the song again (${JSON.stringify(after)}, ${reads} read)`);
  } finally { await context.close(); }
};

(async () => {
  const browser = await chromium.launch();
  try {
    await keepsOnLibraryChange(browser);
    for (const w of WIDTHS) {
      const at = `${w}px`;
      const { context, page, state } = await open(browser, w);
      await toLibrary(page, false);
      // the bar's names: links with the page's address, in the box the buttons had
      const bar = await page.evaluate(() => {
        const s = document.querySelector('#np [data-np-song]'); const a = document.querySelector('#np [data-np-album]');
        const box = (e) => e && { tag: e.tagName, href: e.getAttribute('href'), display: getComputedStyle(e).display };
        return { song: box(s), album: box(a) };
      });
      check(bar.song && bar.song.tag === 'A' && bar.song.href === SONG_PATH, `${at}: the bar's song name is a link to its page (${JSON.stringify(bar.song)})`);
      check(bar.album && bar.album.tag === 'A' && bar.album.href === ALBUM_PATH, `${at}: the bar's album name is a link to its page (${JSON.stringify(bar.album)})`);
      // (the album is a box of its own on the flex line: 'block' there)
      check(bar.song && bar.song.display === 'inline-block' && bar.album && ['inline-block', 'block'].includes(bar.album.display), `${at}: the bar's links keep the buttons' box, a long name cut inside it (${bar.song && bar.song.display}, ${bar.album && bar.album.display})`);
      // (the box sits on its line as the button did: same top and height as the line it is in)
      const fits = (root, line) => page.evaluate(([root, line]) => ['[data-np-song]', '[data-np-album]'].map((k) => { const e = document.querySelector(`${root} ${k}`); const l = e && (k === '[data-np-song]' ? e.parentElement : e.closest(line)); if (!e || !l) return `${k}: missing`; const a = e.getBoundingClientRect(); const b = l.getBoundingClientRect(); return Math.abs(a.top - b.top) < 0.6 && Math.abs(a.height - b.height) < 0.6 ? 'ok' : `${k}: ${a.top.toFixed(1)}+${a.height.toFixed(1)} in ${b.top.toFixed(1)}+${b.height.toFixed(1)}`; }), [root, line]);
      const barFit = await fits('#np', '.np-sub');
      check(barFit.every((x) => x === 'ok'), `${at}: the bar's song and album boxes fill their lines, the text where the buttons had it (${barFit.join(', ')})`);
      await page.locator('.player').screenshot({ path: path.join(SHOTS, `bar-${w}.png`) });

      // A narrow bar cuts each name inside its own box, by its length: the album stays on screen
      // and takes the click (it was drawn as the line's "…" at 768 px). A bar wide enough cuts none,
      // and the " · " between them keeps its spaces
      const line = await page.evaluate(() => {
        const l = document.querySelector('#np .np-sub'); const a = l && l.querySelector('[data-np-album]'); const sep = l && l.querySelector('.np-sep');
        if (!a) return null;
        const lb = l.getBoundingClientRect(); const ab = a.getBoundingClientRect();
        const hit = document.elementFromPoint(ab.left + Math.min(6, ab.width / 2), ab.top + ab.height / 2);
        // (a focused artist's ring reaches 4 px past the link: the artists' box leaves room for it on the right)
        const box = l.firstElementChild; const last = box && [...box.querySelectorAll('[data-artist-credit]')].pop();
        const ring = last && box.scrollWidth <= box.clientWidth ? Math.round((box.getBoundingClientRect().right - last.getBoundingClientRect().right) * 10) / 10 : null;
        return { shown: ab.width >= 24 && ab.right <= lb.right + 0.5, hit: !!(hit && hit.closest('[data-np-album]')), albumCut: a.scrollWidth > a.clientWidth, sep: sep ? Math.round(sep.getBoundingClientRect().width) : 0, height: Math.round(lb.height * 10) / 10, width: Math.round(ab.width), ring };
      });
      if (line && line.ring != null) check(line.ring >= 3.5, `${at}: the last artist's focus ring has room on its right (${line.ring} px)`);
      check(line && line.shown && line.hit, `${at}: the bar's album name is on screen and takes a click (${JSON.stringify(line)})`);
      if (w >= 1024) check(line && !line.albumCut, `${at}: a bar wide enough shows the album whole (${JSON.stringify(line)})`);
      check(line && line.sep >= 8 && line.height >= 16 && line.height <= 19, `${at}: the " · " keeps its spaces and the line its one-line height (${JSON.stringify(line)})`);
      // (an album not on screen has failed above: its clicks would only time out)
      const barLinks = [['#np [data-np-song]', SONG_PATH, 'song name'], ...(line && line.shown && line.hit ? [['#np [data-np-album]', ALBUM_PATH, 'album name']] : [])];
      for (const [sel, want, how, name] of barLinks.flatMap(([sel, want, name]) => [[sel, want, 'ctrl', name], [sel, want, 'middle', name]])) {
        const r = await newTab(context, page, sel, how, at);
        check(r.got === want && r.same && !r.wasOpen, `${at}: ${how === 'ctrl' ? 'Ctrl+click' : 'a middle click'} on the bar's ${name} opens ${want} in a new tab, this page stays on ${r.before} with Now playing closed (tab: ${r.got}, now ${where(page)}, Now playing ${await npOpen(page) ? 'open' : 'closed'})`);
      }
      {
        const r = await newTab(context, page, '#np [data-artist-credit][data-credit-id="lib-11"]', 'ctrl', at);
        check(r.got === '/artist/lib-11' && r.same, `${at}: Ctrl+click on the bar's artist opens the artist in a new tab and does not open Now playing (tab: ${r.got}, Now playing ${await npOpen(page) ? 'open' : 'closed'})`);
        if (await npOpen(page)) { await page.keyboard.press('Escape'); await page.waitForTimeout(300); }
      }
      // a plain click: the page inside the app, no reload
      for (const [sel, want, name] of barLinks) {
        await toLibrary(page); await mark(page);
        if (!await linkThere(page, sel, `${at}: a click on the bar's ${name}`)) continue;
        if (!await press(page, sel, 'click', { position: NEAR_START }, `${at}: a click on the bar's ${name}`)) continue;
        await page.waitForFunction((p) => location.pathname === p, want, { timeout: 3000 }).catch(() => {});
        check(where(page) === want && await stayed(page) && !await npOpen(page), `${at}: a click on the bar's ${name} opens ${want} inside the app (${where(page)}, ${await stayed(page) ? 'no reload' : 'reloaded'}, Now playing ${await npOpen(page) ? 'open' : 'closed'})`);
      }

      // Now playing: the same links
      await toLibrary(page); await openNp(page, at);
      const big = await page.evaluate(() => {
        const s = document.querySelector('#nowplaying [data-np-song]'); const a = document.querySelector('#nowplaying [data-np-album]');
        const box = (e) => e && { tag: e.tagName, href: e.getAttribute('href'), display: getComputedStyle(e).display };
        return { song: box(s), album: box(a) };
      });
      check(big.song && big.song.tag === 'A' && big.song.href === SONG_PATH && big.song.display === 'inline-block', `${at}: Now playing's song name is a link to its page (${JSON.stringify(big.song)})`);
      // (the album is a box of its own on the flex line: 'block' there)
      check(big.album && big.album.tag === 'A' && big.album.href === ALBUM_PATH && ['inline-block', 'block'].includes(big.album.display), `${at}: Now playing's album name is a link to its page (${JSON.stringify(big.album)})`);
      const npFit = await fits('#nowplaying', '.artist');
      check(npFit.every((x) => x === 'ok'), `${at}: Now playing's song and album boxes fill their lines (${npFit.join(', ')})`);
      await page.screenshot({ path: path.join(SHOTS, `np-${w}.png`) });
      for (const [sel, want, how, name] of [['#nowplaying [data-np-song]', SONG_PATH, 'song name'], ['#nowplaying [data-np-album]', ALBUM_PATH, 'album name']].flatMap(([sel, want, name]) => [[sel, want, 'ctrl', name], [sel, want, 'middle', name]])) {
        const r = await newTab(context, page, sel, how, at);
        check(r.got === want && r.same && r.wasOpen, `${at}: ${how === 'ctrl' ? 'Ctrl+click' : 'a middle click'} on Now playing's ${name} opens ${want} in a new tab, Now playing stays open (tab: ${r.got}, now ${where(page)}, Now playing ${await npOpen(page) ? 'open' : 'closed'})`);
      }
      await mark(page);
      // Now playing: Add a tag guards against double Enter and keeps focus in #nptagadd after save
      {
        const tags = []; let putTags = 0; let releaseTag;
        await context.route(/\/v1\/tags(\?|$)/, async (r) => {
          if (r.request().method() === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags }) });
          if (r.request().method() === 'PUT') {
            putTags++;
            const b = JSON.parse(r.request().postData() || '{}');
            await new Promise((res) => { releaseTag = res; });
            tags.push({ label: b.label.toLowerCase(), pending: false });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          }
          return r.fallback();
        });
        await page.click('#nowplaying .np-sheet-tabs [data-npsheet="tags"]');
        await page.waitForSelector('#nptagadd', { timeout: 4000 });
        await page.focus('#nptagadd');
        await page.fill('#nptagadd', 'ambient');
        await enterWhile(page, { isComposing: true });
        await page.waitForTimeout(50);
        check(putTags === 0, `${at}: IME composing Enter in Now playing's Add a tag does not submit (${putTags})`);
        await heldEnter(page);
        await page.waitForTimeout(50);
        check(putTags === 0, `${at}: a held Enter in Now playing's Add a tag does not submit (${putTags})`);
        await page.evaluate(() => { window.saidTags = []; const el = document.querySelector('#toast'); el.textContent = ''; new MutationObserver(() => { const m = /Tagged #\w+/.exec(el.textContent); if (m) window.saidTags.push(m[0]); }).observe(el, { childList: true, characterData: true, subtree: true }); });
        const tagRelease = async () => { for (let i = 0; i < 80 && !releaseTag; i++) await page.waitForTimeout(25); const go = releaseTag; releaseTag = null; if (go) go(); };
        await page.keyboard.press('Enter');
        await page.waitForTimeout(100);
        const saving = await page.evaluate(() => { const b = document.getElementById('nptagadd'); return { ro: b.readOnly, busy: b.getAttribute('aria-busy') }; });
        await page.keyboard.press('Enter');
        await page.waitForTimeout(100);
        check(putTags === 1 && saving.ro && saving.busy === 'true', `${at}: while a tag is saved its box is busy and a second Enter sends nothing (${putTags}, ${JSON.stringify(saving)})`);
        await tagRelease();
        await page.waitForSelector('#nppubky [data-np-tag="ambient"]', { timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(150);
        const tagState = await page.evaluate(() => ({ chip: !!document.querySelector('#nppubky [data-np-tag="ambient"]'), val: document.querySelector('#nptagadd')?.value, focus: document.activeElement?.id }));
        check(tagState.chip && tagState.val === '' && tagState.focus === 'nptagadd', `${at}: adding a tag draws the chip, clears the box and keeps focus in #nptagadd (${JSON.stringify(tagState)})`);
        const saidOnce = await page.evaluate(() => window.saidTags.join(','));
        check(saidOnce === 'Tagged #ambient', `${at}: the tag is said once (${saidOnce})`);
        // Now playing drawn again while a tag is saved (another tab and back): said, drawn, and out of the box
        await page.fill('#nptagadd', 'dusk');
        await page.keyboard.press('Enter');
        for (let i = 0; i < 80 && putTags < 2; i++) await page.waitForTimeout(25);
        await page.evaluate(() => { document.getElementById('nptagadd').dataset.before = ''; });
        await page.locator('#nowplaying .np-sheet-tabs [data-npsheet]:not([data-npsheet="tags"])').first().click();
        await page.locator('#nowplaying .np-sheet-tabs [data-npsheet="tags"]').click();
        const redrawn = await page.waitForSelector('#nptagadd:not([data-before])', { timeout: 4000 }).then(() => true, () => false);
        const between = await page.evaluate(() => document.getElementById('nptagadd').value);
        await tagRelease();
        await page.waitForSelector('#nppubky [data-np-tag="dusk"]', { timeout: 4000 }).catch(() => {});
        const later = await page.evaluate(() => ({ chip: !!document.querySelector('#nppubky [data-np-tag="dusk"]'), val: document.querySelector('#nptagadd')?.value, said: window.saidTags.join(',') }));
        check(redrawn && between === 'dusk' && later.chip && later.val === '' && later.said === 'Tagged #ambient,Tagged #dusk', `${at}: a tag saved while Now playing is drawn again is said, shown and out of the box (${JSON.stringify({ redrawn, between, ...later })})`);
        await context.unroute(/\/v1\/tags(\?|$)/);
      }
      if (await linkThere(page, '#nowplaying [data-np-album]', `${at}: a click on Now playing's album name`) && await press(page, '#nowplaying [data-np-album]', 'click', { position: NEAR_START }, `${at}: a click on Now playing's album name`)) {
        await page.waitForFunction((p) => location.pathname === p, ALBUM_PATH, { timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(300);
        check(where(page) === ALBUM_PATH && await stayed(page) && !await npOpen(page), `${at}: a click on Now playing's album name closes Now playing and opens the album inside the app (${where(page)}, Now playing ${await npOpen(page) ? 'open' : 'closed'})`);
      }

      check(state.errors.length === 0, `${at}: no script errors (${state.errors.join(' | ')})`);
      await context.close();
    }
    // A phone: the bar opens Now playing as a whole; a tap on Now playing's song name opens the song here
    for (const w of [390]) {
      const at = `${w}px phone`;
      const { context, page, state } = await fx.create(browser, w, { mobile: true, zone: 'kitchen', tracks: [fx.track], fixtures: { '/zones': { body: zones }, '/outputs': { body: outputs }, '/zones/kitchen/queue': { body: zones[0].queue } } });
      await context.routeWebSocket(/\/v1\/events/, (ws) => { ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); }); ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones })); });
      await fx.go(page, '/library/songs');
      await page.waitForFunction(() => document.querySelector('#np .np-title') && document.querySelector('#np .np-title').textContent.trim(), null, { timeout: 8000 }).catch(() => {});
      check(await page.locator('#np [data-np-song]').count() === 0, `${at}: the bar's title is text (the whole bar opens Now playing)`);
      if (await linkThere(page, '#np .np-title', `${at}: a tap on the bar's title (it opens Now playing)`)) await press(page, '#np .np-title', 'tap', { position: NEAR_START }, `${at}: a tap on the bar's title`);
      await page.waitForFunction(() => !document.getElementById('nowplaying').hidden && document.querySelector('#nowplaying [data-np-song]'), null, { timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(400);
      const a = await page.evaluate(() => { const e = document.querySelector('#nowplaying [data-np-song]'); return e && { tag: e.tagName, href: e.getAttribute('href') }; });
      check(!!a && a.tag === 'A' && a.href === SONG_PATH, `${at}: Now playing's song name is a link to its page (${JSON.stringify(a)})`);
      await page.screenshot({ path: path.join(SHOTS, `np-phone-${w}.png`) });
      // Phone Now playing: Add a tag in More sheet guards IME/held Enter, keeps focus in #nptagadd, and shows chip
      {
        const tags = []; let putTags = 0; let releaseTag;
        await context.route(/\/v1\/tags(\?|$)/, async (r) => {
          if (r.request().method() === 'GET') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags }) });
          if (r.request().method() === 'PUT') {
            putTags++;
            const b = JSON.parse(r.request().postData() || '{}');
            await new Promise((res) => { releaseTag = res; });
            tags.push({ label: b.label.toLowerCase(), pending: false });
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          }
          return r.fallback();
        });
        await page.locator('#nowplaying .np-dock [data-npsheet="more"]').tap();
        await page.waitForSelector('#nptagadd', { timeout: 4000 });
        await page.focus('#nptagadd');
        await page.fill('#nptagadd', 'ambient');
        await enterWhile(page, { keyCode: 229 });
        await page.waitForTimeout(50);
        check(putTags === 0, `${at}: IME keyCode 229 Enter in phone Now playing Add a tag does not submit (${putTags})`);
        await heldEnter(page);
        await page.waitForTimeout(50);
        check(putTags === 0, `${at}: held Enter in phone Now playing Add a tag does not submit (${putTags})`);
        await page.keyboard.press('Enter');
        for (let i = 0; i < 80 && !releaseTag; i++) await page.waitForTimeout(25);
        const go = releaseTag; releaseTag = null; if (go) go();
        await page.waitForSelector('#nppubky [data-np-tag="ambient"]', { timeout: 4000 }).catch(() => {});
        const phoneTag = await page.evaluate(() => ({ chip: !!document.querySelector('#nppubky [data-np-tag="ambient"]'), val: document.querySelector('#nptagadd')?.value, focus: document.activeElement?.id }));
        check(putTags === 1 && phoneTag.chip && phoneTag.val === '' && phoneTag.focus === 'nptagadd', `${at}: adding a tag in phone Now playing draws chip, clears input, and keeps focus in #nptagadd (${JSON.stringify(phoneTag)})`);
        await page.locator('#npgrab').tap();
        await page.waitForFunction(() => document.getElementById('npbsheet')?.hidden, null, { timeout: 4000 }).catch(() => {});
        await context.unroute(/\/v1\/tags(\?|$)/);
      }
      await mark(page);
      if (a && await linkThere(page, '#nowplaying [data-np-song]', `${at}: a tap on Now playing's song name`)) await press(page, '#nowplaying [data-np-song]', 'tap', { position: NEAR_START }, `${at}: a tap on Now playing's song name`);
      await page.waitForFunction((p) => location.pathname === p, SONG_PATH, { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(300);
      check(where(page) === SONG_PATH && await stayed(page) && !await npOpen(page), `${at}: a tap on Now playing's song name opens the song inside the app, Now playing closed (${where(page)}, ${await stayed(page) ? 'no reload' : 'reloaded'}, Now playing ${await npOpen(page) ? 'open' : 'closed'})`);
      check(state.errors.length === 0, `${at}: no script errors (${state.errors.join(' | ')})`);
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(`${failed ? `${failed} FAIL` : 'all ok'}${retried ? ` (${retried} library load${retried === 1 ? '' : 's'} done again: the bar had no album link in 8 s)` : ''}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
