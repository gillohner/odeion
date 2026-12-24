// Regression checks for Sources collection/playlist imports & cover fallbacks, and My music "Tag my library":
//   1. Sources (TIDAL, Spotify, SoundCloud, Bandcamp): 404 cover images fall back via .thumbwrap + .thumb.mono
//      (0 broken imgs); Import buttons carry playlist-specific aria-labels; TIDAL Import and background
//      playlists/collection redraws preserve keyboard focus on the active control.
//   2. My music > Tag my library: Enter in #bulklabel submits; empty submit warns & focuses #bulklabel;
//      #bulktag preserves focus across in-flight POST /tags/bulk (even across savePoll redraws) and keeps
//      #bulkout across in-place redraws.
// Isolated browser fixtures, no node needed: node tools/ui-phone-sources-and-bulk-tag.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'phone-sources-and-bulk-tag-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reachOf = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((el) => {
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
  const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
  const out = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
  return { w: out(-1, 0) + out(1, 0), h: out(0, -1) + out(0, 1) };
}), sel);
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(30);
  }
};

// `sel` drawn anew: the element there now is marked, and a later one has no mark
const mark = (page, sel) => page.evaluate((q) => { document.querySelector(q).dataset.before = ''; }, sel);
const redrawn = (page, sel) => page.waitForSelector(`${sel}:not([data-before])`, { state: 'attached', timeout: 15000 });
// Every cover asked for and none left: each failed one is taken off its initials (lazy ones load in sight)
const coversGone = (page, box) => until(() => page.evaluate((q) => { const i = document.querySelector(`${q} .list-row img`); if (i) i.scrollIntoView({ block: 'center', behavior: 'instant' }); return !i; }, box), 10000);

const PK1 = 'pk' + 'a'.repeat(50);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const cfg of [
      { label: '360-phone', width: 360, mobile: true, android: false },
      { label: '412-android', width: 412, mobile: true, android: true },
      { label: '1280-desktop', width: 1280, mobile: false, android: false },
    ]) {
      let bulkCalls = [];
      let holdBulk = null;
      let releaseBulk = null;
      let savingState = { state: 'saved', pending: 0 };
      let hsMode = 'remote';
      let holdPls = null;
      let releasePls = null;

      let holdImport = null;
      let releaseImport = null;
      let holdPlayOrder = null;
      let releasePlayOrder = null;
      let playOrderCalls = 0;
      let nameless = false;
      let imports = [];
      let importFail = false;
      let bulkFail = false;

      const fixtures = {
        '/pubky': { body: { user: { pubky: PK1, name: 'Alice' } } },
        '/sources': {
          body: [
            { id: 'library', name: 'Your library', status: 'ready', enabled: true },
            { id: 'tidal', name: 'TIDAL', status: 'signed in', enabled: true },
            { id: 'spotify', name: 'Spotify', status: 'signed in', enabled: true },
            { id: 'soundcloud', name: 'SoundCloud', status: 'signed in', enabled: true },
            { id: 'bandcamp', name: 'Bandcamp', status: 'signed in', enabled: true },
            { id: 'subsonic', name: 'Subsonic', status: 'ready', enabled: true },
            { id: 'jellyfin', name: 'Jellyfin', status: 'ready', enabled: true },
          ],
        },
        '/sources/tidal/signin': { body: { ways: [], in_use: { way: 'device' }, details: { status: { signed_in: true, configured: true } } } },
        '/sources/tidal/collection': {
          body: {
            albums: [{ id: 'album:1', kind: 'album', title: 'Journey', creator: 'Sefa', year: 2024, image: '/v1/missing-tidal-1.jpg' }],
            tracks: [{ id: 'track:2', kind: 'track', title: 'Road Home', creator: 'Sefa', year: 2024, image: '/v1/missing-tidal-2.jpg' }],
          },
        },
        '/sources/soundcloud/playlists/scp1/import': { body: { playlist: { summary: { id: 'c3', name: 'Cloud Set' } }, imported: 5, kept: 0, skipped: 0 } },
        '/sources/spotify/status': { body: { signed_in: true } },
        '/sources/spotify/signin': { body: { ways: [], in_use: { way: 'app' }, details: { status: { signed_in: true, configured: true } } } },
        '/sources/spotify/collection': { body: { items: [{ id: 'track:1', kind: 'track', title: 'Track One', creator: 'Artist', image: '/v1/missing-spot-1.jpg' }] } },
        '/sources/spotify/playlists': { body: [{ id: 'sp1', name: 'Spotify Mix', items: 10, description: 'Desc', image: '/v1/missing-spot-2.jpg' }] },
        '/sources/spotify/devices': { body: [] },
        '/sources/soundcloud/unofficial': { body: { enabled: true, configured: true, client_id_set: true, token_set: true } },
        '/sources/soundcloud/likes': { body: { tracks: [{ id: 'track:3', kind: 'track', title: 'Cloud Track', creator: 'Producer', image: '/v1/missing-sc-1.jpg' }], playlists: [] } },
        '/sources/soundcloud/playlists': { body: [{ id: 'scp1', name: 'Cloud Set', items: 5, description: '' }] },
        '/sources/bandcamp/unofficial': { body: { enabled: true, configured: true, signed_in: true, format: 'flac', formats: ['flac', 'mp3-320'], folder: '/music/bandcamp', warning: 'Unofficial' } },
        '/sources/bandcamp/collection': { body: [{ id: 'bc1', item: 'album:bc1', kind: 'album', title: 'Bandcamp LP', artist: 'Band', image: '/v1/missing-bc-1.jpg', downloadable: true }] },
        '/sources/bandcamp/downloads': { body: [] },
        '/sources/subsonic/server': { body: { connected: true, user: 'alice', name: 'Navidrome', url: 'https://music.example.org' } },
        '/sources/subsonic/playlists': { body: [{ id: 'sub1', name: 'Subsonic Mix', songs: 6 }] },
        '/sources/jellyfin/server': { body: { connected: true, user: 'alice', server_name: 'Home Jellyfin', version: '10.9.11' } },
        '/sources/jellyfin/playlists': { body: [{ id: 'jf1', name: 'Late Night Synth', songs: 8 }, { id: 'jf2', name: 'One Song', songs: 1 }] },
        '/play-order': { body: { order: ['library', 'tidal'], services: [] } },
        '/playlists': { body: [] },
        '/me/music': { body: { files: [], count: 0, bytes: 0 } },
        '/node/settings': { body: {} },
      };

      const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.mobile, fixtures });
      if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });

      await page.route('**/v1/play-order', async (r) => {
        playOrderCalls++;
        if (holdPlayOrder) await holdPlayOrder;
        await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ order: ['library', 'tidal'], services: [] }) });
      });

      await page.route('**/v1/sources/spotify/playlists/sp1/import*', async (r) => {
        if (holdImport) await holdImport;
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ playlist: { summary: { id: 'c2', name: 'Spotify Mix' } }, imported: 10, kept: 0, skipped: 0 }),
        });
      });

      for (const [path1, name, n] of [['tidal/playlists/tp1', 'Hardstyle Mix', 14], ['subsonic/playlists/sub1', 'Subsonic Mix', 6], ['jellyfin/playlists/jf1', 'Late Night Synth', 8]]) {
        await page.route(`**/v1/sources/${path1}/import*`, async (r) => {
          imports.push(path1);
          if (holdImport) await holdImport;
          if (importFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'import failed' }) });
          await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ playlist: { summary: { id: 'c1', name } }, imported: n, kept: 0, skipped: 0 }) });
        });
      }

      await page.route('**/v1/sources/tidal/playlists', async (r) => {
        if (holdPls) await holdPls;
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 'tp1', name: 'Hardstyle Mix', items: 14, description: 'High energy favorites' },
            { id: 'tp2', name: 'Chill Drive', items: 8, description: '' },
            ...(nameless ? [{ id: 'tp3', name: '', items: 1, description: '' }] : []),
          ]),
        });
      });

      await page.route('**/v1/storage', async (r) => {
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ homeserver: { mode: hsMode, quota_mb: 1000, used_bytes: 1024 }, saving: savingState }),
        });
      });

      await page.route('**/v1/tags/bulk', async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        bulkCalls.push(body.label || '');
        if (holdBulk) await holdBulk;
        if (bulkFail) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'tags are locked' }) });
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ label: body.label || 'library', tagged: 2, already: 1, skipped_no_identity: 0 }),
        });
      });

      // ---- 1. TIDAL: cached render -> held refresh preserves focus, 404 images fall back, Import keeps focus ----
      await page.addInitScript(() => {
        const memo = 'pm.srcmine.tidal.owner';
        localStorage.setItem(memo, JSON.stringify({
          at: Date.now(),
          col: {
            albums: [{ id: 'album:1', kind: 'album', title: 'Journey', creator: 'Sefa', year: 2024, image: '/v1/missing-tidal-1.jpg' }],
            tracks: [{ id: 'track:2', kind: 'track', title: 'Road Home', creator: 'Sefa', year: 2024, image: '/v1/missing-tidal-2.jpg' }],
            nAlbums: 1,
            nTracks: 1,
          },
          pls: [
            { id: 'tp1', name: 'Hardstyle Mix', items: 14, description: 'High energy favorites' },
            { id: 'tp2', name: 'Chill Drive', items: 8, description: '' },
          ],
        }));
      });
      holdPls = new Promise((res) => { releasePls = res; });
      await fx.go(page, '/sources/tidal');
      await page.waitForSelector('[data-tpl="tp2"]');
      await sleep(150);
      await page.focus('[data-tpl="tp2"]');
      await mark(page, '[data-tpl="tp2"]');
      releasePls();
      holdPls = null;
      await redrawn(page, '[data-tpl="tp2"]');
      const tidalBgFocus = await page.evaluate(() => document.activeElement?.dataset?.tpl || null);
      check(tidalBgFocus === 'tp2', `${cfg.label} TIDAL: background playlists refresh preserves focus on [data-tpl="tp2"] (got ${tidalBgFocus})`);

      check(await coversGone(page, '#tidalmine'), `${cfg.label} TIDAL: a cover that doesn't load is taken away`);
      const tidalStats = await page.evaluate(() => {
        const imgs = [...document.querySelectorAll('#tidalmine img')];
        const broken = imgs.filter((i) => i.complete && i.naturalWidth === 0).length;
        const monos = document.querySelectorAll('#tidalmine .thumbwrap > .thumb.mono').length;
        const labels = [...document.querySelectorAll('#tidalmine [data-tpl]')].map((b) => b.getAttribute('aria-label'));
        const ov = Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth);
        return { broken, monos, labels, ov };
      });
      check(tidalStats.broken === 0 && tidalStats.monos === 2, `${cfg.label} TIDAL: 404 covers fall back to initials (broken=${tidalStats.broken}, monos=${tidalStats.monos})`);
      check(tidalStats.labels.join('|') === 'Import Hardstyle Mix|Import Chill Drive', `${cfg.label} TIDAL: Import buttons have playlist aria-labels (${tidalStats.labels.join(', ')})`);
      check(tidalStats.ov <= 0, `${cfg.label} TIDAL: no horizontal overflow (${tidalStats.ov})`);
      if (cfg.mobile) {
        const reaches = await reachOf(page, '#tidalmine [data-tpl], #tidalfav');
        check(reaches.length === 3 && reaches.every((r) => r.w >= 43.5 && r.h >= 43.5), `${cfg.label} TIDAL: changed buttons >= 44 px reach (${JSON.stringify(reaches)})`);
      }

      await page.focus('[data-tpl="tp1"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open]');
      holdImport = new Promise((res) => { releaseImport = res; });
      await page.keyboard.press('Enter');
      check(await until(() => imports.includes('tidal/playlists/tp1') && page.evaluate(() => document.querySelector('[data-tpl="tp1"]').disabled && document.activeElement === document.body)), `${cfg.label} TIDAL: Import is off while it runs`);
      await mark(page, '[data-tpl="tp1"]');
      releaseImport();
      holdImport = null;
      await redrawn(page, '[data-tpl="tp1"]');
      const tp1Focused = await until(() => page.evaluate(() => document.activeElement?.dataset?.tpl === 'tp1' && !document.activeElement.disabled));
      check(!!tp1Focused, `${cfg.label} TIDAL: focus returns to [data-tpl="tp1"] after Import dialog + drawPls()`);
      await page.locator('#tidalmine').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `after-sources-tidal-${cfg.label}.png`) });

      // ---- 2. Spotify, SoundCloud, Bandcamp: fallback covers, Import aria-labels, & Import focus restore ----
      for (const [svc, sel, wantMonos, wantLabel] of [
        ['spotify', '[data-spl="sp1"]', 2, 'Import Spotify Mix'],
        ['soundcloud', '[data-scpl="scp1"]', 1, 'Import Cloud Set'],
        ['bandcamp', '[data-bcdl="bc1"]', 1, null],
      ]) {
        await fx.go(page, `/sources/${svc}`);
        await page.waitForSelector(sel);
        check(await coversGone(page, '#main'), `${cfg.label} ${svc}: a cover that doesn't load is taken away`);
        const s = await page.evaluate(({ sel: sSel }) => {
          const imgs = [...document.querySelectorAll('#main img')];
          const broken = imgs.filter((i) => i.complete && i.naturalWidth === 0).length;
          const monos = document.querySelectorAll('#main .thumbwrap > .thumb.mono').length;
          const lbl = document.querySelector(sSel)?.getAttribute('aria-label') || null;
          const ov = Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth);
          return { broken, monos, lbl, ov };
        }, { sel });
        check(s.broken === 0 && s.monos >= wantMonos, `${cfg.label} ${svc}: 404 covers fall back to initials (broken=${s.broken}, monos=${s.monos})`);
        if (wantLabel) check(s.lbl === wantLabel, `${cfg.label} ${svc}: Import aria-label is "${s.lbl}"`);
        check(s.ov <= 0, `${cfg.label} ${svc}: no horizontal overflow (${s.ov})`);
        if (cfg.mobile) {
          const [r] = await reachOf(page, sel);
          check(r && r.w >= 43.5 && r.h >= 43.5, `${cfg.label} ${svc}: ${sel} >= 44 px reach (${r ? `${r.w.toFixed(1)}x${r.h.toFixed(1)}` : 'missing'})`);
        }
        if (wantLabel) {
          await page.focus(sel);
          await page.keyboard.press('Enter');
          await page.waitForSelector('dialog[open]');
          await page.keyboard.press('Enter');
          const kept = await until(() => page.evaluate((sSel) => document.activeElement === document.querySelector(sSel) && !document.querySelector(sSel).disabled, sel));
          check(!!kept, `${cfg.label} ${svc}: focus returns to ${sel} after Import dialog`);
        }
      }
      // Spotify: navigating away & returning in-app while Import is in flight still re-enables the redrawn button when Import settles
      holdImport = new Promise((res) => { releaseImport = res; });
      await fx.go(page, '/sources/spotify');
      await page.waitForSelector('[data-spl="sp1"]');
      await page.click('[data-spl="sp1"]');
      await page.waitForSelector('dialog[open]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open]', { state: 'detached' });
      await page.waitForSelector('[data-spl="sp1"]:disabled');
      await page.click('[data-svc="tidal"] > summary');
      await page.waitForSelector('#tidalmine');
      await page.click('[data-svc="spotify"] > summary');
      await page.waitForSelector('[data-spl="sp1"]');
      const disabledWhileImporting = await page.evaluate(() => !!document.querySelector('[data-spl="sp1"]')?.disabled);
      releaseImport();
      holdImport = null;
      const reenabledAfterReturn = await until(() => page.evaluate(() => document.querySelector('[data-spl="sp1"]')?.disabled === false));
      check(disabledWhileImporting && !!reenabledAfterReturn, `${cfg.label} spotify: Import button re-enables after navigating away and back mid-import`);

      // ---- 3. My music > Tag my library ----
      savingState = { state: 'saving', pending: 1 };
      await fx.go(page, '/library');
      await page.waitForSelector('#bulklabel');

      // Empty submit warns and focuses #bulklabel without sending POST
      await page.fill('#bulklabel', '   ');
      await page.click('#bulktag');
      await sleep(80);
      const emptyCheck = await page.evaluate(() => ({
        focused: document.activeElement?.id,
        toast: document.querySelector('#toast')?.textContent?.trim() || '',
      }));
      check(bulkCalls.length === 0 && emptyCheck.focused === 'bulklabel' && /Enter a tag/i.test(emptyCheck.toast), `${cfg.label} Tag my library: empty submit focuses #bulklabel & warns (${JSON.stringify(emptyCheck)})`);

      // Enter in #bulklabel submits and keeps focus on #bulklabel
      await page.fill('#bulklabel', 'chillout');
      await page.keyboard.press('Enter');
      const gotEnter = await until(() => page.evaluate(() => /#chillout: 2 songs tagged/.test(document.querySelector('#bulkout')?.textContent || '')));
      check(gotEnter && bulkCalls.join(',') === 'chillout', `${cfg.label} Tag my library: Enter in #bulklabel submits (${bulkCalls.join(',')})`);

      // The next redraw of the page (every 3 s while saving): #bulkout text stays
      await mark(page, '#bulkout');
      await redrawn(page, '#bulkout');
      const keptOut = await page.evaluate(() => document.querySelector('#bulkout')?.textContent || '');
      check(/#chillout: 2 songs tagged/.test(keptOut), `${cfg.label} Tag my library: #bulkout survives savePoll redraw (${JSON.stringify(keptOut)})`);

      // Held POST /tags/bulk triggered from #bulktag while savePoll redraws: #bulktag stays disabled in redraw, re-enables and restores focus after settle
      bulkCalls = [];
      holdBulk = new Promise((res) => { releaseBulk = res; });
      await page.fill('#bulklabel', 'ambient');
      await page.focus('#bulktag');
      await page.keyboard.press('Enter');
      await sleep(100);
      // Clicking a second time on #bulktag after a savePoll redraw keeps .is-busy and .is-spinning active
      await page.click('#bulktag', { force: true }).catch(() => {});
      await mark(page, '#bulktag');
      await redrawn(page, '#bulktag'); // (while POST /tags/bulk is in flight)
      const redrawnFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
      check(redrawnFocus === 'bulktag', `${cfg.label} Tag my library: the redrawn #bulktag has the focus (${redrawnFocus})`); // (before the click below, which would give it back)
      await page.click('#bulktag', { force: true }).catch(() => {});
      await sleep(50);
      const midState = await page.evaluate(() => {
        const b = document.querySelector('#bulktag');
        return {
          disabled: b?.getAttribute('aria-disabled') === 'true',
          busy: !!b?.classList.contains('is-busy') && !!b?.classList.contains('is-spinning'),
          focused: document.activeElement?.id === 'bulktag',
          out: document.querySelector('#bulkout')?.textContent || '',
        };
      });
      check(midState.disabled && midState.busy && midState.focused && midState.out === '' && bulkCalls.length === 1, `${cfg.label} Tag my library: #bulktag stays aria-disabled, spinning, and focused across savePoll redraw (${JSON.stringify(midState)}, calls=${bulkCalls.length})`);

      releaseBulk();
      holdBulk = null;
      const doneFocus = await until(() => page.evaluate(() => document.activeElement?.id === 'bulktag' && document.querySelector('#bulktag')?.getAttribute('aria-disabled') !== 'true' && /#ambient: 2 songs tagged/.test(document.querySelector('#bulkout')?.textContent || '')));
      check(!!doneFocus, `${cfg.label} Tag my library: #bulktag re-enables, updates #bulkout, and keeps focus after in-flight redraw`);

      // One that fails says so, and the button can be pressed again
      bulkFail = true;
      await page.focus('#bulktag');
      await page.keyboard.press('Enter');
      const failedBulk = await until(() => page.evaluate(() => /tags are locked/.test(document.querySelector('#toast')?.textContent || '') && document.querySelector('#bulktag')?.getAttribute('aria-disabled') !== 'true' && !document.querySelector('#bulktag').classList.contains('is-busy') && document.activeElement?.id === 'bulktag' && !document.querySelector('#bulkout').textContent));
      bulkFail = false;
      check(!!failedBulk, `${cfg.label} Tag my library: a failure is said, #bulktag is ready again and keeps focus`);

      // Enter that picks an input method's word doesn't tag
      bulkCalls = [];
      await page.evaluate(() => { const i = document.querySelector('#bulklabel'); i.focus(); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })); });
      await sleep(100);
      check(bulkCalls.length === 0, `${cfg.label} Tag my library: Enter while an input method composes sends nothing (${bulkCalls.join(',')})`);

      // Clicking blank space while POST /tags/bulk is in flight does not pull focus back onto #bulktag
      holdBulk = new Promise((res) => { releaseBulk = res; });
      await page.focus('#bulktag');
      await page.keyboard.press('Enter');
      await sleep(80);
      await page.mouse.click(4, 200);
      releaseBulk();
      holdBulk = null;
      const stayedBlurred = await until(() => page.evaluate(() => document.querySelector('#bulktag')?.getAttribute('aria-disabled') !== 'true'));
      const afterBlurId = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
      // One that ends while another page is open says its result there
      holdBulk = new Promise((res) => { releaseBulk = res; });
      bulkCalls = [];
      await page.click('#bulktag');
      await until(() => bulkCalls.length === 1);
      await page.evaluate(() => { const st = { v: 'tracks' }; history.pushState(st, '', '/tracks'); dispatchEvent(new PopStateEvent('popstate', { state: st })); });
      await page.waitForSelector('#bulktag', { state: 'detached' });
      releaseBulk();
      holdBulk = null;
      check(!!(await until(() => page.evaluate(() => /#ambient: 2 songs tagged/.test(document.querySelector('#toast')?.textContent || '')))), `${cfg.label} Tag my library: done while another page is open, a message says so (${await page.evaluate(() => document.querySelector('#toast')?.textContent || '')})`);
      await page.evaluate(() => { const st = { v: 'library' }; history.pushState(st, '', '/library'); dispatchEvent(new PopStateEvent('popstate', { state: st })); });
      await page.waitForSelector('#bulktag');
      await page.click('#bulktag');
      check(!!(await until(() => page.evaluate(() => /songs tagged/.test(document.querySelector('#bulkout')?.textContent || '')))), `${cfg.label} Tag my library: tagged once more`);
      // (a new visit starts without the last result)
      await page.evaluate(() => { for (const st of [{ v: 'tracks' }, { v: 'library' }]) { history.pushState(st, '', `/${st.v}`); dispatchEvent(new PopStateEvent('popstate', { state: st })); } });
      await page.waitForSelector('#bulkout', { state: 'attached' }); // (empty, it has no height)
      const freshOut = await page.evaluate(() => document.querySelector('#bulkout').textContent);
      check(freshOut === '', `${cfg.label} Tag my library: opened anew, the last result is gone (${JSON.stringify(freshOut)})`);
      check(stayedBlurred && afterBlurId !== 'bulktag', `${cfg.label} Tag my library: clicking blank space mid-flight does not steal focus back to #bulktag (active=${afterBlurId})`);

      // Tabbing off #bulktag while POST /tags/bulk is in flight counts as acting elsewhere, even when a savePoll redraw drops focus
      holdBulk = new Promise((res) => { releaseBulk = res; });
      await page.focus('#bulktag');
      await page.keyboard.press('Enter');
      await until(() => page.evaluate(() => document.querySelector('#bulktag')?.getAttribute('aria-disabled') === 'true'));
      await page.keyboard.press('Tab');
      hsMode = 'bundled';
      await mark(page, '#bulktag');
      await redrawn(page, '#bulktag');
      hsMode = 'remote';
      releaseBulk();
      holdBulk = null;
      await until(() => page.evaluate(() => document.querySelector('#bulktag')?.getAttribute('aria-disabled') !== 'true'));
      const afterTabId = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
      check(afterTabId !== 'bulktag', `${cfg.label} Tag my library: Tab off #bulktag mid-flight keeps focus away after savePoll redraw (active=${afterTabId})`);

      const libOv = await page.evaluate(() => ({
        ov: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth),
        small: ['#bulklabel', '#bulktag'].filter((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.width < 43.5 || r.height < 43.5; }).length,
      }));
      check(libOv.ov <= 0, `${cfg.label} My music: no horizontal overflow (${libOv.ov})`);
      if (cfg.mobile) check(libOv.small === 0, `${cfg.label} My music: #bulklabel/#bulktag >= 44 px (${libOv.small} small)`);

      // Saved state (no savePoll redraw): #bulktag clears aria-busy, aria-disabled, is-busy, and is-spinning when POST /tags/bulk settles
      savingState = { state: 'saved', pending: 0 };
      await fx.go(page, '/library');
      await page.waitForSelector('#bulktag');
      holdBulk = new Promise((res) => { releaseBulk = res; });
      await page.fill('#bulklabel', 'steady');
      await page.focus('#bulktag');
      await page.keyboard.press('Enter');
      await sleep(200);
      const steadyBusy = await page.evaluate(() => {
        const b = document.querySelector('#bulktag');
        return {
          busy: b?.getAttribute('aria-busy'),
          dis: b?.getAttribute('aria-disabled'),
          cls: b?.className || '',
        };
      });
      releaseBulk();
      holdBulk = null;
      const steadyCleared = await until(() => page.evaluate(() => {
        const b = document.querySelector('#bulktag');
        return /#steady: 2 songs tagged/.test(document.querySelector('#bulkout')?.textContent || '')
          && b?.getAttribute('aria-busy') === null
          && b?.getAttribute('aria-disabled') === null
          && !b?.classList.contains('is-busy')
          && !b?.classList.contains('is-spinning')
          && document.activeElement?.id === 'bulktag';
      }));
      check(steadyBusy.busy === 'true' && steadyBusy.dis === 'true' && /\bis-busy\b/.test(steadyBusy.cls) && !!steadyCleared, `${cfg.label} Tag my library: #bulktag clears aria-busy/aria-disabled without a redraw (${JSON.stringify(steadyBusy)}, cleared=${!!steadyCleared})`);

      await page.locator('#bulktag').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `after-bulktag-${cfg.label}.png`) });

      // Subsonic: Import button preserves keyboard focus
      await fx.go(page, '/sources/subsonic');
      await page.waitForSelector('[data-subpl="sub1"]');
      await page.focus('[data-subpl="sub1"]');
      await page.keyboard.press('Enter');
      const subKept = await until(() => page.evaluate(() => document.activeElement?.dataset?.subpl === 'sub1' && !document.querySelector('[data-subpl="sub1"]').disabled));
      check(!!subKept, `${cfg.label} subsonic: focus returns to [data-subpl="sub1"] after Import`);
      // (not after a click elsewhere while it ran)
      imports = [];
      holdImport = new Promise((res) => { releaseImport = res; });
      await page.keyboard.press('Enter');
      await until(() => imports.length === 1 && page.evaluate(() => document.activeElement === document.body));
      await page.mouse.click(4, 200);
      releaseImport();
      holdImport = null;
      await until(() => page.evaluate(() => !document.querySelector('[data-subpl="sub1"]').disabled));
      const subAway = await page.evaluate(() => document.activeElement?.dataset?.subpl || null);
      check(imports.length === 1 && subAway === null, `${cfg.label} subsonic: a click elsewhere meanwhile keeps the focus away from Import (${subAway})`);

      // Jellyfin: Import button aria-labels, layout/reach, focus restore, click elsewhere, and error focus
      await fx.go(page, '/sources/jellyfin');
      await page.waitForSelector('[data-jfpl="jf1"]');
      const jfStats = await page.evaluate(() => ({
        labels: [...document.querySelectorAll('[data-jfpl]')].map((b) => b.getAttribute('aria-label')),
        ov: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth),
      }));
      check(jfStats.labels.join('|') === 'Import Late Night Synth|Import One Song', `${cfg.label} jellyfin: Import buttons have playlist aria-labels (${jfStats.labels.join(', ')})`);
      check(jfStats.ov <= 0, `${cfg.label} jellyfin: no horizontal overflow (${jfStats.ov})`);
      if (cfg.mobile) {
        const reaches = await reachOf(page, '[data-jfpl]');
        check(reaches.length === 2 && reaches.every((r) => r.w >= 43.5 && r.h >= 43.5), `${cfg.label} jellyfin: Import buttons >= 44 px reach (${JSON.stringify(reaches)})`);
      }
      await page.focus('[data-jfpl="jf1"]');
      await page.keyboard.press('Enter');
      const jfKept = await until(() => page.evaluate(() => document.activeElement?.dataset?.jfpl === 'jf1' && !document.querySelector('[data-jfpl="jf1"]').disabled && /Imported “Late Night Synth”: 8 songs/.test(document.querySelector('#toast')?.textContent || '')));
      check(!!jfKept, `${cfg.label} jellyfin: focus returns to [data-jfpl="jf1"] and toast shows after Import`);
      imports = [];
      holdImport = new Promise((res) => { releaseImport = res; });
      await page.keyboard.press('Enter');
      await until(() => imports.length === 1 && page.evaluate(() => document.activeElement === document.body));
      await page.mouse.click(4, 200);
      releaseImport();
      holdImport = null;
      await until(() => page.evaluate(() => !document.querySelector('[data-jfpl="jf1"]').disabled));
      const jfAway = await page.evaluate(() => document.activeElement?.dataset?.jfpl || null);
      check(imports.length === 1 && jfAway === null, `${cfg.label} jellyfin: a click elsewhere meanwhile keeps the focus away from Import (${jfAway})`);
      importFail = true;
      await page.focus('[data-jfpl="jf1"]');
      await page.keyboard.press('Enter');
      const jfErrKept = await until(() => page.evaluate(() => /import failed/.test(document.querySelector('#toast')?.textContent || '') && document.activeElement?.dataset?.jfpl === 'jf1' && !document.querySelector('[data-jfpl="jf1"]').disabled));
      importFail = false;
      check(!!jfErrKept, `${cfg.label} jellyfin: failed Import reports error and returns focus to [data-jfpl="jf1"]`);

      // TIDAL: Escape/Cancel on Import dialog after background drawPls() still returns focus to replacement [data-tpl]
      holdPls = new Promise((res) => { releasePls = res; });
      await fx.go(page, '/sources/tidal');
      await page.waitForSelector('[data-tpl="tp2"]');
      await page.focus('[data-tpl="tp2"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open]');
      await mark(page, '[data-tpl="tp2"]');
      releasePls();
      holdPls = null;
      await redrawn(page, '[data-tpl="tp2"]');
      await page.keyboard.press('Escape');
      const tp2CancelFocus = await until(() => page.evaluate(() => document.activeElement?.dataset?.tpl === 'tp2'));
      check(!!tp2CancelFocus, `${cfg.label} TIDAL: cancelling Import after background drawPls() restores focus to replacement [data-tpl="tp2"]`);

      // One question at a time, and for the playlist pressed last: Import pressed again (on a redrawn button too) while
      // /play-order is read asks nothing more, and Import of another playlist takes over, then the first one again
      // (through: the held answers, n of them, are in the page, and the page has drawn since)
      const through = async (n = 1) => {
        const got = []; let all; const every = new Promise((res) => { all = res; });
        const see = (r) => { if (/\/v1\/play-order$/.test(new URL(r.url()).pathname)) { got.push(r.finished()); if (got.length === n) all(true); } };
        page.on('response', see);
        releasePlayOrder(); holdPlayOrder = null;
        const came = await Promise.race([every, sleep(15000)]); page.off('response', see);
        if (!came) throw new Error(`only ${got.length} of ${n} held /play-order answers came`);
        await Promise.all(got);
        await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(() => setTimeout(res, 50)), 0))));
      };
      const asked = () => page.evaluate(() => [...document.querySelectorAll('dialog[open] h2')].map((h) => h.textContent));
      // (patient: the app's 3 s limit on that read waits here, so a busy machine's slow presses don't run into it)
      await context.addInitScript(() => { const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms === 3000 && window.__patient ? 600000 : ms, ...a); });
      const patient = (on) => page.evaluate((x) => { window.__patient = x; }, on);
      holdPls = new Promise((res) => { releasePls = res; });
      await fx.go(page, '/sources/tidal');
      await page.waitForSelector('[data-tpl="tp1"]'); await patient(true);
      playOrderCalls = 0;
      holdPlayOrder = new Promise((res) => { releasePlayOrder = res; });
      await page.focus('[data-tpl="tp1"]');
      await mark(page, '[data-tpl="tp1"]');
      await page.keyboard.press('Enter');
      await until(() => playOrderCalls === 1);
      releasePls();
      holdPls = null;
      await redrawn(page, '[data-tpl="tp1"]');
      await page.click('[data-tpl="tp1"]');
      await sleep(100);
      const again = playOrderCalls;
      await page.click('[data-tpl="tp2"]');
      await until(() => playOrderCalls === 2);
      await page.click('[data-tpl="tp1"]');
      await until(() => playOrderCalls === 3);
      await through(3);
      const q = await asked();
      check(again === 1 && playOrderCalls === 3 && q.length === 1 && q[0] === 'Import “Hardstyle Mix”', `${cfg.label} TIDAL: Import pressed twice, then another playlist's, then the first one's, while /play-order loads: one question, for the one pressed last (${again} then ${playOrderCalls} reads, ${JSON.stringify(q)})`);
      if (q.length) { await page.keyboard.press('Escape'); await page.waitForSelector('dialog[open]', { state: 'detached' }); }
      await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0))));
      check(!(await page.$('dialog[open]')), `${cfg.label} TIDAL: no second dialog appears after closing`);

      // The same on a list nothing draws anew meanwhile: the button pressed last shows its progress, and the first one can
      // be pressed again at once, though the play order it asked for hasn't come. And a playlist without a name
      nameless = true;
      await fx.go(page, '/sources/tidal');
      await page.waitForSelector('[data-tpl="tp3"]'); await patient(true);
      await until(() => page.evaluate(() => !document.querySelector('details[data-svc="tidal"] .spin')));
      const busyNow = () => page.evaluate(() => [...document.querySelectorAll('[data-tpl]')].filter((b) => b.getAttribute('aria-busy') === 'true').map((b) => b.dataset.tpl).join());
      playOrderCalls = 0;
      holdPlayOrder = new Promise((res) => { releasePlayOrder = res; });
      await page.click('[data-tpl="tp1"]');
      await until(() => playOrderCalls === 1);
      await page.click('[data-tpl="tp3"]');
      await until(() => playOrderCalls === 2);
      const b3 = !!(await until(async () => (await busyNow()) === 'tp3', 1500));
      const at3 = await busyNow();
      await page.click('[data-tpl="tp1"]');
      await until(() => playOrderCalls === 3, 1500);
      const b1 = !!(await until(async () => (await busyNow()) === 'tp1', 1500));
      await through(playOrderCalls);
      const q2 = await asked();
      check(b3 && b1 && playOrderCalls === 3 && q2.length === 1 && q2[0] === 'Import “Hardstyle Mix”', `${cfg.label} TIDAL: Import of one playlist, another and the first again: the one pressed last is busy and asked about (${at3}, ${b1}, ${playOrderCalls} reads, ${JSON.stringify(q2)})`);
      if (q2.length) { await page.keyboard.press('Escape'); await page.waitForSelector('dialog[open]', { state: 'detached' }); }
      await page.click('[data-tpl="tp3"]');
      const q3 = await until(async () => { const x = await asked(); return x.length ? x : null; });
      check(!!q3 && q3.join() === 'Import this playlist', `${cfg.label} TIDAL: a playlist without a name is asked about without one (${JSON.stringify(q3)})`);
      await page.keyboard.press('Escape'); await page.waitForSelector('dialog[open]', { state: 'detached' });
      nameless = false;

      // A node that doesn't answer the play order (it is only words in the question): asked all the same
      await patient(false);
      playOrderCalls = 0;
      holdPlayOrder = new Promise((res) => { releasePlayOrder = res; });
      await page.click('[data-tpl="tp1"]');
      const late = await page.waitForSelector('dialog[open]', { timeout: 12000 }).then(() => true, () => false);
      const slow = await page.evaluate(() => document.querySelector('dialog[open]')?.innerText || '');
      check(late && playOrderCalls === 1 && /Import “Hardstyle Mix”/.test(slow) && /\(your play order\)/.test(slow), `${cfg.label} TIDAL: the question comes though /play-order doesn't answer (${late}, ${JSON.stringify(slow.slice(0, 60))})`);
      if (late) { await page.keyboard.press('Escape'); await page.waitForSelector('dialog[open]', { state: 'detached' }); }
      await through();
      check(!(await page.$('dialog[open]')), `${cfg.label} TIDAL: its late answer asks nothing more`);

      // Spotify: gone from the button before the answer, no question comes: another page, another page of Settings,
      // and the service closed by hand
      const goneBefore = async (what, leave, there, answers = 1) => {
        await fx.go(page, '/sources/spotify');
        await page.waitForSelector('[data-spl="sp1"]'); await patient(true);
        playOrderCalls = 0;
        holdPlayOrder = new Promise((res) => { releasePlayOrder = res; });
        await page.focus('[data-spl="sp1"]');
        await page.keyboard.press('Enter');
        const pressed = await until(() => playOrderCalls === 1);
        await leave();
        const left = await until(there);
        await through(answers);
        const n = (await asked()).length;
        check(!!pressed && !!left && n === 0, `${cfg.label} Spotify: ${what} while /play-order loads: no question comes (pressed ${!!pressed}, left ${!!left}, ${n} dialogs)`);
      };
      await goneBefore('another page', () => page.click(cfg.mobile ? '#bottomnav [data-bnav="library"]' : '.nav-item[data-view="playlists"]'), () => page.evaluate(() => !/\/(sources|settings)/.test(location.pathname) && !document.querySelector('[data-spl]')));
      // (Settings, opened again, reads the play order itself too: two answers)
      await goneBefore('another page and back', async () => { await page.click(cfg.mobile ? '#bottomnav [data-bnav="library"]' : '.nav-item[data-view="playlists"]'); await until(() => page.evaluate(() => !document.querySelector('[data-spl]'))); playOrderCalls = 0; await page.goBack(); }, async () => playOrderCalls > 0 && page.evaluate(() => !!document.querySelector('[data-spl="sp1"]') && !document.querySelector('[data-spl="sp1"]').closest('[hidden], [inert], details:not([open])')), 2);
      if (!cfg.mobile) await goneBefore('another page of Settings', () => page.click('#settab-playback'), () => page.evaluate(() => !!document.querySelector('#set-playback:not([hidden])') && !!document.querySelector('[hidden] [data-spl="sp1"]')));
      await goneBefore('its service closed', () => page.click('details[data-svc="spotify"] > summary'), () => page.evaluate(() => !!document.querySelector('details[data-svc="spotify"]:not([open]) [data-spl="sp1"]')));

      check(!state.errors.length, `${cfg.label}: zero page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
