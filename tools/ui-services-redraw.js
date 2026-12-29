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
//   * a code sign-in pressed while the list is drawn again shows its code, pressed twice it is asked for once, another
//     way opened meanwhile doesn't lose it, nothing is drawn once another service is open, and it is in no address;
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
    // 8. Code sign-in pressed while the list refreshes still draws the pending code into the live box (owner and listener)
    for (const [asListener, again] of [[false, false], [true, false], [false, true], [true, true]]) {
      let pending = null; let inUse = null; let uSignedIn = false; let browserWay = false; let browserPending = false;
      let releaseLogin = null;
      let loginAsked = null; let logins = 0; let signGate = null; let signAsked = null; let heldRead = null; let signBroken = false; let failOnce = false; let signReads = 0;
      const loginGate = new Promise((res) => { releaseLogin = res; });
      const loginSeen = within(new Promise((res) => { loginAsked = res; }));
      const tidalSignin = () => ({ source: 'tidal', chosen: 'device', in_use: inUse, ways: [...(browserWay ? [{ id: 'browser', label: 'Sign in with TIDAL', note: 'Browser', available: true }] : []), { id: 'device', label: 'A code', note: 'Enter it', available: true, recommended: true }, { id: 'paste', label: 'Paste', note: 'Paste it', action: 'paste', available: true }], details: { status: {}, unofficial: { pending, browser_pending: browserPending, browser_available: browserWay, signed_in: uSignedIn, enabled: uSignedIn } }, imports: [], places: [] });
      const own = ['tidal', 'qobuz', 'spotify'].map((source) => ({ source, name: source, connected: false, available: true }));
      const { context, page, state } = asListener
        ? await fx.create(browser, width, { mobile: width < 600, role: 'listener', token: 'pml_fixture-listener', fixtures: { '/info': info(true), '/me/sources': { body: { plays_with: 'own', use: 'own', may_choose: false, policy: 'own' } }, '/me/services': { body: own }, '/sources/tidal/signin': { body: tidalSignin() } } })
        : await open({ '/info': info(true), '/sources/tidal/signin': { body: tidalSignin() } });
      const logged = []; page.on('console', (m) => logged.push(m.text()));
      await context.route('**/v1/sources/tidal/signin', async (r) => { const snap = JSON.stringify(tidalSignin()); const once = failOnce && r.request().method() === 'GET'; if (once) failOnce = false; const broken = once || (signBroken && r.request().method() === 'GET'); if (r.request().method() === 'GET') signReads++; if (r.request().method() === 'GET' && signGate) { heldRead = r.request(); signAsked(); await signGate; } return r.fulfill(broken ? { status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'no answer' }) } : { contentType: 'application/json', body: snap }).catch(() => {}); });
      // (the held read, once the page has had its answer: as the node had it when it was asked)
      const heldAnswered = async () => { const a = await heldRead.response(); if (a) await a.finished(); await page.evaluate(() => new Promise((res) => setTimeout(res, 50))); return !!a; };
      await context.route('**/v1/sources/tidal/unofficial/login', async (r) => {
        logins++;
        if (loginAsked) loginAsked();
        await loginGate;
        pending = { user_code: 'ABCDE', uri: 'https://link.tidal.com/ABCDE', expires_at: Math.floor(Date.now() / 1000) + 300 };
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify(pending) });
      });
      await fx.go(page, '/settings/services?source=tidal');
      await page.locator('#tfin').waitFor();
      await mark(page); await page.evaluate(() => { document.querySelector('#tfin').dataset.before = '1'; });
      await page.locator('#tfin').click();
      const asked = await loginSeen;
      state.fixtures['/info'] = info(false);
      const drew = await drawnAgain(page);
      const anew = await page.locator('#tfin:not([data-before])').waitFor({ timeout: 6000 }).then(() => true, () => false); // (its box too, read again after the list)
      if (again) {
        // (the button drawn anew, pressed again: its way is chosen first, so its question for a code comes after that)
        const chosen = page.waitForResponse((r) => r.request().method() === 'PUT' && /\/sources\/tidal\/signin$/.test(r.url()), { timeout: 6000 }).then((r) => r.finished()).then(() => true, () => false);
        await page.locator('#tfin').click(); check(await chosen, `${at}: the button drawn anew can be pressed`); await page.evaluate(() => new Promise((res) => setTimeout(res, 50)));
      }
      releaseLogin();
      const code = await page.waitForSelector('#tfcode', { timeout: 6000 }).then((e) => e.textContent(), () => null);
      check(asked && drew && anew && code === 'ABCDE' && (asListener || await page.locator('#tidalsignin #tfcode').count() === 1), `${at} (${asListener ? 'listener' : 'owner'}): code sign-in pressed during list refresh shows code (${asked}, ${drew}, ${code})`);
      const who = `${at} (${asListener ? 'listener' : 'owner'})`;
      if (again) { check(logins === 1, `${who}: code sign-in pressed again on the button drawn anew: one code asked for (${logins})`); await context.close(); continue; }
      const put = await page.evaluate(() => `${location.href} ${JSON.stringify(history.state)} ${document.querySelector('.toast')?.textContent || ''} ${JSON.stringify({ ...localStorage, ...sessionStorage })}`);
      check(!/ABCDE/.test(put) && !logged.some((l) => /ABCDE/.test(l)), `${who}: the code is in no address, note or log`);
      // Copy when the clipboard is refused: falls back to execCommand when available, and never shows the code in a toast.
      await page.evaluate(() => {
        window.__origClipDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        window.__origExec = document.execCommand;
        window.__execCopied = [];
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
        document.execCommand = (cmd) => { if (cmd === 'copy') { window.__execCopied.push(document.activeElement?.value || ''); return true; } return false; };
      });
      await page.locator('#tfpending [data-copylink]').click();
      await page.waitForFunction(() => document.querySelector('#toast')?.classList.contains('show'), null, { timeout: 3000 });
      const copyOk = await page.evaluate(() => ({ toast: document.querySelector('#toast')?.textContent?.trim() || '', copied: window.__execCopied.slice() }));
      check(copyOk.toast === 'Copied' && copyOk.copied[0] === 'ABCDE', `${who}: Copy falls back to execCommand when clipboard rejects (${JSON.stringify(copyOk)})`);
      await page.evaluate(() => {
        const t = document.querySelector('#toast'); if (t) { t.classList.remove('show'); t.textContent = ''; }
        document.execCommand = () => false;
      });
      await page.locator('#tfpending [data-copylink]').click();
      await page.waitForFunction(() => document.querySelector('#toast')?.classList.contains('show'), null, { timeout: 3000 });
      const copyFail = await page.evaluate(() => {
        const t = document.querySelector('#toast');
        const out = { toast: t?.textContent?.trim() || '', err: !!t?.classList.contains('error') };
        if (window.__origClipDesc) Object.defineProperty(navigator, 'clipboard', window.__origClipDesc); else delete navigator.clipboard;
        document.execCommand = window.__origExec;
        return out;
      });
      check(copyFail.err && copyFail.toast === 'Couldn’t copy to clipboard' && !/ABCDE/.test(copyFail.toast), `${who}: Copy when clipboard is refused never shows the sign-in code in a toast (${JSON.stringify(copyFail)})`);
      // Another way opened while the sign-in is being read after the press: the code is there again under its own way
      pending = null; await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfin').waitFor();
      let freeSign; signGate = new Promise((res) => { freeSign = res; }); const signSeen = within(new Promise((res) => { signAsked = res; }));
      await page.locator('#tfin').click(); const reading = await signSeen;
      await page.locator('[data-sg="other"] > summary').click(); await page.locator('[data-sg-way="paste"]').click();
      await page.locator('[data-sg="paste"]').waitFor(); await page.evaluate(() => { document.querySelector('[data-sg="paste"]').dataset.before = '1'; });
      signGate = null; freeSign();
      const read = await page.waitForFunction(() => { const f = document.querySelector('[data-sg="paste"]'); return !!f && !f.dataset.before; }, null, { timeout: 6000 }).then(() => true, () => false);
      await page.locator('[data-sg="other"] > summary').click(); await page.locator('[data-sg-way="device"]').click();
      const kept = await page.waitForSelector('#tfcode', { timeout: 3000 }).then((e) => e.textContent(), () => null);
      check(reading && read && kept === 'ABCDE', `${who}: another way opened while the sign-in is read: the way stays, the code waits under its own (${reading}, ${read}, ${kept})`);
      // Another service opened while the sign-in is being read: nothing is drawn; opened again the code is there, once
      pending = null; await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfin').waitFor();
      signGate = new Promise((res) => { freeSign = res; }); const signSeen2 = within(new Promise((res) => { signAsked = res; }));
      await page.locator('#tfin').click(); const reading2 = await signSeen2;
      await page.locator(`${svc('qobuz')} > summary`).click(); // (this closes TIDAL and empties it)
      signGate = null; freeSign(); const came = await heldAnswered();
      check(reading2 && came && await page.locator('#tfcode').count() === 0, `${who}: another service opened meanwhile: no code drawn anywhere (${reading2}, ${came})`);
      await page.locator(`${svc('tidal')} > summary`).click();
      const back = await page.waitForSelector('#tfcode', { timeout: 6000 }).then((e) => e.textContent(), () => null);
      check(back === 'ABCDE' && await page.locator('#tfcode').count() === 1, `${who}: opened again: the code, once (${back})`);
      // The read after the press, asked for before the list was drawn again and answered last: the newer code stays
      pending = null; state.fixtures['/info'] = info(true); await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfin').waitFor();
      signGate = new Promise((res) => { freeSign = res; }); const signSeen4 = within(new Promise((res) => { signAsked = res; }));
      await page.locator('#tfin').click(); const reading4 = await signSeen4; signGate = null; await mark(page);
      pending = { ...pending, user_code: 'NEWER' }; state.fixtures['/info'] = info(false); const drew4 = await drawnAgain(page);
      await page.waitForFunction(() => document.querySelector('#tfcode')?.textContent === 'NEWER', null, { timeout: 6000 }).catch(() => {});
      freeSign(); const old4 = await heldAnswered(); const shows = await page.evaluate(() => document.querySelector('#tfcode')?.textContent || '');
      check(reading4 && drew4 && old4 && shows === 'NEWER', `${who}: the read after the press, answered after the list was drawn again, doesn't put its older code back (${reading4}, ${drew4}, ${shows})`);
      // A read of the sign-in asked for before the code was, answered last: the code stays
      pending = null; state.fixtures['/info'] = info(true); signGate = new Promise((res) => { freeSign = res; }); const signSeen3 = within(new Promise((res) => { signAsked = res; }));
      await fx.go(page, '/settings/services?source=tidal'); const reading3 = await signSeen3; signGate = null; await mark(page);
      pending = { user_code: 'ABCDE', uri: 'https://link.tidal.com/ABCDE', expires_at: Math.floor(Date.now() / 1000) + 300 };
      state.fixtures['/info'] = info(false); const drew3 = await drawnAgain(page); await page.locator('#tfcode').waitFor({ timeout: 6000 }).catch(() => {});
      freeSign(); const old = await heldAnswered();
      check(reading3 && drew3 && old && await page.locator('#tfcode').count() === 1 && await page.locator('#tfin').count() === 0, `${who}: an older read of the sign-in answered last doesn't draw over the code (${reading3}, ${drew3})`);
      // The page's own look every 3 s, asked while the code had run out and answered after a newer code is there
      pending = { ...pending, user_code: 'ABCDE' }; state.fixtures['/info'] = info(true); await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfcode').waitFor();
      const goodCode = pending; pending = null; signGate = new Promise((res) => { freeSign = res; }); const signSeen5 = within(new Promise((res) => { signAsked = res; }));
      const reading5 = await signSeen5; signGate = null; await mark(page);
      pending = { ...goodCode, user_code: 'NEWER' }; state.fixtures['/info'] = info(false); const drew5 = await drawnAgain(page);
      const newer5 = await page.waitForFunction(() => document.querySelector('#tfcode')?.textContent === 'NEWER', null, { timeout: 6000 }).then(() => true, () => false);
      freeSign(); const old5 = await heldAnswered(); const shows5 = await page.evaluate(() => document.querySelector('#tfcode')?.textContent || '');
      check(reading5 && drew5 && newer5 && old5 && shows5 === 'NEWER', `${who}: the look every 3 s, answered late, doesn't take the newer code away (${reading5}, ${drew5}, ${newer5}, ${old5}, ${shows5})`);
      // That look on its way while the list drawn again can't read the sign-in: said, and the look's answer brings the code back
      pending = { ...goodCode, user_code: 'ABCDE' }; state.fixtures['/info'] = info(true); await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfcode').waitFor();
      signGate = new Promise((res) => { freeSign = res; }); const signSeen7 = within(new Promise((res) => { signAsked = res; }));
      const reading7 = await signSeen7; signGate = null; signBroken = true; state.fixtures['/info'] = info(false);
      const said7 = await page.locator(`${svc('tidal')} [data-sg="retry"]`).waitFor({ timeout: 15000 }).then(() => true, () => false);
      signBroken = false; freeSign(); const old7 = await heldAnswered();
      const back7 = await page.locator('#tfcode').waitFor({ timeout: 6000 }).then(() => true, () => false);
      check(reading7 && said7 && old7 && back7, `${who}: a newer read failed: said, and the look that was on its way brings the code back (${reading7}, ${said7}, ${old7}, ${back7})`);
      // The list drawn again reads the sign-in, the look every 3 s asks after it, neither gets an answer: said, no empty box
      // (the look can come first when a scan's tick was just missed: that proves nothing, so once more then;
      //  no extra go * 300 delay before the scan ends so later tries keep the full window on slow runners)
      let listFirst8 = false; let reading8 = false; let both8 = false; let said8 = false;
      for (let go = 0; go < 6 && !listFirst8; go++) {
        await fx.go(page, '/settings/playback'); state.fixtures['/info'] = info(true); await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfcode').waitFor();
        await mark(page); signGate = new Promise((res) => { freeSign = res; }); const signSeen8 = within(new Promise((res) => { signAsked = res; })); signBroken = true; const n8 = signReads;
        // (noted in the page as the first read is asked: is the list the new one already?)
        await page.evaluate(() => { const f = window.fetch; window.__listFirst = null; window.fetch = (u, o) => { if (window.__listFirst === null && /\/sources\/tidal\/signin$/.test(String((u && u.url) || u)) && ((o && o.method) || 'GET') === 'GET') { const d = document.querySelector('#servicesbox details'); window.__listFirst = !!d && !d.dataset.before; } return f.call(window, u, o); }; });
        state.fixtures['/info'] = info(false); reading8 = await signSeen8;
        listFirst8 = await page.evaluate(() => window.__listFirst === true);
        for (let i = 0; i < 750 && listFirst8 && signReads < n8 + 2; i++) await new Promise((res) => setTimeout(res, 20));
        both8 = signReads >= n8 + 2; signGate = null; freeSign();
        said8 = listFirst8 && await page.locator(`${svc('tidal')} [data-sg="retry"]`).waitFor({ timeout: 15000 }).then(() => true, () => false); signBroken = false;
      }
      check(listFirst8 && reading8 && both8 && said8, `${who}: the list's read and the look after it both fail: said, with Try again (${listFirst8}, ${reading8}, ${both8}, ${said8})`);
      if (!asListener) {
        // The list drawn again has asked before the code was there, the press after it: that older answer comes last
        pending = null; state.fixtures['/info'] = info(true); await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfin').waitFor();
        signGate = new Promise((res) => { freeSign = res; }); const signSeen6 = within(new Promise((res) => { signAsked = res; }));
        state.fixtures['/info'] = info(false); const reading6 = await signSeen6; signGate = null;
        await page.locator('#tfin').click(); const code6 = await page.locator('#tfcode').waitFor({ timeout: 6000 }).then(() => true, () => false);
        await page.evaluate(() => { document.querySelector('#tidalsignin').dataset.before = '1'; });
        freeSign(); const old6 = await heldAnswered(); const anew6 = await page.locator('#tidalsignin:not([data-before])').waitFor({ state: 'attached', timeout: 6000 }).then(() => true, () => false);
        const shows6 = await page.evaluate(() => document.querySelector('#tidalsignin #tfcode')?.textContent || '');
        check(reading6 && code6 && old6 && anew6 && shows6 === 'ABCDE', `${who}: the list drawn again with an answer from before the code: the code stays (${reading6}, ${code6}, ${old6}, ${anew6}, ${shows6})`);
      }
      // Typing in Paste while a code is pending holds the 3 s poll redraw until focus leaves
      pending = { ...goodCode, user_code: 'ABCDE' }; await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfcode').waitFor();
      await page.locator('[data-sg="other"] > summary').click(); await page.locator('[data-sg-way="paste"]').click();
      await page.locator('[data-sg="paste"] textarea').waitFor();
      await page.locator('[data-sg="paste"] textarea').fill('half-typed-tok');
      await page.locator('[data-sg="paste"] button[type="submit"]').focus();
      const readsBeforeHold = signReads;
      await page.evaluate(() => { document.querySelector('[data-sg="paste"]').dataset.before = '1'; });
      const pollArrived = await within(new Promise((res) => { const t = setInterval(() => { if (signReads > readsBeforeHold) { clearInterval(t); res(); } }, 50); }), 6000);
      await page.waitForTimeout(150);
      const stillTyped = await page.evaluate(() => { const f = document.querySelector('[data-sg="paste"]'); const ta = f?.querySelector('textarea'); const btn = f?.querySelector('button[type="submit"]'); return !!f && f.dataset.before === '1' && ta?.value === 'half-typed-tok' && document.activeElement === btn; });
      check(pollArrived && stillTyped, `${who}: 3 s poll holds redraw while Paste field has text and focus stays inside box`);
      // A press on a button of the box leaves the focus in the field (Safari gives the button none: the field would lose it, and the redraw take the button away)
      await page.locator('[data-sg="paste"] textarea').focus();
      const pressAt = await page.locator('[data-sg="paste"] button[type="submit"]').boundingBox();
      await page.mouse.move(pressAt.x + pressAt.width / 2, pressAt.y + pressAt.height / 2); await page.mouse.down();
      const pressed = await page.evaluate(() => { const f = document.querySelector('[data-sg="paste"]'); return !!f && f.dataset.before === '1' && document.activeElement === f.querySelector('textarea'); });
      await page.mouse.move(1, 1); await page.mouse.up();
      check(pressed, `${who}: a press on the box's button while a redraw is held keeps the focus in the field`);
      await page.evaluate(() => document.activeElement?.blur());
      let freePastePoll; signGate = new Promise((res) => { freePastePoll = res; });
      const flushedPaste = await page.waitForFunction(() => { const f = document.querySelector('[data-sg="paste"]'); return !!f && !f.dataset.before; }, null, { timeout: 1500 }).then(() => true, () => false);
      signGate = null; freePastePoll();
      check(flushedPaste, `${who}: held Paste redraw runs once focus leaves the box`);
      // Held async GET /sources/tidal/signin resolving while typing in Paste holds until focus leaves
      pending = null; await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfin').waitFor();
      let freePaste; signGate = new Promise((res) => { freePaste = res; }); const pasteSeen = within(new Promise((res) => { signAsked = res; }));
      await page.locator('#tfin').click(); const pasteReading = await pasteSeen;
      await page.locator('[data-sg="other"] > summary').click(); await page.locator('[data-sg-way="paste"]').click();
      await page.locator('[data-sg="paste"] textarea').waitFor();
      await page.locator('[data-sg="paste"] textarea').fill('half-typed-read');
      await page.evaluate(() => { document.querySelector('[data-sg="paste"]').dataset.before = '1'; });
      signGate = null; freePaste(); await heldAnswered();
      const readKept = await page.evaluate(() => { const f = document.querySelector('[data-sg="paste"]'); const ta = f?.querySelector('textarea'); return !!f && f.dataset.before === '1' && ta?.value === 'half-typed-read' && document.activeElement === ta; });
      check(pasteReading && readKept, `${who}: held sign-in read holds redraw while Paste field has focus and text`);
      await page.evaluate(() => document.activeElement?.blur());
      const readFlushed = await page.waitForFunction(() => { const f = document.querySelector('[data-sg="paste"]'); return !!f && !f.dataset.before; }, null, { timeout: 3000 }).then(() => true, () => false);
      check(readFlushed, `${who}: held sign-in read flushes once focus leaves the box`);
      if (!asListener) {
        // The list drawn again asked first, the look after it is held for the typed text: the new box is drawn, not left empty.
        // (which of the two asks first is chance: only a run where the box is still the old one after the second answer counts)
        let order9 = false; let drawn9 = '';
        for (let go = 0; go < 10 && !order9; go++) {
          pending = { ...goodCode, user_code: 'ABCDE' }; await fx.go(page, '/settings/playback'); state.fixtures['/info'] = info(true);
          await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfcode').waitFor();
          await mark(page); let free9; signGate = new Promise((res) => { free9 = res; }); const seen9 = within(new Promise((res) => { signAsked = res; })); const n9 = signReads;
          state.fixtures['/info'] = info(false); await seen9; signGate = null;
          // (the list is the new one already: the question held back is the list's own)
          const lists9 = await page.evaluate(() => { const d = document.querySelector('#servicesbox details'); return !!d && !d.dataset.before; });
          if (!lists9) { free9(); continue; }
          if (await page.locator('[data-sg-way="paste"]').isHidden()) await page.locator('[data-sg="other"] > summary').click();
          await page.locator('[data-sg-way="paste"]').click();
          await page.locator('[data-sg="paste"] textarea').fill('half-typed-list');
          await page.evaluate(() => { document.querySelector('#tidalsignin').dataset.before = '1'; });
          if (signReads > n9 + 1) { free9(); continue; } // (the look came before the text was in: it held nothing)
          for (let i = 0; i < 300 && signReads < n9 + 2; i++) await new Promise((res) => setTimeout(res, 20));
          await page.waitForTimeout(400);
          order9 = signReads >= n9 + 2 && await page.locator('#tidalsignin[data-before]').count() === 1;
          // (looked at in the moment the new box comes: in Chromium the field's own focusout fills it 80 ms later, other browsers send none)
          await page.evaluate(() => { window.__box9 = null; const mo = new MutationObserver(() => { const b = document.querySelector('#tidalsignin:not([data-before])'); if (b) { mo.disconnect(); window.__box9 = b.textContent.trim().slice(0, 60); } }); mo.observe(document.body, { childList: true, subtree: true }); });
          free9();
          if (!order9) continue;
          await page.waitForFunction(() => window.__box9 !== null, null, { timeout: 6000 }).catch(() => {});
          drawn9 = await page.evaluate(() => window.__box9 || '');
        }
        check(order9 && drawn9.length > 0, `${who}: the list drawn again while a newer look is held for typed text: its box is filled (${order9}, "${drawn9}")`);
      }
      // Half-typed TIDAL browser redirect address (#tbfinish) holds 3 s poll redraw until focus leaves
      browserWay = true; browserPending = true; pending = { ...goodCode, user_code: 'ABCDE' };
      await fx.go(page, '/settings/playback'); await fx.go(page, '/settings/services?source=tidal');
      await page.locator('[data-sg="other"] > summary').click(); await page.locator('[data-sg-way="browser"]').click();
      await page.locator('#tbfinish input[name="text"]').waitFor();
      await page.locator('#tbfinish input[name="text"]').fill('https://tidal.com/android/login/auth?code=half');
      const readsBeforeAddr = signReads;
      await page.evaluate(() => { document.querySelector('#tbfinish').dataset.before = '1'; });
      const addrPollArrived = await within(new Promise((res) => { const t = setInterval(() => { if (signReads > readsBeforeAddr) { clearInterval(t); res(); } }, 50); }), 6000);
      await page.waitForTimeout(150);
      const addrKept = await page.evaluate(() => { const f = document.querySelector('#tbfinish'); const inp = f?.querySelector('input[name="text"]'); return !!f && f.dataset.before === '1' && inp?.value === 'https://tidal.com/android/login/auth?code=half' && document.activeElement === inp; });
      check(addrPollArrived && addrKept, `${who}: 3 s poll holds redraw while TIDAL address field (#tbfinish) has focus and text`);
      await page.evaluate(() => document.activeElement?.blur());
      let freeAddrPoll; signGate = new Promise((res) => { freeAddrPoll = res; });
      const addrFlushed = await page.waitForFunction(() => { const f = document.querySelector('#tbfinish'); return !!f && !f.dataset.before; }, null, { timeout: 1500 }).then(() => true, () => false);
      signGate = null; freeAddrPoll();
      check(addrFlushed, `${who}: held TIDAL address redraw runs once focus leaves #tbfinish`);
      // Submitting #tbfinish via Enter while focus stays on input replaces the form with signed-in view immediately
      await page.route('**/v1/sources/tidal/unofficial/browser/finish', (r) => {
        browserPending = false; pending = null;
        inUse = { way: 'browser', label: 'Sign in with TIDAL', gives: 'full tracks' }; uSignedIn = true;
        return r.fulfill({ contentType: 'application/json', body: '{}' });
      });
      await page.locator('#tbfinish input[name="text"]').waitFor();
      await page.locator('#tbfinish input[name="text"]').fill('https://tidal.com/android/login/auth?code=done');
      await page.locator('#tbfinish input[name="text"]').press('Enter');
      const addrSubmitted = await page.locator(`${svc('tidal')} [data-sg="signed-in"]`).waitFor({ timeout: 5000 }).then(() => true, () => false);
      check(addrSubmitted && await page.locator('#tbfinish').count() === 0, `${who}: Enter in #tbfinish draws signed-in state without staying stuck in box`);
      await context.unroute('**/v1/sources/tidal/unofficial/browser/finish');
      inUse = null; uSignedIn = false;
      browserWay = false; browserPending = false;
      if (!asListener) {
        let qbSignedIn = false;
        let qbPending = false;
        await context.route(/\/v1\/sources\/qobuz\/unofficial(\/browser(\/finish)?)?$/, (r) => {
          const u = r.request().url();
          if (u.endsWith('/browser') && r.request().method() === 'POST') {
            qbPending = true;
            return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ url: 'https://www.qobuz.com/signin/oauth?ext_app_id=100000000&redirect_url=mock', expires_at: Math.floor(Date.now() / 1000) + 600 }) });
          }
          if (u.endsWith('/browser/finish') && r.request().method() === 'POST') {
            qbSignedIn = true; qbPending = false;
            return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_in: true, enabled: true, user: 'qobuz-user', quality: 'max', hires: true }) });
          }
          return r.fulfill({ contentType: 'application/json', body: JSON.stringify(qbSignedIn ? { signed_in: true, enabled: true, user: 'qobuz-user', quality: 'max', hires: true } : { signed_in: false, enabled: false, browser_pending: qbPending }) });
        });
        await fx.go(page, '/settings/playback');
        await fx.go(page, '/settings/services?source=qobuz');
        await page.evaluate(() => { window.open = () => ({ opener: null, location: { set href(_) {} }, close() {} }); });
        await page.locator('#qbin').click();
        await page.locator('#qbpastedet > summary').click();
        await page.locator('#qbfinish input[name="text"]').fill('http://127.0.0.1:7788/qobuz/callback/n1?code_autorisation=ok');
        await page.locator('#qbfinish input[name="text"]').press('Enter');
        const qbDone = await page.locator('#signin-qobuz [data-sg="signed-in"]').waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(qbDone && await page.locator('#qbfinish').count() === 0, `${who}: Enter in #qbfinish draws Qobuz signed-in row without leaving form stuck`);
        await context.unroute(/\/v1\/sources\/qobuz\/unofficial(\/browser(\/finish)?)?$/);
      }
      // Transient 500 on TIDAL's 3 s poll recovers on the next 3 s tick and completes sign-in
      pending = { ...goodCode, user_code: 'ABCDE' }; inUse = null; uSignedIn = false;
      await fx.go(page, '/settings/playback'); await fx.go(page, '/settings/services?source=tidal'); await page.locator('#tfcode').waitFor();
      const readsBeforeErr = signReads;
      failOnce = true;
      const errPollSent = await within(new Promise((res) => { const t = setInterval(() => { if (signReads > readsBeforeErr && !failOnce) { clearInterval(t); res(); } }, 50); }), 6000);
      pending = null; inUse = { way: 'device', label: 'A code', gives: 'full tracks' }; uSignedIn = true;
      const signedInRecovered = await page.locator(`${svc('tidal')} [data-sg="signed-in"]`).waitFor({ timeout: 6000 }).then(() => true, () => false);
      check(errPollSent && signedInRecovered && signReads >= readsBeforeErr + 2, `${who}: TIDAL 3 s poll keeps polling after transient read failure and completes sign-in (${signReads - readsBeforeErr} polls)`);
      inUse = null; uSignedIn = false;

      if (!asListener) {
        // The Paste form is sent once and its box stays while it is saved; the Last.fm form is sent once
        pending = { ...goodCode, user_code: 'ABCDE' };
        let pastePosts = 0; let freePastePost; const pastePostGate = new Promise((res) => { freePastePost = res; });
        await context.route('**/v1/sources/tidal/signin/import', async (r) => {
          pastePosts++;
          await pastePostGate;
          return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Bad token' }) });
        });
        await fx.go(page, '/settings/services?source=tidal');
        await page.locator('[data-sg="other"] > summary').click();
        await page.locator('[data-sg-way="paste"]').click();
        await page.locator('[data-sg="paste"] textarea').fill('tok-double');
        const readsBeforePasteSave = signReads;
        await page.evaluate(() => { document.querySelector('[data-sg="paste"]').dataset.before = '1'; });
        await page.locator('[data-sg="paste"] button[type="submit"]').click();
        await page.locator('[data-sg="paste"] button[type="submit"]').click({ force: true });
        await page.evaluate(() => document.activeElement?.blur());
        await within(new Promise((res) => { const t = setInterval(() => { if (signReads > readsBeforePasteSave) { clearInterval(t); res(); } }, 50); }), 6000);
        await page.waitForTimeout(150);
        const pasteBusy = await page.evaluate(() => {
          const f = document.querySelector('[data-sg="paste"]');
          const b = f?.querySelector('button[type="submit"]');
          return !!f && f.dataset.before === '1' && !!b && b.getAttribute('aria-busy') === 'true' && b.getAttribute('aria-disabled') === 'true';
        });
        freePastePost();
        await page.waitForSelector('[data-sg="error"]:not([hidden])', { timeout: 4000 });
        await context.unroute('**/v1/sources/tidal/signin/import');
        check(pastePosts === 1 && pasteBusy, `${who}: Paste form cannot be submitted twice and holds redraw while saving even after blur (posts=${pastePosts}, busy=${pasteBusy})`);
        pending = null;

        let lfPosts = 0; let freeLfPost; const lfPostGate = new Promise((res) => { freeLfPost = res; });
        await context.route('**/v1/sources/lastfm/signin', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ chosen: 'own', ways: [{ id: 'own', label: 'Own app', note: 'Create app', available: true, recommended: true }], details: { lastfm: { configured: false, connected: false } } }) }));
        await context.route('**/v1/lastfm', async (r) => {
          if (r.request().method() === 'PUT') {
            lfPosts++;
            await lfPostGate;
            return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Bad key' }) });
          }
          return r.fallback();
        });
        await fx.go(page, '/settings/accounts');
        await page.locator('[data-lf="app"] input[name="key"]').waitFor();
        await page.locator('[data-lf="app"] input[name="key"]').fill('a'.repeat(32));
        await page.locator('[data-lf="app"] input[name="secret"]').fill('sec');
        await page.locator('[data-lf="app"] button[type="submit"]').click();
        await page.locator('[data-lf="app"] button[type="submit"]').click({ force: true });
        await page.evaluate(() => document.activeElement?.blur());
        await page.waitForTimeout(100);
        const lfBusy = await page.evaluate(() => { const b = document.querySelector('[data-lf="app"] button[type="submit"]'); return !!b && b.getAttribute('aria-busy') === 'true' && b.getAttribute('aria-disabled') === 'true'; });
        freeLfPost();
        await page.waitForFunction(() => /Bad key/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 4000 });
        await context.unroute('**/v1/lastfm');
        await context.unroute('**/v1/sources/lastfm/signin');
        check(lfPosts === 1 && lfBusy, `${who}: Last.fm form cannot be submitted twice while in flight (posts=${lfPosts}, busy=${lfBusy})`);
      }
      check(!state.errors.length, `${at} (${asListener ? 'listener' : 'owner'}): code-refill: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 9. Reloading Settings target addresses keeps Advanced & section target; section routes jump there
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
        check(beforeUrl === url && advOk && b1 && b1.st > 0 && b1.inView && b2 && b2.inView, `${at}: ${url} jumps to ${sel} and keeps target across reload (${beforeUrl}, adv=${advOk}, before=${JSON.stringify(b1)}, after=${JSON.stringify(b2)})`);
      }
      // Their own wheel on the page before its parts are in, then the page drawn again (a scan ended): it stays where they are
      for (const [url, sel] of [['/settings/people', '#peoplebox'], ['/settings/backup', '#backupcard']]) {
        let free; const slow = new Promise((res) => { free = res; });
        const people = async (r) => { await slow; await r.fallback().catch(() => {}); };
        await context.route('**/v1/people', people); state.fixtures['/info'] = info(true);
        await fx.go(page, url); await page.waitForSelector(sel, { state: 'attached', timeout: 8000 });
        const jumped = await page.waitForFunction(() => document.querySelector('#main').scrollTop > 0, null, { timeout: 8000 }).then(() => true, () => false);
        await page.evaluate(() => { const m = document.querySelector('#main'); m.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); m.scrollTo({ top: 0, behavior: 'instant' }); document.querySelector('.set-panel').dataset.before = '1'; });
        state.fixtures['/info'] = info(false);
        const drew = await page.waitForFunction(() => { const p = document.querySelector('.set-panel'); return !!p && !p.dataset.before; }, null, { timeout: 8000 }).then(() => true, () => false);
        const first = await top(page); free();
        const whole = await page.waitForFunction((q) => !document.querySelector('#set-node .skeleton') && !!document.querySelector(q), sel, { timeout: 8000 }).then(() => true, () => false);
        await page.evaluate(() => new Promise((res) => setTimeout(res, 100)));
        check(jumped && drew && whole && first === 0 && await top(page) === 0, `${at}: ${url}: scrolled away before the page is complete, a redraw doesn't jump back (${jumped}, ${drew}, ${first}, ${await top(page)})`);
        await context.unroute('**/v1/people', people);
      }
      check(!state.errors.length, `${at}: reload/jumps: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 10. /settings/apps never jumps to Advanced a second time when an overlapping draw finishes after the first list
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
      await page.evaluate(() => { window.__adv = document.querySelector('#svcadv'); });
      holdNodeSettings = null; freeSettings();
      check(await within(secondSourcesDone, 8000), `${at}: /settings/apps second draw's /sources finished`);
      // (the second list is on screen: its own Advanced part)
      const second = await page.waitForFunction(() => { const a = document.querySelector('#svcadv'); return !!a && a !== window.__adv; }, null, { timeout: 8000 }).then(() => true, () => false);
      await page.evaluate(() => new Promise((res) => setTimeout(res, 50)));
      const stayedClosed = await page.evaluate(() => !document.querySelector('details.set-adv[data-adv="services"]')?.open && document.querySelector('#main').scrollTop === 0);
      check(second && stayedClosed, `${at}: /settings/apps overlapping redraw does not reopen or jump to Advanced a second time`);
      check(!state.errors.length, `${at}: apps no double-jump: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 11. Leaving Settings while Add renderer or Restore is in flight throws no error, and typed backup passphrase stays
    {
      const { context, page, state } = await open();
      let freeRend; const slowRend = new Promise((res) => { freeRend = res; });
      let freeRest; const slowRest = new Promise((res) => { freeRest = res; });
      let freeBk; let slowBk = new Promise((res) => { freeBk = res; });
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
      // (d) Editing only #bkpass2 while backup is in flight clears #bkpass2 when hidden so re-entering a passphrase starts clean
      slowBk = new Promise((r) => { freeBk = r; });
      await page.locator('#bkpass').fill('first');
      await page.locator('#bkpass2').fill('first');
      await page.locator('#bkdown').click();
      await page.locator('#bkpass2').fill('changed');
      freeBk();
      await page.waitForFunction(() => document.querySelector('#bkpass2')?.hidden === true, null, { timeout: 6000 });
      await page.locator('#bkpass').fill('fresh');
      const clearedPass2 = await page.locator('#bkpass2').inputValue();
      check(clearedPass2 === '', `${at}: #bkpass2 edited during backup is cleared when hidden (${JSON.stringify(clearedPass2)})`);
      check(!state.errors.length, `${at}: async settings forms: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 12. Last.fm's form: its sign-in, read again while the form is sent, waits for that and is drawn once the send has failed
    {
      const { context, page, state } = await open({ '/info': info(true) });
      const reads = []; // (one per read of the sign-in, in the order asked, each held until let go)
      await context.route('**/v1/sources/lastfm/signin', async (r) => {
        await new Promise((go) => { reads.push({ go, req: r.request() }); });
        await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ source: 'lastfm', chosen: 'own', in_use: null, ways: [{ id: 'own', label: 'Own app', note: 'Create app', available: true, recommended: true }], details: { lastfm: { configured: false, connected: false } }, imports: [], places: [] }) }).catch(() => {});
      });
      let puts = 0; let refuse; const refused = new Promise((res) => { refuse = res; });
      await context.route('**/v1/lastfm', async (r) => { if (r.request().method() !== 'PUT') return r.fallback(); puts++; await refused; return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Bad key' }) }).catch(() => {}); });
      const until = async (fn, ms = 8000) => { for (const end = Date.now() + ms; !fn() && Date.now() < end;) await new Promise((res) => setTimeout(res, 20)); return !!fn(); };
      const landed = async (x) => { x.go(); const a = await x.req.response(); if (a) await a.finished(); await page.evaluate(() => new Promise((res) => setTimeout(res, 50))); };
      const lfForm = '#lfbody [data-lf="app"]';
      await fx.go(page, '/settings/accounts');
      const one = await until(() => reads.length === 1);
      // (the scan's end draws the page again: a second read, while the first is still on its way)
      state.fixtures['/info'] = info(false);
      const two = await until(() => reads.length === 2);
      if (one && two) {
        await landed(reads[0]); await page.locator(lfForm).waitFor({ timeout: 6000 });
        await page.locator(`${lfForm} input[name="key"]`).fill('a'.repeat(32)); await page.locator(`${lfForm} input[name="secret"]`).fill('sec');
        await page.evaluate((q) => { document.querySelector(q).dataset.before = '1'; }, lfForm);
        await page.locator(`${lfForm} button[type="submit"]`).click(); await until(() => puts === 1);
        // (nothing is typed and nothing in the box has the focus any more: only the send holds the second answer back)
        await page.evaluate((q) => { document.querySelectorAll(`${q} input`).forEach((i) => { i.value = ''; }); document.activeElement?.blur(); }, lfForm);
        await landed(reads[1]);
      }
      const held = await page.locator(`${lfForm}[data-before]`).count() === 1; refuse();
      const drawn = await page.locator(`${lfForm}:not([data-before])`).waitFor({ timeout: 4000 }).then(() => true, () => false);
      check(one && two && puts === 1 && held && drawn && reads.length === 2, `${at}: Last.fm's sign-in read again while its form is sent waits, and is drawn once the send failed (${reads.length} reads, ${puts} sent, held ${held}, drawn ${drawn})`);
      check(!state.errors.length, `${at}: Last.fm held: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
    // 13. #spotcopy falls back cleanly or shows error toast instead of leaking the redirect URI when clipboard refuses
    {
      const REDIR = 'https://node.example/spotify/callback';
      const { context, page, state } = await open({
        '/sources/spotify/signin': { body: { source: 'spotify', chosen: 'app', in_use: null, ways: [{ id: 'app', label: 'Your own Spotify app', note: 'Create app', action: 'setup', available: true, recommended: true }], details: { status: { configured: false, redirect_uri: REDIR, client_id: '' }, librespot: { enabled: false, supported: false } }, imports: [], places: [] } },
      });
      await fx.go(page, '/settings/sources');
      await page.locator(`${svc('spotify')} > summary`).click();
      await page.locator('#spotcopy').waitFor({ timeout: 6000 });
      await page.locator('#spotcopy').click();
      const spotOk = await page.waitForFunction(() => (document.querySelector('#toast')?.textContent || '').trim() || null, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => '');
      check(spotOk === 'Redirect URI copied', `${at}: #spotcopy copies redirect URI (${spotOk})`);
      await page.evaluate(() => {
        document.querySelector('#toast').textContent = '';
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
        document.execCommand = () => false;
      });
      await page.locator('#spotcopy').click();
      const spotFail = await page.waitForFunction(() => {
        const el = document.querySelector('#toast');
        const t = (el?.textContent || '').trim();
        return t ? { text: t, err: el.classList.contains('error') } : null;
      }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
      check(spotFail && spotFail.err && spotFail.text === 'Couldn’t copy to clipboard' && !spotFail.text.includes('node.example'), `${at}: #spotcopy refused clipboard shows error toast without leaking URI (${JSON.stringify(spotFail)})`);
      check(!state.errors.length, `${at}: #spotcopy: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  }
  await browser.close();
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
