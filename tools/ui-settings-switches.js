// Settings: every on/off setting is one switch (the one Display, Sources and Last.fm use). Before,
// Prefer full tracks, First steps on Home and Developer outputs were a checkbox with a word ("On",
// "Show") and ListenBrainz's Send what I play a checkbox line, beside switches elsewhere.
// Real candidate assets on the fixture origin (tools/ui-fixture.js), at 1280, 1024 and 768 with a
// mouse and 412 on a phone:
//   * each of the four is an `input.switch[role=switch]` at its row's end (.set-ctl), named by its
//     row's own name, with no "On"/"Show" word beside it;
//   * no plain checkbox is left at a Settings row's end on any tab (all panels are in the page);
//   * a press still sends the same change (prefer_full, first_steps_hidden, dev_outputs, ListenBrainz
//     submit), and the switch shows it; a change ListenBrainz refuses puts its switch back;
//   * ListenBrainz's row lines up with the card's pills and buttons;
//   * on a phone, the switch takes a press 20 px off its middle (the 44 px tap layer) and nothing
//     overflows sideways.
//   node tools/ui-settings-switches.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'settings-switches-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FIXTURES = {
  '/node/settings': { body: { contact: '', discovery: false, token_replaceable: true, prefer_full: true, dev_outputs: false, first_steps_hidden: false } },
  '/listenbrainz': { body: { connected: true, user: 'gil', submit: true, pending: 0 } },
  '/listenbrainz/playlists': { body: [] },
};
// tab, control, the row's name, the request it sends and the value a press from the fixture's state sends
const SWITCHES = [
  ['playback', '#preferfull', 'Prefer full tracks', '/node/settings', (b) => b.prefer_full, false, false],
  ['node', '#firststeps', 'First steps on Home', '/node/settings', (b) => b.first_steps_hidden, true, false],
  ['playback', '#devouts', 'Developer outputs', '/node/settings', (b) => b.dev_outputs, true, true],
  ['accounts', '#lbsubmit', 'Send what I play', '/listenbrainz', (b) => b.submit, false, false],
];

(async () => {
  const browser = await chromium.launch();
  for (const [w, mobile] of [[1280], [1024], [768], [412, true]]) {
    const tag = `[${w}${mobile ? ' phone' : ''}]`;
    const run = await fx.create(browser, w, { fixtures: FIXTURES, mobile });
    const { page: p, state, context } = run;
    const errors = []; p.on('pageerror', (e) => errors.push(e.message));
    for (const [tab, sel, name, url, read, want, inAdv] of SWITCHES) {
      await fx.go(p, `/settings/${tab}`);
      // (as long as the fixture's own steps: a busy machine takes seconds to open the page)
      const found = await p.waitForSelector(sel, { state: 'attached', timeout: 15000 }).then(() => true, () => false);
      if (found && inAdv) await p.$eval(sel, (e) => { const d = e.closest('details.set-adv'); if (d) d.open = true; });
      check(found, `${tag} Settings › ${tab} has ${name}`);
      if (!found) continue;
      const s = await p.evaluate((q) => {
        const e = document.querySelector(q); const row = e.closest('.set-row'); const ctl = e.closest('.set-ctl');
        return {
          sw: e.matches('input[type="checkbox"].switch[role="switch"]'), label: e.getAttribute('aria-label') || '',
          name: (row && row.querySelector('.set-name')?.textContent.trim()) || '', inCtl: !!ctl,
          ctlText: ctl ? ctl.textContent.trim() : null, wrapped: !!e.closest('label'), checked: e.checked,
        };
      }, sel);
      check(s.sw, `${tag} ${name} is a switch (input.switch, role=switch)`);
      check(s.inCtl && s.name === name, `${tag} it sits at the end of its own row, "${name}" (row "${s.name}")`);
      check(s.label.startsWith(name), `${tag} it is named by its row: "${s.label}"`);
      check(s.ctlText === '' && !s.wrapped, `${tag} no word beside it (was "On"/"Show"): "${s.ctlText}"`);
      // A press still sends the change, and the switch shows it
      if (sel === '#firststeps') {
        // (the list above it comes in later and moves it: pressed before that, the tap can miss it, and
        // the page keeps a place that is too far up once the list is there)
        const listed = await p.waitForSelector('#peoplebox > .skeleton', { state: 'detached', timeout: 8000 }).then(() => true, () => false);
        check(listed, `${tag} ${name}: the people list above it is in before the press`);
      }
      await p.locator(sel).scrollIntoViewIfNeeded();
      const n0 = state.hits.length;
      // (First steps: mark this switch, so its row is read and pictured only once the redraw is in)
      if (sel === '#firststeps') await p.evaluate((q) => { document.querySelector(q).dataset.beforePress = '1'; }, sel);
      if (mobile) { const b = await p.locator(sel).boundingBox(); await p.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); } else await p.click(sel);
      let sent = []; for (let i = 0; i < 30 && !sent.length; i++) { await sleep(100); sent = state.hits.slice(n0).filter((h) => h.m === 'PUT' && h.v === url).map((h) => read(JSON.parse(h.body))); }
      check(sent.length === 1 && sent[0] === want, `${tag} a press on ${name} sends ${url} ${JSON.stringify(want)} once (${JSON.stringify(sent)})`);
      // First steps draws the page again from the node's answer (the fixture keeps it as it was), so
      // wait for the new switch before its row is pictured; the old one goes mid-screenshot otherwise
      if (sel === '#firststeps') {
        const redrawn = await p.waitForFunction((q) => { const e = document.querySelector(q); return !!e && !e.dataset.beforePress; }, sel, { timeout: 5000 }).then(() => true, () => false);
        const now = await p.evaluate((q) => { const e = document.querySelector(q); return e ? `${e.dataset.beforePress ? 'old' : 'new'} switch, ${e.checked ? 'on' : 'off'}` : 'no switch'; }, sel);
        check(redrawn && now === 'new switch, on', `${tag} ${name}: the page is drawn again from the node's answer, still on (${now})`);
        // People & access, above it, is a short placeholder until its list is read again: the scroll is
        // kept, so the switch is off the screen until then. Wait until the list is in and the switch in
        // view (longer than the 6 s the page keeps its place), and measure its tap layer in that same call.
        if (redrawn) {
          const reach = await p.waitForFunction((q) => {
            const e = document.querySelector(q); const m = document.querySelector('#main');
            if (!e || e.dataset.beforePress || !m || document.querySelector('#peoplebox > .skeleton')) return null;
            const r = e.getBoundingClientRect(); const mr = m.getBoundingClientRect();
            const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            if (!r.width || cy - 20 < Math.max(0, mr.top) || cy + 20 > Math.min(innerHeight, mr.bottom)) return null;
            return [[0, -20], [0, 20], [-20, 0], [20, 0]].map(([dx, dy]) => document.elementFromPoint(cx + dx, cy + dy) === e);
          }, sel, { timeout: 8000 }).then((h) => h.jsonValue(), () => null);
          if (!reach) {
            const where = await p.evaluate((q) => {
              const e = document.querySelector(q); const m = document.querySelector('#main');
              if (!e) return 'no switch';
              const r = e.getBoundingClientRect(); const mr = m ? m.getBoundingClientRect() : null;
              return `y=${Math.round(r.top)}..${Math.round(r.bottom)}/${innerHeight}, main=${mr ? `${Math.round(mr.top)}..${Math.round(mr.bottom)}` : 'none'}, scrollTop=${m ? Math.round(m.scrollTop) : 'none'}, peopleSkeleton=${!!document.querySelector('#peoplebox > .skeleton')}`;
            }, sel);
            check(false, `${tag} ${name}: redrawn switch did not settle in view (${where})`);
          } else if (mobile) {
            check(reach.every(Boolean), `${tag} ${name}: a press 20 px off the middle still lands on it (${reach.join(',')})`);
          }
        }
      } else { const now = await p.isChecked(sel); check(now === !s.checked, `${tag} and the switch shows it (${s.checked} → ${now})`); }
      if (tab === 'accounts') {
        // A change the node refuses puts the switch back, as the other three do
        await p.route('**/v1/listenbrainz', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'ListenBrainz is not answering' }) }) : r.fallback()));
        const before = await p.isChecked(sel);
        if (mobile) { const b = await p.locator(sel).boundingBox(); await p.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); } else await p.click(sel);
        const back = await p.waitForFunction(([q, v]) => document.querySelector(q).checked === v && !document.querySelector(q).matches('[aria-busy="true"]'), [sel, before], { timeout: 3000 }).then(() => true, () => false);
        check(back, `${tag} ListenBrainz: a refused change puts the switch back (${before} → ${await p.isChecked(sel)})`);
        await p.unroute('**/v1/listenbrainz');
        // Lined up with the card's own pills and buttons
        const al = await p.evaluate(() => {
          const box = document.querySelector('#lbbody'); const L = (q) => { const e = box.querySelector(q); return e ? e.getBoundingClientRect() : null; };
          const pill = L('.pill'), name = L('.set-name'), btn = L('#lbimport'), sw = L('#lbsubmit'), body = box.getBoundingClientRect();
          return { pill: pill.left, name: name ? name.left : NaN, btn: btn.left, swRight: sw.right, bodyRight: body.right };
        });
        check(Math.abs(al.name - al.pill) <= 1 && Math.abs(al.name - al.btn) <= 1, `${tag} ListenBrainz: "Send what I play" starts where the pills and buttons do (${al.name.toFixed(1)} / ${al.pill.toFixed(1)} / ${al.btn.toFixed(1)})`);
        check(al.swRight <= al.bodyRight + 0.5 && al.bodyRight - al.swRight <= 8, `${tag} ListenBrainz: its switch ends at the card's content edge (${(al.bodyRight - al.swRight).toFixed(1)} px in)`);
        await p.locator('#lbcard').screenshot({ path: path.join(SHOTS, `listenbrainz-${w}.png`) });
      }
      if (mobile && sel !== '#firststeps') {
        // The phone's 44 px tap layer: a press 20 px above or beside the middle still hits the switch
        const reach = await p.evaluate((q) => {
          const e = document.querySelector(q); const r = e.getBoundingClientRect(); const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          return [[0, -20], [0, 20], [-20, 0], [20, 0]].map(([dx, dy]) => document.elementFromPoint(cx + dx, cy + dy) === e);
        }, sel);
        check(reach.every(Boolean), `${tag} ${name}: a press 20 px off the middle still lands on it (${reach.join(',')})`);
      }
      await p.locator(sel).locator('xpath=ancestor::*[contains(@class,"set-row")][1]').screenshot({ path: path.join(SHOTS, `${tab}-${w}.png`) });
    }
    if (!mobile) {
      // Output without caps must not crash Settings › Playback
      await p.route('**/v1/outputs', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'upnp:nocaps', name: 'No caps speaker' }]) }));
      await fx.go(p, '/settings/playback');
      await p.waitForSelector('#preferfull', { timeout: 5000 }).catch(() => {});
      const outItem = await p.locator('.set-item .name').textContent().catch(() => '');
      check(outItem.trim() === 'No caps speaker', `${tag} Settings › Playback renders an output even without caps ("${outItem.trim()}")`);
      await p.unroute('**/v1/outputs');
      // Settings › Discover › Concerts: Save requires text, Enter saves, updates #loccur in place, keeps focus, and stale GET doesn't overwrite
      let releaseGetLoc;
      await p.route('**/v1/home/location', async (r) => {
        if (r.request().method() === 'PUT') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: 'Zürich', lat: 47.37, lon: 8.54 }) });
        await new Promise((res) => { releaseGetLoc = res; });
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: 'Old City', lat: 0, lon: 0 }) });
      });
      await fx.go(p, '/settings/discover');
      await p.waitForSelector('#loccity');
      check(await p.locator('#locsave').isDisabled(), `${tag} Settings › Discover: city Save is disabled while #loccity is empty`);
      await p.fill('#loccity', 'Zurich');
      check(!(await p.locator('#locsave').isDisabled()), `${tag} Settings › Discover: typing enables city Save`);
      await p.focus('#loccity');
      await p.evaluate(() => document.getElementById('loccity').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })));
      await sleep(80);
      check(!state.hits.some((h) => h.m === 'PUT' && h.v === '/home/location'), `${tag} Settings › Discover: IME Enter (keyCode 229) in #loccity does not save`);
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => /Zürich/.test(document.querySelector('#loccur')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
      const oldAnswer = p.waitForResponse((r) => /\/v1\/home\/location/.test(r.url()) && r.request().method() === 'GET', { timeout: 4000 }).then(() => true, () => false);
      if (releaseGetLoc) releaseGetLoc();
      const staleCame = await oldAnswer;
      await sleep(100);
      const locAfter = await p.evaluate(() => ({ cur: document.querySelector('#loccur')?.textContent || '', val: document.querySelector('#loccity')?.value, dis: document.querySelector('#locsave')?.disabled, focus: document.activeElement?.id }));
      check(staleCame && locAfter.cur === 'Now: Zürich' && locAfter.val === '' && locAfter.dis && locAfter.focus === 'loccity', `${tag} Settings › Discover: Enter saves city, clears box, disables Save, updates status, ignores stale GET, and keeps focus (${JSON.stringify(locAfter)})`);
      // Save tapped: the city is saved and no keyboard comes up (the box doesn't take the focus)
      await p.fill('#loccity', 'Zurich'); await p.focus('#locsave');
      await p.evaluate(() => { document.querySelector('#loccur').textContent = ''; document.querySelector('#locsave').dispatchEvent(new PointerEvent('click', { bubbles: true, cancelable: true, pointerType: 'touch' })); });
      await p.waitForFunction(() => /Zürich/.test(document.querySelector('#loccur')?.textContent || ''), null, { timeout: 3000 }).catch(() => {});
      const tapped = await p.evaluate(() => ({ cur: document.querySelector('#loccur')?.textContent, on: document.activeElement?.id }));
      check(tapped.cur === 'Now: Zürich' && tapped.on !== 'loccity', `${tag} Settings › Discover: a tap on Save doesn't open the keyboard (${JSON.stringify(tapped)})`);
      await p.unroute('**/v1/home/location');
      // Discover's Concerts near you card: Save disables while empty, IME Enter (keyCode 229) is ignored, half-typed city survives Discover redraw, and Enter saves
      let savedCity = null;
      await p.route('**/v1/discover/explore/concerts*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(savedCity ? { section: 'concerts', items: [{ kind: 'concert', title: `Concerts near ${savedCity}`, uri: 'https://example.org/gig' }], tags: [] } : { section: 'concerts', needs: 'location', note: 'Set your city to see concerts near you.', items: [], tags: [] }) }));
      await p.route('**/v1/home/location', (r) => {
        if (r.request().method() === 'PUT') savedCity = JSON.parse(r.request().postData() || '{}').city || 'Zürich';
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: 'Zürich', lat: 47.37, lon: 8.54 }) });
      });
      await fx.go(p, '/search');
      await p.waitForSelector('[data-city-save]', { timeout: 5000 });
      check(await p.locator('[data-city-save]').isDisabled(), `${tag} Discover Concerts card: city Save is disabled while empty`);
      await p.fill('[data-city]', 'Zur');
      check(!(await p.locator('[data-city-save]').isDisabled()), `${tag} Discover Concerts card: typing enables city Save`);
      await p.focus('[data-city]');
      await p.evaluate(() => document.querySelector('[data-city]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })));
      await sleep(80);
      check(!savedCity, `${tag} Discover Concerts card: IME Enter (keyCode 229) in [data-city] does not save`);
      // Redraw Discover (Edit Discover) while city is half typed: typed text and enabled Save carry over
      await p.evaluate(() => { document.querySelector('[data-city]').dataset.before = '1'; });
      await p.click('#dedit');
      await p.waitForSelector('[data-city]:not([data-before])', { timeout: 5000 });
      const keptCity = await p.evaluate(() => ({ val: document.querySelector('[data-city]')?.value, dis: document.querySelector('[data-city-save]')?.disabled }));
      check(keptCity.val === 'Zur' && keptCity.dis === false, `${tag} Discover Concerts card: half-typed city survives Discover redraw (${JSON.stringify(keptCity)})`);
      await p.click('#ddone');
      await p.waitForSelector('[data-city]', { timeout: 5000 });
      // Drawn again while the box has the focus: the focus and the caret come back too
      await p.evaluate(() => { const c = document.querySelector('[data-city]'); c.dataset.before = '1'; c.focus(); c.setSelectionRange(1, 2); document.querySelector('#dedit').click(); });
      await p.waitForSelector('[data-city]:not([data-before])', { timeout: 5000 });
      const caret = await p.evaluate(() => { const c = document.querySelector('[data-city]'); return [document.activeElement === c, c.selectionStart, c.selectionEnd]; });
      check(caret.join() === 'true,1,2', `${tag} Discover Concerts card: focus and caret survive Discover redraw (${caret.join()})`);
      await p.click('#ddone');
      await p.waitForSelector('[data-city]', { timeout: 5000 });
      await p.fill('[data-city]', 'Zurich');
      await p.focus('[data-city]');
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => /Concerts near Zurich/.test(document.querySelector('#ex-concerts .hbody')?.textContent || ''), null, { timeout: 4000 }).catch(() => {});
      const homeAfter = await p.evaluate(() => ({ note: document.querySelector('#ex-concerts .hbody')?.textContent.trim() || '', cityInput: document.querySelectorAll('[data-city]').length }));
      check(savedCity === 'Zurich' && /Concerts near Zurich/.test(homeAfter.note) && homeAfter.cityInput === 0, `${tag} Discover Concerts card: Enter saves city and refreshes Discover (${savedCity}, ${JSON.stringify(homeAfter)})`);
      // Discover opened while Settings still looks the city up: its card has the new city once that is done;
      // and a pre-clear Discover section read arriving after homeCache.clear() is NOT cached for 60 s
      savedCity = null; let letCity; let cityAsked = false; let releasePreClearConcerts; let concertsReads = 0; let holdFirstConcerts = false;
      await p.unroute('**/v1/discover/explore/concerts*');
      await p.route('**/v1/discover/explore/concerts*', async (r) => {
        concertsReads++;
        if (holdFirstConcerts) {
          holdFirstConcerts = false;
          await new Promise((res) => { releasePreClearConcerts = res; });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ section: 'concerts', items: [{ kind: 'concert', title: 'Stale Old City Gig', uri: 'https://example.org/stale' }], tags: [] }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(savedCity ? { section: 'concerts', items: [{ kind: 'concert', title: `Concerts near ${savedCity}`, uri: 'https://example.org/gig' }], tags: [] } : { section: 'concerts', needs: 'location', note: 'Set your city to see concerts near you.', items: [], tags: [] }) });
      });
      await p.unroute('**/v1/home/location');
      await p.route('**/v1/home/location', async (r) => {
        if (r.request().method() === 'PUT') { cityAsked = true; await new Promise((res) => { letCity = res; }); savedCity = 'Bern'; }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: 'Bern', lat: 46.9, lon: 7.4 }) });
      });
      holdFirstConcerts = true;
      await fx.go(p, '/search');
      await p.waitForSelector('#dedit', { timeout: 5000 });
      for (let i = 0; i < 80 && !releasePreClearConcerts; i++) await sleep(25);
      // (in the same page: its answer still comes to it)
      await p.evaluate(() => { history.pushState(null, '', '/settings/discover'); dispatchEvent(new PopStateEvent('popstate')); }); await p.waitForSelector('#loccity');
      await p.fill('#loccity', 'Bern'); await p.press('#loccity', 'Enter');
      for (let i = 0; i < 80 && !cityAsked; i++) await sleep(25);
      await p.evaluate(() => { history.pushState(null, '', '/search'); dispatchEvent(new PopStateEvent('popstate')); });
      await p.waitForSelector('[data-city-save]', { timeout: 5000 });
      letCity();
      await p.waitForFunction(() => /Concerts near Bern/.test(document.querySelector('#ex-concerts .hbody')?.textContent || ''), null, { timeout: 4000 }).catch(() => {});
      const homeNote = await p.evaluate(() => document.querySelector('#ex-concerts .hbody')?.textContent.trim() || '');
      check(/Concerts near Bern/.test(homeNote), `${tag} Discover shows the city Settings was still looking up (${homeNote.slice(0, 60)})`);
      const heldRead = !!releasePreClearConcerts;
      if (heldRead) releasePreClearConcerts();
      await sleep(300);
      await p.evaluate(() => { history.pushState(null, '', '/albums'); dispatchEvent(new PopStateEvent('popstate')); });
      await p.waitForSelector('#main', { timeout: 4000 });
      await p.evaluate(() => { history.pushState(null, '', '/search'); dispatchEvent(new PopStateEvent('popstate')); });
      await p.waitForFunction(() => /Concerts near Bern/.test(document.querySelector('#ex-concerts .hbody')?.textContent || ''), null, { timeout: 4000 }).catch(() => {});
      const afterCacheCheck = await p.evaluate(() => document.querySelector('#ex-concerts .hbody')?.textContent.trim() || '');
      check(heldRead && /Concerts near Bern/.test(afterCacheCheck) && !/Stale Old City Gig/.test(afterCacheCheck), `${tag} pre-clear Discover read arriving after homeCache.clear() is not cached (${concertsReads}, "${afterCacheCheck.slice(0, 60)}")`);
      await p.unroute('**/v1/discover/explore/concerts*'); await p.unroute('**/v1/home/location');
    }
    // No plain checkbox at a Settings row's end on any tab (every panel is in the page)
    await fx.go(p, '/settings/playback'); await p.waitForSelector('#preferfull');
    const plain = await p.evaluate(() => [...document.querySelectorAll('.set-ctl input[type="checkbox"]:not(.switch)')].map((e) => e.id || e.closest('.set-row').querySelector('.set-name')?.textContent || '?'));
    check(!plain.length, `${tag} no plain checkbox at a Settings row's end on any tab (${JSON.stringify(plain)})`);
    if (mobile) { const ov = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); check(ov[0] <= ov[1], `${tag} nothing overflows sideways (${ov[0]} ≤ ${ov[1]})`); }
    check(!errors.length, `${tag} no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
