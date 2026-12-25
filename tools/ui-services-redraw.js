// Settings › Music services, drawn again while someone uses it:
//   * a switch pressed in a service far down, or in one that switched off sorts last: the list and the open
//     service stay on screen while they are read again, then the scroll, the service's place in the list and the
//     focus on the switch are as they were (it went to the top, focus gone);
//   * switched off and on again, the read asked for in between answering last: Search still has the service;
//   * a library scan that ends while a server's address and password are typed: they stay, and the page is
//     drawn again once nothing typed is left (every field was emptied);
//   * a field that was saved (a speaker's DSP, a backup's passphrase), also on another page of Settings, holds no
//     redraw back; one typed and not saved there does;
//   * a service closed and opened again while its first read is slow: that late answer doesn't draw over the new one;
//   * a service opened by hand is in the address: Back opens it again, and closing it takes it out;
//   * Advanced stays open, and what an address asks for is still done when the page is drawn again before the list came.
//   node tools/ui-services-redraw.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'services-redraw-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const IDS = ['tidal', 'qobuz', 'spotify', 'deezer', 'youtube', 'soundcloud', 'bandcamp', 'archive', 'audius', 'podcasts', 'plex', 'jellyfin', 'subsonic', 'audiobookshelf'];
const NAMES = { subsonic: 'Your server' };
const listOf = () => IDS.map((id) => ({ id, name: NAMES[id] || id[0].toUpperCase() + id.slice(1), description: `About ${id}`, status: 'ready', sign_in: '', enabled: true, healthy: true, features: ['search', 'play'], stage: 'stable' }));
const info = (scanning) => ({ body: { name: 'Fixture node', offline: false, scanning, library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 } } });

// (a wait that ends the check instead of the script standing still)
const within = (p, ms = 15000) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), ms).unref())]);

(async () => {
  const browser = await chromium.launch();
  for (const width of [1280, 412]) {
    const at = `${width}px`;
    const open = async (more = {}) => {
      const srcs = listOf();
      const made = await fx.create(browser, width, { mobile: width < 600, fixtures: {
        '/info': info(false), '/node/apps': { body: [] }, '/sources/subsonic/server': { body: { connected: false } }, '/sources/jellyfin/server': { body: { connected: false } },
        '/play-order': { body: { order: ['library', ...IDS], services: IDS.map((id) => ({ id, name: id, connected: true })) } }, ...more } });
      const { context, page } = made;
      // The services as the node has them; `hold.next`: the next read waits (with the list as it was when asked)
      // (`hold.all`: every read waits)
      const hold = { next: null, asked: null, all: null };
      await context.route('**/v1/sources', async (r) => {
        const snap = JSON.stringify(srcs); const h = hold.next || hold.all; hold.next = null;
        if (h) { if (hold.asked) hold.asked(); await h; }
        await r.fulfill({ contentType: 'application/json', body: snap }).catch(() => {}); if (h && hold.answered) hold.answered();
      });
      await context.route('**/v1/sources/*/enabled', (r) => { const id = r.request().url().split('/').at(-2); srcs.find((x) => x.id === id).enabled = r.request().postDataJSON().enabled; return r.fulfill({ contentType: 'application/json', body: '{}' }); });
      const holdNext = () => { let free; hold.next = new Promise((res) => { free = res; }); const asked = within(new Promise((res) => { hold.asked = res; })); const answered = within(new Promise((res) => { hold.answered = res; })); return { free, asked, answered }; };
      return { ...made, srcs, hold, holdNext };
    };
    const svc = (id) => `#servicesbox details[data-svc="${id}"]`;
    const body = (page, id) => page.locator(`${svc(id)}[open] .svc-body`);
    // (every press here goes to the control where it is: nothing scrolls it into place first)
    const top = (page) => page.evaluate(() => Math.round(document.querySelector('#main').scrollTop));
    const mark = (page) => page.evaluate(() => { document.querySelector('#servicesbox details').dataset.before = '1'; });
    const drawnAgain = (page) => page.waitForFunction(() => { const d = document.querySelector('#servicesbox details'); return d && !d.dataset.before; }, null, { timeout: 8000 }).then(() => true, () => false);

    // 1. The place, the open service and the focus over a switch; Advanced stays open. (subsonic is the last one;
    //    audius would sort after all the ones that are on, once off)
    for (const id of ['subsonic', 'audius']) {
      let slow = null; const { context, page, state, holdNext } = await open();
      await context.route('**/v1/sources/subsonic/server', async (r) => { if (slow) await slow; await r.fulfill({ contentType: 'application/json', body: '{"connected":false}' }).catch(() => {}); });
      await fx.go(page, '/settings/services');
      await page.locator(`${svc(id)} > summary`).click();
      const sw = `${svc(id)} [data-src-on="${id}"]`; await page.locator(sw).waitFor();
      await page.evaluate(() => { document.querySelector('details.set-adv[data-adv="services"]').open = true; });
      await page.locator(sw).scrollIntoViewIfNeeded(); await page.focus(sw);
      const spot = () => page.evaluate((q) => { const e = document.querySelector(q)?.closest('details'); return { top: Math.round(document.querySelector('#main').scrollTop), y: e ? Math.round(e.getBoundingClientRect().top) : null, list: document.querySelectorAll('#servicesbox details[data-svc]').length, order: [...document.querySelectorAll('#servicesbox details[data-svc]')].map((d) => d.dataset.svc).join() }; }, sw);
      const before = await spot(); await mark(page); await page.evaluate((q) => { document.querySelector(q).old = true; }, sw); // (no data-: the page finds the switch again by those)
      let free; if (id === 'subsonic') slow = new Promise((res) => { free = res; });
      const h = holdNext(); await page.keyboard.press('Space'); const asked = await h.asked; await page.waitForTimeout(150);
      const mid = await spot();
      check(asked && mid.list === 14 && Math.abs(mid.top - before.top) <= 2 && mid.y === before.y, `${at}: ${id} switched off: the list stays while it is read again (${mid.list} services, ${before.top} → ${mid.top})`);
      h.free(); const drew = await drawnAgain(page);
      if (free) {
        // (the list is new, the service itself still read: what it showed is there)
        const still = await page.evaluate((q) => { const e = document.querySelector(q); return !!e && !!e.old && !!document.querySelector('#subform') && document.activeElement === e; }, sw);
        check(drew && still, `${at}: ${id}: its details stay until they are read again, with the focus`);
        slow = null; free();
      }
      const back = await page.waitForFunction((q) => { const e = document.querySelector(q); return !!e && !e.old && document.activeElement === e && !e.checked; }, sw, { timeout: 5000 }).then(() => true, () => false);
      const after = { ...await spot(), ...await page.evaluate(() => ({ open: [...document.querySelectorAll('#servicesbox details[data-svc][open]')].map((d) => d.dataset.svc).join(), adv: document.querySelector('details.set-adv[data-adv="services"]').open, foc: document.activeElement?.dataset?.srcOn || document.activeElement?.tagName })) };
      check(before.top > 100 && Math.abs(after.top - before.top) <= 2 && Math.abs(after.y - before.y) <= 2 && after.order === before.order, `${at}: ${id}: the service stays where it is (scrolled ${before.top} → ${after.top}, at ${before.y} → ${after.y}, same order ${after.order === before.order})`);
      check(drew && back && after.open === id, `${at}: ${id}: the focus is on the new switch, the service still open (${after.foc}, open ${after.open})`);
      check(after.adv, `${at}: ${id}: Advanced stays open`);
      await page.screenshot({ path: path.join(SHOTS, `switch-${id}-${width}.png`) });
      check(!state.errors.length, `${at}: ${id} switched: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 2. Off, then on again; the read asked for while it was off answers last
    {
      const { context, page, state, holdNext } = await open();
      await fx.go(page, '/settings/services?source=deezer');
      const sw = `${svc('deezer')} [data-src-on="deezer"]`; await page.locator(sw).waitFor();
      const h = holdNext(); await page.locator(sw).click(); const asked = await h.asked;
      await mark(page); await page.locator(sw).click();
      const drew = asked && await drawnAgain(page);
      await page.evaluate(() => { document.querySelector('#servicesbox details').dataset.newest = '1'; });
      h.free(); await h.answered; await page.waitForTimeout(400);
      const kept = await page.evaluate(() => !!document.querySelector('#servicesbox details').dataset.newest);
      check(kept, `${at}: the late read doesn't draw the list again`);
      const on = await page.evaluate((s) => document.querySelector(s)?.checked, sw);
      await page.evaluate(() => { const s = document.querySelector('#search'); s.value = 'queen'; s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
      await page.waitForSelector('#scopechips [data-scope-in="tidal"]', { state: 'attached' });
      const chip = await page.locator('#scopechips [data-scope-in="deezer"]').count();
      check(drew && on === true && chip === 1, `${at}: a late read from before the last switch changes nothing (switch ${on}, Search has Deezer: ${chip})`);
      check(!state.errors.length, `${at}: late read: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 3. A scan ends while a sign-in is typed
    {
      const { context, page, state } = await open({ '/info': info(true) });
      await fx.go(page, '/settings/services?source=subsonic');
      await body(page, 'subsonic').locator('#subform').waitFor();
      await page.fill('#subform [name="url"]', 'https://music.example.org'); await page.fill('#subform [name="password"]', 'secret');
      await page.evaluate(() => document.activeElement.blur()); await mark(page);
      state.fixtures['/info'] = info(false);
      await page.waitForFunction(() => /Library up to date/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 });
      await page.waitForTimeout(700);
      const typed = await page.evaluate(() => { const f = document.querySelector('#subform'); return f ? [f.elements.url.value, f.elements.password.value].join() : ''; });
      check(typed === 'https://music.example.org,secret', `${at}: a scan's end leaves what is typed (${typed})`);
      const still = await page.evaluate(() => !!document.querySelector('#servicesbox details').dataset.before);
      await page.evaluate(() => { const f = document.querySelector('#subform'); f.elements.url.value = ''; f.elements.password.value = ''; });
      check(still && await drawnAgain(page), `${at}: the page is drawn again once nothing typed is left`);
      check(!state.errors.length, `${at}: scan: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 4. Closed and opened again: its first, slow read answers last
    {
      const { context, page, state } = await open();
      let n = 0; let free; const first = new Promise((res) => { free = res; }); let done; const answered = new Promise((res) => { done = res; });
      await context.route('**/v1/sources/jellyfin/server', async (r) => {
        const mine = ++n; if (mine === 1) await first;
        await r.fulfill({ contentType: 'application/json', body: JSON.stringify(mine === 1 ? { connected: false } : { connected: true, user: 'bob', server_name: 'Home' }) }); if (mine === 1) done();
      });
      await context.route('**/v1/sources/jellyfin/playlists', (r) => r.fulfill({ contentType: 'application/json', body: '[]' }));
      await fx.go(page, '/settings/services');
      await page.locator(`${svc('jellyfin')} > summary`).click(); for (let i = 0; i < 100 && n < 1; i++) await page.waitForTimeout(50);
      await page.locator(`${svc('audius')} > summary`).click(); await page.waitForSelector(`${svc('jellyfin')}:not([open])`, { state: 'attached' });
      await page.locator(`${svc('jellyfin')} > summary`).click();
      const signed = await body(page, 'jellyfin').getByText('Signed in as bob').waitFor({ timeout: 5000 }).then(() => true, () => false);
      free(); await within(answered); await page.waitForTimeout(300);
      const now = await body(page, 'jellyfin').innerText();
      check(signed && n === 2 && /Signed in as bob/.test(now), `${at}: an older read of a service doesn't draw over the newer one (${n} reads, ${now.slice(0, 60).replace(/\s+/g, ' ')})`);
      check(!state.errors.length, `${at}: reopened: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 5. The address follows the service opened by hand
    {
      const { context, page, state } = await open();
      await fx.go(page, '/settings/services?source=tidal'); await page.waitForSelector(`${svc('tidal')}[open]`);
      await page.locator(`${svc('subsonic')} > summary`).click();
      const url = await page.waitForFunction(() => location.search === '?source=subsonic', null, { timeout: 3000 }).then(() => true, () => false);
      check(url, `${at}: a service opened by hand is in the address (${await page.evaluate(() => location.pathname + location.search)})`);
      await page.evaluate(() => document.querySelector('[data-view="playlists"]').click()); await page.waitForFunction(() => location.pathname === '/playlists');
      await page.goBack();
      const again = await page.waitForSelector(`${svc('subsonic')}[open]`, { timeout: 5000 }).then(() => true, () => false);
      check(again && await page.locator(`${svc('tidal')}[open]`).count() === 0, `${at}: Back opens it again`);
      await page.locator(`${svc('subsonic')} > summary`).click();
      const gone = await page.waitForFunction(() => location.pathname === '/settings/services' && !location.search, null, { timeout: 3000 }).then(() => true, () => false);
      check(gone, `${at}: closing it takes it out of the address (${await page.evaluate(() => location.pathname + location.search)})`);
      check(!state.errors.length, `${at}: address: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 6. Drawn again before the list came: the service and Advanced asked for still open
    for (const [url, what, sel] of [['/sources/subsonic', 'the service', `${svc('subsonic')}[open]`], ['/settings/apps', 'Advanced', 'details.set-adv[data-adv="services"][open]']]) {
      const { context, page, state, hold } = await open({ '/info': info(true) });
      let free; hold.all = new Promise((res) => { free = res; });
      await fx.go(page, url); await page.waitForSelector('#servicesbox', { state: 'attached' });
      await page.evaluate(() => { document.querySelector('.set-panel').dataset.before = '1'; });
      state.fixtures['/info'] = info(false); // (the scan's end draws the page again)
      const redrawn = await page.waitForFunction(() => { const p = document.querySelector('.set-panel'); return p && !p.dataset.before; }, null, { timeout: 8000 }).then(() => true, () => false);
      const none = await page.locator('#servicesbox details').count() === 0;
      hold.all = null; free();
      const opened = await page.waitForSelector(sel, { timeout: 5000 }).then(() => true, () => false); await page.waitForTimeout(300);
      check(redrawn && none && opened, `${at}: ${url} drawn again before its list came still opens ${what} (drawn again ${redrawn}, no list then ${none}, open ${opened})`);
      check(!state.errors.length, `${at}: ${url}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 6b. Saved fields hold no redraw back, on whichever page of Settings they are
    for (const what of ['dsp', 'backup', 'left', 'unsaved']) {
      const zones = [{ id: 'linn', name: 'Linn', output: 'upnp:linn', transport: 'stopped', queue: [], queue_index: null, queue_version: 1, repeat: 'off', radio: false, error: null, acked: 1, sync: 'single', crossfade_ms: 0, volume: { percent: 25, muted: false }, now_playing: null }];
      const { context, page, state } = await open({ '/info': info(true), '/zones': { body: zones }, '/outputs': { body: [{ id: 'upnp:linn', name: 'Linn', kind: 'upnp', caps: { max_pcm_bits: 24, pcm_rates: [44100], dsd: false } }] },
        '/zones/linn/dsp': { body: { headroom_db: 0, volume_db: null, max_volume_db: null, loudness: 'off', dsd_mode: 'auto', dither: true, resample: false, crossfeed: null, eq: [] } } });
      await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { try { const j = JSON.parse(m); if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); } catch { /* not JSON */ } });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones }));
      });
      let saved = 0;
      await context.route('**/v1/zones/linn/dsp', (r) => { if (r.request().method() !== 'PUT') return r.fallback(); saved++; return r.fulfill({ contentType: 'application/json', body: r.request().postData() }); });
      let free = () => {}; const slow = what === 'left' ? new Promise((res) => { free = res; }) : null;
      await context.route('**/v1/backup', async (r) => { if (r.request().method() !== 'POST') return r.fallback(); saved++; if (slow) await slow; return r.fulfill({ contentType: 'application/octet-stream', headers: { 'content-disposition': 'attachment; filename="x.pmbackup"' }, body: 'x' }); });
      if (what === 'left') {
        // (Settings left while the node makes the backup: it is saved all the same, and said so)
        await fx.go(page, '/settings/backup'); await page.locator('#bkdown').click(); for (let i = 0; i < 100 && !saved; i++) await page.waitForTimeout(50);
        await page.evaluate(() => document.querySelector('[data-view="playlists"]').click()); await page.waitForSelector('#bkform', { state: 'detached' });
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); free();
        const words = await page.waitForFunction(() => document.querySelector('#toast')?.textContent.trim(), null, { timeout: 8000 }).then((h) => h.jsonValue(), () => 'nothing');
        check(saved === 1 && /Backup saved/.test(words), `${at}: Settings left while a backup is made: it is said to be saved (${words})`);
        check(!state.errors.length, `${at}: left: no page errors (${state.errors.join('; ')})`);
        await context.close(); continue;
      }
      if (what === 'backup') {
        await fx.go(page, '/settings/backup'); await page.locator('#bkpass').fill('a long one'); await page.locator('#bkpass2').fill('a long one');
        const said = page.waitForFunction(() => /Backup saved/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 });
        await page.locator('#bkpass2').press('Enter'); await said;
        const foc = await page.waitForFunction(() => document.activeElement?.id === 'bkdown', null, { timeout: 3000 }).then(() => true, () => false);
        check(foc && await page.locator('#bkpass2').isHidden(), `${at}: after Enter in the passphrase the focus is on Download a backup`);
      } else {
        await fx.go(page, '/settings/playback'); await page.locator('[data-dsp="linn"]').click(); await page.locator('#d-headroom').fill('-4');
        if (what === 'dsp') { const said = page.waitForFunction(() => /DSP saved/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 }); await page.locator('#d-save').click(); await said; }
      }
      await page.evaluate(() => { document.activeElement?.blur(); document.querySelector('.set-panel').dataset.before = '1'; });
      // (another page of Settings: beside the first on a wide window; a phone shows one at a time)
      if (width >= 600) await page.locator('#settab-accounts').click();
      const same = await page.evaluate(() => !!document.querySelector('.set-panel')?.dataset.before);
      state.fixtures['/info'] = info(false);
      await page.waitForFunction(() => /Library up to date/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 });
      const drew = await page.waitForFunction(() => { const p = document.querySelector('.set-panel'); return p && !p.dataset.before; }, null, { timeout: what === 'unsaved' ? 1200 : 6000 }).then(() => true, () => false);
      if (what === 'unsaved') check(same && !drew && await page.evaluate(() => document.querySelector('#d-headroom')?.value) === '-4', `${at}: a DSP value typed and not saved is kept over a scan's end`);
      else check(same && saved === 1 && drew, `${at}: once saved, ${what === 'dsp' ? 'the DSP' : 'the backup’s passphrase'} holds no redraw back (same page ${same}, saved ${saved}, drawn again ${drew})`);
      check(!state.errors.length, `${at}: ${what}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 7. A listener: the keyboard on another service's row stays on it, though the open one is emptied and read again
    {
      const own = ['tidal', 'qobuz', 'spotify'].map((source) => ({ source, name: source, connected: false, available: true }));
      const way = (source) => ({ body: { source, chosen: 'device', in_use: null, ways: [{ id: 'device', label: 'A code', note: 'Enter it', available: true, recommended: true }, { id: 'paste', label: 'Paste', note: 'Paste it', action: 'paste', available: true }], details: { status: {}, unofficial: {} }, imports: [], places: [] } });
      const { context, page, state } = await fx.create(browser, width, { mobile: width < 600, role: 'listener', token: 'pml_fixture-listener', fixtures: { '/info': info(true), '/me/sources': { body: { plays_with: 'own', use: 'own', may_choose: false, policy: 'own' } }, '/me/services': { body: own }, '/sources/tidal/signin': way('tidal') } });
      await fx.go(page, '/settings/services'); await page.locator(`${svc('tidal')} > summary`).click();
      await page.locator(`${svc('tidal')} [data-sg="other"]`).waitFor();
      await page.focus(`${svc('qobuz')} > summary`); await mark(page);
      state.fixtures['/info'] = info(false);
      const drew = await drawnAgain(page); await page.waitForTimeout(200);
      const foc = await page.evaluate(() => document.activeElement?.closest('details[data-svc]')?.dataset.svc || document.activeElement?.tagName);
      check(drew && foc === 'qobuz', `${at}: a listener's focus stays on the row it was on (drawn again ${drew}, ${foc})`);
      check(!state.errors.length, `${at}: listener: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 8. Reloading Settings target addresses keeps Advanced & section target; section routes jump there
    {
      const { context, page, state } = await open({
        '/people': { body: { people: Array.from({ length: 8 }, (_, k) => ({ key: 'a'.repeat(51) + k, name: `Person ${k + 1}`, access: 'music', music_enabled: true })), invites: [], homeserver: { configured: false, reachable: false } } },
        '/people/zones': { body: { zones: [] } },
        '/party': { body: [] },
        '/usage/me': { body: { schema: 'pm-usage/1', node_on: true, sharing: true, saved: true, choice: 1, generation: 1, notice_seen: 1, notice_version: 1, role: 'owner', limits: { raw_retention_days: 14, aggregate_retention_days: 90 } } },
        '/node/usage': { body: { enabled: false, saved: true, generation: 1, events: 0, aliases: 0, limits: { raw_retention_days: 14, aggregate_retention_days: 90 } } },
        '/homeserver/bundled': { body: { configured: true, reachable: true, icann_domain: 'hs.example', users: 2, unused_invites: 1, disk_used_mb: 12 } },
        '/remote/tunnel': { body: { available: true, configured: true, homeserver_domain: 'pub.example', homeserver_reachable: true } },
      });
      await page.setViewportSize({ width, height: 640 });
      for (const [url, tab, sel, adv, ctlSel] of [
        ['/settings/privacy', 'accounts', '#usageme', true, '[data-usage="stop"]'],
        ['/settings/apps', 'services', '#svcadv', true, null],
        ['/settings/usage', 'node', '#usagenode', true, '[data-usage-node="on"]'],
        ['/settings/backup', 'node', '#backupcard', true, null],
        ['/settings/people', 'node', '#peoplebox', false, null],
        ['/settings/discover', 'node', '#set-discover', false, null],
        ['/settings/homeserver', 'node', '#set-homeserver', false, null],
        ['/settings/remote', 'node', '#remotebox', false, null],
      ]) {
        const targetBox = (s, ctl) => page.evaluate(([q, c]) => {
          const m = document.querySelector('#main');
          const el = document.querySelector(q);
          const box = el && getComputedStyle(el).display === 'contents' ? (el.firstElementChild || el.closest('.set-group') || el) : el;
          if (!m || !box) return null;
          const r = box.getBoundingClientRect(); const mr = m.getBoundingClientRect();
          const cr = c ? document.querySelector(`${q} ${c}`)?.getBoundingClientRect() : null;
          return { st: m.scrollTop, inView: r.height > 0 && r.top < mr.bottom && r.bottom > mr.top && (!c || (!!cr && cr.height > 0 && cr.top >= mr.top && cr.bottom <= mr.bottom)) };
        }, [s, ctl]);
        const waitSettled = (s, ctl) => page.waitForFunction(([t, q, c]) => {
          const m = document.querySelector('#main');
          const el = document.querySelector(q);
          const box = el && getComputedStyle(el).display === 'contents' ? (el.firstElementChild || el.closest('.set-group') || el) : el;
          if (!m || !box || document.querySelector(`#set-${t} .skeleton`)) return false;
          const r = box.getBoundingClientRect(); const mr = m.getBoundingClientRect();
          const cr = c ? document.querySelector(`${q} ${c}`)?.getBoundingClientRect() : null;
          return m.scrollTop > 0 && r.height > 0 && r.top < mr.bottom && r.bottom > mr.top && (!c || (!!cr && cr.height > 0 && cr.top >= mr.top && cr.bottom <= mr.bottom));
        }, [tab, s, ctl], { timeout: 8000 }).catch(() => {});
        await fx.go(page, url);
        await page.waitForSelector(`#set-${tab}:not([hidden]) ${sel}`, { state: 'attached', timeout: 8000 });
        await waitSettled(sel, ctlSel);
        const beforeUrl = await page.evaluate(() => location.pathname + location.search);
        const b1 = await targetBox(sel, ctlSel);
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector(`#set-${tab}:not([hidden]) ${sel}`, { state: 'attached', timeout: 8000 });
        await waitSettled(sel, ctlSel);
        const advOk = !adv || await page.$eval(`#set-${tab} details.set-adv`, (d) => d.open);
        const b2 = await targetBox(sel, ctlSel);
        check(beforeUrl.includes('jump=') && advOk && b1 && b1.st > 0 && b1.inView && b2 && b2.inView, `${at}: ${url} jumps to ${sel} and keeps target across reload (${beforeUrl}, adv=${advOk}, before=${JSON.stringify(b1)}, after=${JSON.stringify(b2)})`);
      }
      check(!state.errors.length, `${at}: reload/jumps: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 9. /settings/apps never jumps to Advanced a second time when an overlapping draw finishes after the first list
    {
      let holdNodeSettings = null; let holdFirstSources = null; let sourcesRead = 0;
      let settingsHits = 0; let onSecondSettings; const secondSettingsHit = new Promise((res) => { onSecondSettings = res; });
      let onSecondSources; const secondSourcesDone = new Promise((res) => { onSecondSources = res; });
      const { context, page, state } = await open({ '/info': info(true) });
      await page.setViewportSize({ width, height: 640 });
      await context.route('**/v1/sources', async (r) => {
        sourcesRead++;
        if (sourcesRead === 1 && holdFirstSources) await holdFirstSources;
        await r.fulfill({ contentType: 'application/json', body: JSON.stringify(listOf()) });
        if (sourcesRead >= 2) onSecondSources();
      });
      await context.route('**/v1/node/settings', async (r) => {
        if (r.request().method() === 'GET') {
          settingsHits++;
          if (settingsHits === 2) onSecondSettings();
          if (holdNodeSettings) await holdNodeSettings;
        }
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ contact: '', discovery: false, token_replaceable: true }) });
      });
      let freeSources; holdFirstSources = new Promise((res) => { freeSources = res; });
      await fx.go(page, '/settings/apps');
      await page.waitForSelector('#servicesbox', { state: 'attached', timeout: 8000 });
      let freeSettings; holdNodeSettings = new Promise((res) => { freeSettings = res; });
      // Wait for a second Settings draw (scan ended) to block on GET /node/settings while the first /sources is still open
      state.fixtures['/info'] = info(false);
      check(await within(secondSettingsHit, 8000), `${at}: /settings/apps second Settings draw started while first /sources waited`);
      holdFirstSources = null; freeSources();
      await page.waitForSelector('details.set-adv[data-adv="services"][open]', { timeout: 8000 });
      await page.evaluate(() => { document.querySelector('details.set-adv[data-adv="services"]').open = false; document.querySelector('#main').scrollTop = 0; });
      holdNodeSettings = null; freeSettings();
      check(await within(secondSourcesDone, 8000), `${at}: /settings/apps second draw's /sources finished`);
      await page.waitForTimeout(250);
      const stayedClosed = await page.evaluate(() => !document.querySelector('details.set-adv[data-adv="services"]')?.open && document.querySelector('#main').scrollTop === 0);
      check(stayedClosed, `${at}: /settings/apps overlapping redraw does not reopen or jump to Advanced a second time`);
      check(!state.errors.length, `${at}: apps no double-jump: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 10. Leaving Settings while Add renderer or Restore is in flight throws no error, and typed backup passphrase stays
    {
      const { context, page, state } = await open();
      let freeRend; const slowRend = new Promise((res) => { freeRend = res; });
      let freeRest; const slowRest = new Promise((res) => { freeRest = res; });
      let freeBk; const slowBk = new Promise((res) => { freeBk = res; });
      await context.route('**/v1/outputs/upnp', async (r) => { await slowRend; return r.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: 'u1', name: 'Speaker' }]) }); });
      await context.route('**/v1/restore*', async (r) => {
        const u = new URL(r.request().url());
        if (u.searchParams.get('check')) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ from_node: 'Old', made_at: 1700000000, counts: { tracks: 1, identified: 0, playlists: 0, favourites: 0, tags: 0, plays: 0 }, locked_signins: false, left_out: [] }) });
        await slowRest;
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ restored: { tracks: 1, identified: 0, playlists: 0, favourites: 0, tags: 0, plays: 0 }, rescan_started: false, signed_in: [], sign_in_again: [], notes: [], missing_folders: [] }) });
      });
      await context.route('**/v1/backup', async (r) => { await slowBk; return r.fulfill({ contentType: 'application/octet-stream', headers: { 'content-disposition': 'attachment; filename="x.pmbackup"' }, body: 'x' }); });
      // (a) Add renderer -> leave Settings before answer
      await fx.go(page, '/settings/playback');
      await page.waitForSelector('#set-playback details.set-adv', { state: 'attached', timeout: 8000 });
      await page.evaluate(() => { const d = document.querySelector('#set-playback details.set-adv'); if (d) d.open = true; });
      await page.locator('#rendaddr').fill('192.168.1.50');
      await page.locator('#rendadd').click();
      await page.evaluate(() => document.querySelector('[data-view="playlists"]').click());
      await page.waitForSelector('#rendaddr', { state: 'detached' });
      freeRend();
      await page.waitForFunction(() => /Renderer added/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 6000 });
      const rendErr = await page.evaluate(() => document.querySelector('#toast')?.classList.contains('error'));
      check(!rendErr && !state.errors.length, `${at}: leaving Settings before Add renderer settles shows no error toast`);
      // (b) Restore -> leave Settings before answer
      await fx.go(page, '/settings/backup');
      await page.locator('#rsfile').setInputFiles({ name: 'test.pmbackup', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
      await page.locator('#rsgo').click(); // arm
      await page.locator('#rsgo').click(); // start
      await page.evaluate(() => document.querySelector('[data-view="playlists"]').click());
      await page.waitForSelector('#rsreport', { state: 'detached' });
      freeRest();
      await page.waitForFunction(() => /Backup restored/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 6000 });
      const restErr = await page.evaluate(() => document.querySelector('#toast')?.classList.contains('error'));
      check(!restErr && !state.errors.length, `${at}: leaving Settings before Restore settles shows no error toast`);
      // (c) Typing a new passphrase while backup is in flight keeps the new passphrase
      await fx.go(page, '/settings/backup');
      await page.locator('#bkpass').fill('first');
      await page.locator('#bkpass2').fill('first');
      await page.locator('#bkdown').click();
      await page.locator('#bkpass').fill('second');
      freeBk();
      await page.waitForFunction(() => /Backup saved/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 6000 });
      const keptPass = await page.locator('#bkpass').inputValue();
      check(keptPass === 'second', `${at}: passphrase typed during backup is kept (${keptPass})`);
      check(!state.errors.length, `${at}: async settings forms: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  }
  await browser.close();
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
