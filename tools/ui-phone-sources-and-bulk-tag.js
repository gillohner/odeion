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
      let holdPls = null;
      let releasePls = null;

      let holdImport = null;
      let releaseImport = null;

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
          ],
        },
        '/sources/tidal/signin': { body: { ways: [], in_use: { way: 'device' }, details: { status: { signed_in: true, configured: true } } } },
        '/sources/tidal/collection': {
          body: {
            albums: [{ id: 'album:1', kind: 'album', title: 'Journey', creator: 'Sefa', year: 2024, image: '/v1/missing-tidal-1.jpg' }],
            tracks: [{ id: 'track:2', kind: 'track', title: 'Road Home', creator: 'Sefa', year: 2024, image: '/v1/missing-tidal-2.jpg' }],
          },
        },
        '/sources/tidal/playlists/tp1/import': { body: { playlist: { summary: { id: 'c1', name: 'Hardstyle Mix' } }, imported: 14, kept: 0, skipped: 0 } },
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
        '/sources/subsonic/playlists/sub1/import': { body: { playlist: { summary: { id: 'c4', name: 'Subsonic Mix' } }, imported: 6, skipped: 0 } },
        '/play-order': { body: { order: ['library', 'tidal'], services: [] } },
        '/playlists': { body: [] },
        '/me/music': { body: { files: [], count: 0, bytes: 0 } },
        '/node/settings': { body: {} },
      };

      const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.mobile, fixtures });
      if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });

      await page.route('**/v1/sources/spotify/playlists/sp1/import*', async (r) => {
        if (holdImport) await holdImport;
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ playlist: { summary: { id: 'c2', name: 'Spotify Mix' } }, imported: 10, kept: 0, skipped: 0 }),
        });
      });

      await page.route('**/v1/sources/tidal/playlists', async (r) => {
        if (holdPls) await holdPls;
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { id: 'tp1', name: 'Hardstyle Mix', items: 14, description: 'High energy favorites' },
            { id: 'tp2', name: 'Chill Drive', items: 8, description: '' },
          ]),
        });
      });

      await page.route('**/v1/storage', async (r) => {
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ homeserver: { mode: 'remote', quota_mb: 1000, used_bytes: 1024 }, saving: savingState }),
        });
      });

      await page.route('**/v1/tags/bulk', async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        bulkCalls.push(body.label || '');
        if (holdBulk) await holdBulk;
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
      releasePls();
      holdPls = null;
      await sleep(150);
      const tidalBgFocus = await page.evaluate(() => document.activeElement?.dataset?.tpl || null);
      check(tidalBgFocus === 'tp2', `${cfg.label} TIDAL: background playlists refresh preserves focus on [data-tpl="tp2"] (got ${tidalBgFocus})`);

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
      await page.keyboard.press('Enter');
      const tp1Focused = await until(() => page.evaluate(() => document.activeElement?.dataset?.tpl === 'tp1'));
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
        await sleep(150);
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
      await sleep(80);
      if (cfg.mobile) { await page.click('[data-src-back]'); await page.waitForSelector('[data-srctab="tidal"]'); }
      await page.click('[data-srctab="tidal"]');
      await page.waitForSelector('#tidalmine');
      if (cfg.mobile) { await page.click('[data-src-back]'); await page.waitForSelector('[data-srctab="spotify"]'); }
      await page.click('[data-srctab="spotify"]');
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

      // Wait through a savePoll redraw (3 s): #bulkout text stays
      await sleep(3300);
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
      await sleep(3300); // savePoll redraws while POST /tags/bulk is in flight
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
      check(stayedBlurred && afterBlurId !== 'bulktag', `${cfg.label} Tag my library: clicking blank space mid-flight does not steal focus back to #bulktag (active=${afterBlurId})`);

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

      // TIDAL: Escape/Cancel on Import dialog after background drawPls() still returns focus to replacement [data-tpl]
      holdPls = new Promise((res) => { releasePls = res; });
      await fx.go(page, '/sources/tidal');
      await page.waitForSelector('[data-tpl="tp2"]');
      await page.focus('[data-tpl="tp2"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog[open]');
      releasePls();
      holdPls = null;
      await sleep(150);
      await page.keyboard.press('Escape');
      const tp2CancelFocus = await until(() => page.evaluate(() => document.activeElement?.dataset?.tpl === 'tp2'));
      check(!!tp2CancelFocus, `${cfg.label} TIDAL: cancelling Import after background drawPls() restores focus to replacement [data-tpl="tp2"]`);

      check(!state.errors.length, `${cfg.label}: zero page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
